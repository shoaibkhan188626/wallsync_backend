import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";
import {
  MAX_CURSOR_LENGTH,
  decodeCursor,
  parseTokenCursor,
} from "../src/modules/providers/cursor.js";
import { parseCursor } from "../src/shared/validation.js";
import { clearIsolateColorCache } from "../src/modules/color/dominantColor.js";

// WS26Ã¢â‚¬â€œWS32 backend parts: cursor wire limit + server-side
// token fallback, photographer cursor continuation, empty
// budget/deadline advance, distinct oversized-cursor code,
// and cache-partial semantics.

const ids = (r) => r.items.map((i) => i.id);

const mk = (provider, n, { color = null, id = null } = {}) => ({
  id: id || `${provider}_${n}`,
  source: {
    provider,
    photographer: "Someone",
    previewUrl: `https://e.com/${provider}/${n}.jpg`,
    originalUrl: `https://e.com/${provider}/${n}.jpg`,
  },
  metadata: { title: `Photo ${n}`, tags: [], categories: [], dominantColor: color },
});

const paging = (name, total, optsFor = () => ({})) => {
  const impl = async ({ page, pageSize }) => {
    const start = (page - 1) * pageSize;
    return Array.from(
      { length: Math.max(0, Math.min(pageSize, total - start)) },
      (_, i) => mk(name, start + i + 1, optsFor(start + i + 1)),
    );
  };
  return { name, search: impl, getPopular: impl };
};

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

async function silence(fn) {
  const orig = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = orig;
  }
}

