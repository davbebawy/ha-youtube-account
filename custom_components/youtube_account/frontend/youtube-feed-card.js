/*
 * YouTube feed card, shipped with the YouTube Account integration.
 *
 * Shows the signed-in home feed and Watch Later, "Continue watching", and
 * Now playing for one player at a time, with that player's queue (its
 * YouTube on TV to-do list). Each video shows its views, age and
 * watched bar as youtube.com does. Home leaves out videos in Watch Later
 * or in the queue; one queued or saved here leaves at once. "More videos"
 * calls youtube_account.load_more. Tapping a thumbnail shows its actions as
 * icons on top of it; with a mouse, hovering does. Every action goes to the
 * player in Now playing: the one playing, else the last one picked there.
 * Account buttons call youtube_account.refresh_feed, .mark_watched,
 * .add_to_watch_later and .remove_from_watch_later. Play, Next and Queue
 * call youtube_account.play, which expands a Mix or playlist and calls
 * media_player.play_media on the YouTube on TV player. Resume on a TV
 * calls youtube_on_tv.resume, Move here calls youtube_account.move.
 * The button on top of Now playing names the player and opens the list of all
 * players (_deviceList): a tap on a name controls that one, Move here sends the
 * video there, and Sync lets another wall panel play it in sync
 * (media_player.join on the group's leader; Synced takes it out again).
 * Play on a Watch Later video plays it and queues the videos below it (up
 * to 50 in all), sent to the player as one list. With YouTube closed on a
 * player that has an open action, every play opens YouTube first and waits
 * for it. The queue and Watch Later reorder by dragging a row's grip:
 * todo/item/move and youtube_account.move_in_watch_later.
 *
 * An update changes only the tiles and panels that differ (_render, _patchFeed),
 * so the page does not flash or lose its place. Save, Watched and Remove show at
 * once and hold no buttons; the integration sends them to YouTube in turn.
 *
 *   type: custom:youtube-feed-card
 *   players:                     # optional fixed list; default: every YouTube on TV
 *     - entity: media_player.youtube_on_tv   # player, found again on each update
 *       name: Apple TV
 *       open:                    # optional: how to open YouTube when it's off
 *         action: script.apple_tv_launch_app
 *         data: { source: YouTube }
 *   player_options:              # with no players list: name/open/app per found player
 *     media_player.youtube_on_tv: { name: Apple TV, open: { ... }, app: media_player.mutube }
 *   (per player) volume: number.x   # volume slider while in use: a number, or a media_player
 *     or { entity: media_player.x, action: script.y, step: 2 }: the script gets level, 0-100;
 *     default for a wall panel, also as a music player: number.<panel>_volume; volume: false shows none
 *   (per player) more: [card, ...]  # cards under More controls, shown for this player only
 *   music: false                 # no Music tab (default: one when Music Assistant has a player)
 *   exclude: [media_player.x]    # with no players list: players to leave out
 *   layout: auto                 # auto | list | grid (auto: grid from 520 px)
 *   ios_browser: brave           # optional: "Here" links open in Brave on iPhone/iPad
 *   max_age: 900                 # read the feed again on open when older (s)
 *   clean_percent: 90            # Watch Later "Clean up" removes videos watched this far
 *   session: sensor.x            # last watched sensor; default: YouTube on TV's
 *   (per player) queue: todo.x   # queue list; default: the player's device's
 */

const DEFAULT_FEED = "sensor.youtube_account_home_feed";
// Used when no YouTube on TV last watched sensor is found.
const DEFAULT_SESSION = "sensor.youtube_account_last_watched";
const DEFAULT_WATCH_LATER = "sensor.youtube_account_watch_later";
// Videos sent as one list: the account's own playlist limit (const.py).
const LIST_LIMIT = 50;
// Opening YouTube on a closed player: how long to wait for it to answer, and
// how long after that before a play (the app answers before it is ready).
const OPEN_WAIT_MS = 30000;
const OPEN_SETTLE_MS = 2000;
// How long after its last change an app that reports itself in front counts as
// in front: the Apple TV screensaver leaves MuTube's app_state at foreground.
// Keep it below the Apple TV's screensaver delay (Settings > General > Screen Saver).
const APP_FRONT_MS = 3 * 60 * 1000;
// A volume set here shows until the player reports it, or this long after the
// call was answered: a soundbar passes through the levels in between.
const VOLUME_SETTLE_MS = 3000;
// How long after a seek a report from before it can still come in.
const SEEK_SETTLE_MS = 4000;
// How long a message offers Undo: a change to the account waits as long in Home
// Assistant (undo.py), a replaced video is kept there for longer.
const UNDO_MS = 5000;
const UNDO_PLAY_MS = 10000;
// The level for an unmute when the one before it is not known.
const UNMUTE_LEVEL = 20;
// Home Assistant's MediaPlayerEntityFeature bits.
const FEATURE = { seek: 2, mute: 8, previous: 16, next: 32, stop: 4096, shuffle: 32768, repeat: 262144, group: 524288 };
// Overlay actions that go to the YouTube account, not the TV: they hold no buttons.
const ACCOUNT_ACTS = new Set(["save", "remove", "watched", "dismiss"]);
// Actions that take their tile off the list, so another slides under the pointer.
const LEAVE_ACTS = new Set([...ACCOUNT_ACTS, "next", "add"]);
// Card widths: the feed turns into a grid, then gains a side column.
// A landscape phone (about 750 px inside a pop-up) gets both.
const GRID_MIN_WIDTH = 520;
const SIDE_MIN_WIDTH = 720;
// The tabs, each with its filters. Music leaves the home feed for a tab of its
// own; without that tab the home feed keeps it, and FILTERS_ALL.
const SOURCES = { youtube: "YouTube", ytmusic: "YouTube Music", music: "Music" };
const FILTERS_ALL = [
  ["all", "All"],
  ["video", "Videos"],
  ["mix", "Mixes"],
  ["playlist", "Playlists"],
  ["later", "Watch Later"],
];
const FILTERS = {
  youtube: [["all", "All"], ["playlist", "Playlists"], ["later", "Watch Later"]],
  ytmusic: [["all", "All"], ["video", "Videos"], ["mix", "Mixes"]],
  // Music Assistant's media types; all is for search results.
  music: [["playlist", "Playlists"], ["album", "Albums"], ["artist", "Artists"], ["track", "Tracks"], ["podcast", "Podcasts"], ["radio", "Radio"]],
};
const FIRST_FILTER = { youtube: "all", ytmusic: "all", music: "playlist" };
// Where Music Assistant's search puts each media type, in the order shown.
const FOUND_IN = { track: "tracks", artist: "artists", album: "albums", playlist: "playlists", podcast: "podcasts", radio: "radio" };
const LIBRARY_MAX = 500;
const LIBRARY_AGE_MS = 10 * 60 * 1000;
const SEARCH_MAX = 20;
const SEARCH_WAIT_MS = 400;

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const clock = (seconds) => {
  if (seconds == null || isNaN(seconds)) return "";
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
};

// What a failed call says: an error, or Home Assistant's own answer, which holds one.
const errText = (err) => err?.message || err?.error?.message || err?.body?.message || String(err);

const ago = (iso) => {
  if (!iso) return "";
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
};

// iOS apps that open a link given to them; the link is percent-encoded.
const IOS_BROWSERS = {
  brave: "brave://open-url?url=",
  firefox: "firefox://open-url?url=",
};

const isIOS = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

