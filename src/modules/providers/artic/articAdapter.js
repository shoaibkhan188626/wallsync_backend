import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import { createProvider, buildWallpaper } from "../createProvider.js";

const ARTIC_API = "https://api.artic.edu/api/v1/artworks/search";
const IIIF_BASE = "https://www.artic.edu/iiif/2";
const FIELDS =
  "id,title,image_id,artist_title,thumbnail,is_public_domain,subject_titles,classification_titles";

// Art Institute of Chicago: keyless, CC0 for public-domain works.
// thumbnail.width/height are the full image dimensions, so the
// portrait/resolution quality gate works on real numbers. Most of the
// collection is landscape, so overfetch ~5x and let the gate filter;
// a portrait-biased popular query keeps the popular feed full
// (verified live: 48 of the first 100 "portrait painting" results
// pass). The bool/query_string form is used because plain q= only
// re-ranks the whole public-domain set — a nonsense search would
// still return paintings instead of an honest empty result.
export function mapArticItem(item, categoryHint = null, categoryFromQuery = false) {
  // Fail closed: only public-domain works are CC0, whatever the
  // search filter was supposed to return.
  if (!item?.id || !item?.image_id || item.is_public_domain !== true) {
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
  const previewUrl = `${IIIF_BASE}/${item.image_id}/full/843,/0/default.jpg`;
  const originalUrl = `${IIIF_BASE}/${item.image_id}/full/1686,/0/default.jpg`;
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
    const url = new URL(ARTIC_API);
    // Strip Elasticsearch query_string operators from user text.
    const terms =
      String(query || "")
        .replace(/[^a-zA-Z0-9 ]+/g, " ")
        .replace(/\s+/g, " ")
        .trim() || "portrait";
    url.searchParams.set("query[bool][must][0][term][is_public_domain]", "true");
    url.searchParams.set("query[bool][must][1][query_string][query]", terms);
    url.searchParams.set("fields", FIELDS);
    url.searchParams.set("page", String(page));
    // Overfetch: the portrait gate rejects most of the collection.
    url.searchParams.set(
      "limit",
      String(Math.min(Math.max(pageSize * 5, 1), 100)),
    );
    return url.toString();
  },
  extractItems: (json) => json?.data || [],
  mapItem: mapArticItem,
});
