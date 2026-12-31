export const SUPPORTED_PROVIDERS = [
  "nasa",
  "openverse",
  "wikimedia",
  "unsplash",
  "artic",
  "inaturalist",
  "smithsonian",
  // Shoaib's own AI-generated pack, served from a hosted manifest
  // (AI_PACK_MANIFEST_URL). Env-gated: unconfigured = unavailable,
  // exactly like Smithsonian without its key.
  "wallsync-ai",
  // Gaming/anime depth (WallSync is free, non-commercial):
  // Wallhaven SFW catalogue + NexWall curated portraits.
  "wallhaven",
  "nexwall",
  // Abstract/art illustrations, env-gated PIXABAY_API_KEY.
  "pixabay",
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
  "gaming",
  "anime",
];

// Discover query per category. The photographic categories keep
// the historical "<category> photography" shape; gaming/anime/
// abstract are illustration-led, where "photography" poisoned
// the query ("anime photography" returns cosplay photos, not
// anime art). Queries stay generic — no franchise/character
// names, so licence-filtered providers can only return art the
// licence actually covers.
export const CATEGORY_FEED_QUERIES = {
  nature: "nature landscape",
  architecture: "architecture building",
  space: "nebula galaxy",
  automotive: "sports car",
  wildlife: "wildlife animal",
  travel: "travel landmark",
  cinematic: "cinematic night",
  abstract: "abstract art",
  gaming: "video game art",
  anime: "anime illustration",
};

export function categoryFeedQuery(category) {
  return CATEGORY_FEED_QUERIES[category] || `${category} photography`;
}

// Categories whose art lives outside Openverse's "photograph"
// class. The Openverse adapter relaxes its categories filter
// for these (illustration / digitized_artwork); abstract keeps
// photograph too, since texture/gradient photography is a real
// part of that feed.
export const ILLUSTRATION_CATEGORIES = new Set(["gaming", "anime"]);
export const ART_CATEGORIES = new Set(["gaming", "anime", "abstract"]);

// Category feeds restricted to providers whose gaming yield is
// licence-clean art. Verified live 2026-12-26: Wikimedia's
// "video game art" yield is franchise characters/covers (a
// CC-licensed photo of someone else's IP is still IP as a
// wallpaper) and ARTIC's is museum board-game prints. Openverse
// (licence-filtered illustration), the WallSync AI pack and
// Unsplash (when enabled) are the gaming sources. An explicit
// provider selection by the user is still honoured as-is.
export const CATEGORY_PROVIDER_ALLOWLIST = {
  // Photographic categories: only providers whose catalogue
  // actually holds that subject. Museum (artic/smithsonian),
  // NASA and iNaturalist keyword-search every category and
  // leak paintings/artefacts/astronaut portraits/insect
  // specimens into feeds they do not belong in (live
  // 2026-12-30: Architecture was 20/20 Art Institute
  // paintings, Travel led with "The Traveler" painting,
  // Wildlife carried carved artefacts). Art-led categories
  // keep the museum, capped by the museum page share.
  nature: new Set(["wikimedia", "openverse", "inaturalist", "unsplash"]),
  architecture: new Set(["wikimedia", "openverse", "unsplash"]),
  space: new Set(["nasa", "wikimedia", "openverse", "unsplash"]),
  automotive: new Set(["wikimedia", "openverse", "unsplash"]),
  wildlife: new Set(["inaturalist", "wikimedia", "openverse", "unsplash"]),
  travel: new Set(["wikimedia", "openverse", "unsplash"]),
  cinematic: new Set(["wikimedia", "openverse", "wallsync-ai", "unsplash"]),
  abstract: new Set(["artic", "wikimedia", "openverse", "wallsync-ai", "pixabay", "unsplash"]),
  gaming: new Set(["wallhaven", "nexwall", "openverse", "wallsync-ai", "unsplash"]),
  anime: new Set(["wallhaven", "nexwall", "openverse", "wallsync-ai", "unsplash"]),
};

export const BLOCKED_KEYWORDS = [
  "nsfw", "nude", "nudity", "porn", "erotic", "lingerie",
  "screenshot", "watermark", "logo", "icon", "diagram", "chart",
  "map of", "textbook", "scan of",
  // Franchise/IP guard for gaming/anime feeds: a CC-licensed
  // photo of a trademarked game cover or fan art of a named
  // character is still someone else's IP as a wallpaper.
  "trademark", "fan art", "game cover", "cover art",
];

// Minimum acceptable size when a provider reports real dimensions.
// Unknown dimensions are not fabricated; they pass with a lower score.
export const MIN_WALLPAPER_WIDTH = 720;
export const MIN_WALLPAPER_HEIGHT = 1080;

// Page-cache key namespace for discover/search/photographer
// (WS41). Bump this one constant to invalidate every cached
// feed page at once; v5 entries are simply orphaned in KV.
// Gaming/anime are new cache keys (nothing stale to serve) and
// the abstract query change ages out within the feed TTL, so
// no namespace bump was needed for the category addition.
export const PAGE_CACHE_NAMESPACE = "v10"; // v10: smallest previews everywhere (artic 400, wikimedia/openverse 330, smithsonian 800, pixabay 340, wallhaven small, nexwall proxied)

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

