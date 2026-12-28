/**
 * What one RabbitMQ publish costs: the message alone, and the socket sends small frames at once.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const amqplib = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('amqplib', () => ({ connect: amqplib.connect }));

describe('RabbitMqBroker publish declaration', () => {
  it('declares nothing: the exchange is declared at connect', async () => {
    const connection = new FakeAmqpConnection({ distinctChannels: true });
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client: connection,
    });
    await broker.connect();
    await Promise.all(Array.from({ length: 50 }, (_, n) => broker.publish('t', { n })));
    const [shared, publishes] = connection.channels.map(({ calls }) =>
      calls.map(({ method }) => method),
    );
    expect(shared).toEqual(['prefetch', 'assertExchange']);
    expect(publishes).toEqual(Array(50).fill('publish'));
    await broker.disconnect();
  });

  it('opens amqplib with noDelay', async () => {
    amqplib.connect.mockResolvedValue(new FakeAmqpConnection());
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      url: 'amqp://broker',
    });
    await broker.connect();
    expect(amqplib.connect).toHaveBeenCalledExactlyOnceWith('amqp://broker', {
      timeout: 10000,
      noDelay: true,
      signal: expect.any(AbortSignal),
    });
    await broker.disconnect();
  });
});
