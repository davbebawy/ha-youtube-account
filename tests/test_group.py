"""Tests for panels that play in sync, as one player group."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.typing import WebSocketGenerator

from custom_components.youtube_account.const import DOMAIN
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError

from .test_panel import PANEL, PLAYING, TV, FakePanel, _call, _tv

TABLET = "media_player.tablet_youtube"
BEDSIDE = "media_player.bedside_youtube"
LEAD = "lead 192.168.1.51"
FOLLOW = "follow 192.168.1.51"


@pytest.fixture
async def panels(
    hass: HomeAssistant,
    init_account: MockConfigEntry,
    hass_ws_client: WebSocketGenerator,
) -> list[FakePanel]:
    """Kitchen, tablet and bedside, each on its own connection."""
    fakes = []
    for unit, name in (
        ("kitchen_portal", "Kitchen Portal"),
        ("tablet", "Tablet"),
        ("bedside", "Bedside"),
    ):
        fake = FakePanel(await hass_ws_client(hass), unit)
        await fake.connect(name)
        fakes.append(fake)
    await hass.async_block_till_done()
    return fakes


def _members(hass: HomeAssistant, entity_id: str) -> list[str] | None:
    return hass.states.get(entity_id).attributes.get("group_members")


async def _grouped(panels: list[FakePanel]) -> None:
    await panels[0].state(**PLAYING, sync=LEAD)
    await panels[1].state(**PLAYING, sync=FOLLOW)


def _join(hass: HomeAssistant, leader: str, *members: str) -> asyncio.Task[None]:
    return hass.async_create_task(
        _call(
            hass,
            "media_player",
            "join",
            entity_id=leader,
            group_members=list(members),
        )
    )


async def _lead(fake: FakePanel, part: str) -> None:
    assert await fake.command() == {"command": "sync", "value": "lead"}
    await fake.state(status="idle", sync=part)


async def test_join_and_unjoin(hass: HomeAssistant, panels: list[FakePanel]) -> None:
    kitchen, tablet, _ = panels
    join = hass.async_create_task(
        _call(hass, "media_player", "join", entity_id=PANEL, group_members=[TABLET])
    )
    assert await kitchen.command() == {"command": "sync", "value": "lead"}
    # The follower hears nothing before the leader told its address.
    assert not join.done()
    await kitchen.state(status="idle", sync=LEAD)
    assert await tablet.command() == {"command": "sync", "value": FOLLOW}
    await tablet.state(status="idle", sync=FOLLOW)
    await join
    assert _members(hass, PANEL) == [PANEL, TABLET]
    assert _members(hass, TABLET) == [PANEL, TABLET]
    assert _members(hass, BEDSIDE) is None

    await _call(hass, "media_player", "unjoin", entity_id=PANEL)
    assert await kitchen.command() == {"command": "sync", "value": "off"}
    assert await tablet.command() == {"command": "sync", "value": "off"}
    await kitchen.state(status="idle")
    assert _members(hass, TABLET) is None


async def test_join_adds_to_a_group(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    await _grouped(panels)
    join = hass.async_create_task(
        _call(
            hass,
            "media_player",
            "join",
            entity_id=PANEL,
            group_members=[PANEL, TABLET, BEDSIDE],
        )
    )
    # The old ones too: YouTube comes to the front there.
    assert await panels[0].command() == {"command": "sync", "value": "lead"}
    # An older report is no answer.
    assert not join.done()
    await panels[0].state(**PLAYING, sync=LEAD)
    for fake in panels[1:]:
        assert await fake.command() == {"command": "sync", "value": FOLLOW}
        await fake.state(**PLAYING, sync=FOLLOW)
    await join
    await _call(hass, "media_player", "media_seek", entity_id=PANEL, seek_position=1)
    assert (await panels[0].command())["command"] == "seek"


async def test_a_panel_that_does_not_join_is_named(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    with patch("custom_components.youtube_account.multiroom.JOIN_WAIT", 0.3):
        join = _join(hass, PANEL, TABLET)
        await _lead(panels[0], LEAD)
        with pytest.raises(HomeAssistantError) as err:
            await join
    assert err.value.translation_placeholders == {"names": "Tablet"}
    # Nothing is left running.
    assert (await panels[1].command())["value"] == FOLLOW
    assert (await panels[1].command())["value"] == "off"
    assert (await panels[0].command())["value"] == "off"


async def test_only_panels_join(hass: HomeAssistant, panels: list[FakePanel]) -> None:
    _tv(hass)
    with pytest.raises(ServiceValidationError):
        await _call(hass, "media_player", "join", entity_id=PANEL, group_members=[TV])


async def test_a_leader_that_follows_frees_its_followers(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, tablet, bedside = panels
    await _grouped(panels)
    join = hass.async_create_task(
        _call(hass, "media_player", "join", entity_id=BEDSIDE, group_members=[PANEL])
    )
    assert await tablet.command() == {"command": "sync", "value": "off"}
    assert await bedside.command() == {"command": "sync", "value": "lead"}
    await bedside.state(status="idle", sync="lead 192.168.1.60")
    follow = "follow 192.168.1.60"
    assert await kitchen.command() == {"command": "sync", "value": follow}
    await kitchen.state(status="idle", sync=follow)
    await join
    assert _members(hass, PANEL) == [BEDSIDE, PANEL]


async def test_controls_of_a_follower(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, tablet, _ = panels
    await _grouped(panels)
    await _call(hass, "media_player", "media_pause", entity_id=TABLET)
    assert await kitchen.command() == {"command": "pause"}
    await _call(hass, "media_player", "media_stop", entity_id=TABLET)
    assert await tablet.command() == {"command": "sync", "value": "off"}
    assert await tablet.command() == {"command": "close"}


async def test_group_follows_the_connection(
    hass: HomeAssistant, panels: list[FakePanel], hass_ws_client: WebSocketGenerator
) -> None:
    await _grouped(panels)
    await panels[0].client.close()
    await hass.async_block_till_done()
    assert _members(hass, TABLET) is None
    again = FakePanel(await hass_ws_client(hass), "kitchen_portal")
    await again.connect("Kitchen Portal")
    await again.state(**PLAYING, sync=LEAD)
    assert _members(hass, TABLET) == [PANEL, TABLET]


async def test_bring_here_inside_the_group(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    await _grouped(panels)
    with pytest.raises(ServiceValidationError) as err:
        await _call(hass, DOMAIN, "move", target=TABLET)
    assert err.value.translation_key == "already_in_sync"


async def test_move_of_a_follower_takes_the_leaders(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, _, bedside = panels
    await _grouped(panels)
    move = hass.async_create_task(
        _call(hass, DOMAIN, "move", entity_id=TABLET, target=BEDSIDE)
    )
    assert (await bedside.command())["command"] == "open"
    await bedside.state(**PLAYING)
    await move
    assert await kitchen.command() == {"command": "pause"}
    assert await kitchen.command() == {"command": "close"}


async def test_unjoin_of_a_leader_that_still_starts(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, tablet, _ = panels
    join = _join(hass, PANEL, TABLET)
    assert (await kitchen.command())["value"] == "lead"
    await _call(hass, "media_player", "unjoin", entity_id=PANEL)
    assert (await kitchen.command())["value"] == "off"
    with pytest.raises(HomeAssistantError):
        await join
    # The tablet never heard of it.
    await _call(hass, "media_player", "media_play", entity_id=TABLET)
    assert await tablet.command() == {"command": "play"}


async def test_unjoin_of_a_follower_that_still_starts(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, tablet, _ = panels
    join = _join(hass, PANEL, TABLET)
    await _lead(kitchen, LEAD)
    assert (await tablet.command())["value"] == FOLLOW
    await _call(hass, "media_player", "unjoin", entity_id=TABLET)
    assert (await tablet.command())["value"] == "off"
    with pytest.raises(HomeAssistantError):
        await join
    # Nobody left to lead.
    assert (await kitchen.command())["value"] == "off"


async def test_a_late_failure_leaves_a_newer_join_alone(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, tablet, bedside = panels
    first = _join(hass, PANEL, TABLET)
    await _lead(kitchen, LEAD)
    assert (await tablet.command())["value"] == FOLLOW
    second = _join(hass, BEDSIDE, TABLET)
    await _lead(bedside, "lead 192.168.1.60")
    follow = "follow 192.168.1.60"
    assert (await tablet.command())["value"] == follow
    with pytest.raises(HomeAssistantError):
        await first
    await tablet.state(status="idle", sync=follow)
    await second
    assert _members(hass, TABLET) == [BEDSIDE, TABLET]
    await _call(hass, "media_player", "media_play", entity_id=BEDSIDE)
    assert await bedside.command() == {"command": "play"}


async def test_the_last_follower_ends_the_group(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    await _grouped(panels)
    await _call(hass, "media_player", "unjoin", entity_id=TABLET)
    assert (await panels[1].command())["value"] == "off"
    assert (await panels[0].command())["value"] == "off"


async def test_stop_without_a_leader_in_sight(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    await _grouped(panels)
    await panels[0].client.close()
    await hass.async_block_till_done()
    await _call(hass, "media_player", "media_stop", entity_id=TABLET)
    assert (await panels[1].command())["value"] == "off"
    assert await panels[1].command() == {"command": "close"}


async def test_swap_a_follower_while_the_leader_answers(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, tablet, bedside = panels
    await _grouped(panels)
    join = _join(hass, PANEL, BEDSIDE)
    assert (await kitchen.command())["value"] == "lead"
    await _call(hass, "media_player", "unjoin", entity_id=TABLET)
    assert (await tablet.command())["value"] == "off"
    await tablet.state(status="idle")
    await kitchen.state(status="idle", sync=LEAD)
    assert (await bedside.command())["value"] == FOLLOW
    await bedside.state(status="idle", sync=FOLLOW)
    await join
    assert _members(hass, PANEL) == [PANEL, BEDSIDE]


async def test_an_older_join_leaves_a_slow_leader_to_a_newer_one(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, _, bedside = panels
    with patch("custom_components.youtube_account.multiroom.JOIN_WAIT", 0.1):
        first = _join(hass, PANEL, TABLET)
        assert (await kitchen.command())["value"] == "lead"
    second = _join(hass, PANEL, BEDSIDE)
    with pytest.raises(HomeAssistantError):
        await first
    await _lead(kitchen, LEAD)
    assert (await bedside.command())["value"] == FOLLOW
    await bedside.state(status="idle", sync=FOLLOW)
    await second


async def test_an_address_that_starts_the_same_is_another(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    kitchen, tablet, bedside = panels
    await _grouped(panels)
    join = _join(hass, BEDSIDE, TABLET)
    await _lead(bedside, "lead 192.168.1.5")
    assert (await tablet.command())["value"] == "follow 192.168.1.5"
    await tablet.state(status="idle", sync=FOLLOW)
    await asyncio.sleep(0.05)
    assert not join.done()
    await tablet.state(status="idle", sync="follow 192.168.1.5")
    await join
    # Its old leader has nobody left.
    assert (await kitchen.command())["value"] == "off"


async def test_an_off_lost_with_the_connection(
    hass: HomeAssistant, panels: list[FakePanel], hass_ws_client: WebSocketGenerator
) -> None:
    await _grouped(panels)
    await _call(hass, "media_player", "unjoin", entity_id=TABLET)
    await panels[0].command()
    await panels[0].state(**PLAYING, sync=LEAD)
    await panels[1].client.close()
    await hass.async_block_till_done()
    again = FakePanel(await hass_ws_client(hass), "tablet")
    await again.connect("Tablet")
    await again.state(**PLAYING, sync=FOLLOW)
    await _call(hass, "media_player", "unjoin", entity_id=PANEL)
    assert (await again.command())["value"] == "off"


async def test_a_member_that_cannot_lead_frees_its_old_leader(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    await _grouped(panels)
    with (
        patch("custom_components.youtube_account.multiroom.JOIN_WAIT", 0.1),
        pytest.raises(HomeAssistantError),
    ):
        await _join(hass, TABLET, BEDSIDE)
    assert (await panels[1].command())["value"] == "lead"
    assert (await panels[1].command())["value"] == "off"
    assert (await panels[0].command())["value"] == "off"


async def test_bad_part_is_refused(
    hass: HomeAssistant, panels: list[FakePanel]
) -> None:
    assert not (await panels[0].state(status="idle", sync="lead evil.host"))["success"]
    await asyncio.sleep(0)
    assert _members(hass, PANEL) is None
