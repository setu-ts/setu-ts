/**
 * The circuit-breaker trip rule, written once.
 *
 * @module
 *
 * {@linkcode createBreakerWindow} holds the failure window a circuit breaker
 * consults while it is closed, for both arms of
 * {@linkcode CircuitBreakerPolicy}: the count arm (`threshold` failures within
 * `windowMs`, timestamped exactly) and the rate arm (`failureRateThreshold`
 * percent of at least `minimumCalls` calls within `windowMs`, kept in ten
 * buckets). It decides only whether a failure trips the policy. The half-open
 * state machine, cancellation, error classes and when to call
 * {@linkcode IBreakerWindow.reset} stay with each breaker.
 *
 * {@linkcode breakerOutcomeOf} holds the other half of the rule: whether one
 * rejection counts as a failure of the service at all.
 *
 * A success never clears recorded failures. The module is pure: the clock is
 * a function the caller passes (a monotonic millisecond reading such as
 * `runtime.hrtime`), and it imports nothing at run time, so it is also served
 * on its own as `@setu-ts/common/breaker-window` for clients that load no
 * other `common` code.
 *
 * @since 0.14.0
 */
import type { CallbackAnswers } from '../checks.ts';
import type {
  CircuitBreakerCountPolicy,
  CircuitBreakerPolicy,
  CircuitBreakerRatePolicy,
} from './resilience.ts';

/**
 * The largest duration a policy may name: the runtime timer range. Kept local
 * so this module stays free of runtime imports.
 */
const MAX_DURATION_MS = 2_147_483_647;

/** Number of buckets the rate arm divides its window into. */
const BUCKETS = 10;

/**
 * The failure window of one circuit breaker.
 *
 * @since 0.14.0
 */
export interface IBreakerWindow {
  /**
   * Records a call that succeeded. It never clears recorded failures. On the
   * count arm it does nothing; on the rate arm it adds a call to the window.
   * It never reports a trip: a success that brings the window up to
   * `minimumCalls` while the rate is already over the threshold leaves the
   * decision to the next failure.
   */
  recordSuccess(): void;
  /**
   * Records a call that failed.
   *
   * @returns `true` when this failure trips the policy: on the count arm, the
   * window holds at least `threshold` failures; on the rate arm, it holds at
   * least `minimumCalls` calls and at least `failureRateThreshold` percent of
   * them are failures
   */
  recordFailure(): boolean;
  /** Empties the window. */
  reset(): void;
  /**
   * Failures currently in the window, read against the clock now. On the
   * count arm it never exceeds `threshold`: older failures cannot change a
   * trip decision and are not kept.
   */
  readonly failures: number;
}

/** Formats a refused value for a message without ever throwing. */
function received(value: unknown): string {
  try {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
  } catch {
    return 'an unprintable value';
  }
}

/** A refusal naming the field, its rule and the received value. */
function refusal(field: string, rule: string, value: unknown): RangeError {
  return new RangeError(`circuitBreaker.${field} must be ${rule}; received ${received(value)}`);
}

/** True for a finite number within `[min, max]`. */
function inRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/** True for a safe integer of at least 1. */
function isPositiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

/** Refuses old option names before reading the policy. */
function renamedBreakerKeyError(policy: CircuitBreakerPolicy): RangeError | null {
  if (Object.hasOwn(policy, 'timeout')) {
    return new RangeError("circuitBreaker: 'timeout' was renamed to 'windowMs'.");
  }
  if (Object.hasOwn(policy, 'resetTimeout')) {
    return new RangeError("circuitBreaker: 'resetTimeout' was renamed to 'resetTimeoutMs'.");
  }
  return null;
}

