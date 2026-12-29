/**
 * M149 D7 — scheduled delivery (`PublishOptions.delayMs`) on every arm.
 *
 * The arms without a native schedule REFUSE with `ScheduledDeliveryUnsupportedError`
 * before anything is sent; the arms with one deliver natively (NATS message
 * schedules, Service Bus `scheduledEnqueueTimeUtc`, the memory broker's timer);
 * the outbox refuses at the write; and a custom broker's options pass through
 * untouched (R8). A `delayMs` of 0 is no delay and is never refused.
 */
import { describe, expect, it, vi } from 'vitest';
import { ScheduledDeliveryUnsupportedError } from '@setu-ts/common';
import type { IMessageBroker } from '@setu-ts/common';

import { KafkaBroker } from '../../src/brokers/kafka-broker.ts';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { GcpPubSubBroker } from '../../src/brokers/pubsub-broker.ts';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { ServiceBusBroker } from '../../src/brokers/service-bus-broker.ts';
import { InMemoryBroker } from '../../src/brokers/in-memory-broker.ts';
import { asBrokerAdapter } from '../../src/brokers/custom-adapter.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { resolveOutboxOptions } from '../../src/outbox/options.ts';
import { OutboxService } from '../../src/outbox/outbox-service.ts';
import type { INatsHeaders } from '../../src/interfaces/index.ts';

