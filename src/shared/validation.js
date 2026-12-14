import { SUPPORTED_PROVIDERS, WALLPAPER_CATEGORIES } from "./constants.js";

export const MAX_QUERY_LENGTH = 100;
export const MAX_PAGE = 100;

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
