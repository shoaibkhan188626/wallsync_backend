import { interleaveBuckets, normalizeUrlKey } from "./interleave.js";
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
export const MUSEUM_PAGE_SHARE = 0.25;
import { seedPageOffset, seededShuffle } from "./seed.js";
import {
  filterPoolByToneColor,
  FILTER_OVERFETCH_MULTIPLIER,
  MAX_COLOR_EXTRACTIONS,
  MAX_PER_PROVIDER_FILTERED,
} from "./colorFilter.js";
import { populateDominantColor } from "../color/dominantColor.js";
import { getActiveAdapters, getProviderAdapter, isProviderConfigured } from "./adapters.js";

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
export const AGGREGATION_DEADLINE_MS = 6000;
export const EXTRACTION_RESERVE_MS = 2000;
// Filtered requests only: once this much of the deadline has
// passed and the pool already holds at least twice a page of
// candidates, remaining stragglers are cut instead of letting
// them consume the extraction budget. Waiting the full provider
// budget for one dead provider starved extraction in live
// testing (amoled yield 5/20); the pool in hand was already
// enough to classify.
export const FILTERED_STRAGGLER_CUTOFF_MS = 2000;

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
// Buckets are always fetched from the first provider page and
// paginated by cursor (see paginateBuckets), so backfill depth
// never shifts the next app page's window: load-more neither
// repeats nor skips items when the provider order is stable.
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
// Deepening rounds (iteration 2): when relevance/tone filtering
// drops so much that the page cannot fill — or a search would
// return a false empty — providers that are not exhausted are
// probed further, continuing from the provider page where the
// previous round stopped, until the window fills, the provider
// is exhausted, the deadline cuts, or these bounds hit. The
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
 * Cursor pagination over provider buckets fetched from the
 * first provider page.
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
  const adapters =
    deps.adapters || adaptersOverride || getActiveAdapters(env, provider);
  if (adapters.length === 0) {
    const requested = provider && provider !== "all" ? getProviderAdapter(provider) : null;
    if (requested && !isProviderConfigured(requested, env)) {
      return {
        items: [],
        hasMore: false,
        errors: [{ provider: requested.name, message: "Provider not configured" }],
        partial: true,
        ...providerContract([requested.name], [requested.name]),
      };
    }
    return {
      items: [],
      hasMore: false,
      errors: [],
      partial: false,
      ...providerContract([], []),
    };
  }

  const startedAt = Date.now();
  const filtering = (tone && tone !== "all") || Boolean(color);
  // The backend is authoritative for search relevance. User
  // search is relevance-guarded while buckets fill (see
  // fetchProviderBucketDetailed), so nonsense queries return an
  // honest empty page and real matches beyond the first
  // candidate window are still reachable by deepening. A query
  // with no significant token (punctuation / generic terms only)
  // and no category signal is empty without touching a provider.
  // A category feed (query derived from the category) is judged
  // on item text against the category keywords — adapters
  // force-tag the derived category onto every item, so the
  // categories field alone would let fuzzy fallbacks through.
  // A search with only a category filter uses that category as
  // the relevance signal.
  let acceptItem = null;
  if (mode === "search") {
    if (categoryFromQuery && category) {
      acceptItem = (item) => isCategoryRelevant(item, category);
    } else {
      const relevanceTokens = query ? queryTokens(query) : [];
      if (relevanceTokens.length === 0 && !category) {
        return {
          items: [],
          hasMore: false,
          errors: [],
          partial: false,
          ...providerContract([], []),
        };
      }
      acceptItem = (item) =>
        isRelevantToQuery(item, relevanceTokens, { category });
    }
  }
  // Ask each provider for its share of one page plus one extra item
  // overall, so hasMore can be answered from items actually in hand.
  // When filtering, overfetch a larger candidate pool to extract+
  // filter from (see FILTER_OVERFETCH_MULTIPLIER).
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
  // Each provider's share of one app page (cursor pagination
  // segment size). The +1 sentinel lives in the bucket target,
  // never in the stride, so it cannot be skipped between pages.
  const perProviderShare = Math.max(1, Math.ceil(pageSize / adapters.length));
  let perProviderAsk = filtering
    ? perProviderLimit
    : Math.min(100, perProviderLimit * GATE_OVERFETCH_MULTIPLIER);
  if (acceptItem) {
    // Widen the candidate window for relevance search: matches
    // may sit behind a run of fuzzy fallbacks in the same
    // provider page.
    perProviderAsk = Math.min(
      100,
      Math.max(perProviderAsk, perProviderShare * GATE_OVERFETCH_MULTIPLIER * 2),
    );
  }

  // Provider phase cutoff: the whole deadline unfiltered; when
  // filtering, leave EXTRACTION_RESERVE_MS of the deadline for
  // colour extraction. Deepening rounds share this budget.
  const extractionReserveMs = Math.min(
    EXTRACTION_RESERVE_MS,
    Math.floor(deadlineMs / 3),
  );
  const providerBudgetMs = filtering
    ? Math.max(0, deadlineMs - extractionReserveMs)
    : deadlineMs;
  const providerAbort = new AbortController();
  const museumMode = mode === "popular" && provider === "all";
  const effectivePage = 1 + seedPageOffset(seed);
  // Cursor pagination (see paginateBuckets): buckets are fetched
  // from the first provider page (plus seed offset) and app pages
  // are simulated in order, so deferred/surplus items carry over
  // instead of being skipped. Filtered requests simulate over
  // tone-matched buckets the same way (see below), which also
  // puts the museum cap after the tone filter.
  const baseMaxPages =
    adapters.length === 1
      ? MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST
      : MAX_PROVIDER_PAGES_PER_REQUEST;
  const maxPagesPerProvider = Math.min(
    15,
    baseMaxPages + (page - 1) * 2 + (acceptItem ? SEARCH_RELEVANCE_EXTRA_PAGES : 0),
  );
  const bucketTarget = filtering
    ? perProviderLimit * page
    : perProviderShare * page + 1;
  const matchedNeeded = pageSize * page + 1;

  const errors = [];
  const providersFailed = [];
  let partial = false;
  let deadlineCut = false;
  const pushError = (providerName, message) => {
    if (!errors.some((e) => e.provider === providerName && e.message === message)) {
      errors.push({ provider: providerName, message });
    }
  };
  // Per-provider collection state across rounds. `stopped` means
  // probing deeper is pointless or unsafe (failed, warned, or cut
  // by the deadline); `exhausted` means the upstream ran out.
  const states = adapters.map((adapter) => ({
    adapter,
    bucket: [],
    seenIds: new Set(),
    nextPage: effectivePage,
    pagesFetched: 0,
    exhausted: false,
    stopped: false,
    failed: false,
  }));
  const canDeepen = (state) =>
    !state.exhausted &&
    !state.stopped &&
    !state.failed &&
    state.pagesFetched < MAX_TOTAL_PROVIDER_PAGES;

  /**
   * One parallel fetch round over `indices`. Returns a Map of
   * provider index -> items newly collected this round. If the
   * provider budget expires mid-round, items a provider already
   * collected (reported via onProgress) are kept as a partial
   * bucket with a timeout warning — never dropped as a failed
   * provider. Only a provider with nothing collected is failed.
   */
  async function fetchRound(indices, targetFor, maxPagesFor, { straggler = false } = {}) {
    const chunks = new Map(indices.map((idx) => [idx, []]));
    const remainingMs = providerBudgetMs - (Date.now() - startedAt);
    if (indices.length === 0 || remainingMs <= 0) {
      if (indices.length > 0) deadlineCut = true;
      return chunks;
    }
    const progress = new Map();
    const promises = indices.map((idx) => {
      const state = states[idx];
      let promise;
      try {
        promise = Promise.resolve(
          fetchProviderBucketDetailed(state.adapter, {
            mode,
            query,
            category,
            categoryFromQuery,
            page: state.nextPage,
            askSize: perProviderAsk,
            target: targetFor(idx),
            env,
            signal: providerAbort.signal,
            maxPages: maxPagesFor(idx),
            acceptItem,
            seenIds: state.seenIds,
            onProgress: (snapshot) => progress.set(idx, snapshot),
          }),
        );
      } catch (error) {
        promise = Promise.reject(error);
      }
      // Settlement tracking also keeps a late rejection from a
      // deadline-cut provider from going unhandled.
      promise.then(
        (value) => progress.set(idx, { ...value, settled: "fulfilled" }),
        (reason) => progress.set(idx, { settled: "rejected", reason }),
      );
      return promise;
    });

    let timer = null;
    let stragglerTimer = null;
    const settled = await Promise.race([
      Promise.allSettled(promises),
      new Promise((resolve) => {
        const cut = () => {
          providerAbort.abort();
          resolve(null);
        };
        timer = setTimeout(cut, remainingMs);
        if (straggler && filtering && adapters.length > 1) {
          // Filtered requests only: once the pool in hand is at
          // least twice a page, cut stragglers instead of letting
          // them consume the extraction budget.
          const poolThreshold = Math.min((pageSize + 1) * 2, bucketTarget);
          stragglerTimer = setInterval(() => {
            if (Date.now() - startedAt < FILTERED_STRAGGLER_CUTOFF_MS) return;
            const poolSize = states.reduce(
              (sum, state, idx) =>
                sum +
                state.bucket.length +
                (progress.get(idx)?.items?.length || 0),
              0,
            );
            const pending = indices.some(
              (idx) => !progress.get(idx)?.settled,
            );
            if (pending && poolSize >= poolThreshold) cut();
          }, 250);
          stragglerTimer.unref?.();
        }
      }),
    ]);
    clearTimeout(timer);
    if (stragglerTimer) clearInterval(stragglerTimer);

    const collect = (idx, items) => {
      states[idx].bucket.push(...items);
      chunks.get(idx).push(...items);
    };
    const collectWarnings = (idx, warnings) => {
      if (warnings?.length > 0) {
        partial = true;
        states[idx].stopped = true;
        warnings.forEach((w) => pushError(w.provider, w.message));
      }
    };
    const failOrWarn = (idx, message) => {
      const state = states[idx];
      state.stopped = true;
      if (state.bucket.length > 0) {
        // Items already in hand stay; this is a partial page
        // with a warning, not a failed provider.
        partial = true;
        pushError(state.adapter.name, message);
      } else {
        state.failed = true;
        if (!providersFailed.includes(state.adapter.name)) {
          providersFailed.push(state.adapter.name);
        }
        pushError(state.adapter.name, message);
      }
    };

    indices.forEach((idx, position) => {
      const state = states[idx];
      const result = settled?.[position];
      if (result?.status === "fulfilled") {
        collect(idx, result.value.items);
        state.nextPage = result.value.nextPage;
        state.pagesFetched += result.value.pagesFetched;
        state.exhausted = result.value.exhausted;
        collectWarnings(idx, result.value.warnings);
        return;
      }
      if (result?.status === "rejected") {
        logProviderError(state.adapter.name, result.reason);
        failOrWarn(idx, "Provider request failed");
        return;
      }
      // Deadline/straggler cut: keep whatever was collected.
      deadlineCut = true;
      partial = true;
      const snapshot = progress.get(idx);
      if (snapshot?.settled === "fulfilled") {
        collect(idx, snapshot.items);
        state.nextPage = snapshot.nextPage;
        state.pagesFetched += snapshot.pagesFetched;
        state.exhausted = snapshot.exhausted;
        collectWarnings(idx, snapshot.warnings);
        return;
      }
      if (snapshot?.items?.length > 0) {
        collect(idx, snapshot.items);
        collectWarnings(idx, snapshot.warnings);
        logProviderError(
          state.adapter.name,
          new Error(
            `${state.adapter.name} API error: cut at ${Date.now() - startedAt}ms by aggregation deadline`,
          ),
        );
        failOrWarn(idx, "Provider request timed out");
        return;
      }
      if (snapshot?.settled === "rejected") {
        logProviderError(state.adapter.name, snapshot.reason);
        failOrWarn(idx, "Provider request failed");
        return;
      }
      logProviderError(
        state.adapter.name,
        new Error(
          `${state.adapter.name} API error: cut at ${Date.now() - startedAt}ms by aggregation deadline`,
        ),
      );
      failOrWarn(idx, "Provider request timed out");
    });
    return chunks;
  }

  // Filtered state: tone-matched buckets built chunk by chunk as
  // candidates arrive, so deepening rounds only classify new
  // candidates and matched order stays a stable prefix.
  const matchedBuckets = adapters.map(() => []);
  let matchedTotal = 0;
  let extractionsUsed = 0;
  let extractionPartial = false;
  let extractionBlocked = false;
  const colorStats = {
    pool: 0, examined: 0, known: 0, matched: 0,
    extractions: 0, budgetExhausted: false,
  };
  async function filterChunk(chunks) {
    const chunkBuckets = adapters.map((_, idx) => chunks.get(idx) || []);
    const bucketIndexByItem = new Map();
    chunkBuckets.forEach((bucket, idx) =>
      bucket.forEach((item) => bucketIndexByItem.set(item, idx)),
    );
    const pool = interleaveBuckets(chunkBuckets, null);
    if (pool.length === 0) return;
    // Stop classifying once the matched window (plus sentinel)
    // is full — except in museum mode, where the cap is computed
    // against photographic matches: stopping early because
    // museum matches filled the limit would leave photographic
    // candidates unclassified and cap against a false count.
    const limit = museumMode
      ? pool.length
      : Math.max(1, matchedNeeded - matchedTotal);
    const result = await filterPoolByToneColor(pool, {
      tone,
      color,
      pageSize: limit,
      env,
      populateColor,
      budgetMs: Math.max(0, deadlineMs - (Date.now() - startedAt)),
      maxExtractions: Math.max(0, MAX_COLOR_EXTRACTIONS - extractionsUsed),
      returnSentinel: true,
    });
    for (const item of result.items) {
      matchedBuckets[bucketIndexByItem.get(item)].push(item);
      matchedTotal += 1;
    }
    extractionsUsed += result.colorStats.extractions;
    colorStats.pool += result.colorStats.pool;
    colorStats.examined += result.colorStats.examined;
    colorStats.known += result.colorStats.known;
    colorStats.matched += result.colorStats.matched;
    colorStats.extractions += result.colorStats.extractions;
    if (result.colorStats.budgetExhausted) {
      colorStats.budgetExhausted = true;
      extractionPartial = true;
      extractionBlocked = true;
    }
    if (
      result.colorStats.extractionCapReached &&
      result.colorStats.unexamined > 0
    ) {
      // Unexamined candidates sit inside the matched prefix;
      // classifying deeper candidates first would skip them.
      extractionPartial = true;
      extractionBlocked = true;
    }
  }

  const allIndices = adapters.map((_, idx) => idx);
  let chunks = await fetchRound(
    allIndices,
    () => bucketTarget,
    () => maxPagesPerProvider,
    { straggler: true },
  );

  // Deepening: while filtering/relevance drops leave the window
  // short (or a search empty) and some provider can still yield,
  // probe deeper instead of returning a short/false-empty page.
  for (let round = 0; round <= MAX_DEEPEN_ROUNDS; round += 1) {
    if (filtering) await filterChunk(chunks);
    if (round === MAX_DEEPEN_ROUNDS || deadlineCut) break;
    if (Date.now() - startedAt >= providerBudgetMs) break;

    let indices;
    let targetFor;
    if (filtering) {
      if (extractionBlocked) break;
      const preview = paginateBuckets(
        matchedBuckets,
        adapters.map((a) => a.name),
        { page, pageSize, share: pageSize, seed: null, museumMode },
      );
      if (preview.items.length >= pageSize && matchedTotal >= matchedNeeded) {
        break;
      }
      indices = allIndices.filter((idx) => canDeepen(states[idx]));
      // Escalate chunk size: a low-yield filter may need several
      // windows of candidates, and round trips are the cost.
      targetFor = () => perProviderLimit * 2 ** round;
    } else if (acceptItem) {
      indices = allIndices.filter(
        (idx) => canDeepen(states[idx]) && states[idx].bucket.length < bucketTarget,
      );
      targetFor = (idx) => bucketTarget - states[idx].bucket.length;
    } else {
      break;
    }
    if (indices.length === 0) break;
    chunks = await fetchRound(
      indices,
      targetFor,
      (idx) =>
        Math.min(
          adapters.length === 1 ? DEEPEN_PAGES_PER_ROUND : 3,
          MAX_TOTAL_PROVIDER_PAGES - states[idx].pagesFetched,
        ),
    );
  }

  const contract = providerContract(
    adapters.map((adapter) => adapter.name),
    providersFailed,
  );
  // `partial` keeps its deadline/backfill-cut meaning for
  // callers, but a failed provider also makes a short page
  // non-exhaustive: hasMore uses the effective value (index.js
  // likewise treats errors as partial in the response meta).
  const effectivePartial = partial || errors.length > 0;
  const anyProviderCanYield = states.some((state) => canDeepen(state));

  if (!filtering) {
    const { items, hasMore } = paginateBuckets(
      states.map((state) => state.bucket),
      adapters.map((a) => a.name),
      { page, pageSize, share: perProviderShare, seed, museumMode },
    );
    // Partial page: short does not mean exhausted — missing
    // providers/deeper windows may have more (All feed capped at
    // 8 on-device with hasMore=false and no continuation). A
    // relevance search that hit the probing bounds with items in
    // hand likewise continues rather than claiming exhaustion.
    return {
      items,
      hasMore:
        hasMore ||
        (effectivePartial && items.length > 0) ||
        (Boolean(acceptItem) && anyProviderCanYield && items.length > 0),
      errors,
      partial,
      ...contract,
    };
  }

  // Filtered: cursor-paginate the tone-matched buckets. Share is
  // a full page so whichever providers actually yield matches can
  // fill the segment (rank order still interleaves them), the
  // museum cap is computed against photographic matches that
  // survived the tone filter, and surplus/deferred matches lead
  // the next page instead of being discarded with the window.
  const { items, hasMore } = paginateBuckets(
    matchedBuckets,
    adapters.map((a) => a.name),
    { page, pageSize, share: pageSize, seed, museumMode },
  );
  return {
    items,
    hasMore:
      hasMore ||
      ((effectivePartial || extractionPartial || anyProviderCanYield) &&
        items.length > 0),
    errors,
    partial: partial || extractionPartial,
    colorStats,
    ...contract,
  };
}

