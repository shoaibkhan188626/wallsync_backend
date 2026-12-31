import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";
import { USER_AGENT } from "../../../shared/constants.js";

const WALLPAPERSCOM_API = "https://wallpapers.com/api/v1/keyword";

// Wallpapers.com: general catalogue via its free read-only API
// (60 calls/min with a key, X-API-Key header). Env-gated on
// WALLPAPERSCOM_API_KEY. Docs: API responses free to use, images
// carry the licence on each wallpaper page (most free with
// attribution) and linking back to credit_url is required --
// recorded honestly as free-app use, no commercial claim.
//
// The keyword endpoint returns the first N (max 60) with no
// pagination and no dimensions, and `high` is capped at 900px
// tall (below the quality gate). The site's own `hd` variant of
// the same file is the real wallpaper (verified live
// 2026-12-31: 768x1366..2667x4000 portrait samples). So we
// fetch limit=60 once, slice pages locally, and verify each
// item's real dimensions from the hd JPEG header (range fetch,
// fail-closed) before mapping -- landscape/square/below-gate
// items never reach the feed.
function isConfigured(env) {
  return Boolean(env?.WALLPAPERSCOM_API_KEY);
}

const CATEGORY_SLUGS = {
  nature: "nature",
  architecture: "architecture",
  space: "space",
  automotive: "car",
  wildlife: "animal",
  travel: "travel",
  cinematic: "dark",
  abstract: "abstract",
  gaming: "gaming",
  anime: "anime",
  minimal: "minimal",
  amoled: "black",
  city: "city",
  ocean: "ocean",
  mountains: "mountain",
  flowers: "flower",
  forest: "forest",
  beach: "beach",
  technology: "technology",
  sports: "sports",
  food: "food",
  art: "art",
  gradient: "gradient",
  neon: "neon",
  retro: "retro",
  music: "music",
  islamic: "mosque",
  winter: "winter",
  autumn: "autumn",
  superhero: "superhero",
};

