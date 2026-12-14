/**
 * Simple fixed-window rate limiter.
 *
 * In-memory per Worker isolate: good enough to blunt abuse from one
 * client, not a global guarantee. When KV bindings exist this can move
 * behind the same interface (check(key) -> {allowed, retryAfterSeconds})
 * with env.CACHE as the store; documented in README.
 */
export function createRateLimiter({ limit = 60, windowMs = 60_000 } = {}) {
  const buckets = new Map();

  return {
    check(key, now = Date.now()) {
      const windowStart = Math.floor(now / windowMs) * windowMs;
      let bucket = buckets.get(key);
      if (!bucket || bucket.windowStart !== windowStart) {
        bucket = { windowStart, count: 0 };
        buckets.set(key, bucket);
        // Opportunistic cleanup so the map cannot grow unbounded.
        if (buckets.size > 1000) {
          for (const [k, v] of buckets) {
            if (v.windowStart !== windowStart) buckets.delete(k);
          }
        }
      }
      bucket.count += 1;
      if (bucket.count > limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((windowStart + windowMs - now) / 1000),
          ),
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

export const RATE_LIMIT = { limit: 60, windowMs: 60_000 };
