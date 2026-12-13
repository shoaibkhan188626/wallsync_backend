import { normalizeLicense } from "../../licensing/licenseMapper.js";
import {
  extractCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";

const OPENVERSE_API = "https://api.openverse.org/v1/images/";

function normalizeOpenverseItem(item, categoryHint = null) {
  const previewUrl = item?.thumbnail || item?.url;
  const originalUrl = item?.url || previewUrl;

  if (!item?.id || !previewUrl) {
    return null;
  }

  const width = Number(item.width || 1080);
  const height = Number(item.height || 1920);
  const title = item.title || "Openverse Image";
  const tags = Array.isArray(item.tags)
    ? item.tags
        .map((t) => (typeof t === "string" ? t : t?.name))
        .filter(Boolean)
    : [];

  const categories = extractCategories(tags, categoryHint);

  const candidate = {
    id: `openverse_${item.id}`,
    source: {
      provider: "openverse",
      externalId: String(item.id),
      previewUrl,
      originalUrl,
      photographer: item.creator || "Openverse Contributor",
      attributionUrl:
        item.foreign_landing_url ||
        item.creator_url ||
        "https://openverse.org/",
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({
      provider: "openverse",
      rawLicense: item.license,
      rawVersion: item.license_version,
      rawLicenseUrl: item.license_url,
    }),
    metadata: {
      title,
      categories,
      width,
      height,
      orientation: height >= width ? "portrait" : "landscape",
      dominantColor: "#161A22",
      tags,
    },
    moderation: {
      status: "approved",
      qualityScore: 1,
      contentClassification: [],
    },
  };

  return evaluateWallpaperCandidate(candidate).approved ? candidate : null;
}

export const openverseAdapter = {
  name: "openverse",

  async search({
    query = "wallpaper",
    category = null,
    page = 1,
    pageSize = 20,
  } = {}) {
    const url = new URL(OPENVERSE_API);
    url.searchParams.set("q", query || "wallpaper");
    url.searchParams.set("page", String(page));
    url.searchParams.set(
      "page_size",
      String(Math.min(Math.max(pageSize, 1), 20)),
    );

    const response = await fetch(url.toString(), {
      headers: {
        "User-Agent": "WallSync-API/1.0 (https://github.com/wallsync)",
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`Openverse API error: HTTP ${response.status}`);
    }

    const json = await response.json();
    const results = json?.results || [];

    return results
      .map((item) => normalizeOpenverseItem(item, category))
      .filter(Boolean);
  },

  async getPopular({ page = 1, pageSize = 20 } = {}) {
    return this.search({ query: "landscape architecture art", page, pageSize });
  },

  async recordDownload() {
    return { tracked: true, provider: "openverse" };
  },
};
