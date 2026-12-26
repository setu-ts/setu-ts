/**
 * How long a response may be served from a cache, and how old a stored one is (RFC 9111 §4.2).
 *
 * @module
 */
import { parseCacheControl } from '../../cache-control.ts';
import { parseHttpDate } from '../../static/conditional.ts';

/** The largest lifetime and age, in seconds (RFC 9111 §1.2.2). */
const MAX_DELTA_SECONDS = 2 ** 31;

/**
 * How many seconds a response stays fresh: `s-maxage`, else `max-age`, else `Expires` minus `Date`,
 * less the `Age` it arrived with. The shorter of that and `ttlSeconds` wins.
 *
 * A repeated directive, a malformed number and an `Expires` that is no HTTP date count as 0, which
 * means: do not store.
 *
 * @param headers - The response headers
 * @param ttlSeconds - The configured lifetime, if any
 * @param now - The wall clock, in milliseconds
 * @returns The lifetime in seconds, or `undefined` when neither the response nor the caller names one
 * @since 0.15.0
 */
export function freshnessSeconds(
  headers: Headers,
  ttlSeconds: number | undefined,
  now: number,
): number | undefined {
  const own = headerLifetime(headers, now);
  if (own === undefined) return ttlSeconds;
  const left = Math.max(0, own - (deltaSeconds(headers.get('age') ?? '0') ?? 0));
  return ttlSeconds === undefined ? left : Math.min(left, ttlSeconds);
}

/**
 * The `Age` of a stored response.
 *
 * @param storedAt - When it was stored, wall clock in milliseconds
 * @param now - The wall clock now
 * @param storedAge - The `Age` it already had when it was stored
 * @returns Whole seconds, never negative
 * @since 0.15.0
 */
export function ageSeconds(storedAt: number, now: number, storedAge = 0): number {
  const here = Math.max(0, Math.floor((now - storedAt) / 1000));
  return Math.min(MAX_DELTA_SECONDS, here + storedAge);
}

/** The lifetime the response itself names. */
function headerLifetime(headers: Headers, now: number): number | undefined {
  const cacheControl = headers.get('cache-control');
  if (cacheControl !== null) {
    const directives = parseCacheControl(cacheControl);
    if (directives === undefined) return 0;
    for (const name of ['s-maxage', 'max-age']) {
      const found = directives.filter((directive) => directive.name === name);
      if (found.length > 1) return 0;
      if (found.length === 1) return deltaSeconds(found[0]!.value ?? '') ?? 0;
    }
  }
  const expires = headers.get('expires');
  if (expires === null) return undefined;
  const until = parseHttpDate(expires);
  if (until === undefined) return 0;
  const from = parseHttpDate(headers.get('date') ?? '') ?? now;
  return Math.min(MAX_DELTA_SECONDS, Math.max(0, Math.floor((until - from) / 1000)));
}

/** Reads `1*DIGIT`, capped; `undefined` for anything else. */
function deltaSeconds(value: string): number | undefined {
  return /^\d+$/.test(value) ? Math.min(MAX_DELTA_SECONDS, Number(value)) : undefined;
}
