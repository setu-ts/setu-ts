/**
 * Redis Streams `subscribeBatch` lifecycle: the refusals before a read, the
 * reclaim pass (PEL rotation, per-attempt delays, in-flight exclusion, the
 * attempt budget, a Redis 6.2 null claim), the bounded shutdown drain, and the
 * group-less fan-out reader's failure and stop paths.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { RedisStreamsOptions } from '../../src/interfaces/index.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

const GROUP = 'messaging-consumers';
const DEAD = `t.dead.${GROUP}`;

function setup(options: RedisStreamsOptions = {}): {
  clock: ReturnType<typeof clockRuntime>;
  client: FakeRedisStreamsClient;
  broker: RedisStreamsBroker;
  logs: string[];
} {
  const clock = clockRuntime();
  const redis = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
  const logs: string[] = [];
  const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
    client: redis,
    pollIntervalMs: 5,
    reclaimIntervalMs: 10,
    consumerRetry: { maxAttempts: 3, delaysMs: [20, 40] },
    logger: { error: (msg) => logs.push(msg) },
    ...options,
  });
  return { clock, client: redis, broker, logs };
}

/** Yields enough microtasks for a poll flight's awaits to settle. */
async function flush(): Promise<void> {
  for (let index = 0; index < 2000; index++) await Promise.resolve();
}

async function pending(client: FakeRedisStreamsClient): Promise<string[]> {
  return (await client.xpending('t', GROUP, '-', '+', '100')).map((entry) => entry[0]);
}

function deadLetters(client: FakeRedisStreamsClient): number {
  return client.calls.filter((c) => c.method === 'xadd' && c.args[0] === DEAD).length;
}

/**
 * The fake numbers `*` entries `0-<n>` from a client-wide counter, so its first
 * entry is `0-0` — an id real Redis never assigns, and one a reader starting
 * from `0-0` reads past. One write elsewhere makes every later id real-shaped.
 */
async function skipZeroId(client: FakeRedisStreamsClient): Promise<void> {
  await client.xadd('elsewhere', '*', ['payload', '0']);
}

describe('RedisStreamsBroker.subscribeBatch refusals', () => {
  it('refuses before connect', async () => {
    const { broker } = setup();
    await expect(broker.subscribeBatch('t', () => {})).rejects.toThrow(
      'RedisStreamsBroker is not connected',
    );
  });

  it('refuses while a disconnect is under way', async () => {
    const { broker } = setup();
    await broker.connect();
    const stopping = broker.disconnect();
    await expect(broker.subscribeBatch('t', () => {})).rejects.toThrow(
      'RedisStreamsBroker disconnected while subscribing',
    );
    await stopping;
  });

  it('rethrows a consumer-group failure other than BUSYGROUP', async () => {
    const { client, broker } = setup();
    await broker.connect();
    vi.spyOn(client, 'xgroup').mockRejectedValueOnce(new Error('NOPERM no permissions'));
    await expect(broker.subscribeBatch('t', () => {})).rejects.toThrow('NOPERM');
    await broker.disconnect();
  });
});

describe('RedisStreamsBroker.subscribeBatch reads', () => {
  it('an all-undecodable read dead-letters each entry and never calls the handler', async () => {
    const { clock, client, broker } = setup();
    await broker.connect();
    const handler = vi.fn();
    await broker.subscribeBatch('t', handler);

    await client.xadd('t', '*', ['payload', 'not-json']);
    await client.xadd('t', '*', ['payload', '{broken']);
    await clock.advance(5);

    expect(handler).not.toHaveBeenCalled();
    expect(deadLetters(client)).toBe(2);
    expect(await pending(client)).toEqual([]);
    await broker.disconnect();
  });

  it('an empty read reply ends the pass; the next tick reads again', async () => {
    const { clock, client, broker } = setup();
    await broker.connect();
    const batches: number[] = [];
    await broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
    });
    vi.spyOn(client, 'xreadgroup').mockResolvedValueOnce([['t', []]]);

    await clock.advance(5);
    expect(batches).toEqual([]);
    await broker.publish('t', { n: 1 });
    await clock.advance(5);

    expect(batches).toEqual([1]);
    await broker.disconnect();
  });

  it('reports a failed read and reads again on the next tick', async () => {
    const { clock, client, broker, logs } = setup();
    await broker.connect();
    const batches: number[] = [];
    await broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
    });
    vi.spyOn(client, 'xreadgroup').mockRejectedValueOnce(new Error('LOADING dataset'));

    await broker.publish('t', { n: 1 });
    await clock.advance(5);
    expect(logs.some((message) => message.startsWith('Poll error'))).toBe(true);
    expect(batches).toEqual([]);
    await clock.advance(5);

    expect(batches).toEqual([1]);
    await broker.disconnect();
  });
});

