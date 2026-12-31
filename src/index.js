import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  CACHE_STALE_SECONDS,
  CACHE_TTL_SECONDS,
  PAGE_CACHE_NAMESPACE,
  SWR_REFRESH_FAILURE_BACKOFF_MS,
  SUPPORTED_PROVIDERS,
  WALLPAPER_CATEGORIES,
  categoryFeedQuery,
  USER_AGENT,
} from "./shared/constants.js";
import { TONES, COLOR_FILTERS } from "./modules/color/colorMath.js";
import {
  CURSOR_STATE_TTL_SECONDS,
  INLINE_CURSOR_MAX_LENGTH,
  MAX_CURSOR_LENGTH,
} from "./modules/providers/cursor.js";
import {
  MAX_PAGE,
  MAX_QUERY_LENGTH,
  MAX_SEED_LENGTH,
} from "./shared/validation.js";
import { jsonSuccess, jsonError } from "./shared/response.js";
import {
  isAllowedPreviewUrl,
  withProxiedPreview,
  withProxiedPreviews,
} from "./shared/previewProxy.js";
import {
  parseCursor,
  parsePagination,
  parseRefresh,
  parseFilters,
  parseSearchQuery,
  parseSeed,
  parseToneColor,
} from "./shared/validation.js";
import { createRateLimiter, RATE_LIMIT } from "./shared/rateLimit.js";
import {
  getCachedJson,
  getCachedJsonStrict,
  setCachedJson,
} from "./infrastructure/cache/kvCache.js";
import {
  upsertWallpapers,
  getWallpaperByExternalId,
} from "./infrastructure/database/d1Client.js";
import {
  aggregateFromProviders,
  getPhotographerWallpapers,
  getProviderAdapter,
} from "./modules/providers/providerRegistry.js";
import { getProviderAvailability } from "./modules/providers/adapters.js";
import {
  ARTIC_IMAGE_WIDTHS,
  articIiifUrl,
  isValidArticImageId,
} from "./modules/providers/artic/articAdapter.js";

const app = new Hono();
const rateLimiter = createRateLimiter(RATE_LIMIT);

// Request IDs: honour a sane inbound X-Request-Id, else mint one.
// Echoed on every response and included in error logs so a client
// report can be correlated with Worker logs.
app.use("*", async (c, next) => {
  const inbound = c.req.header("x-request-id");
  const requestId =
    inbound && /^[A-Za-z0-9._-]{1,128}$/.test(inbound)
      ? inbound
      : crypto.randomUUID();
  c.set("requestId", requestId);
  await next();
  c.header("X-Request-Id", requestId);
});

