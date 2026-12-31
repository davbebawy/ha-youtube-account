"""Move what plays from one YouTube player to another, TV or panel."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from homeassistant.components.media_player import DOMAIN as MEDIA_PLAYER_DOMAIN
from homeassistant.const import ATTR_ENTITY_ID, STATE_UNAVAILABLE
from homeassistant.core import Context, HomeAssistant, State
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util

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
from .panel import WATCH_LATER, async_get_panel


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
    """Play the source's video, list and place on the target, pause the source.

    Without a source: the player that plays, else the last one paused.
    """
    players = [s for s in _players(hass) if s.entity_id != target]
    if source is not None:
        players = [s for s in players if s.entity_id == source]
    if not players:
        raise ServiceValidationError(
            translation_domain=DOMAIN, translation_key="nothing_to_move"
        )
    state = max(players, key=lambda s: (s.state != "paused", s.last_changed))

    async def call(domain: str, service: str, data: dict[str, Any]) -> None:
        await hass.services.async_call(
            domain, service, data, blocking=True, context=context
        )

    to_panel = async_get_panel(hass, target)
    from_panel = async_get_panel(hass, state.entity_id)
    check_reachable(hass, target)
    if to_panel is None and from_panel is None:
        await call(
            TV_PLATFORM,
            "transfer",
            {ATTR_ENTITY_ID: state.entity_id, "target": target},
        )
        return

    video: str = state.attributes["media_content_id"]
    extra: dict[str, Any] = {}
    if place := _place(hass, state):
        extra["position"] = place
    list_id = from_panel.state["list"] if from_panel else ""
    if to_panel is None:
        videos = [video, *await _rest_of_list(hass, list_id, video)]
        if list_id.startswith("RD"):
            extra["list_id"] = list_id
    elif from_panel is None:
        videos = [video, *queued_on(hass, state.entity_id)]
    else:
        videos = [video]
        if list_id:
            extra["list_id"] = list_id
    data: dict[str, Any] = {
        ATTR_ENTITY_ID: target,
        "media_content_type": "playlist" if len(videos) > 1 else "video",
        "media_content_id": ",".join(dict.fromkeys(videos)),
    }
    if extra:
        data["extra"] = extra
    await call(MEDIA_PLAYER_DOMAIN, "play_media", data)
    try:
        await call(
            MEDIA_PLAYER_DOMAIN, "media_pause", {ATTR_ENTITY_ID: state.entity_id}
        )
    except HomeAssistantError as err:
        # Moved already; pausing the first player is a courtesy.
        LOGGER.debug("Error pausing %s after the move: %s", state.entity_id, err)


def _place(hass: HomeAssistant, state: State) -> int:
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
