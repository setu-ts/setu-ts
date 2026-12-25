# Milestone 152b — Messaging, Workers and Providers

> **Status:** Built; revised after a four-part plan review, before implementation. The options in
> §3.1 to §3.14 and §3.16 to §3.18 are the recommended ones; the maintainer confirmed them as built
> on 2026-12-25. §3.15 and §3.20 to §3.37 are added scope, approved by the maintainer the same day.
> Branch: `feat/152b-messaging-workers-providers`, targeting `develop`. All work (code and fixes)
> stays on this one branch until it merges via a single PR.

## 0. Objective & scope

Close the 27 rows of the `0.14.0` smoke programme that sit in brokers, queues, Workers realtime and
outside providers (4 High, 8 Medium, 14 Low, 1 carried over from V13). After it, a subscription does
not slow publishing on Redis Streams or RabbitMQ; two SQS job names cannot dead-letter each other;
shutdown and a duplicate delivery neither spend nor fail a good job; a Worker that publishes, or
only holds SSE streams, hears and reaches the others across a hub restart; and a late, cut or
refused provider answer has a bound and a named status.

- **In scope:** V14-59, V14-153, V14-111, V14-160 (High); V14-60, V14-33, V14-154, V14-155, V14-112,
  V14-161, V14-162, V14-85 (Medium); V14-40, V14-41, V14-56, V14-72, V14-94, V14-156, V14-157,
  V14-158, V14-159, V14-163, V14-164, V14-165, V14-166, V14-170 (Low); V13-267; and three pieces
  other letters need: the type parameter of V13-270, the notification sender of V14-12, and the mail
  event options of V14-14.
- **NOT this milestone:** the subscription generator and `setu add mail`'s sender (M152d); the
  authentication event queues (M152a); the D1 data source (M152a).

## 1. Contracts verified from SOURCE (not names)

| Reference                         | Source (file:line)                                                                                         | Verified surface / fact                                                                                                                                                                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis Streams reads               | `packages/messaging-plugin/src/brokers/redis-streams-broker.ts:262,501`                                    | Every subscription's blocking `xreadgroup` runs on the client that also publishes, claims and acknowledges                                                                                                                                                           |
| `IRedisStreamsClient`             | `packages/messaging-plugin/src/interfaces/index.ts:32`                                                     | No member opens a second connection                                                                                                                                                                                                                                  |
| `fromNodeRedis`                   | `packages/common/src/redis/node-redis-adapter.ts`                                                          | Takes a client or a factory; the adapter has no `duplicate`; its JSDoc asks for a separate wrapped duplicate for pub/sub                                                                                                                                             |
| RabbitMQ connections              | `messaging-plugin/src/brokers/rabbitmq-broker.ts:506`, `queue-plugin/src/adapters/rabbitmq-queue.ts:101`   | The broker passes no socket options, the queue `{ timeout }`; amqplib leaves Nagle's algorithm on unless `noDelay: true` (`amqplib/lib/connect.js:97,146`)                                                                                                           |
| RabbitMQ publish                  | `messaging-plugin/src/brokers/rabbitmq-broker.ts:1059`; `amqplib/lib/channel.js:78`                        | Every publish awaits `assertExchange`; a channel allows one such call at a time, so publishing is capped at one message per round trip                                                                                                                               |
| `QueueService` poll               | `packages/queue-plugin/src/services/queue-service.ts:1029`                                                 | Reserves `concurrency - inFlight` per name on each `pollIntervalMs` tick; a settled job starts nothing                                                                                                                                                               |
| `QueueAdapter`                    | `packages/queue-plugin/src/adapters/queue-adapter.ts:49`                                                   | `ack`, `requeue` and `deadLetter` all receive the claim token                                                                                                                                                                                                        |
| SQS receipts                      | `packages/queue-plugin/src/adapters/sqs-queue.ts:403,796`                                                  | Keyed by job id alone                                                                                                                                                                                                                                                |
| SQS preparation                   | `sqs-queue.ts:673`, `sqs-redrive.ts:148`                                                                   | A failed policy read with an explicit target resolves without `maxReceiveCount` and is cached until disconnect                                                                                                                                                       |
| SQS envelope name                 | `packages/queue-plugin/src/adapters/sqs-envelope.ts:66`                                                    | A name other than the polled one is `invalid envelope name`, so the message is retired as unreadable                                                                                                                                                                 |
| Redis reserve script              | `packages/queue-plugin/src/adapters/redis-queue-scripts.ts`                                                | Ready sets are scored with `availableAtMs`; equal scores sort by the random job id                                                                                                                                                                                   |
| `DurableObjectBackplane.publish`  | `packages/cloudflare-plugin/src/realtime/durable-object-backplane.ts:236`                                  | Awaits `connect()` before it posts; an open cancelled with its request never settles, and every later `connect()` joins it                                                                                                                                           |
| `IRealtimeLinkBackplane`          | `packages/common/src/services/realtime-links.ts:112`                                                       | `hasConnectionLinks(backplane)` guards `openConnectionLink(id, deliver)` and `publishViaHub(frame)`; the link reopens for as long as its connection is open                                                                                                          |
| `SseService`                      | `packages/sse-plugin/src/services/sse-service.ts:108,237`                                                  | Calls `connect()` once and `backplane.publish(frame)` per publish; the shared subscription is made in `plugin/sse-plugin.ts:135`; neither uses links                                                                                                                 |
| Storage fault table               | `packages/storage-plugin/src/providers/fault.ts:117,154`                                                   | Reads `$metadata.httpStatusCode`, `statusCode` and numeric `code`; not `status`                                                                                                                                                                                      |
| GCS read stream                   | `packages/storage-plugin/src/providers/gcs-provider.ts:887,1027`; `@google-cloud/storage` 7.22.0 `file.js` | The provider destroys the SDK's stream when its bound expires; the SDK pipes a later answer into it (`ERR_STREAM_UNABLE_TO_PIPE`, uncaught). A per-file request interceptor's `timeout` ends an unanswered download                                                  |
| Azure download                    | `@azure/storage-blob` `RetriableReadableStream.js:89`                                                      | A cut body destroys the stream with `AbortError`                                                                                                                                                                                                                     |
| SQS attributes                    | `sqs-queue.ts:264,974`                                                                                     | `reserve` asks for none; `setu-attempts` is already written on dead-letter forwards                                                                                                                                                                                  |
| `INotificationHttp`               | `packages/notification-plugin/src/http/default-http.ts:16`                                                 | `post(url, body, headers)`; no signal, no bound                                                                                                                                                                                                                      |
| `toMailError`                     | `packages/mail-plugin/src/providers/bounded-send.ts:89`                                                    | Classifies deadlines and connection faults; an answered 5xx or 429 passes through; SMTP does not use it                                                                                                                                                              |
| SMTP probe                        | `packages/mail-plugin/src/providers/smtp-provider.ts:474,520`                                              | `#failover` serves `send` only; the health probe verifies the current address                                                                                                                                                                                        |
| `MailEventSource`                 | `packages/mail-plugin/src/events/mail-event-source.ts:62,103`                                              | Fixed 5000 ms listener bound, 5000 ms drain, 1000 pending                                                                                                                                                                                                            |
| Service Bus health                | `packages/messaging-plugin/src/brokers/service-bus-broker.ts:1287,1876`                                    | `receive` errors record an outage; only a delivery, a publish or the management probe clears it                                                                                                                                                                      |
| `QueueProcessorDefinition<T>`     | `packages/queue-plugin/src/interfaces/index.ts:544`                                                        | Precedent for §3.16: `<T = unknown>` with a method-style member                                                                                                                                                                                                      |
| Real RabbitMQ 4                   | probe, 2026-12-25                                                                                          | 1000 published a second, one subscriber on the default queue: 151 delivered a second today, the smoke run's figure; 1000 with `noDelay`. With 5 ms of network delay `noDelay` alone gives 221, and with one exchange declaration per channel 999, publish p99 5.8 ms |
| Real Redis 7                      | probe, 2026-12-25                                                                                          | 1000 published a second with four idle subscriptions: 1.5 delivered a second today; 1000 with a connection per subscription; 985 without `BLOCK` at p50 47 ms                                                                                                        |
| Real Kafka 4.0                    | probe, 2026-12-25                                                                                          | 2000 concurrent sends to one partition: 40 inversions, also with one request in flight and with the idempotent producer; 0 when one send at a time carries what waited, in less time                                                                                 |
| workerd, compatibility 2026-10-23 | probe, 2026-12-25                                                                                          | A socket closed from another request throws and stays open at the hub; closed by the request that opened it, on a signal from the other, it leaves the hub at once                                                                                                   |
| Service Bus emulator              | probe, 2026-12-25                                                                                          | After #648 a consume-only broker reads down 3.5 s after the stop, and still reads down 64 s after the restart; `peekMessages(1)` succeeds as soon as the entities are back                                                                                           |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                      | Resolution (picked side)                                                             | Doc deliverable (same PR)                                                                                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| C1  | `docs/messaging-reliability.md` says no MySQL form of the outbox table was verified; `docs/database-stores.md` gives one with different types | `docs/database-stores.md`, whose table is created and read                           | The first page drops its "unverified" paragraph, keeps the collation rule for `position`, and links to the second (V14-170) |
| C2  | The cloudflare README says a channel publish is POSTed; the code waits for a socket first                                                     | The README's POST; the code changes. Its "opens on the first stream or publish" goes | The SSE section is rewritten for §3.5                                                                                       |
| C3  | `docs/upgrading.md` says a `.ready` queue without `x-max-priority` stops the consumer at start; it does not                                   | The upgrade note; the code changes (§3.19)                                           | None                                                                                                                        |
| C4  | The queue README says an attempt cut by the drain is not spent; on SQS it is                                                                  | The README; the code changes (§3.9)                                                  | README, the permissions list, `PUBLIC_API.md`'s drain figures                                                               |
| C5  | The queue README says a cancelled long poll cannot receive a message; the server may still hand one over                                      | The behaviour; the client cannot recall a request                                    | README, `PUBLIC_API.md:10079`, and the comments in `sqs-queue.ts`, `queue-adapter.ts`, `queue-service.ts` (V14-158)         |
| C6  | The Redis Streams JSDoc says a batch waits up to `maxWaitMs`; it is delivered as soon as one read returns                                     | The behaviour (§3.7)                                                                 | JSDoc of the broker and of `common/src/services/messaging.ts:564,579,707`, `docs/messaging-brokers.md`, `PUBLIC_API.md`     |
| C7  | The register calls V13-267 open; #648 already fixed the half it describes                                                                     | The row keeps its other half, recovery (§3.14)                                       | The PR description                                                                                                          |