import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeKafkaFactory } from '../fixtures/fake-kafkajs-client.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeNatsConnection } from '../fixtures/fake-nats-client.ts';
import { pubSubTransport, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { orderPlaced, outboxHarness } from '../fixtures/outbox.ts';

/** A headers factory backed by a map, the shape the existing NATS tests use. */
function mapHeaders(): { headers: Map<string, string>; factory: () => INatsHeaders } {
  const headers = new Map<string, string>();
  return {
    headers,
    factory: (): INatsHeaders => ({
      set: (key, value) => {
        headers.set(key, value);
      },
      get: (key) => headers.get(key),
      keys: () => headers.keys(),
    }),
  };
}

describe('M149 D7 — arms without a native schedule refuse a delay', () => {
  it('Kafka refuses before the producer is touched', async () => {
    const { runtime } = clockRuntime();
    const factory = new FakeKafkaFactory();
    const broker = new KafkaBroker(runtime, new JsonSerializer(), { client: factory });
    await broker.connect();

    await expect(broker.publish('t', { id: 1 }, { delayMs: 5000 })).rejects.toThrow(
      ScheduledDeliveryUnsupportedError,
    );
    await expect(broker.publish('t', { id: 1 }, { delayMs: 5000 })).rejects.toMatchObject({
      broker: 'kafka',
    });
    // Refused BEFORE anything is sent: no send ever reached the producer.
    expect(factory.producer().calls.filter((c) => c.method === 'send')).toHaveLength(0);
    await broker.disconnect();
  });

  it('Redis Streams refuses before the XADD', async () => {
    const { runtime } = clockRuntime();
    const client = new FakeRedisStreamsClient();
    const broker = new RedisStreamsBroker(runtime, new JsonSerializer(), { client });
    await broker.connect();

    await expect(broker.publish('t', { id: 1 }, { delayMs: 5000 })).rejects.toMatchObject({
      broker: 'redis-streams',
    });
    expect(client.calls.filter((c) => c.method === 'xadd')).toHaveLength(0);
    await broker.disconnect();
  });

  it('Pub/Sub refuses before the publish', async () => {
    const { runtime } = clockRuntime();
    const { transport } = pubSubTransport();
    const broker = new GcpPubSubBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();

    await expect(broker.publish('t', { id: 1 }, { delayMs: 5000 })).rejects.toMatchObject({
      broker: 'pubsub',
    });
    await broker.disconnect();
  });

  it('RabbitMQ refuses before the publish', async () => {
    const { runtime } = clockRuntime();
    const connection = new FakeAmqpConnection();
    const broker = new RabbitMqBroker(runtime, new JsonSerializer(), { client: connection });
    await broker.connect();

    await expect(broker.publish('t', { id: 1 }, { delayMs: 5000 })).rejects.toMatchObject({
      broker: 'rabbitmq',
    });
    await broker.disconnect();
  });

  it('the outbox refuses at the write, naming the remedy', async () => {
    const base = await outboxHarness();
    const service = new OutboxService({
      runtime: base.clock.runtime,
      broker: base.broker,
      options: resolveOutboxOptions({ store: base.store }),
    });
    service.activate({ kind: 'single', store: base.store });

    await expect(
      base.db.transaction((uow) =>
        service.write(uow, orderPlaced, { n: 1 }, { options: { delayMs: 5000 } }),
      ),
    ).rejects.toMatchObject({
      broker: 'outbox',
      message: expect.stringContaining('delayed queue job'),
    });
    // Refused BEFORE anything is appended: the store saw no row.
    expect(base.store.calls.filter((c) => c.method === 'append')).toHaveLength(0);
  });

  it('a delayMs of 0 is no delay and is never refused', async () => {
    const { runtime } = clockRuntime();
    const factory = new FakeKafkaFactory();
    const broker = new KafkaBroker(runtime, new JsonSerializer(), { client: factory });
    await broker.connect();

    // parsePublishOptions drops a 0, so the publish proceeds normally.
    await broker.publish('t', { id: 1 }, { delayMs: 0 });
    expect(factory.calls.filter((c) => c.method === 'producer')).toHaveLength(1);
    await broker.disconnect();
  });
});

describe('M149 D7 — NATS delivers a delay through a message schedule', () => {
  const SCHEDULED_STREAM: {
    name: string;
    subjects: string[];
    allow_msg_schedules?: boolean;
  } = {
    name: 'MESSAGING',
    subjects: ['orders.>', '_setu_sched.MESSAGING.>'],
    allow_msg_schedules: true,
  };

  it('publishes to a _setu_sched subject with the schedule headers', async () => {
    const { runtime } = clockRuntime();
    const fakeConnection = new FakeNatsConnection({
      existingStreams: ['MESSAGING'],
      existingStreamConfigs: [SCHEDULED_STREAM],
    });
    const { headers, factory } = mapHeaders();
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: fakeConnection,
      headersFactory: factory,
    });
    await broker.connect();

    await broker.publish('orders.created', { id: 1 }, { delayMs: 5000 });

    const js = fakeConnection.fakeJetstream();
    const publishCall = js.calls.find((c) => c.method === 'publish');
    expect(publishCall).toBeDefined();
    // A unique _setu_sched.<stream>.<topic>.<uuid> subject — NOT the topic itself, so a
    // consumer filtered on the topic never sees the scheduling message.
    const subject = publishCall?.args[0] as string;
    expect(subject).toMatch(/^_setu_sched\.MESSAGING\.orders\.created\.fake-uuid-\d+$/u);
    // The instant comes from the RUNTIME clock: now() is 0, the delay 5000.
    expect(headers.get('Nats-Schedule')).toBe('@at 1970-01-01T00:00:05.000Z');
    expect(headers.get('Nats-Schedule-Target')).toBe('orders.created');
    await broker.disconnect();
  });

  it('refuses when the existing stream lacks the schedule settings, naming both', async () => {
    const { runtime } = clockRuntime();
    // The default fake stream has NO config: fail closed, never guess.
    const fakeConnection = new FakeNatsConnection();
    const { factory } = mapHeaders();
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: fakeConnection,
      headersFactory: factory,
    });
    await broker.connect();

    const error = await broker
      .publish('orders.created', { id: 1 }, { delayMs: 5000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScheduledDeliveryUnsupportedError);
    expect((error as ScheduledDeliveryUnsupportedError).broker).toBe('nats');
    expect((error as Error).message).toContain('"MESSAGING"');
    expect((error as Error).message).toContain('"_setu_sched.MESSAGING.>"');
    expect((error as Error).message).toContain('allow_msg_schedules');
    // The stream is never updated in place: no `streams.update` was called.
    const jsm = await fakeConnection.fakeJetstreamManager();
    expect(jsm.calls.some((c) => c.method === 'streams.update')).toBe(false);
    await broker.disconnect();
  });

  it('refuses a delay when no headersFactory can carry the schedule headers', async () => {
    const { runtime } = clockRuntime();
    const fakeConnection = new FakeNatsConnection({
      existingStreams: ['MESSAGING'],
      existingStreamConfigs: [SCHEDULED_STREAM],
    });
    // No headersFactory: the schedule trigger and target have no channel.
    const broker = new NatsBroker(runtime, new JsonSerializer(), { client: fakeConnection });
    await broker.connect();

    const error = await broker
      .publish('orders.created', { id: 1 }, { delayMs: 5000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScheduledDeliveryUnsupportedError);
    expect((error as Error).message).toContain('headersFactory');
    // Fail closed: nothing was published to the scheduling subject.
    const js = fakeConnection.fakeJetstream();
    expect(js.calls.some((c) => c.method === 'publish')).toBe(false);
    await broker.disconnect();
  });

  it('a broker-created stream captures the schedule space (creation config)', async () => {
    const { runtime } = clockRuntime();
    const fakeConnection = new FakeNatsConnection({ existingStreams: [] });
    const { factory } = mapHeaders();
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: fakeConnection,
      headersFactory: factory,
      streamName: 'SCHED-STREAM',
      streamSubjects: ['orders.>'],
    });
    await broker.connect();

    await broker.publish('orders.created', { id: 1 }, { delayMs: 5000 });

    const jsm = await fakeConnection.fakeJetstreamManager();
    const addCall = jsm.calls.find((c) => c.method === 'streams.add');
    const config = addCall?.args[0] as { subjects: string[]; allow_msg_schedules?: boolean };
    expect(config.subjects).toContain('_setu_sched.SCHED-STREAM.>');
    expect(config.allow_msg_schedules).toBe(true);
    await broker.disconnect();
  });

  it('derives support from what the server created, not the request (M149 D7 defect 2)', async () => {
    const { runtime } = clockRuntime();
    // A server that created the stream WITHOUT allow_msg_schedules even though
    // the broker asked for it: the `add` result carries that config, so the
    // FIRST delayed publish must refuse rather than hold the message on a
    // `_setu_sched.<stream>.*` subject forever. Pre-fix the broker trusted its own
    // request and set support unconditionally, so this publish succeeded.
    const fakeConnection = new FakeNatsConnection({
      existingStreams: [],
      streamAddResult: { subjects: ['orders.>', '_setu_sched.SCHED-STREAM.>'] },
    });
    const { factory } = mapHeaders();
    const broker = new NatsBroker(runtime, new JsonSerializer(), {
      client: fakeConnection,
      headersFactory: factory,
      streamName: 'SCHED-STREAM',
      streamSubjects: ['orders.>'],
    });
    await broker.connect();

    const error = await broker
      .publish('orders.created', { id: 1 }, { delayMs: 5000 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScheduledDeliveryUnsupportedError);
    expect((error as ScheduledDeliveryUnsupportedError).broker).toBe('nats');
    // Fail closed: nothing was published to the scheduling subject.
    const js = fakeConnection.fakeJetstream();
    expect(js.calls.some((c) => c.method === 'publish')).toBe(false);
    await broker.disconnect();
  });
});