// CORS: native app needs none. Browser origins are allowed only when
// explicitly listed in CORS_ALLOWED_ORIGINS (comma-separated).
app.use("*", async (c, next) => {
  const allowed = String(c.env?.CORS_ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  if (allowed.length === 0) {
    return next();
  }
  return cors({
    origin: (origin) => (allowed.includes(origin) ? origin : null),
  })(c, next);
});

// Rate limit API routes: 60 requests/minute/IP (see README).
app.use("/v1/*", async (c, next) => {
  const ip =
    c.req.header("cf-connecting-ip") ||
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  const { allowed, retryAfterSeconds } = rateLimiter.check(ip);
  if (!allowed) {
    c.header("Retry-After", String(retryAfterSeconds));
    return jsonError(c, "RATE_LIMITED", "Too many requests", 429);
  }
  return next();
});

// HTTP caching for feed/config/details GETs: short shared-cache
// lifetime (KV remains the real cache; this lets CDNs/clients
// revalidate cheaply) plus a content ETag with 304 handling.
app.use("/v1/*", async (c, next) => {
  await next();
  if (c.req.method !== "GET" || c.res.status !== 200) return;
  c.header(
    "Cache-Control",
    "public, max-age=300, stale-while-revalidate=900",
  );
  // Hash without the per-response timestamp, or the ETag would
  // change every request and revalidation would never hit.
  const body = (await c.res.clone().text()).replace(
    /"timestamp":"[^"]*"/,
    '"timestamp":""',
  );
  // A partial page is not a complete page: shared caches get
  // only a brief lifetime for it, matching the short KV TTL,
  // so a degraded result cannot stick as if complete. A
  // complete provider failure is not partial (WS36) but is
  // just as degraded for shared-cache purposes.
  if (
    body.includes('"partial":true') ||
    body.includes('"allProvidersFailed":true')
  ) {
    c.header(
      "Cache-Control",
      "public, max-age=15, stale-while-revalidate=60",
    );
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i += 1) {
    hash ^= body.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const etag = `W/"${(hash >>> 0).toString(16)}-${body.length}"`;
  c.header("ETag", etag);
  if (c.req.header("if-none-match") === etag) {
    c.res = new Response(null, { status: 304, headers: c.res.headers });
  }
});

app.get("/health", (c) => jsonSuccess(c, { status: "ok" }));
// Art Institute image proxy (see articAdapter.js): IIIF 403s the
// app's User-Agent, so preview/original URLs point here and the
// Worker fetches IIIF server-side. Deliberately NOT an open proxy:
// only a validated AIC image id and one of the three widths the
// adapter emits are accepted, and the upstream host/path are built
// server-side — no client-supplied URL is ever fetched. Outside
// /v1 so a grid of images does not burn the API rate limit; the
// response is immutable and shared-cacheable for a year.
app.get("/img/artic/:imageId/:file", async (c) => {
  const imageId = c.req.param("imageId");
  const width = Number(String(c.req.param("file") || "").replace(/\.jpg$/, ""));
  if (!isValidArticImageId(imageId) || !ARTIC_IMAGE_WIDTHS.has(width)) {
    return jsonError(c, "NOT_FOUND", "Unknown Art Institute image.", 404);
  }
  let upstream;
  try {
    upstream = await fetch(articIiifUrl(imageId, width), {
      headers: {
        // okhttp is the UA IIIF accepts (verified live 2026-12-30);
        // AIC-User-Agent is the identification AIC asks API
        // clients to send.
        "User-Agent": "okhttp/4.12.0",
        "AIC-User-Agent":
          "WallSync-API/1.0 (+https://github.com/shoaibkhan188626/wallsync_backend)",
        Accept: "image/jpeg",
      },
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
  } catch {
    return jsonError(c, "UPSTREAM_ERROR", "Art Institute image unavailable.", 502);
  }
  let contentType = upstream.headers.get("content-type") || "";
  if ((!upstream.ok || !contentType.startsWith("image/")) && width === 400) {
    // 400px is the grid preview width; if IIIF ever rejects it for an
    // image, fall back to the verified 843px rendition instead of a
    // blank card.
    try {
      upstream = await fetch(articIiifUrl(imageId, 843), {
        headers: {
          "User-Agent": "okhttp/4.12.0",
          "AIC-User-Agent":
            "WallSync-API/1.0 (+https://github.com/shoaibkhan188626/wallsync_backend)",
          Accept: "image/jpeg",
        },
        cf: { cacheEverything: true, cacheTtl: 86400 },
      });
      contentType = upstream.headers.get("content-type") || "";
    } catch {
      return jsonError(c, "UPSTREAM_ERROR", "Art Institute image unavailable.", 502);
    }
  }
  if (!upstream.ok || !contentType.startsWith("image/")) {
    return jsonError(c, "UPSTREAM_ERROR", "Art Institute image unavailable.", 502);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
});


// Pixabay image proxy (see pixabayAdapter.js): Pixabay's API
// terms require serving kept images from our own host with 24h
// caching instead of permanent hotlinking. Fixed upstream host,
// validated photo path only -- never a client-supplied URL.
app.get("/img/pixabay/*", async (c) => {
  const path = c.req.path.replace(/^\/img\/pixabay/, "");
  // /photo/... lives on cdn.pixabay.com; /get/... (webformat/large,
  // the URLs the API actually returns) lives on pixabay.com.
  const isGet = path.startsWith("/get/");
  if (!/^\/(?:photo|get)\/[A-Za-z0-9_\-./]+\.(?:jpg|jpeg|png|webp)$/.test(path) || path.includes("..")) {
    return jsonError(c, "NOT_FOUND", "Unknown Pixabay image.", 404);
  }
  let upstream;
  try {
    upstream = await fetch(`https://${isGet ? "pixabay.com" : "cdn.pixabay.com"}${path}`, {
      headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
      cf: { cacheEverything: true, cacheTtl: 86400 },
    });
  } catch {
    return jsonError(c, "UPSTREAM_ERROR", "Pixabay image unavailable.", 502);
  }
  const contentType = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !contentType.startsWith("image/")) {
    return jsonError(c, "UPSTREAM_ERROR", "Pixabay image unavailable.", 502);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=86400",
    },
  });
});


// Preview proxy (see shared/previewProxy.js): allowlisted provider
// image hosts only, edge-cached for 30 days so repeat grid loads are
// instant. Outside /v1 so images do not burn the API rate limit.
app.get("/img/preview", async (c) => {
  const target = c.req.query("u") || "";
  if (!isAllowedPreviewUrl(target)) {
    return jsonError(c, "NOT_FOUND", "Unknown preview image.", 404);
  }
  let upstream;
  try {
    upstream = await fetch(target, {
      // Some providers 301 image URLs to a renamed slug on the
      // same host (Wallpapers.com); follow, then re-check the
      // final URL against the allowlist below.
      redirect: "follow",
      headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
      cf: { cacheEverything: true, cacheTtl: 2592000 },
    });
    if (!isAllowedPreviewUrl(upstream.url)) {
      return jsonError(c, "NOT_FOUND", "Unknown preview image.", 404);
    }
  } catch {
    return jsonError(c, "UPSTREAM_ERROR", "Preview image unavailable.", 502);
  }
  const contentType = upstream.headers.get("content-type") || "";
  if (!upstream.ok || !contentType.startsWith("image/")) {
    return jsonError(c, "UPSTREAM_ERROR", "Preview image unavailable.", 502);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=2592000, immutable",
    },
  });
});

