// @ts-check
import { evaluateWallpaperCandidate } from "../moderation/qualityFilter.js";
import { USER_AGENT } from "../../shared/constants.js";
import { normalizeHexColor } from "../color/colorMath.js";

const DEFAULT_TIMEOUT_MS = 8000;
// A 429 whose Retry-After fits inside this window is retried once
// in-request; a longer one is honoured by NOT retrying — sleeping
// capped at 2s then asking again (the old behaviour) both added
// seconds to the page and hammered a provider that had just said
// stop, earning more 429s. Instead the provider enters an
// isolate-local cooldown and later requests fail fast (partial
// page from whoever answered) until it expires.
const MAX_INLINE_RETRY_AFTER_MS = 1000;
const DEFAULT_COOLDOWN_MS = 15000;
const MAX_COOLDOWN_MS = 60000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// provider -> cooldown expiry (epoch ms). Isolate-local on
// purpose: no KV round-trip on the hot path, and a fresh isolate
// simply relearns the limit from the next 429.
const providerCooldowns = new Map();

export function clearProviderCooldowns() {
  providerCooldowns.clear();
}

export function providerCooldownRemainingMs(provider, now = Date.now()) {
  const until = providerCooldowns.get(provider) || 0;
  if (until <= now) {
    providerCooldowns.delete(provider);
    return 0;
  }
  return until - now;
}

