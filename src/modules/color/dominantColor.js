import decodeJpeg from "jpeg-js/lib/decoder.js";
import { USER_AGENT } from "../../shared/constants.js";
import { getCachedJson, setCachedJson } from "../../infrastructure/cache/kvCache.js";
import { normalizeHexColor, rgbToHex } from "./colorMath.js";

/**
 * Honest dominant colour extraction (Phase B).
 *
 * Why lazy: extracting means one extra subrequest + a JPEG/PNG
 * decode per wallpaper. Measured live (2026-12-14, keyless
 * providers): small thumbnails are 4-190 KB, decode in ~5-90 ms of
 * CPU each in Node, and thumbnail fetches took 0.4-2.9 s wall-clock
 * from the test network. Doing that for every unfiltered feed page
 * would multiply latency and Worker CPU for a placeholder colour,
 * so extraction only runs when a tone/color filter is requested.
 * Unfiltered responses carry the provider-supplied colour when one
 * exists for free (Unsplash `color`) and `null` otherwise — never a
 * hardcoded per-provider fake.
 *
 * What "dominant" means here: the mean RGB of the thumbnail pixels
 * (alpha < 128 ignored). A histogram-mode colour was measured on
 * the same live pool and rejected: the modal 5-bit bucket held only
 * 1-3% of pixels in most images and was usually a shadow bucket, so
 * 64% of the pool classified as AMOLED — dishonest. The mean
 * classified 26% at the same luminance cap and is stable under
 * thumbnail size changes. Unsplash's supplied colour is a true
 * dominant; both are real colours of the image, and the filter
 * thresholds in colorMath.js are tuned for the mean.
 *
 * Decoder choice: jpeg-js (pure JS, BSD-3, zero dependencies).
 * Importing `jpeg-js/lib/decoder.js` directly keeps the encoder out
 * of the bundle: the decoder is ~41 KB raw (~13 KB gzip) versus
 * ~63 KB for the package entry. Workers have no canvas/ImageBitmap
 * decode, and a WASM decoder (photon etc.) is far larger. PNG is
 * decoded with the platform DecompressionStream (Workers + Node)
 * plus a small unfilter; WebP/GIF/interlaced PNG yield null.
 *
 * Security: the only URLs fetched are preview URLs from provider
 * responses in the same aggregation (never client input), https
 * only (including after redirects), 3 s timeout, 512 KB streamed
 * size cap, image/* content type, magic-byte check, and dimension
 * caps before decode. Any failure yields null and the item is
 * still served (excluded only from filtered results).
 */

export const EXTRACTION_TIMEOUT_MS = 3000;
export const MAX_THUMBNAIL_BYTES = 256 * 1024;
export const MAX_THUMBNAIL_PIXELS = 1_000_000;
export const MAX_THUMBNAIL_DIMENSION = 2048;

const ISOLATE_CACHE_MAX = 500;
const ISOLATE_SUCCESS_TTL_MS = 24 * 60 * 60 * 1000;
const ISOLATE_FAILURE_TTL_MS = 5 * 60 * 1000;
const KV_SUCCESS_TTL_SECONDS = 7 * 24 * 60 * 60;

// Per-isolate cache: id -> { color: string|null, expiresAt }.
// Failures are cached briefly here so a dead thumbnail host is not
// re-fetched for every filtered request in the isolate's life, but
// they are not written to KV: transient provider timeouts should
// not burn KV writes (free tier: 1k writes/day) or stick for days.
const isolateCache = new Map();

export function clearIsolateColorCache() {
  isolateCache.clear();
}

function isolateGet(id) {
  const entry = isolateCache.get(id);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    isolateCache.delete(id);
    return undefined;
  }
  return entry.color;
}

function isolateSet(id, color) {
  if (isolateCache.size >= ISOLATE_CACHE_MAX) {
    // Evict oldest insertion; Map preserves insertion order.
    isolateCache.delete(isolateCache.keys().next().value);
  }
  isolateCache.set(id, {
    color,
    expiresAt:
      Date.now() +
      (color ? ISOLATE_SUCCESS_TTL_MS : ISOLATE_FAILURE_TTL_MS),
  });
}

/**
 * Derive the smallest honest thumbnail URL a provider already
 * offers, from its own preview URL pattern. Anything unrecognized
 * falls back to the preview URL itself (size cap still applies).
 * Verified live 2026-12-14: Artic IIIF 128px, Wikimedia 250px
 * (a standard thumb width), iNaturalist `small` (240px),
 * Smithsonian IDS /200, Unsplash imgix w=128.
 */
