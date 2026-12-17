# @setu-ts/messaging-plugin

Cross-service messaging. Registers an `IMessageBroker` under `CAPABILITIES.MESSAGING`
(`'messaging'`).

Eight brokers ship: `InMemoryBroker` (zero-dependency default), `RedisStreamsBroker`,
`RabbitMqBroker`, `NatsBroker` (JetStream), `KafkaBroker`, `GcpPubSubBroker`
(`@google-cloud/pubsub`), `ServiceBusBroker` (`@azure/service-bus`), and a custom-injected arm. Each
cloud client is an **optional** dependency, lazily imported or injected.

## Installation

Install with `pnpm add @setu-ts/messaging-plugin`. Import `MessagingPlugin` as shown below.

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { CAPABILITIES, type IMessageBroker } from '@setu-ts/common';

// Your application's own work — a stand-in so this example compiles as written.
declare function provisionAccount(userId: string): Promise<void>;

const app = createApplication({
  plugins: [RuntimePlugin(), MessagingPlugin({ broker: 'rabbitmq', url: 'amqp://localhost:5672' })],
});

// Plugins register during `start()`, so the capability is resolvable only after it.
await app.start({ port: 3000 });

const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

await broker.subscribe<{ userId: string }>('user.created', async (message) => {
  await provisionAccount(message.userId);
});

await broker.publish('user.created', { userId: '123' });
```

## Publish timing

`publish` resolves once every matching subscription's work item has been **handed to dispatch** —
never once every handler has returned. This is the guarantee real brokers give (a RabbitMQ or Redis
`publish` returns before delivery), so the in-memory default honours it too, and a plugin that
publishes during its own `register()` cannot deadlock startup against the behaviour-chain gate. A
handler that rejects never rejects the publish and never surfaces as an unhandled rejection: on the
in-memory broker — which has no ack model and no redelivery — the failure path terminates in a
report through the application's logger. An application constructing `InMemoryBroker` directly
supplies its own reporter via `InMemoryBrokerOptions.onDispatchError`; absent one the rejection is
observed and dropped. One slow or throwing fan-out handler also no longer delays or aborts delivery
to its siblings.

## Publish options and trust

`broker.publish(topic, message, options)` takes an optional third argument:

| Option            | Bound                                                                            | Mapped to                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `orderingKey`     | non-empty string ≤ 128 UTF-8 bytes, no control characters, no edge whitespace    | Kafka message `key`, Pub/Sub `orderingKey`, and the `x-setu-ordering-key` header on every broker                            |
| `deduplicationId` | same rule                                                                        | NATS `Nats-Msg-Id`, Service Bus `messageId`, RabbitMQ `messageId`, and the `x-setu-deduplication-id` header on every broker |
| `headers`         | ≤ 32 entries; names 1–255 bytes of visible ASCII except `:`; values ≤ 1024 bytes | written beside the framework's own headers                                                                                  |
| `delayMs`         | whole milliseconds from 0 up; `0` means immediately                              | delivered natively by four brokers — see [Scheduled delivery](#scheduled-delivery)                                          |

Every option except `delayMs` maps to `MessageMetadata.headers` alongside any native mapping. The
constants `ORDERING_KEY_HEADER` and `DEDUPLICATION_ID_HEADER` (from `@setu-ts/common`) name the two
headers. The `Cloudflare Workers` broker carries `orderingKey`, `deduplicationId` and the caller's
`headers` as envelope fields, because a Cloudflare queue has no transport header channel; on
delivery all of them are surfaced as the same transport headers. Invalid options are refused on
publish; on delivery, an envelope entry failing the shared rules is dropped. A `NatsBroker` with an
injected connection and no `headersFactory` drops caller headers and the ordering key (reported once
through the logger) but still applies the de-duplication id as nats.js's native `msgID`.

### What `orderingKey` promises

`orderingKey` decides **placement** — the same key reaches the same partition, retry queue or
ordered subscription where the broker has one — not the order handlers **finish** in. Measured
2026-10-07 against real backends:

| Broker          | On a handler failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kafka           | Order kept by blocking: the offset stays uncommitted, so one failing message stalls its partition                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Pub/Sub         | Best-effort order on an ordering subscription (`enableMessageOrdering`): since 0.14.0 the broker runs one handler at a time per ordering key. After a failure it nacks later messages without running them until any tracked held-back message of that key is redelivered. A later message can then run while the failed one still awaits redelivery, even before it is dead-lettered (past 10,000 held ordering keys, see below). The client library alone ran 12 handlers of one key at once (emulator, 2026-11-23) |
| Service Bus     | Order kept by blocking ONLY at `maxConcurrentCalls: 1` (the broker's default): the abandoned message is redelivered before the next is handled. At `maxConcurrentCalls: 2` the later message is handled first, so order is LOST. Measured both ways 2026-10-07                                                                                                                                                                                                                                                        |
| RabbitMQ        | Order lost on retry: later messages for the key are handled while the failed one waits                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Redis Streams   | Order lost on retry (reclaim)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| NATS            | Order lost on retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| in-memory       | Dispatch already follows publish order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `WorkersBroker` | Follows `dispatch` batch order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

A consumer that needs order compares the delivered envelope's version and drops or defers a stale
message.

### What a consumer may trust, and what a producer must not derive

1. A delivered `x-setu-ordering-key` or `x-setu-deduplication-id` header is a **hint written by
   whoever published the message** — validation runs on the publish side only — so a foreign or
   compromised producer can send any value under these names. Use it to order or de-duplicate your
   own work, **never to authorize anything**.
2. A `deduplicationId` derived from request input lets the caller who chooses it suppress another
   message with the same id for the broker's window (NATS's `duplicate_window`, 120 s by default;
   Service Bus's configured detection window). Derive it from a producer-assigned id — the envelope
   id `publishIntegrationEvent` uses by default is one.
3. An `orderingKey` derived from request input lets a caller concentrate load on one Kafka partition
   or one Pub/Sub ordering key (1 MB/s per key), and on a log-compacted Kafka topic it lets the
   caller erase an earlier message that carries the same key. Derive it from an aggregate the
   application owns.

Invalid options are rejected with a `RangeError` **as a rejected promise**, naming the field and the
rule and never echoing the refused value. A header name a broker or its server acts on
(`traceparent`, `tracestate`, `cc`, `bcc`, `payload`, `nats-*`, `x-setu-*`, RabbitMQ's `x-death` /
`x-delivery-count` / `x-acquired-count` / `x-delay`, the AMQP annotation prefixes `x-first-death-*`,
`x-last-death-*` and `x-opt-*` — RabbitMQ quorum queues hold `x-opt-delivery-time` messages back
until that epoch millisecond, and Azure Service Bus reads `x-opt-scheduled-enqueue-time`) is refused
on **every** broker, compared case-insensitively. A `goog` prefix is refused too, as a precaution:
Pub/Sub's reservation of it is stated only by third-party documentation, and the emulator accepts
`goog` attributes.

### Scheduled delivery

`PublishOptions.delayMs` holds a message back until the due instant. Which brokers deliver it is a
property of the broker, and every arm that cannot answers by name rather than delivering early:

| Broker                                  | `delayMs`                                                                     |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| Service Bus                             | native (`scheduledEnqueueTimeUtc`)                                            |
| NATS JetStream (server 2.12+)           | native — a JetStream message schedule (see below)                             |
| Cloudflare Queues (`WorkersBroker`)     | native — `delaySeconds`, rounded up to a whole second, at most 86400          |
| memory                                  | native — a runtime timer, chunked above 2^31−1 ms and cleared on `disconnect` |
| Kafka, Redis Streams, Pub/Sub, RabbitMQ | refused — `ScheduledDeliveryUnsupportedError` naming the broker               |
| a custom broker                         | receives `delayMs` verbatim; it must honour it or throw the same error        |
| the transactional outbox                | refused — a future-dated row blocks its ordering key                          |

**NATS** publishes a delayed message to its own `_setu_sched.<stream>.<topic>.<uuid>` subject
carrying `Nats-Schedule: @at <RFC 3339>` and `Nats-Schedule-Target: <topic>`, so the server holds it
and redelivers it to the topic at the due instant; a consumer filtered on the topic never sees the
scheduling message. A stream the broker creates captures `_setu_sched.<stream>.>` with
`allow_msg_schedules: true`. The framework never updates an existing stream in place — an update
would enable rollup and clear `DenyPurge` — so a stream without both settings refuses the first
delayed publish with `ScheduledDeliveryUnsupportedError` naming them. The schedule space is per
stream because NATS refuses two streams whose subjects overlap, and a stream name is one subject
token: it may not contain `.`, `*`, `>`, `/`, `\` or whitespace. NATS and Service Bus throw
`RangeError` before sending if the scheduled time exceeds the JavaScript `Date` range.

**For a broker that refuses**, enqueue a delayed queue job that publishes when it runs — the delay
then lives in the queue. SQS refuses delays above 900 seconds with `SqsDelayTooLongError`. Workers
queues cap delays at 86400 seconds. The example below fits both limits:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IMessageBroker, IQueue } from '@setu-ts/common';

declare const broker: IMessageBroker;
declare const queue: IQueue;

// The publish waits for the job's delay instead of the broker's.
await queue.add('publish-order-placed', { orderId: 'order-7' }, { delayMs: 600_000 });

queue.process<{ orderId: string }>('publish-order-placed', async (job) => {
  await broker.publish('order.placed', { orderId: job.data.orderId });
});
```

## Options

`MessagingPluginOptions` is a union discriminated on `broker`. Two options are shared by every arm:

| Option                | Type                                                                 | Default          | Description                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------- | -------------------------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `broker`              | `MessagingBrokerType`                                                | `'memory'`       | Selects the arm. Optional only on the memory arm, so `MessagingPlugin()` stays valid.                                                                                                                                                                                                                                                                                                                                      |
| `name`                | `string`                                                             | —                | Instance name for multi-instance setups.                                                                                                                                                                                                                                                                                                                                                                                   |
| `serializer`          | `ISerializer`                                                        | `JsonSerializer` | Payload serializer.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `tracing`             | `boolean`                                                            | `true`           | Create broker producer/consumer spans when telemetry is registered.                                                                                                                                                                                                                                                                                                                                                        |
| `chainReadyTimeoutMs` | `number`                                                             | `10_000`         | Bounds a dispatch held on the behaviour-chain gate (armed only when a `behaviors` FACTORY is declared). A held dispatch past the bound rejects with `ChainGateTimeoutError`; `0` waits forever. Must be finite, non-negative, and no greater than `2_147_483_647` — `NaN`, a negative value, `Infinity`, or a larger value throws a `RangeError` naming the option at registration. Ignored when no factory is configured. |
| `subscriptions`       | `readonly SubscriptionEntry[]`                                       | —                | Declarative `subscribe()` registrations. A `SubscriptionDefinition` is `{ topic, handler, options? }`; factories resolve during async `onInit`. When a `behaviors` factory is declared, delivery is held until `onInit` has resolved the chain.                                                                                                                                                                            |
| `behaviors`           | `readonly (IIngressBehavior \| RegistryFactory<IIngressBehavior>)[]` | —                | Chain around subscribe handlers. It sees `kind: 'messaging'`, topic, message payload, and available headers; no delivery attempt is fabricated.                                                                                                                                                                                                                                                                            |

Omitting `name` registers under the bare `CAPABILITIES.MESSAGING` token as plugin
`messaging-plugin`. Supplying one derives both — token `messaging.<name>`, plugin
`messaging-plugin.<name>` — so several brokers can coexist in one application.

Every other option is arm-specific — `url`/`client` for `'redis-streams'`, credentials for the cloud
arms, an injected `ICustomMessageBroker` for `'custom'`. A missing per-arm field is a compile error
rather than a startup throw. See [Brokers](#brokers) for the full arm list.

Broker-specific `logger` options are string sinks (`{ error: (message: string) => void }`). Broker
failures are rendered into that message with the error name, message, safe classifier fields, cause
chain, and bounded aggregate members; the sink never receives a driver object directly.

Declare subscriptions where the plugin is composed, instead of resolving the broker after `start()`:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import type { IIngressBehavior } from '@setu-ts/common';

/** Runs ahead of every subscribe handler; `next()` continues the chain. */
const auditEveryMessage: IIngressBehavior = {
  handle: (ctx, next) => {
    console.log(`${ctx.kind} ${ctx.name}`, ctx.headers ?? {});
    return next();
  },
};

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    MessagingPlugin({
      broker: 'memory',
      behaviors: [auditEveryMessage],
      subscriptions: [
        {
          topic: 'orders',
          handler: (message) => {
            console.log('order received', message);
          },
        },
      ],
    }),
  ],
});

// Declared subscriptions are established during startup, so nothing is
// subscribed until now.
await app.start({ port: 3000 });
```

The behaviour chain wraps `subscribe()` handlers only. `respond()` remains unwrapped and has no
registration arm: its request handler returns a value, unlike the void-returning subscription
handler. With no behaviours configured, no `PipelinedBroker` decorator is applied.

## Brokers

| `broker`          | Backing client                  | Request-reply | Driven against a real backend in CI |
| ----------------- | ------------------------------- | ------------- | ----------------------------------- |
| `'memory'`        | none                            | yes           | — (in-process; no backend)          |
| `'redis-streams'` | `ioredis`                       | yes           | yes — Redis 7 (`redis-real` suites) |
| `'rabbitmq'`      | `amqplib`                       | yes           | yes — RabbitMQ 4 (outage suite)     |
| `'nats'`          | NATS JetStream client           | yes           | yes — `nats:2-alpine -js` (M90d)    |
| `'kafka'`         | `kafkajs`                       | yes¹          | yes — `apache/kafka:4.0.0` (M90d)   |
| `'pubsub'`        | `@google-cloud/pubsub`          | yes²          | no — emulator suite is local-only   |
| `'service-bus'`   | `@azure/service-bus`            | yes²          | no — emulator suite is local-only   |
| `'custom'`        | injected `ICustomMessageBroker` | yes³          | — (whatever the adapter provides)   |

¹ Kafka needs its reply topic to exist — see below. ² Cloud brokers need their reply topic to
pre-exist (GCP) or require `Manage` right for admin (Azure). ³ Custom brokers carry whatever RPC
capability their adapter provides.

"Supported" for `'nats'` and `'kafka'` meant "shipped" for four releases while neither could start
against its real backend — both were driven for the first time in M90d, which is why the column
above is stated per broker rather than left implied.

<!-- version:history -->

With `'redis-streams'`, connection errors of the `ioredis` client the broker builds go to the
application logger — the first error of an outage at `warn`, identical repeats at `debug`, the
recovery at `info` — instead of `ioredis` printing every reconnect failure to `console.error`. Since
0.12.0 an injected client gets the same listener, removed again when the broker stops.

**node-redis.** To use node-redis instead of ioredis, pass
`{ broker: 'redis-streams', client: fromNodeRedis(createClient({ url })) }` (`fromNodeRedis` from
`@setu-ts/common`, `createClient` from `redis`, installed in your application). The broker's
blocking read (`XREADGROUP … BLOCK blockSizeMs`, default 100 ms) shares that connection, as it does
with ioredis, so keep the adapter's `commandTimeoutMs` above `blockSizeMs`, and keep `blockSizeMs`
positive: `0` blocks indefinitely, and a read the adapter abandoned would stay open and could still
take a message. See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

### RabbitMQ durability

<!-- version:history -->

Consumer-group queues are declared durable, and every message is published **persistent** — a
durable queue keeps only persistent messages across a broker restart. Before 0.9.0 messages were
published transient, so a RabbitMQ restart emptied every group queue of the messages waiting in it.
Publishes also go through a **confirm channel**: `publish()` resolves only once RabbitMQ has
accepted the message, and rejects when it refuses it (or the channel closes first).

Each `publish()` is bounded by `publishTimeoutMs` (default `15000`, `0` unbounded; the Pub/Sub
terminal dead-letter forward is the one exception, always bounded at 15,000 ms). The bound covers
every broker round trip the publish makes, so a paused broker — which keeps its socket open and
answers nothing — rejects the call instead of leaving it pending forever. A rejection is not proof
the message was dropped: RabbitMQ may still accept it after the bound. A `request()` ends at its own
`timeoutMs` even while its publish is pending, so a request sees `PublishTimeoutError` only when
`publishTimeoutMs` is the shorter of the two; with `publishTimeoutMs: 0` that publish keeps running
in the background after the request has timed out.

```typescript
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

