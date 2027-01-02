/**
 * Concurrent cache-miss behaviour through the real kernel request path.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, type IPluginContext, type IRequestContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { cacheMiddleware, CachePlugin, CacheService } from '../../src/index.ts';

describe('cache middleware stampede protection', () => {
  it('keeps the existing sequential MISS then HIT contract', async () => {
    let calls = 0;
    const app = createCacheApp(() => ++calls);
    await app.start();

    const miss = await app.inject({ method: 'GET', url: 'http://localhost/expensive' });
    const hit = await app.inject({ method: 'GET', url: 'http://localhost/expensive' });

    expect(miss.headers.get('x-cache')).toBe('MISS');
    expect(hit.headers.get('x-cache')).toBe('HIT');
    expect(hit.body).toBe(miss.body);
    expect(calls).toBe(1);
    await app.stop();
  });

  it.each([0, 1])('answers waiting requests with the first result (handler %s)', async (winner) => {
    const gates = Array.from({ length: 2 }, () => Promise.withResolvers<number>());
    let calls = 0;
    const app = createCacheApp(() => gates[calls++]!.promise, 5_000);
    await app.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const answers: (string | null)[] = [];
      const requests = Array.from({ length: 5 }, () =>
        app.inject({ method: 'GET', url: 'http://localhost/expensive' }).then((response) => {
          answers.push(response.body);
          return response;
        }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(2);
      gates[winner]!.resolve(42);
      await vi.advanceTimersByTimeAsync(0);
      // The request whose own handler still runs waits for that handler.
      expect(answers).toEqual(Array<string>(4).fill('{"calls":42}'));
      gates[1 - winner]!.resolve(23);
      await vi.advanceTimersByTimeAsync(0);
      expect(answers.at(-1)).toBe('{"calls":23}');
      expect(
        (await Promise.all(requests)).filter(
          (response) => response.headers.get('x-cache') === 'MISS',
        ),
      ).toHaveLength(2);
      const hit = await app.inject({ method: 'GET', url: 'http://localhost/expensive' });
      expect(hit.headers.get('x-cache')).toBe('HIT');
      expect(hit.body).toBe('{"calls":42}');
    } finally {
      gates.forEach((gate) => gate.resolve(0));
      vi.useRealTimers();
      await app.stop();
    }
  });

  it('keeps headers set by a handler that already started its own response', async () => {
    const gates = Array.from({ length: 2 }, () => Promise.withResolvers<number>());
    let calls = 0;
    const app = createCacheApp((ctx) => {
      const index = calls++;
      if (index === 1) ctx.response.header('x-local', 'second');
      return gates[index]!.promise;
    }, 50);
    await app.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const request = () => app.inject({ method: 'GET', url: 'http://localhost/expensive' });
      const first = request();
      const second = request();
      await vi.advanceTimersByTimeAsync(50);
      expect(calls).toBe(2);
      gates[0]!.resolve(1);
      await expect(first).resolves.toMatchObject({ body: '{"calls":1}' });
      gates[1]!.resolve(2);
      const response = await second;
      expect(response.headers.get('x-local')).toBe('second');
      expect(response.body).toBe('{"calls":2}');
      expect(response.headers.get('x-cache')).toBe('MISS');
    } finally {
      gates.forEach((gate) => gate.resolve(0));
      vi.useRealTimers();
      await app.stop();
    }
  });

  it.each(['delete', 'set'] as const)(
    'keeps a %s made while a load is overtaken',
    async (change) => {
      const app = createCacheApp(() => 0, 5_000);
      await app.start();
      const cache = app.services.get(CAPABILITIES.CACHE);
      if (!(cache instanceof CacheService)) throw new Error('CacheService required');
      const gates = Array.from({ length: 2 }, () => Promise.withResolvers<{ value: number }>());
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let loads = 0;
        const callers = gates.map((gate) =>
          cache.getOrSet('value', () => {
            loads++;
            return gate.promise;
          }),
        );
        await vi.advanceTimersByTimeAsync(5_000);
        expect(loads).toBe(2);
        if (change === 'set') await cache.set('value', { value: 3 });
        else await cache.delete('value');
        const first = { value: 1 };
        gates[0]!.resolve(first);
        await vi.advanceTimersByTimeAsync(0);
        gates[1]!.resolve({ value: 2 });
        const [a, b] = await Promise.all(callers);
        expect([a, b]).toEqual([first, first]);
        expect(a).toBe(first);
        expect(b).not.toBe(first);
        expect(await cache.get('value')).toEqual(change === 'set' ? { value: 3 } : null);
      } finally {
        gates.forEach((gate) => gate.resolve({ value: 0 }));
        vi.useRealTimers();
        await app.stop();
      }
    },
  );

  it('runs one delayed origin request for one hundred concurrent misses', async () => {
    let calls = 0;
    const release = Promise.withResolvers<void>();
    const app = createCacheApp(async () => {
      calls++;
      await release.promise;
      return calls;
    });
    await app.start();

    const requests = Array.from({ length: 100 }, () =>
      app.inject({ method: 'GET', url: 'http://localhost/expensive' }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    const responses = await Promise.all(requests);

    expect(calls).toBe(1);
    expect(responses.filter((response) => response.headers.get('x-cache') === 'MISS')).toHaveLength(
      1,
    );
    expect(
      responses.filter((response) => response.headers.get('x-cache') === 'COALESCED'),
    ).toHaveLength(99);
    expect(new Set(responses.map((response) => response.body))).toEqual(new Set(['{"calls":1}']));
    await app.stop();
  });
});

function createCacheApp(
  origin: (ctx: IRequestContext) => number | Promise<number>,
  joinTimeoutMs?: number,
) {
  return createApplication({
    plugins: [
      RuntimePlugin(),
      CachePlugin({ store: 'memory', ...(joinTimeoutMs === undefined ? {} : { joinTimeoutMs }) }),
      {
        name: 'cache-stampede-route',
        version: '1.0.0',
        register(ctx: IPluginContext): void {
          ctx.middleware.add(cacheMiddleware({ ttlSeconds: 60 }));
          ctx.router.get('/expensive', async (request: IRequestContext) =>
            request.response.json({ calls: await origin(request) }),
          );
        },
      },
    ],
  });
}
