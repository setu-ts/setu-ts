# @setu-ts/scheduler-plugin

Job scheduling. Registers an `IScheduler` under `CAPABILITIES.SCHEDULER` (`'scheduler'`).

Cron, fixed-interval, and one-shot delayed jobs, with retry/backoff, pause/resume, and optional
distributed locking. Cron expressions have five fields and are read in an IANA time zone (`'UTC'`
unless you set one). The cron parser is implemented here, with no dependency.

A cron field is a comma-separated list of items. Each item is `*`, a number, a range, `*/step` or
`range/step`; `1-5,10` is valid. A step is at most the field's number of values: 60 for minutes, 24
for hours.

## Installation

```bash
npm install @setu-ts/scheduler-plugin
# Deno: deno add npm:@setu-ts/scheduler-plugin
```

```typescript
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
```

## Decorators

The shortest way to schedule work is a method on a class that `DecoratorPlugin` registers as
ingress. The method name is the job's name. `@Cron` runs on a 5-field expression, `@Every` on a
fixed interval, and `@Delay` once, a set time after startup:

```typescript
import type { CronScheduleOptions } from '@setu-ts/common';
import { DecoratorPlugin, Cron, Delay, Every } from '@setu-ts/decorator-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CRON_PRESETS, SchedulerPlugin } from '@setu-ts/scheduler-plugin';

const berlin: CronScheduleOptions = { timeZone: 'Europe/Berlin' };

class Maintenance {
  // 03:00 on Berlin's wall clock, all year round.
  @Cron(CRON_PRESETS.EVERY_DAY_AT_3AM, berlin)
  purgeExpiredRecords(): void {}

  @Every(30_000)
  pollInbox(): void {}

  // Once, five seconds after startup.
  @Delay(5_000)
  warmCaches(): void {}
}

const app = createApplication({
  plugins: [RuntimePlugin(), SchedulerPlugin(), DecoratorPlugin({ ingress: [Maintenance] })],
});
await app.start({ port: 3000 });
```

A job class gets its constructor dependencies the same way a controller does, so a job method can
call your services (see the
[decorator plugin](https://github.com/setu-ts/setu-ts/blob/main/packages/decorator-plugin/README.md)).
A bad expression, time zone or delay rejects `start()`.

## Declared jobs

Without decorators, declare jobs where the plugin is composed with `jobs`. Each entry is one
`cron()`, `every()` or `delay()` call, chosen by `trigger`. An entry can also be a function of the
service registry, resolved during startup, when it needs a capability such as configuration:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import type { IIngressBehavior } from '@setu-ts/common';

/** Runs ahead of every job handler; `next()` continues the chain. */
const auditEveryRun: IIngressBehavior = {
  handle: (ctx, next) => {
    console.log(`${ctx.kind} ${ctx.name} attempt ${ctx.attempt ?? 1}`);
    return next();
  },
};

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SchedulerPlugin({
      behaviors: [auditEveryRun],
      jobs: [
        {
          trigger: 'every',
          name: 'send-email',
          intervalMs: 60_000,
          data: { to: 'ada@example.com' },
          handler: (job) => {
            console.log('sending to', job.data);
          },
        },
        {
          trigger: 'cron',
          name: 'nightly-report',
          expression: '0 2 * * *',
          timeZone: 'America/New_York',
          handler: () => {
            console.log('building the report');
          },
        },
      ],
    }),
  ],
});

// Declared jobs register during startup, so nothing is scheduled until now.
await app.start({ port: 3000 });
```

## Time zones

A cron expression is read on the wall clock of a time zone: the job's own `timeZone` (on `@Cron`, a
`jobs` cron entry or `scheduler.cron()`), or else the plugin's `timeZone`, which defaults to
`'UTC'`. A zone is any IANA name the runtime's `Intl` accepts, such as `'Europe/Berlin'`. `every`
and `delay` measure elapsed time, so they take no zone.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SchedulerPlugin({
      // Every cron job without its own zone runs on Berlin time.
      timeZone: 'Europe/Berlin',
      jobs: [
        {
          trigger: 'cron',
          name: 'purge',
          expression: '0 3 * * *',
          handler: () => {},
        },
        {
          trigger: 'cron',
          name: 'us-report',
          expression: '0 8 * * 1-5',
          timeZone: 'America/New_York',
          handler: () => {},
        },
      ],
    }),
  ],
});
await app.start({ port: 3000 });
```

