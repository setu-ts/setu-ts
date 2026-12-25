# Milestone 152b — Messaging, Workers and Providers

> **Status:** Planning; §3.1 to §3.15 are recommendations awaiting the maintainer's answers. Branch:
> `feat/152b-messaging-workers-providers`, targeting `develop`. All work (code and fixes) stays on
> this one branch until it merges via a single PR.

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

| Reference                        | Source (file:line)                                                                                         | Verified surface / fact                                                                                                                                                    |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis Streams reads              | `packages/messaging-plugin/src/brokers/redis-streams-broker.ts:262,501`                                    | Every subscription's blocking `xreadgroup` runs on the client that also publishes, claims and acknowledges                                                                 |
| `IRedisStreamsClient`            | `packages/messaging-plugin/src/interfaces/index.ts:32`                                                     | No member opens a second connection                                                                                                                                        |
| `fromNodeRedis`                  | `packages/common/src/redis/node-redis-adapter.ts`                                                          | Takes a client or a factory; the adapter has no `duplicate`; its JSDoc asks for a separate wrapped duplicate for pub/sub                                                   |
| RabbitMQ connections             | `messaging-plugin/src/brokers/rabbitmq-broker.ts:506`, `queue-plugin/src/adapters/rabbitmq-queue.ts:101`   | `amqplib.connect(url)` with no socket options; amqplib leaves Nagle's algorithm on unless `noDelay: true` (`amqplib/lib/connect.js`)                                       |
| `QueueService` poll              | `packages/queue-plugin/src/services/queue-service.ts:1029`                                                 | Reserves `concurrency - inFlight` per name on each `pollIntervalMs` tick; a settled job starts nothing                                                                     |
| `QueueAdapter`                   | `packages/queue-plugin/src/adapters/queue-adapter.ts:49`                                                   | `ack`, `requeue` and `deadLetter` all receive the claim token                                                                                                              |
| SQS receipts                     | `packages/queue-plugin/src/adapters/sqs-queue.ts:403,796`                                                  | Keyed by job id alone                                                                                                                                                      |
| SQS preparation                  | `sqs-queue.ts:673`, `sqs-redrive.ts:148`                                                                   | A failed policy read with an explicit target resolves without `maxReceiveCount` and is cached until disconnect                                                             |
| SQS envelope name                | `packages/queue-plugin/src/adapters/sqs-envelope.ts:66`                                                    | A name other than the polled one is `invalid envelope name`, so the message is retired as unreadable                                                                       |
| Redis reserve script             | `packages/queue-plugin/src/adapters/redis-queue-scripts.ts`                                                | Ready sets are scored with `availableAtMs`; equal scores sort by the random job id                                                                                         |
| `DurableObjectBackplane.publish` | `packages/cloudflare-plugin/src/realtime/durable-object-backplane.ts:236`                                  | Awaits `connect()` before it posts; the open is not handed to `waitUntil` and has no bound                                                                                 |
| `IRealtimeLinkBackplane`         | `packages/common/src/services/realtime-links.ts:112`                                                       | `hasConnectionLinks(backplane)` guards `openConnectionLink(id, deliver)` and `publishViaHub(frame)`; the link reopens for as long as its connection is open                |
| `SseService`                     | `packages/sse-plugin/src/services/sse-service.ts:108,237`                                                  | Calls `connect()` once and `backplane.publish(frame)` per publish; does not use links                                                                                      |
| Storage fault table              | `packages/storage-plugin/src/providers/fault.ts:117,154`                                                   | Reads `$metadata.httpStatusCode`, `statusCode` and numeric `code`; not `status`                                                                                            |
| GCS read stream                  | `packages/storage-plugin/src/providers/gcs-provider.ts:887,1027`; `@google-cloud/storage` 7.22.0 `file.js` | The provider destroys the SDK's stream when its bound expires; the SDK pipes a later answer into it, and offers no cancel                                                  |
| Azure download                   | `@azure/storage-blob` `RetriableReadableStream.js:89`                                                      | A cut body destroys the stream with `AbortError`                                                                                                                           |
| `INotificationHttp`              | `packages/notification-plugin/src/http/default-http.ts:16`                                                 | `post(url, body, headers)`; no signal, no bound                                                                                                                            |
| `toMailError`                    | `packages/mail-plugin/src/providers/bounded-send.ts:89`                                                    | Classifies deadlines and connection faults; an answered 5xx or 429 passes through; SMTP does not use it                                                                    |
| SMTP probe                       | `packages/mail-plugin/src/providers/smtp-provider.ts:474,520`                                              | `#failover` serves `send` only; the health probe verifies the current address                                                                                              |
| `MailEventSource`                | `packages/mail-plugin/src/events/mail-event-source.ts:62,103`                                              | Fixed 5000 ms listener bound, 5000 ms drain, 1000 pending                                                                                                                  |
| Service Bus health               | `packages/messaging-plugin/src/brokers/service-bus-broker.ts:1287,1876`                                    | `receive` errors record an outage; only a delivery, a publish or the management probe clears it                                                                            |
| `QueueProcessorDefinition<T>`    | `packages/queue-plugin/src/interfaces/index.ts:544`                                                        | Precedent for §3.16: `<T = unknown>` with a method-style member                                                                                                            |
| Real RabbitMQ 4                  | probe, 2026-12-25                                                                                          | 1000 published a second with a subscriber: publish p50 129 ms, p99 573 ms today; 0.5 ms and 2.7 ms with `noDelay`; 0.6 ms and 2.7 ms on two connections                    |
| Real Redis 7                     | probe, 2026-12-25                                                                                          | 1000 published a second with four idle subscriptions: 1.5 delivered a second today; 1000 with a connection per subscription; 985 without `BLOCK` at p50 47 ms              |
| Real Kafka 4.0                   | probe, 2026-12-25                                                                                          | 2000 concurrent sends to one partition: 40 inversions, also with one request in flight; 0 when one send at a time carries what waited, in half the time                    |
| Service Bus emulator             | probe, 2026-12-25                                                                                          | After #648 a consume-only broker reads down 3.5 s after the stop, and still reads down 64 s after the restart; `peekMessages(1)` succeeds as soon as the entities are back |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                      | Resolution (picked side)                                   | Doc deliverable (same PR)                           |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------- |
| C1  | `docs/messaging-reliability.md` says no MySQL form of the outbox table was verified; `docs/database-stores.md` gives one with different types | `docs/database-stores.md`, whose table is created and read | The first page links to the second (V14-170)        |
| C2  | The cloudflare README says a channel publish is POSTed; the code waits for a socket first                                                     | The README; the code changes                               | The SSE section is rewritten for §3.5               |
| C3  | `docs/upgrading.md` says a `.ready` queue without `x-max-priority` stops the consumer at start; it does not                                   | The upgrade note; the code changes (§3.19)                 | None                                                |
| C4  | The queue README says an attempt cut by the drain is not spent; on SQS it is                                                                  | The README; the code changes (§3.9)                        | README, the permissions list                        |
| C5  | The queue README says a cancelled long poll cannot receive a message; the server may still hand one over                                      | The behaviour; the client cannot recall a request          | README (V14-158)                                    |
| C6  | The Redis Streams JSDoc says a batch waits up to `maxWaitMs`; it is delivered as soon as one read returns                                     | The behaviour (§3.7)                                       | JSDoc, `docs/messaging-brokers.md`, `PUBLIC_API.md` |
| C7  | The register calls V13-267 open; #648 already fixed the half it describes                                                                     | The row keeps its other half, recovery (§3.14)             | The PR description                                  |

