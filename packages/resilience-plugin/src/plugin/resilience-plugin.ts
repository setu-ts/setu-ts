/**
 * Resilience plugin factory.
 *
 * Creates a plugin that registers a {@link ResilienceService} under
 * `CAPABILITIES.RESILIENCE` (`'resilience'`).
 *
 * @module
 */
import type { IPlugin, IResilienceService } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import type { ResiliencePluginOptions } from '../interfaces/index.ts';
import { readResilienceOptions, ResilienceService } from '../services/resilience-service.ts';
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
 * @throws {RangeError} At construction for an invalid defaultBulkhead, defaultRetry or defaultCircuitBreaker
 * @returns A plugin registering an `IResilienceService` under `'resilience'`
 *
 * @example
 * ```typescript
 * app.register(ResiliencePlugin({
 *   defaultCircuitBreaker: { threshold: 5, windowMs: 10_000, resetTimeoutMs: 30_000 },
 *   defaultRetry: { limit: 3, delayMs: 100, backoff: 'exponential' },
 *   defaultBulkhead: { maxConcurrent: 10, maxQueue: 20 },
 * }));
 * ```
 * @since 0.1.0
 */
export function ResiliencePlugin(options?: ResiliencePluginOptions): IPlugin {
  const defaults = readResilienceOptions(options);
  return {
    name: 'resilience-plugin',
    version: VERSION,
    provides: [CAPABILITIES.RESILIENCE],
    priority: 500,

    register(ctx) {
      const service = new ResilienceService(ctx.runtime, defaults, ctx.logger);
      ctx.services.register<IResilienceService>(CAPABILITIES.RESILIENCE, service);
    },
  };
}
