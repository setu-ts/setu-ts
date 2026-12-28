/** What the Kafka broker does with a message whose handler fails or takes long. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeadLetterTopicNameError,
  IntegrationEventRejectedError,
  JsonSerializer,
  KafkaBroker,
} from '../../src/index.ts';
import { deadTopicName } from '../../src/brokers/kafka-dead-topic.ts';
import type { KafkaOptions } from '../../src/interfaces/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeKafkaCluster, rebalanceError } from '../fixtures/fake-kafka-cluster.ts';

const text = (value: Uint8Array | null | undefined): string => new TextDecoder().decode(value!);
const DEAD = 'orders.dead.workers';
const queue = { queue: 'workers' };

let cluster: FakeKafkaCluster;
let clock: ReturnType<typeof clockRuntime>;
let broker: KafkaBroker;
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
const lines = (level: 'error' | 'warn' | 'info'): string[] =>
  log[level].mock.calls.map(([line]) => String(line));

async function start(options: KafkaOptions = {}, partitions = 1): Promise<void> {
  cluster = new FakeKafkaCluster({ orders: partitions });
  broker = new KafkaBroker(clock.runtime, new JsonSerializer(), {
    client: cluster.client,
    logger: log,
    ...options,
  });
  await broker.connect();
}

/** Lets promise chains run without moving the clock past a delay. */
const settle = (): Promise<void> => clock.advance(1);

beforeEach(() => {
  vi.resetAllMocks();
  clock = clockRuntime();
});
afterEach(async () => {
  await clock.finish(broker.disconnect());
});

it('refuses a subscription made while the broker disconnects, and opens no consumer', async () => {
  await start();
  await broker.subscribe('orders', () => {}, queue);
  await settle();
  const closing = broker.disconnect();
  const late = expect(broker.subscribe('orders', () => {}, { queue: 'late' })).rejects.toThrow(
    'disconnected while subscribing',
  );
  await clock.finish(closing);
  await late;
  expect(cluster.consumers).toHaveLength(1);
});

it('releases the consumer when a stop lands during its first join', async () => {
  await start();
  const admin = cluster.admin() as Record<string, unknown>;
  const read =
    Promise.withResolvers<
      Array<{ topic: string; partitions: Array<{ partition: number; offset: string }> }>
    >();
  vi.spyOn(cluster, 'admin').mockReturnValue({ ...admin, fetchOffsets: () => read.promise });
  const handler = vi.fn();
  const opening = broker.subscribe('orders', handler, queue);
  await settle();
  // The stop does not wait for the read; the consumer is released when it ends.
  await clock.finish(broker.disconnect());
  read.resolve([{ topic: 'orders', partitions: [{ partition: 0, offset: '-1' }] }]);
  await expect(opening).rejects.toThrow('KafkaBroker was disconnected while subscribing');
  expect(handler).not.toHaveBeenCalled();
  const [consumer] = cluster.consumers;
  expect(consumer!.disconnected).toBe(1);
  expect(consumer!.running).toBe(false);
});

it('closes the group admin again after a read that outlived the stop', async () => {
  await start();
  const read = Promise.withResolvers<never>();
  const admin = cluster.admin() as Record<string, unknown>;
  const disconnect = vi.fn(() => Promise.resolve());
  const fetchOffsets = vi.fn(() => read.promise);
  vi.spyOn(cluster, 'admin').mockReturnValue({ ...admin, disconnect, fetchOffsets });
  const opening = expect(broker.subscribe('orders', () => {}, queue)).rejects.toThrow(
    'disconnected while subscribing',
  );
  await settle();
  expect(fetchOffsets).toHaveBeenCalledOnce();
  // The stop does not wait for the read.
  await clock.finish(broker.disconnect());
  const closed = disconnect.mock.calls.length;
  read.reject(new Error('closed'));
  await opening;
  await settle();
  expect(disconnect.mock.calls.length).toBe(closed + 1);
});

