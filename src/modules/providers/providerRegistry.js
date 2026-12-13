import { nasaAdapter } from "./nasa/nasaAdapter.js";
import { openverseAdapter } from "./openverse/openverseAdapter.js";
import { wikimediaAdapter } from "./wikimedia/wikimediaAdapter.js";
import { unsplashAdapter } from "./unsplash/unsplashAdapter.js";

const ADAPTERS = {
  unsplash: unsplashAdapter,
  nasa: nasaAdapter,
  wikimedia: wikimediaAdapter,
  openverse: openverseAdapter,
};

export function getProviderAdapter(providerName) {
  return ADAPTERS[String(providerName || "").toLowerCase()] || null;
}

export function getActiveAdapters(env, requestedProvider = "all") {
  if (requestedProvider && requestedProvider !== "all") {
    const single = getProviderAdapter(requestedProvider);
    return single ? [single] : [];
  }

  return Object.values(ADAPTERS).filter((adapter) => {
    if (typeof adapter.isConfigured === "function") {
      return adapter.isConfigured(env);
    }
    return true;
  });
}

export async function aggregateFromProviders({
  env,
  mode = "popular",
  provider = "all",
  query = "",
  category = null,
  page = 1,
  pageSize = 30,
}) {
  const adapters = getActiveAdapters(env, provider);
  if (adapters.length === 0) {
    return { items: [], errors: [] };
  }

  const perProviderLimit = Math.max(25, pageSize);

  const settled = await Promise.allSettled(
    adapters.map((adapter) =>
      mode === "search"
        ? adapter.search({
            query: query || category || "wallpaper",
            category,
            page,
            pageSize: perProviderLimit,
            env,
          })
        : adapter.getPopular({
            page,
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
      errors.push({
        provider: adapterName,
        message: result.reason?.message || "Provider request failed",
      });
    }
  });

  const interleaved = [];
  const seenIds = new Set();
  const maxLen = Math.max(0, ...buckets.map((b) => b.length));

  for (let i = 0; i < maxLen; i += 1) {
    for (const bucket of buckets) {
      const candidate = bucket[i];
      if (candidate && !seenIds.has(candidate.id)) {
        seenIds.add(candidate.id);
        interleaved.push(candidate);
      }
    }
  }

  return {
    items: interleaved,
    errors,
  };
}