describe('RedisStreamsBroker.subscribeBatch reclaim', () => {
  it('rotates through the pending list ten entries at a time', async () => {
    const { clock, client, broker } = setup();
    await broker.connect();
    const batches: number[] = [];
    await broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
      if (batches.length === 1) throw new Error('first attempt fails');
    });
    for (let index = 0; index < 12; index++) await broker.publish('t', { n: index });

    await clock.advance(5);
    expect(batches).toEqual([12]);
    expect(await pending(client)).toHaveLength(12);
    // The first eligible reclaim reads ten; the cursor then moves past them,
    // so the next reclaim reads the remaining two.
    await clock.advance(25);
    expect(batches).toEqual([12, 10]);
    await clock.advance(10);

    expect(batches).toEqual([12, 10, 2]);
    expect(await pending(client)).toEqual([]);
    await broker.disconnect();
  });

  it('never reclaims an entry whose batch is still running', async () => {
    const { clock, client, broker } = setup();
    await broker.connect();
    const held = Promise.withResolvers<void>();
    const handler = vi.fn(() => held.promise);
    await broker.subscribeBatch('t', handler);
    await broker.publish('t', { n: 1 });

    await clock.advance(5);
    // Long past the first retry delay: the entry is idle in the pending list,
    // but its batch has not settled, so reclaim and later polls skip it.
    await clock.advance(60);
    expect(handler).toHaveBeenCalledOnce();
    expect(client.calls.some((c) => c.method === 'xclaim')).toBe(false);

    held.resolve();
    await flush();
    expect(await pending(client)).toEqual([]);
    await broker.disconnect();
  });

  it('waits for the longer delay of a later attempt before reclaiming', async () => {
    const { clock, client, broker } = setup({
      consumerRetry: { maxAttempts: 3, delaysMs: [20, 200] },
    });
    await broker.connect();
    const handler = vi.fn(() => {
      throw new Error('always fails');
    });
    await broker.subscribeBatch('t', handler);
    await broker.publish('t', { n: 1 });

    await clock.advance(5);
    await clock.advance(25);
    expect(handler).toHaveBeenCalledTimes(2);
    // The entry is now on its second delivery: idle past the first delay,
    // but short of the 200 ms second delay, so it stays pending.
    await clock.advance(190);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(await pending(client)).toHaveLength(1);
    await clock.advance(20);

    // Third delivery spends the budget: dead-lettered, nothing pending.
    expect(handler).toHaveBeenCalledTimes(3);
    expect(deadLetters(client)).toBe(1);
    expect(await pending(client)).toEqual([]);
    await broker.disconnect();
  });

  it('dead-letters an entry already at the attempt budget without calling the handler', async () => {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    // Another consumer read the entry and died holding it: one delivery spent.
    await client.xgroup('CREATE', 't', GROUP, '$', 'MKSTREAM');
    await client.xadd('t', '*', ['payload', '{"n":1}']);
    await client.xreadgroup('GROUP', GROUP, 'ghost', 'COUNT', '10', 'STREAMS', 't', '>');
    const logs: string[] = [];
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
      reclaimIntervalMs: 10,
      consumerRetry: { maxAttempts: 1, delaysMs: [20] },
      logger: { error: (msg) => logs.push(msg) },
    });
    await broker.connect();
    const handler = vi.fn();
    await broker.subscribeBatch('t', handler);

    await clock.advance(25);

    expect(handler).not.toHaveBeenCalled();
    expect(deadLetters(client)).toBe(1);
    expect(await pending(client)).toEqual([]);
    await broker.disconnect();
  });

  it('acknowledges a Redis 6.2 null claim of a trimmed entry without redelivering it', async () => {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({
      now: clock.runtime.hrtime,
      trimmedClaimReply: 'null',
    });
    const live = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
      reclaimIntervalMs: 10,
      consumerRetry: { maxAttempts: 3, delaysMs: [20] },
    });
    await live.connect();
    const seen: unknown[] = [];
    await live.subscribeBatch('t', (messages: readonly BatchMessage<unknown>[]) => {
      seen.push(...messages.map((item) => item.message));
      throw new Error('fails');
    });
    await live.publish('t', 'm1');
    await clock.advance(5);
    // Trim the stream to one entry: m1's data is gone while it is still pending.
    await client.xadd('t', 'MAXLEN', '~', '1', '*', 'payload', '"m2"');

    await clock.advance(25);

    expect(seen.filter((message) => message === 'm1')).toHaveLength(1);
    const acked = client.calls.filter((c) => c.method === 'xack').map((c) => c.args[2]);
    expect(acked).toContain('0-0');
    expect(await pending(client)).not.toContain('0-0');
    await live.disconnect();
  });
});

