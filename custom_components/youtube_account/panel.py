"""Wall panels as YouTube players.

The Kiosk Satellite plugin panel-youtube opens one websocket subscription here
and stays on it: that makes the panel's player. Commands go down it, and the
panel sends its state when it changes, so nothing is polled and nothing is
stored. The subscription ending makes the player unavailable.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import datetime
import logging
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

import aiohttp
import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import config_validation as cv, entity_registry as er
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.util import dt as dt_util
from homeassistant.util.hass_dict import HassKey

from .const import DOMAIN, LOGGER, PLAYLIST_LIMIT, USER_AGENT

DATA_PANELS: HassKey[dict[str, Panel]] = HassKey(f"{DOMAIN}_panels")
SIGNAL_NEW_PANEL = f"{DOMAIN}_new_panel"
UNIQUE_ID_PREFIX = "panel_"
WATCH_LATER = "WL"
# Kiosk Satellite gives up on a call after 25 s; a panel that starts YouTube
# first can take longer to play.
ANSWER_WAIT = 20

_text = vol.All(cv.string, vol.Length(max=300))
_id = vol.Match(r"^[A-Za-z0-9_-]{0,64}$")
_unit = vol.Match(r"^[a-z0-9_]{1,64}$")
_seconds = vol.All(vol.Coerce(float), vol.Range(min=0, max=1e6))

STATE_SCHEMA = vol.Schema(
    {
        vol.Required("status"): vol.In(["playing", "paused", "idle"]),
        vol.Optional("video", default=""): _id,
        vol.Optional("list", default=""): _id,
        vol.Optional("title", default=""): _text,
        vol.Optional("channel", default=""): _text,
        vol.Optional("position", default=0): _seconds,
        vol.Optional("duration", default=0): _seconds,
        vol.Optional("speed", default=1): vol.All(
            vol.Coerce(float), vol.Range(min=0.1, max=10)
        ),
        # Its part in a group that plays in sync, with the leader's address.
        vol.Optional("sync", default=""): vol.Match(
            r"^((lead|follow) [0-9]{1,3}(\.[0-9]{1,3}){3})?$"
        ),
    }
)


class Panel:
    """One wall panel: its last state and the way to send it commands."""

    def __init__(self, unit: str, name: str) -> None:
        """Initialize, not connected."""
        self.unit = unit
        self.name = name
        self.state: dict[str, Any] = STATE_SCHEMA({"status": "idle"})
        self.updated_at: datetime | None = None
        self.on_change: Callable[[], None] | None = None
        self._send: Callable[[dict[str, Any]], None] | None = None
        # A sync command the panel has not reported on yet.
        self.asked = ""
        self._answered = False
        # Joins that run with this panel as the leader.
        self.joins = 0
        self._news = asyncio.Event()

    @property
    def sync(self) -> str:
        """Return its part in a group: "lead" or "follow" and the leader's address."""
        return self.state["sync"] if self.connected else ""

    @callback
    def async_sync(self, command: str) -> None:
        """Send a sync command; a panel that is away has no part to change."""
        self.asked = command if self.connected else ""
        self._answered = False
        self._news.set()
        if self.connected:
            self.async_send("sync", command)

    @property
    def part(self) -> str:
        """Return the part it was asked to take, else the one it has."""
        return self.asked or self.sync

    def _has_taken(self, command: str) -> bool:
        """Return whether its report is what the command asks; lead has an address."""
        if command == "lead":
            return self.sync.startswith("lead ")
        return (self.sync or "off") == command

    async def async_wait_sync(self, command: str, seconds: float) -> bool:
        """Return whether the panel reports it did this sync command in time.

        Only a report after the command counts, and only while no other command
        took its place.
        """
        try:
            async with asyncio.timeout(seconds):
                while not (self._answered and self._has_taken(command)):
                    if self.asked != command:
                        return False
                    self._news.clear()
                    await self._news.wait()
        except TimeoutError:
            return False
        return True

    @property
    def connected(self) -> bool:
        """Return whether the panel is on its subscription."""
        return self._send is not None

    @callback
    def async_connect(self, send: Callable[[dict[str, Any]], None]) -> CALLBACK_TYPE:
        """Take a new subscription; return the function that ends it."""
        if self.connected:
            self._hold_place()
        # The time away does not count as played.
        self.updated_at = dt_util.utcnow()
        self._send = send
        # It tells its part anew; the old one may have ended meanwhile.
        self.state["sync"] = ""
        if self.asked == "off":
            # Perhaps never heard: it counts as in the group again if it says so.
            self.asked = ""
        self._changed()

        @callback
        def disconnect() -> None:
            # A panel that came back first has replaced this one.
            if self._send is send:
                self._hold_place()
                self._send = None
                self._changed()

        return disconnect

    @callback
    def _hold_place(self) -> None:
        """Move the reported place to now; what the panel does next is not known."""
        state = self.state
        if state["status"] != "playing" or self.updated_at is None:
            return
        played = (dt_util.utcnow() - self.updated_at).total_seconds() * state["speed"]
        place = state["position"] + played
        state["position"] = min(place, state["duration"] or place)
        self.updated_at = dt_util.utcnow()

    @callback
    def async_update(self, state: dict[str, Any]) -> None:
        """Keep a state the panel sent."""
        self.state = STATE_SCHEMA(state)
        self.updated_at = dt_util.utcnow()
        self._answered = True
        if self._has_taken(self.asked):
            self.asked = ""
        self._changed()

    def check_connected(self) -> None:
        """Raise when offline: Home Assistant skips an unavailable player silently."""
        if self._send is None:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="panel_offline",
                translation_placeholders={"name": self.name},
            )

    @callback
    def async_send(self, command: str, value: str | None = None) -> None:
        """Send one command of Morphe's Remote control to the panel."""
        self.check_connected()
        message = {"command": command}
        if value is not None:
            message["value"] = value
        self._send(message)

    @callback
    def _changed(self) -> None:
        self._news.set()
        self.async_refresh()

    @callback
    def async_refresh(self) -> None:
        """Write the player's state again."""
        if self.on_change is not None:
            self.on_change()


