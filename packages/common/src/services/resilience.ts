/**
 * Resilience contracts, fulfilled by the ResiliencePlugin under
 * `CAPABILITIES.RESILIENCE`.
 *
 * @module
 */

/**
 * Circuit breaker states.
 *
 * - `closed` — calls flow normally; failures are counted
 * - `open` — calls fail fast without invoking the target
 * - `half-open` — a trial call probes whether the target recovered
 *
 * @since 0.1.0
 */
export type CircuitState = 'closed' | 'open' | 'half-open';

/**
 * A call protected by the resilience patterns.
 *
 * The `signal` is aborted when the attempt is cancelled — on a `timeoutMs`
 * deadline, or when the caller aborts the signal it passed to the
 * {@linkcode HardenedCall}. A call that forwards the signal to the I/O it
 * performs (`fetch(url, { signal })`, an abortable driver) is genuinely
 * cancelled; a call that ignores it still runs to completion, and only the
 * caller's `await` rejects.
 *
 * Declaring the parameter does not oblige an implementation to accept it: a
 * zero-argument `() => Promise<T>` remains assignable here, so callers written
 * against the pre-cancellation signature continue to type-check unchanged.
 *
 * @typeParam T - The call's result type
 * @param signal - Aborted when this attempt is cancelled
 * @since 0.2.0
 */
export type ResilientCall<T> = (signal: AbortSignal) => Promise<T>;

/**
 * The hardened callable returned by {@linkcode IResilienceService.wrap}.
 *
 * The signal is optional: `guarded()` behaves exactly as before, while
 * `guarded(signal)` additionally lets the caller cancel from outside — the
 * outer abort propagates into the protected call, stops the retry loop, and
 * rejects a waiter still queued behind the bulkhead.
 *
 * @typeParam T - The call's result type
 * @param signal - Optional caller-owned signal that cancels the whole call
 * @since 0.2.0
 */
export type HardenedCall<T> = (signal?: AbortSignal) => Promise<T>;

/**
 * A reusable resilience policy returned by {@linkcode IResilienceService.policy}.
 *
 * One policy holds one resolved pattern chain — ONE circuit breaker, ONE
 * bulkhead and ONE retry policy — and every {@linkcode execute} runs its call
 * through that shared state, so calls with per-request arguments accumulate
 * breaker and bulkhead state across requests instead of each starting fresh.
 * Two separate {@linkcode IResilienceService.policy} calls never share state.
 *
 * @since 0.14.0
 */
export interface IResiliencePolicy {
  /**
   * Runs `fn` through this policy's shared pattern chain.
   *
   * The result type is per invocation: one policy can guard calls of
   * different shapes. The call's arguments travel in its closure — hand them
   * to `fn` — and the optional `signal` cancels the whole call exactly as
   * {@linkcode HardenedCall}'s does.
   *
   * @typeParam T - This call's result type
   * @param fn - The protected call, handed the current attempt's signal
   * @param signal - Optional caller-owned signal that cancels the whole call
   * @returns The call's result
   */
  execute<T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T>;
}

/**
 * Circuit breaker protecting calls to an unreliable dependency.
 *
 * @example
 * ```typescript
 * const result = await breaker.execute(() => externalApi.fetchRates());
 * ```
 * @since 0.1.0
 */
export interface ICircuitBreaker {
  /** The current circuit state. */
  readonly state: CircuitState;
  /**
   * Executes a call through the breaker.
   *
   * @typeParam T - The call's result type
   * @param fn - The protected call, handed the cancellation signal for this
   * attempt
   * @returns The call result
   * @throws {Error} Fails fast when the circuit is open; otherwise
   * propagates the call's own error
   */
  execute<T>(fn: ResilientCall<T>): Promise<T>;
}

/**
 * Backoff strategy applied to a {@linkcode RetryPolicy}'s base delay.
 *
 * - `fixed` — the delay is constant across attempts
 * - `exponential` — the delay doubles each attempt (`delay · 2^(attempt-1)`)
 *
 * Named distinctly from the scheduler's `SchedulerBackoff` to avoid a barrel
 * collision.
 *
 * @since 0.1.0
 */
