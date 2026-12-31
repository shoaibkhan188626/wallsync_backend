// Search relevance guard: some providers fuzzy-match a nonsense
// query to unrelated catalogue items instead of returning empty
// (on-device: gibberish returned a concert wall, a TV, an El
// Greco). The backend is authoritative for relevance: keep only
// items where a significant query token (or its translation, or
// the app category it maps to) appears in title/tags/categories/
// photographer; zero overlap everywhere is an honest empty result.
//
// Tokenisation is Unicode-aware: the old [^a-z0-9] split silently
// discarded non-Latin queries (Cyrillic, CJK, Arabic, accented
// Latin), leaving no tokens and therefore no filtering at all —
// unrelated fuzzy results sailed through. A query with no
// significant token at all (punctuation, stopwords/generic terms
// only) is likewise an honest empty result, not an unfiltered
// feed; callers with a category signal use category matching.
//
// Category matching: provider metadata is mostly English and the
// classifier already maps keywords to the app's categories, so
// a token that is a category keyword ("mountain" -> nature)
// matches an item classified into that category even when the
// token itself is absent from its text, and a category-id query
// ("nature") matches items whose text carries that category's
// keywords. An explicitly requested category filter is also a
// relevance signal on its own. Exception: on a category feed the
// adapters force-tag every item with the derived category, so
// there the categories field proves nothing and only the text
// (title/tags) is judged — see isCategoryRelevant.
import { CATEGORY_KEYWORDS } from "../moderation/qualityFilter.js";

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

