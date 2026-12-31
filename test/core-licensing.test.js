import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { jsonError, jsonSuccess } from "../src/shared/response.js";
import { normalizeLicense } from "../src/modules/licensing/licenseMapper.js";
import { extractCategories, evaluateWallpaperCandidate } from "../src/modules/moderation/qualityFilter.js";
import { upsertWallpapers } from "../src/infrastructure/database/d1Client.js";

const ctx = { json: (body, status) => ({ body, status }) };

test("jsonError does not crash, with and without details", () => {
  const a = jsonError(ctx, "MISSING_QUERY", "no q", 400);
  assert.equal(a.status, 400); assert.equal(a.body.ok, false);
  assert.equal(a.body.error.code, "MISSING_QUERY");
  assert.equal("details" in a.body.error, false);
  const b = jsonError(ctx, "NOT_FOUND", "gone", 404, { path: "/x" });
  assert.equal(b.status, 404); assert.deepEqual(b.body.error.details, { path: "/x" });
  const c = jsonError(ctx, "INTERNAL_ERROR", "boom", 500);
  assert.equal(c.status, 500);
  assert.equal(jsonSuccess(ctx, []).body.ok, true);
});

test("licence fail-closed allowlist", () => {
  assert.equal(normalizeLicense({ provider: "openverse", rawLicense: "by", rawVersion: "4.0" }).type, "CC BY 4.0");
  assert.equal(normalizeLicense({ provider: "openverse", rawLicense: "by-sa", rawVersion: "3.0" }).type, "CC BY-SA 3.0");
  assert.equal(normalizeLicense({ provider: "wikimedia", rawLicense: "CC BY-SA 2.5" }).type, "CC BY-SA 2.5");
  assert.equal(normalizeLicense({ provider: "wikimedia", rawLicense: "cc-by-2.0" }).type, "CC BY 2.0");
  assert.ok(normalizeLicense({ provider: "openverse", rawLicense: "cc0", rawVersion: "1.0" }).verifiedAt);
  assert.ok(normalizeLicense({ provider: "wikimedia", rawLicense: "Public domain" }));
  for (const bad of [
    { rawLicense: "by-nc", rawVersion: "4.0" },
    { rawLicense: "by-nc-nd", rawVersion: "4.0" },
    { rawLicense: "by-nd", rawVersion: "4.0" },
    { rawLicense: "CC BY-NC-SA 4.0" },
    { rawLicense: "GFDL" },
    { rawLicense: "Wikimedia Commons" },
    { rawLicense: "" }, { rawLicense: null }, {},
    { rawLicense: "by" }, // no version: cannot verify
  ]) assert.equal(normalizeLicense({ provider: "openverse", ...bad }), null, JSON.stringify(bad));
});

const base = (over = {}) => ({
  source: { previewUrl: "https://x/p.jpg", originalUrl: "https://x/o.jpg" },
  license: normalizeLicense({ provider: "openverse", rawLicense: "by", rawVersion: "4.0" }),
  metadata: { title: "Mountain", tags: ["mountain"], width: 1080, height: 1920 },
  ...over,
});

test("quality gate", () => {
  assert.equal(evaluateWallpaperCandidate(base()).approved, true);
  assert.equal(evaluateWallpaperCandidate(base({ metadata: { title: "x", tags: [], width: 100, height: 50 } })).approved, false);
  assert.equal(evaluateWallpaperCandidate(base({ metadata: { title: "x", tags: [], width: 1920, height: 1080 } })).reason, "not_portrait");
  assert.equal(evaluateWallpaperCandidate(base({ metadata: { title: "x", tags: [], width: 400, height: 800 } })).reason, "below_min_resolution");
  assert.equal(evaluateWallpaperCandidate(base({ license: null })).reason, "unverified_license");
  assert.equal(evaluateWallpaperCandidate(base({ metadata: { title: "nsfw art", tags: [], width: 1080, height: 1920 } })).reason, "blocked_keyword");
  const unknown = evaluateWallpaperCandidate(base({ metadata: { title: "Nebula", tags: [], width: null, height: null } }));
  assert.equal(unknown.approved, true); assert.ok(unknown.qualityScore < 1);
});

test("categories map to app shelves only", () => {
  assert.deepEqual(extractCategories(["mountain", "blue sky", "car"]), ["nature", "automotive", "mountains"]);
  assert.deepEqual(extractCategories(["randomtag"]), ["all"]);
  assert.deepEqual(extractCategories([], "space"), ["all"]); // not force-added
  assert.deepEqual(extractCategories([], "space", { explicitFromQuery: true }), ["space"]);
  assert.deepEqual(extractCategories([], "bogus"), ["all"]);
});

test("schema.sql executes in sqlite and upsert binds align", async (t) => {
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  // Apply schema + a full-column insert + conflict update via python sqlite3
  const py = `
import sqlite3, sys
db = sqlite3.connect(":memory:")
db.executescript(sys.stdin.read())
cols = [r[1] for r in db.execute("PRAGMA table_info(wallpapers)")]
assert "attribution_required" in cols and "width" in cols, cols
vals = ["id1","openverse","e1","T","P","https://a","https://p","https://o","https://d","CC BY 4.0","https://l",1,None,None,"unknown","[]","[]","approved",0.5,None]
cols19 = [c for c in cols if c != "created_at"]
db.execute(f"INSERT INTO wallpapers({''.join([]) or ','.join(cols19)}) VALUES ({','.join('?'*len(vals))})", vals)
assert db.execute("select count(*) from wallpapers").fetchone()[0] == 1
print("sqlite ok", len(cols))
`;
  let out;
  try {
    out = execFileSync("python3", ["-c", py], { input: schema, encoding: "utf8" });
  } catch (error) {
    // Windows without Python: python3 is the Microsoft Store stub
    // (exit 9009). The schema check still runs in CI (ubuntu).
    if (error?.code === "ENOENT" || error?.status === 9009) {
      t.skip("python3 not available on this machine");
      return;
    }
    throw error;
  }
  assert.match(out, /sqlite ok/);

  // d1Client: capture statement + binds, assert placeholder count == bind count
  let sql, binds;
  const env = { DB: {
    prepare: (s) => { sql = s; return { bind: (...b) => { binds = b; return b; } }; },
    batch: async () => {},
  }};
  await upsertWallpapers(env, [{
    id: "openverse_1",
    source: { provider: "openverse", externalId: "1", photographer: "P", attributionUrl: "https://a", previewUrl: "https://p", originalUrl: "https://o", downloadUrl: "https://d" },
    license: { type: "CC BY 4.0", url: "https://l", attributionRequired: true },
    metadata: { title: "T", width: null, height: null, orientation: "unknown", categories: ["nature"], tags: [] },
    moderation: { status: "approved", qualityScore: 0.5 },
  }]);
  assert.equal((sql.match(/\?/g) || []).length, binds.length);
  assert.equal(binds.length, 20);
  assert.equal(binds[11], 1); // attribution_required actually bound
  assert.match(sql, /license_type = excluded\.license_type/);
  assert.match(sql, /categories = excluded\.categories/);

  // errors are rethrown, not swallowed
  const badEnv = { DB: { prepare: () => ({ bind: () => ({}) }), batch: async () => { throw new Error("d1 down"); } } };
  await assert.rejects(() => upsertWallpapers(badEnv, [{ id: "x", source: {}, license: {}, metadata: {}, moderation: {} }]), /d1 down/);
  // no DB binding: no-op
  await upsertWallpapers({}, [{ id: "x" }]);
});
