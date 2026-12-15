import { Hono } from "hono";
import { cors } from "hono/cors";
import { CACHE_TTL_SECONDS, SUPPORTED_PROVIDERS } from "./shared/constants.js";
import { jsonSuccess, jsonError } from "./shared/response.js";
import {
  parsePagination,
  parseFilters,
  parseSearchQuery,
  parseSeed,
  parseToneColor,
} from "./shared/validation.js";
import { createRateLimiter, RATE_LIMIT } from "./shared/rateLimit.js";
import {
  getCachedJson,
  setCachedJson,
} from "./infrastructure/cache/kvCache.js";
import { upsertWallpapers } from "./infrastructure/database/d1Client.js";
import {
  aggregateFromProviders,
  getPhotographerWallpapers,
  getProviderAdapter,
} from "./modules/providers/providerRegistry.js";

const app = new Hono();
const rateLimiter = createRateLimiter(RATE_LIMIT);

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

app.get("/health", (c) => jsonSuccess(c, { status: "ok" }));

function cacheAndStore(c, cacheKey, items, hasMore, ttlSeconds, partial = false, extra = {}) {
  const jobs = [
    setCachedJson(
      c.env,
      cacheKey,
      { items, hasMore, ...extra, ...(partial ? { partial: true } : {}) },
      // A partial page (aggregation deadline cut a provider or
      // colour extraction) or an empty page is cached only
      // briefly, so a degraded result does not stick for the
      // full feed TTL while providers recover / colours warm.
      items.length > 0 && !partial ? ttlSeconds : CACHE_TTL_SECONDS.EMPTY,
    ),
  ];
  if (items.length > 0) {
    jobs.push(upsertWallpapers(c.env, items));
  }
  c.executionCtx?.waitUntil(
    Promise.all(jobs).catch((error) =>
      console.error("[wallsync-api] background store failed:", error),
    ),
  );
}

function feedResponse(c, { items, hasMore, cached, page, pageSize, errors, partial }) {
  return jsonSuccess(c, items, {
    cached,
    page,
    pageSize,
    count: items.length,
    hasMore: Boolean(hasMore),
    // Present only when the aggregation deadline cut the page
    // short (slow provider dropped / extraction budget spent);
    // the items returned are real matches, just maybe fewer.
    ...(partial ? { partial: true } : {}),
    ...(errors?.length > 0 ? { providerWarnings: errors } : {}),
  });
}

app.get("/v1/discover", async (c) => {
  const pagination = parsePagination((k) => c.req.query(k));
  if (pagination.error) {
    return jsonError(c, "INVALID_PAGINATION", pagination.error, 400);
  }
  const filters = parseFilters((k) => c.req.query(k));
  if (filters.error) {
    return jsonError(c, "INVALID_FILTER", filters.error, 400);
  }
  const parsedSeed = parseSeed((k) => c.req.query(k));
  if (parsedSeed.error) {
    return jsonError(c, "INVALID_SEED", parsedSeed.error, 400);
  }
  const toneColor = parseToneColor((k) => c.req.query(k));
  if (toneColor.error) {
    return jsonError(c, "INVALID_FILTER", toneColor.error, 400);
  }
  const { page, pageSize } = pagination;
  const { provider, category } = filters;
  const { seed } = parsedSeed;
  const { tone, color } = toneColor;

  // `provider` (all|nasa|openverse|wikimedia|unsplash|artic|
  // inaturalist|smithsonian, validated in parseFilters, unknown
  // is a 400) selects a single adapter and is part of the cache
  // key; it composes with category/seed/tone/color below.
  // Unfiltered/unseeded key is unchanged (existing cached feed
  // keeps working); seed/tone/color each extend the key so a
  // filtered or refreshed request is never served another page.
  const filterKey =
    tone !== "all" || color ? `:tone:${tone}:color:${color || "any"}` : "";
  const cacheKey =
    `discover:${provider}:${category}:p${page}:s${pageSize}` +
    (seed ? `:seed:${seed}` : "") +
    filterKey;
  const cached = await getCachedJson(c.env, cacheKey);
  if (cached) {
    return feedResponse(c, { ...cached, cached: true, page, pageSize });
  }

  const mode = category !== "all" ? "search" : "popular";
  const { items, hasMore, errors, partial } = await aggregateFromProviders({
    env: c.env,
    mode,
    provider,
    query: category !== "all" ? `${category} photography` : "",
    category: category !== "all" ? category : null,
    categoryFromQuery: category !== "all",
    page,
    pageSize,
    seed,
    tone,
    color,
  });

  const isPartial = Boolean(partial) || errors.length > 0;
  cacheAndStore(c, cacheKey, items, hasMore, CACHE_TTL_SECONDS.FEED, isPartial);
  return feedResponse(c, { items, hasMore, cached: false, page, pageSize, errors, partial: isPartial });
});

