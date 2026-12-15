// Seeded-feed determinism: hash, page offset, shuffle.

/**
 * Seeded refresh: a seed deterministically (a) offsets which provider
 * page is fetched and (b) shuffles the interleaved pool, so the same
 * seed always yields the same feed (stable pagination) while a new
 * seed yields genuinely different wallpapers, not a reordered page 1.
 * Offset is 1..MAX_SEED_PAGE_OFFSET so a seeded page 1 never fetches
 * the same provider page as the unseeded feed.
 */
export const MAX_SEED_PAGE_OFFSET = 5;

export function hashSeed(seed) {
  // FNV-1a 32-bit: tiny, stable across runs/platforms.
  let hash = 0x811c9dc5;
  const text = String(seed);
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function seedPageOffset(seed) {
  if (!seed) return 0;
  return 1 + (hashSeed(seed) % MAX_SEED_PAGE_OFFSET);
}

export function seededShuffle(items, seed) {
  const shuffled = [...items];
  if (!seed || shuffled.length < 2) return shuffled;
  // mulberry32 PRNG seeded from the string hash.
  let state = hashSeed(seed);
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

