import { seededShuffle } from "./seed.js";

// Rendition/size/tracking params do not identify a different
// image; every other query param might (e.g. ?id=), and paths
// are case-sensitive on many CDNs. Dropping the whole query and
// lowercasing the path merged distinct images.
const NON_IDENTITY_PARAMS = new Set([
  "w", "h", "width", "height", "fit", "crop", "q", "quality",
  "auto", "format", "fm", "dpr", "utm_source", "utm_medium",
  "utm_campaign", "ixid", "ixlib",
]);
export function normalizeUrlKey(raw) {
  try {
    const url = new URL(raw);
    const params = [...url.searchParams.entries()]
      .filter(([key]) => !NON_IDENTITY_PARAMS.has(key.toLowerCase()))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    return `${url.hostname.toLowerCase()}${url.pathname}${params ? `?${params}` : ""}`;
  } catch {
    return String(raw || "");
  }
}

/**
 * Interleave provider buckets round-robin and dedupe across
 * providers (same id, or same normalized image URL from two
 * providers). Returns the whole pool in feed order.
 */
export function interleaveBuckets(buckets, seed = null) {
  const interleaved = [];
  const seen = new Set();
  const maxLen = Math.max(0, ...buckets.map((b) => b.length));
  for (let i = 0; i < maxLen; i += 1) {
    for (const bucket of buckets) {
      const candidate = bucket[i];
      if (!candidate) continue;
      const keys = [
        `id:${candidate.id}`,
        `url:${normalizeUrlKey(candidate.source?.originalUrl || candidate.source?.previewUrl)}`,
      ];
      if (keys.some((k) => seen.has(k))) continue;
      keys.forEach((k) => seen.add(k));
      interleaved.push(candidate);
    }
  }
  return seed ? seededShuffle(interleaved, seed) : interleaved;
}

/**
 * Interleave, then slice to pageSize. hasMore is honest: true only
 * when more items were in hand than the page returned. No invented
 * total.
 */
export function interleaveAndPaginate(buckets, pageSize, seed = null) {
  const pool = interleaveBuckets(buckets, seed);
  return {
    items: pool.slice(0, pageSize),
    hasMore: pool.length > pageSize,
  };
}

