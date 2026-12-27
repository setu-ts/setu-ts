# @setu-ts/scheduler-plugin — timed and recurring background jobs

**Add it:** `setu add scheduler` adds it and wires `SchedulerPlugin()` in a recognized functional
config. It provides `CAPABILITIES.SCHEDULER` (`IScheduler`).

## Send a nightly report

With mail configured, put this in `setu.config.ts`:

```ts
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IMailer } from '@setu-ts/common';

export const scheduler = SchedulerPlugin({
  jobs: [(services) => ({
    trigger: 'cron', name: 'nightly-report', expression: '0 2 * * *', timeZone: 'Europe/Berlin',
    handler: async () => {
      await services.get<IMailer>(CAPABILITIES.MAIL).send({
        to: 'ops@example.com', subject: 'Daily report', text: 'Report ready',
      });
    },
  })],
});
```

## Schedule one delayed follow-up

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IScheduler } from '@setu-ts/common';

const scheduler = ctx.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
await scheduler.delay('warmup', 5000, () => { console.log('Warmup due'); });
```

## Behaviour the types do not show

- Five-field cron uses the job or plugin `timeZone` (IANA, default UTC). The old timezone spelling
  throws. Use `CRON_PRESETS.EVERY_DAY_AT_2AM` for a named expression.
- Cron fields take lists, ranges and steps: `1-5,10`, `8-18/2`.
- Jobs are process-local, not durable. Without a distributed lock, each replica runs its own copy.
  On Workers, registration throws `SchedulerUnavailableError`.
- `jobs` entries use cron, every or delay triggers. Intervals and delays are milliseconds.
- Reusing a scheduled name rejects. `pause` preserves configuration; resuming a delayed job re-arms
  its full original delay.
- Job factories resolve at startup. For classes, use `@Cron`, `@Every` or `@Delay` from
  @setu-ts/decorator-plugin.

## Other options

- Imperative: `scheduler.cron(name, expression, handler)`, `every` or `delay`. `getNextRun` returns
  epoch milliseconds.
- `distributedLock: { enabled: true, storage: 'redis', url }` enables cross-process locking;
  `client: nodeRedisClient(url)` in place of `url` uses node-redis.
  `setu add scheduler --lock redis` wires it on the Redis URL through the project's Redis client.
  You close a client you pass in.
- `drainTimeoutMs` (default 5000, `0` off) is how long `app.stop()` waits for running jobs; after
  that they are left running, not cancelled.
- The 4th argument takes `data`, `retry: { limit, delay, backoff }` and, for cron, `timeZone`;
  `behaviors` wraps all handlers and `diagnostics` observes an explicit job allowlist.
