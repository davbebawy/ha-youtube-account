"""Tests for the music feed action and the Music Assistant covers."""

from __future__ import annotations

import json
from unittest.mock import MagicMock

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.youtube_account import youtube
from custom_components.youtube_account.const import DOMAIN
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.setup import async_setup_component

from .conftest import REFRESHED
from .test_youtube import HEADER, _bottom, _lockup, _page, web  # noqa: F401

IMAGE = "ab" * 32


def _song(video_id: str) -> youtube.FeedItem:
    return youtube.FeedItem("video", video_id, "Song", "Band", music=True)


async def _read(hass: HomeAssistant, **data) -> dict:
    return await hass.services.async_call(
        DOMAIN, "music_feed", data, blocking=True, return_response=True
    )


async def test_music_feed(
    hass: HomeAssistant, init_account: MockConfigEntry, mock_fetch: MagicMock
) -> None:
    before = mock_fetch.call_count
    mock_fetch.return_value = ([_song("R6MlUcmOul8")], REFRESHED, 0, "t1")
    answer = await _read(hass, max_age=900)
    assert mock_fetch.call_args.args[1:] == (30, None, "Music")
    assert [(i["id"], i["music"]) for i in answer["items"]] == [("R6MlUcmOul8", True)]
    assert answer["more"] is True

    # Fresh enough: not read again. The next page joins the end, without repeats.
    await _read(hass, max_age=900)
    assert mock_fetch.call_count == before + 1
    mock_fetch.return_value = (
        [_song("R6MlUcmOul8"), _song("aqz-KE-bpKQ")],
        REFRESHED,
        0,
        None,
    )
    answer = await _read(hass, more=True)
    assert mock_fetch.call_args.args[1:] == (30, "t1")
    assert [i["id"] for i in answer["items"]] == ["R6MlUcmOul8", "aqz-KE-bpKQ"]
    assert answer["more"] is False
    await _read(hass, more=True)
    assert mock_fetch.call_count == before + 2
    # With no max_age it always reads, from the first page.
    await _read(hass)
    assert mock_fetch.call_args.args[1:] == (30, None, "Music")
    # The home feed sensor is not touched.
    state = hass.states.get("sensor.youtube_account_home_feed")
    assert state.attributes["items"][0]["id"] == "OmmaHKzxtVw"


async def test_music_feed_error(
    hass: HomeAssistant, init_account: MockConfigEntry, mock_fetch: MagicMock
) -> None:
    mock_fetch.side_effect = youtube.YouTubeError("home page has no Music filter")
    with pytest.raises(HomeAssistantError):
        await _read(hass)


async def test_music_feed_signed_out(
    hass: HomeAssistant, init_account: MockConfigEntry, mock_fetch: MagicMock
) -> None:
    mock_fetch.side_effect = youtube.SignedOut
    with pytest.raises(HomeAssistantError):
        await _read(hass)
    assert hass.states.get("binary_sensor.youtube_account_signed_in").state == "off"


def _chip(name: str, token: str) -> dict:
    return {
        "chipCloudChipRenderer": {
            "text": {"runs": [{"text": name}]},
            "navigationEndpoint": {"continuationCommand": {"token": token}},
        }
    }


def test_fetch_chip(web) -> None:  # noqa: F811
    badge = _bottom([("3:20", "THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT")])
    badge["thumbnailBottomOverlayViewModel"]["badges"][0]["thumbnailBadgeViewModel"][
        "icon"
    ] = {"sources": [{"clientResource": {"imageName": "MUSIC"}}]}
    watch = {"watchEndpoint": {"videoId": "R6MlUcmOul8"}}
    tile = _lockup(
        "LOCKUP_CONTENT_TYPE_VIDEO", "R6MlUcmOul8", watch, "Song", ["Band"], [badge]
    )
    web.pages[youtube.HOME_URL] = _page(
        {"chips": [_chip("News", "n"), _chip("Music", "m")]}
    )
    web.answers.append({"contents": [tile]})
    items, _, _, more = youtube.fetch_feed_page(
        youtube.parse_cookies(HEADER), 30, None, "Music"
    )
    assert web.posts == [("browse", {"continuation": "m"})]
    assert [(i.id, i.duration, i.music) for i in items] == [("R6MlUcmOul8", 200, True)]
    assert more is None
    with pytest.raises(youtube.YouTubeError):
        youtube.fetch_feed_page(youtube.parse_cookies(HEADER), 30, None, "Cooking")


async def test_covers(
    hass, hass_ws_client, hass_client_no_auth, aioclient_mock
) -> None:
    assert await async_setup_component(hass, "http", {})
    assert await async_setup_component(hass, DOMAIN, {})
    socket = await hass_ws_client(hass)
    await socket.send_json_auto_id({"type": "youtube_account/music"})
    assert (await socket.receive_json())["error"]["code"] == "not_found"

    entry = MockConfigEntry(
        domain="music_assistant",
        data={"url": "http://music:8094"},
        state=ConfigEntryState.LOADED,
    )
    entry.add_to_hass(hass)
    await socket.send_json_auto_id({"type": "youtube_account/music"})
    result = (await socket.receive_json())["result"]
    assert result["entry_id"] == entry.entry_id

    link = f"http://music:8094/imageproxy/{IMAGE}?size=256"
    aioclient_mock.get(link, content=b"jpg", headers={"Content-Type": "image/jpeg"})
    client = await hass_client_no_auth()
    answer = await client.get(result["covers"] + IMAGE)
    assert (answer.status, await answer.read()) == (200, b"jpg")
    assert answer.content_type == "image/jpeg"
    # A wrong key, or anything that is not an image id, asks the server nothing.
    calls = aioclient_mock.call_count
    for path in (
        f"/api/youtube_account/cover/wrong/{IMAGE}",
        result["covers"] + "api",
        result["covers"] + IMAGE + "0",
    ):
        assert (await client.get(path)).status == 404
    assert aioclient_mock.call_count == calls
    # Only pictures come through.
    aioclient_mock.clear_requests()
    aioclient_mock.get(link, content=b"<html>", headers={"Content-Type": "text/html"})
    assert (await client.get(result["covers"] + IMAGE)).status == 502
    # Nor a redirect, nor something too big for a cover.
    for reply in (
        {"status": 302, "headers": {"Location": "http://elsewhere/x.jpg"}},
        {"content": b"x" * 2_000_001, "headers": {"Content-Type": "image/png"}},
    ):
        aioclient_mock.clear_requests()
        aioclient_mock.get(link, **reply)
        assert (await client.get(result["covers"] + IMAGE)).status == 502
    assert json.dumps(result).count("music:8094") == 0
    # Nothing to unload: it is only a stand-in.
    entry.mock_state(hass, ConfigEntryState.NOT_LOADED)