MessagingPlugin({
  broker: 'rabbitmq',
  url: 'amqp://localhost:5672',
  // Both values are the defaults, shown for reference.
  persistentMessages: true,
  publishTimeoutMs: 15_000,
});
```

`persistentMessages: false` restores the transient behaviour, for deliberately ephemeral traffic
where losing in-flight messages on a restart is acceptable. An injected `client` without
`createConfirmChannel()` keeps a plain channel — `publish()` then resolves before RabbitMQ has
stored anything — and the broker logs one warning saying so; a real amqplib connection always has
it.

### RabbitMQ consumer recovery

<!-- version:history -->

Since 0.9.0, durable consumer-group handlers **must be idempotent**: failures redeliver, and a crash
after a confirmed copy but before the original ack can duplicate a message.

| RabbitMQ option             | Default                         | Behavior                                                                                               |
| --------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `consumerRetry.maxAttempts` | `5`                             | Total delivery budget, initial attempt included; positive safe integer                                 |
| `consumerRetry.delaysMs`    | `[5000, 30000, 120000, 600000]` | Nonempty, nondecreasing positive integer milliseconds ≤2147483647; later attempts reuse the final tier |
| `consumerRetry.isRetryable` | absent                          | False dead-letters immediately; a throwing classifier is logged and counts as retryable                |
| `consumerRetry`             | enabled                         | `false` restores nack with requeue disabled, including any operator DLX policy                         |
| `deadLetterMaxLength`       | `10000`                         | Positive safe integer; `x-max-length` on `Q.dead`                                                      |
| `prefetch`                  | `32`                            | Integer 1–65535; maximum unacked deliveries per consumer, re-applied on reconnect                      |

These numeric options throw `RangeError` at construction for invalid values, including `NaN`,
fractions, empty delay arrays and decreasing tiers. `ConsumerRetryOptions` is shared with Redis
Streams, Pub/Sub and Service Bus; each broker retains its own defaults, bounds and lease semantics.

For group queue `Q`, each distinct delay `d` creates a durable quorum queue `Q.retry.<d>ms`, with
queue-level `x-message-ttl: d` and default-exchange dead-letter routing back to `Q`. It uses
at-least-once dead-lettering (`x-dead-letter-strategy: at-least-once`, `x-overflow: reject-publish`)
because the original is acked once the copy is confirmed: classic at-most-once dead-lettering drops
a copy that `Q` cannot take when it expires (measured on RabbitMQ 4: `Q` absent at expiry received
nothing in 240 s; the quorum queue held the copy and delivered it about 180 s after `Q` reappeared).
Changing delays creates new queues without a 406 redeclaration conflict; old retry queues drain into
`Q`. No per-message expiration is copied. The default budget gives about 12.6 minutes of backoff
before dead-lettering.

With retries enabled, group names ending in `.dead` or `.retry.<digits>ms` are reserved for helper
queues. Every generated queue name must fit 255 UTF-8 bytes. Declarative names are checked at plugin
construction; imperative and factory subscriptions are checked before declaring anything. Rename
conflicting groups, or set `consumerRetry: false` to keep their existing names. Before enabling
retries, migrate any existing queues occupying `Q.dead` or `Q.retry.<delay>ms` in the same vhost.

Deserialize failures and `IntegrationEventRejectedError` go straight to `Q.dead`. Other failures run
the application classifier, then retry below the total attempt budget or dead-letter when exhausted.
Retry copies preserve body bytes, messageId, timestamp and transport headers (including
traceparent), adding `x-setu-attempt` (absent means initial attempt 1). Copies omit `expiration`,
`userId` and the `CC`/`BCC` headers: RabbitMQ refuses another user's `user_id` by closing the
channel, and CC/BCC would deliver the copy to the queues they name. Malformed attempt headers
dead-letter immediately. Dead letters add `x-setu-attempts`, `x-setu-topic` and `x-setu-error`,
rendered via `describeError` and bounded to 1 KiB UTF-8. Error descriptions and payloads may contain
sensitive data: grant queue and diagnostic-log access only to readers trusted with that data, and
apply retention policy. Dead-letter log lines normalize control and format characters in queue,
topic and error text, and cap the complete diagnostic at 8192 Unicode code points with a visible
truncation marker. Routing names and retained topic headers preserve their original values. When the
dead queue exceeds its cap, RabbitMQ drops its oldest ready messages. Drain and delete `Q.dead`
before changing `deadLetterMaxLength`; RabbitMQ rejects different `x-max-length` arguments with 406.

The copy is always persistent, even if original publishes use `persistentMessages: false`. It uses
the same confirmed publish path and timeout as normal publishes, and the original is acked only
after that publish succeeds. Copies use mandatory publishing: an unroutable `basic.return` rejects
the disposition even if RabbitMQ sends a positive confirm. The framework-owned
`x-setu-disposition-id` header is replaced for each copy and correlates concurrent returns without
changing the original message ID. Return listeners are removed on confirm, return, close or timeout.
A failed disposition leaves the original unacked and logs the failure, then the broker closes that
channel (returning the original to `Q`) and runs its reconnect-and-replay recovery, which
re-declares the retry and dead queues before consuming again; otherwise the unacked originals would
fill `prefetch` on a live channel and stall the consumer. The RabbitMQ user needs configure
permission on `Q.dead` and `Q.retry.<delay>ms`, read permission on `Q.retry.<delay>ms`, and write
permission on the default exchange, `amq.default`, which carries every retry and dead-letter copy
(measured on RabbitMQ 4: without them `subscribe()` fails with `403 ACCESS_REFUSED` on the first
helper declaration, and a copy published without `amq.default` write closes the channel). Recovery
requires confirm channels with channel `on`/`off` return listeners and `close()`; `subscribe()`
refuses a retrying consumer group on an injected facade missing any of them, before declaring
anything, and names `consumerRetry: false` as the alternative. Normal publishes retain their
documented unconfirmed-publish limitation. Use `consumerRetry: false` for legacy nack behavior.

Private exclusive fan-out queues and RPC reply inboxes keep nack with requeue disabled. Measured:
TTL dead-lettering reaches an exclusive queue while its connection lives, but discards the copy once
the connection is gone. Durable retries therefore apply only to consumer groups. Messages unacked
behind a slow handler stay leased until channel closure; elapsed time alone does not cause
redelivery. A large prefetch allows more messages to wait in that consumer's memory and can increase
their latency and reduce fairness across replicas. Handlers may run concurrently up to prefetch.

Local RabbitMQ 4 measurement (2,000 persistent messages, 2 ms async handler): prefetch 1/8/32/128
took 6554/813/209/65 ms. Default 32 bounds local backlog while reaching about 9,570 messages/s in
this probe; these numbers describe this machine, not a throughput guarantee.

### Redis Streams recovery

Redis **6.2 or newer** is required (`XPENDING IDLE`). Handlers must be idempotent: failed messages
now retry, including after an application restart. New and reclaimed entries use the same payload,
headers, metadata, and acknowledgement path. Reclaim uses `XPENDING IDLE` and atomic `XCLAIM`; it
reads at most ten pending entries per pass, rotating the cursor so later entries cannot starve.

| Redis option                | Default                          | Behavior                                                                       |
| --------------------------- | -------------------------------- | ------------------------------------------------------------------------------ |
| `consumerRetry.maxAttempts` | `5`                              | Total delivery budget, including the initial attempt.                          |
| `consumerRetry.delaysMs`    | `[30000, 60000, 300000, 600000]` | Delay indexed by deliveries minus one, clamped to the final tier.              |
| `consumerRetry.isRetryable` | all handler failures retry       | `false` dead-letters immediately; a throwing classifier is logged and retries. |
| `reclaimIntervalMs`         | `5000`                           | One reclaim pass per subscription per interval.                                |
| `deadLetterMaxLen`          | `10000`                          | Approximate `MAXLEN ~` retention on each dead-letter stream.                   |
| `consumerIdleSweepMs`       | `3600000`                        | Sweep inactive foreign consumers only with pending count zero.                 |

Counts must be positive safe integers. Millisecond values must be positive integers no greater than
`2147483647`; delays must be nonempty and nondecreasing. Invalid values, including `NaN`, throw
`RangeError` at broker construction. There is no `consumerRetry: false` arm.

The first delay is also the lease for in-flight handlers: set it above the longest handler runtime,
or another replica may reclaim a slow handler's work and run it concurrently. Effective retry
latency is the tier plus up to one reclaim interval when the pass keeps pace with the backlog;
rotating through a larger backlog adds passes. Reclaimed entries may arrive after newer entries; use
`aggregateVersion` when the application needs ordered effects.

Deserialize failures, missing payloads, and `IntegrationEventRejectedError` go directly to
`<topic>.dead.<group>`. Exhausted deliveries go there too. The stream carries the original fields
plus `x-setu-source-id` and `x-setu-deliveries`, written with `XADD MAXLEN ~` **before** source
`XACK`. A crash between those commands can duplicate a dead-letter entry; a failed write preserves
the source pending entry. Approximate trimming can exceed the configured length by Redis allocation
blocks. Dead-letter streams retain message data; apply suitable Redis ACLs and retention.

Each pass adds a pending query, up to ten claims, and a consumer-info query; cleanup adds deletion
commands as needed. Clean unsubscribe/disconnect deletes its own consumer only when pending count is
zero. Pending consumers survive shutdown for another replica to reclaim. Redis 6.2 uses consumer
`idle` for the sweep; Redis 7.2+ uses `inactive` (falling back to `idle` for consumers that have
never delivered).

Injected `IRedisStreamsClient` facades must supply `xpending`, `xclaim`, and `xinfo` as well as the
existing methods, and support `xgroup('DELCONSUMER', ...)`.

### NATS prerequisites

The nats broker **requires a JetStream-enabled server** — start it with the `-js` flag (or set
`jetstream` in its configuration). `connect()` fails with a named error rather than a bare platform
code:

- `JetStreamUnavailableError` — the server has no JetStream; the raw `503` the server answered is
  carried as the error's `cause`.
- `JetStreamStreamError` — the configured `streamName` does not exist on the server and no
  `streamSubjects` was supplied (the message names both remedies: create the stream out of band, or
  supply `streamSubjects`), or the server refused the stream read/create (the platform error is
  carried as `cause`).

The broker never creates a stream with a catch-all subject: NATS refuses `subjects: ['>']` without
`no_ack`, and `no_ack` makes every JetStream publish reject unobserved. Supply explicit subjects
when you want the broker to create the stream:

```typescript
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

MessagingPlugin({
  broker: 'nats',
  streamSubjects: ['orders.>', 'billing.>'], // used only when the stream is absent
});
```

An existing stream is never touched, with or without `streamSubjects`.

A lazily built NATS connection reconnects forever by default
(`reconnect: { maxAttempts: -1, waitMs: 2000 }`). Set a finite `maxAttempts` to cap attempts; when
exhausted, the connection closes and health stays down until the application replaces it.
`maxAttempts` must be an integer ≥ -1; `waitMs` an integer 1–2147483647. Invalid values throw
`RangeError` at plugin or broker construction. `reconnect` with an injected `client` throws
`TypeError`: configure that connection in the application instead.

<!-- version:history -->

**`publish()` resolves once JetStream has stored the message.** It waits for the server's
acknowledgement, so a publish to a subject no stream captures rejects with an error naming the
subject (the server answers `503`), and an unresponsive server rejects when `publishTimeoutMs`
expires (default 15 s; `0` unbounded) with `PublishTimeoutError`. Before 0.9.0 the acknowledgement
was not awaited: such a publish resolved as a success and the refusal surfaced as an unhandled
rejection, which terminates a Deno or Node process by default.

**Request-reply needs its subjects in the stream too.** A responder consumes the derived
`rr.req.<topic>` subject and the requester's reply inbox is `rr.inbox.<uuid>`, so an RPC-capable
stream must cover both — for example
`streamSubjects: ['orders.>', 'rr.req.orders.>', 'rr.inbox.>']`. NATS refuses two streams whose
subjects overlap, so only **one** stream per account can own `rr.inbox.>`: applications that use RPC
on one server must share that stream.

**Queue names become consumer names.** A `SubscribeOptions.queue` is the JetStream durable consumer
name, and the nats client refuses `.`, `*`, `>`, `/`, `\`, space, tab, CR and LF in one before
anything reaches the server — which is why the reply inbox's dotted `rr.inbox.<uuid>` queue made
every `request()` fail. Each refused character is now escaped as `_` plus two hex digits
(`orders.eu` → `orders_2eeu`), so the name stays readable in `nats consumer ls`; a queue with none
of them is used unchanged, so no existing consumer is renamed. The consumer records its raw queue as
`setu.queue` metadata, which needs **NATS 2.10 or later**.

The escape is not injective: the legal queue `orders_2eeu` encodes like `orders.eu`. Rather than let
two independent queues split one consumer's deliveries, `subscribe()` rejects with
`NatsConsumerNameCollisionError` naming both queues — in one process, and across processes by
reading the existing consumer's recorded queue. The same error refuses a queue reused across two
topics, which used to attach silently to the first topic's consumer. A consumer created before this
release carries no `setu.queue`; it is accepted when its durable name equals the requested queue and
its filter matches the topic.

<!-- version:history -->

**A queue-less subscription is a shared durable group.** Without a `queue` — `subscribe()`, and
`respond()` with no queue included — the subscription uses ONE durable JetStream consumer per topic,
named from `defaultQueue` (default `'messaging-consumers'`): the group is `<defaultQueue>.<topic>`.
Every replica shares the one consumer, so each message is delivered to ONE replica; a restart
re-attaches to the existing consumer and resumes from its acknowledgement floor. A group created for
the first time starts at messages published after it, as a new Kafka group does; an explicit `queue`
is unchanged. Before 0.11.0 each process created its own durable `messaging-<uuid>` consumer that
replayed the whole stream on every start and was never removed. To have every replica receive every
message, pass a `queue` that is stable and unique per replica (for example the pod name); a queue
made from a random per-start value would leave a durable consumer behind on every start.

**The reply inbox is ephemeral.** The `request()` reply inbox (`rr.inbox.<uuid>`) is an ephemeral
consumer: it is deleted on shutdown, and if the server removes it the broker re-creates it, so
replies keep arriving after an outage that reaps it.

**Consumers earlier releases leaked get a reaping threshold.** On `connect()` the broker sets a
5-minute `inactive_threshold` on the durable consumers earlier releases leaked — named exactly
`messaging-<uuid>` or `rr_2einbox_2e<uuid>` whose recorded `setu.queue` metadata is absent or
matches — so the server removes them once nothing reads from them. A replica still running an older
version keeps its consumer while it reads. A user queue literally named `messaging-<uuid>` is
therefore a reserved shape: such a consumer is reaped only after 5 min with no client attached.

### Pub/Sub subscriptions

When `queue` is not supplied, each subscription is derived per topic — `<defaultQueue>.<topic ID>`
(default prefix `messaging-consumers`; a fully-qualified `projects/<p>/topics/<id>` name contributes
only its ID, because `/` is illegal in a subscription ID) — because a Pub/Sub subscription name is
**project-global**: the old single shared default attached a second topic to the first topic's
subscription, so one topic's handler consumed the other's messages with no log, and the RPC channel
of one run attached to the previous run's. A caller-supplied `queue` is used verbatim, so competing
consumers of one topic keep sharing a subscription.

The broker creates a subscription when it is absent. When it already exists, the broker reads which
topic it is bound to and refuses one bound elsewhere with `PubSubSubscriptionBoundElsewhereError`
naming the subscription, its topic and the requested topic — pass a distinct `queue`, or delete the
subscription. Pub/Sub reserves no character in a name, so unlike Kafka's colon the `.` separator is
not recoverable by splitting. A derived or supplied name over 255 characters is refused at
`subscribe()`. Topics must already exist; the broker creates none.

### Pub/Sub retries and dead letters

Since 0.14.0 a failing Pub/Sub handler is retried with a delay by default (`consumerRetry`), as on
RabbitMQ and Redis Streams. Pub/Sub has no per-message delay, so the broker sets the subscription's
own policies when it creates a subscription:

| Option                      | Default           | Mapping                                                                                                                                                                                                                                     |
| --------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `consumerRetry.delaysMs`    | `[10000, 600000]` | `retryPolicy`: the first entry is the minimum backoff, the last the maximum; one or two nondecreasing entries, each 0 to 600,000 ms                                                                                                         |
| `consumerRetry.maxAttempts` | `5`               | `deadLetterPolicy.maxDeliveryAttempts`, 5 to 100, used only with `deadLetterTopic`                                                                                                                                                          |
| `consumerRetry.isRetryable` | absent            | `false` forwards the message to `deadLetterTopic` with `setu-dead-letter-reason: not-retryable` and acks it once the forward is published (always bounded at 15,000 ms, even with `publishTimeoutMs: 0`); refused without `deadLetterTopic` |
| `deadLetterTopic`           | absent            | `deadLetterPolicy.deadLetterTopic`; without it a failing message is redelivered without limit, and `connect()` warns once                                                                                                                   |
| `consumerRetry`             | enabled           | `false` restores the immediate nack; a `deadLetterTopic` is then ignored, with one warning                                                                                                                                                  |

The policies apply only when the broker **creates** the subscription. An existing subscription keeps
its settings; when they differ from the configured ones, the broker warns once naming it. A
subscription created before 0.14.0 therefore keeps having no retry policy until the operator changes
it. Granting the publisher role on `deadLetterTopic` and the subscriber role on the subscription to
the Pub/Sub service account is the operator's step, as Google documents.

When the broker creates a subscription with a dead-letter policy:

- a `deadLetterTopic` that does not exist makes that `subscribe()` reject with
  `PubSubDeadLetterTopicMissingError` (Pub/Sub itself refuses the create; the SDK error is the
  `cause`); for a declared subscription, `app.start()` fails;
- a `deadLetterTopic` with no subscription is warned about once: dead letters are lost unless the
  topic has a subscription or message retention enabled;
- when that check cannot read the topic, a permission refusal is logged once at `info` (the check
  needs `pubsub.topics.get`, which `roles/pubsub.subscriber` lacks; `roles/pubsub.viewer` on the
  topic has it) and any other failure warns once; the subscribe continues either way.

Attaching to an existing subscription, a `fanOut` subscription and a service that only publishes run
no check. A custom `IPubSubTransport` must report `created` from `open` for the check to run.

On a broker with `enableMessageOrdering`, handlers run one at a time per ordering key (see
[What `orderingKey` promises](#what-orderingkey-promises)). Pub/Sub counts every nack as a delivery
attempt, so with a `deadLetterTopic` the later messages of a failing key spend attempts too and can
be dead-lettered with it. A key resumes on the first redelivery of any tracked held-back message, so
a later message can run while the failed one still waits for redelivery, before it is dead-lettered.
Order is best effort; `connect()` warns once about this. The broker retains up to 1,000 nacked IDs
per key: the failed message's own ID and the newest held-back ones, evicting the oldest held-back ID
on overflow. It keeps hold-back state for at most 10,000 ordering keys per subscription and forgets
the least recently used idle key beyond that, so keys whose failed message was dead-lettered cannot
grow memory without bound. When the forgotten key failed within the last 11 minutes, its failed
message may still be redelivered (Pub/Sub applies its retry policy best effort, so a later
redelivery is possible too), and that key's next message can run before it; the broker warns once
per subscription when it forgets such a key.

**Stream recovery.** When the client library closes a subscription's stream on a non-retryable
status (a deleted subscription, for example), the broker re-opens it (re-creating it when absent)
after 1, 2, 5, 10 and then every 30 seconds until it succeeds or the broker disconnects. While any
subscription is closed, the broker reports unreachable, so the messaging health indicator is `down`.
The closure and the recovery are each logged once.

On Pub/Sub, a subscription create failing with gRPC code 5 throws `PubSubTopicMissingError` naming
the source topic and subscription and advising creation of the topic. The original error is on
`cause`. A configured missing dead-letter topic still takes precedence as
`PubSubDeadLetterTopicMissingError`; an inconclusive check names that topic as another possible
cause. Topic inspection uses a 1500 ms bound with SDK retries disabled; attachment failures keep
their original error.

### Service Bus retries

| Service Bus option   | Default | Meaning                                                                                                              |
| -------------------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `publishTimeoutMs`   | `15000` | Whole send, including SDK retries; `0` disables. Expiry aborts the SDK signal and throws `PublishTimeoutError` (504) |
| `maxConcurrentCalls` | `1`     | Integer 1–1000 on application subscriptions, including realtime fan-out; reply inboxes stay at 1                     |

A receive-side transport outage makes a consume-only service not-ready. Only outages with source
`receive` count; settlement errors do not. A successful publish, a delivered application or
reply-inbox message, or a positive management probe restores reachability. To keep this dependency
out of readiness, use `HealthPlugin({ readiness: { exclude: ['messaging'] } })`.

Send outages throw `BackendOutcomeUnknownError` (504), because a retried send may already have
arrived. Classification checks refusal codes `UnauthorizedAccess`, `MessagingEntityNotFound`,
`MessagingEntityDisabled`, `MessageSizeExceeded` and `QuotaExceeded` before `retryable`, so even an
SDK `UnauthorizedAccess` with `retryable: true` is returned unchanged and does not mark the data
plane down. An `AggregateError` whose last inner error has one of these refusal codes stays a
refusal; every other aggregate is an outage, even with a final `SessionLockLost` and
`retryable: false`. For non-aggregate errors, outages are `retryable: true`, codes
`ServiceCommunicationProblem`, `ServiceTimeout` or `ServiceBusy`, and socket codes `ECONNREFUSED`,
`ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `EPIPE`, `ENOTFOUND` and `EAI_AGAIN`. The
fallback applies only when `code` and `retryable` are undefined and `statusCode` is not a number.
Status-only errors with a numeric `statusCode` are returned unchanged without changing reachability
evidence. Publish deadline expiry is `PublishTimeoutError` (504).

