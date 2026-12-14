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

/**
 * Extract colours in pool order (bounded concurrency, staged so we
 * stop as soon as the page is full) and keep only tone/color
 * matches. Unknown colour (extraction failed/unsupported) is
 * excluded. hasMore stays honest: true only when more matches were
 * found than the page returned — a short filtered page reports
 * hasMore false even though a later provider page might match.
 */
export async function filterPoolByToneColor(
  pool,
  { tone = "all", color = null, pageSize = 20, env = null, populateColor = populateDominantColor } = {},
) {
  const matches = [];
  let examined = 0;
  let known = 0;
  let extractions = 0;
  for (
    let start = 0;
    start < pool.length && matches.length <= pageSize;
    start += COLOR_EXTRACTION_CONCURRENCY
  ) {
    const batch = [];
    for (
      let i = start;
      i < Math.min(start + COLOR_EXTRACTION_CONCURRENCY, pool.length);
      i += 1
    ) {
      const item = pool[i];
      const supplied = normalizeHexColor(item?.metadata?.dominantColor);
      if (!supplied) {
        if (extractions >= MAX_COLOR_EXTRACTIONS) continue;
        extractions += 1;
      }
      batch.push(item);
    }
    // Empty batch = extraction cap reached for these items; keep
    // scanning, later items may carry a provider-supplied colour.
    if (batch.length === 0) continue;
    // populateColor never throws by contract (null on failure), but
    // a throwing override must not take the whole feed down either.
    const colors = await Promise.all(
      batch.map((item) =>
        Promise.resolve()
          .then(() => populateColor(item, { env }))
          .catch(() => null),
      ),
    );
    batch.forEach((item, idx) => {
      examined += 1;
      const hex = normalizeHexColor(colors[idx] ?? item?.metadata?.dominantColor);
      if (item?.metadata) item.metadata.dominantColor = hex;
      if (hex) known += 1;
      if (matchesToneColor(hex, tone, color)) matches.push(item);
    });
  }
  return {
    items: matches.slice(0, pageSize),
    hasMore: matches.length > pageSize,
    colorStats: { pool: pool.length, examined, known, matched: matches.length, extractions },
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
}) {
  const adapters = adaptersOverride || getActiveAdapters(env, provider);
  if (adapters.length === 0) {
    return { items: [], hasMore: false, errors: [] };
  }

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

  // Seeded refresh fetches a deeper provider page; pagination within
  // one seed stays stable because the offset is fixed for that seed.
  const effectivePage = page + seedPageOffset(seed);
  const settled = await Promise.allSettled(
    adapters.map((adapter) =>
      mode === "search"
        ? adapter.search({
            query: query || category || "wallpaper",
            category,
            categoryFromQuery,
            page: effectivePage,
            pageSize: perProviderLimit,
            env,
          })
        : adapter.getPopular({
            page: effectivePage,
            pageSize: perProviderLimit,
            env,
          }),
    ),
  );

  const buckets = [];
  const errors = [];
  settled.forEach((result, idx) => {
    const adapterName = adapters[idx].name;
    if (result.status === "fulfilled") {
      buckets.push(result.value);
    } else {
      // Log detail server-side; clients only learn which provider failed.
      console.error(`[provider:${adapterName}]`, result.reason);
      errors.push({ provider: adapterName, message: "Provider request failed" });
    }
  });

  if (!filtering) {
    const { items, hasMore } = interleaveAndPaginate(buckets, pageSize, seed);
    return { items, hasMore, errors };
  }
  const pool = interleaveBuckets(buckets, seed);
  const { items, hasMore, colorStats } = await filterPoolByToneColor(pool, {
    tone,
    color,
    pageSize,
    env,
    populateColor,
  });
  return { items, hasMore, errors, colorStats };
}
