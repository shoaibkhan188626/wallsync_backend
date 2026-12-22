// Continuation cursor (WS20): opaque, URL-safe state that lets
// the next feed page resume exactly where the previous page
// stopped instead of re-fetching from provider page 1 and
// re-simulating an offset window (which skipped/duplicated
// items whenever the fetched window depth differed between
// requests, and lost museum-cap / tone-filter deferred items).
//
// Per provider the cursor carries:
//   r  resumePage — earliest fetched provider page that still
//      holds unconsumed (deferred/pending) items; the next
//      request refetches from here to recover them by id.
//   p  nextPage — first provider page never fetched yet.
//   e  exhausted — upstream proved empty (two consecutive
//      no-new-item pages); never probed again for this feed.
//   q  deferred queue in provider order:
//      [id, status, color, page] where status is "a" accepted
//      (unfiltered), "m" tone/colour matched, or "u" colour
//      unexamined (extraction budget/deadline deferred it).
//      Matched entries carry their known colour so recovering
//      them never spends remote extraction budget again.
//   s  consumed offsets: [id, page] for items already shown or
//      permanently rejected on pages >= r, so refetching the
//      resume pages cannot repeat them. Entries older than r
//      are dropped when the cursor is minted, so this stays
//      bounded by the deferred queue's page span.
//   o  consumedOffset — total items consumed/rejected from
//      this provider's stream so far (diagnostic/offset proof).
//
// Top level: v (version), fp (request fingerprint — a cursor
// minted for another query/tone/pageSize/provider is invalid,
// not silently applied), seg (next segment/page number), ask
// (provider page size, kept stable so provider page offsets do
// not shift between requests), seen (hashes of shown item
// id/url keys for cross-provider dedupe, capped), providers.
//
// The checksum detects corruption/truncation; it is not a
// signature — a forged cursor can only skip/repeat items in the
// forger's own feed, and every field is validated and capped.

export const CURSOR_VERSION = 1;
// Single source of truth for the inline/wire limit (WS33):
// validation and /v1/config import this value, and minting
// never emits a cursor longer than it. Continuation state
// that would encode past 8KB inline is stored whole
// server-side (KV) behind a short opaque token cursor —
// seen hashes are never shed to squeeze state inline (WS34).
// Clients must treat any nextCursor up to this length as
// opaque and pass it back unchanged.
export const MAX_CURSOR_LENGTH = 8192;
export const INLINE_CURSOR_MAX_LENGTH = MAX_CURSOR_LENGTH;
// How long a server-side continuation state (token cursor)
// stays resolvable. Longer than any feed cache TTL, so a
// cached first page's cursor outlives the cache entry.
export const CURSOR_STATE_TTL_SECONDS = 3600;
const MAX_PROVIDERS = 16;
const MAX_QUEUE_PER_PROVIDER = 1000;
const MAX_SKIP_PER_PROVIDER = 2000;
// Seen hashes ride the KV token state whole when inline
// would overflow, so this cap only bounds abuse/corruption,
// not normal feed depth (2 hashes per shown item).
const MAX_SEEN_HASHES = 100000;
const MAX_ID_LENGTH = 256;

export class InvalidCursorError extends Error {
  constructor(message = "Invalid cursor", code = "INVALID_CURSOR") {
    super(message);
    this.name = "InvalidCursorError";
    this.code = code;
    // Explicit recoverable restart signal (WS35): the client
    // must discard this cursor and restart the feed from
    // page 1 — never silently continue or append with it.
    this.recoverable = true;
    this.restart = true;
    this.retryable = false;
    this.action = "restart-feed";
  }
}

/**
 * The server-side cursor store (KV) could not be read
 * (WS38). Distinct from expiry: the cursor may still be
 * valid, so the client must keep it and retry the same
 * request — restarting would silently lose its place.
 * Routes surface this as 503, never as an empty page.
 */
