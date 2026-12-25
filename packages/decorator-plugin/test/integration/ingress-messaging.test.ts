import { beforeEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IInboxStore,
  IMessageBroker,
  IServiceRegistry,
  RegistryFactory,
} from '@setu-ts/common';
import { createDatabaseInboxStore, DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';
import { IdempotencyPlugin, idempotentIngress } from '@setu-ts/idempotency-plugin';
import { createApplication } from '@setu-ts/kernel';
import {
  RemoteHandlerError,
  defineIntegrationEvent,
  MessagingPlugin,
  onIntegrationEvent,
  publishIntegrationEvent,
} from '@setu-ts/messaging-plugin';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';

import {
  DecoratorPlugin,
  Respond,
  Subscribe,
  SubscribeBatch,
  Subscription,
  UseIngressBehaviors,
} from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

async function until(predicate: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

describe('decorated messaging ingress through the real in-memory broker', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('answers a broker.request from a @Respond method with its returned value', async () => {
    class Pricing {
      @Respond('pricing.quote')
      quote(request: { readonly sku: string }): { readonly cents: number } {
        return { cents: request.sku === 'tea' ? 4250 : 999 };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Pricing] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await expect(broker.request('pricing.quote', { sku: 'tea' })).resolves.toEqual({
        cents: 4250,
      });
      await expect(broker.request('pricing.quote', { sku: 'jam' })).resolves.toEqual({
        cents: 999,
      });
    } finally {
      await app.stop();
    }
  });

  it('awaits an async @Respond method and returns its resolved value', async () => {
    class Pricing {
      @Respond('pricing.async')
      async quote(request: { readonly cents: number }): Promise<{ readonly total: number }> {
        const doubled = await Promise.resolve(request.cents * 2);
        return { total: doubled };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Pricing] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await expect(broker.request('pricing.async', { cents: 21 })).resolves.toEqual({ total: 42 });
    } finally {
      await app.stop();
    }
  });

  it('propagates a @Respond method throw to the requesting caller', async () => {
    class Pricing {
      @Respond('pricing.failing')
      quote(_request: { readonly sku: string }): { readonly cents: number } {
        throw new Error('quote exploded');
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Pricing] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      const failure = await broker.request('pricing.failing', { sku: 'tea' }).then(
        () => {
          throw new Error('expected the request to reject');
        },
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(RemoteHandlerError);
      expect((failure as RemoteHandlerError).remoteMessage).toBe('quote exploded');
    } finally {
      await app.stop();
    }
  });

  it('refuses @UseIngressBehaviors on a @Respond method at start', async () => {
    class Pricing {
      @Respond('pricing.behaved')
      @UseIngressBehaviors({ handle: async (_context, next) => await next() })
      quote(): { readonly cents: number } {
        return { cents: 1 };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Pricing] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'Pricing.quote uses @UseIngressBehaviors, but its decorated ingress does not support IIngressBehavior. No ingress behaviours run on a responder',
      );
    } finally {
      await app.stop();
    }
  });

  it('lets @Respond declare fanOut and queue together, as broker.respond does', async () => {
    // The subscribe-side rule (`wantsFanOut`) does not apply to a responder:
    // `broker.respond` warns once about the ignored `fanOut` and honours the
    // `queue` as the competing-responder group.
    class Pricing {
      @Respond('pricing.fanout', { fanOut: true, queue: 'pricing-workers' })
      quote(_request: { readonly sku: string }): { readonly cents: number } {
        return { cents: 7 };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Pricing] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await expect(broker.request('pricing.fanout', { sku: 'tea' })).resolves.toEqual({
        cents: 7,
      });
    } finally {
      await app.stop();
    }
  });

  it('refuses two primary ingress decorators on one method', async () => {
    class Both {
      @Respond('pricing.doubled')
      @Subscribe('pricing.doubled')
      handle(): void {}
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Both] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        /Both\.handle has multiple primary ingress decorators \(messaging and messaging-respond\)/,
      );
    } finally {
      await app.stop();
    }
  });

  it('delivers a batch of messages to a @SubscribeBatch method', async () => {
    const delivered: number[] = [];
    class Ingest {
      @SubscribeBatch('ingest.events', { maxSize: 2 })
      handle(messages: readonly { readonly message: { readonly id: number } }[]): void {
        for (const entry of messages) {
          delivered.push(entry.message.id);
        }
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Ingest] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish('ingest.events', { id: 1 });
      await broker.publish('ingest.events', { id: 2 });
      await until(() => delivered.length === 2, 'the decorated batch consumer');
      expect(delivered).toEqual([1, 2]);
    } finally {
      await app.stop();
    }
  });

  it('passes the batch bounds through, splitting deliveries at maxSize', async () => {
    const batches: number[] = [];
    class Ingest {
      @SubscribeBatch('ingest.bounded', { maxSize: 2, maxWaitMs: 50 })
      handle(messages: readonly { readonly message: { readonly id: number } }[]): void {
        batches.push(messages.length);
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Ingest] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      for (const id of [1, 2, 3]) {
        await broker.publish('ingest.bounded', { id });
      }
      await until(() => batches.length === 2, 'both batch deliveries');
      expect(batches).toEqual([2, 1]);
    } finally {
      await app.stop();
    }
  });

  it('runs an ingress behaviour around the batch with kind messaging-batch', async () => {
    const seen: {
      readonly kind: string;
      readonly payloadLength: number;
      readonly consumer: string | undefined;
    }[] = [];
    let handlerRan = false;
    class Ingest {
      @SubscribeBatch('ingest.behaved', { maxSize: 2, queue: 'ingest-workers' })
      @UseIngressBehaviors({
        handle: (context, next) => {
          const payload = context.payload as readonly unknown[];
          seen.push({
            kind: context.kind,
            payloadLength: payload.length,
            consumer: context.consumer,
          });
          return next();
        },
      })
      handle(_messages: readonly unknown[]): void {
        handlerRan = true;
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Ingest] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish('ingest.behaved', { id: 1 });
      await broker.publish('ingest.behaved', { id: 2 });
      await until(() => seen.length === 1, 'the batch behaviour');
      expect(seen).toEqual([
        { kind: 'messaging-batch', payloadLength: 2, consumer: 'ingest-workers' },
      ]);
      expect(handlerRan).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it('refuses batch options outside the committed bounds at start', async () => {
    class Ingest {
      @SubscribeBatch('ingest.invalid', { maxSize: 0 })
      handle(_messages: readonly unknown[]): void {}
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Ingest] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(/batch subscribe options maxSize/);
    } finally {
      await app.stop();
    }
  });

  it('subscribes the definition a @Subscription method returns and delivers a message', async () => {
    const received: string[] = [];
    class Consumers {
      @Subscription()
      orders(): {
        readonly topic: string;
        readonly handler: (message: unknown) => void;
      } {
        return {
          topic: 'orders.created',
          handler: (message: unknown) => {
            received.push((message as { readonly id: string }).id);
          },
        };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Consumers] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish('orders.created', { id: 'o-1' });
      await until(() => received.length === 1, 'the produced subscription');
      expect(received).toEqual(['o-1']);
    } finally {
      await app.stop();
    }
  });

  it('calls a definition that is a class instance on that instance', async () => {
    /** A definition whose handler reads its own fields. */
    class Orders {
      readonly topic = 'orders.created.v1';
      readonly seen: unknown[] = [];
      handler(message: unknown): void {
        this.seen.push(message);
      }
    }
    const definition = new Orders();
    class Consumers {
      @Subscription()
      orders() {
        return definition;
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Consumers] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish(definition.topic, { id: 'o-1' });
      await until(() => definition.seen.length === 1, 'the instance to receive the message');
      expect(definition.seen).toEqual([{ id: 'o-1' }]);
    } finally {
      await app.stop();
    }
  });

  it('calls a @Subscription factory with the service registry', async () => {
    const received: string[] = [];
    let factoryArg: unknown;
    class Consumers {
      @Subscription()
      orders(): (services: unknown) => {
        readonly topic: string;
        readonly handler: (message: unknown) => void;
      } {
        return (services: unknown) => {
          factoryArg = services;
          return {
            topic: 'orders.produced',
            handler: (message: unknown) => {
              received.push((message as { readonly id: string }).id);
            },
          };
        };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Consumers] })],
    });
    await app.start();
    try {
      expect(typeof (factoryArg as { get?: unknown }).get).toBe('function');
      expect(typeof (factoryArg as { has?: unknown }).has).toBe('function');
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish('orders.produced', { id: 'o-2' });
      await until(() => received.length === 1, 'the factory-produced subscription');
      expect(received).toEqual(['o-2']);
    } finally {
      await app.stop();
    }
  });

  it('refuses a @Subscription method whose return is not a definition', async () => {
    class Broken {
      @Subscription()
      malformed(): unknown {
        return { topic: 42, handler: 'not-a-function' };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Broken] })],
    });
    try {
      const started = app.start();
      await expect(started).rejects.toBeInstanceOf(TypeError);
      await expect(started).rejects.toThrow(/Broken\.malformed/);
    } finally {
      await app.stop();
    }
  });

  it('refuses a @Subscription method that returns nothing', async () => {
    class Broken {
      @Subscription()
      empty(): unknown {
        return undefined;
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Broken] })],
    });
    try {
      const started = app.start();
      await expect(started).rejects.toBeInstanceOf(TypeError);
      await expect(started).rejects.toThrow(/Broken\.empty/);
    } finally {
      await app.stop();
    }
  });

  it('refuses a @Subscription definition whose options is not an object', async () => {
    // cr-f0083c01: `options: 42` used to start silently — the guard read only
    // `topic` and `handler`.
    class Broken {
      @Subscription()
      malformed(): unknown {
        return { topic: 'orders.options-primitive', handler: () => {}, options: 42 };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Broken] })],
    });
    try {
      const started = app.start();
      await expect(started).rejects.toBeInstanceOf(TypeError);
      await expect(started).rejects.toThrow(/Broken\.malformed/);
    } finally {
      await app.stop();
    }
  });

  it('refuses a @Subscription definition whose queue is not a string', async () => {
    class Broken {
      @Subscription()
      malformed(): unknown {
        return { topic: 'orders.queue-number', handler: () => {}, options: { queue: 5 } };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Broken] })],
    });
    try {
      const started = app.start();
      await expect(started).rejects.toBeInstanceOf(TypeError);
      await expect(started).rejects.toThrow(/Broken\.malformed/);
    } finally {
      await app.stop();
    }
  });

  it('refuses a @Subscription definition whose options carry an unknown key, naming the key', async () => {
    // cr-L3: the guard read only `queue` and `fanOut`, so a case typo passed
    // and was ignored — a silent non-fanOut, non-grouped subscription. The
    // resolver now refuses any key outside `SubscribeOptions`, naming it.
    class Broken {
      @Subscription()
      mistyped(): unknown {
        return { topic: 'orders.options-typo', handler: () => {}, options: { fanout: true } };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Broken] })],
    });
    try {
      const started = app.start();
      await expect(started).rejects.toBeInstanceOf(TypeError);
      await expect(started).rejects.toThrow(/Broken\.mistyped/);
      await expect(started).rejects.toThrow(/unknown option 'fanout'/);
    } finally {
      await app.stop();
    }
  });

  it('refuses fanOut together with queue in a @Subscription definition, naming the method', async () => {
    // The conflict `@Subscribe` refuses in the pre-pass, refused here too:
    // a broker-side refusal names neither the class nor the method. The
    // pre-pass throws a RangeError for it, and so does this form — the same
    // wording AND error class, so `instanceof RangeError` cannot split by
    // decorator.
    class Broken {
      @Subscription()
      conflicted(): unknown {
        return {
          topic: 'orders.fanout-queue',
          handler: () => {},
          options: { fanOut: true, queue: 'g' },
        };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Broken] })],
    });
    try {
      const started = app.start();
      await expect(started).rejects.toBeInstanceOf(RangeError);
      await expect(started).rejects.toThrow(/Broken\.conflicted/);
      await expect(started).rejects.toThrow(
        /declares fanOut and queue together; a fanOut subscription is independent by definition/,
      );
    } finally {
      await app.stop();
    }
  });

  it('starts a @Subscription definition with a queue option and delivers', async () => {
    const received: string[] = [];
    class Consumers {
      @Subscription()
      orders(): {
        readonly topic: string;
        readonly handler: (message: unknown) => void;
        readonly options: { readonly queue: string };
      } {
        return {
          topic: 'orders.queued',
          handler: (message: unknown) => {
            if (typeof message !== 'object' || message === null || !('id' in message)) {
              throw new TypeError('expected a message with an id');
            }
            received.push(String(message.id));
          },
          options: { queue: 'consumers' },
        };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Consumers] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish('orders.queued', { id: 'o-q1' });
      await until(() => received.length === 1, 'the queued produced subscription');
      expect(received).toEqual(['o-q1']);
    } finally {
      await app.stop();
    }
  });

  it('delivers a real integration event through @Subscription and onIntegrationEvent', async () => {
    const orderPlaced = defineIntegrationEvent<{ readonly orderId: string }>({
      type: 'orders.placed',
      version: 1,
      topic: 'orders.placed.v1',
      parse: (value) => value as { readonly orderId: string },
    });
    const payloads: string[] = [];
    class Consumers {
      @Subscription()
      orders(): ReturnType<typeof onIntegrationEvent<{ readonly orderId: string }>> {
        return onIntegrationEvent(orderPlaced, (payload) => {
          payloads.push(payload.orderId);
        });
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Consumers] })],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await publishIntegrationEvent(createFakeRuntime(), broker, orderPlaced, {
        orderId: 'o-9',
      });
      await until(() => payloads.length === 1, 'the integration-event handler');
      expect(payloads).toEqual(['o-9']);
    } finally {
      await app.stop();
    }
  });

  it('delivers the INBOX form of onIntegrationEvent through @Subscription, inbox active first', async () => {
    // The pin: the inbox store is VERIFIED (messaging-plugin's onInit) before
    // the decorated method runs (DecoratorPlugin's onInit, which resolves the
    // factory and subscribes). MessagingPlugin's priority (NORMAL) beats
    // DecoratorPlugin's (LOW), and CAPABILITIES.MESSAGING sits in the
    // decorator plugin's optionalDependencies. The gate proves the AWAIT, not
    // just the call: 'inbox-verified' lands only after the store's verify
    // RESOLVED and the test released it, so a messaging onInit that called
    // verify without awaiting it would let 'subscription-produced' pass the
    // held gate first.
    const order: string[] = [];
    let verifyEntered = false;
    let releaseVerify: (() => void) | undefined;
    const verifyHeld = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    const storeFactory = createDatabaseInboxStore();
    // A delegating wrapper, not a prototype trick: the real store uses
    // private fields, so every call must land on the built instance itself.
    const store: RegistryFactory<IInboxStore> = (services: IServiceRegistry) => {
      const built = storeFactory(services);
      return {
        find: (markerId) => built.find(markerId),
        run: (marker, work) => built.run(marker, work),
        recordFailure: (ids, update) => built.recordFailure(ids, update),
        park: (marker) => built.park(marker),
        parked: (limit) => built.parked(limit),
        release: (ids, action, now) => built.release(ids, action, now),
        stats: () => built.stats(),
        purge: (before, limit) => built.purge(before, limit),
        verify: () => {
          verifyEntered = true;
          return built.verify().then(async () => {
            await verifyHeld;
            order.push('inbox-verified');
          });
        },
      };
    };

    const peopleHired = defineIntegrationEvent<{ readonly personId: string }>({
      type: 'people.hired',
      version: 1,
      topic: 'people.hired.v1',
      parse: (value) => value as { readonly personId: string },
    });
    const payloads: string[] = [];
    class Consumers {
      @Subscription()
      orders(): unknown {
        order.push('subscription-produced');
        return onIntegrationEvent(
          peopleHired,
          async (payload, _envelope, _metadata, uow: IUnitOfWork) => {
            payloads.push(payload.personId);
            await uow.getRepository<Record<string, unknown>>('Person').create({
              id: payload.personId,
            });
          },
          { inbox: { consumer: 'decorator-ingress' } },
        );
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        SchedulerPlugin(),
        DatabasePlugin({ type: 'memory' }),
        MessagingPlugin({ inbox: { store } }),
        DecoratorPlugin({ ingress: [Consumers] }),
      ],
    });
    const started = app.start();
    try {
      // Start is in flight and the store's verify has been ENTERED, but the
      // gate holds its completion: nothing downstream of the awaited verify
      // may have run yet. The wait sits INSIDE the try, and the finally
      // releases the gate and settles the start: a timeout here (verify never
      // entered) must not leak the app into the worker or leave the start
      // pending with an unhandled rejection.
      await until(() => verifyEntered, 'the inbox store verify');
      expect(order).toEqual([]);
      releaseVerify!();
      await started;
      expect(order).toEqual(['inbox-verified', 'subscription-produced']);
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await publishIntegrationEvent(createFakeRuntime(), broker, peopleHired, {
        personId: 'p-9',
      });
      await until(() => payloads.length === 1, 'the inbox-form handler');
      expect(payloads).toEqual(['p-9']);
      // The delivery went THROUGH the inbox: the store holds the processed
      // marker, and the business write committed with it.
      const markers = await app.services
        .get<IDatabaseService>(CAPABILITIES.DATABASE)
        .getRepository<Record<string, unknown>>('Inbox')
        .findAll();
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatchObject({ consumer: 'decorator-ingress', status: 'processed' });
      const people = await app.services
        .get<IDatabaseService>(CAPABILITIES.DATABASE)
        .getRepository<Record<string, unknown>>('Person')
        .findAll();
      expect(people).toHaveLength(1);
    } finally {
      releaseVerify?.();
      await started.catch(() => {});
      await app.stop();
    }
  });

  it('lets idempotentIngress deduplicate a @Subscribe topic through its consumer', async () => {
    const handled: string[] = [];
    class Orders {
      @Subscribe('orders.dedup')
      @UseIngressBehaviors(idempotentIngress({ topics: ['orders.dedup'] }))
      onOrder(message: { readonly id: string }): void {
        handled.push(message.id);
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        LoggerPlugin(),
        IdempotencyPlugin(),
        MessagingPlugin(),
        DecoratorPlugin({ ingress: [Orders] }),
      ],
    });
    await app.start();
    try {
      const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
      await broker.publish('orders.dedup', { id: 'o-1' }, { deduplicationId: 'dup-1' });
      await until(() => handled.length === 1, 'the first delivery');
      // The duplicate id is SKIPPED (the behaviour claims it as completed), and
      // a different id is processed: the envelope carried a consumer identity,
      // where a missing one refuses every listed delivery consumer-missing.
      await broker.publish('orders.dedup', { id: 'o-1' }, { deduplicationId: 'dup-1' });
      await broker.publish('orders.dedup', { id: 'o-2' }, { deduplicationId: 'dup-2' });
      await until(() => handled.length === 2, 'the new id');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(handled).toEqual(['o-1', 'o-2']);
    } finally {
      await app.stop();
    }
  });
});
