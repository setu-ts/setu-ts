/**
 * M149 D8 — Redis Streams `subscribeBatch` through `XREADGROUP ... COUNT`.
 *
 * One poll reads up to `maxSize` entries and delivers them as ONE batch;
 * settlement is per batch — a resolved handler ACKs every message, a throw
 * fails every message through the SAME per-entry retry and dead-letter path a
 * single message already fails through (reclaim redelivers the retryable ones
 * within the attempt budget, then dead-letters them).
 */
import { describe, expect, it, vi } from 'vitest';
import type { BatchMessage } from '@setu-ts/common';

import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import type { RedisStreamsOptions } from '../../src/interfaces/index.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';

function setup(options: RedisStreamsOptions = {}): {
  clock: ReturnType<typeof clockRuntime>;
  client: FakeRedisStreamsClient;
  broker: RedisStreamsBroker;
  logs: string[];
} {
  const clock = clockRuntime();
  const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
  const logs: string[] = [];
  const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
    client,
    pollIntervalMs: 5,
    reclaimIntervalMs: 10,
    consumerRetry: { maxAttempts: 3, delaysMs: [20, 40] },
    logger: { error: (msg) => logs.push(msg) },
    ...options,
  });
  return { clock, client, broker, logs };
}

/** Publishes `count` JSON messages straight through the broker. */
async function publishMany(broker: RedisStreamsBroker, count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await broker.publish('t', { n: index });
  }
}

/**
 * Yields enough microtasks for a poll flight's awaits to settle: one batch
 * settles through up to `maxSize` ACKs, so a counted few ticks is not enough
 * and wall time must not enter the test.
 */
async function flush(): Promise<void> {
  for (let index = 0; index < 2000; index++) await Promise.resolve();
}

