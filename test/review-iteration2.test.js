import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import {
  aggregateFromProviders,
  getPhotographerWallpapers,
} from "../src/modules/providers/aggregate.js";
import { isRelevantToQuery, queryTokens } from "../src/modules/providers/relevance.js";

const ctx = { waitUntil() {} };
const ids = (r) => r.items.map((i) => i.id);

const mk = (provider, n, { title = `Photo ${n}`, color = null, categories = [], tags = [] } = {}) => ({
  id: `${provider}_${n}`,
  source: {
    provider,
    photographer: "Someone",
    previewUrl: `https://e.com/${provider}/${n}.jpg`,
    originalUrl: `https://e.com/${provider}/${n}.jpg`,
  },
  metadata: { title, tags, categories, dominantColor: color },
});

// Catalogue adapter honouring provider paging, capped at 10/page
// like a real upstream that ignores a larger ask.
const catalogue = (name, total, optsFor = () => ({})) => {
  const calls = [];
  const impl = async ({ page }) => {
    calls.push(page);
    const start = (page - 1) * 10;
    return Array.from(
      { length: Math.max(0, Math.min(10, total - start)) },
      (_, i) => mk(name, start + i + 1, optsFor(start + i + 1)),
    );
  };
  return { name, search: impl, getPopular: impl, calls };
};

async function silence(fn) {
  const orig = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = orig; }
}

test("filtered continuity: surplus matches lead the next page, none skipped", async () => {
  // Every item matches amoled (supplied colour). 42 matches,
  // pageSize 20: page 2 must start at item 21 (the old windowed
  // pool discarded surplus matches past the page).
  const adapter = catalogue("stub", 42, () => ({ color: "#101010" }));
  const pages = [];
  for (const page of [1, 2, 3]) {
    pages.push(await aggregateFromProviders({
      env: {}, mode: "popular", page, pageSize: 20, tone: "amoled",
      adaptersOverride: [adapter],
    }));
  }
  assert.deepEqual(ids(pages[0]), Array.from({ length: 20 }, (_, i) => `stub_${i + 1}`));
  assert.equal(pages[1].items[0].id, "stub_21");
  assert.deepEqual(ids(pages[2]), ["stub_41", "stub_42"]);
  assert.deepEqual(pages.map((p) => p.hasMore), [true, true, false]);
  assert.equal(new Set(pages.flatMap(ids)).size, 42);
});

test("filtered fill: low tone yield fetches deeper candidates to fill the page", async () => {
  // Only every 5th item is amoled; a single 4x window yields far
  // fewer than a page. The aggregate must probe deeper provider
  // pages instead of returning a short page with hasMore=false.
  const adapter = catalogue("stub", 300, (n) => ({
    color: n % 5 === 0 ? "#101010" : "#f5f5f2",
  }));
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", page: 1, pageSize: 20, tone: "amoled",
    adaptersOverride: [adapter],
  });
  assert.equal(first.items.length, 20);
  assert.ok(first.items.every((i) => Number(i.id.split("_")[1]) % 5 === 0));
  assert.equal(first.hasMore, true);

  const second = await aggregateFromProviders({
    env: {}, mode: "popular", page: 2, pageSize: 20, tone: "amoled",
    adaptersOverride: [adapter],
  });
  assert.equal(second.items.length, 20);
  const union = [...ids(first), ...ids(second)];
  assert.equal(new Set(union).size, 40, "no repeats across filtered pages");
  const nums = union.map((id) => Number(id.split("_")[1])).sort((a, b) => a - b);
  assert.deepEqual(nums, Array.from({ length: 40 }, (_, i) => (i + 1) * 5),
    "matched sequence has no gaps");
});

test("filtered search false-zero: relevance+tone matches deep are found", async () => {
  // First 80 results are irrelevant and light; relevant amoled
  // mountains start at 81.
  const adapter = catalogue("stub", 160, (n) => n <= 80
    ? { title: "Concert wall", color: "#f5f5f2" }
    : { title: "Mountain lake", color: "#101010" });
  const result = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", page: 1, pageSize: 20,
    tone: "amoled", adaptersOverride: [adapter],
  });
  assert.equal(result.items.length, 20);
  assert.equal(result.items[0].id, "stub_81");
  assert.equal(result.hasMore, true);
});

