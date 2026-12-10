import { normalizedLicense } from "../../licensing/licenseMapper.js";
import {
  classifyCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";

const OPENVERSE_API = "https://api.openverse.org/v1/images/";

function normalizeOpenverseItem(item, categoryHint = null) {
  if (!item?.id || !item?.url) {
    return null;
  }

  const width = Number(item.width || 0);
  const height = Number(item.height || 0);
  const title = item.title || "Openverse Photograph";
  const tags = Array.isArray(item.tags)
    ? item.tags
        .map((t) => (typeof t === "string" ? t : t?.name))
        .filter(Boolean)
        .slice(0, 12)
    : [];

  const categories = classifyCategories(
    `${title} ${tags.join(" ")}`,
    categoryHint,
  );

  const candidate = {
    id: `openverse_${item.id}`,
    source: {
      provider: "openverse",
      externalId: String(item.id),
      previewUrl: item.thumbnail || item.url,
      originalUrl: item.url,
      photographer: item.creator || "Openverse Contributor",
      attributionUrl:
        item.foreign_landing_url ||
        item.creator_url ||
        "https://openverse.org/",
      downloadUrl: item.url,
    },
    license: normalizedLicense({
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
      status: "pending",
      qualityScore: null,
      contentClassification: ["photography"],
    },
  };

  const verdict = evaluateWallpaperCandidate(candidate, {
    minWidth: 1080,
    minHeight: 1920,
    portraitOnly: true,
  });

  if (!verdict.approved) {
    return null;
  }

  candidate.moderation.status = "approved";
  candidate.moderation.qualityScore = verdict.qualityScore;
  return candidate;
}

export const openverseAdapter = {
  name: "openverse",

  async search({
    query = "mountain landscape",
    category = null,
    page = 1,
    pageSize = 20,
  } = {}) {
    const url = new URL(OPENVERSE_API);
    url.searchParams.set("q", query || "landscape photography");
    url.searchParams.set("category", "photograph");
    url.searchParams.set("aspect_ratio", "tall");
    url.searchParams.set("size", "large");
    url.searchParams.set("license_type", "commercial");
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(pageSize));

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
    return this.search({ query: "mountain mist architecture", page, pageSize });
  },

  async recordDownload() {
    return { tracked: true, provider: "openverse" };
  },
};