## 3. Design decisions

### 3.1 Two job names on one SQS queue (V14-153)

- **Decision:** `queues` refuses two names with one URL at construction, naming both. A message with
  a foreign name from another process is still retired as unreadable. For an SNS topic that carries
  several names, the README gives the subscription filter on the envelope's `name`.
- **Why:** SQS cannot receive selectively, so each poller takes the other's jobs.
- **Test home:** `sqs-queue.test.ts`, `real-sqs-queue-names.test.ts`.

### 3.2 A Redis connection per subscription (V14-59)

- **Decision:** Every Redis Streams subscription (per-message, batch and fan-out) reads on its own
  connection, opened with the client's `duplicate()`; publishing, claims and acknowledgements stay
  on the main one. `fromNodeRedis` gains `duplicate()`, which calls the factory again or the
  client's own `duplicate()`. A client with no `duplicate` reads without `BLOCK` on a 50 ms timer,
  and one `warn` says so. Unsubscribing and `disconnect` close the reader.
- **Why:** A blocking read holds the whole connection.
- **Test home:** `redis-streams-reader.test.ts`, `real-redis-streams-throughput.test.ts`,
  `node-redis-adapter.test.ts`.

### 3.3 A queue worker continues while there is work (V14-33)

- **Decision:** A name reserves again at once when a job settles and the last reserve returned as
  many jobs as it asked for. An idle queue is still polled every `pollIntervalMs`, and `concurrency`
  stays 1. A name's rate limit, the drain and preparation backoff apply unchanged.
