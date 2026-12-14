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
 * Shared provider fetch: timeout, one retry on 429/5xx only
 * (honouring a capped Retry-After), provider-named errors.
 *
 * A timeout/abort/network failure is NEVER retried: live testing
 * (2026-12-15) showed providers hitting the 8s timeout being
 * retried into a second 8s wait, pushing /v1/discover to 16-29s —
 * past the app's 12s request timeout. A provider that could not
 * answer in 8s will not be rescued by asking again immediately;
 * the aggregation deadline returns partial results instead. Only
 * an explicit 429/5xx response (the provider answered and asked
 * for / may accept a retry) is retried once.
 *
 * `signal` is the aggregation deadline's AbortSignal: when it
 * fires the in-flight fetch is cancelled rather than left running
 * after the response has already been sent without it.
 *
 * Error messages carry the provider name and status only — never
 * upstream bodies or URLs with credentials — so routes can log
 * them without leaking internals.
 */
export async function fetchJson(
  provider,
  url,
  {
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
    fetchImpl = fetch,
    sleepImpl = sleep,
  } = {},
) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      response = await fetchImpl(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...headers },
        signal:
          signal && typeof AbortSignal.any === "function"
            ? AbortSignal.any([timeoutSignal, signal])
            : timeoutSignal,
      });
    } catch (error) {
      throw new Error(
        error?.name === "TimeoutError" || error?.name === "AbortError"
          ? `${provider} API error: timed out after ${timeoutMs}ms`
          : `${provider} API error: request failed`,
      );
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
  async function run(buildUrl, { query, category, categoryFromQuery, page, pageSize, env, signal }) {
    if (isConfigured && !isConfigured(env)) {
      return [];
    }
    const url = buildUrl({ query, category, page, pageSize, env });
    const json = await fetchJson(name, url, {
      headers: headers ? headers(env) : {},
      signal,
    });
    const items = extractItems(json) || [];
    return items
      .map((item) => mapItem(item, category, categoryFromQuery))
      .filter(Boolean);
  }

  return {
    name,
    ...(isConfigured ? { isConfigured } : {}),

    search({ query, category = null, categoryFromQuery = false, page = 1, pageSize = 20, env, signal = null } = {}) {
      return run(buildSearchUrl, { query, category, categoryFromQuery, page, pageSize, env, signal });
    },

    getPopular({ page = 1, pageSize = 20, env, signal = null } = {}) {
      if (buildPopularUrl) {
        return run(buildPopularUrl, { page, pageSize, env, signal });
      }
      return run(buildSearchUrl, {
        query: popularQuery,
        category: null,
        categoryFromQuery: false,
        page,
        pageSize,
        env,
        signal,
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
