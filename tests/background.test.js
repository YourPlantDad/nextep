import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createBrowser, createMal } from "./helpers/fakes.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MAIN = fileURLToPath(new URL("../src/background/main.js", import.meta.url));

const HOST = "example.tv";
const KEY = `${HOST}|my-show`;
const ADDRESS_RULE = { host: HOST, url: "/watch/{show}/ep-{episode}", episodeFrom: "url" };
const TITLE_RULE = {
  host: HOST,
  url: "/watch/{show}",
  title: "{show} Episode {episode}{anything}",
  episodeFrom: "title",
};
const CROSS_CHECK_RULE = {
  host: HOST,
  url: "/watch/{show}?ep={episode}",
  title: "{show} Episode {episode}{anything}",
  episodeFrom: "url",
};

const watchUrl = (n) => `https://${HOST}/watch/my-show/ep-${n}`;
// The real setTimeout, because some tests replace the global one with a fake clock.
const realSetTimeout = globalThis.setTimeout;
const settle = () => new Promise((r) => realSetTimeout(r, 15));

let loads = 0;

// Installs fresh fakes, then loads a fresh copy of main.js.
async function boot({ anime, sites = [ADDRESS_RULE], settings = {}, storage = {}, signedIn = true, tabs, windows } = {}) {
  const base = {
    settings: { openOnRecord: true, sites, ...settings },
    ...(signedIn
      ? { auth: { accessToken: "token", refreshToken: "refresh", expiresAt: Date.now() + 30 * 24 * 3600 * 1000, obtainedAt: Date.now() } }
      : {}),
    ...storage,
  };
  const fake = createBrowser({ storage: base, tabs, windows });
  const mal = createMal({
    anime: anime ?? [{ id: 1, title: "My Show", num_episodes: 12 }],
  });
  globalThis.browser = fake.browser;
  globalThis.fetch = mal.fetch;
  await import(pathToFileURL(MAIN).href + "?t=" + ++loads);

  const [onMessage] = fake.listeners.onMessage;
  const [updated] = fake.listeners.onUpdated;
  return {
    ...fake,
    mal,
    send: (message) => onMessage(message),
    tabEvent: async (tabId, changeInfo, tab) => {
      await updated.fn(tabId, changeInfo, tab);
      await settle();
    },
    lastBadge: (tabId) => fake.calls.badgeText.filter((c) => c.tabId === tabId).at(-1)?.text,
  };
}

const page = (url, title = "", extra = {}) => ({ id: 1, windowId: 1, active: true, url, title, ...extra });

test("loading registers one tab listener with a filter and one message listener", async () => {
  const env = await boot();
  assert.equal(env.listeners.onUpdated.length, 1);
  assert.equal(env.listeners.onMessage.length, 1);
  const { properties } = env.listeners.onUpdated[0].filter;
  for (const p of ["url", "title", "status"]) assert.ok(properties.includes(p), p);
});

test("an unknown message type returns an error and does not throw", async () => {
  const env = await boot();
  const res = await env.send({ type: "noSuchThing" });
  assert.equal(res.ok, false);
  assert.match(res.error, /Unknown message type: noSuchThing/);
  assert.equal((await env.send(undefined)).ok, false);
});

