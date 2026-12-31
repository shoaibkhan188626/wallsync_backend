import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const ARTIC_API = "https://api.artic.edu/api/v1/artworks/search";
const IIIF_BASE = "https://www.artic.edu/iiif/2";

// Art Institute images are served to the app through this Worker's
// /img/artic proxy, never as direct IIIF URLs. Verified live
// 2026-12-30: www.artic.edu IIIF sits behind a Cloudflare bot
// check that 403s the app's "WallSync-Android/1.0" User-Agent (and
// browser/curl UAs), which left every Art Institute card blank in
// the installed app, while a plain okhttp UA and this Worker's own
// server-side fetch both get HTTP 200 image/jpeg. Proxying fixes
// already-installed apps without a rebuild and keeps the upstream
// URL shape server-side. PUBLIC_BASE_URL (Worker var) overrides
// the production default for local/staging Workers.
export const ARTIC_IMAGE_WIDTHS = new Set([128, 400, 843, 1686]);
const ARTIC_IMAGE_ID_PATTERN = /^[A-Za-z0-9-]{3,64}$/;
const DEFAULT_PUBLIC_BASE_URL = "https://wallsync-api.shoaibkhan.workers.dev";

export function isValidArticImageId(imageId) {
  return ARTIC_IMAGE_ID_PATTERN.test(String(imageId || ""));
}

export function articIiifUrl(imageId, width) {
  return `${IIIF_BASE}/${imageId}/full/${width},/0/default.jpg`;
}

export function articProxyUrl(imageId, width, env = null) {
  const base = String(env?.PUBLIC_BASE_URL || DEFAULT_PUBLIC_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  return `${base}/img/artic/${imageId}/${width}.jpg`;
}
const FIELDS =
  "id,title,image_id,artist_id,artist_title,thumbnail,is_public_domain,subject_titles,classification_titles";

// Art Institute of Chicago: keyless, CC0 for public-domain works.
// thumbnail.width/height are the full image dimensions, so the
// portrait/resolution quality gate works on real numbers. Most of the
// collection is landscape, so overfetch ~5x and let the gate filter;
// a portrait-biased popular query keeps the popular feed full
// (verified live: 48 of the first 100 "portrait painting" results
// pass). The bool/query_string form is used because plain q= only
// re-ranks the whole public-domain set — a nonsense search would
// still return paintings instead of an honest empty result.
export function mapArticItem(item, categoryHint = null, categoryFromQuery = false, env = null) {
  // Fail closed: only public-domain works are CC0, whatever the
  // search filter was supposed to return.
  if (
    !item?.id ||
    !isValidArticImageId(item.image_id) ||
    item.is_public_domain !== true
  ) {
    return null;
  }
  // Quality audit 2026-12-15, live: 843 and 1686 are the ONLY
  // widths the AIC IIIF service serves — 1080/1280/1920/2160,
  // full, max and pct:50 all returned HTTP 403, whatever the
  // artwork's native size (samples up to 19848x24629). So the
  // 1686px original (~1MB sample) is the ceiling, not a choice;
  // do not "fix" this to 2160. The 843px preview (~200KB sample)
  // is sharp on a grid card and slightly soft full-screen, which
  // is the trade-off against previewing the 1686px file in-feed.
  const previewUrl = articProxyUrl(item.image_id, 400, env);
  const originalUrl = articProxyUrl(item.image_id, 1686, env);
  const tags = [
    ...(Array.isArray(item.subject_titles) ? item.subject_titles : []),
    ...(Array.isArray(item.classification_titles)
      ? item.classification_titles
      : []),
  ].filter(Boolean);
  return buildWallpaper({
    id: `artic_${item.id}`,
    source: {
      provider: "artic",
      externalId: String(item.id),
      previewUrl,
      originalUrl,
      photographer: item.artist_title || "Art Institute of Chicago",
      // artist_id is the stable identity (term filter on it
      // verified live 2026-12-15); a title-only payload falls back
      // to artist search. The payload supplies no artist profile
      // URL or avatar, so both stay null rather than guessed.
      photographerInfo: (() => {
        const artistId = cleanIdentity(item.artist_id);
        const name = cleanIdentity(item.artist_title);
        if (artistId) {
          return photographerInfo({ id: artistId, name, support: "api" });
        }
        if (name) {
          return photographerInfo({ id: name, name, support: "search" });
        }
        return photographerInfo();
      })(),
      attributionUrl: `https://www.artic.edu/artworks/${item.id}`,
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({ provider: "artic", rawLicense: "cc0" }),
    metadata: {
      title: item.title || "Art Institute of Chicago artwork",
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      width: Number(item.thumbnail?.width) || null,
      height: Number(item.thumbnail?.height) || null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags,
    },
  });
}

export const articAdapter = createProvider({
  name: "artic",
  popularQuery: "portrait painting",
  // AIC asks API clients to identify themselves; without this header
  // some networks get a Cloudflare 403 instead of JSON.
  headers: () => ({
    "AIC-User-Agent":
      "WallSync-API/1.0 (+https://github.com/shoaibkhan188626/wallsync_backend)",
  }),
  buildSearchUrl({ query, page, pageSize }) {
    return articSearchUrl({ query, page, pageSize });
  },
  extractItems: (json) => json?.data || [],
  mapItem: mapArticItem,
  photographer: {
    // Numeric id = artist_id term filter; anything else is an
    // artist name from a title-only payload, fetched by search
    // and post-filtered to exact artist_title matches.
    support: (id) => (/^\d+$/.test(id) ? "api" : "search"),
    buildUrl({ id, page, pageSize }) {
      return /^\d+$/.test(id)
        ? articSearchUrl({ artistId: id, page, pageSize })
        : articSearchUrl({ query: id, page, pageSize });
    },
  },
});

function articSearchUrl({ query = null, artistId = null, page, pageSize }) {
  const url = new URL(ARTIC_API);
  url.searchParams.set("query[bool][must][0][term][is_public_domain]", "true");
  if (artistId) {
    url.searchParams.set(
      "query[bool][must][1][term][artist_id]",
      String(artistId),
    );
  } else {
    // Strip Elasticsearch query_string operators from user text.
    const terms =
      String(query || "")
        .replace(/[^a-zA-Z0-9 ]+/g, " ")
        .replace(/\s+/g, " ")
        .trim() || "portrait";
    url.searchParams.set("query[bool][must][1][query_string][query]", terms);
  }
  url.searchParams.set("fields", FIELDS);
  url.searchParams.set("page", String(page));
  // Overfetch: the portrait gate rejects most of the collection.
  url.searchParams.set(
    "limit",
    String(Math.min(Math.max(pageSize * 3, 1), 60)),
  );
  return url.toString();
}
