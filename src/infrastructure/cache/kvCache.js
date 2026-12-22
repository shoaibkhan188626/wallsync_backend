/**
 * A KV read that failed (transport/binding error) or returned
 * corrupt JSON. `corrupt` distinguishes unusable stored state
 * (restart/replace it) from a transient read failure (retry).
 */
export class CacheReadError extends Error {
  constructor(message, { corrupt = false, cause = null } = {}) {
    super(message);
    this.name = "CacheReadError";
    this.code = "KV_READ_FAILED";
    this.corrupt = corrupt;
    if (cause) this.cause = cause;
  }
}

/**
 * Strict KV read for state the caller cannot reconstruct —
 * server-side cursor continuation state (WS38) and the
 * degraded-cache overwrite guard. Returns null only for a
 * genuine miss or an absent CACHE binding; a failed read
 * throws CacheReadError instead of masquerading as a miss
 * (which callers would read as "expired / empty / restart").
 */
export async function getCachedJsonStrict(env, key) {
  if (!env?.CACHE) {
    return null;
  }
  let raw;
  try {
    raw = await env.CACHE.get(key);
  } catch (error) {
    throw new CacheReadError(`KV read failed for ${key}`, { cause: error });
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new CacheReadError(`KV value for ${key} is corrupt`, {
      corrupt: true,
      cause: error,
    });
  }
}

/**
 * Best-effort KV read for opportunistic caches (page cache,
 * colour cache, details cache): a failure is a cache miss and
 * the caller falls through to the authoritative source
 * (providers / D1 / extraction) — never to an empty result.
 * Authoritative state must use getCachedJsonStrict instead.
 */
export async function getCachedJson(env, key) {
  try {
    return await getCachedJsonStrict(env, key);
  } catch (error) {
    console.warn(`[kvCache] Read error for ${key}`, error);
    return null;
  }
}

/**
 * Store JSON in KV. Returns true only when the value was
 * actually written — callers that depend on the write (the
 * server-side cursor-token fallback) must not mint a token
 * pointing at state that was never stored.
 */
export async function setCachedJson(env, key, value, ttlSeconds = 600) {
  if (!env?.CACHE) {
    return false;
  }

  try {
    await env.CACHE.put(key, JSON.stringify(value), {
      expirationTtl: ttlSeconds,
    });
    return true;
  } catch (error) {
    console.warn(`[kvCache] write error for ${key}`, error);
    return false;
  }
}

/**
 * Strict KV write for state the caller depends on (cursor
 * token state): returns false only when no CACHE binding
 * exists; a failed put throws instead of masquerading as
 * "storage unavailable" terminal state.
 */
export async function setCachedJsonStrict(env, key, value, ttlSeconds = 600) {
  if (!env?.CACHE) {
    return false;
  }
  await env.CACHE.put(key, JSON.stringify(value), {
    expirationTtl: ttlSeconds,
  });
  return true;
}