describe('RedisStreamsBroker.subscribeBatch', () => {
  it('reads up to maxSize per poll and delivers 250 entries as 100 + 100 + 50 (R6)', async () => {
    const { clock, broker } = setup();
    await broker.connect();
    const batches: number[] = [];
    await broker.subscribeBatch('t', (messages) => {
      batches.push(messages.length);
    });

    await publishMany(broker, 250);
    await clock.advance(5);
    await flush();

    // The poll loop keeps reading while entries keep arriving, so one tick
    // delivers the whole stream in maxSize-sized batches.
    expect(batches).toEqual([100, 100, 50]);
    await broker.disconnect();
  });

  it('a resolved batch ACKs every message: the pending list drains', async () => {
    const { clock, client, broker } = setup();
    await broker.connect();
    await broker.subscribeBatch('t', () => {});

    await publishMany(broker, 3);
    await clock.advance(5);

    expect(await client.xpending('t', 'messaging-consumers', '-', '+', '10')).toEqual([]);
    await broker.disconnect();
  });

  it('a thrown batch fails every message through the per-entry path: budget spent → dead-letter', async () => {
    const { clock, client, broker } = setup({
      consumerRetry: { maxAttempts: 1, delaysMs: [20] },
    });
    await broker.connect();
    await broker.subscribeBatch('t', () => {
      throw new Error('batch failed');
    });

    await publishMany(broker, 3);
    await clock.advance(5);

    // Every message of the failed batch dead-lettered through the SAME path a
    // single message uses: nothing left pending, every entry on the dead
    // stream.
    expect(await client.xpending('t', 'messaging-consumers', '-', '+', '10')).toEqual([]);
    const dead = client.calls.filter(
      (c) => c.method === 'xadd' && c.args[0] === 't.dead.messaging-consumers',
    );
    expect(dead).toHaveLength(3);
    await broker.disconnect();
  });

  it('an ACK failure after a resolved batch is a transport failure, never a handler failure', async () => {
    const { clock, client, broker, logs } = setup({
      consumerRetry: { maxAttempts: 1, delaysMs: [20] },
    });
    await broker.connect();
    let calls = 0;
    await broker.subscribeBatch('t', () => {
      calls++;
    });
    vi.spyOn(client, 'xack').mockRejectedValueOnce(new Error('connection reset'));

    await publishMany(broker, 3);
    await clock.advance(5);
    await flush();

    // The handler processed the batch once. The refused ACK is reported as a
    // poll failure and the entries stay pending for the reclaim; none is
    // dead-lettered (the budget is 1) or reported as a handler failure.
    expect(calls).toBe(1);
    expect(logs.some((message) => message.startsWith('Message handler failed'))).toBe(false);
    expect(logs.some((message) => message.includes('connection reset'))).toBe(true);
    expect(
      client.calls.filter((c) => c.method === 'xadd' && c.args[0] === 't.dead.messaging-consumers'),
    ).toHaveLength(0);
    expect(await client.xpending('t', 'messaging-consumers', '-', '+', '10')).toHaveLength(3);
    await broker.disconnect();
  });

  it('a thrown batch leaves retryable messages unacked; reclaim redelivers, then dead-letters', async () => {
    const { clock, client, broker, logs } = setup({
      consumerRetry: { maxAttempts: 2, delaysMs: [20, 40] },
    });
    await broker.connect();
    let deliveries = 0;
    await broker.subscribeBatch('t', () => {
      deliveries += 1;
      throw new Error('batch failed');
    });

    await publishMany(broker, 2);
    await clock.advance(5);

    // First delivery failed with budget left (2 > 1): unacked, pending.
    expect(deliveries).toBe(1);
    const pending = await client.xpending('t', 'messaging-consumers', '-', '+', '10');
    expect(pending).toHaveLength(2);

    // Reclaim after the retry delay: the entries must be idle ≥ delaysMs[0]
    // (20 ms) before a claim, so advance past the delay; both are then claimed
    // and redelivered as ONE batch (deliveries 2), which fails again — budget
    // spent → dead-letter.
    await clock.advance(25);
    expect(deliveries).toBe(2);
    expect(await client.xpending('t', 'messaging-consumers', '-', '+', '10')).toEqual([]);
    const dead = client.calls.filter(
      (c) => c.method === 'xadd' && c.args[0] === 't.dead.messaging-consumers',
    );
    expect(dead).toHaveLength(2);
    expect(logs.some((message) => message.includes('batch failed'))).toBe(true);
    await broker.disconnect();
  });

  it('an undecodable entry is dead-lettered alone while the rest of the batch runs', async () => {
    const { clock, client, broker } = setup();
    await broker.connect();
    const received: BatchMessage<{ n: number }>[] = [];
    await broker.subscribeBatch<{ n: number }>('t', (messages) => {
      received.push(...messages);
    });

    // One entry whose payload is not JSON: dead-lettered at parse time.
    await client.xadd('t', '*', ['payload', 'not-json']);
    await broker.publish('t', { n: 1 });
    await clock.advance(5);

    expect(received.map((item) => item.message)).toEqual([{ n: 1 }]);
    expect(received[0]?.metadata.topic).toBe('t');
    expect(typeof received[0]?.metadata.messageId).toBe('string');
    const dead = client.calls.filter(
      (c) => c.method === 'xadd' && c.args[0] === 't.dead.messaging-consumers',
    );
    expect(dead).toHaveLength(1);
    await broker.disconnect();
  });

  it('a fan-out batch subscription reads without a group and never redelivers', async () => {
    const { clock, client, broker, logs } = setup();
    await broker.connect();
    // A fan-out reader starts from the stream's LATEST entry at subscribe
    // time, so publish a baseline first; the two entries delivered below are
    // the ones published after the subscription.
    await broker.publish('t', { n: 0 });
    const batches: number[] = [];
    const subscription = await broker.subscribeBatch(
      't',
      (messages) => {
        batches.push(messages.length);
        throw new Error('fan-out failure');
      },
      { fanOut: true },
    );

    await publishMany(broker, 2);
    await clock.advance(5);
    await flush();

    expect(batches).toEqual([2]);
    // The handle says the broker honoured the request, as every other
    // broker's batch fan-out handle does.
    expect(subscription.fanOut).toBe(true);
    // No group was created for a fan-out reader, and the failure is reported
    // without redelivery: nothing pending, nothing dead-lettered.
    expect(client.calls.some((c) => c.method === 'xgroup')).toBe(false);
    expect(client.calls.some((c) => c.method === 'xack')).toBe(false);
    expect(logs.some((message) => message.includes('fanOut batch handler failed'))).toBe(true);
    await subscription.unsubscribe();
    await broker.disconnect();
  });

  it('refuses out-of-range batch bounds before anything subscribes', async () => {
    const { client, broker } = setup();
    await broker.connect();

    await expect(broker.subscribeBatch('t', () => {}, { maxSize: 1001 })).rejects.toThrow(
      RangeError,
    );
    await expect(broker.subscribeBatch('t', () => {}, { maxWaitMs: 60001 })).rejects.toThrow(
      RangeError,
    );
    // Nothing subscribed: no consumer group was created.
    expect(client.calls.some((c) => c.method === 'xgroup')).toBe(false);
    await broker.disconnect();
  });
});
