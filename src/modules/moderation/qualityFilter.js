import {
  WALLPAPER_CATEGORIES,
  BLOCKED_KEYWORDS,
  MIN_WALLPAPER_WIDTH,
  MIN_WALLPAPER_HEIGHT,
} from "../../shared/constants.js";

// Keyword -> app category. Matching is word-boundary based, so
// "mountain landscape" classifies as nature but "season" does not
// match "sea" and "card" does not match "car".
export const CATEGORY_KEYWORDS = {
  nature: ["nature", "mountain", "forest", "landscape", "ocean", "sea", "beach", "sunset", "sunrise", "sky", "cloud", "lake", "river", "waterfall", "flower", "tree", "desert", "snow", "aurora", "valley", "island"],
  architecture: ["architecture", "building", "city", "urban", "bridge", "tower", "castle", "temple", "church", "mosque", "street", "skyline", "interior", "cathedral", "skyscraper", "facade", "palace", "lighthouse", "abbey", "monastery", "fortress"],
  space: ["space", "nebula", "galaxy", "star", "planet", "moon", "astronomy", "nasa", "cosmos", "milky way", "earth from", "telescope", "rocket"],
  automotive: ["car", "automotive", "vehicle", "motorcycle", "racing", "supercar", "truck", "road trip car", "automobile", "roadster", "coupe", "convertible", "sports car", "motorbike", "suv", "pickup"],
  wildlife: ["wildlife", "animal", "bird", "lion", "tiger", "elephant", "wolf", "fox", "deer", "bear", "fish", "butterfly", "horse", "eagle", "owl", "frog", "snake", "turtle", "whale", "shark", "penguin", "panda", "koala", "zebra", "giraffe", "monkey", "leopard", "cheetah", "rhino", "hippo", "crocodile", "peacock", "flamingo", "squirrel", "rabbit"],
  travel: ["travel", "tourism", "landmark", "monument", "destination", "village", "harbor", "harbour", "coast", "old town", "lighthouse", "castle"],
  cinematic: ["cinematic", "film", "movie", "moody", "dark", "night", "neon", "rain", "fog"],
  abstract: ["abstract", "pattern", "texture", "gradient", "geometric", "minimal", "wallpaper art", "digital art", "fractal", "fluid art", "swirl", "prism", "iridescent", "holographic", "marble texture", "light trails"],
  // Generic gaming vocabulary only — no franchise/character
  // names, so the classifier never rewards copyrighted IP art.
  // Bare "game" is deliberately absent ("game reserve" is
  // wildlife); the feed query "video game art" carries the
  // phrase providers tag with.
  // Note: no bare "game art" — relevance matching splits
  // multi-word keywords, so "Watching the Game" + tag
  // "asian art" (museum board-game prints) matched gaming.
  gaming: ["gaming", "video game", "esports", "arcade", "pixel art", "retro gaming", "game controller", "console gaming", "cyberpunk", "mecha", "rpg", "boss fight", "samurai warrior", "dark fantasy"],
  anime: ["anime", "manga", "anime art", "anime girl", "anime boy", "anime illustration", "kawaii", "chibi", "shonen", "shojo"],
  minimal: ["minimal", "minimalist", "minimalism", "simple", "negative space", "plain background"],
  amoled: ["amoled", "oled", "black", "dark", "darkness", "pitch black", "true black"],
  city: ["city", "skyline", "urban", "downtown", "street", "skyscraper", "cityscape", "metropolis"],
  ocean: ["ocean", "sea", "waves", "wave", "underwater", "marine", "seascape", "tide"],
  mountains: ["mountains", "mountain", "peak", "alpine", "summit", "mountain landscape", "himalayas", "andes", "alps"],
  flowers: ["flowers", "flower", "bloom", "blossom", "rose", "tulip", "petal", "floral", "garden", "lavender", "sunflower", "cherry blossom"],
  forest: ["forest", "trees", "tree", "woodland", "jungle", "pine", "woods", "rainforest"],
  beach: ["beach", "coast", "shore", "sand", "seaside", "coastal", "tropical beach"],
  technology: ["technology", "tech", "circuit", "computer", "robot", "digital", "cyber", "electronic", "motherboard", "futuristic"],
  sports: ["sports", "sport", "athlete", "football", "soccer", "basketball", "tennis", "running", "stadium", "olympic", "cricket"],
  food: ["food", "dish", "cuisine", "coffee", "fruit", "vegetable", "dessert", "cake", "pizza", "burger", "spices"],
  art: ["art", "painting", "paintings", "artwork", "fine art", "oil painting", "watercolor", "portrait painting", "museum"],
  gradient: ["gradient", "gradients", "color gradient", "colour gradient", "smooth gradient"],
  neon: ["neon", "neon lights", "neon sign", "glow", "glowing", "cyberpunk", "neon city"],
  retro: ["retro", "vintage", "nostalgia", "nostalgic", "old school", "synthwave", "vaporwave", "80s", "90s"],
  music: ["music", "concert", "guitar", "piano", "violin", "singer", "band", "dj", "headphones", "vinyl"],
  islamic: ["islamic", "mosque", "minaret", "islamic architecture", "islamic art", "calligraphy"],
  winter: ["winter", "snow", "snowy", "frost", "ice", "frozen", "snowfall"],
  autumn: ["autumn", "fall leaves", "autumn leaves", "fall foliage", "orange leaves"],
  superhero: ["superhero", "superheroes", "comic", "comic book", "hero", "cape", "masked hero"],
};

