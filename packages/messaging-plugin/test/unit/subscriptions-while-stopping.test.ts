/** Once the application's stop began, no broker takes a new subscription — and a request still gets its reply. */
import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { IMessageBroker, IPlugin, IRuntimeServices, ISubscription } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import {
  GcpPubSubBroker,
  InMemoryBroker,
  KafkaBroker,
  MessagingPlugin,
  NatsBroker,
  RabbitMqBroker,
  RedisStreamsBroker,
  ServiceBusBroker,
} from '../../src/index.ts';
import type { MessageBrokerAdapter } from '../../src/brokers/message-broker.ts';
import { asBrokerAdapter } from '../../src/brokers/custom-adapter.ts';
import type { ICustomMessageBroker } from '../../src/interfaces/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { pubSubTransport, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeKafkaFactory } from '../fixtures/fake-kafkajs-client.ts';

/** What a broker refuses a new subscription with once the stop began. */
const STOPS =
  'messaging: the application is stopping, so no new subscription is opened; subscribe while it starts';

interface Arm {
  readonly broker: MessageBrokerAdapter;
  /** How many subscriptions the fake holds; `counts` is false when there is no fake. */
  readonly opened: () => number;
  readonly counts: boolean;
  /** Whether the fake routes a request to a responder registered before the stop. */
  readonly replies: boolean;
}

const ARMS: Record<string, (runtime: IRuntimeServices) => Arm> = {
  memory: (runtime) => {
    const broker = new InMemoryBroker(runtime, new JsonSerializer());
    return {
      broker,
      opened: () => 0,
      counts: false,
      replies: true,
    };
  },
  'redis-streams': (runtime) => {
    const client = new FakeRedisStreamsClient({ now: runtime.hrtime });
    const broker = new RedisStreamsBroker(runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    const creates = (): number =>
      client.calls.filter(({ method, args }) => method === 'xgroup' && args[0] === 'CREATE').length;
    return { broker, opened: creates, counts: true, replies: true };
  },
  rabbitmq: (runtime) => {
    const client = new FakeAmqpConnection({ distinctChannels: true });
    const broker = new RabbitMqBroker(runtime, new JsonSerializer(), { client });
    const count = (name: string): number =>
      client.channels
        .map(({ calls }) => calls)
        .flat()
        .filter(({ method }) => method === name).length;
    return {
      broker,
      opened: () => count('consume') - count('cancel'),
      counts: true,
      replies: false,
    };
  },
  nats: (runtime) => {
    const server = new FakeJetStream(runtime, { subjects: ['>'] });
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      // The fake connects twice; a real connection does not once it is closed.
      client: { ...server.client, isClosed: () => false },
      headersFactory: () => new FakeHeaders(),
    });
    return {
      broker,
      opened: () => server.consumers.size,
      counts: true,
      replies: true,
    };
  },
  kafka: (runtime) => {
    const client = new FakeKafkaFactory();
    const broker = new KafkaBroker(runtime, new JsonSerializer(), { client });
    return {
      broker,
      opened: () => client.groupIds.length,
      counts: true,
      replies: true,
    };
  },
  'pub-sub': (runtime) => {
    const fake = pubSubTransport();
    const broker = new GcpPubSubBroker(runtime, new JsonSerializer(), { client: fake.transport });
    return {
      broker,
      opened: () => fake.opens.length,
      counts: true,
      replies: false,
    };
  },
  'service-bus': (runtime) => {
    const fake = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: fake.transport });
    return {
      broker,
      opened: () => fake.opens.length + fake.batches.length,
      counts: true,
      replies: false,
    };
  },
  custom: (runtime) => {
    const subscription = (): Promise<ISubscription> =>
      Promise.resolve({ unsubscribe: () => Promise.resolve() });
    const instance = {
      connect: vi.fn(() => Promise.resolve()),
      disconnect: vi.fn(() => Promise.resolve()),
      publish: vi.fn(() => Promise.resolve()),
      subscribe: vi.fn(() => subscription()),
      subscribeBatch: vi.fn(() => subscription()),
      request: vi.fn(() => Promise.resolve('reply' as never)),
      respond: vi.fn(() => subscription()),
    } satisfies ICustomMessageBroker;
    const broker = asBrokerAdapter(instance, undefined, runtime);
    const opened = (): number =>
      instance.subscribe.mock.calls.length +
      instance.subscribeBatch.mock.calls.length +
      instance.respond.mock.calls.length;
    return { broker, opened, counts: true, replies: true };
  },
};

