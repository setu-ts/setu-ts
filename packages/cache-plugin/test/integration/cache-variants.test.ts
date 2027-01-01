/**
 * Responses that vary on request headers, lifetimes, deletion, and what a replay sends.
 *
 * @module
 */
import type {
  ICacheService,
  IPluginContext,
  IRequestContext,
  IRuntimeServices,
} from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import type { CacheMiddlewareOptions, CachePluginOptions } from '../../src/interfaces/index.ts';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cachedResponseKey, cacheMiddleware, CachePlugin } from '../../src/index.ts';

type Handler = (ctx: IRequestContext, run: number) => unknown;
type Middleware = Parameters<IPluginContext['middleware']['add']>[0];

const URL_ = 'http://localhost/page';
/** The fixed start of the wall clock the cache reads; only `advance` moves it on. */
const CLOCK_START = 1_700_000_000_000;
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** An application with one cached route; `outer` runs before the cache. */
async function serve(
  handler: Handler,
  options: {
    readonly cache?: CacheMiddlewareOptions;
    readonly plugin?: CachePluginOptions;
    readonly outer?: Middleware;
  } = {},
) {
  let runs = 0;
  let clock = 0;
  const warnings: string[] = [];
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      {
        name: 'test-logger',
        version: '1.0.0',
        provides: [CAPABILITIES.LOGGER],
        register(ctx: IPluginContext): void {
          const quiet = (): void => {};
          const logger = {
            level: 'info',
            fatal: quiet,
            error: quiet,
            info: quiet,
            debug: quiet,
            trace: quiet,
            warn: (message: string) => void warnings.push(message),
            child: () => logger,
          };
          ctx.services.register(CAPABILITIES.LOGGER, logger as never);
          // The wall clock the cache reads, which a test can move.
          const runtime: IRuntimeServices = ctx.runtime;
          vi.spyOn(runtime, 'now').mockImplementation(() => CLOCK_START + clock);
        },
      },
      CachePlugin(options.plugin),
      {
        name: 'routes',
        version: '1.0.0',
        register(ctx: IPluginContext): void {
          ctx.router.get('/page', {
            middleware: [...(options.outer ? [options.outer] : []), cacheMiddleware(options.cache)],
            handler: (c: IRequestContext) => handler(c, ++runs) as never,
          });
        },
      },
    ],
  });
  await app.start();
  stops.push(() => app.stop());
  return {
    get: async (headers: Record<string, string> = {}, method: 'GET' | 'HEAD' = 'GET') => {
      const response = await app.inject({ method, url: URL_, headers });
      return {
        status: response.statusCode,
        headers: response.headers,
        cache: response.headers.get('x-cache'),
        body: String(response.body ?? ''),
      };
    },
    cache: app.services.get(CAPABILITIES.CACHE) as ICacheService,
    runs: () => runs,
    warnings,
    advance: (ms: number) => void (clock += ms),
  };
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('a response that varies', () => {
  /** Answers with the named request headers, and says so in `Vary`. */
  const echo =
    (...names: string[]): Handler =>
    (ctx, run) => {
      ctx.response.header('vary', names.join(', '));
      const values = names.map((name) => ctx.request.headers.get(name) ?? '-');
      return ctx.response.text(`${values.join('|')} #${run}`);
    };

  it.each(['Accept', 'Accept-Language', 'Origin'])('has one entry per %s', async (name) => {
    const { get } = await serve(echo(name));
    const [a, b, none] = [{ [name]: 'http://a' }, { [name]: 'http://b' }, {}];
    const seen = [];
    for (const headers of [a, b, none, a, b, none]) seen.push(await get(headers));
    expect(seen.map((r) => `${r.cache} ${r.body}`)).toEqual([
      'MISS http://a #1',
      'MISS http://b #2',
      'MISS - #3',
      'HIT http://a #1',
      'HIT http://b #2',
      'HIT - #3',
    ]);
    expect(seen[3]!.headers.get('vary')).toBe(name);
  });

  it('tells a missing header from an empty one, and two names from their joined values', async () => {
    const { get, runs } = await serve(echo('X-A', 'X-B'));
    const requests = [{}, { 'x-a': '' }, { 'x-a': '1', 'x-b': '2' }, { 'x-a': '12', 'x-b': '' }];
    for (const headers of [...requests, ...requests]) await get(headers);
    expect(runs()).toBe(4);
  });

  it('is found under all names once a later response names more', async () => {
    const { get } = await serve((ctx, run) => {
      ctx.response.header('vary', run === 1 ? 'Accept' : 'Accept, X-Plan');
      const { headers } = ctx.request;
      return ctx.response.text(`${headers.get('accept')} ${headers.get('x-plan')} #${run}`);
    });
    await get({ accept: 'a', 'x-plan': 'free' });
    // Stored under `Accept` alone, and then replaced by the wider index.
    expect((await get({ accept: 'b', 'x-plan': 'paid' })).body).toBe('b paid #2');
    expect((await get({ accept: 'a', 'x-plan': 'paid' })).body).toBe('a paid #3');
    expect((await get({ accept: 'a', 'x-plan': 'free' })).body).toBe('a free #4');
    expect((await get({ accept: 'b', 'x-plan': 'paid' })).cache).toBe('HIT');
  });

  it('keeps its variants when one response leaves Vary out', async () => {
    const { get } = await serve((ctx, run) => {
      if (run !== 2) ctx.response.header('vary', 'Accept');
      return ctx.response.text(`${ctx.request.headers.get('accept')} #${run}`);
    });
    await get({ accept: 'a' });
    await get({ accept: 'b' });
    expect((await get({ accept: 'c' })).body).toBe('c #3');
    expect((await get({ accept: 'a' })).body).toBe('a #1');
    expect((await get({ accept: 'b' })).body).toBe('b #2');
  });

  it('is not stored for `*`, more than ten names, or a value over 1,024 characters', async () => {
    const names = Array.from({ length: 11 }, (_, i) => `X-${i}`);
    for (const [vary, headers] of [
      ['*', {}],
      [names.join(', '), {}],
      ['X-A', { 'x-a': 'x'.repeat(1_025) }],
    ] as const) {
      const app = await serve((ctx, run) => {
        ctx.response.header('vary', vary);
        return ctx.response.text(`#${run}`);
      });
      await app.get(headers);
      expect((await app.get(headers)).cache).toBe('MISS');
    }
  });

  it('gives requests waiting together only what fits their own values', async () => {
    const { get, runs } = await serve(async (ctx, run) => {
      // Longer than the waiting requests need to compute the keys of their variants.
      await pause(50);
      return echo('Accept')(ctx, run);
    });
    const accepts = ['a', 'b', 'a', 'c', 'b', 'a', 'c'];
    const responses = await Promise.all(accepts.map((accept) => get({ accept })));
    expect(responses.map((r) => r.body.split(' ')[0])).toEqual(accepts);
    expect(runs()).toBe(3);
    expect((await get({ accept: 'c' })).cache).toBe('HIT');
  });

  it('ends in every variant when its key is deleted', async () => {
    const { get, cache } = await serve(echo('Accept'));
    await get({ accept: 'a' });
    await get({ accept: 'b' });
    expect(await cache.delete(cachedResponseKey(URL_))).toBe(true);
    expect((await get({ accept: 'a' })).cache).toBe('MISS');
    expect((await get({ accept: 'b' })).cache).toBe('MISS');
  });

  it.each([true, false])(
    'is not stored when its key is deleted while it is made (varies: %s)',
    async (varies) => {
      const { get, cache } = await serve(async (ctx, run) => {
        if (run === 2) await pause(10);
        if (varies) ctx.response.header('vary', 'Accept');
        return ctx.response.text(`#${run}`);
      });
      await get({ accept: 'a' });
      await cache.delete(cachedResponseKey(URL_));
      const running = get({ accept: 'a' });
      await pause(3);
      await cache.delete(cachedResponseKey(URL_));
      expect((await running).body).toBe('#2');
      expect(await get({ accept: 'a' })).toMatchObject({ cache: 'MISS', body: '#3' });
      expect((await get({ accept: 'a' })).cache).toBe('HIT');
    },
  );

  it('stays inside the memory limit however many values are sent', async () => {
    const maxBytes = 200_000;
    const { get } = await serve(echo('Accept'), {
      plugin: { options: { maxBytes, maxSize: 1_000_000 } },
    });
    for (let i = 0; i < 2_000; i++) await get({ accept: `type/${i}` });
    // The newest are still there; the oldest made room.
    expect((await get({ accept: 'type/1999' })).cache).toBe('HIT');
    expect((await get({ accept: 'type/0' })).cache).toBe('MISS');
  });
});