Since 0.14.0 a failing Service Bus handler is retried with a delay by default. The broker holds the
message for the delay while the SDK renews its lock, then abandons it; on the final attempt, or when
`isRetryable` returns `false`, it dead-letters it with reason `setu-attempts-exhausted` or
`setu-not-retryable`.

| Option                      | Default                       | Rule                                                                                                                                   |
| --------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `consumerRetry.maxAttempts` | `5`                           | Lowered, with one warning, to the subscription's `maxDeliveryCount` when that is smaller                                               |
| `consumerRetry.delaysMs`    | `[1000, 5000, 30000, 120000]` | Nondecreasing, each at least 1 ms; later attempts reuse the last; a delay of 240,000 ms or more is refused (the lock renews for 300 s) |
| `consumerRetry`             | enabled                       | `false` restores the immediate abandon                                                                                                 |

The attempt number is the message's `deliveryCount` plus one (the count starts at 0). A hold never
outlives the lock budget: when less than the delay remains of 300 s minus a 60 s margin, the message
is abandoned at once with one warning. `unsubscribe()` and `disconnect()` abandon held messages at
once. At `maxConcurrentCalls: 1` a failing message holds its subscription for the sum of its delays
(about 156 s at the defaults). A retry hold occupies one slot: set concurrency above 1 for
throughput, allowing later messages (including realtime frames) to run first. Reading
`maxDeliveryCount` needs the admin connection.

### Publish bounds

The network broker arms — Kafka, GCP Pub/Sub, RabbitMQ, Redis Streams, NATS and Service Bus — bound
each transport publish at `publishTimeoutMs` (default 15000 ms, `0` unbounded), including RPC
requests/replies and outbox relay publishes. The Pub/Sub terminal dead-letter forward is always
bounded at 15,000 ms, even with `0`. A value outside 0–2147483647, `NaN` or Infinity throws
`RangeError` at plugin and broker construction.

An expired publish rejects with the exported `PublishTimeoutError`, which carries the published
topic and the configured bound as the readonly fields `topic` and `timeoutMs`:

```typescript
import type { IMessageBroker } from '@setu-ts/common';
import { PublishTimeoutError } from '@setu-ts/messaging-plugin';

declare const broker: IMessageBroker;

try {
  await broker.publish('orders', { id: 'o-1' });
} catch (error) {
  if (!(error instanceof PublishTimeoutError)) throw error;
  // Not acknowledged within error.timeoutMs; the message may still be delivered.
  console.warn(`publish to ${error.topic} unconfirmed after ${error.timeoutMs} ms`);
}
```

<!-- version:history -->

The timeout does not cancel the transport or prove the message was dropped, so account for possible
delivery before retrying. The Kafka, Pub/Sub and RabbitMQ message texts are unchanged from before,
so a caller matching on the text keeps working. On Redis Streams the bound covers the publish's
`XADD` only; consumer reads are unaffected. On NATS it is passed to the client as its own publish
`timeout` and held by the framework's deadline as well; before 0.11.0 the NATS bound was the
client's fixed 5 s. Configure a longer bound for slow brokers, or `0` for an unbounded wait (the
previous behaviour on Redis Streams).

`publishTimeoutMs: 0` removes only this plugin's bound. An injected node-redis client wrapped in
`fromNodeRedis` (the generated `nodeRedisClient(url)`) still applies the adapter's own
`commandTimeoutMs`, 15000 ms by default, so its `XADD` rejects with `Command timed out` after 15 s.
For a longer or unbounded wait on node-redis, raise that bound too:
`fromNodeRedis(factory, { commandTimeoutMs: 0 })`.

**What the client receives (M131a).** `PublishTimeoutError` answers `504 Gateway Timeout` with the
detail "The backend did not answer; the request may have been applied." On Redis Streams a driver
failure is classified the same way. A refusal before any send — a refused or unresolvable
connection, a closed or offline client, ioredis with its offline queue switched off — means the
message was not sent: `BackendUnavailableError` from `@setu-ts/common`, `503` with "The request was
not applied.". A lost connection (`MaxRetriesPerRequestError`, "Connection is closed.", a reset) or
an expired bound (`Command timed out`) answers `BackendOutcomeUnknownError`, `504`, in every case:
the message may already be stored, because ioredis rejects commands already sent with these errors
and both drivers write a command queued while disconnected as soon as a socket opens. A stopped
Redis therefore answers `504` once the retry budget or the bound runs out, except node-redis's first
refused connect, which is a `503`. A client that retries a `504` should send an idempotency key.
Both are exported by `@setu-ts/common` and keep the driver error as `cause` for the log; it is never
served. Any other driver error is rethrown unchanged and answers a masked `500`.

### Kafka consumer groups

When `queue` is not supplied, each subscription's consumer group is derived per topic —
`<defaultQueue>:<topic>` — because members of one Kafka group must subscribe the same topics: shared
groups collapse to empty assignments and stop delivering entirely. A caller-supplied `queue` names
the group itself, so competing consumers of one topic keep load-balancing.

The separator is a colon rather than a hyphen so the derivation cannot collide. A Kafka topic name
may not contain `:` (the broker refuses one at creation), while a group id may, so the
`(defaultQueue, topic)` pair is recoverable by splitting at the last colon. With a hyphen,
`defaultQueue: 'orders-eu'` + topic `created` and `defaultQueue: 'orders'` + topic `eu-created` both
produce `orders-eu-created`, putting two differently-subscribed consumers into one group and
restoring the empty-assignment failure this derivation exists to prevent.

A new group with no committed partition offsets captures the topic high watermarks during
`subscribe()`, before `run()`. On its first group join each member seeks only its assigned,
still-uncommitted partitions to the minimum start offset advertised by the current members. A
message published after `subscribe()` resolves on any member is delivered to the group, including
when several members first start together; nothing published before the first member’s `subscribe()`
is replayed. `subscribe()` returns without waiting for the join. A group with any committed offset
captures nothing; committed partitions and subsequent joins are left untouched. A member handles and
commits nothing until that first-join decision has settled, and heartbeats the group while it waits.
kafkajs applies a seek only at the next fetch, so a page the seek makes stale (one fetched before
the decision on a partition the decision rewinds) is dropped unhandled and uncommitted, and the seek
replays it from the start offset; any other page fetched meanwhile is handled once the decision
settles. A member that stops before the seek takes effect therefore loses no message, and the rewind
delivers no message twice. Ordinary Kafka redelivery after failures or rebalances keeps its
at-least-once contract.

**Group members are trusted.** The minimum is taken over what every current member advertises, so
any client able to join the group can move a new group's start earlier, which replays history to it;
it can never move the start later. Kafka authorizes joining a group with Read on the group alone,
while committing offsets also needs Read on the topic, so where group and topic ACLs are split a
principal that cannot commit the group's offsets (and cannot read the topic) can still make a new
group replay the topic's retained history. The lowering is not logged. Restrict group membership
(Kafka Read ACLs on the group, not only on the topic) where replay matters. Advertisements are keyed
by topic, member metadata above 64 KiB is skipped, and an offset longer than 19 digits is refused;
only the first refusal per subscription is logged.

This requires an admin-capable factory and a loadable `kafkajs` module. With an injected factory,
the module is tried once at `connect()` for the round-robin wrapper and metadata codec. If absent,
each member seeks to its own watermark, so concurrent first starts can miss messages. Without
`admin()` the step is skipped and kafkajs latest-offset behavior retains its start-position window.
A member that crashes between subscribing and joining takes its start offsets with it. Admin or
metadata failures warn once per subscription with topic and group (falling back to `logger.error`);
bad member metadata is skipped individually while other usable snapshots still contribute to the
minimum. Admin or seek failures leave affected partitions with latest-offset behavior.

### Kafka topics