describe('M149 D7 — Service Bus delivers a delay natively', () => {
  it('sends scheduledEnqueueTimeUtc from the runtime clock', async () => {
    const { runtime } = clockRuntime();
    const { transport } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();

    await broker.publish('orders', { id: 1 }, { delayMs: 5000 });

    const send = vi.mocked(transport.send);
    expect(send).toHaveBeenCalledTimes(1);
    const options = send.mock.calls[0]?.[4] as { scheduledEnqueueTimeUtc?: Date };
    // now() is 0 on the manual clock; the instant is now + delayMs.
    expect(options.scheduledEnqueueTimeUtc).toEqual(new Date(5000));
    await broker.disconnect();
  });

  it('sends no schedule when the publish carries no delay', async () => {
    const { runtime } = clockRuntime();
    const { transport } = serviceBusTransport();
    const broker = new ServiceBusBroker(runtime, new JsonSerializer(), { client: transport });
    await broker.connect();

    await broker.publish('orders', { id: 1 });

    const options = vi.mocked(transport.send).mock.calls[0]?.[4] as {
      scheduledEnqueueTimeUtc?: Date;
    };
    expect(options.scheduledEnqueueTimeUtc).toBeUndefined();
    await broker.disconnect();
  });
});

describe('M149 D7 — the memory broker delivers a delay by timer', () => {
  it('holds the message until the delay elapses', async () => {
    const { runtime, advance } = clockRuntime();
    const broker = new InMemoryBroker(runtime, new JsonSerializer());
    const delivered: unknown[] = [];
    await broker.subscribe('t', (message: unknown) => {
      delivered.push(message);
    });

    await broker.publish('t', { id: 1 }, { delayMs: 5000 });
    expect(delivered).toEqual([]);
    await advance(4999);
    expect(delivered).toEqual([]);
    await advance(1);
    expect(delivered).toEqual([{ id: 1 }]);
  });

  it('schedules unconditionally: a subscriber arriving after the schedule still receives it', async () => {
    const { runtime, advance } = clockRuntime();
    const broker = new InMemoryBroker(runtime, new JsonSerializer());

    // Scheduled with NO subscriber present.
    await broker.publish('t', { id: 1 }, { delayMs: 1000 });
    const delivered: unknown[] = [];
    await broker.subscribe('t', (message: unknown) => {
      delivered.push(message);
    });
    await advance(1000);

    expect(delivered).toEqual([{ id: 1 }]);
  });

  it('cancels a pending delivery on disconnect', async () => {
    const { runtime, advance } = clockRuntime();
    const broker = new InMemoryBroker(runtime, new JsonSerializer());
    const delivered: unknown[] = [];
    await broker.subscribe('t', (message: unknown) => {
      delivered.push(message);
    });

    await broker.publish('t', { id: 1 }, { delayMs: 5000 });
    await broker.disconnect();
    await advance(10000);

    expect(delivered).toEqual([]);
  });

  it('chunks a delay above 2^31−1 ms into a timer chain (F9)', async () => {
    const { runtime, advance } = clockRuntime();
    const broker = new InMemoryBroker(runtime, new JsonSerializer());
    const delivered: unknown[] = [];
    await broker.subscribe('t', (message: unknown) => {
      delivered.push(message);
    });

    const huge = 2 ** 31; // above the largest single setTimeout delay
    await broker.publish('t', { id: 1 }, { delayMs: huge });
    await advance(huge - 1);
    expect(delivered).toEqual([]);
    await advance(1);
    expect(delivered).toEqual([{ id: 1 }]);
  });
});

describe("M149 D7 — R8: a custom broker's delayMs passes through", () => {
  it('forwards the validated options, delayMs intact, to the custom broker', async () => {
    const seen: unknown[] = [];
    const custom: IMessageBroker = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      publish: (_topic: string, _message: unknown, options?: unknown) => {
        seen.push(options);
        return Promise.resolve();
      },
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      request: () => Promise.resolve(null as never),
      respond: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
    };
    const adapter = asBrokerAdapter(custom);

    await adapter.publish('t', { id: 1 }, { delayMs: 5000 });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ delayMs: 5000 });
  });
});
