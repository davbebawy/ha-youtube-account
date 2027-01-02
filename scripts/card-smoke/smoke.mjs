// Feed card smoke test in happy-dom: renders, clicks through, and checks that a
// player update redraws only the player parts (the #youtube pop-up flashed every
// 5 s when it rebuilt everything). Run: cd scripts/card-smoke && pnpm install && pnpm test
// happy-dom gotchas: ~/.claude/notes/node-tooling.md, happy-dom section.
import { Window } from "happy-dom";
import { readFileSync } from "fs";
import assert from "node:assert/strict";

// A failed assert.equal on an element prints the whole page and runs out of memory: say only the message.
const equal = assert.equal;
assert.equal = (a, b, msg) => {
  if (a !== b && [a, b].some((x) => x?.nodeType)) assert.fail(msg || "not the same element");
  equal(a, b, msg);
};

const w = new Window({ width: 1200 });
for (const k of ["document", "customElements", "HTMLElement", "navigator", "localStorage"]) {
  Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
}
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.window = w;
eval(readFileSync(new URL("../../custom_components/youtube_account/frontend/youtube-feed-card.js", import.meta.url), "utf8"));

const P = "media_player.youtube_on_tv";
const st = (state, attributes, lu = "1") => ({ state, attributes, last_updated: lu });
const calls = [];
// A call as sent, less the id it can be undone by, which is new each time.
const bare = ([domain, service, { undo_id, ...data }]) => [domain, service, data];
const base = {
  "sensor.youtube_account_home_feed": st("2", { updated_at: new Date().toISOString(), items: [
    { kind: "video", id: "v1", title: "Vid", channel: "Chan", details: "1.5M views", percent: 42, duration: 511, thumbnail: "t1", url: "u" },
    { kind: "mix", id: "RDx", title: "Mix", channel: "A", percent: 0, thumbnail: "t2", url: "u", video_id: "x" } ] }),
  "sensor.youtube_account_watch_later": st("3", { items: [
    { id: "a", title: "A", channel: "C", percent: 100, duration: 60, url: "u" },
    { id: "b", title: "B", channel: "C", percent: 50, duration: 60, url: "u" },
    { id: "c", title: "C", channel: "C", percent: 92, duration: 60, url: "u" } ] }),
};
const hass = (pos, lu) => ({
  callService: async (...a) => { calls.push(bare(a)); },
  entities: { [P]: { platform: "youtube_on_tv" } },
  states: { ...base, [P]: st("playing", { media_content_id: "v1", media_title: "Vid", media_position: pos, media_duration: 511, media_position_updated_at: new Date().toISOString(), friendly_name: "YouTube on TV" }, lu) },
});

const card = document.createElement("youtube-feed-card");
Object.defineProperty(card, "clientWidth", { get: () => 900 });
card.setConfig({});
document.body.appendChild(card);
card.hass = hass(10, "1");
const r = card.shadowRoot;
const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
const fire2 = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
const settle = () => new Promise((res) => setTimeout(res, 10));

const img = r.querySelector(".thumb img");
assert.match(r.querySelector(".meta .muted").innerHTML, /Chan .* 1\.5M views/);
assert.equal(r.querySelectorAll(".watched").length, 1);
card.hass = hass(15, "2");
assert.equal(r.querySelector(".thumb img"), img, "player update rebuilt the list");
assert.equal([...r.querySelectorAll("button, a")].filter((e) => !e.title && !e.dataset.tip).length, 0, "button without hover text");

click(r.querySelector('.thumb[data-id="v1"]'));
assert.equal(r.querySelector(".thumb img"), img, "pick rebuilt the list");
click(r.querySelector('[data-act="save"]'));
// Saved: off home at once, before Watch Later is read again.
assert.equal(r.querySelector('.thumb[data-id="v1"]'), null, "saved video still on home");
await settle();
assert.deepEqual(calls.at(-1), ["youtube_account", "add_to_watch_later", { video: "v1" }]);
assert.equal(r.querySelector(".chip[data-filter=later]").textContent, "Watch Later 3");

click(r.querySelector('[data-filter="later"]'));
assert.equal(r.querySelectorAll(".item").length, 3);
click(r.querySelector('[data-act="clean"]'));
assert.match(r.querySelector(".clean").textContent, /Remove 2 videos watched 90%/);
click(r.querySelector('[data-act="clean-yes"]'));
await settle();
assert.deepEqual(calls.at(-1), ["youtube_account", "remove_from_watch_later", { videos: ["a", "c"] }]);
// Off the list at once, before Watch Later itself changes; still off once answered.
assert.deepEqual([...r.querySelectorAll(".item .thumb")].map((e) => e.dataset.id), ["b"], "removed videos still listed");
assert.equal(r.querySelector(".chip[data-filter=later]").textContent, "Watch Later 1");
{
  // Once the list leaves them out they are forgotten: saved again, they show again.
  const h = card._hass;
  const list = base["sensor.youtube_account_watch_later"].attributes.items;
  const key = "sensor.youtube_account_watch_later";
  card.hass = { ...h, states: { ...h.states, [key]: st("1", { items: list.filter((i) => i.id === "b") }, "gone") } };
  assert.equal(card._removed.size, 0, "removed videos never forgotten");
  card.hass = h;
  assert.equal(r.querySelectorAll(".item").length, 3, "a video saved again stays hidden");
}
// Watch Later next, in Now playing: only b is under 90%; after the playing video.
card._render();
assert.equal(r.querySelectorAll('[data-act="later-next"]').length, 1);
assert.equal(r.querySelector('.live-np [data-act="later-next"]').textContent, "Watch Later next (1)");
click(r.querySelector('.live-np [data-act="later-next"]'));
await settle();
assert.deepEqual(calls.slice(-2), [
  ["youtube_account", "follow_watch_later", { entity_id: P, follow: true }],
  ["youtube_account", "play", { entity_id: P, media: "b", enqueue: "next" }],
]);
// Already playing, or waiting in the queue: not sent again. Played before: sent.
assert.deepEqual(card._unfinished("b"), []);
assert.match(card._laterButton("b"), />Watch Later next</, "no switch with nothing to queue yet");
assert.equal(card._unfinished(null).length, 1);
// On: it reads so, and a tap stops it.
const h0 = card._hass;
const wl = base["sensor.youtube_account_watch_later"];
card.hass = { ...h0, states: { ...h0.states, "sensor.youtube_account_watch_later": st(wl.state, { ...wl.attributes, following: P }, "on") } };
assert.equal(r.querySelector('.live-np [data-act="later-next"]').textContent, "Watch Later: on");
click(r.querySelector('.live-np [data-act="later-next"]'));
await settle();
assert.deepEqual(calls.at(-1), ["youtube_account", "follow_watch_later", { entity_id: P, follow: false }]);
card.hass = h0;
const q0 = card._queue;
card._queue = { id: "q", items: [{ uid: "b", status: "needs_action" }] };
assert.deepEqual(card._unfinished("v1"), []);
card._queue = { id: "q", items: [{ uid: "b", status: "completed" }] };
assert.deepEqual(card._unfinished("v1"), ["b"]);
card._queue = q0;
// Nothing playing: it starts them.
const was = card._hass;
card._hass = { ...was, states: { ...was.states, [P]: st("idle", {}, "x") } };
card._queue = { id: "q", items: [{ uid: "b", status: "needs_action" }] }; // left over
assert.match(card._nowPlaying(), /data-act="later-next"[^]*Play Watch Later \(1\)/);
card._laterNext();
card._queue = q0;
assert.match(card._offHint({ entity: P, open: {} }), /Play Watch Later \(1\)/, "no one-tap start while YouTube is closed");
await settle();
assert.deepEqual(calls.at(-1), ["youtube_account", "play", { entity_id: P, media: "b", enqueue: "play" }]);
card._hass = was;
// Play on a Watch Later video queues the videos below it, as one list.
card._pick("b");
click(r.querySelector('[data-act="play"]'));
await settle();
assert.deepEqual(calls.at(-1), ["youtube_account", "play", { entity_id: P, media: "b,c", enqueue: "play" }]);
// The last video has nothing below it: a plain play.
card._pick("c");
click(r.querySelector('.thumb[data-id="c"]').closest(".item").querySelector('[data-act="play"]'));
await settle();
assert.deepEqual(calls.at(-1), ["youtube_account", "play", { entity_id: P, media: "c", enqueue: "play" }]);
// Watch Later rows drag; a drop to the top sends no after, else the one before.
assert.equal(r.querySelectorAll('.feed[data-drag-list="later"] > .item[data-drag-id] > .drag').length, 3, "Watch Later grips");
await card._drop("later", "c", "a", true);
assert.deepEqual(calls.at(-1), ["youtube_account", "move_in_watch_later", { video: "c" }]);
await card._drop("later", "a", "c", false);
assert.deepEqual(calls.at(-1), ["youtube_account", "move_in_watch_later", { video: "a", after: "c" }]);
const before = calls.length;
await card._drop("later", "b", "a", false);
assert.equal(calls.length, before, "a drop in place sent a move");
// Now playing: the player that plays is the target; a pick there wins for the visit.
const Q = "media_player.youtube_on_den";
const two = (aState, qState) => ({
  ...hass(10, "3"),
  entities: { [P]: { platform: "youtube_on_tv" }, [Q]: { platform: "youtube_on_tv" } },
  states: { ...hass(10, "3").states,
    [P]: st(aState, { media_content_id: "v1", media_title: "Vid", media_position: 10, media_duration: 511, media_position_updated_at: new Date().toISOString() }, "4"),
    [Q]: st(qState, { friendly_name: "YouTube on Den" }, "4") },
});
click(r.querySelector('[data-filter="all"]'));
card.hass = two("idle", "playing");
assert.equal(card._targetPlayer().entity, Q, "playing player is not the target");
assert.match(r.querySelector(".dev-pill").textContent, /Den/);
click(r.querySelector('[data-act="devices"]'));
assert.equal(r.querySelector("dialog.devices").open, true, "list not open");
assert.equal([...r.querySelectorAll("dialog button")].filter((e) => !e.title && !e.dataset.tip).length, 0, "list button without hover text");
click(r.querySelector(`dialog [data-act="target"][data-player="${P}"]`));
assert.equal(r.querySelector("dialog.devices").open, false, "a pick left the list open");
assert.equal(card._targetPlayer().entity, P, "pick in Now playing ignored");
card._pick("RDx");
click(r.querySelector('[data-act="play"]'));
await settle();
// Play goes through the account, which expands lists and calls play_media.
assert.deepEqual(calls.at(-1), ["youtube_account", "play", { entity_id: P, media: "RDx", enqueue: "play" }]);
// The last watched sensor is found on the TV side.
card._hass = { ...two("idle", "idle"), entities: { [P]: { platform: "youtube_on_tv" },
  "sensor.youtube_on_tv_last_watched": { platform: "youtube_on_tv", translation_key: "last_session" } } };
