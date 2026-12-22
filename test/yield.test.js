import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateFromProviders,
  fetchProviderBucket,
  MAX_PROVIDER_PAGES_PER_REQUEST,
} from "../src/modules/providers/providerRegistry.js";
import { unsplashAdapter } from "../src/modules/providers/unsplash/unsplashAdapter.js";

const item = (id) => ({
  id,
  source: { provider: "stub", previewUrl: `https://example.com/${id}.jpg` },
  metadata: { dominantColor: null },
});

// Adapter stub simulating quality-gate attrition: upstream has
// `upstream` items, but only every second one survives the gate,
// so a page of `pageSize` asks yields ceil(pageSize/2) survivors.
function attritionAdapter(name, { upstream = 1000, delayMs = 0 } = {}) {
  const calls = [];
  const impl = async ({ page, pageSize, signal }) => {
    calls.push({ page, pageSize });
    if (delayMs) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
      });
    }
    const start = (page - 1) * pageSize;
    const survivors = [];
    for (let i = start; i < Math.min(start + pageSize, upstream); i += 1) {
      if (i % 2 === 0) survivors.push(item(`${name}_${i}`));
    }
    return survivors;
  };
  return { name, search: impl, getPopular: impl, calls };
}

test("backfill: single provider fills page despite 50% gate attrition", async () => {
  const adapter = attritionAdapter("unsplashish");
  const { items, hasMore, partial } = await aggregateFromProviders({
    env: {},
    mode: "search",
    query: "travel photography",
    page: 1,
    pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.equal(items.length, 20);
  assert.equal(hasMore, true);
  assert.equal(partial, false);
  // Relevance-guarded search widens the ask (capped at 100);
  // page 1 alone yields enough survivors, so no backfill round
  // trip is needed for the reported Unsplash case.
  assert.deepEqual(adapter.calls, [{ page: 1, pageSize: 100 }]);
});

test("backfill: short bucket fetches subsequent pages, deduped by id", async () => {
  // Every page returns the same 8 survivors plus 4 new ones:
  // without dedupe the bucket would double-count.
  const calls = [];
  const impl = async ({ page }) => {
    calls.push(page);
    return [
      ...Array.from({ length: 8 }, (_, i) => item(`dup_${i}`)),
      ...Array.from({ length: 4 }, (_, i) => item(`p${page}_${i}`)),
    ];
  };
  const bucket = await fetchProviderBucket(
    { name: "stub", search: impl, getPopular: impl },
    { mode: "search", query: "x", page: 5, askSize: 63, target: 21, env: {} },
  );
  assert.deepEqual(calls, [5, 6, 7].slice(0, MAX_PROVIDER_PAGES_PER_REQUEST));
  const ids = bucket.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(bucket.length, 8 + 4 * MAX_PROVIDER_PAGES_PER_REQUEST);
});

test("backfill: upstream exhaustion is honest (short page, hasMore false)", async () => {
  const adapter = attritionAdapter("tiny", { upstream: 10 });
  const { items, hasMore } = await aggregateFromProviders({
    env: {},
    mode: "search",
    query: "rare",
    page: 1,
    pageSize: 20,
    adaptersOverride: [adapter],
  });
  // 10 upstream, half gated away, nothing beyond: 5 items, no
  // invented hasMore, and the page cap bounds the probing.
  assert.equal(items.length, 5);
  assert.equal(hasMore, false);
  assert.ok(adapter.calls.length <= MAX_PROVIDER_PAGES_PER_REQUEST);
});

test("backfill: deadline still respected with a slow provider", async () => {
  const adapter = attritionAdapter("slow", { delayMs: 5000 });
  const started = Date.now();
  const { items, partial, stopReason, hasMore, allProvidersFailed } =
    await aggregateFromProviders({
      env: {},
      mode: "popular",
      page: 1,
      pageSize: 20,
      adaptersOverride: [adapter],
      deadlineMs: 300,
    });
  assert.ok(Date.now() - started < 2000, "deadline cut the provider phase");
  assert.equal(items.length, 0);
  // The only provider was cut with nothing collected: complete
  // failure (WS36), not a partial page / progress.
  assert.equal(partial, false);
  assert.equal(stopReason, "provider-failure");
  assert.equal(hasMore, false);
  assert.equal(allProvidersFailed, true);
});

test("backfill: backfill-page failure keeps items already in hand", async () => {
  let call = 0;
  const impl = async () => {
    call += 1;
    if (call === 1) return Array.from({ length: 11 }, (_, i) => item(`a_${i}`));
    throw new Error("stub API error: HTTP 500");
  };
  const bucket = await fetchProviderBucket(
    { name: "stub", search: impl, getPopular: impl },
    { mode: "search", query: "x", page: 1, askSize: 63, target: 21, env: {} },
  );
  assert.equal(bucket.length, 11);
  assert.deepEqual(bucket.warnings, [
    { provider: "stub", message: "Provider request failed" },
  ]);
});

test("backfill: multi-provider interleave still fills and dedupes", async () => {
  const adapters = ["a", "b", "c"].map((name) => attritionAdapter(name));
  const { items, hasMore } = await aggregateFromProviders({
    env: {},
    mode: "popular",
    page: 1,
    pageSize: 20,
    adaptersOverride: adapters,
  });
  assert.equal(items.length, 20);
  assert.equal(hasMore, true);
  const ids = items.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("unsplash: search and popular both request portrait orientation", async () => {
  const urls = [];
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ results: [] }), {
        headers: { "content-type": "application/json" },
      });
    };
    const env = { UNSPLASH_ACCESS_KEY: "test" };
    await unsplashAdapter.search({ query: "travel photography", page: 1, pageSize: 42, env });
    await unsplashAdapter.getPopular({ page: 1, pageSize: 42, env });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(urls.length, 2);
  for (const raw of urls) {
    const url = new URL(raw);
    assert.equal(url.pathname, "/search/photos");
    assert.equal(url.searchParams.get("orientation"), "portrait");
    // per_page stays within the Unsplash maximum of 30 even when
    // the registry overfetch asks for more.
    assert.equal(url.searchParams.get("per_page"), "30");
  }
  assert.equal(new URL(urls[0]).searchParams.get("query"), "travel photography");
  assert.equal(new URL(urls[1]).searchParams.get("query"), "wallpaper");
});
