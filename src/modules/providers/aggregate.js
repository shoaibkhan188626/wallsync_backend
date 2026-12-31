import { normalizeUrlKey } from "./interleave.js";
import {
  isCategoryRelevant,
  isRelevantToQuery,
  queryTokens,
} from "./relevance.js";

// Museum-collection providers: valuable, but their popular feeds
// (portrait paintings, manuscripts, artefacts) dominated the All
// feed on-device when photographic providers were slow/down.
// In popular mode they are interleaved last and capped per page
// whenever photographic providers contributed. The cap is a
// share of the page actually assembled (museum <= 25% of
// photo + museum), not of the requested pageSize: capping at
// ceil(20 * 0.25) = 5 beside only 3 photographic items made a
// short page that was 62.5% museum.
export const MUSEUM_PROVIDERS = new Set(["artic", "smithsonian"]);
export const MUSEUM_PAGE_SHARE = 0.15; // 3 of 20: paintings/busts season the All feed, never lead it
import { seedPageOffset, seededShuffle } from "./seed.js";
import {
  classifyCandidates,
  FILTER_OVERFETCH_MULTIPLIER,
  MAX_COLOR_EXTRACTIONS,
  MAX_PER_PROVIDER_FILTERED,
} from "./colorFilter.js";
import {
  lookupKnownColor,
  populateDominantColor,
} from "../color/dominantColor.js";
import { normalizeHexColor } from "../color/colorMath.js";
import {
  CURSOR_STATE_TTL_SECONDS,
  cursorFingerprint,
  decodeCursor,
  encodeCursor,
  CursorStoreUnavailableError,
  encodeTokenCursor,
  hashString,
  InvalidCursorError,
  MAX_CURSOR_LENGTH,
  parseTokenCursor,
  validateCursorState,
} from "./cursor.js";
import {
  CacheReadError,
  getCachedJsonStrict,
  setCachedJsonStrict,
} from "../../infrastructure/cache/kvCache.js";
import { getActiveAdapters, getProviderAdapter, isProviderConfigured } from "./adapters.js";
import { CATEGORY_PROVIDER_ALLOWLIST, SUPPORTED_PROVIDERS } from "../../shared/constants.js";

// Latency budget (live testing 2026-12-15): the app times requests
// out at 12s, but a discover request took 16-29s when slow
// providers hit their 8s timeout (and were retried) and colour
// extraction then ran unbounded batches of 3s thumbnail fetches.
// Aggregation now has one overall deadline: providers that have
// not answered by the provider-phase cutoff are dropped (their
// fetches are aborted) and the page is built from whoever did
// answer; tone/colour extraction then classifies what fits in
// the remaining budget. The result is an honest partial page
// (flagged `partial`, short cache TTL) instead of a client
// timeout with no page at all. Filtered requests reserve part of
// the budget for extraction so a slow provider cannot starve it;
// if providers answer fast, extraction gets the whole remainder.
export const AGGREGATION_DEADLINE_MS = 7000; // app timeout is 12s; flaky wikimedia/inat need the room
export const EXTRACTION_RESERVE_MS = 1500;
// Filtered requests only: once this much of the deadline has
// passed and the pool already holds at least twice a page of
// candidates, remaining stragglers are cut instead of letting
// them consume the extraction budget. Waiting the full provider
// budget for one dead provider starved extraction in live
// testing (amoled yield 5/20); the pool in hand was already
// enough to classify.
export const FILTERED_STRAGGLER_CUTOFF_MS = 1500;
// Unfiltered early-partial cutoff: once this much of the deadline
// has passed and the pool in hand already fills the page plus its
// sentinel (with headroom for dedupe/museum cap), slow stragglers
// are cut and resumed via the cursor on the next page instead of
// making a full page wait for the slowest provider. Live local
// testing showed one 10s discover while fast providers had
// already answered; a full page in hand is worth more than the
// last provider's share of this segment.
export const EARLY_PARTIAL_CUTOFF_MS = 1500; // full page in hand: slow stragglers cut at 1.5s, resumed via cursor

// Gate-attrition backfill (live testing 2026-12-15): a
// single-provider Unsplash Travel page returned 11 of 20 because
// the registry asked for exactly its 21-item share, the portrait /
// minimum-size quality gate rejected roughly half, and nothing
// fetched more — overfetch existed only for tone/colour. Two
// generic defences, both inside the aggregation deadline:
//  1. Unfiltered asks are tripled (adapters cap internally:
//     Unsplash 30, Openverse 20, Wikimedia 50; Artic/iNaturalist/
//     Smithsonian already overfetch 5x rows internally), so one
//     fetch usually survives the gate with a full share.
//  2. If a provider bucket is still short of its target, fetch
//     subsequent provider pages (deduped by id) up to a small page
//     cap, stopping at the deadline abort. Filtered requests keep
//     their 4x pool ask and get the same backfill toward it.
// Continuation state (see cursor.js) records exactly which
// provider pages/items were consumed and which were deferred,
// so backfill depth never shifts the next app page's window:
// load-more neither repeats nor skips items when the provider
// order is stable.
export const GATE_OVERFETCH_MULTIPLIER = 3;
export const MAX_PROVIDER_PAGES_PER_REQUEST = 3;
// User search with a relevance guard: a provider page can be
// entirely fuzzy fallbacks with the real matches further down,
// so relevance-filtered buckets probe a few pages deeper (and
// ask wider) before concluding the search is empty. The
// aggregation deadline still bounds total time.
export const SEARCH_RELEVANCE_EXTRA_PAGES = 2;
// Single-provider pages carry the whole page alone and live
// attrition is heavier there (Wikimedia/NASA travel search
// survived ~4-5 per page), so they may probe deeper; the
// deadline still bounds total time and subrequests stay small
// because only one adapter is fetching.
export const MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST = 5;
// Deepening: when relevance/tone filtering drops so much that
// the page cannot fill — or a search would return a false
// empty — providers that are not exhausted are probed further,
// continuing from the provider page where the previous round
// stopped, until the page fills, the provider is exhausted, the
// deadline/budget cuts, or the per-segment page cap hits
// (stopReason depth-limit; the cursor resumes probing). The
// deadline remains the real bound; these caps bound subrequests
// when providers answer fast with endless rejects.
export const MAX_DEEPEN_ROUNDS = 4;
export const DEEPEN_PAGES_PER_ROUND = 5;
export const MAX_TOTAL_PROVIDER_PAGES = 25;

/**
 * Fetch one provider bucket, backfilling subsequent provider
 * pages while gate attrition leaves it short of `target` unique
 * accepted items. Bounded by maxPages and the aggregation
 * deadline signal.
 *
 * `acceptItem` (search relevance) is applied while the bucket
 * fills, before any pagination slice: rejected candidates never
 * occupy the window, and the bucket keeps probing deeper
 * provider pages until enough accepted items are in hand.
 * Filtering after slicing made matches beyond the candidate
 * window unreachable and returned false-empty searches.
 *
 * A backfill-page failure (or the deadline aborting one) keeps
 * the items already in hand but is NOT swallowed: it is
 * returned in `warnings` so callers can flag the page partial
 * with a provider warning. A failure with an empty bucket
 * propagates so the provider is reported failed.
 */
