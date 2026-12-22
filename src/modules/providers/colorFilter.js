import { matchesToneColor, normalizeHexColor } from "../color/colorMath.js";
import {
  lookupKnownColor,
  populateDominantColor,
} from "../color/dominantColor.js";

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
// Hard cap on REMOTE colour extractions per request (WS22): each
// is a thumbnail subrequest plus a decode, so this bounds Worker
// subrequests/CPU/latency. Provider-supplied colours and colours
// already known from the isolate/KV cache are free and never
// count against it — counting them starved later pages, which
// re-examined the same cached prefix and ran out of budget
// before reaching unexamined candidates. When the remote budget
// is spent, unexamined candidates are returned as `pending` so
// the continuation cursor can resume them next request instead
// of dropping them.
export const MAX_COLOR_EXTRACTIONS = 24;
export const COLOR_EXTRACTION_CONCURRENCY = 4;

/**
 * Classify a candidate pool by tone/colour, in pool order.
 *
 * Known colours (supplied / isolate cache / KV cache, via
 * lookupKnownColor) classify for free — including after the
 * remote budget is spent. Only a known-colour miss launches a
 * remote extraction, and only those launches count against
 * `maxExtractions`. Extraction concurrency is bounded and
 * continuous: a slow thumbnail occupies only its own slot.
 *
 * Stops when `limit` matches are in hand (in-flight extractions
 * become pending; they still warm the colour cache in the
 * background), when the pool is fully examined, when the remote
 * cap is spent (free items later in the pool are still scanned),
 * or at the `budgetMs` deadline. Everything not examined is
 * returned in `pending` in pool order — never dropped — so the
 * caller can carry it in the continuation cursor.
 *
 * Returns { matched, rejected, pending, colorStats } with items
 * in pool order in each list. colorStats.extractions counts
 * remote launches only; colorStats.cached counts free known
 * colours; budgetExhausted means the time budget cut
 * classification with pending items left, extractionCapReached
 * means the remote cap did.
 */