**Daylight saving.** Twice a year a zone with daylight saving skips an hour (spring) and repeats an
hour (autumn). What a job does then depends on its expression:

| Job                                                                | Skipped hour (Berlin, last Sunday of March)                   | Repeated hour (Berlin, last Sunday of October)     |
| ------------------------------------------------------------------ | ------------------------------------------------------------- | -------------------------------------------------- |
| Fixed-time: neither minute nor hour starts with `*` (`30 2 * * *`) | Runs once, at 03:00, when the clock jumps past 02:30          | Runs once, on the first 02:30                      |
| Interval: the minute or the hour starts with `*` (`*/15 * * * *`)  | Keeps its cadence; times inside the skipped hour do not exist | Runs in both passes, so the cadence does not pause |

So a daily, weekly or monthly job neither misses the spring day nor runs twice in the autumn, and a
job every few minutes or hours follows real time. A fixed-time job with several times inside the
skipped hour runs once at the jump, not once per time: `0,30 2 * * *` runs once at 03:00 on Berlin's
spring day. Two consequences of the interval rule: in a zone whose clock skips 02:00–03:00, as
Berlin's and New York's do, a job such as `*/15 2 * * *` (every 15 minutes during 02:00) does not
run on the spring day, and an hourly `0 * * * *` job runs twice in the hour the autumn change
repeats: at both 02:00s in Berlin, at both 01:00s in New York. Zones whose change falls at another
hour or lasts less than an hour, such as `'America/Santiago'` or `'Australia/Lord_Howe'`, skip their
own times instead. This is the rule Linux cron (cronie) uses.

A zone the runtime does not recognise, an offset such as `'+01:00'`, or `null`, is refused with a
`RangeError` naming it: `SchedulerPlugin({ timeZone })` throws when it is called, and a direct
`scheduler.cron()` call rejects with it. A `@Cron` method makes `start()` reject with the
`RangeError` itself; a `jobs` entry makes it reject with an `Error` naming the entry, which carries
the `RangeError` as its `cause`. A fixed offset never follows daylight saving, so `'+01:00'` written
for Berlin would be wrong half the year; use `'Europe/Berlin'`, or `'Etc/GMT-1'` if you really want
a fixed offset. Use `timeZone` in scheduler plugin and cron job options. A `timezone` key is refused
even when its value is `undefined`. A declared job reports it as the cause of the startup error.

Each runtime reads time-zone rules from its own bundled data, so run every replica of a service on
the same runtime build: replicas that disagree about a zone's rules compute different fire times,
and their distributed-lock slots no longer collide. On Cloudflare Workers the plugin refuses to
register (`SchedulerUnavailableError`); Cron Triggers run in UTC.

## Presets

`CRON_PRESETS` (exported here and from `@setu-ts/common`) names common expressions. Queue recurring
jobs (`queue.addRecurring(name, data, { cron })`) accept them too, but the queue reads every
expression in UTC: time zones and the daylight-saving column below apply to the scheduler only.

| Preset                                                                        | Expression                     | Daylight-saving class |
| ----------------------------------------------------------------------------- | ------------------------------ | --------------------- |
| `EVERY_MINUTE`                                                                | `* * * * *`                    | interval              |
| `EVERY_5_MINUTES`, `EVERY_10_MINUTES`, `EVERY_15_MINUTES`, `EVERY_30_MINUTES` | `*/5 * * * *` … `*/30 * * * *` | interval              |
| `EVERY_HOUR`                                                                  | `0 * * * *`                    | interval              |
| `EVERY_2_HOURS`, `EVERY_6_HOURS`, `EVERY_12_HOURS`                            | `0 */2 * * *` … `0 */12 * * *` | interval              |
| `EVERY_DAY_AT_MIDNIGHT`                                                       | `0 0 * * *`                    | fixed-time            |
| `EVERY_DAY_AT_1AM` … `EVERY_DAY_AT_11AM`                                      | `0 1 * * *` … `0 11 * * *`     | fixed-time            |
| `EVERY_DAY_AT_NOON`                                                           | `0 12 * * *`                   | fixed-time            |
| `EVERY_DAY_AT_1PM` … `EVERY_DAY_AT_11PM`                                      | `0 13 * * *` … `0 23 * * *`    | fixed-time            |
| `EVERY_WEEKDAY`                                                               | `0 0 * * 1-5`                  | fixed-time            |
| `EVERY_WEEKEND`                                                               | `0 0 * * 0,6`                  | fixed-time            |
| `EVERY_WEEK`                                                                  | `0 0 * * 0`                    | fixed-time            |
| `EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT`                                          | `0 0 1 * *`                    | fixed-time            |
| `EVERY_QUARTER`                                                               | `0 0 1 */3 *`                  | fixed-time            |
| `EVERY_YEAR`                                                                  | `0 0 1 1 *`                    | fixed-time            |

