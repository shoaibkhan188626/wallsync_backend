import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import encodeJpeg from "jpeg-js/lib/encoder.js";
import {
  normalizeHexColor,
  parseHexColor,
  relativeLuminance,
  hslOf,
  matchesTone,
  matchesColor,
  matchesToneColor,
  colorBucket,
} from "../src/modules/color/colorMath.js";
import {
  thumbnailUrlFor,
  averageColorFromRgba,
  colorFromImageBytes,
  fetchThumbnailColor,
  populateDominantColor,
  clearIsolateColorCache,
  MAX_THUMBNAIL_BYTES,
} from "../src/modules/color/dominantColor.js";
import { parseToneColor } from "../src/shared/validation.js";
import {
  aggregateFromProviders,
  filterPoolByToneColor,
  FILTER_OVERFETCH_MULTIPLIER,
  MAX_COLOR_EXTRACTIONS,
} from "../src/modules/providers/providerRegistry.js";
import { mapArticItem } from "../src/modules/providers/artic/articAdapter.js";
import { unsplashAdapter } from "../src/modules/providers/unsplash/unsplashAdapter.js";
import app from "../src/index.js";

const q = (obj) => (k) => obj[k];

test("hex normalization: valid forms normalize, junk is null", () => {
  assert.equal(normalizeHexColor("#AbC"), "#aabbcc");
  assert.equal(normalizeHexColor("#2456C8"), "#2456c8");
  assert.equal(normalizeHexColor("2456c8"), null);
  assert.equal(normalizeHexColor("#12345"), null);
  assert.equal(normalizeHexColor("red"), null);
  assert.equal(normalizeHexColor(null), null);
  assert.equal(normalizeHexColor(0x2456c8), null);
  assert.deepEqual(parseHexColor("#2456c8"), { r: 36, g: 86, b: 200 });
  assert.equal(parseHexColor(null), null);
});

test("luminance and HSL match known values", () => {
  assert.equal(relativeLuminance({ r: 0, g: 0, b: 0 }), 0);
  assert.ok(Math.abs(relativeLuminance({ r: 255, g: 255, b: 255 }) - 1) < 1e-9);
  // Mid-grey #777777 is ~0.184 relative luminance, not 0.47.
  assert.ok(Math.abs(relativeLuminance(parseHexColor("#777777")) - 0.184) < 0.002);
  const blue = hslOf(parseHexColor("#2456c8"));
  assert.ok(blue.hue > 215 && blue.hue < 230);
  assert.ok(blue.saturation > 0.6);
  const grey = hslOf(parseHexColor("#808080"));
  assert.equal(grey.saturation, 0);
  assert.equal(grey.chroma, 0);
});

test("tone thresholds: dark, amoled subset, saturated near-black", () => {
  assert.equal(matchesTone("#666666", "dark"), true); // lum ~0.133
  assert.equal(matchesTone("#777777", "dark"), false); // lum ~0.184
  assert.equal(matchesTone("#706b6d", "dark"), false); // live mid-grey, lum 0.151
  assert.equal(matchesTone("#333333", "amoled"), true); // lum ~0.033
  assert.equal(matchesTone("#444444", "amoled"), false); // lum ~0.058
  assert.equal(matchesTone("#444444", "dark"), true);
  // Near-black teal: HSL saturation inflates near black, chroma does not.
  assert.equal(matchesTone("#0a1719", "amoled"), true);
  // Saturated navy is dark but not amoled (chroma too high).
  assert.equal(matchesTone("#000080", "dark"), true);
  assert.equal(matchesTone("#000080", "amoled"), false);
  // Unknown never matches a real filter; all/absent matches anything.
  assert.equal(matchesTone(null, "dark"), false);
  assert.equal(matchesTone(null, "amoled"), false);
  assert.equal(matchesTone(null, "all"), true);
  assert.equal(matchesTone("#ffffff", "all"), true);
  assert.equal(matchesTone("#000000", "bogus"), false);
});

