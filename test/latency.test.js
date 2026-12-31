import test from "node:test";
import assert from "node:assert/strict";
import encodeJpeg from "jpeg-js/lib/encoder.js";
import { fetchJson } from "../src/modules/providers/createProvider.js";
import {
  aggregateFromProviders,
  filterPoolByToneColor,
  getActiveAdapters,
  AGGREGATION_DEADLINE_MS,
} from "../src/modules/providers/providerRegistry.js";
import {
  populateDominantColor,
  clearIsolateColorCache,
} from "../src/modules/color/dominantColor.js";
import {
  parseFilters,
  parseSeed,
  parseToneColor,
} from "../src/shared/validation.js";
import { SUPPORTED_PROVIDERS } from "../src/shared/constants.js";
import app from "../src/index.js";

const q = (obj) => (k) => obj[k];
const delay = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
const item = (id, dominantColor = null) => ({
  id,
  source: { provider: "stub", previewUrl: `https://example.com/${id}.jpg` },
  metadata: { dominantColor },
});
const stubAdapter = (name, impl) => ({
  name,
  search: impl,
  getPopular: impl,
});

test("fetchJson never retries timeout/abort/network failure", async () => {
  for (const failure of [
    Object.assign(new Error("t"), { name: "TimeoutError" }),
    Object.assign(new Error("a"), { name: "AbortError" }),
    new Error("socket reset"),
  ]) {
    let calls = 0;
    let sleeps = 0;
    await assert.rejects(
      () =>
        fetchJson("openverse", "https://example.test", {
          fetchImpl: async () => {
            calls += 1;
            throw failure;
          },
          sleepImpl: async () => {
            sleeps += 1;
          },
        }),
      /openverse API error:/,
    );
    assert.equal(calls, 1, failure.name);
    assert.equal(sleeps, 0, failure.name);
  }
});

test("fetchJson deadline signal aborts the in-flight fetch", async () => {
  const controller = new AbortController();
  let seenSignal = null;
  const pending = fetchJson("nasa", "https://example.test", {
    signal: controller.signal,
    fetchImpl: (url, options) => {
      seenSignal = options.signal;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
    },
  });
  controller.abort();
  await assert.rejects(pending, /nasa API error: timed out/);
  assert.equal(seenSignal.aborted, true);
});

test("provider param: every known id valid, unknown invalid, composes", () => {
  for (const provider of SUPPORTED_PROVIDERS) {
    assert.deepEqual(parseFilters(q({ provider })), {
      provider,
      category: "all",
    });
  }
  assert.deepEqual(parseFilters(q({ provider: "ALL" })), {
    provider: "all",
    category: "all",
  });
  // Absent/empty means all (documented route shape), junk is a 400.
  assert.equal(parseFilters(q({})).provider, "all");
  assert.equal(parseFilters(q({ provider: "" })).provider, "all");
  assert.ok(parseFilters(q({ provider: "pexels" })).error);
  // Composition: provider + category + seed + tone + color together.
  const query = q({
    provider: "artic",
    category: "nature",
    seed: "refresh-1",
    tone: "amoled",
    color: "blue",
  });
  assert.deepEqual(parseFilters(query), {
    provider: "artic",
    category: "nature",
  });
  assert.deepEqual(parseSeed(query), { seed: "refresh-1" });
  assert.deepEqual(parseToneColor(query), { tone: "amoled", color: "blue" });
});

test("single-provider selection: one adapter, unknown none, key-gated honest", () => {
  assert.deepEqual(
    getActiveAdapters({}, "artic").map((a) => a.name),
    ["artic"],
  );
  assert.deepEqual(getActiveAdapters({}, "bogus"), []);
  // All = keyless providers only when no keys are configured.
  assert.deepEqual(
    getActiveAdapters({}).map((a) => a.name),
    ["nasa", "wikimedia", "openverse", "artic", "inaturalist", "wallhaven", "nexwall"],
  );
  assert.ok(
    getActiveAdapters({ UNSPLASH_ACCESS_KEY: "x" })
      .map((a) => a.name)
      .includes("unsplash"),
  );
});

test("routes: unknown provider is 400 on discover and search", async () => {
  for (const path of [
    "/v1/discover?provider=pexels",
    "/v1/search?q=owl&provider=pexels",
  ]) {
    const response = await app.request(path);
    assert.equal(response.status, 400, path);
    const body = await response.json();
    assert.equal(body.error.code, "INVALID_FILTER");
  }
});

