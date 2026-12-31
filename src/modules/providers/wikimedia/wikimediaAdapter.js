import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const WIKIMEDIA_API = "https://commons.wikimedia.org/w/api.php";

const WIKIMEDIA_CATEGORY_TERMS = {
  nature: "mountain",
  architecture: "architecture",
  space: "nebula",
  automotive: "supercar",
  wildlife: "wildlife animal",
  travel: "castle",
  cinematic: "night city",
  abstract: "abstract art",
};

// Commons titles carry catalogue cruft ("Wolkenkratzer 004
// 2020 01 23", "Lindesnes lighthouse - Norway - Travel
// photography (2048x1365)"). Strip trailing date/number runs,
// dimension parentheticals and dangling separators; never
// invent a title â€” an empty result falls back upstream.
export function cleanWikimediaTitle(raw = "") {
  let title = String(raw || "").replace(/\s+/g, " ").trim();
  title = title.replace(/\s*\(\d{3,5}\s*[xÃ—]\s*\d{3,5}\)\s*$/i, "");
  title = title.replace(/(?:\s+\d{1,4}){2,}\s*$/, "");
  title = title.replace(/\s+\d{4}\s*$/, "");
  title = title.replace(/[\s\-â€“â€”,;:]+$/, "").trim();
  return title;
}

function stripHtml(raw = "") {
  return String(raw).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

// Artist values that credit nobody in particular; offering a
// works page for them would search a generic phrase.
const GENERIC_ARTISTS = new Set([
  "unknown author",
  "unknown",
  "anonymous",
  "unknown photographer",
  "unknown artist",
]);

/**
 * Profile URL from the Artist HTML when it links somewhere real
 * (a Commons User: page, Wikipedia, Wikidata â€” all seen live
 * 2026-12-15). Only payload-supplied hrefs, normalised to https;
 * never constructed from the name.
 */
function artistProfileUrl(rawArtistHtml) {
  const href = /href="([^"]+)"/i.exec(String(rawArtistHtml || ""))?.[1];
  if (!href) return null;
  const decoded = href.replace(/&amp;/g, "&");
  if (decoded.startsWith("//")) return `https:${decoded}`;
  if (decoded.startsWith("/")) return `https://commons.wikimedia.org${decoded}`;
  return decoded.startsWith("https://") ? decoded : null;
}

// Quality audit 2026-12-15, live sample: the preview thumb is an
// actual 960px file (~460KB; iiurlwidth buckets up to standard
// widths), sharp for the grid and near-sharp on details. But
// originalUrl was the native file â€” 12-30MB in the sample, slow
// and fragile to apply, no sharper on a 1080x2400 screen. Cap the
// applied rendition at the 1920px thumb bucket when the source is
// wider (960/1280/1920 are standard widths; 1024/1440/1600/2560
// are rejected with HTTP 400, verified live; the 1920px sample was
// 1920x1990, 1.8MB vs a 30.5MB native file). JPEG only: a 1920px
// PNG thumb can outweigh the file it replaces. Metadata keeps the
// source dimensions; the gate/score describe the photo, and the
// rendition is still wider than any phone screen it applies to.
function cappedOriginalUrl(imageInfo) {
  const original = imageInfo?.url || null;
  const width = Number(imageInfo?.width) || 0;
  if (!original || width <= 1920 || !imageInfo?.thumburl) return original;
  try {
    const thumb = new URL(imageInfo.thumburl);
    if (!/\.jpe?g$/i.test(thumb.pathname)) return original;
    const capped = thumb.pathname.replace(/\/\d+px-/, "/1920px-");
    if (capped === thumb.pathname) return original;
    thumb.pathname = capped;
    thumb.search = "";
    return thumb.toString();
  } catch {
    return original;
  }
}

