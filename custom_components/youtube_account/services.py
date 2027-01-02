"""Actions: play on a TV, refresh the home feed, mark watched, Watch Later."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

import voluptuous as vol

from homeassistant.components.media_player import (
    ATTR_MEDIA_CONTENT_ID,
    ATTR_MEDIA_CONTENT_TYPE,
    ATTR_MEDIA_ENQUEUE,
    ATTR_MEDIA_EXTRA,
    DOMAIN as MEDIA_PLAYER_DOMAIN,
    SERVICE_PLAY_MEDIA,
    MediaPlayerEnqueue,
    MediaType,
)
from homeassistant.const import ATTR_ENTITY_ID
from homeassistant.core import (
    HomeAssistant,
    ServiceCall,
    ServiceResponse,
    SupportsResponse,
    callback,
)
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv, entity_registry as er

from . import youtube
from .const import DOMAIN, MIX_LIMIT, PLAYER_PLATFORMS, PLAYLIST_LIMIT, TV_PLATFORM
from .coordinator import YouTubeAccountCoordinator, async_expand_list, async_get_account
from .move import async_move, check_reachable
from .panel import async_get_panel
from .undo import async_keep, async_open_on, async_undo, async_undone

SERVICE_PLAY = "play"
SERVICE_MOVE = "move"
SERVICE_REFRESH_FEED = "refresh_feed"
SERVICE_LOAD_MORE = "load_more"
SERVICE_MUSIC_FEED = "music_feed"
SERVICE_MARK_WATCHED = "mark_watched"
SERVICE_REMOVE_FROM_WATCH_LATER = "remove_from_watch_later"
SERVICE_ADD_TO_WATCH_LATER = "add_to_watch_later"
SERVICE_MOVE_IN_WATCH_LATER = "move_in_watch_later"
SERVICE_FOLLOW_WATCH_LATER = "follow_watch_later"
SERVICE_NOT_INTERESTED = "not_interested"
SERVICE_UNDO = "undo"
ATTR_AFTER = "after"
ATTR_CHANNEL = "channel"
ATTR_FOLLOW = "follow"
ATTR_MEDIA = "media"
ATTR_TARGET = "target"
ATTR_UNDO_ID = "undo_id"
ATTR_VIDEO = "video"
ATTR_MAX_AGE = "max_age"
ATTR_MORE = "more"
ATTR_VIDEOS = "videos"
ATTR_MIN_PERCENT = "min_percent"
# What a YouTube on TV player takes with a list: the TV's id for it, so a
# Mix keeps going after the videos sent.
EXTRA_LIST_ID = "list_id"
# The second the first video starts from.
EXTRA_POSITION = "position"

_UNDO_ID = vol.All(cv.string, vol.Length(min=1, max=64))

PLAY_SCHEMA = vol.Schema(
    {
        vol.Optional(ATTR_UNDO_ID): _UNDO_ID,
        vol.Required(ATTR_ENTITY_ID): cv.entity_id,
        vol.Required(ATTR_MEDIA): cv.string,
        vol.Optional(ATTR_MEDIA_ENQUEUE): vol.Coerce(MediaPlayerEnqueue),
    }
)
MOVE_TO_SCHEMA = vol.Schema(
    {
        vol.Optional(ATTR_ENTITY_ID): cv.entity_id,
        vol.Required(ATTR_TARGET): cv.entity_id,
    }
)
FOLLOW_SCHEMA = vol.Schema(
    {
        vol.Required(ATTR_ENTITY_ID): cv.entity_id,
        vol.Optional(ATTR_FOLLOW, default=True): cv.boolean,
    }
)
REFRESH_SCHEMA = vol.Schema({vol.Optional(ATTR_MAX_AGE): cv.positive_int})
MUSIC_FEED_SCHEMA = REFRESH_SCHEMA.extend(
    {vol.Optional(ATTR_MORE, default=False): cv.boolean}
)
VIDEO_SCHEMA = vol.Schema({vol.Required(ATTR_VIDEO): cv.string})
MARK_WATCHED_SCHEMA = VIDEO_SCHEMA.extend({vol.Optional(ATTR_UNDO_ID): _UNDO_ID})
NOT_INTERESTED_SCHEMA = MARK_WATCHED_SCHEMA.extend(
    {vol.Optional(ATTR_CHANNEL, default=False): cv.boolean}
)
UNDO_SCHEMA = vol.Schema({vol.Required(ATTR_UNDO_ID): _UNDO_ID})
MOVE_SCHEMA = vol.Schema(
    {vol.Required(ATTR_VIDEO): cv.string, vol.Optional(ATTR_AFTER): cv.string}
)
REMOVE_FROM_WATCH_LATER_SCHEMA = vol.All(
    vol.Schema(
        {
            vol.Optional(ATTR_UNDO_ID): _UNDO_ID,
            vol.Optional(ATTR_VIDEOS): vol.All(cv.ensure_list, [cv.string]),
            vol.Optional(ATTR_MIN_PERCENT): vol.All(
                vol.Coerce(int), vol.Range(min=1, max=100)
            ),
        }
    ),
    cv.has_at_least_one_key(ATTR_VIDEOS, ATTR_MIN_PERCENT),
)


@callback
def async_setup_services(hass: HomeAssistant) -> None:  # noqa: PLR0915
    """Register the integration's actions."""

    async def play(call: ServiceCall) -> None:
        entity_id = call.data[ATTR_ENTITY_ID]
        _check_player(hass, entity_id)
        enqueue = call.data.get(ATTR_MEDIA_ENQUEUE)
        panel = async_get_panel(hass, entity_id)
        check_reachable(hass, entity_id)
        data = await async_play_data(
            hass,
            call.data[ATTR_MEDIA],
            enqueue,
            # A panel opens a list itself, but its queue takes videos only.
            expand=panel is None or enqueue == MediaPlayerEnqueue.ADD,
        )
        undo_id = call.data.get(ATTR_UNDO_ID)
        replaces = enqueue in (
            None,
            MediaPlayerEnqueue.PLAY,
            MediaPlayerEnqueue.REPLACE,
        )
        replaced = async_open_on(hass, entity_id) if undo_id and replaces else None
        await hass.services.async_call(
            MEDIA_PLAYER_DOMAIN,
            SERVICE_PLAY_MEDIA,
            {ATTR_ENTITY_ID: entity_id, **data},
            blocking=True,
            context=call.context,
        )
        if undo_id and replaced is not None:
            async_keep(hass, undo_id, replaced)

    async def undo(call: ServiceCall) -> None:
        await async_undo(hass, call.data[ATTR_UNDO_ID], call.context)

    async def move(call: ServiceCall) -> None:
        for entity_id in (call.data.get(ATTR_ENTITY_ID), call.data[ATTR_TARGET]):
            if entity_id is not None:
                _check_player(hass, entity_id)
        await async_move(
            hass, call.data.get(ATTR_ENTITY_ID), call.data[ATTR_TARGET], call.context
        )

    async def follow_watch_later(call: ServiceCall) -> None:
        entity_id = call.data[ATTR_ENTITY_ID]
        _check_player(hass, entity_id, (TV_PLATFORM,))
        follow = _account(hass).follow
        if call.data[ATTR_FOLLOW]:
            follow.async_follow(entity_id)
        elif follow.tv == entity_id:
            follow.async_unfollow()

    async def refresh_feed(call: ServiceCall) -> None:
        account = _account(hass)
        max_age = call.data.get(ATTR_MAX_AGE)
        await account.async_refresh_if_older(
            timedelta(seconds=max_age) if max_age is not None else None
        )

    async def load_more(call: ServiceCall) -> None:
        await _account(hass).async_load_more()

    async def music_feed(call: ServiceCall) -> ServiceResponse:
        max_age = call.data.get(ATTR_MAX_AGE)
        music = await _account(hass).async_music_feed(
            timedelta(seconds=max_age) if max_age is not None else None,
            call.data[ATTR_MORE],
        )
        return {
            "items": [item.as_dict() for item in music.items],
            "updated_at": music.updated_at.isoformat(),
            "more": music.more is not None,
        }

    # An entry reloaded during the wait has a new account: the one to change then.
    async def mark_watched(call: ServiceCall) -> None:
        account = _account(hass)
        video_id = _video_id(call.data[ATTR_VIDEO])
        if not await async_undone(hass, call.data.get(ATTR_UNDO_ID)):
            await (async_get_account(hass) or account).async_mark_watched(video_id)

    async def not_interested(call: ServiceCall) -> None:
        account = _account(hass)
        # Found before the wait: a read meanwhile can take the tile away.
        token, video_ids = account.find_dismissal(
            _video_id(call.data[ATTR_VIDEO]), call.data[ATTR_CHANNEL]
        )
        if not await async_undone(hass, call.data.get(ATTR_UNDO_ID)):
            await (async_get_account(hass) or account).async_dismiss(token, video_ids)

    async def add_to_watch_later(call: ServiceCall) -> None:
        account = _account(hass)
        await account.async_add_to_watch_later(_video_id(call.data[ATTR_VIDEO]))

    async def move_in_watch_later(call: ServiceCall) -> None:
        account = _account(hass)
        after = call.data.get(ATTR_AFTER)
        await account.async_move_in_watch_later(
            _video_id(call.data[ATTR_VIDEO]), _video_id(after) if after else None
        )

    async def remove_from_watch_later(call: ServiceCall) -> ServiceResponse:
        account = _account(hass)
        video_ids = None
        if ATTR_VIDEOS in call.data:
            video_ids = [_video_id(video) for video in call.data[ATTR_VIDEOS]]
        if await async_undone(hass, call.data.get(ATTR_UNDO_ID)):
            return {"removed": []}
        account = async_get_account(hass) or account
        removed = await account.async_remove_from_watch_later(
            video_ids, call.data.get(ATTR_MIN_PERCENT)
        )
        return {"removed": removed}

    hass.services.async_register(DOMAIN, SERVICE_PLAY, play, PLAY_SCHEMA)
    hass.services.async_register(
        DOMAIN,
        SERVICE_MUSIC_FEED,
        music_feed,
        MUSIC_FEED_SCHEMA,
        supports_response=SupportsResponse.ONLY,
    )
    hass.services.async_register(DOMAIN, SERVICE_MOVE, move, MOVE_TO_SCHEMA)
    hass.services.async_register(
        DOMAIN, SERVICE_REFRESH_FEED, refresh_feed, REFRESH_SCHEMA
    )
    hass.services.async_register(
        DOMAIN, SERVICE_FOLLOW_WATCH_LATER, follow_watch_later, FOLLOW_SCHEMA
    )
    hass.services.async_register(DOMAIN, SERVICE_LOAD_MORE, load_more)
    hass.services.async_register(
        DOMAIN, SERVICE_MARK_WATCHED, mark_watched, MARK_WATCHED_SCHEMA
    )
    hass.services.async_register(
        DOMAIN, SERVICE_NOT_INTERESTED, not_interested, NOT_INTERESTED_SCHEMA
    )
    hass.services.async_register(DOMAIN, SERVICE_UNDO, undo, UNDO_SCHEMA)
    hass.services.async_register(
        DOMAIN, SERVICE_ADD_TO_WATCH_LATER, add_to_watch_later, VIDEO_SCHEMA
    )
    hass.services.async_register(
        DOMAIN, SERVICE_MOVE_IN_WATCH_LATER, move_in_watch_later, MOVE_SCHEMA
    )
    hass.services.async_register(
        DOMAIN,
        SERVICE_REMOVE_FROM_WATCH_LATER,
        remove_from_watch_later,
        REMOVE_FROM_WATCH_LATER_SCHEMA,
        supports_response=SupportsResponse.OPTIONAL,
    )


