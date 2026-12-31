// Cloudflare-cached preview proxy (2026-12-31): grid previews are
// served from our own Worker host with cf cacheEverything, so repeat
// loads are edge hits instead of slow provider CDNs. Deliberately NOT
// an open proxy: only https URLs on the exact provider image hosts
// below are fetched, no credentials/port, image content-type only,
// redirects are not followed to other hosts.
export const PREVIEW_PROXY_HOSTS = new Set([
  "images.unsplash.com",
  "thumb.wikimedia.org",
  "upload.wikimedia.org",
  "images-assets.nasa.gov",
  "th.wallhaven.cc",
  "raw.githubusercontent.com",
  "live.staticflickr.com",
  "api.openverse.org",
  "static.inaturalist.org",
  "inaturalist-open-data.s3.amazonaws.com",
  "nexwall.kodnextech.com",
  "img.kodnextech.com",
  "cdn.pixabay.com",
  "ids.si.edu",
  "mfiles.alphacoders.com",
  "wallpapers.com",
]);

// Path restrictions for hosts that also serve non-image routes:
// the proxy must never become a general fetcher for them.
const PREVIEW_PROXY_PATHS = {
  "wallpapers.com": /^\/images\/thumbnail\//,
  "mfiles.alphacoders.com": /^\/\d+\/thumb-/,
};

export function isAllowedPreviewUrl(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      PREVIEW_PROXY_HOSTS.has(url.hostname) &&
      (!PREVIEW_PROXY_PATHS[url.hostname] ||
        PREVIEW_PROXY_PATHS[url.hostname].test(url.pathname)) &&
      !url.username &&
      !url.password &&
      !url.port
    );
  } catch {
    return false;
  }
}

export function previewProxyUrl(value, origin) {
  if (!origin || !isAllowedPreviewUrl(value)) return value;
  return `${origin}/img/preview?u=${encodeURIComponent(value)}`;
}

// Clone-on-rewrite so cached/isolate items are never mutated.
export function withProxiedPreview(item, origin) {
  const previewUrl = item?.source?.previewUrl;
  const proxied = previewProxyUrl(previewUrl, origin);
  if (!item || proxied === previewUrl) return item;
  return { ...item, source: { ...item.source, previewUrl: proxied } };
}

export function withProxiedPreviews(items, origin) {
  if (!Array.isArray(items)) return items;
  return items.map((item) => withProxiedPreview(item, origin));
}
