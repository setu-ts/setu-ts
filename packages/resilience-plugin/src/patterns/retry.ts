/**
 * Retry pattern — pure backoff math plus a retry loop whose delays are driven
 * by the runtime's timers (never a busy wait, never `Date.now()`).
 *
 * The delay schedule itself lives in `@setu-ts/common/retry-delay`
 * ({@linkcode retryDelayFor}), shared with the SDK client, so one policy
 * vocabulary means one wait sequence everywhere.
 *
 * @module
 */
import type { CallbackAnswers, BackoffStrategy, ResilientCall, RetryPolicy } from '@setu-ts/common';
import { callbackAnswers, fallbackErrorHint, retryHintOf } from '@setu-ts/common';
import { retryDelayFor } from '@setu-ts/common/retry-delay';
import type { ITimers } from '../interfaces/index.ts';
import { abortReasonOf, throwIfAborted, untilAborted } from './abort.ts';

/**
 * The longest delay a runtime timer honours (2^31 - 1 ms, about 24.8 days).
 * Node, Deno and Bun all clamp a longer `setTimeout` to 1 ms, so a larger
 * delay would retry at once instead of waiting (M131b audit F4).
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * A retry policy as `wrap()` or `policy()` resolves it: the plugin's `defaultRetry` merged
 * with the caller's partial, or the caller's partial alone when no default is
 * configured. `backoff` is absent only in the latter case and only when the
 * partial omits it; an absent backoff behaves like `'fixed'` everywhere a
 * policy is read ({@linkcode retryDelayFor}).
 *
 * @internal
 */
export type ResolvedRetryPolicy = Omit<RetryPolicy, 'backoff'> & {
  readonly backoff?: BackoffStrategy;
};

/**
 * Refuses retry policies that cannot execute a finite, positive attempt count.
 * @param policy - A default policy, or the one selected by `wrap` or `policy`
 * @param label - Configuration location for the diagnostic
 * @returns Nothing
 * @throws {RangeError} For an unsafe/nonpositive integer limit, a delay that
 * is negative, not finite, or longer than a runtime timer can wait (2^31 - 1
 * ms), a `maxDelayMs` outside that same range, a `backoff` other than
 * `'fixed'` or `'exponential'`, a `jitter` that is neither
 * `'none'` nor `'full'`, or a present `retryOn` that is not a function
 * @internal
 */
export function validateRetryPolicy(policy: ResolvedRetryPolicy, label: string): void {
  if (!Number.isSafeInteger(policy.limit) || policy.limit < 1) {
    throw new RangeError(`${label}: limit must be a safe integer greater than or equal to 1`);
  }
  if (
    !Number.isFinite(policy.delayMs) ||
    policy.delayMs < 0 ||
    policy.delayMs > MAX_TIMER_DELAY_MS
  ) {
    throw new RangeError(
      `${label}: delayMs must be finite, non-negative and at most ${MAX_TIMER_DELAY_MS} ms`,
    );
  }
  if (
    policy.maxDelayMs !== undefined &&
    (!Number.isFinite(policy.maxDelayMs) ||
      policy.maxDelayMs < 0 ||
      policy.maxDelayMs > MAX_TIMER_DELAY_MS)
  ) {
    throw new RangeError(
      `${label}: maxDelayMs must be finite, non-negative and at most ${MAX_TIMER_DELAY_MS} ms`,
    );
  }
  if (
    policy.backoff !== undefined &&
    policy.backoff !== 'fixed' &&
    policy.backoff !== 'exponential'
  ) {
    throw new RangeError(`${label}: backoff must be 'fixed' or 'exponential'`);
  }
  // Widened to `string` on purpose: the check guards a JavaScript caller's
  // value, which no union type can promise.
  const jitter: string | undefined = policy.jitter;
  if (jitter !== undefined && jitter !== 'none' && jitter !== 'full') {
    throw new RangeError(`${label}: jitter must be 'none' or 'full'`);
  }
  // Same widening, same reason: a present `retryOn` must be callable, and the
  // loop calls it on every failure.
  const retryOn: unknown = policy.retryOn;
  if (retryOn !== undefined && typeof retryOn !== 'function') {
    throw new RangeError(`${label}: retryOn must be a function`);
  }
}

/**
 * Client-error statuses a retry may still repeat: a request timeout, an
 * unsatisfied early-data expectation, and a rate limit. Every other 4xx is a
 * caller fault the call will not survive, so repeating it only amplifies it.
 */
const RETRYABLE_CLIENT_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

/**
 * The numeric status an error carries, read in the fixed order the default
 * retry predicate uses: a numeric `statusCode`, then a numeric `status` (the
 * shape the SDK's `HttpClientError` carries). `NaN` and `Infinity` are not
 * statuses.
 *
 * @param error - The thrown value
 * @returns The first numeric status found, or `undefined`
 */
function numericStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  // Every read happens inside this `try`, the way `httpStatusHintOf` guards
  // the brand it reads: the key is global and the value may come from another
  // package, so a stateful or throwing getter must not be able to make the
  // retry decision itself the fault. A throwing getter counts as "no status".
  try {
    const candidate = error as { statusCode?: unknown; status?: unknown };
    const statusCode = candidate.statusCode;
    if (typeof statusCode === 'number' && Number.isFinite(statusCode)) return statusCode;
    const status = candidate.status;
    if (typeof status === 'number' && Number.isFinite(status)) return status;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The default retry predicate, in one precedence order:
 *
 * 1. The **retry hint** — `retryHintOf` from `@setu-ts/common`. When the
 *    error carries the marker, its `retryable` IS the answer and no status
 *    field is read. A library rejecting with an error that carries none of
 *    the status fields below — a Connect `ConnectError` carries a gRPC
 *    `code` — brands it where it throws, so a permanent `NOT_FOUND` is not
 *    repeated like a transient `UNAVAILABLE`.
 * 2. The **numeric status** — a numeric `statusCode`, then a numeric `status`
 *    (the shape the SDK's `HttpClientError` carries) — is retried only for
 *    408, 425 and 429; every other 4xx is a caller fault the call will not
 *    survive, so repeating it only amplifies it.
 * 3. The **`common` status hint** — the same 4xx rule.
 *
 * Anything else (5xx, transport rejections, unhinted errors) is retried.
 *
 * The abort rule: only the cancellation signal the `wrap` or `policy` chain owns counts as an
 * aborted call — the loop's abort check ends the sequence before this
 * predicate ever runs. An `AbortError` the operation throws on its own is NOT
 * an aborted call: it carries no marker and no 4xx status, so the default
 * retries it.
 *
 * @param error - The failed attempt's error
 * @returns Whether the sequence may make another attempt
 */
export function defaultRetryOn(error: unknown): boolean {
  const hint = retryHintOf(error);
  if (hint !== undefined) return hint.retryable;
  const status = numericStatusOf(error);
  if (status !== undefined) {
    if (status >= 400 && status < 500) return RETRYABLE_CLIENT_STATUSES.has(status);
    return true;
  }
  const statusHint = fallbackErrorHint(error);
  return statusHint === undefined || RETRYABLE_CLIENT_STATUSES.has(statusHint.status);
}

/**
 * Resolves after `ms`, or as soon as `signal` aborts — whichever comes first.
 *
 * The handle is cleared on both paths. The previous implementation cleared it
 * on neither, so every backoff between attempts leaked a pending timer, and a
 * cancelled operation still slept out its full delay before noticing.
 *
 * @param ms - Delay in milliseconds
 * @param timers - Runtime timers driving the wake-up
 * @param signal - Optional signal that ends the sleep early
 * @returns A promise resolving on wake-up or on abort
 */
function delayFor(ms: number, timers: ITimers, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }

    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      timers.clearTimeout(handle);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const handle = timers.setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

const defaultAnswers = callbackAnswers('resilience-plugin', 'retryOn');

/**
 * Runs `fn`, retrying on rejection up to `policy.limit` total attempts with
 * the configured backoff between attempts.
 *
 * Before every retry the failure is offered to `policy.retryOn`, defaulting
 * to {@linkcode defaultRetryOn}, which answers from the error's retry hint
 * first when it carries one, and from its status fields otherwise. The answer
 * may be a promise. Only `true` permits another attempt; any other answer
 * propagates the error without arming another backoff. The wait itself comes
 * from the shared {@linkcode retryDelayFor} schedule — cap, growth and jitter
 * included.
 *
 * Cancellation ends the sequence rather than merely failing one attempt: the
 * signal is checked before every attempt, the backoff sleep and the wait for
 * `retryOn` end early on abort, and an aborted signal rejects with its own reason instead of the last
 * attempt's error. A cancelled operation that kept sleeping and retrying would
 * not have been cancelled in any meaningful sense.
 *
 * @typeParam T - The protected call's result type
 * @param fn - The protected call, handed the attempt's signal
 * @param policy - The retry policy (`limit` = maximum total attempts)
 * @param timers - Runtime timers driving the backoff delays
 * @param signal - Optional caller-owned signal cancelling the sequence
 * @param answers - Answer reader for this policy
 * @returns The first successful result
 * @throws The abort reason when cancelled, otherwise the last attempt's error
 */
export async function runWithRetry<T>(
  fn: ResilientCall<T>,
  policy: ResolvedRetryPolicy,
  timers: ITimers,
  signal?: AbortSignal,
  answers: CallbackAnswers = defaultAnswers,
): Promise<T> {
  // Hoisted: an uncancellable stand-in built once per sequence rather than per
  // attempt, for the case where no caller signal was supplied. The predicate
  // is fixed for the whole sequence too — the policy does not change mid-run.
  const effective = signal ?? new AbortController().signal;
  const shouldRetry = policy.retryOn;
  let lastError: unknown;
  for (let attempt = 1; attempt <= policy.limit; attempt++) {
    throwIfAborted(signal);
    try {
      return await fn(effective);
    } catch (error) {
      lastError = error;
      if (signal?.aborted === true) {
        throw abortReasonOf(signal);
      }
      if (attempt < policy.limit) {
        // A refused error ends the sequence where it stands: no backoff is
        // armed and the call is not repeated.
        const retry =
          shouldRetry === undefined
            ? defaultRetryOn(error)
            : answers.yesNo(await untilAborted(shouldRetry.call(policy, error), signal), false);
        throwIfAborted(signal);
        if (!retry) {
          throw error;
        }
        await delayFor(retryDelayFor(policy, attempt), timers, signal);
      }
    }
  }
  throw lastError;
}