test("colour buckets: nine buckets, pink arc, achromatic honesty", () => {
  const cases = {
    "#050505": "black",
    "#0a1719": "black", // near-black, low chroma
    "#f5f5f2": "white",
    "#eeede3": "white",
    "#c02020": "red",
    "#e07b24": "orange",
    "#e8dcc0": "orange", // cream is tinted, not white
    "#e3c832": "yellow",
    "#2e8b57": "green",
    "#2456c8": "blue",
    "#1e2c44": "blue", // navy is blue, not black
    "#0f766e": "blue", // teal counts as blue (documented)
    "#6a3ec9": "purple",
    "#8b008b": "purple", // dark magenta
    "#f2b8c6": "pink",
    "#ff69b4": "pink", // hot pink
    "#ff8888": "pink", // light red
    "#808080": null, // mid-grey is none of the nine
    "#333333": null, // dark grey: tone-dark, but not color=black
    "#706b6d": null,
  };
  for (const [hex, expected] of Object.entries(cases)) {
    assert.equal(colorBucket(hex), expected, hex);
  }
  // Achromatic colours never land in a chromatic bucket.
  for (const v of [0, 32, 96, 128, 192, 255]) {
    const hex = `#${v.toString(16).padStart(2, "0").repeat(3)}`;
    assert.ok([null, "black", "white"].includes(colorBucket(hex)), hex);
  }
  assert.equal(colorBucket(null), null);
  assert.equal(matchesColor(null, "blue"), false);
  assert.equal(matchesColor("#2456c8", null), true);
  // Combined filter is AND.
  assert.equal(matchesToneColor("#1e2c44", "dark", "blue"), true);
  assert.equal(matchesToneColor("#5e8cba", "dark", "blue"), false);
  assert.equal(matchesToneColor("#1e2c44", "all", "blue"), true);
});

test("tone/color validation: absent is unfiltered, junk is 400-bound", () => {
  assert.deepEqual(parseToneColor(q({})), { tone: "all", color: null });
  assert.deepEqual(parseToneColor(q({ tone: "all" })), {
    tone: "all",
    color: null,
  });
  assert.deepEqual(parseToneColor(q({ tone: "DARK", color: "Blue" })), {
    tone: "dark",
    color: "blue",
  });
  assert.deepEqual(parseToneColor(q({ tone: "amoled" })), {
    tone: "amoled",
    color: null,
  });
  assert.ok(parseToneColor(q({ tone: "light" })).error);
  assert.ok(parseToneColor(q({ tone: "" })).error);
  assert.ok(parseToneColor(q({ color: "teal" })).error);
  assert.ok(parseToneColor(q({ color: "all" })).error);
  assert.ok(parseToneColor(q({ color: "" })).error);
});

test("routes reject invalid tone/color with the standard 400 shape", async () => {
  for (const path of [
    "/v1/discover?tone=bogus",
    "/v1/discover?color=teal",
    "/v1/search?q=owl&tone=light",
    "/v1/search?q=owl&color=",
  ]) {
    const response = await app.request(path);
    assert.equal(response.status, 400, path);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, "INVALID_FILTER");
    assert.ok(body.error.message.length > 0);
  }
});

test("thumbnail derivation: smallest provider derivative, https only", () => {
  const item = (previewUrl) => ({ source: { previewUrl } });
  assert.equal(
    thumbnailUrlFor(
      item("https://www.artic.edu/iiif/2/abc/full/843,/0/default.jpg"),
    ),
    "https://www.artic.edu/iiif/2/abc/full/128,/0/default.jpg",
  );
  assert.equal(
    thumbnailUrlFor(
      item(
        "https://upload.wikimedia.org/wikipedia/commons/thumb/6/65/X.jpg/960px-X.jpg",
      ),
    ),
    "https://upload.wikimedia.org/wikipedia/commons/thumb/6/65/X.jpg/250px-X.jpg",
  );
  assert.equal(
    thumbnailUrlFor(
      item("https://inaturalist-open-data.s3.amazonaws.com/photos/1/large.jpeg"),
    ),
    "https://inaturalist-open-data.s3.amazonaws.com/photos/1/small.jpeg",
  );
  assert.equal(
    thumbnailUrlFor(item("https://ids.si.edu/ids/deliveryService/id/ark:/1/800")),
    "https://ids.si.edu/ids/deliveryService/id/ark:/1/200",
  );
  assert.match(
    thumbnailUrlFor(item("https://images.unsplash.com/photo-1?w=1080&q=80")),
    /w=128/,
  );
  // Unrecognized https previews pass through; http never does.
  assert.equal(
    thumbnailUrlFor(item("https://images-assets.nasa.gov/image/X/X~thumb.jpg")),
    "https://images-assets.nasa.gov/image/X/X~thumb.jpg",
  );
  assert.equal(thumbnailUrlFor(item("http://example.com/x.jpg")), null);
  assert.equal(thumbnailUrlFor(item("not a url")), null);
  assert.equal(thumbnailUrlFor({}), null);
});

function solidJpeg(r, g, b, width = 16, height = 16) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return new Uint8Array(encodeJpeg({ data, width, height }, 90).data);
}