test("search false-zero: probes beyond the initial page cap before empty", async () => {
  // Matches start at item 141: beyond the initial bucket probing
  // (7 provider pages x 10). Returning empty here is a false zero.
  const adapter = catalogue("stub", 200, (n) => ({
    title: n <= 140 ? "Concert wall" : "Mountain lake",
  }));
  const result = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", page: 1, pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.equal(result.items.length, 20);
  assert.equal(result.items[0].id, "stub_141");
  assert.equal(result.hasMore, true);
  assert.ok(adapter.calls.length > 7, "probed deeper than the initial cap");
});

test("search honest empty after deep probing still reports contract", async () => {
  const adapter = catalogue("stub", 50, () => ({ title: "Concert wall" }));
  const result = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", page: 1, pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.deepEqual(result.items, []);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.providersAttempted, ["stub"]);
  assert.deepEqual(result.providersFailed, []);
  assert.equal(result.allProvidersFailed, false);
});

test("deadline preserves already-collected items as partial, not failed", async () => {
  // Provider answers page 1 (11 items), then hangs on backfill.
  // The deadline cut must return the 11 collected items flagged
  // partial with a warning — not drop them as a failed provider.
  let call = 0;
  const adapter = {
    name: "slow",
    search: async ({ signal }) => {
      call += 1;
      if (call === 1) return Array.from({ length: 11 }, (_, i) => mk("slow", i + 1));
      await new Promise((resolve) => {
        signal?.addEventListener("abort", resolve, { once: true });
        setTimeout(resolve, 30000).unref?.();
      });
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    },
    getPopular: async () => [],
  };
  const result = await silence(() => aggregateFromProviders({
    env: {}, mode: "search", query: "someone", page: 1, pageSize: 20,
    deadlineMs: 250, adaptersOverride: [adapter],
  }));
  assert.equal(result.items.length, 11);
  assert.equal(result.partial, true);
  assert.deepEqual(result.providersAttempted, ["slow"]);
  assert.deepEqual(result.providersFailed, []);
  assert.equal(result.allProvidersFailed, false);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].provider, "slow");
});

test("deadline preserves collected items even if adapter ignores abort", async () => {
  let call = 0;
  const adapter = {
    name: "deaf",
    search: async () => {
      call += 1;
      if (call === 1) return Array.from({ length: 11 }, (_, i) => mk("deaf", i + 1));
      await new Promise((r) => setTimeout(r, 30000).unref?.());
      return [];
    },
    getPopular: async () => [],
  };
  const started = Date.now();
  const result = await silence(() => aggregateFromProviders({
    env: {}, mode: "search", query: "someone", page: 1, pageSize: 20,
    deadlineMs: 250, adaptersOverride: [adapter],
  }));
  assert.ok(Date.now() - started < 2000, "answered near the deadline");
  assert.equal(result.items.length, 11);
  assert.equal(result.partial, true);
  assert.deepEqual(result.providersFailed, []);
});

test("photographer deadline preserves collected items as partial", async () => {
  let call = 0;
  const adapter = {
    name: "artic",
    photographerSupport: () => "api",
    getPhotographerWallpapers: async () => {
      call += 1;
      if (call === 1) return Array.from({ length: 11 }, (_, i) => mk("artic", i + 1));
      await new Promise((r) => setTimeout(r, 30000).unref?.());
      return [];
    },
  };
  const result = await silence(() => getPhotographerWallpapers({
    provider: "artic", id: "40610", page: 1, pageSize: 20, env: {},
    deadlineMs: 250, adapterOverride: adapter,
  }));
  assert.equal(result.items.length, 11);
  assert.equal(result.partial, true);
  assert.deepEqual(result.providersFailed, []);
  assert.equal(result.allProvidersFailed, false);
});

