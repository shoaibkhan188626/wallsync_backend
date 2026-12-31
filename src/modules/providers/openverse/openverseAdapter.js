import { normalizeLicense } from "../../licensing/licenseMapper.js";
import { extractCategories } from "../../moderation/qualityFilter.js";
import {
  createProvider,
  buildWallpaper,
  cleanIdentity,
  photographerInfo,
} from "../createProvider.js";
import {
  ART_CATEGORIES,
  ILLUSTRATION_CATEGORIES,
} from "../../../shared/constants.js";

const OPENVERSE_API = "https://api.openverse.org/v1/images/";
const OPENVERSE_TOKEN_URL = "https://api.openverse.org/v1/auth_tokens/token/";

// Openverse anonymous limits are tiny (20/min, 200/day per IP —
// and every Cloudflare Worker shares egress IPs, so anonymous
// Openverse 429s in production). With OPENVERSE_CLIENT_ID +
// OPENVERSE_CLIENT_SECRET set (free registration, see README) the
// adapter exchanges them for a Bearer token (client_credentials,
// ~10h lifetime) and caches it isolate-locally until shortly
// before expiry. Unset = anonymous, exactly as before. A token
// exchange failure falls back to anonymous rather than failing
// the whole provider: a degraded Openverse page beats none, and
// the warning names no credential material.
let openverseTokenCache = { clientId: null, token: null, expiresAt: 0 };

export function clearOpenverseTokenCache() {
  openverseTokenCache = { clientId: null, token: null, expiresAt: 0 };
}

export async function openverseAuthHeaders(
  env,
  { fetchImpl = fetch, now = Date.now() } = {},
) {
  const clientId = String(env?.OPENVERSE_CLIENT_ID || "").trim();
  const clientSecret = String(env?.OPENVERSE_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return {};
  if (
    openverseTokenCache.clientId === clientId &&
    openverseTokenCache.token &&
    openverseTokenCache.expiresAt > now + 60_000
  ) {
    return { Authorization: `Bearer ${openverseTokenCache.token}` };
  }
  // KV-persisted token: the token endpoint itself 429s from shared
  // Worker egress IPs (live 2026-12-31: exchange HTTP 429, then
  // anonymous search 429), so an isolate-local cache that must
  // re-exchange on every cold isolate never gets a token. A token
  // lives ~12h; caching it in KV makes exchange rare and lets a
  // token seeded once serve every isolate until expiry.
  try {
    const cached = await env?.CACHE?.get("openverse:token:v1", "json");
    if (cached?.token && Number(cached.expiresAt) > now + 60_000) {
      openverseTokenCache = {
        clientId,
        token: cached.token,
        expiresAt: Number(cached.expiresAt),
      };
      return { Authorization: `Bearer ${cached.token}` };
    }
  } catch { /* KV miss/error: fall through to exchange */ }
  try {
    const response = await fetchImpl(OPENVERSE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "client_credentials",
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const json = await response.json();
    if (!json?.access_token) throw new Error("no access_token");
    const ttlMs = Math.max(Number(json.expires_in) || 3600, 60) * 1000;
    openverseTokenCache = {
      clientId,
      token: json.access_token,
      expiresAt: now + ttlMs,
    };
    try {
      await env?.CACHE?.put(
        "openverse:token:v1",
        JSON.stringify({ token: json.access_token, expiresAt: now + ttlMs }),
        { expirationTtl: Math.max(Math.floor(ttlMs / 1000) - 120, 60) },
      );
    } catch { /* isolate cache still holds it */ }
    return { Authorization: `Bearer ${json.access_token}` };
  } catch (error) {
    console.warn(
      `[wallsync-api] openverse token exchange failed (${error?.message || "error"}); falling back to anonymous`,
    );
    return {};
  }
}


// Openverse's own thumbnail proxy (api.openverse.org/v1/images/<id>/thumb/)
// returns HTTP 424 for some Wikimedia-sourced items, which left those cards
// blank in the app even though the original file loads fine. For originals
// hosted on upload.wikimedia.org, derive Wikimedia's scaled thumbnail
// instead. 500px (preview, ~140KB vs ~460KB at 960px; 640px is
// not a served bucket and returns 400, verified live 2026-12-31)
// and 1920px (applied original) are standard Wikimedia thumb
// widths. Filename encoding is
// preserved exactly as it appears in the original URL.
export function wikimediaThumbUrl(url, width = 330) {
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "upload.wikimedia.org") return null;
  const match = parsed.pathname.match(
    /^\/wikipedia\/([^/]+)\/([0-9a-f])\/([0-9a-f]{2})\/([^/]+)$/i,
  );
  if (!match) return null;
  const [, project, a, ab, filename] = match;
  // Only plain raster files follow the 960px-<filename> thumb pattern;
  // SVG/TIFF originals get a converted suffix, so leave those to the
  // Openverse thumbnail.
  if (!/\.(jpe?g|png|gif|webp)$/i.test(filename)) return null;
  return `https://upload.wikimedia.org/wikipedia/${project}/thumb/${a}/${ab}/${filename}/${width}px-${filename}`;
}

// Quality audit 2026-12-15, live sample: two non-Wikimedia hosts
// serve a capped file no matter what the Openverse metadata
// claims. Rawpixel originals are editor_1024 (actual 795x1024 vs
// claimed 1980x2550; editor_1600/2048 are 404) and StockSnap
// originals are 960w (actual 960x1440 vs claimed 3291x4936;
// 1920w/2560w are 404). Their Openverse thumbnail is only 600px
// wide, so previewing the capped original itself is sharper
// (795-960px) for roughly 2-3x the thumbnail bytes (~160-310KB
// vs ~55-110KB in the sample). Other hosts keep the thumbnail:
// their originals can be genuinely multi-MB and would blow up
// the feed. Metadata dimensions are left as reported; see the
// PR notes on the gate trusting them.
const CAPPED_PREVIEW_HOSTS = new Set([
  "images.rawpixel.com",
  "cdn.stocksnap.io",
]);

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function mapOpenverseItem(item, categoryHint = null, categoryFromQuery = false) {
  const previewUrl =
    wikimediaThumbUrl(item?.url) ||
    (CAPPED_PREVIEW_HOSTS.has(hostOf(item?.url)) ? item?.url : null) ||
    item?.thumbnail ||
    item?.url;
  // Wikimedia-sourced originals were the native file (up to
  // 26.9MB in the live sample). Cap the applied rendition at the
  // 1920px thumb bucket when the source is wider, JPEG only —
  // same reasoning as the Wikimedia adapter.
  const cappedOriginal =
    Number(item?.width) > 1920 && /\.jpe?g($|\?)/i.test(item?.url || "")
      ? wikimediaThumbUrl(item?.url, 1920)
      : null;
  const originalUrl = cappedOriginal || item?.url || previewUrl;
  if (!item?.id || !previewUrl) return null;
  const tags = Array.isArray(item.tags)
    ? item.tags.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean)
    : [];
  return buildWallpaper({
    id: `openverse_${item.id}`,
    source: {
      provider: "openverse",
      externalId: String(item.id),
      previewUrl,
      originalUrl,
      photographer: item.creator || "Openverse Contributor",
      // Identity is the creator string: it is what the API's
      // creator= filter matches (verified live 2026-12-15 —
      // creator=<exact name> returns only that creator, a
      // nonsense creator returns 0). The creator_url slug is NOT
      // queryable (creator=<slug> and q=<slug> both returned 0),
      // so it is carried as profileUrl, not as the id. No avatar
      // in the payload. A creator_url with no creator is a
      // profile we can link but not fetch works for.
      photographerInfo: (() => {
        const creator = cleanIdentity(item.creator);
        const profileUrl = cleanIdentity(item.creator_url);
        return creator
          ? photographerInfo({
              id: creator,
              name: creator,
              profileUrl,
              support: "api",
            })
          : photographerInfo({ profileUrl });
      })(),
      attributionUrl: item.foreign_landing_url || item.creator_url || "https://openverse.org/",
      downloadUrl: originalUrl,
    },
    license: normalizeLicense({
      provider: "openverse",
      rawLicense: item.license,
      rawVersion: item.license_version,
      rawLicenseUrl: item.license_url,
    }),
    metadata: {
      title: item.title || "Openverse Image",
      categories: extractCategories(tags, categoryHint, { explicitFromQuery: categoryFromQuery }),
      width: Number(item.width) || null,
      height: Number(item.height) || null,
      dominantColor: null, // no provider colour; extracted lazily when filtering
      tags,
    },
  });
}