app.get("/v1/search", async (c) => {
  const pagination = parsePagination((k) => c.req.query(k));
  if (pagination.error) {
    return jsonError(c, "INVALID_PAGINATION", pagination.error, 400);
  }
  const filters = parseFilters((k) => c.req.query(k));
  if (filters.error) {
    return jsonError(c, "INVALID_FILTER", filters.error, 400);
  }
  const parsedQuery = parseSearchQuery((k) => c.req.query(k));
  if (parsedQuery.error) {
    return jsonError(c, "INVALID_QUERY", parsedQuery.error, 400);
  }
  const toneColor = parseToneColor((k) => c.req.query(k));
  if (toneColor.error) {
    return jsonError(c, "INVALID_FILTER", toneColor.error, 400);
  }
  const { page, pageSize } = pagination;
  const { provider, category } = filters;
  const { tone, color } = toneColor;
  const query = parsedQuery.q;

  if (!query && category === "all") {
    return jsonError(
      c,
      "MISSING_QUERY",
      "Provide a search query (q) or a category filter",
      400,
    );
  }

  const filterKey =
    tone !== "all" || color ? `:tone:${tone}:color:${color || "any"}` : "";
  const cacheKey =
    `search:${provider}:${category}:${query.toLowerCase()}:p${page}:s${pageSize}` +
    filterKey;
  const cached = await getCachedJson(c.env, cacheKey);
  if (cached) {
    return feedResponse(c, { ...cached, cached: true, page, pageSize });
  }

  const { items, hasMore, errors, partial } = await aggregateFromProviders({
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
  });

  const isPartial = Boolean(partial) || errors.length > 0;
  cacheAndStore(c, cacheKey, items, hasMore, CACHE_TTL_SECONDS.SEARCH, isPartial);
  return feedResponse(c, { items, hasMore, cached: false, page, pageSize, errors, partial: isPartial });
});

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
app.get("/v1/photographers/:provider/:id/wallpapers", async (c) => {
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
  const id = String(c.req.param("id") || "").trim();

  const respond = ({ items, hasMore, photographer, errors, partial, cached }) =>
    jsonSuccess(
      c,
      {
        items,
        page,
        pageSize,
        hasMore: Boolean(hasMore),
        photographer,
        ...(partial ? { partial: true } : {}),
        ...(errors?.length > 0 ? { providerWarnings: errors } : {}),
      },
      {
        cached,
        page,
        pageSize,
        count: items.length,
        hasMore: Boolean(hasMore),
        photographer,
        ...(partial ? { partial: true } : {}),
        ...(errors?.length > 0 ? { providerWarnings: errors } : {}),
      },
    );

  const cacheKey =
    `photographer:${provider}:${encodeURIComponent(id)}` +
    `:p${page}:s${pageSize}`;
  const cached = await getCachedJson(c.env, cacheKey);
  if (cached?.photographer) {
    return respond({ ...cached, errors: [], cached: true });
  }

  const { items, hasMore, errors, partial, photographer } =
    await getPhotographerWallpapers({
      provider,
      id,
      page,
      pageSize,
      env: c.env,
    });

  const isPartial = Boolean(partial) || errors.length > 0;
  cacheAndStore(
    c,
    cacheKey,
    items,
    hasMore,
    CACHE_TTL_SECONDS.FEED,
    isPartial,
    { photographer },
  );
  return respond({
    items,
    hasMore,
    photographer,
    errors,
    partial: isPartial,
    cached: false,
  });
});

// Reserved behaviour: download route unchanged (see unsplashAdapter note).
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
  console.error("[wallsync-api] Unhandled error:", err);
  return jsonError(c, "INTERNAL_ERROR", "Unexpected server error.", 500);
});

export default app;