async def async_play_data(
    hass: HomeAssistant,
    media: str,
    enqueue: MediaPlayerEnqueue | None,
    *,
    expand: bool = True,
) -> dict[str, Any]:
    """Return the play_media data for a video, Mix or playlist id or link.

    A comma list of video ids goes as one list. Played now, a video or a
    list's first video starts where the account left it: at 0 unwatched or
    finished, else at its resume point. No position is sent for a Mix, or when
    the account does not know it: a list then starts at 0, a video where the TV
    decides.

    A list is sent as its first videos (25 of a Mix, 50 of a playlist), read
    signed in when the account is set up, so a Mix is the account's own and
    Watch Later opens. A Mix also carries its id, so the TV keeps it going.
    With expand off the list goes as its id: a panel opens the list itself.
    """
    data: dict[str, Any] = {}
    if enqueue is not None:
        data[ATTR_MEDIA_ENQUEUE] = enqueue
    account = async_get_account(hass)

    def start_from(video_id: str) -> None:
        if enqueue in (MediaPlayerEnqueue.ADD, MediaPlayerEnqueue.NEXT):
            return
        if account is None or (at := account.async_start_at(video_id)) is None:
            return
        data[ATTR_MEDIA_EXTRA] = {EXTRA_POSITION: at}

    if "," in media:
        ids = [_video_id(part.strip()) for part in media.split(",")]
        data[ATTR_MEDIA_CONTENT_TYPE] = MediaType.PLAYLIST
        data[ATTR_MEDIA_CONTENT_ID] = ",".join(ids)
        start_from(ids[0])
        return data
    if (list_id := youtube.parse_list_id(media)) is not None:
        if not expand:
            data[ATTR_MEDIA_CONTENT_TYPE] = MediaType.PLAYLIST
            data[ATTR_MEDIA_CONTENT_ID] = list_id
            return data
        mix = list_id.startswith("RD")
        limit = MIX_LIMIT if mix else PLAYLIST_LIMIT
        if account is not None:
            videos = await account.async_expand(list_id, limit)
        else:
            videos = await async_expand_list(hass, list_id, None, limit)
        data[ATTR_MEDIA_CONTENT_TYPE] = MediaType.PLAYLIST
        data[ATTR_MEDIA_CONTENT_ID] = ",".join(video_id for video_id, _, _ in videos)
        if mix:
            data[ATTR_MEDIA_EXTRA] = {EXTRA_LIST_ID: list_id}
        elif videos:
            start_from(videos[0][0])
        return data
    data[ATTR_MEDIA_CONTENT_TYPE] = MediaType.VIDEO
    data[ATTR_MEDIA_CONTENT_ID] = _video_id(media)
    start_from(data[ATTR_MEDIA_CONTENT_ID])
    return data


def _video_id(media: str) -> str:
    """Return the video id of an id or link, or reject it."""
    video_id = youtube.parse_video_id(media)
    if video_id is None:
        raise ServiceValidationError(
            translation_domain=DOMAIN,
            translation_key="invalid_video",
            translation_placeholders={"media_id": media},
        )
    return video_id


def _check_player(
    hass: HomeAssistant,
    entity_id: str,
    platforms: tuple[str, ...] = PLAYER_PLATFORMS,
) -> None:
    """Reject anything but a YouTube media player of these platforms."""
    entity = er.async_get(hass).async_get(entity_id)
    if (
        entity is None
        or entity.platform not in platforms
        or entity.domain != MEDIA_PLAYER_DOMAIN
    ):
        raise ServiceValidationError(
            translation_domain=DOMAIN,
            translation_key="not_a_tv",
            translation_placeholders={"entity_id": entity_id},
        )


def _account(hass: HomeAssistant) -> YouTubeAccountCoordinator:
    """Return the YouTube account, or tell the caller to add one."""
    account = async_get_account(hass)
    if account is None:
        raise ServiceValidationError(
            translation_domain=DOMAIN, translation_key="no_account"
        )
    return account