describe('how long a response is stored', () => {
  const answer =
    (headers: Record<string, string>): Handler =>
    (ctx, run) => {
      ctx.response.setHeaders(headers);
      return ctx.response.text(`#${run}`);
    };

  it.each<[string, Record<string, string>, CacheMiddlewareOptions, CachePluginOptions, number]>([
    ['nothing named', {}, {}, {}, 60],
    ["the store's default", {}, {}, { options: { defaultTtlSeconds: 20 } }, 20],
    ['ttlSeconds', {}, { ttlSeconds: 30 }, { options: { defaultTtlSeconds: 20 } }, 30],
    ['a shorter max-age', { 'cache-control': 'max-age=10' }, { ttlSeconds: 30 }, {}, 10],
    ['a longer max-age', { 'cache-control': 'max-age=90' }, { ttlSeconds: 30 }, {}, 30],
    ['s-maxage first', { 'cache-control': 'max-age=5, s-maxage=15' }, {}, {}, 15],
    ['max-age less Age', { 'cache-control': 'max-age=30', age: '20' }, {}, {}, 10],
    ['zero', { 'cache-control': 'max-age=0' }, {}, {}, 0],
    ['ttlSeconds: 0', {}, { ttlSeconds: 0 }, {}, 0],
    ['no-cache', { 'cache-control': 'no-cache' }, {}, {}, 0],
    ['no-store', { 'cache-control': 'public, no-store' }, {}, {}, 0],
  ])('%s', async (_, headers, cache, plugin, seconds) => {
    const { get, advance } = await serve(answer(headers), { cache, plugin });
    await get();
    if (seconds > 0) {
      advance(seconds * 1000 - 500);
      expect((await get()).cache).toBe('HIT');
      advance(1_000);
    }
    expect((await get()).cache).toBe('MISS');
  });

  it('a HIT tells its age', async () => {
    const { get, advance } = await serve(answer({ 'cache-control': 'max-age=50', age: '7' }));
    expect((await get()).headers.get('age')).toBe('7');
    advance(12_100);
    expect((await get()).headers.get('age')).toBe('19');
  });
});