export function thumbnailUrlFor(item) {
  const previewUrl = item?.source?.previewUrl;
  if (!previewUrl) return null;
  let url;
  try {
    url = new URL(previewUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();

  if (/^\/img\/artic\/[A-Za-z0-9-]+\/\d+\.jpg$/.test(url.pathname)) {
    // Art Institute proxy URL (see articAdapter.js): same image,
    // 128px rendition, still through the Worker.
    url.pathname = url.pathname.replace(/\/\d+\.jpg$/, "/128.jpg");
    return url.toString();
  }
  if (host === "www.artic.edu") {
    // IIIF: /full/843,/0/default.jpg -> /full/128,/0/default.jpg
    url.pathname = url.pathname.replace(/\/full\/\d+,\//, "/full/128,/");
    return url.toString();
  }
  if (host.endsWith(".wikimedia.org") || host === "wikimedia.org") {
    // /960px-<file> -> /250px-<file> (250 is a standard width;
    // arbitrary widths are rejected by Wikimedia with HTTP 400).
    url.pathname = url.pathname.replace(/\/\d+px-/, "/250px-");
    return url.toString();
  }
  if (host.includes("inaturalist")) {
    url.pathname = url.pathname.replace(
      /\/(large|medium|original)\.(jpe?g|png)$/i,
      "/small.$2",
    );
    return url.toString();
  }
  if (host === "ids.si.edu") {
    url.pathname = url.pathname.replace(/\/\d+$/, "/200");
    return url.toString();
  }
  if (host === "images.unsplash.com") {
    url.searchParams.set("w", "128");
    url.searchParams.delete("h");
    return url.toString();
  }
  if (host === "images-assets.nasa.gov") {
    // NASA preview is now the ~medium rendition (1280px, ~230KB)
    // so the details screen is sharp; extraction only needs the
    // mean colour, and the ~thumb rendition (640px) of the same
    // asset always exists alongside it (it is the search
    // payload's rel=preview link). Deriving it keeps extraction
    // fetches small/fast; a 404 yields an honest null colour.
    url.pathname = url.pathname.replace(
      /~(orig|large|medium|small)\.(jpe?g|png)$/i,
      "~thumb.$2",
    );
    return url.toString();
  }
  // Openverse's thumb proxy is fixed-size; used as-is under the
  // byte cap.
  return previewUrl;
}

/** Mean colour of RGBA pixels, or null when nothing is opaque. */
export function averageColorFromRgba(data, width, height) {
  const totalPixels = width * height;
  if (!data || totalPixels <= 0) return null;
  // Sample at most ~20k pixels; the mean is indistinguishable and
  // the loop stays cheap on the largest thumbnails we accept.
  const stride = Math.max(1, Math.floor(totalPixels / 20000));
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let pixel = 0; pixel < totalPixels; pixel += stride) {
    const i = pixel * 4;
    if (data[i + 3] < 128) continue;
    r += data[i];
    g += data[i + 1];
    b += data[i + 2];
    count += 1;
  }
  if (count === 0) return null;
  return rgbToHex(r / count, g / count, b / count);
}

function jpegDimensions(bytes) {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1];
    if (marker === 0xda) break; // start of scan: no SOF found
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    ) {
      return {
        height: (bytes[i + 5] << 8) | bytes[i + 6],
        width: (bytes[i + 7] << 8) | bytes[i + 8],
      };
    }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) break;
    i += 2 + length;
  }
  return null;
}

function dimensionsOk(width, height) {
  return (
    width > 0 &&
    height > 0 &&
    width <= MAX_THUMBNAIL_DIMENSION &&
    height <= MAX_THUMBNAIL_DIMENSION &&
    width * height <= MAX_THUMBNAIL_PIXELS
  );
}

export function decodeJpegColor(bytes) {
  const dims = jpegDimensions(bytes);
  if (!dims || !dimensionsOk(dims.width, dims.height)) return null;
  const image = decodeJpeg(bytes, {
    useTArray: true,
    formatAsRGBA: true,
    maxResolutionInMP: MAX_THUMBNAIL_PIXELS / 1_000_000,
    maxMemoryUsageInMB: 32,
  });
  return averageColorFromRgba(image.data, image.width, image.height);
}

