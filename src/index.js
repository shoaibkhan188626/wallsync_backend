import { Hono } from "hono";
import { cors } from "hono/cors";
import { CACHE_TTL_SECONDS, SUPPORTED_PROVIDERS } from "./shared/constants.js";
import { jsonSuccess, jsonError } from "./shared/response.js";
import {
  getCachedJson,
  setCachedJson,
} from "./infrastructure/cache/kvCache.js";
import { upsertWallpapers } from "./infrastructure/database/d1Client.js";
import {
  aggregateFromProviders,
  getProviderAdapter,
} from "./modules/providers/providerRegistry.js";

const app = new Hono();

app.use("*", cors());

app.get("/health", (c) =>
  jsonSuccess(c, {
    service: "wallsync-api",
    status: "healthy",
    providers: SUPPORTED_PROVIDERS,
    unsplashConfigured: Boolean(c.env?.UNSPLASH_ACCESS_KEY),
  }),
);

app.get("/v1/discover", async (c) => {
  const category = c.req.query("category") || "all";
  const provider = c.req.query("provider") || "all";
  const page = Math.max(1, Number(c.req.query("page") || 1));
  const pageSize = Math.min(
    40,
    Math.max(6, Number(c.req.query("pageSize") || 20)),
  );

  const cacheKey = `discover:${provider}:${category}:p${page}:s${pageSize}`;
  const cached = await getCachedJson(c.env, cacheKey);
  if (cached) {
    return jsonSuccess(c, cached.items, {
      cached: true,
      page,
      count: cached.items.length,
    });
  }

  const mode = category && category !== "all" ? "search" : "popular";
  const { items, errors } = await aggregateFromProviders({
    env: c.env,
    mode,
    provider,
    query: category !== "all" ? `${category} photography` : "",
    category: category !== "all" ? category : null,
    page,
    pageSize,
  });

  if (items.length > 0) {
    c.executionCtx?.waitUntil(
      Promise.all([
        setCachedJson(c.env, cacheKey, { items }, CACHE_TTL_SECONDS.FEED),
        upsertWallpapers(c.env, items),
      ]),
    );
  }

  return jsonSuccess(c, items, {
    cached: false,
    page,
    count: items.length,
    ...(errors.length > 0 ? { providerWarnings: errors } : {}),
  });
});

app.get("/v1/search", async (c) => {
  const query = (c.req.query("q") || "").trim();
  const category = c.req.query("category") || "all";
  const provider = c.req.query("provider") || "all";
  const page = Math.max(1, Number(c.req.query("page") || 1));
  const pageSize = Math.min(
    40,
    Math.max(6, Number(c.req.query("pageSize") || 20)),
  );

  if (!query && category === "all") {
    return jsonError(
      c,
      "MISSING_QUERY",
      "Provide a search query (q) or a category filter",
      400,
    );
  }

  const cachedKey = `search:${provider}:${category}:${query.toLowerCase()}:p${page}:s${pageSize}`;
  const cached = await getCachedJson(c.env, cachedKey);
  if (cached) {
    return jsonSuccess(c, cached.items, {
      cached: true,
      page,
      count: cached.items.length,
    });
  }

  const { items, errors } = await aggregateFromProviders({
    env: c.env,
    mode: "search",
    provider,
    query,
    category: category !== "all" ? category : null,
    page,
    pageSize,
  });

  if (items.length > 0) {
    c.executionCtx?.waitUntil(
      Promise.all([
        setCachedJson(c.env, cachedKey, { items }, CACHE_TTL_SECONDS.SEARCH),
        upsertWallpapers(c.env, items),
      ]),
    );
  }

  return jsonSuccess(c, items, {
    cached: false,
    page,
    count: items.length,
    ...(errors.length > 0 ? { providerWarnings: errors } : {}),
  });
});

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
  jsonError(c, "NOT_FOUND", `Route${c.req.path} does not exist.`, 404),
),
  app.onError((err, c) => {
    console.error("[wallsync-api] Unhandled error:", err);
    return jsonError(
      c,
      "INTERNAL_ERROR",
      err?.message || "Unexpected server error.",
      500,
    );
  });

export default app;
