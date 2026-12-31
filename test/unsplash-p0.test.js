import test from "node:test";
import assert from "node:assert/strict";
import {
  unsplashAdapter,
  isAllowedUnsplashDownloadUrl,
  normalizeUnsplashPhoto,
} from "../src/modules/providers/unsplash/unsplashAdapter.js";

const env = { UNSPLASH_ACCESS_KEY: "test-key-not-real" };

test("SSRF: only api.unsplash.com download endpoints are allowed", () => {
  assert.equal(isAllowedUnsplashDownloadUrl("https://api.unsplash.com/photos/abc/download"), true);
  for (const bad of [
    "https://evil.example/photos/abc/download",
    "https://api.unsplash.com.evil.example/photos/abc/download",
    "http://api.unsplash.com/photos/abc/download",
    "https://images.unsplash.com/photo-1",
    "https://api.unsplash.com/photos/abc",
    "https://api.unsplash.com/search/photos?query=x",
    "https://user:pass@api.unsplash.com/photos/abc/download",
    "https://api.unsplash.com:8443/photos/abc/download",
    "not a url",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isAllowedUnsplashDownloadUrl(bad), false, String(bad));
  }
});

test("SSRF: recordDownload never fetches a disallowed URL (no key leak)", async () => {
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched += 1; throw new Error("must not fetch"); };
  try {
    for (const bad of ["https://evil.example/steal", "http://169.254.169.254/latest/meta-data/"]) {
      const result = await unsplashAdapter.recordDownload({ downloadLocation: bad, env });
      assert.equal(result.tracked, false);
      assert.equal(result.error, "INVALID_DOWNLOAD_URL");
    }
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("SSRF: allowed download endpoint is fetched with auth, redirects not followed", async () => {
  const originalFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, json: async () => ({ url: "https://images.unsplash.com/photo-1" }) };
  };
  try {
    const result = await unsplashAdapter.recordDownload({
      downloadLocation: "https://api.unsplash.com/photos/abc/download",
      env,
    });
    assert.equal(result.tracked, true);
    assert.equal(seen.init.redirect, "manual");
    assert.match(seen.init.headers.Authorization, /^Client-ID /);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Imgix: grid preview w400 q60 auto=format, original w1600, ixid kept", () => {
  const wallpaper = normalizeUnsplashPhoto({
    id: "abc123",
    width: 3000,
    height: 4500,
    urls: { raw: "https://images.unsplash.com/photo-1?ixid=XYZ&ixlib=rb-4.0.3" },
    user: { name: "A", links: { html: "https://unsplash.com/@a" } },
    links: { download_location: "https://api.unsplash.com/photos/abc123/download" },
    tags: [],
  });
  assert.ok(wallpaper);
  const preview = new URL(wallpaper.source.previewUrl);
  assert.equal(preview.searchParams.get("w"), "400");
  assert.equal(preview.searchParams.get("q"), "60");
  assert.equal(preview.searchParams.get("auto"), "format");
  assert.equal(preview.searchParams.get("ixid"), "XYZ");
  const original = new URL(wallpaper.source.originalUrl);
  assert.equal(original.searchParams.get("w"), "1600");
  assert.equal(original.searchParams.get("ixid"), "XYZ");
});

test("Imgix: non-Unsplash raw host is not rewritten; bad download_location dropped", () => {
  const wallpaper = normalizeUnsplashPhoto({
    id: "abc123",
    width: 3000,
    height: 4500,
    urls: {
      raw: "https://evil.example/photo-1?ixid=XYZ",
      small: "https://images.unsplash.com/photo-1?w=400",
      full: "https://images.unsplash.com/photo-1?w=2000",
    },
    user: { name: "A", links: { html: "https://unsplash.com/@a" } },
    links: { download_location: "https://evil.example/steal" },
    tags: [],
  });
  assert.ok(wallpaper);
  assert.equal(wallpaper.source.previewUrl, "https://images.unsplash.com/photo-1?w=400");
  assert.equal(wallpaper.source.downloadUrl, wallpaper.source.originalUrl);
});
