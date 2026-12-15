import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const SMITHSONIAN_API = "https://api.si.edu/openaccess/api/v1.0/search";

// Smithsonian Open Access: CC0 media across all Smithsonian museums,
// but the API needs a free api.data.gov key. Env-gated exactly like
// Unsplash: without SMITHSONIAN_API_KEY the adapter returns [] and
// aggregation carries on with the other providers.
//
// The media_usage:CC0 clause matters: without it, search rows come
// back without the online_media block at all (verified live). Each
// media item is still checked for usage.access === "CC0" here, since
// a record can carry media with different rights.
function isConfigured(env) {
  return Boolean(env?.SMITHSONIAN_API_KEY);
}

// User text must not inject Solr field syntax into the query.
function sanitizeTerms(query) {
  return String(query || "")
    .replace(/[^a-zA-Z0-9 ]+/g, " ")
    .replace(/\b(AND|OR|NOT)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function mapSmithsonianItem(
  row,
  categoryHint = null,
  categoryFromQuery = false,
) {
  const descriptive = row?.content?.descriptiveNonRepeating || {};
  const media = (
    Array.isArray(descriptive.online_media?.media)
      ? descriptive.online_media.media
      : []
  ).find(
    (m) =>
      m?.type === "Images" && m?.usage?.access === "CC0" && m?.content,
  );
  if (!row?.id || !media) {
    return null;
  }
  const originalUrl = media.content;
  // media.thumbnail is a 90px IDS derivative (.../deliveryService/id/<id>/90);
  // the suffix is the max dimension, not the width. Live check
  // 2026-12-15 on the fixture record (6896x8960): /800 served
  // 616x800 (55KB, soft on a details screen), /1280 served
  // 985x1280 (123KB), and the unsuffixed original is itself
  // capped at 1539x2000 (278KB). Preview at /1280.
  const previewUrl = media.thumbnail
    ? media.thumbnail.replace(/\/\d+$/, "/1280")
    : originalUrl;
  const artist = (row.content?.freetext?.name || []).find(
    (entry) => entry?.label === "Artist",
  )?.content;
  const tags = [
    ...(row.content?.indexedStructured?.topic || []),
    ...(row.content?.indexedStructured?.object_type || []),
  ].filter(Boolean);
  const externalId = String(descriptive.record_ID || row.id);
  return buildWallpaper({
    id: `smithsonian_${externalId}`,
    source: {
      provider: "smithsonian",
      externalId,
      previewUrl,
      originalUrl,
      photographer: artist || descriptive.data_source || "Smithsonian Institution",
      // Search-fallback identity: the credited artist, else the
      // data source (museum/department) the record came from.
      // No profile/avatar in the payload; neither field present
      // means no usable identity.
      photographerInfo: (() => {
        const identity =
          cleanIdentity(artist) || cleanIdentity(descriptive.data_source);
        return identity
          ? photographerInfo({ id: identity, name: identity, support: "search" })
          : photographerInfo();
      })(),
      attributionUrl:
        descriptive.record_link || descriptive.guid || "https://www.si.edu/",
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({ provider: "smithsonian", rawLicense: "cc0" }),
    metadata: {
      title: row.title || descriptive.title?.content || "Smithsonian item",
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      // Real dimensions from the media block; never fabricated.
      width: Number(media.width) || null,
      height: Number(media.height) || null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags,
    },
  });
}

export const smithsonianAdapter = createProvider({
  name: "smithsonian",
  popularQuery: "portrait",
  isConfigured,
  buildSearchUrl({ query, page, pageSize, env }) {
    const terms = sanitizeTerms(query) || "portrait";
    // Overfetch: the portrait gate rejects part of every page.
    const rows = Math.min(Math.max(pageSize * 5, 1), 100);
    const url = new URL(SMITHSONIAN_API);
    url.searchParams.set(
      "q",
      `${terms} AND online_media_type:Images AND media_usage:CC0`,
    );
    url.searchParams.set("rows", String(rows));
    url.searchParams.set("start", String(Math.max(0, (page - 1) * rows)));
    url.searchParams.set("api_key", env.SMITHSONIAN_API_KEY);
    return url.toString();
  },
  extractItems: (json) => json?.response?.rows || [],
  mapItem: mapSmithsonianItem,
  // No buildUrl: the factory searches by name through the
  // adapter's own search (CC0 clauses included) and post-filters
  // to exact artist/data-source matches. Fixture-verified only —
  // no SMITHSONIAN_API_KEY was available to check live.
  photographer: {
    support: "search",
  },
});
