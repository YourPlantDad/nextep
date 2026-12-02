import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../src/lib/store.js";
import { createTracker } from "../src/lib/tracker.js";

// A 12-episode anime and its 13-episode sequel on a site that counts straight through both.
const SHOW = "show-one";
const SHOW_KEY = `example.tv|${SHOW}`;
const SEQUEL_KEY = `${SHOW_KEY}#2`;

const visit = (episode) => ({
  host: "example.tv",
  slug: SHOW,
  episode,
  key: SHOW_KEY,
  titleName: null,
  urlEpisode: episode,
  titleEpisode: null,
  hasTitleTemplate: false,
  source: "url",
});

function memoryArea() {
  const data = { auth: { accessToken: "t", refreshToken: "r", expiresAt: 1 } };
  return {
    async get(key) {
      return key in data ? { [key]: structuredClone(data[key]) } : {};
    },
    async set(obj) {
      Object.assign(data, structuredClone(obj));
    },
    async remove(key) {
      delete data[key];
    },
  };
}

const confirmed = (malId, title, numEpisodes) => ({ malId, title, numEpisodes, confirmed: true, candidates: [] });

// details returns a fixed snapshot, so a repeated write would show up as a second patch.
async function setup({ sequelList, split = false } = {}) {
  const anime = {
    1: { title: "Show One", num_episodes: 12 },
    2: { title: "Show Two", num_episodes: 13, my_list_status: sequelList },
    3: { title: "Show Three", num_episodes: 24 },
  };
  const store = createStore(memoryArea());
  const patches = [];
  const api = {
    pausedUntil: () => 0,
    search: async () => [],
    details: async (id) => ({ id, ...anime[id] }),
    updateStatus: async (id, body) => {
      patches.push({ id, body });
      return body;
    },
    removeStatus: async () => {},
  };
  const tracker = createTracker({ store, api, now: () => 42 });
  await store.setMapping(SHOW_KEY, confirmed(1, "Show One", 12));
  if (split) await tracker.addSeason(SHOW_KEY, { malId: 2, pageEpisode: 13, pageIs: 1 });
  return { store, tracker, patches };
}

const walk = async (tracker, from, to) => {
  for (let n = from; n <= to; n++) await tracker.handleVisit(visit(n));
};

test("steps 11 to 13 record 11 then 12 on the first anime and complete it", async () => {
  const { tracker, patches } = await setup();
  await walk(tracker, 11, 13);
  assert.deepEqual(patches, [
    { id: 1, body: { num_watched_episodes: 11, status: "watching" } },
    { id: 1, body: { num_watched_episodes: 12, status: "completed" } },
  ]);
});

test("a step past the end with no split leaves the episode pending", async () => {
  const { tracker, store, patches } = await setup();
  await walk(tracker, 13, 14);
  assert.deepEqual(patches, []);
  assert.equal((await store.getOutcome(SHOW_KEY)).code, "exceeds-total");
  assert.equal((await store.getMapping(SHOW_KEY)).pendingEpisode, 13);
});

test("adding the season records the pending episode on the sequel", async () => {
  const { tracker, store, patches } = await setup();
  await walk(tracker, 13, 14);
  const added = await tracker.addSeason(SHOW_KEY, { malId: 2, pageEpisode: 14, pageIs: 2 });
  assert.equal(added.key, SEQUEL_KEY);
  assert.deepEqual(patches, [{ id: 2, body: { num_watched_episodes: 1, status: "watching" } }]);

  const base = await store.getMapping(SHOW_KEY);
  assert.deepEqual(base.seasons, [{ from: 13, offset: 12, key: SEQUEL_KEY }]);
  assert.equal(base.pendingEpisode, undefined);
  assert.equal(base.lastRecorded, undefined);
  const part = await store.getMapping(SEQUEL_KEY);
  assert.equal(part.malId, 2);
  assert.equal(part.numEpisodes, 13);
  assert.equal(part.lastRecorded.pageEpisode, 14);
  const outcome = await store.getOutcome(SHOW_KEY);
  assert.equal(outcome.code, "recorded");
  assert.equal(outcome.count, 1);
});

test("after the split the next step records episode 2 of the sequel", async () => {
  const { tracker, patches } = await setup();
  await walk(tracker, 13, 14);
  await tracker.addSeason(SHOW_KEY, { malId: 2, pageEpisode: 14, pageIs: 2 });
  await tracker.handleVisit(visit(15));
  assert.equal(patches.length, 2);
  assert.deepEqual(patches[1], { id: 2, body: { num_watched_episodes: 2, status: "watching" } });
});

test("a split made at page 13: step 12 to 13 writes the first anime, the check mark goes on the second", async () => {
  const { tracker, store, patches } = await setup({ split: true });
  await walk(tracker, 12, 13);
  assert.deepEqual(patches, [{ id: 1, body: { num_watched_episodes: 12, status: "completed" } }]);
  assert.equal((await store.getMapping(SEQUEL_KEY)).lastRecorded.pageEpisode, 13);
  assert.equal((await store.getMapping(SHOW_KEY)).lastRecorded, undefined);
});