test("every message type sent by the popup and settings page has a handler", async () => {
  const types = new Set();
  for (const file of ["src/popup/popup.js", "src/options/options.js", "src/welcome/welcome.js"]) {
    const text = readFileSync(ROOT + file, "utf8");
    for (const m of text.matchAll(/send\(\s*\{\s*type:\s*"(\w+)"/g)) types.add(m[1]);
  }
  assert.ok(types.size >= 15, `found only ${types.size} message types`);
  const env = await boot();
  for (const type of types) {
    const res = await env.send({ type });
    assert.ok(!/Unknown message type/.test(res.error ?? ""), `no handler for ${type}`);
  }
});

test("address rule: episode 4 then episode 5 records one update of 4 and shows the check mark", async () => {
  const env = await boot();
  await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  assert.equal(env.mal.patches().length, 0);
  await env.tabEvent(1, { url: watchUrl(5) }, page(watchUrl(5)));
  const patches = env.mal.patches();
  assert.equal(patches.length, 1);
  assert.equal(patches[0].path, "/v2/anime/1/my_list_status");
  assert.equal(patches[0].form.num_watched_episodes, "4");
  assert.equal(env.lastBadge(1), "✓");
  assert.deepEqual(env.mal.model.get(1).list, { status: "watching", num_episodes_watched: 4 });
});

test("title rule: a bare address change records nothing, the title event records the step", async () => {
  const env = await boot({ sites: [TITLE_RULE] });
  const url = `https://${HOST}/watch/my-show`;
  await env.tabEvent(1, { title: "My Show Episode 4" }, page(url, "My Show Episode 4"));
  await env.tabEvent(1, { url }, page(url, "My Show Episode 4"));
  assert.equal(env.mal.patches().length, 0);
  assert.equal(env.data.lastSeen[KEY].episode, 4);

  await env.tabEvent(1, { title: "My Show Episode 5 - ExampleSite" }, page(url, "My Show Episode 5 - ExampleSite"));
  const patches = env.mal.patches();
  assert.equal(patches.length, 1);
  assert.equal(patches[0].form.num_watched_episodes, "4");
});

test("title rule: a stale title from another show is not counted for the new show", async () => {
  const env = await boot({
    sites: [TITLE_RULE],
    anime: [
      { id: 1, title: "Show A", num_episodes: 12 },
      { id: 2, title: "Show B", num_episodes: 12 },
    ],
  });
  const urlA = `https://${HOST}/watch/show-a`;
  const urlB = `https://${HOST}/watch/show-b`;
  const titleA = "Show A Episode 3 | ExampleSite";
  const titleB = "Show B Episode 4 | ExampleSite";
  await env.tabEvent(1, { title: titleA }, page(urlA, titleA));
  assert.equal(env.data.lastSeen[`${HOST}|show-a`].episode, 3);

  // The address changes first, while the tab title is still show A's.
  await env.tabEvent(1, { url: urlB }, page(urlB, titleA));
  assert.equal(env.data.lastSeen[`${HOST}|show-b`], undefined);

  await env.tabEvent(1, { title: titleB }, page(urlB, titleB));
  assert.equal(env.mal.patches().length, 0);
  for (const r of env.mal.requests) {
    assert.ok(!/num_watched_episodes=3/.test(r.body ?? ""), `stale episode sent: ${r.method} ${r.url}`);
  }
  assert.equal(env.data.lastSeen[`${HOST}|show-b`].episode, 4);
});

test("address number that is an internal ID is ignored in favour of the title number", async () => {
  const env = await boot({
    sites: [CROSS_CHECK_RULE],
    anime: [{ id: 1, title: "My Show", num_episodes: 13 }],
  });
  const at = (id) => `https://${HOST}/watch/my-show?ep=${id}`;
  const t1 = "My Show Episode 1";
  const t2 = "My Show Episode 2";
  await env.tabEvent(1, { url: at(149945) }, page(at(149945), ""));
  await env.tabEvent(1, { title: t1 }, page(at(149945), t1));
  await env.tabEvent(1, { url: at(149946) }, page(at(149946), t1));
  await env.tabEvent(1, { title: t2 }, page(at(149946), t2));

  const patches = env.mal.patches();
  assert.equal(patches.length, 1);
  assert.equal(patches[0].form.num_watched_episodes, "1");
  for (const r of env.mal.requests) {
    assert.ok(!`${r.url} ${r.body}`.includes("149945"), `request carries the id: ${r.method} ${r.url}`);
  }
});

test("on-hold anime: a step is not sent, state shows paused, resume sets watching", async () => {
  const env = await boot({
    anime: [{ id: 1, title: "My Show", num_episodes: 12, list: { status: "on_hold", num_episodes_watched: 2 } }],
  });
  await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  await env.tabEvent(1, { url: watchUrl(5) }, page(watchUrl(5)));
  assert.equal(env.mal.patches().length, 0);

  const state = await env.send({ type: "getState", url: watchUrl(5), title: "" });
  assert.equal(state.ok, true);
  assert.equal(state.mapping.paused, "on_hold");

  const res = await env.send({ type: "resume", key: KEY });
  assert.equal(res.ok, true);
  const patches = env.mal.patches();
  assert.equal(patches.length, 1);
  assert.equal(patches[0].form.status, "watching");
  assert.equal(patches[0].form.num_watched_episodes, "4");
});

test("teach flow with an episode 1 page and an episode 2 page stores a new-style rule", async () => {
  const env = await boot({ sites: [] });
  const one = { url: `https://${HOST}/watch/my-show/episode-1`, title: "My Show Episode 1" };
  const two = { url: `https://${HOST}/watch/my-show/episode-2`, title: "My Show Episode 2" };
  assert.equal((await env.send({ type: "teachStart", ...one })).ok, true);
  assert.equal(env.data.teach.host, HOST);

  const res = await env.send({ type: "teachFinish", ...two });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.episodeFrom, "url");
  assert.equal(res.rule.host, HOST);
  assert.equal(res.rule.url, "/watch/{show}/episode-{episode}");
  assert.deepEqual(env.data.settings.sites, [res.rule]);
  assert.equal(env.data.teach, undefined);
});

test("setStatus completed sends status and total; removeFromList deletes and state shows not listed", async () => {
  const env = await boot({
    anime: [{ id: 1, title: "My Show", num_episodes: 12, list: { status: "watching", num_episodes_watched: 3 } }],
    storage: {
      mappings: { [KEY]: { malId: 1, title: "My Show", numEpisodes: 12, confirmed: true, candidates: [] } },
    },
  });
  const done = await env.send({ type: "setStatus", key: KEY, status: "completed" });
  assert.equal(done.ok, true);
  const [patch] = env.mal.patches();
  assert.equal(patch.form.status, "completed");
  assert.equal(patch.form.num_watched_episodes, "12");

  const removed = await env.send({ type: "removeFromList", key: KEY });
  assert.equal(removed.ok, true);
  assert.equal(env.mal.requests.filter((r) => r.method === "DELETE").length, 1);
  const state = await env.send({ type: "getState", url: watchUrl(3), title: "" });
  assert.equal(state.anime.listStatus, null);
  assert.equal(state.mapping.listStatus, null);
});

test("a recorded step opens the popup for an active tab in a focused window", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ tabs: [tab], windows: [{ id: 1, focused: true }] });
  await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  await env.tabEvent(1, { url: watchUrl(5) }, tab);
  assert.equal(env.mal.patches().length, 1);
  assert.deepEqual(env.calls.openPopup, [{ windowId: 1 }]);
  assert.equal(env.data.justRecorded.count, 4);
});

test("a recorded step does not open the popup when the setting is off", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ settings: { openOnRecord: false }, tabs: [tab], windows: [{ id: 1, focused: true }] });
  await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  await env.tabEvent(1, { url: watchUrl(5) }, tab);
  assert.equal(env.mal.patches().length, 1);
  assert.equal(env.calls.openPopup.length, 0);
});

