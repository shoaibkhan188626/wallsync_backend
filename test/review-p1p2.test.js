import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import {
  aggregateFromProviders,
  getPhotographerWallpapers,
} from "../src/modules/providers/aggregate.js";
import {
  filterRelevantBuckets,
  queryTokens,
} from "../src/modules/providers/relevance.js";

const ctx = { waitUntil() {} };

const mk = (provider, n, title = `Photo ${n}`) => ({
  id: `${provider}_${n}`,
  source: {
    provider,
    photographer: "Someone",
    previewUrl: `https://e.com/${provider}/${n}.jpg`,
    originalUrl: `https://e.com/${provider}/${n}.jpg`,
  },
  metadata: { title, tags: [], categories: [], dominantColor: null },
});

// Adapter over a stable catalogue of `total` items, honouring
// provider page/pageSize like a real upstream.
const pagingAdapter = (name, total, titleFor = (n) => `Photo ${n}`) => {
  const impl = async ({ page, pageSize }) => {
    const start = (page - 1) * pageSize;
    return Array.from(
      { length: Math.max(0, Math.min(pageSize, total - start)) },
      (_, i) => mk(name, start + i + 1, titleFor(start + i + 1)),
    );
  };
  return { name, search: impl, getPopular: impl };
};

const ids = (result) => result.items.map((item) => item.id);

