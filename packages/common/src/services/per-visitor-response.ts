/**
 * A request-scoped signal that the response belongs to one visitor, for a response cache that is
 * not the component that knows it (cache-plugin's `cacheMiddleware`, reading what session-plugin
 * set) and must not import it.
 *
 * @module
 */

import type { IRequestContext } from '../http.ts';

/**
 * The `ctx.state` key a component sets to `true` once it knows the response belongs to one visitor
 * whatever its headers end up saying. `session-plugin` sets it at a request's first application
 * write (which also issues or changes the session cookie), at a CSRF token read, and at a read of a restored session holding application data, so a cache inside the session middleware does not store such a
 * response even when the handler then marks it `public`. {@linkcode markPerVisitorResponse} sets it
 * too, and `cspNonceOf` calls that when a request reads its CSP nonce.
 * `cacheMiddleware` never stores a response captured with it set.
 *
 * @example
 * ```typescript
 * const perVisitor = ctx.state.get(PER_VISITOR_RESPONSE_STATE_KEY) === true;
 * ```
 * @since 0.14.0
 */
export const PER_VISITOR_RESPONSE_STATE_KEY = 'session-plugin:per-visitor-response';

/**
 * The `Cache-Control` value of a response that belongs to one visitor: no
 * shared cache may store it, and no cache may reuse it. `session-plugin`'s
 * cache marking and {@linkcode markPerVisitorResponse} send this one value.
 * @since 0.14.0
 */
export const PRIVATE_NO_STORE = 'private, no-store';

/**
 * Marks the response as one visitor's: sets
 * {@linkcode PER_VISITOR_RESPONSE_STATE_KEY} so no in-app cache stores it, and
 * `Cache-Control: private, no-store` so no cache outside the app does either,
 * replacing whatever `Cache-Control` the response carried.
 *
 * @param ctx - The request whose response is marked
 * @example
 * ```typescript
 * markPerVisitorResponse(ctx); // the body embeds something only this visitor may see
 * ```
 * @since 0.14.0
 */
export function markPerVisitorResponse(ctx: IRequestContext): void {
  ctx.state.set(PER_VISITOR_RESPONSE_STATE_KEY, true);
  ctx.response.header('Cache-Control', PRIVATE_NO_STORE);
}
