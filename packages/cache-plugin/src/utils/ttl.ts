/**
 * The one reading of a cache TTL, shared by every store in this package and by
 * `CacheService`, so the stores cannot disagree on an edge case (V13-294).
 *
 * @module
 */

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
 * @throws {RangeError} When the TTL is `NaN`, infinite or not a number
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
  return ttlSeconds <= 0 ? { kind: 'expired' } : { kind: 'expires', ms: ttlSeconds * 1000 };
}
