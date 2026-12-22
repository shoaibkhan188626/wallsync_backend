import { SUPPORTED_PROVIDERS, WALLPAPER_CATEGORIES } from "./constants.js";
import { TONES, COLOR_FILTERS } from "../modules/color/colorMath.js";
import { MAX_CURSOR_LENGTH } from "../modules/providers/cursor.js";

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
 * Optional refresh signal (WS43): refresh=1/true bypasses the
 * page-cache read on discover/search/photographer so
 * pull-to-refresh gets fresh provider data (the fresh page is
 * still stored under the same key). refresh=0/false is an
 * explicit no-refresh; absent is no-refresh. Anything else is
 * a 400, never silently ignored, so a malformed client cannot
 * believe it refreshed when it did not.
 */
export function parseRefresh(query) {
  const raw = query("refresh");
  if (raw === undefined) return { refresh: false };
  const value = String(raw).toLowerCase();
  if (value === "1" || value === "true") return { refresh: true };
  if (value === "0" || value === "false") return { refresh: false };
  return { error: 'refresh must be "1", "true", "0" or "false"' };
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

// Re-exported from cursor.js, the single source of truth that
// /v1/config advertises and minting enforces.
export { MAX_CURSOR_LENGTH };
const CURSOR_PATTERN = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

/**
 * Optional continuation cursor from a previous feed response's
 * meta.nextCursor. Absent -> null (page-param pagination).
 * Present must match the opaque cursor shape; full validation
 * (checksum, request fingerprint) happens in aggregation, and
 * any failure is a 400, never a silent restart. Oversized
 * cursors carry the distinct CURSOR_TOO_LARGE code (the limit
 * is advertised as limits.maxCursorLength in /v1/config);
 * other malformations are INVALID_CURSOR.
 */
export function parseCursor(query) {
  const raw = query("cursor");
  if (raw === undefined) return { cursor: null };
  if (typeof raw === "string" && raw.length > MAX_CURSOR_LENGTH) {
    return {
      error: `cursor exceeds the maximum length of ${MAX_CURSOR_LENGTH} characters`,
      code: "CURSOR_TOO_LARGE",
    };
  }
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    !CURSOR_PATTERN.test(raw)
  ) {
    return {
      error: "cursor is not a valid continuation cursor",
      code: "INVALID_CURSOR",
    };
  }
  return { cursor: raw };
}
