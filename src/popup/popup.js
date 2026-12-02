import { REPO_URL } from "../lib/config.js";
import { pickEpisode } from "../lib/url-parser.js";
import { isLastEpisode, isPaused, LIST_STATUSES } from "../lib/progress.js";
import { bugReportText, describeOutcome } from "../lib/outcome.js";
import { recordedSentence } from "../lib/shortcut.js";

const app = document.getElementById("app");
const errorLine = document.getElementById("error");
const send = (message) => browser.runtime.sendMessage(message);

const STATUS_LABELS = {
  watching: "Watching",
  completed: "Completed",
  on_hold: "On hold",
  dropped: "Dropped",
  plan_to_watch: "Plan to watch",
};

let tabUrl = "";
let tabTitle = "";
let state = null;
let busy = false;
let error = "";
let showSearch = false;
let query = "";
let results = [];
let learned = null;
let confirmingRemove = false;
// A new season being added: null, "search" while an anime is picked, or {id, title, pageIs}
// once one is picked and the episode number is being asked.
let seasonPick = null;
// Set when the popup opened by itself right after an episode was recorded.
let justRecorded = null;
// The "What happened on this page" section keeps its state when the popup repaints.
let detailsOpen = false;
let copied = false;
let copiedTimer = null;
let browserLabel = "";

const RECORDED_MAX_AGE_MS = 5000;
const AUTO_CLOSE_MS = 4000;

// Closes the popup after a moment. Moving the pointer over it or pressing a key keeps it open.
function closeSoon() {
  const timer = setTimeout(() => window.close(), AUTO_CLOSE_MS);
  const keepOpen = () => clearTimeout(timer);
  document.addEventListener("pointermove", keepOpen, { once: true });
  document.addEventListener("keydown", keepOpen, { once: true });
}

