/** Lost groups, trimming, reply streams and stopping on a real Redis (`REDIS_URL`). */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { RedisStreamsBroker } from '../../src/index.ts';
import type { RedisStreamsOptions } from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { untilReal } from '../fixtures/real-fan-out.ts';

const url = process.env['REDIS_URL'];
const DAY = 86_400_000;

describe('Redis Streams on a real server', { skip: url === undefined }, () => {
  let admin: Redis;
  let topic: string;
  const open: RedisStreamsBroker[] = [];
  const log: string[] = [];
  const line = (text: string): void => void log.push(text);

  beforeAll(() => {
    admin = new Redis(url!);
  });
  afterAll(async () => {
    await admin.quit();
  });
  beforeEach(() => {
    topic = `group-${randomUUID()}`;
    log.length = 0;
  });
  afterEach(async () => {
    await Promise.all(open.splice(0).map((broker) => broker.disconnect()));
    const keys = await admin.keys(`${topic}*`);
    if (keys.length > 0) await admin.del(...keys);
  });

  async function connect(options: RedisStreamsOptions = {}): Promise<RedisStreamsBroker> {
    const broker = new RedisStreamsBroker(
      { ...createFakeRuntime(), hrtime: () => performance.now(), uuid: () => randomUUID() },
      new JsonSerializer(),
      {
        url: url!,
        reclaimIntervalMs: 100,
        consumerRetry: { maxAttempts: 3, delaysMs: [200] },
        logger: { error: line, warn: line, info: line },
        ...options,
      },
    );
    await broker.connect();
    open.push(broker);
    return broker;
  }

  it('creates a destroyed group and a deleted stream again, and loses nothing', async () => {
    const broker = await connect();
    const seen: unknown[] = [];
    let fails = true;
    await broker.subscribe(
      topic,
      (message) => {
        seen.push(message);
        if (message === 1 && fails) throw new Error('not yet');
      },
      { queue: 'g' },
    );
    await broker.publish(topic, 0);
    await broker.publish(topic, 1);
    await untilReal(() => seen.includes(1));
    fails = false;
    await admin.xgroup('DESTROY', topic, 'g');
    await broker.publish(topic, 2);
    await untilReal(() => seen.includes(2) && seen.filter((n) => n === 1).length > 1);
    expect(seen.filter((n) => n === 0)).toHaveLength(1);
    await admin.del(topic);
    await untilReal(() => log.filter((text) => text.includes('exists again')).length === 2);
    await broker.publish(topic, 3);
    await untilReal(() => seen.includes(3));
  });

  it('removes only what every group has handled and is older than an hour', async () => {
    const now = Date.now();
    await admin.xgroup('CREATE', topic, 'slow', '0', 'MKSTREAM');
    const pipeline = admin.pipeline();
    for (let n = 0; n < 1000; n++) pipeline.xadd(topic, `${now - 2 * DAY + n}-0`, 'payload', '1');
    for (let n = 0; n < 300; n++) pipeline.xadd(topic, `${now - 5000 + n}-0`, 'payload', '1');
    await pipeline.exec();
    await admin.xreadgroup('GROUP', 'slow', 'c', 'COUNT', 500, 'STREAMS', topic, '>');
    const ids = (await admin.xrange(topic, '-', '+')).map(([id]) => id);
    await admin.xack(topic, 'slow', ...ids.slice(0, 300));

    const first = await connect();
    await first.subscribe(topic, () => {}, { queue: 'done' });
    await untilReal(() => log.some((text) => text.includes('"slow"')));
    // The oldest entry `slow` has not handled is still there.
    expect(await admin.xrange(topic, ids[300]!, ids[300]!)).toHaveLength(1);
    const kept = await admin.xlen(topic);
    expect(kept).toBeGreaterThanOrEqual(1000);
    expect(kept).toBeLessThan(1300);

    await admin.xack(topic, 'slow', ...ids);
    await admin.xgroup('SETID', topic, 'slow', '$');
    const second = await connect();
    await second.subscribe(topic, () => {}, { queue: 'done' });
    await untilReal(async () => (await admin.xlen(topic)) < 600);
    // Recent entries stay, handled or not.
    expect(await admin.xrange(topic, ids[1000]!, '+')).toHaveLength(300);
  });

  it('keeps what a group that was moved back has to read again', async () => {
    const old = Date.now() - 2 * DAY;
    const pipeline = admin.pipeline();
    for (let n = 0; n < 1000; n++) pipeline.xadd(topic, `${old + n}-0`, 'payload', '1');
    await pipeline.exec();
    await admin.xgroup('CREATE', topic, 'back', `${old + 899}-0`);
    await admin.xreadgroup('GROUP', 'back', 'c', 'COUNT', 1, 'STREAMS', topic, '>');
    await admin.xgroup('SETID', topic, 'back', `${old + 299}-0`);
    const broker = await connect();
    await broker.subscribe(topic, () => {}, { queue: 'done' });
    await untilReal(async () => (await admin.xlen(topic)) < 1000);
    expect(await admin.xrange(topic, `${old + 300}-0`, '+')).toHaveLength(700);
  });

  it('gives back only what no other process has taken over', async () => {
    // Three messages a process read long ago and never settled, so that one pass takes over all three.
    await admin.xgroup('CREATE', topic, 'g', '0', 'MKSTREAM');
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push((await admin.xadd(topic, '*', 'payload', `${n}`))!);
    await admin.xreadgroup('GROUP', 'g', 'gone', 'COUNT', 3, 'STREAMS', topic, '>');
    await admin.xclaim(topic, 'g', 'gone', 0, ...ids, 'IDLE', 60_000, 'JUSTID');
    const pending = async () =>
      (await admin.xpending(topic, 'g', '-', '+', 10)) as [string, string, number, number][];

    const broker = await connect({ consumerRetry: { maxAttempts: 9, delaysMs: [200] } });
    const gate = Promise.withResolvers<void>();
    let waiting = 0;
    await broker.subscribeBatch(
      topic,
      () => {
        waiting++;
        return gate.promise;
      },
      { queue: 'g', maxSize: 1 },
    );
    await untilReal(() => waiting === 1);
    // The handler has the first message; the other two wait behind it, their delivery counted.
    const taken = await pending();
    expect(taken.map(([id, owner, , n]) => [id, owner === 'gone', n])).toEqual(
      ids.map((id) => [id, false, 2]),
    );
    await admin.xclaim(topic, 'g', 'other', 0, ids[1]!, 'JUSTID');
    const stopped = broker.drainHandlers('shared', 20_000);
    gate.resolve();
    await expect(stopped).resolves.toBe(0);
    // Given back means that its delivery no longer counts.
    await untilReal(async () => (await pending()).some(([id, , , n]) => id === ids[2] && n === 1));
    expect((await pending()).map(([id, owner, , n]) => [id, owner === 'other', n])).toEqual([
      [ids[1], true, 2],
      [ids[2], false, 1],
    ]);
    expect(waiting).toBe(1);
  });

  it('keeps a stream near maxStreamLength', async () => {
    const broker = await connect({ maxStreamLength: 100 });
    await Promise.all(Array.from({ length: 1000 }, (_, n) => broker.publish(topic, n)));
    expect(await admin.xlen(topic)).toBeLessThan(400);
  });

  it('leaves no reply stream behind, not even for a late reply', async () => {
    const responder = await connect();
    const caller = await connect();
    const gate = Promise.withResolvers<void>();
    let asked = 0;
    await responder.respond<number, number>(topic, async (n) => {
      asked++;
      if (n === 0) await gate.promise;
      return n * 2;
    });
    const before = new Set(await admin.keys('rr.inbox.*'));
    await expect(caller.request(topic, 21)).resolves.toBe(42);
    const [inbox] = (await admin.keys('rr.inbox.*')).filter((key) => !before.has(key));
    expect(await admin.ttl(inbox!)).toBeGreaterThan(3500);
    const late = caller.request(topic, 0);
    late.catch(() => {});
    await untilReal(() => asked === 2);
    open.splice(open.indexOf(caller), 1);
    await caller.disconnect();
    gate.resolve();
    await responder.disconnect();
    expect(await admin.exists(inbox!)).toBe(0);
  });

  it('hands unstarted work to another process at once when it stops', async () => {
    const stopping = await connect({ consumerRetry: { delaysMs: [60_000] } });
    const seen: string[] = [];
    const gate = Promise.withResolvers<void>();
    await stopping.subscribe(
      topic,
      async (n) => {
        seen.push(`first ${n}`);
        await gate.promise;
      },
      { queue: 'g' },
    );
    for (const n of [1, 2, 3]) await stopping.publish(topic, n);
    await untilReal(() => seen.includes('first 1'));
    const drained = stopping.drainHandlers('shared', 20_000);
    gate.resolve();
    await expect(drained).resolves.toBe(0);
    const next = await connect({ consumerRetry: { delaysMs: [60_000] } });
    await next.subscribe(topic, (n) => void seen.push(`second ${n}`), { queue: 'g' });
    // The messages the first process never started, not just any three.
    await untilReal(() => seen.includes('second 2') && seen.includes('second 3'));
    expect(seen).toEqual(['first 1', 'second 2', 'second 3']);
    await untilReal(async () => (await admin.xpending(topic, 'g'))[0] === 0);
  });
});
