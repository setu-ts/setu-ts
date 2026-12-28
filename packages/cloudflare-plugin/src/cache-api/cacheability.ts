/**
 * The Cache API's refusal rules, evaluated before a write is attempted.
 *
 * `caches.default.put` **throws** for a non-GET request, a 206 response, a
 * `Vary: *` response, and a response carrying `Set-Cookie`. The platform's
 * `Cache-Control: private=Set-Cookie` escape hatch is not used: any `private`
 * marks a response as one visitor's, and it is refused (`'private'`), the
 * same rule `cache-plugin`'s `cacheMiddleware` applies. Discovering
 * those by letting `put` reject inside a `waitUntil`-ed background task turns
 * an ordinary uncacheable response into a logged failure on every request;
 * checking first turns it into a documented skip.
 *
 * @module
 */

import { assessStorable, judgeResponse, varyNames } from '@setu-ts/common/response-cache';

/**
 * Why the edge cache would refuse a response.
 *
 * @since 0.2.0
 */
export type CacheRefusal =
  /** The request method is not GET; the Cache API caches GET only. */
  | 'method'
  /** The status is outside the configured cacheable set. */
  | 'status'
  /** The status is 206; the platform refuses partial content unconditionally. */
  | 'partial-content'
  /** The response carries `Vary: *`, which the platform refuses. */
  | 'vary-star'
  /** The response carries `Set-Cookie`. */
  | 'set-cookie'
  /**
   * `Cache-Control` holds `private` (qualified or not) or `no-store`, or cannot
   * be read (an unclosed quote): the response belongs to one visitor. Added
   * in 0.14.0.
   */
  | 'private'
  /** `Cache-Control` says `no-cache`. Added in 0.15.0. */
  | 'no-cache'
  /**
   * `Vary` names a request header the key does not hold, other than `Cookie`, `Authorization`,
   * `X-API-Key` and `allowedVary`. Added in 0.15.0.
   */
  | 'vary';

/** What {@linkcode assessCacheability} needs to decide. */
export interface CacheabilityInput {
  /** The request method. */
  readonly method: string;
  /** The response status. */
  readonly status: number;
  /** The response headers. */
  readonly headers: Headers;
  /** Statuses the caller considers cacheable. */
  readonly cacheableStatuses: readonly number[];
  /**
   * Whether the key tells locales apart, so that `Vary: Accept-Language` is no refusal. Default
   * `false`.
   * @since 0.15.0
   */
  readonly localeInKey?: boolean;
  /**
   * Further request headers that `Vary` may name. For a header that makes a request credentialed,
   * and for one whose whole value the key holds.
   * @since 0.15.0
   */
  readonly allowedVary?: readonly string[];
}

/** HTTP 206 — refused by the platform whatever the caller configured. */
const PARTIAL_CONTENT = 206;

/**
 * `Vary` names that keep no two requests apart here: a response that varies on a credential is
 * stored and served only for requests that carry none.
 */
const CREDENTIAL_NAMES: readonly string[] = ['cookie', 'authorization', 'x-api-key'];

/** The refusals decided by the rules both response caches share. */
const SHARED_REFUSALS = ['status', 'vary-star', 'set-cookie', 'private', 'no-cache'] as const;

/**
 * Lists every reason the edge cache would refuse this response.
 *
 * Exported because it is the one honest way to ask "would the edge cache
 * this?" without attempting a write and catching the rejection.
 *
 * The 206 and `Vary: *` checks are **unconditional**, evaluated independently
 * of `cacheableStatuses`: an operator can legitimately configure
 * `[200, 206]`, at which point the status check passes and only the explicit
 * 206 rule stops the platform from throwing.
 *
 * @param input - The request method, response status, headers, and the
 * caller's cacheable-status set
 * @returns Every refusal that applies; empty when the response is cacheable
 * @example
 * ```typescript
 * const refusals = assessCacheability({
 *   method: 'GET',
 *   status: 200,
 *   headers: new Headers({ 'set-cookie': 'a=1' }),
 *   cacheableStatuses: [200],
 * });
 * // → ['set-cookie']
 * ```
 * @since 0.2.0
 */
export function assessCacheability(input: CacheabilityInput): readonly CacheRefusal[] {
  const { method, status, headers, cacheableStatuses, localeInKey = false } = input;
  const { allowedVary = [] } = input;
  const nobody = { tenant: undefined, locale: undefined };
  const reasons = new Set<string>(
    assessStorable({
      streaming: false,
      status,
      cacheableStatuses,
      headers,
      judgement: judgeResponse(headers),
      perVisitor: false,
      authenticationFailed: false,
      freshSeconds: undefined,
      credential: 'none',
      before: nobody,
      after: nobody,
    }),
  );
  const refusals: CacheRefusal[] = [];
  if (method.toUpperCase() !== 'GET') refusals.push('method');
  if (status === PARTIAL_CONTENT) refusals.push('partial-content');
  refusals.push(...SHARED_REFUSALS.filter((reason) => reasons.has(reason)));
  if (variesBeyondTheKey(headers, localeInKey, allowedVary)) refusals.push('vary');
  return refusals;
}

/** Whether `Vary` names a request header that could change the response behind one key. */
function variesBeyondTheKey(
  headers: Headers,
  localeInKey: boolean,
  allowed: readonly string[],
): boolean {
  const names = varyNames(headers.get('vary'), localeInKey);
  if (names === '*') return false;
  // An uncompressed body suits every client.
  const held = [...CREDENTIAL_NAMES, ...allowed.map((name) => name.toLowerCase())];
  if (!headers.has('content-encoding')) held.push('accept-encoding');
  return names.some((name) => !held.includes(name));
}
