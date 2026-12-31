"""Media players of the wall panels that run the panel-youtube plugin."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from homeassistant.components.media_player import (
    ATTR_MEDIA_ENQUEUE,
    ATTR_MEDIA_EXTRA,
    MediaPlayerEnqueue,
    MediaPlayerEntity,
    MediaPlayerEntityFeature,
    MediaPlayerState,
    MediaType,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from . import YouTubeAccountConfigEntry, youtube
from .const import DOMAIN
from .coordinator import async_get_account
from .multiroom import (
    async_follows,
    async_group_members,
    async_join,
    async_leader,
    async_unjoin,
)
from .panel import (
    DATA_PANELS,
    SIGNAL_NEW_PANEL,
    UNIQUE_ID_PREFIX,
    WATCH_LATER,
    Panel,
    async_get_panel,
    async_temporary_list,
    watch_link,
)

PARALLEL_UPDATES = 0


async def async_setup_entry(
    hass: HomeAssistant,
    entry: YouTubeAccountConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add a player for each panel, now and when a new one connects."""
    added: set[str] = set()

    @callback
    def add(panel: Panel) -> None:
        if panel.unit not in added:
            added.add(panel.unit)
            async_add_entities([PanelPlayer(panel)])

    entry.async_on_unload(async_dispatcher_connect(hass, SIGNAL_NEW_PANEL, add))
    for panel in list(hass.data[DATA_PANELS].values()):
        add(panel)


