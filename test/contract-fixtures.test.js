import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateContractFixtures } from "../scripts/generate-contract-fixtures.mjs";

// WS26: committed contract fixtures must be exactly what the
// real handlers generate today — regenerate in memory and
// compare, so fixtures can never silently drift or be
// hand-edited into fiction. Frontend copies live at
// __tests__/fixtures/contract/ in the app repo.
test("contract fixtures match backend-generated responses", async () => {
  const generated = await generateContractFixtures();
  assert.deepEqual(Object.keys(generated).sort(), [
    "cache-partial",
    "empty-budget",
    "feed-partial",
    "oversized-cursor-error",
    "photographer",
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
  // Oversized cursor: distinct code.
  assert.equal(generated["oversized-cursor-error"].responses[0].status, 400);
  assert.equal(
    generated["oversized-cursor-error"].responses[0].body.error.code,
    "CURSOR_TOO_LARGE",
  );
});
