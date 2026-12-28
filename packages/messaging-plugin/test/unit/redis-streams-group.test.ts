/** What a Redis Streams subscription does when its group is lost, when it stops, and how it keeps its stream small. */
import { describe, expect, it, vi } from 'vitest';
import type { MessageMetadata } from '@setu-ts/common';
import { RedisStreamsBroker } from '../../src/index.ts';
import type { RedisStreamsOptions } from '../../src/index.ts';
import { deadStreamName, idBefore } from '../../src/brokers/redis-streams-group.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeRedisStreamsClient, ownedByReceiver } from '../fixtures/fake-ioredis-client.ts';
import type { FakeRedisOptions } from '../fixtures/fake-ioredis-client.ts';

const MINUTE = 60_000;

async function setup(options: Partial<RedisStreamsOptions> = {}, server: FakeRedisOptions = {}) {
  const clock = clockRuntime();
  const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime, ...server });
  const log: string[] = [];
  const line =
    (level: string) =>
    (text: string): void =>
      void log.push(`${level} ${text}`);
  const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
    client,
    pollIntervalMs: 5,
    reclaimIntervalMs: 10,
    consumerRetry: { maxAttempts: 3, delaysMs: [20, 40] },
    logger: { error: line('error'), warn: line('warn'), info: line('info') },
    ...options,
  });
  await broker.connect();
  const add = (id: string, value: unknown): Promise<string> =>
    client.xadd('t', id, 'payload', JSON.stringify(value));
  const pending = async (): Promise<unknown[]> =>
    (await client.xpending('t', 'g', '-', '+', '10')).map(([id, , idle, count]) => [
      id,
      idle,
      count,
    ]);
  const sent = (method: string, first?: string): unknown[][] =>
    client.calls
      .filter((call) => call.method === method && (first === undefined || call.args[0] === first))
      .map((call) => call.args);
  return { clock, client, broker, log, add, pending, sent };
}

describe('a new consumer group', () => {
  it('starts at new messages, and says how many it leaves out', async () => {
    const { clock, broker, log, add } = await setup();
    await add('1-0', 'old');
    await add('2-0', 'old');
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message), { queue: 'g' });
    await add('3-0', 'new');
    await clock.advance(5);
    expect(seen).toEqual(['new']);
    expect(log).toEqual([
      'info Redis consumer group "g" of "t" is new and starts at new messages; ' +
        'it does not get the 2 already in the stream',
    ]);
    // The same group, opened again, is not new.
    await broker.subscribe('t', () => {}, { queue: 'g' });
    expect(log).toHaveLength(1);
    await broker.disconnect();
  });
});