- **Why:** The poll interval is for an empty queue, not a gap between jobs.
- **Test home:** `queue-service-continuation.test.ts`, `real-redis-queue-throughput.test.ts`.

### 3.4 RabbitMQ without Nagle's algorithm (V14-60)

- **Decision:** Both plugins open amqplib with `noDelay: true`. The README says to set it on an
  injected connection.
- **Why:** The delay is Nagle's algorithm waiting for the peer's delayed acknowledgement; the
  measured gain equals a second connection's.
- **Test home:** `rabbitmq-broker.test.ts`, `rabbitmq-queue.test.ts`,
  `real-rabbitmq-publish-latency.test.ts`.

### 3.5 Each SSE stream has its own hub link (V14-111, V14-112)

- **Decision:** When the backplane has connection links, `SseService` opens one per stream, from the
  stream's request, and closes it with the stream; the link delivers a frame to its own connection
  if that connection is a member of the channel. A channel publish goes through `publishViaHub`,
  with no socket. `DurableObjectBackplane.publish` no longer waits for `connect()`, and `connect()`
  hands its open to `waitUntil`. Other backplanes keep the shared subscription.
- **Why:** workerd ties a socket to the request that opened it, so no shared socket can outlive one.
  WebSocket rooms already work this way, reopening included.
- **Test home:** `sse-link-delivery.test.ts`, `durable-object-backplane.test.ts`,
  `workerd-realtime-sse.test.ts` (publish first, then hub restart, on real workerd).

### 3.6 A time bound on Slack, Twilio and FCM (V14-162)

- **Decision:** Each provider takes `requestTimeoutMs`, default 15000, `0` for none. It bounds the
  whole send; FCM's token exchange and send share it. An expired bound is
  `BackendOutcomeUnknownError` (504), a refused connection `BackendUnavailableError` (503). A custom
  `INotificationHttp` receives the signal in an optional fourth argument, and is bounded even if it
  ignores it.
- **Why:** It is the mail providers' option, default and error pair.
- **Test home:** `notification-send-bound.test.ts`, one table over the three providers.

### 3.7 What `maxWaitMs` means on Redis Streams and Kafka (V14-40)

- **Decision:** Both keep delivering what one read returned. The JSDoc, the brokers page and
  `PUBLIC_API.md` say so, with a table of which brokers gather and which do not.
- **Why:** Under load a read already returns full batches; without it, waiting only adds delay.
- **Test home:** `batch-gathering-conformance.test.ts` holds that table as data.

### 3.8 Kafka publishes in order (V14-94)

- **Decision:** `KafkaBroker` has one send in flight per topic; messages published meanwhile go in
  the next, in call order, up to 500 messages or 512 KiB. When Kafka refuses a send of several
  messages for one of them, they are sent again one at a time, so each caller gets its own answer.
  `publishTimeoutMs` runs from the call. The backplane publishes with its `origin` as the ordering
  key, so one sender's frames share a partition.
- **Why:** kafkajs reorders concurrent sends, which also breaks the order `orderingKey` promises.
- **Test home:** `kafka-ordered-send.test.ts`, `real-kafka-backplane-order.test.ts`.

### 3.9 A drained SQS job does not spend an attempt (V14-154)