describe('RedisStreamsBroker.subscribeBatch shutdown', () => {
  it('stops waiting for a hung batch at the drain deadline, and settles a late result', async () => {
    const { clock, client, broker, logs } = setup();
    await broker.connect();
    const held = Promise.withResolvers<void>();
    const handler = vi.fn(() => held.promise);
    const subscription = await broker.subscribeBatch('t', handler);
    await broker.publish('t', { n: 1 });
    await clock.advance(5);
    expect(handler).toHaveBeenCalledOnce();

    const stopping = subscription.unsubscribe();
    await clock.advance(5000);
    await stopping;
    expect(logs).toContain('Redis subscription shutdown drain timed out; pending work retained');
    // Pending, so another consumer can reclaim it.
    expect(await pending(client)).toHaveLength(1);

    held.resolve();
    await flush();
    // The broker is still connected, so the batch is not handled a second time.
    expect(await pending(client)).toEqual([]);
    expect(handler).toHaveBeenCalledOnce();
    await broker.disconnect();
  });

  it('stops before the rest of a read when unsubscribed during a dead-letter write', async () => {
    const { clock, client, broker } = setup();
    await broker.connect();
    const handler = vi.fn();
    const subscription = await broker.subscribeBatch('t', handler);
    const write = Promise.withResolvers<string>();
    const xadd = client.xadd.bind(client);
    vi.spyOn(client, 'xadd').mockImplementation((name, id, data, ...args) =>
      name === DEAD ? write.promise : xadd(name, id, data, ...args),
    );
    await client.xadd('t', '*', ['payload', 'not-json']);
    await broker.publish('t', { n: 1 });
    await clock.advance(5);

    const stopping = subscription.unsubscribe();
    write.resolve('0-9');
    await flush();
    await stopping;

    // The decodable entry after the undecodable one never reached the handler.
    expect(handler).not.toHaveBeenCalled();
    expect(await pending(client)).toEqual(['0-1']);
    await broker.disconnect();
  });
});

