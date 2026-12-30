import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import {
  WALLPAPER_CATEGORIES,
  SUPPORTED_PROVIDERS,
  categoryFeedQuery,
} from "../src/shared/constants.js";
import { extractCategories } from "../src/modules/moderation/qualityFilter.js";
import { isCategoryRelevant } from "../src/modules/providers/relevance.js";
import {
  openverseCategories,
  openverseUrl,
} from "../src/modules/providers/openverse/openverseAdapter.js";
import {
  aiPackAdapter,
  clearAiPackCache,
  isAiPackConfigured,
  mapAiPackItem,
} from "../src/modules/providers/wallsyncAi/aiPackAdapter.js";
import { getActiveAdapters, getProviderAvailability } from "../src/modules/providers/adapters.js";
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";

const ctx = { waitUntil() {} };

test("categories: gaming and anime join the app list, abstract kept", () => {
  for (const id of ["abstract", "gaming", "anime"]) {
    assert.ok(WALLPAPER_CATEGORIES.includes(id), id);
  }
  assert.equal(WALLPAPER_CATEGORIES.length, 10);
});

test("category feed queries: illustration-led categories avoid 'photography'", () => {
  assert.equal(categoryFeedQuery("gaming"), "video game art");
  assert.equal(categoryFeedQuery("anime"), "anime illustration");
  assert.equal(categoryFeedQuery("abstract"), "abstract art");
  // Photographic categories use subject queries ("<cat>
  // photography" returned zero on Wikimedia for architecture).
  assert.equal(categoryFeedQuery("nature"), "nature landscape");
  assert.equal(categoryFeedQuery("cinematic"), "cinematic night");
  assert.equal(categoryFeedQuery("automotive"), "sports car");
});

test("classifier: gaming/anime/abstract keywords, no bare 'game' trap", () => {
  assert.ok(extractCategories(["video game", "cyberpunk"]).includes("gaming"));
  assert.ok(extractCategories(["esports arena"]).includes("gaming"));
  assert.ok(extractCategories(["anime girl", "manga"]).includes("anime"));
  assert.ok(extractCategories(["fractal", "iridescent"]).includes("abstract"));
  // "game reserve" is wildlife, not gaming.
  assert.ok(!extractCategories(["game reserve", "lion"]).includes("gaming"));
  // Explicit category from a category feed still force-tags.
  assert.deepEqual(
    extractCategories([], "anime", { explicitFromQuery: true }),
    ["anime"],
  );
});

test("relevance: category feeds judge title/tags against new keywords", () => {
  const item = (title, tags = []) => ({ metadata: { title, tags } });
  assert.equal(isCategoryRelevant(item("Neon cyberpunk alley"), "gaming"), true);
  assert.equal(isCategoryRelevant(item("Video game concept art"), "gaming"), true);
  assert.equal(isCategoryRelevant(item("Anime girl with umbrella"), "anime"), true);
  assert.equal(isCategoryRelevant(item("Mountain lake at dawn"), "anime"), false);
  assert.equal(isCategoryRelevant(item("Abstract fluid art"), "abstract"), true);
});

test("openverse: art categories relax the photograph filter, licence stays", () => {
  assert.equal(openverseCategories({ category: "gaming" }), "illustration,digitized_artwork");
  assert.equal(openverseCategories({ category: "anime" }), "illustration,digitized_artwork");
  assert.equal(
    openverseCategories({ category: "abstract" }),
    "photograph,illustration,digitized_artwork",
  );
  assert.equal(openverseCategories({ category: "nature" }), "photograph");
  assert.equal(openverseCategories({}), "photograph");
  // Free-text art searches behave like the art feeds.
  assert.match(openverseCategories({ query: "anime girl" }), /illustration/);
  assert.equal(openverseCategories({ query: "mountain lake" }), "photograph");

  const url = new URL(openverseUrl({ query: "anime illustration", category: "anime", page: 1, pageSize: 20 }));
  assert.equal(url.searchParams.get("categories"), "illustration,digitized_artwork");
  assert.equal(url.searchParams.get("license"), "by,by-sa,cc0,pdm");
  assert.equal(url.searchParams.get("license_type"), "commercial,modification");
  assert.equal(url.searchParams.get("aspect_ratio"), "tall");
  assert.equal(url.searchParams.get("include_sensitive_results"), "false");
});

test("config: gaming/anime listed, wallsync-ai unavailable without manifest env", async () => {
  const res = await app.request("/v1/config", {}, {}, ctx);
  const body = await res.json();
  for (const id of ["gaming", "anime", "abstract"]) {
    assert.ok(body.data.categories.includes(id), id);
  }
  assert.ok(body.data.providers.includes("wallsync-ai"));
  const ai = body.data.providerDetails.find((p) => p.id === "wallsync-ai");
  assert.deepEqual(ai, { id: "wallsync-ai", enabled: false, available: false });
});

test("validation: gaming/anime categories accepted, junk still 400", async () => {
  const bad = await app.request("/v1/discover?category=bogus", {}, {}, ctx);
  assert.equal(bad.status, 400);
});

const PACK_ITEM = {
  id: "gaming-samurai-field",
  title: "Samurai Warrior in a Golden Field",
  category: "gaming",
  tags: ["gaming", "samurai warrior", "video game art"],
  width: 1088,
  height: 1920,
  previewUrl: "https://example.github.io/wallsync-ai-pack/gaming-samurai-field.jpg",
  originalUrl: "https://example.github.io/wallsync-ai-pack/gaming-samurai-field.jpg",
};

