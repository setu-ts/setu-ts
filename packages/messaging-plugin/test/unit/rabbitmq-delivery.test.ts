/** What a RabbitMQ handler sees, and what happens to a message this process will not handle. */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { MessageMetadata } from '@setu-ts/common';
import { RabbitMqBroker } from '../../src/index.ts';
import type { RabbitMqOptions } from '../../src/index.ts';
import {
  deliveryMetadata,
  stampPublishTime,
  topicMatcher,
} from '../../src/brokers/rabbitmq-delivery.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import type { FakeAmqpOptions } from '../fixtures/fake-amqplib-client.ts';

async function setup(
  options: Partial<RabbitMqOptions> = {},
  server: FakeAmqpOptions = {},
): Promise<{
  broker: RabbitMqBroker;
  connection: FakeAmqpConnection;
  clock: ReturnType<typeof clockRuntime>;
  log: string[];
  channel(index?: number): FakeAmqpConnection['channels'][number];
  calls(method: string, index?: number): unknown[][];
}> {
  const connection = new FakeAmqpConnection({ distinctChannels: true, ...server });
  const clock = clockRuntime();
  const log: string[] = [];
  const line =
    (level: string) =>
    (text: string): void =>
      void log.push(`${level} ${text}`);
  const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
    client: connection,
    logger: { error: line('error'), warn: line('warn'), info: line('info') },
    ...options,
  });
  await broker.connect();
  const channel = (index = 0): FakeAmqpConnection['channels'][number] =>
    connection.channels.at(index)!;
  return {
    broker,
    connection,
    clock,
    log,
    channel,
    calls: (method, index = 0) =>
      channel(index)
        .calls.filter((call) => call.method === method)
        .map((call) => call.args),
  };
}

const through = (routingKey: string): { exchange: string; routingKey: string } => ({
  exchange: 'messaging',
  routingKey,
});

describe('message metadata', () => {
  it('is the same on every delivery of one message, whichever queue it comes back from', async () => {
    const { broker, channel, calls } = await setup({
      consumerRetry: { maxAttempts: 2, delaysMs: [10] },
    });
    const seen: MessageMetadata[] = [];
    await broker.subscribe(
      'orders.*',
      (_message, metadata) => {
        seen.push(metadata);
        throw new Error('no');
      },
      { queue: 'q' },
    );
    await channel().deliver(
      '1',
      { messageId: 'm-1', timestamp: 1_700_000_000, headers: { tenant: 'a' } },
      'q',
      through('orders.created'),
    );
    const [, target, , copy] = calls('publish')[0] as [
      string,
      string,
      unknown,
      Record<string, unknown>,
    ];
    expect(target).toBe('q.retry.10ms');
    // It returns through the default exchange, with the queue as its key.
    await channel().deliver('1', copy, 'q', { exchange: '', routingKey: 'q' });
    const expected = {
      topic: 'orders.created',
      messageId: 'm-1',
      timestamp: new Date(1_700_000_000_000),
    };
    expect(seen).toEqual([
      { ...expected, headers: { tenant: 'a' } },
      { ...expected, headers: { tenant: 'a', 'x-setu-attempt': '2' } },
    ]);
    const dead = calls('publish')[1] as [string, string, unknown, Record<string, unknown>];
    expect(dead[1]).toBe('q.dead');
    expect(dead[3].headers).toMatchObject({ 'x-setu-topic': 'orders.created' });
    await broker.disconnect();
  });

  it.each([
    ['one of the subscription', 'orders.eu', 'orders.eu'],
    ['one through another exchange', 'legacy.orders', 'legacy.orders'],
    ['one no routing key can be', `orders.${'x'.repeat(249)}`, 'orders.*'],
    ['a very long one', `orders.${'x'.repeat(40_000)}`, 'orders.*'],
    ['no text', 5, 'orders.*'],
  ])('takes the original topic of a returned copy: %s', async (_name, original, topic) => {
    const { broker, channel, calls } = await setup({
      consumerRetry: { maxAttempts: 1, delaysMs: [10] },
    });
    const seen: string[] = [];
    await broker.subscribe(
      'orders.*',
      (_message, metadata) => {
        seen.push(metadata.topic);
        throw new Error('no');
      },
      { queue: 'q' },
    );
    const headers = { 'x-setu-routing-key': original };
    await channel().deliver('1', { headers }, 'q', { exchange: '', routingKey: 'q' });
    expect(seen).toEqual([topic]);
    expect(calls('publish')).toMatchObject([
      ['', 'q.dead', {}, { headers: { 'x-setu-topic': topic } }],
    ]);
    expect(calls('ack')).toHaveLength(1);
    await broker.disconnect();
  });

  it('keeps the milliseconds of the publish time', () => {
    const properties: Record<string, unknown> = {};
    stampPublishTime(properties, { a: 'b' }, 1_700_000_000_123);
    expect(properties.timestamp).toBe(1_700_000_000);
    expect(deliveryMetadata('t', properties)).toEqual({
      topic: 't',
      timestamp: new Date(1_700_000_000_123),
      headers: { a: 'b' },
    });
  });

  it.each([
    [{}, undefined],
    [{ timestamp: 'soon' }, undefined],
    [{ timestamp: 1e18 }, undefined],
    [{ headers: { 'x-setu-published-at': 'x' }, timestamp: 5 }, new Date(5_000)],
    [{ headers: { 'x-setu-published-at': '9'.repeat(30) } }, undefined],
  ])('has no time, and no id, that the publisher did not set: %j', (properties, timestamp) => {
    expect(deliveryMetadata('t', properties)).toEqual({
      topic: 't',
      headers: {},
      ...(timestamp !== undefined && { timestamp }),
    });
  });
});