async function readJustRecorded() {
  try {
    const res = await send({ type: "takeJustRecorded" });
    const found = res?.ok ? res.recorded : null;
    if (found && Date.now() - found.at <= RECORDED_MAX_AGE_MS) justRecorded = found;
  } catch {
    // Not having this line is fine.
  }
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function button(label, onclick, props = {}) {
  return el("button", { type: "button", textContent: label, onclick, disabled: busy, ...props });
}

async function load() {
  try {
    state = await send({ type: "getState", url: tabUrl, title: tabTitle });
    if (!state.ok) error = state.error;
  } catch {
    state = null;
    error = "Couldn't reach the extension. Close this and try again.";
  }
  paint();
}

async function act(fn) {
  busy = true;
  error = "";
  paint();
  try {
    const res = await fn();
    if (!res.ok) error = res.error;
    else if (res.result?.skip === "exceeds-total") {
      error = "That episode number is higher than the total on MyAnimeList.";
    } else if (res.result?.skip === "paused") {
      error = "This anime is on hold or dropped, so nothing was changed.";
    }
  } catch (e) {
    error = e.message ?? String(e);
  }
  busy = false;
  await load();
}

const candidateLabel = (c) =>
  `${c.title} · ${c.mediaType ? c.mediaType.toUpperCase() : "?"} · ${c.numEpisodes || "?"} eps`;

// onPick replaces what a click does. Without it, the anime becomes the match for the key.
function candidateList(items, key, onPick) {
  return el(
    "div",
    { className: "list" },
    ...items.map((c) =>
      button(candidateLabel(c), () =>
        onPick
          ? onPick(c)
          : act(async () => {
              const res = await send({ type: "selectMapping", key, malId: c.id });
              if (res.ok) {
                showSearch = false;
                results = [];
                query = "";
              }
              return res;
            }),
      ),
    ),
  );
}

function searchBox(key, onPick) {
  const input = el("input", {
    type: "search",
    placeholder: "Search MyAnimeList",
    value: query,
    disabled: busy,
    oninput: (e) => {
      query = e.target.value;
    },
  });
  const form = el(
    "form",
    {
      className: "row",
      onsubmit: (e) => {
        e.preventDefault();
        if (!query.trim()) return;
        act(async () => {
          const res = await send({ type: "search", query: query.trim() });
          if (res.ok) results = res.results;
          return res;
        });
      },
    },
    input,
    el("button", { type: "submit", textContent: "Search", disabled: busy }),
  );
  return el("div", {}, form, candidateList(results, key, onPick));
}

function renderUnconfirmed(s) {
  const key = s.key;
  return [
    el("h1", { textContent: "Which anime is this?" }),
    s.mapping?.candidates?.length
      ? candidateList(s.mapping.candidates, key)
      : el("p", { className: "muted", textContent: "No match found automatically." }),
    searchBox(key),
  ];
}

const REMOVE_VALUE = "__remove";

function statusSelect(key, listStatus, disabled) {
  const select = el("select", {
    disabled,
    onchange: (e) => {
      if (e.target.value === REMOVE_VALUE) {
        // Nothing is removed until you confirm.
        confirmingRemove = true;
        paint();
        return;
      }
      act(() => send({ type: "setStatus", key, status: e.target.value }));
    },
  });
  if (!listStatus) {
    select.append(new Option("Not on your list", "", true, true));
    select.options[0].disabled = true;
  }
  for (const value of LIST_STATUSES) select.append(new Option(STATUS_LABELS[value], value));
  if (listStatus) {
    const separator = new Option("──────────", "");
    separator.disabled = true;
    select.append(separator, new Option("Remove from your list…", REMOVE_VALUE));
  }
  select.value = listStatus?.status ?? "";
  return el("label", { className: "field" }, "Status", select);
}

const SCORE_LABELS = [
  "No score",
  "Appalling",
  "Horrible",
  "Very bad",
  "Bad",
  "Average",
  "Fine",
  "Good",
  "Very good",
  "Great",
  "Masterpiece",
];

// A score of 0 means no score.
function scoreSelect(key, listStatus, disabled) {
  const select = el("select", {
    disabled,
    onchange: (e) => act(() => send({ type: "setScore", key, score: Number(e.target.value) })),
  });
  select.append(new Option(SCORE_LABELS[0], "0"));
  for (let score = 10; score >= 1; score--) {
    select.append(new Option(`${score} ${SCORE_LABELS[score]}`, String(score)));
  }
  select.value = String(listStatus.score ?? 0);
  const nodes = [el("label", { className: "field" }, "Score", select)];
  if (listStatus.status === "completed" && !listStatus.score) {
    nodes.push(el("p", { className: "muted", textContent: "Finished it? Give it a score." }));
  }
  return nodes;
}

function removeConfirm(s, key) {
  return [
    el("p", {
      textContent: `Remove ${s.mapping.title} from your list? Your score and progress for it go too.`,
    }),
    el("div", { className: "row" },
      button("Remove", () => {
        confirmingRemove = false;
        return act(() => send({ type: "removeFromList", key }));
      }, { className: "primary" }),
      button("Keep it", () => {
        confirmingRemove = false;
        paint();
      }),
    ),
  ];
}

const linkButton = (label, onclick) =>
  el("button", { type: "button", className: "link", textContent: label, disabled: busy, onclick });

// An anime was chosen for a new season. Next comes the question of which of its episodes
// this page is.
function chooseSeason(s, anime) {
  seasonPick = { id: anime.id, title: anime.title, pageIs: s.pageIs ?? 1 };
  results = [];
  query = "";
  paint();
}

function cancelSeason() {
  seasonPick = null;
  results = [];
  query = "";
  paint();
}

function seasonFlow(s) {
  if (seasonPick === "search") {
    return [
      el("p", { textContent: "Which anime is this page from?" }),
      searchBox(s.key, (anime) => chooseSeason(s, anime)),
      linkButton("Cancel", cancelSeason),
    ];
  }
  const input = el("input", {
    type: "number",
    min: "1",
    step: "1",
    value: String(seasonPick.pageIs),
    disabled: busy,
    oninput: (e) => {
      seasonPick.pageIs = e.target.value;
    },
  });
  const save = () =>
    act(async () => {
      const res = await send({
        type: "addSeason",
        key: s.baseKey,
        malId: seasonPick.id,
        pageEpisode: s.siteEpisode,
        pageIs: Number(seasonPick.pageIs),
      });
      if (res.ok) seasonPick = null;
      return res;
    });
  return [
    el("p", {}, "This page is episode ", input, ` of ${seasonPick.title}.`),
    el("div", { className: "row" },
      button("Save", save, { className: "primary" }),
      button("Cancel", cancelSeason),
    ),
  ];
}

function pastEndAction(s, total) {
  const next = s.nextSeason;
  return [
    el("p", {
      textContent: `Episode ${s.episode} is past the end of ${s.mapping.title} (${total} episodes). Is this the next season?`,
    }),
    ...(next
      ? [el("div", { className: "row" },
          button(`Use ${next.title}`, () => chooseSeason(s, next), { className: "primary" }),
        )]
      : []),
    linkButton("Pick another anime", () => {
      showSearch = false;
      seasonPick = "search";
      paint();
    }),
  ];
}

// One area that holds the single most useful action for this page.
function mainAction({ s, key, episode, total, watched, hasEpisode, unclear, alreadyWatched }) {
  const setWatched = (episodes, force) => () =>
    act(() => send({ type: "setWatched", key, episodes, force }));
  if (s.pastEnd) return pastEndAction(s, total);
  const noData = !s.anime;
  const status = s.anime?.listStatus?.status;
  if (!noData && isPaused(status)) {
    let next = Math.max(hasEpisode ? episode : 0, s.mapping.pausedEpisode ?? 0);
    if (total > 0) next = Math.min(next, total);
    return [
      el("p", {
        textContent:
          status === "on_hold"
            ? "You've got this anime on hold. Pick it back up?"
            : "You dropped this anime. Pick it back up?",
      }),
      el("div", { className: "row" },
        button(
          next > 0 ? `Set to watching and record episode ${next}` : "Set to watching",
          () => act(() => send({ type: "resume", key, episode: hasEpisode ? episode : null })),
          { className: "primary" },
        ),
      ),
    ];
  }
  if (!noData && isLastEpisode({ episode: hasEpisode ? episode : null, total, watched })) {
    return [
      el("p", { textContent: "This is the last episode." }),
      el("div", { className: "row" },
        button("Mark as completed", setWatched(total, false), { className: "primary" }),
      ),
    ];
  }
  if (hasEpisode) {
    return [
      el("div", { className: "row" },
        button(
          alreadyWatched ? `Episode ${episode} already watched` : `Mark episode ${episode} watched`,
          setWatched(episode, false),
          { className: "primary", disabled: busy || noData || alreadyWatched },
        ),
      ),
    ];
  }
  if (unclear) return [el("p", { className: "muted", textContent: "Can't tell which episode this page is." })];
  return [];
}

function renderConfirmed(s) {
  const { source } = s.parsed;
  // The key, the episode and the counts are all for the part of the show this page is in.
  const { key, episode } = s;
  const total = s.anime?.numEpisodes || s.mapping.numEpisodes || 0;
  const watched = s.anime?.listStatus?.num_episodes_watched ?? 0;
  // The background applies the change to the count as it is when the message arrives.
  const adjustWatched = (delta) => () => act(() => send({ type: "adjustWatched", key, delta }));
  const noData = !s.anime;
  const hasEpisode = episode !== null && !(total > 0 && episode > total);
  const unclear = source !== "none" && !hasEpisode;
  const alreadyWatched = hasEpisode && !noData && episode <= watched;
  return [
    el("h1", {}, el("a", {
      href: `https://myanimelist.net/anime/${s.mapping.malId}`,
      target: "_blank",
      rel: "noopener",
      textContent: s.mapping.title,
    })),
    el("p", { textContent: `Watched ${watched} / ${total || "?"}` }),
    ...(s.season.index > 0
      ? [el("p", { className: "muted", textContent: `Episode ${s.siteEpisode} on this website.` })]
      : []),
    noData
      ? el("p", { className: "muted", textContent: "List status: unknown" })
      : statusSelect(key, s.anime.listStatus, busy),
    ...(s.anime?.listStatus ? scoreSelect(key, s.anime.listStatus, busy) : []),
    ...(confirmingRemove && s.anime?.listStatus
      ? removeConfirm(s, key)
      : seasonPick
        ? seasonFlow(s)
        : [
            ...mainAction({ s, key, episode, total, watched, hasEpisode, unclear, alreadyWatched }),
            el(
              "div",
              { className: "row" },
              button("−1", adjustWatched(-1), { disabled: busy || noData || watched <= 0 }),
              button("+1", adjustWatched(1), { disabled: busy || noData }),
            ),
          ]),
    ...(source === "none"
      ? [el("p", { className: "muted", textContent: "This site can't be tracked automatically." })]
      : []),
    ...(showSearch ? [searchBox(key)] : []),
    el(
      "div",
      { className: "links" },
      ...(showSearch
        ? []
        : [
            linkButton("Wrong anime?", () => {
              showSearch = true;
              paint();
            }),
          ]),
      ...(!seasonPick && s.siteEpisode != null && s.siteEpisode > s.season.from && !s.pastEnd
        ? [
            linkButton("New season from this episode?", () => {
              showSearch = false;
              seasonPick = "search";
              paint();
            }),
          ]
        : []),
      ...(s.season.index > 0 && s.season.index === s.season.count - 1
        ? [linkButton("Undo the season split", () => act(() => send({ type: "removeSeason", key: s.baseKey })))]
        : []),
    ),
  ];
}

function teachSection(s) {
  const nodes = [];
  if (!s.teach) {
    nodes.push(
      el("p", { textContent: "Is this an anime site? Open episode 1 of any anime here, then click this." }),
      button(
        "This is episode 1",
        () => act(() => send({ type: "teachStart", url: tabUrl, title: tabTitle })),
        { className: "primary" },
      ),
    );
  } else {
    nodes.push(
      el("p", { textContent: "Now open episode 2 of the same anime and click this." }),
      button(
        "This is episode 2",
        async () => {
          await act(async () => {
            const res = await send({ type: "teachFinish", url: tabUrl, title: tabTitle });
            if (res.ok) learned = res;
            return res;
          });
        },
        { className: "primary" },
      ),
      el("button", {
        type: "button",
        className: "link",
        textContent: "Start over",
        disabled: busy,
        onclick: () => act(() => send({ type: "teachCancel" })),
      }),
    );
  }
  return [el("div", { className: "teach" }, ...nodes)];
}

const LEARNED_SENTENCES = {
  url: "The episode number is in the address.",
  title: "The episode number is in the tab title.",
  none: "This site doesn't show the episode number in the address or the tab title. Use the buttons here to update your list.",
};

function renderLearned() {
  return [
    el("p", { textContent: LEARNED_SENTENCES[learned.episodeFrom] ?? LEARNED_SENTENCES.none }),
    el("p", { className: "muted" }, "Address: ", el("code", { textContent: learned.rule.url })),
  ];
}

function renderUntracked(s) {
  if (!/^https?:/i.test(tabUrl)) {
    return [el("p", { textContent: "NextEp keeps track of the anime episodes you watch. There's nothing to track on this page." })];
  }
  const nodes = [];
  if (s.hostHasRule) {
    nodes.push(el("h1", { textContent: "This page doesn't match the rule for this site." }));
  } else {
    nodes.push(
      el("p", {
        textContent: s.generic
          ? "This looks like an anime episode page, but this site isn't enabled yet."
          : "NextEp keeps track of the anime episodes you watch. This site hasn't been added yet.",
      }),
    );
  }
  if (s.generic) {
    nodes.push(
      el("p", {
        className: "muted",
        textContent: `Detected "${s.generic.slug}", episode ${s.generic.episode}.`,
      }),
      button(
        `Enable on ${s.generic.host}`,
        () => act(() => send({ type: "enableSite", url: tabUrl })),
        { className: "primary" },
      ),
    );
  }
  nodes.push(...teachSection(s));
  return nodes;
}

// The browser's name and version, for a bug report.
async function readBrowser() {
  try {
    const info = await browser.runtime.getBrowserInfo();
    return `${info.name} ${info.version}`;
  } catch {
    const found = /(Firefox|Waterfox)\/([\d.]+)/.exec(navigator.userAgent);
    return found ? `${found[1]} ${found[2]}` : "";
  }
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = el("textarea", { value: text });
    document.body.append(area);
    area.select();
    const done = document.execCommand("copy");
    area.remove();
    if (!done) throw new Error("Copying failed.");
  }
}

