# Queue Plugin

Background job queue plugin for Setu-TS with Memory, Redis, RabbitMQ, and SQS adapters.

## Installation

```bash
npm install @setu-ts/queue-plugin
```

## Usage

### Basic Setup (Memory Adapter)

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';

app.register(QueuePlugin({ adapter: 'memory' }));
```

### Redis Adapter

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';

app.register(
  QueuePlugin({
    adapter: 'redis',
    url: 'redis://localhost:6379',
  }),
);
```

Connection errors of the `ioredis` client the adapter builds go to the application logger: the first
error of an outage at `warn`, identical repeats at `debug`, the recovery at `info`.

- An injected client gets the same listener; the adapter removes it when it stops.
- The adapter leaves an injected client open — close it yourself when your application stops. It
  closes only `fromNodeRedis(() => ...)`, whose client it created.
- The adapter opens an injected client only while its `status` is `'wait'`, or when the client has a
  `connect` method and no `status`. A client from `fromNodeRedis(() => ...)` that the plugin has
  closed cannot be opened again: `connect()` rejects.

**node-redis.** To use node-redis instead of ioredis, pass
`QueuePlugin({ adapter: 'redis', client: fromNodeRedis(createClient({ url })) })` (`fromNodeRedis`
from `@setu-ts/common`, `createClient` from `redis`, installed in your application). The adapter
provides `eval`, so every transition still runs as one script. See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

### RabbitMQ Adapter

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';

app.register(
  QueuePlugin({
    adapter: 'rabbitmq',
    url: 'amqp://localhost:5672',
    // Per job name: <prefix>.<name>.ready and <prefix>.<name>.dead.
    // The <prefix>.delay.* exchanges and queues are shared by all job names.
    prefix: 'he.queue',
  }),
);
```

**Before you start:**

- Use RabbitMQ 3.10 or later, with its `stream_queue` feature flag enabled. A cluster first created
  before 3.9 may still have it off; `rabbitmqctl enable_feature_flag stream_queue` turns it on.
- Give the connection's user configure, write and read permission on names that begin with
  `<prefix>.`, and write permission on `amq.default`.
- Use a virtual host whose default queue type is classic. The ready queues need it.
- Give each plugin its own connection. `url` does that; do not pass one connection as `client` to
  two plugins.
- An existing queue with other settings stops the start of an application that lists its processor
  in `processors`, with `RabbitMqQueueRefusedError`, which names the queue.

**Do not limit a shared ready queue.** A length limit with `reject-publish` also holds up delayed
jobs and retries of the plugin's other job names. Give the limited job its own plugin, without
setting the same `prefix` on both:

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';

app.register(QueuePlugin({ adapter: 'rabbitmq', url: 'amqp://localhost:5672' }));
app.register(QueuePlugin({ name: 'reports', adapter: 'rabbitmq', url: 'amqp://localhost:5672' }));
```

A delayed job that a full queue refuses stays stored. RabbitMQ tries it again only every 3 minutes
by default. After there is room again, it can run minutes late, and many such jobs need several
tries.

**Limits:**

- Two applications on one RabbitMQ need sibling prefixes, never nested ones: `shop` with a job
  `eu.mail` and `shop.eu` with a job `mail` use the same queue.
- Delays are rounded up to 100 ms. Over about 310 days `add()` throws a `RangeError`.
- A job name may have 199 bytes, where `%`, `.`, `*` and `#` count as three, and
  `<prefix>.<name>.ready` may have 255. `add()` and `process()` refuse a longer one.

**What to expect:**

- A job can run twice: when RabbitMQ does not answer a publish, or the connection closes before a
  job is settled. No accepted job is lost.
- `add()` resolves once RabbitMQ has accepted the job. `publishTimeoutMs` (default `15000`) bounds
  the wait; a rejected `add()` can still have stored the job.
- Jobs survive a RabbitMQ restart. `persistentMessages: false` turns that off.
- `<prefix>.delay.undeliverable` holds delayed jobs whose ready queue was deleted. The plugin logs
  one warning when it finds some. Move or delete them yourself.
- An injected `client` should have `createConfirmChannel()`, or publishes are unconfirmed and one
  warning says so. Open it with `noDelay: true`, as the plugin does for its own connection.

Independently of the backend, one job name whose reserve or recurring enqueue fails is reported and
skipped for that tick; the processors and recurring jobs after it still run, and a recurring job
whose enqueue failed stays due and is retried on the next tick.

### SQS Adapter

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';

app.register(
  QueuePlugin({
    adapter: 'sqs',
    sqs: {
      region: 'us-east-1',
      queues: { 'send-welcome-email': 'https://sqs.us-east-1.amazonaws.com/123456789012/welcome-emails' },
      // Where a job that exhausts its attempts goes. Omit it when the queue has a redrive
      // policy; set the job name to false to discard exhausted jobs.
      deadLetterQueues: {
        'send-welcome-email': 'https://sqs.us-east-1.amazonaws.com/123456789012/welcome-emails-dead',
      },
    },
  }),
);
```

Each `queues` key is a job name. A key named `default` applies only to a job named `default`.

A name this process consumes must have a dead-letter target, or the queue refuses to start (see
[SQS Retry and DLQ](#sqs-retry-and-dlq)). A name it only enqueues to needs none.

**One queue per job name.** SQS cannot receive only one name's jobs, so two names on one queue would
each take and retire the other's. Two names with the same URL are refused at construction, and so is
a `.fifo` URL, in `queues` or `deadLetterQueues`: FIFO queues refuse the per-message delays that
retries and `delayMs` need. The check sees one adapter only: do not point two named instances, or
two applications, at one queue for different names.

### Named Instances

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';

// Foreground queue
app.register(QueuePlugin({ adapter: 'memory', name: 'foreground' }));

// Background queue
app.register(QueuePlugin({ adapter: 'memory', name: 'background' }));
```

A named instance registers its own capability (`queue.<name>`) and gets its own default place: Redis
`keyPrefix` defaults to `queue@<name>:`, RabbitMQ `prefix` to `he.queue@<name>:`. Use `keyPrefix`
for Redis and `prefix` for RabbitMQ. An option set on an adapter that does not use it is ignored and
logged once at startup if a logger is configured.

- A producer and its worker must use the same `name`, or they store and poll in different places.
- Two applications that share one broker with unnamed instances use the same default places, so
  their jobs land in one queue: set `prefix`/`keyPrefix` for each.

## API

### Adding Jobs

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';

const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);

// Basic job
await queue.add('send-email', { to: 'user@example.com' });

// Delayed job
await queue.add('send-email', { to: 'user@example.com' }, { delayMs: 5000 });

// Job with retry limit
await queue.add('process-data', { rows: 100 }, { maxAttempts: 5 });
```

When the backend fails, `add()` says whether the job was stored. A refusal before any send — a
refused or unresolvable connection, a closed or offline client, ioredis with its offline queue
switched off — means the job was not sent: `BackendUnavailableError` from `@setu-ts/common`, `503`
with "The backend is unavailable.". A lost connection (`MaxRetriesPerRequestError`, "Connection is
closed.", a reset) or an expired bound (`Command timed out`) answers `BackendOutcomeUnknownError`,
`504`, in every case: the job may already be queued, because ioredis rejects commands already sent
with these errors and both drivers write a command queued while disconnected as soon as a socket
opens. A stopped Redis therefore answers `504` once the retry budget or the bound runs out, except
node-redis's first refused connect, which is a `503`. A client that retries a `504` should send an
idempotency key. Both keep the driver error as `cause` for the log. Any other adapter error is
rethrown unchanged.

### Processing Jobs

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IMailer, IQueue } from '@setu-ts/common';

const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);
const mailer = ctx.services.get<IMailer>(CAPABILITIES.MAIL);
const logger = ctx.services.get<ILogger>(CAPABILITIES.LOGGER);

interface SendEmail {
  to: string;
}

queue.process<SendEmail>(
  'send-email',
  async (job) => {
    await mailer.send({ to: job.data.to, subject: 'Welcome', text: 'Hello' });
  },
  {
    concurrency: 3,
    // Invoked when a job has exhausted its attempts, immediately before it is
    // dead-lettered. It can run more than once for one job: keep it safe to repeat.
    onFailed: (job, error) => {
      logger.error('job dead-lettered', { id: job.id, name: job.name, error: String(error) });
    },
  },
);
```

