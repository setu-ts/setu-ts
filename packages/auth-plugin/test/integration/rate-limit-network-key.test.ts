/**
 * The key the limiter counts, through a real kernel application: an IPv6 client by its
 * network, and a `keyGenerator` that may be asynchronous but must answer a non-empty string.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareFunction } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { ipSecurityMiddleware } from '@setu-ts/http-security-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { defaultRateLimitKey, rateLimitMiddleware } from '../../src/index.ts';
import type { RateLimitResult, RateLimitStore } from '../../src/stores/rate-limit-store.ts';

/** A store that records every key it is asked to count, in order, and counts each key apart. */
function recordingStore(keys: string[]): RateLimitStore {
  const counts = new Map<string, number>();
  return {
    increment(key: string): Promise<RateLimitResult> {
      keys.push(key);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return Promise.resolve({ count, resetTime: Number.MAX_SAFE_INTEGER });
    },
    reset: (key) => {
      counts.delete(key);
      return Promise.resolve();
    },
  };
}

/** An application that resolves the client from `X-Forwarded-For` and then runs `limiter`. */
async function startApp(
  limiter: MiddlewareFunction,
  routes: (app: IKernelApplication) => void = (app) => {
    app.router.get('/resource', (ctx) => ctx.response.text('served'));
  },
): Promise<IKernelApplication> {
  const app = createApplication({ plugins: [RuntimePlugin()] });
  app.middleware.add(ipSecurityMiddleware({ trustProxy: true }), { priority: 100 });
  app.middleware.add(limiter, { priority: 200 });
  routes(app);
  await app.start();
  return app;
}

function request(app: IKernelApplication, headers: Readonly<Record<string, string>> = {}) {
  return app.inject({ method: 'GET', url: 'http://localhost/resource', headers });
}

describe('rate-limit key through a kernel application', () => {
  it('counts every address of one IPv6 network against one key, and another network under another', async () => {
    const keys: string[] = [];
    const app = await startApp(
      rateLimitMiddleware({ windowMs: 60_000, max: 10, store: recordingStore(keys) }),
    );
    try {
      for (const address of ['2001:DB8:1:2::1', '2001:db8:1:2:ffff::abcd', '2001:db8:1:3::1']) {
        expect((await request(app, { 'x-forwarded-for': address })).statusCode).toBe(200);
      }
      expect(keys).toEqual([
        'p:7:default|w:60000|ip:2001:db8:1:2::/64',
        'p:7:default|w:60000|ip:2001:db8:1:2::/64',
        'p:7:default|w:60000|ip:2001:db8:1:3::/64',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('refuses the third address of one network once its budget is spent', async () => {
    const app = await startApp(rateLimitMiddleware({ windowMs: 60_000, max: 2 }));
    try {
      const from = (address: string) => request(app, { 'x-forwarded-for': address });
      expect((await from('2001:db8:1:2::1')).statusCode).toBe(200);
      expect((await from('2001:db8:1:2::2')).statusCode).toBe(200);
      // A third address of the same /64 is over the budget the first two spent.
      const refused = await from('2001:db8:1:2::3');
      expect(refused.statusCode).toBe(429);
      const retryAfter = Number(refused.headers.get('retry-after'));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(60);
      expect((await from('2001:db8:1:3::1')).statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it('counts by the configured network length', async () => {
    const keys: string[] = [];
    const app = await startApp(
      rateLimitMiddleware({
        windowMs: 60_000,
        max: 10,
        ipv6Prefix: 32,
        store: recordingStore(keys),
      }),
    );
    try {
      for (const address of ['2001:db8:1:2::1', '2001:db8:ffff::1', '2001:0db8:1:3::1']) {
        expect((await request(app, { 'x-forwarded-for': address })).statusCode).toBe(200);
      }
      expect(new Set(keys)).toEqual(new Set(['p:7:default|w:60000|ip:2001:db8::/32']));
    } finally {
      await app.stop();
    }
  });

  it('reads a shorter network length through defaultRateLimitKey inside a generator', async () => {
    const keys: string[] = [];
    const app = await startApp(
      rateLimitMiddleware({
        windowMs: 60_000,
        max: 10,
        store: recordingStore(keys),
        keyGenerator: (ctx) => defaultRateLimitKey(ctx, 48),
      }),
    );
    try {
      expect((await request(app, { 'x-forwarded-for': '2001:db8:1:2::1' })).statusCode).toBe(200);
      expect(keys).toEqual(['p:7:default|w:60000|ip:2001:db8:1::/48']);
    } finally {
      await app.stop();
    }
  });

  it('awaits a keyGenerator that answers a promise', async () => {
    const keys: string[] = [];
    const app = await startApp(
      rateLimitMiddleware({
        windowMs: 60_000,
        max: 1,
        store: recordingStore(keys),
        keyGenerator: async (ctx) =>
          `tenant:${(await Promise.resolve(ctx.request.headers.get('x-tenant'))) ?? 'none'}`,
      }),
    );
    try {
      const as = (tenant: string) => request(app, { 'x-tenant': tenant });
      expect((await as('acme')).statusCode).toBe(200);
      expect((await as('acme')).statusCode).toBe(429);
      expect((await as('initech')).statusCode).toBe(200);
      expect(keys).toEqual([
        'p:7:default|w:60000|tenant:acme',
        'p:7:default|w:60000|tenant:acme',
        'p:7:default|w:60000|tenant:initech',
      ]);
    } finally {
      await app.stop();
    }
  });

  it.each(['', undefined, 42])(
    'refuses a keyGenerator answering %j before the store is asked',
    async (answer) => {
      const increment = vi
        .fn<RateLimitStore['increment']>()
        .mockResolvedValue({ count: 1, resetTime: 1 });
      let served = false;
      const app = await startApp(
        rateLimitMiddleware({
          windowMs: 60_000,
          max: 1,
          store: { increment, reset: () => Promise.resolve() },
          // Deliberately breaks the option's type, as configuration written without types does.
          keyGenerator: () => answer as string,
        }),
        (built) => {
          built.router.get('/resource', (ctx) => {
            served = true;
            return ctx.response.text('served');
          });
        },
      );
      try {
        expect((await request(app)).statusCode).toBe(500);
        expect(served).toBe(false);
        expect(increment).not.toHaveBeenCalled();
      } finally {
        await app.stop();
      }
    },
  );

  it('refuses a keyGenerator that rejects before the store is asked', async () => {
    const increment = vi
      .fn<RateLimitStore['increment']>()
      .mockResolvedValue({ count: 1, resetTime: 1 });
    let served = false;
    const app = await startApp(
      rateLimitMiddleware({
        windowMs: 60_000,
        max: 1,
        store: { increment, reset: () => Promise.resolve() },
        keyGenerator: () => Promise.reject(new Error('identity lookup failed')),
      }),
      (built) => {
        built.router.get('/resource', (ctx) => {
          served = true;
          return ctx.response.text('served');
        });
      },
    );
    try {
      expect((await request(app)).statusCode).toBe(500);
      expect(served).toBe(false);
      expect(increment).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }
  });
});
