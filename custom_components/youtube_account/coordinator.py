"""The YouTube account: home feed, Watch Later, and Mixes and playlists to play."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Coroutine, Iterable, Mapping
import contextlib
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta
from functools import wraps
from typing import TYPE_CHECKING, Any, Concatenate

from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import EVENT_STATE_CHANGED
from homeassistant.core import (
    CALLBACK_TYPE,
    Event,
    EventStateChangedData,
    HomeAssistant,
    State,
    callback,
)
from homeassistant.exceptions import ConfigEntryAuthFailed, HomeAssistantError
from homeassistant.helpers import entity_registry as er, issue_registry as ir
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.event import async_call_later
from homeassistant.helpers.storage import Store
from homeassistant.helpers.update_coordinator import (
    CoordinatorEntity,
    DataUpdateCoordinator,
    UpdateFailed,
)
from homeassistant.util import dt as dt_util

from . import youtube
from .const import (
    ACCOUNT_UNIQUE_ID,
    CONF_COOKIES,
    CONF_MIN_REFRESH,
    DEFAULT_MIN_REFRESH,
    DOMAIN,
    FEED_LIMIT,
    FEED_MAX,
    LOGGER,
    MUSIC_CHIP,
    PLAYER_PLATFORMS,
    PLAYLIST_LIMIT,
    WATCH_LATER_SETTLE,
    WATCHED_PERCENT,
)
from .follow import WatchLaterFollow
from .youtube import FeedItem, WatchLaterItem

if TYPE_CHECKING:
    from . import YouTubeAccountConfigEntry


# How much earlier than its player a TV's record of a stop may be written.
TV_STOP_MARGIN = timedelta(seconds=5)
# The last read, kept on disk so a restart need not read YouTube again.
CACHE_VERSION = 1


def _in_turn[**P, R](
    func: Callable[Concatenate[YouTubeAccountCoordinator, P], Coroutine[Any, Any, R]],
) -> Callable[Concatenate[YouTubeAccountCoordinator, P], Coroutine[Any, Any, R]]:
    """Run the account's calls to YouTube one at a time, in the order asked.

    Each starts from the cookies the last one left, and one that answers with a
    whole list cannot put back what another changed meanwhile. Never call one
    of these from another: the second would wait for the first forever.
    """

    @wraps(func)
    async def in_turn(
        self: YouTubeAccountCoordinator, *args: P.args, **kwargs: P.kwargs
    ) -> R:
        async with self.turn:
            return await func(self, *args, **kwargs)

    return in_turn


def cache_store(hass: HomeAssistant, entry_id: str) -> Store[dict[str, Any]]:
    """Return the store that keeps an account's last feed read."""
    return Store(hass, CACHE_VERSION, f"{DOMAIN}.feed_cache.{entry_id}", private=True)


@callback
def async_get_account(hass: HomeAssistant) -> YouTubeAccountCoordinator | None:
    """Return the loaded account, if one is set up."""
    for entry in hass.config_entries.async_entries(DOMAIN):
        if entry.state is ConfigEntryState.LOADED:
            return entry.runtime_data
    return None


@dataclass(frozen=True, slots=True)
class FeedState:
    """The home feed as last read."""

    items: tuple[FeedItem, ...] = ()
    updated_at: datetime | None = None
    shorts_hidden: int = 0
    # None until Watch Later was read once; a failed read keeps the last list.
    watch_later: tuple[WatchLaterItem, ...] | None = None
    # The token of the feed's next page; None at its end or past FEED_MAX.
    more: str | None = None


@dataclass(frozen=True, slots=True)
class MusicState:
    """The music part of the home feed as last read; kept in memory only."""

    items: tuple[FeedItem, ...]
    updated_at: datetime
    more: str | None


