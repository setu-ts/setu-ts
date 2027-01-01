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

- `add` returns the ID; `delayMs` delays; `priority` (0–9) runs higher first — SQS, Workers and
  Redis without scripting refuse above 0.
- One processor per job name: a second throws `DuplicateProcessorError`.
- The worker polls for eligible jobs every `pollIntervalMs` (default 1000 ms) and takes more as
  slots free up while jobs are waiting.
- `job.attempts` starts at 1. Throws retry; `onFailed` runs after the last attempt and can run
  twice: keep processors and `onFailed` safe to repeat.
- `timeoutMs` bounds each attempt. Pass on `job.signal`: it aborts at the timeout and before the
  shutdown drain ends.
- Await `job.updateProgress` (0–100 or JSON up to 4 KiB); `onProgress` observes it and
  `onCompleted(job, result)` gets the result.

## Options

- `adapter`: memory, redis or rabbitmq (`url`), sqs (`sqs`); node-redis uses `client`. Close an
  injected client after `app.stop()`, except `fromNodeRedis(() => ...)`.
- SQS consumed names require `deadLetterQueues[name]` (URL or false) or a redrive policy. One
  standard queue per name, never `.fifo`.
- Memory and Redis with scripting support `limiter: { max, durationMs }` per job name and
  `getJob(name, id)` for state, progress and results.
- `results` sets record limits; false disables it. RabbitMQ/SQS refuse it; reads throw
  `JobStateUnavailableError`. A RabbitMQ .ready queue without x-max-priority: 9 is refused
  (`RabbitMqQueueRefusedError`): empty it with the old version, delete it, restart.
- `addRecurring(name, data, { cron, id? })` keeps one schedule per `id` (default the job name); give
  a second schedule of one name its own `id`. RabbitMQ and SQS refuse it — use the scheduler plugin.