describe('RedisStreamsBroker.subscribeBatch fan-out', () => {
  it('reads an empty stream from its beginning', async () => {
    const { clock, client, broker } = setup();
    await skipZeroId(client);
    await broker.connect();
    const batches: number[] = [];
    await broker.subscribeBatch(
      't',
      (messages) => {
        batches.push(messages.length);
      },
      { fanOut: true },
    );
    await broker.publish('t', { n: 1 });
    await broker.publish('t', { n: 2 });
    await clock.advance(5);

    expect(batches).toEqual([2]);
    const first = client.calls.find((c) => c.method === 'xread');
    expect(first?.args.at(-1)).toBe('0-0');
    await broker.disconnect();
  });

  it('refuses when the broker disconnects while it reads the latest id', async () => {
    const { client, broker } = setup();
    await broker.connect();
    const latest = Promise.withResolvers<Array<[string, string[]]>>();
    vi.spyOn(client, 'xrevrange').mockReturnValueOnce(latest.promise);
    const subscribing = broker.subscribeBatch('t', () => {}, { fanOut: true });
    const stopping = broker.disconnect();
    latest.resolve([]);

    await expect(subscribing).rejects.toThrow('RedisStreamsBroker disconnected while subscribing');
    await stopping;
  });

  it('skips and reports undecodable frames; an all-undecodable read never calls the handler', async () => {
    const { clock, client, broker, logs } = setup();
    await skipZeroId(client);
    await broker.connect();
    const handler = vi.fn();
    await broker.subscribeBatch('t', handler, { fanOut: true });
    await client.xadd('t', '*', ['payload', 'not-json']);
    await clock.advance(5);

    expect(handler).not.toHaveBeenCalled();
    expect(logs).toContain('Redis fanOut batch frame undecodable; frame is not redelivered');
    // The cursor moved past the bad frame: a later frame alone is delivered.
    await broker.publish('t', { n: 1 });
    await clock.advance(5);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]![0]).toHaveLength(1);
    await broker.disconnect();
  });

  it('reports a failing read once per failing state, with the Redis error code only', async () => {
    const { clock, client, broker, logs } = setup();
    await broker.connect();
    await broker.subscribeBatch('t', () => {}, { fanOut: true });
    const read = vi.spyOn(client, 'xread');
    read.mockRejectedValueOnce(new Error('NOPERM secret detail'));
    read.mockRejectedValueOnce(new Error('NOPERM secret detail'));

    await clock.advance(5);
    await clock.advance(5);
    const failures = (): string[] => logs.filter((message) => message.includes('read failed'));
    expect(failures()).toEqual(['Redis fanOut read failed (NOPERM); retaining last stream ID']);
    // A successful read clears the state; the next failure is reported again.
    await clock.advance(5);
    read.mockRejectedValueOnce('not an error');
    await clock.advance(5);

    expect(failures()).toEqual([
      'Redis fanOut read failed (NOPERM); retaining last stream ID',
      'Redis fanOut read failed (unknown error); retaining last stream ID',
    ]);
    expect(logs.join('\n')).not.toContain('secret detail');
    await broker.disconnect();
  });

  it('starts no second read while a batch runs, and drains it on unsubscribe', async () => {
    const { clock, client, broker } = setup();
    await skipZeroId(client);
    await broker.connect();
    const held = Promise.withResolvers<void>();
    const handler = vi.fn(() => held.promise);
    const subscription = await broker.subscribeBatch('t', handler, { fanOut: true });
    await broker.publish('t', { n: 1 });
    await clock.advance(5);
    const reads = client.calls.filter((c) => c.method === 'xread').length;

    await clock.advance(20);
    expect(client.calls.filter((c) => c.method === 'xread')).toHaveLength(reads);
    let stopped = false;
    const stopping = subscription.unsubscribe().then(() => {
      stopped = true;
    });
    await flush();
    expect(stopped).toBe(false);
    held.resolve();
    await stopping;

    expect(handler).toHaveBeenCalledOnce();
    await broker.disconnect();
  });

  it('drops a read that resolves after unsubscribe', async () => {
    const { clock, client, broker } = setup();
    await skipZeroId(client);
    await broker.connect();
    const handler = vi.fn();
    const subscription = await broker.subscribeBatch('t', handler, { fanOut: true });
    const read = Promise.withResolvers<unknown[][] | null>();
    vi.spyOn(client, 'xread').mockReturnValueOnce(read.promise);
    await clock.advance(5);

    const stopping = subscription.unsubscribe();
    read.resolve([['t', [['0-5', ['payload', '{"n":1}']]]]]);
    await stopping;
    await flush();

    expect(handler).not.toHaveBeenCalled();
    await broker.disconnect();
  });
});
