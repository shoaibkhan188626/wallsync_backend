export const SUPPORTED_PROVIDERS = [
  "nasa",
  "openverse",
  "wikimedia",
  "unsplash",
  "artic",
  "inaturalist",
  "smithsonian",
];

// Must match the app's category ids (WallSync src/utils/constants.js), minus "all".
export const WALLPAPER_CATEGORIES = [
  "nature",
  "architecture",
  "space",
  "automotive",
  "wildlife",
  "travel",
  "cinematic",
  "abstract",
];

export const BLOCKED_KEYWORDS = [
  "nsfw", "nude", "nudity", "porn", "erotic", "lingerie",
  "screenshot", "watermark", "logo", "icon", "diagram", "chart",
  "map of", "textbook", "scan of",
];

// Minimum acceptable size when a provider reports real dimensions.
// Unknown dimensions are not fabricated; they pass with a lower score.
export const MIN_WALLPAPER_WIDTH = 720;
export const MIN_WALLPAPER_HEIGHT = 1080;

// Page-cache key namespace for discover/search/photographer
// (WS41). Bump this one constant to invalidate every cached
// feed page at once; v5 entries are simply orphaned in KV.
export const PAGE_CACHE_NAMESPACE = "v6";

export const CACHE_TTL_SECONDS = {
  FEED: 900,
  SEARCH: 600,
  DETAILS: 3600,
  EMPTY: 120, // short TTL so no-result searches do not hammer providers
};

export const USER_AGENT =
  "WallSync-API/1.0 (+https://github.com/shoaibkhan188626/wallsync_backend)";
