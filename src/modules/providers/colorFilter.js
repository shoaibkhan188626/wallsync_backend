import { matchesToneColor, normalizeHexColor } from "../color/colorMath.js";
import { populateDominantColor } from "../color/dominantColor.js";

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
export const MAX_COLOR_EXTRACTIONS = 24;
export const COLOR_EXTRACTION_CONCURRENCY = 4;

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
    populateColor: populateColorOption = null,
    budgetMs = null,
    // Aggregate deepening rounds share one extraction cap across
    // chunks and keep the sentinel match that proves hasMore.
    maxExtractions = MAX_COLOR_EXTRACTIONS,
    returnSentinel = false,
    deps = {},
  } = {},
) {
  const populateColor =
    deps.populateColor || populateColorOption || populateDominantColor;
  const deadlineAt = budgetMs === null ? null : Date.now() + budgetMs;
  const remainingMs = () =>
    deadlineAt === null ? null : deadlineAt - Date.now();

  const matches = []; // { index, item }
  let examined = 0;
  let known = 0;
  let extractions = 0;
  let nextIndex = 0;
  let budgetExhausted = false;
  let extractionCapReached = false;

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
        if (extractions >= maxExtractions) {
          extractionCapReached = true;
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
    items: matches
      .slice(0, pageSize + (returnSentinel ? 1 : 0))
      .map((match) => match.item),
    hasMore: matches.length > pageSize,
    partial: budgetExhausted,
    colorStats: {
      pool: pool.length,
      examined,
      known,
      matched: matches.length,
      extractions,
      budgetExhausted,
      extractionCapReached,
      unexamined: pool.length - examined,
    },
  };
}

