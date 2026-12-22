import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import {
  aggregateFromProviders,
  getPhotographerWallpapers,
} from "../src/modules/providers/aggregate.js";
import { filterPoolByToneColor } from "../src/modules/providers/colorFilter.js";
import { clearIsolateColorCache } from "../src/modules/color/dominantColor.js";

// WS20–WS23: continuation-cursor aggregation, deferred-item
// preservation, remote-only colour budget with resume, and
// explicit search stop reasons.

const ctx = { waitUntil() {} };
const ids = (r) => r.items.map((i) => i.id);

const mk = (provider, n, { title = `Photo ${n}`, color = null } = {}) => ({
  id: `${provider}_${n}`,
  source: {
    provider,
    photographer: "Someone",
    previewUrl: `https://e.com/${provider}/${n}.jpg`,
    originalUrl: `https://e.com/${provider}/${n}.jpg`,
  },
  metadata: { title, tags: [], categories: [], dominantColor: color },
});

// Adapter honouring provider page/pageSize like a real upstream.
const paging = (name, total, optsFor = () => ({})) => {
  const impl = async ({ page, pageSize }) => {
    const start = (page - 1) * pageSize;
    return Array.from(
      { length: Math.max(0, Math.min(pageSize, total - start)) },
      (_, i) => mk(name, start + i + 1, optsFor(start + i + 1)),
    );
  };
  return { name, search: impl, getPopular: impl };
};

// Adapter whose upstream caps each page at 10 regardless of ask.
const catalogue = (name, total, optsFor = () => ({})) => {
  const calls = [];
  const impl = async ({ page }) => {
    calls.push(page);
    const start = (page - 1) * 10;
    return Array.from(
      { length: Math.max(0, Math.min(10, total - start)) },
      (_, i) => mk(name, start + i + 1, optsFor(start + i + 1)),
    );
  };
  return { name, search: impl, getPopular: impl, calls };
};

async function followCursor(first, next, maxPages = 10) {
  const pages = [first];
  let cursor = first.nextCursor;
  while (cursor && pages.length < maxPages) {
    const page = await next(cursor);
    pages.push(page);
    cursor = page.nextCursor;
  }
  return pages;
}

async function silence(fn) {
  const orig = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = orig; }
}

for (const pageSize of [8, 20, 50]) {
  test(`cursor continuity pageSize ${pageSize}: 4+ pages, no skip/dupe`, async () => {
    const adapters = ["a", "b", "c"].map((name) => paging(name, 90));
    const first = await aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", page: 1, pageSize,
      adaptersOverride: adapters,
    });
    assert.equal(first.items.length, pageSize);
    assert.equal(first.hasMore, true);
    assert.equal(first.stopReason, "depth-limit");
    assert.equal(typeof first.nextCursor, "string");
    const pages = await followCursor(first, (cursor) =>
      aggregateFromProviders({
        env: {}, mode: "popular", provider: "all", pageSize, cursor,
        adaptersOverride: adapters,
      }), 4);
    assert.equal(pages.length, 4);
    assert.deepEqual(pages.map((p) => p.page), [1, 2, 3, 4]);
    const union = pages.flatMap(ids);
    assert.equal(union.length, pageSize * 4);
    assert.equal(new Set(union).size, union.length, "no duplicates");
    for (const name of ["a", "b", "c"]) {
      const mine = union
        .filter((id) => id.startsWith(`${name}_`))
        .map((id) => Number(id.split("_")[1]));
      assert.deepEqual(
        mine,
        Array.from({ length: mine.length }, (_, i) => i + 1),
        `${name} sequence gap-free`,
      );
    }
  });
}

test("cursor pages match cursor-less page-param pages", async () => {
  const adapters = () => ["a", "b"].map((name) => paging(name, 60));
  const byPage = [];
  for (const page of [1, 2, 3]) {
    byPage.push(await aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", page, pageSize: 20,
      adaptersOverride: adapters(),
    }));
  }
  const shared = adapters();
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", page: 1, pageSize: 20,
    adaptersOverride: shared,
  });
  const byCursor = await followCursor(first, (cursor) =>
    aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", pageSize: 20, cursor,
      adaptersOverride: shared,
    }), 3);
  assert.deepEqual(byCursor.map(ids), byPage.map(ids));
});

