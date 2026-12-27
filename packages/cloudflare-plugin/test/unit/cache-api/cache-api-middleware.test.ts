import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * The edge cache middleware, driven over a real `IRequestContext` so the
 * short-circuit, the streaming guard, and the header contract are exercised
 * against the committed response surface rather than a stand-in.
 */

import { describe, expect, it } from 'vitest';
import { CAPABILITIES, TENANT_HEADERS_STATE_KEY } from '@setu-ts/common';
import type { IRequestContext, IServiceRegistry } from '@setu-ts/common';
import { createTestContext, MockServiceRegistry } from '@setu-ts/testing';

import { cacheApiKey } from '../../../src/cache-api/cache-api-key.ts';
import { cacheApiMiddleware } from '../../../src/cache-api/cache-api-middleware.ts';
import type { ICloudflareBindings } from '../../../src/bindings/binding-registry.ts';
import type { ICacheApi } from '../../../src/cache-api/cache-api.ts';
import { FakeCacheApi, RecordingLogger } from '../../fakes.ts';

/** A bindings service whose `waitUntil` records rather than extends anything. */
function bindingsWithWaitUntil(sink: Promise<unknown>[]): ICloudflareBindings {
  return {
    has: () => false,
    names: () => [],
    vars: () => ({}),
    get: <T>(): T => {
      throw new Error('not used');
    },
    kv: () => {
      throw new Error('not used');
    },
    r2: () => {
      throw new Error('not used');
    },
    d1: () => {
      throw new Error('not used');
    },
    queue: () => {
      throw new Error('not used');
    },
    service: () => {
      throw new Error('not used');
    },
    durableObject: () => {
      throw new Error('not used');
    },
    waitUntil: (promise): void => {
      sink.push(promise);
    },
  };
}

/** A context for one request, optionally carrying the bindings capability. */
function contextFor(
  url: string,
  options?: {
    readonly method?: string;
    readonly services?: IServiceRegistry;
    readonly locale?: string;
    readonly tenant?: string;
  },
): IRequestContext {
  return createTestContext({
    request: {
      url,
      method: (options?.method ?? 'GET') as 'GET',
      ...(options?.locale === undefined ? {} : { locale: options.locale }),
      ...(options?.tenant === undefined ? {} : { tenant: { id: options.tenant } }),
    },
    ...(options?.services === undefined ? {} : { services: options.services }),
  });
}

/** Stores a response the way the middleware does: through a request of its own. */
async function seed(
  cache: FakeCacheApi,
  url: string,
  write: (ctx: IRequestContext) => void,
  before: (ctx: IRequestContext) => void = () => {},
): Promise<void> {
  const ctx = contextFor(url);
  before(ctx);
  await cacheApiMiddleware({ cache, cacheableStatuses: [200, 203, 204] })(ctx, () => {
    write(ctx);
    return Promise.resolve();
  });
  expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('MISS');
}

/** A registry carrying the Cloudflare bindings service. */
function registryWithBindings(sink: Promise<unknown>[]): IServiceRegistry {
  const registry = new MockServiceRegistry();
  registry.register(CAPABILITIES.CLOUDFLARE, bindingsWithWaitUntil(sink));
  return registry;
}

