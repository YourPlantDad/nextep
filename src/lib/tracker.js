import { candidateQueries, exactMatches, truncateQuery, usableTitleName } from "./title-match.js";
import { computeUpdate, isPaused, LIST_STATUSES } from "./progress.js";
import { pickEpisode } from "./url-parser.js";

const SEARCH_FIELDS = "alternative_titles,num_episodes,media_type,start_season";
const DETAIL_FIELDS = "num_episodes,my_list_status,alternative_titles,media_type";

const toCandidate = (n) => ({
  id: n.id,
  title: n.title,
  mediaType: n.media_type,
  numEpisodes: n.num_episodes ?? 0,
});

const SKIP_CODES = { paused: "on-hold", "exceeds-total": "exceeds-total", "not-ahead": "not-ahead" };

// What the result of recording a step says about the page.
function stepResult(result) {
  if (result.pending) return { code: "needs-confirm" };
  if (result.updated) return { code: "recorded", count: result.count };
  const code = SKIP_CODES[result.skip];
  if (code === "exceeds-total") return { code, total: result.numEpisodes };
  if (code) return { code };
  return { code: "failed", message: `Not recorded (${result.skip}).` };
}

// These say little. They don't replace a result for the same episode that says more.
const WEAK_CODES = new Set(["same-episode", "waiting-for-title", "paused"]);
const TRANSIENT_CODES = new Set(["signed-out", "paused", "failed", "no-episode", "waiting-for-title"]);

const MESSAGE_MAX = 200;

