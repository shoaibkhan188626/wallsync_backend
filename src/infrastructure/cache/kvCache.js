export async function getCachedJson(env, key) {
  if (!env?.CACHE) {
    return null;
  }

  try {
    const raw = await env.CACHE.get(key);
    return raw ? JSON.parse(raw) : null;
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
