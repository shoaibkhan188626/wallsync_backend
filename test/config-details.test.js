import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { aggregateFromProviders } from "../src/modules/providers/providerRegistry.js";

const ctx = { waitUntil: () => {} };

test("GET /v1/config exposes the client contract", async () => {
  const res = await app.request("/v1/config", {}, {}, ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.ok(body.data.providers.includes("unsplash"));
  assert.ok(body.data.categories.includes("nature"));
  assert.ok(body.data.tones.includes("amoled"));
  assert.ok(body.data.colors.includes("blue"));
  assert.equal(body.data.limits.maxPageSize, 40);
  assert.match(res.headers.get("cache-control") || "", /max-age=300/);
  assert.ok(res.headers.get("etag"));
});

test("ETag revalidation returns 304", async () => {
  const first = await app.request("/v1/config", {}, {}, ctx);
  const etag = first.headers.get("etag");
  const second = await app.request(
    "/v1/config",
    { headers: { "if-none-match": etag } },
    {},
    ctx,
  );
  assert.equal(second.status, 304);
});

test("details: unknown provider 400, uncatalogued wallpaper honest 404", async () => {
  const bad = await app.request("/v1/wallpapers/nope/123", {}, {}, ctx);
  assert.equal(bad.status, 400);
  const missing = await app.request("/v1/wallpapers/nasa/nope", {}, {}, ctx);
  assert.equal(missing.status, 404);
  const body = await missing.json();
  assert.equal(body.error.code, "NOT_FOUND");
});

test("details: served from D1 catalogue row", async () => {
  const row = {
    id: "nasa_abc",
    provider: "nasa",
    external_id: "abc",
    title: "Nebula",
    photographer: "NASA",
    attribution_url: "https://example.com/abc",
    preview_url: "https://example.com/p.jpg",
    original_url: "https://example.com/o.jpg",
    download_url: null,
    license_type: "Public domain",
    license_url: null,
    attribution_required: 0,
    width: 1080,
    height: 1920,
    orientation: "portrait",
    categories: '["space"]',
    tags: "[]",
    moderation_status: "approved",
    quality_score: 0.9,
  };
  const env = {
    DB: {
      prepare: () => ({ bind: () => ({ first: async () => row }) }),
    },
  };
  const res = await app.request("/v1/wallpapers/nasa/abc", {}, env, ctx);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.data.id, "nasa_abc");
  assert.equal(body.data.metadata.dominantColor, null);
  assert.equal(body.data.source.photographerInfo.support, "unsupported");
});

test("aggregate deps object carries test seams", async () => {
  const item = {
    id: "fake_1",
    source: { provider: "fake", externalId: "1", previewUrl: "https://e.com/p.jpg", originalUrl: "https://e.com/o.jpg" },
    license: { type: "CC0", url: null, attributionRequired: false, verifiedAt: null },
    metadata: { title: "x", categories: [], tags: [], width: 1080, height: 1920, orientation: "portrait", dominantColor: null },
    moderation: { status: "approved", qualityScore: 1, contentClassification: [] },
  };
  const adapter = {
    name: "fake",
    getPopular: async () => [item],
    search: async () => [item],
  };
  const result = await aggregateFromProviders({
    env: {},
    pageSize: 6,
    deps: { adapters: [adapter], deadlineMs: 1000 },
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.hasMore, false);
});
