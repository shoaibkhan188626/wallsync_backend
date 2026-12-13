import { normalizeLicense } from "../../licensing/licenseMapper.js";
import {
  extractCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";

const UNSPLASH_API = "https://api.unsplash.com";

function normalizeUnsplashPhoto(photo, categoryHint = null) {
  const previewUrl =
    photo?.urls?.regular || photo?.urls?.small || photo?.urls?.full;
  const originalUrl = photo?.urls?.full || photo?.urls?.raw || previewUrl;

  if (!photo?.id || !previewUrl) {
    return null;
  }

  const width = Number(photo.width || 1080);
  const height = Number(photo.height || 1920);
  const title =
    photo.description ||
    photo.alt_description ||
    `Photography by ${photo.user?.name || "Unsplash Creator"}`;

  const tags = Array.isArray(photo.tags)
    ? photo.tags.map((t) => t?.title).filter(Boolean)
    : [];

  const categories = extractCategories(tags, categoryHint);

  const utm = "?utm_source=wallsync&utm_medium=referral";
  const attributionUrl = photo.user?.links?.html
    ? `${photo.user.links.html}${utm}`
    : `https://unsplash.com/${utm}`;

  const candidate = {
    id: `unsplash_${photo.id}`,
    source: {
      provider: "unsplash",
      externalId: String(photo.id),
      previewUrl,
      originalUrl,
      photographer:
        photo.user?.name || photo.user?.username || "Unsplash Photographer",
      attributionUrl,
      downloadUrl: photo.links?.download_location || originalUrl,
    },
    license: normalizeLicense({ provider: "unsplash" }),
    metadata: {
      title: title.charAt(0).toUpperCase() + title.slice(1),
      categories,
      width,
      height,
      orientation: height >= width ? "portrait" : "landscape",
      dominantColor: photo.color || "#141820",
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

export const unsplashAdapter = {
  name: "unsplash",

  isConfigured(env) {
    return Boolean(env?.UNSPLASH_ACCESS_KEY);
  },

  async search({
    query = "wallpaper",
    category = null,
    page = 1,
    pageSize = 30,
    env,
  } = {}) {
    if (!this.isConfigured(env)) {
      return [];
    }

    const url = new URL(`${UNSPLASH_API}/search/photos`);
    url.searchParams.set("query", query || "wallpaper");
    url.searchParams.set("page", String(page));
    url.searchParams.set(
      "per_page",
      String(Math.min(Math.max(pageSize, 1), 30)),
    );

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Client-ID ${env.UNSPLASH_ACCESS_KEY}`,
        "Accept-Version": "v1",
      },
    });

    if (!response.ok) {
      throw new Error(`Unsplash API error: HTTP ${response.status}`);
    }

    const json = await response.json();
    const results = json?.results || [];

    return results
      .map((item) => normalizeUnsplashPhoto(item, category))
      .filter(Boolean);
  },

  async getPopular({ page = 1, pageSize = 30, env } = {}) {
    if (!this.isConfigured(env)) {
      return [];
    }

    const url = new URL(`${UNSPLASH_API}/photos`);
    url.searchParams.set("order_by", "popular");
    url.searchParams.set("page", String(page));
    url.searchParams.set(
      "per_page",
      String(Math.min(Math.max(pageSize, 1), 30)),
    );

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Client-ID ${env.UNSPLASH_ACCESS_KEY}`,
        "Accept-Version": "v1",
      },
    });

    if (!response.ok) {
      throw new Error(`Unsplash popular API error: HTTP ${response.status}`);
    }

    const results = await response.json();
    return (Array.isArray(results) ? results : [])
      .map((item) => normalizeUnsplashPhoto(item))
      .filter(Boolean);
  },

  async recordDownload({ downloadLocation, env } = {}) {
    if (!this.isConfigured(env) || !downloadLocation) {
      return { tracked: false, provider: "unsplash" };
    }

    const response = await fetch(downloadLocation, {
      headers: {
        Authorization: `Client-ID ${env.UNSPLASH_ACCESS_KEY}`,
        "Accept-Version": "v1",
      },
    });

    if (!response.ok) {
      return { tracked: false, provider: "unsplash", status: response.status };
    }

    const json = await response.json();
    return {
      tracked: true,
      provider: "unsplash",
      directUrl: json?.url || null,
    };
  },
};