/**
 * Checks a circuit-breaker policy, returning the refusal or `null` when it is
 * valid. It is the one check for a {@linkcode CircuitBreakerPolicy}:
 * {@linkcode createBreakerWindow} throws it, and the SDK client runs it when it
 * is built.
 *
 * The arm is decided by presence (a field is present when it is not
 * `undefined`): `threshold` together with `failureRateThreshold` or
 * `minimumCalls` is refused as both arms; no `threshold` and no
 * `failureRateThreshold` is refused as neither. Then:
 *
 * - `threshold`, `minimumCalls`: a positive safe integer
 * - `failureRateThreshold`: a finite number from 1 to 100
 * - `windowMs`: a finite number greater than 0 (count arm) or from 10 (rate
 *   arm, so each of its ten buckets is at least 1 ms), at most 2147483647
 * - `resetTimeoutMs`: a finite number from 0 to 2147483647
 *
 * @example
 * ```typescript
 * breakerPolicyRangeError({ threshold: 0, windowMs: 1000, resetTimeoutMs: 500 })?.message;
 * // 'circuitBreaker.threshold must be a positive safe integer; received 0'
 * ```
 * @param policy - The policy to check (read as untrusted: it may come from
 * JavaScript or configuration)
 * @returns The `RangeError` to throw, or `null` when the policy is valid
 * @since 0.14.0
 */
export function breakerPolicyRangeError(policy: CircuitBreakerPolicy): RangeError | null {
  return renamedBreakerKeyError(policy) ?? breakerFieldsRangeError(policy);
}

/** Checks the fields a valid policy must carry. */
function breakerFieldsRangeError(policy: CircuitBreakerPolicy): RangeError | null {
  const fields = policy as {
    readonly threshold?: unknown;
    readonly failureRateThreshold?: unknown;
    readonly minimumCalls?: unknown;
    readonly windowMs?: unknown;
    readonly resetTimeoutMs?: unknown;
  };
  const hasCount = fields.threshold !== undefined;
  const hasRate = fields.failureRateThreshold !== undefined || fields.minimumCalls !== undefined;
  if (hasCount && hasRate) {
    return new RangeError(
      'circuitBreaker must set either threshold or failureRateThreshold, not both',
    );
  }
  if (!hasCount && fields.failureRateThreshold === undefined) {
    return new RangeError(
      'circuitBreaker must set either threshold or failureRateThreshold, received neither',
    );
  }
  if (hasCount) {
    if (!isPositiveInteger(fields.threshold)) {
      return refusal('threshold', 'a positive safe integer', fields.threshold);
    }
    const timeoutValid =
      inRange(fields.windowMs, 0, MAX_DURATION_MS) && (fields.windowMs as number) > 0;
    if (!timeoutValid) {
      return refusal(
        'windowMs',
        `a finite number greater than 0 and at most ${MAX_DURATION_MS}`,
        fields.windowMs,
      );
    }
  } else {
    if (!inRange(fields.failureRateThreshold, 1, 100)) {
      return refusal(
        'failureRateThreshold',
        'a finite number from 1 to 100',
        fields.failureRateThreshold,
      );
    }
    if (!isPositiveInteger(fields.minimumCalls)) {
      return refusal('minimumCalls', 'a positive safe integer', fields.minimumCalls);
    }
    if (!inRange(fields.windowMs, BUCKETS, MAX_DURATION_MS)) {
      return refusal(
        'windowMs',
        `a finite number from ${BUCKETS} to ${MAX_DURATION_MS}`,
        fields.windowMs,
      );
    }
  }
  if (!inRange(fields.resetTimeoutMs, 0, MAX_DURATION_MS)) {
    return refusal(
      'resetTimeoutMs',
      `a finite number from 0 to ${MAX_DURATION_MS}`,
      fields.resetTimeoutMs,
    );
  }
  return null;
}

/** The count arm: exact failure timestamps, at most `threshold` of them. */
function countWindow(policy: CircuitBreakerCountPolicy, now: () => number): IBreakerWindow {
  const { threshold, windowMs } = policy;
  let stamps: number[] = [];
  return {
    recordSuccess(): void {},
    recordFailure(): boolean {
      const at = now();
      stamps.push(at);
      stamps = stamps.filter((stamp) => at - stamp < windowMs);
      if (stamps.length > threshold) {
        stamps = stamps.slice(stamps.length - threshold);
      }
      return stamps.length >= threshold;
    },
    reset(): void {
      stamps = [];
    },
    // eslint-disable-next-line no-restricted-syntax -- one window per breaker, not per request
    get failures(): number {
      const at = now();
      return stamps.filter((stamp) => at - stamp < windowMs).length;
    },
  };
}

