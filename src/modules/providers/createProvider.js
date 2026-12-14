import { evaluateWallpaperCandidate } from "../moderation/qualityFilter.js";
import { USER_AGENT } from "../../shared/constants.js";
import { normalizeHexColor } from "../color/colorMath.js";

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_RETRY_AFTER_MS = 2000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelayMs(response, attempt) {
  const retryAfter = Number(response?.headers?.get?.("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
  }
  return 300 * (attempt + 1);
}

/**
 * Shared provider fetch: timeout, one retry on 429/5xx (honouring a
 * capped Retry-After), provider-named errors. Error messages carry the
 * provider name and status only — never upstream bodies or URLs with
 * credentials — so routes can log them without leaking internals.
 */
export async function fetchJson(
  provider,
  url,
  {
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = fetch,
    sleepImpl = sleep,
  } = {},
) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastError = new Error(
        error?.name === "TimeoutError" || error?.name === "AbortError"
          ? `${provider} API error: timed out after ${timeoutMs}ms`
          : `${provider} API error: request failed`,
      );
      if (attempt === 0) {
        await sleepImpl(retryDelayMs(null, attempt));
        continue;
      }
      throw lastError;
    }

    if (response.ok) {
      return response.json();
    }

    lastError = new Error(`${provider} API error: HTTP ${response.status}`);
    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt === 0) {
      await sleepImpl(retryDelayMs(response, attempt));
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

/**
 * Build a normalized wallpaper candidate and run it through the quality
 * gate. Returns null when rejected (including unverified licence), so
 * adapters never hardcode an approved verdict.
 */
export function buildWallpaper({ id, source, license, metadata }) {
  if (!id || !source?.previewUrl || !license) {
    return null;
  }
  const width = Number(metadata?.width) || null;
  const height = Number(metadata?.height) || null;
  const candidate = {
    id,
    source,
    license,
    metadata: {
      ...metadata,
      // Honest colour or null; never a per-provider placeholder.
      dominantColor: normalizeHexColor(metadata?.dominantColor),
      width,
      height,
      orientation:
        width && height
          ? height > width
            ? "portrait"
            : height === width
              ? "square"
              : "landscape"
          : "unknown",
    },
    moderation: { status: "pending", qualityScore: 0, contentClassification: [] },
  };
  const verdict = evaluateWallpaperCandidate(candidate);
  if (!verdict.approved) {
    return null;
  }
  candidate.moderation = {
    status: "approved",
    qualityScore: verdict.qualityScore,
    contentClassification: [],
  };
  return candidate;
}

/**
 * Adapter factory. Each provider declares only what differs: how to
 * build its search/popular URLs, where items live in the payload, how
 * one item maps to a candidate, and any genuine override
 * (recordDownload, auth headers, isConfigured).
 */
export function createProvider({
  name,
  popularQuery = null,
  isConfigured = null,
  headers = null,
  buildSearchUrl,
  buildPopularUrl = null,
  extractItems,
  mapItem,
  recordDownload = null,
}) {
  async function run(buildUrl, { query, category, categoryFromQuery, page, pageSize, env }) {
    if (isConfigured && !isConfigured(env)) {
      return [];
    }
    const url = buildUrl({ query, category, page, pageSize, env });
    const json = await fetchJson(name, url, {
      headers: headers ? headers(env) : {},
    });
    const items = extractItems(json) || [];
    return items
      .map((item) => mapItem(item, category, categoryFromQuery))
      .filter(Boolean);
  }

  return {
    name,
    ...(isConfigured ? { isConfigured } : {}),

    search({ query, category = null, categoryFromQuery = false, page = 1, pageSize = 20, env } = {}) {
      return run(buildSearchUrl, { query, category, categoryFromQuery, page, pageSize, env });
    },

    getPopular({ page = 1, pageSize = 20, env } = {}) {
      if (buildPopularUrl) {
        return run(buildPopularUrl, { page, pageSize, env });
      }
      return run(buildSearchUrl, {
        query: popularQuery,
        category: null,
        categoryFromQuery: false,
        page,
        pageSize,
        env,
      });
    },

    // Honest default: providers without a tracking endpoint do not
    // claim a download was tracked.
    recordDownload:
      recordDownload ||
      (async () => ({
        tracked: false,
        provider: name,
        reason: "provider_has_no_download_tracking",
      })),
  };
}
