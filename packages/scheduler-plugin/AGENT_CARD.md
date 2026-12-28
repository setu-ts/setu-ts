# @setu-ts/scheduler-plugin — timed and recurring background jobs

**Add it:** `setu add scheduler` wires `SchedulerPlugin()` in a recognized functional config. It
provides `CAPABILITIES.SCHEDULER` (`IScheduler`).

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

## Behaviour the types do not show

- Five-field cron uses the job or plugin `timeZone` (IANA, default UTC). A job ignores the old
  timezone spelling.
- Jobs are process-local, not durable. Without a distributed lock, each replica runs its own copy.
  On Workers, registration throws `SchedulerUnavailableError`.
- Reusing a scheduled name rejects. `pause` preserves configuration; resuming a delayed job re-arms
  its full original delay.
- Set `timeoutMs` to bound an attempt: `job.signal` aborts at the limit and shortly before a stop
  ends (`SchedulerShutdownError`); a handler that ignores it goes on running.
- Job factories resolve at startup. For classes, use `@Cron`, `@Every` or `@Delay` from
  @setu-ts/decorator-plugin.

## Other options

- Imperative: `scheduler.cron(name, expression, handler)`, `every`, or
  `delay(name, delayMs, handler)` — a one-shot that is removed once it fires. `getNextRun` returns
  epoch milliseconds and rejects while a `delay` job runs.
- `distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'my-app:', url }` enables
  cross-process locking. `keyPrefix` is required — one per application, the same on all its replicas
  — and `ttlMs` (default 30000) must be longer than the longest run of a job, or another replica
  starts it meanwhile. `client: nodeRedisClient(url)` in place of `url` uses node-redis;
  `setu add scheduler --lock redis` wires it, writing `keyPrefix`. You close a client you pass in,
  except `fromNodeRedis(() => ...)`.
- `drainTimeoutMs` (default 5000, `0` does not wait) is how long `app.stop()` waits for running
  jobs.
- The 4th argument takes `data` (copied per attempt — pass plain data),
  `retry: { limit, delay, backoff }` and, for cron, `timeZone`; `behaviors` wraps all handlers and
  `diagnostics` observes an explicit job allowlist.