test("museum deferred items lead later cursor pages, none lost", async () => {
  const photo = paging("unsplash", 3);
  const museum = paging("artic", 30);
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 20,
    adaptersOverride: [museum, photo],
  });
  assert.equal(first.items.length, 4); // 3 photo + 1 museum (25% cap)
  assert.equal(first.hasMore, true);
  const pages = await followCursor(first, (cursor) =>
    aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", pageSize: 20, cursor,
      adaptersOverride: [museum, photo],
    }));
  const museumSeen = pages.flatMap(ids).filter((id) => id.startsWith("artic_"));
  assert.deepEqual(
    museumSeen,
    Array.from({ length: 30 }, (_, i) => `artic_${i + 1}`),
  );
  const last = pages[pages.length - 1];
  assert.equal(last.hasMore, false);
  assert.equal(last.stopReason, "exhausted");
  assert.equal(last.nextCursor, null);
  assert.equal(new Set(pages.flatMap(ids)).size, 33);
});

test("filtered cursor continuity: low tone yield, pageSize 8 and 50", async () => {
  for (const pageSize of [8, 50]) {
    const adapter = catalogue("stub", 900, (n) => ({
      color: n % 5 === 0 ? "#101010" : "#f5f5f2",
    }));
    const first = await aggregateFromProviders({
      env: {}, mode: "popular", pageSize, tone: "amoled",
      adaptersOverride: [adapter],
    });
    assert.equal(first.items.length, pageSize);
    const pages = await followCursor(first, (cursor) =>
      aggregateFromProviders({
        env: {}, mode: "popular", pageSize, tone: "amoled", cursor,
        adaptersOverride: [adapter],
      }), 3);
    const nums = pages.flatMap(ids).map((id) => Number(id.split("_")[1]));
    assert.deepEqual(
      nums,
      Array.from({ length: pageSize * 3 }, (_, i) => (i + 1) * 5),
      `pageSize ${pageSize} matched sequence gap-free`,
    );
  }
});

test("search+tone cursor continuity: relevance and tone both preserved", async () => {
  // Relevant mountains interleaved with irrelevant items; only
  // every 4th mountain is amoled. Deferred matches must lead
  // the next page, not be re-derived or dropped.
  const adapter = catalogue("stub", 800, (n) => ({
    title: n % 2 === 0 ? "Mountain lake" : "Concert wall",
    color: n % 8 === 0 ? "#101010" : "#f5f5f2",
  }));
  const first = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", pageSize: 20,
    tone: "amoled", adaptersOverride: [adapter],
  });
  assert.equal(first.items.length, 20);
  const pages = await followCursor(first, (cursor) =>
    aggregateFromProviders({
      env: {}, mode: "search", query: "mountain", pageSize: 20,
      tone: "amoled", cursor, adaptersOverride: [adapter],
    }), 3);
  const nums = pages.flatMap(ids).map((id) => Number(id.split("_")[1]));
  assert.deepEqual(
    nums,
    Array.from({ length: 60 }, (_, i) => (i + 1) * 8),
  );
});

test("search depth-limit: empty first page resumes to deep matches", async () => {
  // Matches start at 301, beyond one request's probing depth
  // (25 provider pages x 10). That is depth-limit with a cursor,
  // not a false-empty exhausted result.
  const adapter = catalogue("stub", 400, (n) => ({
    title: n <= 300 ? "Concert wall" : "Mountain lake",
  }));
  const first = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.deepEqual(first.items, []);
  assert.equal(first.stopReason, "depth-limit");
  assert.equal(first.hasMore, true);
  assert.equal(typeof first.nextCursor, "string");

  const second = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", pageSize: 20,
    cursor: first.nextCursor, adaptersOverride: [adapter],
  });
  assert.equal(second.items.length, 20);
  assert.equal(second.items[0].id, "stub_301");
  assert.equal(second.page, 2);
});

test("search exhausted: honest empty, no cursor", async () => {
  const adapter = catalogue("stub", 50, () => ({ title: "Concert wall" }));
  const result = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", pageSize: 20,
    adaptersOverride: [adapter],
  });
  assert.deepEqual(result.items, []);
  assert.equal(result.stopReason, "exhausted");
  assert.equal(result.hasMore, false);
  assert.equal(result.nextCursor, null);
});

