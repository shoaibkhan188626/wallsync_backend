import {
  ALLOWED_CATEGORIES,
  BLOCKED_KEYWORDS,
} from "../../shared/constants.js";
export function classifyCategories(rawText = "", explicitCategory = null) {
  const hayStack = rawText.toLowerCase();
  const matched = new Set();

  if (explicitCategory && ALLOWED_CATEGORIES.includes(explicitCategory)) {
    matched.add(explicitCategory);
  }

  const keywordMap = {
    nature: [
      "mountain",
      "forest",
      "ocean",
      "waterfall",
      "lake",
      "valley",
      "desert",
      "sunset",
      "landscape",
    ],
    architecture: [
      "architecture",
      "building",
      "bridge",
      "concrete",
      "interior",
      "skyscraper",
      "monument",
      "pagoda",
    ],
    space: [
      "nebula",
      "galaxy",
      "planet",
      "cosmos",
      "astronomy",
      "orbit",
      "iss",
      "nasa",
      "star",
      "moon",
      "space",
    ],
    automotive: [
      "car",
      "porsche",
      "ferrari",
      "motorcycle",
      "supercar",
      "automotive",
      "race",
      "cockpit",
    ],
    wildlife: [
      "wildlife",
      "bird",
      "owl",
      "tiger",
      "lion",
      "wolf",
      "macro",
      "insect",
      "eagle",
      "fox",
    ],
    travel: [
      "travel",
      "street",
      "kyoto",
      "tokyo",
      "paris",
      "iceland",
      "norway",
      "cityscape",
      "expedition",
    ],
    cinematic: [
      "cinematic",
      "noir",
      "fog",
      "mist",
      "rain",
      "neon",
      "moody",
      "silhouette",
      "twilight",
    ],
    abstract: [
      "abstract",
      "texture",
      "minimal",
      "geometry",
      "pattern",
      "aerial",
      "topography",
    ],
  };

  for (const [category, keywords] of Object.entries(keywordMap)) {
    if (keywords.map((kw) => hayStack.includes(kw))) {
      matched.add(category);
    }
  }

  if (matched.size === 0) {
    matched.add("nature");
  }

  return Array.from(matched);
}

export function evaluateWallpaperCandidate(wallpaper, options = {}) {
  const { minWidth = 1080, minHeight = 1920, portraitOnly = false } = options;

  const { metadata, source } = wallpaper;
  const height = Number(metadata?.height || 0);
  const width = Number(metadata?.width || 0);

  if (!source?.previewUrl || !source?.originalUrl) {
    return { approved: false, reason: "missing_urls", qualityScore: 0 };
  }

  if (width < minWidth || height < minHeight) {
    return {
      approved: false,
      reason: "below_min_resolution",
      qualityScore: 0.2,
    };
  }

  if (portraitOnly && height <= width) {
    return { approved: false, reason: "non_portrait", qualityScore: 0.4 };
  }

  const combinedText = [
    metadata?.title || "",
    ...(metadata?.tags || []),
    source?.photographer || "",
  ]
    .join(" ")
    .toLocaleLowerCase();

  const hasBlockTerm = BLOCKED_KEYWORDS.some((kw) => combinedText.includes(kw));

  if (hasBlockTerm) {
    return { approved: false, reason: "prohibited_content", qualityScore: 0 };
  }

  const megapixels = (width * height) / 1_000_000;
  const isPortrait = height >= width;
  let score = 0.75;
  if (megapixels >= 4) score += 0.1;
  if (megapixels >= 8) score += 0.05;
  if (isPortrait) score += 0.08;

  return {
    approved: true,
    reason: "approved",
    qualityScore: Math.min(0.99, Number(score.toFixed(2))),
  };
}
