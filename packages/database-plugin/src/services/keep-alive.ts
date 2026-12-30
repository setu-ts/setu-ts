/**
 * Lets request-bound work finish after its request, where the runtime can.
 * Internal — not exported from the package barrel.
 *
 * @module
 */
import type { IRuntimeServices } from '@setu-ts/common';

/** Settles a handed-over promise without a rejection nobody handles. */
const noop = (): void => {};

/**
 * Hands `work` to the runtime's `waitUntil` with its rejection absorbed: the
 * caller keeps their own outcome and no rejection goes unhandled. Outside a
 * request there is nothing to extend; the work still runs.
 *
 * @param runtime - The runtime services carrying `waitUntil`
 * @param work - Work that must finish even though its request has ended
 * @internal
 */
export function keepAlive(runtime: IRuntimeServices, work: Promise<unknown>): void {
  try {
    runtime.waitUntil?.(work.then(noop, noop));
  } catch {
    // The host refuses the hand-over; the work still runs.
  }
}