async function copyDetails(s) {
  const text = bugReportText({
    version: browser.runtime.getManifest().version,
    browser: browserLabel,
    rule: s.rule,
    url: tabUrl,
    title: tabTitle,
    parsed: s.parsed,
    outcome: s.outcome,
    total: s.siteLimit ?? 0,
    season: s.season,
    siteEpisode: s.siteEpisode,
  });
  try {
    await writeClipboard(text);
  } catch {
    error = "Couldn't copy the details.";
    paint();
    return;
  }
  copied = true;
  paint();
  clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    copied = false;
    paint();
  }, 3000);
}

function readLine(s) {
  const { episode, fromTitle } = pickEpisode(s.parsed, s.siteLimit ?? 0);
  if (episode === null || episode === undefined) return "Read from this page: no episode number";
  return `Read from this page: episode ${episode} (from the ${fromTitle ? "tab title" : "address"})`;
}

// A collapsed section that says what was read from the page and why the last visit did or
// didn't record anything, with a button that copies the details for a bug report.
function happenedSection(s) {
  const lines = s.parsed
    ? [el("p", { textContent: readLine(s) }), el("p", { textContent: describeOutcome(s.outcome) })]
    : [el("p", { textContent: "This page's address doesn't match the rule for this website." })];
  const details = el(
    "details",
    { className: "happened", open: detailsOpen },
    el("summary", { textContent: "What happened on this page" }),
    ...lines,
    button("Copy details for a bug report", () => copyDetails(s)),
    ...(copied
      ? [el("p", { className: "muted", textContent: "Copied. Paste it into your report." })]
      : []),
    el("p", { className: "muted", textContent: "The website's name is left out." }),
  );
  details.addEventListener("toggle", () => {
    detailsOpen = details.open;
  });
  return details;
}

