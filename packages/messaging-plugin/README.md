# @setu-ts/messaging-plugin

Cross-service messaging. Registers an `IMessageBroker` under `CAPABILITIES.MESSAGING`
(`'messaging'`).

Eight brokers ship: `InMemoryBroker` (zero-dependency default), `RedisStreamsBroker`,
`RabbitMqBroker`, `NatsBroker` (JetStream), `KafkaBroker`, `GcpPubSubBroker`
(`@google-cloud/pubsub`), `ServiceBusBroker` (`@azure/service-bus`), and a custom-injected arm. Each
cloud client is an **optional** dependency, lazily imported or injected.

To use `broker: 'nats'` with a JetStream-enabled server, install the NATS 3.x clients:

```bash
pnpm add @nats-io/transport-node @nats-io/jetstream
```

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

await broker.subscribe<{ userId: string }>(
  'user.created',
  async (message) => {
    await provisionAccount(message.userId);
  },
  { queue: 'accounts' },
);

await broker.publish('user.created', { userId: '123' });
```

Name a `queue` when no message may be lost. Subscribers with the same `queue` share the messages. On
RabbitMQ, a subscription without one loses messages that fail or arrive while it is not running.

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
through the logger) but still applies the de-duplication id as the JetStream client’s `msgID`
option.

### What `orderingKey` promises

`orderingKey` decides **placement** — the same key reaches the same partition, retry queue or
ordered subscription where the broker has one — not the order handlers **finish** in. Kafka keeps
the call order of overlapping publishes with one key
([how](https://setu-ts.dev/docs/messaging-brokers/#kafka-order-within-a-key)). Measured 2026-10-07
against real backends:

<!-- version:history -->

| Broker          | On a handler failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kafka           | Order kept by blocking: later messages of the partition wait while the failed one is retried, and go on once it is dead-lettered                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Pub/Sub         | Best-effort order on an ordering subscription (`enableMessageOrdering`): since 0.14.0 the broker runs one handler at a time per ordering key. After a failure it nacks later messages without running them until any tracked held-back message of that key is redelivered. A later message can then run while the failed one still awaits redelivery, even before it is dead-lettered (past 10,000 held ordering keys, see [Pub/Sub retries and dead letters](https://setu-ts.dev/docs/messaging-brokers/#pubsub-retries-and-dead-letters)). The client library alone ran 12 handlers of one key at once (emulator, 2026-11-23) |
| Service Bus     | Order kept by blocking ONLY at `maxConcurrentCalls: 1` (the broker's default): the abandoned message is redelivered before the next is handled. At `maxConcurrentCalls: 2` the later message is handled first, so order is LOST. Measured both ways 2026-10-07                                                                                                                                                                                                                                                                                                                                                                  |
| RabbitMQ        | Order lost on retry: later messages for the key are handled while the failed one waits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Redis Streams   | Order lost on retry (reclaim)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| NATS            | Order lost on retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| in-memory       | Dispatch already follows publish order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `WorkersBroker` | Follows `dispatch` batch order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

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

| Option                | Type                                                                 | Default          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `broker`              | `MessagingBrokerType`                                                | `'memory'`       | Selects the arm. Optional only on the memory arm, so `MessagingPlugin()` stays valid.                                                                                                                                                                                                                                                                                                                                                          |
| `name`                | `string`                                                             | —                | Instance name for multi-instance setups.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `serializer`          | `ISerializer`                                                        | `JsonSerializer` | Payload serializer.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tracing`             | `boolean`                                                            | `true`           | Create broker producer/consumer spans when telemetry is registered.                                                                                                                                                                                                                                                                                                                                                                            |
| `drainTimeoutMs`      | `number`                                                             | `5_000`          | How long a stop waits for running handlers, in milliseconds; `0` does not wait. See [Stopping](https://setu-ts.dev/docs/messaging-brokers/#stopping).                                                                                                                                                                                                                                                                                          |
| `chainReadyTimeoutMs` | `number`                                                             | `10_000`         | Bounds a dispatch held on the behaviour-chain gate (armed only when a `behaviors` FACTORY is declared). A held dispatch past the bound rejects with `ChainGateTimeoutError`; `0` waits forever. Must be finite, non-negative, and no greater than `2_147_483_647` — `NaN`, a negative value, `Infinity`, or a larger value throws a `RangeError` naming the option at registration. A valid value has no effect when no factory is configured. |
| `subscriptions`       | `readonly SubscriptionEntry[]`                                       | —                | Declarative `subscribe()` registrations. A `SubscriptionDefinition` is `{ topic, handler, options? }`; factories resolve during async `onInit`. When a `behaviors` factory is declared, delivery is held until `onInit` has resolved the chain.                                                                                                                                                                                                |
| `behaviors`           | `readonly (IIngressBehavior \| RegistryFactory<IIngressBehavior>)[]` | —                | Chain around subscribe handlers. It sees `kind: 'messaging'`, topic, message payload, and available headers; no delivery attempt is fabricated.                                                                                                                                                                                                                                                                                                |

Omitting `name` registers under the bare `CAPABILITIES.MESSAGING` token as plugin
`messaging-plugin`. Supplying one derives both — token `messaging.<name>`, plugin
`messaging-plugin.<name>` — so several brokers can coexist in one application.

A `SubscriptionDefinition<T>` types its handler's message, and the handler is called on the
definition, so it may read `this`.

Every other option is arm-specific — `url`/`client` for `'redis-streams'`, credentials for the cloud
arms, an injected `ICustomMessageBroker` for `'custom'`. Leaving out `projectId` or `client` for
Pub/Sub, `connectionString` or `client` for Service Bus, or `instance` for `'custom'` is a compile
error, and `'custom'` without `instance` throws `CustomBrokerMissingError`. Without `url` or
`client` (Kafka: `brokers`), RabbitMQ, Redis Streams, NATS and Kafka connect to `localhost`. See
[Brokers](https://setu-ts.dev/docs/messaging-brokers/#brokers) for the full arm list.

Broker-specific `logger` options are string sinks: `error(message)`, and on some brokers an optional
`warn` (else `error` is used) and `info`. Broker failures are rendered into that message with the
error name, message, safe classifier fields, cause chain, and bounded aggregate members; the sink
never receives a driver object directly. A logger that throws or rejects loses that line and nothing
else.

### Values that are refused

Options are checked in `MessagingPlugin(...)` and `EventsMessagingBridge(...)`, and by the exported
broker classes when you construct them yourself. A value of the wrong type is a `TypeError`, a
number out of its range usually a `RangeError`. For some numbers and everything in `consumerRetry` a
wrong type is a `RangeError` too, and a wrong field of Kafka's `retry` is an `Error`. Each names the
option. An entry of `subscriptions` or `behaviors` is named with its index, and one a factory
returns is checked when it is resolved, during `start()`. A custom `instance` must have every method
of `ICustomMessageBroker`. An injected `client` is checked for the methods it needs when the broker
connects.

| Argument                                          | Accepted                               |
| ------------------------------------------------- | -------------------------------------- |
| a topic                                           | non-blank text                         |
| `queue` of a subscription, `defaultQueue`         | non-blank, well-formed Unicode text    |
| `fanOut` of a subscription                        | `true`, or left out                    |
| `timeoutMs` of `request`                          | a whole number from 1 to 2147483647    |
| `streamSubjects` (NATS), `brokers` (Kafka)        | a list with at least one name          |
| `retryOptions` numbers (Service Bus)              | from 0; `maxRetries` whole             |
| `eventTypes` of the bridge                        | a list with at least one event type    |
| what `topicMapping` of the bridge answers         | non-blank text, not a promise          |
| what `isRetryable` of `consumerRetry` answers     | `true` or `false`, or a promise for it |
| what `parse` and `orderingKey` of an event answer | a value, not a promise                 |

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

## Trace propagation

With `TelemetryPlugin` registered and tracing enabled, every first-party broker sends W3C
`traceparent` with published messages and reads it on delivery. The plugin creates `publish <topic>`
producer and `receive <topic>` consumer spans. A batch delivery opens one consumer span carrying
`messaging.batch.message_count`, the number of messages in the batch; single-message spans do not
carry it. `MessageMetadata.headers` is always an object for the first-party transports (`{}` when
the message has no headers); custom brokers retain their own metadata behavior. An injected NATS
client must supply `headersFactory` to construct NATS headers.

## Message identity

Every first-party broker populates `MessageMetadata.messageId` and `.timestamp` from what its
transport actually assigns — read the delivered metadata, not a per-broker guess:

| `broker`          | `messageId`                                  | `timestamp`                                |
| ----------------- | -------------------------------------------- | ------------------------------------------ |
| `'memory'`        | `runtime.uuid()`                             | publish time (`runtime.now()`)             |
| `'redis-streams'` | stream entry id                              | entry timestamp                            |
| `'rabbitmq'`      | `properties.messageId` / assigned on publish | publish time / `properties.timestamp`      |
| `'nats'`          | JetStream stream sequence                    | `info.timestampNanos` (server assign time) |
| `'kafka'`         | `partition:offset`                           | record timestamp                           |
| `'pubsub'`        | platform `message.id`                        | platform `message.publishTime`             |
| `'service-bus'`   | platform `message.messageId`                 | platform `message.enqueuedTimeUtc`         |

On Kafka and Redis Streams, two topics can give the same `messageId`. Use it together with the topic
as a key.

<!-- version:history -->

An absent member means the transport carried none — never "the adapter did not look" (since 0.5.0 on
the two cloud brokers too). A consumer reading `metadata.messageId` for de-duplication on an
at-least-once transport gets a value on every first-party broker.

## Baggage on broker and outbox hops

The traced broker propagates allowlisted baggage with trace headers and filters it again at
delivery. Transactional outbox rows can carry the encoded header through relay. Update existing SQL
tables and registered entities before using the new writer. See
[the outbox migration](https://github.com/setu-ts/setu-ts/blob/main/docs/upgrading.md#add-baggage-to-the-transactional-outbox-baggage).

## Guides

The topics below each have a page of their own on the website.

- [Messaging: brokers](https://setu-ts.dev/docs/messaging-brokers/) — each broker's options and
  behaviour, fan-out, batch consumption, request-reply and custom brokers
- [Messaging: outbox, inbox and integration events](https://setu-ts.dev/docs/messaging-reliability/)
  — versioned integration events, the transactional outbox, the consumer inbox and process managers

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
| `CustomBrokerMissingError`              | class     |
| `DeadLetterTopicNameError`              | class     |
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
| `OutboxReleaseFailedUnsupportedError`   | class     |
| `OutboxRowStateError`                   | class     |
| `OutboxStoreVerifyTimeoutError`         | class     |
| `OutboxUnknownTenantError`              | class     |
| `PublishTimeoutError`                   | class     |
| `PubSubDeadLetterTopicMissingError`     | class     |
| `PubSubSubscriptionBoundElsewhereError` | class     |
| `PubSubTopicMissingError`               | class     |
| `QueueTopicConflictError`               | class     |
| `RabbitMqBroker`                        | class     |
| `RedisStreamsBroker`                    | class     |
| `RemoteHandlerError`                    | class     |
| `ReplyInboxUnavailableError`            | class     |
| `RequestTimeoutError`                   | class     |
| `ServiceBusBroker`                      | class     |
| `SharedDefaultQueueError`               | class     |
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
