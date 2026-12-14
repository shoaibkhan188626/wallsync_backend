import test from "node:test";
import assert from "node:assert/strict";
import { parseSeed, MAX_SEED_LENGTH } from "../src/shared/validation.js";
import {
  hashSeed,
  seedPageOffset,
  seededShuffle,
  interleaveAndPaginate,
  MAX_SEED_PAGE_OFFSET,
} from "../src/modules/providers/providerRegistry.js";

const q = (obj) => (k) => obj[k];

test("seed validation: absent is null, token accepted, junk is 400-bound", () => {
  assert.deepEqual(parseSeed(q({})), { seed: null });
  assert.deepEqual(parseSeed(q({ seed: "abc-123_XYZ" })), { seed: "abc-123_XYZ" });
  assert.ok(parseSeed(q({ seed: "" })).error);
  assert.ok(parseSeed(q({ seed: "has space" })).error);
  assert.ok(parseSeed(q({ seed: "a/b?c=d" })).error);
  assert.ok(parseSeed(q({ seed: "x".repeat(MAX_SEED_LENGTH + 1) })).error);
  assert.deepEqual(parseSeed(q({ seed: "x".repeat(MAX_SEED_LENGTH) })), {
    seed: "x".repeat(MAX_SEED_LENGTH),
  });
});

test("seed offset: deterministic, 1..cap seeded, 0 unseeded", () => {
  assert.equal(seedPageOffset(null), 0);
  for (const seed of ["a", "refresh-1", "1699999999999-x7k2", "zzz"]) {
    const offset = seedPageOffset(seed);
    assert.equal(offset, seedPageOffset(seed));
    assert.ok(offset >= 1 && offset <= MAX_SEED_PAGE_OFFSET, `${seed} -> ${offset}`);
  }
  // Different seeds spread across offsets (not all pinned to one page).
  const offsets = new Set(
    Array.from({ length: 40 }, (_, i) => seedPageOffset(`seed-${i}`)),
  );
  assert.ok(offsets.size > 1);
  assert.equal(hashSeed("same"), hashSeed("same"));
  assert.notEqual(hashSeed("same"), hashSeed("different"));
});

test("seeded shuffle: same seed same order, different seed different order", () => {
  const items = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(seededShuffle(items, "seed-a"), seededShuffle(items, "seed-a"));
  assert.notDeepEqual(seededShuffle(items, "seed-a"), seededShuffle(items, "seed-b"));
  assert.deepEqual(
    [...seededShuffle(items, "seed-a")].sort((x, y) => x - y),
    items,
  );
  assert.deepEqual(seededShuffle(items, null), items);
  assert.deepEqual(items, Array.from({ length: 20 }, (_, i) => i)); // no mutation
});

const bucket = (prefix, n) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}_${i}`,
    source: { originalUrl: `https://example.com/${prefix}/${i}.jpg` },
  }));

test("interleave: unseeded unchanged, seeded deterministic and reordered", () => {
  const buckets = [bucket("a", 6), bucket("b", 6), bucket("c", 6)];
  const plain = interleaveAndPaginate(buckets, 20);
  assert.deepEqual(
    plain.items.map((i) => i.id),
    ["a_0", "b_0", "c_0", "a_1", "b_1", "c_1", "a_2", "b_2", "c_2",
     "a_3", "b_3", "c_3", "a_4", "b_4", "c_4", "a_5", "b_5", "c_5"],
  );
  const seeded1 = interleaveAndPaginate(buckets, 20, "refresh-1");
  const seeded2 = interleaveAndPaginate(buckets, 20, "refresh-1");
  const seeded3 = interleaveAndPaginate(buckets, 20, "refresh-2");
  assert.deepEqual(seeded1.items.map((i) => i.id), seeded2.items.map((i) => i.id));
  assert.notDeepEqual(seeded1.items.map((i) => i.id), plain.items.map((i) => i.id));
  assert.notDeepEqual(seeded1.items.map((i) => i.id), seeded3.items.map((i) => i.id));
  assert.equal(seeded1.hasMore, plain.hasMore);
});