test("a recorded step does not open the popup for an unfocused window", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ tabs: [tab], windows: [{ id: 1, focused: false }] });
  await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  await env.tabEvent(1, { url: watchUrl(5) }, tab);
  assert.equal(env.mal.patches().length, 1);
  assert.equal(env.calls.openPopup.length, 0);
});

test("saveSettings with a broken template fails and leaves stored settings unchanged", async () => {
  const env = await boot();
  const before = structuredClone(env.data.settings);
  const res = await env.send({
    type: "saveSettings",
    settings: {
      openOnRecord: true,
      sites: [{ host: HOST, url: "/watch/{show}/ep-{bogus}", episodeFrom: "url" }],
    },
  });
  assert.equal(res.ok, false);
  assert.ok(typeof res.error === "string" && res.error.length > 0);
  assert.deepEqual(env.data.settings, before);
});

test("saveSettings with a broken second rule reports its index and stores nothing", async () => {
  const env = await boot();
  const before = structuredClone(env.data.settings);
  const sites = [
    { host: "example.tv", url: "/v/{show}/{episode}", episodeFrom: "url" },
    { host: "", url: "/v/{show}/{episode}", episodeFrom: "url" },
  ];
  const res = await env.send({ type: "saveSettings", settings: { sites } });
  assert.equal(res.ok, false);
  assert.equal(res.index, 1);
  assert.equal(res.error, "Fill in the website for this entry, or remove it.");
  assert.deepEqual(env.data.settings, before);
});

test("saveSettings with a valid template stores it", async () => {
  const env = await boot();
  const sites = [{ host: "Example.TV", url: "/v/{show}/{episode}", episodeFrom: "url" }];
  const res = await env.send({ type: "saveSettings", settings: { openOnRecord: false, sites } });
  assert.deepEqual(res, { ok: true });
  assert.equal(env.data.settings.sites[0].host, "example.tv");
  assert.equal(env.data.settings.openOnRecord, false);
});

const CONFIRMED = { malId: 1, title: "My Show", numEpisodes: 12, confirmed: true, candidates: [] };
const seedMapping = (extra = {}) => ({ mappings: { [KEY]: { ...CONFIRMED, ...extra } } });
const listed = (n, status = "watching") => ({
  id: 1,
  title: "My Show",
  num_episodes: 12,
  list: { status, num_episodes_watched: n },
});
const stepTo5 = async (env, tab) => {
  await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  await env.tabEvent(1, { url: watchUrl(5) }, tab);
};

test("a failed update keeps the step, so the next event for the page records it", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ tabs: [tab], settings: { openOnRecord: false } });
  await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  // A 400 isn't a refusal, so nothing waits and the next event tries again.
  env.mal.failNext("PATCH", /my_list_status$/, 400);
  const log = console.error;
  console.error = () => {};
  try {
    await env.tabEvent(1, { url: watchUrl(5) }, tab);
  } finally {
    console.error = log;
  }
  assert.equal(env.mal.model.get(1).list, undefined);
  assert.equal(env.data.lastSeen[KEY].episode, 4);

  await env.tabEvent(1, { status: "complete" }, tab);
  assert.deepEqual(env.mal.model.get(1).list, { status: "watching", num_episodes_watched: 4 });
  assert.equal(env.data.lastSeen[KEY].episode, 5);
});

test("a failed first visit leaves no last-seen entry behind", async (t) => {
  const env = await boot();
  // The 500 starts a wait and a rescan timer, which the fake clock keeps from running for real.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  env.mal.failNext("GET", /\/v2\/anime$/, 500);
  const log = console.error;
  console.error = () => {};
  try {
    await env.tabEvent(1, { url: watchUrl(4) }, page(watchUrl(4)));
  } finally {
    console.error = log;
  }
  assert.equal(env.data.lastSeen?.[KEY], undefined);
});

test("getState refreshes the badge of the active tab", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ tabs: [tab], anime: [listed(2, "on_hold")], storage: seedMapping() });
  assert.equal(env.calls.badgeText.length, 0);
  const state = await env.send({ type: "getState", url: watchUrl(5), title: "" });
  assert.equal(state.mapping.paused, "on_hold");
  assert.equal(env.lastBadge(1), "II");
});

const other = () => page("https://other.example.test/", "", { id: 1 });
const background = () => page(watchUrl(5), "", { id: 2, active: false });

test("signOut refreshes the badge of a tab that is not active", async () => {
  const env = await boot({ tabs: [other(), background()], storage: seedMapping() });
  assert.equal((await env.send({ type: "signOut" })).ok, true);
  assert.equal(env.lastBadge(2), "!");
});

test("signIn refreshes the badge of a tab that is not active", async () => {
  const env = await boot({ tabs: [other(), background()], storage: seedMapping(), signedIn: false });
  const res = await env.send({ type: "signIn" });
  assert.equal(res.ok, true, res.error);
  assert.equal(env.lastBadge(2), "");
});

test("saveSettings refreshes the badge of a tab that is not active", async () => {
  const env = await boot({ tabs: [other(), background()], sites: [] });
  assert.equal(env.lastBadge(2), undefined);
  const res = await env.send({ type: "saveSettings", settings: { sites: [ADDRESS_RULE] } });
  assert.equal(res.ok, true, res.error);
  assert.equal(env.lastBadge(2), "?");
});