The broker creates no topic. On a broker with `auto.create.topics.enable` (Kafka's default), the
metadata request that creates a topic answers `UNKNOWN_TOPIC_OR_PARTITION` — measured on Kafka 4.0
in KRaft mode — and kafkajs does not retry that answer, so a subscription to a topic that did not
exist yet used to die at boot with a raw `KafkaJSProtocolError` naming no topic. `subscribe()` now
retries that one error with exponential backoff within `retry` (kafkajs's defaults: 5 retries from
300 ms, about 9 s in all), and the next attempt finds the new topic. When the topic is still unknown
after the budget — a broker that does not auto-create — it rejects with `KafkaTopicUnavailableError`
naming the topic and the consumer group; `retry: { retries: 0 }` names it at once. Pre-create the
topic, or enable auto-creation.

`retry` is also forwarded to `new Kafka({ retry })` for kafkajs's own retries, unless a `client` is
injected. A consumer's `run()` can reject — kafkajs's crash handler rethrows a disconnect that fails
— and the broker reports that through the logger instead of letting it become an unhandled
rejection.

A consumer that crashes with an error kafkajs would retry is restarted by the broker, after the
crash's own `retryTime`, else `retry.initialRetryTime`, else 300 ms — read the way kafkajs's own
restart reads them, so `initialRetryTime: 0` waits 300 ms rather than restarting at once. The
`retry` read is `KafkaOptions.retry`, not an injected client's own. The broker declines kafkajs's
restart in favour of its own so that stopping can always reach the restarted consumer.

Stopping releases every consumer: `disconnect()` and `unsubscribe()` cancel a scheduled restart,
wait up to 10 s for an in-flight group join to settle, then disconnect the consumer. A join still
pending at 10 s is not disconnected under — that neither stops a join that later succeeds nor
returns before kafkajs's pending JoinGroup is answered — so the release returns and the consumer is
disconnected the moment its join settles or fails. Until then the process stays alive, and a record
delivered in that window is left uncommitted for the group to redeliver. On a broker with Kafka's
default `group.initial.rebalance.delay.ms` (3 s), stopping an application moments after it started
takes a few seconds.

## Fan-out subscriptions

`subscribe(topic, handler, { fanOut: true })` asks for a subscription that receives every message
published after it subscribed, independently of every other subscriber, including other instances of
the same service. It is not durable: it is removed on `unsubscribe()`, and messages published while
it does not exist are not kept for it. A broker that honoured the request returns a subscription
with `fanOut: true`; check that marker when fan-out matters, because a broker that does not know the
option ignores it. `fanOut` with `queue` is refused with a `RangeError`.

| Broker            | Consumer created                                                                                                                                     | Left behind by a crash, and who removes it       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `'memory'`        | the in-process subscriber list                                                                                                                       | nothing                                          |
| `'rabbitmq'`      | an exclusive auto-delete queue                                                                                                                       | nothing                                          |
| `'nats'`          | an ephemeral consumer delivering new messages only                                                                                                   | the server, after 5 idle minutes                 |
| `'kafka'`         | a consumer group `<defaultQueue>-fanout-<uuid>` joining at the end of each partition                                                                 | Kafka, after `offsets.retention.minutes`         |
| `'redis-streams'` | a plain `XREAD` reader with no consumer group, starting after the stream's last entry at `subscribe()`                                               | nothing (no server-side state)                   |
| `'pubsub'`        | a subscription `<defaultQueue>-fanout-<uuid>` with 600 s retention and a one-day idle expiry, the configured retry backoff and no dead-letter policy | Pub/Sub, after one idle day                      |
| `'service-bus'`   | a subscription `<defaultQueue cut to 30>-fanout-<12 hex>` (at most 50 characters), auto-deleted after 5 idle minutes                                 | Service Bus, after 5 idle minutes                |
| `'custom'`        | the injected broker's own `subscribe`, options passed through                                                                                        | the injected broker's; it sets the marker itself |

`WorkersBroker` (Cloudflare) returns no marker, so a caller that needs fan-out there must use
something else (the realtime backplane uses its Durable Object transport).

Per-broker limits:

- **Redis Streams.** A fan-out reader has no pending list: a handler failure is logged once per
  failure and the message is not redelivered, and `consumerRetry` does not apply to it. It skips
  messages only when the stream was trimmed past its last read id (`MAXLEN`). It needs `xread` and
  `xrevrange` on the client: `ioredis` and `fromNodeRedis` provide both; an injected client
  implementing `IRedisStreamsClient` without them is refused at the fan-out `subscribe()` with a
  `TypeError` naming the missing method (add both methods to the client; other subscriptions are
  unaffected).
- **Service Bus.** Creating and deleting the subscription needs the `Manage` right; a refusal is
  logged as such. A failed delete on close is logged and left to the 5-minute idle deletion. A
  receive-side outage longer than that idle lifetime can expire the subscription. When its receiver
  reports `MessagingEntityNotFound`, the broker retires it and recreates the same per-instance
  subscription and receiver, so delivery resumes. Recovery retries every second through receive
  outages and transient administration failures (408, 429, most 5xx, a request that got no answer,
  or a create that does not answer within 5 seconds), and when a receiver open finds the recreated
  subscription missing again. Each cleanup step it waits on (abandoning held deliveries, then the
  old receiver's close, and the delete after a failed open) is bounded at 5 seconds; past it, a
  warning naming that step is logged once per subscription and recovery continues; `unsubscribe()`
  and `disconnect()` also stop waiting for such a close after 5 seconds. Its first failure logs one
  warning; any other failure, such as 401, 403, a 404 on a create or a missing `Manage` right, stops
  recovery for that subscription. Copies published while the subscription is missing are lost;
  recovery does not replay them. Transient receive errors and durable competing subscriptions do not
  trigger this recreation.
- **Pub/Sub.** A failed delete on close is logged and left to the one-day idle expiry.
- **NATS.** A stream provisioned with the work-queue retention policy refuses a second consumer on a
  subject, so a fan-out subscribe there fails.

`respond()` ignores `fanOut` and warns once: responders get the broker's queue-less delivery: on
RabbitMQ and memory every responder receives each request and the first reply wins; Kafka, NATS,
Redis Streams, Pub/Sub and Service Bus already share a default group, so responders compete there.
Pass `queue` to choose the group responders compete in. `onIntegrationEvent` with `inbox` refuses
`fanOut` with a `RangeError`, because the inbox would drop it. A declarative subscription that asked
for `fanOut` and got no marker back warns once.

## Batch consumption

`subscribeBatch(topic, handler, options)` delivers messages in batches: the handler receives
`readonly BatchMessage<T>[]` — each entry the payload plus its own `metadata` — and settlement is
per batch. Resolving acknowledges every message; a throw fails every message through that broker's
existing retry and dead-letter path. One poison message fails its whole batch.

```typescript
import { BatchConsumptionUnsupportedError } from '@setu-ts/common';
import type { IMessageBroker } from '@setu-ts/common';

declare const broker: IMessageBroker;
declare function processOrder(order: { id: string }): Promise<void>;

if (broker.subscribeBatch === undefined) {
  throw new BatchConsumptionUnsupportedError('orders broker');
}

await broker.subscribeBatch<{ id: string }>(
  'orders.created',
  async (batch) => {
    for (const entry of batch) await processOrder(entry.message);
  },
  { maxSize: 500, maxWaitMs: 2_000 },
);
```

`maxSize` (1–1000, default 100) caps the messages per batch. A delivery larger than `maxSize` is
split by `chunkBatch`, so 250 messages reach the handler as 100 + 100 + 50 at the default bound.
`maxWaitMs` accepts 1–60000 (default 1000). NATS requires at least 1000 ms for its fetch expiry.
Out-of-range bounds throw `RangeError`.

Every built-in broker implements it — natively where the client batches (Kafka `eachBatch`, Redis
Streams `XREADGROUP COUNT`, NATS `fetch`, Service Bus `receiveMessages`, the Workers platform batch)
and by accumulation under `maxWaitMs` for RabbitMQ (its batch subscription gets its own channel with
prefetch `maxSize`, leaving other consumers' prefetch untouched), Pub/Sub (a serial flush; batches
carry no per-key ordering) and memory. These accumulators make a full batch ready immediately and a
partial batch ready when the wait bound passes. Handlers on the same subscription run serially. NATS
and Service Bus batch receive loops retry after transient errors. NATS recreates its consumer.
Service Bus retries on the same receiver. On the Workers broker wrangler's `max_batch_size` (at
most 100) and `max_batch_timeout` (at most 60 s) bound the wait there, and a topic with a batch
subscriber delivers its publishes only to batch subscribers. On the other brokers a batch
subscription is one more consumer and does not take the topic away from its per-message subscribers.

Ingress behaviours run once per batch with `kind: 'messaging-batch'`, the array as the payload and
no `headers` member. A custom broker without the method is refused by the plugin's wrapper with
`BatchConsumptionUnsupportedError` — never a silent per-message fallback. An
[idempotency-plugin](https://github.com/setu-ts/setu-ts/tree/main/packages/idempotency-plugin)
allow-listed topic delivered as a batch is refused with a plain `Error` naming the topic: a batch
envelope carries no per-message idempotency key. Consume it per message, or take it off the
allow-list.

## Request-reply

`request()` / `respond()` carry correlation inside a message envelope over each broker's ordinary
`publish`/`subscribe`. Correlation is carried in the message envelope independently of transport
headers.

RPC rides a channel derived from the topic, so it never collides with plain pub/sub: a
`subscribe('orders', …)` consumer never sees a request envelope, and a `publish('orders', …)` is
never consumed by a responder on `'orders'`.

Each broker decides what its reply inbox is. The four whose topics are cheap mint a fresh
per-instance one. **Kafka** cannot — a topic there is a durable, partitioned cluster resource — so
it reads a shared `replyTopic` (default `'messaging.replies'`) under a consumer group unique to each
instance:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    MessagingPlugin({
      broker: 'kafka',
      brokers: ['localhost:9092'],
      replyTopic: 'orders.replies', // must already exist; the broker creates no topics
    }),
  ],
});
```

Every instance reads every reply on that topic and discards the ones it did not originate, so give a
high-traffic service its own `replyTopic` to bound the fan-out.

`RequestTimeoutError` and `RemoteHandlerError` are exported for `instanceof` handling. With
`errorHandler`, they answer 504 (`Gateway Timeout`) and 502 (`Bad Gateway`) respectively. On the
built-in brokers, `timeoutMs` counts from the `request()` call, so it also bounds opening the reply
inbox and publishing; `disconnect()` rejects a request still waiting for its inbox.
`RequestTimeoutError.topic` and `.timeoutMs` name the request and its bound when created by the
broker. The fixed timeout detail says the request may have been handled; the remote error text stays
on `remoteMessage` and is never served in the response body.

Service Bus reply subscriptions use `autoDeleteOnIdleMs: 300000` (five idle minutes) so a crashed
requester leaves no permanent inbox. A live receiver keeps it active, but a receive-side outage
longer than that idle lifetime can expire it. A receive report of `MessagingEntityNotFound`, or a
send confirming that the shared reply topic is missing, invalidates the local cached inbox. The next
request recreates it once the shared reply topic exists; when the topic itself is missing the
request fails with `ReplyInboxUnavailableError` when the refusal arrives within `timeoutMs` (a later
one surfaces as `RequestTimeoutError`), because the broker creates no topics. Requests already in
flight may still time out. A request whose inbox is retired while it opens waits for the next one,
and is refused after three in a row. `disconnect()` waits at most 5 s for reply-inbox cleanup still
in flight, then logs one warning and continues; an inbox open that answers later is still closed.
Transient receive errors retain the inbox, and clean shutdown still deletes it.
`MessagingNotSupportedError` is also still exported but **deprecated** — it existed for the Kafka
broker's former refusal and no broker throws it now.

## Writing a custom broker

`CustomMessagingOptions.instance` accepts `ICustomMessageBroker`, extending `IMessageBroker` with
optional `publishWithHeaders(topic, message, headers, options?)` and
`requestWithHeaders(topic, request, headers, options?)`. These are framework-owned trace headers,
including `traceparent` and `tracestate`; deliver them through `MessageMetadata.headers` on
`subscribe`, so the consumer span joins the producer's trace. Caller options are always validated
first, including reserved-header refusal, even if the instance implements the internal adapter
members. Without a header member the wrapper calls `publish` or `request`; it warns once when
non-empty trace headers would be dropped.

```typescript
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import type { ICustomMessageBroker } from '@setu-ts/messaging-plugin';
import type { IPlugin } from '@setu-ts/common';

export function messagingFor(instance: ICustomMessageBroker): IPlugin {
  return MessagingPlugin({ broker: 'custom', instance });
}
```

The instance owns RPC correlation and reply cleanup, and must implement `request` and `respond`. An
optional `isHealthy()` feeds the wrapper's boolean reachability; without it health is unknown. The
wrapper tracks connection lifecycle (or calls an existing `isReady` through its owner). `subscribe`
receives every option, including `fanOut`: return `ISubscription.fanOut: true` only when every
subscribing instance receives a copy. The wrapper calls `subscribe`, not an internal
`subscribeWithHeaders`; it derives health from `isHealthy`, not an internal `reachability`.

## Trace propagation

With `TelemetryPlugin` registered and tracing enabled, every first-party broker sends W3C
`traceparent` with published messages and reads it on delivery. The plugin creates `publish <topic>`
producer and `receive <topic>` consumer spans. `MessageMetadata.headers` is always an object for the
first-party transports (`{}` when the message has no headers); custom brokers retain their own
metadata behavior. An injected NATS client must supply `headersFactory` to construct NATS headers.

## Message identity

Every first-party broker populates `MessageMetadata.messageId` and `.timestamp` from what its
transport actually assigns — read the delivered metadata, not a per-broker guess:

| `broker`          | `messageId`                                  | `timestamp`                                |
| ----------------- | -------------------------------------------- | ------------------------------------------ |
| `'memory'`        | `runtime.uuid()`                             | publish time (`runtime.now()`)             |
| `'redis-streams'` | stream entry id                              | entry timestamp                            |
| `'rabbitmq'`      | `properties.messageId` / assigned on publish | `properties.timestamp`                     |
| `'nats'`          | JetStream stream sequence                    | `info.timestampNanos` (server assign time) |
| `'kafka'`         | `partition:offset`                           | record timestamp                           |
| `'pubsub'`        | platform `message.id`                        | platform `message.publishTime`             |
| `'service-bus'`   | platform `message.messageId`                 | platform `message.enqueuedTimeUtc`         |

An absent member means the transport carried none — never "the adapter did not look" (M90d / X28-4
closed the two cloud brokers that were not reading what their platforms assign). A consumer reading
`metadata.messageId` for de-duplication on an at-least-once transport gets a value on every
first-party broker.

## Integration events

The transport primitives above carry any payload; an integration event is the **contract** layer on
top of them. `defineIntegrationEvent` names an event, versions it, and pairs it with a parser;
`publishIntegrationEvent` and `onIntegrationEvent` put a portable envelope on the wire and take it
off again. No `IMessageBroker` method changes, no broker adapter is rewritten, and no capability
token is added: the envelope is **payload data**, the whole `message` argument to `publish`, because
payload is the one channel every broker arm carries while headers are not universally available.

The envelope's fields:

| Field              | Type        | Present always? | Meaning                                                          |
| ------------------ | ----------- | --------------- | ---------------------------------------------------------------- |
| `id`               | `string`    | yes             | Producer-assigned event identity (`runtime.uuid()`)              |
| `type`             | `string`    | yes             | The contract's semantic event name                               |
| `version`          | `number`    | yes             | The contract version                                             |
| `occurredAt`       | `string`    | yes             | Publish time, ISO-8601 (`new Date(runtime.now()).toISOString()`) |
| `data`             | the payload | yes             | The event payload, carried verbatim                              |
| `correlationId`    | `string`    | optional        | ID of the causal chain root                                      |
| `causationId`      | `string`    | optional        | ID of the directly causing event                                 |
| `aggregateId`      | `string`    | optional        | ID of the aggregate the event concerns                           |
| `aggregateVersion` | `number`    | optional        | Version of the aggregate the event concerns                      |

`occurredAt` is an ISO-8601 **string**, not a `Date`: a payload round-trips through the serializer's
`JSON.parse` on every transport, so a `Date` would arrive at the consumer as a string regardless of
what the producer put in. The string is the honest type. `correlationId`, `causationId` and
`aggregateId` are strings; `aggregateVersion` is the only number, and it must be FINITE, because
JSON serialization maps `NaN`/`Infinity` to `null` — a non-finite one would arrive as `null`. Each
is checked on both sides: refused at the producer, and refused as a `malformed` rejection at the
consumer.

**Publish options.** `publishIntegrationEvent` takes the same `PublishOptions` as `broker.publish`
as an optional sixth argument (after the causal metadata), with two defaults of its own:
`deduplicationId` defaults to the envelope `id`, so re-publishing the same envelope is de-duplicated
where the broker supports it; and `orderingKey` comes from the caller, else from an optional
`orderingKey: (envelope) => string | undefined` selector on the definition, else none. The selector
runs only when the caller supplied no key; if it throws or returns a value the rules refuse, the
publish rejects.

One definition serves both directions — the producer reads its `type`/`version`/`topic`, the
consumer the same three plus `parse`:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import {
  defineIntegrationEvent,
  MessagingPlugin,
  onIntegrationEvent,
  publishIntegrationEvent,
} from '@setu-ts/messaging-plugin';
import { CAPABILITIES, type IMessageBroker, type IRuntimeServices } from '@setu-ts/common';

// Your application's own work — a stand-in so this example compiles as written.
declare function provisionOrder(orderId: string): Promise<void>;

const orderPlaced = defineIntegrationEvent<{ orderId: string }>({
  type: 'orders.placed',
  version: 1,
  topic: 'orders.placed.v1', // MUST end with `.v${version}` — enforced at definition time
  // `parse` is the payload validation boundary, and it runs on a value that has
  // crossed a process. A bare `value as T` is a compile-time assertion that
  // checks NOTHING at runtime, so a wrong payload would reach the handler typed
  // as if it were right. Narrow it for real:
  parse: (value) => {
    const candidate = value as { orderId?: unknown };
    if (typeof candidate?.orderId !== 'string') {
      throw new TypeError('orderPlaced: "orderId" must be a string');
    }
    return { orderId: candidate.orderId };
  },
});

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    LoggerPlugin(),
    MessagingPlugin({
      subscriptions: [
        // Consumer: the handler receives the PARSED payload, the envelope, and
        // the transport metadata. A malformed envelope never reaches it.
        onIntegrationEvent(
          orderPlaced,
          async (payload) => {
            await provisionOrder(payload.orderId);
          },
          { queue: 'billing' },
        ),
      ],
    }),
  ],
});

await app.start();

const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);

await publishIntegrationEvent(runtime, broker, orderPlaced, { orderId: '123' });
```

### Correlation propagation