```typescript
import { CRON_PRESETS, type SchedulerJobDefinition } from '@setu-ts/scheduler-plugin';

const weekly: SchedulerJobDefinition = {
  trigger: 'cron',
  name: 'weekly-digest',
  expression: CRON_PRESETS.EVERY_WEEK,
  timeZone: 'Asia/Kolkata',
  handler: () => {},
};
```

## Calling the scheduler directly

Resolve the capability once the application has started, to schedule from code:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { CAPABILITIES, type IScheduler } from '@setu-ts/common';

// Your application's own work — stand-ins so this example compiles as written.
declare function buildReport(): Promise<void>;
declare function pollInbox(): Promise<void>;
declare function warmCaches(): Promise<void>;

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SchedulerPlugin({
      distributedLock: {
        enabled: true,
        storage: 'redis',
        keyPrefix: 'my-app:',
        url: 'redis://localhost:6379',
      },
    }),
  ],
});
await app.start({ port: 3000 });

const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);

// 02:00 on New York's wall clock
await scheduler.cron(
  'nightly-report',
  '0 2 * * *',
  async () => {
    await buildReport();
  },
  { timeZone: 'America/New_York' },
);

// Fixed interval, and a one-shot delay
await scheduler.every('poll-inbox', 30_000, async () => await pollInbox());
await scheduler.delay('warmup', 5_000, async () => await warmCaches());