const articFetch = (perPage = 10) => async (url) => {
  const page = Number(new URL(String(url)).searchParams.get("page") || 1);
  const start = (page - 1) * perPage;
  return new Response(
    JSON.stringify({
      data: Array.from({ length: perPage }, (_, i) => ({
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

async function withFetch(fetchImpl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

// --- (2)(5) cursor limits ---------------------------------------------

test("config advertises the backend cursor limit (single source)", async () => {
  const { ctx } = recordingCtx();
  const response = await app.request("/v1/config", {}, {}, ctx);
  const body = await response.json();
  assert.equal(MAX_CURSOR_LENGTH, 8192);
  assert.equal(body.data.limits.maxCursorLength, MAX_CURSOR_LENGTH);
  assert.ok(body.data.limits.cursorStateTtlSeconds > 0);
});

test("oversized cursor: distinct CURSOR_TOO_LARGE everywhere", async () => {
  const oversized = `v1.${"a".repeat(MAX_CURSOR_LENGTH)}.abc`;
  assert.ok(oversized.length > MAX_CURSOR_LENGTH);
  // Validation layer.
  const parsed = parseCursor((k) => (k === "cursor" ? oversized : undefined));
  assert.equal(parsed.code, "CURSOR_TOO_LARGE");
  const malformed = parseCursor((k) => (k === "cursor" ? "junk" : undefined));
  assert.equal(malformed.code, "INVALID_CURSOR");
  // Decode layer.
  assert.throws(
    () => decodeCursor(oversized),
    (error) => error.code === "CURSOR_TOO_LARGE",
  );
  // Routes: feed, search, photographer.
  const { ctx } = recordingCtx();
  for (const path of [
    `/v1/discover?provider=artic&cursor=${oversized}`,
    `/v1/search?q=mountain&provider=artic&cursor=${oversized}`,
    `/v1/photographers/artic/40610/wallpapers?cursor=${oversized}`,
  ]) {
    const response = await app.request(path, {}, {}, ctx);
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).error.code, "CURSOR_TOO_LARGE", path);
  }
});

// Huge deferred state: 8 providers, known-dark matched items
// with long ids, pageSize 40 â€” deferred queue alone far
// exceeds the 8KB inline limit.
function hugeStateAdapters() {
  return ["a", "b", "c", "d", "e", "f", "g", "h"].map((name) =>
    paging(name, 500, (n) => ({
      color: "#101010",
      id: `${name}_${"x".repeat(180)}_${n}`,
    })),
  );
}

test("minting never exceeds limit: server-side token fallback resumes", async () => {
  const kv = fakeKv();
  const adapters = hugeStateAdapters();
  const first = await aggregateFromProviders({
    env: kv.env, mode: "popular", provider: "all", pageSize: 40,
    tone: "amoled", adaptersOverride: adapters,
  });
  assert.equal(first.items.length, 40);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor.length <= MAX_CURSOR_LENGTH);
  assert.ok(first.nextCursor.length < 200, "token cursor is short");
  assert.ok(parseTokenCursor(first.nextCursor), "token cursor shape");
  const statePut = kv.puts.find((put) => put.key.startsWith("v1:cursor:"));
  assert.ok(statePut, "continuation state stored server-side");
  assert.equal(statePut.ttlSeconds, 3600);

  const second = await aggregateFromProviders({
    env: kv.env, mode: "popular", provider: "all", pageSize: 40,
    tone: "amoled", cursor: first.nextCursor, adaptersOverride: adapters,
  });
  assert.equal(second.page, 2);
  assert.equal(second.items.length, 40);
  assert.equal(
    new Set([...ids(first), ...ids(second)]).size,
    80,
    "token-resumed page disjoint, deferred items preserved",
  );

  // Foreign fingerprint is rejected before lookup.
  await assert.rejects(
    () => aggregateFromProviders({
      env: kv.env, mode: "popular", provider: "all", pageSize: 20,
      tone: "amoled", cursor: first.nextCursor, adaptersOverride: adapters,
    }),
    (error) => error.code === "INVALID_CURSOR",
  );
  // Expired/missing server-side state: distinct code.
  await assert.rejects(
    () => aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", pageSize: 40,
      tone: "amoled", cursor: first.nextCursor, adaptersOverride: adapters,
    }),
    (error) => error.code === "CURSOR_EXPIRED",
  );
});

test("minting without KV: explicit cursor-too-large stop, no over-limit cursor", async () => {
  const first = await silence(() => aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 40,
    tone: "amoled", adaptersOverride: hugeStateAdapters(),
  }));
  assert.equal(first.items.length, 40);
  assert.equal(first.stopReason, "cursor-too-large");
  assert.equal(first.hasMore, false);
  assert.equal(first.nextCursor, null);
  assert.equal(first.partial, true);
});

// --- (4) empty budget/deadline advance ---------------------------------

test("empty deadline page (complete failure) does not advance; retry recovers", async () => {
  let hang = true;
  const adapter = {
    name: "hangonce",
    getPopular: async ({ page, pageSize, signal }) => {
      if (hang) {
        hang = false;
        await new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
          setTimeout(resolve, 30000).unref?.();
        });
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      const start = (page - 1) * pageSize;
      return Array.from({ length: pageSize }, (_, i) => mk("hangonce", start + i + 1));
    },
    search: async () => [],
  };
  const first = await silence(() => aggregateFromProviders({
    env: {}, mode: "popular", provider: "hangonce", pageSize: 20,
    deadlineMs: 150, adaptersOverride: [adapter],
  }));
  assert.deepEqual(first.items, []);
  // WS36 supersedes the old empty-deadline advance: every
  // provider failed outright, so this is provider-failure â€”
  // not progress, not partial, no cursor, no segment advance.
  assert.equal(first.stopReason, "provider-failure");
  assert.equal(first.partial, false);
  assert.equal(first.allProvidersFailed, true);
  assert.equal(first.hasMore, false);
  assert.equal(first.nextCursor, null);
  assert.equal(first.page, 1);

  // Retry the same request (same page, no cursor) recovers.
  const second = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "hangonce", pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.equal(second.page, 1, "retry serves the same segment");
  assert.equal(second.items.length, 20);
  assert.deepEqual(ids(second), Array.from({ length: 20 }, (_, i) => `hangonce_${i + 1}`));
});

