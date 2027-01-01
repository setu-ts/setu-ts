/**
 * One rule for the status a client gets, read by middleware after `next()`
 * returned or threw. The access log, the HTTP metrics and the request span
 * all read it through {@linkcode servedStatusOf}, so their labels can no
 * longer disagree with each other or with the answer.
 *
 * @module
 * @since 0.15.0
 */
import { isAbortRejection } from '../abort-rejection.ts';
import { ERROR_RESPONDER_STATE_KEY, type IErrorResponder } from '../errors/error-responder.ts';
import { fallbackErrorStatus } from '../errors/status-hint.ts';
import { upgradeIntentOf, type IRequestContext } from '../http.ts';

/** The status of an accepted upgrade, which the adapter answers after the middleware. */
const SWITCHING_PROTOCOLS = 101;

/** The access-log "client closed request" code for a client that left before the answer. */
const CLIENT_CLOSED_REQUEST = 499;

/**
 * Whether the request's own client aborted, and what was thrown is that abort
 * and not some other failure that happened while the client was leaving.
 *
 * Reads `ctx.request.signal`, not `ctx.signal`, whose getter allocates a
 * controller for a request whose adapter supplied none.
 *
 * @param ctx - The request context
 * @param error - What was thrown
 * @returns `true` when the client's own abort caused the throw
 * @since 0.15.0
 */
export function isClientAbort(ctx: IRequestContext, error: unknown): boolean {
  const signal = ctx.request.signal;
  return signal?.aborted === true && isAbortRejection(error, signal.reason);
}

/**
 * The status the client gets, read by a middleware after `next()` returned or
 * threw. In this order:
 *
 * 1. An accepted upgrade and nothing thrown answers `101`; the adapter
 *    performs the handshake after the middleware.
 * 2. Something thrown at `500` or above that is not the client's own abort is
 *    the status the error responder (or the kernel's fallback) serves: a real
 *    fault stays a fault even when the client has left.
 * 3. A client that left before the answer is `499`.
 * 4. Something thrown below `500` is the status of step 2.
 * 5. Nothing answered — the response builder was never ended — is the `500`
 *    the kernel writes for it.
 * 6. Otherwise the status the response holds.
 *
 * @param ctx - The request context
 * @param thrown - What `next()` threw, wrapped, or omitted when it returned
 * @returns The status the client is served with
 * @example
 * ```typescript
 * import { servedStatusOf } from '@setu-ts/common';
 *
 * try {
 *   await next();
 *   log(servedStatusOf(ctx));
 * } catch (error) {
 *   log(servedStatusOf(ctx, { error }));
 *   throw error;
 * }
 * ```
 * @since 0.15.0
 */
export function servedStatusOf(ctx: IRequestContext, thrown?: { readonly error: unknown }): number {
  if (thrown === undefined) {
    if (upgradeIntentOf(ctx.request) !== undefined) return SWITCHING_PROTOCOLS;
    if (ctx.request.signal?.aborted === true) return CLIENT_CLOSED_REQUEST;
  } else {
    const responder = ctx.state.get(ERROR_RESPONDER_STATE_KEY) as IErrorResponder | undefined;
    const status = responder?.statusFor?.(thrown.error) ?? fallbackErrorStatus(thrown.error);
    if (status >= 500 && !isClientAbort(ctx, thrown.error)) return status;
    if (ctx.request.signal?.aborted === true) return CLIENT_CLOSED_REQUEST;
    return status;
  }
  // Nothing answered: the kernel fails such a request like a thrown error and
  // writes the opaque 500. Read structurally, as the execute chain does, so a
  // minimal response without the member reads as answered.
  if ((ctx.response as { readonly ended?: unknown }).ended === false) return 500;
  return ctx.response.snapshot().status;
}
