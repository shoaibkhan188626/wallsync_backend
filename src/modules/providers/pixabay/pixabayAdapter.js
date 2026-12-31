import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const PIXABAY_API = "https://pixabay.com/api/";

// Pixabay: abstract + art illustrations. Env-gated on
// PIXABAY_API_KEY (free key, 100 req/60s). Pixabay's API terms
// require caching results (24h) and serving kept images from
// our own host instead of permanent hotlinking, so image URLs
// point at the Worker's /img/pixabay proxy (fixed CDN host,
// 24h edge + browser cache) and feed pages sit in the KV page
// cache like every provider.
function isConfigured(env) {
  return Boolean(env?.PIXABAY_API_KEY);
}

export function pixabayUrl({ query, category, page, pageSize, env }) {
  const url = new URL(PIXABAY_API);
  url.searchParams.set("key", env.PIXABAY_API_KEY);
  url.searchParams.set(
    "q",
    category === "abstract"
      ? "abstract art"
      : String(query || "abstract art").trim(),
  );
  url.searchParams.set("image_type", "illustration");
  url.searchParams.set("orientation", "vertical");
  // Ask upstream for gate-sized originals only: without this the
  // popular vertical illustrations are mostly below the 720x1080
  // quality gate and every hit was filtered out (live 2026-12-31:
  // provider answered, count 0).
  url.searchParams.set("min_width", "720");
  url.searchParams.set("min_height", "1080");
  url.searchParams.set("safesearch", "true");
  url.searchParams.set("order", "popular");
  url.searchParams.set("page", String(Math.max(1, page || 1)));
  url.searchParams.set(
    "per_page",
    String(Math.min(Math.max((pageSize || 20) * 2, 3), 200)),
  );
  return url.toString();
}

// Rewrite a Pixabay image URL onto our proxy; anything else is
// dropped rather than hotlinked. Real API shape (verified
// 2026-12-31): webformatURL/largeImageURL are pixabay.com/get/...
// (24h-valid), only previewURL is cdn.pixabay.com/photo/... --
// allowing only the CDN host filtered out every hit (raw=200
// mapped=0 live).
export function pixabayProxyUrl(rawUrl, env) {
  try {
    const parsed = new URL(rawUrl);
    const allowed =
      (parsed.hostname === "cdn.pixabay.com" && parsed.pathname.startsWith("/photo/")) ||
      (parsed.hostname === "pixabay.com" && parsed.pathname.startsWith("/get/"));
    if (!allowed) return null;
    const base = String(env?.PUBLIC_BASE_URL || "").replace(/\/$/, "");
    if (!base) return null;
    return `${base}/img/pixabay${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function mapPixabayItem(row, categoryHint = null, categoryFromQuery = false, env) {
  if (!row?.id) return null;
  const previewUrl = pixabayProxyUrl((row.webformatURL || "").replace(/_640(\.[a-z]+)$/i, "_340$1") || row.previewURL, env); // 340px CDN variant for grid, webformat 640 only as original fallback
  const originalUrl = pixabayProxyUrl(row.largeImageURL || row.webformatURL, env);
  if (!previewUrl || !originalUrl) return null;
  const tags = [
    ...String(row.tags || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
    "abstract",
    "digital art",
  ];
  const user = cleanIdentity(row.user);
  return buildWallpaper({
    id: `pixabay_${row.id}`,
    source: {
      provider: "pixabay",
      externalId: String(row.id),
      previewUrl,
      originalUrl,
      photographer: user || "Pixabay",
      photographerInfo: user
        ? photographerInfo({ id: user, name: user, support: "search" })
        : photographerInfo(),
      attributionUrl: row.pageURL || "https://pixabay.com/",
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({ provider: "pixabay" }),
    metadata: {
      title: tags.slice(0, 3).join(", ") || `Pixabay illustration ${row.id}`,
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      width: Number(row.imageWidth) || null,
      height: Number(row.imageHeight) || null,
      dominantColor: null,
      tags,
    },
  });
}

export const pixabayAdapter = createProvider({
  name: "pixabay",
  popularQuery: "abstract art",
  isConfigured,
  buildSearchUrl: pixabayUrl,
  extractItems: (json) => json?.hits || [],
  mapItem: mapPixabayItem,
  photographer: { support: "search" },
});
