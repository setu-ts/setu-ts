# Messaging: brokers

What each broker of `@setu-ts/messaging-plugin` needs and does, and the delivery patterns built on
them: fan-out, batch consumption and request-reply. The
[package README](../packages/messaging-plugin/README.md) covers installation, publish options and
the options table.

## Brokers

| `broker`          | Backing client                  | Request-reply | Driven against a real backend in CI |
| ----------------- | ------------------------------- | ------------- | ----------------------------------- |
| `'memory'`        | none                            | yes           | — (in-process; no backend)          |
| `'redis-streams'` | `ioredis`                       | yes           | yes — Redis 7 (`redis-real` suites) |
| `'rabbitmq'`      | `amqplib`                       | yes           | yes — RabbitMQ 4 (outage suite)     |
| `'nats'`          | NATS JetStream client           | yes           | yes — `nats:2-alpine -js`           |
| `'kafka'`         | `kafkajs`                       | yes¹          | yes — `apache/kafka:4.0.0`          |
| `'pubsub'`        | `@google-cloud/pubsub`          | yes²          | no — emulator suite is local-only   |
| `'service-bus'`   | `@azure/service-bus`            | yes²          | no — emulator suite is local-only   |
| `'custom'`        | injected `ICustomMessageBroker` | yes³          | — (whatever the adapter provides)   |

¹ Kafka needs its reply topic to exist — see below. ² Cloud brokers need their reply topic to
pre-exist (GCP) or require `Manage` right for admin (Azure). ³ Custom brokers carry whatever RPC
capability their adapter provides.

<!-- version:history -->

"Supported" for `'nats'` and `'kafka'` meant "shipped" for four releases while neither could start
against its real backend — both were driven for the first time in 0.5.0, which is why the column
above is stated per broker rather than left implied.

<!-- version:history -->

With `'redis-streams'`, connection errors of the `ioredis` client the broker builds go to the
application logger — the first error of an outage at `warn`, identical repeats at `debug`, the
recovery at `info` — instead of `ioredis` printing every reconnect failure to `console.error`. Since
0.12.0 an injected client gets the same listener, removed again when the broker stops.

**node-redis.** To use node-redis instead of ioredis, pass
`{ broker: 'redis-streams', client: fromNodeRedis(createClient({ url })) }` (`fromNodeRedis` from
`@setu-ts/common`, `createClient` from `redis`, installed in your application). Keep the adapter's
`commandTimeoutMs` above `blockSizeMs`, or it ends each blocking read early. See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

### Topics, queues and groups

These rules hold on every built-in broker, for `subscribe`, `subscribeBatch` and `respond`:

- A topic must be non-blank text and a handler a function; anything else is refused with a
  `TypeError` before anything reaches the broker. A message must serialize to text, so publishing
  `undefined` or a function is refused too; `null` is a message.
- One `queue` serves one topic. A second topic on it is refused with `QueueTopicConflictError`:
  otherwise one topic's handler would receive the other's messages.
- One subscriber per topic may leave out both `queue` and `fanOut`. A second one is refused with
  `SharedDefaultQueueError`: give each its own `queue`, or pass `fanOut: true` for its own copy of
  every message. A responder does not count. Several without a `queue` share the requests of a
  topic, except on RabbitMQ and memory, where each one runs every request.
- `queue` is a name: a blank one, or one that is not well-formed Unicode text, is refused with a
  `TypeError`. Leave it out for the default.
- A group that is new on the server starts at the messages published after it. An existing group
  goes on where it stopped. A NATS stream with work-queue retention is the exception: a new group
  starts with everything stored, because nobody has handled it yet.

The two conflict errors compare the subscriptions of one broker object. Wildcards differ:

| Broker                                             | `*`     | `#`     | `>`     |
| -------------------------------------------------- | ------- | ------- | ------- |
| RabbitMQ                                           | yes     | yes     | refused |
| NATS                                               | yes     | refused | yes     |
| memory, Redis Streams, Kafka, Pub/Sub, Service Bus | refused | refused | refused |

A refused wildcard is a `TypeError` when subscribing: such a subscription would never receive
anything.

### Failing messages

A handler that throws, or returns a rejected promise, fails its message. On a shared queue the
message is tried again and, once its attempts are used up, kept where you can inspect it:

| Broker        | Attempts and delays (defaults)                      | Kept afterwards                                       |
| ------------- | --------------------------------------------------- | ----------------------------------------------------- |
| RabbitMQ      | 5: 5 s, 30 s, 2 min, 10 min                         | queue `<queue>.dead`                                  |
| Redis Streams | 5: 30 s, 1 min, 5 min, 10 min                       | stream `<topic>.dead.<group>`                         |
| Kafka         | 5: 1 s, 5 s, 30 s, 2 min                            | topic `<topic>.dead.<group>`                          |
| NATS          | 5: 1 s, 5 s, 30 s, 2 min                            | subject `_setu_dead.<stream>.<subject>.<consumer>`    |
| Service Bus   | 5: 1 s, 5 s, 30 s, 2 min                            | the subscription's dead-letter queue                  |
| Pub/Sub       | backoff of 10 s to 10 min, 5 with `deadLetterTopic` | `deadLetterTopic`; without one, retried without limit |
| memory        | one attempt                                         | nothing: the failure is logged                        |

`consumerRetry` changes the attempts and delays. With it on, a message that cannot be read, or that
`onIntegrationEvent` refuses, is kept there without another attempt, which could not help. Pub/Sub
without `deadLetterTopic`, or with `fanOut`, has no such place and delivers it again. `isRetryable`
is not asked about those two. It is asked once for a failed batch, and when it throws, rejects or
answers no boolean, that is logged (no boolean: once) and the failure counts as one to retry. A
`fanOut` subscription does not retry on RabbitMQ, Redis Streams, Kafka and NATS, nor does one
without a `queue` on RabbitMQ: the failure is logged and the message skipped. Handlers must be
idempotent, because every broker except memory can deliver a message twice.

A message near a size limit of the broker may be too large with the headers about its failure. Its
copy then lacks headers, and the log line that reports it says so:

- Kafka: the headers about the failure, and if that is not enough, all headers. A body over 1 MiB is
  sent compressed with GZIP, and so is a smaller one that does not fit without.
