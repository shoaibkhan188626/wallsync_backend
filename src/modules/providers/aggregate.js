import { interleaveBuckets, interleaveAndPaginate } from "./interleave.js";
import { filterRelevantBuckets } from "./relevance.js";

// Museum-collection providers: valuable, but their popular feeds
// (portrait paintings, manuscripts, artefacts) dominated the All
// feed on-device when photographic providers were slow/down.
// In popular mode they are interleaved last and capped per page
// whenever photographic providers contributed.
export const MUSEUM_PROVIDERS = new Set(["artic", "smithsonian"]);
export const MUSEUM_PAGE_SHARE = 0.25;
import { seedPageOffset } from "./seed.js";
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
// Trade-off: backfill consumes provider pages the next app page
// would have fetched, so load-more can repeat some items when
// backfill fired; a full first page was judged worth that, and
// the tripled ask makes backfill the exception, not the norm.
export const GATE_OVERFETCH_MULTIPLIER = 3;
export const MAX_PROVIDER_PAGES_PER_REQUEST = 3;
// Single-provider pages carry the whole page alone and live
// attrition is heavier there (Wikimedia/NASA travel search
// survived ~4-5 per page), so they may probe deeper; the
// deadline still bounds total time and subrequests stay small
// because only one adapter is fetching.
export const MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST = 5;

/**
 * Fetch one provider bucket, backfilling subsequent provider
 * pages while gate attrition leaves it short of `target` unique
 * items. Bounded by MAX_PROVIDER_PAGES_PER_REQUEST and the
 * aggregation deadline signal. A backfill-page failure keeps the
 * items already in hand; a first-page failure propagates so the
 * provider is reported failed exactly as before.
 */
export async function fetchProviderBucket(
  adapter,
  { mode, query, category, categoryFromQuery, page, askSize, target, env, signal, maxPages = MAX_PROVIDER_PAGES_PER_REQUEST, photographerId = null },
) {
  const bucket = [];
  const seen = new Set();
  let consecutiveEmptyPages = 0;
  for (
    let pageOffset = 0;
    pageOffset < maxPages && bucket.length < target;
    pageOffset += 1
  ) {
    if (pageOffset > 0 && signal?.aborted) break;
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
      if (bucket.length > 0) break;
      throw error;
    }
    let added = 0;
    for (const item of items || []) {
      if (bucket.length >= target) break;
      if (!item?.id || seen.has(item.id)) continue;
      seen.add(item.id);
      bucket.push(item);
      added += 1;
    }
    // Adapters return gate survivors only, so an empty page means
    // upstream exhaustion OR a fully-rejected page; two in a row
    // is treated as exhausted rather than burning the deadline.
    consecutiveEmptyPages = added === 0 ? consecutiveEmptyPages + 1 : 0;
    if (consecutiveEmptyPages >= 2) break;
  }
  return bucket;
}

