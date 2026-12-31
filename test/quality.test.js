import test from "node:test";
import assert from "node:assert/strict";
import { normalizeUnsplashPhoto } from "../src/modules/providers/unsplash/unsplashAdapter.js";
import { mapWikimediaPage } from "../src/modules/providers/wikimedia/wikimediaAdapter.js";
import { mapOpenverseItem } from "../src/modules/providers/openverse/openverseAdapter.js";

// Image-quality rendition audit 2026-12-15. Fixture shapes mirror
// the live payloads sampled that day; Unsplash is fixture-only
// (no key available to the audit) and rests on its documented
// imgix parameters.

const UNSPLASH_PHOTO = {
  id: "abc123",
  width: 3000,
  height: 4500,
  color: "#2456c8",
  urls: {
    raw: "https://images.unsplash.com/photo-1?ixid=XYZ&ixlib=rb-4.0.3",
    full: "https://images.unsplash.com/photo-1?ixid=XYZ&fm=jpg&q=85",
    regular: "https://images.unsplash.com/photo-1?ixid=XYZ&fm=jpg&w=1080&q=80",
    small: "https://images.unsplash.com/photo-1?ixid=XYZ&fm=jpg&w=400&q=80",
  },
  user: { name: "A", links: { html: "https://unsplash.com/@a" } },
  links: { download_location: "https://api.unsplash.com/photos/abc123/download" },
  tags: [],
};

test("unsplash: preview/original are sized from raw, ixid kept, downloadUrl unchanged", () => {
  const wallpaper = normalizeUnsplashPhoto(UNSPLASH_PHOTO);
  assert.ok(wallpaper);
  const preview = new URL(wallpaper.source.previewUrl);
  assert.equal(preview.searchParams.get("w"), "400");
  assert.equal(preview.searchParams.get("q"), "60");
  assert.equal(preview.searchParams.get("auto"), "format");
  assert.equal(preview.searchParams.get("fit"), "max");
  assert.equal(preview.searchParams.get("ixid"), "XYZ");
  const original = new URL(wallpaper.source.originalUrl);
  assert.equal(original.searchParams.get("w"), "1600");
  assert.equal(original.searchParams.get("q"), "90");
  assert.equal(original.searchParams.get("fit"), "max");
  assert.equal(original.searchParams.get("ixid"), "XYZ");
  // Download tracking endpoint kept (host-allowlisted in adapter).
  assert.equal(
    wallpaper.source.downloadUrl,
    "https://api.unsplash.com/photos/abc123/download",
  );
});

test("unsplash: without raw, falls back to small/full", () => {
  const { raw, ...urls } = UNSPLASH_PHOTO.urls;
  const wallpaper = normalizeUnsplashPhoto({ ...UNSPLASH_PHOTO, urls });
  assert.ok(wallpaper);
  assert.equal(wallpaper.source.previewUrl, UNSPLASH_PHOTO.urls.small);
  assert.equal(wallpaper.source.originalUrl, UNSPLASH_PHOTO.urls.full);
});

function wikimediaPage({ width, height, ext = "jpg" }) {
  const file = `Example.${ext}`;
  return {
    pageid: 42,
    title: `File:${file}`,
    imageinfo: [
      {
        url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/${file}`,
        thumburl: `https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/${file}/960px-${file}?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail`,
        descriptionurl: "https://commons.wikimedia.org/wiki/File:Example.jpg",
        width,
        height,
        extmetadata: { License: { value: "CC0" } },
      },
    ],
  };
}

test("wikimedia: oversized JPEG original is capped at the 1920px thumb bucket", () => {
  const wallpaper = mapWikimediaPage(wikimediaPage({ width: 5973, height: 6191 }));
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.originalUrl,
    "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/Example.jpg/1920px-Example.jpg",
  );
  assert.equal(wallpaper.source.downloadUrl, wallpaper.source.originalUrl);
  // Metadata still describes the source photo.
  assert.equal(wallpaper.metadata.width, 5973);
});

test("wikimedia: original at or below 1920px wide is served native", () => {
  const wallpaper = mapWikimediaPage(wikimediaPage({ width: 1600, height: 2400 }));
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.originalUrl,
    "https://upload.wikimedia.org/wikipedia/commons/a/ab/Example.jpg",
  );
});

test("wikimedia: oversized PNG original is not capped to a PNG thumb", () => {
  const wallpaper = mapWikimediaPage(
    wikimediaPage({ width: 4000, height: 5000, ext: "png" }),
  );
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.originalUrl,
    "https://upload.wikimedia.org/wikipedia/commons/a/ab/Example.png",
  );
});

const OPENVERSE_BASE = {
  id: "item-1",
  title: "Example",
  creator: "Creator",
  thumbnail: "https://api.openverse.org/v1/images/item-1/thumb/",
  foreign_landing_url: "https://example.com/item-1",
  license: "cc0",
  license_version: "1.0",
  license_url: "https://creativecommons.org/publicdomain/zero/1.0/",
  tags: [],
};

test("openverse: small Wikimedia original (<=1920px) is served native", () => {
  const wallpaper = mapOpenverseItem({
    ...OPENVERSE_BASE,
    url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Example.jpg",
    width: 1600,
    height: 2400,
  });
  assert.ok(wallpaper);
  assert.equal(
    wallpaper.source.originalUrl,
    "https://upload.wikimedia.org/wikipedia/commons/a/ab/Example.jpg",
  );
  assert.equal(
    wallpaper.source.previewUrl,
    "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Example.jpg/500px-Example.jpg",
  );
});

test("openverse: capped hosts preview the original instead of the 600px thumbnail", () => {
  for (const url of [
    "https://images.rawpixel.com/editor_1024/cHJpdmF0ZS9leGFtcGxlLmpwZw.jpg",
    "https://cdn.stocksnap.io/img-thumbs/960w/EXAMPLE123.jpg",
  ]) {
    const wallpaper = mapOpenverseItem({
      ...OPENVERSE_BASE,
      url,
      // Claimed dimensions, as Openverse reports them for these
      // hosts; the served file is far smaller (see adapter note).
      width: 3291,
      height: 4936,
    });
    assert.ok(wallpaper, url);
    assert.equal(wallpaper.source.previewUrl, url);
    assert.equal(wallpaper.source.originalUrl, url);
  }
});
