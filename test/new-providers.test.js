import test from "node:test";
import assert from "node:assert/strict";
import { CATEGORY_PROVIDER_ALLOWLIST, SUPPORTED_PROVIDERS } from "../src/shared/constants.js";
import { wallhavenUrl, mapWallhavenItem } from "../src/modules/providers/wallhaven/wallhavenAdapter.js";
import { nexwallUrl, mapNexwallItem, nexwallAdapter } from "../src/modules/providers/nexwall/nexwallAdapter.js";
import { pixabayUrl, mapPixabayItem, pixabayAdapter, pixabayProxyUrl } from "../src/modules/providers/pixabay/pixabayAdapter.js";
import { getProviderAvailability } from "../src/modules/providers/adapters.js";

test("providers registered and allowlisted per category", () => {
  for (const id of ["wallhaven", "nexwall", "pixabay"]) assert.ok(SUPPORTED_PROVIDERS.includes(id), id);
  assert.ok(CATEGORY_PROVIDER_ALLOWLIST.gaming.has("wallhaven"));
  assert.ok(CATEGORY_PROVIDER_ALLOWLIST.anime.has("nexwall"));
  assert.ok(CATEGORY_PROVIDER_ALLOWLIST.abstract.has("pixabay"));
  assert.ok(!CATEGORY_PROVIDER_ALLOWLIST.nature.has("wallhaven"));
});

test("wallhaven: SFW portrait url, anime catalogue, mapping gate", () => {
  const anime = new URL(wallhavenUrl({ category: "anime", page: 2, env: {} }));
  assert.equal(anime.searchParams.get("purity"), "100");
  assert.equal(anime.searchParams.get("categories"), "010");
  assert.equal(anime.searchParams.get("ratios"), "9x16");
  assert.equal(anime.searchParams.get("atleast"), "720x1080");
  const gaming = new URL(wallhavenUrl({ category: "gaming", page: 1, env: {} }));
  assert.equal(gaming.searchParams.get("categories"), "100");
  assert.equal(gaming.searchParams.get("q"), "video game");
  const row = { id: "abc123", url: "https://wallhaven.cc/w/abc123", purity: "sfw", category: "anime", dimension_x: 1440, dimension_y: 2560, path: "https://w.wallhaven.cc/full/ab/wallhaven-abc123.jpg", thumbs: { large: "https://th.wallhaven.cc/lg/ab/abc123.jpg" }, colors: ["#112233"] };
  const wp = mapWallhavenItem(row, "anime", true);
  assert.equal(wp.source.provider, "wallhaven");
  assert.equal(wp.license.commercialUse, false);
  assert.equal(wp.license.freeAppUse, true);
  assert.ok(wp.metadata.categories.includes("anime"));
  assert.equal(mapWallhavenItem({ ...row, purity: "sketchy" }, "anime", true), null);
  assert.equal(mapWallhavenItem({ ...row, dimension_x: 2560, dimension_y: 1440 }, "anime", true), null);
});

test("nexwall: demo fallback without key, bearer endpoint with key", () => {
  const demo = new URL(nexwallUrl({ category: "anime", page: 1, pageSize: 20, env: {} }));
  assert.match(demo.pathname, /demo\/wallpapers$/);
  assert.equal(demo.searchParams.get("search"), "anime");
  const keyed = new URL(nexwallUrl({ category: "gaming", page: 3, pageSize: 20, env: { NEXWALL_API_KEY: "k" } }));
  assert.match(keyed.pathname, /\/wallpapers$/);
  assert.equal(keyed.searchParams.get("page"), "3");
  const wp = mapNexwallItem({ id: 7, title: "Neon Samurai", image_url: "https://img.example/x.jpg", thumbnail_url: "https://img.example/t.webp", width: 1440, height: 2560, tags: "anime, neon", category: { name: "Anime & Manga" }, type: "image" }, "anime", true);
  assert.equal(wp.source.provider, "nexwall");
  assert.ok(wp.metadata.tags.includes("anime"));
  assert.equal(nexwallAdapter.isConfigured({}), true);
});

test("pixabay: env-gated, illustration vertical, proxied urls", async () => {
  assert.equal(pixabayAdapter.isConfigured({}), false);
  assert.deepEqual(await pixabayAdapter.search({ category: "abstract", env: {} }), []);
  const url = new URL(pixabayUrl({ category: "abstract", page: 1, pageSize: 20, env: { PIXABAY_API_KEY: "k" } }));
  assert.equal(url.searchParams.get("image_type"), "illustration");
  assert.equal(url.searchParams.get("orientation"), "vertical");
  assert.equal(url.searchParams.get("safesearch"), "true");
  assert.equal(url.searchParams.get("min_width"), "720");
  assert.equal(url.searchParams.get("min_height"), "1080");
  const env = { PUBLIC_BASE_URL: "https://wallsync-api.example.workers.dev" };
  assert.equal(pixabayProxyUrl("https://cdn.pixabay.com/photo/2026/01/01/x-1_1280.jpg", env), "https://wallsync-api.example.workers.dev/img/pixabay/photo/2026/01/01/x-1_1280.jpg");
  assert.equal(pixabayProxyUrl("https://evil.example/photo/x.jpg", env), null);
  assert.equal(pixabayProxyUrl("https://pixabay.com/get/abc_640.jpg", env), "https://wallsync-api.example.workers.dev/img/pixabay/get/abc_640.jpg");
  assert.equal(pixabayProxyUrl("https://pixabay.com/api/?key=x", env), null);
  const wp = mapPixabayItem({ id: 9, tags: "abstract, gradient", webformatURL: "https://pixabay.com/get/abc123_640.jpg", largeImageURL: "https://pixabay.com/get/abc123_1280.jpg", imageWidth: 1080, imageHeight: 1920, user: "artist", pageURL: "https://pixabay.com/illustrations/a-9/" }, "abstract", true, env);
  assert.equal(wp.source.provider, "pixabay");
  assert.match(wp.source.originalUrl, /\/img\/pixabay\//);
});

test("availability: pixabay off without key, wallhaven/nexwall on", () => {
  const avail = Object.fromEntries(getProviderAvailability({}).map((p) => [p.id, p.available]));
  assert.equal(avail.wallhaven, true);
  assert.equal(avail.nexwall, true);
  assert.equal(avail.pixabay, false);
});
