import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";
import {
  INLINE_CURSOR_MAX_LENGTH,
  MAX_CURSOR_LENGTH,
  cursorFingerprint,
  encodeCursor,
  encodeTokenCursor,
  parseTokenCursor,
} from "../src/modules/providers/cursor.js";

// WS33Ã¢â‚¬â€œWS38 backend parts + Arena notes:
//  WS33 inline cursor max 8KB; WS34 KV store above that with
//  seen hashes preserved (never shed); WS35 expired KV cursor
//  is an explicit recoverable restart signal; WS36 complete
//  provider failure is not progress/partial success; WS37
//  cache partial semantics identical fresh vs cached; WS38
//  KV read failure is an explicit 503, not silent
//  empty/restart.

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
  const origWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.error = orig;
    console.warn = origWarn;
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

// --- WS33/WS34: 8KB inline, KV above, seen preserved ---------------

test("config advertises the 8KB inline cursor limit", async () => {
  const { ctx } = recordingCtx();
  const response = await app.request("/v1/config", {}, {}, ctx);
  const body = await response.json();
  assert.equal(MAX_CURSOR_LENGTH, 8192);
  assert.equal(INLINE_CURSOR_MAX_LENGTH, 8192);
  assert.equal(body.data.limits.maxCursorLength, 8192);
  assert.equal(body.data.limits.inlineCursorMaxLength, 8192);
});

// One provider, long ids, known-dark: full continuation state
// encodes to ~8.3KB â€” just past the inline limit â€” while
// shedding the 80 seen hashes would squeeze it to ~7.3KB.
// WS34: seen must not be shed; the whole state goes to KV.
function justOverInlineAdapters() {
  return [
    paging("a", 500, (n) => ({
      color: "#101010",
      id: `a_${"x".repeat(160)}_${n}`,
    })),
  ];
}

test("state past 8KB inline goes to KV whole, seen hashes preserved", async () => {
  const kv = fakeKv();
  const adapters = justOverInlineAdapters();
  const first = await aggregateFromProviders({
    env: kv.env, mode: "popular", provider: "all", pageSize: 40,
    tone: "amoled", adaptersOverride: adapters,
  });
  assert.equal(first.items.length, 40);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor.length < 200, "short token cursor, not inline");
  assert.ok(parseTokenCursor(first.nextCursor), "token cursor shape");

  const statePut = kv.puts.find((put) => put.key.startsWith("v1:cursor:"));
  assert.ok(statePut, "continuation state stored in KV");
  const stored = JSON.parse(kv.store.get(statePut.key));
  assert.ok(
    encodeCursor(stored).length > MAX_CURSOR_LENGTH,
    "full state really exceeds the inline limit",
  );
  assert.ok(
    encodeCursor({ ...stored, seen: [] }).length <= MAX_CURSOR_LENGTH,
    "shedding seen would have fit inline â€” proving it was not shed",
  );
  assert.equal(stored.seen.length, 80, "all seen hashes preserved (40 items x id+url)");

  const second = await aggregateFromProviders({
    env: kv.env, mode: "popular", provider: "all", pageSize: 40,
    tone: "amoled", cursor: first.nextCursor, adaptersOverride: adapters,
  });
  assert.equal(second.page, 2);
  assert.equal(
    new Set([...ids(first), ...ids(second)]).size,
    80,
    "token-resumed page disjoint",
  );
});

test("state past 8KB without KV: explicit cursor-too-large, no shed inline cursor", async () => {
  const first = await silence(() => aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 40,
    tone: "amoled", adaptersOverride: justOverInlineAdapters(),
  }));
  assert.equal(first.items.length, 40);
  assert.equal(first.stopReason, "cursor-too-large");
  assert.equal(first.hasMore, false);
  assert.equal(first.nextCursor, null);
  assert.equal(first.partial, true);
});

