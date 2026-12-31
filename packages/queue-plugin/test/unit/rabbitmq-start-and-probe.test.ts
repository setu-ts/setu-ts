/** What the RabbitMQ queue does with an odd answer while it starts, prepares or is probed. */
import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { RabbitMqQueue } from '../../src/adapters/rabbitmq-queue.ts';
import { FakeAmqpQueueChannel, FakeAmqpQueueConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

const UNDELIVERABLE = 'he.queue.delay.undeliverable';

describe('RabbitMqQueue at start, at preparation and at a probe', () => {
  it('warns once about jobs no queue took', async () => {
    const client = new FakeAmqpQueueConnection();
    const waiting = { content: Buffer.from('{}'), options: {}, key: 'gone' };
    client.broker.queues.set(UNDELIVERABLE, [waiting, waiting]);
    const lines: string[] = [];
    const runtime = new FakeRuntimeServices(0);
    const queue = new RabbitMqQueue(runtime, {
      client,
      reportWarning: (line) => lines.push(line),
    });
    await queue.connect();
    await queue.prepareConsumer('build');
    expect(lines).toEqual([`RabbitMQ delay queue "${UNDELIVERABLE}" has 2 undeliverable jobs`]);
    await queue.disconnect();
  });

  it('starts when that count cannot be read', async () => {
    const client = new FakeAmqpQueueConnection();
    const lines: string[] = [];
    const checked = vi
      .spyOn(FakeAmqpQueueChannel.prototype, 'checkQueue')
      .mockRejectedValue(Object.assign(new Error('no permission'), { code: 403 }));
    try {
      const queue = new RabbitMqQueue(new FakeRuntimeServices(0), {
        client,
        reportWarning: (line) => lines.push(line),
      });
      await queue.connect();
      expect(checked).toHaveBeenCalledWith(UNDELIVERABLE);
      expect(lines).toEqual([]);
      await queue.disconnect();
    } finally {
      checked.mockRestore();
    }
  });

  it('names the method an injected channel lacks', async () => {
    const client = new FakeAmqpQueueConnection();
    const open = client.createChannel.bind(client);
    client.createChannel = async () =>
      Object.defineProperty(await open(), 'bindExchange', { value: undefined });
    const queue = new RabbitMqQueue(new FakeRuntimeServices(0), { client });
    await expect(queue.connect()).rejects.toThrow(
      'Injected AMQP channel must provide bindExchange()',
    );
  });

  it('answers a probe with false after a disconnect, and when no channel opens', async () => {
    const client = new FakeAmqpQueueConnection();
    const queue = new RabbitMqQueue(new FakeRuntimeServices(0), { client });
    await queue.connect();
    const probe = queue.isHealthy!;
    expect(await probe()).toBe(true);
    const open = vi
      .spyOn(client, 'createChannel')
      .mockRejectedValue(new Error('channel limit reached'));
    expect(await probe()).toBe(false);
    open.mockRestore();
    await queue.disconnect();
    expect(await probe()).toBe(false);
  });

  it('closes a channel that opens after the time for the call is over', async () => {
    const client = new FakeAmqpQueueConnection();
    const queue = new RabbitMqQueue(new FakeRuntimeServices(0), { client, publishTimeoutMs: 25 });
    await queue.connect();
    const late = Promise.withResolvers<FakeAmqpQueueChannel>();
    const open = vi.spyOn(client, 'createChannel').mockReturnValue(late.promise);
    await expect(queue.prepareConsumer('build')).rejects.toMatchObject({
      cause: { message: 'RabbitMQ did not answer within 25 ms (publishTimeoutMs)' },
    });
    open.mockRestore();
    const channel = new FakeAmqpQueueChannel();
    late.resolve(channel);
    await expect.poll(() => channel.calls.map(({ method }) => method)).toEqual(['close']);
    await queue.disconnect();
  });
});
