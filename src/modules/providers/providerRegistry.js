import { nasaAdapter } from "./nasa/nasaAdapter.js";
import { openverseAdapter } from "./openverse/openverseAdapter.js";
import { wikimediaAdapter } from "./wikimedia/wikimediaAdapter.js";
import { unsplashAdapter } from "./unsplash/unsplashAdapter.js";
import { articAdapter } from "./artic/articAdapter.js";
import { inaturalistAdapter } from "./inaturalist/inaturalistAdapter.js";
import { smithsonianAdapter } from "./smithsonian/smithsonianAdapter.js";
import { matchesToneColor, normalizeHexColor } from "../color/colorMath.js";
import { populateDominantColor } from "../color/dominantColor.js";

const ADAPTERS = {
  unsplash: unsplashAdapter,
  nasa: nasaAdapter,
  wikimedia: wikimediaAdapter,
  openverse: openverseAdapter,
  artic: articAdapter,
  inaturalist: inaturalistAdapter,
  smithsonian: smithsonianAdapter,
};

export function getProviderAdapter(providerName) {
  return ADAPTERS[String(providerName || "").toLowerCase()] || null;
}

export function getActiveAdapters(env, requestedProvider = "all") {
  if (requestedProvider && requestedProvider !== "all") {
    const single = getProviderAdapter(requestedProvider);
    return single ? [single] : [];
  }
  return Object.values(ADAPTERS).filter((adapter) =>
    typeof adapter.isConfigured === "function"
      ? adapter.isConfigured(env)
      : true,
  );
}

/**
 * Seeded refresh: a seed deterministically (a) offsets which provider
 * page is fetched and (b) shuffles the interleaved pool, so the same
 * seed always yields the same feed (stable pagination) while a new
 * seed yields genuinely different wallpapers, not a reordered page 1.
 * Offset is 1..MAX_SEED_PAGE_OFFSET so a seeded page 1 never fetches
 * the same provider page as the unseeded feed.
 */
export const MAX_SEED_PAGE_OFFSET = 5;

