import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import { createProvider, buildWallpaper } from "../createProvider.js";

const WIKIMEDIA_API = "https://commons.wikimedia.org/w/api.php";

function stripHtml(raw = "") {
  return String(raw).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

function mapWikimediaPage(page, categoryHint = null, categoryFromQuery = false) {
  const imageInfo = page?.imageinfo?.[0];
  const previewUrl = imageInfo?.thumburl || imageInfo?.url;
  const originalUrl = imageInfo?.url || previewUrl;
  if (!page?.pageid || !previewUrl) return null;
  const ext = imageInfo.extmetadata || {};
  const rawTitle =
    stripHtml(ext.ObjectName?.value) ||
    String(page.title || "").replace(/^File:/i, "").replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").trim();
  const rawCategories = stripHtml(ext.Categories?.value).split("|").map((c) => c.trim()).filter(Boolean);
  return buildWallpaper({
    id: `wikimedia_${page.pageid}`,
    source: {
      provider: "wikimedia",
      externalId: String(page.pageid),
      previewUrl,
      originalUrl,
      photographer: stripHtml(ext.Artist?.value) || "Wikimedia Commons Contributor",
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
  buildSearchUrl({ query, page, pageSize }) {
    // Offset must stride by the capped limit actually requested,
    // not the raw ask, or backfill pages skip results.
    const limit = Math.min(Math.max(pageSize, 1), 50);
    const offset = Math.max(0, (page - 1) * limit);
    const url = new URL(WIKIMEDIA_API);
    url.searchParams.set("action", "query");
    url.searchParams.set("format", "json");
    url.searchParams.set("generator", "search");
    url.searchParams.set("gsrsearch", `filetype:bitmap filew:>720 fileh:>1080 ${query || "nature"}`);
    url.searchParams.set("gsrnamespace", "6");
    url.searchParams.set("gsrlimit", String(limit));
    url.searchParams.set("gsroffset", String(offset));
    url.searchParams.set("prop", "imageinfo");
    url.searchParams.set("iiprop", "url|size|extmetadata");
    url.searchParams.set("iiurlwidth", "900");
    return url.toString();
  },
  // `index` carries generator-search relevance order.
  extractItems: (json) =>
    Object.values(json?.query?.pages || {}).sort((a, b) => (a.index ?? 0) - (b.index ?? 0)),
  mapItem: mapWikimediaPage,
});