export class CursorStoreUnavailableError extends Error {
  constructor(message = "cursor store temporarily unavailable; retry the same request") {
    super(message);
    this.name = "CursorStoreUnavailableError";
    this.code = "CURSOR_STORE_UNAVAILABLE";
    this.status = 503;
    this.recoverable = true;
    this.restart = false;
    this.retryable = true;
    this.action = "retry";
  }
}

/**
 * Oversized cursors get a distinct code (CURSOR_TOO_LARGE) so
 * clients can tell "your cursor exceeded the advertised
 * maxCursorLength — restart the feed" apart from a malformed
 * or foreign cursor (INVALID_CURSOR) and from an expired
 * server-side token cursor (CURSOR_EXPIRED).
 */
export class OversizedCursorError extends InvalidCursorError {
  constructor(
    message = `cursor exceeds the maximum length of ${MAX_CURSOR_LENGTH} characters`,
  ) {
    super(message, "CURSOR_TOO_LARGE");
    this.name = "OversizedCursorError";
  }
}

/** FNV-1a 32-bit, base36 — compact stable hash for fingerprints/keys. */
export function hashString(text) {
  let hash = 0x811c9dc5;
  const value = String(text);
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Fingerprint of the request shape a cursor belongs to. Page is
 * deliberately excluded (the cursor carries the segment), and
 * the query is case/whitespace-normalized like the search cache
 * key, since relevance matching is case-insensitive.
 */
export function cursorFingerprint({
  mode = "popular",
  provider = "all",
  query = "",
  category = null,
  categoryFromQuery = false,
  tone = "all",
  color = null,
  pageSize = 20,
  seed = null,
  photographerId = null,
} = {}) {
  return hashString(
    JSON.stringify([
      mode,
      provider,
      String(query || "").trim().toLowerCase(),
      category || null,
      Boolean(categoryFromQuery),
      tone || "all",
      color || null,
      pageSize,
      seed || null,
      photographerId || null,
    ]),
  );
}

function base64UrlEncode(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** Encode a validated continuation state as an opaque cursor. */
export function encodeCursor(state) {
  const payload = JSON.stringify({ v: CURSOR_VERSION, ...state });
  return `v${CURSOR_VERSION}.${base64UrlEncode(payload)}.${hashString(payload)}`;
}

/**
 * Server-side token cursor: when the full continuation state
 * would exceed the 8KB inline limit, the whole state is
 * stored server-side (KV) under an unguessable token and the
 * client carries only this short reference. Same v1 shape, so
 * existing client validation (pattern + length) accepts it.
 * The fingerprint rides inside the checksummed payload, so a
 * token minted for another feed is rejected before any lookup.
 */
export function encodeTokenCursor({ token, fingerprint, seg }) {
  return encodeCursor({ t: token, fp: fingerprint, seg });
}

/**
 * Parse a cursor's payload without validating continuation
 * state. Returns the raw payload object. Throws
 * OversizedCursorError / InvalidCursorError.
 */
function parseCursorPayload(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new InvalidCursorError("cursor is missing");
  }
  if (raw.length > MAX_CURSOR_LENGTH) {
    throw new OversizedCursorError();
  }
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== `v${CURSOR_VERSION}`) {
    throw new InvalidCursorError("cursor format is not recognized");
  }
  let payload;
  try {
    payload = base64UrlDecode(parts[1]);
  } catch {
    throw new InvalidCursorError("cursor is not decodable");
  }
  if (hashString(payload) !== parts[2]) {
    throw new InvalidCursorError("cursor checksum mismatch");
  }
  let state;
  try {
    state = JSON.parse(payload);
  } catch {
    throw new InvalidCursorError("cursor payload is not valid");
  }
  if (!state || typeof state !== "object" || state.v !== CURSOR_VERSION) {
    throw new InvalidCursorError("cursor version is not supported");
  }
  return state;
}

/**
 * If `raw` is a server-side token cursor, return
 * { token, fp, seg }; otherwise null (a self-contained state
 * cursor). Malformed/oversized input throws, exactly like
 * decodeCursor.
 */
