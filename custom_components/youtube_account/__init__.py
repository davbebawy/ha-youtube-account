"""The YouTube Account integration: home feed, Watch Later and the feed card.

Playback goes through Home Assistant, as media_player.play_media on a YouTube
on TV player or on a wall panel, whose player this integration makes (panel.py).
"""

from __future__ import annotations

import hashlib
from pathlib import Path

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType
from homeassistant.util.hass_dict import HassKey

from .const import DOMAIN
from .coordinator import YouTubeAccountCoordinator, cache_store
from .follow import follow_store
from .music import async_setup_music
from .panel import async_setup_panels
from .services import async_setup_services

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

PLATFORMS: list[Platform] = [
    Platform.BINARY_SENSOR,
    Platform.BUTTON,
    Platform.MEDIA_PLAYER,
    Platform.SENSOR,
]

# The feed card ships with the integration; Home Assistant loads it on every
# dashboard, so there's no resource to add by hand.
CARD_URL = f"/{DOMAIN}/youtube-feed-card.js"
CARD_PATH = Path(__file__).parent / "frontend" / "youtube-feed-card.js"
# The card's address as dashboards load it now.
DATA_CARD: HassKey[str] = HassKey(f"{DOMAIN}_card")

type YouTubeAccountConfigEntry = ConfigEntry[YouTubeAccountCoordinator]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Set up the actions and the feed card."""
    async_setup_services(hass)
    async_setup_panels(hass)
    async_setup_music(hass)
    await _async_register_card(hass)
    return True


async def _async_register_card(hass: HomeAssistant) -> None:
    """Serve the feed card and load it on every dashboard."""
    # Imported here: tests run without the frontend.
    from homeassistant.components.frontend import (  # noqa: PLC0415
        DATA_EXTRA_MODULE_URL,
    )
    from homeassistant.components.http import StaticPathConfig  # noqa: PLC0415

    if hass.http is None or DATA_EXTRA_MODULE_URL not in hass.data:
        return
    await hass.http.async_register_static_paths(
        [StaticPathConfig(CARD_URL, str(CARD_PATH), cache_headers=False)]
    )
    hass.data[DATA_CARD] = ""
    await _async_address_card(hass)


async def _async_address_card(hass: HomeAssistant) -> None:
    """Point dashboards at the card file as it is now.

    Its address holds the content's hash, so browsers fetch a changed file and
    only that. Done at each setup of the entry too: a reload brings in a new
    card without a restart.
    """
    from homeassistant.components.frontend import (  # noqa: PLC0415
        add_extra_js_url,
        remove_extra_js_url,
    )

    if (old := hass.data.get(DATA_CARD)) is None:
        return
    content = await hass.async_add_executor_job(CARD_PATH.read_bytes)
    url = f"{CARD_URL}?v={hashlib.sha256(content).hexdigest()[:12]}"
    if url == old:
        return
    if old:
        remove_extra_js_url(hass, old)
    add_extra_js_url(hass, url)
    hass.data[DATA_CARD] = url


async def async_setup_entry(
    hass: HomeAssistant, entry: YouTubeAccountConfigEntry
) -> bool:
    """Set up the account from a config entry."""
    account = YouTubeAccountCoordinator(hass, entry)
    fresh = await account.async_load_cache()
    if account.data is None:
        await account.async_config_entry_first_refresh()
        fresh = True
    entry.runtime_data = account
    entry.async_on_unload(account.async_follow_tvs())
    entry.async_on_unload(await account.follow.async_start())
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    if not fresh:
        # In the background: the lists and the wall panels' players are there
        # meanwhile, and stay when YouTube cannot be read.
        entry.async_create_background_task(
            hass, account.async_read_old_cache(), f"{DOMAIN} first read"
        )
    await _async_address_card(hass)
    return True


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Delete what the account kept on disk."""
    await follow_store(hass, entry.entry_id).async_remove()
    await cache_store(hass, entry.entry_id).async_remove()


async def async_unload_entry(
    hass: HomeAssistant, entry: YouTubeAccountConfigEntry
) -> bool:
    """Unload a config entry."""
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
