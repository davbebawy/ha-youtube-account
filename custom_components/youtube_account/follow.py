"""Keep a TV's queue going with Watch Later: a video saved there joins its end."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from datetime import datetime
from typing import TYPE_CHECKING, Any

from homeassistant.components.media_player import (
    ATTR_MEDIA_CONTENT_ID,
    ATTR_MEDIA_CONTENT_TYPE,
    ATTR_MEDIA_ENQUEUE,
    DOMAIN as MEDIA_PLAYER_DOMAIN,
    SERVICE_PLAY_MEDIA,
    MediaPlayerEnqueue,
    MediaType,
)
from homeassistant.const import ATTR_ENTITY_ID, EVENT_STATE_CHANGED
from homeassistant.core import (
    CALLBACK_TYPE,
    Event,
    EventStateChangedData,
    HomeAssistant,
    callback,
)
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.event import async_call_later
from homeassistant.helpers.storage import Store

from .const import DOMAIN, FOLLOW_BURST, FOLLOW_IDLE, LOGGER, WATCHED_PERCENT

if TYPE_CHECKING:
    from .coordinator import YouTubeAccountCoordinator

STORE_VERSION = 1


def follow_store(hass: HomeAssistant, entry_id: str) -> Store[dict[str, Any]]:
    """Return the store that keeps which TV follows Watch Later."""
    return Store(hass, STORE_VERSION, f"{DOMAIN}.follow.{entry_id}", private=True)


def last_watched(hass: HomeAssistant, entity_id: str) -> Mapping[str, Any]:
    """Return a TV's own record of what it plays, from its last watched sensor."""
    registry = er.async_get(hass)
    tv = registry.async_get(entity_id)
    if tv is None or tv.config_entry_id is None:
        return {}
    for entity in er.async_entries_for_config_entry(registry, tv.config_entry_id):
        state = hass.states.get(entity.entity_id)
        if (
            entity.domain == "sensor"
            and state is not None
            and isinstance(state.attributes.get("queue"), list)
        ):
            return state.attributes
    return {}


def queued_on(hass: HomeAssistant, entity_id: str) -> list[str]:
    """Return what still waits in a TV's queue."""
    record = last_watched(hass, entity_id)
    queue = record.get("queue") or []
    left = record.get("queue_left") or 0
    return list(queue[len(queue) - left :])


class WatchLaterFollow:
    """Queues new Watch Later videos on one TV while it plays.

    Ends by itself once the TV has had no video for FOLLOW_IDLE seconds, so a
    video saved the next day does not land in another evening's queue.
    """

    def __init__(self, hass: HomeAssistant, account: YouTubeAccountCoordinator) -> None:
        """Initialize, following nothing."""
        self.hass = hass
        self.account = account
        self.tv: str | None = None
        # Videos the TV was given, or that were there when following began.
        self._known: set[str] = set()
        self._lock = asyncio.Lock()
        self._idle: CALLBACK_TYPE | None = None
        self._loaded = False
        self._store = follow_store(hass, account.config_entry.entry_id)

    async def async_start(self) -> CALLBACK_TYPE:
        """Go on where a restart left off; return the function that stops it."""
        stored = await self._store.async_load()
        self._loaded = True
        if stored:
            self.tv = stored.get("tv")
            self._known = set(stored.get("known") or ())
            self._watch_idle()

        @callback
        def changed(event: Event[EventStateChangedData]) -> None:
            self._watch_idle()
            self._sync_soon()

        @callback
        def is_tv(data: EventStateChangedData) -> bool:
            return data["entity_id"] == self.tv

        unsubs = [
            self.account.async_add_listener(self._sync_soon),
            self.hass.bus.async_listen(
                EVENT_STATE_CHANGED, changed, event_filter=is_tv
            ),
        ]

        @callback
        def stop() -> None:
            for unsub in unsubs:
                unsub()
            self._cancel_idle()

        return stop

    @callback
    def async_follow(self, entity_id: str) -> None:
        """Follow on a TV from here on; what is in the list now is the caller's."""
        self.tv = entity_id
        self._known = {item.id for item in self._items()}
        self._watch_idle()
        self._changed()

    @callback
    def async_unfollow(self) -> None:
        """Stop following; the queue stays as it is."""
        if self.tv is None:
            return
        self.tv = None
        self._known = set()
        self._cancel_idle()
        self._changed()

    @callback
    def async_forget(self, video_ids: list[str]) -> None:
        """Queue these again if they are saved again: they left Watch Later."""
        self._known.difference_update(video_ids)

    def _items(self) -> tuple[Any, ...]:
        data = self.account.data
        return (data.watch_later if data else None) or ()

    def _playing(self) -> str | None:
        """Return the video the TV has open."""
        state = self.hass.states.get(self.tv) if self.tv else None
        return state.attributes.get(ATTR_MEDIA_CONTENT_ID) if state else None

    @callback
    def _changed(self) -> None:
        self._store.async_delay_save(self._stored, 1)
        self.account.async_update_listeners()

    def _stored(self) -> dict[str, Any]:
        return {"tv": self.tv, "known": sorted(self._known)}

    async def async_save(self) -> None:
        """Write the state now, so a reload goes on from it.

        Not before it was loaded: a setup that failed would wipe it.
        """
        if self._loaded:
            await self._store.async_save(self._stored())

    @callback
    def _cancel_idle(self) -> None:
        if self._idle is not None:
            self._idle()
            self._idle = None

    @callback
    def _watch_idle(self) -> None:
        """Count down while the TV has no video open."""
        if self.tv is None or self._playing():
            self._cancel_idle()
        elif self._idle is None:

            @callback
            def due(_now: datetime) -> None:
                self._idle = None
                self.async_unfollow()

            self._idle = async_call_later(self.hass, FOLLOW_IDLE, due)

    def _new(self) -> list[str]:
        return [
            item.id
            for item in self._items()
            if item.id not in self._known and item.percent < WATCHED_PERCENT
        ]

    @callback
    def _sync_soon(self) -> None:
        if self.tv is not None and self._playing() and self._new():
            self.account.config_entry.async_create_task(
                self.hass, self._async_sync(), f"{DOMAIN} follow Watch Later"
            )

    async def _async_sync(self) -> None:
        """Add what is new to the end of the TV's queue."""
        async with self._lock:
            tv, playing, new = self.tv, self._playing(), self._new()
            if tv is None or not playing or not new:
                return
            # Known before the call, so a change during it does not send twice.
            self._known.update(new)
            if len(new) > FOLLOW_BURST:
                # Nobody saves this many at once: the list was read short before.
                LOGGER.debug("Watch Later grew by %s at once; not queued", len(new))
                self._changed()
                return
            skip = {playing, *queued_on(self.hass, tv)}
            videos = [video_id for video_id in new if video_id not in skip]
            try:
                if videos:
                    await self.hass.services.async_call(
                        MEDIA_PLAYER_DOMAIN,
                        SERVICE_PLAY_MEDIA,
                        {
                            ATTR_ENTITY_ID: tv,
                            ATTR_MEDIA_CONTENT_TYPE: MediaType.PLAYLIST,
                            ATTR_MEDIA_CONTENT_ID: ",".join(videos),
                            ATTR_MEDIA_ENQUEUE: MediaPlayerEnqueue.ADD,
                        },
                        blocking=True,
                    )
            except HomeAssistantError as err:
                # Tried again at the TV's or the list's next change.
                self._known.difference_update(new)
                LOGGER.warning("Could not queue from Watch Later on %s: %s", tv, err)
                return
        self._changed()