const handActions = {
  removeFromList: (env) => env.send({ type: "removeFromList", key: KEY }),
  setStatus: (env) => env.send({ type: "setStatus", key: KEY, status: "plan_to_watch" }),
  "a forced setWatched": (env) => env.send({ type: "setWatched", key: KEY, episodes: 2, force: true }),
  resume: (env) => env.send({ type: "resume", key: KEY }),
};
for (const [name, act] of Object.entries(handActions)) {
  test(`the check mark goes away after ${name}`, async () => {
    const tab = page(watchUrl(5));
    const env = await boot({ tabs: [tab], settings: { openOnRecord: false } });
    await stepTo5(env, tab);
    assert.equal(env.lastBadge(1), "✓");
    const res = await act(env);
    assert.equal(res.ok, true, res.error);
    assert.notEqual(env.lastBadge(1), "✓");
    assert.equal(env.data.mappings[KEY].lastRecorded, undefined);
  });
}

test("adjustWatched applies to the current count, not one read earlier", async () => {
  const env = await boot({ anime: [listed(5)], storage: seedMapping() });
  // Another tab records an episode after the popup read 5.
  env.mal.model.get(1).list.num_episodes_watched = 6;
  const res = await env.send({ type: "adjustWatched", key: KEY, delta: -1 });
  assert.equal(res.ok, true, res.error);
  assert.equal(env.mal.patches().length, 1);
  assert.equal(env.mal.patches()[0].form.num_watched_episodes, "5");
  assert.equal(env.mal.model.get(1).list.num_episodes_watched, 5);

  await env.send({ type: "adjustWatched", key: KEY, delta: 1 });
  assert.equal(env.mal.model.get(1).list.num_episodes_watched, 6);
});

test("adjustWatched stays between zero and the total", async () => {
  const low = await boot({ anime: [listed(0)], storage: seedMapping() });
  assert.equal((await low.send({ type: "adjustWatched", key: KEY, delta: -1 })).ok, true);
  assert.equal(low.mal.patches().length, 0);

  const high = await boot({ anime: [listed(12, "completed")], storage: seedMapping() });
  assert.equal((await high.send({ type: "adjustWatched", key: KEY, delta: 1 })).ok, true);
  assert.equal(high.mal.patches().length, 0);
});

test("adjustWatched rejects a change other than 1 or -1", async () => {
  const env = await boot({ anime: [listed(5)], storage: seedMapping() });
  for (const delta of [0, 2, -2, "1", 1.5, null, undefined]) {
    const res = await env.send({ type: "adjustWatched", key: KEY, delta });
    assert.equal(res.ok, false, String(delta));
  }
  assert.equal(env.mal.patches().length, 0);
});

test("saveSettings reduces a website entry to its hostname", async () => {
  const env = await boot();
  for (const host of ["https://Example.tv/watch", "example.tv/", "www.example.tv/watch", "WWW.Example.TV", "localhost"]) {
    const sites = [{ host, url: "/v/{show}/{episode}", episodeFrom: "url" }];
    const res = await env.send({ type: "saveSettings", settings: { sites } });
    assert.equal(res.ok, true, `${host}: ${res.error}`);
    const expected = host === "localhost" ? "localhost" : "example.tv";
    assert.equal(env.data.settings.sites[0].host, expected, host);
  }
});

test("saveSettings rejects a website that can never match", async () => {
  const env = await boot();
  const before = structuredClone(env.data.settings);
  for (const host of ["not a host", "example", "https://"]) {
    const sites = [{ host, url: "/v/{show}/{episode}", episodeFrom: "url" }];
    const res = await env.send({ type: "saveSettings", settings: { sites } });
    assert.equal(res.ok, false, host);
    assert.match(res.error, /: the website should look like example\.tv\.$/);
  }
  assert.deepEqual(env.data.settings, before);
});

test("justRecorded is cleared when the popup can't be opened", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ tabs: [tab], windows: [{ id: 1, focused: true }] });
  env.behavior.openPopupFails = true;
  await stepTo5(env, tab);
  assert.equal(env.mal.patches().length, 1);
  assert.equal(env.calls.openPopup.length, 0);
  assert.equal(env.data.justRecorded, undefined);
  assert.deepEqual(await env.send({ type: "takeJustRecorded" }), { ok: true, recorded: null });
});

test("a rejecting openPopup logs a warning", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ tabs: [tab], windows: [{ id: 1, focused: true }] });
  env.behavior.openPopupFails = true;
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    await stepTo5(env, tab);
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^NextEp: didn't open the popup, openPopup failed: openPopup failed/);
});

const CACHED = {
  listStatus: { status: "on_hold", watched: 2 },
  paused: "on_hold",
  pausedEpisode: 4,
  lastRecorded: { pageEpisode: 5, count: 4, at: 1 },
  pendingEpisode: 3,
};

test("signOut strips cached list state and keeps which anime the show is", async () => {
  const env = await boot({ storage: seedMapping(CACHED) });
  assert.equal((await env.send({ type: "signOut" })).ok, true);
  assert.equal(env.data.auth, undefined);
  assert.deepEqual(env.data.mappings[KEY], CONFIRMED);
});

test("an old stored Client ID and secret are ignored and not written back", async () => {
  const env = await boot({ settings: { clientId: "old-id", clientSecret: "old-secret" } });
  const settings = await env.send({ type: "getSettings" });
  assert.deepEqual(Object.keys(settings.settings).sort(), ["openOnRecord", "sites"]);
  const res = await env.send({
    type: "saveSettings",
    settings: { clientId: "other", clientSecret: "other", openOnRecord: true, sites: [ADDRESS_RULE] },
  });
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(env.data.settings, { openOnRecord: true, sites: [ADDRESS_RULE] });
  assert.ok(env.data.auth, "still signed in");
});

