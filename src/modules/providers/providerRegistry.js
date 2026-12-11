import { nasaAdapter } from "./nasa/nasaAdapter.js";
import { openverseAdapter } from "./openverse/openverseAdapter.js";
import { wikimediaAdapter } from "./wikimedia/wikimediaAdapter.js";
import { unsplashAdapter } from "./unsplash/unsplashAdapter.js";

const ADAPTERS = {
  nasa: nasaAdapter,
  openverse: openverseAdapter,
  wikimedia: wikimediaAdapter,
  unsplash: unsplashAdapter,
};

export function getProviderAdapter(providerName) {
  return ADAPTERS[String(providerName || "").toLocaleLowerCase()] || null;
}

export function getActiveAdapter(env, requestProvider = "all") {
  if (requestProvider && requestProvider !== "all") {
    const single = getProviderAdapter(requestProvider);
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
  pageSize = 15,
}) {
  const adapters = getActiveAdapter(env, provider);
  if (adapters.length === 0) {
    return { items: [], errors: [] };
  }

  const providerLimit = Math.max(6, Math.ceil(pageSize / adapters.length));

  const settled = await Promise.allSettled(
    adapters.map((adapter) =>
      mode === "search"
        ? adapter.search({
            query: query || category || "landscape",
            category,
            page,
            pageSize: providerLimit,
            env,
          })
        : adapter.getPopular({
            page,
            pageSize: providerLimit,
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
      const candidate = bucket[1];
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
