import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { PAGE_CACHE_NAMESPACE } from "../src/shared/constants.js";
import { parseRefresh } from "../src/shared/validation.js";
import {
  cursorFingerprint,
  encodeTokenCursor,
} from "../src/modules/providers/cursor.js";

// WS39-43 backend parts:
//  WS41 page-cache namespace bumped v6 -> v8 (one constant)
//  for discover/search/photographer keys; WS43 refresh=1/true
//  bypasses the page-cache read and still stores the fresh
//  page, invalid refresh is a 400; cursor-store failure stays
//  a 503 retryable, restart:false (never expiry/restart).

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

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const articFetch = async (url) => {
  const page = Number(new URL(String(url)).searchParams.get("page") || 1);
  const start = (page - 1) * 10;
  return new Response(
    JSON.stringify({
      data: Array.from({ length: 10 }, (_, i) => ({
        id: 1000 + start + i + 1,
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

const staleEntry = (id, extra = {}) =>
  JSON.stringify({
    items: [{ id }],
    hasMore: false,
    partial: false,
    page: 1,
    pageSize: 6,
    providersAttempted: ["artic"],
    providersFailed: [],
    allProvidersFailed: false,
    // Current-format entry (WS48 legacy expiry).
    cacheStoredAt: Date.now(),
    cacheFreshUntil: Date.now() + 900_000,
    cacheStaleUntil: Date.now() + 4_500_000,
    ...extra,
  });

test("WS41: page-cache namespace is v11 from the single constant", () => {
  assert.equal(PAGE_CACHE_NAMESPACE, "v11");
});

test("WS43: parseRefresh accepts 1/true/0/false, rejects the rest", () => {
  const q = (v) => (k) => (k === "refresh" ? v : undefined);
  assert.deepEqual(parseRefresh(q(undefined)), { refresh: false });
  assert.deepEqual(parseRefresh(q("1")), { refresh: true });
  assert.deepEqual(parseRefresh(q("true")), { refresh: true });
  assert.deepEqual(parseRefresh(q("TRUE")), { refresh: true });
  assert.deepEqual(parseRefresh(q("0")), { refresh: false });
  assert.deepEqual(parseRefresh(q("false")), { refresh: false });
  for (const bad of ["", "yes", "2", "on", "refresh"]) {
    assert.ok(parseRefresh(q(bad)).error, `refresh=${bad} must error`);
  }
});

test("WS41/43 discover: v11 key served, v6 orphan ignored, refresh bypasses read and stores fresh", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v11:discover:artic:all:p1:s6";
  kv.store.set("v5:discover:artic:all:p1:s6", staleEntry("v5-orphan"));
  kv.store.set(key, staleEntry("stale"));
  const path = "/v1/discover?provider=artic&pageSize=6";
  await withFetch(
    async () => { throw new Error("cache hit must not call providers"); },
    async () => {
      for (const suffix of ["", "&refresh=0", "&refresh=false"]) {
        const res = await app.request(`${path}${suffix}`, {}, kv.env, ctx);
        const body = await res.json();
        assert.equal(body.meta.cached, true, suffix || "plain");
        assert.equal(body.data[0].id, "stale", "v6 entry, never the v6 orphan");
      }
    },
  );
  await withFetch(articFetch, async () => {
    const res = await app.request(`${path}&refresh=1`, {}, kv.env, ctx);
    const body = await res.json();
    await flush();
    assert.equal(res.status, 200);
    assert.equal(body.meta.cached, false, "refresh bypasses the cache read");
    assert.notEqual(body.data[0].id, "stale");
    assert.ok(
      kv.puts.some((put) => put.key === key),
      "fresh page stored under the same v11 key",
    );
    assert.equal(
      JSON.parse(kv.store.get(key)).items[0].id,
      body.data[0].id,
      "stored page is the refreshed page",
    );
  });
  await withFetch(
    async () => { throw new Error("post-refresh repeat must be cached"); },
    async () => {
      const res = await app.request(path, {}, kv.env, ctx);
      const body = await res.json();
      assert.equal(body.meta.cached, true);
      assert.notEqual(body.data[0].id, "stale", "repeat serves refreshed page");
    },
  );
});

test("WS41/43 search: v11 key, refresh=true bypasses read and stores fresh", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v11:search:artic:all:art:p1:s6";
  kv.store.set(key, staleEntry("stale-search"));
  const path = "/v1/search?q=art&provider=artic&pageSize=6";
  await withFetch(articFetch, async () => {
    const res = await app.request(`${path}&refresh=true`, {}, kv.env, ctx);
    const body = await res.json();
    await flush();
    assert.equal(res.status, 200);
    assert.equal(body.meta.cached, false);
    assert.ok(body.data.length > 0);
    assert.notEqual(body.data[0].id, "stale-search");
    assert.ok(kv.puts.some((put) => put.key === key), `stored under ${key}`);
    assert.equal(JSON.parse(kv.store.get(key)).items[0].id, body.data[0].id);
  });
});

test("WS41/43 photographer: v11 key, refresh=1 bypasses read and stores fresh", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v11:photographer:artic:40610:p1:s6";
  kv.store.set(
    key,
    staleEntry("stale-works", {
      photographer: {
        provider: "artic", id: "40610", name: "Vincent van Gogh",
        profileUrl: null, avatarUrl: null, support: "api",
      },
    }),
  );
  const path = "/v1/photographers/artic/40610/wallpapers?pageSize=6";
  await withFetch(
    async () => { throw new Error("cache hit must not call providers"); },
    async () => {
      const res = await app.request(path, {}, kv.env, ctx);
      const body = await res.json();
      assert.equal(body.meta.cached, true);
      assert.equal(body.data.items[0].id, "stale-works");
    },
  );
  await withFetch(articFetch, async () => {
    const res = await app.request(`${path}&refresh=1`, {}, kv.env, ctx);
    const body = await res.json();
    await flush();
    assert.equal(res.status, 200);
    assert.equal(body.meta.cached, false, "refresh bypasses the cache read");
    assert.notEqual(body.data.items[0].id, "stale-works");
    assert.ok(kv.puts.some((put) => put.key === key), `stored under ${key}`);
    assert.equal(JSON.parse(kv.store.get(key)).items[0].id, body.data.items[0].id);
  });
});

test("WS43: invalid refresh is a 400 on discover, search and photographer", async () => {
  const { ctx } = recordingCtx();
  await withFetch(
    async () => { throw new Error("invalid refresh must not call providers"); },
    async () => {
      for (const path of [
        "/v1/discover?provider=artic&refresh=yes",
        "/v1/discover?provider=artic&refresh=",
        "/v1/search?q=art&provider=artic&refresh=2",
        "/v1/photographers/artic/40610/wallpapers?refresh=on",
      ]) {
        const res = await app.request(path, {}, {}, ctx);
        const body = await res.json();
        assert.equal(res.status, 400, path);
        assert.equal(body.error.code, "INVALID_REFRESH", path);
      }
    },
  );
});

test("cursor retry semantics kept: KV failure is 503 retryable, restart:false", async () => {
  const { ctx } = recordingCtx();
  const cursor = encodeTokenCursor({
    token: "0123456789abcdef0123456789abcdef",
    fingerprint: cursorFingerprint({
      mode: "popular", provider: "artic", pageSize: 20,
    }),
    seg: 2,
  });
  const env = {
    CACHE: {
      get: async () => { throw new Error("KV unavailable"); },
      put: async () => {},
    },
  };
  await withFetch(
    async () => { throw new Error("cursor error must not call providers"); },
    async () => {
      const res = await app.request(
        `/v1/discover?provider=artic&cursor=${encodeURIComponent(cursor)}`,
        {},
        env,
        ctx,
      );
      const body = await res.json();
      assert.equal(res.status, 503);
      assert.equal(body.error.code, "CURSOR_STORE_UNAVAILABLE");
      assert.deepEqual(body.error.details, {
        recoverable: true, restart: false, retryable: true, action: "retry",
      });
    },
  );
});

