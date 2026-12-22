import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";
import {
  clearProviderCooldowns,
  fetchJson,
  providerCooldownRemainingMs,
} from "../src/modules/providers/createProvider.js";

// API performance: SWR page cache, request coalescing, provider
// 429 cooldown (fail fast, no retry into the limit), and the
// unfiltered early-partial straggler cut.

function fakeKv() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    env: {
      CACHE: {
        get: async (key) => store.get(key) ?? null,
        put: async (key, value, options) => {
          puts.push({ key, ttlSeconds: options?.expirationTtl ?? null });
          store.set(key, value);
        },
      },
    },
  };
}

function recordingCtx() {
  const jobs = [];
  return {
    ctx: {
      waitUntil(promise) {
        jobs.push(Promise.resolve(promise));
      },
      passThroughOnException() {},
    },
    flush: () => Promise.all(jobs),
  };
}

const completeEntry = (id, freshUntil, staleUntil) => ({
  items: [{ id }],
  hasMore: false,
  partial: false,
  providersAttempted: ["artic"],
  providersFailed: [],
  allProvidersFailed: false,
  cacheStoredAt: freshUntil - 900_000,
  cacheFreshUntil: freshUntil,
  cacheStaleUntil: staleUntil,
});

test("SWR: stale complete page serves instantly, revalidates in background, degraded refresh cannot downgrade it", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v6:discover:unsplash:all:p1:s20";
  const now = Date.now();
  const stale = completeEntry("stale_complete", now - 1000, now + 3_600_000);
  kv.store.set(key, JSON.stringify(stale));
  // Unsplash is unconfigured in this env, so the background
  // revalidation is a complete provider failure (degraded) and
  // must not overwrite the stale complete page.
  const started = Date.now();
  const res = await app.request("/v1/discover?provider=unsplash", {}, kv.env, ctx);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data[0].id, "stale_complete");
  assert.equal(body.meta.cached, true);
  assert.equal(body.meta.stale, true);
  assert.ok(elapsed < 1000, `stale serve took ${elapsed}ms`);
  await flush();
  assert.deepEqual(JSON.parse(kv.store.get(key)), stale);
});

test("SWR: expired-beyond-stale and degraded entries revalidate in the foreground", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v6:discover:unsplash:all:p1:s20";
  const now = Date.now();
  kv.store.set(
    key,
    JSON.stringify(completeEntry("too_old", now - 7200_000, now - 1000)),
  );
  const res = await app.request("/v1/discover?provider=unsplash", {}, kv.env, ctx);
  const body = await res.json();
  assert.equal(body.meta.cached, false, "beyond stale window loads foreground");
  assert.equal(body.meta.allProvidersFailed, true);
  await flush();
});

test("coalescing: concurrent identical misses share one provider aggregation", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  let upstream = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    upstream += 1;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const page = Number(new URL(String(url)).searchParams.get("page") || 1);
    const start = (page - 1) * 10;
    return new Response(
      JSON.stringify({
        data: Array.from({ length: 10 }, (_, i) => ({
          id: 2000 + start + i + 1,
          title: `Art ${start + i + 1}`,
          image_id: `img-${start + i + 1}`,
          artist_id: 40610,
          artist_title: "Vincent van Gogh",
          is_public_domain: true,
          thumbnail: { width: 2000, height: 2600 },
          subject_titles: [],
          classification_titles: ["painting"],
        })),
      }),
      { headers: { "content-type": "application/json" } },
    );
  };
  try {
    const path = "/v1/discover?provider=artic&pageSize=6";
    const [a, b, c] = await Promise.all([
      app.request(path, {}, kv.env, ctx),
      app.request(path, {}, kv.env, ctx),
      app.request(path, {}, kv.env, ctx),
    ]);
    const bodies = await Promise.all([a.json(), b.json(), c.json()]);
    for (const body of bodies) assert.equal(body.data.length, 6);
    assert.equal(upstream, 1, "one upstream fetch for three identical misses");
    await flush();
    const put = kv.puts.find((entry) => entry.key === "v6:discover:artic:all:p1:s6");
    assert.equal(put.ttlSeconds, 4500, "KV keeps complete page fresh+stale");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("429 cooldown: long Retry-After is honoured, later calls fail fast with no upstream hit", async () => {
  clearProviderCooldowns();
  let calls = 0;
  const rateLimited = async () => {
    calls += 1;
    return { ok: false, status: 429, headers: { get: () => "30" } };
  };
  const started = Date.now();
  await assert.rejects(
    () => fetchJson("openverse", "https://example.test", { fetchImpl: rateLimited }),
    /openverse API error: HTTP 429/,
  );
  assert.equal(calls, 1, "no in-request retry into a long Retry-After");
  assert.ok(providerCooldownRemainingMs("openverse") > 20_000);
  await assert.rejects(
    () => fetchJson("openverse", "https://example.test", { fetchImpl: rateLimited }),
    /openverse API error: HTTP 429/,
  );
  assert.equal(calls, 1, "cooldown call never reaches upstream");
  assert.ok(Date.now() - started < 1000, "fail fast, no capped sleep");
  clearProviderCooldowns();
});

test("early partial: full page in hand cuts a slow straggler before the deadline", async () => {
  const item = (id) => ({
    id,
    source: { provider: "stub", previewUrl: `https://example.com/${id}.jpg` },
    metadata: { dominantColor: null },
  });
  const fast = (name) => ({
    name,
    search: async () => Array.from({ length: 10 }, (_, i) => item(`${name}_${i}`)),
    getPopular: async () =>
      Array.from({ length: 10 }, (_, i) => item(`${name}_${i}`)),
  });
  const slow = {
    name: "slow",
    search: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000).unref?.());
      return [item("slow_1")];
    },
    getPopular: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000).unref?.());
      return [item("slow_1")];
    },
  };
  const originalError = console.error;
  console.error = () => {};
  try {
    const started = Date.now();
    const result = await aggregateFromProviders({
      env: {},
      mode: "popular",
      pageSize: 20,
      deadlineMs: 6000,
      adaptersOverride: [fast("a"), fast("b"), fast("c"), slow],
    });
    const elapsed = Date.now() - started;
    assert.equal(result.items.length, 20);
    assert.equal(result.partial, true, "straggler cut is an honest partial");
    assert.ok(elapsed < 4000, `early partial took ${elapsed}ms, deadline was 6000ms`);
    assert.ok(result.nextCursor, "straggler resumes via cursor");
  } finally {
    console.error = originalError;
  }
});