async function inflateCapped(bytes, maxBytes) {
  if (typeof DecompressionStream === "undefined") return null;
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Minimal PNG colour extraction: non-interlaced, bit depth 8/16,
 * colour types grey/RGB/palette/grey+alpha/RGBA. Anything else
 * (interlaced, 1/2/4-bit) returns null rather than guessing.
 */
export async function decodePngColor(bytes) {
  // Signature already checked by caller.
  let offset = 8;
  let header = null;
  let palette = null;
  const idat = [];
  let idatBytes = 0;
  while (offset + 8 <= bytes.length) {
    const length =
      (bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3];
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7],
    );
    const dataStart = offset + 8;
    if (length < 0 || dataStart + length > bytes.length) return null;
    const data = bytes.subarray(dataStart, dataStart + length);
    if (type === "IHDR") {
      header = {
        width:
          (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3],
        height:
          (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7],
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "IDAT") {
      idat.push(data);
      idatBytes += data.length;
    } else if (type === "IEND") {
      break;
    }
    offset = dataStart + length + 4; // skip CRC; decode failure => null anyway
  }
  if (!header || idat.length === 0) return null;
  const channels = PNG_CHANNELS[header.colorType];
  if (
    !channels ||
    header.interlace !== 0 ||
    (header.bitDepth !== 8 && header.bitDepth !== 16) ||
    !dimensionsOk(header.width, header.height) ||
    (header.colorType === 3 && !palette)
  ) {
    return null;
  }
  const bytesPerChannel = header.bitDepth / 8;
  const bytesPerPixel = channels * bytesPerChannel;
  const rowBytes = header.width * bytesPerPixel;
  const expected = (rowBytes + 1) * header.height;
  const compressed = new Uint8Array(idatBytes);
  let pos = 0;
  for (const chunk of idat) {
    compressed.set(chunk, pos);
    pos += chunk.length;
  }
  const raw = await inflateCapped(compressed, expected);
  if (!raw || raw.length < expected) return null;

  // Unfilter in place, row by row (filter byte prefixes each row).
  const rows = new Uint8Array(rowBytes * header.height);
  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[y * (rowBytes + 1)];
    const src = y * (rowBytes + 1) + 1;
    const dst = y * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= bytesPerPixel ? rows[dst + x - bytesPerPixel] : 0;
      const up = y > 0 ? rows[dst - rowBytes + x] : 0;
      const upLeft =
        y > 0 && x >= bytesPerPixel
          ? rows[dst - rowBytes + x - bytesPerPixel]
          : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) {
        return null;
      }
      rows[dst + x] = (raw[src + x] + predictor) & 0xff;
    }
  }

  const rgba = new Uint8Array(header.width * header.height * 4);
  const channelAt = (pixel, channel) =>
    // 16-bit: high byte is the 8-bit value.
    rows[pixel * bytesPerPixel + channel * bytesPerChannel];
  for (let pixel = 0; pixel < header.width * header.height; pixel += 1) {
    const out = pixel * 4;
    if (header.colorType === 0) {
      const v = channelAt(pixel, 0);
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = 255;
    } else if (header.colorType === 2) {
      rgba[out] = channelAt(pixel, 0);
      rgba[out + 1] = channelAt(pixel, 1);
      rgba[out + 2] = channelAt(pixel, 2);
      rgba[out + 3] = 255;
    } else if (header.colorType === 3) {
      const idx = rows[pixel] * 3;
      if (idx + 2 >= palette.length) return null;
      rgba[out] = palette[idx];
      rgba[out + 1] = palette[idx + 1];
      rgba[out + 2] = palette[idx + 2];
      rgba[out + 3] = 255;
    } else if (header.colorType === 4) {
      const v = channelAt(pixel, 0);
      rgba[out] = v;
      rgba[out + 1] = v;
      rgba[out + 2] = v;
      rgba[out + 3] = channelAt(pixel, 1);
    } else {
      rgba[out] = channelAt(pixel, 0);
      rgba[out + 1] = channelAt(pixel, 1);
      rgba[out + 2] = channelAt(pixel, 2);
      rgba[out + 3] = channelAt(pixel, 3);
    }
  }
  return averageColorFromRgba(rgba, header.width, header.height);
}

/** Decode fetched thumbnail bytes to a mean colour, or null. */
export async function colorFromImageBytes(bytes) {
  if (!bytes || bytes.length < 8) return null;
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      return decodeJpegColor(bytes);
    }
    const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (pngSignature.every((v, i) => bytes[i] === v)) {
      return await decodePngColor(bytes);
    }
  } catch {
    return null;
  }
  return null; // WebP/GIF/etc: unsupported, honestly unknown.
}