describe('a consumer group that disappears', () => {
  it('is created again where this process had read up to', async () => {
    const { clock, client, broker, log, add } = await setup();
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message), { queue: 'g' });
    await add('1-1', 'a');
    await clock.advance(5);
    await client.xgroup('DELETE', 't', 'g');
    await add('2-1', 'b');
    await clock.advance(15);
    expect(seen).toEqual(['a', 'b']);
    expect(log).toEqual([
      'warn Redis consumer group "g" of "t" no longer exists; creating it again',
      'info Redis consumer group "g" of "t" exists again and reads from 1-1',
    ]);
    await expect(broker.reachability()).resolves.not.toBe(false);
    await broker.disconnect();
  });

  it('goes back to the oldest message that is not settled', async () => {
    const { clock, client, broker, add } = await setup();
    const seen: unknown[] = [];
    await broker.subscribe(
      't',
      (message) => {
        seen.push(message);
        if (message === 'fails' && seen.length < 4) throw new Error('not yet');
      },
      { queue: 'g' },
    );
    for (const [id, value] of [
      ['1-1', 'a'],
      ['2-1', 'fails'],
      ['3-1', 'c'],
    ]) {
      await add(id!, value);
    }
    await clock.advance(5);
    await client.xgroup('DELETE', 't', 'g');
    await clock.advance(10);
    // `c` is delivered twice; losing `fails` is the alternative.
    expect(seen).toEqual(['a', 'fails', 'c', 'fails', 'c']);
    await broker.disconnect();
  });

  it.each([
    [true, ['a', 'fails', 'fails'], '2-0'],
    [false, ['a', 'fails'], undefined],
  ])(
    'created first by another process, is moved back for a message it holds: %s',
    async (holds, expected, position) => {
      const { clock, client, broker, log, add } = await setup();
      const seen: unknown[] = [];
      await broker.subscribe(
        't',
        (message) => {
          seen.push(message);
          if (holds && message === 'fails' && seen.length < 3) throw new Error('not yet');
        },
        { queue: 'g' },
      );
      await add('1-1', 'a');
      await add('2-1', 'fails');
      await clock.advance(5);
      await client.xgroup('DELETE', 't', 'g');
      const create = client.xgroup.bind(client);
      vi.spyOn(client, 'xgroup').mockImplementationOnce(async (...args) => {
        await create('CREATE', 't', 'g', '2-1');
        return await create(...args);
      });
      await clock.advance(200);
      expect(seen).toEqual(expected);
      expect(log.at(-1)).toBe(
        position === undefined
          ? 'info Redis consumer group "g" of "t" exists again; another process created it'
          : `info Redis consumer group "g" of "t" exists again and reads from ${position}`,
      );
      await broker.disconnect();
    },
  );

  it('does not go back to a message another process has taken over', async () => {
    const { clock, client, broker, add } = await setup({
      consumerRetry: { maxAttempts: 3, delaysMs: [10 * MINUTE] },
    });
    const seen: unknown[] = [];
    await broker.subscribe(
      't',
      (message) => {
        seen.push(message);
        if (message === 'fails') throw new Error('no');
      },
      { queue: 'g' },
    );
    await add('1-1', 'fails');
    await add('2-1', 'b');
    await clock.advance(5);
    await client.xclaim('t', 'g', 'other', '0', '1-1');
    await clock.advance(2 * MINUTE);
    await client.xgroup('DELETE', 't', 'g');
    await add('3-1', 'c');
    await clock.advance(20);
    expect(seen).toEqual(['fails', 'b', 'c']);
    await broker.disconnect();
  });

  it('takes its whole stream with it: the new stream is read from its start', async () => {
    const { clock, client, broker, add } = await setup();
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message), { queue: 'g' });
    client.drop('t');
    await add('1-1', 'a');
    await clock.advance(15);
    expect(seen).toEqual(['a']);
    await broker.disconnect();
  });

  it.each(['g', 'last-delivered-id'])(
    'group %s: that existed before is read from where it had got to',
    async (name) => {
      const { clock, client, broker, add } = await setup();
      await client.xgroup('CREATE', 't', name, '$', 'MKSTREAM');
      await add('1-1', 'read');
      await client.xreadgroup('GROUP', name, 'c', 'STREAMS', 't', '>');
      await add('2-1', 'waiting');
      const seen: unknown[] = [];
      await broker.subscribe('t', (message) => void seen.push(message), { queue: name });
      await client.xgroup('DELETE', 't', name);
      await clock.advance(20);
      expect(seen).toEqual(['waiting']);
      await broker.disconnect();
    },
  );

  it.each([
    ['refuses to say', () => Promise.reject(new Error('NOPERM'))],
    ['does not list the group', () => Promise.resolve([['name', 'h'], 'g'])],
    ['leaves the position out', () => Promise.resolve([['name', 'g']])],
  ])('starts at new messages when Redis %s where it was', async (_label, answer) => {
    const { clock, client, broker, add } = await setup();
    await client.xgroup('CREATE', 't', 'g', '$', 'MKSTREAM');
    await add('1-1', 'old');
    const info = client.xinfo.bind(client);
    vi.spyOn(client, 'xinfo').mockImplementation((...args) =>
      args[0] === 'GROUPS' ? (answer() as never) : info(...args),
    );
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message), { queue: 'g' });
    await client.xgroup('DELETE', 't', 'g');
    await add('2-1', 'new');
    await clock.advance(20);
    expect(seen).toEqual(['new']);
    await broker.disconnect();
  });

  it('shows in reachability until it exists again, and is reported once', async () => {
    const { clock, client, broker, log } = await setup();
    Object.assign(client, { ping: () => Promise.resolve('PONG') });
    await broker.subscribe('t', () => {}, { queue: 'g' });
    await expect(broker.reachability()).resolves.toBe(true);
    client.drop('t');
    const create = vi.spyOn(client, 'xgroup').mockRejectedValue(new Error('READONLY replica'));
    await clock.advance(50);
    expect(create.mock.calls.length).toBeGreaterThan(2);
    await expect(broker.reachability()).resolves.toBe(false);
    expect(log.slice(1)).toEqual([
      expect.stringMatching(/^error .*"g" of "t" could not be created again: .*READONLY/),
    ]);
    create.mockRestore();
    await clock.advance(20);
    await expect(broker.reachability()).resolves.toBe(true);
    expect(log.at(-1)).toMatch(/^info .*exists again/);
    await broker.disconnect();
  });

  it('is moved back at the next read when the first try failed', async () => {
    const { clock, client, broker, log, add } = await setup({ reclaimIntervalMs: MINUTE });
    Object.assign(client, { ping: () => Promise.resolve('PONG') });
    const seen: unknown[] = [];
    await broker.subscribe(
      't',
      (message) => {
        seen.push(message);
        if (seen.length === 1) throw new Error('not yet');
      },
      { queue: 'g' },
    );
    await add('1-1', 'fails');
    await clock.advance(5);
    await client.xgroup('DELETE', 't', 'g');
    const create = client.xgroup.bind(client);
    vi.spyOn(client, 'xgroup').mockImplementationOnce(async (...args) => {
      await create('CREATE', 't', 'g', '$');
      return await create(...args);
    });
    const call = client.call.bind(client);
    let refusals = 1;
    vi.spyOn(client, 'call').mockImplementation((...args) =>
      String(args[1]).includes('SETID') && refusals-- > 0
        ? Promise.reject(new Error('connection lost'))
        : call(...args),
    );
    await clock.advance(30);
    expect(seen).toEqual(['fails', 'fails']);
    expect(log.at(-1)).toMatch(/^info .*exists again and reads from/);
    await expect(broker.reachability()).resolves.toBe(true);
    await broker.disconnect();
  });

  it('delivers a claimed message once that still waits for its batch', async () => {
    const { clock, client, broker, add } = await setup();
    const gate = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    let waits = false;
    await broker.subscribeBatch(
      't',
      (messages) => {
        if (!waits) throw new Error('not yet');
        seen.push(...messages.map(({ message }) => message));
        return gate.promise;
      },
      { queue: 'g', maxSize: 1 },
    );
    for (const id of ['1-1', '2-1', '3-1']) await add(id, id);
    await clock.advance(5);
    waits = true;
    // All three are claimed, and the first is being handled.
    await clock.advance(30);
    expect(seen).toEqual(['1-1']);
    await client.xgroup('DELETE', 't', 'g');
    await clock.advance(10);
    gate.resolve();
    await clock.advance(10);
    expect(seen).toEqual(['1-1', '2-1', '3-1']);
    await clock.finish(broker.disconnect());
  });

  it('delivers a claimed message once while the rest of its page is still claimed', async () => {
    const { clock, client, broker, add } = await setup();
    const gate = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    let fails = true;
    await broker.subscribeBatch(
      't',
      (messages) => {
        if (fails) throw new Error('not yet');
        seen.push(...messages.map(({ message }) => message));
      },
      { queue: 'g', maxSize: 2 },
    );
    for (const id of ['1-1', '2-1']) await add(id, id);
    await clock.advance(5);
    fails = false;
    const claim = client.xclaim.bind(client);
    const claimed: string[] = [];
    vi.spyOn(client, 'xclaim').mockImplementation(async (...args) => {
      claimed.push(args[4]!);
      if (args[4] === '2-1') await gate.promise;
      return await claim(...args);
    });
    await clock.advance(30);
    // The first is claimed, and the server has not answered for the second.
    expect(claimed).toEqual(['1-1', '2-1']);
    expect(seen).toEqual([]);
    await client.xgroup('DELETE', 't', 'g');
    await clock.advance(10);
    gate.resolve();
    await clock.advance(20);
    expect(seen.filter((message) => message === '1-1')).toHaveLength(1);
    expect(seen.filter((message) => message === '2-1')).toHaveLength(1);
    await clock.finish(broker.disconnect());
  });

  it('is not created again by a subscription that ends', async () => {
    const { client, broker, log } = await setup();
    const subscription = await broker.subscribe('t', () => {}, { queue: 'g' });
    client.drop('t');
    await subscription.unsubscribe();
    expect(client.calls.filter((call) => call.args[0] === 'CREATE')).toHaveLength(1);
    expect(log).toEqual([]);
    await broker.disconnect();
  });

  it.each([
    ['5-3', '5-2'],
    ['5-0', '4-18446744073709551615'],
    ['0-0', '0-0'],
    ['9007199254740993-18446744073709551615', '9007199254740993-18446744073709551614'],
    ['not an id', 'not an id'],
  ])('the id before %s is %s', (id, before) => {
    expect(idBefore(id)).toBe(before);
  });
});