assert.equal(card._sessionId(), "sensor.youtube_on_tv_last_watched");
card._hass = two("idle", "idle");
assert.equal(card._sessionId(), "sensor.youtube_account_last_watched");

// The clock: a 2x player reporting speed 1 is measured once, then runs without jumps.
const t0 = Date.parse("2026-10-02T12:00:00Z");
const rep = (pos, dt) => ({ ...hass(0, "5"), states: { ...hass(0, "5").states,
  [P]: st("playing", { media_content_id: "v1", media_position: pos, media_duration: 511, media_position_updated_at: new Date(t0 + dt * 1000).toISOString() }, String(dt)) } });
card._np = {};
card._hass = rep(100, 0); const a0 = card._anchor(P);
card._hass = rep(120, 10); const a1 = card._anchor(P);
assert.equal(a1.rate, 2, "2x not measured");
card._hass = rep(140, 20); const a2 = card._anchor(P);
assert.equal(a2.at, a1.at, "a report that agrees moved the clock");
assert.equal(Math.round(card._posAt(a2, t0 + 25000)), 150);
card._hass = rep(400, 30); const a3 = card._anchor(P);
assert.equal(a3.pos, 400, "a seek did not move the clock");
// Settings: the gear opens an editor in the card; Save runs the account's options flow.
const api = [];
const admin = { ...hass(10, "6"), user: { is_admin: true },
  callWS: async (msg) => (msg.domain === "youtube_account" ? [{ entry_id: "acct", supports_options: true }] : []),
  callApi: async (m, path, body) => { api.push([m, path, body]); return path.endsWith("/flow") ? { flow_id: "f1", type: "form" } : { type: "create_entry" }; } };
admin.states["sensor.youtube_account_home_feed"] = st("2", { ...base["sensor.youtube_account_home_feed"].attributes, min_refresh_minutes: 15 }, "6");
card.hass = admin;
click(r.querySelector('[data-act="settings"]'));
const box = r.querySelector(".settings input");
assert.equal(box.value, "15");
box.value = "abc";
click(r.querySelector('[data-act="settings-save"]'));
assert.ok(r.querySelector(".settings .warn"), "bad value accepted");
r.querySelector(".settings input").value = "120";
click(r.querySelector('[data-act="settings-save"]'));
await settle();
assert.deepEqual(api, [["POST", "config/config_entries/options/flow", { handler: "acct" }],
  ["POST", "config/config_entries/options/flow/f1", { min_refresh_minutes: 120 }]]);
assert.equal(r.querySelector(".settings"), null, "panel stayed open after save");
// The sensor still says 15 (HA has not redrawn it): the card shows the saved 120.
assert.match(r.querySelector(".head .sub").textContent, /120 min/);
click(r.querySelector('[data-act="settings"]'));
assert.equal(r.querySelector(".settings input").value, "120", "box shows the old value after a save");
click(r.querySelector('[data-act="settings-cancel"]'));

// Queue, hide on add, More videos: a fresh card with a queue list and a failing call.
const Qd = "todo.youtube_on_tv_queue";
const subs = [];
let fail = false;
const qcalls = [];
const ws = [];
const qhass = (lu = "7") => ({
  callWS: async (m) => { ws.push(m); },
  callService: async (...a) => { qcalls.push(bare(a)); if (fail) throw new Error("TV is off"); },
  connection: { subscribeMessage: async (cb, msg) => { subs.push({ cb, msg }); return () => { subs.find((x) => x.cb === cb).off = true; }; } },
  entities: { [P]: { platform: "youtube_on_tv", device_id: "d1" }, [Qd]: { platform: "youtube_on_tv", device_id: "d1" } },
  states: {
    "sensor.youtube_account_home_feed": st("3", { updated_at: new Date().toISOString(), more: true, items: [
      { kind: "video", id: "v1", title: "One", url: "u" },
      { kind: "video", id: "v2", title: "Two", url: "u" },
      { kind: "video", id: "a", title: "In Watch Later", url: "u" } ] }, lu),
    "sensor.youtube_account_watch_later": st("1", { items: [{ id: "a", title: "A", percent: 0, url: "u" }] }, lu),
    [P]: st("playing", { media_content_id: "v9", media_title: "Nine", media_position: 1, media_duration: 60, media_position_updated_at: new Date().toISOString() }, lu),
    [Qd]: st("2", {}, lu),
  },
});
const c2 = document.createElement("youtube-feed-card");
Object.defineProperty(c2, "clientWidth", { get: () => 900 });
c2.setConfig({});
document.body.appendChild(c2);
c2.hass = qhass();
const r2 = c2.shadowRoot;
const ids = () => [...r2.querySelectorAll(".feed .thumb")].map((t) => t.dataset.id);
assert.deepEqual(ids(), ["v1", "v2"], "a Watch Later video shows on home");
await settle();
assert.deepEqual(subs[0]?.msg, { type: "todo/item/subscribe", entity_id: Qd }, "queue list not followed");
subs[0].cb({ items: [
  { uid: "v8", summary: "Eight", description: "Chan", status: "completed" },
  { uid: "v9", summary: "Nine", description: "Now playing - Chan", status: "needs_action" },
  { uid: "v2", summary: "Two", description: "Chan2", status: "needs_action" } ] });
assert.deepEqual(ids(), ["v1"], "a queued video shows on home");
assert.match(r2.querySelector(".live-queue").textContent, /Queue on .* 1 up next/);
assert.equal(r2.querySelectorAll(".q-row").length, 2, "played video shown in the queue");
assert.equal(r2.querySelectorAll(".q-row [data-act=unqueue]").length, 1, "Remove on the playing video");
click(r2.querySelector(".q-row [data-act=unqueue]"));
await settle();
assert.deepEqual(qcalls.at(-1), ["todo", "remove_item", { entity_id: Qd, item: "v2" }]);
// Add to queue that fails: the tile leaves at once and comes back.
fail = true;
c2._pick("v1");
click(r2.querySelector('[data-act="add"]'));
assert.deepEqual(ids(), [], "queued tile still on home");
await settle();
assert.deepEqual(ids(), ["v1"], "tile not back after a failed add");
fail = false;
c2._pick("v1");
click(r2.querySelector('[data-act="add"]'));
await settle();
assert.deepEqual(qcalls.at(-1), ["youtube_account", "play", { entity_id: P, media: "v1", enqueue: "add" }]);
assert.deepEqual(ids(), [], "queued tile back on home");
click(r2.querySelector('[data-act="more"]'));
await settle();
assert.deepEqual(qcalls.at(-1), ["youtube_account", "load_more", {}]);
c2.hass = { ...qhass("8"), states: { ...qhass("8").states, "sensor.youtube_account_home_feed": st("3", { updated_at: new Date().toISOString(), more: false, items: [] }, "8") } };
assert.equal(r2.querySelector('[data-act="more"]'), null, "More shown at the end of the feed");
// Queue rows drag (not the playing one); never before the playing video.
subs[0].cb({ items: [
  { uid: "v8", summary: "Eight", description: "Chan", status: "completed" },
  { uid: "v9", summary: "Nine", description: "Now playing - Chan", status: "needs_action" },
  { uid: "v2", summary: "Two", description: "Chan2", status: "needs_action" },
  { uid: "v3", summary: "Three", description: "Chan3", status: "needs_action" } ] });