test("KV write failure minting a token cursor: 503 retry, not terminal truncation", async () => {
  const failingWriteEnv = {
    CACHE: {
      get: async () => null,
      put: async () => { throw new Error("KV write unavailable"); },
    },
  };
  await assert.rejects(
    () => silence(() => aggregateFromProviders({
      env: failingWriteEnv, mode: "popular", provider: "all", pageSize: 40,
      tone: "amoled", adaptersOverride: justOverInlineAdapters(),
    })),
    (error) =>
      error.code === "CURSOR_STORE_UNAVAILABLE" &&
      error.status === 503 &&
      error.retryable === true &&
      error.restart === false,
  );
});

test("small state stays inline and writes no cursor state to KV", async () => {
  const kv = fakeKv();
  const first = await aggregateFromProviders({
    env: kv.env, mode: "popular", provider: "all", pageSize: 20,
    adaptersOverride: [paging("a", 100)],
  });
  assert.equal(first.items.length, 20);
  assert.ok(first.nextCursor.length <= MAX_CURSOR_LENGTH);
  assert.equal(parseTokenCursor(first.nextCursor), null, "self-contained inline cursor");
  assert.equal(
    kv.puts.some((put) => put.key.startsWith("v1:cursor:")),
    false,
    "no KV cursor state for inline cursors",
  );
});

// --- WS35/WS38: expiry restart signal vs KV read failure 503 --------

function tokenCursorForDiscover() {
  const fingerprint = cursorFingerprint({
    mode: "popular", provider: "artic", pageSize: 20,
  });
  return encodeTokenCursor({
    token: "0123456789abcdef0123456789abcdef",
    fingerprint,
    seg: 2,
  });
}

test("expired KV cursor: explicit recoverable restart signal, not silent", async () => {
  const kv = fakeKv(); // empty store: token state expired/missing
  const { ctx } = recordingCtx();
  const cursor = tokenCursorForDiscover();
  const response = await app.request(
    `/v1/discover?provider=artic&cursor=${encodeURIComponent(cursor)}`,
    {}, kv.env, ctx,
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "CURSOR_EXPIRED");
  assert.deepEqual(body.error.details, {
    recoverable: true,
    restart: true,
    retryable: false,
    action: "restart-feed",
  });

  // Aggregate layer carries the same signal on the error.
  await assert.rejects(
    () => aggregateFromProviders({
      env: kv.env, mode: "popular", provider: "artic", pageSize: 20,
      cursor, adaptersOverride: [paging("artic", 10)],
    }),
    (error) =>
      error.code === "CURSOR_EXPIRED" &&
      error.recoverable === true &&
      error.restart === true &&
      error.action === "restart-feed",
  );
});

test("KV read failure resolving a cursor: 503 retry, never expiry/empty/restart", async () => {
  const failingKvEnv = {
    CACHE: {
      get: async () => {
        throw new Error("KV unavailable");
      },
      put: async () => {},
    },
  };
  const { ctx } = recordingCtx();
  const cursor = tokenCursorForDiscover();
  const response = await silence(() => app.request(
    `/v1/discover?provider=artic&cursor=${encodeURIComponent(cursor)}`,
    {}, failingKvEnv, ctx,
  ));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "5");
  const body = await response.json();
  assert.equal(body.ok, false, "not a silent empty 200 page");
  assert.equal(body.error.code, "CURSOR_STORE_UNAVAILABLE");
  assert.deepEqual(body.error.details, {
    recoverable: true,
    restart: false,
    retryable: true,
    action: "retry",
  });

  await assert.rejects(
    () => silence(() => aggregateFromProviders({
      env: failingKvEnv, mode: "popular", provider: "artic", pageSize: 20,
      cursor, adaptersOverride: [paging("artic", 10)],
    })),
    (error) =>
      error.code === "CURSOR_STORE_UNAVAILABLE" &&
      error.status === 503 &&
      error.restart === false &&
      error.retryable === true,
  );
});