test("ai pack: unconfigured without AI_PACK_MANIFEST_URL, no-op search", async () => {
  assert.equal(isAiPackConfigured({}), false);
  assert.equal(isAiPackConfigured({ AI_PACK_MANIFEST_URL: "  " }), false);
  assert.equal(isAiPackConfigured({ AI_PACK_MANIFEST_URL: "https://x/manifest.json" }), true);
  assert.deepEqual(await aiPackAdapter.search({ category: "gaming", env: {} }), []);
  assert.deepEqual(await aiPackAdapter.getPopular({ env: {} }), []);
  assert.ok(!getActiveAdapters({}).some((a) => a.name === "wallsync-ai"));
  assert.ok(
    getActiveAdapters({ AI_PACK_MANIFEST_URL: "https://x/manifest.json" })
      .some((a) => a.name === "wallsync-ai"),
  );
  const detail = getProviderAvailability({}).find((p) => p.id === "wallsync-ai");
  assert.equal(detail.available, false);
  assert.ok(SUPPORTED_PROVIDERS.includes("wallsync-ai"));
});

test("ai pack: item mapping passes the quality gate, https only", () => {
  const wallpaper = mapAiPackItem(PACK_ITEM, "gaming", true);
  assert.ok(wallpaper);
  assert.equal(wallpaper.id, "wallsync-ai_gaming-samurai-field");
  assert.equal(wallpaper.source.provider, "wallsync-ai");
  assert.ok(wallpaper.metadata.categories.includes("gaming"));
  assert.equal(wallpaper.license.commercialUse, true);
  assert.equal(wallpaper.license.redistributionAllowed, true);
  assert.ok(wallpaper.license.verifiedAt);
  // Non-https or missing URLs are dropped, never proxied.
  assert.equal(mapAiPackItem({ ...PACK_ITEM, previewUrl: "http://x/a.jpg", originalUrl: "http://x/a.jpg" }), null);
  assert.equal(mapAiPackItem({ ...PACK_ITEM, id: null }), null);
  // Landscape pack entries fail the same portrait gate as everyone.
  assert.equal(mapAiPackItem({ ...PACK_ITEM, width: 1920, height: 1080 }), null);
});

test("ai pack: manifest fetch, category filter and pagination", async () => {
  clearAiPackCache();
  const manifest = {
    version: 1,
    wallpapers: [
      PACK_ITEM,
      { ...PACK_ITEM, id: "anime-umbrella", title: "Anime Girl with Umbrella", category: "anime", tags: ["anime", "anime girl"] },
      { ...PACK_ITEM, id: "abstract-fluid", title: "Abstract Fluid Art", category: "abstract", tags: ["abstract", "fluid art"] },
    ],
  };
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => manifest };
  };
  try {
    const env = { AI_PACK_MANIFEST_URL: "https://example.github.io/wallsync-ai-pack/manifest.json" };
    const gaming = await aiPackAdapter.search({ category: "gaming", categoryFromQuery: true, env });
    assert.equal(gaming.length, 1);
    assert.equal(gaming[0].metadata.categories.includes("gaming"), true);
    const anime = await aiPackAdapter.search({ category: "anime", categoryFromQuery: true, env });
    assert.equal(anime.length, 1);
    const popular = await aiPackAdapter.getPopular({ page: 1, pageSize: 2, env });
    assert.equal(popular.length, 2);
    const page2 = await aiPackAdapter.getPopular({ page: 2, pageSize: 2, env });
    assert.equal(page2.length, 1);
    // Manifest is cached in-isolate: one fetch for all of the above.
    assert.equal(fetches, 1);
  } finally {
    globalThis.fetch = originalFetch;
    clearAiPackCache();
  }
});

test("gaming feed aggregates licence-clean providers only", async () => {
  const called = [];
  const stub = (name) => ({
    name,
    search: async () => { called.push(name); return []; },
    getPopular: async () => { called.push(name); return []; },
  });
  await aggregateFromProviders({
    env: {}, mode: "search", provider: "all", query: "video game art",
    category: "gaming", categoryFromQuery: true, page: 1, pageSize: 20,
    deps: { adapters: ["openverse", "wikimedia", "artic", "wallsync-ai"].map(stub) },
  });
  assert.deepEqual([...new Set(called)].sort(), ["openverse", "wallsync-ai"]);
});

test("ai pack: relative image paths resolve against the manifest URL", () => {
  const rel = { ...PACK_ITEM, previewUrl: "gaming/gaming-samurai-field.webp", originalUrl: "gaming/gaming-samurai-field.webp" };
  const wallpaper = mapAiPackItem(rel, "gaming", true, "https://example.github.io/wallsync-ai-pack/manifest.json");
  assert.equal(
    wallpaper.source.originalUrl,
    "https://example.github.io/wallsync-ai-pack/gaming/gaming-samurai-field.webp",
  );
  // Relative without a base, or resolving to non-https, is dropped.
  assert.equal(mapAiPackItem(rel, "gaming", true), null);
  assert.equal(mapAiPackItem(rel, "gaming", true, "http://example.com/manifest.json"), null);
});

test("ai pack: seeded page offset wraps instead of emptying a small category", async () => {
  const env = { AI_PACK_MANIFEST_URL: "https://example.github.io/wallsync-ai-pack/manifest.json" };
  const originalFetch = globalThis.fetch;
  clearAiPackCache();
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ wallpapers: [PACK_ITEM] }),
  });
  try {
    // Seeded refresh asks providers for page 2-6; a 1-image pack
    // must wrap to page 1, not return an empty feed.
    const items = await aiPackAdapter.search({
      query: "video game art",
      category: "gaming",
      page: 4,
      pageSize: 20,
      env,
    });
    assert.equal(items.length, 1);
    assert.equal(items[0].id, "wallsync-ai_gaming-samurai-field");
  } finally {
    globalThis.fetch = originalFetch;
    clearAiPackCache();
  }
});