## 3. Design decisions

### 3.0 Rows, causes and proofs

| Row     | Cause on today's `develop`                                                                                                       | Fix   | Fails without the fix                               |
| ------- | -------------------------------------------------------------------------------------------------------------------------------- | ----- | --------------------------------------------------- |
| V14-59  | Blocking reads share the publishing connection (`redis-streams-broker.ts:262,501`)                                               | §3.2  | `real-redis-streams-throughput.test.ts`             |
| V14-153 | Another name's message is retired as unreadable (`sqs-envelope.ts:66`)                                                           | §3.1  | `sqs-queue.test.ts`, `real-sqs-queue-names.test.ts` |
| V14-111 | `publish` awaits an open that dies with the answered request (`durable-object-backplane.ts:243`)                                 | §3.5  | `workerd-realtime-sse.test.ts`                      |
| V14-160 | The SDK pipes a late answer into the stream the expired bound destroyed (`gcs-provider.ts:1027`)                                 | §3.19 | `gcs-late-answer-real.test.ts`                      |
| V14-60  | Nagle's algorithm on amqplib's socket (`rabbitmq-broker.ts:506`), and an exchange declaration awaited by every publish (`:1059`) | §3.4  | `real-rabbitmq-publish-latency.test.ts`             |
| V14-33  | A settled job starts no reserve (`queue-service.ts:1029`)                                                                        | §3.3  | `queue-service-continuation.test.ts`                |
| V14-154 | `requeue` ignores its attempt count (`sqs-queue.ts:836`)                                                                         | §3.9  | `sqs-shutdown-requeue.test.ts`                      |
| V14-155 | Receipts are keyed by job id (`sqs-queue.ts:796`)                                                                                | §3.19 | `sqs-queue.test.ts`                                 |
| V14-112 | The shared socket is opened once and never reopened (`sse-service.ts:237`)                                                       | §3.5  | `workerd-realtime-sse.test.ts`                      |
| V14-161 | The fault table does not read `status` (`fault.ts:117`)                                                                          | §3.19 | `storage-fault.test.ts`                             |
| V14-162 | The default HTTP call has no bound (`default-http.ts:23`)                                                                        | §3.6  | `notification-send-bound.test.ts`                   |
| V14-85  | The health probe verifies one cached address (`smtp-provider.ts:520`)                                                            | §3.19 | `provider-health-and-dns-refresh.test.ts`           |
| V14-40  | One read's result is the batch (`redis-streams-broker.ts:508`), and the JSDoc says otherwise                                     | §3.7  | `batch-gathering-conformance.test.ts`               |
| V14-41  | Equal scores sort by random id (`redis-queue-scripts.ts`)                                                                        | §3.19 | `real-redis-queue-throughput.test.ts`               |
| V14-56  | Every operation sorts the whole backlog (`memory-queue.ts`)                                                                      | §3.19 | `memory-job-store.test.ts`                          |
| V14-72  | Queues are declared by the first poll (`rabbitmq-queue.ts:822`), and 406 is an outage and closes the shared channel              | §3.19 | `real-rabbitmq-ready-queue.test.ts`                 |
| V14-94  | kafkajs reorders concurrent sends (`kafka-broker.ts`)                                                                            | §3.8  | `real-kafka-backplane-order.test.ts`                |
| V14-157 | A failed policy read is cached as the answer (`sqs-queue.ts:673`)                                                                | §3.19 | `sqs-consumer-preparation.test.ts`                  |
| V14-158 | The README promises what a cancelled long poll cannot give                                                                       | §3.19 | Documentation, marked as such                       |
| V14-159 | `.fifo` is accepted at start and refused on every send                                                                           | §3.10 | `sqs-queue.test.ts`, `sns-publisher.test.ts`        |
| V14-163 | The SDK is silent about a cut body with a `Content-Length`; a cut chunked body errors with a code no table knows                 | §3.11 | `gcs-late-answer-real.test.ts`                      |
| V14-164 | Azure's `AbortError` for a cut body reads as an abort (`azure-provider.ts:548`)                                                  | §3.19 | `azure-provider.test.ts`                            |
| V14-165 | A HEAD error has no message, and nothing else is reported (`fault.ts:154`)                                                       | §3.19 | `storage-fault.test.ts`                             |
| V14-166 | The SMS channel drops `subject`, undocumented                                                                                    | §3.13 | `channel-subject.test.ts`                           |
| V14-156 | An answered 5xx passes through `toMailError`, and SMTP does not use it (`bounded-send.ts:89`)                                    | §3.12 | `mail-fault-status.test.ts`                         |
| V14-170 | Two pages disagree on the MySQL outbox table                                                                                     | C1    | Documentation                                       |
| V13-267 | Only a delivery clears an outage where management cannot answer (`service-bus-broker.ts:1287`)                                   | §3.14 | `service-bus-consume-only-health.test.ts`           |

### 3.1 Two job names on one SQS queue (V14-153)

- **Decision:** `queues` refuses two names with the same URL text at construction, naming both, in
  an application that only publishes too: whoever consumes that queue would lose jobs. Two
  `QueuePlugin` instances, or two processes, sharing a queue cannot be seen from one adapter, and a
  foreign name is still retired as unreadable; the README says so. For an SNS topic that carries
  several names, the README gives the subscription filter on the body's `name`, which needs
  `FilterPolicyScope: MessageBody`.
- **Why:** SQS cannot receive selectively, so each poller takes the other's jobs.
- **Test home:** `sqs-queue.test.ts`, `real-sqs-queue-names.test.ts`.

### 3.2 A Redis connection per subscription (V14-59)

- **Decision:** Every Redis Streams subscription (per-message, batch, fan-out, reply inbox) reads on
  its own connection, made with the client's `duplicate()`; publishing, claims and acknowledgements
  stay on the main one.
  - **Loop.** The shared `pollIntervalMs` timer starts a subscription's loop, as today, so no
    request's trace covers it. On its own connection the loop then issues the next
    `BLOCK blockSizeMs` read at once, also after an empty one, until it stops or a read fails; the
    next tick starts it again. An empty answer that came back in less than half the block time ends
    the loop too, so a client that ignores `BLOCK` cannot spin. `blockSizeMs: 0`, which Redis reads
    as "forever", is sent as 5000.
  - **Dead connection.** Nothing else travels on a reader, so a connection that dies silently would
    leave its read pending for good. Each read is bounded at its block time plus 5 s; past that, or
    after any connection fault, the reader is force-closed and a later tick makes a new duplicate,
    after a pause that grows from 100 ms to 2 s. The first read after a failure waits at most 100
    ms, so a recovery shows soon.
  - **No `duplicate`.** The subscription reads on the main client without `BLOCK` on each
    `pollIntervalMs` tick, and one `warn` per broker says why. Those reads have no bound of their
    own, as today.
  - **Errors.** Each reader has an `error` listener that logs nothing; the main client's watch
    reports the outage. A subscription logs its first failed read and its recovery, not each tick;
    the broker's logger gains optional `warn` and `info`. A failure goes to `error` when `warn` is
    absent, and a recovery is not logged without `info`. While a reader's last read failed with a
    connection fault or passed its bound, `reachability()` is `false`; a read the server refuses is
    only logged.
  - **Closing.** Unsubscribing and `disconnect` wait for the current read inside the existing drain
    bound, then close the reader with the broker's `quitOrForce`, or by force when a read is still
    pending, because `QUIT` would queue behind it. The reader is made after the last wait of
    `subscribe`, in the step that registers the subscription, and the group paths check the
    disconnecting state and the generation again right before it, as fan-out does. Its first read
    calls `connect()`, inside that read's bound.
  - **`fromNodeRedis`.** The adapter has `duplicate()` only when it was given a factory or a client
    that has one. It calls the factory again, or wraps the client's own duplicate with the same
    options, and refuses a factory that returns the client it returned before.
- **Why:** A blocking read holds the whole connection.
- **Test home:** `redis-streams-reader.test.ts`, `real-redis-streams-throughput.test.ts`,
  `node-redis-adapter.test.ts`.

### 3.3 A queue worker continues while there is work (V14-33)

- **Decision:** When a job settles and the name's last reserve returned at least one job, the name
  reserves again in a new task (a tracked 0 ms timer, one per name) instead of at the next tick. A
  reserve that left slots free but returned a job is followed by another in the same way, since SQS
  returns at most 10 and may return fewer. The task checks the drain, the connection and its
  generation first, and the drain clears its timer. An idle queue is still polled every
  `pollIntervalMs`, `concurrency` stays 1, and a name's rate limit and preparation backoff apply
  unchanged.
- **Why:** The poll interval is for an empty queue, not a gap between jobs.
- **Test home:** `queue-service-continuation.test.ts`, `real-redis-queue-throughput.test.ts`.

### 3.4 RabbitMQ publishing without a wait per message (V14-60)

- **Decision:** Two causes, two changes.
  - Both plugins open amqplib with `noDelay: true`; the queue keeps its `timeout`. The README says
    to set it on an injected connection.
  - A publish declares its exchange once per channel instead of once per message. A failed
    declaration is not remembered, and a reopened channel starts with none. If an exchange is
    deleted while the application runs, RabbitMQ closes the channel: the publishes on it fail, and
    the next one declares the exchange again. Today the first of them recreates it. An injected
    connection without confirm channels gets no error for the lost publishes; the README says both.
- **Why:** Nagle's algorithm makes each round trip long, and one declaration per message turns the
  round trip into a rate cap. `noDelay` alone hides the second cause on a local broker only.
- **Test home:** `rabbitmq-broker.test.ts` (declarations counted, connect options),
  `rabbitmq-reconnect.test.ts` in the queue, `real-rabbitmq-publish-latency.test.ts` through a relay
  that adds 5 ms.

### 3.5 Each SSE stream has its own hub link (V14-111, V14-112)