it('closes the group admin again after the check for a dead-letter topic outlived the stop', async () => {
  await start();
  const list = Promise.withResolvers<string[]>();
  const admin = cluster.admin() as Record<string, unknown>;
  const disconnect = vi.fn(() => Promise.resolve());
  const listTopics = vi.fn(() => list.promise);
  vi.spyOn(cluster, 'admin').mockReturnValue({ ...admin, disconnect, listTopics });
  await broker.subscribe('orders', () => {}, queue);
  await settle();
  expect(listTopics).toHaveBeenCalledOnce();
  await clock.finish(broker.disconnect());
  const closed = disconnect.mock.calls.length;
  list.resolve([]);
  await settle();
  expect(disconnect.mock.calls.length).toBe(closed + 1);
});

describe('a consumer that kafkajs ends for good', () => {
  const unknownCodec = new Error('ZSTD compression not implemented');

  it('is reported with its topic and group, and makes the broker unhealthy', async () => {
    await start();
    const subscription = await broker.subscribe('orders', () => {}, queue);
    await settle();
    cluster.consumers[0]!.end(unknownCodec);
    cluster.consumers[0]!.end(unknownCodec);
    expect(lines('error')).toEqual([
      expect.stringMatching(/"orders" \(group "workers"\) stopped.*ZSTD compression/),
    ]);
    await expect(broker.isHealthy()).resolves.toBe(false);
    await clock.finish(subscription.unsubscribe());
    await expect(broker.isHealthy()).resolves.toBe(true);
  });

  it('is not reported while the broker restarts it, or after an unsubscribe', async () => {
    await start();
    const subscription = await broker.subscribe('orders', () => {}, queue);
    await settle();
    const consumer = cluster.consumers[0]!;
    await consumer.crash(new Error('connection closed'));
    await expect(broker.isHealthy()).resolves.toBe(true);
    await clock.finish(subscription.unsubscribe());
    consumer.end(unknownCodec);
    expect(lines('error')).toEqual([]);
  });
});