// Provider outcome contract, always present in feed meta (and
// mirrored in photographer data): attempted/failed provider ids
// plus allProvidersFailed, so clients can tell an honest empty
// result from a total provider outage.
function providerMeta({ providersAttempted, providersFailed, allProvidersFailed }) {
  return {
    providersAttempted: providersAttempted || [],
    providersFailed: providersFailed || [],
    allProvidersFailed: Boolean(allProvidersFailed),
  };
}

/**
 * The one partial derivation, shared by fresh and cached
 * responses (WS37) so a page never changes its partial flag
 * by being served from cache:
 *  - complete provider failure (all attempted failed, no
 *    items) is NOT partial — it is a failure, not a partial
 *    success (WS36);
 *  - otherwise a page is partial when aggregation flagged it
 *    or it carries provider warnings.
 * Short/empty/stopReason affect only the cache TTL
 * (shortTtl), never the reported partial flag.
 */
function derivePartial({ partial, errors = [], items = [], allProvidersFailed = false }) {
  if (allProvidersFailed && items.length === 0) return false;
  return Boolean(partial) || errors.length > 0;
}

// Isolate-local page cache + in-flight load coalescing, keyed by
// the CACHE binding identity (WeakMap, so test envs never leak
// into each other). KV remains the shared cache; the isolate copy
// skips even the KV round-trip on hot keys, and concurrent
// identical misses share one provider aggregation instead of
// stampeding providers (and their rate limits) in parallel.
const isolatePageCaches = new WeakMap();
const inflightFeedLoads = new WeakMap();
const ISOLATE_PAGE_CACHE_MAX = 128;
// WS50 backoff constant lives in shared/constants.js (workerd
// rejects non-handler named exports from the Worker entry).
const swrRefreshBackoffs = new WeakMap();
const SWR_BACKOFF_MAX = 256;

function scopedMap(root, c) {
  const scope =
    c.env?.CACHE && typeof c.env.CACHE === "object" ? c.env.CACHE : c.env;
  if (!scope || typeof scope !== "object") return null;
  let map = root.get(scope);
  if (!map) {
    map = new Map();
    root.set(scope, map);
  }
  return map;
}

function isCompleteCachedPage(entry) {
  return (
    entry?.items?.length > 0 &&
    entry.partial !== true &&
    !entry.allProvidersFailed &&
    !(entry.providerWarnings?.length > 0)
  );
}

// fresh: serve. stale: complete page past its fresh TTL but
// inside the SWR window — serve instantly, revalidate in the
// background. expired: foreground load. Entries stored before
// timestamps existed (WS48) are expired, never fresh: their
// age is unknown, and treating them as fresh let them be
// promoted into the isolate cache with no expiry at all, so
// they served indefinitely past their KV TTL. A foreground
// load replaces them with a timestamped entry. Degraded
// entries never stale-serve.
function cachedPageState(entry, now = Date.now()) {
  if (!entry || !(entry.items || entry.photographer)) return "miss";
  if (!Number.isFinite(entry.cacheFreshUntil)) return "expired";
  if (now < entry.cacheFreshUntil) return "fresh";
  if (
    isCompleteCachedPage(entry) &&
    Number.isFinite(entry.cacheStaleUntil) &&
    now < entry.cacheStaleUntil
  ) {
    return "stale";
  }
  return "expired";
}

function entryStoredAt(entry) {
  return Number.isFinite(entry?.cacheStoredAt)
    ? entry.cacheStoredAt
    : Number.NEGATIVE_INFINITY;
}

/**
 * WS51 downgrade guard, shared by the isolate cache and KV:
 * keep `existing` over `incoming` when replacing it would
 * downgrade the cached page —
 *  - a degraded incoming page never replaces a complete
 *    existing page, whatever their ages;
 *  - otherwise a strictly newer existing page wins over an
 *    older incoming one finishing late.
 * A complete incoming page still upgrades a degraded
 * existing page even when the degraded one is newer.
 *
 * WS54: an existing page expired beyond its stale window can
 * never serve again, so it never blocks an incoming page —
 * keeping it (and promoting it into the isolate cache, which
 * has no expiry eviction) meant a degraded foreground result
 * was never short-TTL cached and every request during a
 * provider outage re-aggregated. Legacy timestamp-less
 * entries have no stale deadline and keep the WS48 behaviour.
 */
function shouldKeepExistingPage(existing, incoming) {
  if (!existing || !incoming || existing === incoming) return false;
  if (
    Number.isFinite(existing.cacheStaleUntil) &&
    Date.now() >= existing.cacheStaleUntil
  ) {
    return false;
  }
  const existingComplete = isCompleteCachedPage(existing);
  const incomingComplete = isCompleteCachedPage(incoming);
  if (incomingComplete && !existingComplete) return false;
  if (existingComplete && !incomingComplete) return true;
  return entryStoredAt(existing) > entryStoredAt(incoming);
}

function rememberIsolatePage(c, cacheKey, entry) {
  const map = scopedMap(isolatePageCaches, c);
  if (!map || !entry) return;
  // WS48: never promote a timestamp-less legacy entry into
  // the isolate cache — it would have no expiry there.
  if (!Number.isFinite(entry.cacheFreshUntil)) return;
  // WS51: never downgrade a newer/complete isolate entry.
  if (shouldKeepExistingPage(map.get(cacheKey), entry)) return;
  map.delete(cacheKey);
  map.set(cacheKey, entry);
  while (map.size > ISOLATE_PAGE_CACHE_MAX) {
    map.delete(map.keys().next().value);
  }
}