- NATS: the headers about the failure, and if that is not enough, all headers.
- RabbitMQ: the headers of the sender. The limit for all headers is 64 KiB, or less when the
  connection's `frame_max` is smaller. Of headers and properties that some versions of the client
  library cannot write, only those are missing. A message with such a header or property, or with no
  room for the attempt count, is dead-lettered after its first attempt.
- Redis Streams: of an entry with more than 10,000 fields, all but `payload`.

### Handlers that run at once

| Broker               | Option               | Default  |
| -------------------- | -------------------- | -------- |
| RabbitMQ             | `prefetch`           | 32       |
| NATS, Pub/Sub        | `concurrency`        | 32       |
| Service Bus          | `maxConcurrentCalls` | 1        |
| Kafka, Redis Streams | none                 | 1        |
| memory               | none                 | no limit |

The number is per subscription; on Kafka it covers all partitions a process reads. A batch
subscription handles one batch at a time. On NATS and Kafka, messages above the number wait in the
process; elsewhere they wait at the broker.

### Stopping

When the application stops, running handlers finish first. On an external broker, a `subscribe` that
is not done when its step below begins is rejected. Once the broker begins to stop, new `subscribe`,
`subscribeBatch` and `respond` calls reject; a running handler's request still gets its reply.
`drainTimeoutMs` on `MessagingPlugin` (default 5000, `0` does not wait) bounds the wait:

1. While the application still serves requests, subscriptions without `fanOut` stop taking messages.
   Another process can take their messages over.
2. After the last request, `fanOut` subscriptions, responders, RabbitMQ subscriptions without a
   `queue` and everything on the memory broker stop.

Both steps share the one bound. A running handler can still publish and send requests. If handlers
are left at the bound, one warning gives their number, and their messages are delivered again,
except on the memory broker, to `fanOut` subscriptions, and on RabbitMQ to subscriptions without a
`queue`. A batch that is not full yet is handled on the memory broker and given back on the others,
and so are messages that wait for a retry. A Redis client of your own without `call()` cannot give
them back: they are claimed again later, and that attempt counts, so one on its last attempt is
dead-lettered. `fanOut` subscriptions, and RabbitMQ ones without a `queue`, have a private
destination, which may be removed with the messages given back to it.

`unsubscribe()` waits up to 5 seconds for the running handlers of its subscription on Redis Streams,
Kafka, Pub/Sub and Service Bus, and for a batch subscription on RabbitMQ. A handler that awaits its
own `unsubscribe()` therefore waits that long; its message is still settled. On the memory broker,
on NATS and for single messages on RabbitMQ it does not wait, and running handlers go on. Add
`drainTimeoutMs` to the [time your platform gives the process](./deployment.md) before it is killed.
Above 30 seconds, also set `app.start({ hookTimeoutMs })` higher.

### RabbitMQ durability

<!-- version:history -->