describe('cacheApiMiddleware — miss', () => {
  it('runs the handler, stores the response, and marks the response MISS', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/catalog');
    let handlerRan = false;

    await cacheApiMiddleware({ cache })(ctx, () => {
      handlerRan = true;
      ctx.response.json({ items: 2 });
      return Promise.resolve();
    });

    expect(handlerRan).toBe(true);
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('MISS');
    expect(cache.puts.map((put) => put.key)).toEqual([
      'https://example.test/catalog?setu-cache-v=1',
    ]);
    expect(await cache.puts[0]?.response.json()).toEqual({ items: 2 });
  });

  it('keys on the full request URL, so the query string participates', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/search?q=hono&page=2');

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(cache.matches).toEqual(['https://example.test/search?q=hono&page=2&setu-cache-v=1']);
    expect(cache.puts.at(0)?.key).toBe('https://example.test/search?q=hono&page=2&setu-cache-v=1');
  });

  it('keys a localized request on its locale, so two locales never share an entry (M103)', async () => {
    const cache = new FakeCacheApi();
    for (const locale of ['de', 'en']) {
      const ctx = contextFor('https://example.test/cart?page=1', { locale });
      await cacheApiMiddleware({ cache })(ctx, () => {
        ctx.response.json({ locale });
        return Promise.resolve();
      });
    }
    expect(cache.puts.map((put) => put.key)).toEqual([
      'https://example.test/cart?page=1&setu-cache-locale=de&setu-cache-v=1',
      'https://example.test/cart?page=1&setu-cache-locale=en&setu-cache-v=1',
    ]);
  });

  it.each(['locale=en', 'tenant=acme', 'v=1', 'v='])(
    'serves a URL that carries the reserved setu-cache-%s uncached, whatever the request is',
    async (reserved) => {
      // Whatever the key adds behind it, the handler sees the client's copy, and an entry made
      // from it must not be found by anybody.
      for (const scope of [{}, { locale: 'de' }, { tenant: 'acme' }]) {
        const cache = new FakeCacheApi();
        const ctx = contextFor(`https://example.test/cart?a=1&setu-cache-${reserved}`, scope);
        await cacheApiMiddleware({ cache })(ctx, () => {
          ctx.response.json({ link: ctx.request.url });
          return Promise.resolve();
        });
        expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
        expect([cache.matches, cache.puts]).toEqual([[], []]);
      }
    },
  );

  it('keys on the URL text as sent, so encoding variants never share an entry (M103)', async () => {
    // A re-serialized query folds these together, letting a client choose the
    // exact text a cached reflection of `ctx.request.url` carries.
    const urls = [
      'https://example.test/page',
      'https://example.test/page?',
      'https://example.test/page?&&&',
      'https://example.test/page?p=2',
      'https://example.test/page?p=%32',
      'https://example.test/page?q=a+b',
      'https://example.test/page?q=a%20b',
    ];
    const cache = new FakeCacheApi();
    for (const url of urls) {
      const ctx = contextFor(url, { locale: 'de' });
      await cacheApiMiddleware({ cache })(ctx, () => {
        ctx.response.json({ ok: true });
        return Promise.resolve();
      });
    }
    expect(cache.matches).toEqual([
      'https://example.test/page?setu-cache-locale=de&setu-cache-v=1',
      'https://example.test/page?&setu-cache-locale=de&setu-cache-v=1',
      'https://example.test/page?&&&&setu-cache-locale=de&setu-cache-v=1',
      'https://example.test/page?p=2&setu-cache-locale=de&setu-cache-v=1',
      'https://example.test/page?p=%32&setu-cache-locale=de&setu-cache-v=1',
      'https://example.test/page?q=a+b&setu-cache-locale=de&setu-cache-v=1',
      'https://example.test/page?q=a%20b&setu-cache-locale=de&setu-cache-v=1',
    ]);
  });

  it("encodes the locale, so the key always ends in the request's own locale", async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/page?a=1', {
      locale: 'en&setu-cache-locale=de',
    });
    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });
    expect(cache.matches).toEqual([
      'https://example.test/page?a=1&setu-cache-locale=en%26setu-cache-locale%3Dde&setu-cache-v=1',
    ]);
  });

  it('serves a URL carrying a fragment uncached, with or without a locale', async () => {
    // The Cache API ignores fragments when matching, while Deno and Node hand
    // the fragment to the handler — `/page#x` would fill `/page`'s entry.
    for (const locale of [undefined, 'de']) {
      const cache = new FakeCacheApi();
      const ctx = contextFor(
        'https://example.test/page#<x>',
        locale === undefined ? {} : { locale },
      );
      let ran = false;
      await cacheApiMiddleware({ cache })(ctx, () => {
        ran = true;
        ctx.response.json({ link: ctx.request.url });
        return Promise.resolve();
      });
      expect(ran).toBe(true);
      expect(cache.matches).toEqual([]);
      expect(cache.puts).toEqual([]);
      expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
    }
  });

  it('serves URL text that is not in its parsed form uncached, with or without a locale', async () => {
    // Deno hands the handler the request target as sent; the Cache API parses
    // a key before matching, so each of these would share its normalized
    // sibling's entry while the handler reflected its own text.
    const unparsed = [
      'https://example.test/page/./x',
      'https://example.test/page\\x',
      'https://EXAMPLE.test/page',
      'https://example.test/page?q="><b>',
    ];
    for (const url of unparsed) {
      for (const locale of [undefined, 'de']) {
        const cache = new FakeCacheApi();
        const ctx = contextFor(url, locale === undefined ? {} : { locale });
        let ran = false;
        await cacheApiMiddleware({ cache })(ctx, () => {
          ran = true;
          ctx.response.json({ link: ctx.request.url });
          return Promise.resolve();
        });
        expect(ran).toBe(true);
        expect(cache.matches).toEqual([]);
        expect(cache.puts).toEqual([]);
        expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
      }
    }
    // A URL that does not parse at all (the kernel refuses one with a 400
    // before any middleware, so this is the guard's last line, not a path a
    // served request takes).
    const odd = contextFor('https://example.test/page');
    Object.defineProperty(odd.request, 'url', { value: 'not a url' });
    const oddCache = new FakeCacheApi();
    await cacheApiMiddleware({ cache: oddCache })(odd, () => {
      odd.response.json({ ok: true });
      return Promise.resolve();
    });
    expect(oddCache.matches).toEqual([]);
    // Control: the parsed form of the same request is cached.
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/page?q=%22%3E%3Cb%3E', { locale: 'de' });
    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });
    expect(cache.matches).toEqual([
      'https://example.test/page?q=%22%3E%3Cb%3E&setu-cache-locale=de&setu-cache-v=1',
    ]);
  });

  it('keys a tenanted request on its tenant, so two tenants never share an entry', async () => {
    // Pre-fix, the key was the bare URL: tenant A's /dashboard was served to
    // tenant B for the TTL, through a cache `Vary` cannot reach.
    const cache = new FakeCacheApi();
    for (const tenant of ['acme', 'globex']) {
      const ctx = contextFor('https://example.test/dashboard?page=1', { tenant });
      await cacheApiMiddleware({ cache })(ctx, () => {
        ctx.response.json({ tenant });
        return Promise.resolve();
      });
    }
    expect(cache.puts.map((put) => put.key)).toEqual([
      'https://example.test/dashboard?page=1&setu-cache-tenant=acme&setu-cache-v=1',
      'https://example.test/dashboard?page=1&setu-cache-tenant=globex&setu-cache-v=1',
    ]);
  });

  it("appends the tenant before the locale, encoding each, so the last of each name is the request's own", async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/page', { tenant: 'a&b=c', locale: 'de' });
    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });
    expect(cache.matches).toEqual([
      'https://example.test/page?setu-cache-tenant=a%26b%3Dc&setu-cache-locale=de&setu-cache-v=1',
    ]);
  });

  it('serves a request whose tenant id is not well-formed uncached, never a 500', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/page', {
      tenant: JSON.parse('"\\ud800"') as string,
      locale: 'de',
    });
    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });
    expect(cache.matches).toEqual([]);
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
  });

  it('serves a request whose locale is not well-formed uncached, never a 500', async () => {
    // A lone surrogate, as `replaceLocale` may restore from stored data:
    // `encodeURIComponent` throws `URIError` on it.
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/page', {
      locale: JSON.parse('"\\ud800"') as string,
    });
    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });
    expect(cache.matches).toEqual([]);
    expect(cache.puts).toEqual([]);
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
  });

  it('honours a custom key function on BOTH the read and the write', async () => {
    // One implementation, two call sites: a key used only on the read would
    // store under a key nothing ever looks up.
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/a?ignored=1');

    await cacheApiMiddleware({ cache, key: () => 'https://example.test/stable' })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(cache.matches).toEqual(['https://example.test/stable']);
    expect(cache.puts.at(0)?.key).toBe('https://example.test/stable');
  });

  it('stores a BYTE body, copied into an ArrayBuffer-backed view', async () => {
    // `snapshot().body` may be backed by a SharedArrayBuffer, which BodyInit
    // rejects — so the bytes are copied rather than passed straight through.
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/logo.png');
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.header('content-type', 'image/png').send(bytes);
      return Promise.resolve();
    });

    expect(cache.puts).toHaveLength(1);
    const stored = cache.puts[0]?.response as Response;
    expect(stored.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(bytes);
  });

  it('stores a response with no body without throwing', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/empty');

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.send();
      return Promise.resolve();
    });

    expect(cache.puts).toHaveLength(1);
    expect(await cache.puts[0]?.response.text()).toBe('');
  });
});