async function readBodyCapped(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!response.body?.getReader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.length <= maxBytes ? buffer : null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Fetch one provider thumbnail under the extraction guards and
 * return its mean colour, or null on any failure. Exported for
 * tests; production callers go through populateDominantColor.
 */
export async function fetchThumbnailColor(
  url,
  { fetchImpl = fetch, timeoutMs = EXTRACTION_TIMEOUT_MS } = {},
) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (!(timeoutMs > 0)) return null;
  try {
    const response = await fetchImpl(url, {
      headers: {
        "User-Agent": USER_AGENT,
        // Art Institute IIIF 403s some clients without this.
        "AIC-User-Agent": USER_AGENT,
        Accept: "image/jpeg,image/png",
      },
      redirect: "follow",
      // Never longer than the standard cap, and never longer than
      // the caller's remaining extraction budget.
      signal: AbortSignal.timeout(
        Math.min(EXTRACTION_TIMEOUT_MS, timeoutMs),
      ),
    });
    if (!response.ok) return null;
    // Redirects must stay on https too.
    if (response.url && !response.url.startsWith("https://")) return null;
    const contentType = response.headers?.get?.("content-type") || "";
    if (!contentType.toLowerCase().startsWith("image/")) return null;
    const bytes = await readBodyCapped(response, MAX_THUMBNAIL_BYTES);
    if (!bytes) return null;
    return await colorFromImageBytes(bytes);
  } catch {
    return null;
  }
}

/**
 * Known-colour lookup with NO remote extraction (WS22): provider-
 * supplied colour, isolate cache, then KV cache. Returns
 * { hit, color, source }; `hit: true, color: null` means the
 * colour is known-unknown (cached extraction failure, or no
 * extractable thumbnail) and must not spend remote budget.
 * Only a miss (`hit: false`) may launch a remote extraction,
 * and only those launches count against the extraction budget.
 */
export async function lookupKnownColor(item, { env = null } = {}) {
  const supplied = normalizeHexColor(item?.metadata?.dominantColor);
  if (supplied) return { hit: true, color: supplied, source: "supplied" };
  if (!item?.metadata || !item.id) {
    return { hit: true, color: null, source: "unsupported" };
  }
  const isolateHit = isolateGet(item.id);
  if (isolateHit !== undefined) {
    return { hit: true, color: isolateHit, source: "isolate-cache" };
  }
  const kvHit = await getCachedJson(env, `color:v1:${item.id}`);
  const kvColor = normalizeHexColor(kvHit?.color);
  if (kvColor) {
    isolateSet(item.id, kvColor);
    return { hit: true, color: kvColor, source: "kv-cache" };
  }
  if (!thumbnailUrlFor(item)) {
    return { hit: true, color: null, source: "unsupported" };
  }
  return { hit: false, color: null, source: null };
}

/**
 * Ensure item.metadata.dominantColor is a real colour or null,
 * extracting lazily when the provider did not supply one.
 * Cache order: provider field -> isolate Map -> KV (when bound;
 * kvCache helpers no-op unbound) -> thumbnail fetch/decode.
 * Returns the colour (also written onto the item).
 */
export async function populateDominantColor(
  item,
  { env = null, fetchImpl = fetch, timeoutMs = null } = {},
) {
  const known = await lookupKnownColor(item, { env });
  if (known.hit) {
    if (item?.metadata) item.metadata.dominantColor = known.color;
    return known.color;
  }
  item.metadata.dominantColor = null;
  const kvKey = `color:v1:${item.id}`;

  const thumbnailUrl = thumbnailUrlFor(item);
  const extracted = thumbnailUrl
    ? await fetchThumbnailColor(thumbnailUrl, {
        fetchImpl,
        ...(timeoutMs === null ? {} : { timeoutMs }),
      })
    : null;
  const color = normalizeHexColor(extracted);
  // A failure under a caller-imposed budget shorter than the
  // standard extraction timeout may just mean "ran out of budget",
  // not "this thumbnail is dead" — do not poison the isolate
  // failure cache with it, so the next request can retry with a
  // full budget. Genuine failures at the full timeout still cache.
  const budgetLimited =
    timeoutMs !== null && timeoutMs < EXTRACTION_TIMEOUT_MS;
  if (color || !budgetLimited) {
    isolateSet(item.id, color);
  }
  if (color) {
    // Fire-and-forget is not safe outside waitUntil; the put is
    // awaited but kvCache swallows errors and no-ops unbound.
    await setCachedJson(env, kvKey, { color }, KV_SUCCESS_TTL_SECONDS);
  }
  item.metadata.dominantColor = color;
  return color;
}
