import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";

const INAT_API = "https://api.inaturalist.org/v1/observations";
const ALLOWED_LICENSES = new Set(["cc0", "cc-by", "cc-by-sa"]);

// iNaturalist: keyless wildlife photos. Licence is per-photo
// (photo.license_code); the API returns no version, but iNaturalist
// applies the CC 4.0 deeds (its photo pages link
// creativecommons.org/licenses/by/4.0/ etc.), so cc-by/cc-by-sa are
// normalised as 4.0. NC/ND/missing licences are rejected fail-closed
// even though the search already filters photo_license.
//
// Search is taxon-oriented: the query goes in as taxon_name, so
// "owl" or "red panda" work and generic wallpaper words return
// little. That is an iNaturalist limitation, documented here and in
// the README rather than papered over.
function photoSizeUrl(url, size) {
  // .../photos/<id>/square.jpeg -> .../photos/<id>/large.jpeg
  return String(url || "").replace(
    /\/(square|small|medium|large|original)\.(jpe?g|png)$/i,
    `/${size}.$2`,
  );
}

export function mapInaturalistItem(
  observation,
  categoryHint = null,
  categoryFromQuery = false,
) {
  const photo = (Array.isArray(observation?.photos)
    ? observation.photos
    : []
  ).find((p) =>
    ALLOWED_LICENSES.has(String(p?.license_code || "").toLowerCase()),
  );
  if (!observation?.id || !photo?.url) {
    return null;
  }
  const licenseCode = String(photo.license_code).toLowerCase();
  // Quality audit 2026-12-15, live sample: "large" is a 1024px
  // max-dimension rendition (705-779px wide for portrait photos)
  // and "original" is the native file (1200-1557px wide,
  // 0.85-4MB). There is no intermediate rendition, so preview
  // stays "large" — soft-ish full-screen, but previewing the
  // original would put multi-MB files in the feed.
  const previewUrl = photoSizeUrl(photo.url, "large");
  const originalUrl = photoSizeUrl(photo.url, "original");
  const taxon = observation.taxon || {};
  const title =
    taxon.preferred_common_name ||
    observation.species_guess ||
    taxon.name ||
    "iNaturalist observation";
  const tags = [
    taxon.name,
    taxon.preferred_common_name,
    taxon.iconic_taxon_name,
    "wildlife",
    "nature",
  ].filter(Boolean);
  return buildWallpaper({
    id: `inaturalist_${observation.id}`,
    source: {
      provider: "inaturalist",
      externalId: String(observation.id),
      previewUrl,
      originalUrl,
      photographer:
        observation.user?.name ||
        observation.user?.login ||
        "iNaturalist contributor",
      // Stable identity is the numeric user id (login when the id
      // is absent); observations?user_id accepts either (verified
      // live 2026-12-15). icon_url/icon are payload-supplied
      // avatars. A name with neither id nor login is not fetchable.
      photographerInfo: (() => {
        const user = observation.user || {};
        const login = cleanIdentity(user.login);
        const name = cleanIdentity(user.name) || login;
        const profileUrl = login
          ? `https://www.inaturalist.org/people/${encodeURIComponent(login)}`
          : null;
        const avatarUrl =
          cleanIdentity(user.icon_url) || cleanIdentity(user.icon);
        const id = cleanIdentity(user.id) || login;
        return id
          ? photographerInfo({ id, name, profileUrl, avatarUrl, support: "api" })
          : photographerInfo({ name, profileUrl, avatarUrl });
      })(),
      attributionUrl:
        observation.uri ||
        `https://www.inaturalist.org/observations/${observation.id}`,
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({
      provider: "inaturalist",
      rawLicense: licenseCode,
      // iNaturalist applies the CC 4.0 deeds; see note at top.
      rawVersion: licenseCode === "cc0" ? null : "4.0",
    }),
    metadata: {
      title,
      categories: extractCategories(tags, categoryHint, {
        explicitFromQuery: categoryFromQuery,
      }),
      // Real dimensions from the payload; never fabricated.
      width: Number(photo.original_dimensions?.width) || null,
      height: Number(photo.original_dimensions?.height) || null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags,
    },
  });
}

function observationsUrl({ taxonName = null, userId = null, page, pageSize }) {
  const url = new URL(INAT_API);
  if (taxonName) url.searchParams.set("taxon_name", taxonName);
  if (userId) url.searchParams.set("user_id", userId);
  url.searchParams.set("photo_license", "cc0,cc-by,cc-by-sa");
  url.searchParams.set("quality_grade", "research");
  url.searchParams.set("photos", "true");
  url.searchParams.set("order_by", "votes");
  url.searchParams.set("order", "desc");
  url.searchParams.set("page", String(page));
  // Overfetch: most observation photos are landscape and the
  // portrait gate rejects them.
  url.searchParams.set(
    "per_page",
    String(Math.min(Math.max(pageSize * 5, 1), 100)),
  );
  return url.toString();
}

export const inaturalistAdapter = createProvider({
  name: "inaturalist",
  buildSearchUrl({ query, category, page, pageSize }) {
    // Category feeds ("wildlife animal") are not taxon names —
    // taxon_name=<phrase> returns zero, always. Nature/wildlife
    // feeds use the most-voted research-grade stream; free-text
    // search still treats the query as a taxon.
    const taxonName = category && category !== "all" ? null : query;
    return observationsUrl({ taxonName, page, pageSize });
  },
  // Popular = most-voted research-grade observations, no taxon.
  buildPopularUrl({ page, pageSize }) {
    return observationsUrl({ page, pageSize });
  },
  extractItems: (json) => json?.results || [],
  mapItem: mapInaturalistItem,
  photographer: {
    // Ids/logins contain no spaces; a display name is not a
    // fetchable iNaturalist identity.
    support: (id) => (/\s/.test(id) ? "unsupported" : "api"),
    buildUrl({ id, page, pageSize }) {
      // Same licence/quality filters as search; mapInaturalistItem
      // still rechecks the per-photo licence fail-closed.
      return observationsUrl({ userId: id, page, pageSize });
    },
    match(wallpaper, raw, id) {
      const user = raw?.user || {};
      return (
        String(user.id ?? "") === id ||
        String(user.login || "").toLowerCase() === id.toLowerCase()
      );
    },
  },
});
