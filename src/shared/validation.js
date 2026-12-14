import { SUPPORTED_PROVIDERS, WALLPAPER_CATEGORIES } from "./constants.js";
import { TONES, COLOR_FILTERS } from "../modules/color/colorMath.js";

export const MAX_QUERY_LENGTH = 100;
export const MAX_PAGE = 100;
export const MAX_SEED_LENGTH = 32;
const SEED_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Parse page/pageSize. Non-numeric input is a 400, not a NaN. */
export function parsePagination(query) {
  const rawPage = query("page");
  const rawPageSize = query("pageSize");
  const page = rawPage === undefined ? 1 : Number(rawPage);
  const pageSize = rawPageSize === undefined ? 20 : Number(rawPageSize);
  if (!Number.isFinite(page) || !Number.isFinite(pageSize)) {
    return { error: "page and pageSize must be numbers" };
  }
  return {
    page: Math.min(MAX_PAGE, Math.max(1, Math.floor(page))),
    pageSize: Math.min(40, Math.max(6, Math.floor(pageSize))),
  };
}

/** Validate provider/category against allowlists. Returns error or values. */
export function parseFilters(query) {
  const provider = (query("provider") || "all").toLowerCase();
  const category = (query("category") || "all").toLowerCase();
  if (provider !== "all" && !SUPPORTED_PROVIDERS.includes(provider)) {
    return { error: `Unsupported provider: ${provider}` };
  }
  if (category !== "all" && !WALLPAPER_CATEGORIES.includes(category)) {
    return { error: `Unsupported category: ${category}` };
  }
  return { provider, category };
}

export function parseSearchQuery(query) {
  const q = (query("q") || "").trim();
  if (q.length > MAX_QUERY_LENGTH) {
    return { error: `q must be at most ${MAX_QUERY_LENGTH} characters` };
  }
  return { q };
}

/**
 * Optional discover seed (pull-to-refresh). Absent -> null (today's
 * cached deterministic feed). Present must be a short opaque token;
 * anything else is a 400, never silently ignored, so a malformed
 * client cannot poison cache keys.
 */
export function parseSeed(query) {
  const raw = query("seed");
  if (raw === undefined) return { seed: null };
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_SEED_LENGTH ||
    !SEED_PATTERN.test(raw)
  ) {
    return {
      error: `seed must be 1-${MAX_SEED_LENGTH} characters of letters, digits, "-" or "_"`,
    };
  }
  return { seed: raw };
}

/**
 * Optional tone/color filters (Phase B). Absent tone means "all"
 * and absent color means no colour filter — both unfiltered, the
 * pre-Phase-B behaviour. Present values must be exact allowlist
 * members (case-insensitive); anything else, including empty, is a
 * 400, never silently ignored, so a malformed client cannot poison
 * cache keys or believe it filtered when it did not.
 */
export function parseToneColor(query) {
  const rawTone = query("tone");
  const rawColor = query("color");
  const tone = rawTone === undefined ? "all" : String(rawTone).toLowerCase();
  const color =
    rawColor === undefined ? null : String(rawColor).toLowerCase();
  if (!TONES.includes(tone)) {
    return { error: `Unsupported tone: ${tone}` };
  }
  if (color !== null && !COLOR_FILTERS.includes(color)) {
    return { error: `Unsupported color: ${color}` };
  }
  return { tone, color };
}