Consumer-group queues are declared durable, and every message is published **persistent** — a
durable queue keeps only persistent messages across a broker restart. Before 0.9.0 messages were
published transient, so a RabbitMQ restart emptied every group queue of the messages waiting in it.
Publishes also go through a **confirm channel**: `publish()` resolves only once RabbitMQ has
accepted the message, and rejects when it refuses it (or the channel closes first). A publish on a
stopped broker is not a masked `500`: when nothing was sent, because the channel or the connection
was gone, it rejects with `BackendUnavailableError` (`503`): the message was not sent. When the
message was written but not confirmed, it rejects with `BackendOutcomeUnknownError` (`504`, it may
be stored). When RabbitMQ closes the channel over a message it refuses, that is a `504` for every
message waiting on its confirm, because RabbitMQ does not say which one it refused; one that was too
large itself gets a `RangeError`. See [What the client receives](#publish-bounds).

`publish()`, `request()` and replies have a channel of their own. When RabbitMQ refuses a message
and closes it, the subscriptions go on, and the next publish opens another. Retry and dead-letter
copies use the channel the message arrived on.

The broker declares the exchange when it connects, not with every message, and opens its own
connection with `noDelay: true`. On a connection you inject, set the same amqplib socket option, or
TCP packet batching can hold back each small publish. If the exchange is deleted while the
application runs, the next publish or subscribe fails. The broker then declares the exchange and
opens its subscriptions again; until that is done it reports unreachable, publishes and requests
fail with a `503`, and new subscriptions may. Restart every other process that subscribes: once the
exchange is back, they cannot tell that their bindings are gone. On an injected connection without
confirm channels those lost publishes report no error. The broker does not reopen a connection you
inject: when it is lost, restart the application. An attempt to connect that is not complete after
10 seconds fails.

Give each plugin its own RabbitMQ connection; with `url`, each opens one. Two plugins that share one
through `client` can both lose it when RabbitMQ refuses a message that is too large.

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
| `consumerRetry.isRetryable` | absent                          | `false` dead-letters immediately; may be async                                                         |
| `consumerRetry`             | enabled                         | `false` restores nack with requeue disabled, including any operator DLX policy                         |
| `deadLetterMaxLength`       | `10000`                         | Positive safe integer; `x-max-length` on `Q.dead`                                                      |
| `prefetch`                  | `32`                            | Integer 1–65535; maximum unacked deliveries per consumer, re-applied on reconnect                      |

These numeric options throw `RangeError` at construction for invalid values, including `NaN`,
fractions, empty delay arrays and decreasing tiers. `ConsumerRetryOptions` is shared with Redis
Streams, Kafka, NATS, Pub/Sub and Service Bus; each broker retains its own defaults, bounds and
lease semantics.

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
Every failed delivery is logged once at `error` where it happened: one that is retried as
`Message handler failed (attempt N of M): …` (`Message handler failed: …` without retries), one that
is dead-lettered by its `RabbitMQ dead-lettered to …` line alone, and a failed batch as one
`Message handler failed (batch of N): …` line, plus a dead-letter line for each message it
dead-letters. When a dead-letter copy cannot be published, `Message handler failed: …` is logged
beside `RabbitMQ disposition failed; original remains unacked: …`, except for a failed batch, whose
`(batch of N)` line already named the error. A logger that throws does not change a delivery's
outcome. Retry copies preserve body bytes, messageId, timestamp and transport headers (including
traceparent), adding `x-setu-attempt` (absent means initial attempt 1). Copies omit `expiration`,
`userId` and the `CC`/`BCC` headers: RabbitMQ refuses another user's `user_id` by closing the
channel, and CC/BCC would deliver the copy to the queues they name. Malformed attempt headers
dead-letter immediately. Dead letters add `x-setu-attempts`, `x-setu-topic` and `x-setu-error`,
rendered via `describeError` and bounded to 1 KiB UTF-8. The sender's headers are left out when the
copy would exceed the limit for headers.

RabbitMQ answers a message over its `max_message_size` by closing the channel. The broker learns the
limit from the first one and refuses the next with a `RangeError` before it is sent, until it loses
the connection.

If publishers you do not trust can reach a queue:

- Limit who may publish to it.
- Set the virtual host's default queue type to `quorum` before its queues are created. From RabbitMQ
  4.0, a quorum queue removes a message that has come back more than 20 times because its channel or
  connection closed. To keep removed messages, set a `dead-letter-exchange` with a policy and bind a
  queue to it.
- Existing queues stay classic, and subscribing to them then fails with `PRECONDITION_FAILED`. Drain
  and delete them first, or use a new virtual host.
- `@setu-ts/queue-plugin` needs classic queues, so give messaging a virtual host of its own.

Error descriptions and payloads may contain sensitive data: grant queue and diagnostic-log access
only to readers trusted with that data, and apply retention policy. Dead-letter log lines normalize
control and format characters in queue, topic and error text, and cap the complete diagnostic at
8192 Unicode code points with a visible truncation marker. Routing names and retained topic headers
preserve their original values. When the dead queue exceeds its cap, RabbitMQ drops its oldest ready
messages. Drain and delete `Q.dead` before changing `deadLetterMaxLength`; RabbitMQ rejects
different `x-max-length` arguments with 406.

The copy is always persistent, even if original publishes use `persistentMessages: false`. It uses
the same confirmed publish path and timeout as normal publishes, and the original is acked only
after that publish succeeds. Copies use mandatory publishing: an unroutable `basic.return` rejects
the disposition even if RabbitMQ sends a positive confirm. The framework-owned
`x-setu-disposition-id` header is replaced for each copy and correlates concurrent returns without
changing the original message ID.

Return listeners are removed on confirm, return, close or timeout. A failed disposition leaves the
original unacked and logs the failure, then the broker closes that channel (returning the original
to `Q`) and runs its reconnect-and-replay recovery, which re-declares the retry and dead queues
before consuming again; otherwise the unacked originals would fill `prefetch` on a live channel and
stall the consumer.

The RabbitMQ user needs configure permission on `Q.dead` and `Q.retry.<delay>ms`, read permission on
`Q.retry.<delay>ms`, and write permission on the default exchange, `amq.default`, which carries
every retry and dead-letter copy (measured on RabbitMQ 4: without them `subscribe()` fails with
`403 ACCESS_REFUSED` on the first helper declaration, and a copy published without `amq.default`
write closes the channel). Recovery requires confirm channels with channel `on`/`off` return
listeners and `close()`; `subscribe()` refuses a retrying consumer group on an injected facade
missing any of them, before declaring anything, and names `consumerRetry: false` as the alternative.
Normal publishes retain their documented unconfirmed-publish limitation. Use `consumerRetry: false`
for legacy nack behavior.

Private exclusive fan-out queues and RPC reply inboxes keep nack with requeue disabled. Measured:
TTL dead-lettering reaches an exclusive queue while its connection lives, but discards the copy once
the connection is gone. Durable retries therefore apply only to consumer groups. Messages unacked
behind a slow handler stay leased until channel closure; elapsed time alone does not cause
redelivery. A large prefetch allows more messages to wait in that consumer's memory and can increase
their latency and reduce fairness across replicas. Handlers may run concurrently up to prefetch.

Local RabbitMQ 4 measurement (2,000 persistent messages, 2 ms async handler): prefetch 1/8/32/128
took 6554/813/209/65 ms. Default 32 bounds local backlog while reaching about 9,570 messages/s in
this probe; these numbers describe this machine, not a throughput guarantee.

**What a handler sees.** `metadata.topic` is the topic the message was published to, also when the
subscription uses a wildcard and on every retry. It is what the publisher states, so do not base a
permission on it, and limit who may publish to the exchange and to the queues. `messageId` and
`timestamp` keep their first values through the retries. A message from another program carries them
only when it sets the AMQP properties. A field named `messageId` inside your payload is not read.

**Bindings that do not belong to the subscription.** A queue keeps every binding it was ever given.
When a message arrives for a topic the subscription did not ask for, for example after its topic was
changed, the broker does not hand it to your handler: it logs one warning naming the binding to
remove, and moves the message to `Q.dead` (with `consumerRetry: false` it is rejected). A message
that was already waiting for a retry still reaches the handler, with its old topic in
`metadata.topic`.

**A deleted queue.** When RabbitMQ cancels a consumer, because its queue was deleted for example,
the broker reports unreachable, declares the queue again and consumes from it. The cancellation and
the recovery are each logged once.

### Redis Streams connections

A blocking read holds its whole connection, so each subscription reads on a connection of its own,
made with the client's `duplicate()`; publishing, claims and acknowledgements stay on the main one.
Count one connection per replica for the broker, one for every subscription (a `respond()` is one),
one for the reply inbox once `request()` is used, and one for the realtime backplane when it runs
over this broker. Set the server's `maxclients` and any proxy limit to fit.

- `blockSizeMs` (default 100) is how long one read waits for a message. The next read starts at
  once, so a message is delivered when it arrives, not on the next tick. `0` means 5 seconds, or
  `maxWaitMs` on a batch subscription.
- `pollIntervalMs` (default 100) starts a stopped reader again: after a failed read, or on a client
  that does not block.
- A read that does not answer within its wait plus 5 seconds, or whose connection fails, closes that
  reader; a new one opens after a pause that grows from 100 ms to 2 seconds. Meanwhile
  `reachability()` answers `false`. The first failed read and the recovery are logged, not each try.
  Give a client of your own a `disconnect()` on its duplicates: without one the reader can only be
  asked to `quit()`, which a dead connection never answers.
- An injected client without `duplicate()` is read without blocking on each `pollIntervalMs`, and
  one warning says so. `fromNodeRedis` has it when it is given a factory, or a client with a
  `duplicate()` of its own.

### Redis Streams recovery

Redis **6.2 or newer** is required (`XPENDING IDLE`). Handlers must be idempotent: failed messages
now retry, including after an application restart. New and reclaimed entries use the same payload,
headers, metadata, and acknowledgement path. Reclaim uses `XPENDING IDLE` and atomic `XCLAIM`; it
reads at most ten pending entries per pass, rotating the cursor so later entries cannot starve.

| Redis option                | Default                          | Behavior                                                          |
| --------------------------- | -------------------------------- | ----------------------------------------------------------------- |
| `consumerRetry.maxAttempts` | `5`                              | Total delivery budget, including the initial attempt.             |
| `consumerRetry.delaysMs`    | `[30000, 60000, 300000, 600000]` | Delay indexed by deliveries minus one, clamped to the final tier. |
| `consumerRetry.isRetryable` | all handler failures retry       | `false` dead-letters immediately; may be async.                   |
| `reclaimIntervalMs`         | `5000`                           | One reclaim pass per subscription per interval.                   |
| `deadLetterMaxLen`          | `10000`                          | Approximate `MAXLEN ~` retention on each dead-letter stream.      |
| `consumerIdleSweepMs`       | `3600000`                        | Sweep inactive foreign consumers only with pending count zero.    |

Counts must be positive safe integers. Millisecond values must be positive integers no greater than
`2147483647`; delays must be nonempty and nondecreasing. Invalid values, including `NaN`, throw
`RangeError` at broker construction. There is no `consumerRetry: false` arm.

The first delay is also the lease for in-flight handlers: set it above the longest handler runtime,
or another replica may reclaim a slow handler's work and run it concurrently. Effective retry
latency is the tier plus up to one reclaim interval when the pass keeps pace with the backlog;
rotating through a larger backlog adds passes. Reclaimed entries may arrive after newer entries; use
`aggregateVersion` when the application needs ordered effects.

Deserialize failures, missing payloads, and `IntegrationEventRejectedError` go directly to
`<topic>.dead.<group>`. Exhausted deliveries go there too. A group part `dead` that another part
follows is written `_64ead`, as on Kafka: `a.dead.b` gives `<topic>.dead.a._64ead.b`. The stream
carries the original fields (of more than 10,000, only `payload`) plus `x-setu-source-id` and
`x-setu-deliveries`, written with `XADD MAXLEN ~` **before** source `XACK`. A crash between those
commands can duplicate a dead-letter entry; a failed write preserves the source pending entry.
Approximate trimming can exceed the configured length by Redis allocation blocks. Dead-letter
streams retain message data; apply suitable Redis ACLs and retention.

Each pass adds a pending query, another one and a claim for each of up to ten due entries, and a
consumer-info query; cleanup adds deletion commands as needed. Clean unsubscribe/disconnect deletes
its own consumer only when pending count is zero. Pending consumers survive shutdown for another
replica to reclaim. Redis 6.2 uses consumer `idle` for the sweep; Redis 7.2+ uses `inactive`
(falling back to `idle` for consumers that have never delivered).

Injected `IRedisStreamsClient` facades must supply `xpending`, `xclaim`, and `xinfo` (`STREAM`,
`CONSUMERS` and `GROUPS`) as well as the existing methods, and support `xgroup('DELCONSUMER', ...)`.

**A lost group.** When the stream or its group disappears (`FLUSHALL`, a failover that lost it), the
broker creates the group again and logs it. It then reads from the oldest message this process was
still working on, or else after the last one it had received. A process that had received nothing
reads from where the group stood when it subscribed. Messages already handled can therefore be
delivered once more, most of all when a replica that had received little creates the group first.
What only a stopped process was working on may not be delivered again.

**How long messages stay.** A stream keeps handled messages until something removes them. The broker
does so at most once a minute per stream:

| Redis option      | Default | Behavior                                                                                                                          |
| ----------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `trimHandled`     | `true`  | Removes messages every group has finished with, an hour old or more. A message a group has not read, or not acknowledged, is kept |
| `maxStreamLength` | none    | The most messages a stream keeps, approximately. The oldest go at publish, whether or not they were handled                       |

- A group nobody uses any more holds everything after its last message. After a day the broker names
  it in a warning; delete it with `XGROUP DESTROY`.
- A stream without groups is left alone, so one that only `fanOut` subscriptions read needs
  `maxStreamLength`.
- Trimming needs `call` on the client; `ioredis` and `fromNodeRedis` have it.
- Reply inboxes expire an hour after their last use, and a stop deletes them. Both need `call` on
  the client.
- A Redis user limited by an ACL needs `EXPIRE` and `DEL` on `rr.inbox.*`. Without `EXPIRE`,
  `request()` fails with `ReplyInboxUnavailableError`; without `DEL`, a stopped inbox stays until it
  expires.

**A client of your own.** The application closes a client it passes in; the plugin closes the
connections it made from it. A client made by a factory, `fromNodeRedis(() => client)`, belongs to
the plugin, which closes it.

### NATS prerequisites

Install the NATS 3.x client packages:

```bash
pnpm add @nats-io/transport-node @nats-io/jetstream
```

The NATS broker **requires a JetStream-enabled server**. Start it with the `-js` flag or set
`jetstream` in its configuration. For an injected connection, use `connect()` from
`@nats-io/transport-node` and pass its `headers` function as `headersFactory` to send headers. Do
not put a user name, password or token in `url`: the client does not sign in with them. Open such a
connection yourself and pass it as `client`. `connect()` reports startup failures with these errors:

- `JetStreamUnavailableError` — the server has no JetStream, does not allow this user to use it, or
  gives no usable answer (the message says which); the client error is carried as the error's
  `cause`.
- `JetStreamStreamError` — the configured `streamName` does not exist on the server and no
  `streamSubjects` was supplied (the message names both remedies: create the stream out of band, or
  supply `streamSubjects`), or the server refused the stream read/create (the platform error is
  carried as `cause`).

The broker never creates a stream with a catch-all subject: NATS refuses `subjects: ['>']` without
`no_ack`, which suppresses the acknowledgement the broker waits for. Supply explicit subjects when
you want the broker to create the stream:

```typescript
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

MessagingPlugin({
  broker: 'nats',
  streamSubjects: ['orders.>', 'billing.>'], // used only when the stream is absent
});
```

An existing stream is never touched, with or without `streamSubjects`.

### NATS failures and concurrency

A failing message is delivered again after each delay of `consumerRetry`, and after the last attempt
stored under `_setu_dead.<stream>.<subject>.<consumer>` (a subject over 2,000 bytes is cut and ends
in `_long`), with its original headers and `x-setu-attempts`, `x-setu-topic` and `x-setu-error`
(left out when they make it too large). When the NATS client cannot read a message's headers, its
copy carries none of them, and the handler does not run for such a message. A stream the broker
creates captures `_setu_dead.<stream>.>`. Add that subject to a stream you created yourself:

```bash
nats stream edit messaging --subjects 'orders.>,_setu_dead.messaging.>'
```

Until then the message is delivered again at the last delay, and one warning says so. Messages that
keep failing this way count toward the consumer's `max_ack_pending`, and when they fill it, no new
message arrives. A stream with `interest` retention cannot keep the copies, because no consumer
waits for them.

- `consumerRetry: false` delivers a failing message again without limit and keeps no copy.
- An attempt is a delivery, so one that ended with its process counts too.
- When the answer to storing a copy is lost, the copy is sent again. After the stream's duplicate
  window (2 minutes by default) that can store it twice, and at any time when the copy has no
  headers about the failure.
- Up to `concurrency` handlers run at once (default 32). Messages above that wait in this process,
  which keeps telling NATS that it is working on them. A message waiting for a retry counts toward
  the consumer's `max_ack_pending`.
- When a group's consumer is deleted while it is subscribed, the broker logs it and creates it
  again. The new one starts at new messages, so you can miss what the old one still had to deliver
  and what is published in between. On a stream with work-queue retention nothing is missed, but a
  running message can be delivered again.
- Topics that start with `_setu_sched.` or `_setu_dead.` are refused with a `TypeError`.
- On a stream with work-queue retention, a topic that begins with a wildcard is refused with a
  `TypeError`.

Give `<stream>` your `streamName`. The copies hold your message data, so limit who can read the
subject.

A lazily built NATS connection reconnects forever by default
(`reconnect: { maxAttempts: -1, waitMs: 2000 }`). Set a finite `maxAttempts` to cap attempts; when
exhausted, the connection closes and health stays down until the application replaces it.
`maxAttempts` must be an integer ≥ -1; `waitMs` an integer 1–2147483647. Invalid values throw
`RangeError` at plugin or broker construction. `reconnect` with an injected `client` throws
`TypeError`: configure that connection in the application instead. If the application stops while
the server has accepted the connection but has yet to answer, the client closes the socket at its
20-second connection limit.

<!-- version:history -->

**`publish()` resolves once JetStream has stored the message.** It waits for the server's
acknowledgement, so a publish to a subject no stream captures rejects with an error naming the
subject, and an unresponsive server rejects when `publishTimeoutMs` expires (default 15 s; `0`
unbounded) with `PublishTimeoutError`. Before 0.9.0 the acknowledgement was not awaited: such a
publish resolved as a success and the refusal surfaced as an unhandled rejection, which terminates a
Deno or Node process by default.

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
re-attaches to the existing consumer and resumes from its acknowledgement floor.

<!-- version:history -->

A group created for the first time, with or without a `queue`, starts at messages published after
it, as a new Kafka group does; on a stream with work-queue retention it starts with everything
stored. Before 0.11.0 each process created its own durable `messaging-<uuid>` consumer that replayed
the whole stream on every start and was never removed. To have every replica receive every message,
pass a `queue` that is stable and unique per replica (for example the pod name); a queue made from a
random per-start value would leave a durable consumer behind on every start.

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

Up to `concurrency` handlers of one subscription run at once (default 32, 1 to 10,000). The process
holds as many messages, or `maxSize` for a batch subscription when that is larger. Handlers of one
ordering key still run one after another.

### Pub/Sub retries and dead letters

<!-- version:history -->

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

<!-- version:history -->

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

With `deadLetterTopic`, a message that cannot be read, or that `onIntegrationEvent` refuses, is
forwarded there at once. Without one it is redelivered like any other failure.

On a broker with `enableMessageOrdering`, handlers run one at a time per ordering key (see
[What `orderingKey` promises](../packages/messaging-plugin/README.md#what-orderingkey-promises)).
Pub/Sub counts every nack as a delivery attempt, so with a `deadLetterTopic` the later messages of a
failing key spend attempts too and can be dead-lettered with it. A key resumes on the first
redelivery of any tracked held-back message, so a later message can run while the failed one still
waits for redelivery, before it is dead-lettered. Order is best effort; `connect()` warns once about
this.

The broker retains up to 1,000 nacked IDs per key: the failed message's own ID and the newest
held-back ones, evicting the oldest held-back ID on overflow. It keeps hold-back state for at most
10,000 ordering keys per subscription and forgets the least recently used idle key beyond that, so
keys whose failed message was dead-lettered cannot grow memory without bound. When the forgotten key
failed within the last 11 minutes, its failed message may still be redelivered (Pub/Sub applies its
retry policy best effort, so a later redelivery is possible too), and that key's next message can
run before it; the broker warns once per subscription when it forgets such a key.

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
reply-inbox message, a positive management probe, or a successful peek of an open subscription
restores reachability. To keep this dependency out of readiness, use
`HealthPlugin({ readiness: { exclude: ['messaging'] } })`.

Send outages throw `BackendOutcomeUnknownError` (504), because a retried send may already have
arrived. Classification checks refusal codes `UnauthorizedAccess`, `MessagingEntityNotFound`,
`MessagingEntityDisabled`, `MessageSizeExceeded` and `QuotaExceeded` before `retryable`, so even an
SDK `UnauthorizedAccess` with `retryable: true` is returned unchanged and does not mark the data
plane down. An `AggregateError` whose last inner error has one of these refusal codes stays a
refusal; every other aggregate is an outage, even with a final `SessionLockLost` and
`retryable: false`.

For non-aggregate errors, outages are `retryable: true`, codes `ServiceCommunicationProblem`,
`ServiceTimeout` or `ServiceBusy`, and socket codes `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`,
`EHOSTUNREACH`, `ENETUNREACH`, `EPIPE`, `ENOTFOUND` and `EAI_AGAIN`. The SDK reports a refused
connection as `GeneralError` with `retryable: false`, so a `GeneralError` whose `syscall` is a
socket call is an outage too; any other `GeneralError` is one only when the SDK marks it retryable.
A refusal code still wins. The fallback applies only when `code` and `retryable` are undefined and
`statusCode` is not a number. Status-only errors with a numeric `statusCode` are returned unchanged
without changing reachability evidence. Publish deadline expiry is `PublishTimeoutError` (504).

<!-- version:history -->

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
throughput, allowing later messages (including realtime frames) to run first. `subscribe` and
`subscribeBatch` each read `maxDeliveryCount` through the admin connection before opening the
receiver, and wait at most 5 s for it. When the read fails or times out, the configured budget is
kept with one warning. A 401, 403 or 404 response ends the read without retrying, but an unreachable
administration endpoint or a 5xx response can cost up to 5 s per subscribe. `adminConnectionString`
falls back to `connectionString`, which the emulator does not serve management calls on. Set
`adminConnectionString` to a reachable administration endpoint, or `consumerRetry: false`, to avoid
the wait.

A message that cannot be read, or that `onIntegrationEvent` refuses, is dead-lettered at once as
`setu-not-retryable`. When the application stops, the receivers stop first and running handlers can
still settle their messages. A handler that does not end in time keeps its message until the lock
expires.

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

**What the client receives.** `PublishTimeoutError` answers `504 Gateway Timeout` with the detail
"The backend did not answer; the request may have been applied." On Redis Streams a driver failure
is classified the same way. A refusal before any send — a refused or unresolvable connection, a
closed or offline client, ioredis with its offline queue switched off — means the message was not
sent: `BackendUnavailableError` from `@setu-ts/common`, `503` with "The backend is unavailable.".

RabbitMQ answers by what reached the broker. A publish on a channel or connection that was already
gone sent nothing, and rejects with `BackendUnavailableError` (`503`). A message that was written
may be stored, so it rejects with `BackendOutcomeUnknownError` (`504`) when the channel closes
before its confirm and when the broker refuses it: with several queues bound, a full one can refuse
a message the others keep. Before `connect()` and after `disconnect()` the publish keeps its plain
"is not connected" error.

A lost connection (`MaxRetriesPerRequestError`, "Connection is closed.", a reset) or an expired
bound (`Command timed out`) answers `BackendOutcomeUnknownError`, `504`, in every case: the message
may already be stored, because ioredis rejects commands already sent with these errors and both
drivers write a command queued while disconnected as soon as a socket opens. A stopped Redis
therefore answers `504` once the retry budget or the bound runs out, except node-redis's first
refused connect, which is a `503`. A client that retries a `504` should send an idempotency key.
Both are exported by `@setu-ts/common` and keep the driver error as `cause` for the log; it is never
served. Any other driver error is rethrown unchanged and answers a masked `500`.

On Kafka, a send that ends in a connection error or a request timeout rejects with
`BackendOutcomeUnknownError` (`504`), after kafkajs has used up its retries. What Kafka refuses, a
message that is too large for example, is rethrown unchanged.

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
captures nothing; committed partitions and subsequent joins are left untouched.

A member handles and commits nothing until that first-join decision has settled, and heartbeats the
group while it waits. kafkajs applies a seek only at the next fetch, so a page the seek makes stale
(one fetched before the decision on a partition the decision rewinds) is dropped unhandled and
uncommitted, and the seek replays it from the start offset; any other page fetched meanwhile is
handled once the decision settles. A member that stops before the seek takes effect therefore loses
no message, and the rewind delivers no message twice. Ordinary Kafka redelivery after failures or
rebalances keeps its at-least-once contract.

**Group members are trusted.** The minimum is taken over what every current member advertises, so
any client able to join the group can move a new group's start earlier, which replays history to it;
it can never move the start later. Kafka authorizes joining a group with Read on the group alone,
while committing offsets also needs Read on the topic, so where group and topic ACLs are split a
principal that cannot commit the group's offsets (and cannot read the topic) can still make a new
group replay the topic's retained history.

The lowering is not logged. Restrict group membership (Kafka Read ACLs on the group, not only on the
topic) where replay matters. Advertisements are keyed by topic, member metadata above 64 KiB is
skipped, and an offset longer than 19 digits is refused; only the first refusal per subscription is
logged.

This requires an admin-capable factory and a loadable `kafkajs` module. With an injected factory,
the module is tried once at `connect()` for the round-robin wrapper and metadata codec. If absent,
each member seeks to its own watermark, so concurrent first starts can miss messages. Without
`admin()` the step is skipped and kafkajs latest-offset behavior retains its start-position window.
A member that crashes between subscribing and joining takes its start offsets with it. Admin or
metadata failures warn once per subscription with topic and group (falling back to `logger.error`);
bad member metadata is skipped individually while other usable snapshots still contribute to the
minimum. Admin or seek failures leave affected partitions with latest-offset behavior.

### Kafka order within a key

Messages published with the same `orderingKey` to one topic reach the partition in the order of the
`publish()` calls, also when the calls overlap. The broker keeps one send in flight per topic and
key. Messages published meanwhile go together in the next send, up to 500 messages or 512 KiB; a
larger message goes alone. Publishes without a key, and other keys, do not wait.

- `publishTimeoutMs` runs from the call. A message whose time ends while it waits is not sent and
  rejects with `BackendUnavailableError` (`503`); one already in a send rejects with
  `PublishTimeoutError` (`504`).
- When Kafka refuses a send because of a message in it (too large, or invalid), the messages are
  sent again one at a time, so only the bad one fails. Any other failure rejects every caller in
  that send; messages still waiting go in the next one.
- `disconnect()` first stops consuming, then refuses new publishes with "KafkaBroker is not
  connected" and sends the waiting ones; those that cannot go in time reject as not sent.
- A shared send runs in the trace of its first waiting caller.

kafkajs repeats a send whose answer was lost, so a duplicate is still possible.

### Kafka failures

Only the partition of a failing message waits. The others go on, and the message is tried again
after each delay of `consumerRetry`. After the last attempt it is copied to `<topic>.dead.<group>`,
with its original headers and `x-setu-attempts`, `x-setu-topic` and `x-setu-error` (left out when
they make it too large), and the partition goes on.

- In the topic name every character of the group other than letters, digits, `.` and `-` is written
  as `_` and two hex digits: the default group `messaging-consumers:orders` gives
  `orders.dead.messaging-consumers_3Aorders`. When `dead` is a whole part of the group and another
  part follows, as in `a.dead.b`, its first `d` becomes `_64`: `orders.dead.a._64ead.b`. A name over
  249 characters is refused when subscribing, with `DeadLetterTopicNameError`.
- That topic must exist, or the cluster must create topics (`auto.create.topics.enable`). If neither
  is so, subscribing logs a warning. A message that uses up its attempts then holds its partition,
  and the broker reports unreachable until the copy can be stored. The same happens when the topic
  takes smaller messages than the original's: give both the same `max.message.bytes`, or the
  dead-letter topic a larger one where producers compress.
- `consumerRetry: false` tries a failing message without limit, so its partition waits until it
  succeeds, and keeps no copy.
- kafkajs reads messages without compression or with GZIP. For Snappy, LZ4 or Zstandard, register a
  codec in its `CompressionCodecs` before the application starts. Without it the consumer ends at
  the first such message: one error names the topic and the group, and the broker reports
  unreachable until that subscription is unsubscribed. Or set the topic's `compression.type` to
  `gzip` or `uncompressed`: Kafka then stores new messages that way, whatever the producer used.
- If publishers you do not trust can write to a topic, limit who may, and keep its
  `max.message.bytes` as small as your producers allow. It limits the compressed batch, and kafkajs
  reads a whole batch before your handler sees it. On Kafka 4.2 and later,
  `max.decompressed.message.bytes` also limits the unpacked size of one message.
- While every partition of a consumer waits, kafkajs looks for work only every 5 seconds, so a retry
  can start that much late.
- A handler may run longer than the session timeout: the broker keeps the group membership alive.

Warnings and errors of kafkajs go to your `logger`, without message contents.

### Kafka topics

The broker creates no topic. On a broker with `auto.create.topics.enable` (Kafka's default), the
metadata request that creates a topic answers `UNKNOWN_TOPIC_OR_PARTITION` — measured on Kafka 4.0
in KRaft mode — and kafkajs does not retry that answer, so a subscription to a topic that did not
exist yet used to die at boot with a raw `KafkaJSProtocolError` naming no topic.

`subscribe()` now retries that one error with exponential backoff within `retry` (kafkajs's
defaults: 5 retries from 300 ms, about 9 s in all), and the next attempt finds the new topic. When
the topic is still unknown after the budget — a broker that does not auto-create — it rejects with
`KafkaTopicUnavailableError` naming the topic and the consumer group; `retry: { retries: 0 }` names
it at once. Pre-create the topic, or enable auto-creation.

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
takes a few seconds. Against a server that accepts the connection and never answers, a stop takes
about 10 seconds. With the default `retry` the process ends within about a minute after that; a
longer `initialRetryTime` makes it later.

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
- **Kafka and NATS.** A handler failure is logged and the message skipped; `consumerRetry` does not
  apply.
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
carry no per-key ordering) and memory. A full batch is always delivered at once. What happens to a
partial one depends on the broker:

| Broker                          | A partial batch is delivered                                             |
| ------------------------------- | ------------------------------------------------------------------------ |
| memory, RabbitMQ, Pub/Sub, NATS | when `maxWaitMs` has passed, with everything that arrived meanwhile      |
| Service Bus                     | at most one second after its first message, waited for up to `maxWaitMs` |
| Redis Streams                   | as soon as one read returns; `maxWaitMs` only bounds the wait of a read  |
| Kafka                           | as soon as one read returns; `maxWaitMs` is not used                     |

On Redis Streams and Kafka, messages that arrive slowly therefore come in small batches. Under load
a read already returns full ones.

Handlers on the same subscription run serially. NATS and Service Bus batch receive loops retry after
transient errors. NATS recreates its consumer. Service Bus retries on the same receiver. A message
that cannot be read fails alone, and the rest of its batch goes to the handler. On the Workers
broker wrangler's `max_batch_size` (at most 100) and `max_batch_timeout` (at most 60 s) bound the
wait there, and a topic with a batch subscriber delivers its publishes only to batch subscribers. On
the other brokers a batch subscription is one more consumer and does not take the topic away from
its per-message subscribers.

Ingress behaviours run once per batch with `kind: 'messaging-batch'`, the array as the payload and
no `headers` member. A custom broker without the method exposes none — never a silent per-message
fallback: a direct caller checks `broker.subscribeBatch === undefined`, and a `@SubscribeBatch`
method refuses `start()` with `BatchConsumptionUnsupportedError`. The method must exist when the
instance is handed to the plugin. An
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
on `remoteMessage` and is never served in the response body. In the responder's own process the same
failure is reported once, through the broker's warning sink (its `logger`'s `warn`, or `error` when
it has no `warn`; the Redis Streams broker always uses `error`), as
`Messaging responder failed on topic "<topic>": <error>`.

A responder skips a request that its caller stopped waiting for more than 5 seconds ago. It compares
the caller's clock with its own, so keep the clocks of both hosts in step.

The address for the reply comes with the request. On memory, Redis Streams, RabbitMQ and NATS a
responder answers only to a reply inbox and ignores a request that names another topic, with one
warning. A reply that the broker refuses is lost with one warning too; the request is not handled
again. The request comes back only after an outage, or a refusal that will pass, such as a missing
partition leader on Kafka. On Kafka, Pub/Sub and Service Bus the requester's `replyTopic` can be any
topic, so limit on the broker who may publish requests, and which topics a responder may write to.
Kafka ignores a request whose address is not a valid topic name.

A stop waits only a limited time for a reply inbox that is slow to open. On NATS, Pub/Sub and Kafka
the opening has a limit too. On the other brokers, later requests wait for the same opening until
their own `timeoutMs`.

| Broker        | Longest time to open an inbox                     | Longest wait for it at stop |
| ------------- | ------------------------------------------------- | --------------------------- |
| NATS, Pub/Sub | 30 s                                              | 5 s                         |
| Kafka         | 30 s plus twice the waits `retry` allows (48.6 s) | 10 s                        |
| Service Bus   | no limit of its own                               | 5 s                         |
| Redis Streams | no limit of its own                               | 2 s                         |
| RabbitMQ      | no limit of its own                               | 1 s                         |

When an opening reaches its limit, the waiting requests fail with `ReplyInboxUnavailableError`
(`503` with `errorHandler`; the request was not sent), unless their own `timeoutMs` ended them
before, and the next request opens a new inbox. When the stop reaches its limit, `disconnect()` logs
one line and continues. An inbox that opens later is closed; on Pub/Sub its subscription can stay on
the service, which removes it after a day.

Other `ReplyInboxUnavailableError` failures carry a `504` hint; a NATS client timeout while opening
the inbox uses the same `503` as the opening limit.

Service Bus reply subscriptions use `autoDeleteOnIdleMs: 300000` (five idle minutes) so a crashed
requester leaves no permanent inbox. A live receiver keeps it active, but a receive-side outage
longer than that idle lifetime can expire it. A receive report of `MessagingEntityNotFound`, or a
send confirming that the shared reply topic is missing, invalidates the local cached inbox. The next
request recreates it once the shared reply topic exists; when the topic itself is missing the
request fails with `ReplyInboxUnavailableError` when the refusal arrives within `timeoutMs` (a later
one surfaces as `RequestTimeoutError`), because the broker creates no topics.

Requests already in flight may still time out. A request whose inbox is retired while it opens waits
for the next one, and is refused after three in a row. Transient receive errors retain the inbox,
and clean shutdown still deletes it.

## Closing and connecting again

`MessagingPlugin` connects its broker at startup and closes it at shutdown. If you call the broker
yourself, wait for `disconnect()` before you call `connect()` again. A broker that is still closing
can count as connected: `connect()` then returns at once, and the broker is closed when
`disconnect()` finishes. This holds for the Redis Streams, RabbitMQ, Kafka, NATS, Pub/Sub, Service
Bus and in-memory brokers. `WorkersBroker` has nothing to reconnect.

If `disconnect()` rejects on Pub/Sub, Service Bus or NATS, the broker can still count as connected:
create a new one instead of connecting it again. Redis Streams always ends closed, even when it
rejects.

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
optional `isHealthy()` feeds the wrapper's reachability: `true` is reachable, no answer unknown, and
anything else not reachable, with one `warn` for an answer that is no boolean. Without it health is
unknown. The wrapper tracks connection lifecycle (or calls an existing `isReady` through its owner).
An optional `drain(timeoutMs)` is called once when the application stops, before `disconnect()`:
stop taking messages and wait for running handlers in it. `disconnect()` is also called when
`connect()` failed or still runs while the application stops. `subscribe` receives every option,
including `fanOut`: return `ISubscription.fanOut: true` only when every subscribing instance
receives a copy. The wrapper calls `subscribe`, not an internal `subscribeWithHeaders`; it derives
health from `isHealthy`, not an internal `reachability`.

## Health indicator

<!-- version:history -->

Registered under the broker's capability token. Since 0.1.0-alpha.9 it reports two signals: the
broker's lifecycle (`isReady()`) and its reachability. A ready-but-unreachable broker is `down` with
`data.reachable: false` — the distinction an operator needs to tell "we never started" from "the
broker restarted under us". An unprobeable broker (e.g. the `custom` arm without `isHealthy`) is
`up` with `data.reachable: 'unknown'`, honestly reporting "we did not check".

| Status | Meaning                                                                                  |
| ------ | ---------------------------------------------------------------------------------------- |
| `up`   | The broker is connected and reachable, or cannot be probed (`reachable` is `'unknown'`). |
| `down` | The broker is not connected, or is connected but unreachable.                            |

`data` reports `{ broker, reachable }`, where `reachable` is `true`, `false`, or `'unknown'`.

<!-- version:history -->

**Since 0.7.0** reachability reads the plane the application actually uses. The Service Bus broker
records real publish outcomes (including timeouts), receive outages only from source `receive`, and
delivered application and reply-inbox messages as **data-plane** evidence. `reachability()` consults
it FIRST: a successful publish or delivery resolves `true` for
`ServiceBusOptions.dataPlaneEvidenceMs` (default `5000`); a publish outage or deadline, or a receive
outage, resolves `false` until a successful publish, delivery, positive management probe or peek of
an open subscription contradicts it. Refusal codes take precedence over `retryable`.

<!-- version:history -->

An `AggregateError` stays a refusal only when its last inner error has a refusal code; every other
aggregate is an outage. See [Service Bus retries](#service-bus-retries) for the full classification.
Refusals stay unchanged and do not mark the data plane down. **Since 0.9.0** that retained failure
is answered at once: the management probe runs in the background, and a `true` answer (or, when it
does not, the peek described below) clears the outcome for the NEXT read — before, `reachability()`
awaited the probe, whose own 2 s bound tied the indicator's, so the indicator's bound fired first
and a recorded outage was reported `up`. A failure inside a window the indicator has already cached
as `up` is reported at the first poll after that 5 s cache expires.

The plane distinction is the substance: the management round trip proves the **management** plane is
reachable — evidence about the data plane, never proof of it — and that gap is what let a stopped
namespace report `up` while every publish threw. Two further changes, and the first has **two
layers** because the health indicator is not the only caller. The indicator wraps every arm's
`reachability()` in its own `createCachedProbe` (5-second TTL, 2-second bound), which is the
universal outer bound: a probe that cannot answer — a **hung** broker, the condition a stopped one
never produces — settles `reachable: 'unknown'` instead of holding `/health` open.

`RabbitMqBroker`, `ServiceBusBroker`, `KafkaBroker` and `GcpPubSubBroker` additionally build their
own cached, bounded probes, which is what `isHealthy()` reads; that inner layer is what protects a
**direct** caller, such as `realtime-backplane-plugin`'s `'messaging'` transport, which resolves the
broker itself and never passes through this indicator. Second, the RabbitMQ probe is a real round
trip (a throwaway channel open/close), replacing the connection-fault flag read that a hung broker
never trips. Residual exposure, stated rather than implied: a deployment whose Service Bus
management plane is unreachable and that has no publish outcome, receive outage or delivery keeps
reporting `reachable: 'unknown'` with status `up` — an operator who needs the signal can publish
synthetically.

A service that only consumes also learns that Service Bus is back. While the last evidence is an
outage and the management probe does not answer `true`, the broker peeks one message on the
subscription that failed (or another open one), within 2 seconds. A peek neither locks nor changes a
message, and its body is discarded. When it succeeds, the outage is cleared for the next read. A
reply inbox alone is not peeked, nor is an injected transport without `peek`.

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
Unknown reachability still reports `up`.

## Readiness and dependency outages

Inbox parked rows and all six outbox reasons keep the indicator `up` and `/ready` at 200. Alert on
inbox `data.parked` / `data.reasons` and outbox `data.reasons` (`oldest-pending-age`, `failed-rows`,
`failed-scan-cap`, `blocked-key-cap`, `store-write-failing`, `relay-overlap`). `/health` includes
`data` only with `HealthPlugin({ details: true })`; the default body carries each check's `status`
alone. Detailed reports expose every indicator's data, so protect the health endpoints when they
carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).
Lifecycle and unreachable-store `down` arms remain.