export async function fetchProviderBucketDetailed(
  adapter,
  { mode, query, category, categoryFromQuery, page, askSize, target, env, signal, maxPages = MAX_PROVIDER_PAGES_PER_REQUEST, photographerId = null, acceptItem = null, seenIds = null, onProgress = null },
) {
  const bucket = [];
  const warnings = [];
  // Shared across deepening rounds so continuation pages dedupe
  // against everything already collected.
  const seen = seenIds || new Set();
  let consecutiveEmptyPages = 0;
  let pagesFetched = 0;
  let exhausted = false;
  const reportProgress = () => {
    // Deadline handling: whoever cuts this fetch off (aggregate
    // race, photographer grace) must still be able to return the
    // items already collected as a partial page instead of
    // dropping them as a failed provider.
    onProgress?.({ items: [...bucket], warnings: [...warnings] });
  };
  const warn = (message) => {
    if (!warnings.some((warning) => warning.message === message)) {
      warnings.push({ provider: adapter.name, message });
    }
  };
  for (
    let pageOffset = 0;
    pageOffset < maxPages && bucket.length < target;
    pageOffset += 1
  ) {
    if (signal?.aborted && pageOffset > 0) {
      // The deadline cut backfill short of the target: what is
      // in hand is real, but the page is partial.
      logProviderError(
        adapter.name,
        new Error(`${adapter.name} API error: backfill cut by aggregation deadline`),
      );
      warn("Provider request timed out");
      break;
    }
    let items;
    try {
      items =
        mode === "photographer"
          ? await adapter.getPhotographerWallpapers({
              id: photographerId,
              page: page + pageOffset,
              pageSize: askSize,
              env,
              signal,
            })
          : mode === "search"
            ? await adapter.search({
                query: query || category || "wallpaper",
                category,
                categoryFromQuery,
                page: page + pageOffset,
                pageSize: askSize,
                env,
                signal,
              })
            : await adapter.getPopular({
                page: page + pageOffset,
                pageSize: askSize,
                env,
                signal,
              });
    } catch (error) {
      if (bucket.length === 0) throw error;
      logProviderError(adapter.name, error);
      warn(
        signal?.aborted ||
          error?.name === "AbortError" ||
          error?.name === "TimeoutError"
          ? "Provider request timed out"
          : "Provider request failed",
      );
      break;
    }
    pagesFetched += 1;
    const rawCount = items?.length || 0;
    for (const item of items || []) {
      if (bucket.length >= target) break;
      if (!item?.id || seen.has(item.id)) continue;
      if (acceptItem && !acceptItem(item)) continue;
      seen.add(item.id);
      bucket.push(item);
    }
    // Only a truly empty provider page signals exhaustion (or a
    // fully gate-rejected page); two in a row is treated as
    // exhausted rather than burning the deadline. A page whose
    // items were all duplicates or relevance rejects is NOT
    // exhaustion — real matches may sit on the next page.
    consecutiveEmptyPages = rawCount === 0 ? consecutiveEmptyPages + 1 : 0;
    reportProgress();
    if (consecutiveEmptyPages >= 2) {
      exhausted = true;
      break;
    }
  }
  return {
    items: bucket,
    warnings,
    // Where a deepening round continues, and whether probing
    // deeper can still yield anything.
    nextPage: page + pagesFetched,
    pagesFetched,
    exhausted,
  };
}

/**
 * Bucket items only, for existing callers/tests. Backfill
 * warnings ride along as `bucket.warnings` instead of being
 * swallowed.
 */
export async function fetchProviderBucket(adapter, options) {
  const { items, warnings } = await fetchProviderBucketDetailed(adapter, options);
  items.warnings = warnings;
  return items;
}

/**
 * Provider outcome contract for response meta: which providers
 * were attempted, which of those failed outright (contributed
 * no bucket — first-page failure, deadline cut, or not
 * configured), and whether every attempted provider failed.
 * A backfill failure after items were collected is a partial
 * warning, not a failed provider. This lets clients tell an
 * honest empty result (attempted, none failed) from a total
 * provider outage (allProvidersFailed) instead of guessing.
 */
export function providerContract(providersAttempted, providersFailed) {
  const attempted = [...providersAttempted];
  const failed = attempted.filter((name) => providersFailed.includes(name));
  return {
    providersAttempted: attempted,
    providersFailed: failed,
    allProvidersFailed: attempted.length > 0 && failed.length === attempted.length,
  };
}

/** One-line provider error log: provider id + reason, no stack. */
export function logProviderError(providerName, reason) {
  const message = String(reason?.message || reason || "unknown error")
    .replace(/\s+/g, " ")
    .slice(0, 200);
  console.error(`[provider:${providerName}] ${message}`);
}

/**
 * Museum allowance beside `photoCount` photographic items:
 * museum stays within MUSEUM_PAGE_SHARE of the assembled page,
 * i.e. museum <= photo * share / (1 - share). With no
 * photographic items at all there is nothing to protect, so
 * museum providers fill the page rather than returning empty.
 */
export function museumAllowance(photoCount, pageSize = null) {
  if (photoCount <= 0) return Number.POSITIVE_INFINITY;
  const byPhoto = Math.floor(
    (photoCount * MUSEUM_PAGE_SHARE) / (1 - MUSEUM_PAGE_SHARE),
  );
  // On a full page the assembled share also binds: beside 18
  // photographic candidates a 20-item page shows only 14 of them
  // if 6 museum items join, which is 30% museum, not 25%.
  return pageSize === null
    ? byPhoto
    : Math.min(byPhoto, Math.floor(pageSize * MUSEUM_PAGE_SHARE));
}

function dedupeKeys(item) {
  return [
    `id:${item.id}`,
    `url:${normalizeUrlKey(item.source?.originalUrl || item.source?.previewUrl)}`,
  ];
}

/**
 * Legacy bucket pagination, retained for compatibility with
 * existing imports/tests. Feed aggregation no longer uses it:
 * continuation cursors (below) replaced offset-window
 * simulation. Cursor pagination over provider buckets fetched
 * from the first provider page.
 *
 * The previous offset-window mapping fetched page*share items
 * (share including a +1 hasMore sentinel) and sliced
 * [share*(page-1), share*page), so the sentinel item was
 * discarded on page 1 and page 2 started after it: with 42
 * items at pageSize 20, page 2 was 22-41 and item 21 was
 * silently lost. Surplus items discarded by interleave or the
 * museum cap were lost the same way.
 *
 * Here each app page is simulated in order from the bucket
 * starts. A segment offers the next `share` items from every
 * bucket cursor, interleaved round-robin (museum buckets last
 * in popular All mode, capped against the photographic items
 * actually in the segment). Cursors advance only past items
 * the segment consumed — selected items and cross-provider
 * duplicates. Anything deferred (page full, museum cap) stays
 * at its cursor and leads the next segment, so consecutive
 * pages are disjoint with no gaps while provider order is
 * stable. hasMore is true when any cursor still has items
 * (buckets are fetched one sentinel past the last segment).
 */
