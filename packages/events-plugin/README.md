# @setu-ts/events-plugin

In-process domain events. Registers an `IEventBus` under `CAPABILITIES.EVENTS` (`'events'`), backed
by `InMemoryEventBus`.

For events that must cross a process boundary, use
[`@setu-ts/messaging-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/messaging-plugin)
— or bridge the two with its `EventsMessagingBridge`.

## Installation

```bash
npm install @setu-ts/events-plugin
# Deno: deno add npm:@setu-ts/events-plugin
```

```typescript
import { EventsPlugin } from '@setu-ts/events-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { defineDomainEvent, EventsPlugin } from '@setu-ts/events-plugin';
import { CAPABILITIES, type IEventBus, type IRuntimeServices } from '@setu-ts/common';

const app = createApplication({
  plugins: [RuntimePlugin(), EventsPlugin()],
});
await app.start({ port: 3000 });

// Bind the event bases to the runtime once, then subclass them.
const runtime = app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
const { DomainEvent } = defineDomainEvent(runtime);

class UserCreated extends DomainEvent<{ userId: string }> {
  override readonly type = 'user.created';
}

async function welcome(userId: string): Promise<void> {
  // Deliver the welcome message through your own transport.
  await Promise.resolve(userId);
}

const bus = app.services.get<IEventBus>(CAPABILITIES.EVENTS);
bus.subscribe<{ userId: string }>('user.created', async (event) => {
  await welcome(event.data.userId);
});

await bus.publish(new UserCreated({ userId: '123' }));
await bus.publishBatch([new UserCreated({ userId: '124' }), new UserCreated({ userId: '125' })]);
```

A publish is delivered to exactly the handlers subscribed when it was called. Subscribing or
unsubscribing during a dispatch takes effect from the next publish. The function returned by
`subscribe` removes only its own subscription, and calling it again does nothing.

An event handler can refresh a local read view. For example, track newly created users as long as a
local dashboard needs the data:

```typescript
import type { IEventBus } from '@setu-ts/common';

export function trackNewUsers(bus: IEventBus) {
  const userIds = new Set<string>();
  const stop = bus.subscribe<{ userId: string }>('user.created', (event) => {
    userIds.add(event.data.userId);
  });
  return { userIds, stop }; // call stop() when the view closes
}
```

## Aggregate-local domain events

An aggregate can retain the facts raised during its current operation without inheriting a framework
base class or publishing while its persistence policy is unresolved:

```typescript
import { createDomainEvents, type IDomainEvent } from '@setu-ts/events-plugin';
import { CAPABILITIES, type IEventBus, type IRuntimeServices } from '@setu-ts/common';

class Order {
  readonly events = createDomainEvents();

  place(event: IDomainEvent<{ readonly orderId: string }>): void {
    // Check invariants and mutate order state first.
    this.events.record(event);
  }
}

async function dispatchAfterSave(bus: IEventBus, event: IDomainEvent<unknown>): Promise<void> {
  // Runs after the aggregate is saved. A rejection leaves the event pending, so
  // the loop below removes it only once it has been published.
  await bus.publish(event);
}

function orderPlaced(
  runtime: IRuntimeServices,
  orderId: string,
): IDomainEvent<{ readonly orderId: string }> {
  return {
    type: 'OrderPlaced',
    id: 'event-1',
    occurredOn: new Date(runtime.now()),
    data: { orderId },
  };
}

const bus = app.services.get<IEventBus>(CAPABILITIES.EVENTS);
const order = new Order();
order.place(orderPlaced(runtime, 'order-1'));

// The application owns this boundary: save the aggregate, then dispatch or
// persist the pending facts. Remove or clear only after its chosen policy succeeds.
const pending = order.events.pending();
for (const domainEvent of pending) {
  await dispatchAfterSave(bus, domainEvent);
  order.events.remove(domainEvent);
}
```

`pending()` returns an ordered snapshot, so it never exposes the recorder's mutable collection.
`remove(event)` compares the exact event reference, removes only the first occurrence, and returns
`false` without mutation when that reference is absent. A reconstructed aggregate creates a fresh
recorder and therefore begins with no pending facts. This helper never calls `IEventBus`; automatic
publication and durable outbox coordination remain application responsibilities.

## Options

| Option         | Type                                            | Default          | Description                                                                                                                |
| -------------- | ----------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `handlers`     | `EventHandlerRegistration[]`                    | `[]`             | `{ type, handler }` pairs to subscribe at the start; `handler` is an instance or a factory that gets the service registry. |
| `async`        | `boolean`                                       | `false`          | `false`: `publish` waits for the handlers. `true`: it returns at once.                                                     |
| `errorHandler` | `(error: unknown, event: IDomainEvent) => void` | logs the failure | Where handler failures go.                                                                                                 |
| `diagnostics`  | `EventsDiagnosticsOptions`                      | off              | See [Diagnostics](#diagnostics).                                                                                           |

**A failing handler never makes `publish` reject.** By default its error is logged, or printed as
one line when no logger is registered. `errorHandler` may be asynchronous; when it fails itself,
that is logged the same way, and the remaining subscribers still run.

With `async: true`, `app.stop()` waits for running handlers and for the events they publish. The
wait ends at `hookTimeoutMs` of `app.start()`, 30 seconds by default. Then `stop()` rejects and a
warning counts the calls that were unfinished. A handler must not await `app.stop()`: each would
wait for the other. Work that must survive a crash belongs in a queue or in the outbox of
`@setu-ts/messaging-plugin`.

## Publish after the transaction

Publish when the transaction has committed, not inside it. A handler then sees the stored data, and
nothing is announced that is rolled back:

```typescript
import type { IEventBus } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

async function placeOrder(db: IDatabaseService, bus: IEventBus, id: string): Promise<void> {
  const order = await db.transaction((uow) =>
    uow.getRepository<{ id: string }>('Order').create({ id }),
  );
  await bus.publish({
    type: 'order.placed',
    id: crypto.randomUUID(),
    occurredOn: new Date(),
    data: { orderId: order.id },
  });
}
```

Code that may run inside a caller's transaction can use `onSettled` of `ITransactionScope` instead;
see the
[transactions guide](https://github.com/setu-ts/setu-ts/blob/main/docs/database-transactions.md#deferring-work-until-the-callers-transaction-settles).

## Diagnostics

`EventsPlugin({ diagnostics })` opts into minimized event-dispatch observations for the local
diagnostics connector's `GET /v1/event` (`@setu-ts/diagnostics-plugin`). It is an acknowledgement,
not a toggle: the option is absent by default, and when supplied `enabled` must be the literal
`true` — `enabled: false` is refused at construction.

| Field     | Type                     | Meaning                                                                  |
| --------- | ------------------------ | ------------------------------------------------------------------------ |
| `enabled` | `true`                   | Explicit opt-in; must be the literal `true`.                             |
| `alias`   | `string`                 | Display alias for this bus instance; never derived from the plugin name. |
| `events`  | `Record<string, string>` | Exact event type → approved display alias. At most 64 entries.           |

Only the exact event types listed in `events` are observed, each aggregated under its approved
alias; a type outside the map is neither observed nor counted, and handler function names and
identities are never captured. No payload, identifier or thrown value is admitted to the collector.
`setu devtool enable` writes this option for you; this section is for the reader who configures it
by hand. Enable only on an approved development dataset.

```typescript
import { EventsPlugin } from '@setu-ts/events-plugin';

EventsPlugin({
  diagnostics: {
    enabled: true,
    alias: 'orders',
    events: { OrderPlaced: 'OrderPlaced', OrderCancelled: 'OrderCancelled' },
  },
});
```

## Exports

| Export                     | Kind      |
| -------------------------- | --------- |
| `createDomainEvents`       | function  |
| `defineDomainEvent`        | function  |
| `EventsPlugin`             | function  |
| `subscribeHandler`         | function  |
| `DomainEvent`              | class     |
| `InMemoryEventBus`         | class     |
| `IntegrationEvent`         | class     |
| `EventHandlerRegistration` | interface |
| `EventsDiagnosticsOptions` | interface |
| `EventsPluginOptions`      | interface |
| `IDomainEvent`             | interface |
| `IDomainEvents`            | interface |
| `IEventBus`                | interface |
| `IEventHandler`            | interface |
| `EventHandler`             | type      |
| `Unsubscribe`              | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#eventsplugin-setu-tsevents-plugin).
