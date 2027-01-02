"""Constants for the YouTube Account integration."""

import logging
from typing import Final

DOMAIN: Final = "youtube_account"
LOGGER = logging.getLogger(__package__)

# The integration that plays on the TV. This integration never imports it: it
# only calls media_player.play_media on that integration's players.
TV_PLATFORM: Final = "youtube_on_tv"
# Players this integration treats alike: TVs, and its own wall panels.
PLAYER_PLATFORMS: Final = (TV_PLATFORM, DOMAIN)

# youtube.com serves a script's own agent a consent page.
USER_AGENT: Final = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"
)

# The account's cookies.txt, as YouTube last left it.
CONF_COOKIES: Final = "cookies"
# A cookies.txt on the Home Assistant host, read once by the setup form
# instead of a pasted value. Not stored.
CONF_COOKIES_FILE: Final = "cookies_file"
ACCOUNT_UNIQUE_ID: Final = "youtube_account"

# Option: the shortest time between automatic feed reads (opening the card
# or the media browser, an HA start); Refresh always reads. Up to 7 days.
CONF_MIN_REFRESH: Final = "min_refresh_minutes"
DEFAULT_MIN_REFRESH: Final = 15

# Items read from the home feed; YouTube's first page holds about 30.
FEED_LIMIT: Final = 30
# The filter above YouTube's home feed that holds the account's music.
MUSIC_CHIP: Final = "Music"
# Home feed items kept at most; "More videos" stops here.
FEED_MAX: Final = 300
# Videos taken from a Mix (endless) or a playlist when it's played.
MIX_LIMIT: Final = 25
PLAYLIST_LIMIT: Final = 50
# Watched this far, a Watch Later video is not queued (the card's clean_percent).
WATCHED_PERCENT: Final = 90
# More new Watch Later videos than this in one read are an earlier short read.
FOLLOW_BURST: Final = 10
# Seconds without a video on the TV until its queue stops following Watch Later.
FOLLOW_IDLE: Final = 120
# Seconds after a Watch Later video stops on a TV before Watch Later is read
# again: YouTube takes a moment to store the new watched bar.
WATCH_LATER_SETTLE: Final = 20
