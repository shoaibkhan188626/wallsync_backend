import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const OPENVERSE_API = "https://api.openverse.org/v1/images/";

// Openverse's own thumbnail proxy (api.openverse.org/v1/images/<id>/thumb/)
// returns HTTP 424 for some Wikimedia-sourced items, which left those cards
// blank in the app even though the original file loads fine. For originals
// hosted on upload.wikimedia.org, derive Wikimedia's scaled thumbnail
// instead. 960px (preview) and 1920px (applied original) are standard
// Wikimedia thumb widths; arbitrary widths such as 1080/1440/2560px are
// rejected with HTTP 400 (verified live 2026-12-15). Filename encoding is
// preserved exactly as it appears in the original URL.
export function wikimediaThumbUrl(url, width = 960) {
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "upload.wikimedia.org") return null;
  const match = parsed.pathname.match(
    /^\/wikipedia\/([^/]+)\/([0-9a-f])\/([0-9a-f]{2})\/([^/]+)$/i,
  );
  if (!match) return null;
  const [, project, a, ab, filename] = match;
  // Only plain raster files follow the 960px-<filename> thumb pattern;
  // SVG/TIFF originals get a converted suffix, so leave those to the
  // Openverse thumbnail.
  if (!/\.(jpe?g|png|gif|webp)$/i.test(filename)) return null;
  return `https://upload.wikimedia.org/wikipedia/${project}/thumb/${a}/${ab}/${filename}/${width}px-${filename}`;
}

// Quality audit 2026-12-15, live sample: two non-Wikimedia hosts
// serve a capped file no matter what the Openverse metadata
// claims. Rawpixel originals are editor_1024 (actual 795x1024 vs
// claimed 1980x2550; editor_1600/2048 are 404) and StockSnap
// originals are 960w (actual 960x1440 vs claimed 3291x4936;
// 1920w/2560w are 404). Their Openverse thumbnail is only 600px
// wide, so previewing the capped original itself is sharper
// (795-960px) for roughly 2-3x the thumbnail bytes (~160-310KB
// vs ~55-110KB in the sample). Other hosts keep the thumbnail:
// their originals can be genuinely multi-MB and would blow up
// the feed. Metadata dimensions are left as reported; see the
// PR notes on the gate trusting them.
const CAPPED_PREVIEW_HOSTS = new Set([
  "images.rawpixel.com",
  "cdn.stocksnap.io",
]);

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function mapOpenverseItem(item, categoryHint = null, categoryFromQuery = false) {
  const previewUrl =
    wikimediaThumbUrl(item?.url) ||
    (CAPPED_PREVIEW_HOSTS.has(hostOf(item?.url)) ? item?.url : null) ||
    item?.thumbnail ||
    item?.url;
  // Wikimedia-sourced originals were the native file (up to
  // 26.9MB in the live sample). Cap the applied rendition at the
  // 1920px thumb bucket when the source is wider, JPEG only —
  // same reasoning as the Wikimedia adapter.
  const cappedOriginal =
    Number(item?.width) > 1920 && /\.jpe?g($|\?)/i.test(item?.url || "")
      ? wikimediaThumbUrl(item?.url, 1920)
      : null;
  const originalUrl = cappedOriginal || item?.url || previewUrl;
  if (!item?.id || !previewUrl) return null;
  const tags = Array.isArray(item.tags)
    ? item.tags.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean)
    : [];
  return buildWallpaper({
    id: `openverse_${item.id}`,
    source: {
      provider: "openverse",
      externalId: String(item.id),
      previewUrl,
      originalUrl,
      photographer: item.creator || "Openverse Contributor",
      // Identity is the creator string: it is what the API's
      // creator= filter matches (verified live 2026-12-15 —
      // creator=<exact name> returns only that creator, a
      // nonsense creator returns 0). The creator_url slug is NOT
      // queryable (creator=<slug> and q=<slug> both returned 0),
      // so it is carried as profileUrl, not as the id. No avatar
      // in the payload. A creator_url with no creator is a
      // profile we can link but not fetch works for.
      photographerInfo: (() => {
        const creator = cleanIdentity(item.creator);
        const profileUrl = cleanIdentity(item.creator_url);
        return creator
          ? photographerInfo({
              id: creator,
              name: creator,
              profileUrl,
              support: "api",
            })
          : photographerInfo({ profileUrl });
      })(),
      attributionUrl: item.foreign_landing_url || item.creator_url || "https://openverse.org/",
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({
      provider: "openverse",
      rawLicense: item.license,
      rawVersion: item.license_version,
      rawLicenseUrl: item.license_url,
    }),
    metadata: {
      title: item.title || "Openverse Image",
      categories: extractCategories(tags, categoryHint, { explicitFromQuery: categoryFromQuery }),
      width: Number(item.width) || null,
      height: Number(item.height) || null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags,
    },
  });
}

export const openverseAdapter = createProvider({
  name: "openverse",
  popularQuery: "landscape architecture art",
  buildSearchUrl({ query, page, pageSize }) {
    return openverseUrl({ query: query || "wallpaper", page, pageSize });
  },
  extractItems: (json) => json?.results || [],
  mapItem: mapOpenverseItem,
  photographer: {
    support: "api",
    buildUrl({ id, page, pageSize }) {
      // creator= filter WITHOUT q: with q present the API ignores
      // creator (verified live 2026-12-15). Same licence/aspect/
      // size filters as search; results are still post-filtered
      // to the exact creator by the factory default match.
      return openverseUrl({ creator: id, page, pageSize });
    },
  },
});

function openverseUrl({ query = null, creator = null, page, pageSize }) {
  const url = new URL(OPENVERSE_API);
  if (query) url.searchParams.set("q", query);
  if (creator) url.searchParams.set("creator", creator);
  url.searchParams.set("page", String(page));
  url.searchParams.set("page_size", String(Math.min(Math.max(pageSize, 1), 20)));
  url.searchParams.set("license_type", "commercial,modification");
  url.searchParams.set("license", "by,by-sa,cc0,pdm");
  url.searchParams.set("categories", "photograph");
  url.searchParams.set("aspect_ratio", "tall");
  url.searchParams.set("size", "large");
  // Explicit, not upstream default: never surface sensitive results.
  url.searchParams.set("include_sensitive_results", "false");
  return url.toString();
}
