"""Tests for a TV's queue following Watch Later."""

from __future__ import annotations

from dataclasses import replace
from datetime import timedelta
from unittest.mock import MagicMock

from freezegun.api import FrozenDateTimeFactory
import pytest
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_fire_time_changed,
    async_mock_service,
)

from custom_components.youtube_account import youtube
from custom_components.youtube_account.const import DOMAIN, FOLLOW_BURST, FOLLOW_IDLE
from homeassistant.core import HomeAssistant, ServiceCall
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er

from .conftest import WATCH_LATER

TV = "media_player.youtube_on_tv"
SENSOR = "sensor.youtube_account_watch_later"
NEW, NEWER = "nnnnnnnnnnn", "mmmmmmmmmmm"


@pytest.fixture
def adds(hass: HomeAssistant) -> list[ServiceCall]:
    er.async_get(hass).async_get_or_create(
        "media_player", "youtube_on_tv", "screen1", suggested_object_id="youtube_on_tv"
    )
    return async_mock_service(hass, "media_player", "play_media")


def _tv(hass: HomeAssistant, video: str | None) -> None:
    hass.states.async_set(
        TV, "playing" if video else "idle", {"media_content_id": video} if video else {}
    )


async def _follow(hass: HomeAssistant, follow: bool = True) -> None:
    await hass.services.async_call(
        DOMAIN, "follow_watch_later", {"entity_id": TV, "follow": follow}, blocking=True
    )


async def _later(hass: HomeAssistant, entry: MockConfigEntry, *ids: str) -> None:
    """Watch Later as read with these saved on top of the first three."""
    account = entry.runtime_data
    items = (
        *WATCH_LATER,
        *(youtube.WatchLaterItem(i, i, "C", 60, 0, "s" + i) for i in ids),
    )
    account.async_set_updated_data(replace(account.data, watch_later=items))
    await hass.async_block_till_done()


def _sent(adds: list[ServiceCall]) -> list[tuple[str, str]]:
    return [(c.data["media_content_id"], c.data["enqueue"]) for c in adds]


async def test_saved_video_joins_the_end(
    hass: HomeAssistant, init_account: MockConfigEntry, adds: list[ServiceCall]
) -> None:
    _tv(hass, "playingnow1")
    await _follow(hass)
    assert hass.states.get(SENSOR).attributes["following"] == TV
    await _later(hass, init_account)
    assert adds == []
    await _later(hass, init_account, NEW)
    await _later(hass, init_account, NEW)
    await _later(hass, init_account, NEW, NEWER)
    assert _sent(adds) == [(NEW, "add"), (NEWER, "add")]
    # A read that came back short does not queue everything again.
    account = init_account.runtime_data
    account.async_set_updated_data(replace(account.data, watch_later=()))
    await _later(hass, init_account, NEW, NEWER)
    assert len(adds) == 2
    await _follow(hass, False)
    assert hass.states.get(SENSOR).attributes["following"] is None
    await _later(hass, init_account, NEW, NEWER, "ooooooooooo")
    assert len(adds) == 2


async def test_waits_for_the_tv_and_ends_when_idle(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    adds: list[ServiceCall],
    freezer: FrozenDateTimeFactory,
) -> None:
    _tv(hass, None)
    await _follow(hass)
    await _later(hass, init_account, NEW)
    assert adds == []  # would start the TV
    _tv(hass, "playingnow1")
    await hass.async_block_till_done()
    assert _sent(adds) == [(NEW, "add")]

    async def wait(seconds: int) -> None:
        freezer.tick(timedelta(seconds=seconds))
        async_fire_time_changed(hass)
        await hass.async_block_till_done()

    # A short gap between videos keeps it on.
    _tv(hass, None)
    await wait(FOLLOW_IDLE - 10)
    _tv(hass, "playingnow2")
    await wait(FOLLOW_IDLE)
    assert init_account.runtime_data.follow.tv == TV
    _tv(hass, None)
    await wait(FOLLOW_IDLE + 1)
    assert init_account.runtime_data.follow.tv is None


async def test_skips_what_the_queue_has(
    hass: HomeAssistant, init_account: MockConfigEntry, adds: list[ServiceCall]
) -> None:
    """Queued by hand, then saved: once is enough. Played before: again."""
    entry = MockConfigEntry(domain="youtube_on_tv")
    entry.add_to_hass(hass)
    registry = er.async_get(hass)
    registry.async_update_entity(TV, config_entry_id=entry.entry_id)
    last = registry.async_get_or_create(
        "sensor", "youtube_on_tv", "last", config_entry=entry
    )
    hass.states.async_set(
        last.entity_id, "x", {"queue": [NEWER, "playingnow1", NEW], "queue_left": 1}
    )
    _tv(hass, "playingnow1")
    await _follow(hass)
    await _later(hass, init_account, NEW, NEWER)
    assert _sent(adds) == [(NEWER, "add")]


async def test_a_short_read_before_is_no_burst(
    hass: HomeAssistant, init_account: MockConfigEntry, adds: list[ServiceCall]
) -> None:
    account = init_account.runtime_data
    account.async_set_updated_data(replace(account.data, watch_later=()))
    _tv(hass, "playingnow1")
    await _follow(hass)
    old = [f"old{i:08}" for i in range(FOLLOW_BURST + 1)]
    await _later(hass, init_account, *old)
    assert adds == []
    await _later(hass, init_account, *old, NEW)
    assert _sent(adds) == [(NEW, "add")]


async def test_a_failed_setup_keeps_following(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    adds: list[ServiceCall],
    mock_fetch: MagicMock,
    freezer: FrozenDateTimeFactory,
) -> None:
    """Restarted with an old cache while YouTube is down, then up again."""
    _tv(hass, "playingnow1")
    await _follow(hass)
    assert await hass.config_entries.async_unload(init_account.entry_id)
    freezer.tick(timedelta(days=1))
    works, mock_fetch.side_effect = mock_fetch.side_effect, youtube.YouTubeError("x")
    assert not await hass.config_entries.async_setup(init_account.entry_id)
    mock_fetch.side_effect = works
    assert await hass.config_entries.async_reload(init_account.entry_id)
    await hass.async_block_till_done()
    assert init_account.runtime_data.follow.tv == TV


async def test_failed_add_is_tried_again(
    hass: HomeAssistant, init_account: MockConfigEntry, adds: list[ServiceCall]
) -> None:
    _tv(hass, "playingnow1")
    await _follow(hass)
    failing = async_mock_service(
        hass, "media_player", "play_media", raise_exception=HomeAssistantError("off")
    )
    await _later(hass, init_account, NEW)
    assert len(failing) == 1
    again = async_mock_service(hass, "media_player", "play_media")
    _tv(hass, "playingnow2")
    await hass.async_block_till_done()
    assert _sent(again) == [(NEW, "add")]


async def test_goes_on_after_a_reload(
    hass: HomeAssistant, init_account: MockConfigEntry, adds: list[ServiceCall]
) -> None:
    _tv(hass, "playingnow1")
    await _follow(hass)
    await _later(hass, init_account, NEW)
    assert await hass.config_entries.async_reload(init_account.entry_id)
    await hass.async_block_till_done()
    assert hass.states.get(SENSOR).attributes["following"] == TV
    await _later(hass, init_account, NEW, NEWER)
    assert _sent(adds) == [(NEW, "add"), (NEWER, "add")]