describe('what a replay sends', () => {
  it('has the headers of the handler, and those of the current request for everything outside', async () => {
    let request = 0;
    const { get } = await serve(
      (ctx, run) => {
        ctx.response.setHeaders({
          etag: `"v${run}"`,
          link: '</a.css>; rel=preload',
          'x-model': 'm',
          'x-outer': 'changed by the handler',
          'server-timing': 'db;dur=5',
        });
        ctx.response.appendHeader('vary', 'Accept');
        return ctx.response.html(`<p>${run}</p>`);
      },
      {
        outer: async (ctx, next) => {
          const id = ++request;
          ctx.response.setHeaders({
            'x-request-id': `r${id}`,
            'x-ratelimit-remaining': String(100 - id),
            'ratelimit-remaining': String(100 - id),
            'content-security-policy': `script-src 'nonce-${id}'`,
            'access-control-allow-origin': ctx.request.headers.get('origin') ?? 'none',
            'x-outer': 'default',
            vary: 'Origin',
          });
          await next();
          ctx.response.appendHeader('server-timing', `total;dur=${id}`);
        },
      },
    );
    await get({ origin: 'http://a' });
    const hit = await get({ origin: 'http://a' });
    expect(hit.cache).toBe('HIT');
    const names = [
      ['content-type', 'text/html; charset=utf-8'],
      ['etag', '"v1"'],
      ['link', '</a.css>; rel=preload'],
      ['x-model', 'm'],
      ['x-outer', 'changed by the handler'],
      ['x-request-id', 'r2'],
      ['x-ratelimit-remaining', '98'],
      ['ratelimit-remaining', '98'],
      ['content-security-policy', "script-src 'nonce-2'"],
      ['access-control-allow-origin', 'http://a'],
      ['server-timing', 'total;dur=2'],
      ['vary', 'Origin, Accept'],
    ] as const;
    expect(names.map(([name]) => [name, hit.headers.get(name)])).toEqual(names);
  });

  it('is a 304 without a body when the client has the version', async () => {
    const { get } = await serve((ctx) => {
      ctx.response.setHeaders({ etag: '"v1"', 'cache-control': 'max-age=9', 'x-model': 'm' });
      return ctx.response.text('body');
    });
    await get();
    const known = await get({ 'if-none-match': 'W/"v1", "v0"' });
    expect(known).toMatchObject({ status: 304, body: '', cache: 'HIT' });
    expect(known.headers.get('etag')).toBe('"v1"');
    expect(known.headers.get('cache-control')).toBe('max-age=9');
    expect(known.headers.get('x-model')).toBeNull();
    expect(await get({ 'if-none-match': '"v0"' })).toMatchObject({ status: 200, body: 'body' });
  });

  it('keeps HEAD apart from GET', async () => {
    const { get, runs } = await serve((ctx, run) => ctx.response.text(`#${run}`));
    await get({}, 'HEAD');
    expect(await get()).toMatchObject({ cache: 'MISS', body: '#2' });
    expect((await get({}, 'HEAD')).cache).toBe('HIT');
    expect(runs()).toBe(2);
  });
});