function swrBackoffActive(c, cacheKey, now = Date.now()) {
  const map = scopedMap(swrRefreshBackoffs, c);
  if (!map) return false;
  const until = map.get(cacheKey) || 0;
  if (until <= now) {
    map.delete(cacheKey);
    return false;
  }
  return true;
}

function noteSwrRefreshFailure(c, cacheKey, now = Date.now()) {
  const map = scopedMap(swrRefreshBackoffs, c);
  if (!map) return;
  for (const [key, until] of map) {
    if (until <= now) map.delete(key);
  }
  map.delete(cacheKey);
  map.set(cacheKey, now + SWR_REFRESH_FAILURE_BACKOFF_MS);
  while (map.size > SWR_BACKOFF_MAX) {
    map.delete(map.keys().next().value);
  }
}

function clearSwrRefreshBackoff(c, cacheKey) {
  scopedMap(swrRefreshBackoffs, c)?.delete(cacheKey);
}

function cacheAndStore(c, cacheKey, items, hasMore, ttlSeconds, partial = false, extra = {}, errors = [], contract = {}, storeCache = true, shortTtl = false, staleSeconds = 0) {
  // Cache-partial semantics: a partial/short/empty/failed
  // page is cached only briefly (EMPTY TTL), with its
  // warnings, provider contract and exact partial flag
  // preserved so it is never served as complete (or, for a
  // complete failure, as partial); and a degraded result
  // never overwrites a complete cached page for the same
  // key (concurrent misses can finish out of order — a slow
  // degraded result must not downgrade a good page). A
  // complete page always upgrades a cached partial.
  const degraded = shortTtl || partial || items.length === 0;
  const now = Date.now();
  const freshSeconds = degraded ? CACHE_TTL_SECONDS.EMPTY : ttlSeconds;
  const entry = {
    items,
    hasMore,
    ...extra,
    // Exact reported flag, stored even when false: the
    // cached response must derive the same partial value
    // as the fresh one (WS37).
    partial: Boolean(partial),
    // Provider warnings are part of the cached page: a
    // cached partial/failed response must not lose them
    // and look like a complete empty result.
    ...(errors?.length > 0 ? { providerWarnings: errors } : {}),
    // The provider contract is part of the cached page too:
    // a cached all-providers-failed page must not come back
    // looking like an honest empty result.
    ...providerMeta(contract),
    // SWR timestamps: KV keeps the entry for fresh+stale;
    // past fresh, complete pages stale-serve while one
    // background refresh revalidates (see cachedFeed).
    cacheStoredAt: now,
    cacheFreshUntil: now + freshSeconds * 1000,
    cacheStaleUntil:
      now + (freshSeconds + (degraded ? 0 : staleSeconds)) * 1000,
  };
  if (storeCache && !degraded) rememberIsolatePage(c, cacheKey, entry);
  const store = async () => {
    // WS51: check the isolate cache as well as KV. The store
    // runs in the background, so a newer/complete page may
    // land in this isolate after this load finished, while KV
    // (eventually consistent) may not show it yet — a KV-only
    // check would let this write downgrade both copies. The
    // isolate check therefore runs again after the async KV
    // read below, immediately before the write.
    if (degraded) {
      // Strict read: if the existing entry cannot be read we
      // cannot prove overwriting is safe, so the background
      // store fails closed (logged by the waitUntil catch)
      // instead of downgrading a possibly-complete page.
      // Timestamp comparison included (WS51): a newer KV
      // entry wins over this older degraded one, and a
      // complete KV entry wins at any age. Promoting it back
      // into the isolate cache is itself guarded, so an older
      // KV page cannot downgrade a newer isolate page.
      const existing = await getCachedJsonStrict(c.env, cacheKey);
      if (shouldKeepExistingPage(existing, entry)) {
        rememberIsolatePage(c, cacheKey, existing);
        return;
      }
    } else {
      // A complete page finishing late must not overwrite a
      // newer complete page already in KV. Best-effort read:
      // a KV read failure must not block storing a complete
      // page (the isolate re-check below still runs).
      const existing = await getCachedJson(c.env, cacheKey);
      if (shouldKeepExistingPage(existing, entry)) {
        rememberIsolatePage(c, cacheKey, existing);
        return;
      }
    }
    const isolateEntry = scopedMap(isolatePageCaches, c)?.get(cacheKey);
    if (shouldKeepExistingPage(isolateEntry, entry)) return;
    await setCachedJson(
      c.env,
      cacheKey,
      entry,
      freshSeconds + (degraded ? 0 : staleSeconds),
    );
    if (storeCache) rememberIsolatePage(c, cacheKey, entry);
  };
  const jobs = storeCache ? [store()] : [];
  if (items.length > 0) {
    jobs.push(upsertWallpapers(c.env, items));
  }
  c.executionCtx?.waitUntil(
    Promise.all(jobs).catch((error) =>
      console.error(`[wallsync-api] [${c.get("requestId")}] background store failed:`, error),
    ),
  );
}

