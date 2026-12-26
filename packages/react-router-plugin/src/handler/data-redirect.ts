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
import type { IRequest, IRouterApi, MiddlewareFunction, PageDataRequest } from '@setu-ts/common';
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

/**
 * Whether a route pattern matches a path: static segments, `:name`, a final
 * `:name?`, and `*`, which matches the rest when it ends the pattern.
 */
function matchesPattern(pattern: string, pathname: string): boolean {
  const parts = pattern.split('/');
  const segments = pathname.split('/');
  for (const [index, part] of parts.entries()) {
    const segment = segments[index];
    if (part.endsWith('*') && index === parts.length - 1) {
      return segments.slice(index).join('/').startsWith(part.slice(0, -1));
    }
    if (segment === undefined) return part.startsWith(':') && part.endsWith('?');
    if (part !== '*' && !part.startsWith(':') && part !== segment) return false;
  }
  return segments.length === parts.length;
}

/**
 * Whether a route other than the pages' catch-all answers the path. Every other
 * route is more specific than the catch-all, so the router prefers it.
 */
function isClaimed(router: IRouterApi, method: string, pathname: string, pages: string): boolean {
  return router
    .listRoutes()
    .some(
      (route) =>
        route.path !== pages &&
        (route.method === method || (method === 'HEAD' && route.method === 'GET')) &&
        matchesPattern(route.path, pathname),
    );
}

/** Reads the page a data request under `prefix` is for; `undefined` for any other request. */
function pageDataRequest(
  request: IRequest,
  prefix: string,
  router: IRouterApi,
  pages: string,
): PageDataRequest | undefined {
  // Most requests are not data requests: decide that before parsing the URL.
  if (!request.url.includes('.data')) return undefined;
  const url = new URL(request.url);
  // A page path that starts with `//` would name another host in a redirect.
  if (!url.pathname.endsWith('.data') || url.pathname.startsWith('//')) return undefined;
  const path = pagePathOf(url.pathname);
  if (path !== prefix && !path.startsWith(prefix === '/' ? '/' : `${prefix}/`)) return undefined;
  // Global middleware runs before routing, so the routes are asked here.
  if (isClaimed(router, request.method, url.pathname, pages)) return undefined;
  // `_routes` lists the loaders to run; it is no part of the page's address.
  const fields = url.search
    .slice(1)
    .split('&')
    .filter((field) => field !== '' && !new URLSearchParams(field).has('_routes'));
  return Object.freeze({ path: fields.length === 0 ? path : `${path}?${fields.join('&')}` });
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
 * @param router - The application's routes; one that claims the address keeps its answer
 * @param pages - The pattern of the plugin's catch-all route
 * @returns The middleware
 */
export function dataRedirectMiddleware(
  basename: string,
  router: IRouterApi,
  pages: string,
): MiddlewareFunction {
  const prefix = basename.replace(/\/+$/, '') || '/';
  return async (ctx, next) => {
    const request = pageDataRequest(ctx.request, prefix, router, pages);
    if (request === undefined) {
      await next();
      return;
    }
    ctx.state.set(PAGE_DATA_REQUEST_STATE_KEY, request);
    await next();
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
