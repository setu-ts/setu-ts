/** A subscription or a connection that is still opening when the broker stops. */
import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { IMessageBroker, IRuntimeServices } from '@setu-ts/common';
import type { DrainPhase } from '../../src/brokers/handler-drain.ts';
import type { MessageBrokerAdapter } from '../../src/brokers/message-broker.ts';
import {
  KafkaBroker,
  MessagingPlugin,
  NatsBroker,
  RabbitMqBroker,
  RedisStreamsBroker,
  ServiceBusBroker,
} from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import type { FakeKafkaConsumer } from '../fixtures/fake-kafkajs-client.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeKafkaFactory } from '../fixtures/fake-kafkajs-client.ts';

/** Holds back the next call of one method until the gate opens. */
function holdNext<T extends object>(target: T, method: keyof T, gate: Promise<void>): void {
  const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
  vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method as string)
    // One call only: the ones after it are not part of the opening.
    .mockImplementationOnce(async (...args) => {
      await gate;
      return await original(...args);
    });
}

interface Arm {
  readonly broker: MessageBrokerAdapter;
  /** Holds back the step that opens the subscription. */
  hold(gate: Promise<void>): void;
  /** Consumers that would still receive. */
  receiving(): number;
}

const ARMS: Record<string, (runtime: IRuntimeServices) => Promise<Arm>> = {
  'redis-streams': async (runtime) => {
    const client = new FakeRedisStreamsClient({ now: runtime.hrtime });
    await client.xadd('t', '1-1', 'payload', '1');
    const broker = new RedisStreamsBroker(runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    return {
      broker,
      hold: (gate) => {
        holdNext(client, 'xinfo', gate);
        holdNext(client, 'xrevrange', gate);
      },
      receiving: () =>
        client.calls.filter(({ method }) => method === 'xreadgroup' || method === 'xread').length,
    };
  },
  rabbitmq: async (runtime) => {
    const client = new FakeAmqpConnection();
    const channel = await client.createConfirmChannel();
    const count = (name: string): number =>
      channel.calls.filter(({ method }) => method === name).length;
    return {
      broker: new RabbitMqBroker(runtime, new JsonSerializer(), { client }),
      hold: (gate) => holdNext(channel, 'assertQueue', gate),
      receiving: () => count('consume') - count('cancel'),
    };
  },
  kafka: (runtime) => {
    const client = new FakeKafkaFactory();
    const consumers: FakeKafkaConsumer[] = [];
    const create = client.consumer.bind(client);
    let held: Promise<void> | undefined;
    vi.spyOn(client, 'consumer').mockImplementation((options) => {
      const consumer = create(options);
      consumers.push(consumer);
      if (held !== undefined) holdNext(consumer, 'connect', held);
      return consumer;
    });
    return Promise.resolve({
      broker: new KafkaBroker(runtime, new JsonSerializer(), { client }),
      hold: (gate) => void (held = gate),
      receiving: () =>
        consumers.filter(({ calls }) => !calls.some(({ method }) => method === 'disconnect'))
          .length,
    });
  },
  nats: async (runtime) => {
    const server = new FakeJetStream(runtime, { subjects: ['t', '_setu_dead.MESSAGING.>'] });
    const { client } = server;
    const { consumers } = (await client.jetstreamManager()) as {
      consumers: { add(stream: string, config: object): Promise<object> };
    };
    let open = 0;
    const get = client.jetstream.bind(client);
    vi.spyOn(client, 'jetstream').mockImplementation(() => {
      const js = get() as { consumers: { get(stream: string, name: string): Promise<object> } };
      const find = js.consumers.get;
      js.consumers.get = async (stream, name) => {
        const consumer = (await find(stream, name)) as {
          consume(options: object): Promise<{ stop(): void }>;
          fetch(options: object): Promise<{ close(): Promise<void> }>;
        };
        return {
          // A message that is there already arrives as soon as it consumes.
          consume: async (options: object) => {
            server.store('t', '1');
            open++;
            const handle = await consumer.consume(options);
            return { stop: () => (open--, handle.stop()) };
          },
          fetch: (options: object) => (open++, consumer.fetch(options)),
        };
      };
      return js;
    });
    return {
      broker: new NatsBroker(runtime, new JsonSerializer(), {
        client,
        headersFactory: () => new FakeHeaders(),
      }),
      hold: (gate) => holdNext(consumers, 'add', gate),
      receiving: () => open,
    };
  },
  'service-bus': (runtime) => {
    const fake = serviceBusTransport();
    return Promise.resolve({
      broker: new ServiceBusBroker(runtime, new JsonSerializer(), { client: fake.transport }),
      hold: (gate) => {
        holdNext(fake.transport, 'open', gate);
        holdNext(fake.transport, 'openBatch', gate);
      },
      receiving: () =>
        [...fake.opens, ...fake.batches].filter(({ close }) => close.mock.calls.length === 0)
          .length,
    });
  },
};

const CASES = Object.keys(ARMS).flatMap((arm) =>
  (['subscribe', 'subscribeBatch'] as const).flatMap((method) =>
    (['shared', 'rest'] as const).map((phase) => [arm, method, phase] as const),
  ),
);

async function open(
  name: string,
  method: 'subscribe' | 'subscribeBatch',
  phase: DrainPhase,
  stops: DrainPhase,
) {
  const clock = clockRuntime();
  const arm = await ARMS[name]!(clock.runtime);
  await arm.broker.connect();
  const gate = Promise.withResolvers<void>();
  arm.hold(gate.promise);
  const handler = vi.fn();
  const options = phase === 'rest' ? ({ fanOut: true } as const) : { queue: 'g' };
  const outcome = arm.broker[method]!('t', handler, options).then(
    () => 'open',
    (error: Error) => error.message,
  );
  await flushCloud();
  await expect(clock.finish(arm.broker.drainHandlers!(stops, 5_000))).resolves.toBe(0);
  gate.resolve();
  const result = await clock.finish(outcome);
  await clock.advance(20);
  return { ...arm, clock, handler, result };
}

describe('a subscription that opens while its phase stops', () => {
  it.each(CASES)('%s %s, %s: is refused and receives nothing', async (name, method, phase) => {
    const { broker, clock, handler, receiving, result } = await open(name, method, phase, phase);
    expect(result).toMatch(/disconnected while subscribing$/u);
    expect(receiving()).toBe(0);
    expect(handler).not.toHaveBeenCalled();
    await clock.finish(broker.disconnect());
  });

  it.each(CASES)('%s %s, %s: opens when the other phase stops', async (name, method, phase) => {
    const other = phase === 'rest' ? 'shared' : 'rest';
    const { broker, clock, receiving, result } = await open(name, method, phase, other);
    expect(result).toBe('open');
    expect(receiving()).toBeGreaterThan(0);
    await clock.finish(broker.disconnect());
  });
});

describe('Kafka, disconnected while it connects', () => {
  it.each(['producer', 'admin'] as const)(
    'closes its connections again when the %s connects late',
    async (late) => {
      const clock = clockRuntime();
      const gate = Promise.withResolvers<void>();
      const client = new FakeKafkaFactory();
      const producer = client.producer();
      const admin = client.admin();
      vi.spyOn(client, 'admin').mockReturnValue(admin);
      const open = { producer: 0, admin: 0 };
      for (const [name, target] of [
        ['producer', producer],
        ['admin', admin],
      ] as const) {
        vi.spyOn(target, 'connect').mockImplementation(async () => {
          if (name === late) await gate.promise;
          open[name] = 1;
        });
        vi.spyOn(target, 'disconnect').mockImplementation(() => {
          open[name] = 0;
          return Promise.resolve();
        });
      }
      const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), { client });
      const refused = expect(broker.connect()).rejects.toThrow(
        'disconnected while it was connecting',
      );
      await vi.waitFor(() =>
        expect(late === 'producer' ? producer.connect : admin.connect).toHaveBeenCalled(),
      );
      await clock.finish(broker.disconnect());
      gate.resolve();
      await refused;
      expect(open).toEqual({ producer: 0, admin: 0 });
      expect(broker.isReady()).toBe(false);
      // A later connect works.
      await broker.connect();
      expect(broker.isReady()).toBe(true);
      await clock.finish(broker.disconnect());
    },
  );
});

