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

export async function setCachedJson(env, key, value, ttlSeconds = 600) {
  if (!env?.CACHE) {
    return;
  }

  try {
    await env.CACHE.put(key, JSON.stringify(value), {
      expirationTtl: ttlSeconds,
    });
  } catch (error) {
    console.warn(`[kvCache] write error for ${key}`, error);
  }
}