describe('a message that waits for its retry', () => {
  it('is left alone when another process failed it while this one was busy', async () => {
    const { clock, client, broker, add } = await setup({
      consumerRetry: { maxAttempts: 5, delaysMs: [20, 200] },
    });
    const gate = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    await broker.subscribe(
      't',
      (message) => {
        seen.push(message);
        if (seen.length <= 2) throw new Error('not yet');
        return message === 'a' ? gate.promise : undefined;
      },
      { queue: 'g' },
    );
    await add('1-1', 'a');
    await add('2-1', 'b');
    await clock.advance(30);
    // Both were listed, and the handler of the first is still running.
    expect(seen).toEqual(['a', 'b', 'a']);
    await client.xclaim('t', 'g', 'other', '0', '2-1');
    await clock.advance(50);
    gate.resolve();
    await clock.advance(50);
    expect(seen).toEqual(['a', 'b', 'a']);
    await clock.advance(120);
    expect(seen).toEqual(['a', 'b', 'a', 'b']);
    await clock.finish(broker.disconnect());
  });
});

describe('the dead-letter stream', () => {
  it.each([
    ['t', 'g', 't.dead.g'],
    ['t', 'orders.eu', 't.dead.orders.eu'],
    ['t', 'x.dead', 't.dead.x.dead'],
    ['t', 'deadline.x', 't.dead.deadline.x'],
    ['t', '64ead.x', 't.dead.64ead.x'],
    ['t', 'x.dead.g', 't.dead.x._64ead.g'],
    ['t', 'dead.g', 't.dead._64ead.g'],
    ['t', 'dead.dead.g', 't.dead._64ead._64ead.g'],
    ['t', 'x._64ead.g', 't.dead.x.__64ead.g'],
    ['t', 'x.__64ead.g', 't.dead.x.___64ead.g'],
  ])('of topic %s and group %s is %s', (topic, group, name) => {
    expect(deadStreamName(topic, group)).toBe(name);
  });

  it('is another one for every topic and group', () => {
    const parts = ['x', 'dead', '_64ead', '__64ead', '64ead'];
    const groups = parts.flatMap((a) => [
      a,
      ...parts.flatMap((b) => [`${a}.${b}`, ...parts.map((c) => `${a}.${b}.${c}`)]),
    ]);
    // A topic that itself ends in `.dead.<group>` is the one a reader names.
    const topics = ['t', 't.dead.x', 't.dead.x.dead.x'];
    const names = topics.flatMap((topic) => groups.map((group) => deadStreamName(topic, group)));
    expect(new Set(names).size).toBe(names.length);
  });

  it('gets the message of a group with such a name', async () => {
    const { clock, client, broker, add } = await setup({ consumerRetry: { maxAttempts: 1 } });
    await broker.subscribe('t', () => Promise.reject(new Error('no')), { queue: 'x.dead.g' });
    await add('1-1', 'fails');
    await clock.advance(50);
    expect(client.entries('t.dead.x._64ead.g')).toHaveLength(1);
    expect(client.entries('t.dead.x.dead.g')).toEqual([]);
    await clock.finish(broker.disconnect());
  });
});

