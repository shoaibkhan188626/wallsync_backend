// Search relevance guard: some providers fuzzy-match a nonsense
// query to unrelated catalogue items instead of returning empty
// (on-device: gibberish returned a concert wall, a TV, an El
// Greco). Keep only items where a significant query token appears
// in title/tags/categories/photographer; zero overlap everywhere
// is an honest empty result.
const STOPWORDS = new Set([
  "the", "a", "an", "of", "and", "or", "in", "on", "at", "with",
  "wallpaper", "wallpapers", "photo", "photos", "photography",
  "image", "images", "picture", "pictures", "hd", "4k",
  "subject", "subjects", "thing", "things", "stuff", "misc",
  "various", "unknown", "nonexistent", "random",
]);

export function queryTokens(query) {
  return String(query || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));
}

export function isRelevantToQuery(item, tokens) {
  if (!tokens.length) return true;
  const judged = [
    item?.metadata?.title,
    item?.source?.photographer,
    ...(item?.metadata?.tags || []),
    ...(item?.metadata?.categories || []),
  ].filter(Boolean);
  // No textual metadata to judge: keep rather than invent a verdict.
  if (!judged.length) return true;
  const haystack = [
    item?.metadata?.title,
    item?.source?.photographer,
    item?.source?.provider,
    ...(item?.metadata?.tags || []),
    ...(item?.metadata?.categories || []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  // Word-level match (plural-tolerant): substring matching let
  // "subject" match the ARTIC tag "Christian subjects".
  const words = new Set(haystack.split(/[^a-z0-9]+/));
  return tokens.some(
    (token) => words.has(token) || words.has(`${token}s`) || words.has(`${token}es`),
  );
}

export function filterRelevantBuckets(buckets, query) {
  const tokens = queryTokens(query);
  if (!tokens.length) return buckets;
  return buckets.map((bucket) =>
    bucket.filter((item) => isRelevantToQuery(item, tokens)),
  );
}
