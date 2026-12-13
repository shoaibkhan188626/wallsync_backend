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
  "cc-by-4.0": {
    type: "CC BY 4.0",
    url: "https://creativecommons.org/licenses/by/4.0/",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: true,
  },
  "cc-by-sa-4.0": {
    type: "CC BY-SA 4.0",
    url: "https://creativecommons.org/licenses/by-sa/4.0/",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: true,
  },
  "cc-by-2.0": {
    type: "CC BY 2.0",
    url: "https://creativecommons.org/licenses/by/2.0/",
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
  pdm: {
    type: "Public Domain Mark 1.0",
    url: "https://creativecommons.org/publicdomain/mark/1.0/",
    commercialUse: true,
    redistributionAllowed: true,
    attributionRequired: false,
  },
};

export function normalizeLicense({
  provider,
  rawLicense,
  rawVersion,
  rawLicenseUrl,
}) {
  if (provider === "nasa") {
    return {
      ...LICENSE_CATALOG.nasa,
      verifiedAt: new Date().toISOString(),
    };
  }

  if (provider === "unsplash") {
    return {
      ...LICENSE_CATALOG.unsplash,
      verifiedAt: new Date().toISOString(),
    };
  }

  const slug = String(rawLicense || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  const version = String(rawVersion || "").trim();
  const key = version && !slug.includes(version) ? `${slug}-${version}` : slug;

  const fallbackLicense = {
    type: rawLicense || "Verified Open License",
    url: rawLicenseUrl || null,
    commercialUse: null,
    redistributionAllowed: null,
    attributionRequired: true,
  };

  const matched =
    LICENSE_CATALOG[key] || LICENSE_CATALOG[slug] || fallbackLicense;

  return {
    ...matched,
    ...(rawLicenseUrl ? { url: rawLicenseUrl } : {}),
    verifiedAt: new Date().toISOString(),
  };
}