describe('matching a topic pattern', () => {
  it.each([
    ['a.b', 'a.b', true],
    ['a.b', 'a.c', false],
    ['a.*', 'a.b', true],
    ['a.*', 'a', false],
    ['a.*', 'a.b.c', false],
    ['*', '', false],
    ['#', '', true],
    ['#', 'a.b.c', true],
    ['a.#', 'a', true],
    ['a.#', 'a.b.c', true],
    ['a.#', 'b.a', false],
    ['#.z', 'a.z.b.z', true],
    ['#.z', 'a.z.b', false],
    ['a.#.z', 'a.z', true],
    ['a.#.b.#.z', 'a.x.b.b.y.z', true],
    ['a.#.b.#.z', 'a.x.y.z', false],
    ['a.#.*', 'a', false],
    ['a.#.*', 'a.b.c', true],
    ['a..b', 'a..b', true],
    ['a.*.b', 'a..b', true],
  ])('%s and %s: %s', (pattern, routingKey, matches) => {
    expect(topicMatcher(pattern)(routingKey)).toBe(matches);
  });

  it('stays fast for many `#`', () => {
    const matches = topicMatcher(`${'#.a.'.repeat(30)}z`);
    const started = performance.now();
    expect(matches(`${'a.'.repeat(120)}y`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('a queue that another topic is still bound to', () => {
  it('never hands its messages to the handler, and says so once', async () => {
    const { broker, channel, calls, log } = await setup();
    const handler = vi.fn();
    await broker.subscribe('orders.*', handler, { queue: 'q' });
    await channel().deliver('1', {}, 'q', through('invoices.paid'));
    await channel().deliver('2', {}, 'q', through('invoices.paid'));
    expect(handler).not.toHaveBeenCalled();
    expect(calls('publish').map(([, key]) => key)).toEqual(['q.dead', 'q.dead']);
    expect(calls('ack')).toHaveLength(2);
    const warnings = log.filter((text) => text.startsWith('warn'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"q" also receives "invoices.paid"');
    // One the application routed here itself is not refused.
    await channel().deliver('3', {}, 'q', { exchange: 'mine', routingKey: 'x' });
    expect(handler).toHaveBeenCalledTimes(1);
    await broker.disconnect();
  });

  it('is left out of a batch', async () => {
    const { broker, channel, calls } = await setup();
    const batches: unknown[] = [];
    await broker.subscribeBatch(
      'orders.*',
      (batch) => void batches.push(batch.map((m) => m.message)),
      {
        queue: 'q',
        maxSize: 2,
        maxWaitMs: 100,
      },
    );
    await channel(1).deliver('1', {}, 'q', through('invoices.paid'));
    await channel(1).deliver('2', {}, 'q', through('orders.created'));
    await flushCloud();
    expect(batches).toEqual([[2]]);
    expect(calls('ack', 1)).toHaveLength(2);
    await broker.disconnect();
  });
});

describe('a consumer the server ended', () => {
  it.each(['one message at a time', 'in batches'])('is opened again, %s', async (label) => {
    const { broker, connection, clock, channel, log } = await setup();
    const seen: unknown[] = [];
    if (label === 'in batches') {
      await broker.subscribeBatch('t', (batch) => void seen.push(...batch.map((m) => m.message)), {
        queue: 'q',
        maxSize: 1,
      });
    } else {
      await broker.subscribe('t', (message) => void seen.push(message), { queue: 'q' });
    }
    const index = label === 'in batches' ? 1 : 0;
    channel(index).endConsumers('q');
    await expect(broker.reachability()).resolves.toBe(false);
    await clock.advance(5_000);
    await expect(broker.reachability()).resolves.toBe(true);
    expect(connection.channels.length).toBeGreaterThan(index + 1);
    for (const opened of connection.channels.slice(index + 1)) {
      await opened.deliver('7', {}, 'q', through('t'));
    }
    await flushCloud();
    expect(seen).toEqual([7]);
    expect(log).toEqual([
      'warn RabbitMQ cancelled the consumer of queue "q"; opening it again',
      'info RabbitMQ works again; every subscription is open',
    ]);
    await broker.disconnect();
  });

  it('is left alone while its subscription ends', async () => {
    const { broker, connection, clock, channel, log } = await setup();
    const subscription = await broker.subscribe('t', () => {}, { queue: 'q' });
    vi.spyOn(channel(), 'cancel').mockImplementation(() => {
      channel().endConsumers('q');
      return Promise.resolve();
    });
    await subscription.unsubscribe();
    await clock.advance(5_000);
    expect(connection.channels).toHaveLength(1);
    expect(log).toEqual([]);
    await broker.disconnect();
  });
});

describe('a message that cannot be encoded', () => {
  it('does not shift the confirms of later publishes', async () => {
    const { broker, connection, channel } = await setup();
    await broker.publish('t', 0);
    const publishes = channel(1);
    vi.spyOn(publishes, 'publish').mockImplementationOnce((...args) => {
      // Queues the confirm callback, then throws, as amqplib does.
      return publishes.publish(args[0], args[1], 'not a buffer', args[3], args[4]);
    });
    await expect(broker.publish('t', 1)).rejects.toThrow('content is not a buffer');
    await expect(broker.publish('t', 2)).resolves.toBeUndefined();
    expect(connection.channels.map(({ closed }) => closed)).toEqual([false, true, false]);
    await broker.disconnect();
  });
});

describe('stopping', () => {
  it('survives a connection that breaks while it waits for a handler', async () => {
    const { broker, connection, channel, clock } = await setup();
    const events = new EventEmitter();
    Object.assign(connection, { on: events.on.bind(events), off: events.off.bind(events) });
    const gate = Promise.withResolvers<void>();
    await broker.subscribe('t', () => gate.promise, { queue: 'q' });
    void channel().deliver('1', {}, 'q', through('t'));
    await flushCloud();
    const closing = broker.disconnect();
    await flushCloud();
    // With no listener, an `error` event ends the process.
    expect(() => events.emit('error', new Error('ECONNRESET'))).not.toThrow();
    gate.resolve();
    await clock.finish(closing);
    expect(() => events.emit('error', new Error('later'))).toThrow('later');
  });

  it('settles a batch whose handler ends its own subscription', async () => {
    const { broker, channel, calls, clock } = await setup();
    let ended = false;
    const subscription = await broker.subscribeBatch(
      't',
      async () => {
        await subscription.unsubscribe();
        ended = true;
      },
      { queue: 'q', maxSize: 1 },
    );
    void channel(1).deliver('1', {}, 'q', through('t'));
    await clock.advance(7_000);
    expect(ended).toBe(true);
    expect(calls('ack', 1)).toHaveLength(1);
    await clock.finish(broker.disconnect());
  });

  it('gives back a batch that was still being collected, and what arrives late', async () => {
    const { broker, channel, calls } = await setup();
    const gate = Promise.withResolvers<void>();
    const batches: unknown[] = [];
    await broker.subscribeBatch(
      't',
      async (batch) => {
        batches.push(batch.map((m) => m.message));
        await gate.promise;
      },
      { queue: 'q', maxSize: 2, maxWaitMs: 60_000 },
    );
    const batchChannel = channel(1);
    vi.spyOn(batchChannel, 'cancel').mockImplementation(async () => {
      await batchChannel.deliver('4', {}, 'q', through('t'));
    });
    for (const n of ['1', '2', '3']) await batchChannel.deliver(n, {}, 'q', through('t'));
    await flushCloud();
    const draining = broker.drainHandlers('shared', 5_000);
    await flushCloud();
    expect(calls('nack', 1).map(([, all, requeue]) => [all, requeue])).toEqual([
      [false, true],
      [false, true],
    ]);
    gate.resolve();
    await expect(draining).resolves.toBe(0);
    expect(batches).toEqual([[1, 2]]);
    expect(calls('ack', 1)).toHaveLength(2);
    await broker.disconnect();
  });
});
