import { pickEpisode } from "./url-parser.js";

const pad = (n) => String(n).padStart(2, "0");

// Local time, hours and minutes.
function clock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const NOTHING_SEEN = "Nothing seen yet for this page.";

// One plain sentence for what the last visit to a page came to.
// The episode that would be recorded is the one before the page's, so it is `previous`.
export function describeOutcome(outcome) {
  if (!outcome) return NOTHING_SEEN;
  const { code, episode, previous, count, total, until, message } = outcome;
  const toRecord = previous ?? episode;
  switch (code) {
    case "recorded":
      return `Recorded episode ${count ?? toRecord}.`;
    case "first-visit":
      return "This is the first episode seen for this anime here. The next one will count.";
    case "same-episode":
      return "Same episode as before, so nothing to record.";
    case "not-next":
      return `Went from episode ${previous} to episode ${episode}. Only the very next episode counts.`;
    case "not-ahead":
      return `Your list is already at episode ${toRecord} or further.`;
    case "on-hold":
      return "This anime is on hold or dropped, so nothing was changed.";
    case "exceeds-total":
      return total > 0
        ? `Episode ${toRecord} is higher than this anime's ${total} episodes.`
        : `Episode ${toRecord} is higher than this anime's total.`;
    case "needs-confirm":
      return "Pick the right anime first. The episode is kept until then.";
    case "no-episode":
      return "No episode number was found on this page.";
    case "waiting-for-title":
      return "Waiting for the tab title to load.";
    case "signed-out":
      return "You're not signed in.";
    case "paused":
      return until
        ? `MyAnimeList refused requests a moment ago. Automatic updates start again at ${clock(until)}.`
        : "MyAnimeList refused requests a moment ago. Automatic updates wait for a while.";
    case "failed":
      return message ? `Something went wrong: ${message}` : "Something went wrong.";
    default:
      return NOTHING_SEEN;
  }
}

// These words say nothing about a site or a show, so they stay readable.
const KEPT_WORDS = new Set(["episode", "ep", "eps", "season", "part"]);

// The title with every word turned into x's of the same length, so it can be shared
// without the website's or the show's name. Digits, spaces and punctuation stay.
export function titleShape(title) {
  return String(title ?? "").replace(/[\p{L}\p{M}]+/gu, (word) => {
    if (KEPT_WORDS.has(word.toLowerCase())) return word;
    const letters = [...word];
    const first = letters[0] !== letters[0].toLowerCase() ? "X" : "x";
    return first + "x".repeat(letters.length - 1);
  });
}

const EPISODE_FROM = { url: "the address", title: "the tab title", none: "nowhere" };

// The page's address with the website replaced, so the report doesn't name it.
function maskedAddress(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//example.tv${u.pathname}${u.search}`;
  } catch {
    return null;
  }
}

// Plain text for a bug report. It leaves out the website's name.
// rule is {url, title?, episodeFrom}, parsed is what the rule read from the page, and total
// is the highest episode the show can have on the site, when it is known. season is
// {index, offset} for the part the page is in, and siteEpisode is the page's episode.
export function bugReportText({ version, browser, rule, url, title, parsed, outcome, total = 0, season, siteEpisode }) {
  const lines = [`NextEp ${version}${browser ? `, ${browser}` : ""}`];
  if (rule) {
    const from = EPISODE_FROM[rule.episodeFrom] ?? "nowhere";
    const titlePart = rule.title ? `, title ${rule.title}` : "";
    lines.push(`Rule: address ${rule.url}${titlePart}, episode from ${from}`);
  }
  const address = maskedAddress(url);
  if (address) lines.push(`Page: ${address}`);
  if (title) lines.push(`Title shape: ${titleShape(title)}`);
  if (parsed) {
    const parts = [`show "${parsed.slug}"`];
    if (parsed.urlEpisode != null) parts.push(`address episode ${parsed.urlEpisode}`);
    if (parsed.titleEpisode != null) parts.push(`title episode ${parsed.titleEpisode}`);
    else if (rule?.title) parts.push("no title episode");
    const used = pickEpisode(parsed, total).episode;
    parts.push(`used ${used ?? "none"}`);
    lines.push(`Read: ${parts.join(", ")}`);
  } else {
    lines.push("Read: nothing, the address doesn't match the rule");
  }
  if (season?.index > 0 && siteEpisode != null) {
    lines.push(
      `Season: episode ${siteEpisode} here is episode ${siteEpisode - season.offset} of part ${season.index + 1}`,
    );
  }
  if (outcome?.previous != null) lines.push(`Before: episode ${outcome.previous}`);
  lines.push(`Result: ${outcome ? describeOutcome(outcome) : "nothing seen yet for this page"}`);
  return lines.join("\n");
}
