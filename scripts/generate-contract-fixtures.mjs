// Generate cross-repo contract fixtures from the REAL backend
// handlers (src/index.js via app.request) and aggregation —
// never hand-written JSON. Provider HTTP is stubbed at the
// fetch boundary with provider-shaped payloads (Artic), KV is
// an in-memory fake recording puts/TTLs, and colour extraction
// runs for real against a generated JPEG thumbnail.
//
// Usage: npm run fixtures:contract
// Writes test/fixtures/contract/*.json (committed).
//
// Frontend copy path: copy the generated JSON files to the
// WallSync app repo at `__tests__/fixtures/contract/` and
// assert the client parser against them there. Regenerate
// here first, then copy — never hand-edit either copy.
// test/contract-fixtures.test.js regenerates in memory and
// fails if the committed fixtures drift from the handlers.
//
// Only volatile fields normalized: meta.timestamp and
// license.verifiedAt (replaced with a fixed placeholder;
// type/shape unchanged).

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import jpeg from "jpeg-js";
import app from "../src/index.js";
import { clearIsolateColorCache } from "../src/modules/color/dominantColor.js";
import {
  cursorFingerprint,
  encodeTokenCursor,
} from "../src/modules/providers/cursor.js";

const NORMALIZED_TIMESTAMP = "2026-01-01T00:00:00.000Z";

function articPage(page, perPage = 10) {
  const start = (page - 1) * perPage;
  return {
    data: Array.from({ length: perPage }, (_, i) => ({
      id: 1000 + start + i + 1,
      title: `Art ${start + i + 1}`,
      image_id: `img-${start + i + 1}`,
      artist_id: 40610,
      artist_title: "Vincent van Gogh",
      is_public_domain: true,
      thumbnail: { width: 2000, height: 2600 },
      subject_titles: [],
      classification_titles: ["painting"],
    })),
  };
}

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

// Solid light JPEG so real dominant-colour extraction runs and
// honestly rejects every candidate for tone=amoled.
function lightJpeg() {
  const width = 16;
  const height = 16;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data.set([245, 245, 242, 255], i * 4);
  }
  return jpeg.encode({ data, width, height }, 90).data;
}

function fakeKv() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    env: {
      CACHE: {
        get: async (key) => store.get(key) ?? null,
        put: async (key, value, options) => {
          puts.push({ key, ttlSeconds: options?.expirationTtl ?? null });
          store.set(key, value);
        },
      },
    },
  };
}

function recordingCtx() {
  const jobs = [];
  return {
    ctx: {
      waitUntil(promise) {
        jobs.push(Promise.resolve(promise));
      },
      passThroughOnException() {},
    },
    flush: () => Promise.all(jobs),
  };
}

async function request(pathname, env, ctx) {
  const response = await app.request(pathname, {}, env, ctx);
  const body = await response.json();
  normalizeVolatile(body);
  return { status: response.status, body };
}

function normalizeVolatile(value) {
  if (Array.isArray(value)) {
    value.forEach(normalizeVolatile);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if ((key === "timestamp" || key === "verifiedAt") && typeof entry === "string") {
        value[key] = NORMALIZED_TIMESTAMP;
      } else {
        normalizeVolatile(entry);
      }
    }
  }
}

const fixture = (scenario, description, requests, responses, extra = {}) => ({
  scenario,
  description,
  generatedBy: "scripts/generate-contract-fixtures.mjs",
  normalizedFields: ["meta.timestamp", "license.verifiedAt"],
  requests: requests.map((pathname) => ({ method: "GET", path: pathname })),
  responses,
  ...extra,
});