test("deadline stopReason and cursor resume after recovery", async () => {
  let hangOnce = true;
  const adapter = {
    name: "slow",
    search: async ({ page, signal }) => {
      if (page === 1) {
        return Array.from({ length: 11 }, (_, i) =>
          mk("slow", i + 1, { title: "Mountain lake" }));
      }
      if (hangOnce) {
        hangOnce = false;
        await new Promise((resolve) => {
          signal?.addEventListener("abort", resolve, { once: true });
          setTimeout(resolve, 30000).unref?.();
        });
        throw Object.assign(new Error("aborted"), { name: "AbortError" });
      }
      if (page === 2) {
        return Array.from({ length: 10 }, (_, i) =>
          mk("slow", i + 12, { title: "Mountain lake" }));
      }
      return [];
    },
    getPopular: async () => [],
  };
  const first = await silence(() => aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", pageSize: 20,
    deadlineMs: 250, adaptersOverride: [adapter],
  }));
  assert.equal(first.items.length, 11);
  assert.equal(first.partial, true);
  assert.equal(first.stopReason, "deadline");
  assert.equal(first.hasMore, true);
  assert.equal(typeof first.nextCursor, "string");

  const second = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", pageSize: 20,
    cursor: first.nextCursor, adaptersOverride: [adapter],
  });
  assert.deepEqual(
    ids(second),
    Array.from({ length: 10 }, (_, i) => `slow_${i + 12}`),
  );
  assert.equal(new Set([...ids(first), ...ids(second)]).size, 21);
});

test("colour budget: cached colours are free, only remote counts", async () => {
  // KV-cached colours for every item: zero remote extractions,
  // populateColor never called, page fills past the remote cap.
  let populateCalls = 0;
  const env = {
    CACHE: {
      get: async () => JSON.stringify({ color: "#101010" }),
      put: async () => {},
    },
  };
  const pool = Array.from({ length: 60 }, (_, i) => mk("stub", i + 1));
  const filtered = await filterPoolByToneColor(pool, {
    tone: "amoled",
    pageSize: 20,
    env,
    populateColor: async () => { populateCalls += 1; return "#101010"; },
  });
  assert.equal(populateCalls, 0);
  assert.equal(filtered.colorStats.extractions, 0);
  assert.equal(filtered.colorStats.remoteExtractions, 0);
  assert.ok(filtered.colorStats.cached >= 21);
  assert.equal(filtered.items.length, 20);
  assert.equal(filtered.hasMore, true);
  assert.ok(filtered.pending.length > 0, "unexamined candidates preserved");

  const adapter = catalogue("stub", 100);
  const result = await aggregateFromProviders({
    env, mode: "popular", pageSize: 20, tone: "amoled",
    adaptersOverride: [adapter],
    populateColor: async () => { populateCalls += 1; return "#101010"; },
  });
  assert.equal(result.items.length, 20);
  assert.equal(result.colorStats.extractions, 0);
  assert.equal(populateCalls, 0);
});

test("colour budget: exhaustion is partial+budget, cursor resumes pending", async () => {
  // Only every 3rd candidate is amoled and every colour needs a
  // remote extraction: 24 extractions yield 8 matches, then the
  // budget stops classification. Pending candidates resume on
  // the next cursor page with a fresh budget — none dropped,
  // none repeated, matched sequence gap-free.
  clearIsolateColorCache();
  const adapter = catalogue("stub", 300);
  let remoteCalls = 0;
  const populateColor = async (item) => {
    remoteCalls += 1;
    const n = Number(item.id.split("_")[1]);
    item.metadata.dominantColor = n % 3 === 0 ? "#101010" : "#f5f5f2";
    return item.metadata.dominantColor;
  };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 20, tone: "amoled",
    adaptersOverride: [adapter], populateColor,
  });
  assert.equal(first.items.length, 8);
  assert.equal(first.partial, true);
  assert.equal(first.stopReason, "budget");
  assert.equal(first.hasMore, true);
  assert.equal(typeof first.nextCursor, "string");
  assert.ok(first.colorStats.extractions <= 24);
  assert.ok(remoteCalls <= 24);

  const pages = [first];
  let cursor = first.nextCursor;
  while (cursor && pages.length < 6) {
    const before = remoteCalls;
    const page = await aggregateFromProviders({
      env: {}, mode: "popular", pageSize: 20, tone: "amoled",
      cursor, adaptersOverride: [adapter], populateColor,
    });
    assert.ok(remoteCalls - before <= 24, "remote budget per request");
    pages.push(page);
    cursor = page.nextCursor;
    if (pages.flatMap(ids).length >= 32) break;
  }
  const nums = pages.flatMap(ids).map((id) => Number(id.split("_")[1]));
  assert.deepEqual(
    nums.slice(0, 32),
    Array.from({ length: 32 }, (_, i) => (i + 1) * 3),
  );
  assert.equal(new Set(nums).size, nums.length, "no duplicates");
});