describe('stopping', () => {
  it.each(['one message at a time', 'in batches'])(
    'gives a message back that arrives after the stop, without using an attempt: %s',
    async (label) => {
      const { clock, client, broker, add, pending } = await setup();
      const handler = vi.fn();
      if (label === 'in batches') await broker.subscribeBatch('t', handler, { queue: 'g' });
      else await broker.subscribe('t', handler, { queue: 'g' });
      const answered = Promise.withResolvers<void>();
      const read = client.xreadgroup.bind(client);
      vi.spyOn(client, 'xreadgroup').mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        await answered.promise;
        return result;
      });
      await add('1-1', 'late');
      await clock.advance(5);
      const drained = broker.drainHandlers('shared', 5_000);
      answered.resolve();
      expect(await clock.finish(drained)).toBe(0);
      await clock.advance(1);
      expect(handler).not.toHaveBeenCalled();
      // Due at once, and counted as if it had never been delivered.
      expect(await pending()).toEqual([['1-1', 21, 0]]);
      await clock.finish(broker.disconnect());
    },
  );

  it.each([true, false])(
    'leaves a message another process has taken over to it (client has call: %s)',
    async (hasCall) => {
      const { clock, client, broker, add } = await setup();
      if (!hasCall) Object.assign(client, { call: undefined });
      const gate = Promise.withResolvers<void>();
      let waits = false;
      await broker.subscribeBatch(
        't',
        () => (waits ? gate.promise : Promise.reject(new Error('not yet'))),
        { queue: 'g', maxSize: 1 },
      );
      for (const id of ['1-1', '2-1', '3-1']) await add(id, id);
      await clock.advance(5);
      waits = true;
      // Claimed together, and handled one after the other.
      await clock.advance(30);
      await client.xclaim('t', 'g', 'other', '0', '2-1');
      const stopped = broker.disconnect();
      gate.resolve();
      await clock.finish(stopped);
      const left = await client.xpending('t', 'g', '-', '+', '10');
      expect(left.map(([id, owner]) => [id, owner === 'other'])).toEqual([
        ['2-1', true],
        ['3-1', false],
      ]);
      // Without `call()` the delivery stays counted.
      expect(left.map(([, , , count]) => count)).toEqual([3, hasCall ? 1 : 2]);
    },
  );

  it('settles a handler that ends within the wait, and none that ends after the close', async () => {
    const { clock, broker, add, pending, log } = await setup();
    const gate = Promise.withResolvers<void>();
    await broker.subscribe('t', () => gate.promise, { queue: 'g' });
    await add('1-1', 1);
    await clock.advance(5);
    const stopped = broker.disconnect();
    await clock.advance(5_001);
    await clock.finish(stopped);
    gate.resolve();
    await clock.advance(1);
    expect(await pending()).toHaveLength(1);
    expect(log).toEqual([
      'error Redis subscription shutdown drain timed out; pending work retained',
    ]);
  });
});