// Common wallpaper subjects in other languages -> the English
// token provider metadata uses. Without this a Hindi/Spanish/
// Arabic query tokenises fine but can never overlap English
// titles, so every real match was dropped as irrelevant and the
// search returned a false empty. Keys are folded/lowercase.
const TOKEN_TRANSLATIONS = new Map(Object.entries({
  // mountain
  "पहाड़": "mountain", "पहाड": "mountain", "पर्वत": "mountain",
  "montaña": "mountain", "montana": "mountain", "montagne": "mountain",
  "berg": "mountain", "montagna": "mountain", "montanha": "mountain",
  "جبل": "mountain", "гора": "mountain", "山": "mountain",
  "dağ": "mountain", "dag": "mountain", "পাহাড়": "mountain",
  "மலை": "mountain", "పర్వతం": "mountain", "산": "mountain",
  // sea / ocean
  "समुद्र": "sea", "सागर": "sea", "mar": "sea", "mer": "sea",
  "meer": "sea", "mare": "sea", "بحر": "sea", "море": "sea",
  "海": "sea", "deniz": "sea", "সমুদ্র": "sea", "கடல்": "sea",
  "바다": "sea",
  // forest
  "जंगल": "forest", "वन": "forest", "bosque": "forest",
  "forêt": "forest", "foret": "forest", "wald": "forest",
  "foresta": "forest", "floresta": "forest", "غابة": "forest",
  "лес": "forest", "森": "forest", "orman": "forest",
  // sky / cloud / sunset / night
  "आसमान": "sky", "आकाश": "sky", "cielo": "sky", "ciel": "sky",
  "himmel": "sky", "سماء": "sky", "небо": "sky", "空": "sky",
  "बादल": "cloud", "nube": "cloud", "nuage": "cloud",
  "wolke": "cloud", "سحابة": "cloud", "облако": "cloud", "雲": "cloud",
  "सूर्यास्त": "sunset", "atardecer": "sunset", "coucher": "sunset",
  "غروب": "sunset", "закат": "sunset", "夕日": "sunset",
  "रात": "night", "noche": "night", "nuit": "night", "nacht": "night",
  "notte": "night", "noite": "night", "ليل": "night",
  "ночь": "night", "夜": "night", "gece": "night",
  // city / building / bridge
  "शहर": "city", "ciudad": "city", "ville": "city", "stadt": "city",
  "città": "city", "cidade": "city", "مدينة": "city",
  "город": "city", "都市": "city", "şehir": "city",
  "इमारत": "building", "edificio": "building", "bâtiment": "building",
  "gebäude": "building", "مبنى": "building", "здание": "building",
  "पुल": "bridge", "puente": "bridge", "pont": "bridge",
  "brücke": "bridge", "ponte": "bridge", "جسر": "bridge",
  "мост": "bridge", "橋": "bridge", "köprü": "bridge",
  // space / moon / star
  "अंतरिक्ष": "space", "espacio": "space", "espace": "space",
  "weltraum": "space", "فضاء": "space", "космос": "space",
  "宇宙": "space", "uzay": "space",
  "चाँद": "moon", "चंद्रमा": "moon", "luna": "moon", "lune": "moon",
  "mond": "moon", "lua": "moon", "قمر": "moon", "луна": "moon",
  "月": "moon", "ay": "moon",
  "तारा": "star", "estrella": "star", "étoile": "star",
  "stern": "star", "stella": "star", "estrela": "star",
  "نجم": "star", "звезда": "star", "星": "star",
  // car / animal / bird / flower / river / lake / snow / desert
  "गाड़ी": "car", "कार": "car", "coche": "car", "voiture": "car",
  "auto": "car", "macchina": "car", "carro": "car",
  "سيارة": "car", "машина": "car", "車": "car", "araba": "car",
  "जानवर": "animal", "पशु": "animal", "animale": "animal",
  "حيوان": "animal", "животное": "animal", "動物": "animal",
  "hayvan": "animal",
  "पक्षी": "bird", "चिड़िया": "bird", "pájaro": "bird",
  "oiseau": "bird", "vogel": "bird", "uccello": "bird",
  "pássaro": "bird", "طائر": "bird", "птица": "bird", "鳥": "bird",
  "kuş": "bird",
  "फूल": "flower", "flor": "flower", "fleur": "flower",
  "blume": "flower", "fiore": "flower", "زهرة": "flower",
  "цветок": "flower", "花": "flower", "çiçek": "flower",
  "नदी": "river", "río": "river", "rivière": "river",
  "fluss": "river", "fiume": "river", "rio": "river",
  "نهر": "river", "река": "river", "川": "river", "nehir": "river",
  "झील": "lake", "lago": "lake", "lac": "lake", "see": "lake",
  "بحيرة": "lake", "озеро": "lake", "湖": "lake", "göl": "lake",
  "बर्फ": "snow", "nieve": "snow", "neige": "snow",
  "schnee": "snow", "neve": "snow", "ثلج": "snow",
  "снег": "snow", "雪": "snow", "kar": "snow",
  "रेगिस्तान": "desert", "desierto": "desert", "désert": "desert",
  "wüste": "desert", "deserto": "desert", "صحراء": "desert",
  "пустыня": "desert", "砂漠": "desert", "çöl": "desert",
  // nature / travel / abstract (category ids)
  "प्रकृति": "nature", "naturaleza": "nature", "natur": "nature",
  "natura": "nature", "natureza": "nature", "طبيعة": "nature",
  "природа": "nature", "自然": "nature", "doğa": "nature",
  "यात्रा": "travel", "viaje": "travel", "voyage": "travel",
  "reise": "travel", "viaggio": "travel", "viagem": "travel",
  "سفر": "travel", "путешествие": "travel", "旅行": "travel",
  "seyahat": "travel",
}));

// Category keyword (single-word entries) -> category id, and the
// keyword set per category for text matching.
const KEYWORD_TO_CATEGORY = new Map();
for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
  for (const keyword of keywords) {
    // First category wins: shared keywords (mountain, city, ocean)
  // keep mapping to the original shelf, not the newer subset.
  if (!keyword.includes(" ") && !KEYWORD_TO_CATEGORY.has(keyword)) {
    KEYWORD_TO_CATEGORY.set(keyword, category);
  }
  }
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

/** English equivalents of a token: itself, folded, translated. */
function tokenVariants(token) {
  const variants = new Set([token, foldToken(token)]);
  const translated =
    TOKEN_TRANSLATIONS.get(token) || TOKEN_TRANSLATIONS.get(foldToken(token));
  if (translated) variants.add(translated);
  return [...variants];
}

