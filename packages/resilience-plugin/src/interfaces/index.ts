/**
 * Internal interfaces and types for the resilience plugin.
 *
 * This barrel is intentionally NOT exported from `src/index.ts` (except
 * `ResiliencePluginOptions`, which is re-exported there as public surface) —
 * the remaining seams are used only by resilience-plugin implementation files.
 *
 * @module
 */
import type { BulkheadPolicy, CircuitBreakerPolicy, RetryPolicy } from '@setu-ts/common';

/**
 * The timer subset of `IRuntimeServices` used by the retry and timeout
 * patterns. Injecting only this narrow seam keeps the patterns unit-testable
 * with a deterministic fake clock.
 */
export interface ITimers {
  /**
   * Schedules a one-shot callback.
   *
   * @param fn - Callback to invoke
   * @param ms - Delay in milliseconds
   * @returns A handle for `clearTimeout`
   */
  setTimeout(fn: () => void, ms: number): unknown;
  /**
   * Cancels a pending `setTimeout`.
   *
   * @param handle - The handle returned by `setTimeout`
   */
  clearTimeout(handle: unknown): void;
}

/**
 * Options passed to `ResiliencePlugin()`. Each `default*` policy is consumed
 * when a `wrap` or `policy` sets the matching field to `true`; a `wrap` or
 * `policy` requesting `true` with no matching default configured throws.
 *
 * @since 0.1.0
 */
export interface ResiliencePluginOptions {
  /**
   * Default circuit-breaker policy used when a `wrap` or `policy` sets
   * `circuitBreaker: true`. Count or failure-rate arm. Invalid policies throw a
   * `RangeError` during plugin registration and when selected by `wrap()` or
   * `policy()`, through the shared
   * breakerPolicyRangeError check. Fields of both arms are refused.
   */
  readonly defaultCircuitBreaker?: CircuitBreakerPolicy;
  /** Default policy for `retry: true` and the base for partial retry overrides. */
  readonly defaultRetry?: RetryPolicy;
  /** Default bulkhead policy used when a `wrap` or `policy` sets `bulkhead: true`. */
  readonly defaultBulkhead?: BulkheadPolicy;
}
