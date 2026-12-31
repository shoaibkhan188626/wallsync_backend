import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const WALLHAVEN_API = "https://wallhaven.cc/api/v1/search";

// Wallhaven: community wallpaper catalogue, the deep gaming/anime
// source. SFW only (purity=100, never sketchy/NSFW), portrait
// 9x16, at least 720x1080 so the quality gate passes on real
// dimensions. No key needed for SFW; WALLHAVEN_API_KEY is used
// when set. Rate limit 45/min: the shared fetchJson cooldown on
// 429 plus the KV page cache keep us well inside it.
// WallSync is free and non-commercial (no ads, no sales), which
// is the use Wallhaven's terms permit; the licence record says
// so honestly instead of claiming commercial rights.
export function wallhavenUrl({ query, category, page, env }) {
  const url = new URL(WALLHAVEN_API);
  // Category bitmask: general/anime/people. Anime feed asks the
  // anime catalogue directly; gaming lives in general.
  url.searchParams.set(
    "categories",
    category === "anime" ? "010" : category === "gaming" ? "100" : "110",
  );
  url.searchParams.set("purity", "100"); // SFW only, always
  url.searchParams.set("ratios", "9x16");
  url.searchParams.set("atleast", "720x1080");
  url.searchParams.set("sorting", "toplist");
  url.searchParams.set("order", "desc");
  url.searchParams.set("page", String(Math.max(1, page || 1)));
  const q =
    category === "gaming"
      ? "video game"
      : category === "anime"
        ? ""
        : category
          ? category
          : String(query || "").trim();
  if (q) url.searchParams.set("q", q);
  if (env?.WALLHAVEN_API_KEY) {
    url.searchParams.set("apikey", env.WALLHAVEN_API_KEY);
  }
  return url.toString();
}

export function mapWallhavenItem(row, categoryHint = null, categoryFromQuery = false) {
  if (!row?.id || row.purity !== "sfw" || !row.path) return null;
  const category =
    categoryHint ||
    (row.category === "anime" ? "anime" : null);
  // Search payload carries no tags/title; tag from the catalogue
  // we actually queried so category relevance judges real signal.
  const tags =
    category === "anime"
      ? ["anime", "anime illustration"]
      : category === "gaming"
        ? ["gaming", "video game"]
        : category
          ? [category, "wallpaper art"]
          : ["wallpaper art", "digital art"];
  const title =
    category === "anime"
      ? `Anime wallpaper ${row.id}`
      : category === "gaming"
        ? `Gaming wallpaper ${row.id}`
        : `Wallhaven wallpaper ${row.id}`;
  return buildWallpaper({
    id: `wallhaven_${row.id}`,
    source: {
      provider: "wallhaven",
      externalId: String(row.id),
      previewUrl: row.thumbs?.small || row.thumbs?.large || row.thumbs?.original || row.path,
      originalUrl: row.path,
      photographer: "Wallhaven community",
      photographerInfo: photographerInfo(),
      attributionUrl: row.url || `https://wallhaven.cc/w/${row.id}`,
      downloadUrl: row.path,
    },
    license: normalizeLicense({ provider: "wallhaven" }),
    metadata: {
      title,
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      width: Number(row.dimension_x) || null,
      height: Number(row.dimension_y) || null,
      dominantColor: Array.isArray(row.colors) ? row.colors[0] : null,
      tags,
    },
  });
}

export const wallhavenAdapter = createProvider({
  name: "wallhaven",
  popularQuery: "",
  buildSearchUrl: wallhavenUrl,
  extractItems: (json) => json?.data || [],
  mapItem: mapWallhavenItem,
  photographer: { support: "unsupported" },
});