test("invalid and foreign cursors are rejected, never restarted", async () => {
  const adapter = paging("stub", 60);
  await assert.rejects(
    () => aggregateFromProviders({
      env: {}, mode: "popular", pageSize: 20, cursor: "junk",
      adaptersOverride: [adapter],
    }),
    (error) => error.code === "INVALID_CURSOR",
  );
  const first = await aggregateFromProviders({
    env: {}, mode: "search", query: "mountain", pageSize: 20,
    adaptersOverride: [catalogue("stub", 100, () => ({ title: "Mountain lake" }))],
  });
  await assert.rejects(
    () => aggregateFromProviders({
      env: {}, mode: "search", query: "ocean", pageSize: 20,
      cursor: first.nextCursor, adaptersOverride: [adapter],
    }),
    (error) => error.code === "INVALID_CURSOR",
  );
  // Tampered cursor: checksum catches it.
  const tampered = `${first.nextCursor.slice(0, -2)}zz`;
  await assert.rejects(
    () => aggregateFromProviders({
      env: {}, mode: "search", query: "mountain", pageSize: 20,
      cursor: tampered, adaptersOverride: [adapter],
    }),
    (error) => error.code === "INVALID_CURSOR",
  );
});

test("photographer cursor continuity to exhaustion", async () => {
  const catalogueItems = Array.from({ length: 42 }, (_, i) => mk("artic", i + 1));
  const adapter = {
    name: "artic",
    photographerSupport: () => "api",
    getPhotographerWallpapers: async ({ page, pageSize }) =>
      catalogueItems.slice((page - 1) * pageSize, page * pageSize),
  };
  const first = await getPhotographerWallpapers({
    provider: "artic", id: "40610", pageSize: 20, env: {},
    adapterOverride: adapter,
  });
  assert.equal(first.items.length, 20);
  assert.equal(first.stopReason, "depth-limit");
  const pages = await followCursor(first, (cursor) =>
    getPhotographerWallpapers({
      provider: "artic", id: "40610", pageSize: 20, cursor, env: {},
      adapterOverride: adapter,
    }));
  assert.deepEqual(pages.map((p) => p.items.length), [20, 20, 2]);
  assert.deepEqual(
    pages.flatMap(ids),
    Array.from({ length: 42 }, (_, i) => `artic_${i + 1}`),
  );
  assert.equal(pages[2].stopReason, "exhausted");
  assert.equal(pages[2].nextCursor, null);
});