describe('a failing message', () => {
  it.each([
    ['Error', new Error('boom')],
    ['TypeError', new TypeError('boom')],
    ['RangeError', new RangeError('boom')],
    ['ReferenceError', new ReferenceError('boom')],
    ['SyntaxError', new SyntaxError('boom')],
    ['a thrown string', 'boom'],
  ])('is retried and dead-lettered whatever is thrown: %s', async (_name, thrown) => {
    await start({ consumerRetry: { maxAttempts: 3, delaysMs: [100, 1000] } });
    const seen: unknown[] = [];
    await broker.subscribe<{ n: number }>(
      'orders',
      ({ n }) => {
        seen.push([n, clock.runtime.now()]);
        if (n === 1) throw thrown;
      },
      queue,
    );
    cluster.append('orders', { key: 'k', value: '{"n":1}', headers: { trace: 'abc' } });
    cluster.append('orders', { value: '{"n":2}' });
    await clock.advance(5000);

    expect(seen).toEqual([
      [1, 0],
      [1, 100],
      [1, 1100],
      [2, 1100],
    ]);
    const [copy, ...more] = cluster.records(DEAD);
    expect(more).toEqual([]);
    expect(text(copy!.value)).toBe('{"n":1}');
    expect(text(copy!.key)).toBe('k');
    expect(Object.keys(copy!.headers).toSorted()).toEqual([
      'trace',
      'x-setu-attempts',
      'x-setu-error',
      'x-setu-topic',
    ]);
    expect(text(copy!.headers['x-setu-attempts'])).toBe('3');
    expect(text(copy!.headers['x-setu-topic'])).toBe('orders');
    expect(text(copy!.headers['x-setu-error'])).toContain('boom');
    // kafkajs never saw a failure, and the group has passed both messages.
    expect(cluster.consumers[0]!.crashes).toEqual([]);
    expect(cluster.consumers[0]!.committed()).toBe(2);
    // Each failure is logged once: a warning while attempts remain, then one error.
    expect(lines('warn')).toHaveLength(2);
    expect(lines('warn')[0]).toMatch(/attempt 1 of 3, next in 100 ms.*boom/);
    expect(lines('error')).toHaveLength(1);
    expect(lines('error')[0]).toMatch(/dead-lettered.*orders\.dead\.workers.*attempts 3/);
    expect([...lines('warn'), ...lines('error')].join()).not.toContain('"n"');
  });

  it('holds only its own partition', async () => {
    await start({ consumerRetry: { delaysMs: [60_000] } }, 2);
    const seen: number[] = [];
    await broker.subscribe<{ n: number }>(
      'orders',
      ({ n }) => {
        if (n === 0) throw new Error('boom');
        seen.push(n);
      },
      queue,
    );
    cluster.append('orders', { value: '{"n":0}' }, 0);
    cluster.append('orders', { value: '{"n":1}' }, 0);
    for (const n of [2, 3]) cluster.append('orders', { value: `{"n":${n}}` }, 1);
    await settle();
    expect(seen).toEqual([2, 3]);
    expect(cluster.consumers[0]!.paused()).toEqual([0]);
  });

  it('succeeding later clears its attempts, so the next one starts at one', async () => {
    await start({ consumerRetry: { maxAttempts: 2, delaysMs: [100] } });
    const failed = new Set<number>();
    const done: number[] = [];
    await broker.subscribe<{ n: number }>(
      'orders',
      ({ n }) => {
        if (!failed.has(n)) {
          failed.add(n);
          throw new Error('once');
        }
        done.push(n);
      },
      queue,
    );
    for (let n = 0; n < 10; n++) cluster.append('orders', { value: `{"n":${n}}` });
    await clock.advance(5000);
    expect(done).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(cluster.records(DEAD)).toEqual([]);
    expect(cluster.consumers[0]!.crashes).toEqual([]);
  });

  it('is dead-lettered at once when no attempt can help', async () => {
    const refused = new Error('refused');
    await start({ consumerRetry: { isRetryable: (error) => Promise.resolve(error !== refused) } });
    const rejected = new IntegrationEventRejectedError({
      topic: 'orders',
      expectedType: 'order',
      expectedVersion: 1,
      reason: 'malformed',
      detail: 'no envelope',
    });
    const thrown = [refused, rejected];
    await broker.subscribe(
      'orders',
      () => {
        throw thrown.shift();
      },
      queue,
    );
    cluster.append('orders', { value: '1' });
    cluster.append('orders', { value: '2' });
    cluster.append('orders', { value: '{not json' });
    await settle();
    expect(cluster.records(DEAD).map(({ value }) => text(value))).toEqual(['1', '2', '{not json']);
    expect(cluster.records(DEAD).map(({ headers }) => text(headers['x-setu-attempts']))).toEqual([
      '1',
      '1',
      '1',
    ]);
  });

  it('counts a throwing isRetryable as retryable and logs it', async () => {
    await start({
      consumerRetry: {
        maxAttempts: 2,
        delaysMs: [100],
        isRetryable: () => {
          throw new Error('broken classifier');
        },
      },
    });
    const handler = vi.fn(() => Promise.reject(new Error('boom')));
    await broker.subscribe('orders', handler, queue);
    cluster.append('orders', { value: '1' });
    await clock.advance(1000);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(lines('error').join('\n')).toContain('broken classifier');
  });

  it('with consumerRetry: false is retried for ever at the last delay and never copied', async () => {
    await start({ consumerRetry: false });
    const at: number[] = [];
    await broker.subscribe(
      'orders',
      () => {
        at.push(clock.runtime.now());
        throw new Error('boom');
      },
      queue,
    );
    cluster.append('orders', { value: '1' });
    await clock.advance(400_000);
    const gaps = at.slice(1).map((time, index) => time - at[index]!);
    expect(gaps).toEqual([1000, 5000, 30_000, 120_000, 120_000, 120_000]);
    expect(cluster.has(DEAD)).toBe(false);
  });

  it('keeps the headers of the original in the copy, except those about a failure', async () => {
    await start({ consumerRetry: { maxAttempts: 1 } });
    await broker.subscribe('orders', () => Promise.reject(new Error('boom')), queue);
    cluster.append('orders', {
      value: '1',
      headers: { 'X-Setu-Attempts': '99', 'x-setu-deduplication-id': 'order-1', kept: 'yes' },
    });
    await settle();
    const { headers } = cluster.records(DEAD)[0]!;
    expect(Object.keys(headers).toSorted()).toEqual([
      'kept',
      'x-setu-attempts',
      'x-setu-deduplication-id',
      'x-setu-error',
      'x-setu-topic',
    ]);
    expect(text(headers['x-setu-attempts'])).toBe('1');
  });

  it('of a fanOut subscription is logged and skipped', async () => {
    await start();
    const seen: unknown[] = [];
    await broker.subscribe(
      'orders',
      (message) => {
        seen.push(message);
        if (message === 1) throw new Error('boom');
      },
      { fanOut: true },
    );
    cluster.append('orders', { value: '1' });
    cluster.append('orders', { value: '{not json' });
    cluster.append('orders', { value: '2' });
    await settle();
    expect(seen).toEqual([1, 2]);
    expect(lines('error')).toHaveLength(2);
    expect(lines('error')[0]).toMatch(/skipped.*boom/);
  });

  it('has a committed position before its handler runs for the first time', async () => {
    await start();
    let position: number | undefined;
    await broker.subscribe(
      'orders',
      () => {
        position ??= cluster.consumers[0]!.committed();
      },
      queue,
    );
    cluster.append('orders', { value: '1' });
    await settle();
    expect(position).toBe(0);
    expect(cluster.consumers[0]!.committed()).toBe(1);
  });

  it('keeps its place when the group rebalances before anything was committed', async () => {
    await start({ consumerRetry: { delaysMs: [1000] } });
    const seen: unknown[] = [];
    await broker.subscribe(
      'orders',
      (message) => {
        seen.push(message);
        if (seen.length === 1) throw new Error('boom');
      },
      queue,
    );
    cluster.append('orders', { value: '1' });
    await settle();
    expect(cluster.consumers[0]!.committed()).toBe(0);
  });
});