describe('cacheApiMiddleware — hit', () => {
  it('replays the cached status, headers and body WITHOUT calling next()', async () => {
    // The mandatory short-circuit assertion: a hit must make the handler
    // unreachable, not merely be overwritten by it afterwards.
    const cache = new FakeCacheApi();
    await seed(cache, 'https://example.test/catalog', (ctx) =>
      ctx.response.status(203).header('x-origin', 'edge').json({ items: 2 }),
    );

    // The seeding put above counts, so the write-back assertion below compares
    // against this baseline rather than zero.
    const putsAfterSeeding = cache.puts.length;

    const ctx = contextFor('https://example.test/catalog');
    let handlerRan = false;

    await cacheApiMiddleware({ cache })(ctx, () => {
      handlerRan = true;
      ctx.response.json({ items: 999 });
      return Promise.resolve();
    });

    expect(handlerRan).toBe(false);

    const snapshot = ctx.response.snapshot();
    expect(snapshot.status).toBe(203);
    expect(snapshot.headers.get('X-Cache-Api')).toBe('HIT');
    expect(snapshot.headers.get('x-origin')).toBe('edge');
    expect(snapshot.streaming).toBe(true);
    // Nothing was written back on a hit.
    expect(cache.puts).toHaveLength(putsAfterSeeding);
  });

  it('replays the headers of the handler, and keeps those of the current request', async () => {
    const cache = new FakeCacheApi();
    const outer = (id: string) => (ctx: IRequestContext) => {
      ctx.response
        .header('x-request-id', id)
        .header('content-security-policy', `script-src 'nonce-${id}'`)
        .header('x-outer', 'default')
        .header('vary', 'Accept-Encoding');
    };
    await seed(
      cache,
      'https://example.test/x',
      (ctx) => {
        ctx.response
          .setHeaders({
            connection: 'x-hop',
            'x-hop': '1',
            'transfer-encoding': 'chunked',
            'x-ratelimit-remaining': '3',
            'ratelimit-remaining': '3',
            etag: '"v1"',
            'x-outer': 'changed',
            'server-timing': 'db;dur=5',
          })
          .appendHeader('vary', 'Cookie')
          .text('body');
      },
      outer('first'),
    );
    const ctx = contextFor('https://example.test/x');
    outer('second')(ctx);
    await cacheApiMiddleware({ cache })(ctx, () => Promise.reject(new Error('must not run')));

    const { headers } = ctx.response.snapshot();
    const names = [
      'x-request-id',
      'content-security-policy',
      'x-outer',
      'etag',
      'content-type',
      'x-cache-api',
      'x-hop',
      'transfer-encoding',
      'ratelimit-remaining',
      'server-timing',
      'x-setu-cache-entry',
    ];
    expect(names.map((name) => headers.get(name))).toEqual([
      'second',
      "script-src 'nonce-second'",
      'changed',
      '"v1"',
      'text/plain; charset=utf-8',
      'HIT',
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(headers.get('vary')?.toLowerCase()).toBe('accept-encoding, cookie');
  });

  it('replays an extended Cache-Control once', async () => {
    const cache = new FakeCacheApi();
    const outer = (ctx: IRequestContext) => {
      ctx.response.header('cache-control', 'public');
    };
    await seed(
      cache,
      'https://example.test/x',
      (ctx) => ctx.response.appendHeader('cache-control', 'max-age=60').text('body'),
      outer,
    );
    const ctx = contextFor('https://example.test/x');
    outer(ctx);
    await cacheApiMiddleware({ cache })(ctx, () => Promise.reject(new Error('must not run')));
    expect(ctx.response.snapshot().headers.get('cache-control')).toBe('public, max-age=60');
  });

  it('passes on the age and status the platform adds to a match', async () => {
    const cache = new FakeCacheApi();
    await seed(cache, 'https://example.test/x', (ctx) => ctx.response.text('body'));
    for (const entry of cache.entries.values()) {
      entry.headers.set('age', '12');
      entry.headers.set('cf-cache-status', 'HIT');
    }
    const ctx = contextFor('https://example.test/x');
    await cacheApiMiddleware({ cache })(ctx, () => Promise.resolve());
    const { headers } = ctx.response.snapshot();
    expect([headers.get('age'), headers.get('cf-cache-status')]).toEqual(['12', 'HIT']);
  });

  it.each([
    ['no notes', undefined],
    ['damaged notes', '%7B'],
    ['notes of another shape', encodeURIComponent('{"set":"x","add":[],"vary":null}')],
    ['notes that are not an object', 'null'],
  ])('treats an entry with %s as a miss and replaces it', async (_label, notes) => {
    const cache = new FakeCacheApi();
    const key = 'https://example.test/x?setu-cache-v=1';
    await cache.put(
      key,
      new Response('old', { headers: notes === undefined ? {} : { 'x-setu-cache-entry': notes } }),
    );
    const ctx = contextFor('https://example.test/x');
    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.text('new');
      return Promise.resolve();
    });
    expect(ctx.response.snapshot().body).toBe('new');
    expect(await cache.entries.get(key)?.clone().text()).toBe('new');
  });

  it('ends the response for a cached entry with no body', async () => {
    const cache = new FakeCacheApi();
    await seed(cache, 'https://example.test/none', (ctx) => ctx.response.status(204).send());

    const ctx = contextFor('https://example.test/none');
    await cacheApiMiddleware({ cache })(ctx, () => Promise.resolve());

    const snapshot = ctx.response.snapshot();
    expect(snapshot.status).toBe(204);
    expect(snapshot.streaming).toBe(false);
    expect(snapshot.headers.get('X-Cache-Api')).toBe('HIT');
  });
});