/** One-line provider error log: provider id + reason, no stack. */
export function logProviderError(providerName, reason) {
  const message = String(reason?.message || reason || "unknown error")
    .replace(/\s+/g, " ")
    .slice(0, 200);
  console.error(`[provider:${providerName}] ${message}`);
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
      };
    }
    return { items: [], hasMore: false, errors: [], partial: false };
  }

  const startedAt = Date.now();
  const filtering = (tone && tone !== "all") || Boolean(color);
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
  const perProviderAsk = filtering
    ? perProviderLimit
    : Math.min(100, perProviderLimit * GATE_OVERFETCH_MULTIPLIER);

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

  // Offset-window pagination: each provider bucket is fetched
  // from the first provider page (plus seed offset) up to
  // page*share survivors, then sliced to this app page's window.
  // The old mapping (app page N -> provider page N, tripled ask,
  // backfill into later provider pages) both repeated items on
  // load-more (backfill ate the next page's window) and skipped
  // surplus survivors discarded by interleave. Fetch depth is
  // capped; hitting the cap on a deep page yields a partial page
  // rather than unbounded provider probing.
  const baseMaxPages =
    adapters.length === 1
      ? MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST
      : MAX_PROVIDER_PAGES_PER_REQUEST;
  const maxPagesPerProvider = Math.min(15, baseMaxPages + (page - 1) * 2);
  const bucketTarget = perProviderLimit * page;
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
        fetchProviderBucket(adapter, {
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
              sum + (state.status === "fulfilled" ? state.value.length : 0),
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
  let partial = false;
  if (settled === null) {
    partial = true;
    // Collect whoever already answered; name the rest as timed
    // out. Their fetches were aborted by providerAbort above.
    states.forEach((result, idx) => {
      const adapterName = adapters[idx].name;
      if (result.status === "fulfilled") {
        buckets.push(result.value);
        bucketNames.push(adapterName);
      } else if (result.status === "rejected") {
        logProviderError(adapterName, result.reason);
        errors.push({ provider: adapterName, message: "Provider request failed" });
      } else {
        logProviderError(
          adapterName,
          new Error(
            `${adapterName} API error: cut at ${Date.now() - startedAt}ms by aggregation deadline`,
          ),
        );
        errors.push({ provider: adapterName, message: "Provider request timed out" });
      }
    });
  } else {
    settled.forEach((result, idx) => {
      const adapterName = adapters[idx].name;
      if (result.status === "fulfilled") {
        buckets.push(result.value);
        bucketNames.push(adapterName);
      } else {
        // Log one concise line server-side; clients only learn
        // which provider failed.
        logProviderError(adapterName, result.reason);
        errors.push({ provider: adapterName, message: "Provider request failed" });
      }
    });
  }

  // Slice each bucket to this page's window; a bucket that could
  // not reach the window (fetch-depth cap) makes the page partial.
  let windowed = buckets.map((bucket) => {
    if (bucket.length < bucketTarget && bucket.length > bucketSkip) {
      // Reached into the window but not through it: may be real
      // exhaustion, so not partial on its own.
    }
    return bucket.slice(bucketSkip, bucketTarget);
  });

  // `partial` keeps its deadline-cut meaning for callers, but a
  // failed provider also makes a short page non-exhaustive:
  // hasMore uses the effective value (index.js likewise treats
  // errors as partial in the response meta).
  const effectivePartial = partial || errors.length > 0;
  // User search (not category-derived): drop zero-overlap fuzzy
  // fallbacks so nonsense queries return an honest empty page.
  if (mode === "search" && !categoryFromQuery && query) {
    windowed = filterRelevantBuckets(windowed, query);
  }
  let museumTruncated = false;
  if (mode === "popular" && provider === "all") {
    const photographic = [];
    const museum = [];
    windowed.forEach((bucket, i) => {
      (MUSEUM_PROVIDERS.has(bucketNames[i]) ? museum : photographic).push(bucket);
    });
    if (photographic.some((b) => b.length > 0) && museum.length > 0) {
      const cap = Math.max(1, Math.ceil(pageSize * MUSEUM_PAGE_SHARE));
      let kept = 0;
      const cappedMuseum = museum.map((bucket) => {
        const slice = bucket.slice(0, Math.max(0, cap - kept));
        if (slice.length < bucket.length) museumTruncated = true;
        kept += slice.length;
        return slice;
      });
      windowed = [...photographic, ...cappedMuseum];
    }
  }

  if (!filtering) {
    const { items, hasMore } = interleaveAndPaginate(windowed, pageSize, seed);
    // Partial page: short does not mean exhausted — missing
    // providers/deeper windows may have more (All feed capped at
    // 8 on-device with hasMore=false and no continuation).
    return { items, hasMore: hasMore || museumTruncated || (effectivePartial && items.length > 0), errors, partial };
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
  };
}

/**
 * Photographer's works for one provider: the same bucket/backfill
 * machinery as a single-provider feed page (target pageSize+1 so
 * hasMore is answered from items in hand, tripled ask, deeper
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
    return { items: [], hasMore: false, errors: [], partial: false, photographer };
  }

  const target = (pageSize + 1) * page;
  const skip = (pageSize + 1) * (page - 1);
  const askSize = Math.min(100, target * GATE_OVERFETCH_MULTIPLIER);
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, deadlineMs);
  timer.unref?.();

  let bucket = null;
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
    graceTimer.unref?.();
    bucket = await Promise.race([
      fetchProviderBucket(adapter, {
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
  let partial = false;
  if (failure || bucket === null) {
    partial = true;
    logProviderError(
      adapter.name,
      failure ||
        new Error(
          `${adapter.name} API error: cut by aggregation deadline`,
        ),
    );
    errors.push({
      provider: adapter.name,
      message: timedOut
        ? "Provider request timed out"
        : "Provider request failed",
    });
    bucket = [];
  } else if (timedOut && bucket.length < target) {
    // Deadline cut a backfill page; what is in hand is real but
    // the page may be short.
    partial = true;
    errors.push({
      provider: adapter.name,
      message: "Provider request timed out",
    });
  }

  const windowed = bucket.slice(skip, target);
  const items = windowed.slice(0, pageSize);
  const hasMore = windowed.length > pageSize;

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

  return { items, hasMore, errors, partial, photographer };
}
