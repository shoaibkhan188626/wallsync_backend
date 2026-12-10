import { normalizedLicense } from "../../licensing/licenseMapper.js";
import {
  classifyCategories,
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
  if (!page?.pageid || !imageInfo?.url) {
    return null;
  }

  const width = Number(imageInfo.width || 0);
  const height = Number(imageInfo.height || 0);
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
    stripHtml(ext.LicenseShortName?.value) || "CC BY-SA 4.0";
  const licenseUrl = stripHtml(ext.LicenseUrl?.value) || null;
  const description = stripHtml(ext.ImageDescription?.value);

  const categories = classifyCategories(
    `${rawTitle} ${description}`,
    categoryHint,
  );

  const candidate = {
    id: `wikimedia_${page.pageid}`,
    source: {
      provider: "wikimedia",
      externalId: String(page.pageid),
      previewUrl: imageInfo.thumburl || imageInfo.url,
      originalUrl: imageInfo.url,
      photographer,
      attributionUrl:
        imageInfo.descriptionurl ||
        `https://commons.wikimedia.org/?curid=${page.pageid}`,
      downloadUrl: imageInfo.url,
    },
    license: normalizedLicense({
      provider: "wikimedia",
      rawLicense: licenseShortName,
      rawLicenseUrl: licenseUrl,
    }),
    metadata: {
      title: rawTitle || "Wikimedia Photograph",
      categories,
      width,
      height,
      orientation: height >= width ? "portrait" : "landscape",
      dominantColor: "#1B1E24",
      tags: categories,
    },
    moderation: {
      status: "pending",
      qualityScore: null,
      contentClassification: ["photography"],
    },
  };

  const verdict = evaluateWallpaperCandidate(candidate, {
    minWidth: 1080,
    minHeight: 1920,
    portraitOnly: true,
  });

  if (!verdict.approved) {
    return null;
  }

  candidate.moderation.status = "approved";
  candidate.moderation.qualityScore = verdict.qualityScore;
  return candidate;
}

export const wikimediaAdapter = {
  name: "wikimedia",

  async search({
    query = "landscape photography",
    category = null,
    page = 1,
    pageSize = 20,
  } = {}) {
    const offset = Math.max(0, (page - 1) * pageSize);
    const url = new URL(WIKIMEDIA_API);
    url.searchParams.set("action", "query");
    url.searchParams.set("format", "json");
    url.searchParams.set("generator", "search");
    url.searchParams.set(
      "gsrsearch",
      `filetype:bitmap ${query || "nature architecture"}`,
    );
    url.searchParams.set("gsrnamespace", "6");
    url.searchParams.set("gsrlimit", String(pageSize));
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

  async getPopular({ page = 1, pageSize = 20 } = {}) {
    return this.search({
      query: "featured picture landscape mountain architecture",
      page,
      pageSize,
    });
  },

  async recordDownload() {
    return { tracked: true, provider: "wikimedia" };
  },
};
