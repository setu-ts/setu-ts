# Messaging: outbox, inbox and integration events

How `@setu-ts/messaging-plugin` publishes reliably and consumes exactly once in effect: versioned
integration events, the transactional outbox, the consumer inbox, and process managers. The
[package README](../packages/messaging-plugin/README.md) covers installation and the options table.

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
is checked on both sides: the producer throws a `TypeError` naming the field, `null` included, and
the consumer refuses it as a `malformed` rejection. Leave out a field you have no value for. The
producer also refuses a payload with no JSON form (`undefined`, a function or a symbol, or a
`toJSON` that returns one); an event without a payload carries `null`.

**Publish options.** `publishIntegrationEvent` takes the same `PublishOptions` as `broker.publish`
as an optional sixth argument (after the causal metadata), with two defaults of its own:
`deduplicationId` defaults to the envelope `id`, so re-publishing the same envelope is de-duplicated
where the broker supports it (do not pass a user's input as `deduplicationId` unchanged); and
`orderingKey` comes from the caller, else from an optional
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
[Trace propagation](../packages/messaging-plugin/README.md#trace-propagation)), and neither replaces
the other.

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

The rejection follows the broker's own failure path. With `consumerRetry` on, the default, the
message goes to the broker's [dead-letter place](messaging-brokers.md#failing-messages) without
another attempt. Pub/Sub delivers it again when there is no `deadLetterTopic` or the subscription
uses `fanOut`. On RabbitMQ, Redis Streams, Kafka and NATS, a `fanOut` subscription logs it and skips
it, and so does one without a `queue` on RabbitMQ. The in-memory broker reports it through
`onDispatchError` and drops it.

Because a rejection here is deterministic — the same envelope fails the same way on every delivery —
redelivery cannot resolve it, so a dead-letter queue rather than a retry is where a refused event is
inspected. The error's `message` carries the whole diagnostic (reason, topic, expected against
observed), because the in-memory default composition logs exactly `error.message` through the
application's logger; the structured fields serve an `instanceof` branch on a path that surfaces the
error object, such as a dead-letter consumer or a bespoke sink on the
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

Publishing this way says nothing about any consumer finishing: as
[Publish timing](../packages/messaging-plugin/README.md#publish-timing) documents, a transport
accepting a publish resolves on dispatch hand-off, not on handler completion.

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
    // In-process only: a crash loses the outbox rows. Use a durable backend for the guarantee above.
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
[What `orderingKey` promises](../packages/messaging-plugin/README.md#what-orderingkey-promises));
consumers compare `aggregateVersion`.

Never exactly once: a repeat carries the same envelope and deduplication id, which a consumer inbox
absorbs. Two windows remain: a relay can pause AFTER the fence check and resume after its lease; and
a publish the broker accepts after it was abandoned can arrive late. Those repeats can arrive out of
order. A relay paused past its claim BEFORE the fence check publishes nothing.

The ordering limit is measured, not theoretical. On real PostgreSQL 16, transaction A wrote its row
and stayed open while B wrote and committed; the relay published B; then A committed. The relay
published A on its next tick — a watermark relay (`id > lastSeen` or `createdAt > lastSeen`) would
never have published A at all, which is why the relay reads the PENDING set rather than a watermark
— but B, written second, was published first, because it committed first.

A relay can order only the rows it can see. Clock skew is the cross-replica version of the same
limit: a row's position is taken from its writer's clock, clamped per process, so two writers whose
clocks disagree interleave by clock rather than by real time.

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

For MySQL, use the table in
[Transactional outbox store](database-stores.md#transactional-outbox-store).

Keep `position` in a binary or `C` collation-equivalent ordering: it is fixed width with no
separators, so a collation that ignores punctuation cannot reorder it.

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
through `runtime.setTimeout(..., 0)`, so event-loop timers can run between batches.

During a backlog the relay runs back-to-back until it drains; throughput is bounded by the serial
cost of a row. The extra store work is one claim and one mark per delivered row, the cost of
delivering the backlog. There is no switch or tuning option for this chain; `publishLimit` caps each
sweep and `intervalMs` spaces scheduled sweeps, but neither throttles the chain. A sweep with any
failure is never followed up; retry backoff still applies. Closing stops the chain.

The first full sweep warns `outbox relay is at its sweep budget` with `publishLimit` and
`intervalMs`; the first failure-free completed lap logs `outbox relay caught up` at info. A sweep
with failures neither starts nor clears that warning episode. While the relay catches up normally,
the scheduler may also warn `Job 'outbox-relay': still running at its next scheduled time`.

The relay walks the pending set in LAPS, keyset-paged on `position`, examining rows one at a time. A
failed row, a row in retry backoff, a row held by another relay, or a row whose status write failed
BLOCKS its ordering key for the rest of the lap, so a later row of the same key is never published
first; an unkeyed row is never blocked. Two budgets per sweep keep a stuck key from starving others:
`scanLimit` (rows examined, default 1000) and `publishLimit` (publishes, default 100); the lap
carries across sweeps, so the scan moves past a blocked key's rows and reaches an unblocked key
behind them.

A publish failure is retried with backoff (`baseBackoffMs` doubled per attempt up to
`maxBackoffMs`); after `maxAttempts` (default 10) the row becomes `failed`.

**A broker outage uses up no attempts.** When the broker is unreachable, the row keeps its attempt
count and stays `pending`, the sweep ends with `endedBy: 'broker-unavailable'`, and the row is tried
again after a backoff of at most 60 seconds. So it is when RabbitMQ ends the publish because another
message was too large. When a publish times out or its outcome is unknown, the relay asks the broker
whether it is reachable, within `storeTimeoutMs`; only a clear yes counts the attempt. A broker that
cannot be asked counts as unreachable. A custom broker says so by rejecting with
`BackendUnavailableError` (nothing was sent) or `BackendOutcomeUnknownError` (it may have been) from
`@setu-ts/common`; any other rejection counts as an attempt.

A row that cannot be decoded — its envelope is not JSON, too large or carries another id; its
options are longer than any the outbox writes, fail validation or disagree with its `orderingKey`
column; or its topic is empty, over 255 bytes or carries a control character — is `failed` at once
with `lastError: 'invalid-row'`.

Invalid claim fields also become `failed`: a stored version must be an integer in
`[0, Number.MAX_SAFE_INTEGER - 1]`, and a lease must be a nonnegative safe integer no farther than
`now + 3 660 000` ms. This global horizon accepts other replicas' longer leases during a rollout.
`MAX_SAFE_INTEGER` is exhausted and never incremented; `MAX_SAFE_INTEGER - 1` is claimed normally.
`markInvalid` preserves attempts, clears the lease and writes `invalid-row`. Either kind of failed
row blocks its key until an operator calls `release` or `releaseFailed`. Each row that becomes
`failed` logs one `error` line, `outbox: a row became failed`, with its id, its topic when known and
its attempt count.

**`release` carries no built-in authorization.** It is an operator capability: gate the route that
calls it. `'retry'` returns the row to `pending` with zero attempts and `leaseUntil: 0`, keeping
`claimVersion`; `'discard'` settles it without publishing (and the purge deletes it later). A
release takes effect at the relay's next lap.

`outbox.releaseFailed('retry')` does the same for every failed row and answers how many it released;
with per-tenant `stores` it needs `{ tenantId }` and covers that tenant's store. It carries no
authorization either.

**One deadline per sweep.** `relay.sweepDeadlineMs` (default 30 000), on the monotonic clock, bounds
the whole sweep and purge, EXCEPT that the status write settling an already-invoked publish runs to
its own `storeTimeoutMs` even when a pause has exhausted the budget: a sweep that overran by a pause
can outlive the deadline by at most one `storeTimeoutMs`, and the shutdown drain that waits for it
is bounded by the same amount.

Each publish and store call has its own bound (default 5 000 each). A row starts only while
`publishTimeoutMs + 2 × storeTimeoutMs` fits: the claim, publish and status write reserve 15 000 ms
by default, leaving the first 15 000 ms for row starts. Construction requires
`publishTimeoutMs + 2 × storeTimeoutMs < sweepDeadlineMs`; equality is refused naming all three
options.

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
`store-write-failing` health reason for that sweep.

Any kind, including a dispatch sweep, adds the health reason `relay-overlap` inside the configured
window. Losing at CLAIM time is ordinary contention and has no shipped signal. `retainSentMs: 0`
disables only `duplicate`; `fenced` and `claim-lost` still work. `sentBy` remains an operator
diagnostic, and is absent from transition outcomes.

On DynamoDB a stale GSI page cannot cause a publish: the claim's conditional write checks the latest
base item. This follows AWS's documented model and is exercised against DynamoDB Local, not the
service.

When the application begins to stop, a scheduled sweep ends after the row it is on, so a backlog
does not hold up the scheduler's wait for running jobs. The rows left stay `pending`. The relay then
drains in an `onShutdown` hook, before any `onClose` hook closes the broker or the database: the
jobs are removed, `dispatch()` becomes a no-op, and the in-flight sweep finishes within its deadline
plus, when a pause made it overrun, one `storeTimeoutMs`. A failure caused by the application
stopping is never counted against `maxAttempts`. The same happens after a failed or cancelled start.

<!-- version:history -->

**RabbitMQ: a row is sent only when a queue took it.** Since 0.14.0 the relay publishes with
`mandatory`, so a message no queue is bound for comes back, the publish rejects with
`UnroutableMessageError` (naming the topic and routing key, never the payload), and the row is
retried and, after `maxAttempts`, marked `failed`, instead of being marked `sent`. Bind the queue
before the rows are relayed, or `release` failed rows once it exists.

Ordinary `publish()` calls are unchanged. This needs publisher confirms: with an injected connection
that has no `createConfirmChannel` (with return listeners), the outbox refuses to start with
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
span (`SpanOptions.root`), never the span of whatever request happened to dispatch the sweep.

Both are driven against the real OpenTelemetry SDK in `test/integration/outbox-trace-real.test.ts`.
The relay span is active only when a context manager is registered (`TelemetryPlugin`'s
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
latency and keep the cron for reliability. A `sweep()` called from a request finishes after the
response when its promise is handed to the runtime: `waitUntil(outbox.sweep());`. Awaiting it in a
Cron Trigger stays right. This composition is driven at unit level (the shipped `D1Adapter` over
real SQLite, `WorkersCron` and `createScheduledHandler`) in
`test/integration/outbox-workers.test.ts`; it has NOT been driven on real workerd.

### A custom store

Any `IOutboxStore` from `@setu-ts/common` can back the outbox — an instance or a `RegistryFactory`.
It must keep the bridge's contract: `append` writes inside the caller's scope; `scanPending` returns
`pending` rows of its own kind in `position` order, strictly after the cursor, without filtering on
`availableAt`; every transition atomically requires the discriminator and expected status; `claim`
also compares the read version and increments it, while `markSent`/`markFailure` require the held
version and answer `claim-lost` on a version miss; `markInvalid` uses a status-only guard and
preserves attempts; `purge` deletes only settled rows older than the cutoff; the optional
`releaseFailed(action, now)` applies `release` to every failed row and answers the count, and
without it `IOutbox.releaseFailed` rejects with `OutboxReleaseFailedUnsupportedError`; `verify`
rejects when the backend cannot serve the relay; and every method rejects rather than throwing
synchronously.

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
collisions only, so build neither name from untrusted input.

Service Bus creates no subscriptions: set `queue` explicitly there and create that subscription. A
named queue matters because on RabbitMQ a queue-less subscriber gets a private queue whose failed
messages are discarded, which would leave the inbox nothing to de-duplicate, and a queue shared by
two topics hands each handler the other topic's messages. Two inbox subscriptions with the same
consumer name on one topic in one application are refused with `InboxConsumerConflictError`, because
each would skip the other's events. Across processes this cannot be detected: give each consumer its
own name.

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

<!-- version:history -->

| Broker        | On a handler failure                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------- |
| RabbitMQ      | retried and then dead-lettered by `consumerRetry` (a durable named queue — the inbox's default)            |
| Redis Streams | retried and then dead-lettered by `consumerRetry`                                                          |
| Service Bus   | retried and then dead-lettered by `consumerRetry` (since 0.14.0), within the platform's max delivery count |
| Pub/Sub       | retried with the subscription's backoff by `consumerRetry` (since 0.14.0), then its dead-letter policy     |
| NATS          | retried and then dead-lettered by `consumerRetry` (since 0.15.0)                                           |
| Kafka         | retried and then dead-lettered by `consumerRetry` (since 0.15.0); its partition waits meanwhile            |
| in-memory     | reported and dropped                                                                                       |

With `maxAttempts`, each failure is counted on a separate row OUTSIDE the rolled-back transaction,
and at the limit the delivery is PARKED and acknowledged: its marker becomes `parked` with the
envelope (up to `maxParkedEnvelopeBytes`), so the partition moves on and every redelivery is
skipped. A parse rejection parks at once — redelivery cannot fix it.

The count is a lower bound (failures at the same moment can count as one, and a failure whose write
to the inbox store is refused or times out is not counted), so parking can come late, never early.
On every external broker (Pub/Sub: with a `deadLetterTopic`) `consumerRetry` (default 5 attempts)
also applies, and whichever budget runs out first wins: set `maxAttempts` below
`consumerRetry.maxAttempts`, to leave room for uncounted failures, or the broker dead-letters the
delivery before it is ever parked. `consumerRetry: false` works too on Kafka, NATS, Pub/Sub and
Service Bus, which deliver the message again. Do not set it on RabbitMQ with an inbox `maxAttempts`:
a failed message is rejected at once, and lost unless the queue has a dead-letter exchange. Redis
Streams has no `false`.

On Service Bus the subscription's platform `maxDeliveryCount` still applies even with
`consumerRetry: false`: set it above the inbox `maxAttempts`. With `consumerRetry` on, each
subscribe reads `maxDeliveryCount` through the admin connection before opening the receiver; see
[Service Bus retries](messaging-brokers.md#service-bus-retries) for the 5 s bound on that read and
the `adminConnectionString` fallback. An existing Pub/Sub subscription's dead-letter policy likewise
still applies. With Pub/Sub ordering and a `deadLetterTopic`, a held-back later message can exhaust
its broker delivery budget through nacks without ever reaching the inbox handler, even with inbox
`maxAttempts: 1`. Aligning these budgets does not guarantee parking for held-back messages. On a
backend that defers writes, a concurrent delivery's park can commit while a sibling's successful
transaction is still open; the sibling then rolls back and acknowledges, and the event ends parked —
recoverable through `release('retry')`.

```typescript
import { CAPABILITIES, type IMessageBroker } from '@setu-ts/common';
import type { IInbox } from '@setu-ts/messaging-plugin';

const inbox = app.services.get<IInbox>(CAPABILITIES.INBOX);
const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);

for (const parked of await inbox.parked()) {
  // `retry` deletes the parked marker and hands back the stored envelope, the only copy left.
  const { topic, envelope } = await inbox.release(parked.rowId, 'retry');
  // Re-publish WITHOUT a deduplicationId: NATS and Service Bus would drop it
  // inside their de-duplication window.
  if (envelope !== undefined) await broker.publish(topic, envelope);
}
```

Release deletes the marker first, so if `broker.publish` fails or the process stops before it, the
inbox keeps no copy: persist or log the returned envelope before publishing, and retry the publish
from that copy.

`release(rowId, 'discard')` keeps the marker as `discarded` with its envelope cleared, so
redeliveries stay skipped. The inbox never re-runs a handler itself — that would bypass the
messaging behaviour chain. A re-publish reaches every consumer group of the topic: groups using an
inbox skip it, groups without one process it again. `parked()` never returns an envelope, and the
health indicator carries a count only.

Parked rows are purged by `retainMs` like every other row, envelope included, so a parked row does
not outlive the window: release or discard a parked delivery within that window (the `inbox`
indicator stays `up` with parked rows in `data.parked` and `data.reasons`), and `discard` clears one
sooner. These are operator capabilities — gate any route that calls them.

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
