"""Tests for wall panels: the player a connected panel gets, and moving to it."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import timedelta
from unittest.mock import MagicMock, patch

from freezegun.api import FrozenDateTimeFactory
import pytest
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_mock_service,
)
from pytest_homeassistant_custom_component.typing import WebSocketGenerator

from custom_components.youtube_account import youtube
from custom_components.youtube_account.const import DOMAIN
from custom_components.youtube_account.move import async_move
from homeassistant.const import EVENT_CALL_SERVICE
from homeassistant.core import Context, Event, HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util

from .conftest import A, B, C

PANEL = "media_player.kitchen_portal_youtube"
TV = "media_player.youtube_on_tv"
PLAYLIST = "PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI"
PLAYING = {
    "status": "playing",
    "video": B,
    "list": "WL",
    "title": "Half",
    "channel": "Chan",
    "position": 100,
    "duration": 600,
    "speed": 2,
}


class FakePanel:
    """The plugin's side of the websocket."""

    def __init__(self, client, unit: str) -> None:
        self.client = client
        self.unit = unit

    async def connect(self, name: str) -> int:
        await self.client.send_json_auto_id(
            {"type": f"{DOMAIN}/panel/connect", "unit": self.unit, "name": name}
        )
        reply = await self.client.receive_json()
        assert reply["success"]
        return reply["id"]

    async def state(self, **state) -> dict:
        await self.client.send_json_auto_id(
            {"type": f"{DOMAIN}/panel/state", "unit": self.unit, "state": state}
        )
        return await self.client.receive_json()

    async def command(self) -> dict:
        async with asyncio.timeout(3):
            return (await self.client.receive_json())["event"]


@pytest.fixture
async def panel(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    hass_ws_client: WebSocketGenerator,
) -> FakePanel:
    fake = FakePanel(await hass_ws_client(hass), "kitchen_portal")
    await fake.connect("Kitchen Portal")
    await hass.async_block_till_done()
    return fake


def _tv(hass: HomeAssistant, state: str = "playing", **attributes) -> None:
    er.async_get(hass).async_get_or_create(
        "media_player", "youtube_on_tv", "tv", suggested_object_id="youtube_on_tv"
    )
    hass.states.async_set(TV, state, attributes)


def _takes(hass: HomeAssistant, player: str = PANEL) -> None:
    """Let a player show the video that is sent to it, as a real one does."""

    @callback
    def take(event: Event) -> None:
        data = event.data["service_data"]
        if event.data["service"] != "play_media" or data["entity_id"] != player:
            return
        video = data["media_content_id"].split(",")[0]
        hass.loop.call_soon(
            hass.states.async_set, player, "playing", {"media_content_id": video}
        )

    hass.bus.async_listen(EVENT_CALL_SERVICE, take)


async def _call(hass: HomeAssistant, domain: str, service: str, **data) -> None:
    await hass.services.async_call(domain, service, data, blocking=True)