assert.equal(r2.querySelectorAll('.queue[data-drag-list="queue"] > .q-row[data-drag-id] .drag').length, 2, "queue grips");
await c2._drop("queue", "v3", "v2", true);
assert.deepEqual(ws.at(-1), { type: "todo/item/move", entity_id: Qd, uid: "v3", previous_uid: "v9" });
assert.deepEqual([...r2.querySelectorAll(".q-row")].map((e) => e.dataset.dragId), ["v9", "v3", "v2"], "new order not shown");
await c2._drop("queue", "v2", "v9", true);
assert.deepEqual(ws.at(-1), { type: "todo/item/move", entity_id: Qd, uid: "v2", previous_uid: "v9" });
c2.remove();
await settle();
assert.ok(subs[0].off, "queue subscription left open");
// YouTube closed on a player with an open action: open it, wait, then play.
const oc = [];
let tvState = "off";
const ohass = () => ({
  callService: async (...a) => { oc.push(bare(a)); },
  entities: { [P]: { platform: "youtube_on_tv" } },
  states: { ...base, [P]: st(tvState, { friendly_name: "YouTube on TV" }, tvState) },
});
const c3 = document.createElement("youtube-feed-card");
Object.defineProperty(c3, "clientWidth", { get: () => 900 });
c3.setConfig({ player_options: { [P]: { name: "Apple TV", open: { action: "script.apple_tv_launch_app", data: { source: "YouTube" } } } } });
document.body.appendChild(c3);
c3.hass = ohass();
c3._pick("v1");
click(c3.shadowRoot.querySelector('[data-act="play"]'));
await settle();
assert.deepEqual(oc.at(-1), ["script", "apple_tv_launch_app", { source: "YouTube" }], "YouTube not opened first");
assert.equal(oc.filter((c) => c[1] === "play").length, 0, "played before YouTube opened");
tvState = "idle";
c3.hass = ohass();
await new Promise((res) => setTimeout(res, 3000));
assert.deepEqual(oc.at(-1), ["youtube_account", "play", { entity_id: P, media: "v1", enqueue: "play" }]);
// Idle (screensaver or background) also opens YouTube first.
oc.length = 0;
c3._pick("v1");
click(c3.shadowRoot.querySelector('[data-act="play"]'));
await settle();
assert.deepEqual(oc[0], ["script", "apple_tv_launch_app", { source: "YouTube" }], "idle player not opened first");
// A change of mind while YouTube opens: Play stays usable, the newest pick
// is the only one sent, and YouTube is opened once.
c3._pick("v1");
const s3 = c3.shadowRoot;
assert.equal(s3.querySelector('[data-act="play"]').disabled, false, "Play greyed out while YouTube opens");
assert.equal(s3.querySelector('[data-act="add"]').disabled, true, "Queue usable while YouTube opens");
assert.equal(s3.querySelector('[data-act="save"]').disabled, false, "Save greyed out while YouTube opens");
c3._pick("RDx");
click(s3.querySelector('[data-act="play"]'));
await new Promise((res) => setTimeout(res, 2500));
assert.deepEqual(oc, [
  ["script", "apple_tv_launch_app", { source: "YouTube" }],
  ["youtube_account", "play", { entity_id: P, media: "RDx", enqueue: "play" }],
], "the newest pick alone was not sent");
assert.equal(c3._busy.size, 0, "player never freed");
// Play Watch Later picks its videos once YouTube is open: one saved meanwhile is in.
oc.length = 0;
c3._laterNext();
await settle();
const h3 = c3._hass;
c3.hass = { ...h3, states: { ...h3.states, "sensor.youtube_account_watch_later": st("4", { items: [...base["sensor.youtube_account_watch_later"].attributes.items, { id: "d", title: "D", percent: 0, duration: 60, url: "u" }] }, "d") } };
await new Promise((res) => setTimeout(res, 2500));
assert.deepEqual(oc.at(-1), ["youtube_account", "play", { entity_id: P, media: "b,d", enqueue: "play" }]);
c3.hass = h3;
// The same for a Watch Later list.
oc.length = 0;
c3._playLater("b");
await settle();
assert.equal(c3._busy.has("player"), true, "list play not held while YouTube opens");
await new Promise((res) => setTimeout(res, 2500));
assert.deepEqual(oc.at(-1), ["youtube_account", "play", { entity_id: P, media: "b,c", enqueue: "play" }]);
assert.equal(c3._busy.size, 0, "list play never freed");
// A card edit during a play keeps its hold, so the end of the play frees it.
const cfg3 = c3._config;
oc.length = 0;
c3._playMedia("v1", "play", "Playing");
await settle();
c3.setConfig(cfg3);
assert.equal(c3._busy.get("player"), 1, "hold lost by a card edit");
await new Promise((res) => setTimeout(res, 2500));
assert.equal(c3._busy.size, 0, "hold count wrong after a card edit");
// Two TVs: going back to the first while both open does not open it again.
const opened = [];
const realOpen = c3._openAndWait;
let letGo;
const gate = new Promise((res) => { letGo = res; });
c3._openAndWait = async (t) => { opened.push(t.entity); await gate; return false; };
const waits = ["a", "b", "a"].map((entity) => c3._send({ entity }, true, () => assert.fail("sent after a failed open")));
await settle();
assert.deepEqual(opened, ["a", "b"]);
letGo();
await Promise.all(waits);
assert.equal(c3._opening.size, 0, "open never cleared");
assert.equal(c3._busy.size, 0, "failed open not freed");
c3._openAndWait = realOpen;
c3.remove();

// Busy scopes: a slow TV call (the wake) greys out only the player buttons;
// Save to Watch Later and Mark watched go to the account and stay usable.
const hold = {};
const bhass = { ...hass(10, "9"), callService: (d) => new Promise((res) => { hold[d] = res; }) };
const c4 = document.createElement("youtube-feed-card");
Object.defineProperty(c4, "clientWidth", { get: () => 900 });
c4.setConfig({});
document.body.appendChild(c4);
c4.hass = bhass;
const r4 = c4.shadowRoot;
const dis = (act) => r4.querySelector(`[data-act="${act}"]`).disabled;
c4._pick("v1");
c4._call("script", "apple_tv_launch_app", { source: "YouTube" });
assert.equal(dis("add"), true, "Queue usable while the TV wakes");
assert.equal(dis("save"), false, "Save to Watch Later greyed out by a TV call");
assert.equal(dis("watched"), false, "Mark watched greyed out by a TV call");
c4._render();
c4._pick("v1");
assert.equal(dis("save"), false, "Save greyed out after a redraw");
assert.equal(dis("add"), true, "Queue usable after a redraw");
c4._call("youtube_account", "refresh_feed", {});
assert.equal(dis("refresh"), true, "Refresh usable during its own call");
assert.equal(dis("save"), false, "Save greyed out by an account call");
hold.script();
await settle();
assert.equal(dis("add"), false, "Queue still greyed out after the TV call ended");
assert.equal(dis("refresh"), true, "account call cleared by the TV call");
hold.youtube_account();
await settle();
assert.equal(dis("refresh"), false);
// youtube_account.play is a TV call too: it waits up to 45 s for YouTube.
click(r4.querySelector('[data-act="play"]'));
await settle();
c4._pick("v1");
assert.equal(dis("add"), true, "Queue usable while a play runs");
assert.equal(dis("save"), false, "Save to Watch Later greyed out by a play");
// Watch Later drag goes to the account: a play must not block it; a queue drag waits.
const dragged = (kind) => {
  const list = document.createElement("div");
  list.dataset.dragList = kind;
  list.innerHTML = '<div data-drag-id="a"><i data-drag></i></div>';
  let began = false;
  c4._dragStart({ target: list.querySelector("[data-drag]"), preventDefault: () => { began = true; } });
  window.dispatchEvent(new w.Event("pointerup"));
  return began;
};
assert.equal(dragged("later"), true, "Watch Later drag blocked by a play");
assert.equal(dragged("queue"), false, "queue drag usable while a play runs");
const P2 = "media_player.youtube_on_macbook";
c4.hass = { ...bhass, entities: { ...bhass.entities, [P2]: { platform: "youtube_on_tv" } }, states: { ...bhass.states,
  [P2]: st("idle", { friendly_name: "YouTube on MacBook" }, "9"),
  "sensor.youtube_account_last_watched": st("Vid", { video_id: "v1", playing: false, position: 5, duration: 10 }, "9") } };