export function wallpaperscomSlug({ query, category }) {
  if (category && CATEGORY_SLUGS[category]) return CATEGORY_SLUGS[category];
  const words = String(query || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((word) => word && !["wallpaper", "wallpapers", "photography", "photo", "art", "illustration", "hd", "4k"].includes(word));
  // Keyword slugs are single concepts; a multi-word slug 404s.
  return words[0] || "nature";
}

export function wallpaperscomUrl({ query, category }) {
  const slug = wallpaperscomSlug({ query, category });
  return `${WALLPAPERSCOM_API}/${encodeURIComponent(slug)}?limit=60`;
}

export function wallpaperscomHdUrl(highUrl) {
  try {
    const url = new URL(highUrl);
    if (url.hostname !== "wallpapers.com" || !url.pathname.startsWith("/images/high/")) {
      return null;
    }
    url.pathname = url.pathname.replace("/images/high/", "/images/hd/");
    return url.toString();
  } catch {
    return null;
  }
}

// Minimal JPEG SOF parser: dimensions from the first bytes,
// no full download. Returns null on anything unparseable.
export function jpegDimensions(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i += 1; continue; }
    const marker = bytes[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      return width && height ? { width, height } : null;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

// Isolate-local dimension cache: page cache covers repeats
// across isolates; this covers deepening rounds in one request.
const dimensionCache = new Map();

async function verifiedDimensions(item, signal) {
  const hdUrl = wallpaperscomHdUrl(item?.high);
  if (!hdUrl) return null;
  const cached = dimensionCache.get(item.id);
  if (cached) return cached;
  try {
    const response = await fetch(hdUrl, {
      // Their image CDN hotlink-protects: without a same-site
      // Referer the hd fetch is refused from Worker egress
      // (keyword API itself answers fine; live 2026-12-31).
      headers: { "User-Agent": USER_AGENT, Accept: "image/*", Referer: "https://wallpapers.com/" },
      // Image URLs 301 to a renamed slug on the same host;
      // manual redirect handling rejected every item live.
      redirect: "follow",
      signal: signal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([AbortSignal.timeout(6000), signal])
        : AbortSignal.timeout(6000),
      cf: { cacheEverything: true, cacheTtl: 2592000 },
    });
    if (!response.ok || !response.body) {
      console.log(`[provider:wallpaperscom] dims fetch HTTP ${response.status}`);
      return null;
    }
    // Stream only the header bytes, then cancel.
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    while (received < 16384) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
    }
    await reader.cancel().catch(() => {});
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const dims = jpegDimensions(bytes.subarray(0, 16384));
    if (dims) dimensionCache.set(item.id, dims);
    return dims;
  } catch (error) {
    console.log(`[provider:wallpaperscom] dims fetch error ${error?.name || "unknown"}: ${String(error?.message || "").slice(0, 120)}`);
    return null;
  }
}

// Attach verified dimensions; drop anything unverified,
// landscape, square, or below 720x1080 (fail-closed gate).
// Verified dimensions are KV-cached (one map for all ids) so
// repeat pages cost no image fetches; first sight of an item
// costs one header fetch. Slice size is capped in extractItems
// because 60 dimension fetches in one page blew the Worker
// subrequest budget live (raw=60 mapped=0, 2026-12-31).
export async function prepareWallpaperscomItems(items, { env, signal } = {}) {
  let kvDims = {};
  try {
    kvDims = (await env?.CACHE?.get("wpc:dims:v1", "json")) || {};
  } catch { kvDims = {}; }
  let dirty = false;
  const out = new Array(items.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      let dims = kvDims[item.id]
        ? { width: kvDims[item.id][0], height: kvDims[item.id][1] }
        : await verifiedDimensions(item, signal);
      if (dims && !kvDims[item.id]) {
        kvDims[item.id] = [dims.width, dims.height];
        dirty = true;
      }
      if (dims && dims.height > dims.width && dims.width >= 720 && dims.height >= 1080) {
        out[index] = { ...item, _width: dims.width, _height: dims.height };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, worker));
  if (dirty) {
    try {
      await env?.CACHE?.put("wpc:dims:v1", JSON.stringify(kvDims), { expirationTtl: 2592000 });
    } catch { /* cache write is best-effort */ }
  }
  return out.filter(Boolean);
}

export function mapWallpaperscomItem(row, categoryHint = null, categoryFromQuery = false) {
  if (!row?.id) return null;
  const originalUrl = wallpaperscomHdUrl(row.high);
  let previewOk = false;
  try {
    const thumb = new URL(row.thumb);
    previewOk = thumb.hostname === "wallpapers.com" && thumb.pathname.startsWith("/images/thumbnail/");
  } catch { previewOk = false; }
  if (!originalUrl || !previewOk) return null;
  const tags = [row.title, row.alt, categoryHint].filter(Boolean).map(String);
  return buildWallpaper({
    id: `wallpaperscom_${row.id}`,
    source: {
      provider: "wallpaperscom",
      externalId: String(row.id),
      previewUrl: row.thumb,
      originalUrl,
      photographer: cleanIdentity(row.credit) || "Wallpapers.com",
      photographerInfo: photographerInfo({ name: "Wallpapers.com" }),
      // Docs require linking back to credit_url.
      attributionUrl: cleanIdentity(row.credit_url) || "https://wallpapers.com/",
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({ provider: "wallpaperscom" }),
    metadata: {
      title: cleanIdentity(row.title) || `Wallpapers.com wallpaper ${row.id}`,
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      width: Number(row._width) || null,
      height: Number(row._height) || null,
      dominantColor: null,
      tags,
    },
  });
}

export const wallpaperscomAdapter = createProvider({
  name: "wallpaperscom",
  popularQuery: "travel",
  isConfigured,
  headers: (env) => ({ "X-API-Key": env.WALLPAPERSCOM_API_KEY }),
  // Anonymous calls are documented to work (throttled per IP);
  // fall back if the key is rejected by the read API.
  fallbackHeaders: () => ({}),
  buildSearchUrl: wallpaperscomUrl,
  // No upstream pagination: limit=60 fetched once, sliced here.
  extractItems: (json, { page = 1, pageSize = 20 } = {}) => {
    const items = json?.items || [];
    // Cap per-page dimension verifications (subrequest budget).
    const chunk = Math.min(Math.max(1, pageSize), 6);
    const start = (Math.max(1, page) - 1) * chunk;
    return items.slice(start, start + chunk);
  },
  prepareItems: prepareWallpaperscomItems,
  mapItem: mapWallpaperscomItem,
  photographer: { support: "unsupported" },
});
