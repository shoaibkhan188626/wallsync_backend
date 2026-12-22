import test from "node:test";
import assert from "node:assert/strict";
import { aggregateFromProviders } from "../src/modules/providers/aggregate.js";
import { filterRelevantBuckets } from "../src/modules/providers/relevance.js";

const mk = (provider, id, title) => ({
  id: `${provider}_${id}`,
  source: { provider, photographer: "Someone", previewUrl: `https://e.com/${provider}/${id}.jpg`, originalUrl: `https://e.com/${provider}/${id}.jpg` },
  metadata: { title, tags: [], categories: [] },
});
const adapter = (name, items) => ({
  name,
  search: async () => items,
  getPopular: async () => items,
});

test("gibberish search returns honest empty, relevant survives", async () => {
  const items = [mk("openverse", 1, "Concert wall"), mk("artic", 2, "El Greco portrait")];
  const gibberish = await aggregateFromProviders({
    env: {}, mode: "search", query: "zzqxwkj nonexistent subject 12345",
    page: 1, pageSize: 20, adaptersOverride: [adapter("openverse", items)],
  });
  assert.equal(gibberish.items.length, 0);
  assert.equal(gibberish.hasMore, false);
  const relevant = await aggregateFromProviders({
    env: {}, mode: "search", query: "concert",
    page: 1, pageSize: 20, adaptersOverride: [adapter("openverse", items)],
  });
  assert.deepEqual(relevant.items.map((i) => i.id), ["openverse_1"]);
  assert.equal(filterRelevantBuckets([[mk("x", 1, "Mountain lake")]], "lake")[0].length, 1);
});

test("partial short page reports hasMore for continuation", async () => {
  const ok = adapter("unsplash", Array.from({ length: 8 }, (_, i) => mk("unsplash", i, `Photo ${i}`)));
  const down = { name: "nasa", search: async () => { throw new Error("down"); }, getPopular: async () => { throw new Error("down"); } };
  const result = await aggregateFromProviders({
    env: {}, mode: "popular", page: 1, pageSize: 20, adaptersOverride: [ok, down],
  });
  assert.equal(result.errors.length, 1);
  assert.equal(result.items.length, 8);
  assert.equal(result.hasMore, true);
});

test("museum providers capped and interleaved last in popular All feed", async () => {
  const photo = adapter("unsplash", Array.from({ length: 20 }, (_, i) => mk("unsplash", i, `Photo ${i}`)));
  const museum = adapter("artic", Array.from({ length: 20 }, (_, i) => mk("artic", i, `Manuscript ${i}`)));
  const result = await aggregateFromProviders({
    env: {}, mode: "popular", page: 1, pageSize: 20, adaptersOverride: [museum, photo],
  });
  const museumCount = result.items.filter((i) => i.source.provider === "artic").length;
  assert.ok(museumCount <= 5, `museum count ${museumCount} exceeds 25% cap`);
  assert.equal(result.items[0].source.provider, "unsplash");
  assert.equal(result.hasMore, true);
});
