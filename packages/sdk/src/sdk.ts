/**
 * SDK factory: `createClient()`.
 *
 * Validates policy options, applies default timing, and wires everything into
 * the internal `HttpClient` class, returning it as `IHttpClient`.
 *
 * @module
 */

import type { ClientOptions, IHttpClient } from './http/contracts.ts';
import { HttpClient } from './http/http-client.ts';

/**
 * Create a configured HTTP client.
 *
 * Validates policy values at construction (the retry and circuit-breaker
 * checks are owned by `validateRetryPolicy` and common's
 * `breakerPolicyRangeError`, which `HttpClient` itself runs, so they hold
 * however the client is built):
 * - `retry.limit` is a positive safe integer
 * - `retry.delayMs` and `retry.maxRetryAfterMs` are finite, non-negative, and
 *   within the maximum timer delay
 * - the largest exponential retry delay remains finite and timer-safe
 * - `circuitBreaker` is one arm of `CircuitBreakerPolicy` with valid fields
 *   (a `RangeError` naming the field otherwise)
 * - `rateLimit.maxRequests >= 1` and `rateLimit.windowMs >= 1`
 *
 * Defaults `timing` to `createDefaultClientTiming()` when omitted.
 *
 * @param options - Client configuration.
 * @returns An `IHttpClient` instance.
 * @since 0.1.0
 */
export function createClient(options: ClientOptions): IHttpClient {
  return new HttpClient(options);
}
