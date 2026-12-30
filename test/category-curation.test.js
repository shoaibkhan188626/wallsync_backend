import test from "node:test";
import assert from "node:assert/strict";
import { aggregateFromProviders } from "../src/modules/providers/providerRegistry.js";
import { cleanWikimediaTitle } from "../src/modules/providers/wikimedia/wikimediaAdapter.js";

const mk = (provider, n, title = `Photo ${n}`) => ({
  id: `${provider}_${n}`,
  source: {
    provider,
    photographer: "Someone",
    previewUrl: `https://e.com/${provider}/${n}.jpg`,
    originalUrl: `https://e.com/${provider}/${n}.jpg`,
  },
  metadata: { title, tags: ["architecture"], categories: [], dominantColor: null },
});
const catalogue = (name, total, title) => {
  const impl = async () =>
    Array.from({ length: total }, (_, i) => mk(name, i + 1, title));
  return { name, search: impl, getPopular: impl };
};

test("category feed: museum/nasa/inaturalist do not leak into architecture", async () => {
  const result = await aggregateFromProviders({
    env: {},
    mode: "search",
    query: "architecture building",
    category: "architecture",
    categoryFromQuery: true,
    page: 1,
    pageSize: 20,
    adaptersOverride: [
      catalogue("artic", 30),
      catalogue("nasa", 30),
      catalogue("inaturalist", 30),
      catalogue("wikimedia", 30),
    ],
  });
  assert.ok(result.items.length > 0);
  assert.ok(
    result.items.every((i) => i.source.provider === "wikimedia"),
    "only allowlisted providers contribute",
  );
});

test("popular All feed excludes inaturalist specimens", async () => {
  const result = await aggregateFromProviders({
    env: {},
    mode: "popular",
    provider: "all",
    page: 1,
    pageSize: 20,
    adaptersOverride: [catalogue("inaturalist", 30), catalogue("wikimedia", 30)],
  });
  assert.ok(result.items.every((i) => i.source.provider !== "inaturalist"));
});

test("same long title variants dedupe within a page", async () => {
  const adapter = {
    name: "nasa",
    search: async () => [
      mk("nasa", 1, "NASA astronaut Zena Cardman poses for a portrait"),
      mk("nasa", 2, "NASA astronaut Zena Cardman poses for a portrait"),
      mk("nasa", 3, "History of Hubble Space Telescope (HST)"),
      mk("nasa", 4, "History of Hubble Space Telescope (HST)"),
    ],
    getPopular: async () => [],
  };
  const result = await aggregateFromProviders({
    env: {},
    mode: "search",
    query: "nebula galaxy",
    category: "space",
    categoryFromQuery: true,
    page: 1,
    pageSize: 20,
    adaptersOverride: [adapter],
  });
  const titles = result.items.map((i) => i.metadata.title);
  assert.equal(new Set(titles).size, titles.length);
  assert.equal(titles.length, 2);
});

test("wikimedia title cleanup strips catalogue cruft", () => {
  assert.equal(cleanWikimediaTitle("Wolkenkratzer 004 2020 01 23"), "Wolkenkratzer");
  assert.equal(
    cleanWikimediaTitle("Lindesnes lighthouse - Norway - Travel photography (2048x1365)"),
    "Lindesnes lighthouse - Norway - Travel photography",
  );
  assert.equal(cleanWikimediaTitle("Mountain Brook"), "Mountain Brook");
});