/** The rate arm: ten aligned buckets of calls and failures over `windowMs`. */
function rateWindow(policy: CircuitBreakerRatePolicy, now: () => number): IBreakerWindow {
  const { failureRateThreshold, minimumCalls, windowMs } = policy;
  const width = windowMs / BUCKETS;
  const keys: number[] = new Array<number>(BUCKETS).fill(-Infinity);
  const calls: number[] = new Array<number>(BUCKETS).fill(0);
  const failed: number[] = new Array<number>(BUCKETS).fill(0);

  const currentKey = (): number => Math.floor(now() / width);
  /** The slot for `key`, zeroed first when it last held another bucket. */
  const slot = (key: number): number => {
    const index = ((key % BUCKETS) + BUCKETS) % BUCKETS;
    if (keys[index] !== key) {
      keys[index] = key;
      calls[index] = 0;
      failed[index] = 0;
    }
    return index;
  };
  /** Calls and failures in the buckets still inside the window at `key`. */
  const totals = (key: number): { calls: number; failures: number } => {
    let windowCalls = 0;
    let windowFailures = 0;
    for (let index = 0; index < BUCKETS; index++) {
      if (key - keys[index]! < BUCKETS) {
        windowCalls += calls[index]!;
        windowFailures += failed[index]!;
      }
    }
    return { calls: windowCalls, failures: windowFailures };
  };

  return {
    recordSuccess(): void {
      calls[slot(currentKey())]! += 1;
    },
    recordFailure(): boolean {
      const key = currentKey();
      const index = slot(key);
      calls[index]! += 1;
      failed[index]! += 1;
      const window = totals(key);
      // The documented form, divided rather than cross-multiplied: with a
      // fractional threshold (100 / 11) the two round differently.
      return (
        window.calls >= minimumCalls &&
        (window.failures * 100) / window.calls >= failureRateThreshold
      );
    },
    reset(): void {
      keys.fill(-Infinity);
      calls.fill(0);
      failed.fill(0);
    },
    // eslint-disable-next-line no-restricted-syntax -- one window per breaker, not per request
    get failures(): number {
      return totals(currentKey()).failures;
    },
  };
}

/**
 * Creates the failure window for one circuit breaker.
 *
 * Each policy field is read once into a copy, which is checked with
 * {@linkcode breakerPolicyRangeError} and then used, so changing the caller's
 * object afterwards changes nothing.
 *
 * - **Count arm:** each failure is timestamped exactly; it trips when at least
 *   `threshold` failures are less than `windowMs` old.
 * - **Rate arm:** calls and failures go into ten buckets of `windowMs / 10` ms
 *   aligned on the clock; a bucket leaves the window ten widths after it
 *   began, so a call counts for between `0.9 · windowMs` and `windowMs`. It trips
 *   when the window holds at least `minimumCalls` calls and
 *   `failures * 100 / calls >= failureRateThreshold`.
 *
 * @example
 * ```typescript
 * const window = createBreakerWindow(
 *   { failureRateThreshold: 50, minimumCalls: 20, windowMs: 10_000, resetTimeoutMs: 5_000 },
 *   () => performance.now(),
 * );
 * window.recordSuccess();
 * const tripped = window.recordFailure();
 * ```
 * @param policy - The breaker policy
 * @param now - A monotonic clock in milliseconds
 * @returns The window
 * @throws {RangeError} When the policy is invalid
 * @since 0.14.0
 */