test("extraction: fixture JPEG mean colour, unsupported bytes null", async () => {
  const blue = await colorFromImageBytes(solidJpeg(36, 86, 200));
  const rgb = parseHexColor(blue);
  assert.ok(rgb && Math.abs(rgb.r - 36) <= 4, blue);
  assert.ok(Math.abs(rgb.g - 86) <= 4, blue);
  assert.ok(Math.abs(rgb.b - 200) <= 4, blue);
  assert.equal(colorBucket(blue), "blue");

  const black = await colorFromImageBytes(solidJpeg(5, 5, 5));
  assert.equal(matchesTone(black, "amoled"), true);

  assert.equal(await colorFromImageBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0])), null); // GIF
  assert.equal(await colorFromImageBytes(new Uint8Array([1, 2, 3])), null);
  assert.equal(await colorFromImageBytes(solidJpeg(1, 2, 3).subarray(0, 20)), null);
});

// Minimal PNG builder for fixtures (CRC32 + zlib via node:zlib).
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function buildPng({ width, height, colorType, rows, palette = null, bitDepth = 8, interlace = 0 }) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
  ];
  if (palette) parts.push(pngChunk("PLTE", palette));
  parts.push(pngChunk("IDAT", deflateSync(Buffer.concat(rows.map((r) => Buffer.from(r))))));
  parts.push(pngChunk("IEND", new Uint8Array(0)));
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

test("extraction: fixture PNGs (RGB filtered, palette, interlaced null)", async () => {
  // 2x2 RGB, filter 0 rows: red, green / blue, white -> mean ~#808080.
  const rgbPng = buildPng({
    width: 2,
    height: 2,
    colorType: 2,
    rows: [
      [0, 255, 0, 0, 0, 255, 0],
      [0, 0, 0, 255, 255, 255, 255],
    ],
  });
  assert.equal(await colorFromImageBytes(new Uint8Array(rgbPng)), "#808080");

  // 2x1 palette, filter 1 (Sub): indices 0, then +1 -> palette[1].
  const palettePng = buildPng({
    width: 2,
    height: 1,
    colorType: 3,
    palette: new Uint8Array([0, 0, 0, 36, 86, 200]),
    rows: [[1, 0, 1]],
  });
  assert.equal(await colorFromImageBytes(new Uint8Array(palettePng)), "#122b64");

  const interlaced = buildPng({
    width: 1,
    height: 1,
    colorType: 2,
    interlace: 1,
    rows: [[0, 255, 0, 0]],
  });
  assert.equal(await colorFromImageBytes(new Uint8Array(interlaced)), null);
});

test("average colour ignores transparent pixels", () => {
  const data = new Uint8Array([255, 0, 0, 0, 0, 0, 255, 255]);
  assert.equal(averageColorFromRgba(data, 2, 1), "#0000ff");
  assert.equal(averageColorFromRgba(new Uint8Array([9, 9, 9, 0]), 1, 1), null);
});

test("thumbnail fetch guards: scheme, status, type, size, redirect", async () => {
  let calls = 0;
  const counting = async () => {
    calls += 1;
    return new Response(solidJpeg(36, 86, 200), {
      headers: { "content-type": "image/jpeg" },
    });
  };
  assert.equal(
    await fetchThumbnailColor("http://example.com/x.jpg", { fetchImpl: counting }),
    null,
  );
  assert.equal(calls, 0); // http is never fetched

  const ok = await fetchThumbnailColor("https://example.com/x.jpg", {
    fetchImpl: counting,
  });
  assert.equal(colorBucket(ok), "blue");

  const notFound = async () =>
    new Response("nope", { status: 404, headers: { "content-type": "image/jpeg" } });
  assert.equal(
    await fetchThumbnailColor("https://example.com/x.jpg", { fetchImpl: notFound }),
    null,
  );

  const html = async () =>
    new Response("<html></html>", { headers: { "content-type": "text/html" } });
  assert.equal(
    await fetchThumbnailColor("https://example.com/x.jpg", { fetchImpl: html }),
    null,
  );

  const oversize = async () =>
    new Response(solidJpeg(1, 2, 3), {
      headers: {
        "content-type": "image/jpeg",
        "content-length": String(MAX_THUMBNAIL_BYTES + 1),
      },
    });
  assert.equal(
    await fetchThumbnailColor("https://example.com/x.jpg", { fetchImpl: oversize }),
    null,
  );

  const redirectedHttp = async () => {
    const response = new Response(solidJpeg(36, 86, 200), {
      headers: { "content-type": "image/jpeg" },
    });
    Object.defineProperty(response, "url", { value: "http://example.com/x.jpg" });
    return response;
  };
  assert.equal(
    await fetchThumbnailColor("https://example.com/x.jpg", {
      fetchImpl: redirectedHttp,
    }),
    null,
  );
});

