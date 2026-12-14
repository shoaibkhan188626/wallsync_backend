import test from "node:test";
import assert from "node:assert/strict";
import {
  mapOpenverseItem,
  wikimediaThumbUrl,
} from "../src/modules/providers/openverse/openverseAdapter.js";

// Regression: Openverse's thumbnail proxy returned HTTP 424 for this
// Wikimedia-sourced item, so its card rendered blank in the app while the
// original file loaded fine.
const WIKIMEDIA_ITEM = {
  id: "c3f353bd-593e-440d-912c-fc5967b5a9ea",
  title: "Lamborghini Aventador LP700-4 Pogtador (2)",
  creator: "Mathious ler",
  url: "https://upload.wikimedia.org/wikipedia/commons/d/df/Lamborghini_Aventador_LP700-4_Pogtador_%282%29.jpg",
  thumbnail: "https://api.openverse.org/v1/images/c3f353bd-593e-440d-912c-fc5967b5a9ea/thumb/",
  foreign_landing_url: "https://commons.wikimedia.org/wiki/File:Lamborghini_Aventador_LP700-4_Pogtador_(2).jpg",
  license: "cc0",
  license_version: "1.0",
  license_url: "https://creativecommons.org/publicdomain/zero/1.0/",
  width: 3456,
  height: 4608,
  tags: [{ name: "car" }],
};

test("openverse: Wikimedia item previews via 960px thumb, original capped at 1920px", () => {
  const wallpaper = mapOpenverseItem(WIKIMEDIA_ITEM);
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.previewUrl,
    "https://upload.wikimedia.org/wikipedia/commons/thumb/d/df/Lamborghini_Aventador_LP700-4_Pogtador_%282%29.jpg/960px-Lamborghini_Aventador_LP700-4_Pogtador_%282%29.jpg",
  );
  // Source is 3456px wide; the native file can be tens of MB, so
  // the applied rendition is the 1920px thumb bucket.
  assert.equal(
    wallpaper.source.originalUrl,
    "https://upload.wikimedia.org/wikipedia/commons/thumb/d/df/Lamborghini_Aventador_LP700-4_Pogtador_%282%29.jpg/1920px-Lamborghini_Aventador_LP700-4_Pogtador_%282%29.jpg",
  );
  assert.equal(wallpaper.source.downloadUrl, wallpaper.source.originalUrl);
});

test("openverse: non-Wikimedia original keeps the Openverse thumbnail", () => {
  const wallpaper = mapOpenverseItem({
    ...WIKIMEDIA_ITEM,
    id: "flickr-item",
    url: "https://live.staticflickr.com/65535/12345678901_abcdef1234_o.jpg",
    thumbnail: "https://api.openverse.org/v1/images/flickr-item/thumb/",
  });
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.previewUrl,
    "https://api.openverse.org/v1/images/flickr-item/thumb/",
  );
  assert.equal(
    wallpaper.source.originalUrl,
    "https://live.staticflickr.com/65535/12345678901_abcdef1234_o.jpg",
  );
});

test("wikimediaThumbUrl rejects non-Wikimedia and non-raster URLs", () => {
  assert.equal(wikimediaThumbUrl("https://example.com/wikipedia/commons/d/df/File.jpg"), null);
  assert.equal(
    wikimediaThumbUrl("https://upload.wikimedia.org/wikipedia/commons/d/df/Diagram.svg"),
    null,
  );
  assert.equal(wikimediaThumbUrl("not a url"), null);
  assert.equal(wikimediaThumbUrl(null), null);
});