export function createTracker({ store, api, emit: rawEmit = () => {}, now = Date.now }) {
  const confirmEmitted = new Set();

  // Tells the caller what happened. A failing listener never breaks tracking.
  async function emit(event) {
    try {
      await rawEmit(event);
    } catch (e) {
      console.error("NextEp: event listener failed:", e);
    }
  }
  let queue = Promise.resolve();

  async function searchFor(candidate) {
    try {
      return await api.search(truncateQuery(candidate.text), { limit: 10, fields: SEARCH_FIELDS });
    } catch (e) {
      // MyAnimeList rejected this query, so leave the show unmatched and let the user pick.
      // Any other error is thrown before a mapping is stored, so the next visit tries again.
      if (e.status !== 400) throw e;
      return [];
    }
  }

  async function resolveMapping(key, slug, rawTitleName) {
    const candidates = candidateQueries(slug, usableTitleName(slug, rawTitleName));
    let lastResults = [];
    let multiple = [];
    for (const candidate of candidates.filter((c) => c.auto)) {
      const nodes = await searchFor(candidate);
      // Compare against the full text, not the cut one, so long titles can match.
      const exact = exactMatches(candidate.text, nodes);
      if (exact.length === 1) {
        const [node] = exact;
        await store.setMapping(key, {
          malId: node.id,
          title: node.title,
          numEpisodes: node.num_episodes ?? 0,
          confirmed: true,
          candidates: [],
        });
        await emit({ type: "tracking", key, title: node.title });
        return;
      }
      if (exact.length > 1) multiple = exact;
      if (nodes.length > 0) lastResults = nodes;
    }
    // The shorter guesses only help fill the list, and only if nothing else found anything.
    if (multiple.length === 0 && lastResults.length === 0) {
      for (const candidate of candidates.filter((c) => !c.auto)) {
        const nodes = await searchFor(candidate);
        if (nodes.length > 0) lastResults = nodes;
      }
    }

    const pool = multiple.length > 0 ? multiple : lastResults;
    const [best] = pool;
    await store.setMapping(key, {
      malId: best?.id ?? null,
      title: best?.title,
      numEpisodes: best?.num_episodes ?? 0,
      confirmed: false,
      candidates: pool.slice(0, 5).map(toCandidate),
    });
    await emit({ type: "unsure", key });
  }

  // Keeps the last list status read from MAL on the mapping, for the badge, and keeps
  // `paused` in step with it. pausedAtLeast raises the episode waiting to be recorded.
  // clearRecorded drops the "recorded" mark, for changes the user made by hand.
  async function recordList(key, status, watched, { pausedAtLeast = 0, clearRecorded = false } = {}) {
    if (!key) return;
    const mapping = await store.getMapping(key);
    if (!mapping) return;
    const next = { ...mapping, listStatus: status ? { status, watched } : null };
    if (clearRecorded) delete next.lastRecorded;
    if (isPaused(status)) {
      next.paused = status;
      const episode = Math.max(mapping.pausedEpisode ?? 0, pausedAtLeast);
      if (episode > 0) next.pausedEpisode = episode;
    } else {
      delete next.paused;
      delete next.pausedEpisode;
    }
    await store.setMapping(key, next);
  }

  async function applyProgressNow(malId, n, { force = false, silent = false, key, pageEpisode, context } = {}) {
    const node = await api.details(malId, "num_episodes,my_list_status");
    const numEpisodes = node.num_episodes ?? 0;
    const title = node.title ?? `Anime ${malId}`;
    const current = node.my_list_status;
    const plan = computeUpdate({
      listStatus: current,
      numEpisodes,
      watched: n,
      force,
    });
    if (plan.skip) {
      // An episode above the total can't be recorded later, so a paused show doesn't keep it.
      const fits = !(numEpisodes > 0 && n > numEpisodes);
      await recordList(key, current?.status, current?.num_episodes_watched ?? 0, {
        pausedAtLeast: plan.skip === "paused" && fits ? n : 0,
      });
      if (plan.skip === "exceeds-total" && !silent) {
        await emit({ type: "exceeds-total", key, episode: n, total: numEpisodes });
      }
      return { updated: false, skip: plan.skip, numEpisodes };
    }
    const listStatus = await api.updateStatus(malId, plan.body);
    await recordList(key, plan.body.status ?? current?.status, plan.body.num_watched_episodes, {
      clearRecorded: force,
    });
    const count = plan.body.num_watched_episodes ?? current?.num_episodes_watched ?? 0;
    if (!silent) {
      if (key && pageEpisode != null) {
        const mapping = await store.getMapping(key);
        if (mapping) {
          await store.setMapping(key, { ...mapping, lastRecorded: { pageEpisode, count, at: now() } });
        }
      }
      await emit({
        type: "recorded",
        key,
        title,
        count,
        total: numEpisodes,
        completed: plan.body.status === "completed",
        context,
      });
    }
    return { updated: true, numEpisodes, listStatus, count };
  }

  async function resumeNow(key, episode) {
    const mapping = await store.getMapping(key);
    if (!mapping?.malId) throw new Error("No anime selected for this show.");
    const node = await api.details(mapping.malId, "num_episodes,my_list_status");
    const total = node.num_episodes ?? 0;
    const current = node.my_list_status?.num_episodes_watched ?? 0;
    let count = Math.max(current, mapping.pausedEpisode ?? 0, episode ?? 0);
    if (total > 0) count = Math.min(count, total);
    // Reaching the total completes the show, same as everywhere else.
    const status = total > 0 && count === total ? "completed" : "watching";
    const listStatus = await api.updateStatus(mapping.malId, {
      status,
      num_watched_episodes: count,
    });
    await recordList(key, status, count, { clearRecorded: true });
    return { updated: true, numEpisodes: total, listStatus };
  }

  // Applies a change to the count as it is now, not as a page read it earlier.
  async function adjustWatchedNow(key, delta) {
    const mapping = await store.getMapping(key);
    if (!mapping?.malId) throw new Error("No anime selected for this show.");
    const node = await api.details(mapping.malId, "num_episodes,my_list_status");
    const total = node.num_episodes ?? 0;
    const current = node.my_list_status?.num_episodes_watched ?? 0;
    let target = Math.max(0, current + delta);
    if (total > 0) target = Math.min(target, total);
    if (target === current) return { updated: false, skip: "unchanged", numEpisodes: total };
    return applyProgressNow(mapping.malId, target, { force: true, silent: true, key });
  }

  async function setStatusNow(key, status) {
    if (!LIST_STATUSES.includes(status)) throw new Error("That isn't a list status.");
    const mapping = await store.getMapping(key);
    if (!mapping?.malId) throw new Error("No anime selected for this show.");
    const node = await api.details(mapping.malId, "num_episodes,my_list_status");
    const total = node.num_episodes ?? 0;
    const body = { status };
    if (status === "completed" && total > 0) body.num_watched_episodes = total;
    const listStatus = await api.updateStatus(mapping.malId, body);
    const watched = body.num_watched_episodes ?? node.my_list_status?.num_episodes_watched ?? 0;
    await recordList(key, status, watched, { clearRecorded: true });
    return { updated: true, numEpisodes: total, listStatus };
  }

  // Only the score is sent. A PATCH for an anime that isn't on the list would add it, so that
  // is checked first. Nothing is recorded and no event is emitted.
  async function setScoreNow(key, score) {
    if (!Number.isInteger(score) || score < 0 || score > 10) {
      throw new Error("The score must be a whole number from 0 to 10.");
    }
    const mapping = await store.getMapping(key);
    if (!mapping?.malId) throw new Error("No anime selected for this show.");
    const node = await api.details(mapping.malId, "num_episodes,my_list_status");
    if (!node.my_list_status) throw new Error("Add the anime to your list first.");
    const listStatus = await api.updateStatus(mapping.malId, { score });
    return { updated: true, listStatus };
  }

  async function removeFromListNow(key) {
    const mapping = await store.getMapping(key);
    if (!mapping?.malId) throw new Error("No anime selected for this show.");
    await api.removeStatus(mapping.malId);
    // The mapping stays. Only the cached list state goes.
    const next = { ...mapping, listStatus: null };
    delete next.lastRecorded;
    delete next.paused;
    delete next.pausedEpisode;
    await store.setMapping(key, next);
  }

  async function noteListStatusNow(key, listStatus) {
    await recordList(key, listStatus?.status, listStatus?.num_episodes_watched ?? 0);
  }

  async function markWatched(key, n, extra = {}) {
    const mapping = await store.getMapping(key);
    if (mapping.malId === null || !mapping.confirmed) {
      await store.setMapping(key, {
        ...mapping,
        pendingEpisode: Math.max(mapping.pendingEpisode ?? 0, n),
      });
      if (!confirmEmitted.has(key)) {
        confirmEmitted.add(key);
        await emit({ type: "needs-confirm", key });
      }
      return { pending: true };
    }
    return applyProgressNow(mapping.malId, n, { key, ...extra });
  }

  // trigger says what changed: "url" is a bare address change, "title" is a loaded or
  // changed title. The tab title is still the old page's right after an address change.
  // Stores what a visit came to. A weak result keeps a stronger one for the same episode.
  // sameAs is the episode to compare, for results that don't carry one.
  async function noteOutcome(key, outcome, sameAs = outcome.episode) {
    if (WEAK_CODES.has(outcome.code) && sameAs != null) {
      const old = await store.getOutcome(key);
      if (old && old.episode === sameAs && !TRANSIENT_CODES.has(old.code)) return;
    }
    await store.setOutcome(key, outcome);
  }

  // The visit can't tell the episode yet, because the tab title is still the old page's.
  async function noteWaiting(key, trigger, prev, staleEpisode) {
    await noteOutcome(
      key,
      {
        at: now(),
        trigger,
        source: "title",
        episode: null,
        previous: prev?.episode ?? null,
        code: "waiting-for-title",
      },
      staleEpisode ?? null,
    );
  }

  async function visit(parsed, trigger = "title", context) {
    const { slug, key, titleName, source } = parsed;
    // The episode this page counts as, and where it came from, for the stored result.
    const describe = (picked, prev) => ({
      at: now(),
      trigger,
      source: picked.episode == null ? "none" : picked.fromTitle ? "title" : "url",
      episode: picked.episode ?? null,
      previous: prev?.episode ?? null,
    });

    // MyAnimeList refused a request a moment ago. Only this automatic path waits.
    if (now() < api.pausedUntil()) {
      if (source !== "none") {
        const picked = pickEpisode(parsed, 0);
        const stale = picked.fromTitle && trigger === "url";
        const shown = stale ? { episode: null, fromTitle: true } : picked;
        const prev = await store.getLastSeen(key);
        await noteOutcome(
          key,
          { ...describe(shown, prev), code: "paused", until: api.pausedUntil() },
          picked.episode,
        );
      }
      return;
    }
    if (source === "none") {
      // Nothing to count. Just make sure the show has a mapping.
      if (await store.isSignedIn()) {
        await ensureMappingNow(key, slug, trigger === "title" ? titleName : null);
      }
      await noteOutcome(key, { ...describe({ episode: null }, null), code: "no-episode" });
      return;
    }
    const prev = await store.getLastSeen(key);
    if (source === "title" && trigger === "url") {
      await noteWaiting(key, trigger, prev, parsed.titleEpisode);
      return;
    }

    const known = await store.getMapping(key);
    const total = known?.malId ? (known.numEpisodes ?? 0) : 0;
    const picked = pickEpisode(parsed, total);
    const { episode, fromTitle } = picked;
    if (episode === null || episode === undefined) {
      // Unknown episode: record nothing, but the title can still name the show.
      if (source === "url" && trigger === "title" && !known && (await store.isSignedIn())) {
        await ensureMappingNow(key, slug, titleName);
      }
      if (fromTitle && trigger === "url") await noteWaiting(key, trigger, prev, null);
      else await noteOutcome(key, { ...describe(picked, prev), code: "no-episode" });
      return;
    }
    if (fromTitle && trigger === "url") {
      await noteWaiting(key, trigger, prev, episode);
      return;
    }

    await store.setLastSeen(key, { episode, at: now() });
    const record = (code, extra) => noteOutcome(key, { ...describe(picked, prev), code, ...extra });
    try {
      if (!(await store.isSignedIn())) {
        await record("signed-out");
        return;
      }
      const step = Boolean(prev) && episode === prev.episode + 1;
      if (!known) {
        // With a title template, the title that follows the page load names the show better.
        // A step still needs the mapping now, so that one goes by the slug alone.
        const waitForTitle = parsed.hasTitleTemplate && trigger === "url" && !step;
        if (!waitForTitle) {
          await ensureMappingNow(key, slug, trigger === "title" ? titleName : null);
        }
      }
      if (step) {
        const { code, ...extra } = stepResult(
          await markWatched(key, prev.episode, { pageEpisode: episode, context }),
        );
        await record(code, extra);
      } else {
        await record(!prev ? "first-visit" : episode === prev.episode ? "same-episode" : "not-next");
      }
    } catch (e) {
      // The step wasn't recorded, so the next event for this page has to count as one again.
      if (prev) await store.setLastSeen(key, prev);
      else await store.clearLastSeen(key);
      try {
        await record("failed", { message: String(e?.message ?? e).slice(0, MESSAGE_MAX) });
      } catch {
        // The original error matters more.
      }
      throw e;
    }
  }

  async function ensureMappingNow(key, slug, titleName) {
    if (!(await store.getMapping(key))) await resolveMapping(key, slug, titleName);
  }

  async function selectMappingNow(key, malId) {
    const node = await api.details(malId, DETAIL_FIELDS);
    const existing = await store.getMapping(key);
    await store.setMapping(key, {
      malId: node.id,
      title: node.title,
      numEpisodes: node.num_episodes ?? 0,
      confirmed: true,
      candidates: [],
    });
    if (existing?.pendingEpisode) {
      const result = await applyProgressNow(node.id, existing.pendingEpisode, { key, silent: true });
      // The page was waiting for this choice, so its result is known now.
      const old = await store.getOutcome(key);
      if (old?.code === "needs-confirm") await store.setOutcome(key, { ...old, at: now(), ...stepResult(result) });
      return result;
    }
    return null;
  }

  // Everything public goes through one queue so read-modify-write steps on storage
  // can't interleave. The *Now functions call each other directly and never go back
  // through the queue, which would deadlock.
  function enqueue(fn) {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  }

  return {
    handleVisit: (parsed, trigger, context) => enqueue(() => visit(parsed, trigger, context)),
    ensureMapping: (key, slug, titleName) =>
      enqueue(() => ensureMappingNow(key, slug, titleName)),
    applyProgress: (malId, n, options) => enqueue(() => applyProgressNow(malId, n, options)),
    selectMapping: (key, malId) => enqueue(() => selectMappingNow(key, malId)),
    resume: (key, episode) => enqueue(() => resumeNow(key, episode)),
    adjustWatched: (key, delta) => enqueue(() => adjustWatchedNow(key, delta)),
    clearListState: () => enqueue(() => store.clearListState()),
    setStatus: (key, status) => enqueue(() => setStatusNow(key, status)),
    setScore: (key, score) => enqueue(() => setScoreNow(key, score)),
    removeFromList: (key) => enqueue(() => removeFromListNow(key)),
    noteListStatus: (key, listStatus) => enqueue(() => noteListStatusNow(key, listStatus)),
  };
}