export function createBreakerWindow(
  policy: CircuitBreakerPolicy,
  now: () => number,
): IBreakerWindow {
  const renamed = renamedBreakerKeyError(policy);
  if (renamed !== null) throw renamed;
  // Each field is read exactly once, into a plain object that is both checked
  // and used: a getter cannot pass the check and then return something else.
  const snapshot = {
    threshold: policy.threshold,
    failureRateThreshold: policy.failureRateThreshold,
    minimumCalls: policy.minimumCalls,
    windowMs: policy.windowMs,
    resetTimeoutMs: policy.resetTimeoutMs,
  };
  const error = breakerFieldsRangeError(snapshot as CircuitBreakerPolicy);
  if (error !== null) {
    throw error;
  }
  if (snapshot.threshold !== undefined) {
    return countWindow(
      {
        threshold: snapshot.threshold,
        windowMs: snapshot.windowMs,
        resetTimeoutMs: snapshot.resetTimeoutMs,
      },
      now,
    );
  }
  return rateWindow(
    {
      failureRateThreshold: snapshot.failureRateThreshold as number,
      minimumCalls: snapshot.minimumCalls as number,
      windowMs: snapshot.windowMs,
      resetTimeoutMs: snapshot.resetTimeoutMs,
    },
    now,
  );
}

/**
 * How a circuit breaker records one rejected call.
 *
 * - `'failure'`: counts against the service
 * - `'success'`: the service answered, so on the rate arm the call belongs to
 *   the total
 * - `'ignore'`: says nothing about the service, so nothing is recorded
 *
 * @since 0.15.0
 */
export type BreakerOutcome = 'failure' | 'success' | 'ignore';

/**
 * What {@linkcode breakerOutcomeOf} may consult besides the error.
 *
 * @since 0.15.0
 */
export interface BreakerOutcomeContext {
  /** The signal the caller handed to this call. */
  readonly signal?: AbortSignal | undefined;
  /** The policy's `isFailure`; see {@linkcode CircuitBreakerPolicy}. */
  readonly isFailure?: ((error: unknown) => boolean) | undefined;
  /** Reads what `isFailure` returned, from `callbackAnswers`. */
  readonly answers?: Pick<CallbackAnswers, 'yesNo'> | undefined;
}

/** The global key of `HTTP_STATUS_HINT`, repeated because this module imports nothing. */
const STATUS_HINT_KEY = Symbol.for('setu.http.status-hint');

/** The `name` of the error a guarded outbound request is refused with. */
const OUTBOUND_REFUSAL_NAME = 'OutboundRequestRefusedError';

/** Refusals of a guarded request made after the service had answered. */
const REFUSALS_AFTER_AN_ANSWER: ReadonlySet<unknown> = new Set(['redirect', 'response-too-large']);

/**
 * gRPC codes with which a service answers that the request was wrong, the
 * counterparts of a 4xx status: InvalidArgument, NotFound, AlreadyExists,
 * PermissionDenied, ResourceExhausted, FailedPrecondition, Aborted, OutOfRange
 * and Unauthenticated.
 */
const GRPC_REQUEST_CODES: ReadonlySet<unknown> = new Set([3, 5, 6, 7, 8, 9, 10, 11, 16]);

/** The gRPC code of a cancelled call. */
const GRPC_CANCELED = 1;

/** The numeric status an error carries: `statusCode`, `status`, then the `common` status hint. */
function statusOf(error: object): number | undefined {
  const fields = error as {
    readonly statusCode?: unknown;
    readonly status?: unknown;
    readonly [STATUS_HINT_KEY]?: { readonly status?: unknown } | null;
  };
  for (const read of [
    (): unknown => fields.statusCode,
    (): unknown => fields.status,
    (): unknown => fields[STATUS_HINT_KEY]?.status,
  ]) {
    const status = read();
    if (typeof status === 'number' && Number.isFinite(status)) return status;
  }
  return undefined;
}

/**
 * The outcome of a call that names a cancellation: `'ignore'` for a caller that
 * left, `'failure'` for a time limit. `fetch` rejects with the `TimeoutError`
 * itself; `node:http` and Connect reject with an error of their own that has it
 * as the `cause`.
 */
function cancelledOutcome(error: object, signal: AbortSignal | undefined): BreakerOutcome {
  const timedOut =
    (signal?.aborted === true && nameOf(signal.reason) === 'TimeoutError') ||
    nameOf((error as { readonly cause?: unknown }).cause) === 'TimeoutError';
  return timedOut ? 'failure' : 'ignore';
}

