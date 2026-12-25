/**
 * What one RabbitMQ publish costs: the exchange is declared once per channel,
 * and the socket sends small frames at once.
 *
 * @module
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { IAmqpConnection } from '../../src/interfaces/index.ts';
import type { FakeAmqpChannel } from '../fixtures/fake-amqplib-client.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const amqplib = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('amqplib', () => ({ connect: amqplib.connect }));

/** A connection that hands out a new channel each time and can drop. */
class DroppingConnection extends FakeAmqpConnection {
  readonly #events = new EventEmitter();
  constructor() {
    super({ distinctChannels: true });
  }
  on(event: string, listener: () => void): this {
    this.#events.on(event, listener);
    return this;
  }
  off(event: string, listener: () => void): this {
    this.#events.off(event, listener);
    return this;
  }
  drop(): void {
    this.channels.at(-1)?.emitClose();
    this.#events.emit('close');
  }
}

/** Declarations and publishes on a channel, the one `connect()` made left out. */
const counts = (channel: FakeAmqpChannel): number[] => [
  channel.calls.filter((call) => call.method === 'assertExchange').length - 1,
  channel.calls.filter((call) => call.method === 'publish').length,
];

async function connected() {
  const connection = new DroppingConnection();
  const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
    client: connection as unknown as IAmqpConnection,
  });
  await broker.connect();
  return { broker, connection, channel: connection.channels[0]! };
}

describe('RabbitMqBroker publish declaration', () => {
  it('declares the exchange once for 100 publishes, at once or one by one', async () => {
    const { broker, channel } = await connected();
    await Promise.all(Array.from({ length: 50 }, (_, n) => broker.publish('t', { n })));
    for (let n = 0; n < 50; n++) await broker.publish('t', { n });
    expect(counts(channel)).toEqual([1, 100]);
    await broker.disconnect();
  });

  it('declares again after a declaration that failed, and sends nothing for it', async () => {
    const { broker, channel } = await connected();
    const declare = channel.assertExchange.bind(channel);
    const refusal = Object.assign(new Error('ACCESS_REFUSED'), { code: 403, classId: 40 });
    channel.assertExchange = () => Promise.reject(refusal);
    await expect(broker.publish('t', 1)).rejects.toBe(refusal);
    expect(counts(channel)).toEqual([0, 0]);

    channel.assertExchange = declare;
    await broker.publish('t', 2);
    expect(counts(channel)).toEqual([1, 1]);
    await broker.disconnect();
  });

  it('declares again on the channel that replaces a closed one', async () => {
    const { broker, connection, channel } = await connected();
    await broker.publish('t', 1);
    connection.drop();
    await vi.waitFor(() => broker.publish('t', 2), { timeout: 5000 });
    await broker.publish('t', 3);
    expect(counts(channel)).toEqual([1, 1]);
    expect(connection.channels).toHaveLength(2);
    expect(counts(connection.channels[1]!)).toEqual([1, 2]);
    await broker.disconnect();
  });

  it('opens amqplib with noDelay', async () => {
    amqplib.connect.mockResolvedValue(new FakeAmqpConnection());
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      url: 'amqp://broker',
    });
    await broker.connect();
    expect(amqplib.connect).toHaveBeenCalledExactlyOnceWith('amqp://broker', { noDelay: true });
    await broker.disconnect();
  });
});