describe('a stopping application takes no new subscription', () => {
  it.each(Object.entries(ARMS))(
    '%s: the three calls refuse, nothing opens, and a request still gets its reply',
    async (_name, build) => {
      const clock = clockRuntime();
      const { broker, opened, counts, replies } = build(clock.runtime);
      await broker.connect();
      const handler = vi.fn();
      // Before the stop the three calls open their subscriptions.
      await broker.subscribe('work', handler, { queue: 'wq' });
      // Every arm in this table offers batch subscriptions.
      await broker.subscribeBatch!('batch', handler, { queue: 'bq', maxSize: 2, maxWaitMs: 1000 });
      await broker.respond('rpc', () => 'reply');

      await clock.finish(broker.drainHandlers('shared', 0));
      // The stop itself cancels consumers, so the count is read after it.
      const openedAtStop = opened();

      await expect(broker.subscribe('late', handler, { queue: 'lq' })).rejects.toThrow(STOPS);
      await expect(
        broker.subscribeBatch!('late', handler, { queue: 'lq', maxSize: 2, maxWaitMs: 1000 }),
      ).rejects.toThrow(STOPS);
      await expect(broker.respond('late-rpc', () => 'reply')).rejects.toThrow(STOPS);
      await expect(broker.subscribeWithHeaders('late', handler, { queue: 'lq' })).rejects.toThrow(
        STOPS,
      );
      if (counts) expect(opened()).toBe(openedAtStop);

      // The reply inbox still opens: a request whose inbox is not open yet.
      if (replies) {
        await expect(clock.finish(broker.request('rpc', {}))).resolves.toBe('reply');
      }

      // Connected again, subscriptions open again.
      await clock.finish(broker.disconnect());
      await broker.connect();
      const again = opened();
      await broker.subscribe('work', handler, { queue: 'wq2' });
      if (counts) expect(opened()).toBe(again + 1);
      await clock.finish(broker.disconnect());
    },
  );

  it.each(Object.entries(ARMS))(
    '%s: a stop that begins while the broker connects still refuses them',
    async (_name, build) => {
      const clock = clockRuntime();
      const { broker } = build(clock.runtime);
      const connecting = broker.connect();
      await clock.finish(broker.drainHandlers('shared', 0));
      await clock.finish(connecting);
      await expect(broker.subscribe('late', () => {}, { queue: 'lq' })).rejects.toThrow(STOPS);
      await clock.finish(broker.disconnect());
    },
  );

  it('refuses the subscribe of an application plugin that runs at the stop', async () => {
    const seen: string[] = [];
    const subscription = (): Promise<ISubscription> =>
      Promise.resolve({ unsubscribe: () => Promise.resolve() });
    const instance = {
      connect: vi.fn(() => Promise.resolve()),
      disconnect: vi.fn(() => Promise.resolve()),
      publish: vi.fn(() => Promise.resolve()),
      subscribe: vi.fn(() => subscription()),
      request: vi.fn(() => Promise.resolve('reply' as never)),
      respond: vi.fn(() => subscription()),
    } satisfies ICustomMessageBroker;
    const appPlugin: IPlugin = {
      name: 'test-app',
      version: '1.0.0',
      register(ctx) {
        ctx.lifecycle.onStopping(async () => {
          try {
            const broker = application.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
            await broker.subscribe('late', () => {}, { queue: 'lq' });
            seen.push('opened');
          } catch (error) {
            seen.push(error instanceof Error ? error.message : 'not an error');
          }
        });
      },
    };
    const application = createApplication({
      plugins: [RuntimePlugin(), appPlugin, MessagingPlugin({ broker: 'custom', instance })],
    });
    await application.start();
    await application.stop();
    expect(seen).toEqual([STOPS]);
  });
});
