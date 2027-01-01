/**
 * Default client timing implementation using web-standard APIs.
 *
 * `now()` delegates to `performance.now()` (monotonic). `sleep()` uses
 * `setTimeout` and honors an optional `AbortSignal`.
 *
 * @module
 */

import type { IClientTiming } from './contracts.ts';
import { markTransportError } from './transport-status.ts';

/**
 * Factory returning the default `IClientTiming` backed by
 * `performance.now()` and `setTimeout`.
 *
 * @since 0.1.0
 */
export function createDefaultClientTiming(): IClientTiming {
  return {
    now(): number {
      return performance.now();
    },

    sleep(ms: number, signal?: AbortSignal): Promise<void> {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }

        const timer = setTimeout(() => {
          cleanup();
          resolve();
        }, ms);

        const onAbort = () => {
          cleanup();
          reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
        };

        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };

        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

/**
 * The system-clock reading, in epoch milliseconds.
 *
 * The one wall-clock reader in the client: the `Retry-After` HTTP-date wait is
 * the difference between two instants a SERVER named on the wall clock, so the
 * wait must be measured on the same clock — a monotonic reading has an
 * arbitrary origin and cannot be compared with them. The value is only ever
 * subtracted from another epoch reading, never from the monotonic
 * `IClientTiming.now()`.
 *
 * @returns The current epoch time in milliseconds
 * @since 0.15.0
 */
export function systemNow(): number {
  return new Date().getTime();
}

/**
 * One attempt's deadline for the HTTP client: an own `AbortController` whose
 * signal goes to `fetch`, a platform-timer deadline over the attempt, and the
 * caller's signal mirrored onto it.
 *
 * The timer runs on the platform `setTimeout`/`clearTimeout` directly — never
 * {@linkcode IClientTiming.sleep}, which a caller's own timing may resolve at
 * once and which would end the attempt early.
 *
 * @since 0.15.0
 */
export interface AttemptTimeout {
  /** The signal to hand to `fetch` for every hop of the attempt. */
  readonly signal: AbortSignal;

  /**
   * Rejects with a `DOMException` named `'TimeoutError'` when the deadline
   * elapses before {@linkcode AttemptTimeout.arrived}, and with the caller's
   * reason when the caller's signal aborts, at any time; pending otherwise.
   * The race against it is what rejects an attempt whose `fetch` ignores its
   * signal.
   */
  readonly deadline: Promise<never>;

  /** Stops the timer: the response headers arrived, and reading the body is not cut off. */
  arrived(): void;

  /**
   * Clears the timer and the caller-signal listener. Called when the whole
   * attempt has ended — body reading and response interceptors included, so a
   * caller abort still ends body reading through {@linkcode AttemptTimeout.signal}.
   * Safe to call more than once.
   */
  dispose(): void;
}

/**
 * Opens one attempt's deadline.
 *
 * The caller's signal is mirrored onto the attempt signal with the caller's
 * own abort reason, so a caller abort surfaces unchanged; the deadline's own
 * expiry aborts the attempt signal with the `TimeoutError` reason. Neither
 * path leaves a listener or a timer behind after {@linkcode AttemptTimeout.dispose}.
 *
 * @param timeoutMs - The deadline in milliseconds (greater than `0`)
 * @param callerSignal - The caller's signal, if one was supplied
 * @returns The attempt's deadline plumbing
 * @since 0.15.0
 */
export function createAttemptTimeout(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): AttemptTimeout {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectDeadline!: (reason: unknown) => void;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
    timer = setTimeout(() => {
      const reason = markTransportError(
        new DOMException(`No answer within ${timeoutMs} ms.`, 'TimeoutError'),
        504,
      );
      // The deadline rejects first, so the attempt fails with this reason also
      // when a fetch answers the abort with an error of its own.
      reject(reason);
      controller.abort(reason);
    }, timeoutMs);
  });

  // The caller may never await it, when `fetch` itself throws.
  deadline.catch(() => {});

  // Mirrors the caller's signal, with a detach that removes exactly the
  // listener this call added. An already-aborted caller aborts the attempt at
  // once; the deadline timer keeps running, harmless after the mirror.
  let detachCaller: (() => void) | undefined;
  if (callerSignal !== undefined) {
    const onCallerAbort = (): void => {
      // First, as at the deadline: the attempt fails with the caller's reason, and at once even
      // when the fetch ignores its signal.
      rejectDeadline(callerSignal.reason);
      controller.abort(callerSignal.reason);
    };
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort);
    }
    detachCaller = (): void => {
      callerSignal.removeEventListener('abort', onCallerAbort);
    };
  }

  return {
    signal: controller.signal,
    deadline,
    arrived(): void {
      // Idempotent: `clearTimeout` ignores an undefined or settled handle.
      clearTimeout(timer);
      timer = undefined;
    },
    dispose(): void {
      clearTimeout(timer);
      timer = undefined;
      detachCaller?.();
    },
  };
}
