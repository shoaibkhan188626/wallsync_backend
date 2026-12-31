import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { SWR_REFRESH_FAILURE_BACKOFF_MS } from "../src/shared/constants.js";
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";
import {
  clearProviderCooldowns,
  fetchJson,
  providerCooldownRemainingMs,
} from "../src/modules/providers/createProvider.js";

// API performance: SWR page cache, request coalescing, provider
// 429 cooldown (fail fast, no retry into the limit), and the
// unfiltered early-partial straggler cut.
// WS48-51 review fixes: legacy timestamp-less cache expiry,
// cooldown preservation under concurrency, SWR refresh-failure
// backoff, and degraded writes never downgrading newer/complete
// isolate entries.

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
  const key = "v10:discover:unsplash:all:p1:s20";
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
  const key = "v10:discover:unsplash:all:p1:s20";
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
    const put = kv.puts.find((entry) => entry.key === "v10:discover:artic:all:p1:s6");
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

const articPageFetch = async () =>
  new Response(
    JSON.stringify({
      data: Array.from({ length: 10 }, (_, i) => ({
        id: 3000 + i + 1,
        title: `Art ${i + 1}`,
        image_id: `img-${i + 1}`,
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

async function silenceErrors(fn) {
  const originalError = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = originalError;
  }
}

test("WS48: legacy timestamp-less entry expires, is not promoted fresh, and is replaced by a timestamped entry", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v10:discover:artic:all:p1:s6";
  // Pre-SWR shape: complete page, no cache timestamps at all.
  kv.store.set(
    key,
    JSON.stringify({
      items: [{ id: "legacy_complete" }],
      hasMore: false,
      partial: false,
      providersAttempted: ["artic"],
      providersFailed: [],
      allProvidersFailed: false,
    }),
  );
  const originalFetch = globalThis.fetch;
  let upstream = 0;
  globalThis.fetch = async (...args) => {
    upstream += 1;
    return articPageFetch(...args);
  };
  try {
    const first = await (
      await app.request("/v1/discover?provider=artic&pageSize=6", {}, kv.env, ctx)
    ).json();
    assert.equal(first.meta.cached, false, "legacy entry must not serve fresh");
    assert.notEqual(first.data[0].id, "legacy_complete");
    assert.equal(upstream, 1, "foreground load replaces the legacy entry");
    await flush();
    const stored = JSON.parse(kv.store.get(key));
    assert.ok(Number.isFinite(stored.cacheFreshUntil), "replacement is timestamped");
    assert.equal(stored.items[0].id, first.data[0].id);

    const second = await (
      await app.request("/v1/discover?provider=artic&pageSize=6", {}, kv.env, ctx)
    ).json();
    assert.equal(second.meta.cached, true, "timestamped replacement serves cached");
    assert.equal(second.data[0].id, first.data[0].id);
    assert.equal(upstream, 1, "no second upstream fetch");
    await flush();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WS48: legacy entry is not promoted into the isolate cache when the foreground load is degraded", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v10:discover:unsplash:all:p1:s20";
  const legacy = {
    items: [{ id: "legacy_complete" }],
    hasMore: false,
    partial: false,
    providersAttempted: ["unsplash"],
    providersFailed: [],
    allProvidersFailed: false,
  };
  kv.store.set(key, JSON.stringify(legacy));
  // Unsplash unconfigured: foreground load is degraded and the
  // guard keeps the legacy KV entry â€” but it must not be
  // promoted to the isolate cache as fresh-forever, so the
  // next request loads in the foreground again instead of
  // serving the legacy page cached.
  for (let i = 0; i < 2; i += 1) {
    const body = await (
      await app.request("/v1/discover?provider=unsplash", {}, kv.env, ctx)
    ).json();
    assert.equal(body.meta.cached, false, `request ${i + 1} must not serve legacy cached`);
    assert.equal(body.meta.allProvidersFailed, true);
    await flush();
  }
  assert.deepEqual(JSON.parse(kv.store.get(key)), legacy);
});

test("WS49: concurrent in-flight success does not cancel a cooldown a 429 just started", async () => {
  clearProviderCooldowns();
  try {
    let resolveSuccess;
    const successFetch = () =>
      new Promise((resolve) => {
        resolveSuccess = () =>
          resolve({
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ ok: true }),
          });
      });
    let rateLimitedCalls = 0;
    const rateLimitedFetch = async () => {
      rateLimitedCalls += 1;
      return { ok: false, status: 429, headers: { get: () => "30" } };
    };
    // Success starts first (no cooldown yet), then a concurrent
    // call earns a 30s cooldown, then the success lands.
    const success = fetchJson("openverse", "https://example.test", {
      fetchImpl: successFetch,
    });
    await assert.rejects(
      () =>
        fetchJson("openverse", "https://example.test", {
          fetchImpl: rateLimitedFetch,
        }),
      /openverse API error: HTTP 429/,
    );
    assert.ok(providerCooldownRemainingMs("openverse") > 20_000);
    resolveSuccess();
    assert.deepEqual(await success, { ok: true });
    assert.ok(
      providerCooldownRemainingMs("openverse") > 20_000,
      "in-flight success must not delete the active cooldown",
    );
    await assert.rejects(
      () =>
        fetchJson("openverse", "https://example.test", {
          fetchImpl: rateLimitedFetch,
        }),
      /openverse API error: HTTP 429/,
    );
    assert.equal(rateLimitedCalls, 1, "cooldown still fails fast, no upstream hit");
  } finally {
    clearProviderCooldowns();
  }
});

test("WS49: shorter concurrent 429 cooldown does not overwrite a longer one", async () => {
  clearProviderCooldowns();
  try {
    const deferred429 = (retryAfter) => {
      let resolve;
      const fetchImpl = () =>
        new Promise((res) => {
          resolve = () =>
            res({
              ok: false,
              status: 429,
              headers: { get: () => retryAfter },
            });
        });
      return { fetchImpl, fire: () => resolve() };
    };
    const long = deferred429("30");
    const short = deferred429("5");
    // Both start before any cooldown exists, finish long-first.
    const longCall = fetchJson("wikimedia", "https://example.test", {
      fetchImpl: long.fetchImpl,
    });
    const shortCall = fetchJson("wikimedia", "https://example.test", {
      fetchImpl: short.fetchImpl,
    });
    long.fire();
    await assert.rejects(() => longCall, /wikimedia API error: HTTP 429/);
    assert.ok(providerCooldownRemainingMs("wikimedia") > 20_000);
    short.fire();
    await assert.rejects(() => shortCall, /wikimedia API error: HTTP 429/);
    assert.ok(
      providerCooldownRemainingMs("wikimedia") > 20_000,
      "shorter cooldown extends to the max, never shrinks it",
    );
  } finally {
    clearProviderCooldowns();
  }
});

test("WS50: failed SWR background refresh backs off per key, stale keeps serving, refresh resumes after backoff", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v10:discover:artic:all:p1:s20";
  const now = Date.now();
  kv.store.set(
    key,
    JSON.stringify(completeEntry("stale_complete", now - 1000, now + 3_600_000)),
  );
  const originalFetch = globalThis.fetch;
  let upstream = 0;
  globalThis.fetch = async () => {
    upstream += 1;
    throw new Error("provider down");
  };
  try {
    await silenceErrors(async () => {
      for (let i = 0; i < 3; i += 1) {
        const body = await (
          await app.request("/v1/discover?provider=artic", {}, kv.env, ctx)
        ).json();
        assert.equal(body.data[0].id, "stale_complete");
        assert.equal(body.meta.stale, true);
        await flush();
      }
      assert.equal(
        upstream,
        1,
        "one background refresh, then backoff suppresses repeats",
      );

      // Advance past the backoff window: the next stale serve
      // revalidates again (and fails again, re-arming backoff).
      const realNow = Date.now;
      Date.now = () => realNow() + SWR_REFRESH_FAILURE_BACKOFF_MS + 1000;
      try {
        const body = await (
          await app.request("/v1/discover?provider=artic", {}, kv.env, ctx)
        ).json();
        assert.equal(body.meta.stale, true);
        await flush();
      } finally {
        Date.now = realNow;
      }
      assert.equal(upstream, 2, "refresh resumes after the backoff expires");
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("WS51: degraded background store cannot downgrade a newer complete isolate entry KV has not caught up with", async () => {
  for (const guardAnswer of ["old-complete", "miss"]) {
    const store = new Map();
    const puts = [];
    let getCalls = 0;
    let releaseGuardRead;
    const guardRead = new Promise((resolve) => {
      releaseGuardRead = resolve;
    });
    const key = "v10:discover:artic:all:p1:s6";
    const env = {
      CACHE: {
        get: async (k) => {
          getCalls += 1;
          // Call 1: page-cache read (miss). Call 2: the degraded
          // store's strict guard read â€” held open while a newer
          // complete page lands, then answered with an older
          // complete entry (KV eventual consistency). Later
          // reads see the real store.
          if (getCalls === 2) return guardRead;
          return store.get(k) ?? null;
        },
        put: async (k, value, options) => {
          puts.push({ key: k, ttlSeconds: options?.expirationTtl ?? null });
          store.set(k, value);
        },
      },
    };
    const { ctx, flush } = recordingCtx();
    const originalFetch = globalThis.fetch;
    let mode = "fail";
    globalThis.fetch = async (...args) => {
      if (mode === "fail") throw new Error("provider down");
      return articPageFetch(...args);
    };
    try {
      await silenceErrors(async () => {
        const degraded = await (
          await app.request("/v1/discover?provider=artic&pageSize=6", {}, env, ctx)
        ).json();
        assert.equal(degraded.meta.allProvidersFailed, true);
        // Its background store is now parked on the guard read.
        await new Promise((resolve) => setTimeout(resolve, 10));

        mode = "succeed";
        const fresh = await (
          await app.request(
            "/v1/discover?provider=artic&pageSize=6&refresh=1",
            {},
            env,
            ctx,
          )
        ).json();
        assert.equal(fresh.meta.cached, false);
        assert.equal(fresh.data.length, 6);
        // Let the complete page's background store land in KV
        // (and it is already in the isolate cache).
        for (let i = 0; i < 50 && !store.has(key); i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        assert.ok(store.has(key), "complete page stored");
        assert.equal(JSON.parse(store.get(key)).items[0].id, fresh.data[0].id);

        // Release the degraded guard read with an older complete
        // entry: neither that nor the degraded page may replace
        // the newer complete page in KV or the isolate cache.
        const now = Date.now();
        releaseGuardRead(
          JSON.stringify({
            ...completeEntry("old_complete", now + 900_000, now + 4_500_000),
            cacheStoredAt: now - 60_000,
          }),
        );
        await flush();
        assert.equal(
          JSON.parse(store.get(key)).items[0].id,
          fresh.data[0].id,
          `KV keeps the newer complete page (${guardAnswer})`,
        );
        assert.equal(
          puts.filter((put) => put.key === key).length,
          1,
          `degraded store never wrote (${guardAnswer})`,
        );

        mode = "fail";
        const repeat = await (
          await app.request("/v1/discover?provider=artic&pageSize=6", {}, env, ctx)
        ).json();
        assert.equal(repeat.meta.cached, true);
        assert.equal(
          repeat.data[0].id,
          fresh.data[0].id,
          `isolate cache keeps the newer complete page (${guardAnswer})`,
        );
        await flush();
      });
    } finally {
      releaseGuardRead(null);
      globalThis.fetch = originalFetch;
    }
  }
});
