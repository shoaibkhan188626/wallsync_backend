import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import {
  articProxyUrl,
  isValidArticImageId,
} from "../src/modules/providers/artic/articAdapter.js";
import { thumbnailUrlFor } from "../src/modules/color/dominantColor.js";
import {
  clearOpenverseTokenCache,
  openverseAuthHeaders,
} from "../src/modules/providers/openverse/openverseAdapter.js";

const IMAGE_ID = "fec5d023-0b46-45df-eb57-cbf64e24121d";

test("artic proxy: URL shape, env override, id validation", () => {
  assert.equal(
    articProxyUrl(IMAGE_ID, 843),
    `https://wallsync-api.shoaibkhan.workers.dev/img/artic/${IMAGE_ID}/843.jpg`,
  );
  assert.equal(
    articProxyUrl(IMAGE_ID, 1686, { PUBLIC_BASE_URL: "https://staging.example/" }),
    `https://staging.example/img/artic/${IMAGE_ID}/1686.jpg`,
  );
  assert.equal(isValidArticImageId(IMAGE_ID), true);
  assert.equal(isValidArticImageId("../../etc/passwd"), false);
  assert.equal(isValidArticImageId(""), false);
  assert.equal(
    thumbnailUrlFor({
      source: { previewUrl: articProxyUrl(IMAGE_ID, 843) },
    }),
    articProxyUrl(IMAGE_ID, 128),
  );
});

test("artic proxy route: rejects bad id/width without fetching upstream", async () => {
  for (const path of [
    "/img/artic/../../etc/843.jpg",
    `/img/artic/${IMAGE_ID}/999.jpg`,
    `/img/artic/${IMAGE_ID}/843.png`,
    "/img/artic/ab/843.jpg",
  ]) {
    const response = await app.request(path);
    assert.equal(response.status, 404, path);
  }
});

test("openverse auth: anonymous without credentials", async () => {
  clearOpenverseTokenCache();
  assert.deepEqual(await openverseAuthHeaders({}), {});
  assert.deepEqual(
    await openverseAuthHeaders({ OPENVERSE_CLIENT_ID: "only-id" }),
    {},
  );
});

test("openverse auth: token exchange, caching, anonymous fallback", async () => {
  clearOpenverseTokenCache();
  const env = {
    OPENVERSE_CLIENT_ID: "cid",
    OPENVERSE_CLIENT_SECRET: "secret",
  };
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls += 1;
    assert.equal(url, "https://api.openverse.org/v1/auth_tokens/token/");
    assert.equal(options.method, "POST");
    const body = new URLSearchParams(options.body);
    assert.equal(body.get("grant_type"), "client_credentials");
    assert.equal(body.get("client_id"), "cid");
    return {
      ok: true,
      json: async () => ({ access_token: "tok123", expires_in: 36000 }),
    };
  };
  assert.deepEqual(await openverseAuthHeaders(env, { fetchImpl }), {
    Authorization: "Bearer tok123",
  });
  // Second call inside the TTL is served from cache.
  assert.deepEqual(await openverseAuthHeaders(env, { fetchImpl }), {
    Authorization: "Bearer tok123",
  });
  assert.equal(calls, 1);

  clearOpenverseTokenCache();
  const failing = async () => ({ ok: false, status: 401 });
  assert.deepEqual(await openverseAuthHeaders(env, { fetchImpl: failing }), {});
});

test("openverse auth: KV-cached token avoids exchange (egress 429)", async () => {
  clearOpenverseTokenCache();
  const env = {
    OPENVERSE_CLIENT_ID: "cid",
    OPENVERSE_CLIENT_SECRET: "secret",
    CACHE: {
      get: async (key, type) => {
        assert.equal(key, "openverse:token:v1");
        assert.equal(type, "json");
        return { token: "kvtok", expiresAt: Date.now() + 3600_000 };
      },
      put: async () => { throw new Error("must not put on KV hit"); },
    },
  };
  const fetchImpl = async () => { throw new Error("must not exchange on KV hit"); };
  assert.deepEqual(await openverseAuthHeaders(env, { fetchImpl }), {
    Authorization: "Bearer kvtok",
  });
  clearOpenverseTokenCache();
});
