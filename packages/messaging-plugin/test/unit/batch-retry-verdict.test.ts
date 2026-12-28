/** `isRetryable` is asked once for a failed batch, however many messages the batch has. */
import { expect, it, vi } from 'vitest';
import type { MessageBrokerAdapter } from '../../src/brokers/message-broker.ts';
import {
  GcpPubSubBroker,
  JsonSerializer,
  NatsBroker,
  RabbitMqBroker,
  RedisStreamsBroker,
  ServiceBusBroker,
} from '../../src/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { pubSubTransport, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';

/** How long a batch may fill: the shortest time NATS takes. */
const MAX_WAIT_MS = 1000;
/** How long one answer takes. */
const ANSWER_MS = 1000;

interface Batch {
  readonly broker: MessageBrokerAdapter;
  readonly queue?: string;
  /** Hands the subscription three messages. */
  readonly send: () => unknown;
  /** How many of the three were ended or copied. */
  readonly settled: () => number;
}

type Clock = ReturnType<typeof clockRuntime>;
interface Retry {
  readonly isRetryable: () => Promise<boolean>;
}

const serializer = new JsonSerializer();
const three = [1, 2, 3];

const brokers: Record<string, (clock: Clock, consumerRetry: Retry) => Batch> = {
  'Redis Streams': ({ runtime }, consumerRetry) => {
    const client = new FakeRedisStreamsClient({ now: runtime.hrtime });
    const broker = new RedisStreamsBroker(runtime, serializer, {
      client,
      pollIntervalMs: 5,
      reclaimIntervalMs: 60_000,
      consumerRetry,
    });
    return {
      broker,
      queue: 'g',
      send: () => Promise.all(three.map((n) => broker.publish('orders', n))),
      settled: () =>
        client.calls.filter(({ method, args }) => method === 'xadd' && args[0] === 'orders.dead.g')
          .length,
    };
  },
  RabbitMQ: ({ runtime }, consumerRetry) => {
    const client = new FakeAmqpConnection({ distinctChannels: true });
    const broker = new RabbitMqBroker(runtime, serializer, { client, consumerRetry });
    const channel = () => client.channels[1]!;
    return {
      broker,
      queue: 'g',
      send: () => {
        for (const n of three)
          void channel().deliver(`${n}`, {}, 'g', { exchange: 'messaging', routingKey: 'orders' });
      },
      settled: () => channel().calls.filter(({ method }) => method === 'ack').length,
    };
  },
  NATS: ({ runtime }, consumerRetry) => {
    const server = new FakeJetStream(runtime, { subjects: ['orders', '_setu_dead.MESSAGING.>'] });
    const broker = new NatsBroker(runtime, serializer, {
      client: server.client,
      headersFactory: () => new FakeHeaders(),
      consumerRetry,
    });
    return {
      broker,
      queue: 'g',
      send: () => three.forEach((n) => server.store('orders', `${n}`)),
      settled: () =>
        server.consumer('g').settlements.filter(([kind]) => kind === 'ack' || kind === 'term')
          .length,
    };
  },
  'Pub/Sub': ({ runtime }, consumerRetry) => {
    const fake = pubSubTransport();
    const ack = vi.fn();
    const broker = new GcpPubSubBroker(runtime, serializer, {
      client: fake.transport,
      projectId: 'p',
      deadLetterTopic: 'dead',
      consumerRetry,
    });
    return {
      broker,
      send: () =>
        three.forEach((n) => fake.opens[0]!.deliver({ payload: `${n}`, ack, nack: vi.fn() })),
      settled: () => ack.mock.calls.length,
    };
  },
  'Service Bus': ({ runtime }, consumerRetry) => {
    const fake = serviceBusTransport();
    const deadLetter = vi.fn(() => Promise.resolve());
    const broker = new ServiceBusBroker(runtime, serializer, {
      client: fake.transport,
      consumerRetry,
    });
    return {
      broker,
      send: () =>
        fake.batches[0]!.push(
          three.map((n) => ({
            payload: `${n}`,
            deliveryCount: 0,
            complete: vi.fn(() => Promise.resolve()),
            abandon: vi.fn(() => Promise.resolve()),
            deadLetter,
          })),
        ),
      settled: () => deadLetter.mock.calls.length,
    };
  },
};

it.each(Object.entries(brokers))('%s waits for one answer per batch', async (_name, create) => {
  const clock = clockRuntime();
  const isRetryable = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        clock.runtime.setTimeout(() => resolve(false), ANSWER_MS);
      }),
  );
  const { broker, queue, send, settled } = create(clock, { isRetryable });
  await broker.connect();
  const sizes: number[] = [];
  await broker.subscribeBatch!(
    'orders',
    (messages) => {
      sizes.push(messages.length);
      throw new Error('boom');
    },
    { maxSize: 3, maxWaitMs: MAX_WAIT_MS, ...(queue === undefined ? {} : { queue }) },
  );
  await send();
  await clock.advance(MAX_WAIT_MS + ANSWER_MS + 200);

  expect(sizes).toEqual([3]);
  expect(isRetryable).toHaveBeenCalledOnce();
  expect(settled()).toBe(3);
  await clock.finish(broker.disconnect());
});
