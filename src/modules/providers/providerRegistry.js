import { nasaAdapter } from "./nasa/nasaAdapter.js";
import { openverseAdapter } from "./openverse/openverseAdapter.js";
import { wikimediaAdapter } from "./wikimedia/wikimediaAdapter.js";
import { unsplashAdapter } from "./unsplash/unsplashAdapter.js";
import { articAdapter } from "./artic/articAdapter.js";
import { inaturalistAdapter } from "./inaturalist/inaturalistAdapter.js";
import { smithsonianAdapter } from "./smithsonian/smithsonianAdapter.js";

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

function normalizeUrlKey(raw) {
  try {
    const url = new URL(raw);
    return `${url.hostname}${url.pathname}`.toLowerCase();
  } catch {
    return String(raw || "").toLowerCase();
  }
}

/**
 * Interleave provider buckets round-robin, dedupe across providers
 * (same id, or same normalized image URL from two providers), then
 * slice to pageSize. hasMore is honest: true only when more items
 * were in hand than the page returned. No invented total.
 */
export function interleaveAndPaginate(buckets, pageSize) {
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
  return {
    items: interleaved.slice(0, pageSize),
    hasMore: interleaved.length > pageSize,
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
}) {
  const adapters = getActiveAdapters(env, provider);
  if (adapters.length === 0) {
    return { items: [], hasMore: false, errors: [] };
  }

  // Ask each provider for its share of one page plus one extra item
  // overall, so hasMore can be answered from items actually in hand.
  const perProviderLimit = Math.max(
    1,
    Math.ceil((pageSize + 1) / adapters.length),
  );

  const settled = await Promise.allSettled(
    adapters.map((adapter) =>
      mode === "search"
        ? adapter.search({
            query: query || category || "wallpaper",
            category,
            categoryFromQuery,
            page,
            pageSize: perProviderLimit,
            env,
          })
        : adapter.getPopular({ page, pageSize: perProviderLimit, env }),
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

  const { items, hasMore } = interleaveAndPaginate(buckets, pageSize);
  return { items, hasMore, errors };
}
