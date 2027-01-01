/**
 * `@Retryable(policy?)` — runs the decorated method under the resilience
 * service's retry pattern.
 *
 * The decorator records its policy with `mutateMethod` (for `DecoratorPlugin`'s
 * binding pass and its start-time provider walk) AND returns a replacement
 * method. The replacement resolves `CAPABILITIES.RESILIENCE` on the instance's
 * binding and calls the SAME `resilience.wrap(fn, { retry })()` an application
 * calls by hand, so both entry points merge in one place: the partial policy
 * merges over the plugin's `defaultRetry` in `ResilienceService#resolveRetry`,
 * with `RetryPolicy`'s own names (`limit`, `delayMs`, `backoff`, `jitter`,
 * `maxDelayMs`, `retryOn`) — no second vocabulary.
 *
 * Only methods returning a `Promise` can be decorated — a type error
 * otherwise. The provider is resolved on the first call through the binding
 * and cached on it; a missing `ResiliencePlugin` is refused at start by
 * `assertDecoratedCapabilities`, before any call.
 *
 * @module
 * @since 0.14.0
 */
import '../metadata/symbol-metadata.ts';

import type { IResilienceService, RetryPolicy, WrapOptions } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

import { rejectably, requireBinding } from '../metadata/method-binding.ts';
import type { InterceptingMethodDecorator } from '../metadata/method-binding.ts';
import { defer } from '../metadata/pending.ts';
import { requireDecoratorMetadata } from '../metadata/symbol-metadata.ts';

/**
 * Declares that a method retries failed attempts under the resilience
 * service's retry pattern: the wait between attempts comes from the policy's
 * cap, growth and jitter, and a failed attempt is retried unless the policy's
 * `retryOn` or the default predicate says otherwise. The default reads the
 * `common` retry hint first — a hinted 503 is not retried, a hinted 404 is —
 * then a numeric `statusCode`, a numeric `status`, and the `common` status
 * hint, refusing a 4xx other than 408, 425 and 429.
 *
 * @param policy - The partial retry policy, merged over the plugin's
 *   `defaultRetry`; with no default configured it must carry `limit` and
 *   `delayMs` itself. OMITTED (a bare `@Retryable()`), the replacement passes
 *   `retry: true` — the plugin's `defaultRetry` — so a provider written to
 *   the older `boolean | RetryPolicy` contract still sees a valid value.
 * @returns A standard method decorator; the method must return a `Promise`
 * @throws {Error} At start, when no `CAPABILITIES.RESILIENCE` provider is
 *   registered or its provider has no `wrap` function; also when
 *   `@Retryable` is applied twice to one method
 * @throws {DecoratedMethodUnboundError} As a rejection, when the method is
 *   called on an instance `DecoratorPlugin` never built
 * @example
 * ```typescript
 * import { CAPABILITIES } from '@setu-ts/common';
 * import type { IResilienceService } from '@setu-ts/common';
 * import { DecoratorPlugin, Injectable, Inject, Retryable } from '@setu-ts/decorator-plugin';
 * import { createApplication } from '@setu-ts/kernel';
 * import { ResiliencePlugin } from '@setu-ts/resilience-plugin';
 * import { RuntimePlugin } from '@setu-ts/runtime';
 *
 * @Injectable()
 * @Inject(CAPABILITIES.RESILIENCE)
 * class Rates {
 *   constructor(readonly resilience: IResilienceService) {}
 *
 *   @Retryable({ maxDelayMs: 1500 })
 *   async fetch(): Promise<string> {
 *     const response = await fetch('https://rates.example.com/latest');
 *     if (!response.ok) throw Object.assign(new Error('Rates request failed'), { status: response.status });
 *     return response.text();
 *   }
 * }
 *
 * const app = createApplication({
 *   plugins: [
 *     RuntimePlugin(),
 *     ResiliencePlugin({ defaultRetry: { limit: 3, delayMs: 100, backoff: 'exponential' } }),
 *     DecoratorPlugin({ services: [Rates] }),
 *   ],
 * });
 * await app.start();
 * ```
 * @since 0.14.1
 */
export function Retryable(policy?: Partial<RetryPolicy>): InterceptingMethodDecorator {
  // A bare `@Retryable()` passes `retry: true` — the plugin's `defaultRetry`
  // — so a provider written to the older `boolean | RetryPolicy` contract
  // still sees a valid value; an argument passes the partial as given. The
  // same value is recorded for the start-time walk, so the probe validates
  // exactly what the replacement will pass.
  const retry: WrapOptions['retry'] = policy === undefined ? true : policy;
  return <This, Args extends unknown[], R>(
    original: (this: This, ...args: Args) => Promise<R>,
    context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Promise<R>>,
  ): ((this: This, ...args: Args) => Promise<R>) => {
    const handler = String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      store.mutateMethod(target, handler, (meta) => {
        // Every application is recorded in order, so the start walk can
        // refuse a SECOND @Retryable on the same method.
        meta.retryable = [...(meta.retryable ?? []), retry];
      });
    });
    return function (this: This, ...args: Args): Promise<R> {
      // The binding and capability refusals are rejections, never
      // synchronous throws.
      return rejectably((): Promise<R> => {
        const binding = requireBinding(this, handler);
        const resilience = binding.capability(CAPABILITIES.RESILIENCE) as IResilienceService;
        return resilience.wrap(() => original.apply(this, args), { retry })();
      });
    };
  };
}