- **Decision:** When the drain times out, the SQS adapter sends the unchanged body to the source
  queue and then deletes the original, so SQS's receive count starts again from the attempts really
  used, carried in one message attribute. If the send is refused, the job is released as today and
  one `warn` says an attempt was spent.
- **Why:** SQS counts receives and offers no way to give one back.
- **Test home:** `sqs-shutdown-requeue.test.ts`, `real-sqs-shutdown.test.ts`.

### 3.10 FIFO queues and topics are refused (V14-159)

- **Decision:** A `.fifo` queue URL or topic ARN throws at construction, in the message naming
  standard queues as the supported kind.
- **Why:** FIFO refuses per-message delays, which retries and `delayMs` need.
- **Test home:** `sqs-queue.test.ts`, `sns-publisher.test.ts`.

### 3.11 A GCS stream cut mid-body ends (V14-163)

- **Decision:** On `gcs`, each wait for the next chunk is bounded by `requestTimeoutMs`; the stream
  then errors with `BackendUnavailableError`. Time the consumer takes does not count.
- **Why:** The SDK reports nothing when the connection is lost, so only a bound can end the read.
- **Test home:** `gcs-late-answer.test.ts`.

### 3.12 Statuses of a mail outage (V14-156)

- **Decision:** Mail uses storage's table: an answered 503, a 429 or an SES throttle is 503; 500,
  502 and 504 are 504. SMTP is classified too: unreachable, or a `4yz` reply, is 503; a connection
  lost after the message was sent is 504. Any other refusal stays a masked 500.
- **Why:** A caller can retry a 503 safely and must take care with a 504.
- **Test home:** `mail-fault-status.test.ts`, one table over the three providers.

### 3.13 `subject` on SMS (V14-166)

- **Decision:** The `sms` channel keeps sending the body alone. The JSDoc of `subject` and the
  README say what each channel does with it.
- **Why:** SMS has no subject, and adding text can add a paid segment.
- **Test home:** `channel-subject.test.ts` holds the per-channel table as data.

### 3.14 A consume-only Service Bus service recovers (V13-267)

- **Decision:** While the last evidence is an outage and the management probe has no answer, the
  broker peeks one message on an open subscription's receiver, bounded at 2 s and cached with the
  probe. A successful peek clears the outage.
- **Why:** #648 made an outage visible to a consumer; nothing but a delivery then clears it where
  the management endpoint cannot answer. A peek neither locks nor removes a message.
- **Test home:** `service-bus-consume-only-health.test.ts`, `service-bus-outage-real.test.ts`.

### 3.15 Two older `subscribeBatch` problems on Service Bus

- **Decision:** Both join this milestone. `subscribeBatch` registers itself before its first wait,
  as `subscribe` does, so a `disconnect` during it ends it with an error, and a fan-out subscription
  it created is deleted when it ends early.
- **Why:** One change in a function this milestone already edits.
- **Test home:** `service-bus-broker-batch.test.ts`.

### 3.16 A typed `SubscriptionDefinition` (V13-270's piece)

- **Decision:** `SubscriptionDefinition<T = unknown>`, with `handler(message: T, metadata)` declared
  as a method. `SubscriptionEntry` stays as it is.
- **Why:** With a function-typed property, a typed definition does not fit the `subscriptions` list.
  This is `QueueProcessorDefinition`'s shape.
- **Test home:** `subscription-definition.types.test.ts`.

### 3.17 A sender on notifications (V14-12's piece)

- **Decision:** `NotificationMessage.from?: { readonly email?: string }`, mirroring `to.email`. The
  email channel passes it on when set; otherwise `MailPlugin`'s `defaults.from` applies.
- **Why:** The message reaches several channels, so a sender has to say which one it is for.
- **Test home:** `email-channel.test.ts`.

### 3.18 Mail event bounds (V14-14's piece)

- **Decision:** `MailPlugin({ events: { maxPending, listenerTimeoutMs, drainTimeoutMs } })`, with
  today's values as defaults and M152a's names. Each listener has its own bounded queue.
- **Why:** The same option means the same thing in both plugins.
- **Test home:** `mail-events.test.ts`.

### 3.19 Fixes with one way to do them

