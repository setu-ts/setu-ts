# @setu-ts/queue-plugin

**Add it:** `setu add queue` wires `QueuePlugin()`; provides `CAPABILITIES.QUEUE` (`IQueue`).

## Enqueue

```ts
import { CAPABILITIES, type IQueue, type IRouterApi } from '@setu-ts/common';

export function registerReceiptRoutes(router: IRouterApi): void {
  router.post('/orders/:id/receipt', {
    handler: async (ctx) => {
      const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);
      const id = await queue.add('receipt', { orderId: ctx.params.id! });
      return ctx.response.status(202).json({ id });
    },
  });
}
```

## Process

`setu g job receipt` writes and wires `src/jobs/receipt.job.ts`; fill its factory:

```ts
import type { IServiceRegistry } from '@setu-ts/common';
import type { QueueProcessorDefinition } from '@setu-ts/queue-plugin';

/** Shared with read-back routes. */
export const sentReceipts: string[] = [];

export function createReceiptJobProcessor(
  _services: IServiceRegistry,
): QueueProcessorDefinition<{ orderId: string }> {
  return {
    name: 'receipt',
    async processor(job) {
      sentReceipts.push(job.data.orderId);
    },
  };
}
```

## Behaviour

- `add` returns the ID; processing runs on a later poll (`pollIntervalMs`: 1000 ms). Memory is
  process-local; `delayMs` is ms.
- Factories resolve at `onInit`. Default concurrency is 1 per name.
- `job.attempts` starts at 1. Throws retry; `onFailed` runs only after the last attempt.
- `retryDelayMs`: function of the failed attempt or finite non-negative ms; omitted keeps backoff.
  Other values throw RangeError at construction. Results clamp to 0-2147483647; throwing/nonfinite
  results warn once and retry immediately.
- `stop` drains in the queue's `onStopping` hook up to `drainTimeoutMs` (default 10000 ms, `0` no
  wait); idle SQS polls abort. Adapters disconnect at `onClose`. Jobs past the bound redeliver,
  except on memory.
- `health.probeCacheMs`: 5000; `probeTimeoutMs`: 2000. Reserve outages warn once.

## Options

- `adapter`: memory, redis or rabbitmq (`url`), sqs (`sqs`); node-redis uses `client`.
- SQS consumed names need `deadLetterQueues[name]` (URL or false) or a redrive policy.
  `requestTimeoutMs`: 15000 (0 unbounded); `waitTimeSeconds`: 20 (0–20). Polls run independently per
  name and abort on disconnect. The QueueArn probe budgets
  `min(1500, floor(0.75 * health.probeTimeoutMs))` ms; missing queues and outages read down.
  `SnsPublisher` accepts `requestTimeoutMs`.
- `schedule` adds recurring jobs; `behaviors` wraps processors; `diagnostics` observes approved
  names.