export const openverseAdapter = createProvider({
  name: "openverse",
  popularQuery: "landscape architecture art",
  headers: (env) => openverseAuthHeaders(env),
  buildSearchUrl({ query, category, page, pageSize }) {
    return openverseUrl({ query: query || "wallpaper", category, page, pageSize });
  },
  extractItems: (json) => json?.results || [],
  mapItem: mapOpenverseItem,
  photographer: {
    support: "api",
    buildUrl({ id, page, pageSize }) {
      // creator= filter WITHOUT q: with q present the API ignores
      // creator (verified live 2026-12-15). Same licence/aspect/
      // size filters as search; results are still post-filtered
      // to the exact creator by the factory default match.
      return openverseUrl({ creator: id, page, pageSize });
    },
  },
});

// Gaming/anime art on Openverse is illustration/digitized
// artwork, not photograph — the historical categories=photograph
// filter starved those feeds to near-zero. Illustration-led
// categories (and matching free-text searches, so searching
// "anime" behaves like the Anime feed) search the art classes;
// abstract keeps photograph as well (texture/gradient photos
// are a real part of that feed). Licence filters are identical
// in every mode: only by/by-sa/cc0/pdm, commercial+modification.
const ART_QUERY_PATTERN = /\b(anime|manga|gaming|video game|abstract art)\b/i;

export function openverseCategories({ category = null, query = null } = {}) {
  if (ILLUSTRATION_CATEGORIES.has(category)) {
    return "illustration,digitized_artwork";
  }
  if (ART_CATEGORIES.has(category)) {
    return "photograph,illustration,digitized_artwork";
  }
  if (query && ART_QUERY_PATTERN.test(query)) {
    return "illustration,digitized_artwork,photograph";
  }
  return "photograph";
}

export function openverseUrl({ query = null, creator = null, category = null, page, pageSize }) {
  const url = new URL(OPENVERSE_API);
  if (query) url.searchParams.set("q", query);
  if (creator) url.searchParams.set("creator", creator);
  url.searchParams.set("page", String(page));
  url.searchParams.set("page_size", String(Math.min(Math.max(pageSize, 1), 20)));
  url.searchParams.set("license_type", "commercial,modification");
  url.searchParams.set("license", "by,by-sa,cc0,pdm");
  url.searchParams.set("categories", openverseCategories({ category, query }));
  url.searchParams.set("aspect_ratio", "tall");
  url.searchParams.set("size", "large");
  // Explicit, not upstream default: never surface sensitive results.
  url.searchParams.set("include_sensitive_results", "false");
  return url.toString();
}
