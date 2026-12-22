// @ts-check
/**
 * The wallpaper contract shared by every provider adapter, D1 and
 * the app. JSDoc typedefs only — no runtime code — so editors and
 * `tsc --checkJs` can verify shapes without a TypeScript migration.
 *
 * @typedef {Object} PhotographerInfo
 * @property {string|null} id Stable provider identity, or null.
 * @property {string|null} name
 * @property {string|null} profileUrl
 * @property {string|null} avatarUrl Never fabricated.
 * @property {"api"|"search"|"unsupported"} support
 *
 * @typedef {Object} WallpaperSource
 * @property {string} provider
 * @property {string} externalId Provider-native id.
 * @property {string} previewUrl
 * @property {string} originalUrl
 * @property {string} [downloadUrl]
 * @property {string|null} photographer
 * @property {PhotographerInfo} photographerInfo
 * @property {string|null} attributionUrl
 * @property {string|null} sourceUrl
 *
 * @typedef {Object} WallpaperLicense
 * @property {string} type e.g. "CC BY 4.0", "CC0", "Unsplash License".
 * @property {string|null} url
 * @property {boolean} attributionRequired
 * @property {string|null} verifiedAt ISO time when licence verified.
 *
 * @typedef {Object} WallpaperMetadata
 * @property {string} title
 * @property {string[]} categories App category ids only.
 * @property {string[]} tags
 * @property {number|null} width Real dimensions or null, never invented.
 * @property {number|null} height
 * @property {"portrait"|"landscape"|"square"|"unknown"} orientation
 * @property {string|null} dominantColor Hex colour or null.
 *
 * @typedef {Object} Wallpaper
 * @property {string} id `${provider}_${externalId}` style stable id.
 * @property {WallpaperSource} source
 * @property {WallpaperLicense} license
 * @property {WallpaperMetadata} metadata
 * @property {{status: string, qualityScore: number,
 *   contentClassification: string[]}} moderation
 *
 * @typedef {Object} FeedPage
 * @property {Wallpaper[]} items
 * @property {boolean} hasMore Honest: more items were in hand.
 * @property {{provider: string, message: string}[]} errors
 * @property {boolean} partial Page collected items but was
 *   cut short (deadline/backfill/budget/provider warning).
 *   Complete provider failure is NOT partial (see
 *   allProvidersFailed / stopReason provider-failure). The
 *   same derivation applies fresh and cached.
 * @property {string[]} providersAttempted Provider ids attempted.
 * @property {string[]} providersFailed Attempted ids that failed
 *   outright (no bucket contributed; backfill warnings excluded).
 * @property {boolean} allProvidersFailed Every attempted
 *   provider failed — distinct from an honest empty result.
 * @property {number} page Segment served (cursor segment when a
 *   continuation cursor was supplied).
 * @property {string|null} nextCursor Opaque continuation cursor
 *   for the next page; null when exhausted. Pass it back as
 *   ?cursor= to resume exactly (deferred items preserved).
 *   Never longer than limits.maxCursorLength (8192, the
 *   inline limit) from /v1/config: larger state — seen
 *   hashes included, never shed — rides a short server-side
 *   token cursor instead. Oversized client cursors are a 400
 *   CURSOR_TOO_LARGE and expired tokens 400 CURSOR_EXPIRED,
 *   both with error.details {recoverable:true, restart:true,
 *   action:"restart-feed"}; a KV read failure resolving a
 *   token is 503 CURSOR_STORE_UNAVAILABLE with
 *   {restart:false, retryable:true, action:"retry"} (keep
 *   the cursor, retry the same request).
 * @property {"exhausted"|"depth-limit"|"deadline"|"budget"|"cursor-too-large"|"provider-failure"} stopReason
 *   Why probing stopped: exhausted (hasMore false), a
 *   per-request bound (depth-limit / deadline / colour budget)
 *   with hasMore true and a cursor to resume (including empty
 *   budget pages that examined candidates, so append
 *   advances), cursor-too-large when continuation state
 *   exceeded the inline limit and server-side token storage
 *   was unavailable (partial, hasMore false, explicit —
 *   never silent), or provider-failure when every attempted
 *   provider failed outright and nothing was collected
 *   (partial false, hasMore false, nextCursor null — retry
 *   the same request/cursor, do not append/advance).
 */

export {};