test("relevance: multilingual tokens match English metadata", async () => {
  const mountain = mk("stub", 1, { title: "Mountain lake at dawn", tags: ["peak"] });
  const sea = mk("stub", 2, { title: "Ocean waves", tags: ["sea"] });
  for (const q of ["पहाड़", "montaña", "جبل", "гора", "山", "berg"]) {
    assert.equal(isRelevantToQuery(mountain, queryTokens(q)), true, q);
  }
  for (const q of ["समुद्र", "mer", "بحر", "海"]) {
    assert.equal(isRelevantToQuery(sea, queryTokens(q)), true, q);
  }
  assert.equal(isRelevantToQuery(sea, queryTokens("पहाड़")), false);

  const adapter = {
    name: "stub",
    search: async () => [mountain, sea],
    getPopular: async () => [],
  };
  const result = await aggregateFromProviders({
    env: {}, mode: "search", query: "पहाड़", page: 1, pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.deepEqual(ids(result), ["stub_1"]);
});

test("relevance: category matching is authoritative", async () => {
  // Query token maps to a category the item carries, even though
  // the token itself is absent from title/tags.
  const alpine = mk("stub", 1, { title: "Alpine dawn", categories: ["nature"] });
  assert.equal(isRelevantToQuery(alpine, queryTokens("mountain")), true);
  // Category id as query matches category keywords in the text.
  const lake = mk("stub", 2, { title: "Mountain lake", categories: ["all"] });
  assert.equal(isRelevantToQuery(lake, queryTokens("nature")), true);
  const concert = mk("stub", 3, { title: "Concert wall", categories: ["all"] });
  assert.equal(isRelevantToQuery(concert, queryTokens("nature")), false);
  // Requested category filter: item classified into it is relevant
  // to a search even without a query-token hit.
  assert.equal(
    isRelevantToQuery(alpine, queryTokens("zzqxwkj"), { category: "nature" }),
    true,
  );
  assert.equal(
    isRelevantToQuery(concert, queryTokens("zzqxwkj"), { category: "nature" }),
    false,
  );
});

test("category feed: fuzzy fallbacks dropped, category matches kept", async () => {
  // Discover category=nature derives query "nature photography";
  // providers may fuzzy-match unrelated items and force-tag the
  // category. Backend must judge by the text, not the forced tag.
  const adapter = catalogue("stub", 60, (n) => n <= 30
    ? { title: "Concert wall", categories: ["nature"] }
    : { title: "Mountain lake", categories: ["nature"] });
  const result = await aggregateFromProviders({
    env: {}, mode: "search", query: "nature photography", category: "nature",
    categoryFromQuery: true, page: 1, pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.equal(result.items.length, 20);
  assert.equal(result.items[0].id, "stub_31");
});

test("search with category only: category signal filters fallbacks", async () => {
  const adapter = {
    name: "stub",
    search: async ({ page }) => page === 1
      ? [
          mk("stub", 1, { title: "Concert wall", categories: ["all"] }),
          mk("stub", 2, { title: "Alpine dawn", categories: ["nature"] }),
          mk("stub", 3, { title: "Forest path", categories: ["all"] }),
        ]
      : [],
    getPopular: async () => [],
  };
  const result = await aggregateFromProviders({
    env: {}, mode: "search", query: "", category: "nature",
    page: 1, pageSize: 20, adaptersOverride: [adapter],
  });
  assert.deepEqual(ids(result), ["stub_2", "stub_3"]);
  assert.deepEqual(result.providersAttempted, ["stub"]);
});

test("museum cap applies after tone filter, not before", async () => {
  // 20 photographic candidates fail the tone, 3 pass; 20 museum
  // candidates pass. Capping before the tone filter (allowance
  // from 23 photographic candidates) lets 7 museum items through;
  // after the filter only 3 photographic items remain, so the
  // allowance is 1 and the page is 25% museum.
  const photo = catalogue("unsplash", 23, (n) => ({
    color: n <= 20 ? "#f5f5f2" : "#101010",
  }));
  const museum = catalogue("artic", 20, () => ({ color: "#101010" }));
  const result = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", page: 1, pageSize: 20,
    tone: "amoled", adaptersOverride: [museum, photo],
  });
  const museumCount = result.items.filter((i) => i.source.provider === "artic").length;
  assert.equal(result.items.length, 4);
  assert.equal(museumCount, 1);
  assert.equal(result.hasMore, true);
});

test("routes: contract arrays in meta for search and photographer", async () => {
  const originalFetch = globalThis.fetch;
  const origErr = console.error;
  console.error = () => {};
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    const search = await app.request("/v1/search?q=mountain&provider=artic", {}, {}, ctx);
    const searchBody = await search.json();
    assert.deepEqual(searchBody.meta.providersAttempted, ["artic"]);
    assert.deepEqual(searchBody.meta.providersFailed, ["artic"]);
    assert.equal(searchBody.meta.allProvidersFailed, true);

    const photo = await app.request(
      "/v1/photographers/artic/40610/wallpapers", {}, {}, ctx,
    );
    const photoBody = await photo.json();
    assert.deepEqual(photoBody.meta.providersAttempted, ["artic"]);
    assert.deepEqual(photoBody.meta.providersFailed, ["artic"]);
    assert.equal(photoBody.meta.allProvidersFailed, true);
    assert.deepEqual(photoBody.data.providersAttempted, ["artic"]);
    assert.equal(photoBody.data.allProvidersFailed, true);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = origErr;
  }
});
