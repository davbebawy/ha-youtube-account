"""Move what plays from one YouTube player to another, TV or panel.

The old player pauses for the move and closes once the new one shows the video.
A move that does not come through leaves the old one playing.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Any

from homeassistant.components.media_player import DOMAIN as MEDIA_PLAYER_DOMAIN
from homeassistant.const import ATTR_ENTITY_ID, STATE_UNAVAILABLE
from homeassistant.core import (
    Context,
    Event,
    EventStateChangedData,
    HomeAssistant,
    State,
    callback,
)
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.util import dt as dt_util
from homeassistant.util.hass_dict import HassKey

from .const import (
    DOMAIN,
    LOGGER,
    MIX_LIMIT,
    PLAYER_PLATFORMS,
    PLAYLIST_LIMIT,
    TV_PLATFORM,
)
from .coordinator import async_expand_list, async_get_account
from .follow import last_watched, queued_on
from .multiroom import async_group_members
from .panel import WATCH_LATER, async_get_panel

type Call = Callable[[str, str, dict[str, Any]], Awaitable[None]]

# Seconds a TV gets to report the place it paused at.
PAUSE_WAIT = 3
# Seconds a player gets to show the video sent to it: a panel may start YouTube
# first (a TV is opened before its play returns).
TAKE_WAIT = 30
# One move at a time: moved away and straight back, the first would close the
# player the second just opened.
DATA_LOCK: HassKey[asyncio.Lock] = HassKey(f"{DOMAIN}_move_lock")
# The targets of the moves that run or wait.
DATA_TARGETS: HassKey[list[str]] = HassKey(f"{DOMAIN}_move_targets")


def check_reachable(hass: HomeAssistant, entity_id: str) -> None:
    """Raise for a player that is not there.

    Home Assistant skips an unavailable player without an error, so a move
    would pause the first player and play nothing.
    """
    state = hass.states.get(entity_id)
    if state is None or state.state == STATE_UNAVAILABLE:
        raise HomeAssistantError(
            translation_domain=DOMAIN,
            translation_key="player_offline",
            translation_placeholders={"entity_id": entity_id},
        )


def _players(hass: HomeAssistant) -> list[State]:
    """Return the players that have a video open."""
    states = (
        hass.states.get(entity.entity_id)
        for entity in er.async_get(hass).entities.values()
        if entity.platform in PLAYER_PLATFORMS and entity.domain == MEDIA_PLAYER_DOMAIN
    )
    return [
        s
        for s in states
        if s is not None
        and s.state in ("playing", "paused", "buffering")
        and s.attributes.get("media_content_id")
    ]


async def async_move(
    hass: HomeAssistant, source: str | None, target: str, context: Context
) -> None:
    """Play the source's video, list and place on the target, close the source.

    Without a source: the player that plays, else the last one paused.
    """
    targets = hass.data.setdefault(DATA_TARGETS, [])
    if source is None and target in targets:
        # A second tap: with the first player closed by then, it would bring
        # another player's video over the one just moved.
        return
    targets.append(target)
    try:
        async with hass.data.setdefault(DATA_LOCK, asyncio.Lock()):
            await _async_move(hass, source, target, context)
    finally:
        targets.remove(target)


async def _async_move(
    hass: HomeAssistant, source: str | None, target: str, context: Context
) -> None:
    players = [s for s in _players(hass) if s.entity_id != target]
    if source is not None:
        players = [s for s in players if s.entity_id == source]
    if not players:
        raise ServiceValidationError(
            translation_domain=DOMAIN, translation_key="nothing_to_move"
        )
    state = max(players, key=lambda s: (s.state != "paused", s.last_changed))
    if (panel := async_get_panel(hass, state.entity_id)) is not None:
        group = async_group_members(hass, panel)
        if target in group:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="already_in_sync"
            )
        # A follower only shows what its leader plays.
        if group and (leader := hass.states.get(group[0])) is not None:
            state = leader

    async def call(domain: str, service: str, data: dict[str, Any]) -> None:
        await hass.services.async_call(
            domain, service, data, blocking=True, context=context
        )

    to_panel = async_get_panel(hass, target)
    from_panel = async_get_panel(hass, state.entity_id)
    check_reachable(hass, target)
    source_id = state.entity_id
    video: str = state.attributes["media_content_id"]
    if to_panel is None and from_panel is None:

        async def transfer() -> None:
            # Pauses the first TV itself.
            await call(
                TV_PLATFORM, "transfer", {ATTR_ENTITY_ID: source_id, "target": target}
            )

        await _async_hand_over(hass, state, target, call, transfer)
        return

    extra: dict[str, Any] = {}
    list_id = from_panel.state["list"] if from_panel else ""
    if to_panel is None:
        videos = [video, *await _rest_of_list(hass, list_id, video)]
        if list_id.startswith("RD"):
            extra["list_id"] = list_id
    elif from_panel is None:
        videos = [video, *queued_on(hass, source_id)]
    else:
        videos = [video]
        if list_id:
            extra["list_id"] = list_id

    async def play(place: int) -> None:
        # Gone since the first check: Home Assistant would skip it silently.
        check_reachable(hass, target)
        data: dict[str, Any] = {
            ATTR_ENTITY_ID: target,
            "media_content_type": "playlist" if len(videos) > 1 else "video",
            "media_content_id": ",".join(dict.fromkeys(videos)),
        }
        if place:
            extra["position"] = place
        if extra:
            data["extra"] = extra
        await call(MEDIA_PLAYER_DOMAIN, "play_media", data)

    async def play_here() -> None:
        if from_panel is None and state.state != "paused":
            await play(await _async_stopped_place(hass, state, call))
            return
        await play(place_now(hass, state))
        if state.state != "paused":
            await _async_try(call, "media_pause", source_id)

    await _async_hand_over(hass, state, target, call, play_here)


async def _async_hand_over(
    hass: HomeAssistant,
    source: State,
    target: str,
    call: Call,
    send: Callable[[], Awaitable[None]],
) -> None:
    """Send the video, then close the source once the target shows it.

    Commands to a panel or TV are not answered, so only the target's own state
    tells. Without it the source plays on.
    """
    video: str = source.attributes["media_content_id"]
    before = _open_video(hass, target)
    sent = moved = False
    try:
        await send()
        sent = True
        # Only playing: paused can be the same video from before the move, and
        # a video that never loads stays at buffering.
        if not await async_shows(hass, target, video, "playing", TAKE_WAIT):
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="not_taken",
                translation_placeholders={"entity_id": target},
            )
        moved = True
    finally:
        if not moved:
            # Too slow is not never: both would play. A video picked there
            # meanwhile stays.
            shown = _open_video(hass, target)
            if shown == video != before or (sent and shown is None):
                await _async_try(call, "media_stop", target)
            elif sent and shown == before:
                # A panel drops an open that still waits on a pause too.
                await _async_try(call, "media_pause", target)
            if source.state != "paused":
                await _async_try(call, "media_play", source.entity_id)
    if _open_video(hass, source.entity_id) == video:
        await _async_try(call, "media_stop", source.entity_id)


def _open_video(hass: HomeAssistant, entity_id: str) -> str | None:
    """Return the video a player has open now."""
    state = hass.states.get(entity_id)
    return state.attributes.get("media_content_id") if state is not None else None


async def _async_try(call: Call, service: str, entity_id: str) -> bool:
    """Control a player when that is a courtesy; return whether it worked."""
    try:
        await call(MEDIA_PLAYER_DOMAIN, service, {ATTR_ENTITY_ID: entity_id})
    except HomeAssistantError as err:
        LOGGER.debug("%s on %s failed: %s", service, entity_id, err)
        return False
    return True


async def _async_stopped_place(hass: HomeAssistant, state: State, call: Call) -> int:
    """Pause a playing TV and return the place it stopped at.

    A TV can play at 2x and report 1x, so its place is a guess until it stops
    and says where.
    """
    place = place_now(hass, state)
    if (
        await _async_try(call, "media_pause", state.entity_id)
        # No position while playing is an ad: the pause would report the ad's.
        and state.attributes.get("media_position")
        and (
            stopped := await async_shows(
                hass,
                state.entity_id,
                state.attributes["media_content_id"],
                "paused",
                PAUSE_WAIT,
            )
        )
        # Another length is an ad's too.
        and stopped.attributes.get("media_duration")
        == state.attributes.get("media_duration")
    ):
        return place_now(hass, stopped)
    return place


async def async_shows(
    hass: HomeAssistant,
    entity_id: str,
    video: str,
    playback: str,
    seconds: float,
) -> State | None:
    """Return the player's state once it reads this playback on this video.

    None when that does not come in time.
    """
    found: asyncio.Future[State] = hass.loop.create_future()

    @callback
    def check(state: State | None) -> None:
        if (
            not found.done()
            and state is not None
            and state.state == playback
            and state.attributes.get("media_content_id") == video
        ):
            found.set_result(state)

    @callback
    def changed(event: Event[EventStateChangedData]) -> None:
        check(event.data["new_state"])

    unsub = async_track_state_change_event(hass, entity_id, changed)
    check(hass.states.get(entity_id))
    try:
        async with asyncio.timeout(seconds):
            return await found
    except TimeoutError:
        return None
    finally:
        unsub()


def place_now(hass: HomeAssistant, state: State) -> int:
    """Return the second to go on from: exactly there, near the end too.

    During an ad a TV gives no position; its last watched sensor kept it.
    """
    attributes = state.attributes
    position = attributes.get("media_position")
    if not position:
        record = last_watched(hass, state.entity_id)
        same = record.get("video_id") == attributes["media_content_id"]
        return round(record.get("position") or 0) if same else 0
    at = attributes.get("media_position_updated_at")
    if state.state == "playing" and isinstance(at, datetime):
        speed = float(attributes.get("speed") or 1)
        position += max((dt_util.utcnow() - at).total_seconds(), 0) * speed
    # A TV that went quiet still reads playing: never past the end.
    return round(min(position, attributes.get("media_duration") or position))


async def _rest_of_list(hass: HomeAssistant, list_id: str, video: str) -> list[str]:
    """Return the videos after this one in its list, for a TV's queue."""
    if not list_id:
        return []
    account = async_get_account(hass)
    if list_id == WATCH_LATER and account is not None:
        return account.watch_later_after(video)
    limit = MIX_LIMIT if list_id.startswith("RD") else PLAYLIST_LIMIT
    try:
        if account is not None:
            found = await account.async_expand(list_id, limit)
        else:
            found = await async_expand_list(hass, list_id, None, limit)
    except HomeAssistantError as err:
        LOGGER.debug("Moving %s without its list %s: %s", video, list_id, err)
        return []
    ids = [video_id for video_id, _, _ in found]
    return ids[ids.index(video) + 1 :] if video in ids else []
