import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const ALPHACODERS_API = "https://api.alphacoders.com/4.0";

// Alpha Coders: mobile wallpaper catalogue, gaming/anime depth.
// Env-gated on ALPHACODERS_API_KEY (personal key: 30/min,
// 500/day; personal/open-source use only, monetized commercial
// use needs a negotiated key -- WallSync is free, no ads, no
// sales, recorded honestly in the licence entry). Family-
// friendly results only per API docs. We ask upstream for
// mobile_wallpaper at least 720x1080 with a portrait ratio
// window, and the quality gate re-checks real dimensions.
function isConfigured(env) {
  return Boolean(env?.ALPHACODERS_API_KEY);
}

function searchTerm({ query, category }) {
  if (category === "gaming") return "video game";
  if (category) return category;
  return String(query || "").trim();
}

export function alphacodersUrl({ query, category, page, env }) {
  const term = searchTerm({ query, category });
  const url = new URL(`${ALPHACODERS_API}/${term ? "search" : "contents"}`);
  url.searchParams.set("auth", env.ALPHACODERS_API_KEY);
  url.searchParams.set("content_type", "mobile_wallpaper");
  url.searchParams.set("sort", "highest_rated");
  url.searchParams.set("width", "720");
  url.searchParams.set("height", "1080");
  url.searchParams.set("operator", "min");
  url.searchParams.set("min_ratio", "0.4");
  url.searchParams.set("max_ratio", "0.75");
  url.searchParams.set("page", String(Math.max(1, page || 1)));
  if (term) url.searchParams.set("term", term.slice(0, 128));
  return url.toString();
}

function isAlphaImageUrl(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname === "mfiles.alphacoders.com" ||
        /^images\d*\.alphacoders\.com$/.test(url.hostname))
    );
  } catch {
    return false;
  }
}

export function mapAlphacodersItem(row, categoryHint = null, categoryFromQuery = false) {
  if (!row?.content_id || row.content_type !== "mobile_wallpaper") return null;
  if (!isAlphaImageUrl(row.src) || !isAlphaImageUrl(row.thumb)) return null;
  const tagNames = (Array.isArray(row.tags) ? row.tags : [])
    .map((tag) => cleanIdentity(tag?.name))
    .filter(Boolean);
  const tags = [...tagNames];
  if (categoryHint === "gaming") tags.push("gaming", "video game");
  if (categoryHint === "anime") tags.push("anime", "anime illustration");
  if (categoryHint && categoryHint !== "gaming" && categoryHint !== "anime") {
    tags.push(categoryHint);
  }
  const submitter = cleanIdentity(row.submitted_by?.name);
  return buildWallpaper({
    id: `alphacoders_${row.content_id}`,
    source: {
      provider: "alphacoders",
      externalId: String(row.content_id),
      // thumb is the 350px still (webp); src is the full file.
      previewUrl: row.thumb,
      originalUrl: row.src,
      photographer: submitter || "Alpha Coders community",
      photographerInfo: photographerInfo({
        name: submitter,
        profileUrl: cleanIdentity(row.submitted_by?.url),
      }),
      attributionUrl: row.url_page || "https://alphacoders.com/",
      downloadUrl: row.src,
    },
    license: normalizeLicense({ provider: "alphacoders" }),
    metadata: {
      title: cleanIdentity(row.name) || `Alpha Coders wallpaper ${row.content_id}`,
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      width: Number(row.width) || null,
      height: Number(row.height) || null,
      dominantColor: null,
      tags,
    },
  });
}

export const alphacodersAdapter = createProvider({
  name: "alphacoders",
  popularQuery: "",
  isConfigured,
  buildSearchUrl: alphacodersUrl,
  buildPopularUrl: ({ page, env }) => alphacodersUrl({ page, env }),
  extractItems: (json) => {
    if (json?.success === false) {
      throw new Error(`alphacoders API error: ${json.error || "request failed"}`);
    }
    return json?.contents || [];
  },
  mapItem: mapAlphacodersItem,
  photographer: { support: "unsupported" },
});