function feedResponse(c, { items, hasMore, cached, stale = false, page, pageSize, errors, partial, nextCursor = null, stopReason = null, ...contract }) {
  items = withProxiedPreviews(items, new URL(c.req.url).origin);
  return jsonSuccess(c, items, {
    cached,
    ...(stale ? { stale: true } : {}),
    page,
    nextCursor,
    stopReason,
    pageSize,
    count: items.length,
    hasMore: Boolean(hasMore),
    ...providerMeta(contract),
    // Present only when the aggregation deadline cut the page
    // short (slow provider dropped / extraction budget spent);
    // the items returned are real matches, just maybe fewer.
    ...(partial ? { partial: true } : {}),
    ...(errors?.length > 0 ? { providerWarnings: errors } : {}),
  });
}

/**
 * Shared feed query parsing: pagination + provider/category +
 * tone/color, plus route-specific extras. Returns
 * { error: {code, message} } or the parsed values, so routes stop
 * repeating the parse-then-400 chain.
 */
function parseFeedParams(c, { seed = false, query = false } = {}) {
  const get = (k) => c.req.query(k);
  const pagination = parsePagination(get);
  if (pagination.error) {
    return { error: { code: "INVALID_PAGINATION", message: pagination.error } };
  }
  const filters = parseFilters(get);
  if (filters.error) {
    return { error: { code: "INVALID_FILTER", message: filters.error } };
  }
  const toneColor = parseToneColor(get);
  if (toneColor.error) {
    return { error: { code: "INVALID_FILTER", message: toneColor.error } };
  }
  const parsedCursor = parseCursor(get);
  if (parsedCursor.error) {
    return {
      error: {
        code: parsedCursor.code || "INVALID_CURSOR",
        message: parsedCursor.error,
      },
    };
  }
  const parsedRefresh = parseRefresh(get);
  if (parsedRefresh.error) {
    return { error: { code: "INVALID_REFRESH", message: parsedRefresh.error } };
  }
  const parsed = {
    ...pagination, ...filters, ...toneColor, ...parsedCursor, ...parsedRefresh,
  };
  if (seed) {
    const parsedSeed = parseSeed(get);
    if (parsedSeed.error) {
      return { error: { code: "INVALID_SEED", message: parsedSeed.error } };
    }
    parsed.seed = parsedSeed.seed;
  }
  if (query) {
    const parsedQuery = parseSearchQuery(get);
    if (parsedQuery.error) {
      return { error: { code: "INVALID_QUERY", message: parsedQuery.error } };
    }
    parsed.q = parsedQuery.q;
  }
  return parsed;
}

function toneColorKey({ tone, color }) {
  return tone !== "all" || color
    ? `:tone:${tone}:color:${color || "any"}`
    : "";
}

/**
 * Cache-then-load-then-store for feed routes. `loader` returns
 * {items, hasMore, errors, partial, providersAttempted,
 * providersFailed, allProvidersFailed, extra?}; `respond`
 * renders the page. Cached pages keep their stored extras
 * (e.g. photographer identity) and provider contract, and
 * report cached: true.
 */
