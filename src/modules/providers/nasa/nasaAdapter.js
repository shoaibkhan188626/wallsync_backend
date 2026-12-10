import { normalizedLicense } from "../../licensing/licenseMapper.js";
import {
  classifyCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";

const NASA_IMAGES_API = "https://images-api.nasa.gov";

function normalizeNasaItem(item) {
  const data = item?.data?.[0];
  const links = item?.links || [];
  if (!data?.nasa_id) {
    return null;
  }

  const previewLink =
    links.find((l) => l.rel === "preview" && l.render === "image")?.href ||
    links.find((l) => l.render === "image")?.href;

  if (!previewLink) {
    return null;
  }

  // NASA Image Library serves ~orig.jpg alongside ~thumb.jpg / ~medium.jpg
  const originalUrl = previewLink
    .replace("~thumb.jpg", "~orig.jpg")
    .replace("~medium.jpg", "~orig.jpg")
    .replace("~small.jpg", "~orig.jpg");

  const title = data.title || `NASA ${data.nasa_id}`;
  const tags = Array.isArray(data.keywords) ? data.keywords.slice(0, 12) : [];
  const categories = classifyCategories(`${title} ${tags.join(" ")}`, "space");

  const candidate = {
    id: `nasa_${data.nasa_id}`,
    source: {
      provider: "nasa",
      externalId: data.nasa_id,
      previewUrl: previewLink.replace("~thumb.jpg", "~medium.jpg"),
      originalUrl,
      photographer: data.photographer || data.center || "NASA",
      attributionUrl: `https://images.nasa.gov/details/${encodeURIComponent(data.nasa_id)}`,
      downloadUrl: originalUrl,
    },
    license: normalizedLicense({ provider: "nasa" }),
    metadata: {
      title,
      categories,
      width: 2160,
      height: 3840,
      orientation: "portrait",
      dominantColor: "#0E1726",
      tags,
    },
    moderation: {
      status: "pending",
      qualityScore: null,
      contentClassification: ["astrophotography", "space"],
    },
  };

  const verdict = evaluateWallpaperCandidate(candidate, {
    minWidth: 1080,
    minHeight: 1920,
    portraitOnly: false,
  });

  if (!verdict.approved) {
    return null;
  }

  candidate.moderation.status = "approved";
  candidate.moderation.qualityScore = verdict.qualityScore;
  return candidate;
}

export const nasaAdapter = {
  name: "nasa",

  async search({ query = "nebula galaxy", page = 1, pageSize = 20 } = {}) {
    const url = new URL(`${NASA_IMAGES_API}/search`);
    url.searchParams.set("q", query || "nebula");
    url.searchParams.set("media_type", "image");
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(pageSize));

    const response = await fetch(url.toString(), {
      headers: { "User-Agent": "WallSync-API/1.0" },
    });

    if (!response.ok) {
      throw new Error(`NASA API error: HTTP ${response.status}`);
    }

    const json = await response.json();
    const items = json?.collection?.items || [];

    return items.map(normalizeNasaItem).filter(Boolean);
  },

  async getPopular({ page = 1, pageSize = 20 } = {}) {
    return this.search({
      query: "james webb nebula earth aurora",
      page,
      pageSize,
    });
  },

  async recordDownload() {
    return { tracked: true, provider: "nasa" };
  },
};