- A second `process()` for one job name — or a second declared processor for it — throws
  `DuplicateProcessorError`; the first registration stands.
- `onFailed` can be called twice for one job: on RabbitMQ when the dead queue refuses the job and
  the connection then closes. Make it safe to repeat.
- A processor can run twice for one job: keep it safe to repeat.
- A processor that ignores `job.signal` can overlap with its retry.

### Job timeouts

`timeoutMs` bounds one attempt, per job (`AddJobOptions.timeoutMs`) or per name
(`ProcessOptions.timeoutMs`, the default for that name). At the deadline the queue aborts the job's
`signal` with a `JobTimeoutError` and settles the attempt as failed — retried, or dead-lettered on
the last attempt. The abandoned attempt keeps its concurrency slot until the processor returns; the
retry starts on a free slot, so a processor that ignores the signal can overlap with its retry (see
[Processing Jobs](#processing-jobs)). Pass `job.signal` to `fetch`, drivers and loops so the work
actually stops. A processor still running a full `timeoutMs` after the abort logs one warning per
attempt. A shutdown drain about to elapse aborts every running job with a `QueueShutdownError`
reason, one second before `drainTimeoutMs` ends (halfway through a bound under two seconds). A job
that stops before the bound is requeued without spending an attempt and without `onFailed`; one that
ignores its signal is redelivered by the backend, which can count that delivery; the memory adapter
loses it with the process. There is no default timeout.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';

const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);

await queue.add('report', { url: 'https://example.com' }, { timeoutMs: 30_000 });

queue.process<{ url: string }>(
  'report',
  async (job) => {
    const response = await fetch(job.data.url, { signal: job.signal });
    return response.status;
  },
  { timeoutMs: 60_000 },
);
```

### Progress, results and job state

A processor's resolved value is the job's result, and `job.updateProgress()` reports progress (a
number from 0 to 100, or a JSON object up to 4 KiB). The memory and Redis adapters keep a job record
— state, progress, result, attempts and timestamps — that `getJob(name, id)` reads; completed
records are kept 24 hours and failed ones 7 days, bounded by the `results` option (`maxBytes`
default 64 KiB, `maxRecords`, `retainCompletedMs`, `retainFailedMs`; `results: false` keeps nothing
and `getJob` refuses). RabbitMQ, SQS and Workers reject `getJob` with `JobStateUnavailableError`;
progress and results still reach the lifecycle handlers there. Redis also refuses `getJob` when the
client lacks `eval`. A result that does not round-trip as JSON, or exceeds `maxBytes`, completes the
job without storing a result and warns once. `updateProgress` writes are not coalesced.

- `updateProgress` refuses `null`, and an object whose `toJSON` turns it into anything but a number
  from 0 to 100 or an object.
- A delayed job reads `waiting` once its time has come.
- Between two attempts `attempts` is the number of runs started.
- `getJob` rejects once the queue has stopped.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue, JobStateRecord } from '@setu-ts/common';

const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);

queue.process<{ rows: number }>(
  'import',
  async (job) => {
    await job.updateProgress(10);
    return { imported: job.data.rows };
  },
);

const record: JobStateRecord | null = await queue.getJob('import', 'job-id');
```

### Lifecycle handlers

`ProcessOptions` carries `onCompleted(job, result)` — after the acknowledgement and the record write
— and `onProgress(job, progress)`, beside `onFailed(job, error)`. `onFailed` can run more than once
for one job (see [Processing Jobs](#processing-jobs)). The handlers run in the process that ran the
job; a throw is logged and swallowed.

### Priorities

`AddJobOptions.priority` is a whole number from 0 to 9; larger runs first, and 0 is the default.
Priority is strict: while higher-priority jobs keep arriving, lower levels do not run — they wait,
and nothing is lost. The default 0 is the LOWEST level, so a job added without a priority waits
behind every prioritised job. Priority orders jobs that are due; a delayed job joins its priority
level when it becomes due. Memory sorts by priority, then due time, then the order jobs were added.
Redis keeps one ready set per level with `eval`, ordered by due time and then by the order jobs were
added, also within one millisecond. Without `eval`, Redis refuses priorities above 0 with
`JobPriorityUnsupportedError`, and jobs added in the same millisecond can run in any order. RabbitMQ
declares the `.ready` queue with `x-max-priority: 9`; an existing `.ready` queue without it is
refused by name (see [RabbitMqQueue](#rabbitmqqueue)), so delete it before upgrading. SQS and
Workers refuse a priority above 0 with `JobPriorityUnsupportedError`; on SQS, use one queue name per
priority level.

### Rate limits

`ProcessOptions.limiter` — `{ max, durationMs }` — is a sliding window: at most `max` jobs start in
any `durationMs` window per job name when instances use the same settings. Memory keeps the window
in process. Redis shares the window across instances, and each instance applies its own `limiter` on
every reserve. Each instance warns once per job name and setting when it sees a different setting.
During a rolling deploy that changes only `max`, the effective limit lies between the old and new
values. A job held back keeps its attempt count. With a `limiter`, `process()` throws
`QueueRateLimitUnsupportedError` on RabbitMQ, SQS, Workers and a Redis client without `eval`.

On Redis, the shared window is pruned by the longest `durationMs` any instance has used. Once one
instance uses a long window, the window keeps that many starts until the rate config hash expires,
which is twice that duration after the last reserve. A shorter `durationMs` still counts only its
own window. To reset sooner, delete the job name's rate config key, `<keyPrefix><name>:rate:config`
(`queue:<name>:rate:config` by default).

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';

const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);

queue.process<{ url: string }>(
  'report',
  async (job) => {
    const response = await fetch(job.data.url, { signal: job.signal });
    return response.status;
  },
  { limiter: { max: 10, durationMs: 60_000 } },
);
```

### Recurring Jobs

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';

const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);

await queue.addRecurring('cleanup', {}, { cron: '0 0 * * *' }); // Daily at midnight UTC
await queue.addRecurring('cleanup', {}, { cron: '*/10 * * * *', id: 'cleanup-every-ten' });
```

- `addRecurring(name, data, { cron, id? })` stores one schedule per `id`; without `id` the job name
  is the id. Call it at every start on every replica: there is still one schedule.
- A second call without `id` and with another cron or other data is refused; with an `id` it
  replaces the schedule.
- `listRecurring()` lists the schedules; `removeRecurring(id)` removes one. A schedule whose code
  was deleted keeps adding jobs until `removeRecurring` removes it.
- After a pause one job is added for the missed times.
- The cron is read in UTC; for a time zone use the scheduler plugin.

The schedule lives with the adapter: on memory in the process, on Redis in the store, where each due
time adds one job across all replicas. RabbitMQ and SQS store none and refuse `addRecurring` with
`RecurringNotSupportedError`; run a scheduler job that calls `queue.add()` instead — with the
distributed lock on when several replicas run, which for Redis needs `keyPrefix`:

```typescript
import { CAPABILITIES, type IQueue } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    QueuePlugin({ adapter: 'rabbitmq', url: 'amqp://localhost:5672' }),
    SchedulerPlugin({
      distributedLock: {
        enabled: true,
        storage: 'redis',
        keyPrefix: 'my-app:',
        url: 'redis://localhost:6379',
      },
      jobs: [
        {
          trigger: 'cron',
          name: 'cleanup',
          expression: '0 0 * * *',
          handler: async () => {
            const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
            await queue.add('cleanup', {});
          },
        },
      ],
    }),
  ],
});
```

## Options

| Option               | Type                                                                 | Default                                                | Description                                                                                                                                                                                                                                                                                                                           |
| -------------------- | -------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `adapter`            | `'memory' \| 'redis' \| 'rabbitmq' \| 'sqs'`                         | `'memory'`                                             | Queue adapter type                                                                                                                                                                                                                                                                                                                    |
| `name`               | `string`                                                             | —                                                      | Instance name for multi-instance support; registers the capability `queue.<name>` and gives the instance its own default places (see `prefix` and `keyPrefix`)                                                                                                                                                                        |
| `url`                | `string`                                                             | `'redis://localhost:6379'`                             | Redis / RabbitMQ connection URL                                                                                                                                                                                                                                                                                                       |
| `client`             | `IRedisQueueClient \| IAmqpQueueConnection`                          | —                                                      | Injected client, bypassing the lazy import                                                                                                                                                                                                                                                                                            |
| `prefix`             | `string`                                                             | `'he.queue'`, or `he.queue@<name>:` when `name` is set | Queue-name prefix (RabbitMQ); it must leave room for queue names within AMQP's 255 UTF-8 bytes                                                                                                                                                                                                                                        |
| `sqs`                | `SqsQueueOptions`                                                    | —                                                      | SQS configuration; required when `adapter: 'sqs'`                                                                                                                                                                                                                                                                                     |
| `defaultMaxAttempts` | `number`                                                             | `3`                                                    | Default retry attempts; a whole number from 1 to 1000000                                                                                                                                                                                                                                                                              |
| `pollIntervalMs`     | `number`                                                             | `1000`                                                 | How often an empty queue is polled; while jobs are waiting, the next one starts as soon as a slot frees                                                                                                                                                                                                                               |
| `drainTimeoutMs`     | `number`                                                             | `10000`                                                | The longest `stop()` waits for running jobs before the adapter disconnects: a whole number from 0 to 2147483647; `0` does not wait. Anything else is a `RangeError` from `QueuePlugin(...)`                                                                                                                                           |
| `deadLetterTtlMs`    | `number`                                                             | — (retained forever)                                   | Retention for a dead-lettered payload (Redis only)                                                                                                                                                                                                                                                                                    |
| `keyPrefix`          | `string`                                                             | `'queue:'`, or `queue@<name>:` when `name` is set      | Redis namespace for every key, including recurring keys; non-empty, at most 128 characters, no control characters                                                                                                                                                                                                                     |
| `commandTimeoutMs`   | `number`                                                             | `15000`                                                | Bound on one Redis command (Redis only; `0` disables). A paused server makes `add()` reject and a poll record the failure instead of waiting forever. The server may still apply a timed-out command, so a rejected `add()` can still have enqueued the job — retrying it can run the job twice. Not applied to an injected `client`. |
| `persistentMessages` | `boolean`                                                            | `true`                                                 | Publish every job persistent so it survives a RabbitMQ restart (adapter `rabbitmq` only); `false` publishes transient messages                                                                                                                                                                                                        |
| `publishTimeoutMs`   | `number`                                                             | `15000`                                                | Bound on one job publish, including its broker confirm (adapter `rabbitmq` only); `0` disables it                                                                                                                                                                                                                                     |
| `processors`         | `readonly QueueProcessorEntry[]`                                     | —                                                      | Declarative `process()` registrations. A `QueueProcessorDefinition` is `{ name, processor, options? }`; factories resolve at `onInit`.                                                                                                                                                                                                |
| `results`            | `QueueResultsOptions \| false`                                       | —                                                      | Job-record bounds for `getJob`: `maxBytes` (64 KiB), `retainCompletedMs` (24 h), `retainFailedMs` (7 days), `maxRecords` (memory, 1000 per name); `false` keeps no records and `getJob` refuses. A `MemoryQueue` needs a clock to keep records. RabbitMQ and SQS refuse this option at plugin construction.                           |
| `behaviors`          | `readonly (IIngressBehavior \| RegistryFactory<IIngressBehavior>)[]` | —                                                      | Chain around every processor. It sees `kind: 'queue'`, job name, the delivered job, and its attempt count.                                                                                                                                                                                                                            |
| `diagnostics`        | `QueueDiagnosticsOptions`                                            | — (disabled)                                           | Opt-in minimized attempt and depth observations for the diagnostics connector — see below.                                                                                                                                                                                                                                            |

### Values that are refused

Options are checked in `QueuePlugin(...)`, and by the exported adapter and publisher classes when
you construct them yourself. A value of the wrong type is a `TypeError`, a number out of its range a
`RangeError`; for some numbers a wrong type is a `RangeError` too. Both name the option. An entry of
`processors` or `behaviors` is named with its index, and one a factory returns is checked when it is
resolved, during `start()`. A `client` that lacks a method the adapter uses is refused as well; the
queue does not connect somewhere else instead.

These arguments are checked before anything is stored:

| Argument                                     | Accepted                                                                                                                                                                                                                                             |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name` of any job                            | non-blank text without control characters                                                                                                                                                                                                            |
| `data` of `add` and `addRecurring`           | any value JSON can write; `null` for no data                                                                                                                                                                                                         |
| `maxAttempts`, `defaultMaxAttempts`          | a whole number from 1 to 1000000                                                                                                                                                                                                                     |
| `headers` of `add`                           | an object whose values are text                                                                                                                                                                                                                      |
| `concurrency` of `process`                   | a whole number of at least 1                                                                                                                                                                                                                         |
| `cron` of `addRecurring`                     | text with five fields — minute, hour, day of month, month, day of week; each a comma-separated list of `*`, numbers, ranges, `*/step` or `range/step`, with ascending ranges; a step is at most the field's number of values, such as 60 for minutes |
| `id` of `addRecurring` and `removeRecurring` | non-blank text without control characters, like a job name                                                                                                                                                                                           |
| `deadLetterTtlMs`                            | a number from 1 to 8640000000000000                                                                                                                                                                                                                  |
| `pollIntervalMs`                             | a whole number from 1 to 2147483647                                                                                                                                                                                                                  |
| a processor and its callbacks                | functions                                                                                                                                                                                                                                            |

`QueueProcessorDefinition<T = unknown>` uses method syntax: `processor(job: IJob<T>): unknown`. Its
resolved value is the job result. Typed payload processors fit the declarative list, and methods
retain their definition as `this`. The processor member is writable.

Declarative processors coexist with imperative `queue.process()` calls. Behaviours run in declared
order; a short circuit acknowledges the job, while a throw follows the retry, `onFailed`, and
dead-letter path. With no behaviours, the processor receives the original job directly and no chain
is allocated.

A behaviour also sees `IngressContext.consumer`, which the queue service sets to `job.name` — the
dispatch identity a behaviour keys per-consumer state on (an idempotency record, for example). It is
always present for a delivered job.

**Retry span vs an ingress lease.** A behaviour that claims a job for the duration of its work — the
[`idempotentIngress()`](https://github.com/setu-ts/setu-ts/tree/main/packages/idempotency-plugin)
behaviour is the one shipped — refuses a redelivery inside the claim's lease as `in-progress`, and
every refusal consumes an attempt. With the default 3 attempts and the 2 s / 4 s backoff the retry
span is 6 s, shorter than the default 30 s ingress lease, so a crashed holder's job is dead-lettered
rather than retried. For a job name you make idempotent, keep the queue's retry span ABOVE the
lease: with the default backoff that means `defaultMaxAttempts ≥ 6`.

## Chains and batches

Flows, chains and batches are not built: every analogue needs atomic parent-and-child state on one
store, which RabbitMQ and SQS cannot give. Two recipes cover the common shapes with the pieces that
ship.

**A chain** enqueues its next step from inside the processor, before it returns — at-least-once, so
a retry can duplicate the enqueue and each step's work stays idempotent:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';

const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);

interface ThumbStep {
  readonly imageKey: string;
  readonly width: number;
  readonly nextWidths: readonly number[];
}
declare function resizeAndStore(imageKey: string, width: number): Promise<string>;

queue.process<ThumbStep>('thumb', async (job) => {
  const { imageKey, width, nextWidths } = job.data;
  const thumbnailKey = await resizeAndStore(imageKey, width);
  const [nextWidth, ...remainingWidths] = nextWidths;
  if (nextWidth !== undefined) {
    await queue.add('thumb', { imageKey, width: nextWidth, nextWidths: remainingWidths });
  }
  return { thumbnailKey };
});
```

**A batch** records stable step IDs in an application row. Pass the same `stepId` on retries and
duplicate enqueues. After a step succeeds, call `markStepDone` to record its ID. A version conflict
re-reads the IDs before trying the update again.

```typescript
import { updateVersioned, VersionConflictError } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';

declare const database: IDatabaseService;
interface BatchRow {
  readonly id: string;
  readonly finishedStepIds: readonly string[];
  readonly version: number;
}

const repo = database.getRepository<BatchRow, string>('Batch');

async function markStepDone(batchId: string, stepId: string): Promise<number> {
  for (;;) {
    const row = await repo.findById(batchId);
    if (row === null) throw new Error('the batch row is missing');
    if (row.finishedStepIds.includes(stepId)) return row.finishedStepIds.length;

    try {
      const updated = await updateVersioned(repo, row.id, row.version, {
        finishedStepIds: [...row.finishedStepIds, stepId],
      });
      return updated.finishedStepIds.length;
    } catch (error) {
      if (!(error instanceof VersionConflictError)) throw error;
    }
  }
}
```

## Shutdown drain

On `app.stop()` the queue stops intake and waits — in its own `onStopping` hook, while the
application still serves — for the in-flight reserve tasks, recurring ticks and dispatched
processors, together, up to `drainTimeoutMs` (default `10000`; a whole number from `0` to
`2147483647`, `0` does not wait, anything else a `RangeError` from `QueuePlugin(...)`).

- The adapter disconnects at `onClose`, after the drain; `add()` keeps working throughout, because
  the service stays connected until `onClose`.
- Stopping hooks run in reverse registration order, so a plugin registered before the queue stops
  after this wait.
- Jobs still running are aborted one second before the bound ends, or halfway through a bound under
  two seconds; `0` aborts them at once.
- A reserve that is still open when the drain ends can hold the stop up to one second longer; a job
  it already claimed goes back without spending an attempt.
- A `QueueShutdownError` that a processor throws on its own is a normal failure: only the drain's
  own abort puts a job back without spending an attempt.
- Past the bound the queue logs one `queue drain timed out` warning with the number of running
  processors and the bound: Redis, SQS and RabbitMQ redeliver those jobs — after the visibility
  timeout or on the channel close — and the memory adapter loses them with the process, as it loses
  every queued job.
- An idle SQS long poll is cancelled when the drain starts rather than waited out, so it does not
  hold the drain. Cancelling cannot recall a message SQS is already handing over: that message
  becomes visible again after its visibility timeout, and the receive counts.
- When RabbitMQ does not answer, its adapter adds up to 10 seconds in the close hook for a
  connection it opened; count it under hooks.
- Several named `QueuePlugin` instances drain one after another, so the queue term is the sum of
  their bounds (`PUBLIC_API.md`, "The shutdown waits, in one place" carries the arithmetic for the
  generated deployment manifests).

Budget the queue drain with the kernel's own `drainTimeoutMs` and the shutdown hooks: queue, kernel
and hooks together must fit inside the orchestrator's grace period minus the pre-stop delay. For a
queue drain above 30 seconds, set `app.start({ hookTimeoutMs })` higher than the queue's
`drainTimeoutMs`.

## Queue observations

`diagnostics` exposes actual attempts and supported depths as minimized observations through the
local diagnostics connector's `GET /v1/queues` (`@setu-ts/diagnostics-plugin`). It never changes a
processor, a retry, `onFailed`, or a settlement.

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';

app.register(
  QueuePlugin({
    adapter: 'memory',
    diagnostics: {
      enabled: true,
      instanceAlias: 'mailer',
      // Exact job-name -> display-alias allowlist; unlisted names are neither observed nor counted.
      queues: { 'send-welcome-email': 'welcome-emails' },
      // Optional, separately bounded depth counting; absent by default.
      depths: { intervalMs: 30000, timeoutMs: 2000, concurrency: 2 },
    },
  }),
);
```

Every instance — named or not, observed or not — registers one source under
`CAPABILITIES.QUEUE_DIAGNOSTICS` as a multi provider, so named instances stay independently
observable. Without `diagnostics` that source answers `disabled` and dispatch is untouched.
`enabled` must be the literal `true`; aliases are 1–64 UTF-8 bytes with no control character (queue
aliases unique, at most 64 queues), and approving an alias is authorizing its disclosure.

Each observed attempt carries the approved queue alias, a session-local `j<N>` job alias, the
attempt number, monotonic timing, the processor `outcome` and the `settlement` — recorded only after
the adapter's settlement call returned, never inferred from the outcome. No payload, header, raw job
id, claim token, credential or error text is captured.

| Adapter    | Settlement evidence                                                                      | Depths                                     |
| ---------- | ---------------------------------------------------------------------------------------- | ------------------------------------------ |
| `memory`   | confirmed (in-process)                                                                   | `process-local`                            |
| `redis`    | confirmed (awaited server commands)                                                      | `shared-backend` when the client can count |
| `rabbitmq` | `unknown` — an AMQP `ack` has no broker confirmation (publishes are confirmed)           | `unavailable` (never zero)                 |
| `sqs`      | `unknown` — AWS can accept a delete through a superseded receipt handle without deleting | `unavailable` (never zero)                 |

Depth counting runs one non-overlapping cycle at bootstrap and one per `intervalMs`, over approved
job names this instance has a processor for; a count still pending after `timeoutMs` is reported as
timed out but keeps its slot until it settles. `shared-backend` counts from several instances or
replicas are the same inventory — never sum them.

A depth row describes the latest cycle only. A name that cycle did not read (timed out, failed, or
not reached because every slot was still held) has no row at all; the source's `failure` and
`depthCoverage: 'partial'` say why. A depth that cannot be read is never reported as a retained
zero.

## Seeing a job that failed for the last time

Register a logger plugin to log job failures. Without a logger, the queue emits no failure logs.

`IQueue.getJob(name, id)` reads a failed job's retained record on memory and Redis when records are
enabled. Redis needs a client with `eval`. The dead-letter queue itself has no accessor on `IQueue`.
For SQS dead-letter routing, see [SQS Retry and DLQ](#sqs-retry-and-dlq). The following surfaces
report final failures and queue depth:

| Surface                                  | Answers                                                               |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `ProcessOptions.onFailed`                | "This job is being abandoned" — log, alert, or compensate in process. |
| `queue_jobs_total{name,outcome}`         | "How often is this happening?" — the alertable rate.                  |
| The `queues` field in the health payload | "How many are sitting there right now?" — survives a restart.         |

The counter needs `@setu-ts/metrics-plugin` registered; without it no collector is built and
behaviour is unchanged. `outcome` is `completed`, `retried`, `dead_lettered` or `discarded` (an SQS
job deleted because `deadLetterQueues[name]` is `false`), and is counted only after the adapter's
settlement call succeeded: a settle that fails is counted when the job is delivered again. Depths
are reported by the memory and Redis adapters and OMITTED (never reported as zeros) on RabbitMQ and
SQS, whose counts need a management API.

`deadLetterTtlMs` bounds how long the retained payload lives. Without it the jobs hash grows for the
lifetime of the deployment — the retention exists for debugging, so dropping it by default would
remove the value it is there for.

Retention is enforced **per payload**: each dead-letter sweeps the dead set — which is scored by
dead-letter time — and deletes every entry older than the TTL along with its payload. A key-level
`EXPIRE` alone would not do this, because each new dead-letter renews it, so a queue that keeps
failing would retain its oldest payloads forever. The key-level expiry is kept beside the sweep as
the backstop for the case the sweep cannot reach: a queue that dead-letters once and then goes quiet
never runs another sweep.

The bound this gives is **at least the TTL, and at most the TTL past the last dead-letter** — so a
payload that dead-letters just before a short burst that then stops can live for just under twice
the TTL. Two mechanics produce that: the sweep only runs when a dead-letter arrives, so a payload is
dropped at the first dead-letter after its deadline rather than at the deadline itself; and the
backstop is armed from the dead-letter that armed it, because one shared key carries one deadline
and arming it from the oldest survivor would take the newer payloads with it before their own TTL
elapsed. It errs late by construction: dropping a payload early would discard exactly the debugging
data the option exists to keep. Exact per-payload expiry is not expressible here — Redis has no
per-member TTL on a sorted set, and the payloads share one hash.

With a client exposing `eval` — always true of the client the adapter builds — the payload move and
the dead-set insert run as one Lua script and are atomic. The rest of this paragraph describes an
injected client without `eval`, which keeps separate commands. The payload move is issued **before**
the dead-set insert, and that order is load-bearing: no two of these commands are atomic, and a
sweep starts from the dead set, so a member that became visible before its payload was written can
be swept by a concurrent `deadLetter` — deleting the member and stranding the payload where no later
sweep can reach it. Writing first means a sweep either misses the id, and a later one collects it,
or finds both together. Ordering closes that window; it does not make the sequence atomic, so a
process that dies mid-sequence can still leave a payload behind.

Setting it MOVES a dead job's payload from `queue:<name>:jobs` into `queue:<name>:dead-jobs`, and
the expiry is applied to that key and the dead set. It is never applied to the live jobs hash: that
key holds the payload of **every** job for the name, Redis keeps a key's TTL across later writes,
and a job whose payload has vanished cannot be returned by `reserve` — so expiring it would silently
discard work that was only waiting to run.

## Adapters

### MemoryQueue

In-memory queue for testing and local development. Jobs are lost on restart.

Payloads are stored as JSON text, as in Redis: each attempt gets its own copy, a `Date` arrives as a
string, and a payload JSON cannot write (a `bigint` or a cycle) rejects the call that adds it.

If you call `MemoryQueue` directly, give every job of a name its own id. Two running jobs with one
id share one entry, so when both are retried only one comes back. `QueuePlugin` gives every job a
new UUID.

### Redis key namespaces

Set `keyPrefix` on `QueuePlugin({ adapter: 'redis', keyPrefix: 'orders:' })` or
`new RedisQueue({ keyPrefix: 'orders:' })` to isolate applications sharing one Redis. The default
remains `queue:` so existing jobs are found after upgrading. Every key, including recurring and
dead-letter keys, uses the prefix. It must be non-empty, at most 128 characters and contain no
control characters; invalid values are refused at construction. The RabbitMQ `prefix` option is
separate and does not move Redis keys. Changing a deployed prefix requires draining or migrating its
existing jobs.

Keys are the prefix followed by the job name, and job names may contain `:`. Isolation therefore
holds only when no prefix on one Redis is a string prefix of another: `app:` with a job named `b:x`
and `app:b:` with a job named `x` both use `app:b:x:*`. Choose sibling prefixes such as `orders:`
and `billing:`, never nested ones. The adapter cannot check this, because one application never sees
another's prefix.

### RabbitMQ recovery

Connection and channel faults start automatic reconnect with full-jitter backoff. Readiness is down
during the fault window. An injected connection receives a fresh channel only; the caller owns
reconnecting that connection. Queues are re-declared lazily after recovery. RabbitMQ returns unacked
jobs for at-least-once redelivery: a job can run twice across an outage, and every redelivery spends
an attempt — also one that reaches the application after a lost connection (see
[Claims and dead workers](#claims-and-dead-workers)). Make processors idempotent. Disconnect stops
scheduled reconnects and removes listeners. It waits at most 5 seconds each for RabbitMQ to answer
the channel's and the connection's close, then ends a connection the adapter opened; a reconnect
closes the old pair the same way. Each delivery has a fresh claim token: two messages with one job
id settle apart, and a pre-outage delivery cannot settle the redelivered message. A late ack, retry
or dead-letter rejects with the internal `StaleClaimError`, reported by the service as a failed
settlement.

### RedisQueue

Redis-backed queue using sorted sets for delayed job storage. Supports persistence and distributed
processing.

Each transition (`enqueue`, `reserve`, `ack`, `requeue`, dead-lettering) runs as one Lua script
through the client's `eval`, so a command that times out locally cannot leave a job half moved. An
injected client without `eval` keeps the separate commands. The scripts touch several
`<keyPrefix><name>:*` keys with no hash tag, so a Redis Cluster client is not supported: it would
refuse them with `CROSSSLOT`.

Dead letters:

- A stored job that cannot be read is moved to the dead set, and the other jobs run.
- Read jobs with `getJob` and schedules with `listRecurring`, not from the keys.

Without `eval`, recurring schedules keep the separate commands:

- Several replicas can add one due time twice. So can one replica that stores its schedule again
  after the Redis clock went back.
- A recurring operation is refused when the client has neither `eval` nor raw commands (`call`).

### Claims and dead workers

Redis 5 or later is required: the lease scripts use `TIME` before writes under script-effects
replication. `RedisQueueOptions.visibilityTimeoutMs` and the flat
`QueuePluginOptions.visibilityTimeoutMs` default to `30000`. A duration from `1000` to `2147483647`
is required, so renewal never runs more often than every 333 ms; invalid values throw `RangeError`
at construction. Each reservation sets its lease deadline by Redis server time and mints a token
with `INCR <keyPrefix><name>:claimseq`. With `eval`, waits and due jobs follow the Redis server's
clock: the scripts read it where they write a due time, so replicas whose clocks disagree still
agree about when a job is due. Reclaimed jobs become due at once. The service renews the claim every
`Math.floor(visibilityTimeoutMs / 3)` ms while the processor runs, without overlapping renewal
calls. A failed or false renewal is reported once per delivery; the processor continues.

On reserve, up to the requested limit of expired claims return to ready. Each reclaim counts as an
attempt: a delivery has `max(stored attempts, 1) + stalls`. Once that exceeds `maxAttempts`,
dispatch calls `onFailed` (if configured) and then dead-letters it without running the processor, so
an abandoned job sends the same signal as a final failed attempt. The claim is renewed while
`onFailed` runs, as it is during a processor, so a slow callback is not reclaimed; one that never
settles holds its concurrency slot, like a processor that never settles. Orphan ids without payloads
are removed. A timed-out reserve that Redis eventually applies is recovered by this same lease.
Settlement clears claims and stalls; a stale ack, retry or dead-letter rejects with internal
`StaleClaimError` and the service reports a failed settlement, leaving the current delivery intact.
Payload bytes are unchanged by reclaim.

Delivery is at least once: a process death, GC pause or event-loop stall longer than the lease can
run a job twice. A lost delivery spends an attempt on every broker, RabbitMQ included, also after a
lost connection: with `maxAttempts: 1` the job goes to the dead queue with `onFailed` and does not
run again. Make processors idempotent and raise the lease for expected pauses. An alive but stuck
processor keeps renewing and is not reclaimed. Drain old replicas before upgrading, since
pre-upgrade processing entries are immediately reclaimable. Claim tokens fence deliveries; they are
not authorization. A Redis writer can read them and already has access to delete jobs; Redis ACLs
are the security boundary.

An injected client without `eval` keeps the old multi-command behavior, with no claims or reclaim.
`connect()` reports once through the connection-error reporter that `visibilityTimeoutMs` is
inactive. The client the adapter builds always has `eval`.

### RabbitMqQueue

RabbitMQ-backed queue polling per-name durable queues through the default exchange. Delayed jobs and
retries wait in the shared delay levels of the plugin's prefix (see
[RabbitMQ Adapter](#rabbitmq-adapter)). Jobs are published persistent through a confirm channel.
Requires the `amqplib` package at runtime (or an injected `IAmqpQueueConnection`).

- Each connection attempt is bounded at 10 seconds in total, TCP and AMQP handshake together, so a
  broker that never answers, or answers too slowly, is retried rather than waited on; a connection
  that opens after its attempt expired is closed at once.
- `publishTimeoutMs` also bounds each declaration step at the start.

- A message whose body is not a stored job is moved with its bytes unchanged into the dead queue and
  acknowledged, with a warning that does not quote the body; the other jobs of the batch run.
- If the dead queue refuses that move, a warning says so at most once a minute, fetching stops, and
  the message stays unacknowledged until the channel closes, when RabbitMQ redelivers it and the
  move is tried again.
- A dead-letter that RabbitMQ refuses or does not answer costs one warning; the job is not run
  again, and the plugin tries the dead queue again every minute. Each lost answer can leave another
  copy of the job in the dead queue.
- A job whose data is nested thousands of levels deep cannot be written again: while it has attempts
  left, a retry or a second delivery moves it to the dead queue without running `onFailed`.
- A retry whose publish RabbitMQ refuses still puts the job back, with the next attempt number.
- A job over the server's `max_message_size` makes `add()` reject with a `RangeError` whose `code`
  is `MESSAGE_TOO_LARGE`.
- A queue or exchange deleted by hand is declared again by the next `add()` after one failure —
  except `<prefix>.delay.deliver`: jobs wait in RabbitMQ and arrive a few minutes after the next
  connect.

The adapter declares a name's queues before it consumes from it. When RabbitMQ refuses one, because
it exists with other settings or the server's default queue type does not support them (406), or the
user may not declare it (403), the adapter throws `RabbitMqQueueRefusedError`, whose `queue` and
`code` say which and why. A processor in `QueuePlugin({ processors })` makes `app.start()` fail with
it; one registered later is reported once and its name is not polled until the application restarts,
while other names keep working. `add()` throws it too, and checks again on the next call. Any other
failure to declare is treated as an outage and tried again. On a 406 for an existing queue, let the
version that declared it, or another consumer, finish the waiting jobs, then delete the queue and
restart; this process cannot empty it. On a 403, grant the user the permission.

### SqsQueue

AWS SQS-backed queue using the AWS SDK `@aws-sdk/client-sqs`. The adapter never creates queues:
create every queue this process enqueues to or consumes, and any dead-letter queues and their
redrive policies, before starting — `queues` and `deadLetterQueues` name existing queues by URL. A
user name or password in a queue URL is removed before the SDK sees it: SQS does not use them, and
the SDK can print the URL. Pass `credentials` instead. Supports visibility timeouts, delayed jobs
(up to 15 minutes via `DelaySeconds`), claim renewal and dead-letter forwarding. Attempts are SQS's
own `ApproximateReceiveCount`, plus the attempts recorded when a shutdown put a job back (see
[Shutdown and attempts](#shutdown-and-attempts)). Requires the `@aws-sdk/client-sqs` package at
runtime (or an injected transport). The health probe reads each configured queue with
`GetQueueAttributes` and reports a missing queue as down.

| `sqs` option               | Default  | Meaning                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `queues`                   | required | Job name to queue URL, for every name this process enqueues to or consumes; one standard queue per name                                                                                                                                                                                                                              |
| `deadLetterQueues`         | `{}`     | Consumed job name to dead-letter queue URL, or `false` to discard exhausted jobs of that name                                                                                                                                                                                                                                        |
| `visibilityTimeoutSeconds` | `30`     | Visibility timeout taken at each receive and renewed while the processor runs; an integer from 1 to 43,200, else a `RangeError`                                                                                                                                                                                                      |
| `region`, `credentials`    | —        | Passed to the SDK client                                                                                                                                                                                                                                                                                                             |
| `endpoint`                 | —        | Custom endpoint (ElasticMQ, LocalStack)                                                                                                                                                                                                                                                                                              |
| `client`                   | —        | An injected `ISqsTransport`; the SDK is not loaded                                                                                                                                                                                                                                                                                   |
| `requestTimeoutMs`         | `15000`  | Whole command bound including SDK retries; `0` disables, except for the calls a shutdown waits for (10 seconds each). Receive uses `min(2147483647, waitTimeSeconds * 1000 + requestTimeoutMs)` (0 remains unbounded). Redrive reads stay at `min(requestTimeoutMs, 10000)`, or 10000 at 0. The health probe has its own bound below |
| `waitTimeSeconds`          | `20`     | Long poll duration, integer 0–20; 0 restores short polling                                                                                                                                                                                                                                                                           |

SQS send, delete and visibility commands and `SnsPublisher.publish` / `publishJob` use
`requestTimeoutMs` (15000 ms; `0` disables, except for the calls a shutdown waits for), including
SDK retries. Receive uses the composed bound above; redrive reads and health probes retain their
separate finite bounds. SNS uses ambient timers when no runtime is supplied. Expired operation calls
abort their SDK signal and throw `BackendOutcomeUnknownError` (504). A refused connection, HTTP 5xx
or throttling answer is 503, upgraded to 504 after multiple SDK attempts; connection loss in flight
is 504. Other SDK refusals pass through unchanged. An injected transport is bounded even if it
ignores the optional trailing `{ abortSignal }` on its methods.

Long polls run independently per consumed name, with at most one reserve per name. A message
arriving during a wait is received immediately. Disconnect aborts in-flight receives, awaits the
reserve tasks and dispatches nothing returned from an old connection generation. A custom transport
that ignores the signal holds the stop at most one second longer. Fifty or more configured names
with long polling can exhaust the SDK's default 50 HTTP sockets and delay sends; the adapter warns
once at connect. On the SDK path, the probe uses a separate one-attempt SDK client.

The SDK path probes every distinct URL in `queues` with `GetQueueAttributes(['QueueArn'])`, in
parallel. Each call is bounded at `min(1500, floor(0.75 * health.probeTimeoutMs))` ms: the default
2000 ms outer bound gives 1500 ms per call; a configured 1000 ms gives 750 ms, so a hung endpoint
reads down before the outer timeout. At an outer bound of 1 ms, the rounded call budget is 0 and the
probe reads down without issuing a request. On the SDK path, the probe explicitly selects its
separate one-attempt SDK client, independently of the attribute list. An injected transport with
`getQueueAttributes` is probed through its own method, with the same adaptive bound and
`abortSignal`. The SDK request aborts on expiry. A missing queue, network failure, timeout or HTTP
5xx reads down; another answer below 500 (including a 403 access refusal) proves reachability.
`sqs:GetQueueAttributes` is needed to detect a missing queue, including for a name explicitly
configured to discard; readiness can pass without that permission because 403 proves reachability.
Redrive-policy reads still need the permissions described in
[SQS Retry and DLQ](#sqs-retry-and-dlq). An injected transport without that method can supply
`isHealthy`; without either, reachability stays unknown.

### Queue health, retry delay and loop logging

`QueuePluginOptions.health` configures `probeCacheMs` (integer 0–2147483647, default 5000) and
`probeTimeoutMs` (integer 1–2147483647, default 2000). `probeCacheMs: 0` probes on every read;
failed outcomes use the same cache TTL as successes. An invalid value throws `RangeError` at
construction. Use `HealthPlugin({ readiness: { exclude: ['queue'] } })` to keep a queue outage out
of readiness (use the named capability for a named instance).

`retryDelayMs` applies to every adapter: a non-negative finite number supplies a fixed delay, or a
function receives the attempt that just failed (1 on first delivery) and returns milliseconds.
Omitted or `undefined`, exponential backoff stays unchanged. Other runtime types, including `null`,
strings, objects and booleans, and negative or non-finite numbers throw `RangeError` synchronously
at `QueuePlugin(...)` or `QueueService` construction. A result is clamped to 0–2147483647; a
throwing function or non-finite result warns once and retries with no delay. SQS still clamps the
delay to the remaining visibility budget.

A reserve outage logs `queue reserve failed` at warn once per name and episode (at error when the
logger has no warn); the first successful reserve logs `queue reserve recovered` at info with its
failure count. Other loop failures follow the same episode rule. Every queue loop-failure line
(`queue reserve failed`, `queue poll failed`, `queue recurring failed`, `queue depth-probe failed`,
`queue recurring enqueue failed`) uses the one-line `describeError` rendering for its `error`
metadata, including the error name and available classifiers/causes, with URL userinfo masked and no
stack field added. Job-processing failures keep their own error reports. RabbitMQ enqueue answers
503 for definite refusal and 504 for an expired publish or a channel lost after writing and before
confirmation.

#### Long jobs

While a processor runs, the adapter extends the message's visibility every third of
`visibilityTimeoutSeconds`, reducing timeout-driven redelivery. SQS can still deliver more than
once, so keep processors idempotent. Renewal also continues through `onFailed` and the dead-letter
forward, and stops only for the final delete or visibility change. SQS caps a message's visibility
at 12 hours from the receive; the adapter asks for no more than the time left and stops extending at
the cap, after which the job is reported as stale (`queue job claim renewal failed`) and SQS
delivers it again. A settle (`ack`, retry or dead-letter) for a claim the adapter no longer holds
fails and is reported as `queue job settlement failed`; it is not counted. One exception: once a
dead letter's copy has reached its target, the source delete is always attempted and the settle
counts; if the claim lapsed during the forward, a warning says the source may be delivered and
dead-lettered again (SQS ignores a delete through a superseded receipt handle).

#### Shutdown and attempts

SQS counts every receive and cannot take one back, so a job stopped by a shutdown would lose an
attempt. The adapter instead sends an unchanged copy to the same queue with a `setu-spent-attempts`
attribute holding the attempts really spent, then deletes the original. The next delivery adds that
number to SQS's own count. `disconnect()` waits for the send, a claim renewal still in flight and
the delete, each bounded by `requestTimeoutMs` (10 seconds when that is `0`).

If the copy cannot be sent, the original is released, that delivery counts as an attempt, and one
warning says so. The same happens with an injected transport whose `receive` does not report
`messageAttributes`, and to a job that has spent more than 1000 attempts. A processor that ignores
its signal keeps its message until the visibility timeout, and that delivery counts too.

#### SQS Retry and DLQ

Every name this process consumes needs a dead-letter target. Before its first poll the adapter reads
the queue's `RedrivePolicy` and settles one of three:

1. **`deadLetterQueues[name]` is a URL.** That queue is the target.
2. **No entry, and the queue has a redrive policy.** The policy's `deadLetterTargetArn` is the
   target, resolved to a URL with `GetQueueUrl`.
3. **`deadLetterQueues[name]` is `false`.** Exhausted jobs are discarded: `onFailed` still runs
   once, the message is deleted, a warning names the job (never its payload), and `queue_jobs_total`
   counts `discarded`. The queue's attributes are not read.

With none of these, the consumer is refused with `SqsDeadLetterTargetMissingError`, whose `reason`
says why (`no-target`, `policy-unreadable`, `attributes-unavailable` or `target-unresolvable`) and
whose `cause` holds the read error when there was one. A processor declared in
`QueuePlugin({ processors })` makes `app.start()` fail; an imperative `process()` is reported once
per refusal reason (a changed transient reason, or a transient failure that turns definite, is
reported again) and that name is not polled until a target is proved, its messages left in SQS. Only
`attributes-unavailable` and `target-unresolvable` are retried on later polls, after 1, 2, 5, 10,
then 30 seconds (repeated); other refusal reasons stay stopped until reconnect. A name the process
only enqueues to is never checked.

A job that exhausts its attempts, or that a dead worker abandoned, is sent unchanged to the target
with three message attributes, then deleted from the source:

| Attribute                 | Type     | Value                                                      |
| ------------------------- | -------- | ---------------------------------------------------------- |
| `setu-dead-letter-reason` | `String` | `attempts-exhausted`, `abandoned` or `unreadable`          |
| `setu-attempts`           | `Number` | The receive count                                          |
| `setu-source-message-id`  | `String` | The source message's SQS id, as in the warning and the log |

No error text is attached, and attributes the producer set are not carried over. On `SendMessage`
error code `InvalidParameterValue` (SQS's code for a message over the size limit, which it also uses
for other invalid parameters), the adapter logs a warning for that forward and retries the unchanged
body once without the `setu-` attributes, which count toward the size limit. If the send fails, the
source is kept and the job comes back after its visibility timeout, takes the dead-worker path, runs
`onFailed` again and is forwarded again. Without a redrive policy on the queue, a send that keeps
failing (target deleted, `sqs:SendMessage` or KMS denied) repeats that every timeout; a redrive
policy bounds it, because SQS then takes the message itself. If the delete fails after the send, a
duplicate-risk error is logged.

**When the queue's redrive policy is lower than the job's attempts.** SQS moves a message itself on
the receive after `maxReceiveCount`, without the framework seeing it. So when a policy exists, a
job's attempts are lowered to `maxReceiveCount - 1` (at least 1), and the adapter warns once for the
name. That keeps one receive in hand, so `onFailed` runs even when a worker dies on the last
attempt. Set `maxReceiveCount` to `maxAttempts + 1` to keep every attempt. With `maxReceiveCount` 1
the warning adds that a worker dying on its only attempt leaves the message to SQS's own redrive,
without `onFailed`.

**A message the adapter cannot read** (not JSON, not the job envelope, a different job name, or an
invalid receive count) is sent unchanged to the same target with reason `unreadable` and deleted, or
deleted when the name is `false`. A warning names the job name, the reason and the SQS message id,
never the body. It runs no `onFailed` and is not counted. If the forward or the delete fails, the
message is left for its visibility timeout and warned again on the next receive. Unless the name is
`false`, a copy may then already be at the target: always after a failed delete, and possibly after
a forward that timed out. `disconnect()` waits for these calls too, each bounded by
`requestTimeoutMs` (10 seconds when that is `0`). An SNS `SubscriptionConfirmation` delivered to the
queue is retired this way: confirm a subscription from the console or the CLI.

**AWS rights a consumer needs:** `sqs:ReceiveMessage`, `sqs:DeleteMessage` and
`sqs:ChangeMessageVisibility` on the source queue; `sqs:SendMessage` on it too, to give an attempt
back at shutdown; `sqs:GetQueueAttributes` on it (not for a name set to `false`); `sqs:GetQueueUrl`
when the redrive policy names the target; `sqs:SendMessage` on the target; and `kms:GenerateDataKey`
and `kms:Decrypt` for each of the two queues that uses a customer-managed KMS key. With
`deadLetterQueues[name]` a URL and the attribute read refused, the adapter warns once and continues
without lowering attempts. A read that failed for a passing reason (a connection fault, a timeout,
throttling or a 5xx answer) also warns once, and is repeated beside later polls, after 1, 2, 5, 10,
then every 30 seconds; the attempts are lowered once it succeeds.

#### SNS to SQS

`SnsPublisher.publishJob(name, data, options?)` publishes the job envelope `SqsQueue` reads, so one
publish reaches every SQS queue subscribed to the topic whose processor consumes `name`. Both raw
and wrapped (non-raw) subscriptions are read: the adapter unwraps an SNS `Notification`. A `.fifo`
topic is refused at construction.

When one topic carries several job names, filter each subscription, or a queue retires the names it
does not consume as unreadable. The name is in the message body, so the filter needs the
`MessageBody` scope:

```json
{
  "FilterPolicyScope": "MessageBody",
  "FilterPolicy": { "name": ["report.build"] }
}
```

```typescript
import { SnsPublisher } from '@setu-ts/queue-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';

const publisher = new SnsPublisher({
  topicArn: 'arn:aws:sns:us-east-1:123456789012:reports',
  // `runtime.uuid()` supplies the job id when `options.id` is absent.
  runtime: createRuntimeServices(),
});
await publisher.connect();
await publisher.publishJob('report.build', { reportId: 'r-1' });
```

| `publishJob` option | Default                                    | Meaning                                      |
| ------------------- | ------------------------------------------ | -------------------------------------------- |
| `id`                | `runtime.uuid()`                           | The job id; without `runtime` it is required |
| `maxAttempts`       | the consuming queue's `defaultMaxAttempts` | Omitted from the envelope when not given     |
| `headers`           | —                                          | Copied into the envelope's job headers       |

With `SnsPublisherOptions.telemetry`, `publishJob` runs in a producer span and writes its
`traceparent` into the envelope headers, so the consuming processor joins the trace. Nothing is sent
as SNS message attributes: SNS drops a message with more than 10 attributes bound for a raw SQS
subscription. `publish(message)` still sends a raw body for subscribers that are not this adapter;
`SqsQueue` cannot read it. An SNS notification's signature is not verified: the queue's access
policy decides who can deliver to it, as for any `SendMessage` caller.

#### SQS E2E

The SQS adapter includes guarded E2E tests against ElasticMQ or LocalStack (`SQS_ENDPOINT_URL`).
They verify enqueue→reserve→ack round-trips, queue isolation, visibility retry progression,
dead-letter forwarding and a job longer than the visibility timeout. The SNS to SQS round trip runs
against LocalStack when `AWS_LOCALSTACK_ENDPOINT_URL` is set; CI does not run it.

## Trace propagation

A queue job is deferred work whose whole diagnostic value is "which request caused this". With a
`CAPABILITIES.TELEMETRY` provider registered, a job joins the trace of the request that enqueued it:
`queue.add()` runs inside an `enqueue <name>` producer span and writes its W3C `traceparent` into
`AddJobOptions.headers`, and every processor runs inside a `process <name>` consumer span parented
from `IJob.headers`.

Every registration route is covered — the `processors` arm, a `processors` factory, and an
imperative `queue.process()` through the resolved capability — and all four adapters carry the map
end to end. An ingress behaviour reads it as `IngressContext.headers`, the same member the
`'messaging'` arm uses.

```typescript
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';
import { CAPABILITIES, type IQueue } from '@setu-ts/common';

app.register(
  TelemetryPlugin({
    serviceName: 'orders',
    exporter: 'otlp',
    endpoint: 'http://localhost:4318/v1/traces',
  }),
);
app.register(QueuePlugin({ adapter: 'redis', url: 'redis://localhost:6379' }));

app.router.post('/orders', async (ctx) => {
  const queue = ctx.services.get<IQueue>(CAPABILITIES.QUEUE);
  // Both the enqueue and the eventual processing join THIS request's trace.
  await queue.add('order.export', { id: 'o-1' }, { headers: { 'x-tenant': 't-1' } });
  return ctx.response.json({ accepted: true });
});
```

`headers` is a public option and its delivery never depends on which capabilities are registered: a
map you pass reaches the processor with or without telemetry. What telemetry adds is the
`traceparent` alongside it.

**Semantics.** `IJob.headers` mirrors `MessageMetadata.headers` exactly — `{}` means the channel was
read and carried nothing; **absent** means there was no channel. It is never substituted, so "this
job had no cause recorded" stays distinguishable from "the cause was lost".

**Without telemetry** nothing is injected and behaviour is byte-identical to before. A job carrying
no `traceparent` starts a root span rather than failing. `addRecurring` is deliberately untraced: a
recurring job fires on a schedule, so the call that registered it is not the cause of any run.

**Known limitation.** With `behaviors` configured, a behaviour runs OUTSIDE the consumer span,
because the behaviour chain is applied by a service subclass that is necessarily outermost at
dispatch. The processor's own work is correctly parented regardless, and with no behaviours
configured the question does not arise.

## Baggage propagation

With telemetry and baggage enabled, traced queue publishers and the SNS publisher send allowlisted
W3C baggage alongside the trace headers. For traced queue jobs, delivery filters baggage against the
consumer's allowlist before activating the job span.

## License

MIT

## Health indicator

Registered under the queue's capability token. It reports two signals: the adapter's lifecycle
(`isReady()`) and its reachability (`isHealthy()`).

| Status | Meaning                                                                                                                                                                       |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `up`   | The adapter is connected and reachable, or its reachability is unknown — no liveness check, or a probe that did not answer within its 2 s bound (`reachable` is `'unknown'`). |
| `down` | The adapter is not connected, or is connected but unreachable.                                                                                                                |

`data` reports `{ adapter, reachable }`, where `reachable` is `true`, `false`, or `'unknown'` when
the adapter has no liveness check.

**Probes and readiness.** The reachability check is cached for 5 s and bounded at 2 s. The RabbitMQ
check opens and closes a throwaway AMQP channel on the connection, so a paused broker cannot report
`reachable: true`; a refused round trip answers `false`. A check that does not answer within the 2 s
bound reports `up` with `reachable: 'unknown'` and no depth counts: a hung probe is not evidence the
backend is down. A check that answers `false` — a stopped broker — reads `down` at once. The Redis
adapter answers `false` without I/O when the client's own `status` says it lost its connection
(`reconnecting`, `close`, `end`): ioredis parks a stopped server's commands in its offline queue, so
a ping there would hang like a paused server's and read `unknown`. A paused Redis keeps its TCP
connection, so it reads `up` with `reachable: 'unknown'`. A client that has not connected yet
(`wait`, `connecting`, such as an injected lazy client) still pings, which connects it. The
indicator counts toward readiness by default; the health plugin's `readiness` option overrides it by
name.

## Exports

| Export                             | Kind      |
| ---------------------------------- | --------- |
| `adaptSnsModule`                   | function  |
| `adaptSqsModule`                   | function  |
| `loadSnsModule`                    | function  |
| `loadSqsModule`                    | function  |
| `QueuePlugin`                      | function  |
| `MemoryQueue`                      | class     |
| `QueueBackendUnavailableError`     | class     |
| `RabbitMqQueue`                    | class     |
| `RabbitMqQueueRefusedError`        | class     |
| `RecurringNotSupportedError`       | class     |
| `RedisQueue`                       | class     |
| `SnsPublisher`                     | class     |
| `SqsDeadLetterTargetMissingError`  | class     |
| `SqsDelayTooLongError`             | class     |
| `SqsQueue`                         | class     |
| `SqsQueueNotConfiguredError`       | class     |
| `AddJobOptions`                    | interface |
| `IJob`                             | interface |
| `IQueue`                           | interface |
| `ISnsTransport`                    | interface |
| `ISqsTransport`                    | interface |
| `ProcessOptions`                   | interface |
| `QueueDepthDiagnosticsOptions`     | interface |
| `QueueDepths`                      | interface |
| `QueueDiagnosticsOptions`          | interface |
| `QueueLogger`                      | interface |
| `QueuePluginOptions`               | interface |
| `QueueProcessorDefinition`         | interface |
| `RabbitMqQueueOptions`             | interface |
| `RecurringOptions`                 | interface |
| `RecurringSchedule`                | interface |
| `RedisQueueOptions`                | interface |
| `SnsPublisherOptions`              | interface |
| `SnsSdkModule`                     | interface |
| `SqsQueueOptions`                  | interface |
| `SqsReceivedMessage`               | interface |
| `SqsSdkModule`                     | interface |
| `JobProcessor`                     | type      |
| `QueueAdapterType`                 | type      |
| `QueueProcessorEntry`              | type      |
| `SqsDeadLetterTargetMissingReason` | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#queue-setu-tsqueue-plugin).