await scheduler.pause('poll-inbox');
await scheduler.resume('poll-inbox');
```

## Handlers

- `data` is copied for each attempt, so a handler can change its copy. Pass plain data: a value
  `structuredClone` refuses — a function, for example — rejects the registration.
- `timeoutMs` bounds one attempt. At the deadline `job.signal` is aborted with a `JobTimeoutError`;
  the attempt counts as failed once the handler ends, so a retry never overlaps it. Pass
  `job.signal` to `fetch`, drivers and loops so the work actually stops.
- The handlers run inside the distributed lock (see Distributed locking).

## Delayed jobs

- Use a durable queue adapter and `queue.add(name, data, { delayMs })` for work that must survive a
  restart. A scheduler `delay` ends with its process. The Redis lock coordinates execution and
  cannot recover the delayed job.
- With the shared lock, `delay()` and `resume()` reject with `SchedulerLockUnavailableError` when
  the lock does not answer. One declared in `jobs` or with `@Delay` then stops the start. Handle the
  rejection and call `delay()` again.
- A second `delay()` under the same name waits until the earlier claim of that name is released;
  while the earlier job is still registered the call throws `Job '<name>' is already scheduled`.

## Timing and registration refusals

`every` and `delay` measure elapsed time; `cron` follows the wall clock of its zone. Long waits run
in timer chunks of at most 2147483647 ms, and the clock is checked again after every wake, so a job
never runs before its due time — not after an early wake, a clock step backwards, or a wait the
runtime cut short. There is no upper limit on a delay or interval: `delay(30 days)` waits the full
30 days, and monthly cron jobs wait until their next due instant. The fire times of an `every` job
sit on multiples of its interval, so with a shared lock every replica arms the same times.

`getNextRun(name)` reads the plan:

- While a `delay` job runs it rejects; a waiting one answers the time it will run.
- A running `every` or `cron` job answers the run after the present one.
- A waiting `every` job answers the time it will run — normally a multiple of its interval.

A value a job cannot run with makes the async registration call reject, before anything is
registered. The first three rows, `timeZone` and a `retry.limit` out of its range are a
`RangeError`, the others a `TypeError`:

| Registration             | Refused value                                     | Message fragment                                  |
| ------------------------ | ------------------------------------------------- | ------------------------------------------------- |
| `delay`                  | `delayMs` not finite or < 0                       | `delayMs must be a finite number >= 0`            |
| `every`                  | `intervalMs` not finite or < 1                    | `intervalMs must be a finite number >= 1`         |
| `delay`, `every`, `cron` | `retry.delayMs` not finite or < 0                 | `retry.delayMs must be a finite number >= 0`      |
| `delay`, `every`, `cron` | `retry.limit` not whole or < 1                    | `'retry.limit' must be a whole number at least 1` |
| `delay`, `every`, `cron` | `retry.backoff` not `'fixed'` or `'exponential'`  | `'retry.backoff' must be one of`                  |
| `delay`, `every`, `cron` | a name that is blank or holds a control character | `a job name must be non-blank text`               |
| `delay`, `every`, `cron` | a handler that is no function                     | `the handler must be a function`                  |
| `delay`, `every`, `cron` | options or a `retry` that are no object           | `'options' must be`                               |
| `cron`                   | `timeZone` not an IANA zone name                  | `timeZone <value> is not an IANA time zone name`  |

Each message names the rule, and the job when its name can be used. A refused number may be shown;
the `timeZone` refusal shows any value: a string in double quotes, any other primitive as written (a
bigint with its `n`), and an object, function or symbol by its type, as in `(an object)`. Zero
`delayMs` and zero `retry.delayMs` are accepted; large finite values are accepted. Fix invalid
values before registering jobs.

An exponential backoff that overflows to `Infinity` with an enormous retry limit waits forever.

Register a logger plugin to log job failures. Without a logger, the scheduler emits no failure logs.

Disconnect, remove and pause cancel pending retry backoff without another attempt. A one-shot that
already succeeded or exhausted its retries is removed even while paused and is not re-run. A
one-shot paused mid-retry stays registered; resume starts it from attempt 1 using the original
delay. Recurring jobs resume at the next cron/interval boundary. Remaining backoff is discarded. A
cancelled fire is not reported as success: diagnostics settle it with `false`, counting it in
`failed` because there is no separate cancellation counter. An in-flight handler may still reach a
final success or failure after cancellation. If a job is resumed while that handler is still
running, it is armed only once the handler settles, so the two never overlap. Disconnect releases
every one-shot slot this service holds, each release bounded by `acquireTimeoutMs`; `resume()`
rejects on a disconnected service, and after reconnecting a one-shot re-claims its slot, so a
replica that claimed it meanwhile runs the job instead. A pause, remove or disconnect during that
re-claim wins over the resume, and a second `resume()` waits for the first.

## Options

| Option            | Type                                                                 | Default  | Description                                                                                                                                                                              |
| ----------------- | -------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeZone`        | `string`                                                             | `'UTC'`  | IANA zone every cron job without its own `timeZone` is read in; see Time zones. A leftover `timezone` key throws.                                                                        |
| `distributedLock` | `DistributedLockOptions`                                             | disabled | Multi-instance safety; see below.                                                                                                                                                        |
| `jobs`            | `readonly SchedulerJobEntry[]`                                       | —        | Declarative `cron()` / `every()` / `delay()` registrations. `SchedulerJobDefinition` is discriminated by `trigger`; factories resolve at `onInit`.                                       |
| `behaviors`       | `readonly (IIngressBehavior \| RegistryFactory<IIngressBehavior>)[]` | —        | Chain around every handler. It sees `kind: 'scheduler'`, job name, the delivered job, and its 1-based attempt.                                                                           |
| `drainTimeoutMs`  | `number`                                                             | `5000`   | How long `app.stop()` waits for running jobs; `0` does not wait. See Stopping.                                                                                                           |
| `diagnostics`     | `SchedulerDiagnosticsOptions`                                        | —        | Opt-in execution observations: `{ enabled: true, alias, jobs }`, `jobs` mapping exact job names to approved aliases (at most 64). Absent — an inert `disabled` source, nothing observed. |

## Stopping

When the application begins to stop, no job fires again and a handler waiting for its next retry
gives up. `app.stop()` then waits up to `drainTimeoutMs` for the handlers that are still running,
while requests are still served.

