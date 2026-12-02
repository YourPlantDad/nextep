// Some sites count episodes straight through several seasons. A show's episodes can be split
// into parts. Part 1 is the show's own mapping. A further part is {from, offset, key}: from
// site episode `from` on, the part's anime is another one, and site episode N is its episode
// N - offset. Each further part has its own mapping record under `key`.
// Everything here is pure, so it runs in Node.

// A slug can't contain "#", so a part's key never clashes with a show's.
export const seasonKey = (baseKey, n) => `${baseKey}#${n}`;

// The part a site episode belongs to. Index 0 is the show's own mapping.
export function partFor(baseKey, baseMapping, siteEpisode) {
  const seasons = baseMapping?.seasons ?? [];
  let index = 0;
  if (siteEpisode != null) {
    seasons.forEach((season, i) => {
      if (siteEpisode >= season.from) index = i + 1;
    });
  }
  if (index === 0) return { index: 0, key: baseKey, from: 1, offset: 0 };
  const { key, from, offset } = seasons[index - 1];
  return { index, key, from, offset };
}

// The episode of the part's anime that a site episode is.
export const listEpisode = (siteEpisode, part) => siteEpisode - part.offset;

// The highest site episode the known parts cover, or 0 when the last part's total is unknown.
// parts is [{offset, numEpisodes}], in order.
export function siteEnd(parts) {
  const last = parts.at(-1);
  if (!last || !(last.numEpisodes > 0)) return 0;
  return last.offset + last.numEpisodes;
}

// Which episode of a new part this page probably is, going by where the last part ends.
export function defaultPageIs({ lastPart, lastPartTotal, pageEpisode }) {
  if (!(lastPartTotal > 0)) return 1;
  const guess = pageEpisode - (lastPart.offset + lastPartTotal);
  return guess >= 1 ? guess : 1;
}

// Works out where a new part starts. parts is [{from, offset}], in order, and only the last
// one matters. Returns {from, offset} or {error}.
export function planNewPart({ parts, pageEpisode, pageIs }) {
  if (!Number.isInteger(pageIs) || pageIs < 1) {
    return { error: "The episode number must be a whole number, 1 or higher." };
  }
  const offset = pageEpisode - pageIs;
  const from = offset + 1;
  const last = parts.at(-1);
  if (last && from <= last.from) {
    return { error: "A new season has to start after the one before it." };
  }
  return { from, offset };
}
