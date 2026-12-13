import { normalizeLicense } from "../../licensing/licenseMapper.js";
import {
  extractCategories,
  evaluateWallpaperCandidate,
} from "../../moderation/qualityFilter.js";

const WIKIMEDIA_API = "https://commons.wikimedia.org/w/api.php";

function stripHtml(raw = "") {
  return String(raw)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeWikimediaPage(page, categoryHint = null) {
  const imageInfo = page?.imageinfo?.[0];
  const previewUrl = imageInfo?.thumburl || imageInfo?.url;
  const originalUrl = imageInfo?.url || previewUrl;

  if (!page?.pageid || !previewUrl) {
    return null;
  }

  const width = Number(imageInfo.width || 1080);
  const height = Number(imageInfo.height || 1920);
  const ext = imageInfo.extmetadata || {};

  const rawTitle =
    stripHtml(ext.ObjectName?.value) ||
    String(page.title || "")
      .replace(/^File:/i, "")
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[_-]+/g, " ")
      .trim();

  const photographer =
    stripHtml(ext.Artist?.value) || "Wikimedia Commons Contributor";
  const licenseShortName =
    stripHtml(ext.LicenseShortName?.value) || "Wikimedia Commons";
  const licenseUrl = stripHtml(ext.LicenseUrl?.value) || null;

  const rawCategories = stripHtml(ext.Categories?.value)
    .split("|")
    .map((c) => c.trim())
    .filter(Boolean);

  const categories = extractCategories(rawCategories, categoryHint);

  const candidate = {
    id: `wikimedia_${page.pageid}`,
    source: {
      provider: "wikimedia",
      externalId: String(page.pageid),
      previewUrl,
      originalUrl,
      photographer,
      attributionUrl:
        imageInfo.descriptionurl ||
        `https://commons.wikimedia.org/?curid=${page.pageid}`,
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({
      provider: "wikimedia",
      rawLicense: licenseShortName,
      rawLicenseUrl: licenseUrl,
    }),
    metadata: {
      title: rawTitle || "Wikimedia Image",
      categories,
      width,
      height,
      orientation: height >= width ? "portrait" : "landscape",
      dominantColor: "#1B1E24",
      tags: rawCategories,
    },
    moderation: {
      status: "approved",
      qualityScore: 1,
      contentClassification: [],
    },
  };

  return evaluateWallpaperCandidate(candidate).approved ? candidate : null;
}

export const wikimediaAdapter = {
  name: "wikimedia",

  async search({
    query = "wallpaper",
    category = null,
    page = 1,
    pageSize = 30,
  } = {}) {
    const offset = Math.max(0, (page - 1) * pageSize);
    const url = new URL(WIKIMEDIA_API);
    url.searchParams.set("action", "query");
    url.searchParams.set("format", "json");
    url.searchParams.set("generator", "search");
    url.searchParams.set("gsrsearch", `filetype:bitmap ${query || "nature"}`);
    url.searchParams.set("gsrnamespace", "6");
    url.searchParams.set(
      "gsrlimit",
      String(Math.min(Math.max(pageSize, 1), 50)),
    );
    url.searchParams.set("gsroffset", String(offset));
    url.searchParams.set("prop", "imageinfo");
    url.searchParams.set("iiprop", "url|size|extmetadata");
    url.searchParams.set("iiurlwidth", "900");

    const response = await fetch(url.toString(), {
      headers: {
        "User-Agent":
          "WallSync-API/1.0 (https://github.com/wallsync; contact@wallsync.app)",
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`Wikimedia API error: HTTP ${response.status}`);
    }

    const json = await response.json();
    const pages = Object.values(json?.query?.pages || {});

    return pages
      .map((item) => normalizeWikimediaPage(item, category))
      .filter(Boolean);
  },

  async getPopular({ page = 1, pageSize = 30 } = {}) {
    return this.search({
      query: "landscape mountain sky architecture",
      page,
      pageSize,
    });
  },

  async recordDownload() {
    return { tracked: true, provider: "wikimedia" };
  },
};
