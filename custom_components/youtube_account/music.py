"""Music Assistant for the feed card: which entry to ask, and its covers.

The card reads the library and plays through Music Assistant's own actions.
Covers of playlists lie on the Music Assistant server, at an address a phone
away from home cannot reach and an https page may not load, so they pass here.
"""

from __future__ import annotations

import hmac
from http import HTTPStatus
import re
import secrets
from typing import Any

from aiohttp import ClientError, ClientTimeout, web
import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.components.http import HomeAssistantView
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.util.hass_dict import HassKey

from .const import DOMAIN

MUSIC_DOMAIN = "music_assistant"
COVER_URL = f"/api/{DOMAIN}/cover"
# The server only makes some sizes; this one is enough for a tile.
COVER_SIZE = 256
COVER_MAX_BYTES = 2_000_000
_IMAGE_RE = re.compile(r"[0-9a-f]{64}")

# In every cover link, new at each start: an image tag cannot sign in, so only
# a page that asked over its own connection knows the links.
DATA_COVER_KEY: HassKey[str] = HassKey(f"{DOMAIN}_cover_key")


@callback
def async_setup_music(hass: HomeAssistant) -> None:
    """Register the card's question and the covers."""
    hass.data[DATA_COVER_KEY] = secrets.token_urlsafe(24)
    websocket_api.async_register_command(hass, ws_music)
    if hass.http is not None:
        hass.http.register_view(CoverView())


def _music_entry(hass: HomeAssistant) -> ConfigEntry | None:
    return next(
        (
            entry
            for entry in hass.config_entries.async_entries(MUSIC_DOMAIN)
            if entry.state is ConfigEntryState.LOADED
        ),
        None,
    )


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/music"})
@callback
def ws_music(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict[str, Any],
) -> None:
    """Return the Music Assistant entry and where its covers are."""
    if (entry := _music_entry(hass)) is None:
        connection.send_error(
            msg["id"], websocket_api.ERR_NOT_FOUND, "Music Assistant is not running"
        )
        return
    connection.send_result(
        msg["id"],
        {
            "entry_id": entry.entry_id,
            "covers": f"{COVER_URL}/{hass.data[DATA_COVER_KEY]}/",
        },
    )


class CoverView(HomeAssistantView):
    """One cover from the Music Assistant server, and nothing else from it."""

    url = f"{COVER_URL}/{{key}}/{{image}}"
    name = f"api:{DOMAIN}:cover"
    requires_auth = False

    async def get(self, request: web.Request, key: str, image: str) -> web.Response:
        """Return the cover."""
        hass = request.app["hass"]
        if not hmac.compare_digest(
            key.encode(), hass.data[DATA_COVER_KEY].encode()
        ) or not _IMAGE_RE.fullmatch(image):
            return web.Response(status=HTTPStatus.NOT_FOUND)
        if (entry := _music_entry(hass)) is None or not entry.data.get("url"):
            return web.Response(status=HTTPStatus.NOT_FOUND)
        link = f"{entry.data['url'].rstrip('/')}/imageproxy/{image}?size={COVER_SIZE}"
        try:
            async with async_get_clientsession(hass).get(
                link, timeout=ClientTimeout(total=15), allow_redirects=False
            ) as answer:
                kind = answer.content_type
                if answer.status != HTTPStatus.OK or kind not in (
                    "image/jpeg",
                    "image/png",
                    "image/webp",
                ):
                    return web.Response(status=HTTPStatus.BAD_GATEWAY)
                stream, body = answer.content, b""
                while len(body) <= COVER_MAX_BYTES and (
                    chunk := await stream.read(COVER_MAX_BYTES + 1 - len(body))
                ):
                    body += chunk
        except ClientError, TimeoutError:
            return web.Response(status=HTTPStatus.BAD_GATEWAY)
        if len(body) > COVER_MAX_BYTES:
            return web.Response(status=HTTPStatus.BAD_GATEWAY)
        return web.Response(
            body=body,
            content_type=kind,
            headers={
                "Cache-Control": "private, max-age=604800",
                "X-Content-Type-Options": "nosniff",
            },
        )