c4._render();
c4._pick("v1");
click(r4.querySelector('[data-act="devices"]'));
assert.equal(dis("move"), true, "Move usable while a play runs");
assert.equal(dis("resume"), true, "Resume usable while a play runs");
assert.match(c4._offHint({ entity: P, open: {} }), /data-act="open"[^>]*data-busy="player"/, "Open is not marked to wait for a play");
// Two holds: the first to end does not free the buttons.
const other = c4._hold("player", async () => {});
await other;
assert.equal(dis("add"), true, "a call that ended freed another call's hold");
hold.youtube_account();
await settle();
assert.equal(dis("add"), false, "Queue still greyed out after the play ended");
c4.remove();

// Save and Watched change only their own tile: the others keep their elements
// (no flash), and a second one goes out while the first still runs.
const sent = [];
const vids = (ids) => st(String(ids.length), { updated_at: "2026-10-02T12:00:00Z", items: ids.map((id) => (
  { kind: "video", id, title: id, percent: 0, duration: 60, thumbnail: `t-${id}`, url: "u" })) }, ids.join());
const fhass = (ids, later) => ({ ...hass(10, "f"),
  callService: (d, s, data) => new Promise((res, rej) => { sent.push({ s, data, res, rej }); }),
  states: { ...hass(10, "f").states, "sensor.youtube_account_home_feed": vids(ids),
    "sensor.youtube_account_watch_later": st(String(later.length), { items: later.map((id) => ({ id, title: id, percent: 0, duration: 60, url: "u" })) }, `l${later}`) } });
const c5 = document.createElement("youtube-feed-card");
Object.defineProperty(c5, "clientWidth", { get: () => 900 });
c5.setConfig({ max_age: 900 });
document.body.appendChild(c5);
c5.hass = fhass(["p", "q", "s", "t"], []);
const r5 = c5.shadowRoot;
const tiles = () => new Map([...r5.querySelectorAll(".feed > .item")].map((e) => [e.querySelector(".thumb").dataset.id, e]));
const kept = tiles();
const frame5 = r5.querySelector("ha-card");
const same5 = (why) => {
  assert.equal(r5.querySelector("ha-card"), frame5, `${why}: the card was rebuilt`);
  for (const [id, el] of tiles()) assert.equal(el, kept.get(id), `${why}: tile ${id} was rebuilt`);
};
sent.length = 0;
c5._pick("p");
click(r5.querySelector('[data-act="watched"]'));
assert.deepEqual([...tiles().keys()], ["q", "s", "t"], "watched video still on home");
c5._pick("s");
assert.equal(r5.querySelector('[data-act="save"]').disabled, false, "Save locked while Watched runs");
click(r5.querySelector('[data-act="save"]'));
assert.deepEqual([...tiles().keys()], ["q", "t"]);
assert.deepEqual(sent.map((c) => c.s), ["mark_watched", "add_to_watch_later"], "the second action waited");
same5("click");
c5._pick("t");
sent[0].res();
await settle();
c5.hass = fhass(["q", "s", "t"], []);
c5.hass = fhass(["q", "s", "t"], ["s"]);
sent[1].res();
await settle();
assert.deepEqual([...tiles().keys()], ["q", "t"]);
same5("answer");
assert.ok(tiles().get("t").querySelector(".ov"), "open actions closed by an answer");
// A failed Watched puts its tile back in its place.
click(r5.querySelector('[data-act="watched"]'));
sent.at(-1).rej(new Error("no"));
await settle();
assert.deepEqual([...tiles().keys()], ["q", "t"], "tile not back after a failed Watched");
// A new order and a changed title: the tiles move, and the picture stays.
const pic = tiles().get("t").querySelector("img");
const moved = fhass(["t", "q", "z"], ["s"]);
moved.states["sensor.youtube_account_home_feed"].attributes.items[0].title = "T2";
c5.hass = moved;
assert.deepEqual([...tiles().keys()], ["t", "q", "z"]);
assert.equal(tiles().get("q"), kept.get("q"));
assert.equal(tiles().get("t").querySelector("img"), pic, "picture reloaded by a new title");
assert.equal(tiles().get("t").querySelector(".name").textContent, "T2");
// With a mouse: the tile that slides under a still pointer does not open, and the
// second half of a double-click sends nothing.
c5._hover = () => true;
c5._pick("t");
const at = (type, el, x, detail = 1) => el.dispatchEvent(new w.MouseEvent(type, { bubbles: true, clientX: x, clientY: 50, detail }));
at("click", r5.querySelector('[data-act="watched"]'), 50);
let n5 = sent.length;
at("mouseover", tiles().get("q"), 51);
assert.equal(c5._picked, null, "the next tile opened under a still pointer");
at("mousemove", tiles().get("q"), 80);
assert.equal(c5._picked, "q", "hover dead after a tile left");
at("click", r5.querySelector('[data-act="watched"]'), 80, 2);
assert.equal(sent.length, n5, "a double-click acted on the next video");
// An error is not covered by the next call's answer.
sent.at(-1).rej(new Error("no luck"));
await settle();
c5._showToast("Saved to Watch Later");
assert.equal(r5.querySelector(".toast").textContent, "no luck");
// Undo: the message offers it, Home Assistant stops the change, the tile is back.
const act5 = (label) => click([...r5.querySelectorAll(".toast button")].find((b) => b.textContent === label));
const feed5 = fhass(["p", "q", "s"], []);
const items5 = feed5.states["sensor.youtube_account_home_feed"].attributes.items;
Object.assign(items5[0], { channel: "X", dismiss: true, dismiss_channel: true });
items5[1].channel = "X";
c5._toast = null;
c5._hover = () => false;
c5.hass = feed5;
c5._gone.clear();
c5._render();
sent.length = 0;
c5._pick("s");
assert.equal(r5.querySelector('[data-act="dismiss"]'), null, "offered without YouTube's token");
click(r5.querySelector('[data-act="watched"]'));
assert.deepEqual([...tiles().keys()], ["p", "q"]);
c5._showToast("Playing on TV");
act5("Undo"); // still there: a plain message does not cover it
assert.deepEqual(sent.map((c) => [c.s, c.data.undo_id]), [["mark_watched", sent[0].data.undo_id], ["undo", sent[0].data.undo_id]]);
sent[0].res(); // the change ends unmade, before the undo is answered
await settle();
sent[1].res();
await settle();
assert.deepEqual([...tiles().keys()], ["p", "q", "s"], "an undone video stayed away");
// Too late: the change was made, so the tile stays away.
c5._pick("s");
click(r5.querySelector('[data-act="watched"]'));
act5("Undo");
sent[2].res();
sent[3].rej({ error: { message: "Too late to undo." } });
await settle();
assert.deepEqual([...tiles().keys()], ["p", "q"]);
assert.equal(r5.querySelector(".toast span").textContent, "Too late to undo.", "the text inside an answer was not read");
// Not interested, then the whole channel in its place.
c5._toast = null;
sent.length = 0;
c5._pick("p");
click(r5.querySelector('[data-act="dismiss"]'));
assert.deepEqual([...tiles().keys()], ["q"]);
act5("Not this channel");
sent[0].res();
sent[1].res();
await settle();
assert.deepEqual(sent.map((c) => [c.s, c.data.video, c.data.channel]), [["not_interested", "p", undefined], ["undo", undefined, undefined], ["not_interested", "p", true]]);
assert.deepEqual([...tiles().keys()], ["empty"].slice(1), "a video of the channel stayed");
// The card opens again: a new visit, but a change still under way stays off.
c5._gone.add("s");
c5._choice = P;
c5.remove();
document.body.appendChild(c5);
assert.deepEqual([[...tiles().keys()], c5._choice], [["s"], null]);
// Watched ones are off Home and counted; music stays, and an old list says so.
c5._leaving.clear();
c5._gone.clear();
c5._toast = null;
Object.assign(items5[0], { percent: 90 });
Object.assign(items5[1], { percent: 100, music: true });
Object.assign(feed5.states["sensor.youtube_account_home_feed"].attributes, { read_failed: true });
c5._render();
assert.deepEqual([...tiles().keys()], ["q", "s"]);
assert.match(r5.querySelector(".chips").textContent, /1 watched hidden/);
assert.match(r5.querySelector(".live-head .warn").textContent, /Could not read YouTube. This is the list from/);
// A Play over an open video can be taken back; one on a free player has nothing to.
sent.length = 0;
c5._pick("s");
click(r5.querySelector('[data-act="play"]'));
await settle();
assert.ok(sent[0].data.undo_id);
sent[0].res();
await settle();
act5("Undo");
assert.deepEqual([sent[1].s, sent[1].data], ["undo", { undo_id: sent[0].data.undo_id }]);
sent[1].res();
await settle();
c5.hass = { ...feed5, states: { ...feed5.states, [P]: st("idle", {}, "i") } };
c5._pick("s");
click(r5.querySelector('[data-act="play"]'));
await settle();
assert.equal(sent[2].data.undo_id, undefined);
c5.remove();
// A wall panel is a player like a TV, but has nothing to follow.
const K = "media_player.kitchen_portal_youtube";
const c6 = document.createElement("youtube-feed-card");
c6.setConfig({});
document.body.appendChild(c6);
const h6 = hass(10, "1");
c6.hass = {
  ...h6,
  entities: { ...h6.entities, [K]: { platform: "youtube_account" } },
  states: { ...h6.states, [P]: st("off", {}), [K]: st("playing", { media_content_id: "v1", media_title: "Vid", media_position: 5, media_duration: 511, speed: 2, friendly_name: "Kitchen" }) },
};
assert.deepEqual(c6._players().map((p) => p.entity), [K, P]);
c6._choice = c6._target = K;
assert.doesNotMatch(c6._nowPlaying(), /later-next/, "a panel offers to follow Watch Later");
assert.match(c6._deviceList(), /data-act="move"/);
assert.doesNotMatch(c6._overlay({ kind: "video", id: "v2", url: "u" }), /data-act="next"/);
calls.length = 0;
c6._hass = { ...c6._hass, states: { ...c6._hass.states, [K]: st("idle", {}) } };
c6._laterNext();
await settle();
assert.deepEqual(calls, [["youtube_account", "play", { entity_id: K, media: "b", enqueue: "play" }]]);
// Panels join the one that plays: a button per panel that is on, none for a TV.
const D = "media_player.df21t_youtube", B = "media_player.bedside_portal_youtube";
const vid = { media_content_id: "v1", media_title: "Vid", media_position: 5, media_duration: 511 };
const grouped = (members, bedside = "unavailable") => ({ ...h6,
  entities: { [P]: { platform: "youtube_on_tv" }, [K]: { platform: "youtube_account" }, [D]: { platform: "youtube_account" }, [B]: { platform: "youtube_account" } },
  states: { ...h6.states, [P]: st("idle", { friendly_name: "YouTube on TV" }), [B]: st(bedside, { friendly_name: "Bedside" }, bedside + members),
    [K]: st("playing", { ...vid, friendly_name: "Kitchen", group_members: members }, String(members)),
    [D]: st(members?.includes(D) ? "playing" : "idle", { ...(members?.includes(D) ? { ...vid, group_members: members } : {}), friendly_name: "DF21T" }, String(members)) } });
