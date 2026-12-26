/**
 * Redirects for the requests React Router's client makes for page data.
 *
 * A link click fetches `/reports.data`, not `/reports`. A middleware or page
 * policy that answers it with a 302 would be followed by `fetch`, and the client
 * would try to read the target's HTML as page data. React Router's own answer for
 * a redirect is a 204 with `X-Remix-*` headers, which this module writes instead.
 *
 * @module
 */
import type { MiddlewareFunction, PageDataRequest } from '@setu-ts/common';
import { PAGE_DATA_REQUEST_STATE_KEY } from '@setu-ts/common';

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * The page path of a data request path, by React Router's rule: `/_.data` is the
 * index of its folder, and any other path loses its `.data` ending.
 *
 * @param pathname - The request's URL path
 * @returns The path of the page; `pathname` itself without a `.data` ending
 */
export function pagePathOf(pathname: string): string {
  return pathname.endsWith('/_.data')
    ? pathname.replace(/_\.data$/, '')
    : pathname.replace(/\.data$/, '');
}

/** Reads the page a data request under `prefix` is for; `undefined` for any other request. */
function pageDataRequest(
  requestUrl: string,
  prefix: string,
  route: string,
): PageDataRequest | undefined {
  // Most requests are not data requests: decide that before parsing the URL.
  if (!requestUrl.includes('.data')) return undefined;
  const url = new URL(requestUrl);
  // A page path that starts with `//` would name another host in a redirect.
  if (!url.pathname.endsWith('.data') || url.pathname.startsWith('//')) return undefined;
  const path = pagePathOf(url.pathname);
  if (path !== prefix && !path.startsWith(prefix === '/' ? '/' : `${prefix}/`)) return undefined;
  // `_routes` lists the loaders to run; it is no part of the page's address.
  const fields = url.search
    .slice(1)
    .split('&')
    .filter((field) => field !== '' && !new URLSearchParams(field).has('_routes'));
  return Object.freeze({
    path: fields.length === 0 ? path : `${path}?${fields.join('&')}`,
    route,
  });
}

/**
 * Builds the middleware that marks page-data requests for `pageDataRequestOf`
 * and rewrites a redirect that middleware answered one with, so the browser
 * loads the redirect's target.
 *
 * The target is loaded as a full page: it may be an address React Router does
 * not serve.
 *
 * @param basename - The plugin's `basename`
 * @param route - The pattern of the plugin's catch-all route
 * @returns The middleware
 */
export function dataRedirectMiddleware(basename: string, route: string): MiddlewareFunction {
  const prefix = basename.replace(/\/+$/, '') || '/';
  return async (ctx, next) => {
    const request = pageDataRequest(ctx.request.url, prefix, route);
    if (request === undefined) {
      await next();
      return;
    }
    ctx.state.set(PAGE_DATA_REQUEST_STATE_KEY, request);
    await next();
    // Another route may own an address that ends in `.data`. No route yet means a
    // global middleware answered before routing.
    if (ctx.route !== undefined && ctx.route !== route) return;
    const { status, headers } = ctx.response.snapshot();
    const location = headers.get('location');
    if (location === null || !REDIRECT_STATUSES.has(status)) return;
    ctx.response
      .status(204)
      .header('X-Remix-Redirect', location)
      .header('X-Remix-Status', String(status))
      .header('X-Remix-Reload-Document', 'true')
      // A 204 may be stored without being asked to, unlike a 302.
      .header('Cache-Control', 'private, no-store')
      .send();
  };
}
