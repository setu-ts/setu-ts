# @setu-ts/messaging-plugin — broker messages

**Add it:** `setu add messaging` wires `MessagingPlugin()`; provides `CAPABILITIES.MESSAGING`
(`IMessageBroker`). `setu g subscription` and `setu g responder` add handlers.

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

Needs LoggerPlugin.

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

- SQL outboxes need a nullable text `baggage` column, in the entity too.
- Memory is process-local. Subscribers with the same `queue` compete. One queue serves one topic;
  one `subscribe` per topic may omit `queue` and `fanOut`, others throw. `publish` resolves before
  handlers finish; make consumers idempotent.
- `name` provides only `messaging.<name>`.
- Failures are retried, then dead-lettered (`consumerRetry`); not on memory, nor for `fanOut` on
  RabbitMQ, Redis Streams, Kafka and NATS, nor on RabbitMQ without `queue`. Kafka needs the topic
  `<topic>.dead.<group>`, NATS `_setu_dead.<stream>.>` in the stream, Pub/Sub `deadLetterTopic`.
- `app.stop()` waits up to `drainTimeoutMs` (5000) for running handlers.
- `{ fanOut: true }`: one copy per instance; verify `subscription.fanOut`.
- `delayMs` works on memory, Service Bus, NATS JetStream 2.12+ and Workers Queues; other built-in
  brokers and outbox reject it above 0 (`ScheduledDeliveryUnsupportedError`).
- With `errorHandler`, an RPC timeout is 504, a remote failure 502.

## Other options

- `broker`: memory, redis-streams, rabbitmq, nats, kafka, pubsub, service-bus or custom.
- For `broker: 'nats'`, run `pnpm add @nats-io/transport-node @nats-io/jetstream` and use a
  JetStream-enabled server.
- Check `broker.subscribeBatch` before use; a batch settles as a unit.
- Integration events: `defineIntegrationEvent` (topic `.v<version>`), `publishIntegrationEvent`,
  `onIntegrationEvent`, `causedBy`.
- RPC: `request`/`respond`; consumer `behaviors`; durable `outbox`/`inbox`.
