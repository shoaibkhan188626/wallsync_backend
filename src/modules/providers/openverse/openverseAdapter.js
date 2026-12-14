import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import { createProvider, buildWallpaper } from "../createProvider.js";

const OPENVERSE_API = "https://api.openverse.org/v1/images/";

// Openverse's own thumbnail proxy (api.openverse.org/v1/images/<id>/thumb/)
// returns HTTP 424 for some Wikimedia-sourced items, which left those cards
// blank in the app even though the original file loads fine. For originals
// hosted on upload.wikimedia.org, derive Wikimedia's scaled thumbnail
// instead. 960px is a standard Wikimedia thumb width (arbitrary widths such
// as 1080px are rejected with HTTP 400). Filename encoding is preserved
// exactly as it appears in the original URL.
export function wikimediaThumbUrl(url) {
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "upload.wikimedia.org") return null;
  const match = parsed.pathname.match(
    /^\/wikipedia\/([^/]+)\/([0-9a-f])\/([0-9a-f]{2})\/([^/]+)$/i,
  );
  if (!match) return null;
  const [, project, a, ab, filename] = match;
  // Only plain raster files follow the 960px-<filename> thumb pattern;
  // SVG/TIFF originals get a converted suffix, so leave those to the
  // Openverse thumbnail.
  if (!/\.(jpe?g|png|gif|webp)$/i.test(filename)) return null;
  return `https://upload.wikimedia.org/wikipedia/${project}/thumb/${a}/${ab}/${filename}/960px-${filename}`;
}

export function mapOpenverseItem(item, categoryHint = null, categoryFromQuery = false) {
  const previewUrl = wikimediaThumbUrl(item?.url) || item?.thumbnail || item?.url;
  const originalUrl = item?.url || previewUrl;
  if (!item?.id || !previewUrl) return null;
  const tags = Array.isArray(item.tags)
    ? item.tags.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean)
    : [];
  return buildWallpaper({
    id: `openverse_${item.id}`,
    source: {
      provider: "openverse",
      externalId: String(item.id),
      previewUrl,
      originalUrl,
      photographer: item.creator || "Openverse Contributor",
      attributionUrl: item.foreign_landing_url || item.creator_url || "https://openverse.org/",
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({
      provider: "openverse",
      rawLicense: item.license,
      rawVersion: item.license_version,
      rawLicenseUrl: item.license_url,
    }),
    metadata: {
      title: item.title || "Openverse Image",
      categories: extractCategories(tags, categoryHint, { explicitFromQuery: categoryFromQuery }),
      width: Number(item.width) || null,
      height: Number(item.height) || null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags,
    },
  });
}

export const openverseAdapter = createProvider({
  name: "openverse",
  popularQuery: "landscape architecture art",
  buildSearchUrl({ query, page, pageSize }) {
    const url = new URL(OPENVERSE_API);
    url.searchParams.set("q", query || "wallpaper");
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(Math.min(Math.max(pageSize, 1), 20)));
    url.searchParams.set("license_type", "commercial,modification");
    url.searchParams.set("license", "by,by-sa,cc0,pdm");
    url.searchParams.set("categories", "photograph");
    url.searchParams.set("aspect_ratio", "tall");
    url.searchParams.set("size", "large");
    return url.toString();
  },
  extractItems: (json) => json?.results || [],
  mapItem: mapOpenverseItem,
});
