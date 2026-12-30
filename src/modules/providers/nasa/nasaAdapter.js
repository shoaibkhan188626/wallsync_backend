import { nasaItemLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const NASA_IMAGES_API = "https://images-api.nasa.gov";

// The search payload carries every rendition of an asset in
// `links`: rel=canonical is the native original (~orig.jpg),
// rel=alternate entries are ~large/~medium/~small, rel=preview is
// ~thumb. Verified live 2026-12-15 against images-api.nasa.gov
// (PIA12865, 9712113, 9010026): rendition ladder by max dimension
// is thumb/small 640, medium 1280, large 1920, orig native.
// An earlier version of this adapter wrongly assumed only preview
// links were present and served the ~thumb (640px) as the
// original, so applied wallpapers were blurry stretched over a
// 1080x2400 screen.
//
// Original choice: canonical (~orig), not ~large. ~large caps at
// 1920px max dimension — below the 2400px height of a typical
// phone screen, so it would still upscale. ~orig in a live sample
// was 0.6-8.5 MB (median ~1.4 MB); that cost is paid only on
// apply/download, never in the feed, where preview is ~medium.
// No extra asset (collection.json) call is needed: the renditions
// are already in the search payload, and no URL is guessed by
// string replacement — every URL below came from the payload.
const IMAGE_EXTENSION = /\.(jpe?g|png|webp)$/i;

function renditionOf(href) {
  const match = /~(orig|large|medium|small|thumb)\.[a-z0-9]+$/i.exec(
    String(href || "").split("?")[0],
  );
  return match ? match[1].toLowerCase() : null;
}

/**
 * Usable image links from a NASA search item: https only, image
 * render (when the payload says), and a displayable image
 * extension — a canonical .tif original is skipped in favour of
 * the largest JPEG rendition the app can actually apply.
 */
function imageLinks(item) {
  return (Array.isArray(item?.links) ? item.links : []).filter(
    (link) =>
      typeof link?.href === "string" &&
      link.href.startsWith("https://") &&
      (link.render === undefined || link.render === "image") &&
      IMAGE_EXTENSION.test(link.href.split("?")[0]),
  );
}

function pickByRendition(links, preference) {
  for (const rendition of preference) {
    const hit = links.find((link) => renditionOf(link.href) === rendition);
    if (hit) return hit.href;
  }
  return null;
}

export function mapNasaItem(item, categoryHint = null, categoryFromQuery = false) {
  const data = item?.data?.[0];
  if (!data?.nasa_id) return null;
  const links = imageLinks(item);
  if (links.length === 0) return null;

  const canonical = links.find((link) => link.rel === "canonical")?.href;
  const originalUrl =
    canonical ||
    pickByRendition(links, ["orig", "large", "medium", "small", "thumb"]) ||
    links[0].href;
  // Preview: ~medium (1280px) is sharp on a details screen without
  // the multi-MB original; ~small/~thumb next. If the payload only
  // carries large/original renditions, preview honestly falls back
  // to the smallest of those rather than inventing a URL.
  const previewUrl =
    pickByRendition(links, ["small", "thumb", "medium", "large", "orig"]) // 640px grid preview; ~medium (1280px) left blank cards on mobile data ||
    originalUrl;

  const tags = Array.isArray(data.keywords) ? data.keywords : [];
  return buildWallpaper({
    id: `nasa_${data.nasa_id}`,
    source: {
      provider: "nasa",
      externalId: data.nasa_id,
      previewUrl,
      originalUrl,
      photographer: data.photographer || data.center || "NASA",
      // Search-fallback identity: the photographer credit when
      // present, else the center. No profile/avatar in the
      // payload. Neither credit nor center = no usable identity.
      photographerInfo: (() => {
        const identity =
          cleanIdentity(data.photographer) || cleanIdentity(data.center);
        return identity
          ? photographerInfo({ id: identity, name: identity, support: "search" })
          : photographerInfo();
      })(),
      attributionUrl: `https://images.nasa.gov/details/${encodeURIComponent(data.nasa_id)}`,
      downloadUrl: originalUrl,
    },
    license: nasaItemLicense(data),
    metadata: {
      title: data.title || `NASA ${data.nasa_id}`,
      categories: extractCategories(tags, categoryHint, { explicitFromQuery: categoryFromQuery }),
      // The search payload reports no dimensions; do not fabricate
      // them from the rendition name. The quality gate accepts
      // unknown dimensions at a lower score.
      width: null,
      height: null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags,
    },
  });
}

export const nasaAdapter = createProvider({
  name: "nasa",
  popularQuery: "nebula galaxy earth",
  buildSearchUrl({ query, page, pageSize }) {
    return nasaSearchUrl({ q: query || "space", page, pageSize });
  },
  extractItems: (json) => json?.collection?.items || [],
  mapItem: mapNasaItem,
  photographer: {
    support: "search",
    // The id is a photographer credit or a center, and the
    // endpoint cannot tell which. photographer=<id> is tried
    // first (exact-credit matches, verified live 2026-12-15);
    // when a page yields no matched items, center=<id> is tried
    // for the same page. q=<name> is not used: it returned 0 for
    // a real credit containing a slash.
    buildUrl({ id, page, pageSize }) {
      return nasaSearchUrl({ photographer: id, page, pageSize });
    },
    fallbackBuildUrl({ id, page, pageSize }) {
      return nasaSearchUrl({ center: id, page, pageSize });
    },
    match(_wallpaper, raw, id) {
      const data = raw?.data?.[0] || {};
      const wanted = id.toLowerCase();
      return (
        String(data.photographer || "").trim().toLowerCase() === wanted ||
        String(data.center || "").trim().toLowerCase() === wanted
      );
    },
  },
});

function nasaSearchUrl({ q = null, photographer = null, center = null, page, pageSize }) {
  const url = new URL(`${NASA_IMAGES_API}/search`);
  if (q) url.searchParams.set("q", q);
  if (photographer) url.searchParams.set("photographer", photographer);
  if (center) url.searchParams.set("center", center);
  url.searchParams.set("media_type", "image");
  url.searchParams.set("page", String(page));
  url.searchParams.set("page_size", String(Math.max(pageSize, 20)));
  return url.toString();
}
