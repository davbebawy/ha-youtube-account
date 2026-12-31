"""Tests for youtube_account.play: it only calls media_player.play_media."""

from __future__ import annotations

from dataclasses import replace
from datetime import timedelta
from unittest.mock import MagicMock

import pytest
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_mock_service,
)
import voluptuous as vol

from custom_components.youtube_account import youtube
from custom_components.youtube_account.const import DOMAIN
from homeassistant.core import HomeAssistant, ServiceCall
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import entity_registry as er
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util

from .conftest import REFRESHED, A, B, C

TV = "media_player.youtube_on_tv"
OTHER = "media_player.kitchen_speaker"
PLAYLIST = "PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI"


@pytest.fixture
def players(hass: HomeAssistant) -> None:
    """Register a YouTube on TV player and a player of another integration."""
    registry = er.async_get(hass)
    registry.async_get_or_create(
        "media_player", "youtube_on_tv", "screen1", suggested_object_id="youtube_on_tv"
    )
    hass.states.async_set(TV, "idle")
    registry.async_get_or_create(
        "media_player", "cast", "speaker1", suggested_object_id="kitchen_speaker"
    )


@pytest.fixture
def play_media(hass: HomeAssistant) -> list[ServiceCall]:
    """Stand in for the TV's play_media; the account never talks to the TV."""
    return async_mock_service(hass, "media_player", "play_media")


async def _play(hass: HomeAssistant, media: str, **data) -> None:
    await hass.services.async_call(
        DOMAIN, "play", {"entity_id": TV, "media": media, **data}, blocking=True
    )


@pytest.mark.parametrize("media", ["OmmaHKzxtVw", "https://youtu.be/OmmaHKzxtVw?si=x"])
async def test_play_video(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    media: str,
) -> None:
    await _play(hass, media, enqueue="next")
    assert len(play_media) == 1
    assert play_media[0].data == {
        "entity_id": TV,
        "media_content_type": "video",
        "media_content_id": "OmmaHKzxtVw",
        "enqueue": "next",
    }


async def test_play_mix(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    mock_expand: MagicMock,
) -> None:
    await _play(hass, "RDqyUPz6_TciY")
    # Signed in, so the Mix is the account's own.
    mock_expand.assert_called_once_with("RDqyUPz6_TciY", REFRESHED, 25)
    assert play_media[0].data == {
        "entity_id": TV,
        "media_content_type": "playlist",
        "media_content_id": f"{A},{C}",
        "extra": {"list_id": "RDqyUPz6_TciY"},
    }


@pytest.mark.parametrize("enqueue", ["add", "next", "replace", "play"])
async def test_queue_playlist(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    mock_expand: MagicMock,
    enqueue: str,
) -> None:
    await _play(
        hass, f"https://www.youtube.com/playlist?list={PLAYLIST}", enqueue=enqueue
    )
    mock_expand.assert_called_once_with(PLAYLIST, REFRESHED, 50)
    # A playlist carries no list id: only a Mix needs the TV to go on.
    assert play_media[0].data == {
        "entity_id": TV,
        "media_content_type": "playlist",
        "media_content_id": f"{A},{C}",
        "enqueue": enqueue,
        # Played now, the first video (finished) starts over.
        **({"extra": {"position": 0}} if enqueue in ("replace", "play") else {}),
    }


async def test_play_playlist_without_account(
    hass: HomeAssistant,
    players: None,
    mock_expand: MagicMock,
) -> None:
    assert await async_setup_component(hass, DOMAIN, {})
    calls = async_mock_service(hass, "media_player", "play_media")
    await _play(hass, PLAYLIST)
    mock_expand.assert_called_once_with(PLAYLIST, None, 50)
    assert calls[0].data["media_content_id"] == f"{A},{C}"


async def test_video_link_in_list_is_the_video(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    mock_expand: MagicMock,
) -> None:
    await _play(hass, f"https://www.youtube.com/watch?v={A}&list=RDqyUPz6_TciY")
    mock_expand.assert_not_called()
    assert play_media[0].data["media_content_id"] == A


async def test_play_rejects(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
) -> None:
    with pytest.raises(ServiceValidationError, match="not a YouTube player"):
        await hass.services.async_call(
            DOMAIN, "play", {"entity_id": OTHER, "media": A}, blocking=True
        )
    with pytest.raises(ServiceValidationError, match="not a YouTube player"):
        await hass.services.async_call(
            DOMAIN,
            "play",
            {"entity_id": "media_player.nowhere", "media": A},
            blocking=True,
        )
    with pytest.raises(ServiceValidationError, match="not a YouTube video"):
        await _play(hass, "https://example.com/watch?v=OmmaHKzxtVw")
    with pytest.raises(vol.Invalid):
        await _play(hass, A, enqueue="later")
    assert play_media == []


def _position(call: ServiceCall) -> int | None:
    return call.data.get("extra", {}).get("position")


async def test_play_starts_where_it_was_left(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
) -> None:
    """Unwatched and finished at 0, half watched at its place, unknown to the TV."""
    for video in ("OmmaHKzxtVw", A, B, "dQw4w9WgXcQ"):
        await _play(hass, video, enqueue="play")
    assert [_position(call) for call in play_media] == [0, 0, 300, None]
    # Queued, it is not started now.
    await _play(hass, B, enqueue="add")
    assert _position(play_media[-1]) is None


