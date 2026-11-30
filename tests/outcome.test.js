import { test } from "node:test";
import assert from "node:assert/strict";
import { bugReportText, describeOutcome, titleShape } from "../src/lib/outcome.js";
import { parseTab } from "../src/lib/url-parser.js";

const base = { at: 1, trigger: "title", source: "url", episode: 5, previous: 4 };

test("describeOutcome has a sentence for every code", () => {
  const until = new Date(2026, 10, 30, 14, 5).getTime();
  const cases = [
    [{ code: "recorded", count: 4 }, "Recorded episode 4."],
    [{ code: "first-visit", previous: null }, "This is the first episode seen for this anime here. The next one will count."],
    [{ code: "same-episode" }, "Same episode as before, so nothing to record."],
    [{ code: "not-next", previous: 4, episode: 7 }, "Went from episode 4 to episode 7. Only the very next episode counts."],
    [{ code: "not-ahead" }, "Your list is already at episode 4 or further."],
    [{ code: "on-hold" }, "This anime is on hold or dropped, so nothing was changed."],
    [{ code: "exceeds-total", previous: 25, episode: 26, total: 24 }, "Episode 25 is higher than this anime's 24 episodes."],
    [{ code: "needs-confirm" }, "Pick the right anime first. The episode is kept until then."],
    [{ code: "no-episode", episode: null }, "No episode number was found on this page."],
    [{ code: "waiting-for-title", episode: null }, "Waiting for the tab title to load."],
    [{ code: "signed-out" }, "You're not signed in."],
    [
      { code: "paused", until },
      "MyAnimeList refused requests a moment ago. Automatic updates start again at 14:05.",
    ],
    [{ code: "failed", message: "API error 500" }, "Something went wrong: API error 500"],
  ];
  for (const [extra, text] of cases) {
    assert.equal(describeOutcome({ ...base, ...extra }), text, extra.code);
  }
});

test("describeOutcome pads the time and copes with missing details", () => {
  const until = new Date(2026, 10, 30, 9, 7).getTime();
  assert.match(describeOutcome({ code: "paused", until }), /again at 09:07\.$/);
  assert.equal(describeOutcome(null), "Nothing seen yet for this page.");
  assert.equal(describeOutcome({ code: "something-new" }), "Nothing seen yet for this page.");
  assert.equal(describeOutcome({ code: "failed" }), "Something went wrong.");
  assert.equal(
    describeOutcome({ code: "exceeds-total", previous: 30, episode: 31 }),
    "Episode 30 is higher than this anime's total.",
  );
});

test("titleShape keeps only the shape of a title", () => {
  assert.equal(
    titleShape("Tokyo Revengers Episode 2 | SomeSite"),
    "Xxxxx Xxxxxxxxx Episode 2 | Xxxxxxxx",
  );
});

test("titleShape keeps the words episode, ep, eps, season and part in any case", () => {
  assert.equal(titleShape("EPISODE 3"), "EPISODE 3");
  assert.equal(titleShape("Ep 3 - eps 3-4 - SEASON 2 Part 1"), "Ep 3 - eps 3-4 - SEASON 2 Part 1");
  // Only whole words are kept.
  assert.equal(titleShape("Episodes Parties"), "Xxxxxxxx Xxxxxxx");
});

test("titleShape leaves digits, spaces and punctuation alone and lowers the rest of a word", () => {
  assert.equal(titleShape("  A-1: (2024) [HD] #5!  "), "  X-1: (2024) [Xx] #5!  ");
  assert.equal(titleShape("NARUTO shippuden"), "Xxxxxx xxxxxxxxx");
  assert.equal(titleShape("Don't 100%"), "Xxx'x 100%");
  assert.equal(titleShape(""), "");
});

test("titleShape replaces letters from other scripts too", () => {
  assert.equal(titleShape("進撃の巨人 第2話"), "xxxxx x2x");
  assert.equal(titleShape("Café Éclair"), "Xxxx Xxxxxx");
});

const RULE = {
  url: "/watch/{show}?ep={episode}",
  title: "{show} Episode {episode}{anything}",
  episodeFrom: "url",
};
const PAGE = "https://example.tv/watch/some-show-123?ep=5";
const TITLE = "Some Show Episode 5 | Website";
const read = (rule, url = PAGE, title = TITLE) => parseTab({ url, title }, [{ host: "example.tv", ...rule }]);