- Shortly before the bound — one second, or halfway through a bound under two seconds — every
  running handler gets its `job.signal` aborted with a `SchedulerShutdownError` as the reason;
  `drainTimeoutMs: 0` aborts at once. A handler that ignores the signal goes on running.
- At the bound, one warning names the jobs still running and the stop goes on.
- For a bound above 30 seconds, also set `app.start({ hookTimeoutMs })` higher.

Count this wait in your grace period together with the other drains.

## Distributed locking

Without `distributedLock`, a process-local `MemoryLock` is used — fine for a single instance, but
**every replica will run every job**. Set `{ enabled: true, storage: 'redis', keyPrefix }` to use
`RedisLock` (over `ioredis`, lazily imported or injected) so only one replica executes each firing.

**Set these:**

- `keyPrefix` — required for `storage: 'redis'`, with `enabled: false` too. Give one prefix per
  application, the same on all its replicas. It makes the keys `<keyPrefix>scheduler:run:<job>`,
  `<keyPrefix>scheduler:slot:<occurrence>:<job>` and `<keyPrefix>scheduler:once:<job>`, so a Redis
  user limited to a key pattern needs `<keyPrefix>scheduler:*`.
- `ttlMs` (default `30000`) — longer than the longest run of a job, or a second replica can start it
  while the first still holds the expired lock. An occurrence can also run twice when the clocks of
  two replicas differ by more than `ttlMs`, or when a replica freezes for longer than that.
- `acquireTimeoutMs` (default `5000`) — bounds each lock acquire, and a release too. `0` waits
  indefinitely: a lock that never answers then also holds up every later claim of the same name.

`enabled` decides which lock is used. `true` needs `storage: 'redis'` or a `lock`; `false` always
gives the process-local one, so a flag can switch the shared lock off. `storage`, `url` and `client`
need it to be set. A `lock` alone is used without it. `SchedulerPlugin(...)` refuses a `client`
without `set`, `eval` and `quit`, and a `lock` without `acquire` and `release`.

A custom `lock` answers `acquire` with a non-empty string, its token, or with `null` while another
instance holds the lock. Any other answer counts as an acquire that fails; it is logged at `warn`
once and shows as `lock.reachable: false` in the health data.

Every lock acquire is bounded, whichever lock is in use. An acquire still unsettled after
`acquireTimeoutMs` is a skipped fire: it is logged, counted as `lockFailed` in the execution
observations, and the job is re-armed for its next slot, so a paused or unreachable lock backend
skips fires instead of stopping the schedule. A `delay` job is not skipped: its registration
rejects, and its run tries the lock again. Keep the bound below the job's interval. An acquire that
returns a token after the bound has its lock released, so the abandoned token does not block the
next fire until its TTL expires.

| `DistributedLockOptions` | Default                    | Meaning                                                                                                                                                                                                                                                                                                                |
| ------------------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                | —                          | `true` uses the shared lock (`storage: 'redis'` or a `lock`); `false` uses the process-local one, a given `lock` included. Required when `storage`, `url` or `client` is set.                                                                                                                                          |
| `storage`                | —                          | `'redis'` selects the built-in Redis lock; it needs `keyPrefix`. A given `lock` overrides it unless `enabled: false`.                                                                                                                                                                                                  |
| `keyPrefix`              | —                          | Required for `storage: 'redis'`; see above.                                                                                                                                                                                                                                                                            |
| `ttlMs`                  | `30000`                    | Lock lifetime in milliseconds, a whole number of at least `1`; see above.                                                                                                                                                                                                                                              |
| `url`                    | `'redis://localhost:6379'` | Redis connection URL for the client the lock builds.                                                                                                                                                                                                                                                                   |
| `client`                 | —                          | An injected ioredis-compatible client with `set`, `eval` and `quit`. You close it, except `fromNodeRedis(() => ...)`.                                                                                                                                                                                                  |
| `lock`                   | —                          | An injected `IDistributedLock`, used instead of Redis. Needs `acquire` and `release`; what `acquire` answers is described below.                                                                                                                                                                                       |
| `acquireTimeoutMs`       | `5000`                     | Bound on each lock acquire, and on each release. `0` waits indefinitely. A value outside `0`–`2147483647` is refused with a `RangeError` when `SchedulerPlugin(...)` is called.                                                                                                                                        |
| `commandTimeoutMs`       | `acquireTimeoutMs`         | ioredis `commandTimeout` on the client `RedisLock` builds; `15000` when `acquireTimeoutMs` is `0`. Refused when it exceeds a non-zero `acquireTimeoutMs`. Not applied to an injected client or lock. A timed-out `SET` can still apply once Redis answers, so `RedisLock` releases that exact token before rethrowing. |