async def test_player_follows_the_connection(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    assert hass.states.get(PANEL).state == "idle"
    assert (await panel.state(**PLAYING))["success"]
    state = hass.states.get(PANEL)
    assert state.state == "playing"
    assert state.attributes["media_content_id"] == B
    assert state.attributes["media_position"] == 100
    assert state.attributes["speed"] == 2
    await panel.client.close()
    await hass.async_block_till_done()
    assert hass.states.get(PANEL).state == "unavailable"
    with pytest.raises(HomeAssistantError):
        await _call(hass, DOMAIN, "play", entity_id=PANEL, media=A)


async def test_reconnect_replaces_the_old_connection(
    hass: HomeAssistant, panel: FakePanel, hass_ws_client: WebSocketGenerator
) -> None:
    again = FakePanel(await hass_ws_client(hass), "kitchen_portal")
    await again.connect("Kitchen Portal")
    await panel.client.close()
    await hass.async_block_till_done()
    assert hass.states.get(PANEL).state == "idle"
    await _call(hass, "media_player", "media_pause", entity_id=PANEL)
    assert await again.command() == {"command": "pause"}
    players = [
        e for e in er.async_get(hass).entities.values() if e.domain == "media_player"
    ]
    assert len(players) == 1


async def test_reload_keeps_a_connected_panel(
    hass: HomeAssistant, panel: FakePanel, init_account: MockConfigEntry
) -> None:
    assert await hass.config_entries.async_reload(init_account.entry_id)
    await hass.async_block_till_done()
    assert hass.states.get(PANEL).state == "idle"
    assert (await panel.state(**PLAYING))["success"]
    assert hass.states.get(PANEL).state == "playing"


async def test_bad_state_is_refused(hass: HomeAssistant, panel: FakePanel) -> None:
    assert not (await panel.state(status="playing", video="no/slash"))["success"]
    assert hass.states.get(PANEL).state == "idle"


@pytest.mark.parametrize(
    ("media", "expected"),
    [
        # From where the account left it; a finished one from the start.
        (
            B,
            {"command": "open", "value": f"https://www.youtube.com/watch?v={B}&t=300s"},
        ),
        (A, {"command": "open", "value": f"https://www.youtube.com/watch?v={A}"}),
        # All from Watch Later: that is the list, not a copy of it.
        (
            f"{B},{C}",
            {
                "command": "open",
                "value": f"https://www.youtube.com/watch?v={B}&list=WL&t=300s",
            },
        ),
        ("WL", {"command": "watchLaterNext"}),
        (PLAYLIST, {"command": "open", "value": PLAYLIST}),
    ],
)
async def test_play(
    hass: HomeAssistant,
    panel: FakePanel,
    mock_expand: MagicMock,
    media: str,
    expected: dict,
) -> None:
    await _call(hass, DOMAIN, "play", entity_id=PANEL, media=media)
    assert await panel.command() == expected
    mock_expand.assert_not_called()


async def test_controls(hass: HomeAssistant, panel: FakePanel) -> None:
    await _call(hass, "media_player", "media_seek", entity_id=PANEL, seek_position=90)
    assert await panel.command() == {"command": "seek", "value": "90000"}
    await _call(hass, DOMAIN, "play", entity_id=PANEL, media=A, enqueue="add")
    assert await panel.command() == {"command": "queueAdd", "value": A}
    with pytest.raises(ServiceValidationError):
        await _call(hass, DOMAIN, "play", entity_id=PANEL, media=A, enqueue="next")


async def test_move_tv_to_panel_takes_the_queue(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(
        hass,
        media_content_id="OmmaHKzxtVw",
        media_position=50,
        media_duration=511,
        media_position_updated_at=dt_util.utcnow() - timedelta(seconds=10),
    )
    pause = async_mock_service(hass, "media_player", "media_pause")
    stop = async_mock_service(hass, "media_player", "media_stop")
    _takes(hass)
    with (
        patch("custom_components.youtube_account.move.queued_on", return_value=[A]),
        patch(
            "custom_components.youtube_account.media_player.async_temporary_list",
            return_value="TLGGx",
        ) as temporary,
    ):
        await _call(hass, DOMAIN, "move", target=PANEL)
    assert temporary.call_args.args[1] == ["OmmaHKzxtVw", A]
    assert (await panel.command())["value"] == (
        "https://www.youtube.com/watch?v=OmmaHKzxtVw&list=TLGGx&t=60s"
    )
    assert [c.data["entity_id"] for c in pause] == [TV]
    assert [c.data["entity_id"] for c in stop] == [TV]


async def test_move_panel_to_tv_goes_on_in_watch_later(
    hass: HomeAssistant, panel: FakePanel, init_account: MockConfigEntry
) -> None:
    account = init_account.runtime_data
    fresh = youtube.WatchLaterItem("dQw4w9WgXcQ", "New", "Chan", 60, 0, "sD")
    account.async_set_updated_data(
        replace(account.data, watch_later=(*account.data.watch_later, fresh))
    )
    _tv(hass, "idle")
    await panel.state(**PLAYING)
    play = async_mock_service(hass, "media_player", "play_media")
    _takes(hass, TV)
    await _call(hass, DOMAIN, "move", entity_id=PANEL, target=TV)
    # Quiet at once, closed when the TV has it.
    assert await panel.command() == {"command": "pause"}
    assert await panel.command() == {"command": "close"}
    # C is watched (92%), so it is left out.
    assert play[0].data["media_content_id"] == f"{B},dQw4w9WgXcQ"
    assert play[0].data["extra"]["position"] == 100


async def test_move_between_tvs_is_left_to_the_tvs(
    hass: HomeAssistant, init_account: MockConfigEntry
) -> None:
    _tv(hass, media_content_id=A)
    other = er.async_get(hass).async_get_or_create("media_player", "youtube_on_tv", "2")
    hass.states.async_set(other.entity_id, "idle")
    stop = async_mock_service(hass, "media_player", "media_stop")
    calls = []

    async def transfer(call: ServiceCall) -> None:
        calls.append(call.data)
        assert not stop
        hass.states.async_set(other.entity_id, "playing", {"media_content_id": A})

    hass.services.async_register("youtube_on_tv", "transfer", transfer)
    await _call(hass, DOMAIN, "move", entity_id=TV, target=other.entity_id)
    assert calls == [{"entity_id": TV, "target": other.entity_id}]
    assert [c.data["entity_id"] for c in stop] == [TV]


async def test_bring_here(hass: HomeAssistant, panel: FakePanel) -> None:
    ask = {"type": f"{DOMAIN}/panel/bring_here", "unit": "kitchen_portal"}
    await panel.client.send_json_auto_id(ask)
    reply = await panel.client.receive_json()
    assert not reply["success"]
    _tv(hass, "paused", media_content_id=A)
    stop = async_mock_service(hass, "media_player", "media_stop")
    _takes(hass)
    await panel.client.send_json_auto_id(ask)
    assert (await panel.command())["command"] == "open"
    assert (await panel.client.receive_json())["success"]
    # A paused one closes too: its video is here now.
    assert [c.data["entity_id"] for c in stop] == [TV]


async def test_add_a_playlist_queues_its_videos(
    hass: HomeAssistant, panel: FakePanel, mock_expand: MagicMock
) -> None:
    await _call(hass, DOMAIN, "play", entity_id=PANEL, media=PLAYLIST, enqueue="add")
    assert await panel.command() == {"command": "queueAdd", "value": A}
    assert await panel.command() == {"command": "queueAdd", "value": C}


async def test_move_to_an_offline_player_pauses_nothing(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    await panel.state(**PLAYING)
    _tv(hass, "unavailable")
    pause = async_mock_service(hass, "media_player", "media_pause")
    with pytest.raises(HomeAssistantError):
        await _call(hass, DOMAIN, "move", entity_id=PANEL, target=TV)
    assert not pause


async def test_move_keeps_a_place_near_the_end(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(
        hass,
        "paused",
        media_content_id=A,
        media_position=7000,
        media_duration=7200,
    )
    _takes(hass)
    await _call(hass, DOMAIN, "move", target=PANEL)
    assert (await panel.command())["value"].endswith("&t=7000s")


async def test_move_takes_the_place_the_tv_paused_at(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    # Started 20 s ago; at 2x the TV is at 90, but its own report says 1x: 70.
    playing = {
        "media_content_id": A,
        "media_position": 50,
        "media_duration": 7200,
        "media_position_updated_at": dt_util.utcnow() - timedelta(seconds=20),
    }
    _tv(hass, **playing)
    calls = []

    async def pause(call: ServiceCall) -> None:
        calls.append(call.data["entity_id"])
        hass.states.async_set(TV, "paused", {**playing, "media_position": 90})

    hass.services.async_register("media_player", "media_pause", pause)
    _takes(hass)
    await _call(hass, DOMAIN, "move", target=PANEL)
    assert (await panel.command())["value"].endswith("&t=90s")
    assert calls == [TV]


async def test_failed_move_lets_the_tv_play_on(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, media_content_id=A)
    async_mock_service(hass, "media_player", "media_pause")
    play = async_mock_service(hass, "media_player", "media_play")
    with (
        patch("custom_components.youtube_account.move.PAUSE_WAIT", 0),
        patch(
            "custom_components.youtube_account.media_player.watch_link",
            side_effect=HomeAssistantError("no"),
        ),
        pytest.raises(HomeAssistantError),
    ):
        await _call(hass, DOMAIN, "move", target=PANEL)
    assert [c.data["entity_id"] for c in play] == [TV]


async def test_target_lost_during_the_pause(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, media_content_id=A, media_position=5)
    play = async_mock_service(hass, "media_player", "media_play")

    async def pause(call: ServiceCall) -> None:
        await panel.client.close()
        await hass.async_block_till_done()
        hass.states.async_set(
            TV, "paused", {"media_content_id": A, "media_position": 9}
        )

    hass.services.async_register("media_player", "media_pause", pause)
    with pytest.raises(HomeAssistantError):
        await _call(hass, DOMAIN, "move", target=PANEL)
    assert [c.data["entity_id"] for c in play] == [TV]


async def test_move_goes_on_when_the_tv_does_not_pause(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, media_content_id=A, media_position=40, media_duration=600)
    async_mock_service(
        hass, "media_player", "media_pause", raise_exception=HomeAssistantError("no")
    )
    async_mock_service(hass, "media_player", "media_play")
    _takes(hass)
    await _call(hass, DOMAIN, "move", target=PANEL)
    assert (await panel.command())["value"].endswith("&t=40s")


async def test_cancelled_move_lets_the_tv_play_on(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, media_content_id=A, media_position=40, media_duration=600)
    async_mock_service(hass, "media_player", "media_pause")
    play = async_mock_service(hass, "media_player", "media_play")
    task = hass.async_create_task(async_move(hass, None, PANEL, Context()))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert [c.data["entity_id"] for c in play] == [TV]


async def test_ad_place_is_not_the_videos(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, media_content_id=A)

    async def pause(call: ServiceCall) -> None:
        hass.states.async_set(
            TV, "paused", {"media_content_id": A, "media_position": 7}
        )

    hass.services.async_register("media_player", "media_pause", pause)
    _takes(hass)
    with patch(
        "custom_components.youtube_account.move.last_watched",
        return_value={"video_id": A, "position": 300},
    ):
        await _call(hass, DOMAIN, "move", target=PANEL)
    assert (await panel.command())["value"].endswith("&t=300s")


async def test_tv_that_does_not_take_the_video_leaves_the_panel_playing(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    await panel.state(**PLAYING)
    # Has the video open from before, paused: that is not taking it.
    _tv(hass, "paused", media_content_id=B)
    async_mock_service(hass, "media_player", "play_media")
    with (
        patch("custom_components.youtube_account.move.TAKE_WAIT", 0.05),
        pytest.raises(HomeAssistantError, match="did not start"),
    ):
        await _call(hass, DOMAIN, "move", entity_id=PANEL, target=TV)
    assert await panel.command() == {"command": "pause"}
    assert await panel.command() == {"command": "play"}


async def test_panel_that_does_not_take_the_video_leaves_the_tv_playing(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, media_content_id=A)
    pause = async_mock_service(hass, "media_player", "media_pause")
    play = async_mock_service(hass, "media_player", "media_play")
    stop = async_mock_service(hass, "media_player", "media_stop")
    with (
        patch("custom_components.youtube_account.move.PAUSE_WAIT", 0),
        patch("custom_components.youtube_account.move.TAKE_WAIT", 0.05),
        pytest.raises(HomeAssistantError, match="did not start"),
    ):
        await _call(hass, DOMAIN, "move", target=PANEL)
    assert [c.data["entity_id"] for c in play] == [TV]
    # The slow open is called off, or both would play.
    assert [c.data["entity_id"] for c in stop] == [PANEL]
    assert [c.data["entity_id"] for c in pause] == [TV]


async def test_old_player_with_another_video_stays_open(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, "paused", media_content_id=A)
    stop = async_mock_service(hass, "media_player", "media_stop")
    task = hass.async_create_task(async_move(hass, None, PANEL, Context()))
    assert (await panel.command())["command"] == "open"
    _tv(hass, "playing", media_content_id=C)
    await panel.state(status="playing", video=A)
    await task
    assert not stop


async def test_old_player_that_cannot_close_is_no_error(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, "paused", media_content_id=A)
    async_mock_service(
        hass, "media_player", "media_stop", raise_exception=HomeAssistantError("no")
    )
    _takes(hass)
    await _call(hass, DOMAIN, "move", target=PANEL)


async def test_moves_run_one_at_a_time(hass: HomeAssistant, panel: FakePanel) -> None:
    """Moved away and straight back: the first move must not close the second's."""
    await panel.state(**PLAYING)
    _tv(hass, "idle")
    play = async_mock_service(hass, "media_player", "play_media")
    away = hass.async_create_task(async_move(hass, PANEL, TV, Context()))
    assert await panel.command() == {"command": "pause"}
    await panel.state(**{**PLAYING, "status": "paused"})
    _tv(hass, "buffering", media_content_id=B)
    back = hass.async_create_task(async_move(hass, TV, PANEL, Context()))
    await asyncio.sleep(0.05)
    assert [c.data["entity_id"] for c in play] == [TV]
    _tv(hass, "playing", media_content_id=B)
    await away
    assert await panel.command() == {"command": "close"}
    back.cancel()
    with pytest.raises(asyncio.CancelledError):
        await back


async def test_second_bring_here_joins_the_first(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    """A second tap must not bring the next paused player's video."""
    _tv(hass, "paused", media_content_id=A)
    async_mock_service(hass, "media_player", "media_stop")
    first = hass.async_create_task(async_move(hass, None, PANEL, Context()))
    assert (await panel.command())["command"] == "open"
    await async_move(hass, None, PANEL, Context())
    assert not first.done()
    await panel.state(status="playing", video=A)
    await first
    await panel.state(status="paused", video=A)
    # Done: the next one counts again.
    again = hass.async_create_task(async_move(hass, None, PANEL, Context()))
    assert (await panel.command())["command"] == "open"
    again.cancel()
    with pytest.raises(asyncio.CancelledError):
        await again


async def test_failed_move_keeps_a_video_picked_meanwhile(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, "paused", media_content_id=A)
    stop = async_mock_service(hass, "media_player", "media_stop")
    pause = async_mock_service(hass, "media_player", "media_pause")
    with patch("custom_components.youtube_account.move.TAKE_WAIT", 0.1):
        task = hass.async_create_task(async_move(hass, None, PANEL, Context()))
        await panel.command()
        await panel.state(status="playing", video=C)
        with pytest.raises(HomeAssistantError, match="did not start"):
            await task
    assert not stop
    assert not pause


async def test_loading_is_not_playing(hass: HomeAssistant, panel: FakePanel) -> None:
    await panel.state(**PLAYING)
    _tv(hass, "idle")
    async_mock_service(hass, "media_player", "play_media")
    with patch("custom_components.youtube_account.move.TAKE_WAIT", 0.1):
        task = hass.async_create_task(async_move(hass, PANEL, TV, Context()))
        assert await panel.command() == {"command": "pause"}
        _tv(hass, "buffering", media_content_id=B)
        with pytest.raises(HomeAssistantError, match="did not start"):
            await task
    assert await panel.command() == {"command": "play"}


async def test_bring_here_answers_before_the_kiosk_gives_up(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    _tv(hass, "paused", media_content_id=A)
    stop = async_mock_service(hass, "media_player", "media_stop")
    with patch("custom_components.youtube_account.panel.ANSWER_WAIT", 0.05):
        await panel.client.send_json_auto_id(
            {"type": f"{DOMAIN}/panel/bring_here", "unit": "kitchen_portal"}
        )
        assert (await panel.command())["command"] == "open"
        assert (await panel.client.receive_json())["success"]
    assert not stop
    # The move itself goes on.
    await panel.state(status="playing", video=A)
    await hass.async_block_till_done()
    assert [c.data["entity_id"] for c in stop] == [TV]


async def test_undo_brings_back_a_replaced_video(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    """The video, its list and its place."""
    await panel.state(**{**PLAYING, "speed": 1})
    await hass.async_block_till_done()
    plays = async_mock_service(hass, "media_player", "play_media")
    play = {"entity_id": PANEL, "media": A, "undo_id": "u"}
    await _call(hass, DOMAIN, "play", **play)
    await _call(hass, DOMAIN, "undo", undo_id="u")
    assert plays[1].data["entity_id"] == PANEL
    assert plays[1].data["media_content_id"] == B
    assert plays[1].data["extra"]["list_id"] == "WL"
    assert plays[1].data["extra"]["position"] == pytest.approx(100, abs=1)
    with pytest.raises(ServiceValidationError, match="Too late"):
        await _call(hass, DOMAIN, "undo", undo_id="u")


async def test_undo_brings_back_a_tv_queue(
    hass: HomeAssistant, init_account: MockConfigEntry
) -> None:
    """The video with its queue, paused again as it was."""
    _tv(hass, "paused", media_content_id=B, media_position=50)
    plays = async_mock_service(hass, "media_player", "play_media")
    pauses = async_mock_service(hass, "media_player", "media_pause")
    with patch(
        "custom_components.youtube_account.undo.queued_on", return_value=[C, "x"]
    ):
        await _call(hass, DOMAIN, "play", entity_id=TV, media=A, undo_id="u")
    _tv(hass, "playing", media_content_id=B)
    await _call(hass, DOMAIN, "undo", undo_id="u")
    assert plays[1].data["media_content_id"] == f"{B},{C},x"
    assert plays[1].data["extra"] == {"position": 50}
    assert len(pauses) == 1


async def test_nothing_replaced_nothing_to_undo(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    async_mock_service(hass, "media_player", "play_media")
    await _call(hass, DOMAIN, "play", entity_id=PANEL, media=A, undo_id="u")
    with pytest.raises(ServiceValidationError, match="Too late"):
        await _call(hass, DOMAIN, "undo", undo_id="u")


async def test_a_panel_video_goes_on_where_it_stopped(
    hass: HomeAssistant, panel: FakePanel
) -> None:
    """Also when the list's own place is older."""
    await panel.state(**{**PLAYING, "status": "paused", "position": 222})
    await hass.async_block_till_done()
    await panel.state(status="idle")
    await hass.async_block_till_done()
    _tv(hass, "idle")
    plays = async_mock_service(hass, "media_player", "play_media")
    await _call(hass, DOMAIN, "play", entity_id=TV, media=B)
    assert plays[0].data["extra"] == {"position": 222}


async def test_time_away_is_not_played(
    hass: HomeAssistant,
    panel: FakePanel,
    hass_ws_client: WebSocketGenerator,
    freezer: FrozenDateTimeFactory,
) -> None:
    """A panel that drops off for 20 minutes goes on where it was."""
    await panel.state(**{**PLAYING, "speed": 1})
    await panel.client.close()
    await hass.async_block_till_done()
    freezer.tick(1200)
    back = FakePanel(await hass_ws_client(hass), "kitchen_portal")
    await back.connect("Kitchen Portal")
    await hass.async_block_till_done()
    await back.state(status="idle")
    await hass.async_block_till_done()
    _tv(hass, "idle")
    plays = async_mock_service(hass, "media_player", "play_media")
    await _call(hass, DOMAIN, "play", entity_id=TV, media=B)
    assert plays[0].data["extra"]["position"] == pytest.approx(100, abs=2)