async function silenceProviderLogs(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

test("pagination continuity: 42 items, pageSize 20, no skip or repeat", async () => {
  const adapter = pagingAdapter("stub", 42);
  const pages = [];
  for (const page of [1, 2, 3]) {
    pages.push(
      await aggregateFromProviders({
        env: {},
        mode: "popular",
        page,
        pageSize: 20,
        adaptersOverride: [adapter],
      }),
    );
  }
  assert.deepEqual(ids(pages[0]), Array.from({ length: 20 }, (_, i) => `stub_${i + 1}`));
  // Item 21 was page 1's hasMore sentinel; it must lead page 2,
  // not be silently skipped (old page 2 was 22-41).
  assert.equal(pages[1].items[0].id, "stub_21");
  assert.deepEqual(ids(pages[1]), Array.from({ length: 20 }, (_, i) => `stub_${i + 21}`));
  assert.deepEqual(ids(pages[2]), ["stub_41", "stub_42"]);
  assert.deepEqual(pages.map((p) => p.hasMore), [true, true, false]);
  const union = pages.flatMap(ids);
  assert.equal(new Set(union).size, 42);
});

test("pagination continuity: multi-provider pages are disjoint with no gaps", async () => {
  const names = ["a", "b", "c", "d", "e", "f", "g"];
  const adapters = names.map((name) => pagingAdapter(name, 30));
  const seen = [];
  for (let page = 1; page <= 11; page += 1) {
    const result = await aggregateFromProviders({
      env: {},
      mode: "popular",
      page,
      pageSize: 20,
      adaptersOverride: adapters,
    });
    seen.push(...ids(result));
    assert.equal(result.hasMore, page < 11, `page ${page} hasMore`);
  }
  assert.equal(seen.length, 210);
  assert.equal(new Set(seen).size, 210, "no repeats across pages");
  for (const name of names) {
    const mine = seen
      .filter((id) => id.startsWith(`${name}_`))
      .map((id) => Number(id.split("_")[1]));
    assert.deepEqual(
      mine,
      Array.from({ length: 30 }, (_, i) => i + 1),
      `${name} sequence has no gaps`,
    );
  }
});

test("pagination continuity: seeded pages stay disjoint and gap-free", async () => {
  const adapters = [pagingAdapter("a", 500), pagingAdapter("b", 500)];
  const seen = [];
  for (let page = 1; page <= 3; page += 1) {
    const result = await aggregateFromProviders({
      env: {},
      mode: "popular",
      page,
      pageSize: 20,
      seed: "refresh-1",
      adaptersOverride: adapters,
    });
    seen.push(...ids(result));
  }
  assert.equal(seen.length, 60);
  assert.equal(new Set(seen).size, 60);
  for (const name of ["a", "b"]) {
    const mine = seen
      .filter((id) => id.startsWith(`${name}_`))
      .map((id) => Number(id.split("_")[1]))
      .sort((x, y) => x - y);
    assert.equal(mine.length, 30);
    assert.equal(mine[29] - mine[0], 29, `${name} range is contiguous`);
  }
});

test("photographer pagination continuity: sentinel leads the next page", async () => {
  const catalogue = Array.from({ length: 42 }, (_, i) => ({
    ...mk("artic", i + 1),
    source: {
      ...mk("artic", i + 1).source,
      photographer: "Vincent van Gogh",
      photographerInfo: {
        id: "40610",
        name: "Vincent van Gogh",
        profileUrl: null,
        avatarUrl: null,
        support: "api",
      },
    },
  }));
  const adapter = {
    name: "artic",
    photographerSupport: () => "api",
    getPhotographerWallpapers: async ({ page, pageSize }) =>
      catalogue.slice((page - 1) * pageSize, page * pageSize),
  };
  const pages = [];
  for (const page of [1, 2, 3]) {
    pages.push(
      await getPhotographerWallpapers({
        provider: "artic",
        id: "40610",
        page,
        pageSize: 20,
        env: {},
        adapterOverride: adapter,
      }),
    );
  }
  assert.equal(pages[1].items[0].id, "artic_21");
  assert.deepEqual(ids(pages[2]), ["artic_41", "artic_42"]);
  assert.deepEqual(pages.map((p) => p.hasMore), [true, true, false]);
  assert.equal(new Set(pages.flatMap(ids)).size, 42);
  assert.deepEqual(pages[0].providersAttempted, ["artic"]);
  assert.deepEqual(pages[0].providersFailed, []);
  assert.equal(pages[0].allProvidersFailed, false);
});

test("search relevance: matches beyond the candidate window are reachable", async () => {
  // Upstream caps each provider page at 10; the first 30 results
  // are fuzzy fallbacks, real matches start at item 31. The old
  // filter-after-slice returned a false-empty page here.
  const calls = [];
  const adapter = {
    name: "stub",
    search: async ({ page }) => {
      calls.push(page);
      const start = (page - 1) * 10;
      return Array.from({ length: 10 }, (_, i) => {
        const n = start + i + 1;
        return mk("stub", n, n <= 30 ? "Concert wall" : "Mountain lake");
      }).filter((item) => Number(item.id.split("_")[1]) <= 60);
    },
    getPopular: async () => [],
  };
  const first = await aggregateFromProviders({
    env: {},
    mode: "search",
    query: "mountain",
    page: 1,
    pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.equal(first.items.length, 20);
  assert.ok(first.items.every((item) => item.metadata.title === "Mountain lake"));
  assert.equal(first.items[0].id, "stub_31");
  assert.equal(first.hasMore, true);
  assert.ok(calls.length >= 4, "probed past the irrelevant pages");

  const second = await aggregateFromProviders({
    env: {},
    mode: "search",
    query: "mountain",
    page: 2,
    pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.deepEqual(ids(second), Array.from({ length: 10 }, (_, i) => `stub_${i + 51}`));
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...ids(first), ...ids(second)]).size, 30);
});

test("search relevance: filter runs before the slice within one page", async () => {
  const adapter = {
    name: "stub",
    search: async () => [
      ...Array.from({ length: 30 }, (_, i) => mk("stub", i + 1, "Concert wall")),
      ...Array.from({ length: 21 }, (_, i) => mk("stub", i + 31, "Mountain lake")),
    ],
    getPopular: async () => [],
  };
  const result = await aggregateFromProviders({
    env: {},
    mode: "search",
    query: "mountain",
    page: 1,
    pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.equal(result.items.length, 20);
  assert.equal(result.items[0].id, "stub_31");
});

test("search relevance: non-Latin tokens match, no-token gibberish is empty", async () => {
  assert.deepEqual(queryTokens("東京"), ["東京"]);
  assert.deepEqual(queryTokens("Москва"), ["москва"]);
  assert.deepEqual(queryTokens("the wallpaper !!!"), []);

  const items = [
    mk("stub", 1, "東京の夜"),
    mk("stub", 2, "Москва река"),
    mk("stub", 3, "Café terrace"),
    mk("stub", 4, "Concert wall"),
  ];
  let calls = 0;
  const adapter = {
    name: "stub",
    search: async () => {
      calls += 1;
      return items;
    },
    getPopular: async () => items,
  };
  const search = (query) =>
    aggregateFromProviders({
      env: {},
      mode: "search",
      query,
      page: 1,
      pageSize: 20,
      adaptersOverride: [adapter],
    });
  assert.deepEqual(ids(await search("東京")), ["stub_1"]);
  assert.deepEqual(ids(await search("москва")), ["stub_2"]);
  assert.deepEqual(ids(await search("cafe")), ["stub_3"]);
  assert.deepEqual(ids(await search("café")), ["stub_3"]);

  // Gibberish with a token: honest empty, provider was attempted.
  const gibberish = await search("zzqxwkj");
  assert.deepEqual(gibberish.items, []);
  assert.equal(gibberish.hasMore, false);
  assert.deepEqual(gibberish.providersAttempted, ["stub"]);
  assert.equal(gibberish.allProvidersFailed, false);

  // No significant token: empty without touching the provider.
  const before = calls;
  const noToken = await search("the wallpaper !!!");
  assert.deepEqual(noToken.items, []);
  assert.equal(noToken.hasMore, false);
  assert.deepEqual(noToken.providersAttempted, []);
  assert.equal(noToken.allProvidersFailed, false);
  assert.equal(calls, before);
  assert.deepEqual(filterRelevantBuckets([[items[0]]], "!!!"), [[]]);
});

test("provider contract: all-failed vs partial vs backfill warning", async () => {
  const down = (name) => ({
    name,
    search: async () => {
      throw new Error(`${name} down`);
    },
    getPopular: async () => {
      throw new Error(`${name} down`);
    },
  });
  await silenceProviderLogs(async () => {
    const allDown = await aggregateFromProviders({
      env: {},
      mode: "popular",
      page: 1,
      pageSize: 20,
      adaptersOverride: [down("a"), down("b")],
    });
    assert.deepEqual(allDown.items, []);
    assert.deepEqual(allDown.providersAttempted, ["a", "b"]);
    assert.deepEqual(allDown.providersFailed, ["a", "b"]);
    assert.equal(allDown.allProvidersFailed, true);

    const oneDown = await aggregateFromProviders({
      env: {},
      mode: "popular",
      page: 1,
      pageSize: 20,
      adaptersOverride: [pagingAdapter("ok", 30), down("b")],
    });
    assert.ok(oneDown.items.length > 0);
    assert.deepEqual(oneDown.providersAttempted, ["ok", "b"]);
    assert.deepEqual(oneDown.providersFailed, ["b"]);
    assert.equal(oneDown.allProvidersFailed, false);

    // Backfill failure after items were collected: partial page
    // with a warning; the provider did not fail outright.
    let call = 0;
    const flaky = {
      name: "flaky",
      search: async () => {
        call += 1;
        if (call === 1) return Array.from({ length: 11 }, (_, i) => mk("flaky", i + 1));
        throw new Error("flaky API error: HTTP 500");
      },
      getPopular: async () => [],
    };
    const partial = await aggregateFromProviders({
      env: {},
      mode: "search",
      query: "someone",
      page: 1,
      pageSize: 20,
      adaptersOverride: [flaky],
    });
    assert.equal(partial.items.length, 11);
    assert.equal(partial.partial, true);
    assert.deepEqual(partial.errors, [
      { provider: "flaky", message: "Provider request failed" },
    ]);
    assert.deepEqual(partial.providersFailed, []);
    assert.equal(partial.allProvidersFailed, false);
    assert.equal(partial.hasMore, true);
  });
});

test("photographer contract: backfill warning and outright failure", async () => {
  await silenceProviderLogs(async () => {
    let call = 0;
    const flaky = {
      name: "artic",
      photographerSupport: () => "api",
      getPhotographerWallpapers: async () => {
        call += 1;
        if (call === 1) return Array.from({ length: 11 }, (_, i) => mk("artic", i + 1));
        throw new Error("artic API error: HTTP 500");
      },
    };
    const partial = await getPhotographerWallpapers({
      provider: "artic",
      id: "40610",
      page: 1,
      pageSize: 20,
      env: {},
      adapterOverride: flaky,
    });
    assert.equal(partial.items.length, 11);
    assert.equal(partial.partial, true);
    assert.deepEqual(partial.errors, [
      { provider: "artic", message: "Provider request failed" },
    ]);
    assert.deepEqual(partial.providersAttempted, ["artic"]);
    assert.deepEqual(partial.providersFailed, []);
    assert.equal(partial.allProvidersFailed, false);

    const down = {
      name: "artic",
      photographerSupport: () => "api",
      getPhotographerWallpapers: async () => {
        throw new Error("artic down");
      },
    };
    const failed = await getPhotographerWallpapers({
      provider: "artic",
      id: "40610",
      page: 1,
      pageSize: 20,
      env: {},
      adapterOverride: down,
    });
    assert.deepEqual(failed.items, []);
    assert.equal(failed.partial, false, "complete failure is not a partial success");
    assert.equal(failed.stopReason, "provider-failure");
    assert.equal(failed.hasMore, false);
    assert.equal(failed.nextCursor, null);
    assert.deepEqual(failed.providersFailed, ["artic"]);
    assert.equal(failed.allProvidersFailed, true);
  });
});

test("museum cap is a share of the assembled page, with carry-over", async () => {
  const photo = pagingAdapter("unsplash", 3);
  const museum = pagingAdapter("artic", 30);
  const first = await aggregateFromProviders({
    env: {},
    mode: "popular",
    provider: "all",
    page: 1,
    pageSize: 20,
    adaptersOverride: [museum, photo],
  });
  // 3 photographic items allow floor(3 * 0.15 / 0.85) = 0 museum
  // items (15% share), not ceil(20 * 0.15) = 3 beside 3 photos.
  assert.equal(first.items.length, 3);
  assert.equal(
    first.items.filter((item) => item.source.provider === "artic").length,
    0,
  );
  assert.equal(first.hasMore, true);

  // Capped-out museum items are deferred, not skipped: the
  // museum sequence across pages is contiguous.
  const museumSeen = first.items
    .filter((item) => item.source.provider === "artic")
    .map((item) => item.id);
  for (const page of [2, 3, 4]) {
    const result = await aggregateFromProviders({
      env: {},
      mode: "popular",
      provider: "all",
      page,
      pageSize: 20,
      adaptersOverride: [museum, photo],
    });
    museumSeen.push(
      ...result.items
        .filter((item) => item.source.provider === "artic")
        .map((item) => item.id),
    );
    if (page === 4) assert.equal(result.hasMore, false);
  }
  assert.deepEqual(
    museumSeen,
    Array.from({ length: 30 }, (_, i) => `artic_${i + 1}`),
  );
});

test("museum cap vs actual photos also applies to filtered pools", async () => {
  const coloured = (provider, total) => {
    const impl = async () =>
      Array.from({ length: total }, (_, i) => ({
        ...mk(provider, i + 1),
        metadata: { title: `Photo ${i + 1}`, tags: [], categories: [], dominantColor: "#101010" },
      }));
    return { name: provider, search: impl, getPopular: impl };
  };
  const result = await aggregateFromProviders({
    env: {},
    mode: "popular",
    provider: "all",
    page: 1,
    pageSize: 20,
    tone: "amoled",
    adaptersOverride: [coloured("artic", 20), coloured("unsplash", 3)],
    populateColor: async (item) => item.metadata.dominantColor,
  });
  assert.equal(result.items.length, 3);
  assert.equal(
    result.items.filter((item) => item.source.provider === "artic").length,
    0,
  );
});

test("routes: provider contract in meta, no-token search stays empty", async () => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  console.error = () => {};
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const failed = await app.request(
      "/v1/discover?provider=artic",
      {},
      {},
      ctx,
    );
    const failedBody = await failed.json();
    assert.deepEqual(failedBody.data, []);
    assert.deepEqual(failedBody.meta.providersAttempted, ["artic"]);
    assert.deepEqual(failedBody.meta.providersFailed, ["artic"]);
    assert.equal(failedBody.meta.allProvidersFailed, true);
    assert.equal(failedBody.meta.partial, undefined, "complete failure is not partial");
    assert.equal(failedBody.meta.stopReason, "provider-failure");
    assert.equal(failedBody.meta.hasMore, false);
    assert.equal(failedBody.meta.nextCursor, null);

    globalThis.fetch = async () => {
      throw new Error("no-token search must not call providers");
    };
    const noToken = await app.request(
      "/v1/search?q=the%20wallpaper&provider=artic",
      {},
      {},
      ctx,
    );
    const noTokenBody = await noToken.json();
    assert.deepEqual(noTokenBody.data, []);
    assert.equal(noTokenBody.meta.hasMore, false);
    assert.deepEqual(noTokenBody.meta.providersAttempted, []);
    assert.deepEqual(noTokenBody.meta.providersFailed, []);
    assert.equal(noTokenBody.meta.allProvidersFailed, false);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});