function parseRetryAfterMs(response, now = Date.now()) {
  const raw = response?.headers?.get?.("retry-after");
  if (raw === null || raw === undefined || raw === "") return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * Shared provider fetch: timeout, one retry on 5xx and on a
 * short-Retry-After 429 only; a longer 429 starts a provider
 * cooldown (fail fast, no retry into the limit).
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
  if (providerCooldownRemainingMs(provider) > 0) {
    const error = new Error(`${provider} API error: HTTP 429`);
    error.code = "PROVIDER_COOLDOWN";
    throw error;
  }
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
      // WS49: a success that was already in flight when a
      // concurrent call earned a 429 must not cancel the
      // cooldown that 429 just started. Only an expired
      // cooldown is cleared (providerCooldownRemainingMs
      // deletes it); an active one is preserved.
      providerCooldownRemainingMs(provider);
      return response.json();
    }

    lastError = new Error(`${provider} API error: HTTP ${response.status}`);
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(response);
      if (
        attempt === 0 &&
        retryAfterMs !== null &&
        retryAfterMs <= MAX_INLINE_RETRY_AFTER_MS &&
        !signal?.aborted
      ) {
        await sleepImpl(retryAfterMs);
        continue;
      }
      // Honour the limit: cool this provider down instead of
      // retrying into it. Retry-After absent still means stop —
      // default cooldown, capped so a bogus header cannot mute a
      // provider for the isolate's lifetime.
      const cooldownMs = Math.min(
        Math.max(retryAfterMs ?? DEFAULT_COOLDOWN_MS, 1000),
        MAX_COOLDOWN_MS,
      );
      // WS49: concurrent in-flight 429s can finish out of
      // order — a shorter cooldown must never overwrite a
      // longer active one. Extend to the maximum.
      const until = Date.now() + cooldownMs;
      providerCooldowns.set(
        provider,
        Math.max(providerCooldowns.get(provider) || 0, until),
      );
      lastError.code = "PROVIDER_COOLDOWN";
      throw lastError;
    }
    if (response.status >= 500 && attempt === 0 && !signal?.aborted) {
      await sleepImpl(200);
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

/**
 * @param {{id: string, source: import("../../shared/types.js").WallpaperSource,
 *   license: import("../../shared/types.js").WallpaperLicense,
 *   metadata: import("../../shared/types.js").WallpaperMetadata}} candidate
 * @returns {import("../../shared/types.js").Wallpaper|null}
 *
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

/** Trim an identity-ish payload value; empty/missing becomes null. */
export function cleanIdentity(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

/**
 * Normalised photographer identity carried on every wallpaper as
 * source.photographerInfo (additive; source.photographer is
 * unchanged). id is the stable provider identity the
 * /v1/photographers endpoint accepts back; support says how that
 * endpoint fetches the works: "api" (provider identity filter),
 * "search" (search-by-name fallback, post-filtered to exact
 * identity matches), or "unsupported" (no usable identity — id is
 * null and the app must not offer a works page). name/profileUrl/
 * avatarUrl come from the provider payload only; avatarUrl is
 * never fabricated, and a missing id forces "unsupported" whatever
 * the adapter claimed.
 */
export function photographerInfo({
  id = null,
  name = null,
  profileUrl = null,
  avatarUrl = null,
  support = "unsupported",
} = {}) {
  const cleanId = cleanIdentity(id);
  return {
    id: cleanId,
    name: cleanIdentity(name),
    profileUrl: cleanIdentity(profileUrl),
    avatarUrl: cleanIdentity(avatarUrl),
    support: cleanId ? support : "unsupported",
  };
}

function normalizeIdentity(value) {
  return String(value || "").trim().toLowerCase();
}

/**
 * Default works-endpoint match: a search-fallback result counts as
 * this photographer's work only when its mapped identity (or the
 * displayed photographer string) is exactly the requested id,
 * case-insensitively. Search results merely *about* the person are
 * dropped rather than shown under their name.
 */
export function matchesPhotographerId(wallpaper, id) {
  const wanted = normalizeIdentity(id);
  if (!wanted) return false;
  return (
    normalizeIdentity(wallpaper?.source?.photographerInfo?.id) === wanted ||
    normalizeIdentity(wallpaper?.source?.photographer) === wanted
  );
}

/**
 * Adapter factory. Each provider declares only what differs: how to
 * build its search/popular URLs, where items live in the payload, how
 * one item maps to a candidate, and any genuine override
 * (recordDownload, auth headers, isConfigured).
 *
 * Photographer works: an adapter may declare
 *   photographer: {
 *     support: "api" | "search" | ((id) => "api"|"search"|"unsupported"),
 *     buildUrl({id, page, pageSize, env}) -> url,        // optional
 *     fallbackBuildUrl({id, page, pageSize, env}) -> url, // optional,
 *       fetched only when buildUrl's page yields no matched items
 *     match(wallpaper, rawItem, id) -> boolean,           // optional,
 *       defaults to matchesPhotographerId
 *   }
 * Without buildUrl the works fetch is the adapter's own search by
 * name, post-filtered by match. Either way items go through the
 * same mapItem, so the quality gate and licence fail-closed rules
 * apply unchanged — there is no parallel pipeline.
 */
export function createProvider({
  name,
  popularQuery = null,
  isConfigured = null,
  headers = null,
  fallbackHeaders = null,
  buildSearchUrl,
  buildPopularUrl = null,
  extractItems,
  prepareItems = null,
  mapItem,
  recordDownload = null,
  photographer = null,
}) {
  async function run(buildUrl, { query, category, categoryFromQuery, page, pageSize, env, signal }) {
    if (isConfigured && !isConfigured(env)) {
      return [];
    }
    const url = buildUrl({ query, category, page, pageSize, env });
    // headers(env) may be async (Openverse OAuth token exchange).
    let json;
    try {
      json = await fetchJson(name, url, {
        headers: headers ? await headers(env) : {},
        signal,
      });
    } catch (error) {
      // Optional one-shot fallback (Wallpapers.com: a key minted
      // for their other API is rejected by the read API, while
      // anonymous calls work). Never on abort/timeout.
      if (!fallbackHeaders || signal?.aborted || /timed out/.test(error.message)) throw error;
      providerCooldowns.delete(name);
      json = await fetchJson(name, url, {
        headers: await fallbackHeaders(env),
        signal,
      });
    }
    // Wikimedia CirrusSearch sheds load with HTTP 200 +
    // {error:{code:"cirrussearch-too-busy-error"}} on roughly
    // half of searches (verified live 2026-12-30). Treating
    // that as an empty page marked the provider exhausted and
    // emptied whole categories; one short retry usually lands.
    for (const backoffMs of [300, 700, 1200]) {
      if (!String(json?.error?.code || "").includes("too-busy") || signal?.aborted) break;
      await sleep(backoffMs);
      json = await fetchJson(name, url, {
        headers: headers ? await headers(env) : {},
        signal,
      });
    }
    if (String(json?.error?.code || "").includes("too-busy")) {
      throw new Error(`${name} API error: search too busy`);
    }
    const extracted = extractItems(json, { query, category, page, pageSize, env }) || [];
    // Optional async enrichment/filter (e.g. Wallpapers.com
    // dimension verification) before mapping/gating.
    const items = prepareItems
      ? await prepareItems(extracted, { query, category, page, pageSize, env, signal })
      : extracted;
    const mapped = items
      .map((item) => mapItem(item, category, categoryFromQuery, env))
      .filter(Boolean);
    // Yield log: distinguishes "upstream empty" from "all hits
    // filtered by the quality gate" (Pixabay 2026-12-31) in tail.
    console.log(`[provider:${name}] raw=${extracted.length} mapped=${mapped.length}`);
    return mapped;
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

    /**
     * How the works endpoint can fetch this id: "api", "search" or
     * "unsupported". An empty id, or the literal "null"/"undefined"
     * a client sends when it stringifies a missing identity, is
     * unsupported for every provider.
     */
    photographerSupport(id) {
      const cleanId = cleanIdentity(id);
      if (
        !photographer ||
        !cleanId ||
        cleanId.toLowerCase() === "null" ||
        cleanId.toLowerCase() === "undefined"
      ) {
        return "unsupported";
      }
      const support =
        typeof photographer.support === "function"
          ? photographer.support(cleanId)
          : photographer.support;
      return support === "api" || support === "search"
        ? support
        : "unsupported";
    },

    /**
     * One page of this photographer's works, mapped and gated
     * exactly like search/popular. Returns [] when unsupported or
     * the provider is not configured (key-gated adapters no-op the
     * same way in aggregation).
     */
    async getPhotographerWallpapers({
      id,
      page = 1,
      pageSize = 20,
      env,
      signal = null,
    } = {}) {
      const cleanId = cleanIdentity(id);
      if (this.photographerSupport(cleanId) === "unsupported") {
        return [];
      }
      if (isConfigured && !isConfigured(env)) {
        return [];
      }
      const match =
        photographer.match ||
        ((wallpaper, _raw, wanted) => matchesPhotographerId(wallpaper, wanted));

      if (!photographer.buildUrl) {
        // Search-by-name fallback through the adapter's own search
        // (same URL, mapping, gate and licence rules), then keep
        // only exact identity matches.
        const items = await this.search({
          query: cleanId,
          page,
          pageSize,
          env,
          signal,
        });
        return items.filter((item) => match(item, null, cleanId));
      }

      const fetchPage = async (buildUrl) => {
        const url = buildUrl({ id: cleanId, page, pageSize, env });
        const json = await fetchJson(name, url, {
          headers: headers ? await headers(env) : {},
          signal,
        });
        return (extractItems(json, { page, pageSize, env }) || [])
          .map((raw) => ({ raw, wallpaper: mapItem(raw, null, false, env) }))
          .filter(
            ({ raw, wallpaper }) =>
              wallpaper && match(wallpaper, raw, cleanId),
          )
          .map(({ wallpaper }) => wallpaper);
      };

      const items = await fetchPage(photographer.buildUrl);
      if (items.length === 0 && photographer.fallbackBuildUrl) {
        return fetchPage(photographer.fallbackBuildUrl);
      }
      return items;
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