const line = (paths, size = 22) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICON = {
  panel: line('<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M9 21h6"/>'),
  tv: line('<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>'),
  laptop: line('<rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2 20h20"/>'),
  chevron: line('<path d="M6 9l6 6 6-6"/>', 18),
  check: line('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 16),
  muted: line('<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>', 20),
  start: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M7 4v16l13-8z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  previous: line('<path d="M19 5l-9 7 9 7z"/><path d="M5 5v14"/>'),
  skip: line('<path d="M5 5l9 7-9 7z"/><path d="M19 5v14"/>'),
  back: line('<path d="M4.5 12a7.5 7.5 0 1 0 2.4-5.5L4.5 8.7"/><path d="M4.5 4v4.7h4.7"/>', 26),
  forward: line('<path d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5l2.4 2.2"/><path d="M19.5 4v4.7h-4.7"/>', 26),
  speaker: line('<rect x="6" y="2.5" width="12" height="19" rx="2"/><circle cx="12" cy="14.5" r="3.5"/><path d="M12 6.5h.01"/>'),
  shuffle: line('<path d="M3 6h3.5l9 12H21M3 18h3.5l2.6-3.4M13 9.4L15.5 6H21M18.5 3.5L21 6l-2.5 2.5M18.5 15.5L21 18l-2.5 2.5"/>', 20),
  repeat: line('<path d="M4 11V9a3 3 0 0 1 3-3h13M20 13v2a3 3 0 0 1-3 3H4M17.5 3.5L20 6l-2.5 2.5M6.5 15.5L4 18l2.5 2.5"/>', 20),
  radio: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="2"/><path d="M8 8a5.7 5.7 0 0 0 0 8M16 8a5.7 5.7 0 0 1 0 8M5 5a9.9 9.9 0 0 0 0 14M19 5a9.9 9.9 0 0 1 0 14"/></svg>',
  volume: line('<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"/>', 20),
  close: line('<path d="M6 6l12 12M18 6L6 18"/>'),
  play: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M7 4v16l13-8z"/></svg>',
  next: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l9 7-9 7z"/><path d="M19 5v14"/></svg>',
  add: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  here: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>',
  later: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  remove: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>',
  watched: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><path d="M8.5 12l2.5 2.5 4.5-5"/></svg>',
  dismiss: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M5.7 5.7l12.6 12.6"/></svg>',
  settings: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h9M19 6h1M4 12h3M13 12h7M4 18h11M21 18h-1"/><circle cx="16" cy="6" r="2.5"/><circle cx="10" cy="12" r="2.5"/><circle cx="18" cy="18" r="2.5"/></svg>',
  drag: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
};

class YouTubeFeedCard extends HTMLElement {
  setConfig(config) {
    this._config = { layout: "auto", max_age: 900, clean_percent: 90, ...config };
    this._filter = "all";
    this._picked = null;
    this._busy = this._busy || new Map(); // scope ("player", the TV, or "account") to its number of running holds
    this._playPick = this._playPick || 0; // counts plays asked for; only the newest is sent
    this._joining = this._joining || new Set(); // panels asked to join a group, not answered yet
    this._opening = this._opening || new Map(); // player entity to its open of YouTube under way
    this._levels = this._levels || new Map(); // player entity to its level before a mute
    this._volumes = this._volumes || new Map(); // player entity to the volume set here and not reported yet
    this._toast = null;
    this._confirm = false;
    this._settings = null; // the open settings panel: { value, saving, error }
    this._savedMins = null; // a saved minimum the feed sensor does not show yet
    this._refreshed = false;
    this._target = this._load("target");
    this._choice = null; // the player picked in Now playing on this visit
    this._musicTarget = this._load("target:music"); // the same two for the Music tab
    this._musicChoice = null;
    this._wanted = this._load("source") || "youtube"; // the tab: see _source
    this._songs = this._songs || {}; // YouTube Music, as read by this page: { items, more, updated_at, busy, error }
    this._library = this._library || new Map(); // Music Assistant media type to { items, at, busy, error }
    this._search = this._search || { text: "", found: null, busy: false, error: null };
    this._upNext = null; // { key, text } of the music player shown
    this._np = {}; // Now playing clock per player: see _anchor
    this._queue = null; // { id, items } of the target player's queue list
    this._gone = new Set(); // queued, saved, dismissed or marked watched on this visit: off home at once
    this._leaving = new Set(); // those of them whose call still runs
    this._removed = new Map(); // video id to whether its removal from Watch Later was answered
    for (const el of this._allNpCards()) el.remove();
    this._npCards = new Map(); // player ("" for all) to its built cards: see _mountNpCards
    this._npGen = (this._npGen || 0) + 1; // a build started for an older config is dropped
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._shown = this._lastFeedKey = null; // drawn anew with the next state
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    this._pruneRemoved();
    // Players and the session change every few seconds and touch only their
    // own parts; the feed is compared only when it changed.
    const feedKey = this._feedKey();
    const liveKey = this._liveKey();
    if (feedKey !== this._lastFeedKey) {
      this._lastFeedKey = feedKey;
      this._lastLiveKey = liveKey;
      this._render();
    } else if (liveKey !== this._lastLiveKey) {
      this._lastLiveKey = liveKey;
      this._renderLive();
    }
    this._syncVolumes();
    this._listenReady();
    if (first) this._maybeRefresh();
    this._syncQueue();
    for (const el of this._allNpCards()) el.hass = hass;
  }

  _allNpCards() {
    return [...(this._npCards?.values() || [])].flat();
  }

  connectedCallback() {
    this._observer = new ResizeObserver(() => {
      if (this._mode() !== this._shown) this._render();
    });
    this._observer.observe(this);
    // The Now playing clock runs here, in place; HA's reports only correct it.
    this._tick = setInterval(() => this._tickNp(), 1000);
    // A pop-up re-attaches the card each time it opens, and that is a new visit: read
    // the feed again if it's old, follow what plays, and show again what left home.
    this._refreshed = false;
    this._choice = this._musicChoice = null;
    this._gone = new Set(this._leaving);
    if (this._hass && this.shadowRoot?.querySelector(".feed")) this._render();
    if (this._search?.busy && this._hass) this._find(this._search.text); // closed while it searched
    this._listenReady();
    this._checkCovers();
    this._maybeRefresh();
    this._syncQueue();
  }

  disconnectedCallback() {
    this._observer?.disconnect();
    clearInterval(this._tick);
    this._unsubQueue();
    this._closeDevices();
    this._endSlide();
    clearTimeout(this._searchTimer);
    clearTimeout(this._coverTimer);
    this._listenReady(); // not connected: stops listening
  }

  getCardSize() {
    return 8;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6 };
  }

  static getStubConfig() {
    return {};
  }

  // Data

  _load(key) {
    try {
      return localStorage.getItem(`youtube-feed-card:${key}`);
    } catch (e) {
      return null;
    }
  }

  _save(key, value) {
    try {
      localStorage.setItem(`youtube-feed-card:${key}`, value);
    } catch (e) {
      /* private window: the choice lasts this visit only */
    }
  }

  _state(entityId) {
    return this._hass?.states?.[entityId];
  }

  // The tabs there are: YouTube Music needs its action, Music a Music Assistant player.
  _sources() {
    const music = this._config.music !== false && this._playerIds("music_assistant").length > 0;
    return ["youtube", ...(this._hass?.services?.youtube_account?.music_feed ? ["ytmusic"] : []), ...(music ? ["music"] : [])];
  }

  // An answer from the list of all entities. Home Assistant gives a new list only
  // when one is added, removed or changed, so each answer is looked up once per list.
  _fromEntities(key, look) {
    const entities = this._hass?.entities || {};
    if (this._idsOf !== entities) {
      this._idsOf = entities;
      this._ids = new Map();
    }
    if (!this._ids.has(key)) this._ids.set(key, look(entities));
    return this._ids.get(key);
  }

  // The media players of these integrations.
  _playerIds(...platforms) {
    return this._fromEntities(platforms.join(), (entities) => Object.keys(entities)
      .filter((id) => id.startsWith("media_player.") && platforms.includes(entities[id].platform)).sort());
  }

  get _source() {
    return this._sources().includes(this._wanted) ? this._wanted : "youtube";
  }

  _showSource(source) {
    if (source === this._source) return;
    this._wanted = source;
    this._save("source", source);
    this._readFor = source;
    this._filter = source === "music" && this._search.text ? "all" : FIRST_FILTER[source];
    this._confirm = false;
    this._picked = null;
    this._settings = null;
    this._renderSettings();
    this._render();
    this._syncQueue();
    this._readSource();
  }

  // Reads what the open tab shows, when it is not here yet or old.
  _readSource(force = false) {
    if (!this._hass || !this.isConnected) return;
    if (this._source === "ytmusic") this._readSongs(force ? {} : { max_age: this._config.max_age });
    if (this._source === "music" && !this._search.text) {
      if (this._filter === "all") this._filter = FIRST_FILTER.music;
      this._readLibrary(force);
    }
  }

  // An action that answers with data.
  async _ask(domain, service, service_data, target) {
    const answer = await this._hass.callWS({ type: "call_service", domain, service, service_data, ...(target ? { target } : {}), return_response: true });
    return answer?.response || {};
  }

  async _readSongs(data) {
    if (this._songs.busy) return;
    this._songs = { ...this._songs, busy: true, error: null };
    this._render();
    try {
      this._songs = { ...(await this._ask("youtube_account", "music_feed", data)), busy: false };
    } catch (err) {
      this._songs = { ...this._songs, busy: false, error: errText(err) };
    }
    this._render();
  }

  // Which Music Assistant to ask, and where its covers are.
  async _musicServer() {
    const server = await this._hass.callWS({ type: "youtube_account/music" });
    this._covers = server.covers;
    return server.entry_id;
  }

  // Home Assistant may have restarted while this page stayed open or the pop-up was
  // closed: the covers then have new links. What was read stays; only the links
  // change. Music Assistant can take a while to be back, so a few more tries.
  async _checkCovers(wait = 10000) {
    clearTimeout(this._coverTimer);
    if (!this._covers || !this.isConnected) return;
    const had = this._covers;
    try {
      await this._musicServer();
    } catch (err) {
      if (this.isConnected && wait <= 160000) this._coverTimer = setTimeout(() => this._checkCovers(wait * 2), wait);
      return;
    }
    if (this._covers !== had) this._render();
  }

  _listenReady() {
    const conn = this.isConnected ? this._hass?.connection : null;
    if (conn === (this._readyConn || null)) return;
    this._readyConn?.removeEventListener?.("ready", this._onReady);
    this._readyConn = conn;
    this._onReady = this._onReady || (() => this._checkCovers());
    conn?.addEventListener?.("ready", this._onReady);
  }

  async _readLibrary(force = false) {
    const type = this._filter;
    const had = this._library.get(type);
    if (had?.busy || (!force && had?.items && Date.now() - had.at < LIBRARY_AGE_MS)) return;
    this._library.set(type, { ...had, busy: true, error: null });
    this._render();
    try {
      const config_entry_id = await this._musicServer();
      const { items } = await this._ask("music_assistant", "get_library", { config_entry_id, media_type: type, limit: LIBRARY_MAX, order_by: "name" });
      this._library.set(type, { items: (items || []).map((i) => this._song(i)), at: Date.now() });
    } catch (err) {
      this._library.set(type, { ...had, busy: false, error: errText(err) });
    }
    this._render();
  }

  // Search as it is typed, once the typing rests; an older answer that comes late is dropped.
  _typed(typed) {
    const was = this._search.text;
    const text = typed.trim();
    if (text === was) return; // a space at the end: the search under way goes on
    clearTimeout(this._searchTimer);
    this._search = { ...this._search, text };
    if (!text) {
      this._search = { text: "", found: null, busy: false, error: null };
      if (this._filter === "all") this._filter = FIRST_FILTER.music;
      this._render();
      this._readLibrary();
      return;
    }
    if (!was) this._filter = "all";
    this._search = { ...this._search, busy: true, error: null };
    this._render();
    this._searchTimer = setTimeout(() => this._find(this._search.text), SEARCH_WAIT_MS);
  }

  async _find(text) {
    let found = null;
    let error = null;
    try {
      const config_entry_id = await this._musicServer();
      const answer = await this._ask("music_assistant", "search", { config_entry_id, name: text, limit: SEARCH_MAX });
      found = Object.values(FOUND_IN).flatMap((key) => answer[key] || []).map((i) => this._song(i));
    } catch (err) {
      error = errText(err);
    }
    if (this._search.text !== text) return;
    this._search = { text, found, error, busy: false };
    this._render();
  }

  // A Music Assistant item as a tile.
  _song(i) {
    const by = (i.artists || []).map((a) => a.name).filter(Boolean).join(", ");
    return {
      kind: "song",
      type: i.media_type,
      id: i.uri,
      title: i.version ? `${i.name} (${i.version})` : i.name,
      by: [by, i.media_type === "track" && i.album?.name].filter(Boolean).join(" - "),
      image: i.image,
    };
  }

  // A cover's link: from the Music Assistant server through Home Assistant, from Apple
  // in the size of a tile. Another plain http link would not load on an https page.
  _cover(url) {
    if (!url) return "";
    const own = /\/imageproxy\/([0-9a-f]{64})/.exec(url);
    if (own) return this._covers ? `${this._covers}${own[1]}` : "";
    if (!url.startsWith("https://")) return "";
    return /^https:\/\/[^/]+\.mzstatic\.com\//.test(url) ? url.replace(/\/\d+x\d+bb\.(jpg|png)$/, "/300x300bb.jpg") : url;
  }

  _songItems() {
    if (!this._search.text) return this._library.get(this._filter)?.items || [];
    return (this._search.found || []).filter((i) => this._filter === "all" || i.type === this._filter);
  }

  // Plays on a music player. A list takes the queue's place; a track goes in front of it.
  _playSong(item, enqueue, done, radio_mode = false) {
    const target = this._targetPlayer();
    if (!target) return this._showToast("No music player is on", true);
    const list = item.type !== "track" || radio_mode;
    this._call("music_assistant", "play_media", {
      entity_id: target.entity,
      media_id: item.id,
      media_type: item.type,
      enqueue: enqueue === "play" && list ? "replace" : enqueue,
      ...(radio_mode ? { radio_mode } : {}),
    }, `${done} on ${this._playerName(target)}`, "music").then((ok) => {
      if (!ok) return;
      this._upNext = null; // the queue is another one now
      this._syncUpNext();
    });
  }

  _isMusic(player) {
    return this._hass?.entities?.[player?.entity]?.platform === "music_assistant";
  }

  // Whether the open tab plays on this player.
  _fits(player) {
    return this._isMusic(player) === (this._source === "music");
  }

  _musicPlayers() {
    if (this._config.music === false) return [];
    const entities = this._hass?.entities || {};
    const exclude = this._config.exclude || [];
    return this._playerIds("music_assistant")
      .filter((id) => !entities[id].hidden && !exclude.includes(id) && this._state(id))
      .map((entity) => ({ ...this._config.player_options?.[entity], entity }));
  }

  _players() {
    return [...this._videoPlayers(), ...this._musicPlayers()];
  }

  _videoPlayers() {
    if (this._config.players?.length) {
      return this._config.players.map((p) => (typeof p === "string" ? { entity: p } : p));
    }
    // Found again on every update, so an added or removed player shows at once.
    const entities = this._hass?.entities || {};
    const options = this._config.player_options || {};
    const exclude = this._config.exclude || [];
    return this._playerIds("youtube_on_tv", "youtube_account")
      .filter((id) => !entities[id].hidden && !exclude.includes(id) && this._state(id))
      .map((entity) => ({ ...options[entity], entity }));
  }

  // A wall panel: Watch Later is its own list there, so it has nothing to follow.
  _isPanel(player) {
    return this._hass?.entities?.[player?.entity]?.platform === "youtube_account";
  }

  // The players in sync with this one, the leader first; empty without a group.
  _group(player) {
    const a = this._state(player.entity)?.attributes;
    // A fixed Music Assistant group is one player: its members are not synced by hand.
    const members = (a?.mass_player_type !== "group" && a?.group_members) || [];
    return members.map((id) => this._players().find((p) => p.entity === id) || { entity: id });
  }

  _offline(player) {
    return ["unavailable", "unknown"].includes(this._state(player.entity)?.state);
  }

  // The volume of the kiosk a music player runs on. Its own level is only a share of
  // that one and stays at 100. Home Assistant may have put a number behind the player's id.
  _kioskVolume(entity) {
    const name = entity.replace(/^media_player\./, "");
    return [name, name.replace(/_\d+$/, "")].map((n) => `number.${n}_volume`).find((id) => this._state(id));
  }

  // How a player's volume is read and set, null when it has none or is not there.
  // A wall panel's is the kiosk's own number; the option volume names another.
  _volume(player) {
    let opt = player.volume;
    let muter; // a kiosk's music player keeps its own mute beside the device's volume
    if (opt === undefined && this._isPanel(player)) opt = player.entity.replace(/^media_player\.(.+)_youtube$/, "number.$1_volume");
    if (opt === undefined && this._isMusic(player)) {
      opt = this._kioskVolume(player.entity) || player.entity;
      muter = player.entity;
    }
    if (!opt) return null;
    const { entity, action, step } = typeof opt === "string" ? { entity: opt } : opt;
    const s = this._state(entity);
    if (!s || ["unavailable", "unknown"].includes(s.state)) return null;
    const a = s.attributes || {};
    if (entity.startsWith("media_player.")) muter = entity;
    const mute = muter && this._can(muter, FEATURE.mute) && ((on) => ["media_player", "volume_mute", { entity_id: muter, is_volume_muted: on }]);
    const muted = !!(mute && this._state(muter)?.attributes?.is_volume_muted);
    if (!entity.startsWith("media_player.")) {
      const value = parseFloat(s.state);
      if (isNaN(value)) return null;
      return { value, min: a.min ?? 0, max: a.max ?? 100, step: step || a.step || 1, mute, muted, call: (v) => [...(action || `${entity.split(".")[0]}.set_value`).split("."), action ? { level: v } : { entity_id: entity, value: v }] };
    }
    if (a.volume_level == null) return null;
    return { value: Math.round(a.volume_level * 100), min: 0, max: 100, step: step || 1, mute, muted, call: (v) => (action ? [...action.split("."), { level: v }] : ["media_player", "volume_set", { entity_id: entity, volume_level: v / 100 }]) };
  }

  // The slider of one player, alone or in a group; only while a video is open there.
  // Its value is not in the HTML: _syncVolumes sets it in place, so a volume
  // change redraws nothing and a drag goes on.
  _volumeRow(player, named = false) {
    const v = this._inUse(player) && this._volume(player);
    if (!v) return "";
    const name = esc(this._playerName(player));
    return `<div class="vol"><button class="ctl mute" data-act="mute" data-player="${esc(player.entity)}" aria-label="Mute ${name}" aria-pressed="false">${ICON.volume}${ICON.muted}</button>${named ? `<span class="vol-name">${name}</span>` : ""}<input type="range" data-act="volume" data-player="${esc(player.entity)}" min="${v.min}" max="${v.max}" step="${v.step}" aria-label="Volume of ${name}"><span class="vol-val"></span></div>`;
  }

  // Sets every slider to its player's volume, except the one being dragged.
  _syncVolumes(root = this.shadowRoot) {
    root?.querySelectorAll(".vol input").forEach((el) => {
      if (el === this._slide) return;
      const id = el.dataset.player;
      const v = this._volume(this._players().find((p) => p.entity === id) || { entity: id });
      if (!v) return;
      const set = this._volumes.get(id);
      if (set && Math.abs(set.value - v.value) < v.step) this._volumes.delete(id);
      const level = this._volumes.get(id)?.value ?? v.value;
      this._showSlide(el, level);
      const mute = el.parentNode.querySelector(".mute");
      const muted = v.mute ? v.muted : level <= v.min;
      mute.setAttribute("aria-pressed", String(muted));
      mute.title = `${muted ? "Unmute" : "Mute"} ${this._playerName(this._players().find((p) => p.entity === id) || { entity: id })}`;
    });
  }

  // Shows a value on a slider, with its text: a volume's number, or the clock for the seek bar.
  _showSlide(el, value) {
    if (Number(el.value) !== value) el.value = String(value);
    el.style.setProperty("--fill", `${(100 * (value - el.min)) / (el.max - el.min || 1)}%`);
    if (!el.matches(".seek")) {
      el.parentNode.querySelector(".vol-val").textContent = String(Math.round(value));
    } else if (el === this._slide) {
      el.closest(".panel").querySelector(".np-time").textContent = `${clock(value)} / ${clock(el.max)}`;
    }
  }

  // A drag holds off redraws of its part (_part) until it ends. A slider let go
  // where it started sends no change event, so the pointer's end counts too; it
  // waits for a change event that comes after it.
  _startSlide(el) {
    clearTimeout(this._slideTimer); // grabbed again right after it was let go
    this._showSlide(el, Number(el.value));
    if (this._slide === el) return;
    this._endSlide();
    this._slide = el;
    this._slideVideo = this._mediaId(this._state(el.dataset.player)?.attributes);
    this._slideUp = () => {
      clearTimeout(this._slideTimer);
      this._slideTimer = setTimeout(() => {
        this._endSlide();
        this._renderLive();
        this._syncVolumes(); // nothing was sent: back to what is real
        this._tickNp();
      }, 300);
    };
    window.addEventListener("pointerup", this._slideUp);
    window.addEventListener("pointercancel", this._slideUp);
  }

  _endSlide() {
    clearTimeout(this._slideTimer);
    window.removeEventListener("pointerup", this._slideUp);
    window.removeEventListener("pointercancel", this._slideUp);
    this._slide = null;
  }

  // Sent when the slider is let go. It holds no buttons, and of several calls to
  // one player only the newest counts: a newer one ends the soundbar's older run.
  async _setVolume(id, value) {
    const player = this._players().find((p) => p.entity === id) || { entity: id };
    const v = this._volume(player);
    this._endSlide();
    if (!v) return this._renderLive();
    if (value > v.min) this._keepLevel(id, value);
    const set = { value };
    this._volumes.set(id, set);
    this._renderLive();
    this._syncVolumes(); // the same player's other slider
    const drop = () => {
      if (this._volumes.get(id) !== set) return;
      this._volumes.delete(id);
      this._syncVolumes();
    };
    try {
      await this._hass.callService(...v.call(value));
      setTimeout(drop, VOLUME_SETTLE_MS);
    } catch (err) {
      if (this._volumes.get(id) === set) this._showToast(errText(err), true);
      drop();
    }
  }

  // Mutes one player, by its own mute where it has one, else by level 0. The level
  // to go back to is kept in this browser.
  _toggleMute(id) {
    const v = this._volume(this._players().find((p) => p.entity === id) || { entity: id });
    if (!v) return;
    if (v.mute) return this._call(...v.mute(!v.muted), null, null);
    const level = this._volumes.get(id)?.value ?? v.value;
    if (level > v.min) {
      this._keepLevel(id, level);
      return this._setVolume(id, v.min);
    }
    return this._setVolume(id, this._levels.get(id) || Number(this._load(`level:${id}`)) || UNMUTE_LEVEL);
  }

  _keepLevel(id, level) {
    this._levels.set(id, level);
    this._save(`level:${id}`, level);
  }

  // Whether a player takes a command; one that does not say is taken to.
  _can(entity, feature) {
    const has = this._state(entity)?.attributes?.supported_features;
    return has === undefined || Math.floor(has / feature) % 2 === 1;
  }

  _playButton(p, size = "") {
    const playing = this._state(p.entity)?.state !== "paused";
    const who = this._group(p).length > 1 ? "all in sync" : esc(this._playerName(p));
    return `<button class="ctl ${size}" data-act="playpause" data-player="${esc(p.entity)}" aria-label="${playing ? "Pause" : "Play"} ${who}">${playing ? ICON.pause : ICON.start}</button>`;
  }

  // The second line of a player in use, in the list: its volume, play or pause, and stop.
  _rowControls(o) {
    if (!this._inUse(o)) return "";
    const stop = this._can(o.entity, FEATURE.stop)
      ? `<button class="ctl" data-act="stop" data-player="${esc(o.entity)}" aria-label="${this._isMusic(o) ? "Stop the music" : "Close the video"} on ${esc(this._playerName(o))}">${ICON.stop}</button>` : "";
    return `<div class="dev-ctl">${this._volumeRow(o) || '<span class="vol"></span>'}${this._playButton(o)}${stop}</div>`;
  }

  // The buttons under the picked player's video. In a group they move all its screens.
  _transport(p) {
    const button = (act, icon, label, on, text = "") =>
      on ? `<button class="ctl" data-act="${act}" data-player="${esc(p.entity)}" aria-label="${label}">${icon}${text}</button>` : "";
    if (this._isMusic(p)) {
      const a = this._state(p.entity)?.attributes || {};
      const mode = (act, icon, label, feature, on, text = "") =>
        this._can(p.entity, feature) ? `<button class="ctl ${on ? "on" : ""}" data-act="${act}" data-player="${esc(p.entity)}" aria-label="${label}" aria-pressed="${on}">${icon}${text}</button>` : "";
      const repeat = a.repeat || "off";
      return `<div class="transport">${mode("shuffle", ICON.shuffle, `Shuffle: ${a.shuffle ? "on" : "off"}`, FEATURE.shuffle, !!a.shuffle)}${button("previous", ICON.previous, "Previous", this._can(p.entity, FEATURE.previous))}${this._playButton(p, "big")}${button("skip", ICON.skip, "Next", this._can(p.entity, FEATURE.next))}${mode("repeat", ICON.repeat, `Repeat: ${repeat}`, FEATURE.repeat, repeat !== "off", repeat === "one" ? "<small>1</small>" : "")}</div>`;
    }
    const seek = this._seekable(p);
    return `<div class="transport">${button("previous", ICON.previous, "Previous video", this._can(p.entity, FEATURE.previous))}${button("back", ICON.back, "Back 10 seconds", seek, "<small>10</small>")}${this._playButton(p, "big")}${button("forward", ICON.forward, "Forward 30 seconds", seek, "<small>30</small>")}${button("skip", ICON.skip, "Next video", this._can(p.entity, FEATURE.next))}</div>`;
  }

  _seekable(p) {
    return this._state(p.entity)?.attributes?.media_duration > 0 && this._can(p.entity, FEATURE.seek);
  }

  // Goes to a second. The clock goes there at once, so a second tap counts from it.
  _seekTo(entity, seconds) {
    const n = this._anchor(entity);
    if (!n) return;
    const pos = Math.max(0, n.dur ? Math.min(seconds, n.dur) : seconds);
    const sought = Date.now();
    // before: where it really plays, for a seek that fails, also after others that wait.
    const mine = { ...n, pos, at: sought, sought, before: n.before || n };
    this._np[entity] = mine;
    this._tickNp();
    this._call("media_player", "media_seek", { entity_id: entity, seek_position: Math.round(pos) }, null, null).then((ok) => {
      const now = this._np[entity];
      if (!now?.before) return; // a report came meanwhile
      if (ok) now.before = now.sought === sought ? null : mine;
      else if (now.sought === sought) {
        this._np[entity] = now.before;
        this._tickNp();
      }
    });
  }

  // What a wall panel offers besides: the panel-youtube plugin's selects and
  // switches, when its extra entities are on. In a group the leader's count.
  _panelControls(p) {
    const lead = this._group(p)[0] || p;
    if (!this._isPanel(lead)) return [];
    const unit = lead.entity.replace(/^media_player\.(.+)_youtube$/, "$1_panel_youtube_");
    return [["select", "speed", "Speed"], ["select", "quality", "Quality"], ["select", "sleep_timer", "Sleep timer"], ["switch", "loop", "Loop"]]
      .map(([domain, key, label]) => ({ id: `${domain}.${unit}${key}`, domain, label }))
      .filter(({ id }) => this._state(id) && !["unavailable", "unknown"].includes(this._state(id).state));
  }

  // Controls only some players have, folded away: player option more (cards), and a panel's own.
  _moreControls(p) {
    const own = this._panelControls(p);
    if (!own.length && !p.more?.length) return "";
    const rows = own.map(({ id, domain, label }) => {
      const s = this._state(id);
      if (domain === "switch") return `<button class="act" data-act="switch" data-id="${esc(id)}" aria-pressed="${s.state === "on"}">${label}: ${s.state === "on" ? "on" : "off"}</button>`;
      return `<label class="pick">${label}<select data-select="${esc(id)}">${(s.attributes.options || []).map((o) => `<option ${o === s.state ? "selected" : ""}>${esc(o)}</option>`).join("")}</select></label>`;
    }).join("");
    return `<button class="dev-off more-toggle" data-act="more-controls" aria-expanded="${!!this._moreOpen}">More controls ${ICON.chevron}</button>${this._moreOpen && rows ? `<div class="picks">${rows}</div>` : ""}`;
  }

  // A video is open there, playing or paused.
  _inUse(player) {
    const s = this._state(player.entity);
    return !!(this._isMusic(player) ? this._mediaId(s?.attributes) : s?.attributes?.media_content_id) && !["off", "idle", "standby", "unavailable", "unknown"].includes(s.state);
  }

  _mediaId(a) {
    return a?.media_content_id || a?.media_title;
  }

  _deviceIcon(player) {
    if (this._isMusic(player)) return ICON.speaker;
    if (this._isPanel(player)) return ICON.panel;
    return /mac|laptop|computer|\bpc\b/i.test(this._playerName(player)) ? ICON.laptop : ICON.tv;
  }

  // The button that names where it plays and opens the list of players.
  _devicePill(player) {
    const group = this._group(player);
    const names = (group.length ? group : [player]).map((g) => this._playerName(g));
    const text = names.length > 2 ? `${names[0]} + ${names.length - 1} more` : names.join(" + ");
    return `<button class="dev-pill" data-act="devices" aria-haspopup="dialog" title="${esc(names.join(", "))}">${this._deviceIcon(player)}<span>${esc(text)}</span>${ICON.chevron}</button>`;
  }

  // Every player once, with all that can be done with it. What plays comes first,
  // this player and its group on top; the ones off the network fold into one line.
  _deviceList() {
    const p = this._targetPlayer();
    if (!p) return "";
    const group = this._group(p);
    const inGroup = (o) => group.some((g) => g.entity === o.entity);
    const rank = (o) => (inGroup(o) ? group.findIndex((g) => g.entity === o.entity) - 100 : o.entity === p.entity ? -1 : this._state(o.entity)?.state === "playing" ? 0 : 1);
    // A member the card leaves out (hidden, exclude) can still be taken out of sync.
    const known = this._players();
    const all = [...known, ...group.filter((g) => !known.some((o) => o.entity === g.entity))];
    const on = all.filter((o) => !this._offline(o) && (this._fits(o) || this._inUse(o)));
    const used = on.filter((o) => this._inUse(o) || inGroup(o)).sort((a, b) => rank(a) - rank(b));
    const ready = on.filter((o) => !used.includes(o));
    const off = all.filter((o) => this._offline(o) && this._fits(o));
    const section = (title, list) => (list.length ? `<h3>${title}</h3>${list.map((o) => this._deviceRow(o, p, group)).join("")}` : "");
    const folded = off.length
      ? `<button class="dev-off" data-act="devices-off" aria-expanded="${!!this._showOff}">${off.length} offline ${ICON.chevron}</button>${this._showOff ? off.map((o) => `<div class="dev gone"><span class="dev-pick">${this._deviceIcon(o)}<span class="dev-text"><span class="dev-name">${esc(this._playerName(o))}</span></span></span></div>`).join("") : ""}`
      : "";
    return section("Playing now", used) + section("Ready", ready) + folded;
  }

  _deviceRow(o, p, group) {
    const at = group.findIndex((g) => g.entity === o.entity);
    const a = this._state(o.entity)?.attributes || {};
    const state = this._state(o.entity)?.state;
    // A move ends what the source plays, so it waits for a join, and a join for it.
    const joining = at <= 0 && this._joining.has(o.entity);
    const leads = this._group(o)[0];
    const music = this._isMusic(o);
    let note = state === "off" && !music ? "YouTube is closed" : "Nothing playing";
    if (joining) note = music ? "Joining" : "Joining, this can take 45 s";
    else if (leads && leads.entity !== o.entity) note = `In sync with ${this._playerName(leads)}`;
    else if (this._inUse(o)) note = `${state === "paused" ? "Paused: " : ""}${a.media_title || a.media_content_id}${music && a.media_artist ? ` - ${a.media_artist}` : ""}`;
    const id = `data-player="${esc(o.entity)}"`;
    const name = esc(this._playerName(o));
    let acts = "";
    if (at > 0) {
      acts = `<button class="dev-act on" data-act="unjoin" ${id} aria-label="Take ${name} out of sync" title="Take out of sync">${ICON.check}Synced</button>`;
    } else if (at < 0 && o.entity !== p.entity && this._inUse(p) && music === this._isMusic(p)) {
      acts = `<button class="dev-act" data-act="move" data-from="${esc(p.entity)}" ${id} aria-label="Move the ${music ? "music" : "video"} to ${name}" ${this._joining.size ? "disabled" : this._busyAttr(music ? "music" : "player")}>Move here</button>`;
      const pairs = music ? [p, o].every((x) => this._can(x.entity, FEATURE.group)) : this._isPanel(p) && this._isPanel(o);
      if (pairs) {
        acts += `<button class="dev-act" data-act="join" data-lead="${esc((group[0] || p).entity)}" ${id} aria-label="Play in sync on ${name}" ${joining ? "disabled" : this._busyAttr(music ? "music" : "player")}>${joining ? "Joining" : "Sync"}</button>`;
      }
    }
    const here = o.entity === p.entity;
    return `<div class="dev ${here ? "here" : ""} ${at >= 0 ? "synced" : ""}"><button class="dev-pick" data-act="target" ${id} ${here ? 'aria-current="true"' : ""}>${this._deviceIcon(o)}<span class="dev-text"><span class="dev-name">${name}</span><span class="dev-note">${esc(note)}</span></span></button>${acts}${this._rowControls(o)}</div>`;
  }

  _dialog() {
    return this.shadowRoot?.querySelector("dialog.devices");
  }

  // A dialog, since it shows above everything: inside a pop-up a plain layer
  // would be cut off at the pop-up's edge.
  _openDevices() {
    const dialog = this._dialog();
    if (!dialog || dialog.open) return;
    this._showOff = false;
    dialog.showModal();
    this._renderDevices();
    this._placeDevices();
    this._devicesGone = () => this._closeDevices();
    this._devicesMoved = () => this._placeDevices();
    window.addEventListener("popstate", this._devicesGone);
    window.addEventListener("location-changed", this._devicesGone);
    window.addEventListener("resize", this._devicesMoved);
  }

  _closeDevices() {
    const dialog = this._dialog();
    if (dialog?.open) dialog.close();
    window.removeEventListener("popstate", this._devicesGone);
    window.removeEventListener("location-changed", this._devicesGone);
    window.removeEventListener("resize", this._devicesMoved);
  }

  // From the bottom on a phone, under its button (or above it) where there is room.
  _placeDevices() {
    const dialog = this._dialog();
    const pill = this.shadowRoot.querySelector(".dev-pill")?.getBoundingClientRect();
    if (!dialog?.open || !pill) return;
    const sheet = window.innerWidth < 600 || window.innerHeight < 480;
    dialog.classList.toggle("sheet", sheet);
    dialog.style.cssText = "";
    if (sheet) return;
    const width = Math.min(Math.max(pill.width, 420), window.innerWidth - 32);
    const below = window.innerHeight - pill.bottom - 24;
    const above = pill.top - 24;
    const under = below >= 360 || below >= above;
    Object.assign(dialog.style, {
      width: `${width}px`,
      left: `${Math.min(Math.max(16, pill.left), window.innerWidth - 16 - width)}px`,
      top: under ? `${pill.bottom + 8}px` : "auto",
      bottom: under ? "auto" : `${window.innerHeight - pill.top + 8}px`,
      maxHeight: `${under ? below : above}px`,
    });
  }

  // Redrawn in place while open; the focused button keeps the focus.
  _renderDevices() {
    const dialog = this._dialog();
    if (!dialog?.open) return;
    const had = this.shadowRoot.activeElement?.dataset || {};
    this._part(".dev-list", this._deviceList());
    this._titles(dialog);
    this._applyBusy();
    if (!had.act || this.shadowRoot.activeElement?.dataset?.act) return;
    const same = [...dialog.querySelectorAll("[data-act]")].filter((el) => el.dataset.player === had.player && !el.disabled);
    (same.find((el) => el.dataset.act === had.act) || same[0])?.focus({ preventScroll: true });
  }

  // The last watched sensor belongs to YouTube on TV (resume is a TV action).
  _sessionId() {
    if (this._config.session) return this._config.session;
    return this._fromEntities("session", (entities) => Object.keys(entities).find(
      (id) =>
        id.startsWith("sensor.") &&
        entities[id].platform === "youtube_on_tv" &&
        (entities[id].translation_key === "last_session" || id.endsWith("_last_watched")),
    )) || DEFAULT_SESSION;
  }

  // The queue of a player: YouTube on TV's to-do list on the same device.
  _queueId(player) {
    if (!player || this._isMusic(player)) return null;
    if (player.queue) return player.queue;
    return this._fromEntities(`queue of ${player.entity}`, (entities) => {
      const device = entities[player.entity]?.device_id;
      return device && Object.keys(entities).find(
        (id) => id.startsWith("todo.") && entities[id].platform === "youtube_on_tv" && entities[id].device_id === device,
      );
    }) || `todo.${player.entity.split(".")[1]}_queue`;
  }

  // Follow the target player's queue list; its items come by subscription,
  // since a reorder leaves the list's state (a count) as it was.
  _syncQueue() {
    this._syncUpNext();
    const id = this.isConnected ? this._queueId(this._targetPlayer()) : null;
    if (id === this._queueSub?.id) return;
    this._unsubQueue();
    const conn = this._hass?.connection;
    if (!id || !this._state(id) || !conn?.subscribeMessage) return;
    const sub = { id };
    this._queueSub = sub;
    sub.unsub = conn
      .subscribeMessage((msg) => {
        if (this._queueSub !== sub) return;
        this._setQueue({ id, items: msg.items || [] });
      }, { type: "todo/item/subscribe", entity_id: id })
      .catch(() => null);
  }

  // The song after this one. Music Assistant's queue action tells only that; read
  // once per song, and only while it shows.
  _songKey(p) {
    const a = this._state(p.entity)?.attributes || {};
    return [p.entity, this._mediaId(a), a.shuffle, a.repeat].join("|");
  }

  async _syncUpNext() {
    const p = this._source === "music" && this.isConnected ? this._targetPlayer() : null;
    const key = p && this._inUse(p) ? this._songKey(p) : null;
    if (key === (this._upNext?.key ?? null)) return;
    this._upNext = key && { key, text: "" };
    if (!key) return;
    let text = "";
    try {
      const queue = (await this._ask("music_assistant", "get_queue", {}, { entity_id: p.entity }))[p.entity];
      const next = queue?.next_item;
      const song = next?.media_item;
      text = [song?.name || next?.name, (song?.artists || []).map((x) => x.name).join(", ")].filter(Boolean).join(" - ");
    } catch (err) {
      return; // not worth a message: the line stays away
    }
    if (this._upNext?.key !== key) return;
    this._upNext = { key, text };
    this._renderLive();
  }

  _unsubQueue() {
    const sub = this._queueSub;
    this._queueSub = null;
    sub?.unsub?.then((off) => off?.()).catch(() => {});
    if (this._queue) this._setQueue(null);
  }

  // A new queue redraws its own part, and home only when the videos in it change.
  _setQueue(queue) {
    const before = this._queueVideos().join(",");
    this._queue = queue;
    if (this._queueVideos().join(",") !== before) this._render();
    else this._renderLive();
  }

  // The video ids in the queue; a repeated video's uid is "<id>~2".
  _queueVideos() {
    return (this._queue?.items || []).map((i) => String(i.uid).split("~")[0]);
  }

  _playerName(p) {
    return p.name || this._state(p.entity)?.attributes?.friendly_name?.replace(/^YouTube on | YouTube$| \(Music\)$/, "") || p.entity;
  }

  // The player every action goes to: picked on this visit, else the one
  // playing (the latest to start), else the last pick, else the first.
  _targetPlayer() {
    const players = this._players().filter((p) => this._fits(p));
    const music = this._source === "music";
    const find = (id) => id && players.find((p) => p.entity === id);
    const playing = players
      .filter((p) => this._state(p.entity)?.state === "playing")
      .sort((a, b) => (this._state(a.entity).last_changed < this._state(b.entity).last_changed ? 1 : -1))[0];
    const on = players.find((p) => !this._offline(p));
    return find(music ? this._musicChoice : this._choice) || playing || find(music ? this._musicTarget : this._target) || (music && on) || players[0];
  }

  // Keeps a player picked; one of the other kind opens its tab.
  _choose(player) {
    if (this._isMusic(player)) {
      this._musicChoice = this._musicTarget = player.entity;
      this._save("target:music", player.entity);
      this._showSource("music");
    } else {
      this._choice = this._target = player.entity;
      this._save("target", player.entity);
      if (this._source === "music") this._showSource("youtube");
    }
  }

  _keyOf(ids) {
    return ids.map((id) => {
      const s = this._state(id);
      return s ? `${s.state}|${s.last_updated}` : "-";
    }).join(";");
  }

  // What the feed list and header show. The player list itself is here too:
  // a player added or removed changes the layout.
  _feedKey() {
    const ids = [this._config.feed || DEFAULT_FEED, this._watchLaterId(), "binary_sensor.youtube_account_signed_in"];
    return `${this._source}#${this._sources()}#${this._keyOf(ids)}#${this._players().map((p) => p.entity).join(",")}`;
  }

  _liveKey() {
    // A volume that comes or goes adds or drops its slider; a new level does not count.
    const players = this._players();
    return `${this._keyOf([this._sessionId(), ...players.map((p) => p.entity)])}#${players.map((p) => (this._volume(p) ? 1 : 0)).join("")}#${this._keyOf(this._panelControls(this._targetPlayer() || {}).map((c) => c.id))}`;
  }

  _isGrid() {
    if (this._config.layout === "grid") return true;
    if (this._config.layout === "list") return false;
    return this.clientWidth >= GRID_MIN_WIDTH;
  }

  // Continue watching and Now playing move to a side column on a wide grid.
  _hasSide() {
    return this._isGrid() && this.clientWidth >= SIDE_MIN_WIDTH;
  }

  _mode() {
    return `${this._isGrid()}|${this._hasSide()}`;
  }

  _maybeRefresh() {
    if (!this._hass || this._refreshed || !this.isConnected) return;
    this._refreshed = true;
    this._hass
      .callService("youtube_account", "refresh_feed", { max_age: this._config.max_age }, undefined, false)
      .catch(() => {}); // the header says so
    this._readSource();
  }

  // Actions

  // A call greys out only the buttons of its own scope: a slow TV wake does
  // not hold Refresh. Scope null holds none. acts: see _showToast.
  async _call(domain, service, data, done, scope = domain === "youtube_account" ? "account" : "player", acts = []) {
    const run = async () => {
      try {
        // Without Home Assistant's own message: the card shows one.
        await this._hass.callService(domain, service, data, undefined, false);
        if (done) this._showToast(done, false, acts, UNDO_PLAY_MS);
        return true;
      } catch (err) {
        this._showToast(errText(err), true);
        return false;
      }
    };
    return scope ? this._hold(scope, run) : run();
  }

  // Holds a scope's buttons while run() works. Holds are counted, so one that
  // ends does not free buttons another still holds.
  async _hold(scope, run) {
    const count = (by) => {
      const n = (this._busy.get(scope) || 0) + by;
      if (n) this._busy.set(scope, n);
      else this._busy.delete(scope);
      this._applyBusy();
    };
    count(1);
    try {
      return await run();
    } finally {
      count(-1);
    }
  }

  // The minimum goes through the account's own options flow, the same form
  // as Settings > Devices & services > YouTube Account > gear.
  async _saveSettings() {
    const input = this.shadowRoot.querySelector(".settings input");
    const text = (input?.value ?? "").trim();
    const value = Number(text);
    if (!/^\d+$/.test(text) || value > 10080) {
      this._settings = { ...this._settings, value: input?.value, error: "Enter whole minutes from 0 to 10080." };
      return this._renderSettings();
    }
    this._settings = { value, saving: true, error: null };
    this._renderSettings();
    let flow;
    try {
      const entries = await this._hass.callWS({ type: "config_entries/get", domain: "youtube_account" });
      const account = entries[0];
      if (!account) throw new Error("No YouTube account entry found");
      flow = await this._hass.callApi("POST", "config/config_entries/options/flow", { handler: account.entry_id });
      const result = await this._hass.callApi("POST", `config/config_entries/options/flow/${flow.flow_id}`, { min_refresh_minutes: value });
      if (result.type !== "create_entry") throw new Error("The settings form did not accept the value");
      this._settings = null;
      this._savedMins = value;
      this._renderSettings();
      this._render();
      this._showToast(value ? `Reads again at most every ${value} min` : "Reads every time the feed opens");
    } catch (err) {
      if (flow?.flow_id) this._hass.callApi("DELETE", `config/config_entries/options/flow/${flow.flow_id}`).catch(() => {});
      this._settings = { value, saving: false, error: errText(err) };
      this._renderSettings();
    }
  }

  // Buttons marked data-busy="<scope>" wait while a call of that scope runs;
  // set in place, no redraw.
  _applyBusy() {
    this.shadowRoot?.querySelectorAll("[data-busy]").forEach((el) => {
      el.disabled = this._busy.has(el.dataset.busy);
    });
  }

  // Only marks the button: _applyBusy, after each redraw, sets disabled. Kept out
  // of the HTML so a call starting or ending does not make a part look changed.
  _busyAttr(scope) {
    return `data-busy="${scope}"`;
  }

  // Through the account, which turns a Mix or playlist into its videos.
  // Queued (add or next), the item leaves home at once: it is in the queue now.
  _playMedia(mediaId, enqueue, label, leaves) {
    const target = this._targetPlayer();
    if (!target) return this._showToast("No YouTube on TV player found", true);
    this._picked = null;
    const call = () => this._send(target, enqueue === "play", () =>
      this._play(target, mediaId, enqueue, `${label} on ${this._playerName(target)}`));
    if (leaves) this._leaveHome([leaves], call);
    else call();
  }

  // Scope player: it waits for the TV, so it must not block Save to Watch Later.
  // A Play that takes an open video's place can be taken back.
  _play(target, media, enqueue, done) {
    const undo = enqueue === "play" && this._inUse(target) ? this._undoId() : null;
    return this._call(
      "youtube_account",
      "play",
      { entity_id: target.entity, media, enqueue, ...(undo ? { undo_id: undo } : {}) },
      done,
      "player",
      undo ? [["Undo", () => this._call("youtube_account", "undo", { undo_id: undo }, "Back to the video before", "player")]] : [],
    );
  }

  _undoId() {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  // A change to the account that Home Assistant holds while the message offers
  // Undo. Answers whether it was made. more(undo) gives other buttons beside it.
  async _undoable(service, data, text, more = () => []) {
    const undo_id = this._undoId();
    let undone = null;
    const undo = () => (undone = this._call("youtube_account", "undo", { undo_id }, null, null));
    this._showToast(text, false, [...more(undo), ["Undo", undo]], UNDO_MS);
    const made = await this._call("youtube_account", service, { ...data, undo_id }, null, null);
    return made && !(await undone);
  }

  // Not interested in a video, and from its message in the whole channel.
  _dismiss(id) {
    const item = this._items().find((i) => i.id === id);
    if (!item) return;
    const channel = this._items().filter((i) => i.id === id || (i.kind === "video" && item.channel && i.channel === item.channel)).map((i) => i.id);
    const gone = this._leaveHome([id], () => this._undoable("not_interested", { video: id }, "Not interested in this video", (undo) => (item.dismiss_channel ? [["Not this channel", async () => {
      // The channel takes the video's place, so one Undo takes back all of it.
      if (!(await undo())) return;
      await gone;
      this._leaveHome(channel, () => this._undoable("not_interested", { video: id, channel: true }, `No more from ${item.channel || "this channel"}`));
    }]] : [])));
  }

  // Opens YouTube when needed, then sends. The player buttons are held from the
  // click, but Play stays usable: a new pick while YouTube opens replaces the
  // one still waiting.
  _send(target, play, send) {
    const pick = play ? ++this._playPick : null;
    return this._hold("player", async () => {
      if (!(await this._ready(target))) return false;
      return (pick === null || pick === this._playPick) && send();
    });
  }

  // A Watch Later video plays with the videos below it queued, in list order.
  // The account sends them as one list, the first from where it was left.
  async _playLater(id) {
    const later = this._laterItems().map((i) => i.id);
    const from = later.indexOf(id);
    const ids = from < 0 ? [id] : later.slice(from, from + LIST_LIMIT);
    if (ids.length < 2) return this._playMedia(id, "play", "Playing");
    const target = this._targetPlayer();
    if (!target) return this._showToast("No YouTube on TV player found", true);
    this._picked = null;
    await this._send(target, true, () =>
      this._play(target, ids.join(","), "play", `Playing, ${ids.length - 1} more from Watch Later queued on ${this._playerName(target)}`));
  }

  // Take items off home now; put them back when the call fails or is undone.
  async _leaveHome(ids, call) {
    for (const id of ids) {
      this._gone.add(id);
      this._leaving.add(id);
    }
    this._render();
    const ok = await call();
    for (const id of ids) {
      this._leaving.delete(id);
      if (!ok) this._gone.delete(id);
    }
    if (!ok) this._render();
  }

  // Take videos off the Watch Later list now; put them back when the call fails or is undone.
  async _leaveLater(ids, done) {
    for (const id of ids) this._removed.set(id, false);
    this._render();
    const ok = await this._undoable("remove_from_watch_later", { videos: ids }, done);
    for (const id of ids) {
      if (ok) this._removed.set(id, true);
      else this._removed.delete(id);
    }
    this._pruneRemoved();
    this._render();
  }

  // A removed video is hidden until the list itself leaves it out, so one saved
  // again later shows again.
  _pruneRemoved() {
    if (!this._removed.size) return;
    const listed = new Set((this._state(this._watchLaterId())?.attributes?.items || []).map((i) => i.id));
    for (const [id, answered] of this._removed) {
      if (answered && !listed.has(id)) this._removed.delete(id);
    }
  }

  _open(player) {
    const open = player.open;
    if (!open) return Promise.resolve(false);
    const [domain, service] = open.action.split(".");
    return this._call(domain, service, open.data || {}, `Opening YouTube on ${this._playerName(player)}`);
  }

  // YouTube closed on a player with an open action: open it the way its own
  // button does and wait until the player answers, then play. A play sent
  // while it is closed opens the Apple TV app with the video in a quarter of
  // the screen and drops the rest of the list (2026-11-18).
  //
  // Idle is not enough: behind the Apple TV screensaver or in the background
  // the player still reads idle, and a play then lands in the quarter view
  // too. So a playing or paused player skips the open, and so does one whose
  // app reports itself in front and was used in the last minutes (_appInFront);
  // opening YouTube when it is already in front just brings it forward.
  // A pick during an open waits for that open instead of starting another.
  _ready(target) {
    let opening = this._opening.get(target.entity);
    if (!opening) {
      opening = this._openAndWait(target).finally(() => this._opening.delete(target.entity));
      this._opening.set(target.entity, opening);
    }
    return opening;
  }

  // The player's app (player option app: its own media player with app_state,
  // as MuTube) is in front and was used in the last minutes: a play goes straight
  // in, with no open and no settle wait. Older than that it may sit behind the
  // screensaver, where a play lands in the quarter view, so the open stays.
  _appInFront(target) {
    const s = target.app && this._state(target.app);
    if (!s || ["off", "unavailable", "unknown"].includes(s.state)) return false;
    if (s.attributes?.app_state !== "foreground") return false;
    return Date.now() - new Date(s.last_changed).getTime() < APP_FRONT_MS;
  }

  async _openAndWait(target) {
    const closed = () => ["off", "unavailable"].includes(this._state(target.entity)?.state);
    const live = ["playing", "paused"].includes(this._state(target.entity)?.state);
    if (!target.open || live || this._appInFront(target)) return true;
    if (!(await this._open(target))) return false;
    const until = Date.now() + OPEN_WAIT_MS;
    while (closed() && Date.now() < until) await new Promise((res) => setTimeout(res, 500));
    if (closed()) {
      this._showToast(`YouTube did not open on ${this._playerName(target)}. Try again.`, true);
      return false;
    }
    // The app answers before it is ready for a list.
    await new Promise((res) => setTimeout(res, OPEN_SETTLE_MS));
    return true;
  }

  // Drag a row's grip (queue or Watch Later) onto another row; drop moves it
  // before or after that row. Pointer events, so touch works too.
  _dragStart(ev) {
    const handle = ev.target.closest?.("[data-drag]");
    const row = handle?.closest("[data-drag-id]");
    const list = row?.parentElement;
    const scope = list?.dataset.dragList === "queue" ? "player" : "account";
    if (!row || !list?.dataset.dragList || this._busy.has(scope)) return;
    ev.preventDefault();
    const drag = { target: null, before: false };
    row.classList.add("dragging");
    const mark = (on) => drag.target?.classList.toggle(drag.before ? "drop-before" : "drop-after", on);
    const move = (e) => {
      mark(false);
      const el = this.shadowRoot.elementFromPoint?.(e.clientX, e.clientY)?.closest?.("[data-drag-id]");
      drag.target = el && el !== row && el.parentElement === list ? el : null;
      if (!drag.target) return;
      const r = drag.target.getBoundingClientRect();
      drag.before = list.classList.contains("grid") ? e.clientX < r.left + r.width / 2 : e.clientY < r.top + r.height / 2;
      mark(true);
    };
    const end = (e) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      row.classList.remove("dragging");
      mark(false);
      if (e.type === "pointerup" && drag.target) {
        this._drop(list.dataset.dragList, row.dataset.dragId, drag.target.dataset.dragId, drag.before);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }

  // The new order is shown at once; the list's own update confirms it.
  async _drop(kind, id, targetId, before) {
    if (kind === "queue") {
      const items = this._queue?.items || [];
      const order = items.map((i) => i.uid).filter((u) => u !== id);
      // Never before the playing video: that part has played.
      const now = items.findIndex((i) => String(i.description || "").startsWith("Now playing"));
      let at = order.indexOf(targetId) + (before ? 0 : 1);
      const nowAt = now < 0 ? -1 : order.indexOf(items[now].uid);
      if (at <= nowAt) at = nowAt + 1;
      order.splice(at, 0, id);
      if (order.join() === items.map((i) => i.uid).join()) return;
      const prev = order[at - 1];
      const queueId = this._queue.id;
      const byUid = new Map(items.map((i) => [i.uid, i]));
      this._setQueue({ id: queueId, items: order.map((u) => byUid.get(u)) });
      this._renderLive();
      try {
        await this._hass.callWS({ type: "todo/item/move", entity_id: queueId, uid: id, ...(prev ? { previous_uid: prev } : {}) });
        this._showToast("Moved in the queue");
      } catch (err) {
        this._showToast(errText(err), true);
        this._setQueue({ id: queueId, items });
        this._renderLive();
      }
      return;
    }
    const ids = this._laterItems().map((i) => i.id);
    const order = ids.filter((v) => v !== id);
    const at = order.indexOf(targetId) + (before ? 0 : 1);
    order.splice(at, 0, id);
    if (order.join() === ids.join()) return;
    const prev = order[at - 1];
    this._laterOrder = order;
    this._render();
    await this._call("youtube_account", "move_in_watch_later", prev ? { video: id, after: prev } : { video: id }, "Moved in Watch Later");
    this._laterOrder = null;
    this._render();
  }

  // An error stays its full time: the next call's "done" does not cover it.
  // acts: buttons in the message, each [label, what it does]; they close it.
  _showToast(text, error = false, acts = [], ms = 3500) {
    // A plain message does not cover an error, nor the buttons of an undo.
    if (this._toast && (this._toastError || this._toastActs.length) && !error && !acts.length) return;
    this._toast = text;
    this._toastError = error;
    this._toastActs = acts;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this._toast = null;
      this._renderToast();
    }, acts.length ? ms : 3500);
    this._renderToast();
  }

  _renderToast() {
    // Also in the list of players, which covers the card's own.
    for (const slot of this.shadowRoot?.querySelectorAll(".toast-slot") || []) slot.innerHTML = this._toast ? `<div class="toast" role="status"><span>${esc(this._toast)}</span>${this._toastActs.map(([label], n) => `<button data-act="toast" data-n="${n}">${esc(label)}</button>`).join("")}</div>` : "";
  }

  // Show or hide one item's action icons without redrawing the list.
  _pick(id) {
    this._picked = id;
    this._syncOverlay();
    this._titles(this.shadowRoot);
    this._applyBusy();
  }

  // The picked item, and only it, has its action icons.
  _syncOverlay() {
    for (const el of this.shadowRoot.querySelectorAll(".feed > .item")) {
      const thumb = el.querySelector(".thumb");
      const on = thumb.dataset.id === this._picked;
      const old = el.querySelector(".ov");
      if (!on && !old) continue;
      const item = on && this._items().find((i) => i.id === this._picked);
      const html = item ? this._overlay(item) : "";
      if (old && old._html === html) continue;
      old?.remove();
      el.classList.toggle("picked", !!item);
      thumb.setAttribute("aria-expanded", String(!!item));
      if (!item) continue;
      el.insertAdjacentHTML("beforeend", html);
      el.querySelector(".ov")._html = html;
    }
  }

  // Every button and link gets hover text: its label, else its words. Icon
  // buttons carry data-tip instead, shown at once by CSS.
  _titles(root) {
    root.querySelectorAll("button, a").forEach((el) => {
      if (!el.title && !el.dataset.tip) el.title = el.getAttribute("aria-label") || el.textContent.trim();
    });
  }

  _onClick(ev) {
    const el = ev.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    const id = el.dataset.id;
    if (LEAVE_ACTS.has(act) && this._hover()) {
      // The second half of a double-click acts on nothing: at most it opens the
      // icons of the video that slid under the pointer.
      if (ev.detail > 1) return;
      this._still = { x: ev.clientX, y: ev.clientY };
    }
    const items = this._items();
    const item = items.find((i) => i.id === id);
    const player = this._players().find((p) => p.entity === el.dataset.player);
    switch (act) {
      case "toast": {
        const run = this._toastActs[el.dataset.n][1];
        this._toast = null;
        this._renderToast();
        run();
        break;
      }
      case "playpause": {
        const on = this._state(el.dataset.player)?.state !== "paused";
        this._call("media_player", on ? "media_pause" : "media_play", { entity_id: el.dataset.player }, null, null);
        break;
      }
      case "previous":
      case "skip":
        this._call("media_player", act === "skip" ? "media_next_track" : "media_previous_track", { entity_id: el.dataset.player }, null, null);
        break;
      case "back":
      case "forward": {
        const n = this._anchor(el.dataset.player);
        if (n) this._seekTo(el.dataset.player, this._posAt(n) + (act === "back" ? -10 : 30));
        break;
      }
      case "stop":
        this._call("media_player", "media_stop", { entity_id: el.dataset.player }, `${this._isMusic(player) ? "Stopped" : "Closed"} on ${this._playerName(player || { entity: el.dataset.player })}`, null);
        break;
      case "mute":
        this._toggleMute(el.dataset.player);
        break;
      case "more-controls":
        this._moreOpen = !this._moreOpen;
        this._renderLive();
        break;
      case "switch":
        this._call("switch", "toggle", { entity_id: id }, null, null);
        break;
      case "devices":
        this._openDevices();
        break;
      case "devices-close":
        this._closeDevices();
        break;
      case "devices-off":
        this._showOff = !this._showOff;
        this._renderDevices();
        break;
      case "target":
        this._choose(player || { entity: el.dataset.player });
        this._closeDevices();
        this._renderLive();
        this._syncOverlay(); // open icons depend on the player
        break;
      case "settings": {
        const mins = this._minRefresh(this._state(this._config.feed || DEFAULT_FEED));
        this._settings = this._settings ? null : { value: mins ?? 15, saving: false, error: null };
        this._renderSettings();
        this.shadowRoot.querySelector(".settings input")?.focus();
        break;
      }
      case "settings-save":
        this._saveSettings();
        break;
      case "settings-cancel":
        this._settings = null;
        this._renderSettings();
        break;
      case "settings-all":
        history.pushState(null, "", "/config/integrations/integration/youtube_account");
        window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
        break;
      case "filter":
        this._filter = el.dataset.filter;
        this._confirm = false;
        this._picked = null;
        this._render();
        if (this._source === "music" && !this._search.text) this._readLibrary();
        break;
      case "remove":
        this._pick(null);
        this._leaveLater([id], "Removed from Watch Later");
        break;
      case "later-next":
        this._laterNext();
        break;
      case "clean":
        this._confirm = true;
        this._render();
        break;
      case "clean-cancel":
        this._confirm = false;
        this._render();
        break;
      case "clean-yes": {
        // Exactly the videos the question counted, not a fresh pick on the server.
        const ids = this._finished().map((i) => i.id);
        this._confirm = false;
        this._leaveLater(ids, `Removed ${ids.length} from Watch Later`);
        break;
      }
      case "source":
        this._showSource(el.dataset.source);
        break;
      case "song-play":
        if (item) this._playSong(item, "play", "Playing");
        break;
      case "song-next":
        if (item) this._playSong(item, "next", "Plays next");
        break;
      case "song-add":
        if (item) this._playSong(item, "add", "Added to the queue");
        break;
      case "song-radio":
        if (item) this._playSong(item, "play", "Radio started", true);
        break;
      case "shuffle":
        this._call("media_player", "shuffle_set", { entity_id: el.dataset.player, shuffle: !this._state(el.dataset.player)?.attributes?.shuffle }, null, null);
        break;
      case "repeat": {
        const order = ["off", "all", "one"];
        const now = order.indexOf(this._state(el.dataset.player)?.attributes?.repeat);
        this._call("media_player", "repeat_set", { entity_id: el.dataset.player, repeat: order[(now + 1) % 3] }, null, null);
        break;
      }
      case "refresh":
        if (this._source !== "youtube") {
          this._library.clear();
          if (this._search.text) this._find(this._search.text);
          this._readSource(true);
          break;
        }
        this._call("youtube_account", "refresh_feed", {}, "Feed updated");
        break;
      case "more":
        if (this._source === "ytmusic") {
          this._readSongs({ more: true });
          break;
        }
        this._call("youtube_account", "load_more", {});
        break;
      case "unqueue":
        this._call("todo", "remove_item", { entity_id: this._queue?.id, item: id }, "Removed from the queue");
        break;
      case "play":
        if (item?.later) this._playLater(id);
        else this._playMedia(id, "play", "Playing");
        break;
      case "next":
        this._playMedia(id, "next", "Playing next", id);
        break;
      case "add":
        this._playMedia(id, "add", "Added to the queue", id);
        break;
      case "first":
        this._playMedia(item?.video_id, "next", "First video plays next");
        break;
      case "watched":
        this._pick(null);
        this._leaveHome([id], () => this._undoable("mark_watched", { video: id }, "Marked watched"));
        break;
      case "dismiss":
        this._dismiss(id);
        this._pick(null);
        break;
      case "pick":
        this._pick(this._picked === id ? null : id);
        break;
      case "unpick":
        if (!this._hover()) this._pick(null);
        break;
      case "save":
        this._pick(null);
        this._leaveHome([id], () => this._call("youtube_account", "add_to_watch_later", { video: id }, "Saved to Watch Later", null));
        break;
      case "resume":
        if (this._isPanel(player)) this._playMedia(this._state(this._sessionId())?.attributes?.video_id, "play", "Resuming");
        else this._call("youtube_on_tv", "resume", { entity_id: player.entity }, `Resuming on ${this._playerName(player)}`);
        break;
      case "move":
        this._closeDevices();
        if (this._isMusic(player)) {
          this._musicChoice = null; // follow the music
          this._call("music_assistant", "transfer_queue", { entity_id: player.entity, source_player: el.dataset.from, auto_play: true }, `Moved to ${this._playerName(player)}`, "music");
          break;
        }
        this._call(
          "youtube_account",
          "move",
          { entity_id: el.dataset.from, target: player.entity },
          `Moved to ${this._playerName(player)}`,
          "player", // waits for the new player to start
        );
        break;
      case "join": // the panel wakes and starts YouTube first: up to 45 s
        // The one that joins starts to play last: stay on this player.
        this._choose(this._targetPlayer());
        this._join(player, el.dataset.lead);
        break;
      case "unjoin":
        this._call("media_player", "unjoin", { entity_id: el.dataset.player }, `${this._playerName(player || { entity: el.dataset.player })} left the group`);
        break;
      case "open":
        this._hold("player", () => this._ready(player));
        break;
      default:
    }
  }

  // The list stays open, so more screens can join meanwhile: a join holds only
  // its own button.
  async _join(player, lead) {
    this._joining.add(player.entity);
    this._renderDevices();
    await this._call("media_player", "join", { entity_id: lead, group_members: [player.entity] }, `${this._playerName(player)} plays in sync`, null);
    this._joining.delete(player.entity);
    this._renderDevices();
  }

  // A youtube.com link for this device: through the configured iOS browser
  // on an iPhone or iPad, as is elsewhere.
  _hereUrl(url) {
    const prefix = IOS_BROWSERS[this._config.ios_browser];
    return prefix && isIOS() ? prefix + encodeURIComponent(url) : url;
  }

  _hereLink(url, label = "Open here") {
    return `<a class="act" href="${esc(this._hereUrl(url))}" target="_blank" rel="noopener">${label}</a>`;
  }

  _watchLaterId() {
    return this._config.watch_later || DEFAULT_WATCH_LATER;
  }

  // Watch Later without the videos removed here.
  _laterItems() {
    return (this._state(this._watchLaterId())?.attributes?.items || []).filter((i) => !this._removed.has(i.id));
  }

  // The items on show: the feed, or Watch Later (its videos have no kind).
  _items() {
    if (this._source === "music") return this._songItems();
    if (this._source === "ytmusic") return this._songs.items || [];
    if (this._filter === "later") {
      const items = this._laterItems().map((i) => ({ ...i, kind: "video", later: true }));
      // A drag's new order shows until the account answers.
      if (!this._laterOrder) return items;
      const byId = new Map(items.map((i) => [i.id, i]));
      return this._laterOrder.map((id) => byId.get(id)).filter(Boolean);
    }
    return this._state(this._config.feed || DEFAULT_FEED)?.attributes?.items || [];
  }

  _inWatchLater(id) {
    return this._laterItems().some((i) => i.id === id);
  }

  // Home leaves out what has a place of its own: Watch Later, the queue, and
  // what was queued, saved, dismissed or marked watched on this visit.
  _offHome() {
    const later = (this._state(this._watchLaterId())?.attributes?.items || []).map((i) => i.id);
    return new Set([...later, ...this._queueVideos(), ...this._gone]);
  }

  // Watched as far as Clean up asks for: off Home. Never music, which is played again.
  _isWatched(i) {
    return i.kind === "video" && !i.music && i.percent >= this._config.clean_percent;
  }

  _finished() {
    return this._items().filter((i) => i.later && i.percent >= this._config.clean_percent);
  }

  // Watch Later videos not finished and not on the player already, in list order.
  _unfinished(playing) {
    // An idle TV keeps its old queue, which a fresh start replaces.
    const queued = new Set((playing ? this._queue?.items || [] : [])
      .filter((i) => i.status !== "completed").map((i) => String(i.uid).split("~")[0]));
    return this._laterItems()
      .filter((i) => i.percent < this._config.clean_percent && i.id !== playing && !queued.has(i.id))
      .map((i) => i.id).slice(0, LIST_LIMIT);
  }

  // The TV whose queue new Watch Later videos join by themselves.
  _following() {
    return this._state(this._watchLaterId())?.attributes?.following || null;
  }

  // In Now playing: a switch while a video plays, else a start (hidden with nothing to play).
  _laterButton(playing) {
    const n = this._unfinished(playing).length;
    if (playing && this._following() === this._targetPlayer()?.entity) {
      return `<button class="act primary" data-act="later-next" aria-pressed="true" data-tip="On: videos you save to Watch Later join the end of the queue. Tap to stop." ${this._busyAttr("player")}>Watch Later: on</button>`;
    }
    if ((!n && !playing) || (playing && this._isPanel(this._targetPlayer()))) return "";
    return `<button class="act ${playing ? "" : "primary fit"}" data-act="later-next" data-tip="${playing ? "Queue your unfinished Watch Later videos after this one, and new ones as you save them" : "Play your unfinished Watch Later videos"}" ${this._busyAttr("player")}>${playing ? "Watch Later next" : "Play Watch Later"}${n ? ` (${n})` : ""}</button>`;
  }

  // Watch Later goes on after the playing video; with nothing playing, it starts.
  _laterNext() {
    const target = this._targetPlayer();
    if (!target) return this._showToast("No YouTube on TV player found", true);
    const s = this._state(target.entity);
    const playing = ["playing", "paused", "buffering"].includes(s?.state) ? s.attributes.media_content_id : null;
    const follow = (on) => this._call("youtube_account", "follow_watch_later", { entity_id: target.entity, follow: on }, null, "player");
    if (playing && this._following() === target.entity) {
      follow(false).then((done) => done && this._showToast("Stopped following Watch Later. The queue stays."));
      return;
    }
    if (!playing && !this._unfinished(null).length) return this._showToast("No unfinished Watch Later videos to play");
    // Followed first: a video saved while the play is on its way joins too.
    const play = (ids, count) => this._call(
      "youtube_account",
      "play",
      { entity_id: target.entity, media: ids.join(","), enqueue: playing ? "next" : "play" },
      playing ? `${count} from Watch Later next on ${this._playerName(target)}` : `Playing ${count} from Watch Later on ${this._playerName(target)}`,
      "player",
    );
    this._send(target, !playing, async () => {
      // Picked now, not at the tap: YouTube may have taken a while to open.
      const ids = this._unfinished(playing);
      const panel = this._isPanel(target);
      if (!panel && !(await follow(true))) return false;
      if (!ids.length) return this._showToast("On: videos you save to Watch Later join the queue");
      if (await play(ids, `${ids.length} ${ids.length === 1 ? "video" : "videos"}`)) return true;
      const why = this._toast;
      if (!panel) await follow(false);
      this._showToast(why, true);
      return false;
    });
  }

  // Rendering

  // Draws the frame once per layout, then changes only what differs in it.
  _render() {
    if (!this.shadowRoot || !this._hass) return;
    this._grid = this._isGrid();
    this._side = this._hasSide();
    const feed = this._state(this._config.feed || DEFAULT_FEED);
    const root = this.shadowRoot;
    if (!feed) {
      this._shown = this._mode();
      root.innerHTML = `${this._style()}<ha-card><div class="empty">No YouTube account yet. Add one: Settings &gt; Devices &amp; services &gt; Add integration &gt; YouTube Account.</div></ha-card>`;
      return;
    }
    const mode = this._mode();
    if (this._shown !== mode || !root.querySelector(".feed")) {
      this._shown = mode;
      this._frame(root);
    }
    if (this._readFor !== this._source) { // a tab that came or went by itself
      this._readFor = this._source;
      Promise.resolve().then(() => this._readSource());
    }
    if (!this._filterList().some(([key]) => key === this._filter)) {
      this._filter = FIRST_FILTER[this._source];
      Promise.resolve().then(() => this._readSource()); // its list may not be read yet
    }
    // Another filter is another list: no place to keep.
    const shown = `${this._source}|${this._filter}`;
    const same = this._shownFilter === shown;
    this._shownFilter = shown;
    const draw = () => {
      this._part(".live-tabs", this._tabs());
      this._part(".live-head", this._header(feed));
      root.querySelector(".search-slot").hidden = this._source !== "music";
      this._liveParts();
      this._part(".live-filters", this._filters(feed));
      this._patchFeed();
      this._syncOverlay();
    };
    if (same) this._steady(draw);
    else draw();
    this._titles(root);
    this._applyBusy();
    this._mountNpCards();
  }

  _frame(root) {
    const live = '<div class="live-continue"></div><div class="live-np"></div><div class="np-cards"></div><div class="live-queue"></div>';
    const open = this._dialog()?.open;
    this._closeDevices();
    root.innerHTML = `${this._style()}<ha-card class="${this._side ? "wide" : "narrow"}">
      <div class="live-tabs"></div>
      <div class="layout">
        <div class="main">
          <div class="live-head"></div>
          <div class="settings-slot"></div>
          <div class="search-slot" hidden><input type="search" placeholder="Search music" aria-label="Search music" autocomplete="off" value="${esc(this._search.text)}"></div>
          ${this._side ? "" : live}
          <div class="live-filters"></div>
          <div class="feed ${this._grid ? "grid" : "list"}"></div>
        </div>
        ${this._side ? `<aside class="side">${live}</aside>` : ""}
      </div>
      <div class="toast-slot"></div>
      <dialog class="devices" aria-label="Play on">
        <div class="dev-head"><h2>Play on</h2><button class="icon" data-act="devices-close" aria-label="Close">${ICON.close}</button></div>
        <div class="dev-list"></div>
        <div class="toast-slot"></div>
      </dialog>
    </ha-card>`;
    const dialog = this._dialog();
    dialog.addEventListener("click", (ev) => {
      if (ev.target !== dialog) return;
      const box = dialog.getBoundingClientRect(); // its own edge is not beside it
      if (ev.clientX < box.left || ev.clientX > box.right || ev.clientY < box.top || ev.clientY > box.bottom) this._closeDevices();
    });
    dialog.addEventListener("close", () => {
      if (!this._dialog()?.open) this._closeDevices(); // Escape: drops the listeners
    });
    // Escape closes the list, not the pop-up around the card too.
    dialog.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") ev.stopPropagation();
    });
    if (open) setTimeout(() => this._openDevices()); // once its button is drawn
    const card = root.querySelector("ha-card");
    card.addEventListener("click", (ev) => this._onClick(ev));
    card.addEventListener("pointerdown", (ev) => {
      if (ev.target.matches?.(".vol input, .seek")) this._startSlide(ev.target);
      else this._dragStart(ev);
    });
    card.addEventListener("input", (ev) => {
      if (this._settings && ev.target.matches?.(".settings input")) this._settings.value = ev.target.value;
      if (ev.target.matches?.(".vol input, .seek")) this._startSlide(ev.target);
      if (ev.target.matches?.(".search-slot input")) this._typed(ev.target.value);
    });
    card.addEventListener("change", (ev) => {
      const el = ev.target;
      if (el.matches?.(".vol input")) this._setVolume(el.dataset.player, Number(el.value));
      if (el.matches?.(".seek")) {
        // Another video began under the finger: its place is not this one's.
        const same = !this._slide || this._slideVideo === this._mediaId(this._state(el.dataset.player)?.attributes);
        this._endSlide();
        if (same) this._seekTo(el.dataset.player, Number(el.value));
        this._renderLive();
        this._tickNp();
      }
      if (el.matches?.("[data-select]")) this._pickOption(el);
    });
    // A part with an open select waits to redraw until it is left.
    card.addEventListener("focusout", (ev) => {
      // Not at once: a click that left it must still find its button.
      if (ev.target.matches?.("[data-select]")) setTimeout(() => this._renderLive(), 300);
    });
    // With a mouse, a video's actions show while the pointer is on it.
    // After a click that took a tile away, only once the pointer moves again.
    const hover = (ev) => {
      if (!this._hover()) return;
      const s = this._still;
      if (s && Math.hypot(ev.clientX - s.x, ev.clientY - s.y) < 6) return;
      this._still = null;
      const id = ev.target.closest?.(".item")?.querySelector(".thumb")?.dataset.id ?? null;
      if (id !== this._picked) this._pick(id);
    };
    card.addEventListener("mouseover", hover);
    card.addEventListener("mousemove", hover);
    card.addEventListener("mouseleave", () => {
      if (this._hover() && this._picked) this._pick(null);
    });
    card.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && ev.target.matches?.(".settings input")) {
        ev.preventDefault();
        this._saveSettings();
        return;
      }
      if ((ev.key === "Enter" || ev.key === " ") && ev.target.matches?.(".thumb")) {
        ev.preventDefault();
        this._onClick(ev);
      }
    });
    this._renderSettings();
    this._renderToast();
  }

  async _pickOption(el) {
    const id = el.dataset.select;
    el.blur(); // else Now playing would wait for it
    const ok = await this._call("select", "select_option", { entity_id: id, option: el.value }, null, null);
    if (!ok) el.value = this._state(id)?.state;
  }

  // Sets one part of the frame when its HTML differs from what it shows. The
  // focused button keeps the focus (the list of players sees to its own).
  _part(sel, html) {
    const el = this.shadowRoot.querySelector(sel);
    if (!el || el._html === html) return;
    if (this._slide && el.contains(this._slide)) return; // drawn when the drag ends
    const active = this.shadowRoot.activeElement;
    const had = active && el.contains(active) ? active.dataset : null;
    if (had?.select) return; // drawn when the select is left
    const top = el.querySelector(".queue")?.scrollTop;
    el.innerHTML = html;
    el._html = html;
    if (top) {
      const queue = el.querySelector(".queue");
      if (queue) queue.scrollTop = top;
    }
    this._syncVolumes(el);
    if (!had?.act) return;
    [...el.querySelectorAll(`[data-act="${had.act}"]`)]
      .find((b) => b.dataset.player === had.player && b.dataset.id === had.id)?.focus({ preventScroll: true });
  }

  // Brings the feed to its new rows. A row that did not change keeps its element
  // (and its loaded picture); a changed one keeps its picture.
  _patchFeed() {
    const feed = this.shadowRoot.querySelector(".feed");
    feed.classList.toggle("songs", this._source === "music");
    if (this._filter === "later") feed.dataset.dragList = "later";
    else delete feed.dataset.dragList;
    const old = new Map([...feed.children].map((el) => [el._key, el]));
    const rows = this._feedRows();
    const keys = new Set(rows.map((r) => r.key));
    for (const [key, el] of old) if (!keys.has(key)) el.remove();
    let at = feed.firstElementChild;
    for (const { key, html } of rows) {
      let el = old.get(key);
      if (el?._html !== html) {
        const box = document.createElement("div");
        box.innerHTML = html;
        const next = box.firstElementChild;
        next._key = key;
        next._html = html;
        const img = el?.querySelector(".thumb > img");
        const fresh = next.querySelector(".thumb > img");
        if (img && fresh && img.getAttribute("src") === fresh.getAttribute("src")) fresh.replaceWith(img);
        if (el) {
          if (at === el) at = next;
          el.replaceWith(next);
        }
        el = next;
      }
      if (el === at) at = at.nextElementSibling;
      else feed.insertBefore(el, at);
    }
  }

  // Runs a redraw with the first video in view staying where it is. Browsers with
  // scroll anchoring do this themselves; older Safari has none.
  _steady(draw) {
    if (window.CSS?.supports?.("overflow-anchor", "auto")) return draw();
    const box = this._scroller();
    if (!box?.scrollTop) return draw();
    const top = box === document.scrollingElement ? 0 : box.getBoundingClientRect().top;
    const seen = [...this.shadowRoot.querySelectorAll(".feed > .item")]
      .map((el) => ({ el, y: el.getBoundingClientRect() }))
      .filter(({ y }) => y.bottom > top && y.top < window.innerHeight);
    draw();
    // None: no video was in view, or none of those is left.
    const kept = seen.find(({ el }) => el.isConnected);
    if (kept) box.scrollTop += kept.el.getBoundingClientRect().top - kept.y.top;
  }

  // The element that scrolls the card: a pop-up's own box, or the page.
  _scroller() {
    for (let el = this; el; el = el.assignedSlot || el.parentNode || el.host) {
      if (!(el instanceof Element) || el.scrollHeight <= el.clientHeight) continue;
      if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
    }
    return document.scrollingElement;
  }

  // Cards under Now playing: now_playing_cards for every player, and while More
  // controls is open the picked player's own (player option more). Made once with
  // Home Assistant's card helpers and moved into each new layout, so a redraw keeps
  // them and their state.
  async _mountNpCards() {
    const player = this._targetPlayer();
    const lists = [["", this._source !== "music" && this._config.now_playing_cards], [player?.entity, this._moreOpen && player?.more]]
      .filter(([, list]) => Array.isArray(list) && list.length);
    if (lists.some(([key]) => !this._npCards.has(key))) {
      if (this._npBuilding === this._npGen) return;
      const gen = (this._npBuilding = this._npGen);
      let helpers;
      try {
        helpers = await window.loadCardHelpers?.();
      } catch (err) {
        console.warn("youtube-feed-card: no card helpers", err); // the next render tries again
      }
      if (gen !== this._npGen) return; // setConfig ran meanwhile; the next render builds the new list
      this._npBuilding = null;
      if (!helpers) return;
      for (const [key, list] of lists) {
        if (this._npCards.has(key)) continue;
        const made = [];
        this._npCards.set(key, made);
        list.forEach((c, i) => { made[i] = this._npCard(helpers, c, i, made); });
      }
      return this._mountNpCards(); // the player may have changed meanwhile
    }
    const slot = this.shadowRoot?.querySelector(".np-cards");
    if (!slot) return;
    const want = lists.flatMap(([key]) => this._npCards.get(key));
    for (const el of [...slot.children]) if (!want.includes(el)) el.remove();
    want.forEach((el, i) => {
      el.hass = this._hass;
      if (slot.children[i] !== el) slot.insertBefore(el, slot.children[i] || null);
    });
  }

  // One card under Now playing. A custom card whose code loads after the card was
  // made asks for a rebuild (ll-rebuild), as stack cards handle it: make it again.
  _npCard(helpers, cfg, i, made) {
    const el = helpers.createCardElement(cfg);
    el.addEventListener("ll-rebuild", (ev) => {
      ev.stopPropagation();
      if (made[i] !== el) return;
      const next = this._npCard(helpers, cfg, i, made);
      next.hass = this._hass;
      made[i] = next;
      if (el.parentNode) el.replaceWith(next);
    }, { once: true });
    return el;
  }

  _hover() {
    return window.matchMedia?.("(hover: hover) and (pointer: fine)").matches;
  }

  _renderSettings() {
    const el = this.shadowRoot?.querySelector(".settings-slot");
    if (!el) return this._render();
    el.innerHTML = this._settingsPanel();
    this._titles(this.shadowRoot);
  }

  _settingsPanel() {
    const st = this._settings;
    if (!st) return "";
    const off = st.saving ? "disabled" : "";
    return `<div class="hint settings">
      <label class="field"><span>Minimum time between automatic reads</span>
        <span class="input"><input type="number" min="0" max="10080" step="5" inputmode="numeric" value="${esc(st.value)}" ${off}> min</span></label>
      <div class="muted">Opening the card, a media browser or a restart reads YouTube again only after this long. Refresh always reads. 0 reads every time; most 10080 (7 days).</div>
      ${st.error ? `<div class="warn">${esc(st.error)}</div>` : ""}
      <span class="acts"><button class="act primary" data-act="settings-save" ${off}>${st.saving ? "Saving" : "Save"}</button><button class="act" data-act="settings-cancel" ${off}>Cancel</button><button class="link" data-act="settings-all">All settings</button></span>
    </div>`;
  }

  // Redraw only the parts that follow the players and the last session.
  _renderLive() {
    const root = this.shadowRoot;
    if (!root?.querySelector(".feed")) return this._render();
    this._steady(() => this._liveParts());
    this._titles(root);
    this._applyBusy();
    this._syncQueue();
    this._mountNpCards();
  }

  _liveParts() {
    this._part(".live-continue", this._continue());
    this._part(".live-np", this._nowPlaying());
    this._part(".live-queue", this._queuePanel());
    this._tickNp(); // fills the clock, which adds a line
    this._renderDevices();
  }

  // The option as saved here wins until the sensor reports the same number.
  _minRefresh(feed) {
    const mins = feed?.attributes?.min_refresh_minutes;
    if (this._savedMins !== null && mins === this._savedMins) this._savedMins = null;
    return this._savedMins ?? mins;
  }

  _tabs() {
    const sources = this._sources();
    if (sources.length < 2) return "";
    return `<div class="tabs" role="group" aria-label="Source">${sources.map((s) => `<button class="tab ${s === this._source ? "on" : ""}" data-act="source" data-source="${s}" aria-pressed="${s === this._source}">${SOURCES[s]}</button>`).join("")}</div>`;
  }

  _plainHeader(title, status) {
    return `<div class="head">
      <div class="titles"><div class="title">${title}</div><div class="sub">${status}</div></div>
      <button class="icon" data-act="refresh" aria-label="Refresh" data-tip="Read it now">${ICON.refresh}</button>
    </div>`;
  }

  _header(feed) {
    if (this._source === "music") {
      const s = this._search;
      const at = s.text ? s : this._library.get(this._filter) || {};
      const n = this._songItems().length;
      const status = at.error ? `<span class="warn">${esc(at.error)}</span>`
        : at.busy ? (s.text ? "Searching" : "Reading the library")
          : s.text ? `${n} found` : n >= LIBRARY_MAX ? `The first ${n} of your library. Search for the rest.` : `${n} in your library`;
      return this._plainHeader("Music Assistant", status);
    }
    if (this._source === "ytmusic") {
      const s = this._songs;
      return this._plainHeader("Music for you", s.error ? `<span class="warn">${esc(s.error)}</span>` : s.busy ? "Reading" : s.updated_at ? `Updated ${esc(ago(s.updated_at))}` : "");
    }
    const signedIn = this._state("binary_sensor.youtube_account_signed_in")?.state !== "off";
    const mins = this._minRefresh(feed);
    const unread = feed.state === "unavailable" || feed.attributes.read_failed;
    const status = unread
      ? `Could not read YouTube. ${feed.attributes.updated_at ? `This is the list from ${ago(feed.attributes.updated_at)}.` : "Try Refresh."}`
      : `Updated ${ago(feed.attributes.updated_at)}${mins ? `. Reads again when opened ${mins} min after that, or on Refresh.` : ""}`;
    const settings = this._hass.user?.is_admin
      ? `<button class="icon" data-act="settings" aria-label="Feed settings" aria-expanded="${!!this._settings}" data-tip="Feed settings: minimum time between reads">${ICON.settings}</button>`
      : "";
    return `<div class="head">
      <div class="titles">
        <div class="title">Home feed</div>
        <div class="sub">${signedIn ? (unread ? `<span class="warn">${esc(status)}</span>` : esc(status)) : '<span class="warn">Signed out. Settings &gt; Repairs &gt; sign in again.</span>'}</div>
      </div>
      ${settings}
      <button class="icon" data-act="refresh" aria-label="Refresh feed" data-tip="Read the feed now" ${this._busyAttr("account")}>${ICON.refresh}</button>
    </div>`;
  }

  _offHint(player) {
    const name = esc(this._playerName(player));
    if (player.open) {
      return `<div class="hint">YouTube is closed on ${name}. <button class="link" data-act="open" data-player="${esc(player.entity)}" ${this._busyAttr("player")}>Open YouTube</button> first, then pick a video.</div>${this._laterButton(null)}`;
    }
    return `<div class="hint">YouTube is closed on ${name}. Open it on the TV first.</div>`;
  }

  _filterList() {
    const source = this._source;
    if (source === "youtube" && !this._sources().includes("ytmusic")) return FILTERS_ALL;
    return [...(source === "music" && this._search.text ? [["all", "All"]] : []), ...FILTERS[source]];
  }

  _filters(feed) {
    const shorts = this._source === "youtube" && feed.attributes.shorts_hidden;
    const later = this._filter === "later";
    const count = this._laterItems().length;
    const watched = this._source === "youtube" ? (feed.attributes.items || []).filter((i) => this._isWatched(i)).length : 0;
    const hidden = [shorts && `${shorts} Shorts`, watched && `${watched} watched`].filter(Boolean).join(", ");
    const name = (key, label) => (key === "later" && count ? `${label} ${count}` : label);
    return `<div class="chips">${this._filterList().map(([key, label]) => `<button class="chip ${this._filter === key ? "on" : ""}" data-act="filter" data-filter="${key}">${name(key, label)}</button>`).join("")}
      ${hidden && !later ? `<span class="muted">${hidden} hidden</span>` : ""}</div>
      ${later ? this._cleanBar() : ""}`;
  }

  // Watch Later clean-up: the count first, then Remove or Cancel. YouTube's own
  // "Remove watched videos" drops every video with any progress.
  _cleanBar() {
    const all = this._items().length;
    const done = this._finished().length;
    const pct = this._config.clean_percent;
    const busy = this._busyAttr("account");
    if (this._confirm && done) {
      return `<div class="hint row clean">
        <span>Remove ${done} ${done === 1 ? "video" : "videos"} watched ${pct}% or more from Watch Later?</span>
        <span class="acts"><button class="act primary" data-act="clean-yes" ${busy}>Remove ${done}</button><button class="act" data-act="clean-cancel">Cancel</button></span>
      </div>`;
    }
    return `<div class="row clean">
      <span class="muted">${all} ${all === 1 ? "video" : "videos"}, ${done} watched ${pct}% or more</span>
      ${done ? `<button class="act fit" data-act="clean" ${busy}>Clean up ${pct}%</button>` : ""}
    </div>`;
  }

  // The feed as rows, each with a key that stays with its video.
  _feedRows() {
    if (this._source === "music") return this._songRows();
    const songs = this._source === "ytmusic";
    const later = this._filter === "later";
    const off = later ? new Set() : this._offHome();
    // Music has a tab of its own, so it is not on this one.
    const apart = !songs && !later && this._sources().includes("ytmusic");
    const items = this._items()
      .filter((i) => later || this._filter === "all" || i.kind === this._filter)
      .filter((i) => !off.has(i.id) && !(apart && (i.music || i.kind === "mix")))
      .filter((i) => later || songs || !this._isWatched(i));
    const more = !later && (songs ? this._songs.more : this._state(this._config.feed || DEFAULT_FEED)?.attributes?.more)
      ? [{ key: "more", html: `<button class="act more" data-act="more" ${this._busyAttr("account")}>More videos</button>` }]
      : [];
    if (!items.length) {
      const unread = later && this._state(this._watchLaterId())?.state === "unknown";
      return [{ key: "empty", html: `<div class="empty">${songs && this._songs.busy ? "Reading YouTube Music" : unread ? "Watch Later is not read yet. Try Refresh." : "Nothing here. Try Refresh."}</div>` }, ...more];
    }
    const seen = new Map();
    const rows = items.map((i) => {
      const n = seen.get(i.id) || 0;
      seen.set(i.id, n + 1);
      const list = i.kind !== "video";
      const badge = i.kind === "mix" ? "MIX" : i.kind === "playlist" ? "PLAYLIST" : i.live ? "LIVE" : clock(i.duration);
      const sub = i.kind === "mix" ? "YouTube Mix" : [i.channel, i.details].filter(Boolean).map(esc).join(" &middot; ");
      const watched = i.percent > 0 ? `<div class="watched" aria-label="${i.percent}% watched"><span style="width:${Math.min(100, i.percent)}%"></span></div>` : "";
      const html = `<div class="item ${esc(i.kind)}" ${later ? `data-drag-id="${esc(i.id)}"` : ""}>
        <div class="thumb ${list ? "stack" : ""}" data-act="pick" data-id="${esc(i.id)}" role="button" tabindex="0" aria-expanded="false" aria-label="Actions for ${esc(i.title || i.id)}">
          ${i.thumbnail ? `<img src="${esc(i.thumbnail)}" alt="" loading="lazy">` : ""}
          ${badge ? `<span class="badge ${esc(i.kind)} ${i.live ? "live" : ""}">${esc(badge)}</span>` : ""}
          ${watched}
        </div>
        <div class="meta">
          <div class="name" title="${esc(i.title)}">${esc(i.title || i.id)}</div>
          <div class="muted">${sub}</div>
        </div>
        ${later ? `<button class="drag" data-drag aria-label="Drag to move" data-tip="Drag to move">${ICON.drag}</button>` : ""}
      </div>`;
      return { key: `${i.id}#${n}`, html };
    });
    return [...rows, ...more];
  }

  _songRows() {
    const items = this._songItems();
    const at = this._search.text ? this._search : this._library.get(this._filter);
    if (!items.length) {
      const text = at?.error ? "Could not read it. Try Refresh." : at?.busy || !at ? "Reading" : this._search.text ? "Nothing found." : "None in your library.";
      return [{ key: "empty", html: `<div class="empty">${text}</div>` }];
    }
    const seen = new Set();
    return items.filter((i) => !seen.has(i.id) && seen.add(i.id)).map((i) => ({
      key: i.id,
      html: `<div class="item song">
        <div class="thumb cover" data-act="pick" data-id="${esc(i.id)}" role="button" tabindex="0" aria-expanded="false" aria-label="Actions for ${esc(i.title)}">
          ${this._cover(i.image) ? `<img src="${esc(this._cover(i.image))}" alt="" loading="lazy">` : ICON.speaker}
        </div>
        <div class="meta">
          <div class="name" title="${esc(i.title)}">${esc(i.title)}</div>
          <div class="muted">${esc(this._filter === "all" ? [i.type[0].toUpperCase() + i.type.slice(1), i.by].filter(Boolean).join(" - ") : i.by)}</div>
        </div>
      </div>`,
    }));
  }

  // The actions of one feed item, as icons on top of its thumbnail (the
  // whole row on a phone). Each icon's label says what it does.
  _overlay(i) {
    if (i.kind === "song") {
      const song = (act, icon, label, primary) =>
        `<button class="ov-btn ${primary ? "primary" : ""}" data-act="${act}" data-id="${esc(i.id)}" aria-label="${label}" data-tip="${label}" ${this._busyAttr("music")}>${icon}</button>`;
      const live = i.type === "radio";
      const buttons = [
        song("song-play", ICON.play, "Play now", true),
        live ? "" : song("song-next", ICON.next, "Play next"),
        live ? "" : song("song-add", ICON.add, "Add to queue"),
        ["track", "artist", "album", "playlist"].includes(i.type) ? song("song-radio", ICON.radio, "Start a radio from it") : "",
      ].filter(Boolean);
      return `<div class="ov" data-act="unpick" style="--n:${buttons.length};--half:${Math.ceil(buttons.length / 2)}">${buttons.join("")}</div>`;
    }
    const btn = (act, icon, label, primary = false, id = i.id) =>
      `<button class="ov-btn ${primary ? "primary" : ""}" data-act="${act}" data-id="${esc(id)}" aria-label="${label}" data-tip="${label}" ${act === "play" || ACCOUNT_ACTS.has(act) ? "" : this._busyAttr("player")}>${icon}</button>`;
    const here = `<a class="ov-btn" href="${esc(this._hereUrl(i.url))}" target="_blank" rel="noopener" aria-label="Play on this device" data-tip="Play on this device">${ICON.here}</a>`;
    // A panel's queue takes videos at its end only.
    const panel = this._isPanel(this._targetPlayer());
    let buttons;
    if (i.kind === "video") {
      buttons = [
        btn("play", ICON.play, "Play now", true),
        panel ? "" : btn("next", ICON.next, "Play next"),
        btn("add", ICON.add, "Add to queue"),
        here,
        i.later || this._inWatchLater(i.id)
          ? btn("remove", ICON.remove, "Remove from Watch Later")
          : btn("save", ICON.later, "Save to Watch Later"),
        i.later ? "" : btn("watched", ICON.watched, "Mark watched"),
        i.dismiss ? btn("dismiss", ICON.dismiss, "Not interested") : "",
      ];
    } else {
      const mix = i.kind === "mix";
      buttons = [
        btn("play", ICON.play, mix ? "Play mix now" : "Play all now", true),
        btn("add", ICON.add, mix ? "Add its first 25 videos to the queue" : "Add up to 50 videos to the queue"),
        i.video_id && !panel ? btn("first", ICON.next, "Play next: first video only") : "",
        here,
      ];
    }
    buttons = buttons.filter(Boolean);
    // One row when the tile is wide enough, else two even rows (CSS).
    return `<div class="ov ${buttons.length <= 4 ? "few" : buttons.length > 6 ? "many" : ""}" data-act="unpick" style="--n:${buttons.length};--half:${Math.ceil(buttons.length / 2)}">${buttons.join("")}</div>`;
  }

  _continue() {
    const s = this._state(this._sessionId());
    const a = s?.attributes;
    if (this._source === "music" || !a?.video_id || a.playing) return "";
    const pct = a.duration ? Math.min(100, (a.position / a.duration) * 100) : 0;
    const left = a.queue_left ? ` ${a.queue_left} more in its queue.` : "";
    const target = this._targetPlayer();
    const buttons = target ? `<button class="act primary" data-act="resume" data-player="${esc(target.entity)}" ${this._busyAttr("player")}>Resume on ${esc(this._playerName(target))}</button>` : "";
    return `<div class="panel">
      <div class="cap">Continue watching</div>
      <div class="name">${esc(s.state)}</div>
      ${this._bar(pct)}
      <div class="muted">${clock(a.position)}${a.duration ? ` of ${clock(a.duration)}` : ""}. Stopped on ${esc(a.device || "a TV")}, ${esc(ago(a.stopped_at))}.${left}</div>
      <div class="acts wrap">${buttons}${this._hereLink(a.url)}</div>
    </div>`;
  }

  // The target player's queue: what plays now and next, each with Remove.
  // Played videos are left out. Empty or unread: nothing shows.
  _queuePanel() {
    const items = (this._queue?.items || []).filter((i) => i.status !== "completed");
    if (!items.length) return "";
    const up = items.filter((i) => !String(i.description || "").startsWith("Now playing")).length;
    const rows = items.map((i) => {
      const vid = String(i.uid).split("~")[0];
      const now = String(i.description || "").startsWith("Now playing");
      const channel = String(i.description || "").replace(/^Now playing( - )?/, "");
      return `<div class="q-row ${now ? "now" : ""}" data-drag-id="${esc(i.uid)}">
        <img src="https://i.ytimg.com/vi/${encodeURIComponent(vid)}/mqdefault.jpg" alt="" loading="lazy">
        <div class="q-meta"><div class="q-name">${esc(i.summary || vid)}</div><div class="muted">${now ? "Now playing" : esc(channel)}</div></div>
        ${now ? "" : `<button class="q-btn drag" data-drag aria-label="Drag to move" data-tip="Drag to move">${ICON.drag}</button>`}
        ${now ? "" : `<button class="q-btn" data-act="unqueue" data-id="${esc(i.uid)}" aria-label="Remove from the queue" data-tip="Remove from the queue" ${this._busyAttr("player")}>${ICON.remove}</button>`}
      </div>`;
    }).join("");
    return `<div class="block"><div class="cap">Queue on ${esc(this._playerName(this._targetPlayer()))} &middot; ${up} up next</div><div class="queue" data-drag-list="queue">${rows}</div></div>`;
  }

  _bar(pct) {
    return `<div class="bar"><span style="width:${pct.toFixed(1)}%"></span><span></span></div>`;
  }

  // Now playing: the target player only; its button opens the list of the others.
  // Position, bar and link are left empty here and filled each second by _tickNp,
  // so this HTML changes only when something real changes.
  _nowPlaying() {
    const p = this._targetPlayer();
    if (!p) return "";
    const s = this._state(p.entity);
    const a = s?.attributes || {};
    let body;
    if (this._isMusic(p)) {
      body = this._songPlaying(p);
    } else if (!s || ["off", "unavailable", "unknown"].includes(s.state)) {
      body = this._offHint(p);
    } else if (s.state === "idle" || !a.media_content_id) {
      body = `<div class="row"><span class="muted">Nothing playing. Pick a video.</span>${this._laterButton(null)}</div>`;
    } else {
      body = `<div class="np-video"><img src="https://i.ytimg.com/vi/${encodeURIComponent(a.media_content_id)}/mqdefault.jpg" alt="">
          <div class="np-meta"><div class="name">${esc(a.media_title || a.media_content_id)}</div><div class="muted"><span class="np-time"></span>${s.state === "playing" ? "" : ` <span class="state">${esc(s.state)}</span>`}</div></div></div>
        ${this._seekBar(p, a)}
        ${this._transport(p)}
        ${this._npVolumes(p)}
        <div class="acts wrap">${this._laterButton(a.media_content_id)}<a class="act np-here" href="#" target="_blank" rel="noopener">Open here</a></div>`;
    }
    return `<div class="panel" ${this._inUse(p) ? `data-np="${esc(p.entity)}"` : ""}>${this._devicePill(p)}${body}${this._moreControls(p)}</div>`;
  }

  _songPlaying(p) {
    const s = this._state(p.entity);
    const a = s?.attributes || {};
    if (this._offline(p)) return '<div class="hint">This player is not reachable. Pick another one above.</div>';
    if (!this._inUse(p)) return '<div class="muted">Nothing playing. Pick some music.</div>';
    // The local link first: the other one can be plain http, which an iPhone does not load on an https page.
    const pic = a.entity_picture_local || a.entity_picture;
    const art = pic ? this._hass.hassUrl?.(pic) ?? pic : "";
    const next = this._upNext?.key === this._songKey(p) && this._upNext.text;
    return `<div class="np-video"><div class="np-art">${art ? `<img src="${esc(art)}" alt="">` : ICON.speaker}</div>
        <div class="np-meta"><div class="name">${esc(a.media_title || "Music")}</div><div class="muted">${esc([a.media_artist, a.media_album_name].filter(Boolean).join(" - "))}</div><div class="muted"><span class="np-time"></span>${s.state === "playing" ? "" : ` <span class="state">${esc(s.state)}</span>`}</div></div></div>
      ${this._seekBar(p, a)}
      ${this._transport(p)}
      ${this._npVolumes(p)}
      ${next ? `<div class="muted next">Next: ${esc(next)}</div>` : ""}`;
  }

  _seekBar(p, a) {
    return this._seekable(p) ? `<input class="seek" type="range" data-act="seek" data-player="${esc(p.entity)}" min="0" max="${Math.round(a.media_duration)}" step="1" aria-label="Place in the ${this._isMusic(p) ? "track" : "video"}">` : "";
  }

  // The picked player's volume; in a group one slider for each member, by name.
  _npVolumes(p) {
    const group = this._group(p);
    return group.length > 1 ? group.map((g) => this._volumeRow(g, true)).join("") : this._volumeRow(p);
  }

  // The Now playing clock of one player: position and rate at a time. It runs
  // on its own and moves only when a report from HA disagrees by 1.5 s or more.
  // The rate is the player's speed attribute when it has one, else measured
  // from two reports (the TV's own app can play at 2x without telling the
  // YouTube remote protocol, which then reports speed 1).
  _anchor(entity) {
    const s = this._state(entity);
    const a = s?.attributes || {};
    const vid = this._mediaId(a);
    if (!vid) return null;
    const at = a.media_position_updated_at ? new Date(a.media_position_updated_at).getTime() : Date.now();
    const pos = Number(a.media_position) || 0;
    const playing = s.state === "playing";
    const key = `${vid}|${s.state}`;
    const old = this._np[entity];
    if (old && old.key === key && old.reportAt === at) return old;
    const same = old && old.key === key;
    // Right after a seek a report far from its place is from before it: passed over,
    // and the next one counts.
    const sought = old?.sought && old.vid === vid;
    const settling = sought && Date.now() - old.sought < SEEK_SETTLE_MS;
    if (settling && Math.abs(pos - this._posAt(old)) >= 5) {
      return (this._np[entity] = { ...old, key, playing, pos: this._posAt(old), at: Date.now(), reportAt: at });
    }
    const keep = { sought: settling ? old.sought : 0, before: null };
    const report = { reportAt: at, reportPos: pos, dur: a.media_duration };
    const given = this._isMusic({ entity }) ? 1 : Number(a.speed ?? a.playback_speed) || 0;
    if (same && (!given || given === old.rate) && Math.abs(pos - this._posAt(old, at)) < 1.5) {
      return (this._np[entity] = { ...old, ...report, ...keep });
    }
    let rate = given;
    // A seek between two reports is no speed.
    if (!rate && same && !sought && playing && at - old.reportAt >= 3000) {
      const r = (pos - old.reportPos) / ((at - old.reportAt) / 1000);
      if (r >= 0.2 && r <= 4.5) rate = Math.round(r * 4) / 4;
    }
    if (!rate) rate = old && old.vid === vid ? old.rate : 1;
    return (this._np[entity] = { key, vid, pos, at, rate, playing, ...report, ...keep });
  }

  _posAt(n, t = Date.now()) {
    const p = n.pos + (n.playing ? ((t - n.at) / 1000) * n.rate : 0);
    return n.dur ? Math.min(p, n.dur) : p;
  }

  _tickNp() {
    const panel = this.shadowRoot?.querySelector("[data-np]");
    if (!panel) return;
    const n = this._anchor(panel.dataset.np);
    if (!n) return;
    const pos = this._posAt(n);
    const seek = panel.querySelector(".seek");
    if (seek && seek === this._slide) return; // the dragged place shows
    if (seek) this._showSlide(seek, Math.round(pos));
    panel.querySelector(".np-time").textContent = `${clock(pos)} / ${clock(n.dur)}${n.rate !== 1 ? `  ${n.rate}x` : ""}`;
    const here = panel.querySelector(".np-here");
    if (here) here.href = this._hereUrl(`https://www.youtube.com/watch?v=${encodeURIComponent(n.vid)}&t=${Math.floor(pos)}s`);
  }

  _style() {
    return `<style>
      :host { display: block; --yt-accent: var(--primary-color, #2563eb); --yt-surface: var(--secondary-background-color, #141414); --yt-muted: var(--secondary-text-color, #a8a8a8); }
      .np-cards { display: grid; gap: 8px; }
      .np-cards:not(:empty) { margin: 8px 0 12px; }
      ha-card { position: relative; padding: 16px; overflow: hidden; }
      button, a.act { font: inherit; }
      .live-head, .live-filters { display: contents; }
      .layout { display: flex; gap: 20px; }
      .main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 14px; }
      .side { width: clamp(260px, 32%, 340px); flex-shrink: 0; display: flex; flex-direction: column; gap: 12px; }
      .head { display: flex; align-items: center; gap: 12px; }
      .titles { flex: 1; min-width: 0; }
      .title { font-size: 20px; font-weight: 600; }
      .sub, .muted { font-size: 12px; color: var(--yt-muted); }
      .warn { color: var(--warning-color, #f59e0b); }
      .cap { font-size: 12px; color: var(--yt-muted); letter-spacing: .04em; text-transform: uppercase; }
      .block { display: flex; flex-direction: column; gap: 6px; }
      button.icon { width: 44px; height: 44px; border: 0; border-radius: 22px; background: var(--yt-surface); color: var(--primary-text-color); display: flex; align-items: center; justify-content: center; cursor: pointer; }
      button:disabled { opacity: .5; }
      .dev-pill { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 46px; padding: 0 14px; border: 0; border-radius: 23px; background: var(--card-background-color, #1f1f1f); background: color-mix(in srgb, var(--yt-accent) 24%, var(--card-background-color, #1f1f1f)); /* the first: an older WebView */ color: var(--primary-text-color); font-size: 15px; font-weight: 600; text-align: left; cursor: pointer; }
      .dev-pill span { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .dev-pill:hover { background: color-mix(in srgb, var(--yt-accent) 34%, var(--card-background-color, #1f1f1f)); }
      .dev-pill svg, .dev-pick svg { flex: none; }
      .devices { position: fixed; margin: 0; inset: auto; padding: 0 12px 12px; border: 0; border-radius: 18px; box-sizing: border-box; overflow-y: auto; overscroll-behavior: contain; background: var(--card-background-color, #1f1f1f); color: var(--primary-text-color); box-shadow: 0 16px 48px rgba(0,0,0,.45); scrollbar-width: thin; }
      .devices::backdrop { background: transparent; }
      .devices[open] { animation: dev-in .18s cubic-bezier(.16,1,.3,1); }
      .devices.sheet { left: 0; right: 0; bottom: 0; width: 100%; max-width: none; max-height: 85vh; border-radius: 22px 22px 0 0; padding-bottom: calc(16px + env(safe-area-inset-bottom, 0px)); }
      .devices.sheet::backdrop { background: rgba(0,0,0,.55); }
      .devices.sheet[open] { animation-name: sheet-in; animation-duration: .28s; }
      @keyframes dev-in { from { opacity: 0; transform: translateY(-6px); } }
      @keyframes sheet-in { from { transform: translateY(100%); } }
      @media (prefers-reduced-motion: reduce) { .devices[open], .devices.sheet[open] { animation: none; } }
      .dev-head { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between; padding: 8px 0 0 8px; background: inherit; }
      .dev-head h2 { margin: 0; font-size: 17px; font-weight: 600; }
      .dev-head button.icon { background: transparent; }
      .dev-list h3 { margin: 0; padding: 14px 8px 4px; font-size: 13px; font-weight: 600; color: var(--yt-muted); }
      .dev-list h3:first-child { padding-top: 4px; }
      .vol { display: flex; align-items: center; gap: 10px; min-height: 44px; }
      .tabs { display: flex; gap: 4px; margin-bottom: 14px; border-bottom: 1px solid var(--divider-color, #2e2e2e); overflow-x: auto; scrollbar-width: none; }
      .tab { flex: none; min-height: 44px; padding: 0 14px; border: 0; border-bottom: 3px solid transparent; background: none; color: var(--yt-muted); font-size: 15px; font-weight: 600; cursor: pointer; }
      .tab.on { border-color: var(--yt-accent); color: var(--primary-text-color); }
      .tab:focus-visible { outline: 2px solid var(--yt-accent); outline-offset: -2px; }
      .search-slot input { width: 100%; box-sizing: border-box; min-height: 44px; padding: 0 16px; border: 1px solid var(--divider-color, #2e2e2e); border-radius: 22px; background: var(--yt-surface); color: var(--primary-text-color); font: inherit; font-size: 16px; }
      .np-art { flex: none; display: flex; align-items: center; justify-content: center; width: 72px; height: 72px; border-radius: 10px; overflow: hidden; background: #2b3a4a; color: #fff; }
      .np-art img { width: 100% !important; height: 100%; border-radius: 0 !important; }
      .next { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ctl.on { color: var(--yt-accent); }
      .ctl { position: relative; flex: none; display: flex; align-items: center; justify-content: center; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 22px; background: none; color: var(--primary-text-color); cursor: pointer; }
      .ctl small { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 8px; font-weight: 700; }
      .ctl.big { width: 48px; height: 48px; border-radius: 24px; background: var(--yt-accent); color: var(--text-primary-color, #fff); }
      .ctl:focus-visible { outline: 2px solid var(--yt-accent); outline-offset: 2px; }
      .transport { display: flex; align-items: center; justify-content: space-between; max-width: 320px; width: 100%; margin: 0 auto; }
      .mute { margin: 0 -8px 0 -12px; color: var(--yt-muted); }
      .mute[aria-pressed="false"] svg:last-child, .mute[aria-pressed="true"] svg:first-child { display: none; }
      .mute[aria-pressed="true"] { color: var(--warning-color, #f59e0b); }
      .more-toggle { margin: 0; }
      .picks { display: flex; flex-wrap: wrap; gap: 8px; }
      .pick { flex: 1 1 120px; display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--yt-muted); }
      .pick select { min-height: 44px; padding: 0 10px; border: 0; border-radius: 12px; background: var(--card-background-color, #1f1f1f); color: var(--primary-text-color); font: inherit; font-size: 14px; }
      .vol input, .seek { flex: 1; min-width: 0; height: 44px; margin: 0; -webkit-appearance: none; appearance: none; background: linear-gradient(to right, var(--yt-accent) var(--fill, 0%), var(--divider-color, #3a3a3a) var(--fill, 0%)) center / 100% 6px no-repeat; cursor: pointer; touch-action: pan-y; }
      .seek { flex: none; width: 100%; height: 28px; margin: -6px 0; }
      .vol input::-webkit-slider-thumb, .seek::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 20px; border: 0; border-radius: 10px; background: var(--yt-accent); }
      .vol input::-moz-range-track, .seek::-moz-range-track { background: none; }
      .vol input::-moz-range-thumb, .seek::-moz-range-thumb { width: 20px; height: 20px; border: 0; border-radius: 10px; background: var(--yt-accent); }
      .vol input:focus-visible, .seek:focus-visible { outline: 2px solid var(--yt-accent); outline-offset: -8px; border-radius: 12px; }
      .vol-name { flex: none; width: 30%; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .vol-val { flex: none; min-width: 26px; text-align: right; font-size: 13px; color: var(--yt-muted); font-variant-numeric: tabular-nums; }
      .dev-ctl { flex: 0 0 100%; display: flex; align-items: center; gap: 2px; box-sizing: border-box; padding: 0 0 4px 8px; }
      .dev-ctl .vol { flex: 1; min-width: 0; gap: 12px; margin-right: 6px; }
      .dev { display: flex; flex-wrap: wrap; align-items: center; gap: 0 6px; padding-right: 8px; border-radius: 14px; }
      .dev.here { background: var(--yt-surface); background: color-mix(in srgb, var(--yt-accent) 16%, transparent); }
      .dev-pick { flex: 1; min-width: 0; min-height: 56px; display: flex; align-items: center; gap: 12px; padding: 6px 8px; border: 0; border-radius: 14px; background: none; color: inherit; text-align: left; }
      button.dev-pick, .dev-act, .dev-off { cursor: pointer; }
      .dev-pick svg { color: var(--yt-muted); }
      .here .dev-pick svg, .synced .dev-pick svg, .dev-pill svg:first-child { color: var(--yt-accent); }
      .dev-text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .dev-name, .dev-note { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .dev-name { font-size: 15px; font-weight: 500; }
      .here .dev-name { font-weight: 600; }
      .dev-note { font-size: 13px; color: var(--yt-muted); }
      .dev-act { flex: none; display: inline-flex; align-items: center; gap: 4px; min-height: 40px; padding: 0 12px; border: 0; border-radius: 20px; background: var(--yt-surface); color: var(--primary-text-color); font-size: 13px; font-weight: 600; white-space: nowrap; }
      .dev-act.on { background: var(--yt-accent); color: var(--text-primary-color, #fff); }
      .dev-off { display: flex; align-items: center; gap: 6px; min-height: 44px; margin-top: 6px; padding: 0 8px; border: 0; background: none; color: var(--yt-muted); font-size: 13px; }
      .dev-off[aria-expanded="true"] svg { transform: rotate(180deg); }
      .gone { opacity: .6; }
      .dev-list button:focus-visible, .dev-pill:focus-visible { outline: 2px solid var(--yt-accent); outline-offset: -2px; }
      @media (hover: hover) { button.dev-pick:hover { background: color-mix(in srgb, var(--primary-text-color) 7%, transparent); } }
      .np-video { display: flex; align-items: center; gap: 12px; }
      .np-video img { flex: none; width: 112px; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 10px; background: #2b3a4a; }
      .np-meta { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
      .np-time { font-variant-numeric: tabular-nums; }
      .hint { font-size: 13px; line-height: 1.4; color: var(--primary-text-color); background: var(--yt-surface); border-radius: 10px; padding: 10px 12px; }
      .settings-slot:empty { display: none; }
      .settings { display: flex; flex-direction: column; gap: 8px; }
      .settings .field { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-weight: 500; }
      .settings .input { display: inline-flex; align-items: center; gap: 6px; }
      .settings input { width: 90px; min-height: 36px; padding: 0 8px; border: 1px solid var(--divider-color, #444); border-radius: 8px; background: var(--card-background-color, #1f1f1f); color: var(--primary-text-color); font: inherit; }
      .settings .acts { display: flex; gap: 8px; align-items: center; }
      .settings .acts .act { flex: 0 0 auto; padding: 0 16px; }
      .link { border: 0; background: none; color: var(--yt-accent); font-weight: 600; padding: 0; cursor: pointer; text-decoration: underline; }
      .chips { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
      .chip { min-height: 36px; padding: 0 14px; border-radius: 18px; border: 1px solid var(--divider-color, #2e2e2e); background: var(--yt-surface); color: var(--primary-text-color); cursor: pointer; }
      .chip.on { background: var(--yt-accent); border-color: var(--yt-accent); color: var(--text-primary-color, #fff); }
      .feed.list { display: flex; flex-direction: column; gap: 12px; }
      .feed.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 18px; }
      .item { position: relative; container-type: inline-size; background: var(--yt-surface); border-radius: 16px; padding: 10px; display: grid; grid-template-columns: 136px minmax(0, 1fr); grid-template-areas: "thumb meta"; gap: 10px 12px; }
      .grid .item { background: none; padding: 0; grid-template-columns: minmax(0, 1fr); grid-template-areas: "thumb" "meta"; gap: 8px; }
      .thumb { grid-area: thumb; position: relative; min-width: 0; aspect-ratio: 16 / 9; border-radius: 10px; background: #2b3a4a; cursor: pointer; -webkit-tap-highlight-color: transparent; }
      .thumb:focus-visible { outline: 2px solid var(--yt-accent); outline-offset: 2px; }
      .ov { --cols: var(--half); position: absolute; z-index: 2; inset: 0; border-radius: 16px; background: rgba(0,0,0,.72); -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); display: grid; grid-template-columns: repeat(var(--cols), auto); align-content: center; justify-content: center; gap: 10px; padding: 6px; animation: ov-in .12s ease-out; }
      .grid .ov { bottom: auto; aspect-ratio: 16 / 9; border-radius: 10px; gap: 6px; }
      .ov.few { --cols: var(--n); }
      @container (min-width: 270px) { .ov:not(.many) { --cols: var(--n); } }
      @container (min-width: 320px) { .ov.many { --cols: var(--n); gap: 6px; } .ov.many .ov-btn { width: 38px; height: 38px; } }
      [data-tip] { position: relative; }
      [data-tip]:hover::after, [data-tip]:focus-visible::after { content: attr(data-tip); position: absolute; z-index: 5; bottom: calc(100% + 6px); left: 50%; transform: translateX(-50%); padding: 4px 8px; border-radius: 6px; background: rgba(0,0,0,.92); color: #fff; font-size: 12px; font-weight: 500; line-height: 1.3; white-space: nowrap; pointer-events: none; }
      .head [data-tip]:hover::after, .head [data-tip]:focus-visible::after { bottom: auto; top: calc(100% + 6px); left: auto; right: 0; transform: none; }
      @keyframes ov-in { from { opacity: 0; } }
      .ov-btn { flex: 0 0 auto; width: 48px; height: 48px; padding: 0; border: 0; border-radius: 24px; background: rgba(255,255,255,.16); color: #fff; display: flex; align-items: center; justify-content: center; cursor: pointer; text-decoration: none; }
      .grid .ov-btn { width: 38px; height: 38px; border-radius: 19px; }
      .ov-btn svg { width: 22px; height: 22px; }
      .grid .ov-btn svg { width: 19px; height: 19px; }
      .ov-btn.primary { background: var(--yt-accent); color: var(--text-primary-color, #fff); }
      .ov-btn:disabled { opacity: .5; }
      .thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; border-radius: inherit; }
      .thumb.stack::before { content: ""; position: absolute; left: 8px; right: 8px; top: -5px; height: 10px; border-radius: 8px 8px 0 0; background: #555; }
      .badge { position: absolute; right: 6px; bottom: 6px; padding: 2px 6px; border-radius: 6px; font-size: 11px; font-weight: 600; font-family: ui-monospace, monospace; color: #fff; background: rgba(0,0,0,.8); }
      .badge.mix { background: #c2410c; } .badge.playlist { background: #1d4ed8; } .badge.live { background: #dc2626; }
      .watched { position: absolute; left: 0; right: 0; bottom: 0; height: 4px; background: rgba(255,255,255,.35); border-radius: 0 0 10px 10px; overflow: hidden; }
      .watched span { display: block; height: 100%; background: #f00; }
      .clean { gap: 10px; flex-wrap: wrap; }
      .act.fit { flex: 0 0 auto; padding: 0 14px; background: var(--yt-surface); }
      .meta { grid-area: meta; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
      .name { font-size: 15px; font-weight: 500; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .acts { grid-area: acts; display: flex; gap: 8px; }
      .acts.wrap { flex-wrap: wrap; }
      .act { flex: 1 1 0; min-height: 44px; padding: 0 8px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 0; border-radius: 12px; background: var(--card-background-color, #1f1f1f); color: var(--primary-text-color); font-size: 13px; font-weight: 500; cursor: pointer; text-decoration: none; white-space: nowrap; }
      .act.primary { background: var(--yt-accent) !important; color: var(--text-primary-color, #fff); }
      .panel { background: var(--yt-surface); border: 1px solid var(--divider-color, #2a2a2a); border-radius: 16px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
      .row { display: flex; justify-content: space-between; align-items: center; flex-direction: row; }
      .state { font-size: 12px; color: var(--success-color, #86efac); }
      .bar { display: flex; gap: 3px; height: 4px; }
      .bar span:first-child { background: var(--yt-accent); border-radius: 2px; }
      .bar span:last-child { flex: 1; background: var(--divider-color, #3a3a3a); border-radius: 2px; }
      .empty { padding: 16px; color: var(--yt-muted); font-size: 14px; }
      .act.more { grid-column: 1 / -1; flex: none; width: 100%; background: var(--yt-surface); }
      .queue { display: flex; flex-direction: column; gap: 6px; max-height: 340px; overflow-y: auto; }
      .q-row { display: grid; grid-template-columns: 72px minmax(0, 1fr) auto auto; gap: 6px 10px; align-items: center; padding: 6px; border-radius: 10px; background: var(--yt-surface); }
      .q-row.now { outline: 1px solid var(--yt-accent); grid-template-columns: 72px minmax(0, 1fr); }
      .drag { touch-action: none; cursor: grab; }
      .item > .drag { position: absolute; right: 4px; bottom: 4px; width: 36px; height: 36px; border: 0; border-radius: 18px; background: transparent; color: var(--yt-muted); display: flex; align-items: center; justify-content: center; }
      .list .item > .drag { bottom: 50%; transform: translateY(50%); }
      .item[data-drag-id] .meta { padding-right: 36px; }
      .dragging { opacity: .45; }
      .drop-before { box-shadow: 0 -3px 0 var(--yt-accent); }
      .drop-after { box-shadow: 0 3px 0 var(--yt-accent); }
      .grid .drop-before { box-shadow: -3px 0 0 var(--yt-accent); }
      .grid .drop-after { box-shadow: 3px 0 0 var(--yt-accent); }
      .q-row img { width: 72px; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 6px; background: #2b3a4a; }
      .q-meta { min-width: 0; }
      .q-name { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .q-btn { width: 36px; height: 36px; border: 0; border-radius: 18px; background: transparent; color: var(--yt-muted); display: flex; align-items: center; justify-content: center; cursor: pointer; }
      .toast { position: fixed; z-index: 12; left: 50%; bottom: 16px; transform: translateX(-50%); max-width: calc(100% - 32px); background: var(--primary-text-color); color: var(--card-background-color, #000); padding: 10px 14px; border-radius: 10px; font-size: 13px; box-shadow: 0 4px 16px rgba(0,0,0,.4); display: flex; align-items: center; gap: 4px; width: max-content; }
      .toast button { flex: none; min-height: 40px; margin: -10px -8px -10px 4px; padding: 0 8px; border: 0; background: none; color: inherit; font: inherit; font-weight: 700; text-decoration: underline; cursor: pointer; }
      .narrow .layout { display: block; }
      .thumb.cover { aspect-ratio: 1; display: flex; align-items: center; justify-content: center; color: var(--yt-muted); }
      .feed.songs.grid { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); }
      .feed.songs.grid .ov { aspect-ratio: 1; }
      .feed.songs.list .item { grid-template-columns: 72px minmax(0, 1fr); align-items: center; }
    </style>`;
  }
}

const defineCard = () => {
  if (customElements.get("youtube-feed-card")) return;
  try {
    customElements.define("youtube-feed-card", YouTubeFeedCard);
  } catch (e) {
    return;
  }
  window.customCards = window.customCards || [];
  if (!window.customCards.some((c) => c.type === "youtube-feed-card")) {
    window.customCards.push({
      type: "youtube-feed-card",
      name: "YouTube feed",
      description: "Home feed, Watch Later, continue watching and now playing, from YouTube Account.",
    });
  }
};

// Home Assistant imports this file before its app.js, and app.js (frontend
// 2026.9) installs a scoped custom element registry polyfill. A card defined
// before that is invisible to the polyfill, so dashboards show "Configuration
// error". Define now, then again whenever the polyfill cannot see the card,
// until the page has settled.
defineCard();
customElements.whenDefined("home-assistant").then(defineCard);
let checks = 0;
const recheck = setInterval(() => {
  defineCard();
  if (++checks >= 40) clearInterval(recheck);
}, 250);
