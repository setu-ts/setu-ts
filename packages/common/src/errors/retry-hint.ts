/**
 * The retry hint: a symbol-keyed brand through which the code that threw an
 * error states whether repeating the failed call can help.
 *
 * The status hint (`withHttpStatusHint` in `status-hint.ts`) carries a
 * decision about how an error should be ANSWERED. This carries a decision
 * about how it should be REPEATED — a different question, with a different
 * reader. The default
 * retry predicate in `@setu-ts/resilience-plugin` decides from an error's
 * status fields, which a library error such as a Connect `ConnectError` does
 * not carry: its gRPC `code` is invisible to that predicate, so a permanent
 * `NOT_FOUND` would be repeated exactly like a transient `UNAVAILABLE`. The
 * throwing library brands the error it rejects with, and the predicate reads
 * the brand before any status field.
 *
 * The reader is narrow ON PURPOSE. The marker is read ONLY by retry
 * predicates — `@setu-ts/resilience-plugin`'s default — and by
 * `@setu-ts/grpc-plugin`'s client to keep an existing hint. It is NOT read by
 * the kernel fallback, by `errorHandler`, or by anything that builds an HTTP
 * response: branding an error never changes what a client of the application
 * sees. An error that carries no hint keeps the
 * ordinary status-driven decision, so the brand is an addition a library can
 * make without altering any other path through the error.
 *
 * @module
 */

/**
 * Key under which an `Error` carries its {@linkcode RetryHint}.
 *
 * Created with `Symbol.for`, not `Symbol()`, so two copies of this package in
 * one process resolve the same key — the failure mode a locally-constructed
 * symbol would produce silently, since every read would simply miss. This is
 * the `HTTP_STATUS_HINT` precedent in `status-hint.ts`, and the same
 * `SECURITY_METADATA` precedent behind it.
 *
 * Prefer {@linkcode withRetryHint} and {@linkcode retryHintOf} over touching
 * this directly; the symbol is exported so an error thrown outside this
 * repository can be branded too.
 *
 * @example
 * ```typescript
 * import { RETRY_HINT, withRetryHint } from '@setu-ts/common';
 *
 * const error = new Error('transient');
 * withRetryHint(error, { retryable: true });
 * // Reflect.get(error, RETRY_HINT) reads the branded hint.
 * ```
 *
 * @since 0.14.0
 */
export const RETRY_HINT: unique symbol = Symbol.for('setu.retry.hint');

/**
 * Whether repeating a failed call can help, as decided by the code that threw
 * the error.
 *
 * One member, because the decision is binary and the reader acts on it as
 * one: a retry predicate asks `retryHintOf(error)?.retryable` and answers
 * with it before it reads any status field. A hint that carried a schedule or
 * a count would only describe what the policy already decides.
 *
 * @example
 * ```typescript
 * import type { RetryHint } from '@setu-ts/common';
 *
 * const permanent: RetryHint = { retryable: false };
 * const transient: RetryHint = { retryable: true };
 * ```
 *
 * @since 0.14.0
 */
export interface RetryHint {
  /**
   * Whether another attempt can help. `false` is a decision the caller will
   * not survive repeating — a gRPC `NOT_FOUND`, an HTTP 404 — and the retry
   * sequence ends with it; `true` marks the failure as worth repeating.
   */
  readonly retryable: boolean;
}

/**
 * Brands an error with the retry decision the throwing code makes.
 *
 * The error is branded in place and returned, so identity is preserved and a
 * rejection can be written as one statement. The property is symbol-keyed and
 * non-enumerable, so it is invisible to `Object.keys`, `JSON.stringify` and
 * spread, and the error behaves exactly as it did — `instanceof`, `name`,
 * `message` and `cause` are all untouched.
 *
 * The brand is a channel for retry predicates and the gRPC client's
 * preserve-existing-hint check, not a payload: nothing that builds a response
 * reads it, so branding cannot change what a client sees.
 *
 * @typeParam T - The error type, preserved in the return
 * @param error - The error to brand
 * @param hint - Whether repeating the call can help
 * @returns The same `error` reference, branded
 * @throws {TypeError} If `error` is frozen, sealed, or otherwise not
 * extensible — the brand is defined as a property on the error itself. A
 * caller that must not lose the original error (a retry path, say) should
 * brand inside its own `try` and rethrow the original on failure.
 *
 * @example
 * ```typescript
 * import { withRetryHint } from '@setu-ts/common';
 *
 * // A library rejecting with a permanent gRPC code:
 * throw withRetryHint(new ConnectError('no such order', Code.NotFound), {
 *   retryable: false,
 * });
 * ```
 *
 * @since 0.14.0
 */
export function withRetryHint<T extends Error>(error: T, hint: RetryHint): T {
  Object.defineProperty(error, RETRY_HINT, {
    value: hint,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return error;
}

/**
 * Reads the retry hint an error was branded with.
 *
 * Accepts `unknown` rather than `Error` because the one caller that matters —
 * a retry predicate offered a failed attempt — holds `unknown`, and a thrown
 * non-`Error` value is legal JavaScript.
 *
 * A value that cannot carry the decision reads as ABSENT rather than trusted:
 * a non-object, a carrier that is not an object, or a `retryable` that is not
 * a boolean all give `undefined`, and the predicate then falls back to the
 * error's own status fields. A throwing getter — on the carrier or on
 * `retryable` — also reads as absent: every read happens inside one `try`,
 * and each member is read EXACTLY ONCE into a local, so a stateful getter
 * cannot pass the read and then answer differently when the predicate acts.
 * The result is a frozen snapshot, by the same reasoning the status hint's
 * reader documents.
 *
 * @param error - The thrown value to inspect
 * @returns The hint, or `undefined` when the value carries none
 *
 * @example
 * ```typescript
 * import { retryHintOf, withRetryHint } from '@setu-ts/common';
 *
 * const error = withRetryHint(new Error('down'), { retryable: true });
 * retryHintOf(error); // { retryable: true }
 * retryHintOf(new Error('other')); // undefined
 * ```
 *
 * @since 0.14.0
 */
export function retryHintOf(error: unknown): RetryHint | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  // Every read of the carrier and of the brand happens inside this `try`, and
  // each member is read EXACTLY ONCE into a local. The key is `Symbol.for`, so
  // any package can define it — including as a throwing getter — and a
  // predicate that reads the hint must not be able to make the retry decision
  // itself the fault. A hostile or buggy accessor reads as ABSENT, exactly
  // like a malformed brand.
  try {
    const carrier = error as { readonly [RETRY_HINT]?: unknown };
    const value = carrier[RETRY_HINT];
    if (typeof value !== 'object' || value === null) return undefined;
    const candidate = value as { retryable?: unknown };
    const retryable = candidate.retryable;
    if (typeof retryable !== 'boolean') return undefined;
    // Frozen so a caller cannot mutate what the predicate will act on, and a
    // stateful getter cannot pass this read and change value later.
    return Object.freeze({ retryable });
  } catch {
    return undefined;
  }
}
