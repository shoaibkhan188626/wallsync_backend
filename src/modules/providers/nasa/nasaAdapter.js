import { normalizeLicense } from "../../licensing/licenseMapper.js";
import {
  extractCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";

const NASA_IMAGES_API = "https://images-api.nasa.gov";

function normalizeNasaItem(item, categoryHint = null) {
  const data = item?.data?.[0];
  const links = item?.links || [];
  if (!data?.nasa_id) {
    return null;
  }

  const verifiedPreviewUrl =
    links.find((l) => l.rel === "preview" && l.render === "image")?.href ||
    links.find((l) => l.render === "image")?.href ||
    links[0]?.href;

  if (!verifiedPreviewUrl || !verifiedPreviewUrl.startsWith("http")) {
    return null;
  }

  const originalUrl = verifiedPreviewUrl
    .replace("~thumb.jpg", "~large.jpg")
    .replace("~small.jpg", "~large.jpg")
    .replace("~medium.jpg", "~large.jpg");

  const title = data.title || `NASA ${data.nasa_id}`;
  const tags = Array.isArray(data.keywords) ? data.keywords : [];
  const categories = extractCategories(tags, categoryHint);

  const candidate = {
    id: `nasa_${data.nasa_id}`,
    source: {
      provider: "nasa",
      externalId: data.nasa_id,
      previewUrl: verifiedPreviewUrl,
      originalUrl,
      photographer: data.photographer || data.center || "NASA",
      attributionUrl: `https://images.nasa.gov/details/${encodeURIComponent(data.nasa_id)}`,
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({ provider: "nasa" }),
    metadata: {
      title,
      categories,
      width: null, // NASA Images API does not report dimensions; do not fabricate
      height: null,
      orientation: "unknown",
      dominantColor: "#0E1726",
      tags,
    },
    moderation: { status: "pending", qualityScore: 0, contentClassification: [] },
  };

  const verdict = evaluateWallpaperCandidate(candidate);
  if (!verdict.approved) return null;
  candidate.moderation = {
    status: "approved",
    qualityScore: verdict.qualityScore,
    contentClassification: [],
  };
  return candidate;
}

export const nasaAdapter = {
  name: "nasa",

  async search({
    query = "space",
    category = null,
    page = 1,
    pageSize = 30,
  } = {}) {
    const url = new URL(`${NASA_IMAGES_API}/search`);
    url.searchParams.set("q", query || "space");
    url.searchParams.set("media_type", "image");
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(Math.max(pageSize, 20)));

    const response = await fetch(url.toString(), {
      headers: {
        "User-Agent": "WallSync-API/1.0",
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`NASA API error: HTTP ${response.status}`);
    }

    const json = await response.json();
    const items = json?.collection?.items || [];

    return items
      .map((item) => normalizeNasaItem(item, category))
      .filter(Boolean);
  },

  async getPopular({ page = 1, pageSize = 30 } = {}) {
    return this.search({ query: "nebula galaxy earth", page, pageSize });
  },

  async recordDownload() {
    return { tracked: true, provider: "nasa" };
  },
};
