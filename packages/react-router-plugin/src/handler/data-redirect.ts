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

/** A base for resolving a `Location` that names no host: a host no real address has. */
const URL_BASE = 'http://setu.invalid';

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

/** The pattern as the router serves it: a leading slash, and no slash after a parameter pattern. */
function servedPattern(pattern: string): string {
  const path = pattern.startsWith('/') ? pattern : `/${pattern}`;
  return path.includes(':') && !path.includes('*') ? path.replace(/\/$/, '') : path;
}

/** Counts the literal segments and the `*` segments, which rank a route. */
function rankOf(pattern: string): { readonly literals: number; readonly wildcards: number } {
  const parts = pattern.replace(/\/+$/, '').split('/').slice(1);
  return {
    literals: parts.filter((part) => part !== '*' && !part.startsWith(':')).length,
    wildcards: parts.filter((part) => part === '*').length,
  };
}

/**
 * Whether a route pattern matches a path: static segments, `:name`, a final
 * `:name?`, and `*`, which matches the rest when it ends the pattern.
 */
function matchesPattern(pattern: string, pathname: string): boolean {
  // The router serves an optional parameter as two patterns.
  if (pattern.endsWith('?')) {
    const end = pattern.lastIndexOf('/');
    if (matchesPattern(pattern.slice(0, end) || '/', pathname)) return true;
  }
  const parts = pattern.split('/');
  const segments = pathname.split('/');
  for (const [index, part] of parts.entries()) {
    const segment = segments[index];
    if (part.endsWith('*') && index === parts.length - 1) {
      return segments.slice(index).join('/').startsWith(part.slice(0, -1));
    }
    if (segment === undefined) return false;
    if (part !== '*' && !part.startsWith(':') && part !== segment) return false;
  }
  return segments.length === parts.length;
}

/**
 * Whether a route other than the pages' catch-all answers the path. The router
 * prefers more literal segments, then fewer `*`: `/*` does not claim a page
 * under `/app/*`. A tie, and a route of another API version, count as claimed,
 * which keeps the plain answer rather than risk telling an API client it succeeded.
 */
function isClaimed(router: IRouterApi, method: string, pathname: string, pages: string): boolean {
  const page = rankOf(pages);
  return router.listRoutes().some((route) => {
    if (route.path === pages) return false;
    if (route.method !== method && !(method === 'HEAD' && route.method === 'GET')) return false;
    const pattern = servedPattern(route.path);
    if (!matchesPattern(pattern, pathname)) return false;
    const { literals, wildcards } = rankOf(pattern);
    return literals === page.literals ? wildcards <= page.wildcards : literals > page.literals;
  });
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
 * Writes a `Location` the way React Router's client reads it. The client puts the
 * basename before every address that names no host, so a page loses its basename
 * here, and any other address on this site climbs out of it again with `%2e%2e`,
 * which the client keeps and a browser resolves as `..`. No host is named: behind
 * a proxy this server may know neither the public host nor the scheme. The client
 * turns repeated slashes in the path of such an address into one.
 *
 * @param location - The `Location` a middleware answered
 * @param page - The path of the page the request is for
 * @param prefix - The basename without a trailing slash, or `/`
 */
function clientLocation(location: string, page: string, prefix: string): string {
  // A browser reads the address without these characters, and without leading
  // spaces and control characters.
  const address = location.replace(/[\t\n\r]/g, '').replace(/^[^!-\uffff]+/, '');
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(address)) return address;
  // An address no browser can read: the client reports it, like a plain redirect's.
  if (!URL.canParse(address, URL_BASE + page)) return address;
  const target = new URL(address, URL_BASE + page);
  if (target.protocol !== 'http:') return target.href;
  const { pathname } = target;
  const rest = target.search + target.hash;
  // A backslash after the first slash names another host, for a browser too.
  if (target.origin !== URL_BASE) return `//${target.host}${pathname}${rest}`;
  const base = prefix === '/' ? '' : prefix;
  const inside = pathname === base || pathname.startsWith(`${base}/`);
  const path = inside
    ? pathname.slice(base.length) || '/'
    : base.replace(/[^/]+/g, '%2e%2e') + pathname;
  // Read alone, `//host` would name another host.
  return (path.startsWith('//') ? '/%2e' : '') + path + rest;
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
    // The router has the last word on which route answers.
    if (ctx.route !== undefined && ctx.route !== pages) return;
    ctx.response
      .status(204)
      .header('X-Remix-Redirect', clientLocation(location, request.path, prefix))
      .header('X-Remix-Status', String(status))
      .header('X-Remix-Reload-Document', 'true')
      // A 204 may be stored without being asked to, unlike a 302.
      .header('Cache-Control', 'private, no-store')
      .send();
  };
}
