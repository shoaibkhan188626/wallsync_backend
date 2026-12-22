import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";
import { normalizeUrlKey, interleaveBuckets } from "../src/modules/providers/interleave.js";
import { nasaItemLicense, normalizeLicense } from "../src/modules/licensing/licenseMapper.js";
import { mapNasaItem } from "../src/modules/providers/nasa/nasaAdapter.js";
import { upsertWallpapers, getWallpaperByExternalId } from "../src/infrastructure/database/d1Client.js";

const ctx = { waitUntil() {} };

test("config: providerDetails reports unconfigured providers unavailable, no secrets", async () => {
  const res = await app.request("/v1/config", {}, {}, ctx);
  const body = await res.json();
  const details = body.data.providerDetails;
  assert.ok(Array.isArray(details));
  const smithsonian = details.find((p) => p.id === "smithsonian");
  assert.deepEqual(smithsonian, { id: "smithsonian", enabled: false, available: false });
  const nasa = details.find((p) => p.id === "nasa");
  assert.equal(nasa.available, true);
  assert.ok(!JSON.stringify(details).match(/key|token|secret/i));
});

test("aggregate: explicitly selected unconfigured provider warns instead of empty success", async () => {
  const result = await aggregateFromProviders({ env: {}, provider: "smithsonian", page: 1, pageSize: 20 });
  assert.equal(result.items.length, 0);
  assert.equal(result.partial, false, "unconfigured provider is a failure, not partial success");
  assert.equal(result.stopReason, "provider-failure");
  assert.equal(result.allProvidersFailed, true);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.errors, [{ provider: "smithsonian", message: "Provider not configured" }]);
});

test("pagination: consecutive app pages use disjoint provider windows (no repeats)", async () => {
  const calls = [];
  const impl = async ({ page, pageSize }) => {
    calls.push(page);
    const start = (page - 1) * pageSize;
    // 50% gate attrition forces backfill into later provider pages.
    return Array.from({ length: pageSize }, (_, i) => start + i)
      .filter((i) => i % 2 === 0)
      .map((i) => ({ id: `x_${i}`, source: { provider: "stub", previewUrl: `https://e.com/${i}.jpg` }, metadata: {} }));
  };
  const adapter = { name: "stub", search: impl, getPopular: impl };
  const p1 = await aggregateFromProviders({ env: {}, mode: "search", query: "q", page: 1, pageSize: 20, adaptersOverride: [adapter] });
  const p2 = await aggregateFromProviders({ env: {}, mode: "search", query: "q", page: 2, pageSize: 20, adaptersOverride: [adapter] });
  const ids1 = new Set(p1.items.map((i) => i.id));
  assert.ok(p2.items.every((i) => !ids1.has(i.id)), "page 2 repeats page 1 items");
});

test("url dedup: distinct query ids and path case are not merged; rendition params are", () => {
  assert.notEqual(normalizeUrlKey("https://cdn.e.com/img?id=1"), normalizeUrlKey("https://cdn.e.com/img?id=2"));
  assert.notEqual(normalizeUrlKey("https://cdn.e.com/ImgA.jpg"), normalizeUrlKey("https://cdn.e.com/imga.jpg"));
  assert.equal(
    normalizeUrlKey("https://cdn.e.com/a.jpg?w=200&q=80"),
    normalizeUrlKey("https://cdn.e.com/a.jpg?w=800"),
  );
  const mk = (id, url) => ({ id, source: { originalUrl: url } });
  const pool = interleaveBuckets([[mk("a", "https://cdn.e.com/img?id=1")], [mk("b", "https://cdn.e.com/img?id=2")]]);
  assert.equal(pool.length, 2);
});

test("nasa: no blanket public domain; third-party markers fail closed", () => {
  assert.equal(normalizeLicense({ provider: "nasa" }), null);
  assert.ok(nasaItemLicense({ nasa_id: "1", center: "GSFC", photographer: "NASA" }));
  assert.equal(nasaItemLicense({ nasa_id: "1" }), null); // no center
  assert.equal(nasaItemLicense({ nasa_id: "1", center: "GSFC", description: "Copyright ESA/Hubble" }), null);
  assert.equal(nasaItemLicense({ nasa_id: "1", center: "GSFC", photographer: "Credit: ESA" }), null);
  const item = {
    data: [{ nasa_id: "1", title: "Nebula", center: "GSFC", description: "© ESA" }],
    links: [{ rel: "canonical", render: "image", href: "https://images-assets.nasa.gov/image/1/1~orig.jpg" }],
  };
  assert.equal(mapNasaItem(item), null);
});

test("d1 upsert: moderation preserved in SQL and metadata_json round-trips", async () => {
  let sql = "";
  let bound = null;
  const env = {
    DB: {
      prepare(q) {
        sql = q;
        const stmt = {
          bind(...args) { if (args.length > 2) bound = args; return stmt; },
          async first() {
            return {
              id: "nasa_1", provider: "nasa", external_id: "1", title: "T",
              photographer: "NASA", attribution_url: "https://e.com/a",
              preview_url: "https://e.com/p.jpg", original_url: "https://e.com/o.jpg",
              download_url: null, license_type: "Public Domain (NASA)", license_url: null,
              attribution_required: 0, width: 100, height: 200, orientation: "portrait",
              categories: "[]", tags: "[]", moderation_status: "approved", quality_score: 1,
              metadata_json: bound[bound.length - 1],
            };
          },
        };
        return stmt;
      },
      async batch() {},
    },
  };
  await upsertWallpapers(env, [{
    id: "nasa_1",
    source: { provider: "nasa", externalId: "1", previewUrl: "https://e.com/p.jpg", originalUrl: "https://e.com/o.jpg", photographer: "NASA", photographerInfo: { id: "NASA", name: "NASA", profileUrl: null, avatarUrl: null, support: "search" }, sourceUrl: "https://e.com/s" },
    license: { type: "Public Domain (NASA)", url: null, attributionRequired: false, commercialUse: true, redistributionAllowed: true, verifiedAt: "2026-12-22T00:00:00Z" },
    metadata: { title: "T", width: 100, height: 200, orientation: "portrait", categories: [], tags: [], dominantColor: "#112233" },
    moderation: { status: "approved", qualityScore: 1, contentClassification: ["space"] },
  }]);
  assert.match(sql, /moderation_status = CASE/);
  assert.match(sql, /wallpapers\.moderation_status/);
  const read = await getWallpaperByExternalId(env, "nasa", "1");
  assert.equal(read.metadata.dominantColor, "#112233");
  assert.equal(read.source.photographerInfo.id, "NASA");
  assert.equal(read.source.sourceUrl, "https://e.com/s");
  assert.deepEqual(read.moderation.contentClassification, ["space"]);
  assert.equal(read.license.commercialUse, true);
});
