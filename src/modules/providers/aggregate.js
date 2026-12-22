import { interleaveBuckets, normalizeUrlKey } from "./interleave.js";
import { isRelevantToQuery, queryTokens } from "./relevance.js";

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
  { mode, query, category, categoryFromQuery, page, askSize, target, env, signal, maxPages = MAX_PROVIDER_PAGES_PER_REQUEST, photographerId = null, acceptItem = null },
) {
  const bucket = [];
  const warnings = [];
  const seen = new Set();
  let consecutiveEmptyPages = 0;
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
    if (pageOffset > 0 && signal?.aborted) {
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
    if (consecutiveEmptyPages >= 2) break;
  }
  return { items: bucket, warnings };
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
export function museumAllowance(photoCount) {
  if (photoCount <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor(
    (photoCount * MUSEUM_PAGE_SHARE) / (1 - MUSEUM_PAGE_SHARE),
  );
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
      ? museumAllowance(photoCount)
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

/**
 * Museum cap for a filtered candidate pool window (tone/colour
 * requests keep windowed candidate pools): trim museum buckets
 * to the allowance beside the photographic candidates actually
 * present, instead of a share of the requested pageSize.
 */
function capMuseumWindow(windowed, bucketNames) {
  let photoCount = 0;
  windowed.forEach((bucket, index) => {
    if (!MUSEUM_PROVIDERS.has(bucketNames[index])) photoCount += bucket.length;
  });
  if (photoCount === 0) return windowed;
  let kept = 0;
  const allowance = museumAllowance(photoCount);
  return windowed.map((bucket, index) => {
    if (!MUSEUM_PROVIDERS.has(bucketNames[index])) return bucket;
    const slice = bucket.slice(0, Math.max(0, allowance - kept));
    kept += slice.length;
    return slice;
  });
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
  // User search (not category-derived) is relevance-guarded:
  // zero-overlap fuzzy fallbacks are dropped while buckets fill
  // (see fetchProviderBucketDetailed), so nonsense queries
  // return an honest empty page and real matches beyond the
  // first candidate window are still reachable. A query with no
  // significant token (punctuation / generic terms only) has no
  // signal to match against and is empty without touching a
  // provider — unless a category filter supplies the signal.
  const relevanceTokens =
    mode === "search" && !categoryFromQuery && query
      ? queryTokens(query)
      : null;
  if (relevanceTokens && relevanceTokens.length === 0 && !category) {
    return {
      items: [],
      hasMore: false,
      errors: [],
      partial: false,
      ...providerContract([], []),
    };
  }
  const acceptItem = relevanceTokens?.length
    ? (item) => isRelevantToQuery(item, relevanceTokens)
    : null;
  // Ask each provider for its share of one page plus one extra item
  // overall, so hasMore can be answered from items actually in hand.
  // When filtering, overfetch a larger pool to extract+filter from
  // (see FILTER_OVERFETCH_MULTIPLIER); unfiltered asks are unchanged.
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
  // What each fetch actually asks upstream: filtered asks already
  // overfetch for the colour pool; unfiltered asks double so gate
  // attrition rarely needs a backfill round trip (see
  // GATE_OVERFETCH_MULTIPLIER). perProviderLimit stays the bucket
  // target backfill aims for.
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
  // colour extraction. A single-provider request gets the same
  // budget — it either answers in time or the page is partial.
  const extractionReserveMs = Math.min(
    EXTRACTION_RESERVE_MS,
    Math.floor(deadlineMs / 3),
  );
  const providerBudgetMs = filtering
    ? Math.max(0, deadlineMs - extractionReserveMs)
    : deadlineMs;
  const providerAbort = new AbortController();

  // Cursor pagination (see paginateBuckets): each bucket is
  // fetched from the first provider page (plus seed offset) up
  // to share*page survivors plus one sentinel, and app pages
  // are simulated in order so deferred/surplus items carry
  // over instead of being skipped. Filtered requests keep a
  // windowed candidate pool per app page (colour extraction is
  // budgeted per request, so reclassifying earlier pages'
  // candidates is not viable); relevance filtering still
  // happens while the bucket fills, before the window slice.
  // Fetch depth is capped rather than probing unboundedly.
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
  const bucketSkip = perProviderLimit * (page - 1);
  const effectivePage = 1 + seedPageOffset(seed);
  // Track each provider's settlement as it happens so that, if the
  // deadline fires, whoever already answered can be collected
  // synchronously. The tracking handlers also mean a provider
  // dropped at the deadline rejecting later (abort) is expected,
  // not an unhandled rejection.
  const states = adapters.map(() => ({ status: "pending" }));
  const adapterPromises = adapters.map((adapter, idx) => {
    let promise;
    try {
      promise = Promise.resolve(
        fetchProviderBucketDetailed(adapter, {
          mode,
          query,
          category,
          categoryFromQuery,
          page: effectivePage,
          askSize: perProviderAsk,
          target: bucketTarget,
          env,
          signal: providerAbort.signal,
          maxPages: maxPagesPerProvider,
          acceptItem,
        }),
      );
    } catch (error) {
      promise = Promise.reject(error);
    }
    promise.then(
      (value) => {
        states[idx] = { status: "fulfilled", value };
      },
      (reason) => {
        states[idx] = { status: "rejected", reason };
      },
    );
    return promise;
  });

  // Wait for every provider, but no longer than the provider
  // budget: whoever has answered by then forms the pool. The
  // deadline timer aborts in-flight provider fetches as it fires.
  // Filtered requests also cut stragglers early once the pool in
  // hand is sufficient (see FILTERED_STRAGGLER_CUTOFF_MS).
  let providerTimer = null;
  let stragglerTimer = null;
  const settled = await Promise.race([
    Promise.allSettled(adapterPromises),
    new Promise((resolve) => {
      const cut = () => {
        providerAbort.abort();
        resolve(null);
      };
      providerTimer = setTimeout(cut, providerBudgetMs);
      if (filtering && adapters.length > 1) {
        // Buckets are capped at bucketTarget, so the threshold
        // cannot exceed what one answered provider can supply.
        const poolThreshold = Math.min((pageSize + 1) * 2, bucketTarget);
        stragglerTimer = setInterval(() => {
          if (Date.now() - startedAt < FILTERED_STRAGGLER_CUTOFF_MS) {
            return;
          }
          const poolSize = states.reduce(
            (sum, state) =>
              sum + (state.status === "fulfilled" ? state.value.items.length : 0),
            0,
          );
          const pending = states.some((state) => state.status === "pending");
          if (pending && poolSize >= poolThreshold) cut();
        }, 250);
        stragglerTimer.unref?.();
      }
    }),
  ]);
  clearTimeout(providerTimer);
  if (stragglerTimer) clearInterval(stragglerTimer);

  const buckets = [];
  const bucketNames = [];
  const errors = [];
  const providersFailed = [];
  let partial = false;
  const collectBucket = (result, adapterName) => {
    buckets.push(result.items);
    bucketNames.push(adapterName);
    // Backfill failures after items were collected: partial
    // page with a provider warning, not a failed provider.
    if (result.warnings.length > 0) {
      partial = true;
      errors.push(...result.warnings);
    }
  };
  if (settled === null) {
    partial = true;
    // Collect whoever already answered; name the rest as timed
    // out. Their fetches were aborted by providerAbort above.
    states.forEach((result, idx) => {
      const adapterName = adapters[idx].name;
      if (result.status === "fulfilled") {
        collectBucket(result.value, adapterName);
      } else if (result.status === "rejected") {
        logProviderError(adapterName, result.reason);
        providersFailed.push(adapterName);
        errors.push({ provider: adapterName, message: "Provider request failed" });
      } else {
        logProviderError(
          adapterName,
          new Error(
            `${adapterName} API error: cut at ${Date.now() - startedAt}ms by aggregation deadline`,
          ),
        );
        providersFailed.push(adapterName);
        errors.push({ provider: adapterName, message: "Provider request timed out" });
      }
    });
  } else {
    settled.forEach((result, idx) => {
      const adapterName = adapters[idx].name;
      if (result.status === "fulfilled") {
        collectBucket(result.value, adapterName);
      } else {
        // Log one concise line server-side; clients only learn
        // which provider failed.
        logProviderError(adapterName, result.reason);
        providersFailed.push(adapterName);
        errors.push({ provider: adapterName, message: "Provider request failed" });
      }
    });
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
  const museumMode = mode === "popular" && provider === "all";

  if (!filtering) {
    const { items, hasMore } = paginateBuckets(buckets, bucketNames, {
      page,
      pageSize,
      share: perProviderShare,
      seed,
      museumMode,
    });
    // Partial page: short does not mean exhausted — missing
    // providers/deeper windows may have more (All feed capped at
    // 8 on-device with hasMore=false and no continuation).
    return {
      items,
      hasMore: hasMore || (effectivePartial && items.length > 0),
      errors,
      partial,
      ...contract,
    };
  }
  // Filtered: slice each bucket to this page's candidate window
  // (relevance was already applied while buckets filled), then
  // cap museum candidates against the photographic candidates
  // actually present.
  let windowed = buckets.map((bucket) =>
    bucket.slice(bucketSkip, bucketTarget),
  );
  if (museumMode) {
    const photographic = [];
    const museum = [];
    windowed.forEach((bucket, i) => {
      (MUSEUM_PROVIDERS.has(bucketNames[i]) ? museum : photographic).push(bucket);
    });
    windowed = capMuseumWindow([...photographic, ...museum], [
      ...bucketNames.filter((name) => !MUSEUM_PROVIDERS.has(name)),
      ...bucketNames.filter((name) => MUSEUM_PROVIDERS.has(name)),
    ]);
  }
  const pool = interleaveBuckets(windowed, seed);
  const extractionBudgetMs = Math.max(
    0,
    deadlineMs - (Date.now() - startedAt),
  );
  const { items, hasMore, colorStats, partial: extractionPartial } =
    await filterPoolByToneColor(pool, {
      tone,
      color,
      pageSize,
      env,
      populateColor,
      budgetMs: extractionBudgetMs,
    });
  return {
    items,
    hasMore: hasMore || ((effectivePartial || extractionPartial) && items.length > 0),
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

  let bucketResult = null;
  let failure = null;
  let graceTimer = null;
  let resolveGrace;
  const grace = new Promise((resolve) => {
    resolveGrace = resolve;
  });
  try {
    // Real adapters settle promptly once aborted (their fetches
    // carry the signal), returning backfill items already in
    // hand. The grace race only guards an adapter that ignores
    // the signal, so the route still answers near the deadline.
    graceTimer = setTimeout(() => resolveGrace(null), deadlineMs + 1000);
    bucketResult = await Promise.race([
      fetchProviderBucketDetailed(adapter, {
        mode: "photographer",
        photographerId: id,
        page: 1,
        askSize,
        target,
        env,
        signal: abort.signal,
        maxPages: Math.min(15, MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST + (page - 1) * 2),
      }),
      grace,
    ]);
  } catch (error) {
    failure = error;
  } finally {
    clearTimeout(timer);
    clearTimeout(graceTimer);
  }

  const errors = [];
  const providersFailed = [];
  let partial = false;
  let bucket = bucketResult?.items || [];
  if (failure || bucketResult === null) {
    partial = true;
    logProviderError(
      adapter.name,
      failure ||
        new Error(
          `${adapter.name} API error: cut by aggregation deadline`,
        ),
    );
    providersFailed.push(adapter.name);
    errors.push({
      provider: adapter.name,
      message: timedOut
        ? "Provider request timed out"
        : "Provider request failed",
    });
    bucket = [];
  } else {
    // Backfill failure/deadline cut after items were collected:
    // partial page with a warning, not a failed provider.
    if (bucketResult.warnings.length > 0) {
      partial = true;
      errors.push(...bucketResult.warnings);
    } else if (timedOut && bucket.length < target) {
      // Deadline cut a backfill page; what is in hand is real
      // but the page may be short.
      partial = true;
      errors.push({
        provider: adapter.name,
        message: "Provider request timed out",
      });
    }
  }

  const items = bucket.slice(skip, skip + pageSize);
  const hasMore = bucket.length > skip + pageSize;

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
