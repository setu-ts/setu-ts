/**
 * Retry delay math, written once.
 *
 * @module
 *
 * {@linkcode retryDelayFor} turns a retry policy and a one-based attempt
 * number into the delay to wait before the next attempt, applying the
 * policy's cap and jitter. The ResiliencePlugin's retry pattern, the SDK's HTTP
 * client and the broker reconnect supervisor's `fullJitterDelay` all call
 * {@linkcode retryDelayFor}, so one policy vocabulary means one wait
 * sequence.
 *
 * The module is pure: randomness arrives as a function the caller passes
 * (defaulting to `Math.random`), it imports nothing at run time, and it is
 * therefore also served on its own as `@setu-ts/common/retry-delay` for
 * clients — the SDK's browser bundle — that load no other `common` code.
 *
 * @since 0.14.0
 */
import type { RetryPolicy } from './resilience.ts';

/**
 * The longest delay a runtime timer honours (2^31 - 1 ms, about 24.8 days).
 * Node, Deno and Bun all clamp a longer `setTimeout` to 1 ms, so a larger
 * delay would retry at once instead of waiting. Kept local so this module
 * stays free of runtime imports.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * The delay to wait before the next retry attempt.
 *
 * The backoff schedule for resilience, SDK HTTP retries and reconnect jitter:
 *
 * - A `delayMs` of `0` is `0` at every attempt — the guard comes first, because
 *   `0 * 2 ** 1024` is `NaN`.
 * - The base is `delayMs` for `'fixed'` and `delayMs * 2 ** (attempt - 1)` for
 *   `'exponential'`, capped at `policy.maxDelayMs` or, unset, at the longest
 *   delay a runtime timer honours (2^31 - 1 ms).
 * - Jitter defaults to `'full'` for `'exponential'` and `'none'` for
 *   `'fixed'`. `'none'` returns the capped base. `'full'` computes
 *   `Math.floor(random() * (Math.floor(base) + 1))` after applying the cap,
 *   so a jittered delay is a whole number of milliseconds and never exceeds a
 *   fractional cap.
 *
 * `2 **` rather than `1 << (attempt - 1)`: the shift operand is coerced to
 * int32, so a large attempt would wrap to a negative or collapsed multiplier.
 *
 * Inputs are used as supplied. Validate the policy and pass a positive one-based attempt.
 *
 * @param policy - The retry policy. `delayMs` is read always; `backoff`,
 * `jitter` and `maxDelayMs` are read when present, and an absent `backoff`
 * behaves like `'fixed'` (a merged policy can omit it when no plugin default
 * is configured and the caller's partial left it out)
 * @param attempt - One-based attempt number the delay precedes: the delay
 * before the 2nd attempt is `retryDelayFor(policy, 1)`
 * @param random - Uniform draw in `[0, 1)` for the jittered paths; defaults
 * to `Math.random`
 * @returns The delay to wait, in milliseconds
 * @since 0.14.0
 */
export function retryDelayFor(
  policy: Pick<RetryPolicy, 'delayMs'> &
    Partial<Pick<RetryPolicy, 'backoff' | 'jitter' | 'maxDelayMs'>>,
  attempt: number,
  random: () => number = Math.random,
): number {
  if (Object.hasOwn(policy, 'delay')) {
    throw new TypeError("retryDelayFor: 'delay' was renamed to 'delayMs'.");
  }
  if (Object.hasOwn(policy, 'maxDelay')) {
    throw new TypeError("retryDelayFor: 'maxDelay' was renamed to 'maxDelayMs'.");
  }
  // A zero delay stays zero: `0 * 2 ** 1024` is `0 * Infinity`, which is NaN.
  if (policy.delayMs === 0) return 0;
  const cap = policy.maxDelayMs ?? MAX_TIMER_DELAY_MS;
  const exponential = policy.backoff === 'exponential';
  const base = Math.min(exponential ? policy.delayMs * 2 ** (attempt - 1) : policy.delayMs, cap);
  const jitter = policy.jitter ?? (exponential ? 'full' : 'none');
  if (jitter === 'none') return base;
  // A whole number of milliseconds, at most the capped base even when the
  // base (a fractional `maxDelayMs`) is not a whole number.
  return Math.floor(random() * (Math.floor(base) + 1));
}
