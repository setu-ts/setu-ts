/**
 * Request-scoped access to the Content-Security-Policy nonce, for components
 * that are not the security-headers middleware (React Router, Swagger UI,
 * GraphiQL, server-rendered views) and must not import it.
 *
 * @module
 */

import type { IRequestContext } from './http.ts';
import { markPerVisitorResponse } from './services/per-visitor-response.ts';
import { CSP_NONCE_STATE_KEY } from './state-keys.ts';

/**
 * The nonce `http-security-plugin` publishes per request under
 * {@linkcode CSP_NONCE_STATE_KEY}. `read` turns `true` the first time
 * {@linkcode cspNonceOf} hands the value out; the middleware reads it after
 * the handler to keep the response `private, no-store`.
 *
 * @since 0.14.0
 */
export interface CspNonceSlot {
  /** The base64 nonce the response's CSP names as `'nonce-<value>'`. */
  readonly value: string;
  /** Whether anything read the nonce into the response body. */
  read: boolean;
}

/**
 * Returns the request's CSP nonce, for a `nonce` attribute on an inline
 * `<script>`, `<style>` or stylesheet `<link>`, or `undefined` when no nonce
 * is configured.
 *
 * Reading it marks the response as one visitor's
 * ({@linkcode markPerVisitorResponse}): a body that embeds a nonce must never
 * be stored and replayed, because a reused nonce lets an injected script run.
 * A response that never reads it stays cacheable.
 *
 * @param ctx - The request context
 * @returns The nonce, or `undefined`
 * @example
 * ```typescript
 * const nonce = cspNonceOf(ctx);
 * const attr = nonce === undefined ? '' : ` nonce="${nonce}"`;
 * ```
 * @since 0.14.0
 */
export function cspNonceOf(ctx: IRequestContext): string | undefined {
  const slot = ctx.state.get(CSP_NONCE_STATE_KEY) as CspNonceSlot | undefined;
  if (slot === undefined) return undefined;
  slot.read = true;
  markPerVisitorResponse(ctx);
  return slot.value;
}