async function cachedFeed(c, { cacheKey, ttl, staleSeconds = 0, page, pageSize, loader, respond, bypassCacheRead = false, storeCache = true }) {
  // Page cache is opportunistic: a KV read failure is a miss
  // and the loader serves fresh provider data — never an
  // empty page or a restart. (Authoritative cursor state is
  // the strict read: its failure is a 503, see WS38.)
  // Read-bypass and store are separate (WS43): a cursor page
  // bypasses both (it is not the page-param page the key
  // names), while refresh=1 bypasses only the read and still
  // stores the fresh page under the same key.
  const loadAndStore = () => {
    const inflight = storeCache ? scopedMap(inflightFeedLoads, c) : null;
    const existing = inflight?.get(cacheKey);
    if (existing) return existing;
    const promise = (async () => {
      const {
        items,
        hasMore,
        errors = [],
        partial,
        extra = {},
        nextCursor = null,
        stopReason = null,
        page: resultPage,
        ...contract
      } = await loader();
      const isPartial = derivePartial({
        partial,
        errors,
        items,
        allProvidersFailed: Boolean(contract.allProvidersFailed),
      });
      const continuation = {
        nextCursor,
        stopReason,
        page: resultPage ?? page,
      };
      // Short TTL is a caching decision only, kept separate from
      // the reported partial flag (WS37): a short page that
      // stopped for depth/deadline/budget is not exhaustive, and
      // an empty/failed page must not stick — cache all of those
      // briefly even when partial is false (depth-limit short
      // page, complete provider failure).
      const shortTtl =
        isPartial ||
        items.length === 0 ||
        Boolean(contract.allProvidersFailed) ||
        (stopReason !== "exhausted" && items.length < pageSize);
      cacheAndStore(
        c, cacheKey, items, hasMore, ttl, isPartial,
        { ...extra, ...continuation, pageSize }, errors, contract, storeCache,
        shortTtl, staleSeconds,
      );
      return {
        items,
        hasMore,
        errors,
        partial: isPartial,
        cached: false,
        pageSize,
        ...providerMeta(contract),
        ...extra,
        ...continuation,
      };
    })();
    if (inflight) {
      inflight.set(cacheKey, promise);
      const done = () => {
        if (inflight.get(cacheKey) === promise) inflight.delete(cacheKey);
      };
      promise.then(done, done);
    }
    return promise;
  };

  if (!bypassCacheRead) {
    const isolate = scopedMap(isolatePageCaches, c)?.get(cacheKey);
    let cached = isolate || null;
    let state = cachedPageState(cached);
    if (state === "miss" || state === "expired") {
      cached = await getCachedJson(c.env, cacheKey);
      state = cachedPageState(cached);
      if (state === "fresh" || state === "stale") {
        rememberIsolatePage(c, cacheKey, cached);
      }
    }
    if (state === "fresh" || state === "stale") {
      if (state === "stale" && !swrBackoffActive(c, cacheKey)) {
        // SWR: serve the complete stale page now; exactly one
        // coalesced background load revalidates it. A degraded
        // refresh never downgrades it (cacheAndStore guard).
        // WS50: a failed or degraded refresh backs this key
        // off for SWR_REFRESH_FAILURE_BACKOFF_MS — the stale
        // page keeps serving, but repeated requests do not
        // each spawn another background aggregation into a
        // provider outage. Aggregation reports most failures
        // as a degraded result rather than throwing, so both
        // outcomes count.
        c.executionCtx?.waitUntil(
          loadAndStore().then(
            (result) => {
              const degradedRefresh =
                result.partial ||
                result.allProvidersFailed ||
                !result.items?.length ||
                result.errors?.length > 0 ||
                (result.stopReason !== "exhausted" &&
                  result.items.length < pageSize);
              if (degradedRefresh) {
                noteSwrRefreshFailure(c, cacheKey);
              } else {
                clearSwrRefreshBackoff(c, cacheKey);
              }
            },
            (error) => {
              noteSwrRefreshFailure(c, cacheKey);
              console.error(
                `[wallsync-api] [${c.get("requestId")}] background revalidate failed:`,
                error,
              );
            },
          ),
        );
      }
      return respond({
        ...cached,
        errors: cached.providerWarnings || [],
        // Same derivation as fresh (WS37). Entries stored
        // before the exact flag was recorded have no partial
        // field; derivePartial's warning rule covers them,
        // including all-failed entries stored as partial:true
        // by older code (complete failure is not partial).
        partial: derivePartial({
          partial: cached.partial,
          errors: cached.providerWarnings || [],
          items: cached.items || [],
          allProvidersFailed: Boolean(cached.allProvidersFailed),
        }),
        cached: true,
        stale: state === "stale",
        page: cached.page ?? page,
        pageSize,
      });
    }
  }
  return respond(await loadAndStore());
}

// Recoverable restart signal for cursor errors (WS35): the
// client discards the cursor and restarts from page 1.
const CURSOR_RESTART_DETAILS = {
  recoverable: true,
  restart: true,
  retryable: false,
  action: "restart-feed",
};

function cursorValidationError(c, error) {
  return jsonError(c, error.code, error.message, 400, CURSOR_RESTART_DETAILS);
}

// Aggregation validates the cursor checksum/fingerprint; a
// malformed or foreign cursor is a 400 with an explicit
// restart signal, never a silent restart from page 1 (which
// would repeat items the client already has). An expired
// server-side token cursor is the same recoverable restart
// (CURSOR_EXPIRED); a KV read failure resolving one is a
// 503 retry-the-same-cursor, never expiry/empty/restart
// (WS38).
async function continuationRoute(c, handler) {
  try {
    return await handler();
  } catch (error) {
    if (
      ["INVALID_CURSOR", "CURSOR_TOO_LARGE", "CURSOR_EXPIRED"].includes(
        error?.code,
      )
    ) {
      return jsonError(c, error.code, error.message, 400, {
        recoverable: error.recoverable ?? true,
        restart: error.restart ?? true,
        retryable: error.retryable ?? false,
        action: error.action ?? "restart-feed",
      });
    }
    if (error?.code === "CURSOR_STORE_UNAVAILABLE") {
      c.header("Retry-After", "5");
      return jsonError(c, error.code, error.message, 503, {
        recoverable: true,
        restart: false,
        retryable: true,
        action: "retry",
      });
    }
    throw error;
  }
}