- **Decision:** When `hasConnectionLinks(backplane)`, `SsePlugin` makes no shared subscription, and
  `SseService.open` opens a link for the stream, from the stream's request.
  - The link sends a frame to its own stream when that stream is a member of the channel, and drops
    this isolate's own frames by `origin`, because a publish still reaches the isolate's streams
    directly. `ChannelRegistry` gains the membership check rooms already have.
  - A link that cannot open or is lost reopens for as long as the stream is open, as WebSocket
    rooms' links do; only a backplane that throws instead of giving a link closes the stream. Frames
    published while a stream's link is not joined to the hub are missed; the README says so.
  - Closing a stream closes its link. A stream may be closed from another request (a backlog, or
    `close()`), which cannot close the socket, so `ConnectionLink.close()` also signals the request
    that opened the socket, and that request closes it. The signal is given before the stream's own
    controller is closed, while the opener's request is alive. Every open is handed to `waitUntil`
    when it starts, in the opener's request, since a close from another request cannot extend it.
  - A channel publish calls `publishViaHub`. A hub message `encodeSseMessage` refuses is logged at
    most once a minute per service, with a count.
  - `DurableObjectBackplane.publish` posts and never opens a socket; after `close()` it sends
    nothing until `connect()` is called again. Only `connect()` opens one: it is handed to
    `waitUntil`, and given `timers` it is bounded at 10 s, after which the next call opens again. An
    application that subscribes itself calls `connect()`; the upgrade guide says so.
  - Other backplanes keep the shared subscription.
- **Why:** workerd ties a socket to the request that opened it. Measured on workerd at the
  scaffold's date: a stream's own link got 10 of 10 hub frames, 10 of 10 again after its socket was
  dropped, and a publish from another request of the same isolate reached every stream directly. The
  signal between requests needs a compatibility date of 2024-10-14 or later, which the 2025-08-08
  the plugin already requires covers.
- **Test home:** `sse-link-delivery.test.ts`, `durable-object-backplane.test.ts`,
  `connection-link.test.ts`, `workerd-realtime-sse.test.ts`.

### 3.6 A time bound on Slack, Twilio and FCM (V14-162)

- **Decision:** Each provider takes `requestTimeoutMs`, default 15000, `0` for none, over the whole
  send.
  - An expired bound is `BackendOutcomeUnknownError` (504), a refused connection
    `BackendUnavailableError` (503). Deno reports a refused connection only in its text
    (`client error (Connect)`), which the helper reads.
  - Runtimes put the full URL in that text, and a Slack webhook URL is a secret. The caught error is
    classified first, then replaced by one that says "request failed" and keeps only its name and
    the code found in its cause chain, before it becomes a `cause`. Bun also puts the URL in a
    `path` property.
  - FCM's token refresh is shared by senders, so it has its own bound, which also ends the shared
    attempt; each sender waits for it only within its own remaining time. A bound that ends before
    the message was posted is 503.
  - `INotificationHttp.post` takes an optional fourth argument, `{ signal }`. An implementation that
    ignores it is bounded all the same.
  - `sendSettled` reports these errors per channel. `send` still throws an `AggregateError`; §3.20
    gives it a status.
- **Why:** It is the mail providers' option, default and error pair.
- **Test home:** `notification-send-bound.test.ts`, one table over the three providers;
  `service-account-token-source.test.ts`.

### 3.7 What `maxWaitMs` means per broker (V14-40)

- **Decision:** Redis Streams and Kafka keep delivering what one read returned. The JSDoc, the
  brokers page and `PUBLIC_API.md` say so, with a table in three kinds: gathers up to `maxWaitMs`;
  delivers one read; and Service Bus, which waits `maxWaitMs` for the first message and at most one
  second more for others. It covers `messaging-plugin`; the Workers broker's own rule is already
  documented.
- **Why:** Under load a read already returns full batches; without it, waiting only adds delay.
- **Test home:** `test/integration/batch-gathering-conformance.test.ts` holds that table as data,
  and runs each broker for real.

### 3.8 Kafka keeps the order of one ordering key (V14-94)

- **Decision:** `KafkaBroker` has one send in flight per topic and `orderingKey`. Messages published
  meanwhile with that key go in the next send, in call order, up to 500 messages or 512 KiB; one
  larger message goes alone. A publish without a key is sent as today.
  - **Refusal.** One key is one partition, so a refusal is for the whole group. After
    `MESSAGE_TOO_LARGE`, `RECORD_LIST_TOO_LARGE`, `INVALID_RECORD` or `INVALID_TIMESTAMP` the group
    is sent again one message at a time, so only the bad one fails. Any other failure is every
    caller's, unchanged. kafkajs itself refuses a value of `undefined` for the whole send, so a
    message with no serialized form is refused with a `TypeError` before it joins a group.
  - **Time.** `publishTimeoutMs` runs from the call. A message whose time ends while it waits is
    taken out and fails with `BackendUnavailableError` (503, not sent); one already in a send fails
    with today's `PublishTimeoutError`. The next send waits until kafkajs has given up on the one
    before, so a partition without a leader holds back its own keys only.
  - **Shutdown.** `disconnect` first releases consumers and the reply inbox, so a handler can still
    publish while it finishes. Then it refuses new publishes, lets waiting ones go and closes the
    producer, all within today's `PRODUCER_RELEASE_TIMEOUT_MS`; waiting ones get half of it, and the
    rest fail as not sent.
  - **Tracing.** The first waiting caller of a group performs its send, so with kafkajs
    instrumentation a shared send belongs to that caller's trace; the README says so.
  - **Backplane.** It publishes with the instance id the plugin generated as the ordering key, never
    the configured `origin`, which may be text a key refuses. Pub/Sub then limits one instance to 1
    MB a second, and orders its frames when `enableMessageOrdering` is on; the README says both. The
    limit is per key, so it applies without that setting too. `MessagingBackplane` takes the key as
    a last, optional constructor parameter; without it a frame has no key, as today.
- **Why:** kafkajs reorders concurrent sends, which breaks the order `orderingKey` promises. Neither
  one request in flight nor its idempotent producer changed that.
- **Limit:** kafkajs retries a send whose answer was lost, so a duplicate is still possible, and a
  repeated group repeats its messages in order.
- **Test home:** `kafka-ordered-send.test.ts`, `messaging-backplane.test.ts`,
  `real-kafka-backplane-order.test.ts`.

### 3.9 A drained SQS job does not spend an attempt (V14-154)

- **Decision:** `runJob` already passes the unspent count when a drain ends an attempt
  (`job-processor.ts:268`). When that count is not above the delivery's own, the SQS adapter fences
  the claim, sends the unchanged body to the source queue with a `setu-spent-attempts` message
  attribute holding `attempts - 1`, then deletes the original even if the claim has just lapsed,
  since the copy exists.
  - `reserve` asks for that attribute and adds it to SQS's receive count; a value that is not a
    whole number from 0 to 1000 is ignored. It is a new name because dead-letter forwards already
    write `setu-attempts`; a forward does not copy the new one, so a job moved back from a
    dead-letter queue has its full budget.
  - If the send fails or times out, the original is released as today and one `warn` says an attempt
    was spent. `disconnect` waits for these settlements, the send and the delete, each bounded by
    `requestTimeoutMs`, or 10 s when that is 0. During an SQS outage a late one can pass the
    shutdown budget.
  - `SqsReceivedMessage` gains `messageAttributes?: Readonly<Record<string, string>>`. The SDK
    transport always sets it, to `{}` when there are none; absent means the transport does not
    report attributes, and such a delivery is released as today, with the same `warn`. The receipt
    entry keeps which of the two it was.
  - The drain aborts running jobs 1 s before its bound ends, or halfway when `drainTimeoutMs` is
    under 2 s, and waits for them until the bound. A processor that needs a moment to stop then
    still gives its attempt back, and the published shutdown budget stays true. A `drainTimeoutMs`
    of 0 aborts at once and does not wait, as today. This applies to every adapter, and a job that
    starts after the abort starts with its signal aborted.
- **Limit:** A processor that ignores its signal, or stops after the queue disconnects, keeps its
  message until the visibility timeout, and that delivery still counts. A message SQS itself
  dead-letters keeps the attribute.
- **Why:** SQS counts receives, and its API has no call that takes one back.
- **Test home:** `sqs-shutdown-requeue.test.ts`, `real-sqs-shutdown.test.ts`.

### 3.10 FIFO queues and topics are refused (V14-159)

- **Decision:** A `.fifo` queue URL in `queues` or `deadLetterQueues`, or a `.fifo` topic ARN,
  throws at construction, in the message naming standard queues as the supported kind. The messages
  show a URL's path only, since a URL can hold credentials.
- **Why:** FIFO refuses per-message delays, which retries and `delayMs` need.
- **Test home:** `sqs-queue.test.ts`, `sns-publisher.test.ts`.

### 3.11 A GCS stream cut mid-body ends (V14-163)

- **Decision:** On `gcs`, each wait for the next chunk is bounded by `requestTimeoutMs`; the stream
  then errors with `BackendUnavailableError`. Time the consumer takes does not count. A chunked body
  cut short errors at once with `ERR_STREAM_PREMATURE_CLOSE`, which the provider classifies as the
  same lost connection, in `get` and in the stream. An injected client that only emits events keeps
  today's behaviour. The other providers' SDKs report a cut body themselves; a source that stalls
  without closing is unbounded there, and the README says so.
- **Why:** With a `Content-Length` the SDK reports nothing, so only a bound can end the read.
- **Test home:** `gcs-late-answer-real.test.ts`.

### 3.12 Statuses of a mail outage (V14-156)

- **Decision:** One table, in this order:

  | Provider | Failure                                                                                      | Answer     |
  | -------- | -------------------------------------------------------------------------------------------- | ---------- |
  | SMTP     | Failed before the first command: refused, unknown host (`EDNS`), connect or greeting timeout | 503        |
  | SMTP     | A `4yz` reply, the greeting included                                                         | 503        |
  | SMTP     | Any other lost connection or stall, since nodemailer does not say whether DATA ended         | 504        |
  | SendGrid | 429, 503                                                                                     | 503        |
  | SendGrid | 500, 502, 504                                                                                | 504        |
  | SES      | 429, 503, `TooManyRequestsException`, `ThrottlingException`, `LimitExceededException`        | 503        |
  | SES      | 500, 502, 504, or any of the row above after the SDK retried                                 | 504        |
  | All      | Any other refusal                                                                            | masked 500 |

- **Why:** A caller can retry a 503 safely and must take care with a 504. The SES client retries on
  its own, so a last refusal may follow an attempt that delivered; that rule exists today. Its
  status is read from `$metadata.httpStatusCode`, since a 429 may carry no known name. Measured: the
  SDK also retries `LimitExceededException`, so through the real SDK it answers 504. `EDNS` is added
  to the status mapping only; which failures move to the next address stays as it is. A connection
  lost during the TLS handshake is a lost connection (nodemailer keeps `ECONNRESET` in
  `originalCode`); an untrusted certificate, a plain port and an invalid port are refusals. Deno's
  `fetch` gives its error no code, so `toBackendFault` in `common` reads the texts measured there.