class YouTubeAccountCoordinator(DataUpdateCoordinator[FeedState]):
    """Reads the home feed when asked; never on a timer."""

    config_entry: YouTubeAccountConfigEntry

    def __init__(self, hass: HomeAssistant, entry: YouTubeAccountConfigEntry) -> None:
        """Initialize the coordinator."""
        super().__init__(
            hass,
            LOGGER,
            config_entry=entry,
            name=DOMAIN,
            update_interval=None,
            always_update=False,
        )
        self.signed_in = True
        # The newest read of the home feed failed: the lists are from before it.
        self.read_failed = False
        self.music: MusicState | None = None
        self.turn = asyncio.Lock()
        self._refreshing = asyncio.Lock()
        # Videos marked watched or not interesting here; later reads leave them out
        # too, in case YouTube keeps them in the feed for a while.
        self._off_feed: set[str] = set()
        # When a player last left a video whose place in the lists is older than that.
        self._played: dict[str, datetime] = {}
        # The second a wall panel left it at; a TV has its own record.
        self._places: dict[str, int] = {}
        self.follow = WatchLaterFollow(hass, self)
        self._cache = cache_store(hass, entry.entry_id)
        self.async_add_listener(self._save_cache)

    async def async_load_cache(self) -> bool:
        """Start from the last read on disk; True when it is new enough.

        "New enough" is the min_refresh option, so a restart reads YouTube
        only when the feed card would have. An older one is used too, until
        YouTube was read.
        """
        stored = await self._cache.async_load()
        if not stored:
            return False
        try:
            state = FeedState(
                items=tuple(FeedItem(**i) for i in stored["items"]),
                updated_at=dt_util.parse_datetime(stored["updated_at"]),
                shorts_hidden=stored.get("shorts_hidden", 0),
                watch_later=None
                if stored.get("watch_later") is None
                else tuple(WatchLaterItem(**i) for i in stored["watch_later"]),
                more=stored.get("more"),
            )
        except KeyError, TypeError, ValueError:
            # Written by another version: read YouTube instead.
            return False
        if state.updated_at is None:
            return False
        self._played = {
            video_id: left
            for video_id, value in (stored.get("played") or {}).items()
            if (left := dt_util.parse_datetime(value)) is not None
        }
        self._places = {
            video_id: place
            for video_id, place in (stored.get("places") or {}).items()
            if video_id in self._played
        }
        self.async_set_updated_data(state)
        return dt_util.utcnow() - state.updated_at < self.min_refresh

    def _cache_data(self) -> dict[str, Any] | None:
        data = self.data
        if data is None or data.updated_at is None:
            return None
        return {
            "items": [asdict(i) for i in data.items],
            "updated_at": data.updated_at.isoformat(),
            "shorts_hidden": data.shorts_hidden,
            "watch_later": None
            if data.watch_later is None
            else [asdict(i) for i in data.watch_later],
            "more": data.more,
            "played": {v: left.isoformat() for v, left in self._played.items()},
            "places": self._places,
        }

    @callback
    def _save_cache(self) -> None:
        if self.data is not None and self.data.updated_at is not None:
            self._cache.async_delay_save(lambda: self._cache_data() or {}, 1)

    async def async_shutdown(self) -> None:
        """Write the last read now, so a reload (an options change) starts from it."""
        await super().async_shutdown()
        await self.follow.async_save()
        if (data := self._cache_data()) is not None:
            await self._cache.async_save(data)

    @property
    def cookies(self) -> str:
        """Return the account's cookies.txt."""
        return self.config_entry.data[CONF_COOKIES]

    @_in_turn
    async def _async_update_data(self) -> FeedState:
        # Until it is done: last_update_success turns true at any change of the lists.
        self.read_failed = True
        try:
            items, refreshed, shorts, more = await self.hass.async_add_executor_job(
                youtube.fetch_feed_page, self.cookies, FEED_LIMIT
            )
        except youtube.SignedOut as err:
            self._set_signed_in(False)
            raise ConfigEntryAuthFailed(
                translation_domain=DOMAIN, translation_key="signed_out"
            ) from err
        except youtube.YouTubeError as err:
            self._note_page("home_feed", err)
            raise UpdateFailed(
                translation_domain=DOMAIN,
                translation_key="feed_failed",
                translation_placeholders={"error": str(err)},
            ) from err
        self._note_page("home_feed")
        watch_later = self.data.watch_later if self.data else None
        try:
            later, refreshed = await self.hass.async_add_executor_job(
                youtube.fetch_watch_later, refreshed
            )
            self._note_page("watch_later")
            watch_later = tuple(later)
            self._played.clear()
            self._places.clear()
        except youtube.YouTubeError as err:
            LOGGER.warning("Error reading Watch Later: %s", err)
            self._note_page("watch_later", err)
            # The old list stays, so its places stay old too.
            kept = {item.id for item in watch_later or ()}
            self._played = {v: at for v, at in self._played.items() if v in kept}
            self._places = {v: at for v, at in self._places.items() if v in kept}
        self._set_signed_in(True)
        self._store_cookies(refreshed)
        self.read_failed = False
        return FeedState(
            self._on_feed(items), dt_util.utcnow(), shorts, watch_later, more
        )

    @callback
    def _note_page(self, page: str, err: youtube.YouTubeError | None = None) -> None:
        """Show a repair while YouTube's page has nothing this version can read.

        Another error, such as no connection, says nothing about the page.
        """
        issue_id = f"page_changed_{page}"
        if err is None:
            ir.async_delete_issue(self.hass, DOMAIN, issue_id)
        elif isinstance(err, youtube.PageChanged):
            ir.async_create_issue(
                self.hass,
                DOMAIN,
                issue_id,
                is_fixable=False,
                severity=ir.IssueSeverity.WARNING,
                translation_key="page_changed",
                translation_placeholders={"error": str(err)},
            )

    @_in_turn
    async def async_load_more(self) -> None:
        """Add the feed's next page to the items; nothing at the end of the feed."""
        if self.data is None or self.data.more is None:
            return
        items, shorts, more = await self._async_read_page(self.data.more)
        known = {item.id for item in self.data.items}
        added = [item for item in items if item.id not in known]
        merged = (*self.data.items, *self._on_feed(added))[:FEED_MAX]
        self.async_set_updated_data(
            replace(
                self.data,
                items=merged,
                shorts_hidden=self.data.shorts_hidden + shorts,
                more=more if len(merged) < FEED_MAX else None,
            )
        )

    @_in_turn
    async def async_music_feed(
        self, max_age: timedelta | None = None, more: bool = False
    ) -> MusicState:
        """Return the home feed's Music filter; more adds its next page.

        Read from YouTube when none was read yet, when the last read is older
        than max_age (raised to the minimum time between reads), or always
        without max_age. Nothing else reads it.
        """
        music = self.music
        if music is not None and more:
            if music.more is None:
                return music
            items, _, token = await self._async_read_page(music.more)
            known = {item.id for item in music.items}
            merged = (*music.items, *(i for i in items if i.id not in known))
            token = token if len(merged) < FEED_MAX else None
            self.music = MusicState(merged[:FEED_MAX], music.updated_at, token)
        elif (
            music is None
            or max_age is None
            or dt_util.utcnow() - music.updated_at >= max(max_age, self.min_refresh)
        ):
            items, _, token = await self._async_read_page(None, MUSIC_CHIP)
            self.music = MusicState(tuple(items), dt_util.utcnow(), token)
        assert self.music is not None  # noqa: S101
        return replace(self.music, items=self._on_feed(self.music.items))

    async def _async_read_page(
        self, token: str | None, chip: str | None = None
    ) -> tuple[list[FeedItem], int, str | None]:
        """Read one part of the feed: its items, the Shorts left out, the next token."""
        try:
            items, refreshed, shorts, more = await self.hass.async_add_executor_job(
                youtube.fetch_feed_page,
                self.cookies,
                FEED_LIMIT,
                token,
                *((chip,) if chip else ()),
            )
        except youtube.SignedOut as err:
            self._set_signed_in(False)
            self.config_entry.async_start_reauth(self.hass)
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="signed_out"
            ) from err
        except youtube.YouTubeError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="feed_failed",
                translation_placeholders={"error": str(err)},
            ) from err
        self._set_signed_in(True)
        self._store_cookies(refreshed)
        return items, shorts, more

    @callback
    def _store_cookies(self, refreshed: str) -> None:
        if refreshed != self.cookies:
            # YouTube refreshes some cookies on each visit; keeping them makes
            # the session last longer.
            self.hass.config_entries.async_update_entry(
                self.config_entry,
                data={**self.config_entry.data, CONF_COOKIES: refreshed},
            )

    def _on_feed(self, items: Iterable[FeedItem]) -> tuple[FeedItem, ...]:
        return tuple(item for item in items if item.id not in self._off_feed)

    @callback
    def _take_off_feed(self, video_ids: Iterable[str]) -> None:
        self._off_feed.update(video_ids)
        if self.data is not None:
            self.async_set_updated_data(
                replace(self.data, items=self._on_feed(self.data.items))
            )

    def find_dismissal(self, video_id: str, channel: bool) -> tuple[str, set[str]]:
        """Return the token that dismisses a tile, and the videos that leave with it.

        Both lists are looked through, as both show tiles with a menu. For the
        channel, every video of it on them leaves.
        """
        items = [
            *(self.data.items if self.data else ()),
            *(self.music.items if self.music else ()),
        ]
        item = next((i for i in items if i.id == video_id), None)
        token = item and (item.dismiss_channel if channel else item.dismiss)
        if item is None or not token:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="no_dismissal",
                translation_placeholders={"video_id": video_id},
            )
        if channel and item.channel:
            return token, {
                i.id for i in items if i.kind == "video" and i.channel == item.channel
            }
        return token, {video_id}

    async def async_dismiss(self, token: str, video_ids: set[str]) -> None:
        """Tell YouTube a video or channel is not interesting; drop its videos."""
        await self._async_account_call(
            youtube.send_feedback, token, failed="dismiss_failed"
        )
        self._take_off_feed(video_ids)

    @_in_turn
    async def async_mark_watched(self, video_id: str) -> None:
        """Mark a video watched on the account and drop it from the feed."""
        try:
            refreshed = await self.hass.async_add_executor_job(
                youtube.mark_watched, self.cookies, video_id
            )
        except youtube.SignedOut as err:
            self._set_signed_in(False)
            self.config_entry.async_start_reauth(self.hass)
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="signed_out"
            ) from err
        except youtube.YouTubeError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="mark_watched_failed",
                translation_placeholders={"video_id": video_id, "error": str(err)},
            ) from err
        self._set_signed_in(True)
        self._store_cookies(refreshed)
        self._take_off_feed([video_id])

    @_in_turn
    async def async_add_to_watch_later(self, video_id: str) -> None:
        """Save a video to Watch Later on the account."""
        try:
            items, refreshed = await self.hass.async_add_executor_job(
                youtube.add_to_watch_later, self.cookies, video_id
            )
        except youtube.SignedOut as err:
            self._set_signed_in(False)
            self.config_entry.async_start_reauth(self.hass)
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="signed_out"
            ) from err
        except youtube.YouTubeError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="watch_later_failed",
                translation_placeholders={"error": str(err)},
            ) from err
        self._set_signed_in(True)
        self._store_cookies(refreshed)
        # A list without the video was not read right: the old one stays.
        if self.data is not None and any(item.id == video_id for item in items):
            self.async_set_updated_data(replace(self.data, watch_later=tuple(items)))

    @callback
    def async_follow_tvs(self) -> CALLBACK_TYPE:
        """Read Watch Later again when a Watch Later video stops on a TV.

        The TV moves the video's watched bar on YouTube; the list keeps the old
        one until read again. One read per video, a few seconds after it
        stopped or another video started. Returns the function that stops it.
        """
        registry = er.async_get(self.hass)
        timer: CALLBACK_TYPE | None = None

        @callback
        def is_tv(data: EventStateChangedData) -> bool:
            entry = registry.async_get(data["entity_id"])
            return (
                entry is not None
                and entry.platform in PLAYER_PLATFORMS
                and entry.domain == "media_player"
            )

        @callback
        def changed(event: Event[EventStateChangedData]) -> None:
            nonlocal timer
            old, new = event.data["old_state"], event.data["new_state"]
            left = old.attributes.get("media_content_id") if old else None
            if left and (new is None or new.attributes.get("media_content_id") != left):
                self._played[left] = dt_util.utcnow()
                entity = registry.async_get(event.data["entity_id"])
                panel = entity is not None and entity.platform == DOMAIN
                if panel and (place := self.place_of(old)) is not None:
                    self._places[left] = place
                else:
                    self._places.pop(left, None)
                self._save_cache()
            if old is None or old.state not in ("playing", "paused"):
                return
            video = old.attributes.get("media_content_id")
            if not video or not self._in_watch_later(video):
                return
            if (
                new is not None
                and new.state in ("playing", "paused")
                and new.attributes.get("media_content_id") == video
            ):
                return
            if timer is not None:
                timer()
            timer = async_call_later(self.hass, WATCH_LATER_SETTLE, due)

        async def due(_now: datetime) -> None:
            nonlocal timer
            timer = None
            await self.async_refresh_watch_later()

        unsub = self.hass.bus.async_listen(
            EVENT_STATE_CHANGED, changed, event_filter=is_tv
        )

        @callback
        def stop() -> None:
            unsub()
            if timer is not None:
                timer()

        return stop

    @callback
    def async_start_at(self, video_id: str) -> int | None:
        """Return the second to play a video from, None when not known.

        From the last read of Watch Later or the home feed, or from where a TV
        stopped it since then: the lists only learn that at their next read.
        """
        data = self.data
        if data is None:
            return None
        music = self.music.items if self.music else ()
        item = next(
            (
                i
                for i in (*(data.watch_later or ()), *data.items, *music)
                if i.id == video_id
            ),
            None,
        )
        # A live stream has no length; it starts where the TV decides.
        if item is not None and item.duration is None:
            return None
        if (tv := self._open_on_tv(video_id)) is not None:
            return self.place_of(tv)
        left = self._played.get(video_id)
        since = data.updated_at
        if left is not None:
            # The TV's own record of the stop is written at the same moment.
            since = left - TV_STOP_MARGIN
        if (stopped := self._tv_stop(video_id, since)) is not None:
            return self._tv_place(stopped.attributes, "position", "duration")
        if left is not None:
            return self._places.get(video_id)
        if item is None:
            return None
        return youtube.start_at(item)

    def _tv_states(self, domain: str, key: str, video_id: str) -> list[State]:
        """Return the TVs' entities of a domain that show the video under key."""
        states = [
            self.hass.states.get(entity.entity_id)
            for entity in er.async_get(self.hass).entities.values()
            if entity.platform in PLAYER_PLATFORMS and entity.domain == domain
        ]
        return [
            s for s in states if s is not None and s.attributes.get(key) == video_id
        ]

    def _open_on_tv(self, video_id: str) -> State | None:
        """Return the player that has the video open, the playing one first."""
        players = self._tv_states("media_player", "media_content_id", video_id)
        return min(players, key=lambda s: s.state != "playing", default=None)

    def _tv_stop(self, video_id: str, since: datetime | None) -> State | None:
        """Return the last record of a TV stopping the video, if after since."""
        stops = [
            (at, state)
            for state in self._tv_states("sensor", "video_id", video_id)
            if (at := dt_util.parse_datetime(str(state.attributes.get("stopped_at"))))
            and (since is None or at > since)
        ]
        return max(stops, key=lambda stop: stop[0])[1] if stops else None

    @staticmethod
    def _tv_place(
        attributes: Mapping[str, Any],
        position_key: str,
        duration_key: str,
        playing: State | None = None,
    ) -> int | None:
        """Return the second a TV reports: 0 past the end mark, None unknown.

        A TV reports no position, or 0, during an ad.
        """
        position = attributes.get(position_key)
        if not position:
            return None
        at = attributes.get("media_position_updated_at")
        if playing and playing.state == "playing" and isinstance(at, datetime):
            speed = float(attributes.get("speed") or 1)
            position += max((dt_util.utcnow() - at).total_seconds(), 0) * speed
        duration = attributes.get(duration_key)
        if duration and position * 100 > duration * youtube.FINISHED_PERCENT:
            return 0
        return round(position)

    @classmethod
    def place_of(cls, player: State) -> int | None:
        """Return the second a player is at now, None when unknown."""
        return cls._tv_place(
            player.attributes, "media_position", "media_duration", player
        )

    def all_in_watch_later(self, video_ids: list[str]) -> bool:
        """Return whether every one of these is in Watch Later as last read."""
        return all(self._in_watch_later(video_id) for video_id in video_ids)

    def watch_later_after(self, video_id: str) -> list[str]:
        """Return the unwatched Watch Later videos after this one."""
        items = list((self.data.watch_later if self.data else None) or ())
        at = next((n for n, i in enumerate(items) if i.id == video_id), None)
        if at is None:
            return []
        left = [i.id for i in items[at + 1 :] if i.percent < WATCHED_PERCENT]
        return left[: PLAYLIST_LIMIT - 1]

    def _in_watch_later(self, video_id: str) -> bool:
        later = self.data.watch_later if self.data else None
        return any(item.id == video_id for item in later or ())

    async def async_move_in_watch_later(
        self, video_id: str, after_id: str | None
    ) -> None:
        """Move a Watch Later video after another one, or to the top."""
        items = await self._async_account_call(
            youtube.move_in_watch_later, video_id, after_id
        )
        if self.data is not None:
            self.async_set_updated_data(replace(self.data, watch_later=tuple(items)))

    async def async_refresh_watch_later(self) -> None:
        """Read Watch Later again (its watched bars), not the home feed."""
        try:
            items = await self._async_account_call(youtube.fetch_watch_later)
        except HomeAssistantError as err:
            LOGGER.warning("Error reading Watch Later: %s", err)
            return
        for item in items:
            self._played.pop(item.id, None)
            self._places.pop(item.id, None)
        if self.data is not None:
            self.async_set_updated_data(replace(self.data, watch_later=tuple(items)))

    @_in_turn
    async def _async_account_call(
        self,
        func: Callable[..., tuple[Any, str]],
        *args: Any,
        failed: str = "watch_later_failed",
    ) -> Any:
        """Run a call with the account's cookies and keep the new ones.

        failed is the message for an error.
        """
        try:
            result, refreshed = await self.hass.async_add_executor_job(
                func, self.cookies, *args
            )
        except youtube.SignedOut as err:
            self._set_signed_in(False)
            self.config_entry.async_start_reauth(self.hass)
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="signed_out"
            ) from err
        except youtube.YouTubeError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key=failed,
                translation_placeholders={"error": str(err)},
            ) from err
        self._set_signed_in(True)
        self._store_cookies(refreshed)
        return result

    @_in_turn
    async def async_remove_from_watch_later(
        self, video_ids: list[str] | None, min_percent: int | None
    ) -> list[str]:
        """Remove videos from Watch Later on the account; return the ids removed.

        video_ids names them; min_percent picks every video in the last read
        list watched that far or more.
        """
        if video_ids is None:
            listed = self.data.watch_later if self.data else None
            if listed is None:
                raise HomeAssistantError(
                    translation_domain=DOMAIN, translation_key="watch_later_unread"
                )
            video_ids = [i.id for i in listed if i.percent >= (min_percent or 0)]
        if not video_ids:
            return []
        try:
            removed, refreshed = await self.hass.async_add_executor_job(
                youtube.remove_from_watch_later, self.cookies, video_ids
            )
        except youtube.SignedOut as err:
            self._set_signed_in(False)
            self.config_entry.async_start_reauth(self.hass)
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key="signed_out"
            ) from err
        except youtube.YouTubeError as err:
            raise HomeAssistantError(
                translation_domain=DOMAIN,
                translation_key="watch_later_failed",
                translation_placeholders={"error": str(err)},
            ) from err
        self._set_signed_in(True)
        self._store_cookies(refreshed)
        self.follow.async_forget(removed)
        if self.data is not None and self.data.watch_later is not None:
            gone = set(removed)
            self.async_set_updated_data(
                replace(
                    self.data,
                    watch_later=tuple(
                        i for i in self.data.watch_later if i.id not in gone
                    ),
                )
            )
        return removed

    @callback
    def _set_signed_in(self, signed_in: bool) -> None:
        if signed_in != self.signed_in:
            self.signed_in = signed_in
            self.async_update_listeners()

    @property
    def min_refresh(self) -> timedelta:
        """Return the shortest time between automatic reads (an option)."""
        minutes = self.config_entry.options.get(CONF_MIN_REFRESH, DEFAULT_MIN_REFRESH)
        return timedelta(minutes=minutes)

    async def async_refresh_if_older(self, max_age: timedelta | None) -> None:
        """Read the feed again if it's older than max_age, or always if None.

        A max_age shorter than the min_refresh option is raised to it, so a
        card that opens often does not read the feed each time. Raises when the
        read fails; the last lists stay.
        """
        if max_age is not None:
            max_age = max(max_age, self.min_refresh)
        # The age is read after a refresh under way: cards opening together read once.
        async with self._refreshing:
            updated_at = self.data.updated_at if self.data else None
            if (
                max_age is None
                or updated_at is None
                or dt_util.utcnow() - updated_at >= max_age
            ):
                await self.async_refresh()
                if not self.last_update_success and self.last_exception:
                    raise self.last_exception

    async def async_read_old_cache(self) -> None:
        """Read YouTube after a start from an old cache; a failure shows on the card."""
        with contextlib.suppress(HomeAssistantError):
            await self.async_refresh_if_older(timedelta())

    async def async_expand(
        self, list_id: str, limit: int
    ) -> list[tuple[str, str | None, str | None]]:
        """Return the first videos of a Mix or playlist, signed in."""
        return await async_expand_list(self.hass, list_id, self.cookies, limit)


async def async_expand_list(
    hass: HomeAssistant, list_id: str, cookies: str | None, limit: int
) -> list[tuple[str, str | None, str | None]]:
    """Return the first videos of a Mix or playlist as (id, title, channel)."""
    try:
        return await hass.async_add_executor_job(
            youtube.expand_list, list_id, cookies, limit
        )
    except youtube.YouTubeError as err:
        raise HomeAssistantError(
            translation_domain=DOMAIN,
            translation_key="list_failed",
            translation_placeholders={"list_id": list_id, "error": str(err)},
        ) from err


class YouTubeAccountEntity(CoordinatorEntity[YouTubeAccountCoordinator]):
    """Entity of the YouTube account device."""

    _attr_has_entity_name = True

    def __init__(self, coordinator: YouTubeAccountCoordinator, key: str) -> None:
        """Initialize the entity."""
        super().__init__(coordinator)
        self._attr_unique_id = f"{ACCOUNT_UNIQUE_ID}_{key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, ACCOUNT_UNIQUE_ID)},
            translation_key="account",
            entry_type=DeviceEntryType.SERVICE,
        )

    @property
    def available(self) -> bool:
        """Stay there with the last read when a newer one fails."""
        return self.coordinator.data is not None