- **Decision:** Each of these restores documented behaviour:
  - V14-160: when the bound expires, the GCS provider leaves the SDK's stream open with an error
    listener and destroys it once the late answer has been attached.
  - V14-161, V14-165: the fault table also reads a numeric `status`, and the message of an
    unclassified failure carries the status and code, so an empty HEAD error still has a reason.
  - V14-164: an `AbortError` the provider's own signal did not cause is a lost connection.
  - V14-155: SQS receipts are keyed by claim token, so two deliveries of one job settle apart.
  - V14-157: a transient failure of the policy read is retried on the 1, 2, 5, 10, then 30 second
    schedule while the consumer runs, and the attempt limit applies once it is read. A refused read
    still warns once.
  - V14-41: the Redis scripts give each job added in the same millisecond the next 1/4096 ms step,
    so equal times keep their order. This needs a client with `eval`.
  - V14-56: `MemoryQueue` keeps ready jobs in per-priority queues and delayed jobs in a heap, and
    prunes finished records from the oldest end.
  - V14-72: the RabbitMQ consumer declares its queues before it starts, and a permanent refusal
    stops the application with an error naming the queue and `x-max-priority`. `add` reports the
    refusal as itself, not as an outage.
  - V14-85: the SMTP health probe uses `send`'s address failover.
  - V14-158, V14-170: documentation (C5, C1).
- **Why:** Each has a documented or sibling behaviour to match.
- **Test home:** §6 names one per item.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none; every new member of a published interface is optional. Refusing
two names on one URL and `.fifo` is a behaviour change, ships in minor 0.15.0.

| Exported symbol                                | Kind             | Consumer / real code path that READS it    |
| ---------------------------------------------- | ---------------- | ------------------------------------------ |
| `SubscriptionDefinition<T>`                    | type parameter   | Application definitions; M152d's generator |
| `NotificationMessage.from`                     | optional member  | `EmailChannel.send`                        |
| `IRedisStreamsClient.duplicate`                | optional member  | The Redis Streams reader (§3.2)            |
| `NodeRedisClientLike.duplicate`, the adapter's | optional members | `fromNodeRedis(...).duplicate()` → §3.2    |
| `INotificationHttp.post`'s fourth argument     | optional param   | The default HTTP implementation            |
| `MailEventOptions`                             | interface        | `MailEventSource`                          |

### 4.1 Options — every option names its consumer

| Option                                  | Consumer                   | Behavior (per implementation)           |
| --------------------------------------- | -------------------------- | --------------------------------------- |
| `requestTimeoutMs` (Slack, Twilio, FCM) | Each provider's send       | 0–2147483647, default 15000; 0 for none |
| `events.maxPending` (`MailPlugin`)      | `MailEventSource` queue    | Integer ≥ 1, default 1000, per listener |
| `events.listenerTimeoutMs`              | `MailEventSource` delivery | 1–2147483647, default 5000              |
| `events.drainTimeoutMs`                 | `MailEventSource` drain    | 1–2147483647, default 5000              |

## 5. Implementation files

