# YouTube Account

A Home Assistant integration for a signed-in YouTube account: the home feed, Watch Later, mark watched, and a dashboard card to browse them and play on a TV.

Playback on a TV goes through [YouTube on TV](https://github.com/jorgediez/ha-youtube-on-tv), which controls the YouTube app on a TV over the Lounge protocol. This integration only calls `media_player.play_media` on a YouTube on TV player, so the two have separate release cycles: when YouTube reshapes a page, only this one needs an update.

## Features

- `sensor.youtube_account_home_feed`: your personal home feed (videos, Mixes and playlists), with views, age and the watched bar, as youtube.com shows them. Shorts and ads are left out.
- `sensor.youtube_account_watch_later`: Watch Later with the watched percent of each video.
- Actions: play a video, Mix or playlist on a TV; mark watched; save to, move in and remove from Watch Later; refresh.
- A media source: the feed and Watch Later under **Media** in Home Assistant.
- The feed card, `custom:youtube-feed-card`, loaded on every dashboard with no resource to add.

## Installation

HACS: *HACS > Custom repositories*, add `https://github.com/davbebawy/ha-youtube-account` as an integration, install **YouTube Account**, and restart Home Assistant. Install YouTube on TV as well, for playback.

Manual: copy `custom_components/youtube_account` to your `config/custom_components/` folder and restart.

## Setup

**Settings > Devices & services > Add integration > YouTube Account.** The dialog lists the steps: in a private browser window, sign in to youtube.com, copy the `cookie` request header of a `browse` request (DevTools > Network), paste it, then close the window without signing out. A whole `cookies.txt` export works too, pasted or as a file on the Home Assistant host (give its path; it is read once and not kept, so delete it afterwards). YouTube's Data API has no home feed and yt-dlp's OAuth login no longer works, so cookies are the only way in.

There is one account. **Reconfigure** takes new cookies. When YouTube stops accepting the sign-in, Home Assistant asks for new cookies with the same dialog.

The **YouTube account** device has:

| Entity | Description |
|---|---|
| `sensor.youtube_account_home_feed` | Number of feed items; `items` attribute with each video, Mix or playlist (id, title, channel, duration, thumbnail, url, `details`: views and age, such as 1.5M views and 1d ago, `percent` watched). `updated_at`, `shorts_hidden`, `min_refresh_minutes`, `more` (the feed has another page) |
| `sensor.youtube_account_watch_later` | Number of Watch Later videos; `items` attribute in list order (id, title, channel, duration, `percent` watched, `details`, thumbnail, url). Read with the feed, and again about 20 s after a Watch Later video stops or changes on a YouTube on TV player (its watched bar moved) |
| `binary_sensor.youtube_account_signed_in` | Turns off when YouTube stops accepting the sign-in |
| `button.youtube_account_refresh_home_feed` | Reads the feed and Watch Later again |

The feed and Watch Later are read when asked (the button, `youtube_account.refresh_feed`, opening the media browser or the feed card, Home Assistant starting), never on a timer. The account's **Configure** option *Minimum time between feed reads* (default 15 minutes, up to 7 days) holds off every automatic read: a start or an open reads YouTube only when the last read is older. A read that fails raises an error for the caller and leaves the last lists in place (`read_failed` on the feed sensor). A page that opens but holds no video this version knows counts as failed too, and shows under **Settings > Repairs**: YouTube changed it. The last read is kept on disk (`.storage/youtube_account.feed_cache.<entry id>`), so a restart shows it at once, also an old one while YouTube cannot be read. The Refresh button and `refresh_feed` without `max_age` always read. YouTube refreshes some cookies on each read; they are saved, which keeps the sign-in alive.

## Actions

| Action | Effect |
|---|---|
| `youtube_account.play` | Plays `media` (a video, Mix or playlist id or link: `RD...`, `PL...`, `WL`, `LL`, `youtube.com/playlist?list=...`) on `entity_id`, a YouTube on TV player, with `enqueue` `play` (default), `next`, `add` or `replace`. A Mix sends its first 25 videos and a playlist its first 50, read signed in so a Mix is your own and Watch Later opens. A link to a video inside a list (`watch?v=...&list=...`) plays the video |
| `youtube_account.move` | Moves what plays on `entity_id` (empty: the player that plays) to `target`, see Wall panels |
| `youtube_account.follow_watch_later` | While on (`follow`, default true), videos newly saved to Watch Later join the end of the queue of `entity_id`, a YouTube on TV player. `following` on the Watch Later sensor names the TV |
| `youtube_account.refresh_feed` | Reads the feed again from its first page; with `max_age` only if the last read is older (seconds; raised to the minimum time between reads) |
| `youtube_account.load_more` | Adds the feed's next page (about 30 items) to the end of the feed sensor, up to 300 items. Does nothing at the end of the feed |
| `youtube_account.mark_watched` | Marks `video` (id or link) fully watched on the account and drops it from the feed |
| `youtube_account.add_to_watch_later` | Saves `video` (id or link) to Watch Later; one already there stays |
| `youtube_account.not_interested` | Tells YouTube that `video` on the home or music feed is not interesting, or with `channel: true` not to recommend its channel, and drops it (them) from the feed |
| `youtube_account.undo` | Undoes the action that was given the same `undo_id` (any text of the caller's own). `mark_watched`, `remove_from_watch_later` and `not_interested` with an `undo_id` wait 5 s in Home Assistant before they change anything. `play` with one keeps the video it replaced, with its list and place, for 30 s |
| `youtube_account.move_in_watch_later` | Moves `video` (id or link) in Watch Later to just after `after`, or to the top without it. YouTube moves only after another entry, so the top is two moves in one request |
| `youtube_account.remove_from_watch_later` | Removes `videos` (ids or links) from Watch Later, or with `min_percent` every video in the last read list watched that far. Returns `removed`. This changes the account; it is not a hide |

`youtube_account.play` calls `media_player.play_media` on the player:

| What | `media_content_type` | `media_content_id` | `extra` |
|---|---|---|---|
| A video | `video` | the 11-character id | |
| A Mix | `playlist` | its first 25 video ids, comma separated | `list_id`: the Mix id, so the TV keeps the Mix going |
| A playlist | `playlist` | its first 50 video ids, comma separated | |

Played now (not `next` or `add`), a known video, or the first one of a list, carries `extra.position`: 0 when unwatched or watched past 95%, else its exact resume second (the tile's `watchEndpoint.startTimeSeconds`; the red bar's percent when that is missing), or where a TV has it now or stopped it since the last read. No position is sent for a Mix, a live stream, or a video whose place is not known: a list then starts at 0, a single video where the TV decides. `media` also takes a comma list of video ids. `enqueue` is passed as given. Resume and moving a video between TVs are YouTube on TV actions (`youtube_on_tv.resume`, `youtube_on_tv.transfer`; to or from a panel: `youtube_account.move`), as is the last watched sensor.

## Wall panels

A Kiosk Satellite panel with the `panel-youtube` plugin (0.5.0 or later) becomes a media player by itself: `media_player.<panel name>_youtube`. No setup, no helper, no sensor. The plugin opens one websocket subscription (`youtube_account/panel/connect`); commands go down it, and the panel sends its state (`youtube_account/panel/state`) only when the video, play state, list, speed or place changes by itself. Offline, the player is unavailable.

- A panel opens a list by its id, so Watch Later there is the live list, not a copy. A list of other videos goes as one of YouTube's temporary lists (`watch_videos`).
- `WL` as media goes on with Watch Later at its first unwatched video. `enqueue: add` adds to the panel's own queue; `next` is refused.
- `youtube_account.move` moves the open video, its place and its list between any two players (panel or TV). The first pauses, and closes once the other one reads playing on that video (YouTube itself stays open there). No start within 30 s: the action fails and the first plays on. One move runs at a time; a second **Bring YouTube here** on the same panel meanwhile does nothing. Without `entity_id` it takes the one that plays, else the last one paused. The panel's **Bring YouTube here** action calls the same.
- Panels play in sync as a player group: `media_player.join` on the panel that leads, with the others as `group_members`, and `media_player.unjoin` (on the leader it ends the group, on a follower only that one leaves). Each wakes and brings YouTube to the front. Needs `panel-youtube` 0.6.0 and the Multiroom sync switch in Morphe's Remote control settings. One that does not join in 45 s is named in the error and left out. A group is read from what the panels report, so nothing is stored.
- In a group, play, pause, seek, next, previous and a new video on any member go to the leader; stop on a follower takes it out and closes its video. A move of a member's video takes the leader's.
- `follow_watch_later` is for TVs only.

## Media source

The feed and Watch Later show under **Media > YouTube** and in a player's media browser. For a YouTube on TV player an item resolves to what its `play_media` takes: a video id (type `video`), or a Mix or playlist as comma separated video ids (type `playlist`). Any other player gets the youtube.com link (type `video/youtube`); only players that open YouTube links can use it. Opening the browser reads the feed again when the last read is older than 15 minutes (or the minimum time between reads).

## Feed card

The integration loads the card on every dashboard; no resource is needed:

```yaml
type: custom:youtube-feed-card
layout: auto        # list on a phone, grid with a Now playing panel when wide
players:            # default: every YouTube on TV player
  - entity: media_player.youtube_on_living_room
    name: Living room
    open:           # optional: opens YouTube when it's closed
      action: script.open_youtube
      data: {}
```

Other options: `player_options` (name, `open` and `app` per found player, keyed by entity; `app` names the app's own media player that reports `app_state`, as MuTube does: while it reads `foreground` and changed in the last 3 minutes, Play goes straight in with no open and no 2 s wait; `volume` is what the volume slider reads and sets: a number or a media player, or `{entity, action, step}` when a script sets it, which gets `level`, 0 to 100; `false` for no slider; `more` is a list of card configs shown for this player only, under More controls), `exclude`, `ios_browser: brave` ("Here" links open in Brave on an iPhone or iPad), `max_age` (seconds; read the feed again on open when older), `clean_percent` (watched this far, a video leaves home, and Watch Later "Clean up" removes it), `session` (the last watched sensor; default: the one YouTube on TV has), `now_playing_cards` (a list of card configs shown under Now playing for every player, such as player controls the dashboard already defines; a `decluttering-card` template shares one set with another view).

Three tabs choose the source; the players follow it. **YouTube** is the home feed without its music (the tiles YouTube marks as music, and Mixes). **YouTube Music** is YouTube's own Music filter of that feed, read by `youtube_account.music_feed` only when the tab opens (older than `max_age`) or on Refresh, and kept in memory; it plays on the same players. **Music** is Music Assistant (shown when it has a player; `music: false` leaves it out): its library by type, a search, and its players, with shuffle, repeat and the next song under the picked one. There a playlist, album or artist takes the queue's place and a track plays in front of it; **Move here** moves the queue and **Sync** groups two players that can. "Playing now" in the list shows both kinds; a tap on one of the other kind opens its tab. Covers that lie on the Music Assistant server come through Home Assistant (`/api/youtube_account/cover/<key>/<image>`): no sign-in, a key that is new at each start, and nothing but pictures by their id. The list of the music queue is not shown: Music Assistant's queue action gives only the song now and the next.

Under Now playing, **Queue** lists what plays now and next on that player, read from its YouTube on TV queue list (`todo.<player>_queue`, found on the player's device; a `queue` entry in `players` or `player_options` names another), each with Remove. Drag a row's grip to move it (`todo/item/move`; never before the playing video). In Now playing, **Watch Later next** queues every Watch Later video watched less than `clean_percent` right after the playing one, in list order (up to 50; those already queued are skipped); and then follows Watch Later: the button reads **Watch Later: on**, and a video saved there joins the end of that queue by itself, with the card closed too (`youtube_account.follow_watch_later`; a tap stops it, and it stops 2 minutes after the TV has no video open). A video saved outside Home Assistant joins at the next read of Watch Later: a Watch Later video ending on the TV, or the card opening. With nothing playing it reads **Play Watch Later** and starts them (a closed YouTube needs the player's `open` action). In Watch Later, Play on a video plays it and queues the videos below it (up to 50) as one list, and a grip on each video drags it to a new place (`youtube_account.move_in_watch_later`). A player with an `open` action that reads off gets YouTube opened first; the play goes out once the player answers (up to 30 s), because a play sent to a closed Apple TV app shows the video in a quarter of the screen and drops the list. Another Play in that wait replaces the first: only the newest pick is sent. Home leaves out videos in Watch Later, in that queue, and watched `clean_percent` or more (never music: a song is played again); a video (or Mix, or playlist) sent with Queue, Next or Save leaves home at once and comes back if the call fails; so does one marked Watched or Not interested, and one removed from Watch Later leaves that list the same way. Watched, Remove, Clean up and Not interested show **Undo** for 5 s; Not interested also **Not this channel**. A Play over an open video shows Undo for 10 s. A hidden video shows again the next time the card opens, unless the account took it off the feed. Save, Watched and Remove hold no buttons: tap the next one right away, the integration sends them to YouTube one at a time. An update changes only the tiles and panels that differ, so the page keeps its place. **More videos** at the end of home calls `youtube_account.load_more`.

Every action goes to the player in **Now playing**: the one playing (the latest to start), else the one last picked there. The button on top of Now playing names it and opens the list of all players: what plays first, then what is ready, and the offline ones folded into one line. A tap on a name controls that player and changes nothing on it. **Move here** sends the open video there. With a video open on a wall panel, **Sync** lets another panel play it too and **Synced** takes it out again (`media_player.join`, `unjoin`: Wall panels). A player with a video open has a **volume slider**, in Now playing and in its row of the list. It sets that player only, also in a group: there Now playing shows one slider for each member. A wall panel's is its kiosk's `number.<panel>_volume`, also when it plays as a Music Assistant player (`media_player.<panel>`, with or without a number behind it: the player's own level is only a share of the device's); for another player name one in `player_options` (`volume`, under Other options). The level goes out when the slider is let go; the speaker icon mutes (a player with its own mute uses that, another goes to 0 and back to the level it had). Each row in use also has **play or pause** and **close the video** for that player. Under the picked player's video: a **seek bar**, previous, back 10 s, play or pause, forward 30 s and next; in a group they move every screen. **More controls** folds away what only some players have: a player's `more` cards, and for a wall panel the speed, quality, sleep timer and loop of its `panel-youtube` plugin, when that plugin's extra entities are on. The list opens from the bottom on a phone and under the button elsewhere. The clock of the open video runs on its own and moves only when a report differs by 1.5 s or more; the rate is the player's speed, measured from two reports when the TV plays faster than it tells the remote protocol (TizenTube at 2x reports speed 1). With a mouse, a video's actions show on hover, each icon with its name. The gear (admins only) edits the minimum time between feed reads in the card: it saves the account's Configure option; **All settings** opens the integration page.

Play, Next and Queue call `youtube_account.play`; Watched, Save and Remove call the account actions; Remove in Queue calls `todo.remove_item`; Resume calls `youtube_on_tv.resume` (on a panel: `youtube_account.play`), Move here calls `youtube_account.move`.

## Where the parsing comes from

YouTube changes its pages without notice. When a read breaks, start from the source each part copies. Function names are from yt-dlp 2026.07.04; on a newer yt-dlp, search its `extractor/youtube/` folder for the renderer name instead:

| Part | Reads | Source to compare with |
|---|---|---|
| Home feed (`youtube.fetch_feed`) | `https://www.youtube.com/` page, `var ytInitialData`: `lockupViewModel` tiles (`contentType` VIDEO or PLAYLIST, Mix ids start `RD`), `shortsLockupViewModel` (counted, left out), `adSlotRenderer` (left out). Views and age from `metadata.lockupMetadataViewModel...metadataRows[].metadataParts[]` after the channel; duration and LIVE from `thumbnailBottomOverlayViewModel.badges`; watched bar from `progressBar.thumbnailOverlayProgressBarViewModel.startPercent`. More tiles: `continuationItemRenderer` token to `youtubei/v1/browse`; the last token is kept for `load_more`, which reads the home page again for its ytcfg and posts that token (`scripts/live_probe.sh more`) | yt-dlp's `:ytrec` feed (`yt_dlp/extractor/youtube/_tab.py`, `YoutubeTabBaseInfoExtractor._rich_entries` and `_extract_lockup_view_model`), which this replaced because its entries drop views, age and progress. Tile shapes shared with the TV app: youtube-hub `FINDINGS.md` F3, F4 |
| Watch Later (`youtube.fetch_watch_later`) | `https://www.youtube.com/playlist?list=WL` page, `playlistVideoRenderer`, page shape in youtube-hub `FINDINGS.md` F6; this code also reads `lengthSeconds` and the `videoInfo` runs | yt-dlp's playlist parsing (`_tab.py`, `YoutubeTabBaseInfoExtractor._playlist_entries`); measured signed in, 2026-10-02: F6 |
| Move in Watch Later | `browse/edit_playlist` `ACTION_MOVE_VIDEO_AFTER` (`setVideoId`, `movedSetVideoIdPredecessor`) | youtube-hub `FINDINGS.md` F26, probed on a custom list 2026-10-21; on WL not yet |
| Save to and remove from Watch Later | `youtubei/v1/browse/edit_playlist`, the web form in youtube-hub `FINDINGS.md` F5 | what youtube.com sends from a playlist's "Remove from Watch Later" (DevTools, Network); the TV form: F5 |
| Signed requests (`youtube._Web`) | `ytcfg.set({...})` blocks for `INNERTUBE_CONTEXT`, `INNERTUBE_CLIENT_VERSION`, `VISITOR_DATA`, `SESSION_INDEX`, `DELEGATED_SESSION_ID`, `LOGGED_IN`; `Authorization: SAPISIDHASH <ts>_<sha1(ts SAPISID origin)>` plus the 1P and 3P forms | yt-dlp `yt_dlp/extractor/youtube/_base.py` (`_make_sid_authorization`, `_get_sid_authorization_header`, `generate_api_headers`, `extract_ytcfg`) |
| Mixes, playlists, mark watched | yt-dlp `extract_info` (flat) and `mark_watched` | yt-dlp; the version Home Assistant core pins for `media_extractor` (2026.07.04 on HA 2026.9) |

## Moving from the account inside YouTube on TV

Earlier builds of a YouTube on TV fork held this account as a second kind of entry. To move:

1. Remove the old "YouTube account" entry under YouTube on TV, so its entity ids are free.
2. Add **YouTube Account** with the same cookies. The entities come back with the same ids.
3. Change callers of `youtube_on_tv.refresh_feed`, `.mark_watched`, `.add_to_watch_later` and `.remove_from_watch_later` to `youtube_account.*`. `play_media` with a Mix or playlist id becomes `youtube_account.play`.

## Privacy

- The account's cookies are stored in Home Assistant's config entry (and so in its backups). They are a signed-in Google session: they are redacted from diagnostics and never shown in an entity. Remove the session any time under Google Account > Security > Your devices.
- The integration talks to `www.youtube.com` (pages, `youtubei` calls and yt-dlp) and links thumbnails on `i.ytimg.com`.

## Development

```bash
uv venv --python 3.14 .venv
VIRTUAL_ENV=.venv uv pip install -r requirements_test.txt
.venv/bin/ruff check . && .venv/bin/ruff format --check .
.venv/bin/python -m pytest
cd scripts/card-smoke && pnpm install && pnpm test
```

`scripts/live_probe.sh feed|more|watch_later` runs this checkout's `youtube.py` on a Home Assistant box (over `ssh home-assistant`) against the stored account cookies, read only, and prints a summary with no cookies. Use it before and after a parser change.

## License

[GPL-3.0](LICENSE). Parts of this code started in [YouTube on TV](https://github.com/jorgediez/ha-youtube-on-tv), also GPL-3.0.
