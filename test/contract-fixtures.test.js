import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateContractFixtures } from "../scripts/generate-contract-fixtures.mjs";

// WS26: committed contract fixtures must be exactly what the
// real handlers generate today â€” regenerate in memory and
// compare, so fixtures can never silently drift or be
// hand-edited into fiction. Frontend copies live at
// __tests__/fixtures/contract/ in the app repo.
test("contract fixtures match backend-generated responses", async () => {
  const generated = await generateContractFixtures();
  assert.deepEqual(Object.keys(generated).sort(), [
    "all-providers-failed",
    "cache-partial",
    "cursor-expired",
    "cursor-store-unavailable",
    "empty-budget",
    "feed-partial",
    "oversized-cursor-error",
    "photographer",
    "refresh",
  ]);
  for (const [name, fixture] of Object.entries(generated)) {
    const committed = JSON.parse(
      await readFile(
        new URL(`./fixtures/contract/${name}.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(committed, fixture, `${name}.json drifted; run npm run fixtures:contract`);
  }

  const meta = (name, index = 0) => generated[name].responses[index].body.meta;
  // Feed partial: items + partial + warnings + cursor.
  assert.equal(meta("feed-partial").partial, true);
  assert.ok(meta("feed-partial").providerWarnings.length > 0);
  assert.equal(typeof meta("feed-partial").nextCursor, "string");
  // Cache partial: served cached, partial/warnings preserved,
  // short TTL recorded.
  assert.equal(meta("cache-partial", 1).cached, true);
  assert.equal(meta("cache-partial", 1).partial, true);
  assert.deepEqual(
    meta("cache-partial", 1).providerWarnings,
    meta("cache-partial", 0).providerWarnings,
  );
  assert.equal(generated["cache-partial"].cache.ttlSeconds, 120);
  // WS41: page-cache keys carry the v7 namespace.
  assert.match(generated["cache-partial"].cache.key, /^v13:discover:/);
  // WS43 refresh: bypasses the cached page, stores fresh
  // under the same v7 key; plain repeat serves refreshed page.
  assert.equal(meta("refresh", 0).cached, false);
  assert.equal(meta("refresh", 1).cached, false);
  assert.equal(meta("refresh", 2).cached, true);
  assert.match(generated.refresh.cache.key, /^v13:discover:/);
  assert.notDeepEqual(
    generated.refresh.responses[1].body.data.map((item) => item.id),
    generated.refresh.responses[0].body.data.map((item) => item.id),
  );
  assert.deepEqual(
    generated.refresh.responses[2].body.data.map((item) => item.id),
    generated.refresh.responses[1].body.data.map((item) => item.id),
  );
  // Empty budget: empty but advances.
  assert.deepEqual(generated["empty-budget"].responses[0].body.data, []);
  assert.equal(meta("empty-budget").stopReason, "budget");
  assert.equal(meta("empty-budget").hasMore, true);
  assert.equal(typeof meta("empty-budget").nextCursor, "string");
  // Photographer continuation: page advances, disjoint items.
  const photoIds = generated.photographer.responses.map((r) =>
    r.body.data.items.map((item) => item.id),
  );
  assert.equal(meta("photographer", 1).page, 2);
  assert.equal(new Set(photoIds.flat()).size, photoIds.flat().length);
  // Oversized cursor: distinct code + restart signal.
  assert.equal(generated["oversized-cursor-error"].responses[0].status, 400);
  assert.equal(
    generated["oversized-cursor-error"].responses[0].body.error.code,
    "CURSOR_TOO_LARGE",
  );
  assert.equal(
    generated["oversized-cursor-error"].responses[0].body.error.details.action,
    "restart-feed",
  );
  // Complete provider failure: not partial, not progress.
  const failed = generated["all-providers-failed"].responses[0];
  assert.equal(failed.status, 200);
  assert.deepEqual(failed.body.data, []);
  assert.equal(failed.body.meta.allProvidersFailed, true);
  assert.equal(failed.body.meta.partial, undefined);
  assert.equal(failed.body.meta.stopReason, "provider-failure");
  assert.equal(failed.body.meta.hasMore, false);
  assert.equal(failed.body.meta.nextCursor, null);
  // Expired cursor: recoverable restart. KV read failure:
  // 503 retry, explicitly not a restart.
  const expired = generated["cursor-expired"].responses[0];
  assert.equal(expired.status, 400);
  assert.equal(expired.body.error.code, "CURSOR_EXPIRED");
  assert.deepEqual(expired.body.error.details, {
    recoverable: true, restart: true, retryable: false, action: "restart-feed",
  });
  const unavailable = generated["cursor-store-unavailable"].responses[0];
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error.code, "CURSOR_STORE_UNAVAILABLE");
  assert.deepEqual(unavailable.body.error.details, {
    recoverable: true, restart: false, retryable: true, action: "retry",
  });
});