test("bugReportText gives the full report", () => {
  const text = bugReportText({
    version: "0.2.0",
    browser: "Firefox 153",
    rule: RULE,
    url: PAGE,
    title: TITLE,
    parsed: read(RULE),
    outcome: { ...base, code: "not-ahead" },
  });
  assert.equal(
    text,
    [
      "NextEp 0.2.0, Firefox 153",
      "Rule: address /watch/{show}?ep={episode}, title {show} Episode {episode}{anything}, episode from the address",
      "Page: https://example.tv/watch/some-show-123?ep=5",
      "Title shape: Xxxx Xxxx Episode 5 | Xxxxxxx",
      'Read: show "some-show-123", address episode 5, title episode 5, used 5',
      "Before: episode 4",
      "Result: Your list is already at episode 4 or further.",
    ].join("\n"),
  );
});

test("bugReportText shows the title shape of the real title", () => {
  const text = bugReportText({
    version: "0.2.0",
    browser: "Firefox 153",
    rule: RULE,
    url: PAGE,
    title: TITLE,
    parsed: read(RULE),
    outcome: null,
  });
  assert.match(text, /^Title shape: Xxxx Xxxx Episode 5 \| Xxxxxxx$/m);
  assert.ok(!text.includes("Some Show"));
  assert.ok(!text.includes("Website"));
});

test("bugReportText without a title template has no title part in the rule line", () => {
  const rule = { url: "/watch/{show}/ep-{episode}", episodeFrom: "url" };
  const url = "https://example.tv/watch/some-show-123/ep-5";
  const text = bugReportText({
    version: "0.2.0",
    browser: "Firefox 153",
    rule,
    url,
    title: "",
    parsed: read(rule, url, ""),
    outcome: { ...base, code: "first-visit", previous: null },
  });
  const lines = text.split("\n");
  assert.equal(lines[1], "Rule: address /watch/{show}/ep-{episode}, episode from the address");
  assert.ok(!text.includes("Title shape"));
  assert.ok(!text.includes("title episode"));
  assert.ok(!text.includes("Before:"));
  assert.equal(lines.at(-1), "Result: This is the first episode seen for this anime here. The next one will count.");
});

test("bugReportText replaces the host, subdomain included, and keeps path and query", () => {
  const text = bugReportText({
    version: "0.2.0",
    browser: "Firefox 153",
    rule: RULE,
    url: "https://www.secret-site.example:8443/watch/some-show-123?ep=5&lang=en#top",
    title: "",
    parsed: null,
    outcome: null,
  });
  assert.ok(text.includes("Page: https://example.tv/watch/some-show-123?ep=5&lang=en\n"));
  assert.ok(!text.includes("secret-site"));
  assert.ok(!text.includes("8443"));
});

test("bugReportText without an outcome says nothing was seen yet", () => {
  const text = bugReportText({
    version: "0.2.0",
    browser: "Firefox 153",
    rule: RULE,
    url: PAGE,
    title: TITLE,
    parsed: read(RULE),
    outcome: null,
  });
  assert.equal(text.split("\n").at(-1), "Result: nothing seen yet for this page");
  assert.ok(!text.includes("Before:"));
});

test("bugReportText for a page that matches no rule has no Read details of a show", () => {
  const text = bugReportText({
    version: "0.2.0",
    browser: "",
    rule: { url: "/watch/{show}/ep-{episode}", episodeFrom: "title", title: "{show} {episode}" },
    url: "https://example.tv/about",
    title: "About",
    parsed: null,
    outcome: null,
  });
  const lines = text.split("\n");
  assert.equal(lines[0], "NextEp 0.2.0");
  assert.ok(lines[1].endsWith("episode from the tab title"));
  assert.equal(lines[2], "Page: https://example.tv/about");
  assert.equal(lines[3], "Title shape: Xxxxx");
  assert.ok(!text.includes("show \""));
});

test("bugReportText says when the title gave no episode", () => {
  const parsed = read(RULE, PAGE, "Loading");
  const text = bugReportText({ version: "0.2.0", browser: "Firefox 153", rule: RULE, url: PAGE, title: "Loading", parsed, outcome: null });
  assert.match(text, /^Read: show "some-show-123", address episode 5, no title episode, used 5$/m);
});
