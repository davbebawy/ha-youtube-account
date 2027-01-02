"""Undo: a change to the account waits a moment, a Play can be taken back.

The wait runs here and not in the card, so a phone that locks loses nothing. An
action asks for it with an undo_id of its caller's making; the undo action
names the same one.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from homeassistant.components.media_player import (
    ATTR_MEDIA_CONTENT_ID,
    ATTR_MEDIA_CONTENT_TYPE,
    ATTR_MEDIA_EXTRA,
    DOMAIN as MEDIA_PLAYER_DOMAIN,
    SERVICE_PLAY_MEDIA,
    MediaType,
)
from homeassistant.const import ATTR_ENTITY_ID, SERVICE_MEDIA_PAUSE
from homeassistant.core import Context, HassJob, HomeAssistant, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.event import async_call_later
from homeassistant.util.hass_dict import HassKey

from .const import DOMAIN
from .follow import queued_on
from .move import TAKE_WAIT, async_shows, place_now
from .multiroom import async_group_members
from .panel import async_get_panel

# Seconds a change to the account waits for an undo; the card offers it as long.
UNDO_WAIT = 5
# Seconds a replaced video is kept; the card offers the undo for less.
REPLACED_KEEP = 30


@dataclass(frozen=True, slots=True)
class Replaced:
    """What a player had open before a Play took its place."""

    entity_id: str
    video: str
    paused: bool
    play_data: dict[str, Any]


@dataclass(slots=True)
class _Undo:
    """What can be undone now, by undo_id."""

    waiting: dict[str, asyncio.Event] = field(default_factory=dict)
    replaced: dict[str, Replaced] = field(default_factory=dict)


DATA_UNDO: HassKey[_Undo] = HassKey(f"{DOMAIN}_undo")


@callback
def _undos(hass: HomeAssistant) -> _Undo:
    return hass.data.setdefault(DATA_UNDO, _Undo())


async def async_undone(hass: HomeAssistant, undo_id: str | None) -> bool:
    """Wait for an undo; return whether it came. Without an undo_id: at once False."""
    if undo_id is None:
        return False
    waiting = _undos(hass).waiting
    event = waiting[undo_id] = asyncio.Event()
    try:
        async with asyncio.timeout(UNDO_WAIT):
            await event.wait()
    except TimeoutError:
        return event.is_set()
    finally:
        if waiting.get(undo_id) is event:
            del waiting[undo_id]
    return True


@callback
def async_open_on(hass: HomeAssistant, entity_id: str) -> Replaced | None:
    """Return what a player has open now, as the play that brings it back."""
    panel = async_get_panel(hass, entity_id)
    # A follower only shows what its leader plays.
    if panel is not None and (group := async_group_members(hass, panel)):
        entity_id = group[0]
        panel = async_get_panel(hass, entity_id)
    state = hass.states.get(entity_id)
    if state is None or state.state not in ("playing", "paused", "buffering"):
        return None
    video = state.attributes.get(ATTR_MEDIA_CONTENT_ID)
    if not video:
        return None
    videos = [video]
    extra: dict[str, Any] = {}
    if panel is None:
        videos += [v for v in queued_on(hass, entity_id) if v != video]
    elif panel.state["list"]:
        extra["list_id"] = panel.state["list"]
    if place := place_now(hass, state):
        extra["position"] = place
    play_data: dict[str, Any] = {
        ATTR_ENTITY_ID: entity_id,
        ATTR_MEDIA_CONTENT_TYPE: MediaType.PLAYLIST
        if len(videos) > 1
        else MediaType.VIDEO,
        ATTR_MEDIA_CONTENT_ID: ",".join(videos),
    }
    if extra:
        play_data[ATTR_MEDIA_EXTRA] = extra
    return Replaced(entity_id, video, state.state == "paused", play_data)


@callback
def async_keep(hass: HomeAssistant, undo_id: str, replaced: Replaced) -> None:
    """Keep what a Play took the place of for a short time."""
    kept = _undos(hass).replaced
    kept[undo_id] = replaced

    @callback
    def drop(_now: datetime) -> None:
        if kept.get(undo_id) is replaced:
            del kept[undo_id]

    async_call_later(hass, REPLACED_KEEP, HassJob(drop, cancel_on_shutdown=True))


async def async_undo(hass: HomeAssistant, undo_id: str, context: Context) -> None:
    """Stop a change that still waits, or bring back what a Play replaced."""
    undos = _undos(hass)
    if (event := undos.waiting.get(undo_id)) is not None:
        event.set()
        return
    if (replaced := undos.replaced.pop(undo_id, None)) is None:
        raise ServiceValidationError(
            translation_domain=DOMAIN, translation_key="undo_late"
        )
    await hass.services.async_call(
        MEDIA_PLAYER_DOMAIN,
        SERVICE_PLAY_MEDIA,
        replaced.play_data,
        blocking=True,
        context=context,
    )
    if replaced.paused and await async_shows(
        hass, replaced.entity_id, replaced.video, "playing", TAKE_WAIT
    ):
        await hass.services.async_call(
            MEDIA_PLAYER_DOMAIN,
            SERVICE_MEDIA_PAUSE,
            {ATTR_ENTITY_ID: replaced.entity_id},
            blocking=True,
            context=context,
        )