test("empty budget page advances via cursor to unexamined candidates", async () => {
  clearIsolateColorCache();
  // Upstream caps pages at 10; every colour needs extraction.
  const adapter = {
    name: "budgetempty",
    getPopular: async ({ page }) => {
      const start = (page - 1) * 10;
      return Array.from({ length: 10 }, (_, i) => mk("budgetempty", start + i + 1));
    },
    search: async () => [],
  };
  let colour = "#f5f5f2"; // light: amoled rejects everything
  const populateColor = async (item) => {
    item.metadata.dominantColor = colour;
    return colour;
  };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 20, tone: "amoled",
    adaptersOverride: [adapter], populateColor,
  });
  assert.deepEqual(first.items, []);
  assert.equal(first.stopReason, "budget");
  assert.equal(first.partial, true);
  assert.equal(first.hasMore, true, "empty budget page must not stick append");
  assert.equal(typeof first.nextCursor, "string");

  colour = "#101010"; // pending candidates now classify dark
  const second = await aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 20, tone: "amoled",
    cursor: first.nextCursor, adaptersOverride: [adapter], populateColor,
  });
  assert.equal(second.page, 2, "segment advanced");
  assert.ok(second.items.length > 0, "unexamined candidates resumed");
});

// --- (3) photographer cursor -------------------------------------------

test("photographer route: cursor continues, fingerprint and cache honoured", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  await silence(() => withFetch(articFetch(), async () => {
    const firstRes = await app.request(
      "/v1/photographers/artic/40610/wallpapers?pageSize=6", {}, kv.env, ctx,
    );
    const first = await firstRes.json();
    await flush();
    assert.equal(firstRes.status, 200);
    assert.equal(first.meta.page, 1);
    assert.equal(first.data.items.length, 6);
    assert.equal(typeof first.meta.nextCursor, "string");
    assert.equal(first.data.nextCursor, first.meta.nextCursor);

    // Repeat without cursor: cached page, same cursor.
    const cachedRes = await app.request(
      "/v1/photographers/artic/40610/wallpapers?pageSize=6", {}, kv.env, ctx,
    );
    const cached = await cachedRes.json();
    assert.equal(cached.meta.cached, true);
    assert.equal(cached.meta.nextCursor, first.meta.nextCursor);
    assert.deepEqual(
      cached.data.items.map((i) => i.id),
      first.data.items.map((i) => i.id),
    );

    // Cursor request bypasses cache and serves segment 2.
    const secondRes = await app.request(
      `/v1/photographers/artic/40610/wallpapers?pageSize=6&cursor=${encodeURIComponent(first.meta.nextCursor)}`,
      {}, kv.env, ctx,
    );
    const second = await secondRes.json();
    await flush();
    assert.equal(secondRes.status, 200);
    assert.equal(second.meta.cached, false);
    assert.equal(second.meta.page, 2);
    assert.equal(second.data.page, 2);
    const union = [...first.data.items, ...second.data.items].map((i) => i.id);
    assert.equal(new Set(union).size, union.length, "no repeats");
    assert.equal(second.data.photographer.id, "40610");

    // Fingerprint: another photographer or pageSize is a 400.
    for (const path of [
      `/v1/photographers/artic/99999/wallpapers?pageSize=6&cursor=${encodeURIComponent(first.meta.nextCursor)}`,
      `/v1/photographers/artic/40610/wallpapers?pageSize=20&cursor=${encodeURIComponent(first.meta.nextCursor)}`,
    ]) {
      const res = await app.request(path, {}, kv.env, ctx);
      assert.equal(res.status, 400, path);
      assert.equal((await res.json()).error.code, "INVALID_CURSOR", path);
    }
  }));
});

// --- (6) cache partial semantics ----------------------------------------

