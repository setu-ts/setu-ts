# @setu-ts/messaging-plugin — broker messages

**Add it:** `setu add messaging` wires `MessagingPlugin()`; provides `CAPABILITIES.MESSAGING`
(`IMessageBroker`).

## Publish

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IMessageBroker, IRouterApi } from '@setu-ts/common';

export function registerOrderRoutes(router: IRouterApi): void {
  router.post('/orders/:id/placed', {
    handler: async (ctx) => {
      const broker = ctx.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish('orders.placed', { orderId: ctx.params.id! });
      return ctx.response.status(202).json({ accepted: true });
    },
  });
}
```

## Subscribe

```ts
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';

export const messaging = MessagingPlugin({
  subscriptions: [(services) => ({
    topic: 'orders.placed',
    options: { queue: 'billing' },
    handler: async (message) => {
      services.get<ILogger>(CAPABILITIES.LOGGER).info('Order received', { message });
    },
  })],
});
```

## Behaviour

- Tracing forwards allowlisted baggage. SQL outboxes need nullable text `baggage` in the table and
  entity.
- Memory is process-local. Shared queues compete; other subscribers get copies. `publish` resolves
  before handlers finish; make consumers idempotent.
- Factories resolve at `onInit`; this example needs a logger.
- `name` provides only `messaging.<name>`.
- Pub/Sub and Service Bus retry by default; `consumerRetry: false` disables.
- `{ fanOut: true }`: one copy per instance; verify `subscription.fanOut`.
- Service Bus: `publishTimeoutMs` 15000 (0 unbounded); `maxConcurrentCalls` 1 (1–1000), with
  reordering above 1. Reply inboxes and fan-out subscriptions expire after 5 min idle. Receive
  outages affect readiness.
- With `errorHandler`, RPC timeout is 504 and remote failure is 502 without remote text.
- After commit, `outbox.dispatch()` avoids a relay interval of latency. Full successful sweeps
  yield; one saturation warning, info on recovery.

## Other options

- `broker`: memory, redis-streams, rabbitmq, nats, kafka, pubsub, service-bus or custom.
- Custom `ICustomMessageBroker`: can support `delayMs` and `subscribeBatch`. Tracing uses
  `publishWithHeaders`/`requestWithHeaders`. `subscribe` supplies headers and confirms `fanOut`.
  `isHealthy` feeds reachability.
- RPC: `request`/`respond`; consumer `behaviors`; durable `outbox`/`inbox`.