const OLD_RULE = { host: "old.example.tv", pattern: "^/watch/(?<slug>[^/]+)/ep-(?<ep>[0-9]+)" };

test("on start, stored rules without an address template are removed in one write", async () => {
  const stored = { settings: { openOnRecord: false, sites: [OLD_RULE, ADDRESS_RULE, TITLE_RULE] } };
  const fake = createBrowser({ storage: stored });
  let writes = 0;
  const set = fake.browser.storage.local.set;
  fake.browser.storage.local.set = async (obj) => {
    writes++;
    return set(obj);
  };
  globalThis.browser = fake.browser;
  globalThis.fetch = createMal().fetch;
  await import(pathToFileURL(MAIN).href + "?t=" + ++loads);
  await settle();
  assert.equal(writes, 1);
  assert.deepEqual(fake.data.settings, { openOnRecord: false, sites: [ADDRESS_RULE, TITLE_RULE] });
});

test("on start, nothing is written when every stored rule has an address template", async () => {
  const fake = createBrowser({ storage: { settings: { openOnRecord: true, sites: [ADDRESS_RULE] } } });
  let writes = 0;
  const set = fake.browser.storage.local.set;
  fake.browser.storage.local.set = async (obj) => {
    writes++;
    return set(obj);
  };
  globalThis.browser = fake.browser;
  globalThis.fetch = createMal().fetch;
  await import(pathToFileURL(MAIN).href + "?t=" + ++loads);
  await settle();
  assert.equal(writes, 0);
});

test("on start, removing old rules leaves matches and last-seen entries alone", async () => {
  const oldKey = "old.example.tv|my-show";
  const storage = {
    mappings: { [oldKey]: { ...CONFIRMED } },
    lastSeen: { [oldKey]: { episode: 4, at: 1 } },
  };
  const env = await boot({ sites: [OLD_RULE], storage });
  await settle();
  assert.deepEqual(env.data.settings.sites, []);
  assert.deepEqual(env.data.mappings, storage.mappings);
  assert.deepEqual(env.data.lastSeen, storage.lastSeen);
  // The old rule never shows up as a site that is enabled.
  const state = await env.send({ type: "getState", url: "https://old.example.tv/watch/my-show/ep-5", title: "" });
  assert.equal(state.hostHasRule, false);
  assert.equal(state.parsed, null);
});

test("enableSite stores an address template rule and records the page", async () => {
  const env = await boot({ sites: [] });
  const url = `https://www.${HOST}/watch/my-show-123/ep-4?lang=en`;
  const state = await env.send({ type: "getState", url, title: "" });
  assert.deepEqual(state.generic, {
    host: HOST,
    slug: "my-show-123",
    episode: 4,
    rule: { host: HOST, url: "/watch/{show}/ep-{episode}", episodeFrom: "url" },
  });
  const res = await env.send({ type: "enableSite", url });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(env.data.settings.sites, [{ host: HOST, url: "/watch/{show}/ep-{episode}", episodeFrom: "url" }]);
  assert.equal(env.data.lastSeen[`${HOST}|my-show-123`].episode, 4);
  const bad = await env.send({ type: "enableSite", url: `https://${HOST}/about` });
  assert.equal(bad.ok, false);
});

test("a fresh install opens the welcome page in a new tab", async () => {
  const env = await boot();
  assert.equal(env.listeners.onInstalled.length, 1);
  await env.listeners.onInstalled[0]({ reason: "install" });
  assert.deepEqual(env.calls.tabsCreate, [{ url: "moz-extension://fake-id/src/welcome/welcome.html" }]);
});

test("an update or a browser update does not open the welcome page", async () => {
  const env = await boot();
  for (const reason of ["update", "browser_update", "shared_module_update"]) {
    await env.listeners.onInstalled[0]({ reason });
  }
  assert.deepEqual(env.calls.tabsCreate, []);
});

test("getState returns the last outcome and the rule for a tracked page, and no website", async () => {
  const env = await boot({ settings: { openOnRecord: false } });
  await stepTo5(env, page(watchUrl(5)));
  const state = await env.send({ type: "getState", url: watchUrl(5), title: "" });
  assert.equal(state.ok, true);
  assert.equal(state.outcome.code, "recorded");
  assert.equal(state.outcome.episode, 5);
  assert.equal(state.outcome.previous, 4);
  assert.equal(state.outcome.count, 4);
  assert.deepEqual(state.rule, { url: "/watch/{show}/ep-{episode}", episodeFrom: "url" });
});

test("getState includes the title template of the matching rule", async () => {
  const env = await boot({ sites: [TITLE_RULE] });
  const state = await env.send({ type: "getState", url: `https://${HOST}/watch/my-show`, title: "My Show Episode 3" });
  assert.deepEqual(state.rule, {
    url: "/watch/{show}",
    title: "{show} Episode {episode}{anything}",
    episodeFrom: "title",
  });
  assert.equal(state.outcome, null);
});

test("getState gives the rule of the website for a page that doesn't match it", async () => {
  const env = await boot();
  const state = await env.send({ type: "getState", url: `https://${HOST}/about`, title: "About" });
  assert.equal(state.parsed, null);
  assert.equal(state.hostHasRule, true);
  assert.equal(state.outcome, null);
  assert.deepEqual(state.rule, { url: "/watch/{show}/ep-{episode}", episodeFrom: "url" });

  const elsewhere = await env.send({ type: "getState", url: "https://other.example.test/", title: "" });
  assert.equal(elsewhere.rule, null);
});

