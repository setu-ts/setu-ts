# @setu-ts/scheduler-plugin — timed and recurring background jobs

**Add it:** `setu add scheduler` adds it and wires `SchedulerPlugin()` in a recognized functional
config. It provides `CAPABILITIES.SCHEDULER` (`IScheduler`).

## Send a nightly report

With mail configured, put this registration in `setu.config.ts`:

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

- 5-field cron runs in the job's `timeZone`, else the plugin's, else UTC (IANA). On DST days a job
  whose minute and hour don't start with `*` runs once, a skipped time at the jump; others keep real
  time (see README).
- Jobs are process-local, not durable. Without a distributed lock, each replica runs its own copy.
  On Workers, registration throws `SchedulerUnavailableError`.
- `every` and `delay` take milliseconds. Recurring intervals align to epoch grid boundaries,
  including after resume; delayed jobs are removed after their fire completes.
- Reusing a scheduled name rejects. `pause` preserves configuration; resuming a delayed job re-arms
  its full original delay.
- Job factories resolve at `onInit`. A timed-out lock acquire skips that fire; `acquireTimeoutMs`
  defaults to 5000, `0` disables it.

## Other options

- `every` schedules a fixed interval; `pause`, `resume`, `remove` and `getNextRun` use the job name.
- `distributedLock: { enabled: true, storage: 'redis', url }` enables cross-process locking;
  `client: nodeRedisClient(url)` in place of `url` uses node-redis.
  `setu add scheduler --lock redis` wires it on the Redis URL through the project's Redis client.
- The 4th argument takes `data`, `retry: { limit, delay, backoff }` and, for cron, `timeZone`;
  `behaviors` wraps all handlers and `diagnostics` observes an explicit job allowlist.
