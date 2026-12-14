import {
  WALLPAPER_CATEGORIES,
  BLOCKED_KEYWORDS,
  MIN_WALLPAPER_WIDTH,
  MIN_WALLPAPER_HEIGHT,
} from "../../shared/constants.js";

// Keyword -> app category. Tags are matched as substrings, so
// "mountain landscape" classifies as nature without inventing
// categories the app does not know.
const CATEGORY_KEYWORDS = {
  nature: ["nature", "mountain", "forest", "landscape", "ocean", "sea", "beach", "sunset", "sunrise", "sky", "cloud", "lake", "river", "waterfall", "flower", "tree", "desert", "snow", "aurora", "valley", "island"],
  architecture: ["architecture", "building", "city", "urban", "bridge", "tower", "castle", "temple", "church", "mosque", "street", "skyline", "interior"],
  space: ["space", "nebula", "galaxy", "star", "planet", "moon", "astronomy", "nasa", "cosmos", "milky way", "earth from", "telescope", "rocket"],
  automotive: ["car", "automotive", "vehicle", "motorcycle", "racing", "supercar", "truck", "road trip car"],
  wildlife: ["wildlife", "animal", "bird", "lion", "tiger", "elephant", "wolf", "fox", "deer", "bear", "fish", "butterfly", "horse"],
  travel: ["travel", "tourism", "landmark", "monument", "destination", "village", "harbor", "harbour", "coast"],
  cinematic: ["cinematic", "film", "movie", "moody", "dark", "night", "neon", "rain", "fog"],
  abstract: ["abstract", "pattern", "texture", "gradient", "geometric", "minimal", "wallpaper art", "digital art"],
};

export function extractCategories(rawTags = [], explicitCategory = null) {
  const found = new Set();
  if (explicitCategory && WALLPAPER_CATEGORIES.includes(explicitCategory)) {
    found.add(explicitCategory);
  }
  const haystacks = (Array.isArray(rawTags) ? rawTags : [])
    .map((t) => String(t || "").toLowerCase())
    .filter(Boolean);
  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    if (keywords.some((kw) => haystacks.some((tag) => tag.includes(kw)))) {
      found.add(category);
    }
  }
  return found.size > 0 ? Array.from(found) : ["all"];
}

export function evaluateWallpaperCandidate(wallpaper) {
  const { source, license, metadata } = wallpaper || {};

  if (!source?.previewUrl && !source?.originalUrl) {
    return { approved: false, reason: "missing_urls", qualityScore: 0 };
  }
  // Fail closed on licensing: no verified, commercially usable licence, no wallpaper.
  if (!license || license.commercialUse !== true || license.redistributionAllowed !== true || !license.verifiedAt) {
    return { approved: false, reason: "unverified_license", qualityScore: 0 };
  }

  const text = [metadata?.title, ...(metadata?.tags || [])]
    .join(" ")
    .toLowerCase();
  if (BLOCKED_KEYWORDS.some((kw) => text.includes(kw))) {
    return { approved: false, reason: "blocked_keyword", qualityScore: 0 };
  }

  const width = Number(metadata?.width) || null;
  const height = Number(metadata?.height) || null;
  if (width && height) {
    if (height < width) {
      return { approved: false, reason: "not_portrait", qualityScore: 0 };
    }
    if (width < MIN_WALLPAPER_WIDTH || height < MIN_WALLPAPER_HEIGHT) {
      return { approved: false, reason: "below_min_resolution", qualityScore: 0 };
    }
    const score = Math.min(1, (width * height) / (1440 * 2560) + 0.4);
    return { approved: true, reason: "approved", qualityScore: Number(score.toFixed(2)) };
  }

  // Dimensions unknown (e.g. NASA): do not fabricate them.
  // Accept, but score honestly lower so known-good items rank first.
  return { approved: true, reason: "approved_unknown_dimensions", qualityScore: 0.5 };
}
