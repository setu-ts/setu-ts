/** Tells a rejection caused by an abort from any other failure. @module */

/** How many `cause` links are followed: enough for wrapped errors, and an end for a loop. */
const MAX_CAUSES = 8;

/**
 * Whether work that was given an `AbortSignal` rejected because of its abort.
 *
 * True for the abort's reason itself, for an error that has the reason in its
 * `cause` chain (at most 8 links), and for the abort errors of the platform:
 * Node's timers, events and streams reject with an `AbortError` of their own,
 * whose `code` is `ABORT_ERR`.
 *
 * It does not know whose signal was aborted. Call it only once the signal that
 * was given to the work is aborted, and with that signal's reason.
 *
 * An error that cannot be read, such as a revoked proxy, is not an abort.
 *
 * @example
 * ```typescript
 * import { isAbortRejection } from '@setu-ts/common';
 *
 * const controller = new AbortController();
 * controller.abort(new Error('stopping'));
 * const { signal } = controller;
 * const wrapped = new Error('copy failed', { cause: signal.reason });
 * isAbortRejection(wrapped, signal.reason); // true
 * isAbortRejection(new Error('disk full'), signal.reason); // false
 * ```
 *
 * @param error - What the work rejected with
 * @param reason - The aborted signal's `reason`
 * @returns `true` when the abort caused the rejection
 * @since 0.15.0
 */
export function isAbortRejection(error: unknown, reason: unknown): boolean {
  try {
    const { name, code } = (error ?? {}) as { readonly name?: unknown; readonly code?: unknown };
    if (name === 'AbortError' || code === 'ABORT_ERR') return true;
    let current = error;
    for (let links = 0; links <= MAX_CAUSES; links++) {
      if (current === undefined || current === null) return false;
      if (current === reason) return true;
      current = (current as { readonly cause?: unknown }).cause;
    }
    return false;
  } catch {
    return false;
  }
}