@callback
def _async_group_changed(hass: HomeAssistant, panel: Panel) -> None:
    """Let the other players show who is in the group now."""
    for other in hass.data[DATA_PANELS].values():
        if other is not panel:
            other.async_refresh()


@callback
def async_setup_panels(hass: HomeAssistant) -> None:
    """Listen for panels."""
    hass.data[DATA_PANELS] = {}
    websocket_api.async_register_command(hass, ws_connect)
    websocket_api.async_register_command(hass, ws_state)
    websocket_api.async_register_command(hass, ws_bring_here)


@callback
def async_get_panel(hass: HomeAssistant, entity_id: str | None) -> Panel | None:
    """Return the panel behind a media player, None for any other player."""
    entity = er.async_get(hass).async_get(entity_id) if entity_id else None
    if entity is None or entity.platform != DOMAIN or entity.domain != "media_player":
        return None
    return hass.data[DATA_PANELS].get(entity.unique_id.removeprefix(UNIQUE_ID_PREFIX))


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/panel/connect",
        vol.Required("unit"): _unit,
        vol.Required("name"): vol.All(cv.string, vol.Length(min=1, max=64)),
    }
)
@callback
def ws_connect(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Make the panel's player and keep it while the subscription lasts."""
    panels = hass.data[DATA_PANELS]
    if (panel := panels.get(msg["unit"])) is None:
        panel = panels[msg["unit"]] = Panel(msg["unit"], msg["name"])

    @callback
    def send(message: dict[str, Any]) -> None:
        connection.send_message(websocket_api.event_message(msg["id"], message))

    grouped = bool(panel.state["sync"])
    disconnect = panel.async_connect(send)
    if grouped:
        _async_group_changed(hass, panel)

    @callback
    def ended() -> None:
        disconnect()
        if panel.state["sync"]:
            _async_group_changed(hass, panel)

    connection.subscriptions[msg["id"]] = ended
    connection.send_result(msg["id"])
    async_dispatcher_send(hass, SIGNAL_NEW_PANEL, panel)


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/panel/state",
        vol.Required("unit"): _unit,
        vol.Required("state"): STATE_SCHEMA,
    }
)
@callback
def ws_state(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Take a panel's state."""
    if (panel := hass.data[DATA_PANELS].get(msg["unit"])) is None:
        connection.send_error(msg["id"], websocket_api.ERR_NOT_FOUND, "Connect first")
        return
    before = panel.sync
    panel.async_update(msg["state"])
    if panel.sync != before:
        _async_group_changed(hass, panel)
    connection.send_result(msg["id"])


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/panel/bring_here",
        vol.Required("unit"): _unit,
    }
)
@websocket_api.async_response
async def ws_bring_here(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Move what plays elsewhere to this panel."""
    from .move import async_move  # noqa: PLC0415

    entity_id = er.async_get(hass).async_get_entity_id(
        "media_player", DOMAIN, f"{UNIQUE_ID_PREFIX}{msg['unit']}"
    )
    if entity_id is None:
        connection.send_error(msg["id"], websocket_api.ERR_NOT_FOUND, "Connect first")
        return
    move = hass.async_create_task(
        async_move(hass, None, entity_id, connection.context(msg)),
        f"{DOMAIN} bring here {msg['unit']}",
    )
    answered = False

    @callback
    def ended(task: asyncio.Task[None]) -> None:
        # Read here too: after the answer below nothing else does.
        if not task.cancelled() and (err := task.exception()) is not None:
            LOGGER.log(
                logging.WARNING if answered else logging.DEBUG,
                "Bring here on %s failed: %s",
                msg["unit"],
                err,
            )

    move.add_done_callback(ended)
    try:
        await asyncio.wait({move}, timeout=ANSWER_WAIT)
        answered = not move.done()
        if not answered:
            move.result()
    except HomeAssistantError as err:
        connection.send_error(
            msg["id"], websocket_api.ERR_HOME_ASSISTANT_ERROR, str(err)
        )
        return
    connection.send_result(msg["id"])


def watch_link(video_id: str, list_id: str = "", position: float = 0) -> str:
    """Return the link that opens a video in its list at a second."""
    query = {"v": video_id}
    if list_id:
        query["list"] = list_id
    if position >= 1:
        query["t"] = f"{int(position)}s"
    return f"https://www.youtube.com/watch?{urlencode(query)}"


async def async_temporary_list(hass: HomeAssistant, video_ids: list[str]) -> str:
    """Return YouTube's temporary list of these videos, empty when it gives none.

    YouTube answers watch_videos with a redirect to the first video inside a new
    list, so a queue can move to a player that only opens links.
    """
    if len(video_ids) < 2:
        return ""
    query = urlencode({"video_ids": ",".join(video_ids[:PLAYLIST_LIMIT])}, safe=",")
    try:
        async with async_get_clientsession(hass).get(
            f"https://www.youtube.com/watch_videos?{query}",
            allow_redirects=False,
            headers={"User-Agent": USER_AGENT},
            timeout=aiohttp.ClientTimeout(total=10),
        ) as response:
            location = response.headers.get("Location", "")
    except (aiohttp.ClientError, TimeoutError) as err:
        LOGGER.debug("No temporary list: %s", err)
        return ""
    return parse_qs(urlparse(location).query).get("list", [""])[0]