- **Test home:** `mail-fault-status.test.ts` holds the table; SES runs the real SDK against a local
  server, with an untyped 429 among its answers.

### 3.13 `subject` on SMS (V14-166)

- **Decision:** The `sms` channel keeps sending the body alone. The JSDoc of `subject` and the
  README say what each channel does with it.
- **Why:** SMS has no subject, and adding text can add a paid segment.
- **Test home:** `channel-subject.test.ts` holds the per-channel table as data.

### 3.14 A consume-only Service Bus service recovers (V13-267)

- **Decision:** While the last evidence is an outage and the management probe settles without
  `true`, or there is none, the broker starts a second cached probe with its own 2 s bound: it peeks
  one message on the subscription that recorded the outage, or on any open one if that is gone. A
  successful peek, empty or not, clears the outage under the rule that already keeps an older answer
  from erasing a newer failure. The read that starts it still answers `false`.
  - `IServiceBusSubscription` and `IServiceBusBatchReceiver`, which the broker holds, gain an
    optional `peek(options?: { abortSignal?: AbortSignal }): Promise<void>`. The SDK adapter sets it
    when its receiver has `peekMessages`, an optional member added to `IServiceBusReceiver`. Without
    it, and with a reply inbox alone, health behaves as today. `disconnect` drops the probe.
  - `reachability()` returns early today when there is no management probe; the peek starts there
    too.
  - The adapter discards the peeked message, so its body never reaches the broker.
- **Why:** #648 made an outage visible to a consumer; nothing but a delivery then clears it where
  the management endpoint cannot answer. The SDK documents a peek as not modifying messages.
  Measured on the emulator: a peek on a subscribed receiver succeeds again 24 s after the restart
  began, and both a broker and a plain SDK subscription receive again on their own.
- **Test home:** `service-bus-consume-only-health.test.ts`, `service-bus-outage-real.test.ts`.

### 3.15 Two older `subscribeBatch` problems on Service Bus

- **Decision:** Both join this milestone (maintainer, 2026-12-25). `subscribe` and `subscribeBatch`
  refuse a call while the broker is disconnecting, as Redis Streams does: today both can return a
  subscription nothing will close. A fan-out subscription `subscribeBatch` created is deleted when
  the call ends early.
- **Why:** One change in a file this milestone already edits.
- **Test home:** `service-bus-subscribe-while-disconnecting.test.ts`.

### 3.16 A typed `SubscriptionDefinition` (V13-270's piece)

- **Decision:** `SubscriptionDefinition<T = unknown>`, with `handler(message: T, metadata)` declared
  as a method. `MessagingPlugin({ subscriptions })` calls it on its definition, so a handler there
  may use `this`. `SubscriptionEntry` stays as it is.
- **Why:** With a function-typed property, a typed definition does not fit the `subscriptions` list.
  This is `QueueProcessorDefinition`'s shape.
- **Test home:** `subscription-definition.types.test.ts`, `messaging-plugin.test.ts`.

### 3.17 A sender on notifications (V14-12's piece)

- **Decision:** `NotificationMessage.from?: { readonly email?: string }`, mirroring `to.email`. The
  email channel passes it on when set; otherwise `MailPlugin`'s `defaults.from` applies. The channel
  refuses anything but one address before it reaches the mailer, which checks only that it is a
  string (§3.36).
- **Why:** The message reaches several channels, so a sender has to say which one it is for.
- **Test home:** `email-channel.test.ts`.

### 3.18 Mail event bounds (V14-14's piece)

- **Decision:** `MailPlugin({ events: { maxPending, listenerTimeoutMs, drainTimeoutMs } })`, with
  M152a's names, defaults (10,000, 5000, 5000) and rules. Each listener function has its own bounded
  queue and one call in flight; the same function subscribed twice shares both. A listener past its
  limit is reported and only its own queue waits: nothing is skipped, which changes today's rule. An
  event is dropped only when that listener's queue is full. Drop and slow-listener warnings each
  repeat at most once a minute while the condition lasts, with the count. An event emitted before a
  listener unsubscribed is still delivered to it. Each emission hands one promise to `waitUntil`,
  and where the runtime has `waitUntil` an event is given up 25 s after its dispatch, as in M152a's
  plugin: its request has ended by then. The drain runs at `onStopping` and again at `onShutdown`,
  each within `drainTimeoutMs`, and events left after the second are reported in one warning with
  their count. An out-of-range option throws `RangeError` at construction.
- **Why:** The same option means the same thing in both plugins.
- **Test home:** `mail-events.test.ts`.

### 3.19 Fixes with one way to do them

- **Decision:** Each of these restores documented behaviour:
  - V14-160: when the bound expires, the GCS provider destroys the SDK's stream at once if the
    answer is attached (`pipe` seen, or a chunk received), and otherwise, for the client the
    provider built, keeps an error listener on it and destroys it at `pipe`. An injected client's
    source is destroyed at once, as today. Destroying it at `response` still crashes. `get` and
    `getStream` share this; `destroyOnAbort` stays as it is for S3 and Azure. A request `timeout`
    through the per-file interceptor ends the unanswered request itself; it is set above the
    provider's bound, so the bound always answers first.
  - V14-161, V14-165: the fault table also reads a numeric `status`, and the message of an
    unclassified failure ends with the status and a string `code`, placed so the length cut keeps
    them. It is built from those two values, not from `describeError`, which prints SDK text.
  - V14-164: an `AbortError` from Azure's download that the provider's own signal did not cause is a
    lost connection, in `get` and in a stream already handed over.
  - V14-155: SQS receipts are keyed by job id and claim token, so two messages that carry one job id
    settle apart. A redelivery of the same message (same `messageId`, or same job id where a
    transport gives none) still replaces the older claim.
  - V14-157: a policy read that failed for a transient reason (a connection fault, a timeout, a
    throttle or an answered 5xx) is repeated beside the next `reserve`, without delaying it, after
    1, 2, 5, 10, then every 30 seconds, and the attempt limit applies once it is read. The read's
    own timeout counts as transient. A refused read keeps today's fallback. The first failure warns
    once, as today.
  - V14-41: the Redis scripts score a job one 1/4096 ms step after the highest score in its
    millisecond, so jobs added in the same millisecond keep their order. `reserve` reads below
    `nowMs + 1`. Past 4096 jobs in one millisecond, or after September 2039 when a double no longer
    holds the step, ties fall back to the id. This needs a client with `eval`.
  - V14-56: `MemoryQueue` keeps one heap per priority, ordered by time and insertion, and one
    pruning queue per finished state, so a job costs a logarithm of the backlog.
  - V14-72: RabbitMQ implements `prepareConsumer`: it declares a name's queues one at a time on a
    channel of their own. A refusal that carries a queue method's reply code (406, 403) is
    `RabbitMqQueueRefusedError`, which stops the start for a declared processor and is reported once
    for one registered later; the message names the queue, and `x-max-priority` for a 406 on
    `.ready`. Any other failure is a `BackendUnavailableError`, which `QueueService` treats as
    transient, on the existing backoff. During the start any failure stops it, as on SQS today.
    Every declaration goes this way, and a declared queue is remembered as today. `add` declares the
    same way, so a refusal neither closes the publishing channel nor reads as an outage, and it is
    checked again on the next `add`.
  - V14-85: the SMTP health probe uses `send`'s address failover. A silent address takes up to
    `connectionTimeoutMs`; the README says so.
  - V14-158, V14-170: documentation (C5, C1).
- **Why:** Each has a documented or sibling behaviour to match.
- **Test home:** §6 names one per item.

### 3.20 The status of a failed `notifier.send` (added scope, maintainer 2026-12-25)

- **Decision:** The `AggregateError` and its members stay. It gains a status hint: `503` when every
  requested channel failed with `BackendUnavailableError`; `504` when every failure is an outage and
  a channel succeeded or failed with `BackendOutcomeUnknownError`; none otherwise, which is today's
  masked `500`. Both details are fixed text about the notification, naming no channel, and neither
  says a retry is safe, because the handler may have done other work. `sendSettled` is unchanged.
- **Why:** An outage read as the application's own fault, and mail and storage already answer one
  with these statuses.
- **Test home:** `notification-send-status.test.ts`.

### 3.21 Two RabbitMQ messages with one job id (added scope, maintainer 2026-12-25)

- **Decision:** `RabbitMqQueue` keeps a held message by its claim token, not its job id alone, as
  `SqsQueue` does since V14-155. A settlement still names the job id, and one whose id does not
  match its claim is a `StaleClaimError`. `requeue` and `deadLetter` forget only their own delivery
  after they wait.
- **Why:** Keyed by id, the second message replaced the first, whose settlement was then refused, so
  a job that had run was delivered again.
- **Test home:** `rabbitmq-duplicate-job-id.test.ts`.

### 3.22 A broker's logger that throws (added scope, maintainer 2026-12-25)

- **Decision:** Each broker wraps its logger once, where it takes it, in `guardLogger`
  (`broker-logger.ts`, not exported): every method is called on the logger itself, and what it
  throws or rejects with is ignored. `warn` falls back to `error`, and `info` is dropped when
  absent, as before. The SDK adapters of Service Bus and Pub/Sub do the same, and the plugin's own
  log calls, the outbox, the inbox and the events bridge go through `writeLogLine`. The `try` blocks
  this replaces are gone.
- **Why:** A lost log line must not change a delivery, a publish, a recovery or a shutdown. On Redis
  Streams it skipped the dead letter and rejected unhandled, which ends a Node process.
  `LoggerPlugin` already contains a throw from a custom logger; one registered or passed in by hand
  had no guard. A custom logger that rejects is still not contained inside `LoggerPlugin`, which is
  outside this milestone.
- **Test home:** `broker-logger.test.ts`, `throwing-logger.test.ts`.

### 3.23 SQS shutdown and an unreadable message (added scope, maintainer 2026-12-25)

- **Decision:** With `requestTimeoutMs: 0`, each call that retires an unreadable message is bounded
  by 10 seconds, the limit §3.9 gives a returned job. A set `requestTimeoutMs` keeps its own. When a
  call reaches its bound the message is left in the queue and delivered again after its visibility
  timeout, unless SQS applied the unanswered delete.