describe('a copy that cannot be stored', () => {
  it('holds the partition, reports down, and repeats the copy but not the handler', async () => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [100, 2000] } });
    cluster.refused.add(DEAD);
    const handler = vi.fn((message: unknown) => {
      if (message === 1) throw new Error('boom');
    });
    await broker.subscribe('orders', handler, queue);
    cluster.append('orders', { value: '1' });
    cluster.append('orders', { value: '2' });
    await clock.advance(10_000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await broker.reachability()).toBe(false);
    expect(lines('error')).toHaveLength(1);
    expect(lines('error')[0]).toMatch(/orders\.dead\.workers.*must exist.*boom/);

    cluster.refused.clear();
    await clock.advance(2000);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(cluster.records(DEAD)).toHaveLength(1);
    expect(await broker.reachability()).toBe(true);
  });

  it('settles every message whose copy it sent, when the next fetch is shorter', async () => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [100] } });
    cluster.refused.add(DEAD);
    const calls: unknown[][] = [];
    await broker.subscribeBatch(
      'orders',
      (batch) => {
        calls.push(batch.map(({ message }) => message));
        if (calls.length === 1) throw new Error('boom');
      },
      { ...queue, maxSize: 3 },
    );
    const consumer = cluster.consumers[0]!;
    consumer.pause([{ topic: 'orders', partitions: [0] }]);
    for (const value of ['1', '2', '3', '4']) cluster.append('orders', { value });
    consumer.resume([{ topic: 'orders', partitions: [0] }]);
    await settle();
    cluster.pageSize = 1;
    cluster.refused.clear();
    await clock.advance(1000);
    expect(calls).toEqual([[1, 2, 3], [4]]);
    expect(cluster.records(DEAD).map(({ value }) => text(value))).toEqual(['1', '2', '3']);
    expect(consumer.committed()).toBe(4);
  });

  it('is no longer reported once another member owns the partition', async () => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [2000] } }, 2);
    cluster.refused.add(DEAD);
    await broker.subscribe('orders', () => Promise.reject(new Error('boom')), queue);
    cluster.append('orders', { value: '1' }, 1);
    await settle();
    const consumer = cluster.consumers[0]!;
    expect(consumer.paused()).toEqual([1]);
    consumer.assignment = [0];
    consumer.join();
    expect(consumer.paused()).toEqual([]);
    expect(await broker.reachability()).toBe(true);
  });

  it('is announced at subscribe when the cluster will not create the topic', async () => {
    await start();
    cluster.autoCreate = 'false';
    await broker.subscribe('orders', () => {}, queue);
    await settle();
    expect(lines('warn')).toEqual([expect.stringContaining(JSON.stringify(DEAD))]);
    cluster.partitions('orders.dead.present');
    await broker.subscribe('orders', () => {}, { queue: 'present' });
    cluster.autoCreate = 'true';
    await broker.subscribe('orders', () => {}, { queue: 'created-on-use' });
    await settle();
    expect(lines('warn')).toHaveLength(1);
  });
});