function singular(word) {
  if (word.endsWith("ies") && word.length > 3) return `${word.slice(0, -3)}y`;
  if (word.endsWith("es") && word.length > 3) return word.slice(0, -2);
  if (word.endsWith("s") && word.length > 2) return word.slice(0, -1);
  return word;
}

function textWords(parts) {
  const haystack = parts.filter(Boolean).join(" ").toLowerCase();
  const words = new Set(haystack.match(WORD_PATTERN) || []);
  const folded = new Set();
  for (const word of words) {
    folded.add(foldToken(word));
    folded.add(singular(foldToken(word)));
  }
  return { haystack, words, folded };
}

function wordMatches(variant, { haystack, words, folded }) {
  const foldedVariant = foldToken(variant);
  if (
    words.has(variant) ||
    folded.has(foldedVariant) ||
    folded.has(singular(foldedVariant))
  ) {
    return true;
  }
  // Scripts without word boundaries (CJK) and other non-Latin
  // tokens cannot rely on whole-word equality against titles
  // like "東京の夜"; a substring match is the relevance signal.
  return /[^\x00-\x7F]/.test(variant) && haystack.includes(variant);
}

/**
 * Does the item's text carry a category's keywords? Judged on
 * title/tags only — the categories field is excluded because
 * category feeds force-tag it (see header).
 */
export function isCategoryRelevant(item, category) {
  const keywords = CATEGORY_KEYWORDS[category];
  if (!keywords) return false;
  const judged = [item?.metadata?.title, ...(item?.metadata?.tags || [])]
    .filter(Boolean);
  // No textual metadata to judge: keep rather than invent a verdict.
  if (!judged.length) return true;
  const text = textWords(judged);
  return keywords.some((keyword) =>
    keyword
      .split(" ")
      .every((part) => wordMatches(part, text)),
  );
}

export function isRelevantToQuery(item, tokens, { category = null } = {}) {
  const itemCategories = item?.metadata?.categories || [];
  // An explicitly requested category the classifier independently
  // matched is a relevance signal even without a token hit.
  if (category && itemCategories.includes(category)) return true;
  // No significant token: a requested category is the only signal.
  if (!tokens.length) {
    return category ? isCategoryRelevant(item, category) : false;
  }
  const judged = [
    item?.metadata?.title,
    item?.source?.photographer,
    ...(item?.metadata?.tags || []),
    ...itemCategories,
  ].filter(Boolean);
  // No textual metadata to judge: keep rather than invent a verdict.
  if (!judged.length) return true;
  const text = textWords([
    item?.metadata?.title,
    item?.source?.photographer,
    item?.source?.provider,
    ...(item?.metadata?.tags || []),
    ...itemCategories,
  ]);
  return tokens.some((token) =>
    tokenVariants(token).some((variant) => {
      // Word-level match (plural-tolerant): substring matching let
      // "subject" match the ARTIC tag "Christian subjects".
      if (wordMatches(variant, text)) return true;
      const foldedVariant = singular(foldToken(variant));
      // Token is a category keyword and the item is classified
      // into that category ("mountain" -> nature item).
      const tokenCategory = KEYWORD_TO_CATEGORY.get(foldedVariant);
      if (tokenCategory && itemCategories.includes(tokenCategory)) {
        return true;
      }
      // Token is a category id and the item's text carries that
      // category's keywords ("nature" -> "Mountain lake").
      if (CATEGORY_KEYWORDS[foldedVariant]) {
        return isCategoryRelevant(item, foldedVariant);
      }
      return false;
    }),
  );
}

export function filterRelevantBuckets(buckets, query, options = {}) {
  const tokens = queryTokens(query);
  if (!tokens.length && !options.category) return buckets.map(() => []);
  return buckets.map((bucket) =>
    bucket.filter((item) => isRelevantToQuery(item, tokens, options)),
  );
}
