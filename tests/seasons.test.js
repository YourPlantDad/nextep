import { test } from "node:test";
import assert from "node:assert/strict";
import { seasonKey, partFor, listEpisode, siteEnd, defaultPageIs, planNewPart } from "../src/lib/seasons.js";

const BASE = "example.tv|my-show";
const base = {
  malId: 1,
  seasons: [
    { from: 13, offset: 12, key: `${BASE}#2` },
    { from: 26, offset: 25, key: `${BASE}#3` },
  ],
};

test("seasonKey adds the number after a #", () => {
  assert.equal(seasonKey(BASE, 2), "example.tv|my-show#2");
});

test("partFor without seasons is always the show's own part", () => {
  const own = { index: 0, key: BASE, from: 1, offset: 0 };
  assert.deepEqual(partFor(BASE, { malId: 1 }, 5), own);
  assert.deepEqual(partFor(BASE, null, 5), own);
  assert.deepEqual(partFor(BASE, undefined, 99), own);
  assert.deepEqual(partFor(BASE, { seasons: [] }, 5), own);
});

test("partFor picks the part by where the episode falls", () => {
  assert.equal(partFor(BASE, base, 12).index, 0);
  assert.deepEqual(partFor(BASE, base, 13), { index: 1, key: `${BASE}#2`, from: 13, offset: 12 });
  assert.equal(partFor(BASE, base, 25).index, 1);
  assert.deepEqual(partFor(BASE, base, 26), { index: 2, key: `${BASE}#3`, from: 26, offset: 25 });
  assert.equal(partFor(BASE, base, 500).index, 2);
});

test("partFor with no episode is the show's own part", () => {
  assert.equal(partFor(BASE, base, null).index, 0);
  assert.equal(partFor(BASE, base, undefined).key, BASE);
});

test("listEpisode takes the part's offset off the site episode", () => {
  assert.equal(listEpisode(14, { offset: 12 }), 2);
  assert.equal(listEpisode(13, { offset: 12 }), 1);
  assert.equal(listEpisode(7, { offset: 0 }), 7);
});

test("siteEnd is the offset of the last part plus its total", () => {
  assert.equal(siteEnd([{ offset: 0, numEpisodes: 12 }]), 12);
  assert.equal(
    siteEnd([
      { offset: 0, numEpisodes: 12 },
      { offset: 12, numEpisodes: 13 },
    ]),
    25,
  );
});

test("siteEnd is 0 when the last total is unknown or there are no parts", () => {
  assert.equal(siteEnd([]), 0);
  assert.equal(siteEnd([{ offset: 0, numEpisodes: 0 }]), 0);
  assert.equal(
    siteEnd([
      { offset: 0, numEpisodes: 12 },
      { offset: 12, numEpisodes: 0 },
    ]),
    0,
  );
  assert.equal(siteEnd([{ offset: 0 }]), 0);
});

test("defaultPageIs counts from where the last part ends", () => {
  const lastPart = { offset: 0 };
  assert.equal(defaultPageIs({ lastPart, lastPartTotal: 12, pageEpisode: 13 }), 1);
  assert.equal(defaultPageIs({ lastPart, lastPartTotal: 12, pageEpisode: 15 }), 3);
  assert.equal(defaultPageIs({ lastPart: { offset: 12 }, lastPartTotal: 13, pageEpisode: 27 }), 2);
});

test("defaultPageIs is never below 1", () => {
  const lastPart = { offset: 0 };
  assert.equal(defaultPageIs({ lastPart, lastPartTotal: 12, pageEpisode: 12 }), 1);
  assert.equal(defaultPageIs({ lastPart, lastPartTotal: 12, pageEpisode: 3 }), 1);
  assert.equal(defaultPageIs({ lastPart, lastPartTotal: 0, pageEpisode: 30 }), 1);
  assert.equal(defaultPageIs({ lastPart, lastPartTotal: undefined, pageEpisode: 30 }), 1);
});

test("planNewPart gives the start and the offset", () => {
  const parts = [{ from: 1, offset: 0 }];
  assert.deepEqual(planNewPart({ parts, pageEpisode: 14, pageIs: 2 }), { from: 13, offset: 12 });
  assert.deepEqual(planNewPart({ parts, pageEpisode: 13, pageIs: 1 }), { from: 13, offset: 12 });
});

test("planNewPart accepts a start right after the previous part's start", () => {
  const parts = [
    { from: 1, offset: 0 },
    { from: 13, offset: 12 },
  ];
  assert.deepEqual(planNewPart({ parts, pageEpisode: 14, pageIs: 1 }), { from: 14, offset: 13 });
});

test("planNewPart rejects an episode number that is not a whole number of 1 or more", () => {
  const parts = [{ from: 1, offset: 0 }];
  for (const pageIs of [0, -1, 1.5, NaN, "2", null, undefined]) {
    const plan = planNewPart({ parts, pageEpisode: 14, pageIs });
    assert.match(plan.error, /whole number/, String(pageIs));
  }
});

test("planNewPart rejects a start at or before the previous part's start", () => {
  const message = "A new season has to start after the one before it.";
  const parts = [
    { from: 1, offset: 0 },
    { from: 13, offset: 12 },
  ];
  assert.deepEqual(planNewPart({ parts, pageEpisode: 14, pageIs: 2 }), { error: message });
  assert.deepEqual(planNewPart({ parts, pageEpisode: 10, pageIs: 1 }), { error: message });
  assert.deepEqual(planNewPart({ parts: [{ from: 1, offset: 0 }], pageEpisode: 5, pageIs: 5 }), {
    error: message,
  });
});