async def test_play_list_of_ids(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
) -> None:
    await _play(hass, f"{B},{C}", enqueue="play")
    assert play_media[0].data == {
        "entity_id": TV,
        "media_content_type": "playlist",
        "media_content_id": f"{B},{C}",
        "enqueue": "play",
        "extra": {"position": 300},
    }
    with pytest.raises(ServiceValidationError, match="not a YouTube video"):
        await _play(hass, f"{B},nope")


@pytest.mark.parametrize(
    ("minutes", "position", "expected"),
    # Stopped after the last read: the TV knows better. Before it: the list does.
    # 0 is a TV closed during the first ad: no place known.
    [(1, 222, 222), (1, 590, 0), (-60, 222, 300), (1, 0, None)],
)
async def test_play_after_a_tv_stopped_it(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    minutes: int,
    position: int,
    expected: int | None,
) -> None:
    sensor = er.async_get(hass).async_get_or_create(
        "sensor", "youtube_on_tv", "last", suggested_object_id="tv_last_watched"
    )
    stopped = dt_util.utcnow() + timedelta(minutes=minutes)
    hass.states.async_set(
        sensor.entity_id,
        "Half",
        {
            "video_id": B,
            "position": position,
            "duration": 600,
            "stopped_at": stopped.isoformat(),
        },
    )
    await _play(hass, B)
    assert _position(play_media[0]) == expected


def _tv(hass: HomeAssistant, state: str, video: str | None, position: int = 0) -> None:
    attributes = {}
    if video:
        attributes = {
            "media_content_id": video,
            "media_position": position,
            "media_position_updated_at": dt_util.utcnow() - timedelta(seconds=10),
        }
    hass.states.async_set(TV, state, attributes)


@pytest.mark.parametrize(("state", "expected"), [("playing", 410), ("paused", 400)])
async def test_play_the_video_on_now(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    state: str,
    expected: int,
) -> None:
    """Play on the video the TV has open goes on from there."""
    _tv(hass, state, "OmmaHKzxtVw", 400)
    await _play(hass, "OmmaHKzxtVw")
    assert _position(play_media[0]) == pytest.approx(expected, abs=1)


async def test_play_a_video_the_tv_left(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
) -> None:
    """Its place in the list is old, so the TV decides, until the next read."""
    _tv(hass, "playing", "OmmaHKzxtVw", 400)
    await hass.async_block_till_done()
    _tv(hass, "playing", "dQw4w9WgXcQ")
    await hass.async_block_till_done()
    await _play(hass, "OmmaHKzxtVw")
    assert _position(play_media[0]) is None
    await init_account.runtime_data.async_refresh()
    await _play(hass, "OmmaHKzxtVw")
    assert _position(play_media[1]) == 0


async def _leave(hass: HomeAssistant, video: str) -> None:
    """The TV plays the video, then another one."""
    _tv(hass, "playing", video, 400)
    await hass.async_block_till_done()
    _tv(hass, "playing", "dQw4w9WgXcQ")
    await hass.async_block_till_done()


@pytest.mark.parametrize(("position", "expected"), [(None, None), (0, None), (595, 0)])
async def test_play_the_open_video_in_an_ad_or_at_its_end(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    position: int | None,
    expected: int | None,
) -> None:
    hass.states.async_set(
        TV,
        "paused",
        {"media_content_id": B, "media_position": position, "media_duration": 600},
    )
    await _play(hass, B)
    assert _position(play_media[0]) == expected


async def test_left_video_after_a_failed_watch_later_read(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
    mock_watch_later: MagicMock,
) -> None:
    """The old list is kept, so its place is still not used."""
    await _leave(hass, B)
    mock_watch_later.side_effect = youtube.YouTubeError("down")
    await init_account.runtime_data.async_refresh()
    await _play(hass, B)
    assert _position(play_media[0]) is None


async def test_left_video_after_a_reload(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
) -> None:
    await _leave(hass, "OmmaHKzxtVw")
    assert await hass.config_entries.async_reload(init_account.entry_id)
    await hass.async_block_till_done()
    await _play(hass, "OmmaHKzxtVw")
    assert _position(play_media[0]) is None


async def test_older_stop_on_another_tv(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
) -> None:
    """One TV stopped it, then another left it later: the stop is old."""
    await _leave(hass, B)
    sensor = er.async_get(hass).async_get_or_create("sensor", "youtube_on_tv", "last")
    for seconds, expected in ((-30, None), (0, 222)):
        stopped = dt_util.utcnow() + timedelta(seconds=seconds)
        hass.states.async_set(
            sensor.entity_id,
            "Half",
            {"video_id": B, "position": 222, "stopped_at": stopped.isoformat()},
        )
        await _play(hass, B)
        assert _position(play_media[-1]) == expected


async def test_live_stream_is_left_to_the_tv(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    players: None,
    play_media: list[ServiceCall],
) -> None:
    account = init_account.runtime_data
    live = youtube.WatchLaterItem(B, "Live", "Chan", None, 0, "sB")
    account.async_set_updated_data(replace(account.data, watch_later=(live,)))
    await _play(hass, B)
    assert _position(play_media[0]) is None


def test_start_at() -> None:
    def later(percent: int, start: int | None) -> youtube.WatchLaterItem:
        return youtube.WatchLaterItem(A, "T", "C", 1017, percent, "s", start=start)

    assert youtube.start_at(later(54, 551)) == 551
    assert youtube.start_at(later(54, None)) == 549
    assert youtube.start_at(later(0, 551)) == 0
    assert youtube.start_at(later(95, 966)) == 966
    assert youtube.start_at(later(96, 980)) == 0