test("cache partial: short TTL, warnings preserved, not served complete", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  await silence(() => withFetch(
    async (url) => {
      const page = Number(new URL(String(url)).searchParams.get("page") || 1);
      if (page > 1) {
        return new Response(JSON.stringify({ error: "down" }), { status: 500 });
      }
      return articFetch()(url);
    },
    async () => {
      const firstRes = await app.request(
        "/v1/discover?provider=artic&pageSize=20", {}, kv.env, ctx,
      );
      const first = await firstRes.json();
      await flush();
      assert.equal(first.meta.partial, true);
      assert.ok(first.meta.providerWarnings.length > 0);
      assert.match(firstRes.headers.get("cache-control"), /max-age=15/);
      const feedPut = kv.puts.find((put) => put.key.includes(":discover:"));
      assert.equal(feedPut.ttlSeconds, 120, "partial cached only briefly");
      const stored = JSON.parse(kv.store.get(feedPut.key));
      assert.equal(stored.partial, true);
      assert.deepEqual(stored.providerWarnings, first.meta.providerWarnings);
      assert.equal(stored.nextCursor, first.meta.nextCursor);

      // Cached repeat: still partial with warnings + cursor.
      const secondRes = await app.request(
        "/v1/discover?provider=artic&pageSize=20", {}, kv.env, ctx,
      );
      const second = await secondRes.json();
      assert.equal(second.meta.cached, true);
      assert.equal(second.meta.partial, true);
      assert.deepEqual(second.meta.providerWarnings, first.meta.providerWarnings);
      assert.equal(second.meta.nextCursor, first.meta.nextCursor);
      assert.equal(second.meta.stopReason, first.meta.stopReason);
    },
  ));
});

test("cache: degraded result never downgrades a complete cached page", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v10:discover:artic:all:p1:s20";
  const complete = {
    items: [{ id: "artic_complete" }],
    hasMore: true,
    nextCursor: "v1.complete.abc",
    stopReason: "depth-limit",
    page: 1,
    pageSize: 20,
    providersAttempted: ["artic"],
    providersFailed: [],
    allProvidersFailed: false,
  };
  await silence(() => withFetch(
    async (url) => {
      // Simulate a concurrent complete miss landing while this
      // degraded request is still aggregating.
      kv.store.set(key, JSON.stringify(complete));
      const page = Number(new URL(String(url)).searchParams.get("page") || 1);
      if (page > 1) {
        return new Response(JSON.stringify({ error: "down" }), { status: 500 });
      }
      return articFetch()(url);
    },
    async () => {
      const res = await app.request(
        "/v1/discover?provider=artic&pageSize=20", {}, kv.env, ctx,
      );
      const body = await res.json();
      await flush();
      assert.equal(body.meta.partial, true, "this request was degraded");
      assert.deepEqual(
        JSON.parse(kv.store.get(key)),
        complete,
        "complete cached page not downgraded by the partial result",
      );
    },
  ));
});

test("cache: complete result upgrades a cached partial entry", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  const key = "v10:discover:artic:all:p1:s6";
  const partialEntry = {
    items: [{ id: "artic_partial" }],
    hasMore: true,
    partial: true,
    providerWarnings: [{ provider: "artic", message: "Provider request failed" }],
    providersAttempted: ["artic"],
    providersFailed: [],
    allProvidersFailed: false,
  };
  await silence(() => withFetch(
    async (url) => {
      kv.store.set(key, JSON.stringify(partialEntry));
      return articFetch()(url);
    },
    async () => {
      const res = await app.request(
        "/v1/discover?provider=artic&pageSize=6", {}, kv.env, ctx,
      );
      const body = await res.json();
      await flush();
      assert.equal(body.meta.partial, undefined);
      assert.equal(body.data.length, 6);
      const stored = JSON.parse(kv.store.get(key));
      assert.equal(stored.partial, false, "partial upgraded to complete (exact flag stored)");
      assert.equal(stored.items.length, 6);
      const feedPut = kv.puts.find((put) => put.key === key);
      assert.equal(feedPut.ttlSeconds, 4500, "complete page kept fresh 900s + SWR stale 3600s");
    },
  ));
});
