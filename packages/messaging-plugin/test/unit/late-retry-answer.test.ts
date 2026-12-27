/** What happens to a failed message whose `isRetryable` answers after the broker let go of it. */
import { expect, it, vi } from 'vitest';
import {
  GcpPubSubBroker,
  JsonSerializer,
  KafkaBroker,
  NatsBroker,
  RabbitMqBroker,
  RedisStreamsBroker,
  ServiceBusBroker,
} from '../../src/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud, pubSubTransport, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { FakeKafkaCluster } from '../fixtures/fake-kafka-cluster.ts';

/** Longer than any broker waits for a running handler. */
const PAST_EVERY_WAIT = 60_000;

const fails = (): never => {
  throw new Error('boom');
};

function lateAnswer() {
  const answer = Promise.withResolvers<boolean>();
  const isRetryable = vi.fn(() => answer.promise);
  return { answer, isRetryable };
}

it('Pub/Sub forwards no message it has given back', async () => {
  const fake = pubSubTransport();
  const clock = clockRuntime();
  const { answer, isRetryable } = lateAnswer();
  const broker = new GcpPubSubBroker(clock.runtime, new JsonSerializer(), {
    client: fake.transport,
    projectId: 'p',
    deadLetterTopic: 'dead',
    consumerRetry: { isRetryable },
  });
  await broker.connect();
  await broker.subscribe('orders', fails);
  const nack = vi.fn();
  fake.opens[0]!.deliver({ payload: '{}', ack: vi.fn(), nack });
  await flushCloud();
  expect(isRetryable).toHaveBeenCalledOnce();
  const closing = broker.disconnect();
  await clock.advance(PAST_EVERY_WAIT);
  await closing;
  expect(nack).toHaveBeenCalledOnce();
  answer.resolve(false);
  await flushCloud();
  expect(fake.transport.publish).not.toHaveBeenCalled();
  expect(nack).toHaveBeenCalledOnce();
  expect(clock.timerCount()).toBe(0);
});

it('Service Bus settles no message of a closed receiver', async () => {
  const fake = serviceBusTransport();
  const clock = clockRuntime();
  const { answer, isRetryable } = lateAnswer();
  const broker = new ServiceBusBroker(clock.runtime, new JsonSerializer(), {
    client: fake.transport,
    consumerRetry: { isRetryable },
  });
  await broker.connect();
  await broker.subscribe('orders', fails);
  const nack = vi.fn();
  const deadLetter = vi.fn(() => Promise.resolve());
  void fake.opens[0]!.deliver({ payload: '{}', deliveryCount: 0, ack: vi.fn(), nack, deadLetter });
  await flushCloud();
  expect(isRetryable).toHaveBeenCalledOnce();
  const closing = broker.disconnect();
  await clock.advance(PAST_EVERY_WAIT);
  await closing;
  answer.resolve(false);
  await flushCloud();
  expect([nack.mock.calls, deadLetter.mock.calls]).toEqual([[], []]);
});

it('Redis Streams leaves the message pending for another consumer', async () => {
  const clock = clockRuntime();
  const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
  const { answer, isRetryable } = lateAnswer();
  const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
    client,
    pollIntervalMs: 5,
    consumerRetry: { isRetryable },
  });
  await broker.connect();
  await broker.subscribe('t', fails, { queue: 'g' });
  await broker.publish('t', 1);
  await clock.advance(10);
  expect(isRetryable).toHaveBeenCalledOnce();
  const closing = broker.disconnect();
  await clock.advance(PAST_EVERY_WAIT);
  await closing;
  answer.resolve(false);
  await flushCloud();
  const methods = client.calls.map(({ method, args }) => `${method} ${String(args[0])}`);
  expect(methods).not.toContain('xadd t.dead.g');
  expect(methods).not.toContain('xack t');
});

it('RabbitMQ settles and copies nothing on a channel it closed', async () => {
  const connection = new FakeAmqpConnection({ distinctChannels: true });
  const clock = clockRuntime();
  const { answer, isRetryable } = lateAnswer();
  const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
    client: connection,
    consumerRetry: { isRetryable },
  });
  await broker.connect();
  await broker.subscribe('t', fails, { queue: 'g' });
  void connection.channels[0]!.deliver('1', {}, 'g', { exchange: 'messaging', routingKey: 't' });
  await flushCloud();
  expect(isRetryable).toHaveBeenCalledOnce();
  await clock.finish(broker.disconnect(), PAST_EVERY_WAIT * 2);
  const calls = (): string[] =>
    connection.channels.flatMap((channel) => channel.calls.map(({ method }) => method));
  const before = calls();
  answer.resolve(false);
  await flushCloud();
  expect(calls()).toEqual(before);
});

it('NATS leaves the message for its next delivery', async () => {
  const clock = clockRuntime();
  const warn = vi.fn();
  const server = new FakeJetStream(clock.runtime, {
    subjects: ['orders', '_setu_dead.MESSAGING.>'],
  });
  const { answer, isRetryable } = lateAnswer();
  const broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
    client: server.client,
    headersFactory: () => new FakeHeaders(),
    consumerRetry: { isRetryable },
    logger: { error: vi.fn(), warn },
  });
  await broker.connect();
  await broker.subscribe('orders', fails, { queue: 'g' });
  server.store('orders', '1');
  await clock.advance(1);
  expect(isRetryable).toHaveBeenCalledOnce();
  await clock.finish(broker.disconnect(), PAST_EVERY_WAIT * 2);
  const { settlements } = server.consumer('g');
  const before = [...settlements];
  answer.resolve(false);
  await flushCloud();
  expect(settlements).toEqual(before);
  expect(before.map(([kind]) => kind)).not.toContain('term');
  expect(warn).toHaveBeenCalledWith(
    expect.stringMatching(/message 1 of orders failed; the server delivers it again: .*boom/),
  );
  server.dispose();
});

it('Kafka commits and copies nothing for a consumer it closed', async () => {
  const clock = clockRuntime();
  const cluster = new FakeKafkaCluster({ orders: 1 });
  const { answer, isRetryable } = lateAnswer();
  const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), {
    client: cluster.client,
    consumerRetry: { isRetryable },
  });
  await broker.connect();
  await broker.subscribe('orders', fails, { queue: 'g' });
  cluster.append('orders', { value: '1' });
  await clock.advance(1);
  expect(isRetryable).toHaveBeenCalledOnce();
  await clock.finish(broker.disconnect(), PAST_EVERY_WAIT * 2);
  answer.resolve(false);
  await clock.advance(1);
  expect(cluster.records('orders.dead.g')).toEqual([]);
  // A new group stores the position of the message itself first, never the one after it.
  expect([...cluster.commits.values()]).toEqual([0]);
});