describe('a message that cannot be read', () => {
  it('is dead-lettered, and named without its content', async () => {
    const { clock, client, broker, log, pending } = await setup();
    const handler = vi.fn();
    await broker.subscribe('t', handler, { queue: 'g' });
    await client.xadd('t', '1-1', 'payload', '{secret');
    await clock.advance(5);
    expect(handler).not.toHaveBeenCalled();
    expect(await pending()).toEqual([]);
    expect(client.entries('t.dead.g')).toHaveLength(1);
    expect(log).toEqual(['warn Redis message 1-1 of "t" could not be read; dead-lettered']);
    await broker.disconnect();
  });
});

describe('removing handled messages', () => {
  const trims = (client: FakeRedisStreamsClient): unknown[][] =>
    client.calls
      .filter((call) => call.method === 'call' && String(call.args[1]).includes('XTRIM'))
      .map((call) => call.args.slice(2));

  it('runs once a minute per stream, however many groups read it', async () => {
    const { clock, client, broker } = await setup();
    await broker.subscribe('t', () => {}, { queue: 'g' });
    await broker.subscribe('t', () => {}, { queue: 'h' });
    await broker.subscribe('u', () => {}, { queue: 'k' });
    await clock.advance(20);
    expect(trims(client)).toEqual([
      ['1', 't', '3600000', '86400000'],
      ['1', 'u', '3600000', '86400000'],
    ]);
    await clock.advance(MINUTE + 50);
    expect(trims(client)).toHaveLength(4);
    await clock.finish(broker.disconnect());
  });

  it('names a group that holds a stream back, once', async () => {
    const { clock, broker, log } = await setup({}, { trimAnswer: () => 'abandoned' });
    await broker.subscribe('t', () => {}, { queue: 'g' });
    await clock.advance(3 * MINUTE);
    expect(log).toEqual([
      expect.stringMatching(/^warn Redis consumer group "abandoned" of "t" .* more than a day/),
    ]);
    await clock.finish(broker.disconnect());
  });

  it('reports a failure once, and again only after it worked in between', async () => {
    let fails = true;
    const { clock, broker, log } = await setup(
      {},
      {
        trimAnswer: () => {
          if (fails) throw new Error('NOPERM');
          return '';
        },
      },
    );
    await broker.subscribe('t', () => {}, { queue: 'g' });
    await clock.advance(3 * MINUTE);
    expect(log).toEqual([
      expect.stringMatching(/^warn Redis could not remove handled messages from .t.: .*NOPERM/),
    ]);
    fails = false;
    await clock.advance(MINUTE + 50);
    fails = true;
    await clock.advance(MINUTE + 50);
    expect(log).toHaveLength(2);
    await clock.finish(broker.disconnect());
  });

  it('can be switched off', async () => {
    const { clock, client, broker } = await setup({ trimHandled: false });
    await broker.subscribe('t', () => {}, { queue: 'g' });
    await clock.advance(MINUTE);
    expect(trims(client)).toEqual([]);
    await clock.finish(broker.disconnect());
  });

  it('needs a client with call(), and says so once', async () => {
    const client = new FakeRedisStreamsClient();
    Object.assign(client, { call: undefined });
    const { clock, broker, log } = await setup({ client });
    await broker.subscribe('t', () => {}, { queue: 'g' });
    await broker.subscribe('t', () => {}, { queue: 'h' });
    await clock.advance(20);
    expect(log.filter((text) => text.includes('no call()'))).toHaveLength(1);
    await broker.disconnect();
  });
});

