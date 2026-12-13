export function extractCategories(rawTags = [], explicitCategory = null) {
  const categories = new Set();

  if (explicitCategory && explicitCategory !== "all") {
    categories.add(String(explicitCategory).trim().toLowerCase());
  }

  for (const tag of rawTags) {
    if (tag) {
      categories.add(String(tag).trim().toLowerCase());
    }
  }

  return categories.size > 0 ? Array.from(categories) : ["all"];
}

export function evaluateWallpaperCandidate(wallpaper) {
  const { source } = wallpaper;

  if (!source?.previewUrl && !source?.originalUrl) {
    return { approved: false, reason: "missing_urls", qualityScore: 0 };
  }

  return {
    approved: true,
    reason: "approved",
    qualityScore: 1,
  };
}