app.get("/v1/discover", async (c) => continuationRoute(c, async () => {
  const params = parseFeedParams(c, { seed: true });
  if (params.error) {
    return ["INVALID_CURSOR", "CURSOR_TOO_LARGE"].includes(params.error.code)
      ? cursorValidationError(c, params.error)
      : jsonError(c, params.error.code, params.error.message, 400);
  }
  const { page, pageSize, provider, category, seed, tone, color, cursor, refresh } = params;
  const cacheKey =
    `${PAGE_CACHE_NAMESPACE}:discover:${provider}:${category}:p${page}:s${pageSize}` +
    (seed ? `:seed:${seed}` : "") +
    toneColorKey(params);
  return cachedFeed(c, {
    cacheKey,
    bypassCacheRead: Boolean(cursor) || refresh,
    storeCache: !cursor,
    ttl: CACHE_TTL_SECONDS.FEED,
    staleSeconds: CACHE_STALE_SECONDS.FEED,
    page,
    pageSize,
    loader: () =>
      aggregateFromProviders({
        env: c.env,
        mode: category !== "all" ? "search" : "popular",
        provider,
        // Per-category query: illustration-led categories
        // (gaming/anime/abstract) must not search
        // "<category> photography" — see CATEGORY_FEED_QUERIES.
        query: category !== "all" ? categoryFeedQuery(category) : "",
        category: category !== "all" ? category : null,
        categoryFromQuery: category !== "all",
        page,
        pageSize,
        seed,
        tone,
        color,
        cursor,
      }),
    respond: (result) => feedResponse(c, result),
  });
}));

app.get("/v1/search", async (c) => continuationRoute(c, async () => {
  const params = parseFeedParams(c, { query: true });
  if (params.error) {
    return ["INVALID_CURSOR", "CURSOR_TOO_LARGE"].includes(params.error.code)
      ? cursorValidationError(c, params.error)
      : jsonError(c, params.error.code, params.error.message, 400);
  }
  const { page, pageSize, provider, category, tone, color, cursor, refresh, q: query } = params;
  if (!query && category === "all") {
    return jsonError(
      c,
      "MISSING_QUERY",
      "Provide a search query (q) or a category filter",
      400,
    );
  }
  const cacheKey =
    `${PAGE_CACHE_NAMESPACE}:search:${provider}:${category}:${query.toLowerCase()}:p${page}:s${pageSize}` +
    toneColorKey(params);
  return cachedFeed(c, {
    cacheKey,
    bypassCacheRead: Boolean(cursor) || refresh,
    storeCache: !cursor,
    ttl: CACHE_TTL_SECONDS.SEARCH,
    staleSeconds: CACHE_STALE_SECONDS.SEARCH,
    page,
    pageSize,
    loader: () =>
      aggregateFromProviders({
        env: c.env,
        mode: "search",
        provider,
        query,
        category: category !== "all" ? category : null,
        categoryFromQuery: false,
        page,
        pageSize,
        tone,
        color,
        cursor,
      }),
    respond: (result) => feedResponse(c, result),
  });
}));

/**
 * Photographer's works: GET /v1/photographers/:provider/:id/wallpapers
 * The id is source.photographerInfo.id from any feed item
 * (URL-encoded by the client; Hono hands it back decoded).
 * Response data is the feed shape — {items, page, pageSize,
 * hasMore, partial/providerWarnings when applicable} — plus
 * photographer {provider, id, name, profileUrl, avatarUrl,
 * support}; pagination/photographer are mirrored in meta like the
 * other feeds. Unknown provider is a 400; an unsupported identity
 * is a 200 empty page with support "unsupported". Rate limiting
 * is the shared /v1/* middleware above.
 */
app.get("/v1/photographers/:provider/:id/wallpapers", async (c) => continuationRoute(c, async () => {
  const provider = String(c.req.param("provider") || "").toLowerCase();
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    return jsonError(
      c,
      "UNKNOWN_PROVIDER",
      `Unsupported provider: ${provider}`,
      400,
    );
  }
  const pagination = parsePagination((k) => c.req.query(k));
  if (pagination.error) {
    return jsonError(c, "INVALID_PAGINATION", pagination.error, 400);
  }
  const { page, pageSize } = pagination;
  const parsedCursor = parseCursor((k) => c.req.query(k));
  if (parsedCursor.error) {
    return cursorValidationError(c, {
      code: parsedCursor.code || "INVALID_CURSOR",
      message: parsedCursor.error,
    });
  }
  const { cursor } = parsedCursor;
  const parsedRefresh = parseRefresh((k) => c.req.query(k));
  if (parsedRefresh.error) {
    return jsonError(c, "INVALID_REFRESH", parsedRefresh.error, 400);
  }
  const { refresh } = parsedRefresh;
  const id = String(c.req.param("id") || "").trim();

  const respond = ({ items, hasMore, photographer, errors, partial, cached, stale = false, nextCursor = null, stopReason = null, page: resultPage, ...contract }) =>
    jsonSuccess(
      c,
      {
        items: withProxiedPreviews(items, new URL(c.req.url).origin),
        page: resultPage ?? page,
        pageSize,
        hasMore: Boolean(hasMore),
        nextCursor,
        stopReason,
        photographer,
        ...providerMeta(contract),
        ...(partial ? { partial: true } : {}),
        ...(errors?.length > 0 ? { providerWarnings: errors } : {}),
      },
      {
        cached,
        ...(stale ? { stale: true } : {}),
        page: resultPage ?? page,
        pageSize,
        count: items.length,
        hasMore: Boolean(hasMore),
        nextCursor,
        stopReason,
        photographer,
        ...providerMeta(contract),
        ...(partial ? { partial: true } : {}),
        ...(errors?.length > 0 ? { providerWarnings: errors } : {}),
      },
    );

  const cacheKey =
    `${PAGE_CACHE_NAMESPACE}:photographer:${provider}:${encodeURIComponent(id)}` +
    `:p${page}:s${pageSize}`;
  return cachedFeed(c, {
    cacheKey,
    bypassCacheRead: Boolean(cursor) || refresh,
    storeCache: !cursor,
    ttl: CACHE_TTL_SECONDS.FEED,
    staleSeconds: CACHE_STALE_SECONDS.FEED,
    page,
    pageSize,
    loader: async () => {
      const result = await getPhotographerWallpapers({
        provider,
        id,
        page,
        pageSize,
        // Continuation cursor: fingerprint binds provider +
        // photographer id + pageSize, so a cursor minted for
        // another photographer/pageSize is a 400, and cursor
        // requests bypass the page cache below.
        cursor,
        env: c.env,
      });
      return { ...result, extra: { photographer: result.photographer } };
    },
    respond,
  });
}));

