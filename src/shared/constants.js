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
  // Gaming/anime mobile wallpapers, env-gated ALPHACODERS_API_KEY.
  "alphacoders",
  // General catalogue, env-gated WALLPAPERSCOM_API_KEY.
  "wallpaperscom",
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
  // Style/subject shelves added 2026-12-31: subsets of the
  // photographic categories (city/ocean/mountains/flowers/
  // forest/beach/winter/autumn) and style shelves (minimal/
  // amoled/gradient/neon/retro) are how wallpaper users
  // actually browse, even though they overlap nature/
  // architecture/abstract. Duplicates of existing shelves
  // (cars=automotive, animals=wildlife, movies=cinematic)
  // deliberately not added.
  "minimal",
  "amoled",
  "city",
  "ocean",
  "mountains",
  "flowers",
  "forest",
  "beach",
  "technology",
  "sports",
  "food",
  "art",
  "gradient",
  "neon",
  "retro",
  "music",
  "islamic",
  "winter",
  "autumn",
  "superhero",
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
  minimal: "minimal wallpaper",
  amoled: "black dark wallpaper",
  city: "city skyline night",
  ocean: "ocean waves",
  mountains: "mountain landscape",
  flowers: "flowers bloom",
  forest: "forest trees",
  beach: "beach coast",
  technology: "technology circuit",
  sports: "sports athlete",
  food: "food dish",
  art: "art painting",
  gradient: "gradient abstract",
  neon: "neon lights city",
  retro: "retro vintage",
  music: "music concert guitar",
  // Mosque architecture / calligraphy-adjacent photography;
  // generic query, no religious text or figures.
  islamic: "mosque architecture",
  winter: "winter snow landscape",
  autumn: "autumn leaves forest",
  // Generic vocabulary only, same IP guard as gaming: no
  // franchise/character names in the query.
  superhero: "superhero art",
};

export function categoryFeedQuery(category) {
  return CATEGORY_FEED_QUERIES[category] || `${category} photography`;
}

// Categories whose art lives outside Openverse's "photograph"
// class. The Openverse adapter relaxes its categories filter
// for these (illustration / digitized_artwork); abstract keeps
// photograph too, since texture/gradient photography is a real
// part of that feed.
export const ILLUSTRATION_CATEGORIES = new Set(["gaming", "anime", "superhero"]);
export const ART_CATEGORIES = new Set(["gaming", "anime", "abstract", "art", "gradient", "minimal", "neon", "retro", "superhero"]);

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
  nature: new Set(["wikimedia", "openverse", "inaturalist", "unsplash", "wallpaperscom"]),
  architecture: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  space: new Set(["nasa", "wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  automotive: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  wildlife: new Set(["inaturalist", "wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  travel: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  cinematic: new Set(["wikimedia", "openverse", "wallsync-ai", "unsplash", "wallpaperscom"]),
  abstract: new Set(["artic", "wikimedia", "openverse", "wallsync-ai", "pixabay", "unsplash", "wallpaperscom"]),
  gaming: new Set(["wallhaven", "nexwall", "openverse", "wallsync-ai", "unsplash", "alphacoders"]),
  anime: new Set(["wallhaven", "nexwall", "openverse", "wallsync-ai", "unsplash", "alphacoders"]),
  // 2026-12-31 shelves: photographic subjects stay on photo
  // providers (+ wallpaperscom general catalogue); style/art
  // shelves add the illustration/wallpaper catalogues. Museum
  // providers only where paintings belong (art).
  minimal: new Set(["unsplash", "openverse", "wikimedia", "pixabay", "wallhaven", "nexwall", "wallpaperscom"]),
  amoled: new Set(["unsplash", "pixabay", "wallhaven", "nexwall", "alphacoders", "wallpaperscom"]),
  city: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom", "wallhaven"]),
  ocean: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom", "inaturalist"]),
  mountains: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  flowers: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom", "inaturalist"]),
  forest: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom", "inaturalist"]),
  beach: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  technology: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom", "pixabay"]),
  sports: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  food: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  art: new Set(["artic", "smithsonian", "wikimedia", "openverse", "pixabay", "unsplash", "wallpaperscom"]),
  gradient: new Set(["pixabay", "unsplash", "openverse", "wallhaven", "nexwall", "wallpaperscom"]),
  neon: new Set(["unsplash", "openverse", "pixabay", "wallhaven", "nexwall", "alphacoders", "wallpaperscom"]),
  retro: new Set(["wikimedia", "openverse", "unsplash", "pixabay", "wallhaven", "nexwall", "wallpaperscom"]),
  music: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  islamic: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  winter: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  autumn: new Set(["wikimedia", "openverse", "unsplash", "wallpaperscom"]),
  superhero: new Set(["wallhaven", "nexwall", "alphacoders", "openverse", "wallpaperscom"]),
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
export const PAGE_CACHE_NAMESPACE = "v13"; // v13: expanded category shelves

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