test("signOut clears the stored outcomes", async () => {
  const env = await boot({ settings: { openOnRecord: false } });
  await stepTo5(env, page(watchUrl(5)));
  assert.ok(env.data.outcomes[KEY]);
  assert.equal((await env.send({ type: "signOut" })).ok, true);
  assert.equal(env.data.outcomes, undefined);
  const state = await env.send({ type: "getState", url: watchUrl(5), title: "" });
  assert.equal(state.outcome, null);
});

test("a search that MyAnimeList rejects gets a plain message", async () => {
  const env = await boot();
  env.mal.failNext("GET", /\/v2\/anime$/, 400);
  const res = await env.send({ type: "search", query: "x" });
  assert.deepEqual(res, {
    ok: false,
    error: "MyAnimeList didn't accept that search. Try a longer or different name.",
  });
});

test("other search errors keep their text", async () => {
  const env = await boot();
  env.mal.failNext("GET", /\/v2\/anime$/, 500);
  const res = await env.send({ type: "search", query: "x" });
  assert.equal(res.ok, false);
  assert.match(res.error, /API error 500/);
});

// MyAnimeList refuses a request, so automatic visits wait. A fake clock makes the wait instant.
const MINUTE = 60 * 1000;
const apiRequests = (env) => env.mal.requests.filter((r) => r.url.startsWith("https://api.myanimelist.net/"));

async function quietly(fn) {
  const log = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = log;
  }
}

test("after MyAnimeList answers 403, another tab event on the same page makes no request", async (t) => {
  const tab = page(watchUrl(1));
  const env = await boot({ tabs: [tab] });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  env.mal.failNext("GET", /\/v2\/anime$/, 403);
  await quietly(() => env.tabEvent(1, { url: watchUrl(1) }, tab));
  const before = apiRequests(env).length;
  assert.equal(before, 1);
  await env.tabEvent(1, { status: "complete" }, tab);
  assert.equal(apiRequests(env).length, before);
});

test("when the wait ends, open tabs are looked at again and the step goes through", async (t) => {
  const tab = page(watchUrl(4));
  const env = await boot({ tabs: [tab], settings: { openOnRecord: false } });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await env.tabEvent(1, { url: watchUrl(4) }, tab);
  tab.url = watchUrl(5);
  env.mal.failNext("GET", /\/v2\/anime\/1$/, 403);
  await quietly(() => env.tabEvent(1, { url: watchUrl(5) }, tab));
  assert.equal(env.mal.patches().length, 0);

  t.mock.timers.tick(MINUTE + 1000);
  await settle();
  const patches = env.mal.patches();
  assert.equal(patches.length, 1);
  assert.equal(patches[0].form.num_watched_episodes, "4");
  assert.equal(env.data.lastSeen[KEY].episode, 5);
});

test("a second refusal after the rescan waits twice as long, with one request per wait", async (t) => {
  const tab = page(watchUrl(1));
  const env = await boot({ tabs: [tab] });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  env.mal.failNext("GET", /\/v2\/anime$/, 403);
  env.mal.failNext("GET", /\/v2\/anime$/, 403);
  await quietly(() => env.tabEvent(1, { url: watchUrl(1) }, tab));
  t.mock.timers.tick(MINUTE + 1000);
  await quietly(settle);
  assert.equal(apiRequests(env).length, 2);

  // The second wait is two minutes, so a minute later nothing has happened yet.
  t.mock.timers.tick(MINUTE + 1000);
  await settle();
  assert.equal(apiRequests(env).length, 2);
  t.mock.timers.tick(MINUTE + 1000);
  await settle();
  assert.ok(apiRequests(env).length > 2);
  assert.ok(env.data.mappings?.[KEY], "the show is matched once MyAnimeList answers");
});

test("popup messages still reach MyAnimeList during a wait", async (t) => {
  const tab = page(watchUrl(1));
  const env = await boot({ tabs: [tab] });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  env.mal.failNext("GET", /\/v2\/anime$/, 403);
  await quietly(() => env.tabEvent(1, { url: watchUrl(1) }, tab));
  const before = apiRequests(env).length;
  const res = await env.send({ type: "search", query: "my show" });
  assert.equal(res.ok, true);
  assert.equal(res.results[0].id, 1);
  assert.equal(apiRequests(env).length, before + 1);
});

test("setScore sends only the score and the popup state carries it", async () => {
  const env = await boot({ anime: [listed(5)], storage: seedMapping() });
  const res = await env.send({ type: "setScore", key: KEY, score: 8 });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(env.mal.patches(), [{ path: "/v2/anime/1/my_list_status", form: { score: "8" } }]);
  const state = await env.send({ type: "getState", url: watchUrl(3), title: "" });
  assert.equal(state.anime.listStatus.score, 8);
  assert.equal(state.anime.listStatus.num_episodes_watched, 5);
});

test("setScore with a bad score or an anime that isn't listed fails and sends nothing", async () => {
  const env = await boot({ anime: [listed(5)], storage: seedMapping() });
  assert.equal((await env.send({ type: "setScore", key: KEY, score: 11 })).ok, false);
  const none = await boot({ anime: [{ id: 1, title: "My Show", num_episodes: 12 }], storage: seedMapping() });
  const res = await none.send({ type: "setScore", key: KEY, score: 5 });
  assert.deepEqual(res, { ok: false, error: "Add the anime to your list first." });
  assert.equal(env.mal.patches().length, 0);
  assert.equal(none.mal.patches().length, 0);
});

