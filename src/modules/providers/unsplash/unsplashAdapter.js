import { normalizeLicense } from "../../licensing/licenseMapper.js";
import {
  extractCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";
import { createProvider, cleanIdentity, photographerInfo } from "../createProvider.js";
import { normalizeHexColor } from "../../color/colorMath.js";

const UNSPLASH_API = "https://api.unsplash.com";

// Unsplash P0 (owner-authorised 2026-12-31): Imgix renditions built
// from urls.raw; searchParams preserves the ixid parameter Unsplash
// requires. Grid preview w=400&q=60&auto=format (Resplash-style:
// small, light, best format for the device); original w=1600&q=90
// is the detail/apply/download rendition, fit=max never upscales.
// The raw/full file is never used for grid or detail display.
function sizedUnsplashUrl(raw, width, quality) {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== "images.unsplash.com") {
      return null;
    }
    url.searchParams.set("w", String(width));
    url.searchParams.set("q", String(quality));
    url.searchParams.set("auto", "format");
    url.searchParams.delete("fm");
    url.searchParams.set("fit", "max");
    return url.toString();
  } catch {
    return null;
  }
}

// SSRF guard for download tracking: the download_location is the only
// URL ever fetched with the Unsplash Authorization header, and only
// when it is exactly an Unsplash API download endpoint. Anything
// client-supplied that is not https://api.unsplash.com/photos/{id}/download
// is refused without any fetch, so the key can never leak to another host.
export function isAllowedUnsplashDownloadUrl(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "api.unsplash.com" &&
      !url.username &&
      !url.password &&
      !url.port &&
      /^\/photos\/[^/]+\/download$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function normalizeUnsplashPhoto(photo, categoryHint = null, categoryFromQuery = false) {
  const previewUrl =
    sizedUnsplashUrl(photo?.urls?.raw, 400, 60) ||
    photo?.urls?.small ||
    photo?.urls?.regular ||
    photo?.urls?.full;
  const originalUrl =
    sizedUnsplashUrl(photo?.urls?.raw, 1600, 90) ||
    photo?.urls?.full ||
    previewUrl;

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

  const categories = extractCategories(tags, categoryHint, {
    explicitFromQuery: categoryFromQuery,
  });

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
      // Username is the stable identity /users/{username}/photos
      // accepts. A name-only payload falls back to search-by-name;
      // neither means no usable identity. Avatar only when the
      // payload supplies a profile image.
      photographerInfo: (() => {
        const username = cleanIdentity(photo.user?.username);
        const name = cleanIdentity(photo.user?.name);
        const profileUrl = photo.user?.links?.html
          ? `${photo.user.links.html}${utm}`
          : null;
        const avatarUrl =
          cleanIdentity(photo.user?.profile_image?.medium) ||
          cleanIdentity(photo.user?.profile_image?.small) ||
          cleanIdentity(photo.user?.profile_image?.large);
        if (username) {
          return photographerInfo({
            id: username,
            name: name || username,
            profileUrl,
            avatarUrl,
            support: "api",
          });
        }
        if (name) {
          return photographerInfo({
            id: name,
            name,
            profileUrl,
            avatarUrl,
            support: "search",
          });
        }
        return photographerInfo({ profileUrl, avatarUrl });
      })(),
      attributionUrl,
      downloadUrl: isAllowedUnsplashDownloadUrl(photo.links?.download_location)
        ? photo.links.download_location
        : originalUrl,
    },
    license: normalizeLicense({ provider: "unsplash" }),
    metadata: {
      title: title.charAt(0).toUpperCase() + title.slice(1),
      categories,
      width,
      height,
      orientation: height >= width ? "portrait" : "landscape",
      // Unsplash supplies a real dominant colour; validate it
      // rather than trusting the payload, null when absent/invalid.
      dominantColor: normalizeHexColor(photo.color),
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

function isConfigured(env) {
  return Boolean(env?.UNSPLASH_ACCESS_KEY);
}

export const unsplashAdapter = createProvider({
  name: "unsplash",
  isConfigured,
  headers: (env) => ({
    Authorization: `Client-ID ${env.UNSPLASH_ACCESS_KEY}`,
    "Accept-Version": "v1",
  }),
  buildSearchUrl({ query, page, pageSize }) {
    const url = new URL(`${UNSPLASH_API}/search/photos`);
    url.searchParams.set("query", query || "wallpaper");
    // The quality gate is portrait-only; without this roughly half
    // of every page (landscape) was fetched just to be rejected,
    // which is why a Travel page returned 11 of 20 (2026-12-15).
    url.searchParams.set("orientation", "portrait");
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(Math.min(Math.max(pageSize, 1), 30)));
    return url.toString();
  },
  buildPopularUrl({ page, pageSize }) {
    // GET /photos (order_by=popular) has no orientation parameter,
    // so popular goes through search with a wallpaper query instead:
    // relevance-ranked portrait results beat a popular page that is
    // half landscape and gets gated away. Registry backfill covers
    // any remaining attrition.
    const url = new URL(`${UNSPLASH_API}/search/photos`);
    url.searchParams.set("query", "wallpaper");
    url.searchParams.set("orientation", "portrait");
    url.searchParams.set("page", String(page));
    url.searchParams.set("per_page", String(Math.min(Math.max(pageSize, 1), 30)));
    return url.toString();
  },
  extractItems: (json) => (Array.isArray(json) ? json : json?.results || []),
  mapItem: normalizeUnsplashPhoto,
  photographer: {
    // Usernames contain no spaces; an id with a space is a display
    // name from a username-less payload, fetched by search.
    support: (id) => (/\s/.test(id) ? "search" : "api"),
    buildUrl({ id, page, pageSize }) {
      const perPage = String(Math.min(Math.max(pageSize, 1), 30));
      if (/\s/.test(id)) {
        const url = new URL(`${UNSPLASH_API}/search/photos`);
        url.searchParams.set("query", id);
        url.searchParams.set("orientation", "portrait");
        url.searchParams.set("page", String(page));
        url.searchParams.set("per_page", perPage);
        return url.toString();
      }
      // GET /users/{username}/photos. orientation=portrait is
      // requested as on search; no key was available to verify it
      // live, and the portrait quality gate plus registry backfill
      // enforce the result either way.
      const url = new URL(
        `${UNSPLASH_API}/users/${encodeURIComponent(id)}/photos`,
      );
      url.searchParams.set("orientation", "portrait");
      url.searchParams.set("page", String(page));
      url.searchParams.set("per_page", perPage);
      return url.toString();
    },
  },
  // Download tracking (P0 SSRF fix): refuse any URL that is not an
  // Unsplash API download endpoint before fetching, never follow
  // redirects with the Authorization header attached.
  async recordDownload({ downloadLocation, env } = {}) {
    if (!isConfigured(env) || !downloadLocation) {
      return { tracked: false, provider: "unsplash" };
    }
    if (!isAllowedUnsplashDownloadUrl(downloadLocation)) {
      return {
        tracked: false,
        provider: "unsplash",
        error: "INVALID_DOWNLOAD_URL",
      };
    }
    let response;
    try {
      response = await fetch(downloadLocation, {
        redirect: "manual",
        headers: {
          Authorization: `Client-ID ${env.UNSPLASH_ACCESS_KEY}`,
          "Accept-Version": "v1",
        },
      });
    } catch {
      return { tracked: false, provider: "unsplash", error: "FETCH_FAILED" };
    }
    if (!response.ok) {
      return { tracked: false, provider: "unsplash", status: response.status };
    }
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return {
      tracked: true,
      provider: "unsplash",
      directUrl: json?.url || null,
    };
  },
});
