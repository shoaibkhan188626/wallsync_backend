import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import { createProvider, buildWallpaper } from "../createProvider.js";

const NASA_IMAGES_API = "https://images-api.nasa.gov";

function mapNasaItem(item, categoryHint = null, categoryFromQuery = false) {
  const data = item?.data?.[0];
  const links = item?.links || [];
  if (!data?.nasa_id) return null;
  const previewUrl =
    links.find((l) => l.rel === "preview" && l.render === "image")?.href ||
    links.find((l) => l.render === "image")?.href ||
    links[0]?.href;
  if (!previewUrl || !previewUrl.startsWith("http")) return null;
  // Search payload only carries preview links. Do not guess an original
  // by string-replacing ~thumb -> ~large (can 404); verified preview is
  // the honest original until asset (collection.json) lookup exists.
  const tags = Array.isArray(data.keywords) ? data.keywords : [];
  return buildWallpaper({
    id: `nasa_${data.nasa_id}`,
    source: {
      provider: "nasa",
      externalId: data.nasa_id,
      previewUrl,
      originalUrl: previewUrl,
      photographer: data.photographer || data.center || "NASA",
      attributionUrl: `https://images.nasa.gov/details/${encodeURIComponent(data.nasa_id)}`,
      downloadUrl: previewUrl,
    },
    license: normalizeLicense({ provider: "nasa" }),
    metadata: {
      title: data.title || `NASA ${data.nasa_id}`,
      categories: extractCategories(tags, categoryHint, { explicitFromQuery: categoryFromQuery }),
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
    const url = new URL(`${NASA_IMAGES_API}/search`);
    url.searchParams.set("q", query || "space");
    url.searchParams.set("media_type", "image");
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", String(Math.max(pageSize, 20)));
    return url.toString();
  },
  extractItems: (json) => json?.collection?.items || [],
  mapItem: mapNasaItem,
});
