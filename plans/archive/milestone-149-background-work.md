# Milestone 149 — Background Work and App Services

> **Status:** Plan approved: D1–D15 all as recommended (maintainer, 2026-12-11, "Yes, all A",
> relayed by the coordinating session). An independent plan review on 2026-12-11 raised twelve
> decisions, R1–R12 in §3.17, all approved as recommended (maintainer, 2026-12-11, "Yes, all A");
> §3.17 also lists the other review fixes. Where §3.17 and an earlier section differ, §3.17 wins.
> Implementers: split A (maintainer, 2026-12-11). Branch: `feat/m149-background-work`, cut from
> `origin/develop` at `ed840f318`. `develop` and `main` are protected; all work and fixes stay on
> this branch until it merges as one merge request.

## 0. Objective & scope

M149 closes the background-work and app-service gaps the 2026-12-04 plugin gap hunt registered
(async register rows A-4, A-6, A-7, A-8, A-9, M-1, M-3, M-4, W-1; app-services rows N-3, ST-2, ST-4
and that register's own M-3, the mail row). Twelve ROADMAP rows plus one ergonomic row the
maintainer added on 2026-12-10: job lifecycle handlers on `@Processor` classes and
`job.updateProgress()`, built on the same implementation as the function form.

- **In scope:** the twelve ROADMAP rows and the lifecycle-handler row, each in the form §3 decides.
  Packages: `queue-plugin`, `messaging-plugin`, `worker-pool-plugin`, `notification-plugin`,
  `storage-plugin`, `mail-plugin`; additive `common`; and, beyond the ROADMAP package list, four
  packages the rows reach (D15): `decorator-plugin` (`@OnJobEvent`), `runtime` (the worker message
  port and the hosts that post it), `cloudflare-plugin` (`WorkersQueue` builds `IJob`;
  `WorkersBroker` delays natively), and `database-plugin` for one store factory, built only after
  M148 merges (D11).
- **NOT this milestone:** a queue dashboard (ROADMAP); job management beyond `getJob` (cancel,
  retry, list failed — async row A-1, unscheduled); caller-supplied job ids (A-2); queue, mail and
  notification fakes (decorator ergonomics, !30, `@setu-ts/testing`); `packages/cli` and
  `packages/sdk` (the M143f/M143k CLI lane owns them — hand-over notes in §9); `database-plugin`,
  `audit-plugin`, `auth-plugin`, `multi-tenancy-plugin`, `cache-plugin` until M148 merges.

### 0.1 Scope rules recorded from the maintainer (2026-12-07 and 2026-12-10)

1. Every deliverable is screened with three questions, answered in §0.2: (Q1) does the edge, hosting
   platform or orchestrator already own this job; (Q2) do existing industry tools or libraries
   already do it; (Q3) what do other frameworks do, with primary sources. A deliverable that fails
   Q1 or Q2 becomes a recipe, a library wiring or "not in scope", and goes to the maintainer with a
   comparison table before it is built.
2. Row 5 (scheduled delivery) is not decided. The earlier suggestion, "broker-native only, refuse
   elsewhere", is raised again as D7 with a table.
3. The job lifecycle row: completed, failed and progress handlers on `@Processor` classes plus
   `job.updateProgress()`, delivered with row 2. The decorator and the function form share one
   implementation (CLAUDE.md one-capability rule). Analogue: NestJS `@OnWorkerEvent` and
   `updateProgress` (docs.nestjs.com/techniques/queues). Own table: D3.
4. Cuts recorded for the sibling milestones that M149 must not reopen: IP allow/deny lists cut from
   M147; tenant provisioning is a migration-tool recipe in M148; SQL driver instrumentation in M150
   wires OpenTelemetry packages.

### 0.2 Screening (Q1, Q2, Q3) per deliverable

The framework column's primary sources are in §10; the full survey with quotes is kept outside the
repository (side-session notes, `m149-framework-survey.md`).

| Row                             | Q1 platform owns it?                                                                         | Q2 library already does it?                                                   | Q3 frameworks                                                                                    | Result                                              |
| ------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| 1 Job timeout                   | No                                                                                           | No: BullMQ documents no timeout and tells apps to use an AbortController      | Celery hard/soft limits, Laravel `$timeout`                                                      | Build (D1)                                          |
| 2 Progress and result           | No                                                                                           | BullMQ stores both, but only on its own Redis                                 | BullMQ `updateProgress`/`returnvalue`, Celery result backend                                     | Build (D2)                                          |
| Lifecycle handlers              | No                                                                                           | No                                                                            | NestJS `@OnWorkerEvent`, BullMQ worker events, Laravel `Queue::after`                            | Build (D3)                                          |
| 3 Priorities and rate limits    | Partly: RabbitMQ has native priority; SQS has none                                           | No                                                                            | BullMQ `priority`/`limiter`, RabbitMQ `x-max-priority`, Celery per-worker `rate_limit`           | Build (D4, D5)                                      |
| 4 Flows, chains, batches        | No                                                                                           | Yes, on one backend: BullMQ flows (Redis), Laravel batches (a database table) | BullMQ, Laravel, Celery canvas                                                                   | Recipe (D6)                                         |
| 5 Scheduled delivery            | Yes, on some brokers: Service Bus, NATS 2.12+, Cloudflare Queues, RabbitMQ 4.4 quorum queues | No                                                                            | MassTransit scheduler or transport delay; Spring AMQP delivery time                              | Build on the brokers that own it (D7)               |
| 6 Batch consumption             | Partly: native batch receive on Kafka, Service Bus, SQS, Cloudflare                          | Client libraries batch, but the broker abstraction hides them                 | Spring Kafka/AMQP batch listeners, MassTransit `Batch<T>`                                        | Build (D8)                                          |
| 7 Sagas                         | No                                                                                           | Yes: XState, DBOS, Temporal, Restate, Inngest                                 | MassTransit state machines (persistent), NestJS sagas (in memory)                                | Recipe (D9)                                         |
| 8 Transferables                 | No                                                                                           | Piscina `transferList` (Node only)                                            | Node, Web Worker and Deno `postMessage` transfer                                                 | Build (D10)                                         |
| 9 Database notification channel | No (hosted inboxes such as Novu exist)                                                       | No for this framework's store                                                 | Laravel `database` channel, Rails Noticed                                                        | Build (D11)                                         |
| 10 Signed upload and multipart  | Yes: S3, GCS and Azure sign and assemble                                                     | Yes: the SDKs (`@aws-sdk/lib-storage`, presigner)                             | Laravel `temporaryUploadUrl`, Rails direct uploads                                               | Library wiring through the existing providers (D12) |
| 11 Image variants               | Yes: Cloudflare Images, imgproxy                                                             | Yes: sharp                                                                    | Rails variants (libvips), Laravel 13 `Image` over Intervention                                   | Recipe (D13, as ROADMAP states)                     |
| 12 Mail events                  | No                                                                                           | nodemailer plugins cover SMTP only                                            | Laravel `MessageSending`/`MessageSent`, Symfony `MessageEvent`, Rails interceptors and observers | Build (D14)                                         |

## 1. Contracts verified from SOURCE (not names)

All at `origin/develop` `ed840f318`.

| Reference                   | Source (file:line)                                                                                                                                                                                                                                                                        | Verified surface / fact                                                                                                                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `IJob<T>`                   | `packages/common/src/services/queue.ts:14-43`                                                                                                                                                                                                                                             | `id`, `name`, `data`, `attempts`, `headers?`. No signal, no progress handle.                                                                                                                                                   |
| `JobProcessor<T>`           | `common/src/services/queue.ts:52`                                                                                                                                                                                                                                                         | Returns `void \| Promise<void>`; no result.                                                                                                                                                                                    |
| `AddJobOptions`             | `common/src/services/queue.ts:59-77`                                                                                                                                                                                                                                                      | `delayMs`, `maxAttempts`, `headers`. No priority, no timeout.                                                                                                                                                                  |
| `ProcessOptions`            | `common/src/services/queue.ts:84-106`                                                                                                                                                                                                                                                     | `concurrency`, `onFailed(job, error)` — final attempt only; a throw is logged and swallowed. The only lifecycle hook.                                                                                                          |
| `IQueue`                    | `common/src/services/queue.ts:131-160`                                                                                                                                                                                                                                                    | `add`, `process`, `addRecurring`; the JSDoc at :93 says there is no `getJob`.                                                                                                                                                  |
| `IQueue` implementers       | `queue-plugin/src/services/queue-service.ts:139`; `tracing/traced-queue.ts:55`; `plugin/queue-plugin.ts:474`; `cloudflare-plugin/src/queues/workers-queue.ts:245`                                                                                                                         | Four. `WorkersQueue` builds an `IJob` literal at `workers-queue.ts:513`.                                                                                                                                                       |
| `QueueAdapter` (internal)   | `queue-plugin/src/adapters/queue-adapter.ts:34-244`                                                                                                                                                                                                                                       | `enqueue`, `reserve(name, limit, nowMs)`, `ack`, `requeue`, `deadLetter`, recurring trio; optional `claimRenewal`, `abortReserves`, `depths`, `isHealthy`. Not exported.                                                       |
| Processor call              | `queue-plugin/src/processors/job-processor.ts:165`                                                                                                                                                                                                                                        | `await processor(job)`; retry decision :169-231; backoff `retry/retry-strategy.ts:38-45`.                                                                                                                                      |
| Hung processor              | `queue-service.ts:884-911`                                                                                                                                                                                                                                                                | Lease renewal keeps running while the processor runs; nothing stops it.                                                                                                                                                        |
| Drain                       | `queue-service.ts:380-430`                                                                                                                                                                                                                                                                | Waits up to `drainTimeoutMs` (default 10000) for running processors.                                                                                                                                                           |
| Redis ready set             | `queue-plugin/src/adapters/redis-queue.ts:260-270`; `redis-queue-scripts.ts:41-74`                                                                                                                                                                                                        | Ready ZSET scored by `availableAtMs`; reserve leases in Lua with a fenced token.                                                                                                                                               |
| RabbitMQ queue declaration  | `queue-plugin/src/adapters/rabbitmq-queue.ts:438-465`                                                                                                                                                                                                                                     | `.ready` and `.dead` classic durable queues; `.delay` dead-letters to `.ready` with per-message `expiration` (:774-782).                                                                                                       |
| SQS delay cap               | `queue-plugin/src/adapters/sqs-queue.ts:36, 620-643`                                                                                                                                                                                                                                      | Over 900 s throws `SqsDelayTooLongError`.                                                                                                                                                                                      |
| No priority or rate limit   | grep `queue-plugin/src`                                                                                                                                                                                                                                                                   | Only per-name `concurrency` (`queue-service.ts:805-810`).                                                                                                                                                                      |
| `@Processor`                | `decorator-plugin/src/decorators/ingress.ts:32-41`; wiring `plugin/ingress-registration.ts:295-321`                                                                                                                                                                                       | Method decorator storing `{ kind: 'queue', name, options }`; registration calls `queue.process(name, fn, entry.options)`. No lifecycle-event decorator exists.                                                                 |
| `QueueProcessorDefinition`  | `queue-plugin/src/interfaces/index.ts:508-515`                                                                                                                                                                                                                                            | The declarative third entry point, passing `ProcessOptions` unchanged.                                                                                                                                                         |
| `IMessageBroker`            | `common/src/services/messaging.ts:495-581`                                                                                                                                                                                                                                                | `publish`, `subscribe`, `request`, `respond`, `connect`, `disconnect`, `isHealthy?`. No ack/nack: handler resolve/throw settles.                                                                                               |
| `PublishOptions`            | `common/src/services/messaging.ts:192-220`                                                                                                                                                                                                                                                | `orderingKey`, `deduplicationId`, `headers`. Doc :173-176: an option with no native primitive is carried as a header, never refused.                                                                                           |
| Reserved headers            | `common/src/services/messaging.ts:99-118`                                                                                                                                                                                                                                                 | Includes `x-delay` (:108); `x-opt-delivery-time` is not reserved.                                                                                                                                                              |
| Broker seam (internal)      | `messaging-plugin/src/brokers/message-broker.ts:40-84`                                                                                                                                                                                                                                    | `MessageBrokerAdapter` adds `publishWithHeaders`, `subscribeWithHeaders`, `requestWithHeaders`, `isReady`, `reachability`.                                                                                                     |
| Per-message consumption     | Kafka `eachMessage` `kafka-broker.ts:958`; Redis `XREADGROUP COUNT 1` `redis-streams-broker.ts:255-266`; RabbitMQ `consume` :1170; NATS consume :765; Pub/Sub `on('message')` :715; Service Bus `subscribe` :653-711; Workers `dispatch(batch)` loops per message `workers-broker.ts:475` | No arm consumes in batches.                                                                                                                                                                                                    |
| No delayed publish          | grep `messaging-plugin/src` for `scheduledEnqueueTimeUtc`, `DelaySeconds`, `x-delayed-message`                                                                                                                                                                                            | None. Service Bus send sets only `body`, `applicationProperties`, `messageId` (`service-bus-broker.ts:629-634`).                                                                                                               |
| NATS stream                 | `nats-broker.ts:395-413`                                                                                                                                                                                                                                                                  | The broker creates the stream only when absent, from configured subjects.                                                                                                                                                      |
| RabbitMQ consumer queues    | `rabbitmq-broker.ts:921-925`                                                                                                                                                                                                                                                              | Groups are classic durable; private subscribers are exclusive auto-delete.                                                                                                                                                     |
| RabbitMQ 4.4 delivery time  | probe on `rabbitmq:4-management-alpine` 4.4.0, 2026-12-11                                                                                                                                                                                                                                 | `x-opt-delivery-time` (absolute epoch ms) published through a topic exchange: quorum queue delivered after 3040 ms; classic and exclusive queues after 35 ms, silently.                                                        |
| Outbox `availableAt`        | `common/src/services/outbox.ts:87-88`; relay `messaging-plugin/src/outbox/relay.ts:393-397`                                                                                                                                                                                               | A row is skipped while `availableAt > now` and blocks later rows with its ordering key.                                                                                                                                        |
| No saga code                | grep the repository                                                                                                                                                                                                                                                                       | None.                                                                                                                                                                                                                          |
| `IWorkerHandle.postMessage` | `common/src/runtime.ts:158-204`                                                                                                                                                                                                                                                           | One argument; no transfer list. Callers `task-pool.ts:418-436`, `runtime/src/adapters/node/node-worker-host.ts:67`, `shared/web-worker-host.ts:126`, worker side `runtime/src/worker/task-port.ts:60, 68, 116, 120`.           |
| `WorkerRunOptions`          | `common/src/services/worker-pool.ts:19-41`                                                                                                                                                                                                                                                | `timeoutMs`, `signal`. Abort terminates the worker (`task-pool.ts:573-625`).                                                                                                                                                   |
| `defineWorkerTask`          | `runtime/src/worker/define-worker-task.ts`                                                                                                                                                                                                                                                | Task modules import it from `@setu-ts/runtime/worker`.                                                                                                                                                                         |
| `NotificationMessage`       | `common/src/services/notification.ts:14-30`                                                                                                                                                                                                                                               | `channels`, `to` keyed by channel, `subject?`, `body`, `metadata?`.                                                                                                                                                            |
| Notification channels       | `notification-plugin/src/plugin/notification-plugin.ts:84-88, 230-249`; `interfaces/index.ts:43, 245`                                                                                                                                                                                     | Closed set `mail \| twilio \| fcm \| slack`; the internal `NotificationChannel` port is not exported. The plugin reads only `MAIL` and `RUNTIME`.                                                                              |
| Database stores precedent   | `database-plugin/src/outbox/database-outbox-store.ts:514-528`; port `common/src/services/outbox.ts:213`                                                                                                                                                                                   | The store port lives in `common`; the database implementation lives in `database-plugin` as a `RegistryFactory`, with an `entity` option and a `kind` discriminator. `IRepository` and `IDatabaseService` are not in `common`. |
| `IStorage`                  | `common/src/services/storage.ts:13-119`                                                                                                                                                                                                                                                   | `put(Uint8Array)`, `get`, `delete`, `exists`, `getSignedUrl(path, { expiresIn })` (read only), `getStream?`. No streaming put.                                                                                                 |
| Signers                     | `storage-plugin/src/providers/s3-provider.ts:246-255`; `gcs-provider.ts:649`; `azure-provider.ts:642-645`; `memory-provider.ts:114-118`; `local-provider.ts:290-294`                                                                                                                      | S3 presigns `GetObjectCommand`; GCS `action: 'read'`; Azure `permissions: 'r'`; memory returns an unsigned `memory://` URL; local rejects.                                                                                     |
| S3 put                      | `s3-provider.ts:196-202`                                                                                                                                                                                                                                                                  | One `PutObjectCommand`; no `@aws-sdk/lib-storage`.                                                                                                                                                                             |
| R2                          | `cloudflare-plugin/src/storage/r2-storage.ts:124-132`                                                                                                                                                                                                                                     | `getSignedUrl` rejects with `CloudflareUnsupportedError`.                                                                                                                                                                      |
| `IMailer`                   | `common/src/services/mail.ts:9-94`                                                                                                                                                                                                                                                        | `send`, `sendTemplate`, `isHealthy?`.                                                                                                                                                                                          |
| Mail send path              | `mail-plugin/src/services/mail-service.ts:141-165, 206-217`                                                                                                                                                                                                                               | `send` resolves the default sender, validates attachments, calls the provider. No hook.                                                                                                                                        |
| Auth events precedent       | `common/src/services/auth-events.ts` on `feat/m148-data-services`                                                                                                                                                                                                                         | `IAuthEventSource.subscribe(listener) => unsubscribe`, under `CAPABILITIES.AUTH_EVENTS`.                                                                                                                                       |
| Ingress envelope            | `common/src/services/ingress.ts:56-165`; queue `job-processor.ts:355-373`                                                                                                                                                                                                                 | The decorator path omits `consumer` (`ingress-registration.ts:295-321`) while the plugin path sets it.                                                                                                                         |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                                         | Resolution (picked side)                                                                     | Doc deliverable (same PR)                                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| C1  | `NotificationMessage.metadata` JSDoc (`common/src/services/notification.ts:26-29`) promises custom channels "registered alongside the built-ins"; no registration mechanism exists.                                              | The code is right. The JSDoc names the channels that exist, including the D11 store channel. | `common` JSDoc and `PUBLIC_API.md` notification section.                 |
| C2  | `PublishOptions` doc (`messaging.ts:173-176`) says no option is ever refused; a delivery delay cannot be carried as a header.                                                                                                    | D7 adds the first refusable option; the doc states the exception beside the guarantee.       | `common` JSDoc, `PUBLIC_API.md` "Publishing Messages", messaging README. |
| C3  | `PUBLIC_API.md:8549` and `messaging-plugin/README.md:113` call `x-delay` "RabbitMQ's" header; it belongs to the archived delayed-message-exchange plugin, and RabbitMQ 4.4 acts on `x-opt-delivery-time`, which is not reserved. | Reserve `x-opt-delivery-time`; describe `x-delay` as the plugin's.                           | `RESERVED_HEADER_NAMES`, both docs, CHANGELOG.                           |
| C4  | `common/src/services/queue.ts:2-3` names Redis, RabbitMQ and Memory as the `IQueue` adapters; SQS and `WorkersQueue` exist.                                                                                                      | Name all five.                                                                               | `common` module JSDoc.                                                   |
| C5  | ROADMAP rows 4 and 7 say "decided in the plan".                                                                                                                                                                                  | Record the D6 and D9 outcomes.                                                               | `ROADMAP.md` M149 section.                                               |

## 3. Design decisions

Each decision below records option A, which the maintainer approved for all fifteen on 2026-12-11
("Yes, all A"). The comparison tables they decided on are in §3.16.

### 3.1 D1 — Job execution timeout

- **Decision:** `timeoutMs` on `ProcessOptions` (the default for a job name) and on `AddJobOptions`
  (per job, wins). `IJob` gains a required `signal: AbortSignal`. When the time runs out, the queue
  aborts the signal with a `JobTimeoutError` reason, stops the lease renewal, and settles the
  attempt as failed with `JobTimeoutError` through the normal retry and dead-letter path at once.
  The concurrency slot stays held until the processor's promise settles, so a processor that ignores
  the signal cannot multiply. One `warn` per job names a processor still running `timeoutMs` after
  the abort. No default timeout. When the shutdown drain's bound elapses, the queue aborts every
  running job's signal with a shutdown reason before disconnecting.
- **Why:** JavaScript cannot kill a promise. Settling at the deadline gives the retry Laravel and
  Celery give, and holding the slot keeps concurrency honest.
- **Test home:** `queue-plugin/test/unit/job-timeout.test.ts`;
  `test/integration/redis-timeout-real.test.ts`;
  `cloudflare-plugin/test/unit/workers-queue-timeout.test.ts`.

### 3.2 D2 — Job progress and stored result

- **Decision:** `IJob.updateProgress(progress: JobProgress): Promise<void>`, where `JobProgress` is
  a number from 0 to 100 or a `JsonValue` object (`common/src/types.ts:122`) up to 4 KiB. The
  processor's resolved value is the job's result: JSON, up to 64 KiB
  (`QueuePluginOptions.results.maxBytes`). Over the bound, the job still completes, the result is
  not stored, and one `warn` names the job. The memory and Redis adapters keep a job record: `state`
  (`waiting | delayed | active | completed | failed`), `progress`, `result`, `attempts`, a failure
  as `{ name }` only, and timestamps. Completed records are kept 24 hours and failed ones 7 days
  (`results.retainCompletedMs`, `results.retainFailedMs`). `IQueue.getJob(name, id)` (R2) returns
  the record or `null`. On RabbitMQ, SQS and `WorkersQueue` it rejects with
  `JobStateUnavailableError` naming the adapter; progress and results still reach the D3 handlers.
- **Why:** the two adapters that own a store keep state without a new backend. A second store bolted
  onto RabbitMQ or SQS would be a new consistency problem.
- **Test home:** `queue-plugin/test/unit/job-state.test.ts`;
  `test/integration/redis-job-state-real.test.ts`; refusals in
  `test/unit/job-state-unavailable.test.ts`.

### 3.3 D3 — Job lifecycle handlers and `@OnJobEvent`

- **Decision:** `ProcessOptions` gains `onCompleted(job, result)` and `onProgress(job, progress)`.
  `onFailed` keeps its meaning (final attempt only). The handlers run in the process that ran the
  job; a throw is logged and swallowed, as `onFailed` already is. `decorator-plugin` adds
  `@OnJobEvent(event: 'completed' | 'failed' | 'progress', jobName?: string)` on methods of a class
  that has `@Processor` methods. The plugin turns each one into the matching `ProcessOptions`
  callback and passes it through the existing `queue.process(name, fn, options)` call. So
  `queue.process`, `QueuePlugin({ processors })` and the decorator all reach one implementation in
  `QueueService`. `jobName` may be omitted only when the class has exactly one `@Processor`. Two
  handlers for one event and name, a handler with no matching processor, or a handler beside an
  explicit option for the same event, refuse `start()` with an `Error` naming the class and method,
  as every other ingress registration refusal does (`ingress-registration.ts:26-241`).
- **Why:** NestJS `@OnWorkerEvent` gives the shape, and routing through `ProcessOptions` meets the
  one-capability rule.
- **Test home:** `queue-plugin/test/unit/lifecycle-handlers.test.ts`;
  `decorator-plugin/test/unit/on-job-event.test.ts`;
  `decorator-plugin/test/integration/on-job-event-queue.test.ts`, which drives the decorator and
  `queue.process` under the same non-default options and asserts identical calls.

### 3.4 D4 — Job priorities

- **Decision:** `AddJobOptions.priority`, a whole number from 0 to 9; larger runs first, and 0 is
  the default. Priority orders jobs that are due; a delayed job joins its priority level when it
  becomes due.
  - **Memory:** sorts by priority, then due time.
  - **Redis:** keeps one ready set per level that a job uses, and the reserve script reads from the
    highest level down.
  - **RabbitMQ:** declares `.ready` with `x-max-priority: 9`. An existing `.ready` queue fails to
    redeclare (`PRECONDITION_FAILED`), and the upgrade step says to delete it.
  - **SQS and `WorkersQueue`:** a priority above 0 rejects `add()` with
    `JobPriorityUnsupportedError`, and the README shows one queue name per priority, as AWS advises.
- **Why:** RabbitMQ's direction (larger is higher) is the only native one among the adapters, and
  ten levels sit inside RabbitMQ's advice.
- **Test home:** `queue-plugin/test/unit/priority.test.ts`;
  `test/integration/redis-priority-real.test.ts`; `test/integration/rabbitmq-priority-real.test.ts`;
  SQS refusal in `test/unit/sqs-priority.test.ts`.

### 3.5 D5 — Per-queue rate limits

- **Decision:** `ProcessOptions.limiter: { max, durationMs }` is a global limit per job name: at
  most `max` jobs start in any `durationMs` window across every instance.
  - **Redis:** keeps the window in a key the reserve script checks.
  - **Memory:** enforces it in process, which is global for a single-process backend.
  - **RabbitMQ, SQS and `WorkersQueue`:** `process()` refuses the option with
    `QueueRateLimitUnsupportedError`, which points to `concurrency` times the instance count.
  - Jobs held back by the limiter keep their attempt count.
- **Why:** an app rate-limits to protect a shared third party, so only a global limit is useful, and
  refusing beats a per-instance limit that silently multiplies.
- **Test home:** `queue-plugin/test/unit/rate-limit.test.ts`;
  `test/integration/redis-rate-limit-real.test.ts` (two services on one Redis).

### 3.6 D6 — Flows, chains and batches

- **Decision:** not taken. The queue README gets a recipe: a chain enqueues its next step from
  `onCompleted` (at-least-once), and a batch counts its finished jobs in an application row through
  `updateVersioned`. ROADMAP row 4 records "named, not taken".
- **Why:** each analogue needs atomic parent and child state on one store (BullMQ on Redis, Laravel
  on a database table), which RabbitMQ and SQS cannot give.
- **Test home:** the recipe fences compile under the README fence gate; no runtime test.

### 3.7 D7 — Scheduled message delivery

- **Decision:** `PublishOptions.delayMs` (whole milliseconds from 0 up), delivered by the broker
  that owns the job:
  - **Service Bus:** `scheduledEnqueueTimeUtc`.
  - **NATS:** a JetStream message schedule (server 2.12+), per R7: each delayed publish goes to its
    own `_setu_sched.<topic>.<uuid>` subject with `Nats-Schedule: @at <RFC 3339>` and
    `Nats-Schedule-Target: <topic>`. A stream the broker creates includes `_setu_sched.>` and
    `allow_msg_schedules: true`. On an existing stream without both, the first delayed `publish`
    rejects with `ScheduledDeliveryUnsupportedError` naming the two settings; an app that never
    delays is not affected.
  - **`WorkersBroker`:** `delaySeconds`, rounded up to a whole second and at most 86400.
  - **Memory:** a runtime timer.
  - **Everyone else:** Kafka, Redis Streams, Pub/Sub and RabbitMQ reject `publish` with
    `ScheduledDeliveryUnsupportedError`, naming the broker. A custom broker receives `delayMs` and
    must honour it or throw that error (R8). The README recipe for them enqueues a delayed queue job
    that publishes.
  - **RabbitMQ:** refused because the 2026-12-11 probe showed RabbitMQ 4.4 ignores
    `x-opt-delivery-time` on classic and exclusive queues and delivers at once.
  - **Outbox:** `delayMs` through the outbox is refused (`OutboxWriteInput.options`), because a
    future-dated row blocks its ordering key.
- **Why:** this is the maintainer's earlier suggestion, now with the probe evidence. A silent early
  delivery is worse than a named refusal.
- **Test home:** `messaging-plugin/test/unit/publish-delay.test.ts` (validation and refusals for
  every arm); `test/e2e/service-bus-emulator.test.ts` and
  `test/integration/nats-schedule-real.test.ts` (real backends);
  `cloudflare-plugin/test/unit/workers-broker-delay.test.ts`.

### 3.8 D8 — Batch consumption

- **Decision:** an optional `IMessageBroker.subscribeBatch(topic, handler, options)`, where
  `handler` receives `readonly BatchMessage<T>[]` (message plus metadata) and `options` adds
  `maxSize` (1 to 1000, default 100) and `maxWaitMs` (default 1000) to `SubscribeOptions`.
  - **Every built-in broker implements it**, native where the client batches:
    - **Kafka:** `eachBatch`.
    - **Redis Streams:** `XREADGROUP COUNT`.
    - **NATS:** `fetch`.
    - **Service Bus:** `receiveMessages`.
    - **`WorkersBroker`:** the platform batch.
    - **Accumulated under `maxWaitMs`:** RabbitMQ (with prefetch raised to `maxSize`), Pub/Sub (with
      flow control) and memory.
  - **Settlement is per batch:** a resolved handler acknowledges every message, and a throw fails
    every message through that broker's existing retry and dead-letter path.
  - **Ingress behaviours** run once per batch with `kind: 'messaging-batch'` and the array as the
    payload (R5).
  - **A custom broker without the method** gets `BatchConsumptionUnsupportedError` from the plugin's
    wrapper.
- **Why:** each surveyed framework gives batch listeners per transport, and whole-batch settlement
  is the one rule every broker can keep.
- **Test home:** `messaging-plugin/test/unit/subscribe-batch.test.ts` (memory, accumulation,
  settlement, behaviours); real-backend
  `test/integration/{kafka,redis,nats,rabbitmq}-batch-real.test.ts`;
  `test/e2e/{pubsub,service-bus}-emulator.test.ts`;
  `cloudflare-plugin/test/unit/workers-broker-batch.test.ts`.

### 3.9 D9 — Sagas

- **Decision:** not taken. The messaging README gets a process-manager recipe: `onIntegrationEvent`
  with the inbox for once-only handling, state in an application row written with `updateVersioned`,
  outgoing commands through the outbox, and timeouts through D7 or a delayed queue job. It names
  XState for the state machine and DBOS, Temporal, Restate and Inngest for durable workflows,
  without depending on any of them. ROADMAP row 7 records "named, not taken".
- **Why:** screening Q2 fails, because these libraries do it already, and the recipe uses only
  shipped pieces.
- **Test home:** recipe fences compile under the README fence gate.

### 3.10 D10 — Transferable buffers for worker-pool tasks

- **Decision:**
  - **Input:** `WorkerRunOptions.transfer?: readonly ArrayBuffer[]` moves those buffers to the
    worker.
  - **Output:** a task returns `transferable(result, buffers)` from `@setu-ts/runtime/worker` to
    move its result's buffers back.
  - **The port:** `IWorkerHandle.postMessage` gains an optional `transfer` parameter. The Node host
    passes it as `transferList` and the web host (Deno, Bun) as `transfer`.
  - **Bounds:** only `ArrayBuffer` is accepted. A buffer listed twice, or one already detached, is
    refused with `RangeError` before posting.
- **Why:** every runtime moves `ArrayBuffer`s; `MessagePort` and streams are not portable across the
  three.
- **Test home:** `worker-pool-plugin/test/unit/transfer.test.ts`; `test/e2e/real-worker.test.ts`
  (asserts the caller's buffer is detached); `runtime/test/unit/worker-transfer.test.ts`; a Bun
  child-process proof (Bun's transfer support is not verified).

### 3.11 D11 — Database notification channel with read state

- **Decision:**
  - **`common`:** gets the store port `INotificationStore` and `StoredNotification` (`id`,
    `recipient`, `subject?`, `body`, `data?`, `createdAt`, `readAt?`).
  - **The channel:** `notification-plugin` adds a `{ provider: 'store', store }` channel config. Its
    recipient key is `to.user`.
  - **The read API:** `INotificationInbox`, registered under a new
    `CAPABILITIES.NOTIFICATION_INBOX`, offers `list(recipient, { unreadOnly?, limit?, cursor? })`,
    `countUnread(recipient)`, `markRead(recipient, ids)`, `markAllRead(recipient)` and
    `delete(recipient, ids)`. Every call names the recipient, and an id belonging to someone else is
    ignored, never touched.
  - **Stores:** `notification-plugin` ships `MemoryNotificationStore`.
    `createDatabaseNotificationStore` follows the outbox-store precedent in `database-plugin` and is
    built only after M148 merges, as the last code piece.
- **Why:** this is the reference shape from Laravel's database channel, and the store split keeps
  M149 out of `database-plugin` while M148 holds it.
- **Test home:** `notification-plugin/test/unit/store-channel.test.ts`;
  `test/unit/notification-inbox.test.ts` (cross-recipient ids untouched);
  `database-plugin/test/integration/notification-store-real.test.ts` on PostgreSQL and the memory
  adapter.

### 3.12 D12 — Signed upload URLs and multipart upload

- **Decision:** two optional `IStorage` methods, both always implemented by `StorageService`, which
  rejects per provider with `StorageOperationUnsupportedError`.
  - **`getSignedUploadUrl(path, { expiresIn, contentType?, maxBytes? })`** returns
    `{ url, method, headers, fields? }`:
    - **S3:** a presigned POST with `content-length-range` when `maxBytes` is set, and a presigned
      PUT otherwise.
    - **B2:** a presigned PUT only; `maxBytes` is refused (R9).
    - **GCS:** a V4 POST policy with `content-length-range` when `maxBytes` is set (R10), and a
      signed `action: 'write'` PUT otherwise.
    - **Azure:** a SAS with create and write permissions and `x-ms-blob-type: BlockBlob`.
    - **Refused:** `maxBytes` on B2 and Azure, `contentType` on Azure (R11), and the whole method on
      memory, local and R2.
  - **`putStream(path, ReadableStream<Uint8Array>, options?)`** uploads without buffering:
    - **S3:** `@aws-sdk/lib-storage` `Upload`, a multipart upload that is aborted on error.
    - **GCS:** a resumable write stream.
    - **Azure:** `uploadStream` in blocks.
    - **Local:** streams to a file through `runtime.fs`.
    - **Memory:** buffers.
  - **`createUploadMiddleware`:** unchanged.
  - **Not built:** browser-side multipart (presigned parts) is a recipe.
- **Why:** this wires what the SDKs already do. POST is the only S3 upload that can bound size.
- **Test home:** `storage-plugin/test/unit/signed-upload.test.ts`; `test/unit/put-stream.test.ts`;
  MinIO `test/integration/signed-upload-real.test.ts` (a POST over the bound is refused by MinIO)
  and `test/integration/put-stream-real.test.ts` (a 20 MiB stream); stand-ins for GCS and Azure on
  the existing `cloud-standin.test.ts` pattern.

### 3.13 D13 — Image variants

- **Decision:** recipe only, as ROADMAP states. The storage README shows two routes: an edge
  transform service (Cloudflare Images, imgproxy) in front of signed URLs, or sharp inside a
  `defineWorkerTask` run from a queue processor that `put`s each variant. No dependency is added.
- **Why:** screening Q1 and Q2 both fail.
- **Test home:** recipe fences compile under the README fence gate.

### 3.14 D14 — Mail events

- **Decision:**
  - **Interceptors:** `MailPluginOptions.interceptors: readonly MailInterceptor[]`, app-owned, run
    in order before a send. Each returns the message (changed or not) or `false` to cancel; a
    cancelled `send` resolves without sending.
  - **Observers:** `IMailEventSource` under a new `CAPABILITIES.MAIL_EVENTS` (the M148
    `IAuthEventSource` shape) emits `sending`, `sent`, `failed` and `cancelled`.
  - **Event payload:** from, to, cc, bcc, subject and attachment filenames and sizes. Never the body
    or attachment bytes. `failed` carries the error name.
  - **Failures:** a throwing listener is logged and never changes the send's outcome. A throwing
    interceptor fails the send.
  - **Templates:** `sendTemplate` goes through the same path.
- **Why:** Symfony and Laravel let a pre-send hook change or stop the message, and a source in
  `common` lets audit or tests observe without a plugin import.
- **Test home:** `mail-plugin/test/unit/mail-events.test.ts` (both `send` and `sendTemplate` under
  the same interceptors); Mailpit `test/integration/mail-events-real.test.ts`.

### 3.15 D15 — Breaking surface and package scope

- **Decision:**
  - **Breaking, in 0.14.0:**
    - `IJob` gains the required `signal` and `updateProgress`.
    - `IQueue` gains the required `getJob`.
    - `JobProcessor` returns `unknown`.
  - **Additive:** `IMessageBroker.subscribeBatch`, `IStorage.getSignedUploadUrl` and
    `IStorage.putStream` are optional, and `IWorkerHandle.postMessage`'s new `transfer` parameter is
    optional.
  - **Packages added:** `decorator-plugin`, `runtime`, `cloudflare-plugin`, and `database-plugin`
    after M148.
  - **Pre-existing defect:** M149 does not fix the RabbitMQ queue `.delay` defect (per-message
    `expiration` on one queue expires only at the head (the RabbitMQ TTL docs confirm it), so a long
    delay holds back shorter ones). It is reported to the maintainer as a `fix/` row.
- **Why:** every implementer of the changed interfaces is in this repository; there are no existing
  users to migrate (the 0.x rule, AI_GUIDELINES §9).
- **Test home:** `common/test/unit/barrel-exports.test.ts`; type-level checks in each package's
  `pnpm run check`.

### 3.16 Comparison tables

The tables put to the maintainer on 2026-12-11; option A was approved for each.

#### D1 — Job execution timeout

**Decision:** what happens when a job runs past its time limit. **Context:** `job-processor.ts:165`
awaits the processor with no bound, and lease renewal runs for as long as it hangs
(`queue-service.ts:884-911`). JavaScript cannot kill a promise.

| Option              | What it does                                                                                                                                                                                                                                                                                                    | What frameworks do                                                                                                                                                                                                                                                                                                                                   | Developer impact and way out                                                                                                                              | Cost and effect                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **A (recommended)** | `timeoutMs` on `ProcessOptions` and `AddJobOptions`; `IJob.signal` aborts at the deadline; the attempt fails at once with `JobTimeoutError` and retries; the concurrency slot stays held until the processor settles; one warn if it ignores the signal; no default; a drain that times out aborts running jobs | [Laravel](https://laravel.com/docs/12.x/queues#timeout): a timeout uses up an attempt and retries. [Celery](https://docs.celeryq.dev/en/stable/userguide/workers.html): a soft limit (catchable) and a hard limit (kill). [BullMQ](https://docs.bullmq.io/patterns/timeout-jobs): "does not provide a specific mechanism", so use an AbortController | Opt-in. Processors pass `job.signal` to `fetch` and drivers. A processor that ignores it still holds its slot until it returns. Way out: omit `timeoutMs` | M. Hung jobs retry instead of holding a lease forever |
| B                   | Cooperative only: abort the signal and wait for the processor to settle                                                                                                                                                                                                                                         | BullMQ's own pattern (processor-owned AbortController)                                                                                                                                                                                                                                                                                               | A hung processor still hangs, and its lease still renews                                                                                                  | S. Doesn't fix the reported gap                       |
| C                   | Run the processor in the worker pool and terminate the worker                                                                                                                                                                                                                                                   | Celery's hard limit kills the child process                                                                                                                                                                                                                                                                                                          | Payloads and results must be structured-cloneable; no Workers support                                                                                     | L. Sandboxed processors are async row A-10            |

**Why A:** it gives the retry Laravel and Celery give without pretending a promise can be killed.

#### D2 — Job progress and stored result

**Decision:** where progress and results are kept and how they are read. **Context:** `JobProcessor`
returns `void` (`common/src/services/queue.ts:52`) and nothing stores job state (`IQueue` has no
`getJob`, :93). Only memory and Redis keep a per-job record today (`memory-queue.ts:93-188`,
`redis-queue.ts:260-270`).

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                     | What frameworks do                                                                                                                                                                                                                                                                                            | Developer impact and way out                                                                                                                              | Cost and effect                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| **A (recommended)** | `job.updateProgress()` plus the processor's return value as the result. Memory and Redis keep a record (state, progress, result ≤ 64 KiB, failure name only), retained 24 h when completed and 7 days when failed. `IQueue.getJob(id)` reads it; RabbitMQ, SQS and Workers reject with `JobStateUnavailableError`. Progress and results still reach D3 handlers on every adapter | [BullMQ](https://docs.bullmq.io/guide/queues/auto-removal-of-jobs) stores `returnvalue` and progress on the job in Redis (no default expiry). [Celery](https://docs.celeryq.dev/en/stable/userguide/configuration.html) uses a result backend, expiring after 1 day by default. Laravel has no per-job result | Additive for processors (returning a value was already allowed by `void`). `getJob` on RabbitMQ or SQS fails by name. Way out: persist from `onCompleted` | M. Stored state where a store exists                         |
| B                   | A plus a separate state-store port (Redis or memory) usable with every adapter                                                                                                                                                                                                                                                                                                   | Celery's separate result backend                                                                                                                                                                                                                                                                              | `getJob` works everywhere, but RabbitMQ and SQS apps must run Redis too                                                                                   | L. A second store to keep consistent with a different broker |
| C                   | No store: progress and results only reach handlers                                                                                                                                                                                                                                                                                                                               | [NestJS @OnWorkerEvent](https://docs.nestjs.com/techniques/queues) handlers only (in process)                                                                                                                                                                                                                 | No `getJob`. ROADMAP's "stored result" is not met                                                                                                         | S                                                            |

**Why A:** both adapters that own a store keep state with no new backend, and the rest fail by name.

#### D3 — Job lifecycle handlers and `@OnJobEvent` (maintainer's ergonomic row)

**Decision:** how completed, failed and progress handlers are declared on `@Processor` classes.
**Context:** `ProcessOptions` has only `onFailed` (`queue.ts:84-106`). `@Processor` is a method
decorator that passes `options` to `queue.process`
(`decorator-plugin/src/decorators/ingress.ts:32-41`, `plugin/ingress-registration.ts:295-321`).
`QueuePlugin({ processors })` is the third entry point
(`queue-plugin/src/interfaces/index.ts:508-515`).

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                   | What frameworks do                                                                                                                                                                                                                                                                                                     | Developer impact and way out                                                                               | Cost and effect            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------- |
| **A (recommended)** | `ProcessOptions.onCompleted(job, result)` and `onProgress(job, progress)`; `onFailed` unchanged (final attempt). `@OnJobEvent('completed' \| 'failed' \| 'progress', jobName?)` on methods of the processor's class becomes those callbacks in the same `queue.process` call. `jobName` may be omitted only with exactly one `@Processor`; ambiguity, orphans, duplicates and a clash with an explicit option refuse `start()` | [NestJS](https://docs.nestjs.com/techniques/queues) `@OnWorkerEvent('completed')` on the processor class. [BullMQ worker events](https://docs.bullmq.io/guide/events) `completed(job, result)`, `failed`, `progress` (in process). [Laravel](https://laravel.com/docs/12.x/queues#job-events) `Queue::after`/`failing` | Additive. One implementation behind all three entry points                                                 | S–M                        |
| B                   | A class-level `@Processor` with a NestJS-style `WorkerHost` class                                                                                                                                                                                                                                                                                                                                                              | NestJS `WorkerHost` + `process(job)`                                                                                                                                                                                                                                                                                   | Rewrites the existing method-level decorator and the `setu g job` output. Way out: none short of migration | L. Changes a shipped shape |
| C                   | Function options only, no decorator                                                                                                                                                                                                                                                                                                                                                                                            | BullMQ's `worker.on(...)`                                                                                                                                                                                                                                                                                              | Decorator users wire callbacks by hand. The ergonomic row is not met                                       | S                          |

**Why A:** it gives NestJS's shape while keeping one implementation.

**Sub-question for the table above:** NestJS's `failed` fires on every failed attempt, but Setu's
`onFailed` fires only on the last. A keeps Setu's meaning, and a per-attempt event can be added
later if asked.

#### D4 — Job priorities

**Decision:** the priority scale and what each adapter does. **Context:** no adapter has priority
(`grep priority` in queue-plugin/src). RabbitMQ `.ready` is a classic durable queue
(`rabbitmq-queue.ts:438-465`). SQS has no priority.

| Option              | What it does                                                                                                                                                                                                | What frameworks do                                                                                                                                                                                                                                                             | Developer impact and way out                                                                                                                              | Cost and effect                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| **A (recommended)** | `priority` 0–9, larger first, default 0. Memory sorts; Redis uses one ready set per level; RabbitMQ declares `x-max-priority: 9`. SQS and Workers refuse a value above 0 with `JobPriorityUnsupportedError` | [RabbitMQ](https://www.rabbitmq.com/docs/priority): "Larger numbers indicate higher priority", and 2–4 levels are advised. [AWS](https://aws.amazon.com/sqs/features/): "Use separate queues". [BullMQ](https://docs.bullmq.io/guide/jobs/prioritized): lower number is higher | An existing RabbitMQ `.ready` queue fails to redeclare (`PRECONDITION_FAILED`). Way out: delete it (upgrade step). SQS apps use a queue name per priority | M. Priority on three adapters                   |
| B                   | BullMQ's scale: 1–2,097,151, lower is higher, unprioritised first                                                                                                                                           | BullMQ                                                                                                                                                                                                                                                                         | Inverts RabbitMQ's direction, so the RabbitMQ adapter maps it                                                                                             | M. The scale mismatches the only native adapter |
| C                   | Priority on Redis and memory only; refuse on RabbitMQ                                                                                                                                                       | —                                                                                                                                                                                                                                                                              | RabbitMQ apps get no priority despite native support                                                                                                      | S                                               |

**Why A:** larger-is-higher is RabbitMQ's native direction, so no adapter has to invert the number.

#### D5 — Per-queue rate limits

**Decision:** whether a rate limit is global across instances or per instance. **Context:** the only
throttle is per-name `concurrency` (`queue-service.ts:805-810`). Redis can hold a shared window.
RabbitMQ and SQS have no shared counter.

| Option              | What it does                                                                                                                                                                                                                                     | What frameworks do                                                                                                                                                                | Developer impact and way out                                                               | Cost and effect    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------ |
| **A (recommended)** | `ProcessOptions.limiter { max, durationMs }` is global per job name. Redis holds the window; memory is in process (one process). RabbitMQ, SQS and Workers refuse with `QueueRateLimitUnsupportedError`. A job held back keeps its attempt count | [BullMQ](https://docs.bullmq.io/guide/rate-limiting): "The rate limiter is global". [Laravel](https://laravel.com/docs/12.x/queues#rate-limiting) `RateLimited` counts an attempt | RabbitMQ and SQS apps get a named refusal. Way out: `concurrency` times the instance count | M (one Lua window) |
| B                   | Per instance on every adapter                                                                                                                                                                                                                    | [Celery](https://docs.celeryq.dev/en/stable/userguide/tasks.html): "per worker instance rate limit, and not a global rate limit"                                                  | The limit multiplies silently with the instance count                                      | S                  |
| C                   | Both, with a `scope: 'global' \| 'instance'` field                                                                                                                                                                                               | no analogue found                                                                                                                                                                 | More surface to explain                                                                    | M                  |

**Why A:** apps rate-limit to protect a shared third party, and only a global limit does that. A
silent multiplier is worse than a refusal.

#### D6 — Flows, chains and batches (ROADMAP: decide in the plan)

**Decision:** build them, or record "named, not taken" with a recipe. **Context:** a parent that
waits for children needs atomic shared state. Only memory and Redis keep job records (D2); RabbitMQ
and SQS cannot.

| Option              | What it does                                                                                                                                                      | What frameworks do                                                                                                                                                                                                                                                   | Developer impact and way out                                   | Cost and effect |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------- |
| **A (recommended)** | Not taken. README recipe: a chain enqueues its next step from `onCompleted` (at-least-once); a batch counts finished jobs in an app row through `updateVersioned` | [BullMQ flows](https://docs.bullmq.io/guide/flows) on Redis only; [Laravel batches](https://laravel.com/docs/12.x/queues#job-batching) need a `job_batches` table; a [Celery chord](https://docs.celeryq.dev/en/stable/userguide/canvas.html) needs a result backend | Apps write ~20 lines from the recipe                           | XS (docs)       |
| B                   | Redis-only flows (parent waits for children)                                                                                                                      | BullMQ `FlowProducer`                                                                                                                                                                                                                                                | Redis apps only; others refused                                | L               |
| C                   | Chains on every adapter: the job carries its remaining steps and enqueues the next on completion                                                                  | Laravel `Bus::chain` stops at the first failure                                                                                                                                                                                                                      | Crash between ack and enqueue gives a duplicate or a lost step | M               |

**Why A:** every analogue relies on one store for parent and child state, which three of the five
adapters lack.

#### D7 — Scheduled message delivery (raised again, as asked)

**Decision:** which brokers deliver a delayed publish, and what the rest do. **Context:** no broker
delays a publish today (`grep` messaging-plugin/src). `PublishOptions` promises no option is ever
refused (`messaging.ts:173-176`). A probe on RabbitMQ 4.4.0 (2026-12-11): `x-opt-delivery-time`
through a topic exchange reached the quorum queue after 3040 ms, but classic and exclusive queues
after 35 ms, with no error. The messaging plugin's RabbitMQ queues are classic or exclusive
(`rabbitmq-broker.ts:921-925`).

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                               | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Developer impact and way out                                                                       | Cost and effect                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **A (recommended)** | `PublishOptions.delayMs`, native on Service Bus (`scheduledEnqueueTimeUtc`), NATS 2.12+ (`Nats-Schedule`; the broker creates its stream with schedules on, and an existing stream without them refuses the first delayed publish), Cloudflare Queues (`delaySeconds` ≤ 86400) and memory (timer). Kafka, Redis Streams, Pub/Sub, RabbitMQ and custom brokers reject with `ScheduledDeliveryUnsupportedError`. The outbox refuses `delayMs` | [MassTransit](https://masstransit.massient.com/documentation/configuration/scheduling) "Transport-based" mode uses the transport's own delay. [Service Bus](https://learn.microsoft.com/en-us/azure/service-bus-messaging/message-sequencing) `ScheduledEnqueueTimeUtc`. [NATS ADR-51](https://github.com/nats-io/nats-architecture-and-design/blob/main/adr/ADR-51.md). [Spring AMQP 4.2](https://docs.spring.io/spring-amqp/reference/amqp/delayed-message-exchange.html) deprecates the plugin path | Four of eight arms refuse by name. Way out: the README recipe (a delayed queue job that publishes) | M                                            |
| B                   | A, plus RabbitMQ through a quorum "delay" queue that the broker itself consumes and republishes at the due time                                                                                                                                                                                                                                                                                                                            | MassTransit's RabbitMQ delay uses broker features (not verified for this exact shape)                                                                                                                                                                                                                                                                                                                                                                                                                  | RabbitMQ works too, but a republish after a crash can deliver twice                                | M–L. One more relay to own                   |
| C                   | A framework scheduler for every broker: a delayed `CAPABILITIES.QUEUE` job publishes at the due time                                                                                                                                                                                                                                                                                                                                       | MassTransit "Scheduler-based" mode (Quartz or Hangfire); [Dapr Jobs](https://docs.dapr.io/developing-applications/building-blocks/jobs/jobs-overview/)                                                                                                                                                                                                                                                                                                                                                 | Every broker delays, but the app must also run a durable queue; SQS caps at 15 min                 | M. Couples messaging to the queue capability |
| D                   | Not in scope: the recipe only                                                                                                                                                                                                                                                                                                                                                                                                              | NestJS microservices has none (not verified)                                                                                                                                                                                                                                                                                                                                                                                                                                                           | No `delayMs`                                                                                       | XS                                           |

**Why A:** a silent early delivery (the RabbitMQ probe) is worse than a named refusal, and the
native arms need no relay.

#### D8 — Batch consumption

**Decision:** the batch API, which brokers implement it, and how a batch is settled. **Context:**
every arm calls the handler once per message: Kafka `eachMessage` (`kafka-broker.ts:958`), Redis
`COUNT 1` (`redis-streams-broker.ts:255-266`), the Workers platform batch looped per message
(`workers-broker.ts:475`).

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                   | Developer impact and way out                                                                    | Cost and effect |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------- |
| **A (recommended)** | Optional `subscribeBatch(topic, handler(messages[]), { maxSize ≤ 1000 (default 100), maxWaitMs (default 1000) })` on all eight built-in arms: native on Kafka `eachBatch`, Redis `COUNT`, NATS `fetch`, Service Bus `receiveMessages` and the Workers batch; accumulated on RabbitMQ (prefetch = `maxSize`), Pub/Sub and memory. Resolving acknowledges every message; a throw fails every message through the broker's own retry and dead-letter path. Behaviours run once per batch. A custom broker without the method is refused by name | [Spring Kafka](https://docs.spring.io/spring-kafka/reference/kafka/annotation-error-handling.html): any exception other than `BatchListenerFailedException` retries the whole batch. [Spring AMQP](https://docs.spring.io/spring-amqp/reference/amqp/receiving-messages/batch.html) `batchSize` + `receiveTimeout`. [MassTransit](https://masstransit.massient.com/documentation/configuration/consumers) `Batch<T>` with MessageLimit and TimeLimit | Additive. One poison message fails its whole batch. Way out: `maxSize: 1`, or plain `subscribe` | L. Eight arms   |
| B                   | Native-batch arms only (Kafka, Redis, NATS, Service Bus, Workers, memory); RabbitMQ and Pub/Sub refuse                                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                                                                                                                                                                                                                                                                                                                                                                                                                    | RabbitMQ and Pub/Sub apps get no batches                                                        | M               |
| C                   | A, plus partial failure: the handler names the failed index, and earlier messages are acknowledged                                                                                                                                                                                                                                                                                                                                                                                                                                           | Spring Kafka `BatchListenerFailedException`; [kafkajs](https://kafka.js.org/docs/consuming) `resolveOffset`                                                                                                                                                                                                                                                                                                                                          | More precise redelivery, but each broker needs its own partial path                             | L+              |

**Why A:** the surveyed frameworks give batch listeners on every transport, and whole-batch
settlement is the one rule all eight arms can keep.

#### D9 — Sagas (ROADMAP: decide in the plan)

**Decision:** build a saga module, or record "named, not taken" with a recipe. **Context:** no saga
or process-manager code exists (grep). The inbox (`common/src/services/inbox.ts`), outbox and
`updateVersioned` already ship.

| Option              | What it does                                                                                                                                                                                                                                              | What frameworks do                                                                                                                                                                                                                                                                                                                                                                  | Developer impact and way out                                  | Cost and effect |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------- |
| **A (recommended)** | Not taken. README recipe: `onIntegrationEvent` with the inbox, state in an app row via `updateVersioned`, commands through the outbox, timeouts through D7 or a delayed job. It names XState and the durable-workflow libraries without depending on them | [MassTransit](https://masstransit.massient.com/documentation/patterns/saga) needs a saga store. [NestJS CQRS](https://docs.nestjs.com/recipes/cqrs) sagas are in memory and now point to `@nestjs/workflows` for durable cases. [XState](https://github.com/statelyai/xstate), [DBOS](https://github.com/dbos-inc/dbos-transact-ts), [Temporal](https://docs.temporal.io/workflows) | Apps assemble the parts or choose a library                   | XS (docs)       |
| B                   | A saga module: state store port, correlation, timeouts                                                                                                                                                                                                    | MassTransit state machines                                                                                                                                                                                                                                                                                                                                                          | One more store port and database implementation (M148's lane) | L               |
| C                   | An XState integration package                                                                                                                                                                                                                             | no analogue found                                                                                                                                                                                                                                                                                                                                                                   | A new published package and dependency                        | M               |

**Why A:** screening Q2 fails, because libraries do this, and every piece the recipe needs already
ships.

#### D10 — Transferable buffers for worker-pool tasks

**Decision:** which directions and which types can be transferred. **Context:**
`IWorkerHandle.postMessage(message)` takes no transfer list (`common/src/runtime.ts:158-204`); every
`postMessage` call passes one argument (`node-worker-host.ts:67`, `web-worker-host.ts:126`,
`task-port.ts:60-120`).

| Option              | What it does                                                                                                                                                                                                                          | What frameworks do                                                                                                                                                                                                                                                                                       | Developer impact and way out                                                   | Cost and effect           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------- |
| **A (recommended)** | Both directions: `WorkerRunOptions.transfer: ArrayBuffer[]` for input; `transferable(result, buffers)` from `@setu-ts/runtime/worker` for output. `ArrayBuffer` only; a duplicate or detached buffer is a `RangeError` before posting | [Piscina](https://github.com/piscinajs/piscina) `transferList` and `Piscina.move()`; [Node](https://nodejs.org/api/worker_threads.html) `transferList`; [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Worker/postMessage) `transfer` (Deno). Bun's page doesn't mention transfer (not verified) | Additive. The caller's buffer is detached after `run`, which the README states | M (common, runtime, pool) |
| B                   | Input only                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                                        | Large results are still copied                                                 | S–M                       |
| C                   | Every transferable type (MessagePort, streams)                                                                                                                                                                                        | Node and MDN                                                                                                                                                                                                                                                                                             | Not portable across Node, Deno and Bun                                         | M+                        |

**Why A:** an image or crypto task returns as much data as it receives, and `ArrayBuffer` is the
type every runtime moves.

#### D11 — Database notification channel with read state

**Decision:** where the stored-notification store lives, and the read API. **Context:** notification
channels are a closed set (`notification-plugin.ts:230-249`). Every database-backed store lives in
`database-plugin`, behind a port in `common` (`database-outbox-store.ts:514-528`,
`common/src/services/outbox.ts:213`). M148 holds `database-plugin`.

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                    | What frameworks do                                                                                                                                                                                                                                                     | Developer impact and way out                             | Cost and effect   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------- |
| **A (recommended)** | `INotificationStore` port in `common`; a `{ provider: 'store', store }` channel (recipient `to.user`); `INotificationInbox` under `CAPABILITIES.NOTIFICATION_INBOX` (list, countUnread, markRead, markAllRead, delete), every call scoped by recipient; `MemoryNotificationStore` now; `createDatabaseNotificationStore` in `database-plugin` after M148 merges | [Laravel](https://laravel.com/docs/12.x/notifications#database-prerequisites): a notifications table with `read_at` and `markAsRead`; [Noticed](https://github.com/excid3/noticed) `read_at`/`seen_at`. [Novu](https://docs.novu.co/platform/inbox/overview) is hosted | Additive. The database store arrives with the last piece | M (+S after M148) |
| B                   | A channel that calls an app-supplied `save(record)`, with no read API                                                                                                                                                                                                                                                                                           | no analogue found                                                                                                                                                                                                                                                      | The app builds read state itself                         | S                 |
| C                   | Hold the whole row until M148 merges                                                                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                      | Nothing ships for row 9 until then                       | 0 now             |

**Why A:** this is Laravel's reference shape, and splitting the store keeps M149 out of M148's
package.

#### D12 — Signed upload URLs and multipart upload

**Decision:** the upload-signing shape, and what "multipart" means here. **Context:** every signer
is read-only (`s3-provider.ts:246-255`, `gcs-provider.ts:649`, `azure-provider.ts:642-645`), and
`put` takes a whole `Uint8Array` (`common/src/services/storage.ts:70`).

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                    | What frameworks do                                                                                                                                                                                                                                                                                                                                             | Developer impact and way out                                                                                                   | Cost and effect |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| **A (recommended)** | Optional `getSignedUploadUrl(path, { expiresIn, contentType?, maxBytes? })` → `{ url, method, headers, fields? }`: S3/B2 presigned POST with `content-length-range` when `maxBytes` is set, else PUT; GCS `action: 'write'`; Azure create+write SAS; refused on memory, local and R2. Optional `putStream(path, stream)`: S3 `lib-storage` multipart, GCS resumable, Azure blocks, local file stream. Browser-side presigned parts are a recipe | [Laravel](https://laravel.com/docs/12.x/filesystem#temporary-upload-urls) `temporaryUploadUrl` (s3 and local only). [AWS presigned upload](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html); POST policy `content-length-range` bounds size. [lib-storage](https://github.com/aws/aws-sdk-js-v3/tree/main/lib/lib-storage) | Additive. `maxBytes` on GCS and Azure is refused unless a probe shows GCS's `x-goog-content-length-range` works (not verified) | M               |
| B                   | A plus browser-side multipart (initiate, presigned parts, complete)                                                                                                                                                                                                                                                                                                                                                                             | [S3 multipart](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html), [GCS resumable](https://docs.cloud.google.com/storage/docs/resumable-uploads), [Azure Put Block List](https://learn.microsoft.com/en-us/rest/api/storageservices/put-block-list): three different protocols                                                            | Unfinished S3 parts are billed until aborted                                                                                   | L               |
| C                   | Signed PUT only, no streaming put                                                                                                                                                                                                                                                                                                                                                                                                               | Rails direct uploads                                                                                                                                                                                                                                                                                                                                           | Large server-side uploads still buffer in memory                                                                               | S               |

**Why A:** it wires what the SDKs already do (screening Q2), and POST is the only S3 upload that can
bound size.

#### D13 — Image variants (ROADMAP: a documented library recipe)

**Decision:** the recipe's shape. **Context:** there is no image code anywhere (grep). Screening
fails Q1 (edge services transform images) and Q2 (sharp).

| Option              | What it does                                                                                                                                                                                                                                                                                                                             | What frameworks do                                                                                                                                              | Developer impact and way out                   | Cost and effect |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | --------------- |
| **A (recommended)** | Storage README recipe with two routes: an edge transform ([Cloudflare Images](https://developers.cloudflare.com/images/transform-images/), [imgproxy](https://github.com/imgproxy/imgproxy)) in front of signed URLs, or [sharp](https://sharp.pixelplumbing.com/) in a `defineWorkerTask` run from a queue job that `put`s each variant | [Rails](https://guides.rubyonrails.org/active_storage_overview.html) creates variants lazily with Vips; Laravel 13 `Image` over Intervention, stored by the app | The app installs sharp itself                  | XS              |
| B                   | A variants API in storage-plugin with sharp as an optional peer                                                                                                                                                                                                                                                                          | Rails Active Storage                                                                                                                                            | A native-binary peer, not available on Workers | L               |

**Why A:** both screening questions fail, and ROADMAP already names this as a recipe.

#### D14 — Mail events

**Decision:** the hook shape before and after a send. **Context:** `MailService.send` has no hook
(`mail-service.ts:141-165`). M148 adds `IAuthEventSource.subscribe` under `CAPABILITIES.AUTH_EVENTS`
(`common/src/services/auth-events.ts` on its branch).

| Option              | What it does                                                                                                                                                                                                                                                                                                                                                          | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                             | Developer impact and way out                               | Cost and effect |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | --------------- |
| **A (recommended)** | App-owned `interceptors` in `MailPluginOptions` (return the message, changed or not, or `false` to cancel). `IMailEventSource` under `CAPABILITIES.MAIL_EVENTS` emits sending, sent, failed and cancelled, with envelope only (no body or attachment bytes). A throwing listener is logged; a throwing interceptor fails the send. `sendTemplate` takes the same path | [Symfony](https://symfony.com/doc/current/mailer.html) `MessageEvent` (modify or `reject()`), sent and failed events. [Laravel](https://laravel.com/docs/12.x/mail#events) `MessageSending`/`MessageSent` (`false` cancels, source only). [Rails](https://guides.rubyonrails.org/action_mailer_basics.html) interceptors and observers. [nestjs mailer](https://nest-modules.github.io/mailer/guide/events) notify-only events | Additive                                                   | S–M             |
| B                   | Option callbacks only (`beforeSend`, `afterSend`)                                                                                                                                                                                                                                                                                                                     | Rails interceptors and observers                                                                                                                                                                                                                                                                                                                                                                                               | Other plugins (audit) cannot subscribe without app wiring  | S               |
| C                   | Publish to `CAPABILITIES.EVENTS`                                                                                                                                                                                                                                                                                                                                      | Laravel's event dispatcher                                                                                                                                                                                                                                                                                                                                                                                                     | Needs the events plugin; cannot change or cancel a message | S               |

**Why A:** it matches the M148 event-source shape, and only an interceptor can change or stop a
message, as Symfony and Laravel allow.

#### D15 — Breaking surface and package scope

**Decision:** whether to accept the interface changes and the four packages beyond ROADMAP's list.
**Context:** `IJob` needs `signal` and `updateProgress` (D1, D2), and `IQueue` needs `getJob` (D2).
`WorkersQueue` builds an `IJob` (`workers-queue.ts:513`). `@Processor` lives in `decorator-plugin`,
and transfer needs `runtime`. Neither active lane edits `decorator-plugin`; M148 edits other
`runtime` files.

| Option              | What it does                                                                                                                                                                                                                                                  | What frameworks do                                                              | Developer impact and way out                                                      | Cost and effect     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------- |
| **A (recommended)** | Required `IJob.signal`, `IJob.updateProgress` and `IQueue.getJob`, in 0.14.0 (BREAKING for custom `IQueue` implementers); `JobProcessor` returns `unknown`. Add `decorator-plugin`, `runtime`, `cloudflare-plugin`, and `database-plugin` after M148, to M149 | BullMQ's `Job` always carries `updateProgress`; Node's `AbortSignal` convention | A custom `IQueue` adds three members (upgrade step). No existing users (0.x rule) | Within the plan     |
| B                   | Optional members (`signal?`, `updateProgress?`, `getJob?`)                                                                                                                                                                                                    | no analogue found                                                               | Every processor checks for `undefined` before using them                          | S. Worse ergonomics |

**Why A:** every implementer is in this repository, and optional members would push the check onto
every processor.

**Also found (not in scope):** the queue's RabbitMQ `.delay` queue sets a per-message `expiration`
on one shared queue (`rabbitmq-queue.ts:774-782`). RabbitMQ expires only at the head
([TTL docs](https://www.rabbitmq.com/docs/ttl)), so a long delay holds back a shorter retry behind
it. I recommend a `fix/` row, separate from M149.

### 3.17 Plan review amendments (2026-12-11)

An independent review checked this plan against the source and CLAUDE.md's plan checklist (report:
the coordinating session's notes folder, `m149-plan-review.md`). R1–R12 are its twelve decisions,
approved as recommended (maintainer, 2026-12-11, "Yes, all A"). F1–F9 are fixes with one answer.

- **R1 (H1) — result across the ingress chain.** `withIngressBehaviors` keeps the terminal's
  resolved value in a closure outside the chain; the `@Processor` wrapper in
  `decorator-plugin/src/plugin/ingress-registration.ts:303-318` returns the method's value.
  `IIngressBehavior` is unchanged. A behaviour that short-circuits yields no result:
  `onCompleted(job, undefined)` and no stored `result`. `runJob`'s `processor` parameter and
  `QueueProcessorDefinition.processor` (`queue-plugin/src/interfaces/index.ts:513`) return
  `unknown`. Test: `queue-plugin/test/unit/job-result-chain.test.ts` (a result survives a configured
  behaviour and `@Processor`; a short-circuit stores none).
- **R2 (H5) — record lookup.** `IQueue.getJob(name, id)`. Redis keeps the record at
  `queue:<name>:record:<id>` (a hash) with `PEXPIRE` on completion or failure, written by the
  enqueue, reserve, ack, requeue and dead-letter scripts and by `updateProgress`; every key stays in
  `queue:<name>:*`, one hash slot. Memory keeps a per-name map.
- **R3 (M4) — record bounds.** `results.maxRecords` (memory default 1000 per name, oldest finished
  record dropped first; Redis relies on expiry). `QueuePluginOptions.results: false` keeps no
  records, and `getJob` then rejects with `JobStateUnavailableError`. A result `JSON.stringify`
  cannot encode, or encodes to a different value class (`bigint` throws, a `Date` becomes a string,
  so only values that round-trip as `JsonValue` count), is not stored: the record gets
  `failure: { name: 'JobResultNotSerializableError' }` beside `state: 'completed'`, and one `warn`.
- **R4 (M14) — shutdown aborts.** An attempt that rejects with the drain's `QueueShutdownError` is
  requeued at once without spending an attempt and without `onFailed`.
- **R5 (M5) — batches and ingress behaviours.** `IngressContext.kind` gains `'messaging-batch'`:
  `payload` is the array, `headers` is absent, `consumer` is set. Behaviours matching `'messaging'`
  do not run on batches. `idempotency-plugin`'s ingress behaviour throws a plain `Error` naming the
  topic on a `'messaging-batch'` context, as other ingress refusals do. `TracedBroker` opens one
  consumer span per batch with a link to each message's propagated context. A C6 doc row: the
  `IngressContext` JSDoc (`common/src/services/ingress.ts:56-122`) names the batch kind. The
  multi-tenancy README batch note is a CLI-lane-style hand-over until M148 merges. Adds
  `idempotency-plugin` to the package list.
- **R6 (M6) — batch bounds per arm.** `maxSize` and `maxWaitMs` are upper bounds; a shared helper
  splits any larger delivery into `maxSize` chunks. Kafka splits `eachBatch`; RabbitMQ gives a batch
  subscription its own channel with prefetch `maxSize`; `WorkersBroker` regroups each platform batch
  by topic and splits it, and its README says wrangler's `max_batch_size` (≤ 100) and
  `max_batch_timeout` (≤ 60 s) bound the wait there. Test: a 250-message delivery reaches the
  handler as 100, 100, 50 on every arm's unit test.
- **R7 (H3) — NATS schedules.** As written in D7: unique `_setu_sched.<topic>.<uuid>` subjects,
  `Nats-Schedule-Target`, consumers filtered on topic subjects only, and a refusal naming both
  settings on an existing stream (never an in-place update, which would enable rollup and clear
  `DenyPurge`). Tests: two delays to one topic both arrive; a `>` wildcard subscriber on the topic
  space never sees a scheduling message.
- **R8 (M7) — custom brokers and `delayMs`.** Passed through; the `IMessageBroker.publish` JSDoc
  requires a broker to honour it or throw `ScheduledDeliveryUnsupportedError`.
- **R9 (H4) — B2.** Presigned PUT only; `maxBytes` refused with `StorageOperationUnsupportedError`.
  The README states an S3 arm with a custom endpoint needs POST-policy support for `maxBytes`.
- **R10 (M10) — GCS `maxBytes`.** `generateSignedPostPolicyV4` with `content-length-range`. The unit
  test asserts the generated conditions; enforcement is "(not verified against real GCS)", since the
  stand-in validates neither signatures nor policies.
- **R11 (M9) — content type and path.** `contentType` is signed and enforced: the S3 PUT signs
  `content-type` (`signableHeaders`), POST adds `["eq", "$Content-Type", …]`, GCS signs the header
  or adds the policy condition. Azure refuses `contentType` (a SAS cannot bound the uploaded type;
  not verified). Both new methods pass `assertStorageKey` (`storage-service.ts:15, 272`) and the
  existing `expiresIn` bounds. Storage diagnostics do not observe the new operations in M149; that
  is recorded as a follow-up for the maintainer.
- **R12 (M11) — inbox rules.** `recipient` stays an opaque string. The README and the security audit
  require it to come from the authenticated principal, with the tenant id in it for a multi-tenant
  app. `list` takes `limit` ≤ 100 (default 20, `RangeError` above); the cursor is opaque and bound
  to its recipient (a cursor from another recipient is refused with `RangeError`). A factory store
  (`createDatabaseNotificationStore`, a `RegistryFactory`) is resolved in `onInit` with a `DATABASE`
  dependency. Retention is the app's, through `delete`.
- **F1 (H2) — a timed-out attempt is inert.** After the deadline the attempt's `IJob.updateProgress`
  resolves without writing or calling `onProgress`; a late resolve or reject runs no handler, writes
  no record and settles nothing, only the one `warn`. Redis record writes check the claim token.
  `job-timeout.test.ts` asserts each. The `IJob` passed to `onFailed` on the abandoned-job path
  (`queue-service.ts`, `toJob` at `job-processor.ts:107-119`) carries an already-aborted `signal`
  and an inert `updateProgress`.
- **F2 (M1) — Redis without `eval`.** `limiter`, `priority` above 0 and job records need the atomic
  path: without `eval` the first two are refused at `process`/`add`, and `getJob` rejects with
  `JobStateUnavailableError`.
- **F3 (M2) — every reader of the ready set.** The reserve reclaim branch, `REQUEUE_SCRIPT`, the
  non-atomic paths, `depths()` (summing the levels) and recurring enqueue; `StoredJob` carries
  `priority` and `timeoutMs`; RabbitMQ `requeue` re-sets the message `priority`. Tests:
  `depths().ready` sums the levels; a retried RabbitMQ job keeps its priority.
- **F4 (M3) — handler order.** `onCompleted` runs after the acknowledgement and record write. The D6
  chain recipe enqueues the next step inside the processor before it returns (at least once, with a
  duplicate on retry).
- **F5 (M8) — storage peers and bounds.** New optional peers `@aws-sdk/lib-storage` and
  `@aws-sdk/s3-presigned-post`, loaded by an awaited try-guarded import. An injected client facade
  without the needed members refuses the method with `StorageOperationUnsupportedError`. `putStream`
  is bounded by idle time between chunks (`requestTimeoutMs`), not by the whole call.
- **F6 (M12) — test rows added to §6.** `common/test/unit/publish-delay-options.test.ts`,
  `batch-subscribe-options.test.ts`, `queue-errors.test.ts`, `messaging-errors.test.ts`; per-arm
  broker unit tests with fakes for delay and batch on all eight arms; `pipelined-broker`,
  `traced-broker` and `custom-adapter` forwarding; `queue-plugin.ts` (the `results` refusal),
  `traced-queue.ts` (`getJob`) and `queue-plugin/src/interfaces/index.ts`;
  `mail-plugin/src/interfaces/index.ts`; `cloudflare-plugin/src/storage/r2-storage.ts`.
- **F7 (M13) — test doubles.** `common/test/unit/queue-contract.test.ts` is rewritten (it asserts no
  member became required), plus `cloudflare-plugin/test/unit/queues/queue-handler.test.ts`,
  `queue-plugin/test/unit/traced-queue.test.ts`, the fakes in
  `decorator-plugin/test/unit/ingress-registration.test.ts`, and every test building an `IJob`.
- **F8 (M15) — sharded suites only** (§7).
- **F9 (L1–L13).**
  - The RabbitMQ head-of-queue TTL claim is verified from the docs.
  - §4 now lists the batch parser exports, `QueueRateLimit` and `QueueShutdownError`.
  - `delayMs: 0` is accepted everywhere and means immediate.
  - The whole `x-opt-` header prefix is reserved.
  - The memory broker delay timer chunks delays above 2^31−1 ms and is cleared on `disconnect`.
  - The tokens are `NOTIFICATION_INBOX = 'notification-inbox'` and `MAIL_EVENTS = 'mail-events'`,
    with `CapabilityServices` entries.
  - Mail interceptors run after template rendering and before `#resolve`
    (`mail-service.ts:189-200`), so validation applies to the final message. Events carry `bcc` by
    design.
  - `R2Storage` implements `putStream` through the binding's stream `put` and refuses
    `getSignedUploadUrl`.
  - The limiter is a sliding window, and the first registered `limiter` for a name wins with a
    `warn` on a differing one.
  - `updateProgress` writes are not coalesced, and the README says so.
  - A transferred input buffer is detached at dispatch: still live while queued, gone after.
  - §0's row count is corrected.
  - The D6 and D9 recipes import `updateVersioned` from `@setu-ts/database-plugin`.

**Implementation decisions (maintainer, 2026-12-11, "Yes, both A" and "A"):**

- **I1 — Azure `putStream` stages blocks.** `uploadStream` needs a Node `Readable`, so the Azure arm
  collects chunks into 4 MiB blocks, calls `stageBlock` for each and then `commitBlockList`. A
  failed upload leaves only uncommitted blocks, which Azure discards. A facade without `stageBlock`
  refuses with `StorageOperationUnsupportedError`.
- **I2 — local `putStream` through `IFileSystem.writeStream`.** `common` gains the optional
  `IFileSystem.writeStream?(path, body: ReadableStream<Uint8Array>)`, implemented by the Node, Deno
  and Bun runtimes. The local provider writes to a temporary file in the target folder and renames
  it into place; a runtime without the method refuses.
- **I3 — inbox cursor.** The memory store binds its cursor to a SHA-256 digest of the recipient, so
  the recipient cannot be read from it; `createDatabaseNotificationStore` follows the same rule.
- **I4 — one store channel per plugin.** A second `provider: 'store'` channel is refused when
  `NotificationPlugin(...)` is called, naming both channels.
- **I5 — batch spans link every message.** `common`'s `SpanOptions` gains optional
  `links?: readonly TelemetryContext[]`; `telemetry-plugin`'s `TelemetryService` passes them to the
  OpenTelemetry tracer's `startSpan`, and the no-op service ignores them. The traced broker starts
  one consumer span per batch with no parent and a link to each message's propagated context (R5).
- **I6 — one batch splitter in `common`.** `chunkBatch` moves to `common` beside
  `parseBatchSubscribeOptions`; the messaging-plugin helper and the cloudflare-plugin copy are
  deleted.
- **I7 — `IFileSystem.rename` kept.** Alongside `writeStream`, `common` gains the optional
  `IFileSystem.rename?(from, to)`, implemented by the Node, Deno and Bun runtimes. The local
  provider's temporary-file publish needs both; a runtime without either refuses `putStream`.
- **I8 — one transfer-list rule in `common`.** `assertTransferList(list, label)` in `common` checks
  an array of `ArrayBuffer`s with no duplicate and none detached; `TaskPool` (inputs) and
  `transferable()` (results) both call it. A worker reply that cannot be posted is reported to the
  caller as the task's error, not a worker crash.
- **I9 — one NATS schedule subject per stream.** The NATS broker publishes scheduled messages on
  `_setu_sched.<stream>.<topic>.<uuid>` and its stream captures `_setu_sched.<stream>.>`, where
  `<stream>` is `streamName`, so streams on one server never overlap. The support check and its
  refusal text name that subject.

Review round 1 at `ad452c8a9` raised three decisions; the maintainer chose option A for each on
2026-12-12:

- **I10 — each instance's own limiter on the shared Redis window.** Replaces D5's "first
  configuration wins": no limiter setting is stored as authority. Every reserve prunes and counts
  the shared window with the caller's own `{ max, durationMs }`; a last-seen setting with a short
  expiry only drives one warning per differing value. During a rolling deploy the effective limit
  lies between the old and new values.
- **I11 — no client-chosen upload key.** `getSignedUploadUrl` refuses a key containing `${filename}`
  with `RangeError` on every provider, because the S3 POST signer turns it into a `starts-with`
  prefix the uploader can fill with any key under it.
- **I12 — `putStream`'s bound is a no-progress bound.** No behaviour change: the option JSDoc and
  the README state per provider what counts as progress (on S3 a chunk read or a finished part, so
  the bound must cover sending about 20 MiB of in-flight parts).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** `IJob` gains required `signal` and `updateProgress`; `IQueue` gains
required `getJob`; `JobProcessor` returns `unknown` — ships in minor 0.14.0. Every in-repository
implementer (`QueueService`, `TracedQueue`, `BehaviorChainQueueService`, `WorkersQueue`) changes in
this PR.

| Exported symbol                                                                                                                            | Kind                       | Consumer / real code path that READS it                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `IJob.signal`, `IJob.updateProgress` (common)                                                                                              | interface members          | Processors; `QueueService` and `WorkersQueue` build them; D1 and D2 tests.                                                             |
| `JobProgress`, `JobState`, `JobStateRecord` (common)                                                                                       | types                      | `IQueue.getJob`; `onProgress`.                                                                                                         |
| `IQueue.getJob` (common)                                                                                                                   | method                     | Applications; `QueueService.getJob` reads the adapter record.                                                                          |
| `AddJobOptions.timeoutMs`, `.priority`; `ProcessOptions.timeoutMs`, `.limiter`, `.onCompleted`, `.onProgress` (common)                     | options                    | `QueueService` dispatch and the adapters (§4.1).                                                                                       |
| `QueueRateLimit` (common)                                                                                                                  | type                       | `ProcessOptions.limiter`.                                                                                                              |
| `QueueShutdownError` (common)                                                                                                              | error                      | The drain abort's reason (R4); `runJob` requeues on it without spending an attempt.                                                    |
| `ParsedBatchBounds`, `parseBatchSubscribeOptions`, `DEFAULT_BATCH_MAX_SIZE`, `DEFAULT_BATCH_MAX_WAIT_MS` (common)                          | type, function, constants  | Every broker's `subscribeBatch` in `messaging-plugin` and `cloudflare-plugin`.                                                         |
| `JobTimeoutError`, `JobStateUnavailableError`, `JobPriorityUnsupportedError`, `QueueRateLimitUnsupportedError` (common)                    | errors                     | Thrown by `QueueService`, its adapters and `WorkersQueue`; they live in `common` because two packages throw them (AI_GUIDELINES §2.1). |
| `OnJobEvent` (decorator-plugin)                                                                                                            | decorator                  | `registerIngresses` turns it into `ProcessOptions` callbacks.                                                                          |
| `PublishOptions.delayMs` (common)                                                                                                          | option                     | Every broker's publish (D7).                                                                                                           |
| `ScheduledDeliveryUnsupportedError`, `BatchConsumptionUnsupportedError` (common)                                                           | errors                     | Brokers in `messaging-plugin` and `cloudflare-plugin`.                                                                                 |
| `IMessageBroker.subscribeBatch`, `BatchMessage`, `BatchSubscribeOptions`, `BatchMessageHandler` (common)                                   | method and types           | Applications; `PipelinedBroker` and `TracedBroker` forward it.                                                                         |
| `WorkerRunOptions.transfer` (common)                                                                                                       | option                     | `TaskPool` posts it.                                                                                                                   |
| `IWorkerHandle.postMessage(message, transfer?)` (common)                                                                                   | parameter                  | Node and web hosts.                                                                                                                    |
| `transferable` (runtime `/worker`)                                                                                                         | function                   | `task-port.ts` detects its marker and posts with transfer.                                                                             |
| `INotificationStore`, `StoredNotification`, `INotificationInbox`, `CAPABILITIES.NOTIFICATION_INBOX` (common)                               | port, type, service, token | The store channel and `NotificationInboxService`; `createDatabaseNotificationStore`.                                                   |
| `MemoryNotificationStore` (notification-plugin)                                                                                            | class                      | Default store for tests and single-process apps; read by the store channel.                                                            |
| `createDatabaseNotificationStore` (database-plugin, after M148)                                                                            | factory                    | The store channel's `store` option.                                                                                                    |
| `SignedUploadUrlOptions`, `SignedUpload`, `IStorage.getSignedUploadUrl`, `IStorage.putStream`, `StorageOperationUnsupportedError` (common) | types, methods, error      | `StorageService` and the providers.                                                                                                    |
| `MailInterceptor`, `MailEvent`, `IMailEventSource`, `CAPABILITIES.MAIL_EVENTS` (common)                                                    | types, source, token       | `MailService`; subscribers (audit, tests).                                                                                             |

### 4.1 Options — every option names its consumer

| Option                                                                     | Consumer                                                     | Behavior (per implementation)                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `AddJobOptions.timeoutMs`, `ProcessOptions.timeoutMs`                      | `QueueService` dispatch; `WorkersQueue`                      | D1, on every adapter.                                                          |
| `AddJobOptions.priority`                                                   | Memory sort, Redis per-level sets, RabbitMQ message priority | SQS and `WorkersQueue` refuse a value above 0.                                 |
| `ProcessOptions.limiter`                                                   | Redis reserve script; memory service window                  | RabbitMQ, SQS and `WorkersQueue` refuse.                                       |
| `ProcessOptions.onCompleted`, `.onProgress`                                | `runJob` and `updateProgress`                                | Every adapter (in process).                                                    |
| `QueuePluginOptions.results.{maxBytes, retainCompletedMs, retainFailedMs}` | Memory and Redis job records                                 | Other adapters store nothing, and the option is refused there at construction. |
| `PublishOptions.delayMs`                                                   | Service Bus, NATS, `WorkersBroker`, memory                   | Others refuse.                                                                 |
| `BatchSubscribeOptions.{maxSize, maxWaitMs}`                               | Each broker's `subscribeBatch`                               | D8.                                                                            |
| `WorkerRunOptions.transfer`                                                | `TaskPool` → host `postMessage`                              | On Workers, the pool is unavailable (unchanged).                               |
| `{ provider: 'store', store }` channel config                              | `createChannel`                                              | The store channel.                                                             |
| `getSignedUploadUrl` `contentType`, `maxBytes`                             | S3, B2, GCS, Azure signers                                   | `maxBytes` is refused on B2 and Azure; `contentType` is refused on Azure.      |
| `MailPluginOptions.interceptors`                                           | `MailService` send path                                      | Every provider.                                                                |

## 5. Implementation files

| File                                                                                                                                                                                                                  | Purpose                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `packages/common/src/services/queue.ts`                                                                                                                                                                               | `IJob`, `JobProcessor`, options, `getJob`, job-state types, queue errors                   |
| `packages/common/src/services/messaging.ts`                                                                                                                                                                           | `delayMs`, batch types, `subscribeBatch`, messaging errors, reserved `x-opt-delivery-time` |
| `packages/common/src/services/worker-pool.ts`, `src/runtime.ts`                                                                                                                                                       | `transfer` option and parameter                                                            |
| `packages/common/src/services/notification.ts`                                                                                                                                                                        | Store port, inbox, C1 JSDoc                                                                |
| `packages/common/src/services/storage.ts`                                                                                                                                                                             | Upload signing and `putStream`                                                             |
| `packages/common/src/services/mail.ts`, `src/tokens.ts`, `src/capability-services.ts`, `src/index.ts`                                                                                                                 | Mail events; two tokens; barrel                                                            |
| `packages/queue-plugin/src/services/queue-service.ts`, `processors/job-processor.ts`                                                                                                                                  | Timeout, progress, result, handlers, limiter, `getJob`                                     |
| `packages/queue-plugin/src/processors/job-timeout.ts` (new)                                                                                                                                                           | The deadline, abort and late-settle warning                                                |
| `packages/queue-plugin/src/adapters/{memory,redis,rabbitmq,sqs}-queue.ts`, `redis-queue-scripts.ts`, `queue-adapter.ts`                                                                                               | Priority, limiter, job records, refusals                                                   |
| `packages/queue-plugin/src/state/job-record.ts` (new)                                                                                                                                                                 | Job record encoding, bounds and retention shared by memory and Redis                       |
| `packages/decorator-plugin/src/decorators/ingress.ts`, `metadata/metadata-store.ts`, `plugin/ingress-registration.ts`                                                                                                 | `@OnJobEvent`                                                                              |
| `packages/messaging-plugin/src/brokers/*.ts`, `brokers/publish-options.ts`, `brokers/batch-accumulator.ts` (new), `pipeline/pipelined-broker.ts`, `tracing/traced-broker.ts`, `brokers/custom-adapter.ts`, `outbox/*` | Delay, batch, refusals                                                                     |
| `packages/cloudflare-plugin/src/queues/workers-queue.ts`, `messaging/workers-broker.ts`                                                                                                                               | `IJob` members, refusals, native delay and batch                                           |
| `packages/runtime/src/worker/task-port.ts`, `worker/transferable.ts` (new), `adapters/node/node-worker-host.ts`, `adapters/shared/web-worker-host.ts`                                                                 | Transfer                                                                                   |
| `packages/worker-pool-plugin/src/pool/task-pool.ts`                                                                                                                                                                   | Validates and posts `transfer`                                                             |
| `packages/notification-plugin/src/channels/store-channel.ts` (new), `stores/memory-notification-store.ts` (new), `services/notification-inbox-service.ts` (new), `plugin/notification-plugin.ts`                      | D11                                                                                        |
| `packages/database-plugin/src/notifications/database-notification-store.ts` (new, after M148)                                                                                                                         | D11 database store                                                                         |
| `packages/storage-plugin/src/providers/*.ts`, `services/storage-service.ts`                                                                                                                                           | D12                                                                                        |
| `packages/mail-plugin/src/services/mail-service.ts`, `events/mail-event-source.ts` (new), `plugin/mail-plugin.ts`                                                                                                     | D14                                                                                        |
| READMEs, agent cards, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md`, `docs/decorators.md`, `ROADMAP.md`                                                                                                        | Docs, C1–C5                                                                                |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                              | src covered                          | Key assertions (and the signature each call type-checks against)                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `queue-plugin/test/unit/job-timeout.test.ts`                                                                                           | `job-timeout.ts`, `queue-service.ts` | The signal aborts at `timeoutMs`; the attempt is retried then dead-lettered; the slot is held until settle; the late warning fires once; a drain abort. Against `AddJobOptions.timeoutMs`. |
| `queue-plugin/test/unit/job-state.test.ts`                                                                                             | `job-record.ts`, `memory-queue.ts`   | `getJob` read back after complete and fail; the progress bound and result bound; retention with an injected clock; the failure stores `name` only.                                         |
| `queue-plugin/test/integration/redis-job-state-real.test.ts`                                                                           | `redis-queue.ts`, scripts            | Same on real Redis (`REDIS_URL`), with TTL on the record.                                                                                                                                  |
| `queue-plugin/test/unit/lifecycle-handlers.test.ts`                                                                                    | `job-processor.ts`                   | `onCompleted(job, result)` and `onProgress` order; a throwing handler is logged; `onFailed` is unchanged.                                                                                  |
| `queue-plugin/test/unit/priority.test.ts`, `test/integration/{redis,rabbitmq}-priority-real.test.ts`, `test/unit/sqs-priority.test.ts` | adapters                             | Order 9 before 0 among due jobs; a delayed job keeps its level; the SQS refusal.                                                                                                           |
| `queue-plugin/test/unit/rate-limit.test.ts`, `test/integration/redis-rate-limit-real.test.ts`                                          | service, Redis script                | Two services share one window; attempts are unchanged; refusals on the other adapters.                                                                                                     |
| `queue-plugin/test/unit/job-state-unavailable.test.ts`                                                                                 | RabbitMQ and SQS paths               | `getJob` rejects with the named error.                                                                                                                                                     |
| `decorator-plugin/test/unit/on-job-event.test.ts`, `test/integration/on-job-event-queue.test.ts`                                       | decorator, registration              | Metadata; startup refusals (ambiguous, orphan, duplicate, conflict); one test drives the decorator and `queue.process` and asserts identical callbacks.                                    |
| `messaging-plugin/test/unit/publish-delay.test.ts`                                                                                     | `publish-options.ts`, brokers        | `delayMs` validation; refusal per arm as table data; memory delivers after the timer; outbox refusal.                                                                                      |
| `messaging-plugin/test/integration/nats-schedule-real.test.ts`, `test/e2e/service-bus-emulator.test.ts`                                | NATS, Service Bus                    | Delivered no earlier than `delayMs` on the real backends; a delayed publish to a NATS stream without schedules is refused, and an undelayed one is not.                                    |
| `messaging-plugin/test/unit/subscribe-batch.test.ts`, `batch-accumulator.test.ts`                                                      | accumulator, memory, wrappers        | Size and time flush; whole-batch ack and fail; behaviours once per batch; custom-broker refusal.                                                                                           |
| `messaging-plugin/test/integration/{kafka,redis,nats,rabbitmq}-batch-real.test.ts`, `test/e2e/pubsub-emulator.test.ts`                 | the arms                             | A real batch over `maxSize`; a throw redelivers each message.                                                                                                                              |
| `cloudflare-plugin/test/unit/workers-queue-*.test.ts`, `workers-broker-{delay,batch}.test.ts`                                          | Workers arms                         | `IJob` members; refusals; `delaySeconds` rounding; native batch.                                                                                                                           |
| `runtime/test/unit/worker-transfer.test.ts`, `worker-pool-plugin/test/unit/transfer.test.ts`, `test/e2e/real-worker.test.ts`           | task port, hosts, pool               | The caller's buffer is detached after `run`; a result is transferred back; a duplicate or detached buffer gives `RangeError`.                                                              |
| `notification-plugin/test/unit/{store-channel,notification-inbox,memory-notification-store}.test.ts`                                   | D11 files                            | Unread count, mark read, cursor pages; a foreign id is untouched.                                                                                                                          |
| `database-plugin/test/integration/notification-store-real.test.ts`                                                                     | database store                       | PostgreSQL (`OUTBOX_POSTGRES_URL`, the variable the outbox store suite reads) and the memory adapter: write, read back, mark read.                                                         |
| `storage-plugin/test/unit/{signed-upload,put-stream}.test.ts`, `test/integration/{signed-upload,put-stream}-real.test.ts`              | providers, service                   | A presigned POST honoured and an oversize upload refused by MinIO; a 20 MiB stream read back; refusals per provider as table data.                                                         |
| `mail-plugin/test/unit/mail-events.test.ts`, `test/integration/mail-events-real.test.ts`                                               | D14 files                            | An interceptor changes the subject (read back in Mailpit); a cancel sends nothing; the event payload has no body; `send` and `sendTemplate` behave the same.                               |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m149-background-work
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
# Never unsharded: the members this milestone touches, then the mapped ci:local shards.
pnpm test:coverage packages/common packages/queue-plugin packages/messaging-plugin \
  packages/worker-pool-plugin packages/notification-plugin packages/storage-plugin \
  packages/mail-plugin packages/decorator-plugin packages/runtime packages/cloudflare-plugin \
  packages/idempotency-plugin packages/database-plugin   # ANSI-stripped per-file table, ≥90% each
pnpm run ci:local --include compat --include node-build   # the merge gate, sharded
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
```

Real backends run on the local containers: Redis, RabbitMQ 4.4, ElasticMQ, NATS 2.15, Kafka 4.0, the
Pub/Sub and Service Bus emulators, MinIO, Mailpit and PostgreSQL. GCS and Azure use the stand-ins
already in `storage-plugin/test/integration/cloud-standin.test.ts`. The milestone crosses trust
boundaries (signed upload URLs, the notification inbox's recipient scoping, mail interception), so
the committed-tree security audit runs before the merge request, in a fresh context.

## 8. Risks & mitigations

- **A processor that ignores the signal keeps running after its retry starts.** Held slot, a warn,
  and README guidance to pass `job.signal` to `fetch` and drivers.
- **Redis priority levels change the reserve script, which several fenced transitions share.** Reuse
  the token fence; the redis atomic-transition real suite runs unchanged.
- **NATS message schedules need server 2.12+.** CI's `nats:2-alpine` floats; the guarded test
  asserts the server version first and the README states the floor.
- **Batch accumulation on RabbitMQ holds unacked messages up to `maxWaitMs`.** Prefetch is set to
  `maxSize`, and the lease is the channel, as today.
- **M148 also edits `common/src/index.ts`, `tokens.ts` and `runtime.ts`.** Merge from `develop` once
  M148 merges, before the database store piece.
- **Areas that shipped defects before** (setu-review `classes_for`): lease renewal and visibility
  caps on one call only (queue); close awaiting a promise that never settles, and Node socket error
  codes (messaging); SDK endpoint rerouting for uploads and signed URLs (storage); assertions inside
  caught callbacks (mail); metadata merged by `find()` (decorators). Each brief carries the list.

## 9. Out of scope

- Queue dashboard; job management (cancel, retry, list) — async register A-1.
- Flows, chains, batches and sagas — recipes (D6, D9).
- Image processing code — recipe (D13).
- Browser-side presigned multipart upload — recipe (D12).
- Queue, mail and notification fakes — decorator ergonomics (!30).
- Hand-over to the CLI lane (M143f/M143k), written to the side-session notes when the plan is
  approved: `setu g job` could show `job.signal` and a returned result; `setu add notification`
  could offer the store channel. Nothing here needs the SDK.
- RabbitMQ queue `.delay` head-of-line defect — a `fix/` row for the maintainer (D15).

## 10. Framework sources (primary)

Timeouts: https://docs.bullmq.io/patterns/timeout-jobs ·
https://docs.celeryq.dev/en/stable/userguide/workers.html ·
https://laravel.com/docs/12.x/queues#timeout. Results and events:
https://docs.bullmq.io/guide/events · https://docs.bullmq.io/guide/queues/auto-removal-of-jobs ·
https://docs.celeryq.dev/en/stable/userguide/configuration.html ·
https://docs.nestjs.com/techniques/queues · https://laravel.com/docs/12.x/queues#job-events.
Priority and limits: https://docs.bullmq.io/guide/jobs/prioritized ·
https://docs.bullmq.io/guide/rate-limiting · https://www.rabbitmq.com/docs/priority ·
https://aws.amazon.com/sqs/features/ · https://laravel.com/docs/12.x/queues#rate-limiting ·
https://docs.celeryq.dev/en/stable/userguide/tasks.html. Flows: https://docs.bullmq.io/guide/flows ·
https://laravel.com/docs/12.x/queues#job-batching ·
https://docs.celeryq.dev/en/stable/userguide/canvas.html. Delay:
https://learn.microsoft.com/en-us/azure/service-bus-messaging/message-sequencing ·
https://github.com/nats-io/nats-architecture-and-design/blob/main/adr/ADR-51.md ·
https://www.rabbitmq.com/docs/quorum-queues ·
https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-message-timers.html ·
https://masstransit.massient.com/documentation/configuration/scheduling ·
https://docs.spring.io/spring-amqp/reference/amqp/delayed-message-exchange.html. Batches:
https://kafka.js.org/docs/consuming ·
https://docs.spring.io/spring-kafka/reference/kafka/annotation-error-handling.html ·
https://docs.spring.io/spring-amqp/reference/amqp/receiving-messages/batch.html ·
https://masstransit.massient.com/documentation/configuration/consumers. Sagas:
https://masstransit.massient.com/documentation/patterns/saga · https://docs.nestjs.com/recipes/cqrs
· https://github.com/statelyai/xstate · https://github.com/dbos-inc/dbos-transact-ts ·
https://docs.temporal.io/workflows. Transfer: https://nodejs.org/api/worker_threads.html ·
https://developer.mozilla.org/en-US/docs/Web/API/Worker/postMessage ·
https://github.com/piscinajs/piscina. Notifications:
https://laravel.com/docs/12.x/notifications#database-prerequisites ·
https://github.com/excid3/noticed. Uploads:
https://laravel.com/docs/12.x/filesystem#temporary-upload-urls ·
https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html ·
https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html ·
https://github.com/aws/aws-sdk-js-v3/tree/main/lib/lib-storage ·
https://docs.cloud.google.com/storage/docs/resumable-uploads ·
https://learn.microsoft.com/en-us/rest/api/storageservices/put-block-list ·
https://developers.cloudflare.com/r2/api/s3/presigned-urls/. Images:
https://guides.rubyonrails.org/active_storage_overview.html · https://sharp.pixelplumbing.com/ ·
https://github.com/imgproxy/imgproxy · https://developers.cloudflare.com/images/transform-images/.
Mail: https://laravel.com/docs/12.x/mail#events · https://symfony.com/doc/current/mailer.html ·
https://guides.rubyonrails.org/action_mailer_basics.html ·
https://nest-modules.github.io/mailer/guide/events.

## 11. Design security review

Recorded 2026-12-12, after the first committed-tree audit of `21bfe7147` reported the plan had none
(blocking). The obligations below are the ones that audit drove from R11, R12, I3, I10, I11, D14 and
F1, plus the controls its findings showed were missing; the re-audit holds the fix range to them.
The audit runs in a fresh context, following `.roo/skills/security-audit/SKILL.md`.

**Reviewed flow.** A job's payload, result, progress and failure name go from a processor into the
queue adapter's store (Redis hashes and sorted sets, memory) and back out through `getJob`. Signed
upload URLs and multipart uploads take a caller-chosen key and a caller's stream into a storage
provider (S3, GCS, Azure, local disk). Worker-pool tasks hand buffers to another thread. Mail and
notification events reach application listeners; the notification inbox reads and writes rows scoped
to one recipient through `IRepository`. Messaging batch consumers and scheduled publishes carry
caller headers onto a broker.

**Assets.** Each recipient's inbox rows and read state; files outside the storage root; the storage
bucket's key space beyond the key a URL was signed for; job records (bounded size and retention);
the shared start-rate window that bounds work across instances; what mail and notification listeners
see (no body, attachment bytes or provider error text); the process's memory and its ability to
stop.

**Attackers and faults.** A request choosing a recipient, cursor, limit or storage key (including
`${filename}`, `..`, a dangling or directory symlink, non-string values such as `{ "$ne": null }`);
a processor returning a hostile result (throwing getter, revoked Proxy, huge or non-JSON value) or
throwing an error with a huge name; a listener that mutates the event it receives or never settles;
a JavaScript caller passing a forged or proxied buffer or a sparse 2³²−1 address list; two instances
registering different limiters on one queue name; a stop that lands while work is in flight.

**Obligations (each becomes an audit probe with a positive control).**

| #   | Obligation                                                                                                                                                                                        | Probe                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| O1  | A signed upload never lets the client choose a key beyond the one signed: `${filename}` and keys outside the grammar are refused.                                                                 | each provider's signing path with crafted keys                                                  |
| O2  | No write by `put` or `putStream` lands outside the storage root, through `..`, a directory symlink or a dangling file symlink.                                                                    | marker file outside the root after each path                                                    |
| O3  | One recipient can never read, page, mark or delete another's notifications; a recipient that is not a non-empty string is refused before any query.                                               | cross-recipient calls on the memory store, the database store and PostgreSQL; `{ "$ne": null }` |
| O4  | A cursor carries an unkeyed SHA-256 digest of its recipient: the digest does not reveal the recipient, though its holder can test a guess, and a cursor for one recipient is refused for another. | decode a cursor; replay it for another recipient                                                |
| O5  | Job records stay within their size and retention bounds: results are JSON within the bound, failures keep only a bounded error name, and a hostile result never stops the job being acknowledged. | throwing/Proxy results and a 100,000-character error name on real Redis                         |
| O6  | Each instance's limiter holds on the shared window: no instance starts more than its own `max` in its own window, whatever the other instances use.                                               | real Redis with two limiters; the rule reverted makes the probe fail                            |
| O7  | Mail and notification events carry no body, attachment bytes or provider error text, and one listener cannot change what another sees.                                                            | two listeners, the first mutating the envelope                                                  |
| O8  | Transfer lists refuse duplicate, detached, forged and proxied buffers before any thread sees them.                                                                                                | each shape on Node, Bun and Deno                                                                |
| O9  | Publish headers refuse reserved prefixes, CR/LF and NUL; option bounds refuse NaN, ±Infinity, negatives, fractions and strings.                                                                   | each bound and header through the public publish and add calls                                  |
| O10 | Error messages for refused input never repeat the caller's value.                                                                                                                                 | the inbox `limit`, cursor and key refusals                                                      |
| O11 | Stop completes within its bounds and leaves no timer armed by this milestone's code; a hostile envelope never exhausts memory.                                                                    | fake timers after stop; a sparse 2³²−1 list on every send path                                  |
