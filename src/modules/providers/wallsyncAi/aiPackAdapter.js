import {
  buildWallpaper,
  fetchJson,
  photographerInfo,
} from "../createProvider.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import { WALLPAPER_CATEGORIES } from "../../../shared/constants.js";

// WallSync AI pack: Shoaib's own AI-generated wallpapers
// (gaming / anime / abstract starter pack), hosted as static
// files with a JSON manifest. The Worker never bundles the
// images; it reads AI_PACK_MANIFEST_URL (e.g. a GitHub Pages
// manifest.json) and serves entries through the same quality
// gate as every other provider. Unset env = provider
// unconfigured, exactly like Smithsonian without its key —
// /v1/config reports it unavailable and aggregation skips it.
//
// Manifest shape (see ai-pack/manifest.json in the pack repo):
//   { "version": 1, "wallpapers": [ {
//       "id": "gaming-samurai-field", "title": "...",
//       "category": "gaming", "tags": ["gaming", ...],
//       "width": 1088, "height": 1920,
//       "previewUrl": "https://.../gaming-samurai-field.jpg",
//       "originalUrl": "https://.../gaming-samurai-field.jpg"
//   } ] }
// A bare top-level array is also accepted. Image URLs may be
// absolute https or relative to the manifest URL (so the same
// manifest works from GitHub raw, GitHub Pages or any static
// host); the resolved URL must be https or the entry is
// dropped, never proxied.

const MANIFEST_TTL_MS = 60 * 60 * 1000;
let manifestCache = { url: null, fetchedAt: 0, items: null };

export function clearAiPackCache() {
  manifestCache = { url: null, fetchedAt: 0, items: null };
}

export function isAiPackConfigured(env) {
  return Boolean(String(env?.AI_PACK_MANIFEST_URL || "").trim());
}

function httpsUrl(value, baseUrl = null) {
  try {
    const url = baseUrl
      ? new URL(String(value || ""), baseUrl)
      : new URL(String(value || ""));
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function mapAiPackItem(item, categoryHint = null, categoryFromQuery = false, baseUrl = null) {
  const previewUrl = httpsUrl(item?.previewUrl || item?.originalUrl, baseUrl);
  const originalUrl = httpsUrl(item?.originalUrl || item?.previewUrl, baseUrl);
  if (!item?.id || !previewUrl || !originalUrl) return null;
  const category = WALLPAPER_CATEGORIES.includes(item.category)
    ? item.category
    : null;
  const tags = Array.isArray(item.tags)
    ? item.tags.map((t) => String(t || "")).filter(Boolean)
    : [];
  // The manifest category is authoritative for our own pack;
  // classifier tags ride along for similar/search matching.
  const categories = new Set(
    extractCategories(tags, categoryHint, { explicitFromQuery: categoryFromQuery }),
  );
  categories.delete("all");
  if (category) categories.add(category);
  return buildWallpaper({
    id: `wallsync-ai_${item.id}`,
    source: {
      provider: "wallsync-ai",
      externalId: String(item.id),
      previewUrl,
      originalUrl,
      photographer: "WallSync AI",
      photographerInfo: photographerInfo({ name: "WallSync AI" }),
      attributionUrl: null,
      downloadUrl: originalUrl,
    },
    // Own asset, generated for WallSync: no third-party licence
    // to verify, and the gate's fail-closed fields are stated
    // explicitly rather than borrowed from a CC entry.
    license: {
      type: "AI-generated for WallSync (own asset)",
      url: null,
      commercialUse: true,
      redistributionAllowed: true,
      attributionRequired: false,
      verifiedAt: new Date().toISOString(),
    },
    metadata: {
      title: String(item.title || "WallSync AI Wallpaper"),
      categories: categories.size > 0 ? Array.from(categories) : ["all"],
      width: Number(item.width) || null,
      height: Number(item.height) || null,
      dominantColor: null,
      tags,
    },
  });
}

async function loadManifest(env, signal) {
  const url = String(env?.AI_PACK_MANIFEST_URL || "").trim();
  if (!url) return [];
  const now = Date.now();
  if (
    manifestCache.url === url &&
    manifestCache.items &&
    now - manifestCache.fetchedAt < MANIFEST_TTL_MS
  ) {
    return manifestCache.items;
  }
  const json = await fetchJson("wallsync-ai", url, { signal });
  const items = Array.isArray(json) ? json : json?.wallpapers;
  if (!Array.isArray(items)) {
    throw new Error("wallsync-ai API error: manifest has no wallpapers array");
  }
  manifestCache = { url, fetchedAt: now, items };
  return items;
}

function pageOf(items, page, pageSize) {
  if (items.length === 0) return [];
  // The pack is a finite local list, and seeded refresh offsets
  // the provider page (seed.js: +1..5) to get a different feed.
  // Without wrapping, a seeded gaming request asks for pack page
  // 2-6 of a 6-image category and gets nothing — live 2026-12-30
  // seeded gaming returned 0 while unseeded returned all 6.
  // Wrap to the first page instead; aggregation dedupes repeats
  // against the seen set, and the seed shuffle still reorders.
  const totalPages = Math.ceil(items.length / pageSize);
  const effectivePage = ((Math.max(1, page) - 1) % totalPages) + 1;
  const start = (effectivePage - 1) * pageSize;
  return items.slice(start, start + pageSize);
}

export const aiPackAdapter = {
  name: "wallsync-ai",
  isConfigured: isAiPackConfigured,

  async search({
    query,
    category = null,
    categoryFromQuery = false,
    page = 1,
    pageSize = 20,
    env,
    signal = null,
  } = {}) {
    if (!isAiPackConfigured(env)) return [];
    const items = await loadManifest(env, signal);
    let pool = items;
    if (category) {
      pool = pool.filter((item) => item?.category === category);
    } else if (query) {
      const tokens = String(query).toLowerCase().split(/\W+/).filter(Boolean);
      pool = pool.filter((item) => {
        const haystack = [item?.title, item?.category, ...(item?.tags || [])]
          .join(" ")
          .toLowerCase();
        return tokens.some((token) => haystack.includes(token));
      });
    }
    return pageOf(pool, page, pageSize)
      .map((item) =>
        mapAiPackItem(item, category, categoryFromQuery, env.AI_PACK_MANIFEST_URL),
      )
      .filter(Boolean);
  },

  async getPopular({ page = 1, pageSize = 20, env, signal = null } = {}) {
    if (!isAiPackConfigured(env)) return [];
    const items = await loadManifest(env, signal);
    return pageOf(items, page, pageSize)
      .map((item) => mapAiPackItem(item, null, false, env.AI_PACK_MANIFEST_URL))
      .filter(Boolean);
  },

  photographerSupport() {
    return "unsupported";
  },

  async getPhotographerWallpapers() {
    return [];
  },

  async recordDownload() {
    return {
      tracked: false,
      provider: "wallsync-ai",
      reason: "provider_has_no_download_tracking",
    };
  },
};