export async function classifyCandidates(
  pool,
  {
    tone = "all",
    color = null,
    limit = Number.POSITIVE_INFINITY,
    env = null,
    populateColor: populateColorOption = null,
    lookupColor: lookupColorOption = null,
    budgetMs = null,
    maxExtractions = MAX_COLOR_EXTRACTIONS,
    deps = {},
  } = {},
) {
  const populateColor =
    deps.populateColor || populateColorOption || populateDominantColor;
  const lookupColor =
    deps.lookupColor || lookupColorOption || lookupKnownColor;
  const deadlineAt = budgetMs === null ? null : Date.now() + budgetMs;
  const remainingMs = () =>
    deadlineAt === null ? null : deadlineAt - Date.now();
  let deadlineTimer = null;
  const deadlinePromise =
    deadlineAt === null
      ? null
      : new Promise((resolve) => {
          deadlineTimer = setTimeout(
            () => resolve("deadline"),
            Math.max(0, budgetMs),
          );
        });

  const matched = []; // { index, item }
  const rejected = [];
  const pendingIndexes = new Set(pool.map((_, index) => index));
  let examined = 0;
  let known = 0;
  let cached = 0;
  let extractions = 0;
  let extractionCapReached = false;
  let budgetExhausted = false;
  let scannedAfterCap = 0;

  const record = (index, item, hex) => {
    pendingIndexes.delete(index);
    examined += 1;
    if (item?.metadata) item.metadata.dominantColor = hex;
    if (hex) known += 1;
    if (matchesToneColor(hex, tone, color)) {
      matched.push({ index, item });
    } else {
      rejected.push({ index, item });
    }
  };

  // Known-colour lookups are lazy and windowed: supplied/isolate
  // hits are instant, KV hits cost a subrequest each, so never
  // look up the whole pool up front — only a small window ahead
  // of the scan, and only a bounded scan past the remote cap
  // looking for cached matches (the rest stay pending).
  const LOOKUP_WINDOW = 16;
  const MAX_SCAN_AFTER_CAP = 96;
  const lookupCache = new Map();
  const prefetchLookups = (from) => {
    const until = Math.min(pool.length, from + LOOKUP_WINDOW);
    for (let i = from; i < until; i += 1) {
      if (!lookupCache.has(i)) {
        lookupCache.set(
          i,
          Promise.resolve()
            .then(() => lookupColor(pool[i], { env }))
            .catch(() => ({ hit: false, color: null, source: null })),
        );
      }
    }
  };

  const inFlight = new Map(); // index -> Promise<index>
  const launchRemote = (index, item, remaining) => {
    extractions += 1;
    const promise = Promise.resolve()
      .then(() =>
        populateColor(item, {
          env,
          ...(remaining === null ? {} : { timeoutMs: remaining }),
        }),
      )
      .catch(() => null)
      .then((result) => {
        inFlight.delete(index);
        // A detailed result may report the colour came from
        // cache after all — refund the remote budget then.
        const detailed = result && typeof result === "object" ? result : null;
        if (detailed && detailed.remote === false) {
          extractions -= 1;
          cached += 1;
        }
        // Record even if classification already returned at the
        // deadline/limit: the item stays pending for the caller
        // (pendingIndexes snapshot is taken at return), and the
        // colour cache warming is the point of letting it run.
        if (pendingIndexes.has(index)) {
          record(
            index,
            item,
            normalizeHexColor(
              detailed ? detailed.color : result ?? item?.metadata?.dominantColor,
            ),
          );
        }
        return index;
      });
    inFlight.set(index, promise);
  };

  let nextIndex = 0;
  let deadlineHit = false;
  while (matched.length < limit) {
    if (nextIndex < pool.length) {
      if (extractionCapReached && scannedAfterCap >= MAX_SCAN_AFTER_CAP) {
        break;
      }
      prefetchLookups(nextIndex);
      const lookupPromise = lookupCache.get(nextIndex);
      const lookup = deadlinePromise
        ? await Promise.race([lookupPromise, deadlinePromise])
        : await lookupPromise;
      if (lookup === "deadline") {
        deadlineHit = true;
        break;
      }
      const index = nextIndex;
      const item = pool[index];
      if (lookup?.hit) {
        nextIndex += 1;
        if (extractionCapReached) scannedAfterCap += 1;
        cached += 1;
        record(index, item, normalizeHexColor(lookup.color));
        continue;
      }
      const remaining = remainingMs();
      if (remaining !== null && remaining <= 0) {
        // Time budget spent: remote candidates stay pending for
        // the continuation cursor, but keep scanning — later
        // known colours are still free.
        budgetExhausted = true;
        nextIndex += 1;
        continue;
      }
      if (extractions >= maxExtractions) {
        extractionCapReached = true;
        scannedAfterCap += 1;
        nextIndex += 1;
        continue;
      }
      if (inFlight.size >= COLOR_EXTRACTION_CONCURRENCY) {
        const waited = deadlinePromise
          ? await Promise.race([...inFlight.values(), deadlinePromise])
          : await Promise.race(inFlight.values());
        if (waited === "deadline") {
          deadlineHit = true;
          break;
        }
        continue;
      }
      nextIndex += 1;
      launchRemote(index, item, remaining);
      continue;
    }
    if (inFlight.size === 0) break;
    const waited = deadlinePromise
      ? await Promise.race([...inFlight.values(), deadlinePromise])
      : await Promise.race(inFlight.values());
    if (waited === "deadline") {
      deadlineHit = true;
      break;
    }
  }
  if (deadlineTimer) clearTimeout(deadlineTimer);
  if (deadlineHit && pendingIndexes.size > 0 && matched.length < limit) {
    budgetExhausted = true;
  }

  const byIndex = (a, b) => a.index - b.index;
  matched.sort(byIndex);
  rejected.sort(byIndex);
  const pending = [...pendingIndexes]
    .sort((a, b) => a - b)
    .map((index) => pool[index]);
  return {
    matched: matched.map((entry) => entry.item),
    rejected: rejected.map((entry) => entry.item),
    pending,
    colorStats: {
      pool: pool.length,
      examined,
      known,
      cached,
      matched: matched.length,
      // Remote extractions only (WS22).
      extractions,
      remoteExtractions: extractions,
      budgetExhausted,
      extractionCapReached,
      unexamined: pending.length,
    },
  };
}

/**
 * Filter a pool to tone/colour matches: pageSize matches plus
 * one sentinel prove hasMore. Unknown colour is excluded, never
 * padded in. Unexamined candidates (remote cap / time budget /
 * early stop) are returned as `pending` for continuation.
 */
export async function filterPoolByToneColor(
  pool,
  {
    tone = "all",
    color = null,
    pageSize = 20,
    env = null,
    populateColor: populateColorOption = null,
    lookupColor: lookupColorOption = null,
    budgetMs = null,
    maxExtractions = MAX_COLOR_EXTRACTIONS,
    returnSentinel = false,
    deps = {},
  } = {},
) {
  const { matched, rejected, pending, colorStats } =
    await classifyCandidates(pool, {
      tone,
      color,
      limit: pageSize + 1,
      env,
      populateColor: populateColorOption,
      lookupColor: lookupColorOption,
      budgetMs,
      maxExtractions,
      deps,
    });
  return {
    items: matched.slice(0, pageSize + (returnSentinel ? 1 : 0)),
    hasMore: matched.length > pageSize,
    partial:
      colorStats.budgetExhausted ||
      (colorStats.extractionCapReached && pending.length > 0),
    pending,
    rejected,
    colorStats,
  };
}
