/**
 * Resilience plugin factory.
 *
 * Creates a plugin that registers a {@link ResilienceService} under
 * `CAPABILITIES.RESILIENCE` (`'resilience'`).
 *
 * @module
 */
import type { IPlugin, IResilienceService } from '@setu-ts/common';
import { breakerPolicyRangeError } from '@setu-ts/common';
import type { ResiliencePluginOptions } from '../interfaces/index.ts';
import { ResilienceService } from '../services/resilience-service.ts';
import { validateBulkheadPolicy } from '../patterns/bulkhead.ts';
import { validateRetryPolicy } from '../patterns/retry.ts';
import { VERSION } from '../version.ts';

/**
 * Creates a resilience plugin.
 *
 * The plugin is pure and stateless at the plugin level: it holds no timers,
 * connections, or global state, so it registers no health indicator and no
 * `onClose` hook. Breaker/bulkhead state lives in each closure `wrap` returns
 * and each policy `policy` returns, and is garbage-collected with it.
 *
 * @param options - Default policies for `true`-valued `wrap` and `policy` fields
 * @throws {RangeError} During registration for an invalid defaultBulkhead, defaultRetry or defaultCircuitBreaker
 * @returns A plugin registering an `IResilienceService` under `'resilience'`
 *
 * @example
 * ```typescript
 * app.register(ResiliencePlugin({
 *   defaultCircuitBreaker: { threshold: 5, timeout: 10_000, resetTimeout: 30_000 },
 *   defaultRetry: { limit: 3, delay: 100, backoff: 'exponential' },
 *   defaultBulkhead: { maxConcurrent: 10, maxQueue: 20 },
 * }));
 * ```
 * @since 0.1.0
 */
export function ResiliencePlugin(options?: ResiliencePluginOptions): IPlugin {
  return {
    name: 'resilience-plugin',
    version: VERSION,
    provides: ['resilience'],
    priority: 500,

    register(ctx) {
      if (options?.defaultCircuitBreaker !== undefined) {
        const refusal = breakerPolicyRangeError(options.defaultCircuitBreaker);
        if (refusal !== null) throw refusal;
      }
      if (options?.defaultRetry !== undefined) {
        validateRetryPolicy(options.defaultRetry, 'ResiliencePlugin.defaultRetry');
      }
      if (options?.defaultBulkhead !== undefined) {
        validateBulkheadPolicy(options.defaultBulkhead, 'ResiliencePlugin.defaultBulkhead');
      }
      const service =
        options === undefined
          ? new ResilienceService(ctx.runtime)
          : new ResilienceService(ctx.runtime, options);
      ctx.services.register<IResilienceService>('resilience', service);
    },
  };
}
