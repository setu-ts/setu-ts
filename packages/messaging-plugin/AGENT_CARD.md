# @setu-ts/messaging-plugin — broker messages

**Add it:** `setu add messaging` wires `MessagingPlugin()`; provides `CAPABILITIES.MESSAGING`
(`IMessageBroker`). `setu g subscription` and `setu g responder` write wired handlers.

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

- Tracing forwards allowlisted baggage. SQL outboxes need nullable text `baggage` in the table and
  entity.
- Memory is process-local. Subscribers with the same `queue` compete. One queue serves one topic,
  and only one `subscribe` per topic may leave out both `queue` and `fanOut`; others throw.
  `publish` resolves before handlers finish; make consumers idempotent.
- `name` provides only `messaging.<name>`.
- A failing message is retried on every broker except memory, then dead-lettered; `consumerRetry`
  changes it. Not retried: `fanOut` on RabbitMQ, Redis Streams, Kafka and NATS, and RabbitMQ
  subscriptions without `queue`. On Kafka create the topic `<topic>.dead.<group>`, on NATS add
  `_setu_dead.<stream>.>` to the stream. Pub/Sub needs `deadLetterTopic`.
- `app.stop()` waits up to `drainTimeoutMs` (5000) for running handlers.
- `{ fanOut: true }`: one copy per instance; verify `subscription.fanOut`.
- `delayMs` schedules on memory, Service Bus, NATS JetStream 2.12+ and Workers Queues. Unsupported
  brokers and outbox reject positive delays with `ScheduledDeliveryUnsupportedError` from
  @setu-ts/common. Publishing `x-opt-*` headers rejects with RangeError.
- With `errorHandler`, RPC timeout is 504 and remote failure is 502 without remote text.
- After commit, `outbox.dispatch()` skips the relay wait.

## Other options

- `broker`: memory, redis-streams, rabbitmq, nats, kafka, pubsub, service-bus or custom.
- Check `broker.subscribeBatch` before use. Set maxSize and maxWaitMs. The handler settles the batch
  as a unit.
- Use `defineIntegrationEvent` with a `.v<version>` topic, `publishIntegrationEvent` to publish,
  `onIntegrationEvent` to consume, and `causedBy` to link events. Invalid envelopes can throw
  `IntegrationEventRejectedError`.
- RPC: `request`/`respond`; consumer `behaviors`; durable `outbox`/`inbox`.