const colorItem = (id, dominantColor = null) => ({
  id,
  source: { provider: "stub", previewUrl: `https://example.com/${id}.jpg` },
  metadata: { dominantColor },
});

test("populate: provider colour free, isolate + KV cache, failure cached", async () => {
  clearIsolateColorCache();
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return new Response(solidJpeg(36, 86, 200), {
      headers: { "content-type": "image/jpeg" },
    });
  };

  // Provider-supplied: no fetch, normalized.
  const supplied = colorItem("unsplash_1", "#2456C8");
  assert.equal(await populateDominantColor(supplied, { fetchImpl }), "#2456c8");
  assert.equal(fetches, 0);

  // Extracted once, then isolate cache serves the same id.
  const first = colorItem("nasa_1");
  const extracted = await populateDominantColor(first, { fetchImpl });
  assert.equal(colorBucket(extracted), "blue");
  assert.equal(fetches, 1);
  const again = colorItem("nasa_1");
  assert.equal(await populateDominantColor(again, { fetchImpl }), extracted);
  assert.equal(fetches, 1);

  // KV: hit short-circuits fetch; miss writes the extracted colour.
  clearIsolateColorCache();
  const kvStore = new Map([["color:v1:nasa_2", JSON.stringify({ color: "#101010" })]]);
  const env = {
    CACHE: {
      get: async (key) => kvStore.get(key) ?? null,
      put: async (key, value) => kvStore.set(key, value),
    },
  };
  assert.equal(
    await populateDominantColor(colorItem("nasa_2"), { env, fetchImpl }),
    "#101010",
  );
  assert.equal(fetches, 1);
  await populateDominantColor(colorItem("nasa_3"), { env, fetchImpl });
  assert.equal(fetches, 2);
  assert.ok(kvStore.has("color:v1:nasa_3"));

  // Failure: null, item still usable, briefly cached in isolate.
  clearIsolateColorCache();
  let failFetches = 0;
  const failing = async () => {
    failFetches += 1;
    return new Response("no", { status: 500 });
  };
  const dead = colorItem("nasa_dead");
  assert.equal(await populateDominantColor(dead, { fetchImpl: failing }), null);
  assert.equal(dead.metadata.dominantColor, null);
  assert.equal(
    await populateDominantColor(colorItem("nasa_dead"), { fetchImpl: failing }),
    null,
  );
  assert.equal(failFetches, 1);
  clearIsolateColorCache();
});

