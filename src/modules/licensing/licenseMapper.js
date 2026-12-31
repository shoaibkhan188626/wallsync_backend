// Fail-closed licence allowlist.
// Only licences explicitly listed here are accepted. Anything else
// (NC, ND, GFDL, unknown, missing) returns null and the candidate
// must be rejected by the caller. verifiedAt is stamped only on a
// catalog match.

function ccEntry(code, version) {
  const label = code === "by" ? "BY" : "BY-SA";
  return {
    type: `CC ${label} ${version}`,
    url: `https://creativecommons.org/licenses/${code}/${version}/`,
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: true,
  };
}

const LICENSE_CATALOG = {
  nasa: {
    type: "Public Domain (NASA)",
    url: "https://www.nasa.gov/multimedia/guidelines/index.html",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: false,
  },
  unsplash: {
    type: "Unsplash License",
    url: "https://unsplash.com/license",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: true,
  },
  cc0: {
    type: "CC0 1.0 Public Domain",
    url: "https://creativecommons.org/publicdomain/zero/1.0/",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: false,
  },
  wallhaven: {
    // WallSync is free with no ads and no sales; Wallhaven's
    // terms permit personal, non-commercial use via its API.
    // Recorded honestly: no commercial claim is made.
    type: "Wallhaven Terms (personal, non-commercial)",
    url: "https://wallhaven.cc/",
    commercialUse: false,
    redistributionAllowed: false,
    freeAppUse: true,
    attributionRequired: true,
  },
  nexwall: {
    type: "NexWall Developer API License",
    url: "https://nexwall.kodnextech.com/wallpaper-api",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: false,
  },
  alphacoders: {
    // Personal keys are for personal use and open source
    // projects; monetized commercial use needs a negotiated
    // key. WallSync is free, no ads, no sales -- no commercial
    // or redistribution claim is made.
    type: "Alpha Coders API Terms (personal, non-commercial)",
    url: "https://api.alphacoders.com/api/instructions",
    commercialUse: false,
    redistributionAllowed: false,
    freeAppUse: true,
    attributionRequired: true,
  },
  wallpaperscom: {
    // API responses free to use; images carry the licence on
    // each wallpaper page (most free with attribution) and
    // linking back to credit_url is required. No commercial
    // or redistribution claim is made.
    type: "Wallpapers.com API Terms (free with attribution)",
    url: "https://wallpapers.com/api/docs/",
    commercialUse: false,
    redistributionAllowed: false,
    freeAppUse: true,
    attributionRequired: true,
  },
  pixabay: {
    type: "Pixabay Content License",
    url: "https://pixabay.com/service/license-summary/",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: false,
  },
  pdm: {
    type: "Public Domain Mark 1.0",
    url: "https://creativecommons.org/publicdomain/mark/1.0/",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: false,
  },
};

// CC BY / BY-SA across the versions providers actually return
// (Wikimedia commonly serves 2.0/2.5/3.0, Openverse mostly 4.0).
for (const code of ["by", "by-sa"]) {
  for (const version of ["1.0", "2.0", "2.5", "3.0", "4.0"]) {
    LICENSE_CATALOG[`cc-${code}-${version}`] = ccEntry(code, version);
  }
}

// Normalise the many shapes providers use into a catalog key:
//   Openverse:  rawLicense "by" / "by-sa" / "cc0" / "pdm", rawVersion "4.0"
//   Wikimedia:  "CC BY-SA 4.0", "cc-by-sa-3.0", "CC0", "Public domain"
function toCatalogKey(rawLicense, rawVersion) {
  let slug = String(rawLicense || "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
  const version = String(rawVersion || "").trim();

  if (!slug) return null;
  if (slug === "public-domain" || slug === "pd") return "pdm";
  if (slug === "cc0" || slug.startsWith("cc0-")) return "cc0";
  if (slug === "pdm") return "pdm";

  // Openverse bare codes: by / by-sa (+ separate version field)
  if (slug === "by" || slug === "by-sa") {
    return version ? `cc-${slug}-${version}` : null;
  }
  // "cc-by-4.0" already canonical; "cc-by" needs the version field.
  if (/^cc-(by|by-sa)$/.test(slug)) {
    return version ? `${slug}-${version}` : null;
  }
  return slug;
}

const NASA_THIRD_PARTY_MARKERS = [
  /\bcopyright\b/i, /©/, /all rights reserved/i,
  /used with permission/i, /\bESA\b/, /\bESO\b/,
  /Hubble Heritage/i, /\bSTScI\b/, /\bAURA\b/,
  /credit:\s*(?!NASA\b)[A-Z]/,
];

/**
 * NASA items are NOT blanket public domain: some assets are
 * third-party (ESA/ESO/STScI, contractor or press imagery) with
 * their own rights. Verify per item: a NASA id and center must
 * be present, and no copyright/third-party marker may appear in
 * the credit/description fields. Anything else fails closed.
 */
export function nasaItemLicense(data) {
  if (!data?.nasa_id || !String(data.center || "").trim()) return null;
  const text = [data.photographer, data.secondary_creator, data.description, data.title]
    .filter(Boolean).join(" ");
  if (NASA_THIRD_PARTY_MARKERS.some((re) => re.test(text))) return null;
  return {
    ...LICENSE_CATALOG.nasa,
    attributionRequired: Boolean(String(data.photographer || "").trim()),
    verifiedAt: new Date().toISOString(),
  };
}

export function normalizeLicense({
  provider,
  rawLicense,
  rawVersion,
  rawLicenseUrl,
} = {}) {
  if (provider === "nasa") {
    // No blanket NASA public-domain claim; callers must pass the
    // item payload through nasaItemLicense().
    return null;
  }
  if (["unsplash", "wallhaven", "nexwall", "pixabay", "alphacoders", "wallpaperscom"].includes(provider)) {
    return {
      ...LICENSE_CATALOG[provider],
      verifiedAt: new Date().toISOString(),
    };
  }

  const key = toCatalogKey(rawLicense, rawVersion);
  const matched = key ? LICENSE_CATALOG[key] : null;
  if (!matched) {
    return null; // fail closed: NC / ND / unknown / missing
  }

  return {
    ...matched,
    ...(rawLicenseUrl ? { url: rawLicenseUrl } : {}),
    verifiedAt: new Date().toISOString(),
  };
}