function paint() {
  errorLine.hidden = !error;
  errorLine.textContent = error;
  if (!state?.ok) {
    app.replaceChildren();
    return;
  }
  let nodes;
  if (!state.signedIn) {
    nodes = [
      el("p", { textContent: "Sign in to MyAnimeList to start tracking." }),
      button("Open settings", () => {
        browser.runtime.openOptionsPage();
        window.close();
      }, { className: "primary" }),
    ];
  } else if (!state.parsed) nodes = renderUntracked(state);
  else if (state.mapping?.confirmed && state.mapping.malId) nodes = renderConfirmed(state);
  else nodes = renderUnconfirmed(state);

  if (state.signedIn && (state.parsed || (state.hostHasRule && /^https?:/i.test(tabUrl)))) {
    nodes.push(happenedSection(state));
  }

  if (learned) nodes.unshift(...renderLearned());

  // Shown whatever the popup is showing, because a page that isn't tracked has no show to match.
  if (justRecorded) {
    const text = justRecorded.text ?? recordedSentence(justRecorded.count, justRecorded.completed);
    nodes.unshift(el("p", { className: "recorded", textContent: text }));
  }

  if (state.apiError) {
    error ||= state.apiError;
    errorLine.hidden = false;
    errorLine.textContent = error;
  }
  app.replaceChildren(...nodes);
}

document.getElementById("footer").append(
  el("button", {
    type: "button",
    className: "link",
    textContent: "Settings",
    onclick: () => {
      browser.runtime.openOptionsPage();
      window.close();
    },
  }),
  el("a", {
    href: `${REPO_URL}/issues/new/choose`,
    target: "_blank",
    rel: "noopener",
    textContent: "Report a problem",
  }),
);

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
tabUrl = tab?.url ?? "";
tabTitle = tab?.title ?? "";
browserLabel = await readBrowser();
await readJustRecorded();
await load();
if (justRecorded) closeSoon();