export type BackoffStrategy = 'fixed' | 'exponential';

/**
 * Count arm of {@linkcode CircuitBreakerPolicy}: the breaker trips when
 * `threshold` failures fall within the rolling `windowMs` window.
 *
 * @since 0.14.0
 */
export interface CircuitBreakerCountPolicy {
  /**
   * Failures within the `windowMs` window that trip the breaker open. A
   * positive safe integer.
   */
  readonly threshold: number;
  /**
   * Rolling failure window in milliseconds of the monotonic clock. Each
   * failure is timestamped exactly and dropped once it is `windowMs` old.
   * Finite, greater than `0` and at most `2147483647`.
   */
  readonly windowMs: number;
  /**
   * Cooldown in milliseconds before an open breaker moves to half-open.
   * Finite, `0` to `2147483647`. While a half-open trial runs, other calls
   * are refused until that trial is older than this — or, when it is `0`,
   * older than the rolling `windowMs`; the next call then becomes the new
   * trial, and a replaced trial closes a breaker that is still half-open when it
   * succeeds and changes nothing when it fails.
   */
  readonly resetTimeoutMs: number;
  /**
   * Decides which rejections count as failures of the service. Return `true`
   * to count one and `false` to leave it out.
   *
   * Without it, every rejection counts except an error with a 4xx status (or
   * the matching gRPC code, such as `NotFound`) and a call whose caller left.
   * `() => true` counts every rejection. The breaker reads the answer at once,
   * so a promise is refused with a warning and the default rule decides.
   *
   * @since 0.15.0
   */
  readonly isFailure?: (error: unknown) => boolean;
  /** Not part of the count arm: setting it with `threshold` is refused. */
  readonly failureRateThreshold?: never;
  /** Not part of the count arm: setting it with `threshold` is refused. */
  readonly minimumCalls?: never;
}

/**
 * Rate arm of {@linkcode CircuitBreakerPolicy}: the breaker trips when the
 * window holds at least `minimumCalls` calls and at least
 * `failureRateThreshold` percent of them failed.
 *
 * @since 0.14.0
 */
export interface CircuitBreakerRatePolicy {
  /**
   * Percent of the calls in the window that must be failures for the breaker
   * to trip, compared with `>=`. Finite, `1` to `100`.
   */
  readonly failureRateThreshold: number;
  /**
   * Calls (successes and failures) the window must hold before the rate is
   * checked. A positive safe integer.
   */
  readonly minimumCalls: number;
  /**
   * Rolling window in milliseconds of the monotonic clock, kept as ten buckets
   * of `windowMs / 10` ms, so a call counts for between `0.9 · windowMs` and
   * `windowMs` after it was recorded. Finite, `10` to `2147483647`.
   */
  readonly windowMs: number;
  /**
   * Cooldown in milliseconds before an open breaker moves to half-open.
   * Finite, `0` to `2147483647`. While a half-open trial runs, other calls
   * are refused until that trial is older than this — or, when it is `0`,
   * older than the rolling `windowMs`; the next call then becomes the new
   * trial, and a replaced trial closes a breaker that is still half-open when it
   * succeeds and changes nothing when it fails.
   */
  readonly resetTimeoutMs: number;
  /**
   * Decides which rejections count as failures of the service. Return `true`
   * to count one and `false` to leave it out.
   *
   * Without it, every rejection counts except an error with a 4xx status (or
   * the matching gRPC code, such as `NotFound`) and a call whose caller left.
   * `() => true` counts every rejection. The breaker reads the answer at once,
   * so a promise is refused with a warning and the default rule decides.
   *
   * @since 0.15.0
   */
  readonly isFailure?: (error: unknown) => boolean;
  /** Not part of the rate arm: setting it with a rate field is refused. */
  readonly threshold?: never;
}

