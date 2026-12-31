import test from "node:test";
import assert from "node:assert/strict";
import { CATEGORY_PROVIDER_ALLOWLIST, SUPPORTED_PROVIDERS } from "../src/shared/constants.js";
import { alphacodersUrl, mapAlphacodersItem, alphacodersAdapter } from "../src/modules/providers/alphacoders/alphacodersAdapter.js";
import { wallpaperscomUrl, wallpaperscomSlug, wallpaperscomHdUrl, jpegDimensions, mapWallpaperscomItem, wallpaperscomAdapter } from "../src/modules/providers/wallpaperscom/wallpaperscomAdapter.js";
import { getProviderAvailability } from "../src/modules/providers/adapters.js";
import { isAllowedPreviewUrl } from "../src/shared/previewProxy.js";

test("alphacoders + wallpaperscom registered and allowlisted", () => {
  for (const id of ["alphacoders", "wallpaperscom"]) assert.ok(SUPPORTED_PROVIDERS.includes(id), id);
  assert.ok(CATEGORY_PROVIDER_ALLOWLIST.gaming.has("alphacoders"));
  assert.ok(CATEGORY_PROVIDER_ALLOWLIST.anime.has("alphacoders"));
  assert.ok(!CATEGORY_PROVIDER_ALLOWLIST.nature.has("alphacoders"));
  assert.ok(CATEGORY_PROVIDER_ALLOWLIST.nature.has("wallpaperscom"));
  assert.ok(CATEGORY_PROVIDER_ALLOWLIST.abstract.has("wallpaperscom"));
  assert.ok(!CATEGORY_PROVIDER_ALLOWLIST.gaming.has("wallpaperscom"));
});

test("alphacoders: mobile portrait search url, mapping gate, env-gated", async () => {
  assert.equal(alphacodersAdapter.isConfigured({}), false);
  assert.deepEqual(await alphacodersAdapter.search({ category: "anime", env: {} }), []);
  const anime = new URL(alphacodersUrl({ category: "anime", page: 2, env: { ALPHACODERS_API_KEY: "k" } }));
  assert.equal(anime.pathname, "/4.0/search");
  assert.equal(anime.searchParams.get("term"), "anime");
  assert.equal(anime.searchParams.get("content_type"), "mobile_wallpaper");
  assert.equal(anime.searchParams.get("width"), "720");
  assert.equal(anime.searchParams.get("height"), "1080");
  assert.equal(anime.searchParams.get("operator"), "min");
  assert.equal(anime.searchParams.get("page"), "2");
  const popular = new URL(alphacodersUrl({ page: 1, env: { ALPHACODERS_API_KEY: "k" } }));
  assert.equal(popular.pathname, "/4.0/contents");
  const row = {
    content_id: 123, content_type: "mobile_wallpaper", name: "Neon City Anime Wallpaper",
    width: 1440, height: 2560,
    src: "https://mfiles.alphacoders.com/101/1013143.png",
    thumb: "https://mfiles.alphacoders.com/101/thumb-350-1013143.webp",
    url_page: "https://mobile.alphacoders.com/wallpapers/view/1013143",
    submitted_by: { id: 1, name: "artist", url: "https://alphacoders.com/users/profile/1/artist" },
    tags: [{ id: 1, name: "Anime", slug: "anime" }],
  };
  const wp = mapAlphacodersItem(row, "anime", true);
  assert.equal(wp.source.provider, "alphacoders");
  assert.equal(wp.license.commercialUse, false);
  assert.equal(wp.license.freeAppUse, true);
  assert.ok(wp.metadata.categories.includes("anime"));
  assert.equal(mapAlphacodersItem({ ...row, width: 2560, height: 1440 }, "anime", true), null);
  assert.equal(mapAlphacodersItem({ ...row, width: 600, height: 900 }, "anime", true), null);
  assert.equal(mapAlphacodersItem({ ...row, src: "https://evil.example/x.png" }, "anime", true), null);
  assert.equal(mapAlphacodersItem({ ...row, content_type: "wallpaper" }, "anime", true), null);
});

test("wallpaperscom: keyword slug, hd variant, jpeg dims, mapping gate, env-gated", async () => {
  assert.equal(wallpaperscomAdapter.isConfigured({}), false);
  assert.deepEqual(await wallpaperscomAdapter.search({ category: "nature", env: {} }), []);
  assert.equal(wallpaperscomSlug({ category: "automotive" }), "car");
  assert.equal(wallpaperscomSlug({ query: "mountain lake wallpaper" }), "mountain");
  assert.equal(wallpaperscomUrl({ category: "nature" }), "https://wallpapers.com/api/v1/keyword/nature?limit=60");
  assert.equal(
    wallpaperscomHdUrl("https://wallpapers.com/images/high/lake-abc.jpg"),
    "https://wallpapers.com/images/hd/lake-abc.jpg",
  );
  assert.equal(wallpaperscomHdUrl("https://evil.example/images/high/lake.jpg"), null);
  // Synthetic JPEG: SOI + APP0 + SOF0 1440x2560.
  const jpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x0a, 0x00, 0x05, 0xa0, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]);
  assert.deepEqual(jpegDimensions(jpeg), { width: 1440, height: 2560 });
  assert.equal(jpegDimensions(new Uint8Array([1, 2, 3])), null);
  const row = {
    id: 456, title: "Attractive Lake Nature", alt: "lake nature wallpaper",
    thumb: "https://wallpapers.com/images/thumbnail/lake-abc.jpg",
    high: "https://wallpapers.com/images/high/lake-abc.jpg",
    url: "https://wallpapers.com/wallpapers/lake-abc.html",
    credit: "Wallpapers.com", credit_url: "https://wallpapers.com/",
    _width: 1600, _height: 2560,
  };
  const wp = mapWallpaperscomItem(row, "nature", true);
  assert.equal(wp.source.provider, "wallpaperscom");
  assert.match(wp.source.originalUrl, /\/images\/hd\//);
  assert.equal(wp.license.freeAppUse, true);
  assert.equal(wp.source.attributionUrl, "https://wallpapers.com/");
  assert.equal(mapWallpaperscomItem({ ...row, _width: 2560, _height: 1440 }, "nature", true), null);
  assert.equal(mapWallpaperscomItem({ ...row, _width: 563, _height: 900 }, "nature", true), null);
  assert.equal(mapWallpaperscomItem({ ...row, thumb: "https://evil.example/images/thumbnail/lake.jpg" }, "nature", true), null);
});

test("availability + preview proxy paths for new providers", () => {
  const off = Object.fromEntries(getProviderAvailability({}).map((p) => [p.id, p.available]));
  assert.equal(off.alphacoders, false);
  assert.equal(off.wallpaperscom, false);
  const on = Object.fromEntries(getProviderAvailability({ ALPHACODERS_API_KEY: "k", WALLPAPERSCOM_API_KEY: "k" }).map((p) => [p.id, p.available]));
  assert.equal(on.alphacoders, true);
  assert.equal(on.wallpaperscom, true);
  assert.equal(isAllowedPreviewUrl("https://mfiles.alphacoders.com/101/thumb-350-1.webp"), true);
  assert.equal(isAllowedPreviewUrl("https://mfiles.alphacoders.com/101/1013143.png"), false);
  assert.equal(isAllowedPreviewUrl("https://wallpapers.com/images/thumbnail/lake.jpg"), true);
  assert.equal(isAllowedPreviewUrl("https://wallpapers.com/api/v1/keyword/nature"), false);
  assert.equal(isAllowedPreviewUrl("https://wallpapers.com/images/hd/lake.jpg"), false);
});