export function parseTokenCursor(raw) {
  const state = parseCursorPayload(raw);
  if (typeof state.t !== "string" || state.t.length === 0) return null;
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(state.t)) {
    throw new InvalidCursorError("cursor token is invalid");
  }
  if (typeof state.fp !== "string" || !Number.isInteger(state.seg)) {
    throw new InvalidCursorError("cursor token is invalid");
  }
  return { token: state.t, fp: state.fp, seg: state.seg };
}

const isInt = (value, min, max) =>
  Number.isInteger(value) && value >= min && value <= max;
const isId = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;

/**
 * Validate a continuation state object (from a self-contained
 * cursor payload or from server-side token storage) against
 * the same caps/fingerprint rules either way.
 */
export function validateCursorState(state, { fingerprint = null } = {}) {
  if (!state || typeof state !== "object" || state.v !== CURSOR_VERSION) {
    throw new InvalidCursorError("cursor version is not supported");
  }
  if (typeof state.fp !== "string" || (fingerprint && state.fp !== fingerprint)) {
    throw new InvalidCursorError(
      "cursor does not belong to this feed request",
    );
  }
  if (!isInt(state.seg, 1, 100000) || !isInt(state.ask, 1, 200)) {
    throw new InvalidCursorError("cursor segment/ask is invalid");
  }
  if (
    !Array.isArray(state.seen) ||
    state.seen.length > MAX_SEEN_HASHES ||
    !state.seen.every((h) => typeof h === "string" && h.length <= 16)
  ) {
    throw new InvalidCursorError("cursor seen set is invalid");
  }
  if (
    !Array.isArray(state.providers) ||
    state.providers.length === 0 ||
    state.providers.length > MAX_PROVIDERS
  ) {
    throw new InvalidCursorError("cursor providers are invalid");
  }
  for (const provider of state.providers) {
    if (
      !provider ||
      typeof provider !== "object" ||
      !isId(provider.n) ||
      !isInt(provider.r, 1, 1000000) ||
      !isInt(provider.p, 1, 1000000) ||
      provider.p < provider.r ||
      !(provider.e === 0 || provider.e === 1) ||
      !isInt(provider.z, 0, 2) ||
      !isInt(provider.o, 0, 100000000) ||
      !Array.isArray(provider.q) ||
      provider.q.length > MAX_QUEUE_PER_PROVIDER ||
      !Array.isArray(provider.s) ||
      provider.s.length > MAX_SKIP_PER_PROVIDER
    ) {
      throw new InvalidCursorError("cursor provider state is invalid");
    }
    for (const entry of provider.q) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 4 ||
        !isId(entry[0]) ||
        !["a", "m", "u"].includes(entry[1]) ||
        !(entry[2] === null || /^#[0-9a-f]{6}$/.test(entry[2])) ||
        !isInt(entry[3], 1, 1000000)
      ) {
        throw new InvalidCursorError("cursor deferred queue is invalid");
      }
    }
    for (const entry of provider.s) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        !isId(entry[0]) ||
        !isInt(entry[1], 1, 1000000)
      ) {
        throw new InvalidCursorError("cursor consumed offsets are invalid");
      }
    }
  }
  return state;
}

/**
 * Decode and validate a self-contained cursor. Throws
 * OversizedCursorError (CURSOR_TOO_LARGE) past the wire limit
 * and InvalidCursorError on any other malformation, checksum
 * mismatch, or fingerprint mismatch (when `fingerprint` is
 * given) — callers turn that into a 400, never a silently
 * restarted feed. Token cursors carry no state and must be
 * resolved server-side first (parseTokenCursor).
 */
export function decodeCursor(raw, { fingerprint = null } = {}) {
  const state = parseCursorPayload(raw);
  if (typeof state.t === "string") {
    throw new InvalidCursorError(
      "cursor is a server-side token and must be resolved before decoding",
      "CURSOR_EXPIRED",
    );
  }
  return validateCursorState(state, { fingerprint });
}