describe('when something is wrong', () => {
  it('a tenant or locale that appears behind the cache is not stored, with one warning', async () => {
    for (const late of ['tenant', 'locale'] as const) {
      const { get, warnings } = await serve((ctx) => {
        if (late === 'tenant') ctx.request.tenant = { id: 'acme' };
        else ctx.request.locale = 'de';
        return ctx.response.text('scoped');
      });
      await get();
      expect((await get()).cache).toBe('MISS');
      expect(warnings).toEqual([expect.stringContaining(`its ${late} was set after`)]);
    }
  });

  it('a failed handler fails its own request only; one waiting runs its own', async () => {
    const { get } = await serve(async (ctx, run) => {
      await pause(3);
      if (run === 1) throw new Error('first fails');
      return ctx.response.text(`#${run}`);
    });
    const [first, second] = await Promise.all([get(), get()]);
    expect(first.status).toBe(500);
    expect(second).toMatchObject({ status: 200, body: '#2' });
  });

  it('a store that cannot be written still answers, with one warning', async () => {
    const store = {
      get: () => Promise.resolve(null),
      set: () => Promise.reject(new Error('the key and the value')),
      delete: () => Promise.resolve(false),
      has: () => Promise.resolve(false),
      clear: () => Promise.resolve(),
    };
    const { get, warnings } = await serve((ctx, run) => ctx.response.text(`#${run}`), {
      plugin: { store: 'custom', options: { store } },
    });
    expect((await get()).body).toBe('#1');
    expect((await get()).body).toBe('#2');
    expect(warnings).toEqual(['Cache write failed; the caller was answered without it']);
  });

  it('a damaged entry is a miss and is replaced', async () => {
    const entries = new Map<string, unknown>();
    const store = {
      get: <T>(key: string) => Promise.resolve((entries.get(key) ?? null) as T | null),
      set: (key: string, value: unknown) => Promise.resolve(void entries.set(key, value)),
      delete: (key: string) => Promise.resolve(entries.delete(key)),
      has: (key: string) => Promise.resolve(entries.has(key)),
      clear: () => Promise.resolve(entries.clear()),
    };
    const { get } = await serve((ctx, run) => ctx.response.text(`#${run}`), {
      plugin: { store: 'custom', options: { store } },
    });
    entries.set(cachedResponseKey(URL_), { status: 200, headers: 'none', body: 'planted' });
    expect((await get()).body).toBe('#1');
    expect(await get()).toMatchObject({ cache: 'HIT', body: '#1' });
  });

  it('a route naming a cache nobody registered fails the start', async () => {
    await expect(
      serve((ctx) => ctx.response.text('x'), { cache: { store: 'cache.missing' } }),
    ).rejects.toMatchObject({
      name: 'CacheStoreNotRegisteredError',
      message: expect.stringContaining('"cache.missing"') as string,
    });
  });
});
