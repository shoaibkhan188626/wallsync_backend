import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import app from "../src/index.js";
import { getWallpaperByExternalId } from "../src/infrastructure/database/d1Client.js";
import { openverseAdapter } from "../src/modules/providers/openverse/openverseAdapter.js";

const ctx = { waitUntil: () => {} };

test("schema defaults moderation_status to pending", () => {
  const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
  assert.match(schema, /moderation_status TEXT NOT NULL DEFAULT 'pending'/);
});

test("details read only serves approved rows", async () => {
  let sql = "";
  const env = {
    DB: {
      prepare(query) {
        sql = query;
        return { bind: () => ({ first: async () => null }) };
      },
    },
  };
  assert.equal(await getWallpaperByExternalId(env, "nasa", "abc"), null);
  assert.match(sql, /moderation_status = 'approved'/);
});

test("request id is minted and echoed", async () => {
  const res = await app.request("/health", {}, {}, ctx);
  assert.match(
    res.headers.get("x-request-id") || "",
    /^[0-9a-f-]{36}$/,
  );
});

test("sane inbound request id is honoured, junk is replaced", async () => {
  const ok = await app.request(
    "/health",
    { headers: { "x-request-id": "client-123" } },
    {},
    ctx,
  );
  assert.equal(ok.headers.get("x-request-id"), "client-123");
  const junk = await app.request(
    "/health",
    { headers: { "x-request-id": "bad id with spaces!" } },
    {},
    ctx,
  );
  assert.notEqual(junk.headers.get("x-request-id"), "bad id with spaces!");
});

test("openverse explicitly excludes sensitive results", async () => {
  const original = globalThis.fetch;
  let seen = "";
  globalThis.fetch = async (url) => {
    seen = String(url);
    return new Response(JSON.stringify({ results: [] }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    await openverseAdapter.search({ query: "mountain", page: 1, pageSize: 20 });
  } finally {
    globalThis.fetch = original;
  }
  assert.match(seen, /include_sensitive_results=false/);
});