export function paginateBuckets(
  buckets,
  bucketNames,
  { page, pageSize, share, seed = null, museumMode = false },
) {
  const baseOrder = buckets.map((_, index) => index);
  if (museumMode) {
    baseOrder.sort(
      (a, b) =>
        Number(MUSEUM_PROVIDERS.has(bucketNames[a])) -
        Number(MUSEUM_PROVIDERS.has(bucketNames[b])),
    );
  }
  // Rotate bucket order per segment (within the photographic
  // and museum groups) so the item deferred when a segment
  // overflows pageSize does not always belong to the last
  // provider — fixed order starved it by one item per page and
  // left a long tail of short single-provider pages.
  const rotate = (indices, by) =>
    indices.length === 0
      ? indices
      : indices.map((_, i) => indices[(i + by) % indices.length]);
  const segmentOrder = (segment) => {
    if (!museumMode) return rotate(baseOrder, segment - 1);
    const photographic = baseOrder.filter(
      (index) => !MUSEUM_PROVIDERS.has(bucketNames[index]),
    );
    const museum = baseOrder.filter((index) =>
      MUSEUM_PROVIDERS.has(bucketNames[index]),
    );
    return [
      ...rotate(photographic, segment - 1),
      ...rotate(museum, segment - 1),
    ];
  };
  const cursors = buckets.map(() => 0);
  const seen = new Set();
  let items = [];
  let hasMore = false;

  for (let segment = 1; segment <= page; segment += 1) {
    const candidates = [];
    const order = segmentOrder(segment);
    for (let rank = 0; rank < share; rank += 1) {
      for (const bucketIndex of order) {
        const position = cursors[bucketIndex] + rank;
        const item = buckets[bucketIndex][position];
        if (item) {
          candidates.push({
            item,
            bucketIndex,
            position,
            museum: museumMode && MUSEUM_PROVIDERS.has(bucketNames[bucketIndex]),
          });
        }
      }
    }

    // Photographic yield of this segment decides the museum
    // cap, counting only items that would actually be shown
    // (not duplicates of earlier segments or of each other).
    let photoCount = 0;
    if (museumMode) {
      const segmentKeys = new Set();
      for (const candidate of candidates) {
        const keys = dedupeKeys(candidate.item);
        if (keys.some((key) => seen.has(key) || segmentKeys.has(key))) {
          continue;
        }
        keys.forEach((key) => segmentKeys.add(key));
        if (!candidate.museum) photoCount += 1;
      }
    }
    const museumCap = museumMode
      ? museumAllowance(photoCount, pageSize)
      : Number.POSITIVE_INFINITY;

    const selected = [];
    const consumed = buckets.map(() => new Set());
    const blocked = new Set();
    let museumSelected = 0;
    for (const candidate of candidates) {
      // A deferred item blocks the rest of its bucket for this
      // segment: taking a later item first would reorder/skip
      // within that provider.
      if (blocked.has(candidate.bucketIndex)) continue;
      const keys = dedupeKeys(candidate.item);
      if (keys.some((key) => seen.has(key))) {
        // Already shown via another provider/segment: consume
        // the duplicate so it cannot block every later page.
        consumed[candidate.bucketIndex].add(candidate.position);
        continue;
      }
      if (
        selected.length >= pageSize ||
        (candidate.museum && museumSelected >= museumCap)
      ) {
        blocked.add(candidate.bucketIndex);
        continue;
      }
      keys.forEach((key) => seen.add(key));
      consumed[candidate.bucketIndex].add(candidate.position);
      selected.push(candidate.item);
      if (candidate.museum) museumSelected += 1;
    }
    buckets.forEach((bucket, bucketIndex) => {
      while (
        cursors[bucketIndex] < bucket.length &&
        consumed[bucketIndex].has(cursors[bucketIndex])
      ) {
        cursors[bucketIndex] += 1;
      }
    });

    if (segment === page) {
      items = seed ? seededShuffle(selected, seed) : selected;
      hasMore = buckets.some(
        (bucket, bucketIndex) => cursors[bucketIndex] < bucket.length,
      );
    } else if (candidates.length === 0) {
      // Every bucket exhausted before this page: honest empty.
      items = [];
      hasMore = false;
      break;
    }
  }
  return { items, hasMore };
}

// ---------------------------------------------------------------------------
// Continuation-based aggregation (WS20–WS23).
//
// The previous design fetched buckets from provider page 1 on
// every request and simulated app pages 1..N over them. Whenever
// the fetched window depth differed between requests (page-size
// targets, depth caps, extraction budget, a slow provider), the
// simulation landed at a different offset: items were skipped or
// repeated, and deferred items (museum-cap excess, tone matches
// past the page, colour-unexamined candidates) were lost.
//
// Now each response carries an opaque continuation cursor (see
// cursor.js): per-provider resume/next provider pages, consumed
// offsets (skip ids), and the deferred queue (accepted /
// tone-matched / colour-pending item ids in provider order,
// matched colours included). The next request recovers deferred
// items by id from the resume pages, classifies pending
// candidates first, and only then fetches new provider pages —
// so consecutive pages are disjoint and gap-free while provider
// order is stable, regardless of how deep any single request
// probed. Without a cursor, `page` still works: segments
// 1..page are simulated in-request over the same state machine,
// carrying deferred state between segments instead of slicing
// an offset window.
//
// Stop reasons (WS23) are explicit in every result:
//   exhausted   — every provider proved empty and all queues
//                 drained; hasMore false, no cursor.
//   depth-limit — stopped at the per-request probing bound
//                 (page filled, provider page cap, or a provider
//                 stopped) with more possibly beyond; hasMore
//                 true with a cursor to resume probing.
//   deadline    — the aggregation deadline cut probing or
//                 classification; partial page, cursor resumes.
//   budget      — the remote colour-extraction budget (24) was
//                 spent with candidates still unexamined;
//                 partial page, cursor resumes classification.
//   cursor-too-large — continuation state exceeded the 8KB
//                 inline limit and server-side token storage
//                 was unavailable; partial, hasMore false, no
//                 cursor (explicit, never silent truncation).
//                 With KV bound, oversized state instead rides
//                 a short server-side token cursor and the
//                 stop reason stays deadline/budget/depth-limit.
//   provider-failure — every attempted provider failed
//                 outright and nothing was collected (WS36):
//                 not progress and not a partial success —
//                 partial false, hasMore false, no cursor.
//                 The client retries the same request/cursor;
//                 it must not append or advance a segment.
// Deadline/budget pages that made progress (items, deferred
// or examined candidates) carry a cursor when not exhausted
// — including empty budget pages — so append advances. An
// empty page where every provider failed is provider-failure
// above, never a deadline advance.
// ---------------------------------------------------------------------------

export const STOP_REASONS = [
  "exhausted",
  "depth-limit",
  "deadline",
  "budget",
  // Continuation state exceeded the 8KB inline limit and the
  // server-side token fallback was unavailable (no KV):
  // explicit terminal stop, never a silently truncated feed
  // masquerading as depth-limit/exhausted.
  "cursor-too-large",
  // Every attempted provider failed outright, nothing
  // collected: explicit failure, not progress/partial (WS36).
  "provider-failure",
];
// Provider pages probed per provider per segment before the
// depth-limit stop. Search relevance / low tone yield may need
// many pages of rejects before real matches (WS21); the cursor
// resumes probing on the next request instead of returning a
// false empty/short page as if exhausted.
export const MAX_PROVIDER_PAGES_PER_SEGMENT = MAX_TOTAL_PROVIDER_PAGES;
// Bound on total provider fetches in one request, including
// simulated segments for cursor-less `page` requests.
export const MAX_PROVIDER_FETCHES_PER_REQUEST = 400;

function hashKeys(item, byUrl = true) {
  const keys = byUrl ? dedupeKeys(item) : [`id:${item.id}`];
  return keys.map((key) => hashString(key));
}

function freshProviderState(adapter, startPage) {
  return {
    adapter,
    name: adapter.name,
    resumePage: startPage,
    nextPage: startPage,
    fetchPage: startPage,
    exhausted: false,
    noNewStreak: 0,
    queue: [], // { id, item|null, status: "a"|"m"|"u", color, page }
    skip: new Map(), // id -> provider page it was consumed/rejected on
    seenIds: new Set(),
    consumedOffset: 0,
    // Per-segment fields, reset by runSegment.
    stopped: false,
    failed: false,
    newPages: 0,
    recoveryPages: 0,
    consumedThisSegment: 0,
  };
}

function restoreProviderState(adapter, saved, startPage) {
  if (!saved) return freshProviderState(adapter, startPage);
  const state = freshProviderState(adapter, saved.r);
  state.resumePage = saved.r;
  state.nextPage = saved.p;
  state.fetchPage = saved.q.length > 0 ? saved.r : saved.p;
  state.exhausted = saved.e === 1;
  state.noNewStreak = saved.z;
  state.consumedOffset = saved.o;
  state.queue = saved.q.map(([id, status, color, page]) => ({
    id,
    item: null, // recovered by id from the resume pages
    status,
    color,
    page,
  }));
  state.skip = new Map(saved.s);
  state.seenIds = new Set([
    ...state.skip.keys(),
    ...state.queue.map((entry) => entry.id),
  ]);
  return state;
}

function serializeProviderState(state) {
  const resumePage =
    state.queue.length > 0
      ? Math.min(...state.queue.map((entry) => entry.page))
      : state.nextPage;
  return {
    n: state.name,
    r: resumePage,
    p: state.nextPage,
    e: state.exhausted ? 1 : 0,
    z: state.noNewStreak,
    o: state.consumedOffset,
    q: state.queue.map((entry) => [
      entry.id,
      entry.status,
      entry.status === "m" ? entry.color : null,
      entry.page,
    ]),
    // Consumed offsets only matter for pages that will be
    // refetched (>= resumePage); older entries are dropped so
    // the cursor stays bounded by the deferred queue's span.
    s: [...state.skip.entries()].filter(([, page]) => page >= resumePage),
  };
}