test("a sequel that is on hold is not written, and its record is paused", async () => {
  const onHold = { status: "on_hold", num_episodes_watched: 0 };
  const { tracker, store, patches } = await setup({ sequelList: onHold });
  await walk(tracker, 13, 14);
  await tracker.addSeason(SHOW_KEY, { malId: 2, pageEpisode: 14, pageIs: 2 });
  await tracker.handleVisit(visit(15));
  assert.deepEqual(patches, []);
  assert.equal((await store.getMapping(SEQUEL_KEY)).paused, "on_hold");
  assert.equal((await store.getMapping(SHOW_KEY)).pendingEpisode, undefined);
  assert.equal((await store.getOutcome(SHOW_KEY)).code, "on-hold");
});

test("addSeason errors", async () => {
  const { tracker, store } = await setup();
  await store.setMapping("example.tv|unsure", { malId: 1, confirmed: false, candidates: [] });
  const add = (key, o) => tracker.addSeason(key, { pageEpisode: 14, pageIs: 2, ...o });
  await assert.rejects(add("example.tv|unsure", { malId: 2 }), /Pick the anime/);
  await assert.rejects(add("example.tv|missing", { malId: 2 }), /Pick the anime/);
  await assert.rejects(add(SHOW_KEY, { malId: 1 }), /already used/);
  await assert.rejects(add(SHOW_KEY, { malId: 2, pageIs: 0 }), /whole number/);
  await add(SHOW_KEY, { malId: 2 });
  // A second season can't start at or before the first, and can't reuse an anime.
  await assert.rejects(add(SHOW_KEY, { malId: 3 }), /start after the one before it/);
  await assert.rejects(add(SHOW_KEY, { malId: 2, pageEpisode: 30, pageIs: 1 }), /already used/);
  assert.equal((await store.getMapping(SHOW_KEY)).seasons.length, 1);
  assert.equal(await store.getMapping(`${SHOW_KEY}#3`), undefined);
});

test("removeSeason takes off the last season and its record", async () => {
  const { tracker, store } = await setup({ split: true });
  await tracker.addSeason(SHOW_KEY, { malId: 3, pageEpisode: 26, pageIs: 1 });
  assert.equal((await store.getMapping(SHOW_KEY)).seasons.length, 2);
  await tracker.removeSeason(SHOW_KEY);
  assert.equal((await store.getMapping(SHOW_KEY)).seasons.length, 1);
  assert.equal(await store.getMapping(`${SHOW_KEY}#3`), undefined);
  assert.ok(await store.getMapping(SEQUEL_KEY));
  await tracker.removeSeason(SHOW_KEY);
  assert.equal((await store.getMapping(SHOW_KEY)).seasons, undefined);
  assert.equal(await store.getMapping(SEQUEL_KEY), undefined);
  await assert.rejects(tracker.removeSeason(SHOW_KEY), /isn't split/);
});

test("selectMapping on the show drops every season, on a season it changes only that one", async () => {
  const { tracker, store } = await setup({ split: true });
  await tracker.addSeason(SHOW_KEY, { malId: 3, pageEpisode: 26, pageIs: 1 });
  await tracker.selectMapping(SEQUEL_KEY, 3);
  assert.equal((await store.getMapping(SEQUEL_KEY)).malId, 3);
  assert.equal((await store.getMapping(SHOW_KEY)).seasons.length, 2);
  assert.ok(await store.getMapping(`${SHOW_KEY}#3`));

  await tracker.selectMapping(SHOW_KEY, 2);
  const base = await store.getMapping(SHOW_KEY);
  assert.equal(base.malId, 2);
  assert.equal(base.seasons, undefined);
  assert.equal(await store.getMapping(SEQUEL_KEY), undefined);
  assert.equal(await store.getMapping(`${SHOW_KEY}#3`), undefined);
});

test("choosing another anime for a confirmed show writes its pending episode nowhere", async () => {
  const { tracker, store, patches } = await setup();
  await walk(tracker, 13, 14);
  assert.equal((await store.getMapping(SHOW_KEY)).pendingEpisode, 13);
  assert.equal(await tracker.selectMapping(SHOW_KEY, 2), null);
  assert.deepEqual(patches, []);
  const base = await store.getMapping(SHOW_KEY);
  assert.equal(base.malId, 2);
  assert.equal(base.pendingEpisode, undefined);
});

test("an unconfirmed show with a pending episode still records it once an anime is chosen", async () => {
  const { tracker, store, patches } = await setup();
  await store.setMapping(SHOW_KEY, { malId: null, confirmed: false, candidates: [], pendingEpisode: 4 });
  await tracker.selectMapping(SHOW_KEY, 1);
  assert.deepEqual(patches, [{ id: 1, body: { num_watched_episodes: 4, status: "watching" } }]);
  assert.equal((await store.getMapping(SHOW_KEY)).pendingEpisode, undefined);
});