test("routes: meta carries nextCursor/stopReason, cursor resumes", async () => {
  const originalFetch = globalThis.fetch;
  const origErr = console.error;
  console.error = () => {};
  try {
    globalThis.fetch = async (url) => {
      const parsed = new URL(String(url));
      const page = Number(parsed.searchParams.get("page") || 1);
      const start = (page - 1) * 10;
      const data = Array.from({ length: 10 }, (_, i) => ({
        id: 1000 + start + i,
        title: `Art ${start + i + 1}`,
        image_id: `img-${start + i + 1}`,
        artist_id: 40610,
        artist_title: "Vincent van Gogh",
        is_public_domain: true,
        thumbnail: { width: 2000, height: 2600 },
        subject_titles: [],
        classification_titles: ["painting"],
      }));
      return new Response(JSON.stringify({ data }), {
        headers: { "content-type": "application/json" },
      });
    };
    const first = await app.request(
      "/v1/discover?provider=artic&pageSize=6", {}, {}, ctx,
    );
    const firstBody = await first.json();
    assert.equal(first.status, 200);
    assert.equal(firstBody.data.length, 6);
    assert.equal(firstBody.meta.page, 1);
    assert.equal(firstBody.meta.stopReason, "depth-limit");
    assert.equal(typeof firstBody.meta.nextCursor, "string");

    const second = await app.request(
      `/v1/discover?provider=artic&pageSize=6&cursor=${encodeURIComponent(firstBody.meta.nextCursor)}`,
      {}, {}, ctx,
    );
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondBody.meta.page, 2);
    assert.equal(secondBody.meta.cached, false);
    const union = [...firstBody.data, ...secondBody.data].map((i) => i.id);
    assert.equal(new Set(union).size, union.length, "no repeats via route cursor");

    const invalid = await app.request(
      "/v1/discover?provider=artic&cursor=junk", {}, {}, ctx,
    );
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "INVALID_CURSOR");

    // Foreign cursor (minted for discover) on search: 400.
    const foreign = await app.request(
      `/v1/search?q=mountain&provider=artic&pageSize=6&cursor=${encodeURIComponent(firstBody.meta.nextCursor)}`,
      {}, {}, ctx,
    );
    assert.equal(foreign.status, 400);
    assert.equal((await foreign.json()).error.code, "INVALID_CURSOR");
  } finally {
    globalThis.fetch = originalFetch;
    console.error = origErr;
  }
});

test("seeded cursor continuity and cursor size bound", async () => {
  const adapters = ["a", "b", "c"].map((name) => paging(name, 500));
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 50,
    seed: "refresh-9", adaptersOverride: adapters,
  });
  assert.ok(first.nextCursor.length < 8192, `cursor ${first.nextCursor.length}`);
  const pages = await followCursor(first, (cursor) =>
    aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", pageSize: 50,
      seed: "refresh-9", cursor, adaptersOverride: adapters,
    }), 3);
  const union = pages.flatMap(ids);
  assert.equal(new Set(union).size, 150);
});

test("provider failure mid-feed retries via cursor, items not lost", async () => {
  const ok = paging("ok", 60);
  let down = true;
  const flaky = {
    name: "flaky",
    getPopular: async ({ page, pageSize }) => {
      if (down) throw new Error("flaky down");
      const start = (page - 1) * pageSize;
      return Array.from(
        { length: Math.max(0, Math.min(pageSize, 60 - start)) },
        (_, i) => mk("flaky", start + i + 1),
      );
    },
    search: async () => [],
  };
  const first = await silence(() => aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 20,
    adaptersOverride: [ok, flaky],
  }));
  assert.equal(first.items.length, 20);
  assert.deepEqual(first.providersFailed, ["flaky"]);
  assert.equal(first.hasMore, true);
  down = false;
  const second = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 20,
    cursor: first.nextCursor, adaptersOverride: [ok, flaky],
  });
  assert.ok(second.items.some((i) => i.id.startsWith("flaky_")),
    "recovered provider contributes on the next page");
  assert.equal(
    new Set([...ids(first), ...ids(second)]).size,
    first.items.length + second.items.length,
  );
});

test("cross-provider duplicate URL deferred is discarded once", async () => {
  const a = paging("a", 30);
  const bImpl = async ({ page, pageSize }) => {
    const start = (page - 1) * pageSize;
    return Array.from(
      { length: Math.max(0, Math.min(pageSize, 30 - start)) },
      (_, i) => {
        const item = mk("b", start + i + 1);
        if (start + i + 1 === 1) {
          // Same image as a_1 from another provider.
          item.source.previewUrl = "https://e.com/a/1.jpg";
          item.source.originalUrl = "https://e.com/a/1.jpg";
        }
        return item;
      },
    );
  };
  const b = { name: "b", search: bImpl, getPopular: bImpl };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 8,
    adaptersOverride: [a, b],
  });
  const pages = await followCursor(first, (cursor) =>
    aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", pageSize: 8, cursor,
      adaptersOverride: [a, b],
    }), 4);
  const union = pages.flatMap(ids);
  assert.equal(new Set(union).size, union.length);
  assert.ok(!(union.includes("a_1") && union.includes("b_1")),
    "duplicate image shown once");
});

