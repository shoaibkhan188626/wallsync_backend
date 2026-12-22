// Search relevance guard: some providers fuzzy-match a nonsense
// query to unrelated catalogue items instead of returning empty
// (on-device: gibberish returned a concert wall, a TV, an El
// Greco). Keep only items where a significant query token appears
// in title/tags/categories/photographer; zero overlap everywhere
// is an honest empty result.
//
// Tokenisation is Unicode-aware: the old [^a-z0-9] split silently
// discarded non-Latin queries (Cyrillic, CJK, Arabic, accented
// Latin), leaving no tokens and therefore no filtering at all —
// unrelated fuzzy results sailed through. A query with no
// significant token at all (punctuation, stopwords/generic terms
// only) is likewise an honest empty result, not an unfiltered
// feed; callers with a category signal bypass this guard.
const STOPWORDS = new Set([
  "the", "a", "an", "of", "and", "or", "in", "on", "at", "with",
  "wallpaper", "wallpapers", "photo", "photos", "photography",
  "image", "images", "picture", "pictures", "hd", "4k",
  "subject", "subjects", "thing", "things", "stuff", "misc",
  "various", "unknown", "nonexistent", "random",
]);

const WORD_PATTERN = /[\p{L}\p{M}\p{N}]+/gu;
// Scripts where a single character is a meaningful word.
const SINGLE_CHAR_WORD = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_WORD = /^[\p{Script=Latin}\p{M}\p{N}]+$/u;

/**
 * Fold Latin diacritics (café -> cafe) so accented and unaccented
 * spellings match each other. Other scripts keep their marks:
 * vowel signs are load-bearing there, not decoration.
 */
function foldToken(token) {
  return LATIN_WORD.test(token)
    ? token.normalize("NFKD").replace(/\p{M}/gu, "")
    : token;
}

export function queryTokens(query) {
  const tokens = String(query || "")
    .toLowerCase()
    .match(WORD_PATTERN) || [];
  const significant = tokens.filter((token) => {
    if (STOPWORDS.has(foldToken(token))) return false;
    // Two characters can be a real word in many scripts (and
    // short Latin words like "ox"/"ai"); one character only in
    // scripts where it stands alone as a word.
    return token.length >= 2 || SINGLE_CHAR_WORD.test(token);
  });
  return [...new Set(significant)];
}

export function isRelevantToQuery(item, tokens) {
  // No significant token means the query carries no signal to
  // match against; nothing is relevant to it.
  if (!tokens.length) return false;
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
  const words = new Set(haystack.match(WORD_PATTERN) || []);
  const foldedWords = new Set([...words].map(foldToken));
  return tokens.some((token) => {
    const folded = foldToken(token);
    if (
      words.has(token) ||
      words.has(`${token}s`) ||
      words.has(`${token}es`) ||
      foldedWords.has(folded) ||
      foldedWords.has(`${folded}s`) ||
      foldedWords.has(`${folded}es`)
    ) {
      return true;
    }
    // Scripts without word boundaries (CJK) and other non-Latin
    // tokens cannot rely on whole-word equality against titles
    // like "東京の夜"; a substring match is the relevance signal.
    return /[^\x00-\x7F]/.test(token) && haystack.includes(token);
  });
}

export function filterRelevantBuckets(buckets, query) {
  const tokens = queryTokens(query);
  if (!tokens.length) return buckets.map(() => []);
  return buckets.map((bucket) =>
    bucket.filter((item) => isRelevantToQuery(item, tokens)),
  );
}