function segmentOrder(states, segment, museumMode) {
  const indices = states.map((_, index) => index);
  const rotate = (list, by) =>
    list.length === 0
      ? list
      : list.map((_, i) => list[(i + by) % list.length]);
  if (!museumMode) return rotate(indices, segment - 1);
  const photographic = indices.filter(
    (index) => !MUSEUM_PROVIDERS.has(states[index].name),
  );
  const museum = indices.filter((index) =>
    MUSEUM_PROVIDERS.has(states[index].name),
  );
  return [
    ...rotate(photographic, segment - 1),
    ...rotate(museum, segment - 1),
  ];
}

/**
 * Serve one segment (app page) from the shared continuation
 * state, mutating provider queues/skip/seen to the exact point
 * the next segment must resume from.
 */
async function runSegment(ctx, segment) {
  const {
    states,
    pageSize,
    filtering,
    museumMode,
    tone,
    color,
    env,
    populateColor,
    lookupColor,
    acceptItem,
    seed,
  } = ctx;
  const needed = pageSize + 1; // page + hasMore sentinel
  const museumCapMax = Math.floor(pageSize * MUSEUM_PAGE_SHARE);
  const photoThreshold = pageSize - museumCapMax;
  const order = segmentOrder(states, segment, museumMode);
  const isMuseum = (state) => museumMode && MUSEUM_PROVIDERS.has(state.name);

  const errors = [];
  const providersFailed = [];
  const pushError = (providerName, message) => {
    if (!errors.some((e) => e.provider === providerName && e.message === message)) {
      errors.push({ provider: providerName, message });
    }
  };
  let deadlineCut = false;
  let fetchDeadlineCut = false;
  let budgetBlocked = false;
  let depthBlocked = false;
  let missingDeferred = false;
  let providerWarningPartial = false;
  let progressMade = false;
  let extractionUsed = 0;
  const colorStats = {
    pool: 0, examined: 0, known: 0, cached: 0, matched: 0,
    extractions: 0, remoteExtractions: 0, budgetExhausted: false,
    extractionCapReached: false, unexamined: 0,
  };

  for (const state of states) {
    state.stopped = false;
    state.failed = false;
    state.newPages = 0;
    state.recoveryPages = 0;
    state.consumedThisSegment = 0;
    state.fetchPage = state.queue.length > 0 ? state.resumePage : state.nextPage;
  }

  const queueCount = (state, statuses) =>
    state.queue.filter(
      (entry) => entry.item && statuses.includes(entry.status),
    ).length;
  const matchedTotal = () =>
    states.reduce((sum, state) => sum + queueCount(state, ["m"]), 0);
  const photoMatched = () =>
    states
      .filter((state) => !isMuseum(state))
      .reduce((sum, state) => sum + queueCount(state, ["m"]), 0);
  const pendingEntries = (state) =>
    state.queue.filter((entry) => entry.item && entry.status === "u");
  const canFetchNew = (state) =>
    !state.exhausted &&
    !state.stopped &&
    !state.failed &&
    state.newPages < MAX_PROVIDER_PAGES_PER_SEGMENT &&
    ctx.totalFetchAttempts < MAX_PROVIDER_FETCHES_PER_REQUEST;
  const recoveryIncomplete = (state) =>
    state.queue.some((entry) => !entry.item) &&
    state.fetchPage < state.nextPage;
  const photoCanYield = () =>
    states
      .filter((state) => !isMuseum(state))
      .some(
        (state) =>
          canFetchNew(state) ||
          recoveryIncomplete(state) ||
          pendingEntries(state).length > 0,
      );

  /**
   * Round-robin selection over recovered selectable queue
   * entries (accepted unfiltered / tone-matched filtered),
   * photographic providers first in museum mode, museum capped
   * against photographic yield actually in hand. Preview mode
   * does not mutate; mutate mode removes selected/duplicate
   * entries and records consumed offsets + seen hashes.
   */
  function selectFromQueues(mutate) {
    const selectable = states.map((state) =>
      state.queue.filter(
        (entry) => entry.item && (entry.status === "a" || entry.status === "m"),
      ),
    );
    let photoAvailable = 0;
    if (museumMode) {
      const localKeys = new Set();
      states.forEach((state, index) => {
        if (isMuseum(state)) return;
        for (const entry of selectable[index]) {
          const keys = hashKeys(entry.item, ctx.dedupeByUrl);
          if (keys.some((key) => ctx.seenHashes.has(key) || localKeys.has(key))) {
            continue;
          }
          keys.forEach((key) => localKeys.add(key));
          photoAvailable += 1;
        }
      });
    }
    const cap = museumMode
      ? museumAllowance(photoAvailable, pageSize)
      : Number.POSITIVE_INFINITY;
    const pointers = states.map(() => 0);
    const selectedKeys = new Set();
    const selected = [];
    const duplicates = [];
    let museumSelected = 0;
    let photoSelected = 0;
    let progress = true;
    while (selected.length < pageSize && progress) {
      progress = false;
      for (const index of order) {
        if (selected.length >= pageSize) break;
        const state = states[index];
        if (isMuseum(state) && museumSelected >= cap) continue;
        while (pointers[index] < selectable[index].length) {
          const entry = selectable[index][pointers[index]];
          pointers[index] += 1;
          const keys = hashKeys(entry.item, ctx.dedupeByUrl);
          if (keys.some((key) => ctx.seenHashes.has(key) || selectedKeys.has(key))) {
            duplicates.push({ state, entry });
            continue; // discard, take this provider's next entry
          }
          keys.forEach((key) => selectedKeys.add(key));
          selected.push({ state, entry });
          if (isMuseum(state)) museumSelected += 1;
          else photoSelected += 1;
          progress = true;
          break;
        }
      }
    }
    const totalSelectable = selectable.reduce(
      (sum, list) => sum + list.length,
      0,
    );
    const remaining = totalSelectable - selected.length - duplicates.length;
    if (mutate) {
      for (const { state, entry } of [...selected, ...duplicates]) {
        state.queue = state.queue.filter((candidate) => candidate !== entry);
        state.skip.set(entry.id, entry.page);
        state.consumedOffset += 1;
        state.consumedThisSegment += 1;
      }
      for (const { entry } of selected) {
        hashKeys(entry.item, ctx.dedupeByUrl).forEach((key) => ctx.seenHashes.add(key));
      }
    }
    return { selected, remaining, photoSelected, museumSelected };
  }

  const museumSatisfied = (preview) =>
    !museumMode || preview.photoSelected >= photoThreshold || !photoCanYield();

  /**
   * Classify recovered colour-pending candidates before fetching
   * more: deferred candidates from the cursor go first, known
   * colours are free, only remote launches spend the budget
   * (WS21/WS22). Museum mode classifies photographic candidates
   * before museum ones so the cap is computed against real
   * photographic yield and budget is not spent on museum items
   * past the cap.
   */
  async function classifyPending() {
    if (!filtering) return;
    const allPending = states.flatMap((state) =>
      pendingEntries(state).map((entry) => ({ state, entry })),
    );
    if (allPending.length === 0) return;
    if (
      matchedTotal() >= needed &&
      (!museumMode || photoMatched() >= photoThreshold || !photoCanYield())
    ) {
      return; // page + sentinel in hand; pending stays deferred
    }
    let batches;
    if (museumMode) {
      const photo = order
        .filter((index) => !isMuseum(states[index]))
        .flatMap((index) =>
          pendingEntries(states[index]).map((entry) => ({
            state: states[index],
            entry,
          })),
        );
      const museum = order
        .filter((index) => isMuseum(states[index]))
        .flatMap((index) =>
          pendingEntries(states[index]).map((entry) => ({
            state: states[index],
            entry,
          })),
        );
      batches = [
        { kind: "photo", entries: photo },
        { kind: "museum", entries: museum },
      ];
    } else {
      // Interleave pending across providers in segment order.
      const perProvider = order.map((index) =>
        pendingEntries(states[index]).map((entry) => ({
          state: states[index],
          entry,
        })),
      );
      const entries = [];
      const maxLen = Math.max(0, ...perProvider.map((list) => list.length));
      for (let rank = 0; rank < maxLen; rank += 1) {
        for (const list of perProvider) {
          if (list[rank]) entries.push(list[rank]);
        }
      }
      batches = [{ kind: "all", entries }];
    }

    for (const batch of batches) {
      if (batch.entries.length === 0) continue;
      let limit;
      if (batch.kind === "photo") {
        limit = needed - photoMatched();
      } else if (batch.kind === "museum") {
        const museumMatched = matchedTotal() - photoMatched();
        const photoDrained =
          photoMatched() === 0 &&
          !states
            .filter((state) => !isMuseum(state))
            .some(
              (state) =>
                canFetchNew(state) ||
                recoveryIncomplete(state) ||
                pendingEntries(state).length > 0,
            );
        limit = photoDrained
          ? needed - museumMatched
          : museumCapMax + 1 - museumMatched;
      } else {
        limit = needed - matchedTotal();
      }
      if (limit <= 0) continue;
      const entryByItem = new Map(
        batch.entries.map(({ state, entry }) => [entry.item, { state, entry }]),
      );
      const result = await classifyCandidates(
        batch.entries.map(({ entry }) => entry.item),
        {
          tone,
          color,
          limit,
          env,
          populateColor,
          lookupColor,
          budgetMs: Math.max(0, ctx.deadlineAt - Date.now()),
          // Once the remote budget is spent, later batches still
          // scan for free known colours (maxExtractions 0).
          maxExtractions: budgetBlocked
            ? 0
            : Math.max(0, MAX_COLOR_EXTRACTIONS - extractionUsed),
        },
      );
      extractionUsed += result.colorStats.extractions;
      colorStats.pool += result.colorStats.pool;
      colorStats.examined += result.colorStats.examined;
      colorStats.known += result.colorStats.known;
      colorStats.cached += result.colorStats.cached;
      colorStats.matched += result.colorStats.matched;
      colorStats.extractions += result.colorStats.extractions;
      colorStats.remoteExtractions += result.colorStats.remoteExtractions;
      if (result.colorStats.examined > 0) progressMade = true;
      for (const item of result.matched) {
        const { entry } = entryByItem.get(item);
        entry.status = "m";
        entry.color = normalizeHexColor(item.metadata?.dominantColor);
      }
      for (const item of result.rejected) {
        const { state, entry } = entryByItem.get(item);
        state.queue = state.queue.filter((candidate) => candidate !== entry);
        state.skip.set(entry.id, entry.page);
        state.consumedOffset += 1;
        state.consumedThisSegment += 1;
      }
      const pendingRemain = states.some(
        (state) => pendingEntries(state).length > 0,
      );
      if (result.colorStats.budgetExhausted && pendingRemain) {
        colorStats.budgetExhausted = true;
        if (matchedTotal() < needed) deadlineCut = true;
      }
      if (result.colorStats.extractionCapReached && pendingRemain) {
        colorStats.extractionCapReached = true;
        const photoPendingRemain = states
          .filter((state) => !isMuseum(state))
          .some((state) => pendingEntries(state).length > 0);
        if (
          matchedTotal() < needed ||
          (museumMode && photoMatched() < photoThreshold && photoPendingRemain)
        ) {
          budgetBlocked = true;
        }
      }
    }
    colorStats.unexamined = states.reduce(
      (sum, state) => sum + pendingEntries(state).length,
      0,
    );
  }

  function chooseFetchIndices(preview) {
    const recovery = states
      .map((state, index) => ({ state, index }))
      .filter(
        ({ state }) =>
          recoveryIncomplete(state) &&
          !state.stopped &&
          !state.failed &&
          state.recoveryPages < MAX_PROVIDER_PAGES_PER_SEGMENT,
      )
      .map(({ index }) => index);
    if (recovery.length > 0) return recovery;
    return states
      .map((state, index) => ({ state, index }))
      .filter(({ state }) => {
        if (!canFetchNew(state)) return false;
        const selectable = queueCount(state, ["a", "m"]);
        if (selectable >= needed) return false;
        if (isMuseum(state) && selectable >= museumCapMax + 1) {
          // Museum deferred queue already covers the cap plus a
          // sentinel; fetching more museum items cannot fill the
          // page. Only fetch when photographic providers cannot
          // yield and the museum queue alone is short of a page.
          const photoCannotYield = !states
            .filter((candidate) => !isMuseum(candidate))
            .some(
              (candidate) =>
                canFetchNew(candidate) || recoveryIncomplete(candidate),
            );
          if (!(photoCannotYield && selectable < needed)) return false;
        }
        return true;
      })
      .map(({ index }) => index);
  }

  function incorporatePage(state, fetchPage, items, isNewPage) {
    const rawCount = items?.length || 0;
    let newIds = 0;
    let recovered = 0;
    for (const item of items || []) {
      if (!item?.id) continue;
      const deferred = state.queue.find(
        (entry) => entry.id === item.id && !entry.item,
      );
      if (deferred) {
        deferred.item = item;
        deferred.page = fetchPage;
        if (deferred.status === "m" && deferred.color && item.metadata) {
          item.metadata.dominantColor = deferred.color;
        }
        recovered += 1;
        continue;
      }
      if (state.seenIds.has(item.id) || state.skip.has(item.id)) continue;
      state.seenIds.add(item.id);
      newIds += 1;
      // Same-title variants (NASA alt/alt2 portraits, generic
      // "Wildlife Photography - Eagles" series) read as
      // duplicates in the grid even with distinct ids/URLs.
      // One per exact normalised title per request; the
      // consumed offset lets backfill probe deeper instead.
      const titleKey = String(item.metadata?.title || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
      if (titleKey.length >= 24 && ctx.seenTitles?.has(titleKey)) {
        state.skip.set(item.id, fetchPage);
        state.consumedOffset += 1;
        state.consumedThisSegment += 1;
        continue;
      }
      if (titleKey.length >= 24) ctx.seenTitles?.add(titleKey);
      if (acceptItem && !acceptItem(item)) {
        // Relevance reject: permanently consumed from this
        // provider page, recorded so resume refetches skip it.
        state.skip.set(item.id, fetchPage);
        state.consumedOffset += 1;
        state.consumedThisSegment += 1;
        continue;
      }
      state.queue.push({
        id: item.id,
        item,
        status: filtering ? "u" : "a",
        color: null,
        page: fetchPage,
      });
    }
    if (rawCount > 0 || recovered > 0) progressMade = true;
    if (isNewPage) {
      // Exhaustion is proved only by consecutive new pages with
      // no new ids (empty, or a repeating upstream). A page of
      // relevance rejects has new ids and is not exhaustion —
      // real matches may sit deeper (WS21).
      state.noNewStreak = newIds === 0 ? state.noNewStreak + 1 : 0;
      if (state.noNewStreak >= 2) state.exhausted = true;
    } else if (state.fetchPage >= state.nextPage) {
      // Recovery pages are done; deferred ids that never
      // reappeared are gone from the provider stream. Drop them
      // honestly (partial + warning) instead of blocking the
      // queue forever.
      const missing = state.queue.filter((entry) => !entry.item);
      if (missing.length > 0) {
        state.queue = state.queue.filter((entry) => entry.item);
        missingDeferred = true;
        providerWarningPartial = true;
        pushError(state.name, "Continuation items unavailable");
        logProviderError(
          state.name,
          new Error(
            `${state.name} API error: ${missing.length} deferred item(s) missing on continuation`,
          ),
        );
      }
    }
  }

  /**
   * One parallel fetch round: one provider page per chosen
   * provider, raced against the provider-phase cutoff (and the
   * filtered straggler cut). Completed pages are incorporated;
   * cut providers keep their queue/skip state for the cursor
   * and are reported as a timeout warning (or failed when they
   * contributed nothing at all).
   */
  async function fetchRound(indices) {
    const cutAt = filtering ? ctx.providerBudgetAt : ctx.deadlineAt;
    const remainingMs = cutAt - Date.now();
    if (remainingMs <= 0) {
      deadlineCut = true;
      fetchDeadlineCut = true;
      return;
    }
    const abort = new AbortController();
    const settled = new Map();
    const promises = indices.map((index) => {
      const state = states[index];
      const fetchPage = state.fetchPage;
      ctx.totalFetchAttempts += 1;
      let promise;
      try {
        promise = Promise.resolve(
          ctx.fetchPage(state.adapter, fetchPage, abort.signal),
        );
      } catch (error) {
        promise = Promise.reject(error);
      }
      promise.then(
        (items) =>
          settled.set(index, {
            status: "fulfilled", items, fetchPage, settledAt: Date.now(),
          }),
        (reason) =>
          settled.set(index, {
            status: "rejected", reason, fetchPage, settledAt: Date.now(),
          }),
      );
      return promise;
    });

    let timer = null;
    let stragglerTimer = null;
    let cutAtTime = null;
    const race = await Promise.race([
      Promise.allSettled(promises).then(() => "settled"),
      new Promise((resolve) => {
        const cut = () => {
          cutAtTime = Date.now();
          abort.abort();
          resolve("cut");
        };
        timer = setTimeout(cut, remainingMs);
        if (states.length > 1) {
          // Straggler cut, filtered and unfiltered: filtered
          // requests cut once the candidate pool is at least
          // twice a page (protecting the extraction budget);
          // unfiltered requests cut once the pool fills the
          // page plus sentinel with dedupe/museum headroom
          // (early partial — the page is already full, the
          // straggler resumes via the cursor next page). Cut
          // providers are flagged partial exactly like a
          // deadline cut, never silently dropped.
          const cutoffMs = Math.min(
            filtering ? FILTERED_STRAGGLER_CUTOFF_MS : EARLY_PARTIAL_CUTOFF_MS,
            Math.max(0, cutAt - ctx.startedAt),
          );
          const poolTarget = filtering
            ? (pageSize + 1) * 2
            : Math.ceil((pageSize + 1) * 1.25);
          stragglerTimer = setInterval(() => {
            if (Date.now() - ctx.startedAt < cutoffMs) return;
            const poolSize =
              states.reduce((sum, state) => sum + state.queue.length, 0) +
              [...settled.values()].reduce(
                (sum, result) =>
                  sum + (result.status === "fulfilled" ? result.items?.length || 0 : 0),
                0,
              );
            const pending = indices.some((index) => !settled.has(index));
            const settledFulfilled = [...settled.values()].some(
              (result) => result.status === "fulfilled",
            );
            if (pending && settledFulfilled && poolSize >= poolTarget) cut();
          }, 100);
          stragglerTimer.unref?.();
        }
      }),
    ]);
    clearTimeout(timer);
    if (stragglerTimer) clearInterval(stragglerTimer);
    if (race === "cut") {
      deadlineCut = true;
      fetchDeadlineCut = true;
    }

    for (const index of indices) {
      const state = states[index];
      const result = settled.get(index);
      const fetchPage = result?.fetchPage ?? state.fetchPage;
      const isNewPage = fetchPage >= state.nextPage;
      if (result?.status === "fulfilled") {
        state.fetchPage = fetchPage + 1;
        if (isNewPage) {
          state.nextPage = fetchPage + 1;
          state.newPages += 1;
        } else {
          state.recoveryPages += 1;
        }
        incorporatePage(state, fetchPage, result.items, isNewPage);
        if (race === "cut" && cutAtTime !== null && result.settledAt >= cutAtTime) {
          // Answered only because the deadline aborted it: the
          // items are real, but the page is a deadline partial
          // and this provider stops for the segment.
          state.stopped = true;
          providerWarningPartial = true;
          pushError(state.name, "Provider request timed out");
        }
        continue;
      }
      // Failure or deadline cut: this provider stops for the
      // segment; its resume state is preserved in the cursor so
      // the next page retries exactly this provider page.
      state.stopped = true;
      const timedOut =
        !result ||
        result.reason?.name === "AbortError" ||
        result.reason?.name === "TimeoutError";
      logProviderError(
        state.name,
        result?.reason ||
          new Error(
            `${state.name} API error: cut at ${Date.now() - ctx.startedAt}ms by aggregation deadline`,
          ),
      );
      const contributed =
        queueCount(state, ["a", "m", "u"]) > 0 ||
        state.consumedThisSegment > 0;
      if (contributed) {
        providerWarningPartial = true;
      } else {
        state.failed = true;
        if (!providersFailed.includes(state.name)) {
          providersFailed.push(state.name);
        }
      }
      pushError(
        state.name,
        timedOut ? "Provider request timed out" : "Provider request failed",
      );
      if (timedOut) deadlineCut = true;
    }
  }

  for (let iteration = 0; iteration < 80; iteration += 1) {
    await classifyPending();
    if (budgetBlocked) break;
    const preview = selectFromQueues(false);
    if (
      preview.selected.length >= pageSize &&
      preview.remaining > 0 &&
      museumSatisfied(preview)
    ) {
      break; // page + sentinel in hand
    }
    if (fetchDeadlineCut) break;
    if (deadlineCut && filtering && matchedTotal() < needed) {
      // Classification already had its chance above; the
      // deadline leaves no room to probe deeper this segment.
      if (Date.now() >= ctx.deadlineAt) break;
    }
    const indices = chooseFetchIndices(preview);
    if (indices.length === 0) {
      depthBlocked = states.some(
        (state) =>
          !state.exhausted &&
          (state.newPages >= MAX_PROVIDER_PAGES_PER_SEGMENT ||
            ctx.totalFetchAttempts >= MAX_PROVIDER_FETCHES_PER_REQUEST),
      );
      break;
    }
    await fetchRound(indices);
  }

  const { selected, remaining } = selectFromQueues(true);
  const items = selected.map(({ entry }) => entry.item);
  const orderedItems = seed ? seededShuffle(items, seed) : items;

  const queuesDrained = states.every((state) => state.queue.length === 0);
  const allExhausted = states.every((state) => state.exhausted);
  const deferredRemain = !queuesDrained;
  // Complete provider failure (WS36): every attempted
  // provider failed outright (contributed nothing) and no
  // item was selected. That is a failure to retry, not
  // progress: no partial flag, no hasMore, no next cursor,
  // and the segment does not advance — even when the failure
  // was a deadline timeout on every provider. Deferred
  // entries from an incoming cursor stay the client's to
  // retry with that same cursor.
  const completeProviderFailure =
    states.length > 0 &&
    providersFailed.length === states.length &&
    items.length === 0;
  let stopReason;
  if (completeProviderFailure) {
    stopReason = "provider-failure";
  } else if (queuesDrained && allExhausted) {
    stopReason = "exhausted";
  } else if (deadlineCut) {
    stopReason = "deadline";
  } else if (budgetBlocked) {
    stopReason = "budget";
  } else {
    // Page filled with deferred surplus, depth cap reached, a
    // provider stopped/failed, or museum deferral: probing
    // stopped at this request's bound, not at exhaustion.
    stopReason = "depth-limit";
    if (depthBlocked) progressMade = progressMade || items.length > 0;
  }
  // Deadline/budget stops that made progress are resumable:
  // an empty budget page (candidates examined, zero matches)
  // must advance via a cursor, or append clients stick
  // forever re-asking for the same segment. Complete
  // provider failure made no progress and never advances.
  const hasMore =
    stopReason !== "exhausted" &&
    stopReason !== "provider-failure" &&
    (deferredRemain ||
      remaining > 0 ||
      items.length > 0 ||
      progressMade ||
      stopReason === "deadline" ||
      stopReason === "budget");
  let partial =
    !completeProviderFailure &&
    (deadlineCut ||
      budgetBlocked ||
      missingDeferred ||
      providerWarningPartial);

  let nextCursor = null;
  let finalStopReason = stopReason;
  if (hasMore) {
    const state = {
      fp: ctx.fingerprint,
      seg: segment + 1,
      ask: ctx.askSize,
      // Whole seen set, never shed (WS34): inline if it fits
      // 8KB, otherwise it rides the KV token state intact.
      seen: [...ctx.seenHashes],
      providers: states.map(serializeProviderState),
    };
    nextCursor = await mintCursor(ctx.env, state);
    if (nextCursor === null) {
      // State too large for the wire and no server-side store:
      // say so explicitly instead of emitting an over-limit
      // cursor or silently ending the feed.
      finalStopReason = "cursor-too-large";
      partial = true;
      logProviderError(
        "cursor",
        new Error("continuation state too large and token storage unavailable"),
      );
    }
  }

  return {
    items: orderedItems,
    hasMore: hasMore && nextCursor !== null,
    nextCursor,
    stopReason: finalStopReason,
    page: segment,
    errors,
    partial,
    colorStats,
    ...providerContract(
      states.map((state) => state.name),
      providersFailed,
    ),
  };
}

const cursorStateKey = (token) => `v1:cursor:${token}`;

/**
 * Mint a wire cursor for a continuation state (WS33/WS34):
 * inline only up to the 8KB MAX_CURSOR_LENGTH; above that
 * the FULL state — seen hashes, deferred queues and consumed
 * offsets, nothing shed — is stored server-side (KV,
 * CURSOR_STATE_TTL_SECONDS) behind a short opaque token
 * cursor. Returns null only when the state exceeds the
 * inline limit AND no KV binding exists, which callers
 * surface as stopReason "cursor-too-large". A KV write
 * failure is transient: CursorStoreUnavailableError (503,
 * retry the same request — the segment was not delivered,
 * so nothing is lost), never a terminal truncated feed.
 */
async function mintCursor(env, state) {
  const encoded = encodeCursor(state);
  if (encoded.length <= MAX_CURSOR_LENGTH) return encoded;
  const token = crypto.randomUUID().replace(/-/g, "");
  let stored;
  try {
    stored = await setCachedJsonStrict(
      env,
      cursorStateKey(token),
      { v: 1, ...state },
      CURSOR_STATE_TTL_SECONDS,
    );
  } catch (error) {
    logProviderError("cursor", error);
    throw new CursorStoreUnavailableError();
  }
  if (!stored) return null;
  return encodeTokenCursor({
    token,
    fingerprint: state.fp,
    seg: state.seg,
  });
}

/**
 * Resolve a client cursor to validated continuation state:
 * self-contained cursors decode in place; token cursors load
 * their state from server-side storage. Fingerprint is
 * checked before any lookup and stored state is re-validated
 * with the same caps. Outcomes are explicit and distinct:
 *  - missing/expired/corrupt stored state: CURSOR_EXPIRED
 *    with a recoverable restart signal (WS35);
 *  - KV read failure: CursorStoreUnavailableError (503,
 *    retry the same cursor) — never read as expiry, an
 *    empty page, or a silent restart (WS38).
 */
async function resolveCursorState(cursor, { fingerprint, env }) {
  const tokenCursor = parseTokenCursor(cursor);
  if (!tokenCursor) return decodeCursor(cursor, { fingerprint });
  if (tokenCursor.fp !== fingerprint) {
    throw new InvalidCursorError(
      "cursor does not belong to this feed request",
    );
  }
  let stored;
  try {
    stored = await getCachedJsonStrict(env, cursorStateKey(tokenCursor.token));
  } catch (error) {
    if (error instanceof CacheReadError && error.corrupt) {
      throw new InvalidCursorError(
        "cursor has expired; restart the feed",
        "CURSOR_EXPIRED",
      );
    }
    logProviderError("cursor", error);
    throw new CursorStoreUnavailableError();
  }
  if (!stored) {
    throw new InvalidCursorError(
      "cursor has expired; restart the feed",
      "CURSOR_EXPIRED",
    );
  }
  try {
    return validateCursorState(stored, { fingerprint });
  } catch {
    // Stored state that no longer validates (version/caps)
    // cannot resume this feed: same recoverable restart
    // signal as expiry, not a malformed-client-cursor 400.
    throw new InvalidCursorError(
      "cursor has expired; restart the feed",
      "CURSOR_EXPIRED",
    );
  }
}

function emptyResult({ page, stopReason, partial = false, errors = [], attempted = [], failed = [] }) {
  return {
    items: [],
    hasMore: false,
    nextCursor: null,
    stopReason,
    page,
    errors,
    partial,
    ...providerContract(attempted, failed),
  };
}

/**
 * Aggregate one feed page. With `cursor`, resumes exactly from
 * the previous response's continuation state; without it,
 * `page` segments are simulated in-request over the same state
 * machine (backward compatible). Every result carries
 * `nextCursor` (null when exhausted) and `stopReason`
 * (exhausted | depth-limit | deadline | budget).
 */
export async function aggregateFromProviders({
  env,
  mode = "popular",
  provider = "all",
  query = "",
  category = null,
  categoryFromQuery = false,
  page = 1,
  pageSize = 20,
  seed = null,
  tone = "all",
  color = null,
  cursor = null,
  // Test seams live in deps; production callers never pass it.
  // Legacy top-level seam names are still honoured for older tests.
  deps = {},
  adaptersOverride = null,
  populateColor: populateColorOption = null,
  deadlineMs: deadlineOption = null,
}) {
  const deadlineMs = deps.deadlineMs ?? deadlineOption ?? AGGREGATION_DEADLINE_MS;
  const populateColor =
    deps.populateColor || populateColorOption || populateDominantColor;
  const lookupColor = deps.lookupColor || lookupKnownColor;
  let adapters =
    deps.adapters || adaptersOverride || getActiveAdapters(env, provider);
  // Licence-clean provider restriction for specific category
  // feeds (gaming): only when aggregating all providers — an
  // explicit single-provider request is the user's choice.
  const allowlist =
    categoryFromQuery && category
      ? CATEGORY_PROVIDER_ALLOWLIST[category]
      : null;
  if (allowlist && (!provider || provider === "all")) {
    // Only real providers are allowlist-filtered; unknown
    // adapter names (test stubs) pass through untouched.
    adapters = adapters.filter(
      (adapter) =>
        !SUPPORTED_PROVIDERS.includes(adapter.name) || allowlist.has(adapter.name),
    );
  }
  // All/Discover default: iNaturalist's most-voted stream is
  // insect specimens — right for Wildlife, wrong as a default
  // wallpaper feed. It stays in nature/wildlife categories.
  if (mode === "popular" && (!provider || provider === "all")) {
    adapters = adapters.filter((adapter) => adapter.name !== "inaturalist");
  }
  const fingerprint = cursorFingerprint({
    mode, provider, query, category, categoryFromQuery,
    tone, color, pageSize, seed,
  });
  // Validate the cursor before anything else: a malformed or
  // foreign cursor is a client error, never a silent restart.
  const cursorState = cursor
    ? await resolveCursorState(cursor, { fingerprint, env })
    : null;

  if (adapters.length === 0) {
    const requested = provider && provider !== "all" ? getProviderAdapter(provider) : null;
    if (requested && !isProviderConfigured(requested, env)) {
      return emptyResult({
        page,
        stopReason: "provider-failure",
        partial: false,
        errors: [{ provider: requested.name, message: "Provider not configured" }],
        attempted: [requested.name],
        failed: [requested.name],
      });
    }
    return emptyResult({ page, stopReason: "exhausted" });
  }

  const filtering = (tone && tone !== "all") || Boolean(color);
  // Backend-authoritative search relevance, applied as provider
  // pages arrive (before queueing): rejected candidates are
  // consumed offsets, never occupy the page, and probing
  // deepens until matches fill the page or providers exhaust.
  let acceptItem = null;
  if (mode === "search") {
    if (categoryFromQuery && category) {
      acceptItem = (item) => isCategoryRelevant(item, category);
    } else {
      const relevanceTokens = query ? queryTokens(query) : [];
      if (relevanceTokens.length === 0 && !category) {
        return emptyResult({ page, stopReason: "exhausted" });
      }
      acceptItem = (item) =>
        isRelevantToQuery(item, relevanceTokens, { category });
    }
  }

  // Provider page size (ask). Kept stable across continuation
  // requests via the cursor, so provider page offsets never
  // shift. Overfetch absorbs quality-gate / relevance /
  // tone-filter attrition within one provider page.
  const perProviderLimit = filtering
    ? Math.min(
        MAX_PER_PROVIDER_FILTERED,
        Math.max(
          1,
          Math.ceil(
            ((pageSize + 1) * FILTER_OVERFETCH_MULTIPLIER) / adapters.length,
          ),
        ),
      )
    : Math.max(1, Math.ceil((pageSize + 1) / adapters.length));
  const perProviderShare = Math.max(1, Math.ceil(pageSize / adapters.length));
  let askSize = filtering
    ? perProviderLimit
    : Math.min(100, perProviderLimit * GATE_OVERFETCH_MULTIPLIER);
  if (acceptItem) {
    askSize = Math.min(
      100,
      Math.max(askSize, perProviderShare * GATE_OVERFETCH_MULTIPLIER * 2),
    );
  }
  if (cursorState) askSize = cursorState.ask;

  const startedAt = Date.now();
  const extractionReserveMs = Math.min(
    EXTRACTION_RESERVE_MS,
    Math.floor(deadlineMs / 3),
  );
  const effectivePage = 1 + seedPageOffset(seed);
  const savedByName = new Map(
    (cursorState?.providers || []).map((saved) => [saved.n, saved]),
  );
  const ctx = {
    states: adapters.map((adapter) =>
      restoreProviderState(adapter, savedByName.get(adapter.name), effectivePage),
    ),
    seenHashes: new Set(cursorState?.seen || []),
    seenTitles: new Set(),
    pageSize,
    filtering,
    museumMode: provider === "all" && (mode === "popular" || categoryFromQuery),
    tone,
    color,
    env,
    populateColor,
    lookupColor,
    acceptItem,
    seed,
    askSize,
    fingerprint,
    startedAt,
    deadlineAt: startedAt + deadlineMs,
    providerBudgetAt:
      startedAt + (filtering ? Math.max(0, deadlineMs - extractionReserveMs) : deadlineMs),
    totalFetchAttempts: 0,
    dedupeByUrl: true,
    fetchPage: (adapter, fetchPage, signal) =>
      mode === "search"
        ? adapter.search({
            query: query || category || "wallpaper",
            category,
            categoryFromQuery,
            page: fetchPage,
            pageSize: askSize,
            env,
            signal,
          })
        : adapter.getPopular({
            page: fetchPage,
            pageSize: askSize,
            env,
            signal,
          }),
  };

  const startSegment = cursorState ? cursorState.seg : 1;
  const targetSegment = cursorState ? startSegment : Math.max(1, page);
  let result = null;
  for (let segment = startSegment; segment <= targetSegment; segment += 1) {
    result = await runSegment(ctx, segment);
    if (segment === targetSegment) break;
    // Cursor-less page simulation: exhausted segments beyond the
    // end are cheap empty pages; any other stop (deadline,
    // budget, provider failure with no continuation) returns
    // the segment actually reached, with its cursor.
    if (result.stopReason !== "exhausted" && !result.hasMore) break;
    if (Date.now() >= ctx.deadlineAt && result.stopReason !== "exhausted") break;
  }
  if (!filtering) delete result.colorStats;
  return result;
}

/**
 * Photographer's works for one provider, on the same
 * continuation state machine as the feeds: cursor resumes
 * exactly, cursor-less `page` simulates segments in-request.
 * Identity metadata comes from returned items' payload identity
 * when available; avatar/profile are never fabricated.
 * Unsupported identity returns an empty page without touching
 * the provider.
 */
export async function getPhotographerWallpapers({
  provider,
  id,
  page = 1,
  pageSize = 20,
  cursor = null,
  env,
  deps = {},
  adapterOverride = null,
  deadlineMs: deadlineOption = null,
}) {
  const deadlineMs = deps.deadlineMs ?? deadlineOption ?? AGGREGATION_DEADLINE_MS;
  const adapter = deps.adapter || adapterOverride || getProviderAdapter(provider);
  const support =
    adapter && typeof adapter.photographerSupport === "function"
      ? adapter.photographerSupport(id)
      : "unsupported";
  const photographer = {
    provider,
    id,
    name: support === "search" ? id : null,
    profileUrl: null,
    avatarUrl: null,
    support,
  };
  const fingerprint = cursorFingerprint({
    mode: "photographer",
    provider,
    pageSize,
    photographerId: String(id),
  });
  const cursorState = cursor
    ? await resolveCursorState(cursor, { fingerprint, env })
    : null;
  if (!adapter || support === "unsupported") {
    return {
      ...emptyResult({ page, stopReason: "exhausted" }),
      photographer,
    };
  }
  if (!isProviderConfigured(adapter, env)) {
    return {
      ...emptyResult({
        page,
        stopReason: "provider-failure",
        partial: false,
        errors: [{ provider: adapter.name, message: "Provider not configured" }],
        attempted: [adapter.name],
        failed: [adapter.name],
      }),
      photographer,
    };
  }

  const askSize = cursorState
    ? cursorState.ask
    : Math.min(100, (pageSize + 1) * GATE_OVERFETCH_MULTIPLIER);
  const startedAt = Date.now();
  const saved = cursorState?.providers.find((entry) => entry.n === adapter.name);
  const ctx = {
    states: [restoreProviderState(adapter, saved, 1)],
    seenHashes: new Set(cursorState?.seen || []),
    seenTitles: new Set(),
    pageSize,
    filtering: false,
    museumMode: false,
    tone: "all",
    color: null,
    env,
    populateColor: populateDominantColor,
    lookupColor: lookupKnownColor,
    acceptItem: null,
    seed: null,
    askSize,
    fingerprint,
    startedAt,
    deadlineAt: startedAt + deadlineMs,
    providerBudgetAt: startedAt + deadlineMs,
    totalFetchAttempts: 0,
    // One photographer's works: distinct ids are distinct works
    // even when a provider reuses a preview URL; feed dedupe by
    // URL is for cross-provider duplicates.
    dedupeByUrl: false,
    fetchPage: (adapterArg, fetchPage, signal) =>
      adapterArg.getPhotographerWallpapers({
        id,
        page: fetchPage,
        pageSize: askSize,
        env,
        signal,
      }),
  };
  const startSegment = cursorState ? cursorState.seg : 1;
  const targetSegment = cursorState ? startSegment : Math.max(1, page);
  let result = null;
  for (let segment = startSegment; segment <= targetSegment; segment += 1) {
    result = await runSegment(ctx, segment);
    if (segment === targetSegment) break;
    if (result.stopReason !== "exhausted" && !result.hasMore) break;
    if (Date.now() >= ctx.deadlineAt && result.stopReason !== "exhausted") break;
  }
  delete result.colorStats;
  // Same partial semantics as the feeds (WS36/WS37): an
  // outright failure with nothing collected is
  // provider-failure (partial false, allProvidersFailed
  // true), not a partial success; partial is only for pages
  // that collected items but were cut short.

  const identityItem =
    support === "api"
      ? result.items[0]
      : result.items.find(
          (item) =>
            String(item.source?.photographerInfo?.id || "").toLowerCase() ===
              String(id).toLowerCase() ||
            String(item.source?.photographer || "").toLowerCase() ===
              String(id).toLowerCase(),
        );
  const info = identityItem?.source?.photographerInfo;
  if (info) {
    photographer.name = info.name ?? photographer.name;
    photographer.profileUrl = info.profileUrl ?? null;
    photographer.avatarUrl = info.avatarUrl ?? null;
  }
  return { ...result, photographer };
}