describe('maxStreamLength', () => {
  it('bounds a stream when a message is added to it', async () => {
    const { client, broker, sent } = await setup({ maxStreamLength: 2 });
    for (const n of [1, 2, 3]) await broker.publish('t', n);
    expect(sent('xadd')[0]!.slice(0, 5)).toEqual(['t', 'MAXLEN', '~', '2', '*']);
    expect(client.entries('t')).toHaveLength(2);
    await broker.disconnect();
  });

  it.each([0, -1, 1.5, Number.NaN, '5'])('refuses %j', async (maxStreamLength) => {
    await expect(setup({ maxStreamLength: maxStreamLength as number })).rejects.toThrow(RangeError);
  });

  it('is not the only checked option', async () => {
    await expect(setup({ trimHandled: 'yes' as unknown as boolean })).rejects.toThrow(
      new TypeError('RedisStreamsBroker trimHandled must be a boolean'),
    );
  });
});

describe('the stream of a reply inbox', () => {
  it('expires unless its owner is open, and goes with it', async () => {
    const { clock, client, broker, sent } = await setup();
    await broker.respond<number, number>('rpc', (n) => n * 2);
    await expect(clock.finish(broker.request('rpc', 21))).resolves.toBe(42);
    const [, inbox] = sent('call', 'EXPIRE')[0]!;
    const before = sent('call', 'EXPIRE');
    for (const call of before) expect(call).toEqual(['EXPIRE', inbox, '3600']);
    await clock.advance(MINUTE + 50);
    expect(sent('call', 'EXPIRE').length).toBeGreaterThan(before.length);
    expect(client.entries(inbox as string)).toHaveLength(1);
    await clock.finish(broker.disconnect());
    expect(sent('call', 'DEL')).toEqual([['DEL', inbox]]);
  });

  it('works again when only its expiry could not be set', async () => {
    const { clock, client, broker, sent, log } = await setup();
    Object.assign(client, { ping: () => Promise.resolve('PONG') });
    await broker.respond<number, number>('rpc', (n) => n * 2);
    await expect(clock.finish(broker.request('rpc', 21))).resolves.toBe(42);
    client.drop(sent('call', 'EXPIRE')[0]![1] as string);
    const call = client.call.bind(client);
    vi.spyOn(client, 'call').mockImplementation((...args) =>
      args[0] === 'EXPIRE' ? Promise.reject(new Error('refused')) : call(...args),
    );
    await clock.advance(20);
    expect(log.slice(-2)).toEqual([
      expect.stringMatching(/^info .*exists again/),
      expect.stringMatching(/^warn .*exists again without an expiry: .*refused/),
    ]);
    await expect(broker.reachability()).resolves.toBe(true);
    await expect(clock.finish(broker.request('rpc', 4))).resolves.toBe(8);
    await clock.finish(broker.disconnect());
  });

  it('is not created again by a reply that comes too late', async () => {
    const { clock, client, broker, sent } = await setup();
    const gate = Promise.withResolvers<void>();
    await broker.respond('rpc', () => gate.promise.then(() => 1));
    const reply = broker.request('rpc', 1, { timeoutMs: 100 });
    reply.catch(() => {});
    await clock.advance(20);
    const inbox = sent('call', 'EXPIRE')[0]![1] as string;
    client.drop(inbox);
    vi.spyOn(client, 'xgroup').mockRejectedValue(new Error('the caller is gone'));
    gate.resolve();
    await clock.advance(10);
    expect(client.entries(inbox)).toEqual([]);
    expect(sent('xadd', inbox)).toEqual([expect.arrayContaining(['NOMKSTREAM'])]);
    await clock.advance(200);
    await expect(reply).rejects.toThrow();
    await clock.finish(broker.disconnect());
  });
});

describe('the client given through the options', () => {
  it.each([
    ['the application created stays open', (client: FakeRedisStreamsClient) => client, false],
    ['its factory created is closed', ownedByReceiver<FakeRedisStreamsClient>, true],
  ])('that %s', async (_label, prepare, closed) => {
    const client = prepare(new FakeRedisStreamsClient());
    const { broker } = await setup({ client });
    await broker.disconnect();
    expect(client.quitCalled).toBe(closed);
  });
});

it('gives a fan-out subscriber the metadata of a group subscriber', async () => {
  const { clock, broker, add } = await setup();
  const seen: MessageMetadata[] = [];
  await broker.subscribe('t', (_message, metadata) => void seen.push(metadata), { queue: 'g' });
  await broker.subscribe('t', (_message, metadata) => void seen.push(metadata), { fanOut: true });
  await add('1700000000123-4', 1);
  await clock.advance(5);
  const expected = {
    topic: 't',
    messageId: '1700000000123-4',
    timestamp: new Date(1_700_000_000_123),
    headers: {},
  };
  expect(seen).toEqual([expected, expected]);
  await broker.disconnect();
});
