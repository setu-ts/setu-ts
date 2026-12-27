/**
 * A request-scoped signal that something decided whether this caller may see the response, for a
 * response cache that is not the component that decided it and must not import it.
 *
 * @module
 */

import type { IRequestContext } from '../http.ts';

/** The `ctx.state` key behind {@linkcode markAccessDecided}. */
const ACCESS_DECIDED_STATE_KEY = 'auth-plugin:access-decided';

/**
 * Tells response caches that access to this response was decided for this request, by something
 * other than a signed-in principal: a signed link, a key in the URL, an application's own check.
 *
 * `cacheMiddleware` and `cacheApiMiddleware` then treat the request as credentialed: its response
 * is stored, and a stored one is served to it, only when the response says `Cache-Control: public`.
 * `requireSignedUrl` and the policy guards call this. Call it in your own guard when it lets a
 * request through without setting `ctx.request.user`.
 *
 * @param ctx - The request that was let through
 * @example
 * ```typescript
 * const requirePartnerKey: MiddlewareFunction = async (ctx, next) => {
 *   if (!(await isPartnerKey(ctx.query['key']))) {
 *     return ctx.response.status(403).json({ error: 'Forbidden' });
 *   }
 *   markAccessDecided(ctx);
 *   await next();
 * };
 * ```
 * @since 0.15.0
 */
export function markAccessDecided(ctx: Pick<IRequestContext, 'state'>): void {
  ctx.state.set(ACCESS_DECIDED_STATE_KEY, true);
}

/**
 * Whether {@linkcode markAccessDecided} was called for this request.
 *
 * @param ctx - The request
 * @returns `true` once access to the response was decided for this caller
 * @since 0.15.0
 */
export function accessWasDecided(ctx: Pick<IRequestContext, 'state'>): boolean {
  return ctx.state.get(ACCESS_DECIDED_STATE_KEY) === true;
}
