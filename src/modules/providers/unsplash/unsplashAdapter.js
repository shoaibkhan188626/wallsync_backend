import { normalizedLicense } from "../../licensing/licenseMapper.js";
import {
  classifyCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";

const UNSPLASH_API = "https://api.unsplash.com";

function normalizeUnsplashPhoto(photo, categoryHint = null) {
  if (!photo?.id || !photo?.urls?.regular) {
    return null;
  }

  const width = Number(photo.width || 0);
  const height = Number(photo.height || 0);
  const title =
    photo.description ||
    photo.alt_description ||
    `Photography by ${photo.user?.name || "Unsplash Creator"}`;

  const tags = Array.isArray(photo.tags)
    ? photo.tags
        .map((t) => t?.title)
        .filter(Boolean)
        .slice(0, 12)
    : [];

  const categories = classifyCategories(
    `${title} ${tags.join(" ")}`,
    categoryHint,
  );

  const utm = "?utm_source=wallsync&utm_medium=referral";
  const attributionUrl = photo.user?.links?.html
    ? `${photo.user.links.html}${utm}`
    : `https://unsplash.com/${utm}`;

  const candidate = {
    id: `unsplash_${photo.id}`,
    source: {
      provider: "unsplash",
      externalId: String(photo.id),
      previewUrl: photo.urls.regular,
      originalUrl: photo.urls.full || photo.urls.raw || photo.urls.regular,
      photographer:
        photo.user?.name || photo.user?.username || "Unsplash Photographer",
      attributionUrl,
      downloadUrl: photo.links?.download_location || photo.urls.full,
    },
    license: normalizedLicense({ provider: "unsplash" }),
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

export const unsplashAdapter = {
  name: "unsplash",

  isConfigured(env) {
    return Boolean(env?.UNSPLASH_ACCESS_KEY);
  },

  async search({
    query = "nature landscape",
    category = null,
    page = 1,
    pageSize = 20,
    env,
  } = {}) {
    if (!this.isConfigured(env)) {
      return [];
    }

    const url = new URL(`${UNSPLASH_API}/search/photos`);
    url.searchParams.set("query", query || "landscape");
    url.searchParams.set("orientation", "portrait");
    url.searchParams.set("content_filter", "high");
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(Math.min(pageSize, 30)));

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

  async getPopular({ page = 1, pageSize = 20, env } = {}) {
    if (!this.isConfigured(env)) {
      return [];
    }

    const url = new URL(`${UNSPLASH_API}/photos`);
    url.searchParams.set("order_by", "popular");
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(Math.min(pageSize, 30)));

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

    // Trigger Unsplash download_location endpoint per API guidelines and return direct image URL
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
