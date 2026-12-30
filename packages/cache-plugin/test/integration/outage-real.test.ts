import { run as runProcess } from '../../../../test/node-helpers.ts';
/**
 * Real Redis outage for the cache (M101a V8-5), through a real kernel app.
 *
 * `docker pause` freezes Redis while its socket stays open, so ioredis sees
 * neither an error nor a close: before this letter a cache command against it
 * waited forever, and so did the request that issued it. With
 * `commandTimeoutMs: 1000` the paused `get` REJECTS inside the bound, the
 * diagnostics source counts it `failed`, the route answers (the kernel's
 * `500` — status classification for a cache outage is out of this letter's
 * scope), and `/health` reports the cache indicator `down`. After unpause the
 * same route answers `200` again. Read-through routes answer while Redis is paused and cache
 * their next response once Redis recovers.
 *
 * Guarded with `ignore:` on `REDIS_URL` (never an early return, so an unset
 * variable is reported as IGNORED rather than passing). CI sets it and runs
 * Redis as a service container; `test/apps-gate.test.ts` pins that wiring. The
 * container is found by its published port and unpaused on every exit.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  HandlerResult,
  ICacheDiagnosticsSource,
  ICacheService,
  ICacheStore,
  IRequestContext,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '@setu-ts/health-plugin';

import { cacheMiddleware, CachePlugin } from '../../src/index.ts';
import { REDIS_CLIENTS, redisOptions } from '../../../common/test/fixtures/redis-clients.ts';

describe.each(REDIS_CLIENTS)('%s', (redisVariant) => {
  const redisUrl = process.env['REDIS_URL'];
  const BOUND_MS = 1000;

  async function docker(args: string[]): Promise<string> {
    const out = await runProcess('docker', { args });
    if (!out.success) {
      throw new Error(`docker ${args.join(' ')} failed: ${new TextDecoder().decode(out.stderr)}`);
    }
    return new TextDecoder().decode(out.stdout);
  }

  async function containerIdForPort(port: number): Promise<string> {
    const shard = process.env['SETU_CI_SHARD'];
    const filters = shard
      ? ['--filter', `label=setu.ci.shard=${shard}`, '--filter', `label=setu.ci.port.${port}=1`]
      : ['--filter', `publish=${port}`];
    const ids = (await docker(['ps', '-q', ...filters])).trim();
    if (ids === '') throw new Error(`no container publishing port ${port}`);
    return ids.split('\n')[0];
  }

  /** Polls `/health` until the cache indicator reports `status`. */
  async function waitForCache(
    app: ReturnType<typeof createApplication>,
    status: string,
  ): Promise<{ statusCode: number; cache: string | undefined }> {
    const deadline = performance.now() + 20_000;
    let last: { statusCode: number; cache: string | undefined } = {
      statusCode: 0,
      cache: undefined,
    };
    while (performance.now() < deadline) {
      const health = await app.inject({ method: 'GET', url: 'http://localhost/health' });
      const checks = (health.json() as { checks?: Record<string, { status: string }> }).checks;
      last = { statusCode: health.statusCode, cache: checks?.['cache']?.status };
      if (last.cache === status) return last;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return last;
  }

  describe('REAL Redis cache outage (M101a V8-5)', { skip: redisUrl === undefined }, () => {
    it('paused Redis → get rejects within the bound, counted failed, /health down → unpaused → 200', async () => {
      const url = redisUrl!.replace(/localhost/g, '127.0.0.1');
      const port = new URL(url).port === '' ? 6379 : Number(new URL(url).port);
      const containerId = await containerIdForPort(port);

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          CachePlugin({
            store: 'redis',
            options: {
              ...redisOptions(redisVariant, url, BOUND_MS),
              prefix: `m101a-${crypto.randomUUID()}:`,
              commandTimeoutMs: BOUND_MS,
            },
            diagnostics: { enabled: true, alias: 'primary' },
          }),
          HealthPlugin(),
        ],
      });
      app.router.get('/cached', {
        handler: async (ctx: IRequestContext): Promise<HandlerResult> => {
          const cache = ctx.services.get<ICacheStore>(CAPABILITIES.CACHE);
          return ctx.response.json({ value: await cache.get('k') });
        },
      });
      let loads = 0;
      let handlers = 0;
      app.router.get('/loaded', async (ctx) => {
        const cache = ctx.services.get(CAPABILITIES.CACHE) as ICacheService;
        const value = await cache.getOrSet('loaded', () => Promise.resolve(++loads));
        return ctx.response.json({ value });
      });
      app.router.get('/response', {
        middleware: [cacheMiddleware()],
        handler: (ctx) => ctx.response.json({ value: ++handlers }),
      });
      const request = (path: string) =>
        app.inject({ method: 'GET', url: `http://localhost${path}` });
      await app.start();

      const cache = app.services.get<ICacheStore>(CAPABILITIES.CACHE);
      await cache.set('k', 'stored-value');

      let paused = false;
      try {
        const baseline = await app.inject({ method: 'GET', url: 'http://localhost/cached' });
        expect(baseline.statusCode).toBe(200);
        expect(baseline.json()).toEqual({ value: 'stored-value' });

        await docker(['pause', containerId]);
        paused = true;

        const started = performance.now();
        const refused = await app.inject({ method: 'GET', url: 'http://localhost/cached' });
        const elapsed = performance.now() - started;
        expect(refused.statusCode).toBe(500);
        expect(elapsed).toBeLessThan(BOUND_MS * 3);

        const [source] = app.services.getAll<ICacheDiagnosticsSource>(
          CAPABILITIES.CACHE_DIAGNOSTICS,
        );
        const get = source.snapshot().records.find((record) => record.operation === 'get');
        expect(get).toMatchObject({ count: 2, succeeded: 1, failed: 1 });

        for (const path of ['/loaded', '/response']) {
          const fallback = await request(path);
          expect(fallback.statusCode).toBe(200);
          expect(fallback.json()).toEqual({ value: 1 });
          if (path === '/response') expect(fallback.headers.get('x-cache')).toBe('MISS');
        }

        const down = await waitForCache(app, 'down');
        expect(down).toEqual({ statusCode: 503, cache: 'down' });

        await docker(['unpause', containerId]);
        paused = false;
        const recovered = await app.inject({ method: 'GET', url: 'http://localhost/cached' });
        expect(recovered.statusCode).toBe(200);
        expect(recovered.json()).toEqual({ value: 'stored-value' });
        for (const path of ['/loaded', '/response']) {
          expect((await request(path)).json()).toEqual({ value: 2 });
          const hit = await request(path);
          expect(hit.json()).toEqual({ value: 2 });
          if (path === '/response') expect(hit.headers.get('x-cache')).toBe('HIT');
        }
      } finally {
        if (paused) await docker(['unpause', containerId]).catch(() => '');
        await app.stop();
      }
    });
  });
});
