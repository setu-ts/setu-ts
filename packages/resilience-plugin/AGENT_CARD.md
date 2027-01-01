# @setu-ts/resilience-plugin — protect calls to unreliable services

**Add:** `setu add resilience` wires `ResiliencePlugin()`. Provides `CAPABILITIES.RESILIENCE`
(`IResilienceService`).

## Retry and limit an upstream HTTP call

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { HardenedCall, IResilienceService, IRouterApi } from '@setu-ts/common';

export function registerBillingRoutes(router: IRouterApi): void {
  let billing: HardenedCall<string> | undefined;
  router.get('/billing-status', {
    handler: async (ctx) => {
      billing ??= ctx.services.get<IResilienceService>(CAPABILITIES.RESILIENCE).wrap(
        async (signal) => {
          const response = await fetch('https://billing.example.com/status', { signal });
          if (!response.ok) throw new Error('Billing failed');
          return await response.text();
        },
        {
          retry: { limit: 3, delayMs: 100, backoff: 'exponential' },
          timeoutMs: 2000, bulkhead: { maxConcurrent: 8 },
        },
      );
      return ctx.response.text(await billing(ctx.signal));
    },
  });
}
```

## Behaviour

- Retry overrides merge into `defaultRetry`; exponential defaults to full jitter. A retry hint
  answers first: gRPC clients brand server answers and own final refusals, not resets, cancels,
  discovery misses or aborts. `maxDelayMs` caps base backoff; `retryOn` filters.
- Order: bulkhead → breaker → retry → timeout → function.
- Hoist `wrap`/`policy`; pass per-call arguments via `execute`.
- A breaker policy is a count or rate arm, not both.
- `retry.limit` counts total attempts (safe integer ≥1); delay is finite ≥0. Invalid policies throw
  at registration, `wrap` or `policy`. Times are ms; per-attempt timeout >0 and ≤2147483647.
- Breakers skip aborted calls and count final result after retries; an unrecovered timeout fails
  even if the function ignores abort and later resolves.
- Timeout aborts the attempt signal; I/O ignoring it runs on after rejection. Caller abort stops
  retries and queued work.
- A full bulkhead rejects; `maxQueue` defaults to 0; `maxConcurrent` safe integer ≥1, `maxQueue` ≥0
  or Infinity, anything else throws RangeError.

## Other options

- `retry: true`, `circuitBreaker: true` and `bulkhead: true` need matching `defaultRetry`,
  `defaultCircuitBreaker` and `defaultBulkhead` policies on `ResiliencePlugin`.
- Omitted/`false` disables it; breaker/bulkhead objects replace defaults.
- `TimeoutError`, `BulkheadFullError` and `CircuitOpenError` carry HTTP hints 504, 503 and 503.