- **Why:** `disconnect()` waits for these calls, so one that never answered held it forever.
- **Test home:** `sqs-unreadable-shutdown.test.ts`.

### 3.24 A RabbitMQ queue close that is never answered (added scope, maintainer 2026-12-25)

- **Decision:** Every close `RabbitMqQueue` waits for in `disconnect()` and in a reconnect goes
  through one private helper: at most 5 seconds each (`CLOSE_TIMEOUT_MS`), on the runtime's timers,
  and never a rejection. So `disconnect()` spends at most 10 seconds on its two closes.
- **What a dropped connection may still emit:** before the first close, the channel and an owned
  connection each get an `'error'` listener that ignores the event, as does a connection that opened
  after its own bound. The adapter's listeners are gone by then, and amqplib emits a lost socket's
  error on the connection, not on the channel being closed.
- **An owned connection whose close reaches the bound** has its socket destroyed with an error, when
  the driver exposes one. Measured on a paused broker: left alone, amqplib keeps the socket until
  its heartbeat gives up (180 seconds measured at RabbitMQ's default of 60), holds the process open,
  and then throws the unlistened error.
- **Overlapping `disconnect()` calls** share one close, so the slower one cannot clear a connection
  that a later `connect()` opened.
- **A `connect()` whose channel cannot be opened** disconnects before it rejects. Its supervisor
  would otherwise keep retrying and replace the connection of a later `connect()`.
- **A `connect()` or a reconnect that a `disconnect()` overtook** closes what it opened and changes
  nothing else; such a `connect()` rejects. Each compares a count of disconnects after every wait.
  Bounded, it can now resume after a later `connect()`, whose connection it would replace.
- **Overlapping `connect()` calls** share one attempt, and one made during a `disconnect()` waits
  for it.
- **Not covered:** a poll that RabbitMQ never answers on a caller's own connection. The service
  waits for it, and the adapter may not end that connection.
- **Unchanged:** the health probe's channel close keeps the bound `QueueService` puts around the
  whole probe, and the declaration channel's close is not awaited.
- **Why:** amqplib settles a close only on RabbitMQ's answer. A connection lost at that moment left
  shutdown and the reconnect waiting forever.
- **Test home:** `rabbitmq-close-bound.test.ts`.

### 3.25 A Workers delay that is not a number (added scope, maintainer 2026-12-25)

- **Decision:** `WorkersQueue.add` refuses a `delayMs` that is not finite with a `RangeError`, as
  `QueueService` does, before an id is made or anything is sent. A negative delay still means now.
  `retryDelaySeconds` is already checked at construction, and a function's result when it is used;
  `WorkersBroker` refuses its own delays through the shared publish-option check.
- **Why:** `NaN` passed the cap comparison and reached the platform as `delaySeconds: NaN`.
- **Test home:** `workers-queue.test.ts`.

### 3.26 A password in an SQS queue URL (added scope, maintainer 2026-12-25)

- **Decision:** `adaptSqsModule` removes the user name and password from each queue URL it hands the
  AWS SDK, on every command and on the health probe, so a source, an explicit dead-letter target and
  one read from a `RedrivePolicy` are all covered. Everything between the scheme and the last `@`
  goes, since a password with an unescaped `/`, `?` or `#` makes the text unparsable (the SDK then
  prints the parse error, which quotes it) or puts its rest in the path; a queue URL has no `@` of
  its own. A URL without one is passed exactly as configured. The path a layout error shows is cut
  the same way. SNS takes a topic ARN, which has neither. An injected transport still receives the
  URL as configured.
- **Why:** When the URL's host is not the region's own, the SDK prints the whole URL. It connects to
  the URL's origin, which has no user name or password, so nothing else changes.
- **Test home:** `sqs-url-userinfo.test.ts`, on the real SDK against a local HTTP server.

### 3.27 A logger that rejects (added scope, maintainer 2026-12-25)

- **Decision:** `LoggerPlugin`'s `CustomLogger` and `createConnectionErrorReporter` in `common`
  handle a promise their logger returns, as well as a throw. In `CustomLogger` a rejection counts as
  the sink's failure, so it is reported on stderr once per root logger, shared with throws. A
  promise from `child()` is handled the same way.
- **Why:** Both say they never throw, but an `async` method's rejection was left unhandled, which
  ends a Node process.
- **Test home:** `log-call-containment.test.ts`, `connection-errors.test.ts`.

### 3.28 A broken logger registered by hand (added scope, maintainer 2026-12-25)

- **Decision:** The kernel owns one guard (`packages/kernel/src/context/guarded-logger.ts`, not
  exported): the lazy `ctx.logger` and the 9 places where the kernel reads the logger for its own
  lines (8 in `application.ts`, 1 in `context/deferred.ts`) go through it. `SecretsPlugin` logs
  through `ctx.logger` instead of its own registry read.
- **The wrapper:** Its six log methods look the method up on the logger at each call, pass the
  arguments exactly as received, call it at once, ignore a throw and handle a returned promise's
  rejection. A `child()` that throws, returns a promise or returns something that is not a logger
  object answers the parent's wrapper. `level` reads the logger's own on each access, and `info`
  when that throws. A registered value that is neither an object nor a function is handed out as it
  is. One wrapper is kept per logger in a module-level `WeakMap` (the wrapper holds no application
  state, and `deferred.ts` has only the registry), so a logger registered later or replaced gets its
  own, reading `ctx.logger` twice gives the same object, and a wrapper is never wrapped again. The
  registry still returns the original, which is where members beyond `ILogger` are read.
- **Existing `try` blocks:** the kernel's stay. They also cover a registry factory that throws, the
  text of a hostile error value and the runtime's own report.
- **Cost:** one map lookup per read, and one extra call per line. A line whose logger returns
  nothing creates no promise. No read is added to the request path: the kernel reads its logger
  there only when it has something to report.
- **Not covered:** a logger whose registry factory throws; a rejecting logger on the one line
  `common`'s `respondWithError` writes; and any other plugin that reads the logger from the registry
  itself. These are listed in the milestone's report, not changed.
- **Why:** One throwing logger registered by hand stopped `start()` in several plugins, in the
  kernel's own warning about a response schema nothing enforces, and in `SecretsPlugin`. One that
  rejects ended the process at the kernel's "Server listening" line.
- **Test home:** `guarded-logger.test.ts` (unit), `broken-logger-startup.test.ts` (integration),
  `secrets-integration.test.ts`.

### 3.29 A Redis Streams close that fails (added scope, maintainer 2026-12-25)

- **Decision:** `RedisStreamsBroker.disconnect()` runs every step whatever an earlier one did: the
  reply inbox, every subscription, then `QUIT` with its forced close. It always ends with no client,
  no subscriptions and `isReady()` false, and then throws the first failure. A later `connect()`
  connects again: a built client is new, an injected one is the caller's to have ready.
- **Why:** The lines after a failed `QUIT` were skipped, so the broker stayed ready, `connect()`
  returned at once, and every subscribe was refused.
- **Not covered:** `RedisQueue`, and the Pub/Sub, Service Bus and NATS brokers, also stay ready when
  their own close throws; `RabbitMqBroker` waits for its closes without a bound. Reported, not
  changed.
- **Test home:** `redis-streams-broker.test.ts`.

### 3.30 Reading `MemoryQueue`'s dead letters (added scope, maintainer 2026-12-25)

- **Decision:** `getDeadLetters` answers an empty list for a name it does not know and stores
  nothing. `depths` and `getJobRecord` already store nothing.
- **Why:** Each unknown name left an empty list behind for the life of the queue.
- **Test home:** `memory-queue.test.ts`.

### 3.31 Two rules stated, not enforced (added scope, maintainer 2026-12-25)

- **Decision:** Documentation only. `MemoryQueue` used directly needs unique job ids: of two running
  jobs with one id, only one can be settled, and `QueuePlugin` gives every job a new UUID. A
  broker's `connect()` must wait for a running `disconnect()`: the brokers with a connection return
  from `connect()` while still ready, and the running disconnect then closes them. The second rule
  goes on `IMessageBroker.disconnect`, which every broker implements, and in the messaging guide.
- **Why:** Neither can happen through a plugin, and each has a one-line way out.
- **Test home:** none; no behaviour changes.

### 3.32 Two tests that could not fail (added scope, maintainer 2026-12-25)

- **Decision:** The rejecting functions in `batch-accumulator.test.ts` and
  `provider-fault-boundaries.test.ts` become plain functions with a counter, and each test asserts
  that no rejection was left unhandled. Each is shown to fail with its guard removed.
- **Why:** `vi.fn()` subscribes to the promise it returns, which marks a rejection handled.
- **Test home:** the two files.

### 3.33 `CachePlugin`'s registration log line (added scope, maintainer 2026-12-25)

- **Decision:** `CachePlugin` logs through `ctx.logger` and drops its own registry read, like
  `SecretsPlugin` in §3.28.
- **Why:** Of 19 plugins driven with a throwing and a rejecting logger, it was the only one a
  throwing logger still stopped, and the only one that left a rejection unhandled while starting.
- **Test home:** `cache-plugin/test/integration/logger-binding-regression.test.ts`.

### 3.34 Audit records and a logger that fails (added scope, maintainer 2026-12-25)

- **Decision:** `storage: 'log'` writes to the registered logger itself, not to the guard of §3.28,
  and waits for what the log method returns. `audit.log()` rejects when the logger throws, as before
  the guard, and now also when it rejects. `options.logger` takes the same path.
- **Automatic records:** a recorded sign-in already catches a storage failure and logs one fixed
  warning, so the sign-in is unchanged. Recorded data changes need a storage that can join the
  transaction, so `log` is refused for them at start.
- **Not covered:** `LoggerPlugin`'s own loggers. `custom` hides a sink error, the runtime's console
  usually hides a write error, and `pino` usually writes after the call has returned, so
  `audit.log()` usually resolves. The README says so.
- **Why:** The log line is the record. Behind the guard it was lost while the call succeeded.
- **Test home:** `audit-plugin/test/integration/log-storage-failure.test.ts`.

### 3.35 `QueuePlugin`'s own log lines (security audit, maintainer 2026-12-25)

- **Decision:** the queue service and the SQS adapter log through `ctx.logger`. They took the
  registered logger, so an `async` one that rejected ended the process on one unreadable message.
- **Deferred:** the other packages that read the raw logger go on one `fix/` branch with a shared
  guard, after the four M152 merges and before 0.15.0. `audit-plugin`'s log storage keeps the raw
  logger (§3.34).
- **Test home:** `queue-plugin/test/integration/queue-plugin-broken-logger.test.ts`.

### 3.36 One sender in `from.email` (security audit, maintainer 2026-12-25)

- **Decision:** exactly one address, bare or in angle brackets after an optional name. A name with
  any of `()<>[]:;@\,"` must be quoted. Control characters, U+2028 and U+2029 are refused. The error
  does not repeat the value.
- **Address part:** at most 254 characters, no invisible character and no empty label (a leading,
  trailing or doubled dot). The character and dot rules also hold for the form mail libraries
  rewrite a domain to: NFKC, with U+3002 read as a dot. The length is checked first, because
  normalizing takes quadratic time.
- **Why:** Nodemailer sends `a@x.test, b@x.test` with two senders, and drops a NUL so that the text
  after it becomes the envelope sender.
- **Way out:** `mailer.send` takes `from` as given.
- **Test home:** `email-channel.test.ts`, one table of accepted and one of refused values.

### 3.37 A lost sign-in record is reported (security audit, maintainer 2026-12-25)

- **Decision:** with `storage: 'log'` the fixed warning also goes to `runtime.reportError`, because
  the logger that lost the record may lose the warning too. It carries the message alone.
- **Not covered:** a logger that never settles. Nothing rejects, so nothing is reported here; later
  sign-ins are skipped after 5 seconds, as documented.
- **Test home:** `audit-plugin/test/integration/log-storage-failure.test.ts`.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none; every new member of a published interface is optional. Refusing
two names on one URL and `.fifo`, `DurableObjectBackplane.publish` no longer opening a socket, and
mail event listeners that are no longer skipped are behaviour changes, ship in minor 0.15.0.

| Exported symbol                                                 | Kind             | Consumer / real code path that READS it            |
| --------------------------------------------------------------- | ---------------- | -------------------------------------------------- |
| `SubscriptionDefinition<T>`                                     | type parameter   | Application definitions; M152d's generator         |
| `NotificationMessage.from`                                      | optional member  | `EmailChannel.send`                                |
| `IRedisStreamsClient.duplicate`                                 | optional member  | The Redis Streams reader (§3.2)                    |
| `NodeRedisClientLike.duplicate`, the adapter's                  | optional members | `fromNodeRedis(...).duplicate()` → §3.2            |
| `INotificationHttp.post`'s fourth argument                      | optional param   | The default HTTP implementation                    |
| `IServiceBusSubscription.peek`, `IServiceBusBatchReceiver.peek` | optional members | The second health probe (§3.14)                    |
| `IServiceBusReceiver.peekMessages`                              | optional member  | The SDK adapter's `peek`                           |
| `MessagingBackplane`'s last constructor parameter               | optional param   | Its `publish`; passed by `createBackplane`         |
| The Redis Streams logger's `warn` and `info`                    | optional members | §3.2's reports                                     |
| `SqsReceivedMessage.messageAttributes`                          | optional member  | `SqsQueue.reserve` (§3.9)                          |
| `RabbitMqQueueRefusedError`                                     | class            | `QueueService` preparation; an application's `add` |
| `MailEventOptions`                                              | interface        | `MailEventSource`                                  |

### 4.1 Options — every option names its consumer

| Option                                  | Consumer                   | Behavior (per implementation)             |
| --------------------------------------- | -------------------------- | ----------------------------------------- |
| `requestTimeoutMs` (Slack, Twilio, FCM) | Each provider's send       | 0–2147483647, default 15000; 0 for none   |
| `events.maxPending` (`MailPlugin`)      | `MailEventSource` queue    | Integer ≥ 1, default 10,000, per listener |
| `events.listenerTimeoutMs`              | `MailEventSource` delivery | 1–2147483647, default 5000                |
| `events.drainTimeoutMs`                 | `MailEventSource` drain    | 1–2147483647, default 5000                |

## 5. Implementation files

| File                                                                                                                                                                                                         | Purpose                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| `messaging-plugin/src/brokers/redis-streams-reader.ts` (new), `redis-streams-broker.ts`                                                                                                                      | §3.2                                |
| `messaging-plugin/src/brokers/kafka-ordered-sender.ts` (new), `kafka-broker.ts`                                                                                                                              | §3.8                                |
| `messaging-plugin/src/brokers/rabbitmq-broker.ts`                                                                                                                                                            | §3.4                                |
| `messaging-plugin/src/brokers/service-bus-broker.ts`                                                                                                                                                         | §3.14, §3.15                        |
| `messaging-plugin/src/interfaces/index.ts`, `src/plugin/messaging-plugin.ts`                                                                                                                                 | §3.2, §3.16                         |
| `queue-plugin/src/services/queue-service.ts`                                                                                                                                                                 | §3.3, §3.9's drain, V14-72          |
| `queue-plugin/src/adapters/sqs-queue.ts`, `sqs-redrive.ts`; `sns/sns-publisher.ts`                                                                                                                           | §3.1, §3.9, §3.10, V14-155, V14-157 |
| `queue-plugin/src/adapters/redis-queue-scripts.ts`                                                                                                                                                           | V14-41                              |
| `queue-plugin/src/adapters/memory-job-store.ts` (new), `memory-queue.ts`                                                                                                                                     | V14-56                              |
| `queue-plugin/src/adapters/rabbitmq-queue.ts`, `src/errors.ts`, `src/index.ts`                                                                                                                               | §3.4, §3.21, V14-72                 |
| `sse-plugin/src/services/sse-service.ts`, `sse-links.ts` (new), `src/channels/channel-registry.ts`, `src/connection/sse-connection.ts`, `src/plugin/sse-plugin.ts`                                           | §3.5                                |
| `cloudflare-plugin/src/realtime/durable-object-backplane.ts`, `connection-link.ts`; the comment at `src/plugin/cloudflare-plugin.ts:296`                                                                     | §3.5                                |
| `cloudflare-plugin/package.json` (`@setu-ts/sse-plugin`, development only), `pnpm-lock.yaml`, `test/e2e/fixtures/workerd-realtime/`                                                                          | §3.5's test                         |
| `realtime-backplane-plugin/src/transports/messaging-backplane.ts`, `backplane-factory.ts`                                                                                                                    | §3.8                                |
| `storage-plugin/src/providers/fault.ts`, `gcs-provider.ts`, `azure-provider.ts`                                                                                                                              | §3.11, V14-160, 161, 164, 165       |
| `mail-plugin/src/providers/bounded-send.ts`, `smtp-provider.ts`, `sendgrid-provider.ts`, `ses-provider.ts`                                                                                                   | §3.12, V14-85                       |
| `mail-plugin/src/events/mail-event-source.ts`, `src/interfaces/index.ts`, `src/plugin/mail-plugin.ts`, `src/index.ts`                                                                                        | §3.18                               |
| `notification-plugin/src/providers/bounded-post.ts` (new), the three providers, `token-source.ts`, `src/http/default-http.ts`, `src/interfaces/index.ts`, `src/plugin/notification-plugin.ts`                | §3.6                                |
| `notification-plugin/src/channels/email-channel.ts`                                                                                                                                                          | §3.17                               |
| `notification-plugin/src/services/notification-service.ts`                                                                                                                                                   | §3.20                               |
| `messaging-plugin/src/brokers/broker-logger.ts` (new), every broker, `src/plugin/messaging-plugin.ts`, `src/outbox/outbox-service.ts`, `src/inbox/inbox-service.ts`, `src/bridge/events-messaging-bridge.ts` | §3.22                               |
| `queue-plugin/src/adapters/sqs-queue.ts`                                                                                                                                                                     | §3.23                               |
| `queue-plugin/src/adapters/rabbitmq-queue.ts`, `sqs-queue.ts`, `sqs-layout.ts`, `memory-queue.ts`                                                                                                            | §3.24, §3.26, §3.30, §3.31          |
| `cloudflare-plugin/src/queues/workers-queue.ts`                                                                                                                                                              | §3.25                               |
| `logger-plugin/src/loggers/custom-logger.ts`, `common/src/health/connection-errors.ts`                                                                                                                       | §3.27                               |
| `kernel/src/context/guarded-logger.ts` (new), `application.ts`, `context/deferred.ts`; `secrets-plugin/src/plugin/secrets-plugin.ts`; JSDoc of `IPluginContext.logger` in `common/src/plugin.ts`             | §3.28                               |
| `cache-plugin/src/plugin/cache-plugin.ts`; `audit-plugin/src/plugin/audit-plugin.ts`, `storage/log-audit.ts`                                                                                                 | §3.33, §3.34                        |
| `messaging-plugin/src/brokers/redis-streams-broker.ts`; JSDoc in `common/src/services/messaging.ts`                                                                                                          | §3.29, §3.31                        |
| `common/src/redis/node-redis-adapter.ts`, `services/notification.ts`; JSDoc in `services/messaging.ts`, `services/realtime-links.ts`                                                                         | §3.2, §3.17, C6, §3.5               |

### 5.1 Documentation deliverables

- `CHANGELOG.md`; `docs/upgrading.md`: one step each for §3.1, §3.5 (`connect()`), §3.10, §3.12
  §3.18 and §3.28, and its shared-connection sentence for Redis Streams.
- `PUBLIC_API.md`: the options and symbols of §4; the notification, mail, storage `getStream`,
  Workers realtime and connection-link sections; the drain figures; the SQS receipt rule.
- READMEs of `messaging-plugin`, `queue-plugin`, `sse-plugin`, `cloudflare-plugin`,
  `storage-plugin`, `mail-plugin`, `notification-plugin`, `realtime-backplane-plugin` and `common`:
  each limit named in §3, the Redis connection count (subscriptions, reply inbox, responders and
  backplane), that `fromNodeRedis` needs a `commandTimeoutMs` above `blockSizeMs`, and the SQS
  permissions (`sqs:SendMessage` on the consumer's own queue, and `kms:GenerateDataKey` when it is
  encrypted).
- `docs/messaging-brokers.md`, `docs/messaging-reliability.md`, `docs/messaging-emulators.md`; the
  agent cards of the mail, notification and queue packages.

The build also changed these files, each part of a row above:
`queue-plugin/src/adapters/redis-queue.ts` (V14-41), `sqs-faults.ts`, `sqs-layout.ts` (§3.9, §3.10)
and `src/processors/job-timeout.ts` (§3.9); `storage-plugin/src/providers/provider-stream.ts`
(V14-164); `mail-plugin/src/events/listener-queue.ts` (new, §3.18); in `notification-plugin/src`,
`http/bounded-http.ts` (new, in place of `providers/bounded-post.ts`) and `channels/sms-channel.ts`
(§3.13).

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

Each fix's test fails without it. A test named `real-*` or `*-real` runs against a real broker,
emulator or SDK; one that needs a server is guarded by that backend's own variable.

| Test file                                                                                                                                                                                                        | src covered                                                               | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messaging-plugin/test/unit/redis-streams-reader.test.ts`                                                                                                                                                        | `redis-streams-reader.ts`, `redis-streams-broker.ts`                      | A duplicate per subscription; blocking reads follow each other; no spin on a client that ignores `BLOCK`; a read that never settles is replaced, and reachability shows it; a forced close with a read pending; `blockSizeMs: 0`; a logger with `error` only; the fallback; one log per outage; reachability; close on unsubscribe, on disconnect and on a disconnect racing `subscribe` |
| `messaging-plugin/test/integration/real-redis-streams-throughput.test.ts`                                                                                                                                        | the broker                                                                | 1000 a second with four idle subscriptions is delivered, on ioredis and node-redis; p90 at 8 a second stays under 20 ms                                                                                                                                                                                                                                                                  |
| `messaging-plugin/test/unit/kafka-ordered-send.test.ts`                                                                                                                                                          | `kafka-ordered-sender.ts`, `kafka-broker.ts`                              | Call order per key; keys do not wait for each other; unkeyed sends unchanged; caps; one oversized message fails alone; an outage is not resent; expiry while waiting and while sent; whose async context sends; disconnect, with a handler that publishes during it                                                                                                                      |
| `realtime-backplane-plugin/test/unit/messaging-backplane.test.ts`                                                                                                                                                | both backplane files                                                      | The key is the generated id, also with an `origin` a key refuses                                                                                                                                                                                                                                                                                                                         |
| `realtime-backplane-plugin/test/integration/real-kafka-backplane-order.test.ts`                                                                                                                                  | both                                                                      | 2000 frames from one sender arrive in order on three partitions                                                                                                                                                                                                                                                                                                                          |
| `messaging-plugin/test/unit/rabbitmq-broker.test.ts`                                                                                                                                                             | `rabbitmq-broker.ts`                                                      | One declaration for 100 publishes; again on a new channel; not remembered when it failed; `noDelay`                                                                                                                                                                                                                                                                                      |
| `messaging-plugin/test/integration/real-rabbitmq-publish-latency.test.ts`                                                                                                                                        | `rabbitmq-broker.ts`                                                      | Through a 5 ms relay, at least 900 of 1000 a second are delivered (221 with `noDelay` alone, 151 today without a relay)                                                                                                                                                                                                                                                                  |
| `messaging-plugin/test/unit/service-bus-consume-only-health.test.ts`; `integration/service-bus-outage-real.test.ts`                                                                                              | `service-bus-broker.ts`                                                   | Recovery by peek after a hung and after an absent management probe; none while it answers; a newer failure wins; no `peekMessages`; bounded; dropped by disconnect                                                                                                                                                                                                                       |
| `messaging-plugin/test/unit/service-bus-subscribe-while-disconnecting.test.ts`                                                                                                                                   | `service-bus-broker.ts`                                                   | §3.15, for both calls                                                                                                                                                                                                                                                                                                                                                                    |
| `notification-plugin/test/unit/notification-send-status.test.ts`                                                                                                                                                 | `notification-service.ts`                                                 | §3.20: every mix of sent, unreachable, unknown and refused channels, and the exact details                                                                                                                                                                                                                                                                                               |
| `queue-plugin/test/unit/rabbitmq-duplicate-job-id.test.ts`                                                                                                                                                       | `rabbitmq-queue.ts`                                                       | §3.21: two deliveries under one id, for each settlement, also while a publish waits                                                                                                                                                                                                                                                                                                      |
| `messaging-plugin/test/unit/broker-logger.test.ts`, `throwing-logger.test.ts`, `events-messaging-bridge.test.ts`, `kafka-broker.test.ts` (existing); `integration/outbox-plugin.test.ts`, `inbox-plugin.test.ts` | the files of §3.22                                                        | §3.22: each call that had no guard, per broker                                                                                                                                                                                                                                                                                                                                           |
| `queue-plugin/test/unit/sqs-unreadable-shutdown.test.ts`                                                                                                                                                         | `sqs-queue.ts`                                                            | §3.23: every call that can stay unanswered, at 0 and at a set bound                                                                                                                                                                                                                                                                                                                      |
| `queue-plugin/test/unit/rabbitmq-close-bound.test.ts`                                                                                                                                                            | `rabbitmq-queue.ts`                                                       | §3.24: a channel close and a connection close that never answer, in `disconnect()`, in a reconnect and in a reconnect that a shutdown overtakes; an `'error'` after the bound                                                                                                                                                                                                            |
| `queue-plugin/test/integration/sqs-url-userinfo.test.ts`, `test/unit/memory-queue.test.ts`                                                                                                                       | `sqs-queue.ts`, `sqs-layout.ts`, `memory-queue.ts`                        | §3.26: every command on the real SDK, what it prints and where it connects; §3.30: unknown names store nothing                                                                                                                                                                                                                                                                           |
| `cloudflare-plugin/test/unit/queues/workers-queue.test.ts`                                                                                                                                                       | `workers-queue.ts`                                                        | §3.25: `NaN` and both infinities, with nothing sent and no id used                                                                                                                                                                                                                                                                                                                       |
| `logger-plugin/test/integration/log-call-containment.test.ts`, `common/test/unit/connection-errors.test.ts`                                                                                                      | `custom-logger.ts`, `connection-errors.ts`                                | §3.27: a rejecting method at each level, `child()`, and one stderr line                                                                                                                                                                                                                                                                                                                  |
| `kernel/test/unit/guarded-logger.test.ts`, `test/integration/broken-logger-startup.test.ts`, `secrets-plugin/test/integration/secrets-integration.test.ts`                                                       | `guarded-logger.ts`, `application.ts`, `deferred.ts`, `secrets-plugin.ts` | §3.28: throwing and rejecting methods, `child()`, `level`, one wrapper per logger, a logger registered later or replaced; a real process that listens with a rejecting logger; a documentation-only response schema and `SecretsPlugin` with a throwing one                                                                                                                              |
| `cache-plugin/test/integration/logger-binding-regression.test.ts`, `audit-plugin/test/integration/log-storage-failure.test.ts`                                                                                   | `cache-plugin.ts`, `audit-plugin.ts`, `log-audit.ts`                      | §3.33: a throwing and a rejecting logger at start; §3.34: both, through the registry and through `options.logger`, and a recorded sign-in                                                                                                                                                                                                                                                |
| `messaging-plugin/test/unit/redis-streams-broker.test.ts`, `batch-accumulator.test.ts`, `storage-plugin/test/unit/provider-fault-boundaries.test.ts`                                                             | `redis-streams-broker.ts`                                                 | §3.29: a failed `QUIT`, then `connect()` and a subscribe; §3.32                                                                                                                                                                                                                                                                                                                          |
| `messaging-plugin/test/integration/batch-gathering-conformance.test.ts`                                                                                                                                          | the brokers                                                               | The table of §3.7                                                                                                                                                                                                                                                                                                                                                                        |
| `messaging-plugin/test/unit/subscription-definition.types.test.ts`, `messaging-plugin.test.ts`                                                                                                                   | `interfaces/index.ts`, `plugin/messaging-plugin.ts`                       | `SubscriptionDefinition<Order>` and a factory of one fit `subscriptions`; a wrong second argument does not; a handler reads `this`                                                                                                                                                                                                                                                       |
| `queue-plugin/test/unit/queue-service-continuation.test.ts`                                                                                                                                                      | `queue-service.ts`                                                        | Aborted jobs settle inside the drain's bound; continues after one job; fills free slots; waits after none; limiter, refused names, drain (no timer left) and a timer elsewhere still firing                                                                                                                                                                                              |
| `queue-plugin/test/integration/real-redis-queue-throughput.test.ts`; `unit/redis-queue.test.ts`                                                                                                                  | the service, `redis-queue-scripts.ts`                                     | A backlog drains at job speed; same-millisecond jobs run in order, after some were taken too                                                                                                                                                                                                                                                                                             |
| `queue-plugin/test/unit/sqs-queue.test.ts`, `sqs-shutdown-requeue.test.ts`                                                                                                                                       | `sqs-queue.ts`                                                            | One URL for two names refused; `.fifo` refused in both options; two deliveries of one id; the resend, its fallback, its timeout and a claim that lapses during it; a redriven job's full budget; a first delivery with `{}` and with no attributes member; a processor that stops 50 ms after its signal                                                                                 |
| `queue-plugin/test/unit/sqs-consumer-preparation.test.ts`                                                                                                                                                        | `sqs-redrive.ts`                                                          | A table of transient and refused reads; the retry; the limit applies afterwards                                                                                                                                                                                                                                                                                                          |
| `queue-plugin/test/integration/real-sqs-queue-names.test.ts`, `real-sqs-shutdown.test.ts`                                                                                                                        | the SQS arm                                                               | Two names on two queues lose nothing; a one-attempt job survives a timed-out drain                                                                                                                                                                                                                                                                                                       |
| `queue-plugin/test/unit/memory-job-store.test.ts`, `memory-queue.test.ts`                                                                                                                                        | `memory-job-store.ts`, `memory-queue.ts`                                  | Order by priority, time and insertion; pruning at 24 h and 7 days; counted comparisons grow with the logarithm of the backlog                                                                                                                                                                                                                                                            |
| `queue-plugin/test/unit/rabbitmq-queue.test.ts`, `rabbitmq-enqueue-faults.test.ts`, `rabbitmq-reconnect.test.ts`; `integration/real-rabbitmq-ready-queue.test.ts`                                                | `rabbitmq-queue.ts`, `errors.ts`                                          | `noDelay` beside `timeout`; an old `.ready` queue stops the start by name and leaves another name working; a flap during `process()` recovers; `add` reports the refusal and the next `add` works once the queue is gone                                                                                                                                                                 |
| `queue-plugin/test/unit/sns-publisher.test.ts`                                                                                                                                                                   | `sns-publisher.ts`                                                        | `.fifo` refused                                                                                                                                                                                                                                                                                                                                                                          |
| `sse-plugin/test/unit/sse-link-delivery.test.ts`, `channel-registry.test.ts`, `sse-plugin.test.ts`                                                                                                               | the sse files                                                             | One link per stream; membership; own-origin frames once; no shared subscription with links, also when the isolate socket is open; close; other backplanes unchanged; the refused-message limit                                                                                                                                                                                           |
| `cloudflare-plugin/test/unit/realtime/durable-object-backplane.test.ts`, `connection-link.test.ts`                                                                                                               | both realtime files                                                       | Publish posts without a socket and not after close; the open reaches `waitUntil` and is retried after its bound; the opener closes the socket                                                                                                                                                                                                                                            |
| `cloudflare-plugin/test/e2e/workerd-realtime-sse.test.ts`                                                                                                                                                        | both plugins, on workerd                                                  | V14-111 and V14-112 as the smoke run drove them; the hub's socket count returns after a close from another request                                                                                                                                                                                                                                                                       |
| `storage-plugin/test/integration/gcs-late-answer-real.test.ts`                                                                                                                                                   | `gcs-provider.ts`                                                         | Real SDK, local server: a late answer, 503 and bad gzip end nothing, for `get`, `getStream` and an injected stream; a body cut with and without a length errors as 503                                                                                                                                                                                                                   |
| `storage-plugin/test/unit/storage-fault.test.ts`, `azure-provider.test.ts`                                                                                                                                       | `fault.ts`, `azure-provider.ts`                                           | `status` alone; the reason text for the three SDK shapes, after the cut, with no SDK message; a cut body is 503 in both calls                                                                                                                                                                                                                                                            |
| `mail-plugin/test/unit/mail-fault-status.test.ts`                                                                                                                                                                | `bounded-send.ts`, the providers                                          | The table of §3.12                                                                                                                                                                                                                                                                                                                                                                       |
| `mail-plugin/test/unit/provider-health-and-dns-refresh.test.ts`, `mail-events.test.ts`, `mail-plugin.test.ts`                                                                                                    | `smtp-provider.ts`, the event source, the plugin                          | The probe moves past a refused and a silent address; the three options and their ranges; a hanging listener holds only its own queue; one function subscribed twice                                                                                                                                                                                                                      |
| `notification-plugin/test/unit/notification-send-bound.test.ts`, `default-http.test.ts`, `service-account-token-source.test.ts`, `notification-plugin.test.ts`                                                   | the files of §3.6                                                         | The bound over the three providers; FCM's shared refresh ends for all and the next send starts another; an `http` that ignores the signal; recorded refused shapes of Node, Deno and Bun; a secret planted in the URL appears in no serialized error                                                                                                                                     |
| `notification-plugin/test/unit/email-channel.test.ts`, `channel-subject.test.ts`                                                                                                                                 | the channels                                                              | `from` passed, absent, empty and with a line break; the table of §3.13                                                                                                                                                                                                                                                                                                                   |
| `common/test/unit/node-redis-adapter.test.ts`                                                                                                                                                                    | `node-redis-adapter.ts`                                                   | `duplicate()` from a client and from a factory, absent without one, and refused for a repeated client                                                                                                                                                                                                                                                                                    |

Tests the build added beside the table: `mail-plugin/test/unit/mail-event-delivery.test.ts`
(`listener-queue.ts`), `messaging-plugin/test/unit/rabbitmq-publish-declaration.test.ts` (§3.4),
`queue-plugin/test/unit/rabbitmq-consumer-preparation.test.ts` (V14-72), `sqs-adapter.test.ts`
(§3.10), `realtime-backplane-plugin/test/unit/backplane-factory.test.ts` (§3.8), and
`storage-plugin/test/integration/azure-lost-download-real.test.ts` (V14-164).

### 6.1 Existing tests that change on purpose

- Redis Streams: the fakes of `fan-out-subscribe.test.ts` and `redis-streams-broker.test.ts` gain a
  `duplicate`, so their `BLOCK` assertions stay real; the timer test stays as it is.
- RabbitMQ: `rabbitmq-durability.test.ts:161,328` rely on a declaration per publish.
- SQS: `sqs-reachability.test.ts:27` uses one URL twice; `sqs-visibility-budget.test.ts:47` and
  `sqs-claim-renewal.test.ts:62` assert the requeue call.
- Workers: `durable-object-backplane.test.ts:225,255,267,278,305,313`,
  `durable-object-plugin.test.ts:136` and `workerd-realtime-rooms.test.ts:535` assert that a publish
  opens a socket.
- Queue drain: tests that read when the abort happens (`job-timeout.test.ts:578`,
  `queue-service-stop-and-warnings.test.ts:89,110`, `queue-service.test.ts:695`); the drain still
  ends at its bound.
- Mail: `mail-events.test.ts:577,645,697,761,932` assert the shared chain or skipping, and `:1019`
  the old pending limit; `provider-health-and-dns-refresh.test.ts:405,422,438,470` expect the
  driver's own message.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/152b-messaging-workers-providers
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run ci:local          # through setu-suite-queue; deno-lane and tooling never at once
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.1   # a package.json changes
```

V14-59, V14-60 and V14-33 also carry before and after numbers from one setup, measured with no suite
running. A security audit follows, against §8. No row counts as closed until it is re-run on the
published packages.

## 8. Design security review

| Boundary                                                                                | Threat                                                                                                  | Control                                                                                                                                                                                                                   | Test                                      |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `setu-spent-attempts` on an SQS message                                                 | A sender with queue access forges it to dead-letter a job early or run longer                           | Whole number 0 to 1000 only, added to SQS's own count, so it can only shorten a job's budget                                                                                                                              | `sqs-shutdown-requeue.test.ts`            |
| Resending a drained job                                                                 | A copy loses its trace headers, or goes to a queue the message names; consumers need a wider permission | The body is unchanged and the URL is always the configured one; the claim is fenced before the send; the permission is on the consumer's own queue only, and without it today's behaviour stays                           | `sqs-shutdown-requeue.test.ts`            |
| Startup errors that name a queue URL                                                    | A URL can carry credentials                                                                             | The two-names and `.fifo` errors name the job names and the URL's path, never its userinfo or query                                                                                                                       | `sqs-queue.test.ts`                       |
| A hub frame reaching an SSE stream                                                      | A frame for a channel the stream is not in, or malformed data                                           | Membership is checked per frame, for that stream; `encodeSseMessage` refuses an invalid message, and logs the reason only                                                                                                 | `sse-link-delivery.test.ts`               |
| Anonymous SSE streams                                                                   | Each now holds a hub socket, so many streams cost the hub more                                          | A stream's end always closes its link, from any request; the README states the cost and to limit streams per client at the edge                                                                                           | `workerd-realtime-sse.test.ts`            |
| Kafka messages sharing a send                                                           | One caller learns about, or fails with, another caller's message                                        | Only messages with one key share a send; a refused message is found by sending singly; no payload is logged                                                                                                               | `kafka-ordered-send.test.ts`              |
| Notification errors                                                                     | A webhook URL, account id or token reaches a log or a `sendSettled` result                              | The runtime's error text is replaced before it becomes a `cause`; a planted secret is searched for in the serialized error on each runtime's shape                                                                        | `notification-send-bound.test.ts`         |
| FCM's shared token refresh                                                              | One stalled refresh holds every sender                                                                  | The refresh has its own bound and ends for all; the next send starts another                                                                                                                                              | `service-account-token-source.test.ts`    |
| Mail errors that now answer 503 or 504                                                  | An SMTP reply or an address leaks through the response                                                  | The named errors answer with fixed text; the provider's text stays in `cause`, for logs                                                                                                                                   | `mail-fault-status.test.ts`               |
| Storage failure text (V14-165)                                                          | A signed URL or key in the SDK's message                                                                | Only a numeric status and a string `code`, stripped of control characters, are added                                                                                                                                      | `storage-fault.test.ts`                   |
| `NotificationMessage.from`                                                              | Header injection, or an envelope sender changed by a line break                                         | The email channel accepts one address and refuses control characters and line separators (§3.36)                                                                                                                          | `email-channel.test.ts`                   |
| A Service Bus peek for health                                                           | Message content reaches a log                                                                           | The adapter discards it; `peek` answers nothing                                                                                                                                                                           | `service-bus-consume-only-health.test.ts` |
| A duplicated Redis connection                                                           | It loses the original's credentials, TLS or database number                                             | It is made by the client's own `duplicate()` or the application's factory, never rebuilt from options                                                                                                                     | `redis-streams-reader.test.ts`            |
| `ctx.logger`, the kernel's own lines and `SecretsPlugin`'s go through a wrapper (§3.28) | A line, its redaction or a child's bindings is lost, or a broken logger is hidden                       | Level, message, metadata and bindings pass through unchanged; the wrapper is outside `LoggerPlugin`'s redaction, which still runs; the kernel has no other channel for a broken logger, and already dropped its own lines | `guarded-logger.test.ts`                  |
| A password in an SQS URL (§3.26)                                                        | It is printed by the SDK                                                                                | Removed before any command; the warning prints the rest                                                                                                                                                                   | `sqs-url-userinfo.test.ts`                |
| A sign-in record lost by a logger that throws or rejects (§3.37)                        | Failed sign-ins go unrecorded and nobody is told                                                        | The fixed warning also goes to the runtime's last-resort channel, without the user, the method or the error text                                                                                                          | `log-storage-failure.test.ts`             |

No row changes authentication, authorization or tenancy.

## 9. Risks & mitigations

- More Redis connections: one per subscription → the README gives the count, for `maxclients`.
- An SSE stream costs one hub socket, and the hub sends every frame to each → the README gives the
  cost, as it does for WebSocket rooms.
- The SQS resend can leave a duplicate when the delete fails → the queue is at-least-once already;
  the README says so, and the claim is checked before the send.
- A continuing worker can hold the event loop on the memory adapter → each reserve starts in a new
  task, and a test bounds the time a timer waits.
- Merge conflicts in shared documents with M152a, M152c and M152d → `develop` is merged in once,
  before the last review.

## 10. Out of scope

- Several job names on one SQS queue, and FIFO support: no milestone yet.
- `packages/cli`: M152d.
- The Service Bus emulator's missing management endpoint: a limit of the emulator.
- `decorator-plugin`'s `@Subscription` calls a definition's handler detached from it
  (`ingress-registration.ts:1681`): M152c's package, and its work.