/**
 * Circuit breaker policy consumed by the ResiliencePlugin's breaker pattern
 * and the SDK client's per-origin breaker.
 *
 * Either the count arm ({@linkcode CircuitBreakerCountPolicy}, `threshold`
 * failures within `windowMs`) or the rate arm
 * ({@linkcode CircuitBreakerRatePolicy}, `failureRateThreshold` percent of at
 * least `minimumCalls` calls within `windowMs`). A policy holding fields of
 * both arms, or of neither, is refused by `breakerPolicyRangeError`. Narrow
 * with `policy.threshold !== undefined`; `'threshold' in policy` does not
 * narrow this union.
 *
 * @since 0.1.0
 */
export type CircuitBreakerPolicy = CircuitBreakerCountPolicy | CircuitBreakerRatePolicy;

/**
 * Retry policy consumed by the ResiliencePlugin's retry pattern.
 *
 * Named distinctly from the scheduler's `RetryOptions` to avoid a barrel
 * collision.
 *
 * @since 0.1.0
 */
export interface RetryPolicy {
  /** Maximum total attempts (`1` = a single attempt, no retry). */
  readonly limit: number;
  /** Base backoff delay in milliseconds. */
  readonly delayMs: number;
  /** Backoff strategy applied to `delayMs`. */
  readonly backoff: BackoffStrategy;
  /**
   * Jitter applied to the computed backoff: `'full'` draws a whole number of
   * milliseconds uniformly from 0 through `Math.floor` of the capped backoff,
   * `'none'` waits the computed delay exactly. Defaults to `'full'` for `'exponential'` and `'none'` for
   * `'fixed'`.
   *
   * @since 0.14.0
   */
  readonly jitter?: 'none' | 'full';
  /**
   * Cap on the computed base backoff before jitter, in milliseconds; a
   * full-jitter delay is a whole number of milliseconds at or below it. Unset means the longest delay a runtime timer
   * honours (`2147483647` ms). Finite, `0` to `2147483647`; a larger or
   * non-finite value is refused with a `RangeError`.
   *
   * @since 0.14.0
   */
  readonly maxDelayMs?: number;
  /**
   * Decides whether a failed attempt is retried. A boolean or a promise of a
   * boolean is accepted. Only `true` repeats the call. Defaults to retrying
   * everything except an aborted call and an error carrying a 4xx status
   * other than 408, 425 and 429. The `common` retry hint is read first — a
   * hinted 503 is not retried and a hinted 404 is — then a numeric
   * `statusCode`, a numeric `status`, and the `common` status hint.
   *
   * @since 0.14.0
   */
  readonly retryOn?: (error: unknown) => boolean | Promise<boolean>;
}

/**
 * Bulkhead policy consumed by the ResiliencePlugin's bulkhead pattern.
 *
 * Both bounds take `Infinity` as "no limit". Any other value outside the
 * range below is refused with a `RangeError` at `wrap()` or `policy()`, and at plugin
 * construction for the plugin's `defaultBulkhead`.
 *
 * @since 0.1.0
 */
export interface BulkheadPolicy {
  /**
   * Maximum concurrent in-flight executions. A safe integer of at least `1`,
   * or `Infinity`. On Cloudflare Workers more can run while calls are queued.
   */
  readonly maxConcurrent: number;
  /**
   * Maximum queued executions once concurrency is saturated. Defaults to `0`.
   * A safe integer of at least `0`, or `Infinity`.
   */
  readonly maxQueue?: number;
}

/**
 * Options selecting which resilience patterns wrap a protected call.
 *
 * For `circuitBreaker`, `retry`, and `bulkhead`, `true` uses the plugin's
 * matching `default*` policy and an absent/`false` value disables that layer.
 * A `circuitBreaker` or `bulkhead` object overrides per call to `wrap` or
 * `policy`; a `retry`
 * object is a PARTIAL policy MERGED over the plugin's `defaultRetry` — with
 * no default configured it must carry `limit` and `delayMs` itself. `timeoutMs`
 * is a millisecond deadline bounding each attempt.
 *
 * @since 0.1.0
 */