test("adapters: no hardcoded dominant colour; Unsplash colour validated", async () => {
  const artic = mapArticItem({
    id: 11,
    title: "Self-Portrait",
    image_id: "7b7a6f39-1cd8-ea2f-9811-18b0e23edac0",
    artist_title: "Walter Shirlaw",
    is_public_domain: true,
    thumbnail: { width: 6125, height: 8002 },
    subject_titles: ["portraits"],
    classification_titles: ["painting"],
  });
  assert.equal(artic.metadata.dominantColor, null);

  const photo = (color) => ({
    id: "abc",
    width: 1080,
    height: 1920,
    color,
    urls: { regular: "https://images.unsplash.com/photo-1?w=1080", full: "https://images.unsplash.com/photo-1?w=2000" },
    user: { name: "A", links: { html: "https://unsplash.com/@a" } },
    links: { download_location: "https://api.unsplash.com/photos/abc/download" },
    tags: [],
  });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ results: [photo("#2456C8")] }), {
        headers: { "content-type": "application/json" },
      });
    const [withColor] = await unsplashAdapter.search({
      query: "x",
      env: { UNSPLASH_ACCESS_KEY: "test" },
    });
    assert.equal(withColor.metadata.dominantColor, "#2456c8");

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ results: [photo("not-a-color")] }), {
        headers: { "content-type": "application/json" },
      });
    const [withoutColor] = await unsplashAdapter.search({
      query: "x",
      env: { UNSPLASH_ACCESS_KEY: "test" },
    });
    assert.equal(withoutColor.metadata.dominantColor, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("filter pool: matches only, unknown excluded, early stop, cap", async () => {
  const colors = {
    a: "#101010", // amoled
    b: "#f5f5f2", // white
    c: null, // unknown
    d: "#1e2c44", // navy: dark blue, also amoled (low chroma)
    e: "#0a0a0a", // amoled
    f: "#2456c8", // blue, not dark enough for amoled
  };
  const populateColor = async (item) => {
    item.metadata.dominantColor = colors[item.id] ?? null;
    return item.metadata.dominantColor;
  };
  const pool = Object.keys(colors).map((id) => colorItem(id));
  const amoled = await filterPoolByToneColor(pool, {
    tone: "amoled",
    pageSize: 20,
    populateColor,
  });
  assert.deepEqual(amoled.items.map((i) => i.id), ["a", "d", "e"]);
  assert.equal(amoled.hasMore, false);
  assert.equal(amoled.colorStats.known, 5);
  assert.equal(amoled.colorStats.matched, 3);

  // Early stop: page of 2 dark matches found in the first batch,
  // the rest of a long pool is never examined.
  const longPool = Array.from({ length: 60 }, (_, i) => colorItem(`x${i}`));
  const darkPopulate = async (item) => {
    item.metadata.dominantColor = "#101010";
    return "#101010";
  };
  const dark = await filterPoolByToneColor(longPool, {
    tone: "dark",
    pageSize: 2,
    populateColor: darkPopulate,
  });
  assert.equal(dark.items.length, 2);
  assert.equal(dark.hasMore, true);
  assert.ok(dark.colorStats.examined < 60);

  // Extraction cap: at most MAX_COLOR_EXTRACTIONS uncoloured items
  // are examined even when nothing matches.
  const whitePopulate = async (item) => {
    item.metadata.dominantColor = "#f5f5f2";
    return "#f5f5f2";
  };
  const cappedPool = Array.from({ length: 100 }, (_, i) => colorItem(`y${i}`));
  const capped = await filterPoolByToneColor(cappedPool, {
    tone: "amoled",
    pageSize: 20,
    populateColor: whitePopulate,
  });
  assert.equal(capped.items.length, 0);
  assert.equal(capped.colorStats.extractions, MAX_COLOR_EXTRACTIONS);
  assert.equal(capped.colorStats.examined, MAX_COLOR_EXTRACTIONS);
});

test("aggregate: filtered overfetch, unfiltered gate overfetch", async () => {
  const asked = [];
  const stubAdapter = (name, ids) => ({
    name,
    search: async ({ pageSize }) => {
      asked.push({ name, pageSize });
      return ids.map((id) => colorItem(id));
    },
    getPopular: async ({ pageSize }) => {
      asked.push({ name, pageSize });
      return ids.map((id) => colorItem(id));
    },
  });
  const adaptersOverride = [
    stubAdapter("one", ["a1", "a2", "a3", "a4"]),
    stubAdapter("two", ["b1", "b2", "b3", "b4"]),
  ];
  const populateColor = async (item) => {
    item.metadata.dominantColor = item.id.endsWith("1") || item.id.endsWith("3")
      ? "#101010"
      : "#f5f5f2";
    return item.metadata.dominantColor;
  };

  const filtered = await aggregateFromProviders({
    env: {},
    mode: "popular",
    page: 1,
    pageSize: 2,
    tone: "amoled",
    adaptersOverride,
    populateColor,
  });
  // Overfetch: ceil((2+1) * multiplier / 2 adapters) on the first
  // fetch per provider (backfill probes may follow at the same ask
  // when the bucket stays short of its target, deduped by id).
  const filteredAsk = Math.ceil((3 * FILTER_OVERFETCH_MULTIPLIER) / 2);
  assert.deepEqual(
    asked.slice(0, 2).map((a) => a.pageSize),
    [filteredAsk, filteredAsk],
  );
  assert.ok(asked.every((a) => a.pageSize === filteredAsk));
  assert.deepEqual(filtered.items.map((i) => i.id), ["a1", "b1"]);
  assert.equal(filtered.hasMore, true); // a3/b3 also matched
  assert.ok(filtered.items.every((i) => i.metadata.dominantColor === "#101010"));

  asked.length = 0;
  const unfiltered = await aggregateFromProviders({
    env: {},
    mode: "popular",
    page: 1,
    pageSize: 2,
    adaptersOverride,
    populateColor,
  });
  // Unfiltered ask triples the ceil(3/2) share for gate attrition.
  assert.deepEqual(asked.map((a) => a.pageSize), [6, 6]);
  assert.equal(unfiltered.items.length, 2);
  // Unfiltered: no extraction, colour stays honestly null.
  assert.ok(unfiltered.items.every((i) => i.metadata.dominantColor === null));
});
