import { isPaused } from "./progress.js";

// Uses only what's stored, so it never needs a MyAnimeList call. The order is "!", "?" (not
// confirmed), "II", the check mark, "?" (the page is past the end of the anime), then "end".
// The check mark means this page's episode was just recorded.
// episode is the page's episode on the site. listEpisode is the same episode counted in the
// mapping's anime, for a page in a later part of a show. It is the same number when not given.
export function badgeText({ signedIn, parsed, mapping, episode, listEpisode = episode }) {
  if (!parsed) return "";
  if (!signedIn) return "!";
  if (!mapping || !mapping.confirmed || mapping.malId === null) return "?";
  if (isPaused(mapping.paused)) return "II";
  if (episode != null && mapping.lastRecorded?.pageEpisode === episode) return "✓";
  const total = mapping.numEpisodes ?? 0;
  if (total > 0 && listEpisode != null && listEpisode > total) return "?";
  if (total > 0 && listEpisode === total && mapping.listStatus?.status !== "completed") return "end";
  return "";
}
