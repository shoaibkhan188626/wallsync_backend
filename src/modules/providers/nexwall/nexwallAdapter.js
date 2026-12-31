import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  photographerInfo,
} from "../createProvider.js";

const NEXWALL_BASE = "https://nexwall.kodnextech.com/api/developer/v1";

// NexWall: curated portrait phone wallpapers (gaming/anime).
// With NEXWALL_API_KEY set, the authenticated endpoint is used
// (free key: 25 req/day after week one, 20/page). Without a key
// the keyless demo endpoint serves up to 10 items (10/min,
// 30/day per IP) so the provider works today and upgrades by
// setting one secret; the KV page cache absorbs repeat reads.
function isConfigured() {
  return true; // demo fallback; key only raises limits
}

export function nexwallUrl({ query, category, page, pageSize, env }) {
  const hasKey = Boolean(env?.NEXWALL_API_KEY);
  const url = new URL(
    hasKey ? `${NEXWALL_BASE}/wallpapers` : `${NEXWALL_BASE}/demo/wallpapers`,
  );
  const search = category ? category : String(query || "").trim();
  if (search) url.searchParams.set("search", search.slice(0, 100));
  url.searchParams.set("sort", "popular");
  url.searchParams.set("type", "image");
  if (hasKey) {
    url.searchParams.set("page", String(Math.max(1, page || 1)));
    url.searchParams.set(
      "per_page",
      String(Math.min(Math.max(pageSize || 20, 1), 20)),
    );
  }
  return url.toString();
}

export function mapNexwallItem(row, categoryHint = null, categoryFromQuery = false) {
  if (!row?.id || !row.image_url || row.type === "live") return null;
  const rawTags = String(row.tags || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const categoryName = row.category?.name || "";
  const tags = [
    ...rawTags,
    categoryName,
    ...(categoryHint === "gaming" ? ["gaming", "video game"] : []),
    ...(categoryHint === "anime" ? ["anime"] : []),
    ...(categoryHint && categoryHint !== "gaming" && categoryHint !== "anime"
      ? [categoryHint]
      : []),
  ].filter(Boolean);
  return buildWallpaper({
    id: `nexwall_${row.id}`,
    source: {
      provider: "nexwall",
      externalId: String(row.id),
      previewUrl: row.thumbnail_url || row.image_url,
      originalUrl: row.image_url,
      photographer: "NexWall",
      photographerInfo: photographerInfo(),
      attributionUrl: "https://nexwall.kodnextech.com/wallpaper-api",
      downloadUrl: row.image_url,
    },
    license: normalizeLicense({ provider: "nexwall" }),
    metadata: {
      title: row.title || `NexWall wallpaper ${row.id}`,
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      width: Number(row.width) || null,
      height: Number(row.height) || null,
      dominantColor: null,
      tags,
    },
  });
}

export const nexwallAdapter = createProvider({
  name: "nexwall",
  popularQuery: "anime",
  isConfigured,
  headers: (env) =>
    env?.NEXWALL_API_KEY
      ? { Authorization: `Bearer ${env.NEXWALL_API_KEY}` }
      : {},
  buildSearchUrl: nexwallUrl,
  extractItems: (json) => json?.data || [],
  mapItem: mapNexwallItem,
  photographer: { support: "unsupported" },
});