describe('the dead-letter topic name', () => {
  it.each([
    ['workers', 'orders.dead.workers'],
    ['messaging-consumers:orders', 'orders.dead.messaging-consumers_3Aorders'],
    ['a_b', 'orders.dead.a_5Fb'],
    ['a_3Ab', 'orders.dead.a_5F3Ab'],
    ['é', 'orders.dead._C3_A9'],
    ['a.dead', 'orders.dead.a.dead'],
    ['a.dead.b', 'orders.dead.a._64ead.b'],
    ['dead.b', 'orders.dead._64ead.b'],
  ])('of group %s', (group, name) => {
    expect(deadTopicName('orders', group)).toBe(name);
    expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it('is never shared by two pairs of topic and group', () => {
    const parts = ['a', 'dead', 'a.dead', 'dead.a', 'a.dead.a', 'dead.dead', 'a.dead.dead'];
    const names = parts.flatMap((topic) => parts.map((group) => deadTopicName(topic, group)));
    expect(new Set(names).size).toBe(names.length);
  });

  it('is refused at subscribe when Kafka would not accept it', async () => {
    await start();
    const long = { queue: 'q'.repeat(238) };
    await expect(broker.subscribe('orders', () => {}, long)).rejects.toThrow(
      DeadLetterTopicNameError,
    );
    expect(cluster.consumers).toEqual([]);
    await broker.subscribe('orders', () => {}, { queue: 'q'.repeat(237) });
  });
});

describe('a batch', () => {
  it('is retried as the same messages after more have arrived, then kept together', async () => {
    await start({ consumerRetry: { maxAttempts: 2, delaysMs: [1000] } });
    const calls: unknown[][] = [];
    await broker.subscribeBatch(
      'orders',
      (batch) => {
        calls.push(batch.map(({ message }) => message));
        if (batch.some(({ message }) => message === 2)) throw new Error('boom');
      },
      { ...queue, maxSize: 3 },
    );
    cluster.append('orders', { value: '1' });
    await settle();
    cluster.append('orders', { value: '2' });
    await settle();
    for (const value of ['3', '4', '5']) cluster.append('orders', { value });
    await clock.advance(3000);
    expect(calls).toEqual([[1], [2], [2], [3, 4, 5]]);
    expect(cluster.records(DEAD).map(({ value }) => text(value))).toEqual(['2']);
    expect(cluster.consumers[0]!.committed()).toBe(5);
  });

  it('keeps an unreadable message alone and handles the others', async () => {
    await start();
    const calls: unknown[][] = [];
    await broker.subscribeBatch(
      'orders',
      (batch) => void calls.push(batch.map(({ message }) => message)),
      queue,
    );
    const consumer = cluster.consumers[0]!;
    consumer.pause([{ topic: 'orders', partitions: [0] }]);
    for (const value of ['1', '{not json', '3']) cluster.append('orders', { value });
    consumer.resume([{ topic: 'orders', partitions: [0] }]);
    await settle();
    expect(calls).toEqual([[1, 3]]);
    expect(cluster.records(DEAD).map(({ value }) => text(value))).toEqual(['{not json']);
    expect(consumer.committed()).toBe(3);
  });
});

describe('a slow handler', () => {
  it('heartbeats every second and handles the message once', async () => {
    await start();
    let finish!: () => void;
    const handler = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    await broker.subscribe('orders', handler, queue);
    cluster.append('orders', { value: '1' });
    await clock.advance(40_000);
    expect(cluster.consumers[0]!.heartbeats).toBeGreaterThanOrEqual(39);
    finish();
    await settle();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(cluster.consumers[0]!.committed()).toBe(1);
  });

  it.each([
    ['succeeds, commits before it joins again', false, 1],
    ['fails, leaves the message for the group', true, 0],
  ])('that loses its membership and then %s', async (_name, fails, committed) => {
    await start({ consumerRetry: { delaysMs: [60_000] } });
    let finish!: () => void;
    let running = 0;
    let most = 0;
    await broker.subscribe(
      'orders',
      async () => {
        most = Math.max(most, ++running);
        await new Promise<void>((resolve) => (finish = resolve));
        running--;
        if (fails) throw new Error('boom');
      },
      queue,
    );
    cluster.append('orders', { value: '1' });
    await settle();
    const consumer = cluster.consumers[0]!;
    consumer.heartbeatFailure = rebalanceError();
    await clock.advance(5000);
    // Still the first copy: kafkajs is told only when the handler has ended.
    expect(consumer.crashes).toEqual([]);
    const ticks = consumer.heartbeats;
    finish();
    await settle();
    expect(consumer.crashes).toEqual([expect.objectContaining({ type: 'REBALANCE_IN_PROGRESS' })]);
    expect(ticks).toBe(1);
    expect(most).toBe(1);
    expect(consumer.committed()).toBe(committed);
  });
});

describe('stopping', () => {
  it('takes no further message, waits for the running one, and cancels retries', async () => {
    await start({ consumerRetry: { delaysMs: [60_000] } }, 2);
    let finish!: () => void;
    const seen: unknown[] = [];
    await broker.subscribe(
      'orders',
      async (message) => {
        seen.push(message);
        if (message === 0) throw new Error('boom');
        await new Promise<void>((resolve) => (finish = resolve));
      },
      queue,
    );
    cluster.append('orders', { value: '0' }, 1);
    await settle();
    cluster.append('orders', { value: '1' });
    cluster.append('orders', { value: '2' });
    await settle();
    let left: number | undefined;
    const drained = broker.drainHandlers('shared', 5000).then((count) => (left = count));
    await clock.advance(1000);
    expect(left).toBeUndefined();
    finish();
    await drained;
    await clock.advance(100_000);
    expect(left).toBe(0);
    expect(seen).toEqual([0, 1]);
    expect(cluster.consumers[0]!.committed()).toBe(1);
    expect(clock.timerCount()).toBe(0);
  });

  it('starts no handler once the drain began while the first position was committed', async () => {
    await start();
    const handler = vi.fn();
    await broker.subscribe('orders', handler, queue);
    const gate = Promise.withResolvers<void>();
    cluster.consumers[0]!.commitGate = gate.promise;
    cluster.append('orders', { value: '1' });
    await settle();
    await expect(clock.finish(broker.drainHandlers('shared', 5000))).resolves.toBe(0);
    gate.resolve();
    await settle();
    expect(handler).not.toHaveBeenCalled();
    expect(cluster.consumers[0]!.committed()).toBe(0);
  });

  it('handles a refused disconnect while it still waits for the handler', async () => {
    await start();
    let finish!: () => void;
    const subscription = await broker.subscribe(
      'orders',
      () => new Promise<void>((resolve) => (finish = resolve)),
      queue,
    );
    cluster.append('orders', { value: '1' });
    await settle();
    cluster.consumers[0]!.disconnect = () => Promise.reject(new Error('socket closed'));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const ended = subscription.unsubscribe();
      await settle();
      await new Promise((resolve) => setImmediate(resolve));
      finish();
      await clock.finish(ended);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('leaves a half-handled page without an error for kafkajs to log', async () => {
    await start();
    let finish!: () => void;
    await broker.subscribe(
      'orders',
      () => new Promise<void>((resolve) => (finish = resolve)),
      queue,
    );
    // One page of three; the broker is gone once the first one has ended.
    const consumer = cluster.consumers[0]!;
    consumer.assignment = [];
    for (const value of ['0', '1', '2']) cluster.append('orders', { value });
    consumer.assignment = null;
    consumer.wake();
    await settle();
    const stop = broker.disconnect();
    finish();
    await clock.finish(stop);
    expect(consumer.crashes).toEqual([]);
    expect(consumer.committed()).toBe(1);
  });

  it('does not wait for ever for a handler that never returns', async () => {
    await start();
    await broker.subscribe('orders', () => new Promise(() => {}), queue);
    cluster.append('orders', { value: '1' });
    await settle();
    let stopped = false;
    const stop = broker.disconnect().then(() => (stopped = true));
    await clock.advance(4000);
    expect(stopped).toBe(false);
    await clock.advance(2000);
    await stop;
    expect(lines('warn')).toEqual([expect.stringContaining('still running')]);
    expect(cluster.consumers[0]!.disconnected).toBe(1);
    // No heartbeat keeps the partition from another member any longer.
    await clock.advance(10_000);
    expect(clock.timerCount()).toBe(0);
  });

  it('does not wait a second time for a handler the drain gave up on', async () => {
    await start();
    await broker.subscribe('orders', () => new Promise(() => {}), queue);
    cluster.append('orders', { value: '1' });
    await settle();
    const drained = broker.drainHandlers('shared', 100);
    await clock.advance(100);
    expect(await drained).toBe(1);
    await clock.advance(10_000);
    expect(clock.timerCount()).toBe(0);
    let stopped = false;
    void broker.disconnect().then(() => (stopped = true));
    await clock.advance(10);
    expect(stopped).toBe(true);
  });

  it('keeps private subscriptions and responders until the second step', async () => {
    await start();
    const seen: unknown[] = [];
    await broker.subscribe('orders', (message) => void seen.push(message), { fanOut: true });
    await broker.drainHandlers('shared', 100);
    cluster.append('orders', { value: '1' });
    await settle();
    expect(seen).toEqual([1]);
    await broker.drainHandlers('rest', 100);
    cluster.append('orders', { value: '2' });
    await settle();
    expect(seen).toEqual([1]);
  });
});

it('logs once when Kafka becomes unreachable and once when it is back', async () => {
  await start();
  cluster.down = new Error('connect ECONNREFUSED');
  expect(await broker.reachability()).toBe(false);
  await clock.advance(6000);
  expect(await broker.reachability()).toBe(false);
  cluster.down = null;
  await clock.advance(6000);
  expect(await broker.reachability()).toBe(true);
  await clock.advance(6000);
  expect(await broker.reachability()).toBe(true);
  expect(lines('warn')).toEqual([expect.stringContaining('connection lost')]);
  expect(lines('info')).toEqual([expect.stringContaining('connection restored')]);
});
