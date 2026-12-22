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

// Stale-while-revalidate window for COMPLETE cached pages: past
// the fresh TTL a page is still served instantly while one
// coalesced background refresh revalidates it, instead of the
// first request after expiry paying full provider latency.
// Degraded/partial/empty pages never stale-serve — they keep the
// short EMPTY TTL and revalidate in the foreground.
export const CACHE_STALE_SECONDS = {
  FEED: 3600,
  SEARCH: 1800,
};

// WS50: after a failed/degraded SWR background refresh, wait
// this long before revalidating the same key again. Lives here,
// not in src/index.js: workerd treats every named export of the
// Worker entry as a handler and refuses to start otherwise.
export const SWR_REFRESH_FAILURE_BACKOFF_MS = 20_000;

export const USER_AGENT =
  "WallSync-API/1.0 (+https://github.com/shoaibkhan188626/wallsync_backend)";