// The keyboard shortcut.
const FOCUSED = [{ id: 1, focused: true }];
const pressShortcut = async (env) => {
  await env.listeners.onCommand[0]("mark-watched");
  await settle();
};

test("loading registers one command listener", async () => {
  const env = await boot();
  assert.equal(env.listeners.onCommand.length, 1);
});

test("the shortcut on a tracked page writes the page's episode once and opens the popup", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ anime: [listed(2)], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.deepEqual(env.mal.patches(), [
    { path: "/v2/anime/1/my_list_status", form: { num_watched_episodes: "5" } },
  ]);
  assert.deepEqual(env.calls.openPopup, [{ windowId: 1 }]);
  assert.equal(env.data.justRecorded.text, "Recorded episode 5.");

  await pressShortcut(env);
  assert.equal(env.mal.patches().length, 1);
  assert.equal(env.calls.openPopup.length, 2);
  assert.equal(env.data.justRecorded.text, "Your list is already at episode 5 or further.");
});

test("the shortcut on the last episode completes the anime", async () => {
  const tab = page(watchUrl(12));
  const env = await boot({ anime: [listed(11)], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.equal(env.mal.model.get(1).list.status, "completed");
  assert.equal(env.data.justRecorded.text, "Recorded episode 12. Completed.");
});

test("the shortcut on an episode above the total writes nothing and says so", async () => {
  const tab = page(watchUrl(14));
  const env = await boot({ anime: [listed(2)], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.equal(env.mal.patches().length, 0);
  assert.equal(env.data.justRecorded.text, "Episode 14 is higher than this anime's 12 episodes.");
});

test("the shortcut on a page NextEp doesn't track writes nothing and says so", async () => {
  const env = await boot({ anime: [listed(2)], tabs: [other()], windows: FOCUSED });
  await pressShortcut(env);
  assert.equal(env.mal.patches().length, 0);
  assert.deepEqual(env.calls.openPopup, [{ windowId: 1 }]);
  assert.equal(env.data.justRecorded.text, "This page isn't one NextEp tracks.");
});

test("the shortcut while signed out writes nothing and says so", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ signedIn: false, storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.equal(env.mal.requests.length, 0);
  assert.equal(env.data.justRecorded.text, "You're not signed in.");
});

test("the shortcut on an anime that isn't confirmed asks to pick one", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ anime: [listed(2)], storage: seedMapping({ confirmed: false }), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.equal(env.mal.patches().length, 0);
  assert.equal(env.data.justRecorded.text, "Pick the right anime first.");
});

test("the shortcut on a page with no episode number says so", async () => {
  const noEpisode = { host: HOST, url: "/watch/{show}", episodeFrom: "none" };
  const tab = page(`https://${HOST}/watch/my-show`);
  const env = await boot({ sites: [noEpisode], anime: [listed(2)], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.equal(env.mal.patches().length, 0);
  assert.equal(env.data.justRecorded.text, "No episode number was found on this page.");
});

test("the shortcut on an on-hold anime changes nothing and says so", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ anime: [listed(2, "on_hold")], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.equal(env.mal.patches().length, 0);
  assert.equal(
    env.data.justRecorded.text,
    "This anime is on hold or dropped. Pick it back up in the popup first.",
  );
});

test("the shortcut reports an error from MyAnimeList", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ anime: [listed(2)], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  env.mal.failNext("PATCH", /my_list_status$/, 400);
  await pressShortcut(env);
  assert.match(env.data.justRecorded.text, /^Something went wrong: .*400/);
});

test("the shortcut opens the popup even when the setting for automatic opening is off", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({
    settings: { openOnRecord: false },
    anime: [listed(2)],
    storage: seedMapping(),
    tabs: [tab],
    windows: FOCUSED,
  });
  await pressShortcut(env);
  assert.equal(env.mal.patches().length, 1);
  assert.deepEqual(env.calls.openPopup, [{ windowId: 1 }]);
});

test("a rejecting openPopup after the shortcut clears the stored value", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ anime: [listed(2)], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  env.behavior.openPopupFails = true;
  const original = console.warn;
  console.warn = () => {};
  try {
    await pressShortcut(env);
  } finally {
    console.warn = original;
  }
  assert.equal(env.mal.patches().length, 1);
  assert.equal(env.calls.openPopup.length, 0);
  assert.equal(env.data.justRecorded, undefined);
});

test("other commands do nothing", async () => {
  const tab = page(watchUrl(5));
  const env = await boot({ anime: [listed(2)], storage: seedMapping(), tabs: [tab], windows: FOCUSED });
  await env.listeners.onCommand[0]("something-else");
  await settle();
  assert.equal(env.mal.requests.length, 0);
});

// Shows that count through seasons: a 12-episode anime and its 13-episode sequel.
const SEQUEL_KEY = `${KEY}#2`;
const SEASON_ANIME = (sequelWatched) => [
  { id: 1, title: "My Show", num_episodes: 12, related: [{ id: 2, relation_type: "sequel" }] },
  {
    id: 2,
    title: "My Show 2",
    num_episodes: 13,
    ...(sequelWatched == null ? {} : { list: { status: "watching", num_episodes_watched: sequelWatched } }),
  },
];
const SEQUEL = { malId: 2, title: "My Show 2", numEpisodes: 13, confirmed: true, candidates: [] };
const splitStorage = () => ({
  mappings: {
    [KEY]: { ...CONFIRMED, seasons: [{ from: 13, offset: 12, key: SEQUEL_KEY }] },
    [SEQUEL_KEY]: SEQUEL,
  },
});
const sequelRequests = (env) => env.mal.requests.filter((r) => r.path === "/v2/anime/2" && r.method === "GET");
const getState = (env, n) => env.send({ type: "getState", url: watchUrl(n), title: "" });

