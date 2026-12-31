import test from "node:test";
import assert from "node:assert/strict";
import { parsePagination, parseFilters, parseSearchQuery } from "../src/shared/validation.js";
import { createRateLimiter } from "../src/shared/rateLimit.js";
import { fetchJson, buildWallpaper } from "../src/modules/providers/createProvider.js";
import { interleaveAndPaginate } from "../src/modules/providers/providerRegistry.js";
import { extractCategories, evaluateWallpaperCandidate } from "../src/modules/moderation/qualityFilter.js";
import { normalizeLicense } from "../src/modules/licensing/licenseMapper.js";
import { nasaAdapter } from "../src/modules/providers/nasa/nasaAdapter.js";

const q = (obj) => (k) => obj[k];

test("validation: NaN is 400, values clamped, allowlists enforced", () => {
  assert.ok(parsePagination(q({ page: "abc" })).error);
  assert.ok(parsePagination(q({ pageSize: "xyz" })).error);
  assert.deepEqual(parsePagination(q({})), { page: 1, pageSize: 20 });
  assert.deepEqual(parsePagination(q({ page: "9999", pageSize: "9999" })), { page: 100, pageSize: 40 });
  assert.deepEqual(parsePagination(q({ page: "0", pageSize: "1" })), { page: 1, pageSize: 6 });
  assert.ok(parseFilters(q({ provider: "bogus" })).error);
  assert.ok(parseFilters(q({ category: "bogus" })).error);
  assert.deepEqual(parseFilters(q({ provider: "NASA", category: "Nature" })), { provider: "nasa", category: "nature" });
  assert.ok(parseSearchQuery(q({ q: "x".repeat(101) })).error);
  assert.equal(parseSearchQuery(q({ q: "  nebula " })).q, "nebula");
});

test("rate limiter fixed window", () => {
  const limiter = createRateLimiter({ limit: 2, windowMs: 60000 });
  const t0 = 60000 * 10;
  assert.equal(limiter.check("1.2.3.4", t0).allowed, true);
  assert.equal(limiter.check("1.2.3.4", t0 + 1).allowed, true);
  const blocked = limiter.check("1.2.3.4", t0 + 2);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);
  assert.equal(limiter.check("5.6.7.8", t0 + 2).allowed, true);
  assert.equal(limiter.check("1.2.3.4", t0 + 60000).allowed, true);
});

test("fetchJson retries once on 429/5xx, names provider, no body leak", async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 429, headers: { get: () => "0" } };
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: 1 }) };
  };
  const out = await fetchJson("nasa", "https://example.test", { fetchImpl: flaky, sleepImpl: async () => {} });
  assert.deepEqual(out, { ok: 1 }); assert.equal(calls, 2);

  let calls2 = 0;
  const down = async () => { calls2 += 1; return { ok: false, status: 503, headers: { get: () => null } }; };
  await assert.rejects(
    () => fetchJson("openverse", "https://example.test", { fetchImpl: down, sleepImpl: async () => {} }),
    /openverse API error: HTTP 503/,
  );
  assert.equal(calls2, 2);

  const notFound = async () => ({ ok: false, status: 404, headers: { get: () => null } });
  await assert.rejects(
    () => fetchJson("wikimedia", "https://example.test", { fetchImpl: notFound, sleepImpl: async () => {} }),
    /wikimedia API error: HTTP 404/,
  );
});

test("pagination slice, hasMore, cross-provider dedupe", () => {
  const item = (id, url) => ({ id, source: { originalUrl: url } });
  const buckets = [
    [item("a_1", "https://x/1.jpg?w=900"), item("a_2", "https://x/2.jpg")],
    [item("b_1", "https://x/1.jpg"), item("b_2", "https://y/3.jpg")],
  ];
  const page = interleaveAndPaginate(buckets, 2);
  assert.equal(page.items.length, 2);
  assert.equal(page.hasMore, true); // 3 unique in hand, page of 2
  const all = interleaveAndPaginate(buckets, 20);
  assert.equal(all.items.length, 3); // same image via two providers deduped
  assert.equal(all.hasMore, false);
});

test("word-boundary classification and blocked keywords", () => {
  assert.deepEqual(extractCategories(["season", "card", "start"]), ["all"]);
  assert.deepEqual(extractCategories(["sea", "car", "star"]), ["nature", "space", "automotive", "ocean"]);
  const license = normalizeLicense({ provider: "openverse", rawLicense: "by", rawVersion: "4.0" });
  const mk = (title, width = 1080, height = 1920) => ({
    source: { previewUrl: "https://x/p.jpg" }, license,
    metadata: { title, tags: [], width, height },
  });
  assert.equal(evaluateWallpaperCandidate(mk("Iconic mountain")).approved, true);
  assert.equal(evaluateWallpaperCandidate(mk("App icon")).reason, "blocked_keyword");
  assert.equal(evaluateWallpaperCandidate(mk("Square", 1440, 1440)).reason, "not_portrait");
});

test("buildWallpaper rejects unverified licence, square orientation honest", () => {
  const license = normalizeLicense({ provider: "openverse", rawLicense: "by", rawVersion: "4.0" });
  assert.equal(buildWallpaper({
    id: "x_1", source: { previewUrl: "https://x/p.jpg" }, license: null,
    metadata: { title: "t", categories: [], width: 1080, height: 1920, tags: [] },
  }), null);
  const ok = buildWallpaper({
    id: "x_2", source: { previewUrl: "https://x/p.jpg" }, license,
    metadata: { title: "Mountain", categories: ["nature"], width: 1080, height: 1920, tags: [] },
  });
  assert.equal(ok.metadata.orientation, "portrait");
  assert.equal(ok.moderation.status, "approved");
});

test("honest recordDownload for non-Unsplash providers", async () => {
  const result = await nasaAdapter.recordDownload();
  assert.equal(result.tracked, false);
  assert.equal(result.provider, "nasa");
  assert.ok(result.reason);
});
