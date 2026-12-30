/**
 * Cache-Control header resolution for static file serving.
 *
 * @module
 */

import { callbackAnswers, optionChecks } from '../checks.ts';

const checks = optionChecks('common');

/**
 * Default Cache-Control for every file the `cacheControl` option says nothing
 * about: the browser revalidates each use, and the validators turn each
 * revalidation into a 304. Whatever the file's name, an entry the browser may
 * not trust blindly can always be corrected by redeploying. A build folder's
 * long-lived policy is the caller's to give: pass a string or a callback
 * through `cacheControl`.
 *
 * @since 0.14.0
 */
export const DEFAULT_MUTABLE = 'public, max-age=0, must-revalidate';

/**
 * Options for cache control resolution.
 *
 * @since 0.14.0
 */
export type CacheControlOptions = {
  /**
   * Custom cache control configuration. When a callback, it receives the FULL
   * leading-slash request path INCLUDING the `urlPrefix`
   * (e.g. `/assets/app-A9acsx54.js` for `urlPrefix: '/assets'`) — a cache
   * policy is about the URL the client caches under, so the served path is the
   * input, never the prefix-stripped server path and never the absolute
   * filesystem path. A directory request delivers its resolved index path
   * (`/index.html` under a root mount), so for a `root` that is a directory —
   * what `root` documents — the callback never receives the literal `'/'`.
   * (Point `root` at a FILE instead and a request for the mount root does
   * deliver `'/'`; that configuration is outside the option's contract and is
   * noted so the guarantee reads as scoped rather than absolute.) It is never
   * the `.br`/`.gz` sidecar path either, so a per-path policy follows the URL
   * the client caches under whichever encoding is negotiated.
   */
  cacheControl?: string | ((requestPath: string) => string) | undefined;
};

/**
 * Resolves the Cache-Control header value for a given path.
 *
 * The `cacheControl` option decides: a string is used verbatim for every
 * response, a callback is asked per path. Without one, every file gets
 * {@linkcode DEFAULT_MUTABLE} — the browser revalidates instead of trusting a
 * cached copy, whichever name the file carries.
 *
 * @param requestPath - The full leading-slash request path, including
 *   `urlPrefix`, beginning with '/' — see {@linkcode CacheControlOptions}
 * @param options - Cache control options
 * @returns The Cache-Control header value
 * @since 0.14.0
 */
export function resolveCacheControl(requestPath: string, options: CacheControlOptions): string {
  const { cacheControl } = options;

  if (typeof cacheControl === 'string') {
    return cacheControl;
  }

  const callback = checks.func('cacheControl', cacheControl);
  if (callback !== undefined) {
    const answers = callbackAnswers('common', 'cacheControl');
    const answer: unknown = answers.sync(callback(requestPath));
    return typeof answer === 'string' ? answer : answers.text(answer);
  }

  return DEFAULT_MUTABLE;
}