export function mapWikimediaPage(page, categoryHint = null, categoryFromQuery = false) {
  const imageInfo = page?.imageinfo?.[0];
  const previewUrl = imageInfo?.thumburl || imageInfo?.url;
  const originalUrl = cappedOriginalUrl(imageInfo) || previewUrl;
  if (!page?.pageid || !previewUrl) return null;
  const ext = imageInfo.extmetadata || {};
  const rawTitle = cleanWikimediaTitle(
    stripHtml(ext.ObjectName?.value) ||
      String(page.title || "").replace(/^File:/i, "").replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").trim(),
  );
  const rawCategories = stripHtml(ext.Categories?.value).split("|").map((c) => c.trim()).filter(Boolean);
  return buildWallpaper({
    id: `wikimedia_${page.pageid}`,
    source: {
      provider: "wikimedia",
      externalId: String(page.pageid),
      previewUrl,
      originalUrl,
      photographer: stripHtml(ext.Artist?.value) || "Wikimedia Commons Contributor",
      // Search-fallback identity: the artist name itself. A
      // missing or generic ("Unknown author") artist is not a
      // usable identity. No avatar in the payload.
      photographerInfo: (() => {
        const name = cleanIdentity(stripHtml(ext.Artist?.value));
        if (!name || GENERIC_ARTISTS.has(name.toLowerCase())) {
          return photographerInfo();
        }
        return photographerInfo({
          id: name,
          name,
          profileUrl: artistProfileUrl(ext.Artist?.value),
          support: "search",
        });
      })(),
      attributionUrl: imageInfo.descriptionurl || `https://commons.wikimedia.org/?curid=${page.pageid}`,
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({
      provider: "wikimedia",
      rawLicense: stripHtml(ext.License?.value) || stripHtml(ext.LicenseShortName?.value) || null,
      rawLicenseUrl: stripHtml(ext.LicenseUrl?.value) || null,
    }),
    metadata: {
      title: rawTitle || "Wikimedia Image",
      categories: extractCategories(rawCategories, categoryHint, { explicitFromQuery: categoryFromQuery }),
      width: Number(imageInfo.width) || null,
      height: Number(imageInfo.height) || null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags: rawCategories,
    },
  });
}

export const wikimediaAdapter = createProvider({
  name: "wikimedia",
  popularQuery: "landscape mountain sky architecture",
  buildSearchUrl({ query, category, page, pageSize }) {
    // Commons search ANDs multi-word terms and several
    // category phrases return zero ("architecture photography",
    // "mountain landscape" â€” verified live 2026-12-30), while
    // single subject terms return full portrait pages. Category
    // feeds use the single term; user search passes through.
    const term = WIKIMEDIA_CATEGORY_TERMS[category];
    return wikimediaSearchUrl({ terms: term || query || "nature", page, pageSize });
  },
  photographer: {
    support: "search",
    buildUrl({ id, page, pageSize }) {
      // Quoted exact-phrase artist search: unquoted, a name with
      // diacritics returned 0 live (2026-12-15); quoted, the
      // first 50 results were all that artist. Results are still
      // post-filtered to exact artist matches by the factory.
      const phrase = `"${id.replace(/["\\]/g, " ").trim()}"`;
      return wikimediaSearchUrl({ terms: phrase, page, pageSize });
    },
  },
  // `index` carries generator-search relevance order.
  extractItems: (json) =>
    Object.values(json?.query?.pages || {}).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)),
  mapItem: mapWikimediaPage,
});

function wikimediaSearchUrl({ terms, page, pageSize }) {
  // Offset must stride by the capped limit actually requested,
  // not the raw ask, or backfill pages skip results.
  const limit = Math.min(Math.max(pageSize, 1), 30);
  const offset = Math.max(0, (page - 1) * limit);
  const url = new URL(WIKIMEDIA_API);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", `filetype:bitmap filew:>720 fileh:>1080 ${terms}`);
  url.searchParams.set("gsrnamespace", "6");
  url.searchParams.set("gsrlimit", String(limit));
  url.searchParams.set("gsroffset", String(offset));
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|size|extmetadata");
  // 960 is a standard thumb width; asking for 900 bucketed
  // up to 960 anyway, so request what is actually served.
  url.searchParams.set("iiurlwidth", "330"); // 330px standard bucket (~56KB sample vs 128KB at 500px, verified live 2026-12-31); 400/320 are rejected, 640 buckets up to 960px
  return url.toString();
}