| File                                                                                    | Purpose                                    |
| --------------------------------------------------------------------------------------- | ------------------------------------------ |
| `messaging-plugin/src/brokers/redis-streams-reader.ts` (new)                            | A subscription's reading connection (§3.2) |
| `messaging-plugin/src/brokers/redis-streams-broker.ts`                                  | Reads through it                           |
| `messaging-plugin/src/brokers/kafka-ordered-sender.ts` (new), `kafka-broker.ts`         | §3.8                                       |
| `messaging-plugin/src/brokers/rabbitmq-broker.ts`                                       | §3.4                                       |
| `messaging-plugin/src/brokers/service-bus-broker.ts`                                    | §3.14, §3.15                               |
| `messaging-plugin/src/interfaces/index.ts`                                              | §3.2, §3.16                                |
| `queue-plugin/src/services/queue-service.ts`                                            | §3.3                                       |
| `queue-plugin/src/adapters/sqs-queue.ts`, `sqs-redrive.ts`; `sns/sns-publisher.ts`      | §3.1, §3.9, §3.10, V14-155, V14-157        |
| `queue-plugin/src/adapters/redis-queue-scripts.ts`                                      | V14-41                                     |
| `queue-plugin/src/adapters/memory-job-store.ts` (new), `memory-queue.ts`                | V14-56                                     |
| `queue-plugin/src/adapters/rabbitmq-queue.ts`                                           | §3.4, V14-72                               |
| `sse-plugin/src/services/sse-service.ts`, `sse-links.ts` (new)                          | §3.5                                       |
| `cloudflare-plugin/src/realtime/durable-object-backplane.ts`                            | §3.5                                       |
| `realtime-backplane-plugin/src/transports/messaging-backplane.ts`                       | §3.8                                       |
| `storage-plugin/src/providers/fault.ts`, `gcs-provider.ts`, `azure-provider.ts`         | §3.11, V14-160, 161, 164, 165              |
| `mail-plugin/src/providers/bounded-send.ts`, `smtp-provider.ts`, `sendgrid-provider.ts` | §3.12, V14-85                              |
| `mail-plugin/src/events/mail-event-source.ts`                                           | §3.18                                      |
| `notification-plugin/src/http/default-http.ts`, `bounded-post.ts` (new), the providers  | §3.6                                       |
| `notification-plugin/src/channels/email-channel.ts`                                     | §3.17                                      |
| `common/src/redis/node-redis-adapter.ts`, `services/notification.ts`                    | §3.2, §3.17                                |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

Each fix's test fails without it. A test named `real-*` runs against a real broker or emulator and
is guarded by that backend's own variable.