test("corrupt KV cursor state is a recoverable restart, not a 503", async () => {
  const kv = fakeKv();
  const cursor = tokenCursorForDiscover();
  const { token } = parseTokenCursor(cursor);
  kv.store.set(`v1:cursor:${token}`, "{not json");
  const { ctx } = recordingCtx();
  const response = await app.request(
    `/v1/discover?provider=artic&cursor=${encodeURIComponent(cursor)}`,
    {}, kv.env, ctx,
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, "CURSOR_EXPIRED");
  assert.equal(body.error.details.action, "restart-feed");
});

// --- WS36: complete provider failure is not progress/partial --------

test("complete provider failure: no partial, no hasMore, no cursor, no advance", async () => {
  const down = (name) => ({
    name,
    search: async () => { throw new Error(`${name} down`); },
    getPopular: async () => { throw new Error(`${name} down`); },
  });
  const result = await silence(() => aggregateFromProviders({
    env: {}, mode: "popular", page: 1, pageSize: 20,
    adaptersOverride: [down("a"), down("b")],
  }));
  assert.deepEqual(result.items, []);
  assert.equal(result.allProvidersFailed, true);
  assert.deepEqual(result.providersFailed, ["a", "b"]);
  assert.equal(result.partial, false, "not a partial success");
  assert.equal(result.hasMore, false, "not progress");
  assert.equal(result.nextCursor, null);
  assert.equal(result.stopReason, "provider-failure");
  assert.equal(result.page, 1, "segment does not advance");
  assert.equal(result.errors.length, 2, "warnings still explicit");
});

test("complete failure on a continuation segment keeps the retry cursor valid", async () => {
  let down = false;
  const adapter = {
    name: "flakyall",
    getPopular: async ({ page, pageSize }) => {
      if (down) throw new Error("down");
      const start = (page - 1) * pageSize;
      return Array.from({ length: pageSize }, (_, i) => mk("flakyall", start + i + 1));
    },
    search: async () => [],
  };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "flakyall", pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.equal(first.items.length, 20);
  down = true;
  const failed = await silence(() => aggregateFromProviders({
    env: {}, mode: "popular", provider: "flakyall", pageSize: 20,
    cursor: first.nextCursor, adaptersOverride: [adapter],
  }));
  assert.equal(failed.stopReason, "provider-failure");
  assert.equal(failed.partial, false);
  assert.equal(failed.hasMore, false);
  assert.equal(failed.nextCursor, null, "no progress cursor minted");
  assert.equal(failed.page, 2, "failed segment is the one to retry");
  // Retrying with the SAME incoming cursor recovers segment 2.
  down = false;
  const retried = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "flakyall", pageSize: 20,
    cursor: first.nextCursor, adaptersOverride: [adapter],
  });
  assert.equal(retried.page, 2);
  assert.equal(retried.items.length, 20);
  assert.equal(new Set([...ids(first), ...ids(retried)]).size, 40);
});

// --- WS37: cache partial semantics consistent fresh vs cached -------

test("cache: complete-failure page identical fresh vs cached, short TTL", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  await silence(() => withFetch(
    async () => new Response(JSON.stringify({ error: "down" }), { status: 500 }),
    async () => {
      const firstRes = await app.request(
        "/v1/discover?provider=artic&pageSize=20", {}, kv.env, ctx,
      );
      const first = await firstRes.json();
      await flush();
      assert.equal(first.meta.cached, false);
      assert.equal(first.meta.partial, undefined, "fresh: not partial");
      assert.equal(first.meta.allProvidersFailed, true);
      assert.equal(first.meta.stopReason, "provider-failure");
      assert.equal(first.meta.hasMore, false);
      assert.equal(first.meta.nextCursor, null);
      assert.ok(first.meta.providerWarnings.length > 0);
      assert.match(firstRes.headers.get("cache-control"), /max-age=15/);
      const feedPut = kv.puts.find((put) => put.key.includes(":discover:"));
      assert.equal(feedPut.ttlSeconds, 120, "failure cached only briefly");
      const stored = JSON.parse(kv.store.get(feedPut.key));
      assert.equal(stored.partial, false, "exact flag stored");
      assert.equal(stored.allProvidersFailed, true);
      assert.equal(stored.stopReason, "provider-failure");

      // Cached repeat must not call providers and must report
      // the identical semantics (not partial, still failed).
      globalThis.fetch = async () => {
        throw new Error("cached failure repeat must not call providers");
      };
      const secondRes = await app.request(
        "/v1/discover?provider=artic&pageSize=20", {}, kv.env, ctx,
      );
      const second = await secondRes.json();
      assert.equal(second.meta.cached, true);
      assert.equal(second.meta.partial, undefined, "cached: still not partial");
      assert.equal(second.meta.allProvidersFailed, true);
      assert.equal(second.meta.stopReason, "provider-failure");
      assert.equal(second.meta.hasMore, false);
      assert.deepEqual(second.meta.providerWarnings, first.meta.providerWarnings);
      assert.match(secondRes.headers.get("cache-control"), /max-age=15/);
    },
  ));
});