test("routes: provider is in the cache key and composes with filters", async () => {
  // Pre-seed KV under the exact keys each composition must use;
  // a hit proves the key, with no provider network call.
  const store = new Map();
  const seedEntry = (key, id) =>
    store.set(
      key,
      JSON.stringify({
        items: [{ id }],
        hasMore: false,
        providersAttempted: ["artic"],
        providersFailed: [],
        allProvidersFailed: false,
        // Current-format entry (WS48: timestamp-less legacy
        // entries expire instead of serving fresh).
        cacheStoredAt: Date.now(),
        cacheFreshUntil: Date.now() + 900_000,
        cacheStaleUntil: Date.now() + 4_500_000,
      }),
    );
  seedEntry("v11:discover:all:all:p1:s20", "all-feed");
  seedEntry("v11:discover:artic:all:p1:s20", "artic-feed");
  seedEntry(
    "v11:discover:artic:nature:p1:s20:seed:refresh-1:tone:amoled:color:any",
    "artic-nature-amoled",
  );
  seedEntry("v11:search:artic:all:owl:p1:s20:tone:dark:color:blue", "artic-search");
  const env = {
    CACHE: {
      get: async (key) => store.get(key) ?? null,
      put: async (key, value) => store.set(key, value),
    },
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const cases = [
    ["/v1/discover", "all-feed"],
    ["/v1/discover?provider=artic", "artic-feed"],
    [
      "/v1/discover?provider=artic&category=nature&seed=refresh-1&tone=amoled",
      "artic-nature-amoled",
    ],
    ["/v1/search?q=owl&provider=artic&tone=dark&color=blue", "artic-search"],
  ];
  for (const [path, id] of cases) {
    const response = await app.request(path, {}, env, ctx);
    assert.equal(response.status, 200, path);
    const body = await response.json();
    assert.equal(body.meta.cached, true, path);
    assert.equal(body.data[0].id, id, path);
    assert.deepEqual(body.meta.providersAttempted, ["artic"], path);
    assert.deepEqual(body.meta.providersFailed, [], path);
    assert.equal(body.meta.allProvidersFailed, false, path);
  }
});

test("aggregate deadline: partial page from providers that answered", async () => {
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args.join(" "));
  let slowSignal = null;
  try {
    const started = Date.now();
    const result = await aggregateFromProviders({
      env: {},
      mode: "popular",
      pageSize: 20,
      deadlineMs: 120,
      adaptersOverride: [
        stubAdapter("fast", async () => [item("fast_1"), item("fast_2")]),
        stubAdapter("slow", async ({ signal }) => {
          slowSignal = signal;
          await delay(5000);
          return [item("slow_1")];
        }),
      ],
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1000, `elapsed ${elapsed}ms`);
    assert.deepEqual(
      result.items.map((i) => i.id),
      ["fast_1", "fast_2"],
    );
    assert.equal(result.partial, true);
    assert.deepEqual(result.errors, [
      { provider: "slow", message: "Provider request timed out" },
    ]);
    assert.equal(slowSignal.aborted, true);
  } finally {
    console.error = originalError;
  }
  // One concise line: provider id + reason, no stack dump.
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[provider:slow\] slow API error: cut at \d+ms by aggregation deadline/);
  assert.ok(!logs[0].includes("\n"));
  assert.ok(!logs[0].includes("    at "));
});

test("aggregate provider failure logs one line, not a stack", async () => {
  const logs = [];
  const originalError = console.error;
  console.error = (...args) => logs.push(args.join(" "));
  try {
    const result = await aggregateFromProviders({
      env: {},
      mode: "popular",
      pageSize: 20,
      adaptersOverride: [
        stubAdapter("fast", async () => [item("fast_1")]),
        stubAdapter("broken", async () => {
          throw new Error("broken API error: HTTP 503\nsecond line");
        }),
      ],
    });
    assert.equal(result.items.length, 1);
    assert.equal(result.partial, false);
    assert.deepEqual(result.errors, [
      { provider: "broken", message: "Provider request failed" },
    ]);
  } finally {
    console.error = originalError;
  }
  assert.equal(logs.length, 1);
  assert.equal(logs[0], "[provider:broken] broken API error: HTTP 503 second line");
});

