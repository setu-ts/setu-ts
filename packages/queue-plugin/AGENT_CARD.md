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

- `add` returns the ID. `delayMs` delays eligibility. `priority` runs higher values first (0–9, SQS,
  Workers and Redis without scripting refuse positive values).
- An empty queue is polled every `pollIntervalMs` (1000 ms), so tests must wait.
- Processor `options` set concurrency (default 1), callbacks and limits.
- `job.attempts` starts at 1. Throws retry; `onFailed` runs after the last attempt.
- `retryDelayMs`: ms or a function of the attempt.
- `timeoutMs` bounds each attempt. An enqueue override wins. Pass `job.signal` to cancellable work,
  aborted at the timeout and before the shutdown drain ends.
- Await `job.updateProgress` (0–100 or JSON up to 4 KiB). `onProgress(job, progress)` observes it;
  `onCompleted(job, result)` gets the result.

## Options

- `adapter`: memory, redis or rabbitmq (`url`), sqs (`sqs`); node-redis uses `client`. Close a
  client you pass in yourself, after `app.stop()` (`fromNodeRedis(() => ...)` is closed for you).
- Payloads are stored as JSON, in memory too: a `Date` arrives as a string.
- SQS consumed names require `deadLetterQueues[name]` (URL or false) or a redrive policy. One
  standard queue per name, never `.fifo`.
- Memory and Redis with scripting support `limiter: { max, durationMs }` per job name and
  `getJob(name, id)` for state, progress and results. Records carry no owner: check the caller.
- `results` sets record limits and retention; false disables it. RabbitMQ/SQS refuse it. Unsupported
  reads throw `JobStateUnavailableError` from @setu-ts/common. A RabbitMQ .ready queue without
  x-max-priority: 9 is refused (`RabbitMqQueueRefusedError`): empty it with the old version, delete
  it, restart.
- `schedule` adds recurring jobs; `behaviors` wraps processors.