/**
 * Client contract discovery: categories, providers, tones,
 * colours and limits, so the app stops hard-coding copies that
 * drift from the backend. Additive; old clients ignore it.
 */
app.get("/v1/config", (c) =>
  jsonSuccess(c, {
    providers: ["all", ...SUPPORTED_PROVIDERS],
    // Dynamic availability: unconfigured providers (missing API
    // key) are enabled:false so the app stops offering them.
    providerDetails: getProviderAvailability(c.env),
    categories: ["all", ...WALLPAPER_CATEGORIES],
    tones: TONES,
    colors: COLOR_FILTERS,
    limits: {
      maxPage: MAX_PAGE,
      minPageSize: 6,
      maxPageSize: 40,
      defaultPageSize: 20,
      maxQueryLength: MAX_QUERY_LENGTH,
      maxSeedLength: MAX_SEED_LENGTH,
      // Backend-authoritative cursor limits (WS33): inline
      // cursors never exceed 8KB; larger continuation state
      // rides a short server-side token cursor resolvable
      // for cursorStateTtlSeconds. maxCursorLength is the
      // wire limit clients validate against (same value).
      maxCursorLength: MAX_CURSOR_LENGTH,
      inlineCursorMaxLength: INLINE_CURSOR_MAX_LENGTH,
      cursorStateTtlSeconds: CURSOR_STATE_TTL_SECONDS,
    },
  }),
);

/**
 * One wallpaper by provider + external id:
 * GET /v1/wallpapers/:provider/:id
 * Served from the details cache, else the D1 catalogue (rows are
 * upserted by feed requests), then cached for DETAILS TTL.
 * A wallpaper the catalogue has never seen is an honest 404 —
 * providers have no uniform get-by-id, and inventing one per
 * adapter is ingestion-era work.
 */
app.get("/v1/wallpapers/:provider/:id", async (c) => {
  const provider = String(c.req.param("provider") || "").toLowerCase();
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    return jsonError(
      c,
      "UNKNOWN_PROVIDER",
      `Unsupported provider: ${provider}`,
      400,
    );
  }
  const id = String(c.req.param("id") || "").trim();
  if (!id) {
    return jsonError(c, "INVALID_ID", "Wallpaper id is required", 400);
  }
  const cacheKey = `details:${provider}:${encodeURIComponent(id)}`;
  const cached = await getCachedJson(c.env, cacheKey);
  if (cached) {
    return jsonSuccess(c, withProxiedPreview(cached, new URL(c.req.url).origin), { cached: true });
  }
  const wallpaper = await getWallpaperByExternalId(c.env, provider, id);
  if (!wallpaper) {
    return jsonError(
      c,
      "NOT_FOUND",
      `Wallpaper ${provider}/${id} is not in the catalogue`,
      404,
    );
  }
  c.executionCtx?.waitUntil(
    setCachedJson(c.env, cacheKey, wallpaper, CACHE_TTL_SECONDS.DETAILS),
  );
  return jsonSuccess(c, withProxiedPreview(wallpaper, new URL(c.req.url).origin), { cached: false });
});

// Download tracking: adapter enforces the Unsplash host allowlist (SSRF fix).
app.post("/v1/wallpapers/:provider/download", async (c) => {
  const providerName = c.req.param("provider");
  const adapter = getProviderAdapter(providerName);

  if (!adapter) {
    return jsonError(
      c,
      "UNKNOWN_PROVIDER",
      `Unsupported provider: ${providerName}`,
      404,
    );
  }

  let body = {};
  try {
    body = await c.req.json();
  } catch {
    body = {};
  }

  const result = await adapter.recordDownload({
    downloadLocation: body.downloadUrl,
    env: c.env,
  });
  return jsonSuccess(c, result);
});

app.notFound((c) =>
  jsonError(c, "NOT_FOUND", `Route ${c.req.path} does not exist.`, 404),
);

app.onError((err, c) => {
  console.error(`[wallsync-api] [${c.get("requestId")}] Unhandled error:`, err);
  return jsonError(c, "INTERNAL_ERROR", "Unexpected server error.", 500);
});

export default app;