describe('cacheApiMiddleware — skips', () => {
  it('passes through with BYPASS when no cache handle is available', async () => {
    // Composed for several targets: off Workers this must still serve.
    const ctx = contextFor('https://example.test/x');
    let handlerRan = false;

    await cacheApiMiddleware()(ctx, () => {
      handlerRan = true;
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(handlerRan).toBe(true);
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
  });

  it('passes through with BYPASS when the bypass predicate returns true', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x');
    let handlerRan = false;

    await cacheApiMiddleware({ cache, bypass: () => true })(ctx, () => {
      handlerRan = true;
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(handlerRan).toBe(true);
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
    // Neither read nor written — a bypass is not a miss.
    expect(cache.matches).toEqual([]);
    expect(cache.puts).toEqual([]);
  });

  it('receives the context in the bypass predicate', async () => {
    const cache = new FakeCacheApi();
    const seen: string[] = [];
    const ctx = contextFor('https://example.test/private');

    await cacheApiMiddleware({
      cache,
      bypass: (c) => {
        seen.push(c.request.url);
        return false;
      },
    })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(seen).toEqual(['https://example.test/private']);
  });

  it('does NOT store a streaming response, and never reads its body', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/events');
    let cancelled = false;

    // Deliberately never closed, the way a live SSE body behaves. `locked` and
    // `cancel` are the honest probes: a ReadableStream invokes its own `pull`
    // as soon as it is constructed, with no consumer involved, so counting
    // pulls would report "drained" whether the code reads it or not.
    const body = new ReadableStream<Uint8Array>({
      cancel(): void {
        cancelled = true;
      },
    });

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.stream(body);
      return Promise.resolve();
    });

    expect(cache.puts).toEqual([]);
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('MISS');
    // Neither read from nor cancelled — the stream reaches the client intact.
    expect(body.locked).toBe(false);
    expect(cancelled).toBe(false);
  });

  it('does not store a response the platform would refuse', async () => {
    const cache = new FakeCacheApi();

    for (const write of [
      (ctx: IRequestContext) => ctx.response.status(500).json({ error: true }),
      (ctx: IRequestContext) => ctx.response.header('vary', '*').json({ ok: true }),
      (ctx: IRequestContext) => ctx.response.header('set-cookie', 'a=1').json({ ok: true }),
    ]) {
      const ctx = contextFor('https://example.test/x');
      await cacheApiMiddleware({ cache })(ctx, () => {
        write(ctx);
        return Promise.resolve();
      });
      expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('MISS');
    }

    expect(cache.puts).toEqual([]);
  });

  it('does not store a non-GET response', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x', { method: 'POST' });

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(cache.puts).toEqual([]);
  });

  it('never READS the cache for a non-GET request, so a mutation still runs', async () => {
    // The cache key is a URL string, which the Cache API resolves as a GET
    // request. Consulting it for a POST would serve the cached GET body and
    // skip the handler — a mutation silently discarded behind a 200. Reachable
    // whenever the middleware sits on the global pipeline.
    const cache = new FakeCacheApi();
    await seed(cache, 'https://example.test/cart', (ctx) => ctx.response.json({ items: 0 }));
    cache.matches.length = 0;

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const ctx = contextFor('https://example.test/cart', { method });
      let mutationRan = false;

      await cacheApiMiddleware({ cache })(ctx, () => {
        mutationRan = true;
        ctx.response.json({ items: 1 });
        return Promise.resolve();
      });

      expect(mutationRan).toBe(true);
      expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
    }

    // The primed entry was neither read nor overwritten.
    expect(cache.matches).toEqual([]);
    expect(cache.puts).toHaveLength(1);
  });

  it('still serves a GET from the cache after a non-GET passed through', async () => {
    // Guards the fix from being over-broad: the method check must skip only the
    // non-GET request, not disable caching for the route.
    const cache = new FakeCacheApi();
    await seed(cache, 'https://example.test/mixed', (ctx) => ctx.response.json({ v: 1 }));

    const post = contextFor('https://example.test/mixed', { method: 'POST' });
    await cacheApiMiddleware({ cache })(post, () => Promise.resolve());

    const get = contextFor('https://example.test/mixed');
    let handlerRan = false;
    await cacheApiMiddleware({ cache })(get, () => {
      handlerRan = true;
      return Promise.resolve();
    });

    expect(handlerRan).toBe(false);
    expect(get.response.snapshot().headers.get('X-Cache-Api')).toBe('HIT');
  });

  it('honours a widened cacheableStatuses set', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/moved');

    await cacheApiMiddleware({ cache, cacheableStatuses: [200, 301] })(ctx, () => {
      ctx.response.status(301).header('location', '/new').send();
      return Promise.resolve();
    });

    expect(cache.puts).toHaveLength(1);
    expect(cache.puts.at(0)?.response.status).toBe(301);
  });
});