test("colour budget pageSize 50: partial pages resume to full sequence", async () => {
  clearIsolateColorCache();
  const adapter = catalogue("stub", 200);
  const populateColor = async (item) => {
    item.metadata.dominantColor = "#101010";
    return "#101010";
  };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 50, tone: "amoled",
    adaptersOverride: [adapter], populateColor,
  });
  // 24 remote extractions cannot fill a 50 page: honest partial.
  assert.ok(first.items.length <= 24);
  assert.equal(first.stopReason, "budget");
  assert.equal(first.partial, true);
  const pages = await followCursor(first, (cursor) =>
    aggregateFromProviders({
      env: {}, mode: "popular", pageSize: 50, tone: "amoled", cursor,
      adaptersOverride: [adapter], populateColor,
    }), 5);
  const nums = pages.flatMap(ids).map((id) => Number(id.split("_")[1]));
  assert.deepEqual(
    nums.slice(0, 100),
    Array.from({ length: 100 }, (_, i) => i + 1),
  );
});

test("classification deadline: stopReason deadline, pending resumes", async () => {
  clearIsolateColorCache();
  const adapter = catalogue("stub", 100);
  let slow = true;
  const populateColor = async (item) => {
    if (slow) await new Promise((r) => setTimeout(r, 5000).unref?.());
    item.metadata.dominantColor = "#101010";
    return "#101010";
  };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 20, tone: "amoled",
    deadlineMs: 300, adaptersOverride: [adapter], populateColor,
  });
  assert.equal(first.stopReason, "deadline");
  assert.equal(first.partial, true);
  assert.equal(first.hasMore, true);
  slow = false;
  const second = await aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 20, tone: "amoled",
    cursor: first.nextCursor, adaptersOverride: [adapter], populateColor,
  });
  assert.equal(second.items.length, 20);
  assert.equal(
    new Set([...ids(first), ...ids(second)]).size,
    first.items.length + second.items.length,
  );
});

test("museum filtered deferred matches resume with known colours", async () => {
  const photo = catalogue("unsplash", 23, (n) => ({
    color: n <= 20 ? "#f5f5f2" : "#101010",
  }));
  const museum = catalogue("artic", 40, () => ({ color: "#101010" }));
  let populateCalls = 0;
  const populateColor = async () => { populateCalls += 1; return "#101010"; };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", provider: "all", pageSize: 20,
    tone: "amoled", adaptersOverride: [museum, photo], populateColor,
  });
  assert.equal(first.items.length, 4);
  assert.equal(first.items.filter((i) => i.source.provider === "artic").length, 1);
  const pages = await followCursor(first, (cursor) =>
    aggregateFromProviders({
      env: {}, mode: "popular", provider: "all", pageSize: 20,
      tone: "amoled", cursor, adaptersOverride: [museum, photo],
      populateColor,
    }));
  const museumSeen = pages.flatMap(ids).filter((id) => id.startsWith("artic_"));
  assert.deepEqual(
    museumSeen,
    Array.from({ length: 40 }, (_, i) => `artic_${i + 1}`),
  );
  assert.equal(populateCalls, 0, "supplied/deferred colours never re-extracted");
});

test("missing deferred item on continuation warns, feed continues", async () => {
  let dropDeferred = false;
  const adapter = {
    name: "stub",
    getPopular: async ({ page, pageSize }) => {
      const start = (page - 1) * pageSize;
      return Array.from(
        { length: Math.max(0, Math.min(pageSize, 60 - start)) },
        (_, i) => mk("stub", start + i + 1),
      ).filter((item) => !(dropDeferred && item.id === "stub_21"));
    },
    search: async () => [],
  };
  const first = await aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 20, adaptersOverride: [adapter],
  });
  assert.equal(first.items.length, 20);
  dropDeferred = true;
  const second = await silence(() => aggregateFromProviders({
    env: {}, mode: "popular", pageSize: 20,
    cursor: first.nextCursor, adaptersOverride: [adapter],
  }));
  assert.equal(second.partial, true);
  assert.ok(second.errors.some((e) => e.message === "Continuation items unavailable"));
  assert.ok(!ids(second).includes("stub_21"));
  assert.equal(
    new Set([...ids(first), ...ids(second)]).size,
    first.items.length + second.items.length,
  );
});