| Test file                                                                                        | src covered                          | Key assertions (and the signature each call type-checks against)                                           |
| ------------------------------------------------------------------------------------------------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `messaging-plugin/test/unit/redis-streams-reader.test.ts`                                        | `redis-streams-reader.ts`            | Duplicate per subscription; the fallback; close on unsubscribe, disconnect and a failed open               |
| `messaging-plugin/test/integration/real-redis-streams-throughput.test.ts`                        | the broker                           | 1000 a second with four idle subscriptions is delivered, on ioredis and node-redis                         |
| `messaging-plugin/test/unit/kafka-ordered-send.test.ts`                                          | `kafka-ordered-sender.ts`            | Call order; caps; one bad message fails alone; the timeout; disconnect                                     |
| `realtime-backplane-plugin/test/integration/real-kafka-backplane-order.test.ts`                  | both                                 | 2000 frames from one sender arrive in order on three partitions                                            |
| `messaging-plugin/test/integration/real-rabbitmq-publish-latency.test.ts`                        | `rabbitmq-broker.ts`                 | Publishing at 200 a second with a subscriber stays far below the publish bound                             |
| `messaging-plugin/test/unit/service-bus-consume-only-health.test.ts`                             | `service-bus-broker.ts`              | Outage, then recovery by peek; no peek while the probe answers; bounded                                    |
| `messaging-plugin/test/unit/service-bus-broker-batch.test.ts`                                    | `service-bus-broker.ts`              | Disconnect during `subscribeBatch` rejects; the created subscription is deleted                            |
| `messaging-plugin/test/unit/batch-gathering-conformance.test.ts`                                 | the brokers                          | The table of §3.7                                                                                          |
| `messaging-plugin/test/unit/subscription-definition.types.test.ts`                               | `interfaces/index.ts`                | `SubscriptionDefinition<Order>` and a factory of one fit `subscriptions`; a wrong second argument does not |
| `queue-plugin/test/unit/queue-service-continuation.test.ts`                                      | `queue-service.ts`                   | Continues when full; waits when not; limiter, drain and refused names respected                            |
| `queue-plugin/test/integration/real-redis-queue-throughput.test.ts`                              | the service and `redis-queue.ts`     | A backlog drains at job speed; same-millisecond jobs run in order                                          |
| `queue-plugin/test/unit/sqs-queue.test.ts`, `sqs-shutdown-requeue.test.ts`                       | `sqs-queue.ts`                       | One URL for two names refused; `.fifo` refused; two deliveries of one id; the resend and its fallback      |
| `queue-plugin/test/unit/sqs-consumer-preparation.test.ts`                                        | `sqs-redrive.ts`                     | A transient read failure is retried and the limit then applies                                             |
| `queue-plugin/test/integration/real-sqs-queue-names.test.ts`, `real-sqs-shutdown.test.ts`        | the SQS arm                          | Two names on two queues lose nothing; a one-attempt job survives a timed-out drain                         |
| `queue-plugin/test/unit/memory-job-store.test.ts`                                                | `memory-job-store.ts`                | Order by priority, time and insertion; cost per job does not grow with the backlog (counted comparisons)   |
| `queue-plugin/test/unit/rabbitmq-queue.test.ts`, `integration/real-rabbitmq-ready-queue.test.ts` | `rabbitmq-queue.ts`                  | `noDelay`; an old `.ready` queue stops the start by name                                                   |
| `queue-plugin/test/unit/sns-publisher.test.ts`                                                   | `sns-publisher.ts`                   | `.fifo` refused                                                                                            |
| `sse-plugin/test/unit/sse-link-delivery.test.ts`                                                 | `sse-links.ts`, `sse-service.ts`     | One link per stream; membership; own-origin frames dropped once; close; no link on other backplanes        |
| `cloudflare-plugin/test/unit/realtime/durable-object-backplane.test.ts`                          | `durable-object-backplane.ts`        | Publish posts without a socket; the open reaches `waitUntil`                                               |
| `cloudflare-plugin/test/e2e/workerd-realtime-sse.test.ts`                                        | both, on workerd                     | V14-111 and V14-112 as the smoke run drove them                                                            |
| `storage-plugin/test/unit/gcs-late-answer.test.ts`                                               | `gcs-provider.ts`                    | Real SDK against a local server: a late answer ends nothing; a cut stream errors within the bound          |
| `storage-plugin/test/unit/storage-fault.test.ts`, `azure-provider.test.ts`                       | `fault.ts`, `azure-provider.ts`      | `status`; the reason text; a cut body is 503 and the caller's abort is not                                 |
| `mail-plugin/test/unit/mail-fault-status.test.ts`                                                | `bounded-send.ts`, the providers     | The table of §3.12                                                                                         |
| `mail-plugin/test/unit/provider-health-and-dns-refresh.test.ts`, `mail-events.test.ts`           | `smtp-provider.ts`, the event source | The probe moves past a dead address; the three options; a hanging listener holds only its own queue        |
| `notification-plugin/test/unit/notification-send-bound.test.ts`                                  | `bounded-post.ts`, `default-http.ts` | The bound over the three providers, FCM's two calls and an `http` that ignores the signal                  |
| `notification-plugin/test/unit/email-channel.test.ts`, `channel-subject.test.ts`                 | the channels                         | `from` passed or absent; the table of §3.13                                                                |
| `common/test/unit/node-redis-adapter.test.ts`                                                    | `node-redis-adapter.ts`              | `duplicate()` from a client, from a factory, and absent                                                    |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/152b-messaging-workers-providers
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run ci:local          # through setu-suite-queue; deno-lane and tooling never at once
pnpm run release:publish --dry-run
```

V14-59, V14-60 and V14-33 also carry before and after numbers from one setup, measured with no suite
running. A security audit follows, because §3.1, §3.6 and §3.9 change what crosses the process
boundary. No row counts as closed until it is re-run on the published packages.

## 8. Risks & mitigations

- More Redis connections: one per subscription → the README gives the count, for `maxclients`.
- An SSE stream costs one hub socket, and the hub sends every frame to each → the README gives the
  cost, as it does for WebSocket rooms.
- The SQS resend can leave a duplicate when the delete fails → the queue is at-least-once already;
  the README says so, and the claim is checked before the send.
- A continuing worker can hold the event loop on the memory adapter → each reserve starts in a new
  task, and a test bounds the time a timer waits.
- Merge conflicts in shared documents with M152a, M152c and M152d → `develop` is merged in once,
  before the last review.

## 9. Out of scope

- Several job names on one SQS queue, and FIFO support: no milestone yet.
- `packages/cli`: M152d.
- The Service Bus emulator's missing management endpoint: a limit of the emulator.