Connection errors of the `ioredis` client the lock builds go to the application logger — the first
error of an outage at `warn`, identical repeats at `debug`, the recovery at `info` — instead of
`ioredis` printing every reconnect failure to `console.error`. An injected client gets the same
listener while the lock uses it. It stays yours: close it after your application has stopped. The
lock closes it only when it is `fromNodeRedis(() => ...)`, because then the lock created it.

**node-redis.** To use node-redis instead of ioredis, pass
`distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'my-app:', client: fromNodeRedis(createClient({ url })) }`
(`fromNodeRedis` from `@setu-ts/common`, `createClient` from `redis`, installed in your
application). See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

Behaviours run inside that lock. A replica that does not acquire it runs neither the behaviour chain
nor the job handler; a behaviour throw follows the job's existing retry policy. With no behaviours,
the handler receives its original job directly and no chain is allocated.

## Health

The `scheduler` indicator reports `up` while the scheduler is connected and `down` after disconnect.
Its `data` includes `connected`, `overdue` — the number of jobs still running at their next
scheduled time — and `lock: { reachable }`, where `reachable` is `true`, `false`, or `'unknown'`. A
shared lock outage stops job fires while request serving can continue, so reachability does not
change lifecycle status or remove the replica from readiness. Alert on `data.lock.reachable` to
detect lock outages. `/health` includes `data` only with `HealthPlugin({ details: true })`; the
default body carries each check's `status` alone. Detailed reports expose every indicator's data, so
protect the health endpoints when they carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).

`IDistributedLock.isHealthy?(): Promise<boolean | undefined>` is optional: an absent probe, an
`undefined` answer, or a probe that does not settle within 2 s reports `'unknown'`. The indicator
caches each answer for 5 s, uses runtime clocks and timers, and probes only while connected.
`MemoryLock` always answers `true`. `RedisLock` answers `false` before connect and after disconnect;
while connected it calls the optional `IRedisLockClient.ping?(): Promise<unknown>`. A resolved PING
means `true`, a rejected PING means `false`, and a client without PING means `'unknown'`. A built
client's PING also uses its configured `commandTimeout`.

## Execution observations

`SchedulerPlugin({ diagnostics: { enabled: true, alias, jobs } })` registers one
`ISchedulerDiagnosticsSource` under `CAPABILITIES.SCHEDULER_DIAGNOSTICS` (as a multi provider, one
per instance) that the local diagnostics connector reads to serve `GET /v1/scheduler`. Only exact
job names listed in `jobs` are observed, each under its approved alias; counters distinguish
contended fires (a lock held elsewhere), lock-failed fires, dispatched fires and handler attempts
(including retries; a `behaviors` entry that declines a dispatch invokes no handler, so it records
no attempt), plus the wall-clock lateness each fire started late. A skipped local fire is never
reported as a globally missed execution. Job names, cron expressions, payloads, job ids, lock keys
and thrown errors are never captured; without the option nothing is observed at all.

## Exports

| Export                          | Kind      |
| ------------------------------- | --------- |
| `SchedulerPlugin`               | function  |
| `SchedulerLockUnavailableError` | class     |
| `SchedulerShutdownError`        | class     |
| `SchedulerUnavailableError`     | class     |
| `CRON_PRESETS`                  | const     |
| `CronScheduleOptions`           | interface |
| `IDistributedLock`              | interface |
| `IRedisLockClient`              | interface |
| `IScheduler`                    | interface |
| `RetryOptions`                  | interface |
| `ScheduledJob`                  | interface |
| `ScheduleOptions`               | interface |
| `SchedulerDiagnosticsOptions`   | interface |
| `SchedulerPluginOptions`        | interface |
| `DistributedLockOptions`        | type      |
| `SchedulerBackoff`              | type      |
| `SchedulerJobDefinition`        | type      |
| `SchedulerJobEntry`             | type      |
| `SchedulerJobHandler`           | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#scheduler-setu-tsscheduler-plugin).
