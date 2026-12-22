// Provider registry: adapter lookup plus re-exports of the split
// aggregation modules (seed / interleave / colorFilter / aggregate),
// so existing imports keep working.
export { getProviderAdapter, getActiveAdapters } from "./adapters.js";
export {
  MAX_SEED_PAGE_OFFSET,
  hashSeed,
  seedPageOffset,
  seededShuffle,
} from "./seed.js";
export { interleaveBuckets, interleaveAndPaginate } from "./interleave.js";
export {
  FILTER_OVERFETCH_MULTIPLIER,
  MAX_PER_PROVIDER_FILTERED,
  MAX_COLOR_EXTRACTIONS,
  COLOR_EXTRACTION_CONCURRENCY,
  classifyCandidates,
  filterPoolByToneColor,
} from "./colorFilter.js";
export {
  CURSOR_STATE_TTL_SECONDS,
  CURSOR_VERSION,
  INLINE_CURSOR_MAX_LENGTH,
  MAX_CURSOR_LENGTH,
  CursorStoreUnavailableError,
  InvalidCursorError,
  OversizedCursorError,
  cursorFingerprint,
  decodeCursor,
  encodeCursor,
  encodeTokenCursor,
  parseTokenCursor,
  validateCursorState,
} from "./cursor.js";
export {
  AGGREGATION_DEADLINE_MS,
  EXTRACTION_RESERVE_MS,
  FILTERED_STRAGGLER_CUTOFF_MS,
  GATE_OVERFETCH_MULTIPLIER,
  MAX_PROVIDER_PAGES_PER_REQUEST,
  MAX_SINGLE_PROVIDER_PAGES_PER_REQUEST,
  MAX_DEEPEN_ROUNDS,
  MAX_TOTAL_PROVIDER_PAGES,
  MAX_PROVIDER_PAGES_PER_SEGMENT,
  STOP_REASONS,
  fetchProviderBucket,
  fetchProviderBucketDetailed,
  paginateBuckets,
  museumAllowance,
  providerContract,
  logProviderError,
  aggregateFromProviders,
  getPhotographerWallpapers,
} from "./aggregate.js";