/**
 * Photographer's works for one provider: the same bucket/backfill
 * machinery as a single-provider feed page (bucket fetched from
 * the first provider page to pageSize*page + 1 sentinel, so
 * hasMore is answered from items in hand and the sentinel leads
 * the next page instead of being skipped; tripled ask, deeper
 * backfill), under the same aggregation deadline. On deadline the
 * in-flight fetch is aborted; items already collected by backfill
 * are still returned as an honest partial page, and a first-page
 * timeout/failure is an empty partial page with a provider
 * warning — the feed contract, not a 5xx.
 *
 * photographer metadata comes from the returned items' payload
 * identity when available. With no items, the id is echoed as the
 * name only for search support (where id IS the name); avatar and
 * profile are never fabricated. Unsupported identity returns an
 * empty page without touching the provider.
 */
export async function getPhotographerWallpapers({
  provider,
  id,
  page = 1,
  pageSize = 20,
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
  if (!adapter || support === "unsupported") {
    return {
      items: [],
      hasMore: false,
      errors: [],
      partial: false,
      photographer,
      ...providerContract([], []),
    };
  }
  if (!isProviderConfigured(adapter, env)) {
    return {
      items: [],
      hasMore: false,
      errors: [{ provider: adapter.name, message: "Provider not configured" }],
      partial: true,
      photographer,
      ...providerContract([adapter.name], [adapter.name]),
    };
  }

  const target = pageSize * page + 1;
  const skip = pageSize * (page - 1);
  const askSize = Math.min(100, target * GATE_OVERFETCH_MULTIPLIER);
  const abort = new AbortController();
  const startedAt = Date.now();
  let timedOut = false;
  // These timers must stay ref'd: with unref() the event loop
  // can empty while only the deadline promise is pending, and
  // Node 22's test runner then cancels the awaiting test (the
  // registry deadline test) instead of letting it settle. In
  // Workers setTimeout returns a number and ref/unref do not
  // exist, so ref'd is also the portable behaviour.
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, deadlineMs);

  // Collect across deepening rounds, tracking progress as it
  // happens: on deadline (or the grace race against an adapter
  // that ignores the abort signal) items already collected are
  // returned as a partial page, not dropped as a failure. Only
  // a failure with nothing collected fails the provider.
  const bucket = [];
  const seenIds = new Set();
  const errors = [];
  const providersFailed = [];
  let partial = false;
  let nextPage = 1;
  let pagesFetched = 0;
  let exhausted = false;
  let stopped = false;
  const pushError = (message) => {
    if (!errors.some((e) => e.provider === adapter.name && e.message === message)) {
      errors.push({ provider: adapter.name, message });
    }
  };
  let graceTimer = null;
  try {
    for (let round = 0; round <= MAX_DEEPEN_ROUNDS; round += 1) {
      if (bucket.length >= target || exhausted || stopped) break;
      if (round > 0 && timedOut) break;
      let progress = null;
      let failure = null;
      let result = null;
      const grace = new Promise((resolve) => {
        graceTimer = setTimeout(
          () => resolve(null),
          Math.max(0, deadlineMs + 1000 - (Date.now() - startedAt)),
        );
      });
      try {
        result = await Promise.race([
          fetchProviderBucketDetailed(adapter, {
            mode: "photographer",
            photographerId: id,
            page: nextPage,
            askSize,
            target: target - bucket.length,
            env,
            signal: abort.signal,
            maxPages:
              round === 0
                ? Math.min(15, MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST + (page - 1) * 2)
                : Math.min(
                    DEEPEN_PAGES_PER_ROUND,
                    MAX_TOTAL_PROVIDER_PAGES - pagesFetched,
                  ),
            seenIds,
            onProgress: (snapshot) => {
              progress = snapshot;
            },
          }),
          grace,
        ]);
      } catch (error) {
        failure = error;
      } finally {
        clearTimeout(graceTimer);
      }
      if (result) {
        bucket.push(...result.items);
        nextPage = result.nextPage;
        pagesFetched += result.pagesFetched;
        exhausted = result.exhausted;
        if (result.warnings.length > 0) {
          partial = true;
          stopped = true;
          result.warnings.forEach((w) => pushError(w.message));
        } else if (timedOut && bucket.length < target) {
          partial = true;
          stopped = true;
          pushError("Provider request timed out");
        }
      } else {
        // Grace race won (adapter ignored the abort) or the
        // fetch failed: keep collected items as partial.
        partial = true;
        stopped = true;
        if (progress?.items?.length > 0) bucket.push(...progress.items);
        progress?.warnings?.forEach((w) => pushError(w.message));
        logProviderError(
          adapter.name,
          failure ||
            new Error(`${adapter.name} API error: cut by aggregation deadline`),
        );
        if (bucket.length === 0) providersFailed.push(adapter.name);
        pushError(
          timedOut ? "Provider request timed out" : "Provider request failed",
        );
      }
      if (pagesFetched >= MAX_TOTAL_PROVIDER_PAGES) break;
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
  }

  const items = bucket.slice(skip, skip + pageSize);
  const hasMore =
    bucket.length > skip + pageSize ||
    (partial && items.length > 0);

  // Identity metadata from the payload: for api support the
  // provider filter guarantees these are the photographer's, so
  // the first item speaks for them (its id may be the numeric
  // form of a login id). For search support only an exact-match
  // item does; otherwise the echoed name stands alone.
  const identityItem =
    support === "api"
      ? items[0]
      : items.find(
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

  return {
    items,
    hasMore,
    errors,
    partial,
    photographer,
    ...providerContract([adapter.name], providersFailed),
  };
}
