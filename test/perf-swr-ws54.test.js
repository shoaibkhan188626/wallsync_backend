import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";

// WS54: a complete page expired beyond its stale window can
// never serve again, so it must not block short-TTL caching of
// a degraded foreground result. Before the fix the WS51
// downgrade guard kept the expired complete entry (promoting
// it into the isolate cache, where it has no eviction), the
// degraded result was never stored, and every request during a
// provider outage paid a full foreground aggregation.

test("WS54: expired-beyond-stale complete page does not block degraded short-TTL caching", async () => {
  const store = new Map();
  const key = "v13:discover:artic:all:p1:s6";
  const now = Date.now();
  store.set(
    key,
    JSON.stringify({
      items: [{ id: "expired_complete" }],
      hasMore: false,
      partial: false,
      providersAttempted: ["artic"],
      providersFailed: [],
      allProvidersFailed: false,
      cacheStoredAt: now - 7_200_000,
      cacheFreshUntil: now - 6_300_000,
      cacheStaleUntil: now - 2_700_000,
    }),
  );
  const env = {
    CACHE: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, value) => {
        store.set(k, value);
      },
    },
  };
  const jobs = [];
  const ctx = {
    waitUntil(promise) {
      jobs.push(Promise.resolve(promise));
    },
    passThroughOnException() {},
  };
  const flush = () => Promise.all(jobs);

  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  let upstream = 0;
  globalThis.fetch = async () => {
    upstream += 1;
    throw new Error("provider down");
  };
  console.error = () => {};
  try {
    const first = await (
      await app.request("/v1/discover?provider=artic&pageSize=6", {}, env, ctx)
    ).json();
    assert.equal(first.meta.cached, false, "expired page loads in the foreground");
    assert.equal(first.meta.allProvidersFailed, true);
    await flush();
    assert.equal(upstream, 1);

    // Simulate KV evicting the expired complete entry (its TTL
    // is fresh+stale): only the isolate copy could still block
    // degraded caching from here on.
    const storedAfterFirst = JSON.parse(store.get(key));
    if (storedAfterFirst.items?.[0]?.id === "expired_complete") {
      store.delete(key);
    }

    const second = await (
      await app.request("/v1/discover?provider=artic&pageSize=6", {}, env, ctx)
    ).json();
    await flush();
    assert.equal(
      upstream,
      1,
      "degraded result is short-TTL cached, not re-aggregated per request",
    );
    assert.equal(second.meta.cached, true, "second request serves the degraded cache");
    assert.equal(second.meta.allProvidersFailed, true);
  } finally {
    console.error = originalError;
    globalThis.fetch = originalFetch;
  }
});
