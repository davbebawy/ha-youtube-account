"""Panels that play in sync, as one player group.

Not named group.py: Home Assistant loads that as a platform of its group integration.

Morphe's Multiroom sync does the work between the panels. Each panel reports its
part ("lead ADDRESS" or "follow ADDRESS"), so a group is only read here, never
kept: it comes back by itself after a restart and ends when the panels end it.
"""

from __future__ import annotations

import asyncio

from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import entity_registry as er

from .const import DOMAIN
from .panel import DATA_PANELS, UNIQUE_ID_PREFIX, Panel

LEAD = "lead"
FOLLOW = "follow"
OFF = "off"
# Seconds a panel gets to report its part: it may start YouTube first.
JOIN_WAIT = 45


@callback
def async_group(hass: HomeAssistant, panel: Panel) -> list[Panel]:
    """Return the panels of this one's group, the leader first; empty without."""
    role, _, address = panel.sync.partition(" ")
    panels = hass.data[DATA_PANELS].values()
    leader = (
        panel
        if role == LEAD
        else next((p for p in panels if p.sync == f"{LEAD} {address}"), None)
    )
    if not role or leader is None:
        return []
    return [leader, *(p for p in panels if p.sync == f"{FOLLOW} {address}")]


@callback
def async_leader(hass: HomeAssistant, panel: Panel) -> Panel:
    """Return the panel that rules what this one plays: itself without a group."""
    return next(iter(async_group(hass, panel)), panel)


@callback
def async_group_members(hass: HomeAssistant, panel: Panel) -> list[str]:
    """Return the players of the group, the leader first."""
    registry = er.async_get(hass)
    members = (
        registry.async_get_entity_id(
            "media_player", DOMAIN, f"{UNIQUE_ID_PREFIX}{p.unit}"
        )
        for p in async_group(hass, panel)
    )
    return [entity_id for entity_id in members if entity_id]


@callback
def async_follows(panel: Panel) -> bool:
    """Return whether the panel follows, or is about to."""
    return panel.part.startswith(f"{FOLLOW} ")


async def async_join(hass: HomeAssistant, leader: Panel, members: list[Panel]) -> None:
    """Let the members follow the leader.

    Every panel gets its command, also one that is in the group already: that
    brings YouTube to the front there, and starts it when it was closed.
    """
    members = [p for p in dict.fromkeys(members) if p is not leader]
    for panel in (leader, *members):
        panel.check_connected()
    if not members:
        return
    joining = (leader, *members)
    old_leaders = {async_leader(hass, panel) for panel in joining}.difference(joining)
    # A leader that joins another group leaves its own followers without one.
    for panel in members:
        for follower in _followers(hass, panel):
            if follower is not leader and follower not in members:
                follower.async_sync(OFF)

    leader.joins += 1
    try:
        failed = await _async_follow(leader, members)
    finally:
        leader.joins -= 1
        for panel in (leader, *old_leaders):
            _async_end_alone(hass, panel)
    if failed:
        raise _not_joined(failed)


async def _async_follow(leader: Panel, members: list[Panel]) -> list[Panel]:
    """Let the leader lead and the members follow; return who did not."""
    leader.async_sync(LEAD)
    if not await leader.async_wait_sync(LEAD, JOIN_WAIT):
        return [leader]
    follow = f"{FOLLOW} {_address(leader)}"
    for panel in members:
        panel.async_sync(follow)
    joined = await asyncio.gather(
        *(panel.async_wait_sync(follow, JOIN_WAIT) for panel in members)
    )
    failed = [panel for panel, ok in zip(members, joined, strict=True) if not ok]
    for panel in failed:
        # Too slow is not never: it would join after the error. One that got
        # another command meanwhile is not this join's any more.
        if panel.asked == follow:
            panel.async_sync(OFF)
    return failed


@callback
def async_unjoin(hass: HomeAssistant, panel: Panel) -> None:
    """Take a panel out of its group; the leader ends it for all."""
    panel.check_connected()
    group = async_group(hass, panel)
    followers = _followers(hass, panel)
    # Always: it may still be starting for a join.
    panel.async_sync(OFF)
    for follower in followers:
        follower.async_sync(OFF)
    if group and group[0] is not panel:
        _async_end_alone(hass, group[0])


def _address(leader: Panel) -> str:
    role, _, address = leader.sync.partition(" ")
    return address if role == LEAD else ""


@callback
def _followers(hass: HomeAssistant, leader: Panel) -> list[Panel]:
    """Return the panels that follow this one, or are about to."""
    if not (address := _address(leader)):
        return []
    follow = f"{FOLLOW} {address}"
    return [p for p in hass.data[DATA_PANELS].values() if p.part == follow]


@callback
def _async_end_alone(hass: HomeAssistant, leader: Panel) -> None:
    """End a group that has no followers left, unless a join still needs it."""
    if (
        leader.part.startswith(LEAD)
        and not leader.joins
        and not _followers(hass, leader)
    ):
        leader.async_sync(OFF)


def _not_joined(panels: list[Panel]) -> HomeAssistantError:
    return HomeAssistantError(
        translation_domain=DOMAIN,
        translation_key="not_joined",
        translation_placeholders={"names": ", ".join(p.name for p in panels)},
    )