export async function generateContractFixtures() {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  console.error = () => {}; // provider-failure logs are scenario noise
  try {
    const fixtures = {};

    // Feed partial: provider answers page 1, then fails —
    // real items, partial flag, providerWarnings, cursor.
    {
      const kv = fakeKv();
      const { ctx, flush } = recordingCtx();
      globalThis.fetch = async (url) => {
        const page = Number(new URL(String(url)).searchParams.get("page") || 1);
        return page === 1
          ? jsonResponse(articPage(1))
          : jsonResponse({ error: "upstream down" }, 500);
      };
      const pathname = "/v1/discover?provider=artic&pageSize=20";
      const first = await request(pathname, kv.env, ctx);
      await flush();
      fixtures["feed-partial"] = fixture(
        "feed-partial",
        "Discover page cut short by a provider failure after items were collected: partial:true, providerWarnings present, nextCursor resumes the failed provider page.",
        [pathname],
        [first],
      );

      // Cache partial: identical repeat request is served from
      // KV with partial + warnings preserved (never as
      // complete), stored under the short EMPTY TTL.
      globalThis.fetch = async () => {
        throw new Error("cache-partial repeat must not call providers");
      };
      const second = await request(pathname, kv.env, ctx);
      await flush();
      const feedPut = kv.puts.find((put) => put.key.includes(":discover:"));
      fixtures["cache-partial"] = fixture(
        "cache-partial",
        "Repeat of the feed-partial request served from cache: meta.cached:true with partial and providerWarnings preserved; the partial page was stored with the short cache TTL recorded here.",
        [pathname, pathname],
        [first, second],
        { cache: { key: feedPut?.key ?? null, ttlSeconds: feedPut?.ttlSeconds ?? null } },
      );
    }

    // Refresh (WS43) + cache namespace (WS41): first request
    // stores the page under the v6 key; refresh=1 bypasses
    // that cached page (provider payload has moved on) and
    // stores the fresh page under the same key, so the plain
    // repeat after it is served the refreshed page from cache.
    {
      const kv = fakeKv();
      const { ctx, flush } = recordingCtx();
      let providerPage = 1;
      globalThis.fetch = async () => jsonResponse(articPage(providerPage));
      const pathname = "/v1/discover?provider=artic&pageSize=6";
      const first = await request(pathname, kv.env, ctx);
      await flush();
      providerPage = 9;
      const refreshPath = `${pathname}&refresh=1`;
      const refreshed = await request(refreshPath, kv.env, ctx);
      await flush();
      globalThis.fetch = async () => {
        throw new Error("post-refresh repeat must be served from cache");
      };
      const repeat = await request(pathname, kv.env, ctx);
      await flush();
      const feedPut = kv.puts.find((put) => put.key.includes(":discover:"));
      fixtures.refresh = fixture(
        "refresh",
        "refresh=1 bypasses the page-cache read (fresh provider items, meta.cached:false despite a cached page) and stores the fresh page under the same v6-namespaced key recorded here, so the following plain request is meta.cached:true with the refreshed items.",
        [pathname, refreshPath, pathname],
        [first, refreshed, repeat],
        { cache: { key: feedPut?.key ?? null, ttlSeconds: feedPut?.ttlSeconds ?? null } },
      );
    }

    // Empty budget: every candidate's real extracted colour is
    // light, the 24-extraction budget is spent with zero
    // matches — empty page that still advances via cursor.
    {
      clearIsolateColorCache();
      const kv = fakeKv();
      const { ctx, flush } = recordingCtx();
      const thumbnail = lightJpeg();
      globalThis.fetch = async (url) => {
        const parsed = new URL(String(url));
        if (parsed.hostname === "api.artic.edu") {
          return jsonResponse(
            articPage(Number(parsed.searchParams.get("page") || 1)),
          );
        }
        return new Response(thumbnail, {
          headers: { "content-type": "image/jpeg" },
        });
      };
      const pathname = "/v1/discover?provider=artic&pageSize=20&tone=amoled";
      const response = await request(pathname, kv.env, ctx);
      await flush();
      fixtures["empty-budget"] = fixture(
        "empty-budget",
        "Tone-filtered page where the colour-extraction budget is spent with zero matches: data is empty, partial:true, stopReason:'budget', hasMore:true and nextCursor advances append to the unexamined candidates.",
        [pathname],
        [response],
      );
    }

    // Photographer: first page plus cursor continuation —
    // disjoint items, page advances, identity in data+meta.
    {
      const kv = fakeKv();
      const { ctx, flush } = recordingCtx();
      globalThis.fetch = async (url) =>
        jsonResponse(
          articPage(Number(new URL(String(url)).searchParams.get("page") || 1)),
        );
      const firstPath = "/v1/photographers/artic/40610/wallpapers?pageSize=6";
      const first = await request(firstPath, kv.env, ctx);
      await flush();
      const cursor = first.body.meta.nextCursor;
      const secondPath =
        `/v1/photographers/artic/40610/wallpapers?pageSize=6` +
        `&cursor=${encodeURIComponent(cursor)}`;
      const second = await request(secondPath, kv.env, ctx);
      await flush();
      fixtures.photographer = fixture(
        "photographer",
        "Photographer works page 1 and its cursor continuation (page 2, disjoint items). The cursor is fingerprint-bound to provider + photographer id + pageSize.",
        [firstPath, secondPath],
        [first, second],
      );
    }

    // Oversized cursor: distinct CURSOR_TOO_LARGE error code.
    {
      const { ctx } = recordingCtx();
      globalThis.fetch = async () => {
        throw new Error("oversized cursor must be rejected before providers");
      };
      const pathname =
        `/v1/discover?provider=artic&cursor=v1.${"a".repeat(40000)}.abc`;
      const response = await request(pathname, {}, ctx);
      fixtures["oversized-cursor-error"] = fixture(
        "oversized-cursor-error",
        "Cursor longer than limits.maxCursorLength (8192 inline limit, advertised by /v1/config) is a 400 with the distinct CURSOR_TOO_LARGE code, not INVALID_CURSOR, with a recoverable restart signal in error.details.",
        [pathname],
        [response],
      );
    }

    // Complete provider failure: every provider down, nothing
    // collected — explicit failure, not progress/partial.
    {
      const kv = fakeKv();
      const { ctx, flush } = recordingCtx();
      globalThis.fetch = async () =>
        jsonResponse({ error: "upstream down" }, 500);
      const pathname = "/v1/discover?provider=artic&pageSize=20";
      const response = await request(pathname, kv.env, ctx);
      await flush();
      fixtures["all-providers-failed"] = fixture(
        "all-providers-failed",
        "Every attempted provider failed outright and nothing was collected: data empty, allProvidersFailed:true, stopReason:'provider-failure', hasMore:false, nextCursor:null and NO partial flag — a failure to retry with the same request, not progress or a partial success.",
        [pathname],
        [response],
      );
    }

    // Expired token cursor vs KV read failure: restart signal
    // (400 CURSOR_EXPIRED) vs retry signal (503
    // CURSOR_STORE_UNAVAILABLE, keep the cursor).
    {
      const fingerprint = cursorFingerprint({
        mode: "popular", provider: "artic", pageSize: 20,
      });
      const cursor = encodeTokenCursor({
        token: "0123456789abcdef0123456789abcdef",
        fingerprint,
        seg: 2,
      });
      const pathname =
        `/v1/discover?provider=artic&cursor=${encodeURIComponent(cursor)}`;
      globalThis.fetch = async () => {
        throw new Error("cursor errors must be rejected before providers");
      };
      const expiredKv = fakeKv();
      const expiredCtx = recordingCtx();
      const expired = await request(pathname, expiredKv.env, expiredCtx.ctx);
      fixtures["cursor-expired"] = fixture(
        "cursor-expired",
        "Server-side token cursor whose KV state has expired: 400 CURSOR_EXPIRED with error.details {recoverable:true, restart:true, retryable:false, action:'restart-feed'} — discard the cursor and restart from page 1, never silently continue.",
        [pathname],
        [expired],
      );

      const failingKvEnv = {
        CACHE: {
          get: async () => { throw new Error("KV unavailable"); },
          put: async () => {},
        },
      };
      const failingCtx = recordingCtx();
      const unavailable = await request(pathname, failingKvEnv, failingCtx.ctx);
      fixtures["cursor-store-unavailable"] = fixture(
        "cursor-store-unavailable",
        "KV read failure resolving a token cursor: 503 CURSOR_STORE_UNAVAILABLE with error.details {recoverable:true, restart:false, retryable:true, action:'retry'} — keep the cursor and retry the same request; not expiry, not an empty page, not a restart.",
        [pathname],
        [unavailable],
      );
    }

    return fixtures;
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const fixtures = await generateContractFixtures();
  const outDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "test",
    "fixtures",
    "contract",
  );
  await mkdir(outDir, { recursive: true });
  for (const [name, data] of Object.entries(fixtures)) {
    const file = path.join(outDir, `${name}.json`);
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
    console.log(`wrote ${path.relative(process.cwd(), file)}`);
  }
}