test("getState on a page past the end asks the past-the-end question with the sequel", async () => {
  const env = await boot({ anime: SEASON_ANIME(), storage: seedMapping() });
  const state = await getState(env, 14);
  assert.equal(state.pastEnd, true);
  assert.equal(state.pageIs, 2);
  assert.equal(state.siteEpisode, 14);
  assert.deepEqual(state.nextSeason, { id: 2, title: "My Show 2", numEpisodes: 13 });
  assert.equal((await getState(env, 12)).pastEnd, undefined);
});

test("a failed sequel lookup gives no suggestion and no error", async () => {
  const env = await boot({ anime: SEASON_ANIME(), storage: seedMapping() });
  env.mal.failNext("GET", /\/v2\/anime\/2$/, 500);
  const state = await getState(env, 14);
  assert.equal(state.pastEnd, true);
  assert.equal(state.nextSeason, null);
  assert.equal(state.apiError, undefined);
});

test("a second getState doesn't look up the sequel again", async () => {
  const env = await boot({ anime: SEASON_ANIME(), storage: seedMapping() });
  await getState(env, 14);
  assert.equal(sequelRequests(env).length, 1);
  const related = () => env.mal.requests.filter((r) => r.query.get("fields") === "related_anime").length;
  assert.equal(related(), 1);
  const again = await getState(env, 14);
  assert.equal(again.nextSeason.id, 2);
  assert.equal(sequelRequests(env).length, 1);
  assert.equal(related(), 1);
});

test("a failed sequel lookup is tried again next time", async () => {
  const env = await boot({ anime: SEASON_ANIME(), storage: seedMapping() });
  env.mal.failNext("GET", /\/v2\/anime\/2$/, 500);
  assert.equal((await getState(env, 14)).nextSeason, null);
  assert.equal((await getState(env, 14)).nextSeason.id, 2);
});

test("addSeason and removeSeason messages change the split", async () => {
  const env = await boot({ anime: SEASON_ANIME(), storage: seedMapping({ pendingEpisode: 13 }) });
  const added = await env.send({ type: "addSeason", key: KEY, malId: 2, pageEpisode: 14, pageIs: 2 });
  assert.equal(added.ok, true, added.error);
  assert.deepEqual(env.data.mappings[KEY].seasons, [{ from: 13, offset: 12, key: SEQUEL_KEY }]);
  assert.equal(env.data.mappings[KEY].pendingEpisode, undefined);
  assert.equal(env.data.mappings[SEQUEL_KEY].malId, 2);
  assert.deepEqual(env.mal.patches(), [
    { path: "/v2/anime/2/my_list_status", form: { num_watched_episodes: "1", status: "watching" } },
  ]);

  const again = await env.send({ type: "addSeason", key: KEY, malId: 2, pageEpisode: 20, pageIs: 1 });
  assert.equal(again.ok, false);
  assert.match(again.error, /already used/);

  const removed = await env.send({ type: "removeSeason", key: KEY });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(env.data.mappings[KEY].seasons, undefined);
  assert.equal(env.data.mappings[SEQUEL_KEY], undefined);
  const none = await env.send({ type: "removeSeason", key: KEY });
  assert.equal(none.ok, false);
});

test("getState on a page in the second season gives its key, both numbers and the season", async () => {
  const env = await boot({ anime: SEASON_ANIME(1), storage: splitStorage() });
  const state = await getState(env, 14);
  assert.equal(state.key, SEQUEL_KEY);
  assert.equal(state.baseKey, KEY);
  assert.equal(state.siteEpisode, 14);
  assert.equal(state.episode, 2);
  assert.deepEqual(state.season, { index: 1, count: 2, from: 13, offset: 12 });
  assert.equal(state.siteLimit, 25);
  assert.equal(state.mapping.malId, 2);
  assert.equal(state.pastEnd, undefined);

  const first = await getState(env, 12);
  assert.equal(first.key, KEY);
  assert.equal(first.episode, 12);
  assert.equal(first.season.index, 0);
});

test("the shortcut on a page in the second season writes the translated episode to the sequel", async () => {
  const tab = page(watchUrl(14));
  const env = await boot({ anime: SEASON_ANIME(1), storage: splitStorage(), tabs: [tab], windows: FOCUSED });
  await pressShortcut(env);
  assert.deepEqual(env.mal.patches(), [
    { path: "/v2/anime/2/my_list_status", form: { num_watched_episodes: "2" } },
  ]);
  assert.equal(env.data.justRecorded.text, "Recorded episode 2.");
});

test("the badge is ? on a page past the end", async () => {
  const tab = page(watchUrl(14));
  const env = await boot({ anime: SEASON_ANIME(), storage: seedMapping(), tabs: [tab] });
  await getState(env, 14);
  assert.equal(env.lastBadge(1), "?");
});

test("the badge is end on the last episode of the second season", async () => {
  const tab = page(watchUrl(25));
  const env = await boot({ anime: SEASON_ANIME(12), storage: splitStorage(), tabs: [tab] });
  await getState(env, 25);
  assert.equal(env.lastBadge(1), "end");
});
