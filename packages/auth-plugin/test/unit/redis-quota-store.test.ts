import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { createNodeRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';
import { RedisQuotaStore, QuotaStoreUnavailableError } from '../../src/index.ts';
import type { IQuotaRedisClient } from '../../src/index.ts';

function setup(reply: unknown = [1, 3]) {
  const client = {
    eval: vi.fn<IQuotaRedisClient['eval']>().mockResolvedValue(reply),
    quit: vi.fn().mockResolvedValue('OK'),
  };
  return { client, store: new RedisQuotaStore({ client, namespace: 'app' }) };
}

/** The cluster hash tag of one window: every key the scripts name starts with it. */
const TAG = '{3:app12:spend:tenant7:2026-01}';

it.skipIf(!process.env['REDIS_URL'])(
  'M139c real Redis read returns current, absent and expired usage',
  async () => {
    const { Redis } = await import('ioredis');
    const client = new Redis(process.env['REDIS_URL']!, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      commandTimeout: 2000,
    });
    const store = new RedisQuotaStore({ client, namespace: `quota-read-${crypto.randomUUID()}` });
    const runtime = createNodeRuntimeServices();
    try {
      await client.connect();
      const expireAt = runtime.now() + 60_000;
      expect(await store.read('spend:tenant', '0')).toBe(0);
      await store.reserve('spend:tenant', '0', 40, 100, expireAt);
      await store.adjust('spend:tenant', '0', -10, expireAt, 'settlement-1');
      expect(await store.read('spend:tenant', '0')).toBe(30);
      expect(await store.read('other', '0')).toBe(0);
      expect(await store.read('spend:tenant', '1')).toBe(0);
      await store.adjust('spend:tenant', '0', 0, runtime.now() - 1, 'settlement-2');
      expect(await store.read('spend:tenant', '0')).toBe(0);
    } finally {
      await store.close();
    }
  },
);

