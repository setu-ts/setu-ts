/**
 * What a plugin needs to send a browser to one of the application's own pages:
 * whether the request is a page load, and whether the configured page is safe.
 *
 * @module
 */
import { acceptsMediaType } from './media-type-negotiation.ts';

/** A base for parsing a path as a URL. */
const URL_BASE = 'http://localhost';

/** Matches the longest `returnTo` a sign-in accepts. */
const MAX_PAGE_PATH_LENGTH = 256;

/**
 * Whether a browser sent this request to load a page, by its headers alone. The
 * caller decides which methods count.
 *
 * An `X-Requested-With: XMLHttpRequest` request is script, never a navigation.
 * `Sec-Fetch-Mode` decides when present: a browser sends `navigate` for a page
 * load or a form, and something else for `fetch()`. Without it, `Accept` must
 * NAME `text/html` or `application/xhtml+xml` with `q > 0`; the bare any-type
 * wildcard is not enough, because `curl` and most HTTP clients send only that.
 *
 * @param headers - The request headers
 * @returns `true` for a navigation
 * @example
 * ```typescript
 * if (isPageNavigation(ctx.request.headers)) return ctx.response.redirect('/login', 303);
 * ```
 * @since 0.15.0
 */
export function isPageNavigation(headers: Headers): boolean {
  if (headers.get('x-requested-with')?.trim().toLowerCase() === 'xmlhttprequest') {
    return false;
  }
  const mode = headers.get('sec-fetch-mode');
  if (mode !== null) {
    return mode.trim().toLowerCase() === 'navigate';
  }
  const accept = headers.get('accept');
  if (accept === null) {
    return false;
  }
  return (
    acceptsMediaType(accept, 'text/html', { explicit: true }) ||
    acceptsMediaType(accept, 'application/xhtml+xml', { explicit: true })
  );
}

/**
 * Parses the path of one of the application's own pages, given as configuration.
 *
 * The URL parser must give back exactly the text it was given. That refuses other
 * origins, relative paths, control characters and unencoded text, and also dot
 * segments: `/x/..//evil.test` normalizes to `//evil.test`, another host.
 *
 * @param value - The configured page, such as `/login?locale=en`
 * @returns The page parsed against a placeholder origin, or `undefined` when it is
 *   no same-origin absolute path of at most 256 characters
 * @example
 * ```typescript
 * parsePagePath('/login')?.pathname; // '/login'
 * parsePagePath('//evil.test/login'); // undefined
 * ```
 * @since 0.15.0
 */
export function parsePagePath(value: unknown): URL | undefined {
  if (
    typeof value !== 'string' ||
    value.length > MAX_PAGE_PATH_LENGTH ||
    !value.startsWith('/') ||
    // The parser keeps a backslash in a query, and browsers read one as `/`.
    value.includes('\\')
  ) {
    return undefined;
  }
  let page: URL;
  try {
    page = new URL(value, URL_BASE);
  } catch {
    // `//` alone has no host.
    return undefined;
  }
  return page.origin === URL_BASE && page.pathname + page.search + page.hash === value
    ? page
    : undefined;
}