export function hashSeed(seed) {
  // FNV-1a 32-bit: tiny, stable across runs/platforms.
  let hash = 0x811c9dc5;
  const text = String(seed);
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function seedPageOffset(seed) {
  if (!seed) return 0;
  return 1 + (hashSeed(seed) % MAX_SEED_PAGE_OFFSET);
}

export function seededShuffle(items, seed) {
  const shuffled = [...items];
  if (!seed || shuffled.length < 2) return shuffled;
  // mulberry32 PRNG seeded from the string hash.
  let state = hashSeed(seed);
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function normalizeUrlKey(raw) {
  try {
    const url = new URL(raw);
    return `${url.hostname}${url.pathname}`.toLowerCase();
  } catch {
    return String(raw || "").toLowerCase();
  }
}

/**
 * Interleave provider buckets round-robin and dedupe across
 * providers (same id, or same normalized image URL from two
 * providers). Returns the whole pool in feed order.
 */
export function interleaveBuckets(buckets, seed = null) {
  const interleaved = [];
  const seen = new Set();
  const maxLen = Math.max(0, ...buckets.map((b) => b.length));
  for (let i = 0; i < maxLen; i += 1) {
    for (const bucket of buckets) {
      const candidate = bucket[i];
      if (!candidate) continue;
      const keys = [
        `id:${candidate.id}`,
        `url:${normalizeUrlKey(candidate.source?.originalUrl || candidate.source?.previewUrl)}`,
      ];
      if (keys.some((k) => seen.has(k))) continue;
      keys.forEach((k) => seen.add(k));
      interleaved.push(candidate);
    }
  }
  return seed ? seededShuffle(interleaved, seed) : interleaved;
}

/**
 * Interleave, then slice to pageSize. hasMore is honest: true only
 * when more items were in hand than the page returned. No invented
 * total.
 */
export function interleaveAndPaginate(buckets, pageSize, seed = null) {
  const pool = interleaveBuckets(buckets, seed);
  return {
    items: pool.slice(0, pageSize),
    hasMore: pool.length > pageSize,
  };
}

// Tone/colour filtering (Phase B). Live yields on the popular pool
// (2026-12-14): dark ~70% of extracted items, amoled ~20%, a single
// chromatic bucket such as blue only ~5%. A 4x overfetch therefore
// fills a dark page comfortably and an amoled page usually, while
// rare colours honestly return a short page rather than fetching
// unboundedly. Per-provider asks are capped (adapters apply their
// own caps too: Openverse 20, Unsplash 30, Wikimedia 50, the
// internally-overfetching Artic/iNaturalist/Smithsonian 100 rows).
export const FILTER_OVERFETCH_MULTIPLIER = 4;
export const MAX_PER_PROVIDER_FILTERED = 30;
// Hard cap on colour extractions per request: each is a subrequest
// plus a decode, so this bounds Worker subrequests/CPU/latency.
// Provider-supplied colours (Unsplash) do not count against it.
// Extraction stops early once a page plus one extra match is in
// hand, so common filters examine far fewer than the cap.
export const MAX_COLOR_EXTRACTIONS = 64;
export const COLOR_EXTRACTION_CONCURRENCY = 8;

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

/**
 * Extract colours in pool order (bounded concurrency, continuous:
 * a slow thumbnail occupies only its own slot, it does not stall
 * a whole batch) and keep only tone/color matches. Unknown colour
 * (extraction failed/unsupported/not reached within budget) is
 * excluded — never padded with non-matching or unknown items.
 * hasMore stays honest: true only when more matches were found
 * than the page returned.
 *
 * `budgetMs` (null = unbounded, direct/test callers) bounds the
 * extraction phase: launching stops at the deadline, each
 * extraction's fetch timeout is capped at the remaining budget,
 * and whatever has been classified by then is returned with
 * `colorStats.budgetExhausted` set when unexamined pool items
 * remained. Extracted colours are cached by populateColor
 * (isolate + KV), so a partial page warms the next request.
 * Matches are returned in pool order regardless of completion
 * order.
 */
export async function filterPoolByToneColor(
  pool,
  {
    tone = "all",
    color = null,
    pageSize = 20,
    env = null,
    populateColor = populateDominantColor,
    budgetMs = null,
  } = {},
) {
  const deadlineAt = budgetMs === null ? null : Date.now() + budgetMs;
  const remainingMs = () =>
    deadlineAt === null ? null : deadlineAt - Date.now();

  const matches = []; // { index, item }
  let examined = 0;
  let known = 0;
  let extractions = 0;
  let nextIndex = 0;
  let budgetExhausted = false;

  await new Promise((resolve) => {
    let inFlight = 0;
    let finished = false;
    let deadlineTimer = null;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      resolve();
    };

    if (deadlineAt !== null) {
      deadlineTimer = setTimeout(() => {
        // Pool items never launched, or extractions still in
        // flight at the deadline, mean the page is partial.
        if (nextIndex < pool.length || inFlight > 0) {
          budgetExhausted = true;
        }
        finish();
      }, Math.max(0, budgetMs));
    }

    const launch = () => {
      while (
        !finished &&
        inFlight < COLOR_EXTRACTION_CONCURRENCY &&
        matches.length <= pageSize &&
        nextIndex < pool.length
      ) {
        const index = nextIndex;
        const item = pool[index];
        const supplied = normalizeHexColor(item?.metadata?.dominantColor);
        const remaining = remainingMs();
        nextIndex += 1;
        if (!supplied && remaining !== null && remaining <= 0) {
          // Budget spent: skip uncoloured items (unknown colour
          // is excluded, never padded in) but keep scanning —
          // later provider-supplied colours are still free.
          budgetExhausted = true;
          continue;
        }
        if (supplied) {
          // Provider-supplied colour (Unsplash) is free: classify
          // synchronously, no extraction slot, no budget spent.
          examined += 1;
          known += 1;
          if (item?.metadata) item.metadata.dominantColor = supplied;
          if (matchesToneColor(supplied, tone, color)) {
            matches.push({ index, item });
          }
          continue;
        }
        if (extractions >= MAX_COLOR_EXTRACTIONS) {
          // Cap reached for uncoloured items; keep scanning,
          // later items may carry a provider-supplied colour.
          continue;
        }
        extractions += 1;
        inFlight += 1;
        // populateColor never throws by contract (null on
        // failure), but a throwing override must not take the
        // whole feed down either. Its fetch timeout is capped at
        // the remaining budget so in-flight extractions abort at
        // the deadline instead of running past the response.
        Promise.resolve()
          .then(() =>
            populateColor(item, {
              env,
              ...(remaining === null ? {} : { timeoutMs: remaining }),
            }),
          )
          .catch(() => null)
          .then((colorValue) => {
            inFlight -= 1;
            if (finished) return; // classified after the deadline
            examined += 1;
            const hex = normalizeHexColor(
              colorValue ?? item?.metadata?.dominantColor,
            );
            if (item?.metadata) item.metadata.dominantColor = hex;
            if (hex) known += 1;
            if (matchesToneColor(hex, tone, color)) {
              matches.push({ index, item });
            }
            if (matches.length > pageSize) {
              // Page plus one extra in hand: return now rather
              // than waiting on slow in-flight thumbnails. They
              // finish (or abort at their budget cap) in the
              // background and still populate the colour cache.
              finish();
              return;
            }
            launch();
          });
      }
      if (
        matches.length > pageSize ||
        (inFlight === 0 && nextIndex >= pool.length)
      ) {
        finish();
      }
    };

    launch();
  });

  matches.sort((a, b) => a.index - b.index);
  return {
    items: matches.slice(0, pageSize).map((match) => match.item),
    hasMore: matches.length > pageSize,
    partial: budgetExhausted,
    colorStats: {
      pool: pool.length,
      examined,
      known,
      matched: matches.length,
      extractions,
      budgetExhausted,
    },
  };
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
  // Test seams; production callers never pass these.
  adaptersOverride = null,
  populateColor = populateDominantColor,
  deadlineMs = AGGREGATION_DEADLINE_MS,
}) {
  const adapters = adaptersOverride || getActiveAdapters(env, provider);
  if (adapters.length === 0) {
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

  // Seeded refresh fetches a deeper provider page; pagination within
  // one seed stays stable because the offset is fixed for that seed.
  const effectivePage = page + seedPageOffset(seed);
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
          target: perProviderLimit,
          env,
          signal: providerAbort.signal,
          maxPages:
            adapters.length === 1
              ? MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST
              : MAX_PROVIDER_PAGES_PER_REQUEST,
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
        const poolThreshold = (pageSize + 1) * 2;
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
      } else {
        // Log one concise line server-side; clients only learn
        // which provider failed.
        logProviderError(adapterName, result.reason);
        errors.push({ provider: adapterName, message: "Provider request failed" });
      }
    });
  }

  if (!filtering) {
    const { items, hasMore } = interleaveAndPaginate(buckets, pageSize, seed);
    return { items, hasMore, errors, partial };
  }
  const pool = interleaveBuckets(buckets, seed);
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
    hasMore,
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
  // Test seams; production callers never pass these.
  adapterOverride = null,
  deadlineMs = AGGREGATION_DEADLINE_MS,
}) {
  const adapter = adapterOverride || getProviderAdapter(provider);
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

  const target = pageSize + 1;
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
        page,
        askSize,
        target,
        env,
        signal: abort.signal,
        maxPages: MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST,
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

  const items = bucket.slice(0, pageSize);
  const hasMore = bucket.length > pageSize;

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