describe('RedisQuotaStore', () => {
  it('M139c reads non-negative safe integer replies with a constant GET script', async () => {
    for (const [reply, expected] of [
      ['0', 0],
      ['30', 30],
      [7, 7],
      [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
    ] as const) {
      const { store, client } = setup(reply);
      expect(await store.read('spend:tenant', '2026-01')).toBe(expected);
      expect(client.eval).toHaveBeenCalledWith(
        "return redis.call('GET', KEYS[1]) or '0'",
        1,
        `${TAG}:used`,
      );
    }
  });
  it('M139c wraps malformed reads and backend failures', async () => {
    for (const reply of [
      null,
      undefined,
      [],
      {},
      true,
      '',
      ' ',
      '-1',
      '1.2',
      'NaN',
      'Infinity',
      '1e2',
      '9007199254740992',
      -1,
      0.5,
      NaN,
      Infinity,
    ])
      await expect(setup(reply).store.read('tenant', '0')).rejects.toBeInstanceOf(
        QuotaStoreUnavailableError,
      );
    const { store, client } = setup();
    const fault = new Error('private backend message');
    client.eval.mockRejectedValue(fault);
    await expect(store.read('tenant', '0')).rejects.toMatchObject({
      name: 'QuotaStoreUnavailableError',
      cause: fault,
    });
  });
  it('passes keys and values through KEYS/ARGV and keeps script text constant (O6)', async () => {
    const { client, store } = setup();
    expect(await store.reserve('spend:tenant', '2026-01', 3, 10, 1000)).toEqual({
      admitted: true,
      used: 3,
    });
    const first = client.eval.mock.calls[0]!;
    expect(first.slice(1)).toEqual([1, `${TAG}:used`, 3, 10, 1000]);
    const hostile = "'; redis.call('FLUSHALL'); --";
    await store.reserve(hostile, '2', 3, undefined, 2000);
    expect(client.eval.mock.calls[1]![0]).toBe(first[0]);
    expect(first[0]).not.toContain(hostile);
    expect(client.eval.mock.calls[1]!.slice(1)).toEqual([
      1,
      `{3:app${hostile.length}:${hostile}1:2}:used`,
      3,
      '',
      2000,
    ]);
    await store.adjust('spend:tenant', '2026-01', -2, 1000, 'settlement-1');
    expect(client.eval.mock.calls[2]!.slice(1)).toEqual([
      2,
      `${TAG}:used`,
      `${TAG}:adj:settlement-1`,
      -2,
      1000,
    ]);
    await store.close();
    expect(client.quit).toHaveBeenCalledOnce();
  });

  it('names the counter and the adjustment marker of one window for every script', async () => {
    const { client, store } = setup();
    // One reply per call, each shaped as its script answers.
    client.eval.mockResolvedValueOnce('0').mockResolvedValueOnce([1, 3]).mockResolvedValue(1);
    await store.read('spend:tenant', '2026-01');
    await store.reserve('spend:tenant', '2026-01', 3, 10, 1000);
    await store.adjust('spend:tenant', '2026-01', -2, 1000, 'settlement-1');
    const [read, reserve, adjust] = client.eval.mock.calls;
    // One hash tag per window, so Redis Cluster keeps every key in one slot.
    expect(read!.slice(2)).toEqual([`${TAG}:used`]);
    expect(reserve!.slice(2, 3)).toEqual([`${TAG}:used`]);
    expect(adjust!.slice(2, 4)).toEqual([`${TAG}:used`, `${TAG}:adj:settlement-1`]);
    // The number of keys each script declares matches what follows it.
    expect(read![1]).toBe(1);
    expect(reserve![1]).toBe(1);
    expect(adjust![1]).toBe(2);
    // The adjust script consults its marker before touching the counter, and sets it last.
    const commands = [...String(adjust![0]).matchAll(/redis\.call\('(\w+)', (KEYS\[\d\])/g)];
    expect(commands.map(([, command, key]) => `${command} ${key}`)).toEqual([
      'EXISTS KEYS[2]',
      'INCRBY KEYS[1]',
      'SET KEYS[1]',
      'SET KEYS[1]',
      'PEXPIREAT KEYS[1]',
      'SET KEYS[2]',
    ]);
    expect(String(adjust![0])).toContain("redis.call('SET', KEYS[2], '1', 'PX', 3600000)");
    // No caller value is ever spliced into a script.
    const hostile = "'; redis.call('FLUSHALL'); --";
    await store.adjust(hostile, '2', 1, 2000, hostile);
    const last = client.eval.mock.calls[3]!;
    expect(last[0]).toBe(adjust![0]);
    expect(String(last[0])).not.toContain(hostile);
    expect(last.slice(2, 4)).toEqual([
      `{3:app${hostile.length}:${hostile}1:2}:used`,
      `{3:app${hostile.length}:${hostile}1:2}:adj:${hostile}`,
    ]);
  });

  it('keeps namespaces apart when a namespace or key contains a colon', async () => {
    // Joined with plain colons, both tuples would address `app:spend:x:y:0`.
    const { client, store } = setup();
    const other = new RedisQuotaStore({ client, namespace: 'app:spend' });
    await store.reserve('spend:x:y', '0', 1, undefined, 1000);
    await other.reserve('x:y', '0', 1, undefined, 1000);
    const [first, second] = client.eval.mock.calls.map((call) => call[2]);
    expect(first).not.toBe(second);
  });

  it('returns a refused reply', async () => {
    expect(await setup([0, 10]).store.reserve('tenant', '0', 1, 10, 1000)).toEqual({
      admitted: false,
      used: 10,
    });
  });

  it.each([null, [], [2, 1], [1, -1], [1, 1.2], [1, '2']])(
    'fails closed for unreadable reply %j',
    async (reply) => {
      await expect(setup(reply).store.reserve('tenant', '0', 1, 10, 1000)).rejects.toBeInstanceOf(
        QuotaStoreUnavailableError,
      );
    },
  );

  it('refuses clients missing eval or quit and empty namespaces', () => {
    for (const client of [null, {}, { quit: async () => {} }, { eval: async () => {} }]) {
      expect(
        () => new RedisQuotaStore({ client: client as IQuotaRedisClient, namespace: 'app' }),
      ).toThrow(TypeError);
    }
    expect(
      () =>
        new RedisQuotaStore({
          client: { quit: async () => {} } as IQuotaRedisClient,
          namespace: 'app',
        }),
    ).toThrow('eval');
    expect(() => new RedisQuotaStore({ client: setup().client, namespace: '' })).toThrow(
      'namespace',
    );
    // A lone surrogate reaches Redis as the same UTF-8 bytes as U+FFFD.
    expect(() => new RedisQuotaStore({ client: setup().client, namespace: 'app-\ud800' })).toThrow(
      'well-formed',
    );
  });

  it.each(['disconnected', 'Command timed out'])(
    'wraps reserve and adjustment backend failures without admitting and answers a value-free 503: %s (O5, F1)',
    async (message) => {
      const { client, store } = setup();
      const fault = new Error(message);
      client.eval.mockRejectedValue(fault);
      for (const operation of [
        () => store.reserve('tenant', '0', 1, 10, 1000),
        () => store.adjust('tenant', '0', -1, 1000, 'settlement-1'),
      ]) {
        const rejection = operation();
        await expect(rejection).rejects.toBeInstanceOf(QuotaStoreUnavailableError);
        await expect(rejection).rejects.toMatchObject({
          name: 'QuotaStoreUnavailableError',
          cause: fault,
        });
      }
      const app = createApplication({ plugins: [RuntimePlugin()] });
      app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), { priority: 1 });
      app.router.get('/quota', {
        handler: async (ctx) => {
          await store.reserve('tenant', '0', 1, 10, 1000);
          return ctx.response.text('must not run');
        },
      });
      await app.start();
      try {
        const response = await app.fetch(new Request('http://localhost/quota'));
        expect(response.status).toBe(503);
        expect(response.headers.get('content-type')).toBe('application/problem+json');
        const body = await response.text();
        expect(body).not.toContain(message);
        expect(JSON.parse(body)).toEqual({
          type: 'about:blank',
          title: 'Service Unavailable',
          status: 503,
          detail: 'Quota storage is temporarily unavailable.',
          instance: '/quota',
        });
      } finally {
        await app.stop();
      }
    },
  );
});