const root6 = c6.shadowRoot;
const dlg6 = root6.querySelector("dialog.devices");
const rows6 = () => [...dlg6.querySelectorAll(".dev")].map((e) => [e.querySelector(".dev-name").textContent, e.querySelector(".dev-note")?.textContent, ...[...e.querySelectorAll(".dev-act")].map((b) => b.textContent)]);
const act6 = (act, id) => click(dlg6.querySelector(`[data-act="${act}"][data-player="${id}"]`));
c6._choice = c6._target = K;
c6.hass = grouped(null);
assert.equal(root6.querySelector(".dev-pill span").textContent, "Kitchen");
click(root6.querySelector('[data-act="devices"]'));
// What plays, then what is ready; the offline one is folded, and a TV cannot sync.
assert.deepEqual(rows6(), [["Kitchen", "Vid"], ["DF21T", "Nothing playing", "Move here", "Sync"], ["TV", "Nothing playing", "Move here"]]);
assert.match(dlg6.querySelector(".dev-off").textContent, /1 offline/);
click(dlg6.querySelector(".dev-off"));
assert.deepEqual(rows6().at(-1), ["Bedside", undefined], "an offline screen can be used");
click(dlg6.querySelector(".dev-off"));
// A join holds only its own button, and the list stays open on this player.
calls.length = 0;
let joined;
c6.hass = { ...grouped(null, "idle"), callService: (...a) => { calls.push(bare(a)); return new Promise((res) => { joined = res; }); } };
act6("join", D);
assert.deepEqual(calls, [["media_player", "join", { entity_id: K, group_members: [D] }]]);
assert.deepEqual(rows6().find((x) => x[0] === "DF21T"), ["DF21T", "Joining, this can take 45 s", "Move here", "Joining"]);
assert.equal(dlg6.querySelector(`[data-act="join"][data-player="${B}"]`).disabled, false, "one join holds the others");
assert.equal(dlg6.open, true);
assert.equal(dlg6.querySelector('[data-act="move"]').disabled, true, "a move can end the group a join waits for");
joined();
await settle();
assert.equal(c6._joining.size, 0, "join never freed");
assert.equal(dlg6.querySelector('[data-act="move"]').disabled, false, "Move held after the join");
// The other way round: no join while a move runs.
{
  let end;
  const move = c6._hold("player", () => new Promise((res) => { end = res; }));
  assert.equal(dlg6.querySelector('[data-act="join"]').disabled, true, "Sync usable while a move runs");
  end();
  await move;
}
// A redraw keeps the focus, on the offline line too.
c6.hass = grouped(null);
dlg6.querySelector(".dev-off").focus();
click(dlg6.querySelector(".dev-off"));
assert.equal(root6.activeElement?.dataset.act, "devices-off", "focus lost by a redraw");
click(dlg6.querySelector(".dev-off"));
// A tap on the list's own edge keeps it open; one beside it closes it.
dlg6.getBoundingClientRect = () => ({ left: 100, right: 500, top: 100, bottom: 600 });
const tapAt = (x) => dlg6.dispatchEvent(new w.MouseEvent("click", { bubbles: true, clientX: x, clientY: 300 }));
tapAt(104);
assert.equal(dlg6.open, true, "a tap on the edge closed the list");
tapAt(50);
assert.equal(dlg6.open, false, "a tap beside the list left it open");
click(root6.querySelector('[data-act="devices"]'));
// Escape stays in the list: the pop-up around the card must not close too.
let leaked = 0;
document.addEventListener("keydown", () => { leaked += 1; }, { once: true });
dlg6.querySelector(".dev-pick").dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
assert.equal(leaked, 0, "Escape left the list");
assert.match(dlg6.querySelector(".toast").textContent, /DF21T plays in sync/, "no answer shown in the list");
// In a group: the leader is asked and the follower can leave, also seen from the follower.
c6.hass = grouped([K, D], "idle");
for (const seen of [K, D]) {
  c6._choice = c6._target = seen;
  c6._renderLive();
  assert.equal(root6.querySelector(".dev-pill span").textContent, "Kitchen + DF21T");
  assert.deepEqual(rows6(), [["Kitchen", "Vid"], ["DF21T", "In sync with Kitchen", "Synced"], ["Bedside", "Nothing playing", "Move here", "Sync"], ["TV", "Nothing playing", "Move here"]]);
  calls.length = 0;
  act6("join", B);
  await settle();
  act6("unjoin", D);
  await settle();
  assert.deepEqual(calls, [["media_player", "join", { entity_id: K, group_members: [B] }], ["media_player", "unjoin", { entity_id: D }]]);
}
// A member the card leaves out still has its row.
c6._config.exclude = [D];
c6._renderLive();
assert.ok(rows6().some((x) => x.includes("Synced")), "a left out member cannot be taken out of sync");
c6._config.exclude = [];
// A move closes the list.
c6._choice = c6._target = null;
c6.hass = grouped(null);
calls.length = 0;
act6("move", D);
await settle();
assert.deepEqual(calls, [["youtube_account", "move", { entity_id: K, target: D }]]);
assert.equal(dlg6.open, false, "a move left the list open");
// A group with no video open can still be ended.
const idle6 = grouped([K, D]);
c6.hass = { ...idle6, states: { ...idle6.states, [K]: st("idle", { friendly_name: "Kitchen", group_members: [K, D] }, "idle") } };
c6._choice = c6._target = K;
c6._renderLive();
click(root6.querySelector('[data-act="devices"]'));
assert.ok(rows6().some((x) => x.includes("Synced")), "no way to end an idle group");
// A TV that plays has nobody to join it.
c6._choice = c6._target = P;
const tv6 = grouped(null, "idle");
c6.hass = { ...tv6, states: { ...tv6.states, [P]: st("playing", vid, "tv") } };
assert.equal(dlg6.querySelector('[data-act="join"]'), null, "a TV offers Sync");
// Volume: one slider per player in use, each for its own player, in a group too.
{
  const vols = (kitchen, members = [K, D], title = "Vid") => {
    const h = grouped(members, "idle");
    return { ...h, callService: (...a) => { calls.push(bare(a)); return volAnswer(); }, states: { ...h.states,
      [K]: st("playing", { ...vid, media_title: title, friendly_name: "Kitchen", group_members: members }, title),
      "number.kitchen_portal_volume": st(String(kitchen), { min: 0, max: 100, step: 1 }),
      "number.df21t_volume": st("28.0", { min: 0, max: 100, step: 1 }),
      "number.bedside_portal_volume": st("67.0", {}),
      "media_player.bar": st("on", { volume_level: 0.48 }) } };
  };
  let volAnswer = async () => {};
  const slider = (id, where = dlg6) => where.querySelector(`.vol input[data-player="${id}"]`);
  const np = root6.querySelector(".live-np");
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const shown = (el) => [el.value, el.parentNode.querySelector(".vol-val").textContent];
  c6._choice = c6._target = K;
  c6.hass = vols("22.0");
  if (!dlg6.open) click(root6.querySelector('[data-act="devices"]'));
  assert.deepEqual([...dlg6.querySelectorAll(".vol input")].map((e) => e.dataset.player), [K, D], "a slider on a player not in use, or none on one that is");
  assert.deepEqual([...np.querySelectorAll(".vol")].map((e) => e.querySelector(".vol-name").textContent), ["Kitchen", "DF21T"]);
  assert.deepEqual(shown(slider(K)), ["22", "22"]);
  // A new level moves the slider in place.
  const kept = slider(K);
  c6.hass = vols("30.0");
  assert.equal(slider(K), kept, "a volume change redrew the row");
  assert.deepEqual(shown(kept), ["30", "30"]);
  // A follower's slider sets the follower, not the leader.
  calls.length = 0;
  slider(D).value = "40";
  fire(slider(D), "input");
  assert.equal(calls.length, 0, "sent before it was let go");
  // While dragging: no redraw under the finger, and no jump back.
  const dragged = slider(D);
  c6.hass = vols("30.0", [K, D], "Next video");
  assert.equal(slider(D), dragged, "a redraw dropped the drag");
  assert.equal(dragged.value, "40");
  fire(dragged, "change");
  await settle();
  assert.deepEqual(calls, [["number", "set_value", { entity_id: "number.df21t_volume", value: 40 }]]);
  assert.ok(rows6()[0].includes("Next video"), "the held redraw never came");
  assert.deepEqual([shown(slider(D)), shown(slider(D, np))], [["40", "40"], ["40", "40"]], "fell back to the old level before the report");
  // Let go with no change event (a touch that became a scroll): nothing sent, the real level back.
  calls.length = 0;
  const wait = (ms) => new Promise((res) => setTimeout(res, ms));
  fire(slider(K), "pointerdown");
  slider(K).value = "70";
  fire(slider(K), "input");
  window.dispatchEvent(new w.Event("pointercancel"));
  // Grabbed again at once: the first end does not end this drag.
  await wait(100);
  fire(slider(K), "pointerdown");
  await wait(300);
  assert.equal(c6._slide, slider(K), "the second drag lost its hold");
  window.dispatchEvent(new w.Event("pointerup"));
  await wait(350);
  assert.equal(c6._slide, null);
  assert.deepEqual([shown(slider(K)), calls], [["30", "30"], []], "a level that was never sent stayed");
  // A failed call goes back to what the player reports.
  volAnswer = async () => { throw new Error("no"); };
  slider(K).value = "90";
  fire(slider(K), "input");
  fire(slider(K), "change");
  await settle();
  assert.equal(slider(K).value, "30", "a failed volume stayed");
  // A TV: level read from one entity, set through a script. Its own slider has no name.
  volAnswer = async () => {};
  c6._config.player_options = { [P]: { volume: { entity: "media_player.bar", action: "script.bar_level", step: 2 } } };
  const tv = vols("30.0", null);
  c6._choice = c6._target = P;
  c6.hass = { ...tv, states: { ...tv.states, [P]: st("playing", vid, "tvvol") } };
  assert.equal(np.querySelectorAll(".vol").length, 1);
  assert.equal(np.querySelector(".vol-name"), null);
  assert.deepEqual(shown(slider(P, np)), ["48", "48"]);
  calls.length = 0;
  slider(P, np).value = "36";
  fire(slider(P, np), "input");
  fire(slider(P, np), "change");
  await settle();
  assert.deepEqual(calls, [["script", "bar_level", { level: 36 }]]);
  // No level to read: no slider.
  c6.hass = { ...tv, states: { ...tv.states, [P]: st("playing", vid, "tvvol"), "media_player.bar": st("unavailable", {}) } };
  assert.equal(slider(P, np), null, "a slider without a level");
}
// Playback buttons: each row its own player, Now playing the picked one.
{
  const flags = 2 + 16 + 32 + 4096;
  const now = new Date().toISOString();
  const at = (kitchen, tv = "paused", extra = {}, features = flags) => {
    const h = grouped(null, "idle");
    return { ...h, callService: async (...a) => { calls.push(bare(a)); }, states: { ...h.states,
      [K]: st(kitchen, { ...vid, friendly_name: "Kitchen", media_position_updated_at: now, supported_features: features }, kitchen),
      [P]: st(tv, { ...vid, media_title: "Other", friendly_name: "YouTube on TV", media_position_updated_at: now, supported_features: flags }, tv),
      "number.kitchen_portal_volume": st("22.0", { min: 0, max: 100, step: 1 }),
      "media_player.bar": st("on", { volume_level: 0.48, is_volume_muted: false, supported_features: 8 }), ...extra } };
  };
  const np = root6.querySelector(".live-np");
  const press = async (act, id, where = np) => { calls.length = 0; click(where.querySelector(`[data-act="${act}"][data-player="${id}"]`)); await settle(); return calls[0]; };
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  c6._config.player_options = { [P]: { name: "TV", volume: { entity: "media_player.bar", action: "script.bar_level", step: 2 }, more: [{ type: "tv-more" }] } };
  c6._choice = c6._target = K;
  c6.hass = at("playing");
  if (!dlg6.open) click(root6.querySelector('[data-act="devices"]'));
  assert.deepEqual(await press("playpause", K), ["media_player", "media_pause", { entity_id: K }]);
  // Another player's row: that one, not the picked one.
  assert.deepEqual(await press("playpause", P, dlg6), ["media_player", "media_play", { entity_id: P }]);
  assert.deepEqual(await press("stop", P, dlg6), ["media_player", "media_stop", { entity_id: P }]);
  assert.equal(c6._target, K, "a row's button picked the player");
  assert.equal(dlg6.querySelector(`[data-act="playpause"][data-player="${D}"]`), null, "buttons on a player with no video");
  assert.deepEqual(await press("skip", K), ["media_player", "media_next_track", { entity_id: K }]);
  assert.deepEqual(await press("previous", K), ["media_player", "media_previous_track", { entity_id: K }]);
  // Two taps add up, and it never goes below the start.
  const near = (call, want) => { assert.equal(call[1], "media_seek"); assert.ok(Math.abs(call[2].seek_position - want) <= 1, `seek to ${call[2].seek_position}, not ${want}`); };
  near(await press("forward", K), 35);
  near(await press("forward", K), 65);
  near(await press("back", K), 55);
  // The seek bar: sent when let go, and the clock does not pull it back.
  const seek = np.querySelector(".seek");
  calls.length = 0;
  fire(seek, "pointerdown");
  seek.value = "300";
  fire(seek, "input");
  c6._tickNp();
  assert.equal(seek.value, "300", "the clock moved the dragged bar");
  assert.match(np.querySelector(".np-time").textContent, /^5:00 /);
  fire(seek, "change");
  await settle();
  near(calls[0], 300);
  assert.equal(np.querySelector(".seek").value, "300");
  // Reports after a seek: one from before it is waited out, and the jump is no speed.
  {
    const E = P;
    const report = (pos, ago) => { c6._hass = { ...c6._hass, states: { ...c6._hass.states, [E]: st("playing", { ...vid, media_position: pos, media_position_updated_at: new Date(Date.now() - ago).toISOString() }, String(pos)) } }; return c6._anchor(E); };
    delete c6._np[E];
    report(110, 3500);
    c6._seekTo(E, 140);
    assert.ok(Math.abs(c6._posAt(report(113, 0)) - 140) < 1, "a report from before the seek undid it");
    const after = report(141, 0);
    assert.deepEqual([after.rate, Math.round(c6._posAt(after))], [1, 140], "the seek was read as a speed");
    await settle(); // a report of its own has a time of its own
    c6._np[E].sought -= 5000; // the wait is over
    report(300, 0); // a far report counts again
    assert.ok(Math.abs(c6._posAt(c6._np[E]) - 300) < 1);
    // A report from before the seek is not taken later either, and gives no speed.
    await settle();
    report(300, 0);
    c6._seekTo(E, 330);
    report(301, 0);
    c6._np[E].sought -= 5000; // the wait is over
    c6._np[E].at -= 5000;
    assert.ok(Math.abs(c6._posAt(c6._anchor(E)) - 335) < 1, "an old report was taken after the wait");
    await settle();
    assert.equal(report(336, 0).rate, 1, "a late report read as a speed");
    await settle();
    report(300, 0);
    // Two seeks that fail go back to where it plays, not to the first one's place.
    {
      const was = c6._hass.callService;
      c6._hass.callService = async () => { throw new Error("no"); };
      c6._seekTo(E, 330);
      c6._seekTo(E, 360);
      await settle();
      assert.ok(Math.abs(c6._posAt(c6._np[E]) - 300) < 1, "two failed seeks left the first one's place");
      c6._hass.callService = was;
    }
    // A seek that fails goes back.
    const ok = c6._hass.callService;
    c6._hass.callService = async () => { throw new Error("no"); };
    c6._seekTo(E, 30);
    await settle();
    assert.ok(Math.abs(c6._posAt(c6._np[E]) - 300) < 1, "a failed seek stayed");
    c6._hass.callService = ok;
  }
  // No seek on a player that cannot, or a video with no length.
  c6.hass = at("playing", "paused", {}, 16 + 32);
  c6._renderLive();
  assert.equal(np.querySelector(".seek") || np.querySelector('[data-act="back"]'), null, "seek on a player that cannot");
  // Mute: a panel goes to 0 and back, a TV with its own mute uses that.
  c6.hass = at("playing");
  assert.deepEqual(await press("mute", K), ["number", "set_value", { entity_id: "number.kitchen_portal_volume", value: 0 }]);
  assert.equal(np.querySelector(".mute").getAttribute("aria-pressed"), "true");
  c6.hass = at("playing", "paused", { "number.kitchen_portal_volume": st("0.0", { min: 0, max: 100, step: 1 }) });
  assert.deepEqual(await press("mute", K), ["number", "set_value", { entity_id: "number.kitchen_portal_volume", value: 22 }]);
  assert.deepEqual(await press("mute", P, dlg6), ["media_player", "volume_mute", { entity_id: "media_player.bar", is_volume_muted: true }]);
  // More controls: none for a panel without extra entities; for the TV its cards, only when open.
  const made = [];
  w.loadCardHelpers = async () => ({ createCardElement: (cfg) => { const el = document.createElement("div"); el.id = cfg.type; made.push(cfg.type); return el; } });
  const slot = root6.querySelector(".np-cards");
  const toggle = () => np.querySelector('[data-act="more-controls"]');
  assert.equal(toggle(), null, "More controls with nothing in it");
  c6._choice = c6._target = P;
  c6._renderLive();
  await settle();
  assert.deepEqual([slot.children.length, made], [0, []], "TV cards made while closed");
  click(toggle());
  await settle();
  assert.deepEqual([...slot.children].map((e) => e.id), ["tv-more"]);
  // A panel with the extra entities gets its own, and not the TV's.
  c6._choice = c6._target = K;
  c6.hass = at("playing", "paused", { "select.kitchen_portal_panel_youtube_speed": st("1x", { options: ["1x", "2x"] }), "switch.kitchen_portal_panel_youtube_loop": st("off", {}) });
  await settle();
  assert.equal(slot.children.length, 0, "the TV's cards under a panel");
  const pick = np.querySelector("select");
  assert.equal(pick.value, "1x");
  calls.length = 0;
  pick.value = "2x";
  fire(pick, "change");
  await settle();
  // A failed pick goes back; a focused button keeps the focus through a redraw.
  const good = c6._hass.callService;
  c6._hass.callService = async () => { throw new Error("no"); };
  pick.value = "2x";
  fire(pick, "change");
  await settle();
  assert.equal(pick.value, "1x", "a failed pick stayed");
  c6._hass.callService = good;
  np.querySelector('[data-act="playpause"]').focus();
  c6.hass = { ...c6._hass, states: { ...c6._hass.states, [K]: st("paused", { ...vid, media_title: "New", media_position_updated_at: now }, "p") } };
  assert.equal(root6.activeElement?.dataset.act, "playpause", "focus lost by a redraw of Now playing");
  click(np.querySelector('[data-act="switch"]'));
  await settle();
  assert.deepEqual(calls, [["select", "select_option", { entity_id: "select.kitchen_portal_panel_youtube_speed", option: "2x" }], ["switch", "toggle", { entity_id: "switch.kitchen_portal_panel_youtube_loop" }]]);
  click(toggle());
  assert.equal(np.querySelector("select"), null, "still open after a close");
}
// The tabs: YouTube Music from its own action, Music from Music Assistant.
{
  const M = "media_player.living_room_ma", N = "media_player.kitchen_ma", F = "media_player.floor_ma";
  const IMG = "ab".repeat(32);
  const asked = [];
  let libraryFails = false;
  let coverKey = "k";
  let upNext = "Next one";
  const ready = new Set();
  const connection = { addEventListener: (n, f) => ready.add(f), removeEventListener: (n, f) => ready.delete(f) };
  const answers = {
    music_feed: (d) => ({ items: [{ kind: "video", id: d.more ? "m2" : "m1", title: d.more ? "Hymn" : "Song", channel: "Band", percent: 0, duration: 200, thumbnail: "t", url: "u", music: true }], updated_at: new Date().toISOString(), more: !d.more }),
    get_library: (d) => {
      if (libraryFails) throw new Error("server is down");
      return { items: [{ media_type: d.media_type, uri: `library://${d.media_type}/1`, name: "Worship", version: "", image: `http://box:8095/imageproxy/${IMG}?size=0`, artists: [{ name: "Band" }] }] };
    },
    search: () => ({ tracks: [{ media_type: "track", uri: "apple://t", name: "Oceans", version: "Live", image: "https://is1-ssl.mzstatic.com/a/1000x1000bb.jpg", artists: [{ name: "UNITED" }], album: { name: "Zion" } }], artists: [{ media_type: "artist", uri: "apple://a", name: "UNITED <b>", image: "http://elsewhere/x.jpg" }], albums: [], playlists: [] }),
    get_queue: (d, t) => ({ [t.entity_id]: { next_item: { media_item: { name: upNext, artists: [{ name: "Band" }] } } } }),
  };
  const music = (state = {}, members = []) => {
    const h = grouped(null, "idle");
    const f = 2 + 8 + 16 + 32 + 4096 + 32768 + 262144;
    const song = { media_title: "Goodness", media_artist: "Bethel", media_duration: 300, media_position: 10, media_position_updated_at: new Date().toISOString(), entity_picture: "/api/pic", volume_level: 0.5, is_volume_muted: false, shuffle: false, repeat: "off", group_members: members };
    return { ...h,
      connection,
      services: { youtube_account: { music_feed: {} } },
      callService: async (...a) => { calls.push(bare(a)); },
      callWS: async (m) => {
        asked.push(m);
        if (m.type === "youtube_account/music") return { entry_id: "E", covers: `/api/youtube_account/cover/${coverKey}/` };
        return { response: answers[m.service](m.service_data, m.target) };
      },
      entities: { ...h.entities, [M]: { platform: "music_assistant" }, [N]: { platform: "music_assistant" }, [F]: { platform: "music_assistant" } },
      states: { ...h.states,
        "sensor.youtube_account_home_feed": st("3", { updated_at: new Date().toISOString(), items: [
          { kind: "video", id: "v1", title: "Talk", channel: "C", percent: 0, thumbnail: "t", url: "u" },
          { kind: "video", id: "s1", title: "Song on home", channel: "C", percent: 0, thumbnail: "t", url: "u", music: true },
          { kind: "mix", id: "RDs1", title: "Mix", percent: 0, thumbnail: "t", url: "u", video_id: "s1" }] }, "music"),
        [M]: st(state.m || "playing", { ...song, friendly_name: "Living Room (Music)", supported_features: f + 524288 }, `${state.m}${members}`),
        [N]: st("idle", { friendly_name: "Kitchen (Music)", volume_level: 0.3, supported_features: f + 524288, group_members: [] }),
        [F]: st("off", { friendly_name: "Floor (Music)", supported_features: f, mass_player_type: "group", group_members: [M, N] }) } };
  };
  const tab = (s) => click(root6.querySelector(`.tab[data-source="${s}"]`));
  const titles = () => [...root6.querySelectorAll(".feed .name")].map((e) => e.textContent);
  const np = root6.querySelector(".live-np");
  if (dlg6.open) c6._closeDevices();
  c6._config.player_options = {};
  c6._choice = c6._target = K;
  c6.hass = music();
  assert.deepEqual([...root6.querySelectorAll(".tab")].map((e) => e.textContent), ["YouTube", "YouTube Music", "Music"]);
  // Music and Mixes have left Home.
  assert.deepEqual(titles(), ["Talk"]);
  assert.deepEqual([...root6.querySelectorAll(".chip")].map((e) => e.dataset.filter), ["all", "playlist", "later"]);
  assert.equal(root6.querySelector(".dev-pill span").textContent, "Kitchen", "a music player took over the YouTube tab");
  assert.equal(asked.length, 0, "read for a tab that is not open");

  tab("ytmusic");
  await settle();
  assert.deepEqual(titles(), ["Song"]);
  assert.equal(root6.querySelector(".search-slot").hidden, true);
  click(root6.querySelector('[data-act="more"]'));
  await settle();
  assert.deepEqual(asked.map((m) => [m.service, m.service_data]), [["music_feed", { max_age: 900 }], ["music_feed", { more: true }]]);
  assert.equal(root6.querySelector(".dev-pill span").textContent, "Kitchen", "YouTube Music does not play on the YouTube players");

  asked.length = 0;
  tab("music");
  await settle();
  assert.deepEqual(asked.filter((m) => m.service === "get_library").map((m) => m.service_data), [{ config_entry_id: "E", media_type: "playlist", limit: 500, order_by: "name" }]);
  assert.deepEqual(titles(), ["Worship"]);
  assert.equal(root6.querySelector(".feed img").getAttribute("src"), `/api/youtube_account/cover/k/${IMG}`);
  // Its players, its panel: title, next song, volume, no video buttons.
  assert.equal(root6.querySelector(".dev-pill span").textContent, "Living Room");
  assert.match(np.textContent, /Goodness.*Bethel.*Next: Next one - Band/s);
  assert.equal(np.querySelector('[data-act="back"], [data-act="later-next"]'), null);
  assert.equal(np.querySelector(".vol input").value, "50");
  calls.length = 0;
  for (const act of ["shuffle", "repeat", "playpause"]) click(np.querySelector(`[data-act="${act}"]`));
  await settle();
  assert.deepEqual(calls, [["media_player", "shuffle_set", { entity_id: M, shuffle: true }], ["media_player", "repeat_set", { entity_id: M, repeat: "all" }], ["media_player", "media_pause", { entity_id: M }]]);
  // A playlist takes the queue's place.
  const act = async (name) => {
    calls.length = 0;
    if (!root6.querySelector(`[data-act="${name}"]`)) click(root6.querySelector(".thumb"));
    click(root6.querySelector(`[data-act="${name}"]`));
    await settle();
    return calls[0];
  };
  const playlist = { entity_id: M, media_id: "library://playlist/1", media_type: "playlist" };
  assert.deepEqual(await act("song-play"), ["music_assistant", "play_media", { ...playlist, enqueue: "replace" }]);
  upNext = "Worship song";
  assert.deepEqual(await act("song-next"), ["music_assistant", "play_media", { ...playlist, enqueue: "next" }]);
  assert.match(np.textContent, /Next: Worship song/, "the next song was not read again after a change of the queue");
  assert.deepEqual(await act("song-radio"), ["music_assistant", "play_media", { ...playlist, enqueue: "replace", radio_mode: true }]);

  // The list: everything that plays, then this tab's players; no sync or move across kinds.
  click(root6.querySelector('[data-act="devices"]'));
  assert.deepEqual(rows6(), [["Living Room", "Goodness - Bethel"], ["Kitchen", "Vid"], ["Floor", "Nothing playing", "Move here"], ["Kitchen", "Nothing playing", "Move here", "Sync"]]);
  calls.length = 0;
  act6("join", N);
  await settle();
  act6("move", N);
  await settle();
  assert.deepEqual(calls, [["media_player", "join", { entity_id: M, group_members: [N] }], ["music_assistant", "transfer_queue", { entity_id: N, source_player: M, auto_play: true }]]);
  // A player of the other kind opens its tab.
  click(root6.querySelector('[data-act="devices"]'));
  act6("target", K);
  assert.equal(c6._source, "youtube");
  assert.equal(root6.querySelector(".dev-pill span").textContent, "Kitchen");
  assert.deepEqual(titles(), ["Talk"]);
  tab("music");
  await settle();

  // Search: after a rest in the typing, and the field stays as it is.
  asked.length = 0;
  const box = root6.querySelector(".search-slot input");
  for (const text of ["oce", "oceans", "oceans "]) { box.value = text; fire2(box, "input"); }
  await new Promise((res) => setTimeout(res, 450));
  assert.deepEqual(asked.filter((m) => m.service === "search").map((m) => m.service_data.name), ["oceans"]);
  assert.equal(root6.querySelector(".search-slot input"), box, "typing lost its field");
  assert.deepEqual(titles(), ["Oceans (Live)", "UNITED <b>"]);
  assert.deepEqual([...root6.querySelectorAll(".feed img")].map((e) => e.getAttribute("src")), ["https://is1-ssl.mzstatic.com/a/300x300bb.jpg"]);
  assert.deepEqual(await act("song-play"), ["music_assistant", "play_media", { entity_id: M, media_id: "apple://t", media_type: "track", enqueue: "play" }]);
  click(root6.querySelector('[data-filter="artist"]'));
  assert.deepEqual(titles(), ["UNITED <b>"]);
  box.value = "";
  fire2(box, "input");
  await settle();
  // An error shows, and Refresh tries again.
  libraryFails = true;
  click(root6.querySelector('[data-act="refresh"]'));
  await settle();
  assert.match(root6.querySelector(".live-head .warn").textContent, /server is down/);
  libraryFails = false;
  click(root6.querySelector('[data-act="refresh"]'));
  await settle();
  assert.deepEqual(titles(), ["Worship"]);
  // A dashboard edit gives the card its config again: the tab stays, with a filter it has.
  c6.setConfig({ ...c6._config });
  c6.hass = music();
  await settle();
  assert.deepEqual([c6._source, c6._filter, titles()], ["music", "playlist", ["Worship"]]);
  // Home Assistant restarted under an open page: the covers get their new links.
  coverKey = "k2";
  assert.equal(ready.size, 1, "listens more than once");
  const cover = () => root6.querySelector(".feed img")?.getAttribute("src");
  const good = c6._hass.callWS;
  const reads = () => asked.filter((m) => m.service === "get_library").length;
  const before = reads();
  // Music Assistant is not back yet: the library stays, and it is asked again.
  c6._hass.callWS = async () => { throw new Error("not running"); };
  for (const f of ready) f();
  await settle();
  assert.deepEqual([titles(), cover()], [["Worship"], `/api/youtube_account/cover/k/${IMG}`], "a reconnect emptied the library");
  assert.ok(c6._coverTimer, "no second try");
  c6._hass.callWS = good;
  await c6._checkCovers();
  assert.deepEqual([cover(), reads()], [`/api/youtube_account/cover/k2/${IMG}`, before]);
  // The same while the pop-up was closed.
  c6.remove();
  assert.equal(ready.size, 0, "a closed card still listens");
  coverKey = "k3";
  document.body.appendChild(c6);
  await settle();
  assert.equal(cover(), `/api/youtube_account/cover/k3/${IMG}`);
  // The action comes later than the page: the tab is read when it appears.
  c6._wanted = "ytmusic";
  c6._songs = {};
  c6.hass = { ...music(), services: {} };
  assert.equal(c6._source, "youtube");
  c6.hass = music();
  await settle();
  assert.deepEqual([c6._source, titles()], ["ytmusic", ["Song"]]);
  tab("music");
  await settle();
  // Synced by hand: the group shows, one volume each.
  c6.hass = music({}, [M, N]);
  assert.equal(root6.querySelector(".dev-pill span").textContent, "Living Room + Kitchen");
  // On a kiosk the slider is the device's volume, not the player's share of it, and
  // the picture comes by the local link: the other one is http.
  const onKiosk = music();
  const kiosk = `number.${M.slice(13)}_volume`;
  onKiosk.states[M].attributes = { ...onKiosk.states[M].attributes, volume_level: 1, entity_picture: "http://box:8095/imageproxy/x", entity_picture_local: "/api/media_player_proxy/x" };
  onKiosk.states[M].last_updated = "kiosk";
  onKiosk.states[kiosk] = st("26.0", { min: 0, max: 100, step: 1 });
  c6.hass = onKiosk;
  const live = root6.querySelector(".live-np");
  assert.equal(live.querySelector(".np-art img")?.getAttribute("src"), "/api/media_player_proxy/x");
  assert.equal(live.querySelector(".vol input").value, "26");
  // It still mutes by the player's own mute, and shows it.
  onKiosk.states[M].attributes.is_volume_muted = true;
  c6.hass = { ...onKiosk, states: { ...onKiosk.states, [M]: { ...onKiosk.states[M], last_updated: "muted" } } };
  assert.equal(live.querySelector(".mute").getAttribute("aria-pressed"), "true");
  calls.length = 0;
  click(live.querySelector(".mute"));
  await settle();
  assert.deepEqual(calls, [["media_player", "volume_mute", { entity_id: M, is_volume_muted: false }]]);
  assert.equal(c6._kioskVolume(`${M}_2`), kiosk, "a player with a number behind its id lost its kiosk");
  tab("youtube");
  c6._config.player_options = {};
}
// Leaving the page closes the list: it lies above everything.
window.dispatchEvent(new w.Event("location-changed"));
assert.equal(dlg6.open, false, "the list stayed over the next page");
c6.remove();
console.log("card smoke: ok");
process.exit(0);