describe('cacheApiMiddleware — ttlSeconds', () => {
  it('adds Cache-Control to the STORED copy only, never the client response', async () => {
    // `snapshot().headers` is the live Headers instance, so mutating it would
    // put the directive on the response the client receives too.
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x');

    await cacheApiMiddleware({ cache, ttlSeconds: 300 })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(cache.puts.at(0)?.response.headers.get('cache-control')).toBe('max-age=300');
    expect(ctx.response.snapshot().headers.has('cache-control')).toBe(false);
  });

  it("leaves an existing Cache-Control alone — the handler's directive wins", async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x');

    await cacheApiMiddleware({ cache, ttlSeconds: 300 })(ctx, () => {
      ctx.response.header('cache-control', 'max-age=30').json({ ok: true });
      return Promise.resolve();
    });

    expect(cache.puts.at(0)?.response.headers.get('cache-control')).toBe('max-age=30');
  });

  it('adds nothing when no ttlSeconds is configured', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x');

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(cache.puts.at(0)?.response.headers.has('cache-control')).toBe(false);
  });
});

describe('cacheApiMiddleware — Expires and Vary', () => {
  it.each(['the handler', 'a middleware before the cache'])(
    'leaves an Expires of %s as the lifetime',
    async (from) => {
      const cache = new FakeCacheApi();
      const ctx = contextFor('https://example.test/x');
      if (from !== 'the handler') ctx.response.header('expires', '0');
      await cacheApiMiddleware({ cache, ttlSeconds: 300 })(ctx, () => {
        if (from === 'the handler') ctx.response.header('expires', '0');
        ctx.response.text('x');
        return Promise.resolve();
      });
      const stored = cache.puts.at(0)?.response.headers;
      expect(stored?.get('expires')).toBe('0');
      expect(stored?.has('cache-control')).toBe(false);
    },
  );

  it('replays an Expires that two components wrote once', async () => {
    const cache = new FakeCacheApi();
    const seen: (string | null)[] = [];
    for (let i = 0; i < 2; i++) {
      const ctx = contextFor('https://example.test/x');
      ctx.response.header('expires', 'A');
      await cacheApiMiddleware({ cache })(ctx, () => {
        ctx.response.appendHeader('expires', 'B').text('x');
        return Promise.resolve();
      });
      seen.push(ctx.response.snapshot().headers.get('expires'));
    }
    expect(cache.puts).toHaveLength(1);
    expect(seen).toEqual(['A, B', 'A, B']);
  });

  const scope = { tenant: 'acme', locale: 'de' };
  const built = (url: string, parts: Partial<typeof scope>) => cacheApiKey({ url, ...parts });
  it.each<[string, boolean, (url: string) => string | undefined, string]>([
    ['the request URL', false, (url) => url, ''],
    ['cacheApiKey', true, (url) => built(url, scope), ''],
    ['cacheApiKey, over another URL', true, () => built('https://k.test/?p=1', scope), ''],
    ['cacheApiKey without the locale', false, (url) => built(url, { tenant: 'acme' }), ''],
    ['cacheApiKey of another tenant', false, (url) => built(url, { ...scope, tenant: 'a' }), ''],
    [
      'the request URL, in which the caller wrote the parameters',
      false,
      (url) => url,
      '?setu-cache-tenant=acme&setu-cache-locale=de&setu-cache-v=1',
    ],
    ...[1, 2, 5].map((times): [string, boolean, (url: string) => string, string] => [
      `made of a query value the caller encoded ${times} times`,
      false,
      () => 'https://k.test/?q=x&setu-cache-tenant=acme&setu-cache-locale=de&setu-cache-v=1',
      `?q=${'x&setu%2Dcache%2Dtenant=acme'.replaceAll('%', `%${'25'.repeat(times - 1)}`)}`,
    ]),
    ['cacheApiKey over a URL with encoded text', true, (url) => built(url, scope), '?q=100%2525'],
  ])('a key that is %s holds tenant and locale: %s', async (_name, holds, key, query) => {
    for (const vary of ['X-Tenant-ID', 'Accept-Language']) {
      const cache = new FakeCacheApi();
      const ctx = contextFor(`https://example.test/x${query}`, scope);
      ctx.request.headers.set('x-tenant-id', 'acme');
      ctx.state.set(TENANT_HEADERS_STATE_KEY, ['x-tenant-id']);
      await cacheApiMiddleware({ cache, key: (made) => key(made.request.url) })(ctx, () => {
        ctx.response.header('vary', vary).text('x');
        return Promise.resolve();
      });
      expect(cache.puts).toHaveLength(holds ? 1 : 0);
    }
  });

  it('skips the cache when the key of the application is undefined', async () => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x');
    await cacheApiMiddleware({ cache, key: () => undefined })(ctx, () => {
      ctx.response.text('x');
      return Promise.resolve();
    });
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('BYPASS');
    expect(cache.puts).toHaveLength(0);
  });

  it.each<[string, string, boolean, readonly string[] | undefined, string | undefined]>([
    ['a tenant header', 'X-Tenant-ID', true, ['x-tenant-id'], 'acme'],
    ['a tenant header without a tenant', 'X-Tenant-ID', false, ['x-tenant-id'], undefined],
    // Only the tenant middleware says so: a caller can send any header with the tenant's name in it.
    ['another header with the same value', 'Accept', false, ['x-tenant-id'], 'acme'],
    ['a tenant header nobody recorded', 'X-Tenant-ID', false, undefined, 'acme'],
    ['a header of credentialHeaders', 'X-Ticket', true, undefined, undefined],
  ])('stores a response varying on %s: %s, %s', async (_, vary, stored, recorded, tenant) => {
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x', tenant === undefined ? {} : { tenant });
    if (tenant !== undefined) {
      ctx.request.headers.set('accept', tenant);
      ctx.request.headers.set('x-tenant-id', tenant);
    }
    if (recorded !== undefined) ctx.state.set(TENANT_HEADERS_STATE_KEY, recorded);
    await cacheApiMiddleware({ cache, credentialHeaders: ['X-Ticket'] })(ctx, () => {
      ctx.response.header('vary', vary).text('x');
      return Promise.resolve();
    });
    expect(cache.puts).toHaveLength(stored ? 1 : 0);
  });

  it('a failing lookup and a failing logger do not fail the request', async () => {
    const cache = new FakeCacheApi();
    cache.match = () => Promise.reject(new TypeError('secret detail'));
    const logger = new RecordingLogger();
    for (const broken of [false, true]) {
      const services = new MockServiceRegistry();
      if (broken) {
        logger.error = () => {
          throw new Error('the logger is broken');
        };
      }
      services.register(CAPABILITIES.LOGGER, logger);
      const ctx = contextFor('https://example.test/x?q=1', { services });
      await cacheApiMiddleware({ cache })(ctx, () => {
        ctx.response.text('answered');
        return Promise.resolve();
      });
      expect(ctx.response.snapshot().body).toBe('answered');
    }
    expect(logger.records).toEqual([
      {
        level: 'error',
        message: 'cloudflare-cache-api: edge cache read failed, the handler answers',
        meta: { path: '/x', error: 'TypeError' },
      },
    ]);
  });
});