describe('Kafka through a client without an admin, disconnected while it connects', () => {
  it('closes the producer again when it connects late', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    const factory = new FakeKafkaFactory();
    const producer = factory.producer();
    const client = { producer: () => producer, consumer: factory.consumer.bind(factory) };
    let isOpen = false;
    vi.spyOn(producer, 'connect').mockImplementation(async () => {
      await gate.promise;
      isOpen = true;
    });
    vi.spyOn(producer, 'disconnect').mockImplementation(() => {
      isOpen = false;
      return Promise.resolve();
    });
    const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), { client });
    const refused = expect(broker.connect()).rejects.toThrow(
      'disconnected while it was connecting',
    );
    await vi.waitFor(() => expect(producer.connect).toHaveBeenCalled());
    await clock.finish(broker.disconnect());
    gate.resolve();
    await refused;
    expect(isOpen).toBe(false);
    expect(broker.isReady()).toBe(false);
  });
});

describe('an application stopped while its broker connects', () => {
  function app(connect: () => Promise<void>) {
    const disconnect = vi.fn(() => Promise.resolve());
    const subscription = { unsubscribe: () => Promise.resolve() };
    const instance = {
      connect,
      disconnect,
      publish: () => Promise.resolve(),
      subscribe: vi.fn(() => Promise.resolve(subscription)),
      request: () => Promise.reject(new Error('not used')),
      respond: () => Promise.resolve(subscription),
    } satisfies IMessageBroker;
    const application = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin({ broker: 'custom', instance })],
    });
    return { application, disconnect, instance };
  }

  it('closes the broker at once, and again when it connects after all', async () => {
    const gate = Promise.withResolvers<void>();
    const connect = vi.fn(() => gate.promise);
    const { application, disconnect } = app(connect);
    const started = expect(application.start()).rejects.toThrow();
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    await application.stop();
    await started;
    expect(disconnect).toHaveBeenCalledTimes(1);
    gate.resolve();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledTimes(2));
  });

  it('reports the connect that failed, not the disconnect after it', async () => {
    const { application, disconnect } = app(() => Promise.reject(new Error('refused')));
    disconnect.mockRejectedValue(new Error('was never open'));
    await expect(application.start()).rejects.toThrow('refused');
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