function keywordRegex(keyword) {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "i");
}

const CATEGORY_MATCHERS = Object.entries(CATEGORY_KEYWORDS).map(
  ([category, keywords]) => [category, keywords.map(keywordRegex)],
);
const BLOCKED_MATCHERS = BLOCKED_KEYWORDS.map(keywordRegex);

/**
 * Classify tags into the app's categories.
 *
 * The explicit category is NOT force-added blindly: it is included only
 * when the classifier independently matched it, or when the provider
 * query itself was derived from that category (category feed), in which
 * case the provider already searched for it. This keeps category feeds
 * working without mislabelling unrelated search results.
 */
export function extractCategories(
  rawTags = [],
  explicitCategory = null,
  { explicitFromQuery = false } = {},
) {
  const found = new Set();
  const haystacks = (Array.isArray(rawTags) ? rawTags : [])
    .map((t) => String(t || ""))
    .filter(Boolean);
  for (const [category, matchers] of CATEGORY_MATCHERS) {
    if (matchers.some((re) => haystacks.some((tag) => re.test(tag)))) {
      found.add(category);
    }
  }
  if (
    explicitFromQuery &&
    explicitCategory &&
    WALLPAPER_CATEGORIES.includes(explicitCategory)
  ) {
    found.add(explicitCategory);
  }
  return found.size > 0 ? Array.from(found) : ["all"];
}

export function evaluateWallpaperCandidate(wallpaper) {
  const { source, license, metadata } = wallpaper || {};

  if (!source?.previewUrl && !source?.originalUrl) {
    return { approved: false, reason: "missing_urls", qualityScore: 0 };
  }
  // Fail closed on licensing: no verified licence, no wallpaper.
  // WallSync is a free, non-commercial app, so a licence that
  // explicitly permits free-app use (Wallhaven) passes without
  // pretending to commercial/redistribution rights.
  const licenceUsable =
    license &&
    license.verifiedAt &&
    ((license.commercialUse === true &&
      license.redistributionAllowed === true) ||
      license.freeAppUse === true);
  if (!licenceUsable) {
    return { approved: false, reason: "unverified_license", qualityScore: 0 };
  }

  const text = [metadata?.title, ...(metadata?.tags || [])].join(" ");
  if (BLOCKED_MATCHERS.some((re) => re.test(text))) {
    return { approved: false, reason: "blocked_keyword", qualityScore: 0 };
  }

  const width = Number(metadata?.width) || null;
  const height = Number(metadata?.height) || null;
  if (width && height) {
    if (height <= width) { // square is not portrait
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