describe('cacheApiMiddleware — the write path', () => {
  it('hands the put to waitUntil when the bindings capability is registered', async () => {
    const cache = new FakeCacheApi();
    const sink: Promise<unknown>[] = [];
    const ctx = contextFor('https://example.test/x', { services: registryWithBindings(sink) });

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(sink).toHaveLength(1);
    await Promise.all(sink);
    expect(cache.puts).toHaveLength(1);
  });

  it('does NOT fail the response when an inline cache write rejects', async () => {
    // The response is already produced by the time the write runs, and
    // `Cache.put` rejects for real reasons (oversized body, quota). Letting
    // that propagate turned a good 200 into the kernel's 500.
    const failing: ICacheApi = {
      match: () => Promise.resolve(undefined),
      put: () => Promise.reject(new Error('Response body too large')),
      delete: () => Promise.resolve(false),
    };
    const ctx = contextFor('https://example.test/big');

    await cacheApiMiddleware({ cache: failing })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(ctx.response.snapshot().status).toBe(200);
    expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('MISS');
  });

  it('reports an inline write failure through a registered logger', async () => {
    const failing: ICacheApi = {
      match: () => Promise.resolve(undefined),
      put: () => Promise.reject(new Error('Response body too large')),
      delete: () => Promise.resolve(false),
    };
    const logger = new RecordingLogger();
    const services = new MockServiceRegistry();
    services.register(CAPABILITIES.LOGGER, logger);
    const ctx = contextFor('https://example.test/big', { services });

    await cacheApiMiddleware({ cache: failing })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(logger.messages()).toEqual([
      'cloudflare-cache-api: edge cache write failed, response served uncached',
    ]);
    expect(logger.records.at(0)?.meta).toMatchObject({ error: 'Error' });
  });

  it('logs the request path, never the key with its query string or tenant (M113d D1)', async () => {
    const failing: ICacheApi = {
      match: () => Promise.resolve(undefined),
      put: () => Promise.reject(new Error('quota')),
      delete: () => Promise.resolve(false),
    };
    const logger = new RecordingLogger();
    const services = new MockServiceRegistry();
    services.register(CAPABILITIES.LOGGER, logger);
    const ctx = contextFor('https://example.test/orders?token=canary-secret', {
      services,
      tenant: 'tenant-canary',
    });

    await cacheApiMiddleware({ cache: failing })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    const meta = logger.records.at(0)?.meta;
    expect(meta).toEqual({ path: '/orders', error: 'Error' });
    expect(JSON.stringify(logger.records)).not.toContain('canary');
  });

  it('reports a non-Error rejection by its type', async () => {
    const failing: ICacheApi = {
      match: () => Promise.resolve(undefined),
      put: () => Promise.reject('a bare string'),
      delete: () => Promise.resolve(false),
    };
    const logger = new RecordingLogger();
    const services = new MockServiceRegistry();
    services.register(CAPABILITIES.LOGGER, logger);
    const ctx = contextFor('https://example.test/big', { services });

    await cacheApiMiddleware({ cache: failing })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(logger.records.at(0)?.meta).toMatchObject({ error: 'string' });
  });

  it('stays silent, and still succeeds, when no logger is registered', async () => {
    const failing: ICacheApi = {
      match: () => Promise.resolve(undefined),
      put: () => Promise.reject(new Error('nope')),
      delete: () => Promise.resolve(false),
    };
    const ctx = contextFor('https://example.test/big');

    await expect(
      cacheApiMiddleware({ cache: failing })(ctx, () => {
        ctx.response.json({ ok: true });
        return Promise.resolve();
      }),
    ).resolves.toBeUndefined();
  });

  it('awaits the put inline when the bindings capability is absent', async () => {
    // Without a waitUntil host nothing keeps the promise alive, so abandoning
    // it would silently drop the write.
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x');

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    // Already stored by the time the middleware returned — no awaiting a sink.
    expect(cache.puts).toHaveLength(1);
  });
});