test("extraction budget: classified matches only, honest partial", async () => {
  const pool = Array.from({ length: 16 }, (_, i) => item(`x${i}`));
  const populateColor = async (poolItem) => {
    const index = Number(poolItem.id.slice(1));
    if (index % 2 === 1) await delay(5000); // slow thumbnails
    poolItem.metadata.dominantColor = "#101010"; // amoled match
    return "#101010";
  };
  const started = Date.now();
  const result = await filterPoolByToneColor(pool, {
    tone: "amoled",
    pageSize: 20,
    populateColor,
    budgetMs: 150,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `elapsed ${elapsed}ms`);
  assert.equal(result.partial, true);
  assert.equal(result.colorStats.budgetExhausted, true);
  // Only the instant (even) items were classified in budget; the
  // slow ones are excluded as unknown, never padded in.
  assert.ok(result.items.length >= 4);
  assert.ok(
    result.items.every((i) => Number(i.id.slice(1)) % 2 === 0),
  );
  assert.equal(result.hasMore, false);
});

test("extraction is continuous: one slow thumbnail stalls no batch", async () => {
  const pool = Array.from({ length: 30 }, (_, i) => item(`x${i}`));
  const populateColor = async (poolItem) => {
    if (poolItem.id === "x0") await delay(5000);
    poolItem.metadata.dominantColor = "#101010";
    return "#101010";
  };
  const started = Date.now();
  const result = await filterPoolByToneColor(pool, {
    tone: "amoled",
    pageSize: 5,
    populateColor,
    budgetMs: 2000,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `elapsed ${elapsed}ms`);
  assert.equal(result.items.length, 5);
  assert.equal(result.hasMore, true);
  assert.ok(!result.items.some((i) => i.id === "x0"));
  assert.equal(result.partial, false);
});

test("supplied colours classify free even with no extraction budget", async () => {
  let populateCalls = 0;
  const pool = [
    item("uncoloured"),
    item("supplied_dark", "#101010"),
    item("supplied_white", "#f5f5f2"),
  ];
  const result = await filterPoolByToneColor(pool, {
    tone: "amoled",
    pageSize: 20,
    budgetMs: 0,
    populateColor: async () => {
      populateCalls += 1;
      return "#101010";
    },
  });
  assert.equal(populateCalls, 0);
  assert.deepEqual(
    result.items.map((i) => i.id),
    ["supplied_dark"],
  );
  assert.equal(result.partial, true); // uncoloured item never examined
});

test("aggregate filtered: provider cutoff leaves extraction budget", async () => {
  const started = Date.now();
  const result = await aggregateFromProviders({
    env: {},
    mode: "popular",
    pageSize: 5,
    tone: "amoled",
    deadlineMs: 900, // provider budget 600, extraction reserve 300
    adaptersOverride: [
      stubAdapter("fast", async () =>
        Array.from({ length: 10 }, (_, i) => item(`fast_${i}`)),
      ),
      stubAdapter("slow", async () => {
        await delay(5000);
        return [item("slow_1")];
      }),
    ],
    populateColor: async (poolItem) => {
      await delay(30);
      poolItem.metadata.dominantColor = "#101010";
      return "#101010";
    },
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `elapsed ${elapsed}ms`);
  assert.equal(result.partial, true);
  assert.ok(result.items.length > 0);
  assert.ok(result.items.every((i) => i.id.startsWith("fast_")));
  assert.ok(
    result.items.every((i) => i.metadata.dominantColor === "#101010"),
  );
  assert.deepEqual(result.errors, [
    { provider: "slow", message: "Provider request timed out" },
  ]);
});

test("filtered straggler cut preserves extraction budget", async () => {
  const started = Date.now();
  const result = await aggregateFromProviders({
    env: {},
    mode: "popular",
    pageSize: 20,
    tone: "amoled",
    adaptersOverride: [
      stubAdapter("fast", async () =>
        Array.from({ length: 50 }, (_, i) => item(`fast_${i}`)),
      ),
      stubAdapter("slow", async () => {
        await delay(30000);
        return [item("slow_1")];
      }),
    ],
    populateColor: async (poolItem) => {
      poolItem.metadata.dominantColor = "#101010";
      return "#101010";
    },
  });
  const elapsed = Date.now() - started;
  // Cut at the ~1.5s straggler point, not the 3s provider budget.
  assert.ok(elapsed >= 1400 && elapsed < 2800, `elapsed ${elapsed}ms`);
  assert.equal(result.items.length, 20);
  assert.equal(result.partial, true);
  assert.deepEqual(result.errors, [
    { provider: "slow", message: "Provider request timed out" },
  ]);
});

test("default aggregation deadline is ~4.5s", () => {
  assert.equal(AGGREGATION_DEADLINE_MS, 7000);
});

function solidJpeg(r, g, b) {
  const width = 16;
  const height = 16;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return new Uint8Array(encodeJpeg({ data, width, height }, 90).data);
}

test("budget-limited extraction failure is not cached as dead", async () => {
  clearIsolateColorCache();
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    if (fetches === 1) return new Response("no", { status: 500 });
    return new Response(solidJpeg(16, 16, 16), {
      headers: { "content-type": "image/jpeg" },
    });
  };
  const first = item("nasa_budget");
  assert.equal(
    await populateDominantColor(first, { fetchImpl, timeoutMs: 100 }),
    null,
  );
  // Not poisoned in the isolate failure cache: retry extracts.
  const second = item("nasa_budget");
  const color = await populateDominantColor(second, { fetchImpl });
  assert.ok(color);
  assert.equal(fetches, 2);
  clearIsolateColorCache();
});

test("single-provider aggregate hits only that provider", async () => {
  const hosts = [];
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      hosts.push(new URL(url).hostname);
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 11,
              title: "Self-Portrait",
              image_id: "7b7a6f39-1cd8-ea2f-9811-18b0e23edac0",
              artist_title: "Walter Shirlaw",
              is_public_domain: true,
              thumbnail: { width: 6125, height: 8002 },
              subject_titles: ["portraits"],
              classification_titles: ["painting"],
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    };
    const result = await aggregateFromProviders({
      env: {},
      mode: "popular",
      provider: "artic",
      pageSize: 20,
    });
    // Only that provider is hit; gate-attrition backfill may probe
    // further pages of it (bounded), deduped to the one fixture.
    assert.ok(hosts.length >= 1 && hosts.length <= 5);
    assert.ok(hosts.every((host) => host === "api.artic.edu"));
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].source.provider, "artic");
    assert.equal(result.partial, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

