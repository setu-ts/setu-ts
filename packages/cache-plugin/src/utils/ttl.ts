/**
 * The one reading of a cache TTL, shared by every store in this package and by
 * `CacheService`, so the stores cannot disagree on an edge case.
 *
 * @module
 */

/**
 * The longest TTL, in seconds: 8.64e15 ms, the range of a JavaScript date. Added to today's clock it
 * is still a safe integer, which the end of a stale window needs, and it is far below the 64-bit
 * limit of Redis `PX`. So the memory store and Redis accept the same values.
 */
const MAX_TTL_SECONDS = 8_640_000_000_000;

/** What a `ttlSeconds` argument asks a store to do. */
export type CacheTtl =
  /** No TTL: keep the entry until it is evicted or deleted. */
  | { readonly kind: 'none' }
  /** Zero or negative: the entry is already expired, so it is not kept. */
  | { readonly kind: 'expired' }
  /** Positive: expire after this many milliseconds (fractions kept). */
  | { readonly kind: 'expires'; readonly ms: number };

/**
 * Classify a TTL in seconds.
 *
 * @param ttlSeconds - The TTL a caller passed, or `undefined` for none
 * @returns `none`, `expired` (≤ 0), or `expires` with the lifetime in ms
 * @throws {RangeError} When the TTL is not a finite number, or above 8,640,000,000,000 seconds
 */
export function classifyTtl(ttlSeconds: number | undefined): CacheTtl {
  if (ttlSeconds === undefined) {
    return { kind: 'none' };
  }
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds)) {
    throw new RangeError(
      `cache TTL must be a finite number of seconds or omitted, got ${String(ttlSeconds)}`,
    );
  }
  if (ttlSeconds > MAX_TTL_SECONDS) {
    throw new RangeError(`cache TTL must be at most ${MAX_TTL_SECONDS} seconds, got ${ttlSeconds}`);
  }
  return ttlSeconds <= 0 ? { kind: 'expired' } : { kind: 'expires', ms: ttlSeconds * 1000 };
}