describe('cacheApiMiddleware — the write path with a hostless registry (M113d §3.6)', () => {
  /** A real BindingRegistry built the way CloudflarePlugin builds it. */
  function realRegistry(host: ((promise: Promise<unknown>) => void) | undefined) {
    // Imported here so the marker helpers stay module-internal to the package.
    return (async () => {
      const { BindingRegistry } = await import('../../../src/bindings/binding-registry.ts');
      const { markHostlessRegistry, resolveWaitUntil } =
        await import('../../../src/background/wait-until.ts');
      const registry = new BindingRegistry(
        {},
        {},
        resolveWaitUntil(host, () => undefined),
      );
      if (host === undefined) markHostlessRegistry(registry);
      return registry as unknown as ICloudflareBindings;
    })();
  }

  it('awaits the put itself when the registry has no waitUntil host', async () => {
    const registry = await realRegistry(undefined);
    const services = new MockServiceRegistry();
    services.register(CAPABILITIES.CLOUDFLARE, registry);

    // The put settles only after a tick: if store() handed it to the (no-op)
    // sink and returned, `settled` would still be false when the middleware
    // resolved — the V9-23 empty-body mechanism.
    let settled = false;
    const cache: ICacheApi = {
      match: () => Promise.resolve(undefined),
      put: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        settled = true;
      },
      delete: () => Promise.resolve(false),
    };
    const ctx = contextFor('https://example.test/x', { services });

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(settled).toBe(true);
  });

  it('hands the put to the host when the registry was built with one', async () => {
    const sink: Promise<unknown>[] = [];
    const registry = await realRegistry((promise) => {
      sink.push(promise);
    });
    const services = new MockServiceRegistry();
    services.register(CAPABILITIES.CLOUDFLARE, registry);
    const cache = new FakeCacheApi();
    const ctx = contextFor('https://example.test/x', { services });

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(sink).toHaveLength(1);
    await Promise.all(sink);
    expect(cache.puts).toHaveLength(1);
  });

  it.each([
    ['no bindings capability', 'none'],
    ['a hostless registry', 'hostless'],
    ['a registry with a waitUntil host', 'host'],
  ] as const)(
    'never logs a rejection message that quotes the key, with %s (M113d §10 F1)',
    async (_label, shape) => {
      // A custom cache whose rejection names the key it was given carries the
      // query string and tenant back; only the error class may reach a log.
      const failing: ICacheApi = {
        match: () => Promise.resolve(undefined),
        put: (key) => Promise.reject(new Error(`cannot store ${String(key)}`)),
        delete: () => Promise.resolve(false),
      };
      const logger = new RecordingLogger();
      const services = new MockServiceRegistry();
      services.register(CAPABILITIES.LOGGER, logger);
      const sink: Promise<unknown>[] = [];
      if (shape !== 'none') {
        const { BindingRegistry } = await import('../../../src/bindings/binding-registry.ts');
        const { markHostlessRegistry, resolveWaitUntil } =
          await import('../../../src/background/wait-until.ts');
        const host =
          shape === 'host' ? (p: Promise<unknown>): void => void sink.push(p) : undefined;
        const registry = new BindingRegistry(
          {},
          {},
          resolveWaitUntil(host, () => logger),
        );
        if (host === undefined) markHostlessRegistry(registry);
        services.register(CAPABILITIES.CLOUDFLARE, registry as unknown as ICloudflareBindings);
      }
      const ctx = contextFor('https://example.test/orders?token=canary-secret', {
        services,
        tenant: 'tenant-canary',
      });

      await cacheApiMiddleware({ cache: failing })(ctx, () => {
        ctx.response.json({ ok: true });
        return Promise.resolve();
      });
      await Promise.all(sink);

      expect(logger.records).toHaveLength(1);
      expect(logger.records.at(0)?.meta).toEqual({ path: '/orders', error: 'Error' });
      expect(JSON.stringify(logger.records)).not.toContain('canary');
    },
  );

  it.each([
    ['no bindings capability', false],
    ['replacement bindings with a waitUntil sink', true],
  ] as const)(
    'serves the response and reports once when put throws synchronously, with %s',
    async (_label, withBindings) => {
      // A custom cache may throw from `put` rather than reject; the write is
      // still best-effort, so the 200 stands and nothing is handed to a host.
      const failing: ICacheApi = {
        match: () => Promise.resolve(undefined),
        put: () => {
          throw new TypeError('put threw');
        },
        delete: () => Promise.resolve(false),
      };
      const sink: Promise<unknown>[] = [];
      const services = withBindings ? registryWithBindings(sink) : new MockServiceRegistry();
      const logger = new RecordingLogger();
      services.register(CAPABILITIES.LOGGER, logger);
      const ctx = contextFor('https://example.test/orders', { services });

      await cacheApiMiddleware({ cache: failing })(ctx, () => {
        ctx.response.json({ ok: true });
        return Promise.resolve();
      });

      expect(ctx.response.snapshot().status).toBe(200);
      expect(ctx.response.snapshot().headers.get('X-Cache-Api')).toBe('MISS');
      expect(sink).toHaveLength(0);
      expect(logger.records).toHaveLength(1);
      expect(logger.records.at(0)?.meta).toEqual({ path: '/orders', error: 'TypeError' });
    },
  );

  it('hands the put to replacement bindings that are not in the hostless set', async () => {
    // The existing `bindingsWithWaitUntil` fake is a replacement provider's
    // object: never marked, trusted to carry a sink.
    const sink: Promise<unknown>[] = [];
    const ctx = contextFor('https://example.test/x', { services: registryWithBindings(sink) });
    const cache = new FakeCacheApi();

    await cacheApiMiddleware({ cache })(ctx, () => {
      ctx.response.json({ ok: true });
      return Promise.resolve();
    });

    expect(sink).toHaveLength(1);
  });
});