A handler that publishes the next event derives the causal fields from the envelope it was handed —
`causedBy` is the whole chain-root rule, extracted so no handler copies it by hand. This is an
application-level causal chain carried in the payload; it is a different thing from the W3C
`traceparent` the telemetry layer propagates in transport headers (see
[Trace propagation](#trace-propagation)), and neither replaces the other.

```typescript
import {
  causedBy,
  defineIntegrationEvent,
  publishIntegrationEvent,
} from '@setu-ts/messaging-plugin';
import type { IntegrationEventEnvelope } from '@setu-ts/messaging-plugin';
import { CAPABILITIES, type IMessageBroker, type IRuntimeServices } from '@setu-ts/common';

const orderCharged = defineIntegrationEvent<{ orderId: string }>({
  type: 'orders.charged',
  version: 1,
  topic: 'orders.charged.v1',
  parse: (value) => value as { orderId: string }, // terse here; validate for real (see above)
});

// Inside a handler: the consumed envelope's correlationId (or its own id,
// when it is the chain root) plus its id as the direct cause.
async function charge(
  runtime: IRuntimeServices,
  broker: IMessageBroker,
  consumed: IntegrationEventEnvelope<{ orderId: string }>,
): Promise<void> {
  await publishIntegrationEvent(runtime, broker, orderCharged, consumed.data, {
    ...causedBy(consumed),
  });
}

declare const runtime: IRuntimeServices;
declare const broker: IMessageBroker;
declare const consumed: IntegrationEventEnvelope<{ orderId: string }>;
await charge(runtime, broker, consumed);
```

### The versioned-topic rollout policy

Each incompatible version owns a **distinct topic** whose name ends in `.v<version>`, and the
factory enforces this rather than documenting it: `defineIntegrationEvent` refuses a `topic` that
does not end with the exact string `.v${version}`, at definition time — at module load, loudly, with
the expected suffix named. A version bump with an unchanged topic is precisely the change that
breaks every deployed consumer, and no type checker can see it.

Consumers subscribe explicitly to every version they support, one definition per topic, so they
never receive and reject an unsupported version from a shared topic. A producer rolls forward by
**dual-publishing** both topics until every required consumer has deployed onto the new one, then
stops the old publication after the agreed migration window:

```typescript
import { defineIntegrationEvent, publishIntegrationEvent } from '@setu-ts/messaging-plugin';
import { CAPABILITIES, type IMessageBroker, type IRuntimeServices } from '@setu-ts/common';

const ordersPlacedV1 = defineIntegrationEvent<{ orderId: string }>({
  type: 'orders.placed',
  version: 1,
  topic: 'orders.placed.v1',
  parse: (value) => value as { orderId: string }, // terse here; validate for real (see above)
});

const ordersPlacedV2 = defineIntegrationEvent<{ orderId: string; totalCents: number }>({
  type: 'orders.placed',
  version: 2,
  topic: 'orders.placed.v2',
  parse: (value) => value as { orderId: string; totalCents: number }, // terse; validate for real
});

// The migration window: both topics are published; the v1 publication stops
// only after every required consumer has deployed onto v2.
async function publishBoth(
  runtime: IRuntimeServices,
  broker: IMessageBroker,
  order: { orderId: string; totalCents: number },
): Promise<void> {
  await publishIntegrationEvent(runtime, broker, ordersPlacedV1, { orderId: order.orderId });
  await publishIntegrationEvent(runtime, broker, ordersPlacedV2, order);
}

declare const runtime: IRuntimeServices;
declare const broker: IMessageBroker;
await publishBoth(runtime, broker, { orderId: '123', totalCents: 9900 });
```

The suffix guard locks out a topic that predates this policy — a live `orders.created` with no
version suffix cannot be expressed as a definition. The raw `broker.publish` / `broker.subscribe`
surface is unchanged and remains the documented route for such a topic.

During the window, a consumer subscribed to **both** versions applies each business event twice:
each version is its own publish, so each carries its own envelope id, and the inbox key includes the
topic, so the inbox cannot see them as duplicates. Either subscribe a consumer to one version only
for the window, or de-duplicate in the handler by a business key, or by the envelope's
`aggregateId` + `aggregateVersion`.

### What the publisher does NOT do

`publishIntegrationEvent` never runs `parse`. The parser is a narrowing function `unknown → T`, and
a realistic one (a schema with defaults, coercion, or stripping) returns a different object than it
was given — running it on publish would silently change what the producer asked to send. The honest
consequence: a producer **can** publish a payload its own consumers reject, and that surfaces at the
consumer as a `reason: 'parse'` rejection. What the consumer parses is the value after a JSON round
trip, which the producer's call never saw.

### Rejections

`onIntegrationEvent`'s wrapper validates the delivered envelope structurally, checks `type` and
`version` for exact equality, and runs `parse` — all before the application handler runs. A refusal
throws `IntegrationEventRejectedError`, discriminated by `reason`:

| `reason`           | Fault                                                                      |
| ------------------ | -------------------------------------------------------------------------- |
| `malformed`        | Not an object, or a mandatory field missing or of the wrong primitive type |
| `type-mismatch`    | The envelope's `type` differs from the definition                          |
| `version-mismatch` | The envelope's `version` differs from the definition                       |
| `parse`            | The definition's parser threw (carried as `cause`)                         |

Unknown EXTRA envelope fields are accepted and forwarded — a producer on a later framework version
may add a field this build does not know about, and refusing it would make every additive envelope
change a coordinated deployment. Payload strictness is the parser's job, where the application owns
the policy.

A payload of `undefined` is refused at the producer: `JSON.stringify` drops a key whose value is
`undefined`, so such an event would publish cleanly and then arrive with no `data` at all, and every
consumer would refuse it as malformed — silently, on a composition with no logger. A payloadless
integration event publishes `null`. For the same reason a non-finite `aggregateVersion` (which
serializes to `null`) is refused, and on the consumer side a present
`correlationId`/`causationId`/`aggregateId` must be a string, a present `aggregateVersion` a finite
number, and `occurredAt` a real ISO-8601 instant — otherwise the envelope's declared types would be
a lie one hop before `causedBy` copies `correlationId` into the next event.

`occurredAt` must be an ISO-8601 instant in the interoperable RFC 3339 profile — a full date, a time
to at least seconds, and an explicit `Z` or a numeric offset (`2026-01-01T00:00:00Z`,
`2026-01-01T00:00:00.000Z`, `2026-01-01T00:00:00+05:30`). A date-only value, an RFC 2822 date, or a
zone-LESS timestamp is refused: `Date.parse` accepts all three, and the zone-less form is read in
each engine's own local time — measured, `2026-01-01T00:00:00` becomes `2025-12-31T18:30:00.000Z` on
a `+05:30` host — so one event would mean a different instant on every consumer.

The rejection follows the broker's OWN failure path, and that path differs per arm — it is not a
retry guarantee. RabbitMQ durable groups now send deterministic rejections directly to `Q.dead` and
log the failure; private queues, reply inboxes and `consumerRetry: false` retain nack with requeue
disabled (operator DLX if configured, otherwise discard). NATS naks, which redelivers while the
stream retains the message, and (since PR #287) also logs it. The in-memory broker reports through
`onDispatchError` and drops. Because a rejection here is deterministic — the same envelope fails the
same way on every delivery — redelivery cannot resolve it, so a dead-letter queue rather than a
retry is where a refused event is inspected. The error's `message` carries the whole diagnostic
(reason, topic, expected against observed), because the in-memory default composition logs exactly
`error.message` through the application's logger; the structured fields serve an `instanceof` branch
on a path that surfaces the error object, such as a dead-letter consumer or a bespoke sink on the
[`'custom'` broker arm](#options).

### Behaviour ordering

When `MessagingPlugin({ behaviors })` is configured, the ingress behaviour chain runs **before** the
integration-event wrapper, so `IngressContext.payload` is the raw envelope and never the parsed
payload. That ordering is deliberate: a behaviour that short-circuits (a tenant guard, an auth
check) must be able to refuse a message without the framework parsing it first, and a behaviour
reading `envelope.correlationId` off the raw object is doing something useful. A behaviour therefore
cannot depend on `payload` being the parsed `T`.

**The dispatch consumer identity.** Every behaviour also sees `IngressContext.consumer` — the
identity of the subscription the message was dispatched to. A subscription created with a `queue`
carries that queue name; a queue-less subscription gets a per-process `subscription:<prefix>:<n>`.
It is always present for a broker-delivered message, so a behaviour may key per-consumer state on it
— the
[`idempotentIngress()`](https://github.com/setu-ts/setu-ts/tree/main/packages/idempotency-plugin)
behaviour uses it so two subscribers on one topic each run once. On a topic you make idempotent,
pass `queue` to `subscribe` (together with your broker's competing-consumer configuration) so a
redelivery reaches the SAME consumer identity; a queue-less subscription's identity is per process,
so on a broker whose queue-less default is a shared group a redelivery to another replica is not
de-duplicated.

### Mapping a local domain event to an integration event

Mapping a fact an aggregate recorded (see
[`@setu-ts/events-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/events-plugin))
onto a published integration event is APPLICATION policy, written out explicitly — no framework path
performs it. Two traps get named: `event.type` is the domain fact's name and deliberately NOT the
integration `type` (the contract owns its own `type`/`version` pair, so refactoring an internal
class name cannot break the wire), and `event.occurredOn` is when the fact HAPPENED while the
envelope's `occurredAt` is set at publish time — different instants, never conflated.

```typescript
import { createDomainEvents } from '@setu-ts/events-plugin';
import { defineIntegrationEvent, publishIntegrationEvent } from '@setu-ts/messaging-plugin';
import {
  CAPABILITIES,
  type IDomainEvent,
  type IMessageBroker,
  type IRuntimeServices,
} from '@setu-ts/common';

const orderPlaced = defineIntegrationEvent<{ orderId: string }>({
  type: 'orders.placed',
  version: 1,
  topic: 'orders.placed.v1',
  parse: (value) => value as { orderId: string }, // terse here; validate for real (see above)
});

// The facts an aggregate recorded locally, read at the application boundary.
const events = createDomainEvents();

// The contract's own parser is the narrowing step for the payload; the causal
// fields come from the domain fact.
function metadataFor(event: IDomainEvent): {
  causationId: string;
  aggregateId?: string;
  aggregateVersion?: number;
} {
  const metadata: { causationId: string; aggregateId?: string; aggregateVersion?: number } = {
    causationId: event.id,
  };
  if (event.aggregateId !== undefined) metadata.aggregateId = event.aggregateId;
  if (event.version !== undefined) metadata.aggregateVersion = event.version;
  return metadata;
}

async function publishPending(runtime: IRuntimeServices, broker: IMessageBroker): Promise<void> {
  for (const event of events.pending()) {
    await publishIntegrationEvent(runtime, broker, orderPlaced, orderPlaced.parse(event.data), {
      ...metadataFor(event),
    });
  }
}

declare const runtime: IRuntimeServices;
declare const broker: IMessageBroker;
await publishPending(runtime, broker);
events.clear(); // after the application's own confirmed dispatch policy
```

Publishing this way says nothing about any consumer finishing: as [Publish timing](#publish-timing)
documents, a transport accepting a publish resolves on dispatch hand-off, not on handler completion.

## Transactional outbox

A service that changes its own data and announces the change must do both or neither. The outbox
writes an integration event as a ROW in the same database transaction as the business change,
through your own unit of work, and a relay publishes the persisted rows afterwards. If the
transaction rolls back, no row exists and nothing is ever published; if it commits, the event is
published even when the process dies before the relay runs.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import {
  createDatabaseOutboxStore,
  DatabasePlugin,
  type IDatabaseService,
} from '@setu-ts/database-plugin';
import { defineIntegrationEvent, type IOutbox, MessagingPlugin } from '@setu-ts/messaging-plugin';

const orderPlaced = defineIntegrationEvent<{ orderId: string }>({
  type: 'orders.placed',
  version: 1,
  topic: 'orders.placed.v1',
  parse: (value) => value as { orderId: string },
  // Rows of one ordering key are relayed in write order (see "The promise").
  orderingKey: (envelope) => envelope.data.orderId,
});

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SchedulerPlugin(), // runs the relay every `relay.intervalMs`
    DatabasePlugin({ type: 'memory' }),
    MessagingPlugin({ outbox: { store: createDatabaseOutboxStore() } }),
  ],
});
await app.start();

const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
const outbox = app.services.get<IOutbox>(CAPABILITIES.OUTBOX);

await db.transaction(async (uow) => {
  await uow.getRepository('Order').create({ id: 'o-1', total: 42 });
  // The SAME unit of work: the row commits or rolls back with the order.
  await outbox.write(
    uow,
    orderPlaced,
    { orderId: 'o-1' },
    {
      metadata: { aggregateId: 'o-1', aggregateVersion: 1 },
    },
  );
});
// Request a sweep after the transaction commits, avoiding up to intervalMs of waiting.
outbox.dispatch();
```

`MessagingPlugin({ outbox })` registers an `IOutbox` under `CAPABILITIES.OUTBOX` (`outbox.<name>`
for a named instance) and an `outbox` health indicator. At `onInit` it resolves the store, runs its
`verify()` (a backend that cannot serve an outbox fails `start()` by name), and schedules the relay
(`outbox-relay`) and the retention purge (`outbox-purge`) on `CAPABILITIES.SCHEDULER`. With the
default `relay.schedule: true` and no scheduler registered, `start()` rejects
`OutboxRelayUnscheduledError`.

| Member                                      | What it does                                                                                                                                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write(scope, definition, payload, input?)` | Builds the envelope (id, ordering key and deduplication id fixed NOW) and appends the row through `scope`. Resolves the envelope id; every refusal is a rejection                                                           |
| `dispatch()`                                | Requests a sweep without waiting: coalesced (one running, one follow-up), never throws, a no-op once closing                                                                                                                |
| `sweep()`                                   | Runs or joins a sweep and resolves its `OutboxSweepResult`                                                                                                                                                                  |
| `purge()`                                   | Deletes settled rows older than `retainSentMs`                                                                                                                                                                              |
| `release(id, action, { tenantId? })`        | Returns a `failed` row to `pending` (`'retry'`) or settles it unpublished (`'discard'`); refuses a bad id (`'invalid-id'`, 400), an absent row (404) or a non-failed row (409) with the status-hinted `OutboxRowStateError` |

`write` uses ONE implementation of the publish precedence with `publishIntegrationEvent`: the
caller's `orderingKey` beats the definition's selector, and `deduplicationId` defaults to the
envelope id, so every re-send of a row carries the same deduplication id. An envelope larger than
`maxEnvelopeBytes` (default 262 144 UTF-8 bytes) is refused with `OutboxEnvelopeTooLargeError`
INSIDE the transaction, so the business write rolls back with it rather than committing a row that
could never be sent. A `write` before `onInit` completes rejects `OutboxNotReadyError`.

### The promise

At-least-once delivery of every committed row. At most one relay holds a row's claim at a time,
provided the relays' wall clocks agree within `relay.maxClockSkewMs`. A relay starts publishing only
while its claim leaves room for the publish, status write and clock skew. Any number of relays keep
per-key order among FIRST publishes, provided rows of one key commit in write order and the writers'
clocks agree. Delivery order is what the broker gives it (see
[What `orderingKey` promises](#what-orderingkey-promises)); consumers compare `aggregateVersion`.

Never exactly once: a repeat carries the same envelope and deduplication id, which a consumer inbox
absorbs. Two windows remain: a relay can pause AFTER the fence check and resume after its lease; and
a publish the broker accepts after it was abandoned can arrive late. Those repeats can arrive out of
order. A relay paused past its claim BEFORE the fence check publishes nothing.

The ordering limit is measured, not theoretical. On real PostgreSQL 16, transaction A wrote its row
and stayed open while B wrote and committed; the relay published B; then A committed. The relay
published A on its next tick — a watermark relay (`id > lastSeen` or `createdAt > lastSeen`) would
never have published A at all, which is why the relay reads the PENDING set rather than a watermark
— but B, written second, was published first, because it committed first. A relay can order only the
rows it can see. Clock skew is the cross-replica version of the same limit: a row's position is
taken from its writer's clock, clamped per process, so two writers whose clocks disagree interleave
by clock rather than by real time.

| Crash or fault                                       | Outcome                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| before commit                                        | nothing written, nothing published                                                                         |
| after commit, before any sweep                       | the next sweep publishes it                                                                                |
| the process stops mid-batch                          | marked rows stay sent; an unmarked row is republished after its claim expires; the rest follow in order    |
| after publish, before the status write               | republished after claim expiry, up to `claimLeaseMs + maxClockSkewMs`, with the same envelope id           |
| the status write rejects after a successful publish  | key blocked and sweep ended; republished after claim expiry                                                |
| the failure write rejects                            | no attempt recorded; retried after claim expiry                                                            |
| a publish times out and the broker accepts it late   | failure recorded and retried after backoff; two copies with one deduplication id                           |
| the application stops mid-sweep                      | drain awaits the sweep; a publish failure while closing writes no attempt and keeps the claim until expiry |
| a relay pauses past its claim before the fence check | fenced; publishes nothing                                                                                  |
| during purge                                         | deleted rows stay deleted; the rest are purged at the next interval                                        |

The mid-batch and after-publish rows are driven against real PostgreSQL with real RabbitMQ 4 and
real Redis Streams in `test/integration/outbox-real.test.ts`.

### Backends

Use `createDatabaseOutboxStore()` from `@setu-ts/database-plugin` (any `IOutboxStore` works — see
[A custom store](#a-custom-store)). Its `verify()` refuses a backend that cannot serve the relay at
startup with `OutboxStoreUnavailableError`, naming the reason:

| Backend  | Requirement                                                                                                         | Driven in this repository against            |
| -------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| memory   | none — single process only                                                                                          | the unit suite                               |
| Drizzle  | the outbox table exists and is registered in `drizzleTables`                                                        | real PostgreSQL 16                           |
| Prisma   | the table exists and the model is in the generated client                                                           | not driven (unverified)                      |
| D1       | the table exists                                                                                                    | real SQLite (`D1Adapter` over `node:sqlite`) |
| MongoDB  | a replica set; a standalone server is refused (`'mongodb-replica-set'`)                                             | real MongoDB 8 replica set, and a standalone |
| DynamoDB | a GSI `{ partitionKey: 'status', sortKey: 'position' }` with projection `ALL`; refused without (`'dynamodb-index'`) | DynamoDB Local                               |
| Cosmos   | the outbox entity maps to the business container, and its partition-key path is a column the row carries            | the local Cosmos emulator (not in CI)        |
| Bigtable | refused (`'bigtable'`): no secondary index — use a change-data-capture relay                                        | the Bigtable emulator                        |

On DynamoDB the relay's `position > after` page runs as a KEY condition on that GSI
(`status = :pending AND position > :after`, with `kind` as a filter), recorded against DynamoDB
Local, so paging never rescans. A transaction there is one `TransactWriteItems`, at most 100 writes
INCLUDING outbox rows.

**The discriminator.** Every row carries `kind: 'setu-outbox'`; every read, count, transition and
purge requires it, and a lookup by id treats a row of another `kind` as missing. An outbox sharing a
table, collection or container with business documents — Cosmos queries a container as a whole —
never reads, counts, transitions or deletes a business document that happens to carry
`status: 'pending'` or `'sent'`. Driven on the Cosmos emulator with business documents carrying
both.

### Provisioning

No portable migration exists (`DatabaseService.migrate()` always rejects), so create the table
yourself. PostgreSQL (the exact file the real suite applies):

```sql
CREATE TABLE setu_outbox (
  id            text    PRIMARY KEY,
  kind          text    NOT NULL,
  topic         text    NOT NULL,
  envelope      text    NOT NULL,
  options       text    NOT NULL,
  ordering_key  text,
  tenant_id     text,
  traceparent   text,
  baggage       text,
  position      text    NOT NULL,
  created_at    bigint  NOT NULL,
  status        text    NOT NULL,
  attempts      integer NOT NULL,
  available_at  bigint  NOT NULL,
  claim_version bigint  NOT NULL,
  lease_until   bigint  NOT NULL,
  last_error    text,
  settled_at    bigint,
  sent_by       text
);
CREATE INDEX setu_outbox_relay ON setu_outbox (kind, status, position);
CREATE INDEX setu_outbox_purge ON setu_outbox (kind, status, settled_at);
```

SQLite and Cloudflare D1, where `D1Adapter` uses the field names as column names (the file the D1
test applies):

```sql
CREATE TABLE setu_outbox (
  id          TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL,
  topic       TEXT    NOT NULL,
  envelope    TEXT    NOT NULL,
  options     TEXT    NOT NULL,
  orderingKey TEXT,
  tenantId    TEXT,
  traceparent TEXT,
  baggage     TEXT,
  position    TEXT    NOT NULL,
  createdAt   INTEGER NOT NULL,
  status      TEXT    NOT NULL,
  attempts    INTEGER NOT NULL,
  availableAt INTEGER NOT NULL,
  claimVersion INTEGER NOT NULL,
  leaseUntil  INTEGER NOT NULL,
  lastError   TEXT,
  settledAt   INTEGER,
  sentBy      TEXT
);
CREATE INDEX setu_outbox_relay ON setu_outbox (kind, status, position);
CREATE INDEX setu_outbox_purge ON setu_outbox (kind, status, settledAt);
```

MySQL takes the PostgreSQL columns with `VARCHAR(64)` for `id`, `kind`, `status` and `position` (an
index needs a bounded key) and `TEXT` elsewhere; this repository has no MySQL backend, so that form
is unverified. Keep `position` in a binary or `C` collation-equivalent ordering: it is fixed width
with no separators, so a collation that ignores punctuation cannot reorder it.

The mappings for the other adapters:

```typescript
import { bigint, integer, pgTable, text } from 'drizzle-orm/pg-core';
import { CosmosAdapter, DynamoAdapter, MongoAdapter } from '@setu-ts/database-plugin';

// Drizzle: register this table as `drizzleTables: { Outbox: outbox }`.
export const outbox = pgTable('setu_outbox', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  topic: text('topic').notNull(),
  envelope: text('envelope').notNull(),
  options: text('options').notNull(),
  orderingKey: text('ordering_key'),
  tenantId: text('tenant_id'),
  traceparent: text('traceparent'),
  baggage: text('baggage'),
  position: text('position').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  status: text('status').notNull(),
  attempts: integer('attempts').notNull(),
  availableAt: bigint('available_at', { mode: 'number' }).notNull(),
  claimVersion: bigint('claim_version', { mode: 'number' }).notNull(),
  leaseUntil: bigint('lease_until', { mode: 'number' }).notNull(),
  lastError: text('last_error'),
  settledAt: bigint('settled_at', { mode: 'number' }),
  sentBy: text('sent_by'),
});

// MongoDB (a replica set): the envelope id is the `_id`, stored as a string.
export const mongo = new MongoAdapter({
  url: 'mongodb://127.0.0.1:27017/?replicaSet=rs0',
  database: 'shop',
  collections: { Outbox: { collection: 'outbox', idType: 'raw' } },
});

// DynamoDB: a table keyed by `id`, and the GSI the relay pages through.
export const dynamo = new DynamoAdapter({
  region: 'eu-west-1',
  entities: {
    Outbox: {
      table: 'outbox',
      partitionKey: 'id',
      indexes: { 'by-status-position': { partitionKey: 'status', sortKey: 'position' } },
    },
  },
});

// Cosmos: the outbox shares the business CONTAINER and partition-key path, so
// one batch carries the business write and the row. Write with `tenantId`.
export const cosmos = new CosmosAdapter({
  endpoint: 'https://shop.documents.azure.com:443/',
  key: '…',
  database: 'shop',
  containers: {
    Order: { container: 'orders', partitionKey: 'tenantId' },
    Outbox: { container: 'orders', partitionKey: 'tenantId' },
  },
});
```

MongoDB indexes, for the relay and the purge:

```js
db.outbox.createIndex({ kind: 1, status: 1, position: 1 });
db.outbox.createIndex({ kind: 1, status: 1, settledAt: 1 });
```

The DynamoDB table needs `id` as its hash key and the GSI `by-status-position` (hash `status`, range
`position`, both `S`) with `"Projection": { "ProjectionType": "ALL" }` — a narrower projection is
not detected by `verify()`. A Prisma model maps the PostgreSQL columns with `@map`
(`orderingKey String? @map("ordering_key")`, `createdAt BigInt @map("created_at")`, …) and
`@@map("setu_outbox")`. Prisma Client returns a `BigInt` column as a JS `bigint`; the bridge
converts every integer column it reads to a number. A value too large for a safe integer stays too
large after conversion, so the relay still refuses it as `invalid-row` in `claimVersion` and
`leaseUntil`. The Prisma path is not driven in this repository.

### The relay

Without `outbox.dispatch()` after the transaction resolves, a committed row waits up to
`relay.intervalMs` (default 1000 ms) for a scheduled sweep. Every sweep is limited by `publishLimit`
(default 100), and rows run serially: claim, publish, then mark. A full sweep with zero failures
starts a follow-up, including with `relay.schedule: false` after `dispatch()`. Follow-ups yield
through `runtime.setTimeout(..., 0)`, so event-loop timers can run between batches. During a backlog
the relay runs back-to-back until it drains; throughput is bounded by the serial cost of a row. The
extra store work is one claim and one mark per delivered row, the cost of delivering the backlog.
There is no switch or tuning option for this chain; `publishLimit` caps each sweep and `intervalMs`
spaces scheduled sweeps, but neither throttles the chain. A sweep with any failure is never followed
up; retry backoff still applies. Closing stops the chain.

The first full sweep warns `outbox relay is at its sweep budget` with `publishLimit` and
`intervalMs`; the first failure-free completed lap logs `outbox relay caught up` at info. A sweep
with failures neither starts nor clears that warning episode.

The relay walks the pending set in LAPS, keyset-paged on `position`, examining rows one at a time. A
failed row, a row in retry backoff, a row held by another relay, or a row whose status write failed
BLOCKS its ordering key for the rest of the lap, so a later row of the same key is never published
first; an unkeyed row is never blocked. Two budgets per sweep keep a stuck key from starving others:
`scanLimit` (rows examined, default 1000) and `publishLimit` (publishes, default 100); the lap
carries across sweeps, so the scan moves past a blocked key's rows and reaches an unblocked key
behind them.

A publish failure is retried with backoff (`baseBackoffMs` doubled per attempt up to
`maxBackoffMs`); after `maxAttempts` (default 10) the row becomes `failed`. A row that cannot be
decoded — its envelope is not JSON, too large or carries another id; its options are longer than any
the outbox writes, fail validation or disagree with its `orderingKey` column; or its topic is empty,
over 255 bytes or carries a control character — is `failed` at once with `lastError: 'invalid-row'`.
Invalid claim fields also become `failed`: a stored version must be an integer in
`[0, Number.MAX_SAFE_INTEGER - 1]`, and a lease must be a nonnegative safe integer no farther than
`now + 3 660 000` ms. This global horizon accepts other replicas' longer leases during a rollout.
`MAX_SAFE_INTEGER` is exhausted and never incremented; `MAX_SAFE_INTEGER - 1` is claimed normally.
`markInvalid` preserves attempts, clears the lease and writes `invalid-row`. Either kind of failed
row blocks its key until an operator calls `release`.

**`release` carries no built-in authorization.** It is an operator capability: gate the route that
calls it. `'retry'` returns the row to `pending` with zero attempts and `leaseUntil: 0`, keeping
`claimVersion`; `'discard'` settles it without publishing (and the purge deletes it later). A
release takes effect at the relay's next lap.

**One deadline per sweep.** `relay.sweepDeadlineMs` (default 30 000), on the monotonic clock, bounds
the whole sweep and purge, EXCEPT that the status write settling an already-invoked publish runs to
its own `storeTimeoutMs` even when a pause has exhausted the budget: a sweep that overran by a pause
can outlive the deadline by at most one `storeTimeoutMs`, and the shutdown drain that waits for it
is bounded by the same amount. Each publish and store call has its own bound (default 5 000 each). A
row starts only while `publishTimeoutMs + 2 × storeTimeoutMs` fits: the claim, publish and status
write reserve 15 000 ms by default, leaving the first 15 000 ms for row starts. Construction
requires `publishTimeoutMs + 2 × storeTimeoutMs < sweepDeadlineMs`; equality is refused naming all
three options.

**Several relays may sweep one store.** Each row is claimed through an atomic compare-and-set on
`claimVersion`, incrementing it once and recording `leaseUntil`. Another relay waits until
`now ≥ leaseUntil + maxClockSkewMs`; every status write, including immediate deletion, requires the
held version. `relay.claimLeaseMs` defaults to 30 000 (integer 1–3 600 000) and must cover
`publishTimeoutMs + 2 × storeTimeoutMs + maxClockSkewMs`. `relay.maxClockSkewMs` defaults to 5 000
(integer 0–60 000); zero assumes perfectly agreeing clocks and is unsafe across hosts.

A shared scheduler lock saves redundant scans: without it each replica scans every interval.
`dispatch()` runs outside the lock. The former `sweepDeadlineMs ≤ distributedLock.ttlMs − 10 000`
rule no longer bears on correctness. Claims use the same protocol on every supported backend; the
bridge refuses sources without native conditional writes.

The overlap kinds are `fenced` (the pre-publish check refused an expired claim), `claim-lost` (a
status write found another version) and `duplicate` (`markSent` found the row already sent, or
`markFailure` did after the relay's publish timed out — the copy may have duplicated). A settlement
answer is recorded even when it arrives after the call's own bound or the sweep deadline; a relay
paused inside its publish or at a settlement write (`markSent` or `markFailure`) may also report the
`store-write-failing` health reason for that sweep. Any kind, including a dispatch sweep, adds the
health reason `relay-overlap` inside the configured window. Losing at CLAIM time is ordinary
contention and has no shipped signal. `retainSentMs: 0` disables only `duplicate`; `fenced` and
`claim-lost` still work. `sentBy` remains an operator diagnostic, and is absent from transition
outcomes.

On DynamoDB a stale GSI page cannot cause a publish: the claim's conditional write checks the latest
base item. This follows AWS's documented model and is exercised against DynamoDB Local, not the
service.

On shutdown the relay drains in an `onShutdown` hook, before any `onClose` hook closes the broker or
the database: the jobs are removed, `dispatch()` becomes a no-op, and the in-flight sweep finishes
within its deadline plus, when a pause made it overrun, one `storeTimeoutMs`. A failure caused by
the application stopping is never counted against `maxAttempts`.

**RabbitMQ: a row is sent only when a queue took it.** Since 0.14.0 the relay publishes with
`mandatory`, so a message no queue is bound for comes back, the publish rejects with
`UnroutableMessageError` (naming the topic and routing key, never the payload), and the row is
retried and, after `maxAttempts`, marked `failed`, instead of being marked `sent`. Bind the queue
before the rows are relayed, or `release` failed rows once it exists. Ordinary `publish()` calls are
unchanged. This needs publisher confirms: with an injected connection that has no
`createConfirmChannel` (with return listeners), the outbox refuses to start with
`OutboxPublisherConfirmsRequiredError`; a connection from `amqplib`'s `connect()` always has one.
Consumers never see the internal header the relay uses to match a returned message.

### Tenancy

**Column isolation:** one `store`; `write(…, { tenantId })` records the tenant in the row, blocking
keys include it (one tenant's poisoned row never blocks another tenant's key of the same value), and
the relay sweeps every tenant together. **Database per tenant:** `stores: { [tenantId]: entry }`
(typically `createDatabaseOutboxStore({ database: '<name>' })`); `write` and `release` select the
store by `tenantId` and reject `OutboxUnknownTenantError` for an absent or unknown one. `store` and
`stores` together are a compile error.

**The store must read the database your unit of work writes to — a caller obligation the outbox
cannot check**, because a unit of work carries no database identity. A per-tenant store for ANOTHER
tenant, or a `createDatabaseOutboxStore({ database })` naming a different connection than the
transaction's, puts the row in the transaction's database where the selected store's relay never
looks: it is relayed under the wrong tenant if that database has its own relay, and never if it does
not. The tenant is never a published header: an event that needs its tenant carries it in the
payload.

### Retention

`purge()` runs on its own interval, `purgeIntervalMs` (default 60 000), never per sweep, and deletes
`sent` and `discarded` rows whose `settledAt` is older than `retainSentMs` (default 7 days), at most
`purgeBatch` (default 100) per status per run. Settled rows hold event payloads, which may be
personal data — set `retainSentMs` to what your retention policy allows. `retainSentMs: 0` deletes a
row at mark-sent (and disables only `duplicate` detection). `failed` rows are never purged: they
block their key until released. On DynamoDB the purge is a `status`-partition query with `settledAt`
as a filter, which READS (and bills for) every settled item it passes over; `purgeIntervalMs` bounds
how often.

### Trust

**Protect the outbox table like the broker credentials.** The relay publishes whatever a row says:
its topic, envelope and options. Rows are re-validated on every read — size, id, options, ordering
key and topic format — and a row failing any check is `invalid-row`, never published; but a VALID
row edited to name another topic is published there. Anyone with write access to the table can
therefore publish under this service's broker identity, which is a stronger capability than the
broker's own trust boundary assumes.

A failed row's `lastError` column holds the broker's error message, with control characters removed
and cut to 1 024 characters. A broker may quote part of the message it refused in that text, so the
column can carry payload data: it is covered by the same protection as the rest of the table.

**Startup is bounded.** Each store's `verify()` runs under `relay.storeTimeoutMs` (default 5 000). A
database that accepts the connection and never answers fails `start()` with
`OutboxStoreVerifyTimeoutError` instead of waiting on the driver's own timeout, which `pg` does not
set by default.

### Health and metrics

The `outbox` indicator reads the store's counts through a cached, bounded probe (5 s TTL, 2 s
bound): `down` when the store does not answer, otherwise `up` with `data.reasons` from a fixed
vocabulary, else `up`. `data` carries counts, ages in ms and the last local sweep's counts — never a
tenant id, ordering key, topic or error text.

| Reason                | Source                                                                                                       | Scope                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------ |
| `oldest-pending-age`  | the oldest pending row is older than `health.degradedAfterMs` (default 60 s)                                 | cluster-wide (the store) |
| `failed-rows`         | the failed count is above zero                                                                               | cluster-wide             |
| `failed-scan-cap`     | the failed count reaches `relay.maxFailedScan`, so a lap's blocked set is incomplete                         | cluster-wide             |
| `blocked-key-cap`     | this instance's current or last completed lap overflowed its 10 000-key blocked set                          | this instance            |
| `store-write-failing` | this instance's last sweep ended on a store call that was rejected or did not answer within `storeTimeoutMs` | this instance            |
| `relay-overlap`       | this instance observed `fenced`, `claim-lost` or `duplicate` inside `health.overlapWindowMs`                 | this instance            |

A replica that never wins the scheduler's slot never sweeps, so it reports none of the per-instance
reasons. With `CAPABILITIES.METRICS` registered the outbox adds counters `outbox_published_total`,
`outbox_publish_failures_total`, `outbox_poisoned_total` (labelled `topic`, capped at 100 distinct
values then `other`) and `outbox_overlaps_total` (`kind`: `fenced`, `claim-lost`, `duplicate`), and
gauges `outbox_pending_rows` and `outbox_oldest_pending_seconds`, each labelled `outbox` with the
instance's token. **The two gauges are written only when the health indicator reads the store** —
they are as fresh as the last `/health` poll, and stale if nothing polls it.

### Trace continuity

`write` stores the active `traceparent` and the allowlisted `baggage`, which the relay restores; it
publishes each row inside an `outbox relay <topic>` span whose parent is that stored context, so
request → relay → publish → receive is one trace even though the sweep runs later, from a clean
context. A row with no valid `traceparent` — written outside a span, or edited — gets a ROOT relay
span (`SpanOptions.root`), never the span of whatever request happened to dispatch the sweep. Both
are driven against the real OpenTelemetry SDK in `test/integration/outbox-trace-real.test.ts`. The
relay span is active only when a context manager is registered (`TelemetryPlugin`'s
`contextPropagation`, on by default); without one the producer span is a root. A custom broker
without the framework-header channel — `WorkersBroker` today — drops the producer's `traceparent`,
so the consumer cannot continue the trace.

### Cloudflare Workers

Workers has no scheduler (`SchedulerPlugin` refuses to start there): set
`relay: { schedule: false }`, hand `waitUntil` to `background` so a `dispatch()`ed sweep survives
the response, and drive the relay and the purge from Cron Triggers. The outbox table is a D1 table
through `D1Adapter`:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createDatabaseOutboxStore, DatabasePlugin } from '@setu-ts/database-plugin';
import {
  createScheduledHandler,
  D1Adapter,
  type ID1Database,
  type IScheduledController,
  WorkersCron,
} from '@setu-ts/cloudflare-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IOutbox } from '@setu-ts/messaging-plugin';

// From `cloudflare:workers` in a real Worker.
declare const env: { readonly DB: ID1Database };
declare function waitUntil(promise: Promise<unknown>): void;

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin({
      type: 'custom',
      adapter: new D1Adapter(env.DB, { tables: { Outbox: { table: 'setu_outbox' } } }),
    }),
    MessagingPlugin({
      outbox: {
        store: createDatabaseOutboxStore(),
        relay: { schedule: false },
        background: waitUntil,
      },
    }),
  ],
});
await app.start();
const outbox = app.services.get<IOutbox>(CAPABILITIES.OUTBOX);

const cron = new WorkersCron()
  .on('* * * * *', async () => {
    await outbox.sweep();
  })
  .on('0 * * * *', async () => {
    await outbox.purge();
  });

export function scheduled(controller: IScheduledController): Promise<void> {
  return createScheduledHandler(cron)(controller);
}
```

Cron Triggers fire at most once a minute, so call `outbox.dispatch()` after each transaction for
latency and keep the cron for reliability. This composition is driven at unit level (the shipped
`D1Adapter` over real SQLite, `WorkersCron` and `createScheduledHandler`) in
`test/integration/outbox-workers.test.ts`; it has NOT been driven on real workerd.

### A custom store

Any `IOutboxStore` from `@setu-ts/common` can back the outbox — an instance or a `RegistryFactory`.
It must keep the bridge's contract: `append` writes inside the caller's scope; `scanPending` returns
`pending` rows of its own kind in `position` order, strictly after the cursor, without filtering on
`availableAt`; every transition atomically requires the discriminator and expected status; `claim`
also compares the read version and increments it, while `markSent`/`markFailure` require the held
version and answer `claim-lost` on a version miss; `markInvalid` uses a status-only guard and
preserves attempts; `purge` deletes only settled rows older than the cutoff; `verify` rejects when
the backend cannot serve the relay; and every method rejects rather than throwing synchronously.

## Consumer inbox

At-least-once delivery means duplicates by design: an outbox relay that crashes after publishing
sends the row again, and every broker redelivers after a lost acknowledgement. The inbox records
each event a consumer applied, keyed by `(consumer, topic, envelope id)`, in the SAME database
transaction as the handler's own writes. A duplicate delivery is acknowledged without running the
handler; a handler that fails leaves no record, so the redelivery runs it again. A dual-published
version pair is not deduplicated — each version's publish mints its own envelope id and the key
includes the topic, so a consumer subscribed to both versions applies each event twice.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import {
  createDatabaseInboxStore,
  DatabasePlugin,
  type IUnitOfWork,
} from '@setu-ts/database-plugin';
import {
  defineIntegrationEvent,
  MessagingPlugin,
  onIntegrationEvent,
} from '@setu-ts/messaging-plugin';

const personHired = defineIntegrationEvent<{ personId: string }>({
  type: 'people.hired',
  version: 1,
  topic: 'people.hired.v1',
  parse: (value) => value as { personId: string },
});

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    SchedulerPlugin(), // runs the retention purge
    DatabasePlugin({ type: 'memory' }),
    MessagingPlugin({
      inbox: { store: createDatabaseInboxStore() },
      subscriptions: [
        onIntegrationEvent(
          personHired,
          // The fourth argument is the inbox transaction's unit of work: write
          // through it, and the writes commit with the inbox marker or not at all.
          async (payload, _envelope, _metadata, uow: IUnitOfWork) => {
            await uow.getRepository('PayrollRecord').create({ id: payload.personId });
          },
          { inbox: { consumer: 'payroll' } },
        ),
      ],
    }),
  ],
});
await app.start();
```

With `inbox`, `onIntegrationEvent` returns a `RegistryFactory` rather than a
`SubscriptionDefinition` — still a valid `subscriptions` entry, resolved at `onInit` after the store
is verified. A plain subscription without `inbox` is unchanged. To subscribe imperatively, call the
factory with a registry at or after `onInit`:
`const d = onIntegrationEvent(def, handler, { inbox })(ctx.services); await broker.subscribe(d.topic, d.handler, d.options);`.

`MessagingPlugin({ inbox })` registers an `IInbox` under `CAPABILITIES.INBOX` (`inbox.<name>` for a
named instance; an inbox subscription names it with `inbox.instance`) and an `inbox` health
indicator. At `onInit` it resolves the store, runs its `verify()` (an unusable backend fails
`start()` by name), and schedules the retention purge (`inbox-purge`) on `CAPABILITIES.SCHEDULER`;
with no scheduler registered `start()` rejects `InboxPurgeUnscheduledError`, unless
`purge: { schedule: false }` (then call `inbox.purge()` yourself — from a Cron Trigger on Workers).

### The consumer name

`inbox.consumer` is part of the key — with the topic and the envelope id — so it must be the SAME on
every replica and every deployment of the consumer: a name that changes makes every redelivered
event look new. The topic in the key keeps one consumer's topics apart, so an event on one topic
never suppresses an event with the same id on another. Unless you set `queue`, the broker `queue` is
`inbox.` plus 16 hex characters of a 64-bit FNV-1a hash of the consumer and the topic (one queue per
pair, legal on every broker; set `queue` for a readable name). The hash guards against accidental
collisions only, so build neither name from untrusted input. Service Bus creates no subscriptions:
set `queue` explicitly there and create that subscription. A named queue matters because on RabbitMQ
a queue-less subscriber gets a private queue whose failed messages are discarded, which would leave
the inbox nothing to de-duplicate, and a queue shared by two topics hands each handler the other
topic's messages. Two inbox subscriptions with the same consumer name on one topic in one
application are refused with `InboxConsumerConflictError`, because each would skip the other's
events. Across processes this cannot be detected: give each consumer its own name.

### The promise

For one consumer name, the handler's writes through the supplied unit of work are committed at most
once per topic and envelope id while the marker is retained; a delivery after the marker is purged
is processed again. Nothing is promised about effects outside that unit of work, about two processes
using one consumer name with different handlers, or about a database other than the store's. The
inbox is not authentication: anyone who can publish to the topic can still publish a new event.

How it decides: it reads the marker first and acknowledges if one exists; otherwise it opens ONE
transaction, creates the marker FIRST, runs the handler, and commits. A concurrent duplicate loses
that race on the marker's primary key — PostgreSQL blocks the second insert until the first
transaction ends, a MongoDB replica set rejects the loser with a write conflict, and the deferred
backends (memory, D1, DynamoDB) refuse it at commit — and its business writes roll back with it.
After ANY rejection the inbox reads the marker again: present means another delivery handled the
event, so it acknowledges; absent means the handler failed (a duplicate key in your OWN writes
included), and the failure is reported. Both race shapes are driven against real PostgreSQL and a
real MongoDB replica set in `test/integration/inbox-backends-real.test.ts`.

### Effects outside the database

Sending an email or calling a provider cannot join the transaction, and the inbox runs nothing after
the commit — so an effect performed inside the handler is AT LEAST ONCE: if the commit is refused or
the process dies, the effect has already happened and the redelivery runs it again. Choose per
effect:

| Choice                     | How                                                                                                                                                                                                        | Guarantee                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Perform it in the handler  | anywhere in the handler (the default shape)                                                                                                                                                                | at least once                                           |
| Forward a derived key      | pass `JSON.stringify([consumer, topic, envelope.id])` (or a hash of it) as the provider's idempotency key — all three, unambiguously joined, or another topic's event reusing the id is de-duplicated away | once, where the provider de-duplicates                  |
| Claim it before the effect | in the handler, COMMIT your own claim row for the effect in a SEPARATE transaction (not the inbox's unit of work), and skip the effect when the claim already exists                                       | at most once — a crash after the claim loses the effect |

On the backends that defer writes to commit (memory, D1, DynamoDB) the handler runs BEFORE a
concurrent duplicate can be refused, so its outside effects run for both; and DynamoDB's reads are
eventually consistent, so a sequential duplicate inside the consistency window can do the same.

### Failures and parking

Without `maxAttempts` (the default) a handler failure is rethrown and the broker's own budget
applies:

| Broker        | On a handler failure                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| RabbitMQ      | retried and then dead-lettered by `consumerRetry` (a durable named queue — the inbox's default)            |
| Redis Streams | retried and then dead-lettered by `consumerRetry`                                                          |
| Service Bus   | retried and then dead-lettered by `consumerRetry` (since 0.14.0), within the platform's max delivery count |
| Pub/Sub       | retried with the subscription's backoff by `consumerRetry` (since 0.14.0), then its dead-letter policy     |
| NATS          | redelivered without limit — set `maxAttempts`                                                              |
| Kafka         | the partition blocks on the message — set `maxAttempts`                                                    |
| in-memory     | reported and dropped                                                                                       |

With `maxAttempts`, each failure is counted on a separate row OUTSIDE the rolled-back transaction,
and at the limit the delivery is PARKED and acknowledged: its marker becomes `parked` with the
envelope (up to `maxParkedEnvelopeBytes`), so the partition moves on and every redelivery is
skipped. A parse rejection parks at once — redelivery cannot fix it. The count is a lower bound (two
concurrent failures can record one increment), so parking comes one attempt late, never early. On
RabbitMQ, Redis Streams, Service Bus and Pub/Sub (with a `deadLetterTopic`) `consumerRetry` (default
5 attempts) also applies, and whichever budget runs out first wins: set `maxAttempts` at or below
`consumerRetry.maxAttempts`, or set `consumerRetry: false`, or the broker dead-letters the delivery
before it is ever parked. On Service Bus the subscription's platform `maxDeliveryCount` still
applies even with `consumerRetry: false`: set it above the inbox `maxAttempts`. An existing Pub/Sub
subscription's dead-letter policy likewise still applies. With Pub/Sub ordering and a
`deadLetterTopic`, a held-back later message can exhaust its broker delivery budget through nacks
without ever reaching the inbox handler, even with inbox `maxAttempts: 1`. Aligning these budgets
does not guarantee parking for held-back messages. On a backend that defers writes, a concurrent
delivery's park can commit while a sibling's successful transaction is still open; the sibling then
rolls back and acknowledges, and the event ends parked — recoverable through `release('retry')`.

```typescript
import { CAPABILITIES, type IMessageBroker } from '@setu-ts/common';
import type { IInbox } from '@setu-ts/messaging-plugin';

const inbox = app.services.get<IInbox>(CAPABILITIES.INBOX);
const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

for (const parked of await inbox.parked()) {
  // `retry` deletes the parked marker and hands back the stored envelope.
  const { topic, envelope } = await inbox.release(parked.rowId, 'retry');
  // Re-publish WITHOUT a deduplicationId: NATS and Service Bus would drop it
  // inside their de-duplication window.
  if (envelope !== undefined) await broker.publish(topic, envelope);
}
```

`release(rowId, 'discard')` keeps the marker as `discarded` with its envelope cleared, so
redeliveries stay skipped. The inbox never re-runs a handler itself — that would bypass the
messaging behaviour chain. A re-publish reaches every consumer group of the topic: groups using an
inbox skip it, groups without one process it again. `parked()` never returns an envelope, and the
health indicator carries a count only. Parked rows are purged by `retainMs` like every other row,
envelope included, so a parked row does not outlive the window: release or discard a parked delivery
within that window (the `inbox` indicator stays `up` with parked rows in `data.parked` and
`data.reasons`), and `discard` clears one sooner. These are operator capabilities — gate any route
that calls them.

### Backends

Use `createDatabaseInboxStore()` from `@setu-ts/database-plugin` (any `IInboxStore` works — see
[A custom inbox store](#a-custom-inbox-store)). Its `verify()` refuses a backend that cannot serve
the inbox at startup with `InboxStoreUnavailableError`:

| Backend  | Requirement                                                                                                                                | Driven in this repository against            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| memory   | none — single process only                                                                                                                 | the unit and integration suites              |
| Drizzle  | the inbox table exists and is registered in `drizzleTables`                                                                                | real PostgreSQL 16                           |
| Prisma   | the table exists and the model is in the generated client                                                                                  | not driven (unverified)                      |
| D1       | the table exists                                                                                                                           | real SQLite (`D1Adapter` over `node:sqlite`) |
| MongoDB  | a replica set (`'mongodb-standalone'` otherwise); create the collections first — two transactions that each create one implicitly conflict | real MongoDB 8 replica set                   |
| DynamoDB | the purge and the health count `Scan` without a GSI `{ partitionKey: 'status', sortKey: 'updatedAt' }`; add it for a large table           | not driven (unverified)                      |
| Cosmos   | refused (`'cosmos-unsupported'`): a transaction is one partition, and the inbox row cannot share the business partition                    | the adapter class, unit level                |
| Bigtable | refused (`'bigtable-unsupported'`): one row per transaction                                                                                | the Bigtable emulator                        |

Every row carries `kind: 'setu-inbox'`, and every read, count, release and purge requires it, so an
inbox sharing a table or collection with business documents never touches them. Row ids are a
SHA-256 of `(consumer, topic, envelope id)` — 64 hex characters, or 73 for the failure-count row —
whatever id a producer sent; the raw envelope id is stored only when it is a valid publish id (at
most 128 UTF-8 bytes, no control or format characters). Protect the inbox table like the broker
credentials: anyone who can write to it can mark an event handled.

PostgreSQL (the exact file the real suite applies):

```sql
CREATE TABLE setu_inbox (
  id          text    PRIMARY KEY,
  kind        text    NOT NULL,
  consumer    text    NOT NULL,
  topic       text    NOT NULL,
  envelope_id text,
  status      text    NOT NULL,
  attempts    integer NOT NULL,
  updated_at  bigint  NOT NULL,
  last_error  text,
  envelope    text
);
CREATE INDEX setu_inbox_status ON setu_inbox (kind, status, updated_at);
```

SQLite and Cloudflare D1, where `D1Adapter` uses the field names as column names:

```sql
CREATE TABLE setu_inbox (
  id          TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL,
  consumer    TEXT    NOT NULL,
  topic       TEXT    NOT NULL,
  envelopeId  TEXT,
  status      TEXT    NOT NULL,
  attempts    INTEGER NOT NULL,
  updatedAt   INTEGER NOT NULL,
  lastError   TEXT,
  envelope    TEXT
);
CREATE INDEX setu_inbox_status ON setu_inbox (kind, status, updatedAt);
```

### Retention

`retainMs` (default 7 days, at least 60 000) is how long a processed marker is kept. A redelivery
older than that is processed again, so it must exceed the broker's redelivery window plus the
outbox's re-send window (a crashed relay re-sends within its next sweep; an operator's
`release('retry')` of a failed outbox row re-sends a row no consumer has seen). The purge deletes
rows of every status older than the window — `processed`, `discarded` and `parked` markers and
failure-count rows — but each run deletes at most `purge.batch` rows per status (default 100 a
minute), so the table stays within the window only while inflow per status stays below that rate —
raise `purge.batch` or shorten `purge.intervalMs` above it.

### Options

| Option                   | Default  | Meaning                                                        |
| ------------------------ | -------- | -------------------------------------------------------------- |
| `store`                  | required | an `IInboxStore`, or a `RegistryFactory` producing one         |
| `maxAttempts`            | absent   | park after this many handler failures (1–1000)                 |
| `retainMs`               | 7 days   | how long a processed marker is kept (≥ 60 000)                 |
| `storeTimeoutMs`         | 5000     | bound on every store call except the handler's own transaction |
| `maxParkedEnvelopeBytes` | 262 144  | largest envelope stored on a parked marker; `0` stores none    |
| `purge.schedule`         | `true`   | schedule the purge on `CAPABILITIES.SCHEDULER`                 |
| `purge.intervalMs`       | 60 000   | milliseconds between purge runs                                |
| `purge.batch`            | 100      | rows deleted per status per run                                |

Every numeric option must be a finite integer in its range; a violation is refused when
`MessagingPlugin(...)` is called. The handler's transaction is NOT bounded: an abandoned transaction
cannot be cancelled from outside, so the database's own statement and transaction timeouts govern
it.

### A custom inbox store

Any `IInboxStore` from `@setu-ts/common` can back the inbox. It must keep the bridge's contract:
`run` creates the marker FIRST inside one transaction and rolls it back with the work on any
rejection; a second marker with the same id is refused; `find` returns `undefined` for a row of
another `kind`; `recordFailure` writes outside any transaction; `park` answers `'exists'` when a
marker is already present; `parked` never returns the envelope; `release` writes only from `parked`;
`purge` deletes rows of every status, `parked` included, at most `limit` per status; `verify`
rejects when the backend cannot serve the inbox; and every method rejects rather than throwing
synchronously.

## Process managers (sagas)

A saga — a long-running cross-service process with its own state, compensation and timeouts — is not
built: the durable-workflow libraries already do it (see the
[durable-runs guide](https://github.com/setu-ts/setu-ts/blob/main/docs/durable-runs.md)). The recipe
assembles the shipped pieces instead:

- **Once-only handling.** `onIntegrationEvent` with `inbox: { consumer }` creates the inbox marker
  FIRST inside the handler's transaction, so the step's writes commit at most once per delivery even
  across redeliveries; every write goes through the supplied unit of work.
- **State.** The process manager's state lives in an application row written with `updateVersioned`,
  so a duplicated or late delivery cannot write over a newer version.
- **Outgoing commands.** They are written through the transactional outbox, so a command and the
  state advance commit together (see [Transactional outbox](#transactional-outbox)).
- **Timeouts.** A delayed queue job (`AddJobOptions.delayMs`) publishes or compensates when the
  deadline passes. SQS caps delays at 900 seconds and Workers queues at 86400 seconds.

```typescript
import {
  createDatabaseInboxStore,
  updateVersioned,
} from '@setu-ts/database-plugin';
import type { IUnitOfWork } from '@setu-ts/database-plugin';
import {
  defineIntegrationEvent,
  MessagingPlugin,
  onIntegrationEvent,
} from '@setu-ts/messaging-plugin';

declare interface SagaRow {
  readonly id: string;
  readonly step: string;
  readonly version: number;
}

const orderAccepted = defineIntegrationEvent<{ orderId: string }>({
  type: 'orders.accepted',
  version: 1,
  topic: 'orders.accepted.v1',
  parse: (value) => {
    const candidate = value as { orderId?: unknown };
    if (typeof candidate?.orderId !== 'string') {
      throw new TypeError('orderAccepted: "orderId" must be a string');
    }
    return { orderId: candidate.orderId };
  },
});

MessagingPlugin({
  inbox: { store: createDatabaseInboxStore() },
  subscriptions: [
    onIntegrationEvent(
      orderAccepted,
      async (payload, _envelope, _metadata, uow: IUnitOfWork) => {
        // The step's state advances conditionally: a delivery that read a
        // stale version is refused instead of overwriting the newer row.
        const repo = uow.getRepository<SagaRow, string>('Saga');
        const row = await repo.findById(payload.orderId);
        if (row !== null) {
          await updateVersioned(repo, row.id, row.version, { step: 'paid' });
        }
        // Outgoing commands ride the outbox in this same transaction, and a
        // delayed queue job carries the deadline.
      },
      { inbox: { consumer: 'order-process-manager' } },
    ),
  ],
});
```

## Bridging in-process events

`EventsMessagingBridge` forwards selected events from
[`@setu-ts/events-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/events-plugin) onto
the broker:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { EventsMessagingBridge, MessagingPlugin } from '@setu-ts/messaging-plugin';
import { EventsPlugin } from '@setu-ts/events-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    EventsPlugin(),
    MessagingPlugin({ broker: 'memory' }),
    EventsMessagingBridge({ eventTypes: ['user.created', 'user.updated'] }),
  ],
});
```

## Health indicator

Registered under the broker's capability token. Since M70c it reports two signals: the broker's
lifecycle (`isReady()`) and its reachability. A ready-but-unreachable broker is `down` with
`data.reachable: false` — the distinction an operator needs to tell "we never started" from "the
broker restarted under us". An unprobeable broker (e.g. the `custom` arm without `isHealthy`) is
`up` with `data.reachable: 'unknown'`, honestly reporting "we did not check".

| Status | Meaning                                                                                  |
| ------ | ---------------------------------------------------------------------------------------- |
| `up`   | The broker is connected and reachable, or cannot be probed (`reachable` is `'unknown'`). |
| `down` | The broker is not connected, or is connected but unreachable.                            |

`data` reports `{ broker, reachable }`, where `reachable` is `true`, `false`, or `'unknown'`.

**Since M95b** reachability reads the plane the application actually uses. The Service Bus broker
records real publish outcomes (including timeouts), receive outages only from source `receive`, and
delivered application and reply-inbox messages as **data-plane** evidence. `reachability()` consults
it FIRST: a successful publish or delivery resolves `true` for
`ServiceBusOptions.dataPlaneEvidenceMs` (default `5000`); a publish outage or deadline, or a receive
outage, resolves `false` until a successful publish, delivery or positive management probe
contradicts it. Refusal codes take precedence over `retryable`. An `AggregateError` stays a refusal
only when its last inner error has a refusal code; every other aggregate is an outage. See
[Service Bus retries](#service-bus-retries) for the full classification. Refusals stay unchanged and
do not mark the data plane down. **Since M101a** that retained failure is answered at once: the
management probe runs in the background, and only a `true` answer clears the outcome, for the NEXT
read — before, `reachability()` awaited the probe, whose own 2 s bound tied the indicator's, so the
indicator's bound fired first and a recorded outage was reported `up`. A failure inside a window the
indicator has already cached as `up` is reported at the first poll after that 5 s cache expires. The
plane distinction is the substance: the management round trip proves the **management** plane is
reachable — evidence about the data plane, never proof of it — and that gap is what let a stopped
namespace report `up` while every publish threw. Two further changes, and the first has **two
layers** because the health indicator is not the only caller. The indicator wraps every arm's
`reachability()` in its own `createCachedProbe` (5-second TTL, 2-second bound), which is the
universal outer bound: a probe that cannot answer — a **hung** broker, the condition a stopped one
never produces — settles `reachable: 'unknown'` instead of holding `/health` open. `RabbitMqBroker`,
`ServiceBusBroker`, `KafkaBroker` and `GcpPubSubBroker` additionally build their own cached, bounded
probes, which is what `isHealthy()` reads; that inner layer is what protects a **direct** caller,
such as `realtime-backplane-plugin`'s `'messaging'` transport, which resolves the broker itself and
never passes through this indicator. Second, the RabbitMQ probe is a real round trip (a throwaway
channel open/close), replacing the connection-fault flag read that a hung broker never trips.
Residual exposure, stated rather than implied: a deployment whose Service Bus management plane is
unreachable and that has no publish outcome, receive outage or delivery keeps reporting
`reachable: 'unknown'` with status `up` — an operator who needs the signal can publish
synthetically.

A Kafka publish bound covers everything `send()` waits for, including leader election for a topic
the broker auto-creates on first use — measured at over 2 s right after a broker restart — so keep
`publishTimeoutMs` well above that when topics are created on demand.

The Kafka probe uses a second client (`<clientId>-health`) with zero retries, a 1500 ms request
timeout and 1000 ms connection timeout; one probe admin connects at startup and closes at shutdown.
An injected factory supplies `admin({ retry: { retries: 0 } })` with its own timeouts; without
`admin`, Kafka reachability is unknown. A separate group admin connects on the first subscription,
shared across concurrent subscriptions, and closes at shutdown.

| Broker  | Round trip                                                                                 | Stopped                    | Hung                                                   |
| ------- | ------------------------------------------------------------------------------------------ | -------------------------- | ------------------------------------------------------ |
| Kafka   | `describeCluster()` on the dedicated admin                                                 | `false` / `down`           | request timeout or 2 s bound → `undefined` / `unknown` |
| Pub/Sub | `getTopics({ pageSize: 1, autoPaginate: false, gaxOpts: { timeout: 1500, retry: null } })` | gRPC 14 → `false` / `down` | gRPC 4 or 2 s bound → `undefined` / `unknown`          |

Pub/Sub treats any other numeric gRPC code, including 7 (permission denied) and 16
(unauthenticated), as reachable: a publisher-only account need not have `pubsub.topics.list`, and an
authorization response proves the server answered. A failure without a numeric code is `false`.
Unknown reachability still reports `up`; changing readiness for unknown is outside this milestone.

## Baggage on broker and outbox hops

The traced broker propagates allowlisted baggage with trace headers and filters it again at
delivery. Transactional outbox rows can carry the encoded header through relay. Update existing SQL
tables and registered entities before using the new writer. See
[the outbox migration](https://github.com/setu-ts/setu-ts/blob/main/docs/upgrading.md#add-baggage-to-the-transactional-outbox-baggage).

## Exports

| Export                                  | Kind      |
| --------------------------------------- | --------- |
| `adaptPubSubModule`                     | function  |
| `adaptServiceBusModule`                 | function  |
| `causedBy`                              | function  |
| `defineIntegrationEvent`                | function  |
| `EventsMessagingBridge`                 | function  |
| `loadPubSubModule`                      | function  |
| `loadServiceBusModule`                  | function  |
| `MessagingPlugin`                       | function  |
| `onIntegrationEvent`                    | function  |
| `publishIntegrationEvent`               | function  |
| `ChainGateTimeoutError`                 | class     |
| `CloudBrokerUnavailableError`           | class     |
| `GcpPubSubBroker`                       | class     |
| `InboxConsumerConflictError`            | class     |
| `InboxNotConfiguredError`               | class     |
| `InboxNotReadyError`                    | class     |
| `InboxPurgeUnscheduledError`            | class     |
| `InboxRowStateError`                    | class     |
| `InboxStoreVerifyTimeoutError`          | class     |
| `InMemoryBroker`                        | class     |
| `IntegrationEventRejectedError`         | class     |
| `JetStreamStreamError`                  | class     |
| `JetStreamUnavailableError`             | class     |
| `JsonSerializer`                        | class     |
| `KafkaBroker`                           | class     |
| `KafkaTopicUnavailableError`            | class     |
| `MessagingNotSupportedError`            | class     |
| `NatsBroker`                            | class     |
| `NatsConsumerNameCollisionError`        | class     |
| `OutboxEnvelopeTooLargeError`           | class     |
| `OutboxNotReadyError`                   | class     |
| `OutboxPublisherConfirmsRequiredError`  | class     |
| `OutboxRelayUnscheduledError`           | class     |
| `OutboxRowStateError`                   | class     |
| `OutboxStoreVerifyTimeoutError`         | class     |
| `OutboxUnknownTenantError`              | class     |
| `PublishTimeoutError`                   | class     |
| `PubSubDeadLetterTopicMissingError`     | class     |
| `PubSubSubscriptionBoundElsewhereError` | class     |
| `PubSubTopicMissingError`               | class     |
| `RabbitMqBroker`                        | class     |
| `RedisStreamsBroker`                    | class     |
| `RemoteHandlerError`                    | class     |
| `ReplyInboxUnavailableError`            | class     |
| `RequestTimeoutError`                   | class     |
| `ServiceBusBroker`                      | class     |
| `UnroutableMessageError`                | class     |
| `ConsumerRetryOptions`                  | interface |
| `CustomMessagingOptions`                | interface |
| `EventsMessagingBridgeOptions`          | interface |
| `ICustomMessageBroker`                  | interface |
| `IInbox`                                | interface |
| `IMessageBroker`                        | interface |
| `INatsHeaders`                          | interface |
| `InboxOptions`                          | interface |
| `InboxPurgeOptions`                     | interface |
| `InboxReleaseResult`                    | interface |
| `InMemoryBrokerOptions`                 | interface |
| `IntegrationEventDefinition`            | interface |
| `IntegrationEventEnvelope`              | interface |
| `IntegrationEventInboxOptions`          | interface |
| `IntegrationEventMetadata`              | interface |
| `IOutbox`                               | interface |
| `IPubSubSubscription`                   | interface |
| `IPubSubTransport`                      | interface |
| `ISerializer`                           | interface |
| `IServiceBusProcessErrorArgs`           | interface |
| `IServiceBusReceiver`                   | interface |
| `IServiceBusSubscribeOptions`           | interface |
| `IServiceBusSubscription`               | interface |
| `IServiceBusTransport`                  | interface |
| `ISubscription`                         | interface |
| `KafkaMessagingOptions`                 | interface |
| `KafkaOptions`                          | interface |
| `MemoryMessagingOptions`                | interface |
| `MessageMetadata`                       | interface |
| `MessagingCommonOptions`                | interface |
| `NatsMessagingOptions`                  | interface |
| `NatsOptions`                           | interface |
| `OutboxCommonOptions`                   | interface |
| `OutboxHealthOptions`                   | interface |
| `OutboxRelayOptions`                    | interface |
| `OutboxSweepResult`                     | interface |
| `OutboxWriteInput`                      | interface |
| `ParkedInboxEntry`                      | interface |
| `PubSubOptions`                         | interface |
| `PubSubSdkModule`                       | interface |
| `RabbitMqMessagingOptions`              | interface |
| `RabbitMqOptions`                       | interface |
| `RedisStreamsMessagingOptions`          | interface |
| `RedisStreamsOptions`                   | interface |
| `RequestOptions`                        | interface |
| `ServiceBusOptions`                     | interface |
| `ServiceBusRetryOptions`                | interface |
| `ServiceBusSdkModule`                   | interface |
| `SubscribeOptions`                      | interface |
| `SubscriptionDefinition`                | interface |
| `InboxStoreEntry`                       | type      |
| `IntegrationEventHandler`               | type      |
| `IntegrationEventInboxHandler`          | type      |
| `IntegrationEventRejectionReason`       | type      |
| `IntegrationEventSubscribeOptions`      | type      |
| `MessageHandler`                        | type      |
| `MessagingBrokerType`                   | type      |
| `MessagingPluginOptions`                | type      |
| `OutboxOptions`                         | type      |
| `OutboxStoreEntry`                      | type      |
| `PubSubCreateOptions`                   | type      |
| `PubSubMessagingOptions`                | type      |
| `PubSubOpenOptions`                     | type      |
| `RequestHandler`                        | type      |
| `ServiceBusMessagingOptions`            | type      |
| `SubscriptionEntry`                     | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#messaging-setu-tsmessaging-plugin).

## Readiness and dependency outages (M113b)

Inbox parked rows and all six outbox reasons keep the indicator `up` and `/ready` at 200. Alert on
inbox `data.parked` / `data.reasons` and outbox `data.reasons` (`oldest-pending-age`, `failed-rows`,
`failed-scan-cap`, `blocked-key-cap`, `store-write-failing`, `relay-overlap`). `/health` includes
`data` only with `HealthPlugin({ details: true })`; the default body carries each check's `status`
alone. Detailed reports expose every indicator's data, so protect the health endpoints when they
carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).
Lifecycle and unreachable-store `down` arms remain.