class PanelPlayer(MediaPlayerEntity):
    """YouTube on one wall panel."""

    _attr_has_entity_name = True
    _attr_name = None
    _attr_should_poll = False
    _attr_supported_features = (
        MediaPlayerEntityFeature.PLAY
        | MediaPlayerEntityFeature.PAUSE
        | MediaPlayerEntityFeature.STOP
        | MediaPlayerEntityFeature.SEEK
        | MediaPlayerEntityFeature.NEXT_TRACK
        | MediaPlayerEntityFeature.PREVIOUS_TRACK
        | MediaPlayerEntityFeature.PLAY_MEDIA
        | MediaPlayerEntityFeature.MEDIA_ENQUEUE
        | MediaPlayerEntityFeature.GROUPING
    )

    def __init__(self, panel: Panel) -> None:
        """Initialize the player."""
        self._panel = panel
        self._attr_unique_id = f"{UNIQUE_ID_PREFIX}{panel.unit}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, self._attr_unique_id)},
            name=f"{panel.name} YouTube",
            model="Panel YouTube",
        )

    async def async_added_to_hass(self) -> None:
        """Follow the panel."""
        self._panel.on_change = self.async_write_ha_state

    async def async_will_remove_from_hass(self) -> None:
        """Stop following the panel."""
        self._panel.on_change = None

    @property
    def available(self) -> bool:
        """Return whether the panel is connected."""
        return self._panel.connected

    @property
    def state(self) -> MediaPlayerState:
        """Return what the panel does."""
        return MediaPlayerState(self._panel.state["status"])

    def _open(self, key: str) -> Any:
        """Return a value of the open video, None without one."""
        if self.state not in (MediaPlayerState.PLAYING, MediaPlayerState.PAUSED):
            return None
        return self._panel.state[key] or None

    @property
    def media_content_id(self) -> str | None:
        """Return the open video."""
        return self._open("video")

    @property
    def media_content_type(self) -> MediaType | None:
        """Return the type of the open media."""
        return MediaType.VIDEO if self._open("video") else None

    @property
    def media_title(self) -> str | None:
        """Return the video's title."""
        return self._open("title")

    @property
    def media_artist(self) -> str | None:
        """Return the video's channel."""
        return self._open("channel")

    @property
    def media_duration(self) -> int | None:
        """Return the video's length in seconds."""
        duration = self._open("duration")
        return round(duration) if duration else None

    @property
    def media_position(self) -> int | None:
        """Return the second at the last report."""
        if not self._open("video"):
            return None
        return round(self._panel.state["position"])

    @property
    def media_position_updated_at(self) -> datetime | None:
        """Return when the panel last reported."""
        return self._panel.updated_at if self._open("video") else None

    @property
    def media_image_url(self) -> str | None:
        """Return the video's thumbnail."""
        video = self._open("video")
        return f"https://i.ytimg.com/vi/{video}/mqdefault.jpg" if video else None

    @property
    def media_image_remotely_accessible(self) -> bool:
        """Let the browser load the thumbnail itself."""
        return True

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Return the speed: the position moves at it between two reports."""
        speed = self._open("speed")
        return {"speed": speed} if speed else None

    @property
    def group_members(self) -> list[str] | None:
        """Return the players in sync with this one, the leader first."""
        return async_group_members(self.hass, self._panel) or None

    async def async_join_players(self, group_members: list[str]) -> None:
        """Let other panels play what this one plays, in sync."""
        panels = []
        for entity_id in group_members:
            if (panel := async_get_panel(self.hass, entity_id)) is None:
                raise ServiceValidationError(
                    translation_domain=DOMAIN,
                    translation_key="not_a_panel",
                    translation_placeholders={"entity_id": entity_id},
                )
            panels.append(panel)
        await async_join(self.hass, self._panel, panels)

    async def async_unjoin_player(self) -> None:
        """Leave the group; the leader ends it."""
        async_unjoin(self.hass, self._panel)

    @callback
    def _send(self, command: str, value: str | None = None) -> None:
        """Send to the panel that rules: a follower would be put back at once."""
        self._panel.check_connected()
        async_leader(self.hass, self._panel).async_send(command, value)

    async def async_media_play(self) -> None:
        """Play."""
        self._send("play")

    async def async_media_pause(self) -> None:
        """Pause."""
        self._send("pause")

    async def async_media_stop(self) -> None:
        """Close the player; a follower leaves its group, or it would open again."""
        if async_follows(self._panel):
            async_unjoin(self.hass, self._panel)
        self._panel.async_send("close")

    async def async_media_next_track(self) -> None:
        """Play the next video."""
        self._send("next")

    async def async_media_previous_track(self) -> None:
        """Play the previous video."""
        self._send("previous")

    async def async_media_seek(self, position: float) -> None:
        """Go to a second."""
        self._send("seek", str(round(position * 1000)))

    async def async_play_media(
        self, media_type: MediaType | str, media_id: str, **kwargs: Any
    ) -> None:
        """Play a video, a comma list of videos, a playlist or a Mix.

        WL alone goes on with Watch Later: its first unwatched video.
        """
        enqueue = kwargs.get(ATTR_MEDIA_ENQUEUE)
        extra = kwargs.get(ATTR_MEDIA_EXTRA) or {}
        position = float(extra.get("position") or 0)
        ids = [youtube.parse_video_id(part) for part in media_id.split(",")]
        videos = [video for video in ids if video]
        if enqueue == MediaPlayerEnqueue.NEXT:
            raise ServiceValidationError(
                translation_domain=DOMAIN, translation_key="panel_no_next"
            )
        if len(videos) != len(ids):
            list_id = youtube.parse_list_id(media_id)
            if list_id is None or enqueue == MediaPlayerEnqueue.ADD:
                raise ServiceValidationError(
                    translation_domain=DOMAIN,
                    translation_key="invalid_video",
                    translation_placeholders={"media_id": media_id},
                )
            if list_id == WATCH_LATER:
                self._send("watchLaterNext")
            else:
                self._send("open", list_id)
            return
        if enqueue == MediaPlayerEnqueue.ADD:
            for video in videos:
                self._send("queueAdd", video)
            return
        list_id = str(extra.get("list_id") or "")
        if not list_id and len(videos) > 1:
            account = async_get_account(self.hass)
            if account is not None and account.all_in_watch_later(videos):
                list_id = WATCH_LATER
            else:
                list_id = await async_temporary_list(self.hass, videos)
        self._send("open", watch_link(videos[0], list_id, position))