/** The outcome an error's own fields state, or `undefined` when they state none. */
function outcomeFromFields(
  error: object,
  signal: AbortSignal | undefined,
): BreakerOutcome | undefined {
  const { name } = error as { readonly name?: unknown };
  if (name === 'AbortError') return cancelledOutcome(error, signal);
  let answered = false;
  if (name === OUTBOUND_REFUSAL_NAME) {
    let reason: unknown;
    try {
      reason = (error as { readonly reason?: unknown }).reason;
    } catch {
      return 'ignore';
    }
    if (!REFUSALS_AFTER_AN_ANSWER.has(reason)) return 'ignore';
    answered = true;
  }
  if (name === 'ConnectError') {
    const { code } = error as { readonly code?: unknown };
    if (code === GRPC_CANCELED) return cancelledOutcome(error, signal);
    return GRPC_REQUEST_CODES.has(code) ? 'success' : 'failure';
  }
  try {
    const status = statusOf(error);
    if (status !== undefined && status >= 500) return 'failure';
    if (answered || (status !== undefined && status >= 300)) return 'success';
  } catch {
    // A status that throws when it is read is none.
    return answered ? 'success' : undefined;
  }
  return undefined;
}

/** The outcome without an `isFailure` of the policy. */
function defaultOutcome(error: unknown, signal: AbortSignal | undefined): BreakerOutcome {
  if (signal?.aborted === true && nameOf(signal.reason) !== 'TimeoutError') return 'ignore';
  if (typeof error !== 'object' || error === null) return 'failure';
  try {
    return outcomeFromFields(error, signal) ?? 'failure';
  } catch {
    return 'failure';
  }
}

/** The `name` of a value, or `undefined` when it has none that can be read. */
function nameOf(value: unknown): unknown {
  try {
    return (value as { readonly name?: unknown } | null | undefined)?.name;
  } catch {
    return undefined;
  }
}

/**
 * Decides how a circuit breaker records a rejected call. The resilience
 * plugin's breaker and the SDK client's breaker both use this one rule.
 *
 * Without `isFailure`:
 *
 * - The caller left (its `signal` aborted, or the error is an `AbortError` or a
 *   gRPC `Canceled`): `'ignore'`. A time limit does not count as leaving: a
 *   signal or an error's `cause` that is a `TimeoutError`, as
 *   `AbortSignal.timeout()` gives, is a `'failure'`.
 * - The service answered that the request was wrong (a status from 300 to 499,
 *   or the matching gRPC code such as `NotFound`): `'success'`.
 * - A guarded request was refused before it was sent: `'ignore'`. Refused after
 *   the answer: by the answer's status.
 * - Everything else, a status from 500 on included: `'failure'`.
 *
 * With `isFailure`, `true` is a `'failure'` whatever the error, and `false` is
 * never one. An answer that is no boolean, or a throw, falls back to the rule
 * above.
 *
 * @example
 * ```typescript
 * breakerOutcomeOf(Object.assign(new Error('missing'), { status: 404 })); // 'success'
 * breakerOutcomeOf(new TypeError('fetch failed')); // 'failure'
 * ```
 * @param error - What the call rejected with
 * @param context - The caller's signal and the policy's own filter
 * @returns How to record the call
 * @since 0.15.0
 */
export function breakerOutcomeOf(
  error: unknown,
  context: BreakerOutcomeContext = {},
): BreakerOutcome {
  const { isFailure, answers } = context;
  const outcome = defaultOutcome(error, context.signal);
  if (isFailure === undefined) return outcome;
  let answer: unknown;
  try {
    answer = isFailure(error);
  } catch (thrown) {
    // The caller must still receive the call's own error. A thrown boolean is no answer.
    answer = typeof thrown === 'boolean' ? undefined : thrown;
  }
  const byDefault = outcome === 'failure';
  const counts =
    typeof answer === 'boolean' ? answer : (answers?.yesNo(answer, byDefault) ?? byDefault);
  if (counts) return 'failure';
  return byDefault ? 'success' : outcome;
}