export interface WrapOptions {
  /** Circuit breaker layer: `true` uses the default, a policy overrides. */
  readonly circuitBreaker?: boolean | CircuitBreakerPolicy;
  /** Retry layer: `true` uses the default, a partial policy merges over it. */
  readonly retry?: boolean | Partial<RetryPolicy>;
  /**
   * Per-attempt timeout in milliseconds; absent disables the timeout layer.
   * Finite, greater than `0` and at most `2147483647`; `wrap()` and `policy()`
   * refuse any other value with a `RangeError`.
   */
  readonly timeoutMs?: number;
  /** Bulkhead layer: `true` uses the default, a policy overrides. */
  readonly bulkhead?: boolean | BulkheadPolicy;
}

/**
 * Resilience service registered under `CAPABILITIES.RESILIENCE`.
 *
 * @example
 * ```typescript
 * const resilience = ctx.services.get<IResilienceService>(CAPABILITIES.RESILIENCE);
 * const guarded = resilience.wrap((signal) => fetch(url, { signal }), {
 *   circuitBreaker: true,
 *   retry: { limit: 3, delayMs: 100, backoff: 'exponential' },
 *   timeoutMs: 2000,
 * });
 * const rates = await guarded();
 *
 * // A call that ignores the signal is still accepted, unchanged.
 * const legacy = resilience.wrap(() => externalApi.fetchRates(), { timeoutMs: 2000 });
 *
 * // The caller may also cancel from outside.
 * const controller = new AbortController();
 * const pending = guarded(controller.signal);
 * controller.abort();
 *
 * // Per-request arguments: hoist a policy — resilience.policy(options) — and call execute per request.
 * ```
 * @since 0.1.0
 */
export interface IResilienceService {
  /**
   * Wraps `fn` with the selected patterns and returns a hardened callable that
   * reuses one shared pattern chain across invocations, so circuit-breaker and
   * bulkhead state persist across calls. For a call whose arguments change per
   * request, hoist a {@linkcode IResilienceService.policy} instead and run it
   * with `execute`.
   *
   * Each attempt is handed an {@linkcode AbortSignal}. The `timeoutMs` layer
   * aborts it with a `TimeoutError` when the deadline elapses, so a call that
   * forwards the signal to its I/O is genuinely cancelled rather than left
   * running in the background. An outer signal passed to the returned callable
   * is linked into every layer: it stops the retry loop between attempts and
   * rejects a call still queued behind the bulkhead.
   *
   * @typeParam T - The protected call's result type
   * @param fn - The protected call, handed the cancellation signal for the
   * current attempt
   * @param options - Which patterns to apply and their policies
   * @returns A hardened callable accepting an optional caller-owned signal
   */
  wrap<T>(fn: ResilientCall<T>, options?: WrapOptions): HardenedCall<T>;

  /**
   * Builds the pattern chain once and returns a reusable
   * {@linkcode IResiliencePolicy}: every `execute` shares ONE breaker,
   * bulkhead and retry policy, the result type is per call, and the call's
   * arguments travel in its closure. Validation and error classes are the
   * same as {@linkcode IResilienceService.wrap}'s, raised at `policy()` time;
   * the timeout, retry and missing-default refusals name `resilience.policy`
   * where `wrap`'s name `resilience.wrap`.
   *
   * @example
   * ```typescript
   * const billingPolicy = resilience.policy({ circuitBreaker: true, retry: true, timeoutMs: 2000 });
   * // per request:
   * const quote = await billingPolicy.execute((signal) => billing.quote({ items }, { signal }));
   * ```
   * @param options - Which patterns to apply and their policies
   * @returns A policy whose `execute` runs calls through the shared chain
   * @throws {RangeError} When the selected timeout, retry, circuit-breaker,
   * or bulkhead policy is invalid
   * @throws {Error} When a pattern is requested as `true` with no matching
   * `default*` policy configured on the plugin, or a retry object is given
   * with no `defaultRetry` and without `limit` and `delayMs` of its own
   * @since 0.14.0
   */
  policy(options?: WrapOptions): IResiliencePolicy;
}