test("cache: short depth-limit page stays non-partial fresh and cached", async () => {
  const kv = fakeKv();
  const { ctx, flush } = recordingCtx();
  await silence(() => withFetch(articFetch(), async () => {
    // Relevance rejects every Artic title: probing stops at the
    // depth bound with an empty, non-partial page.
    const path = "/v1/search?q=mountain&provider=artic&pageSize=20";
    const firstRes = await app.request(path, {}, kv.env, ctx);
    const first = await firstRes.json();
    await flush();
    assert.deepEqual(first.data, []);
    assert.equal(first.meta.stopReason, "depth-limit");
    assert.equal(first.meta.partial, undefined, "fresh: not partial");
    const feedPut = kv.puts.find((put) => put.key.includes(":search:"));
    assert.equal(feedPut.ttlSeconds, 120, "short page cached briefly (TTL only)");
    assert.equal(JSON.parse(kv.store.get(feedPut.key)).partial, false);

    globalThis.fetch = async () => {
      throw new Error("cached repeat must not call providers");
    };
    const secondRes = await app.request(path, {}, kv.env, ctx);
    const second = await secondRes.json();
    assert.equal(second.meta.cached, true);
    assert.equal(second.meta.partial, undefined, "cached: same non-partial flag");
    assert.equal(second.meta.stopReason, "depth-limit");
  }));
});

test("cache: legacy all-failed entry stored as partial is served non-partial", async () => {
  const kv = fakeKv();
  const { ctx } = recordingCtx();
  kv.store.set(
    "v13:discover:artic:all:p1:s20",
    JSON.stringify({
      items: [],
      hasMore: false,
      partial: true, // pre-WS36 stored shape
      providerWarnings: [{ provider: "artic", message: "Provider request failed" }],
      providersAttempted: ["artic"],
      providersFailed: ["artic"],
      allProvidersFailed: true,
      stopReason: "depth-limit",
      page: 1,
      pageSize: 20,
      // Timestamped so WS48 legacy expiry does not apply;
      // this test is about the pre-WS36 partial flag shape.
      cacheStoredAt: Date.now(),
      cacheFreshUntil: Date.now() + 900_000,
      cacheStaleUntil: Date.now() + 4_500_000,
    }),
  );
  await withFetch(
    async () => { throw new Error("cache hit must not call providers"); },
    async () => {
      const res = await app.request(
        "/v1/discover?provider=artic&pageSize=20", {}, kv.env, ctx,
      );
      const body = await res.json();
      assert.equal(body.meta.cached, true);
      assert.equal(body.meta.partial, undefined);
      assert.equal(body.meta.allProvidersFailed, true);
    },
  );
});

test("page-cache KV read failure serves fresh data, never a silent empty page", async () => {
  const failingKvEnv = {
    CACHE: {
      get: async () => { throw new Error("KV unavailable"); },
      put: async () => {},
    },
  };
  const { ctx, flush } = recordingCtx();
  await silence(() => withFetch(articFetch(), async () => {
    const res = await app.request(
      "/v1/discover?provider=artic&pageSize=6", {}, failingKvEnv, ctx,
    );
    await flush();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.meta.cached, false);
    assert.equal(body.data.length, 6, "fresh provider data, not empty");
  }));
});
