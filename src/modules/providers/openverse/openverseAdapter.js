import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import { createProvider, buildWallpaper } from "../createProvider.js";

const OPENVERSE_API = "https://api.openverse.org/v1/images/";

function mapOpenverseItem(item, categoryHint = null, categoryFromQuery = false) {
  const previewUrl = item?.thumbnail || item?.url;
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
      dominantColor: "#161A22",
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
