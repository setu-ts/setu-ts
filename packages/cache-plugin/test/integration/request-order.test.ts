/**
 * The order of cache work that follows a transaction, driven through a real
 * application: the memory database, the cache over a store whose writes the
 * test holds, and the runtime of each platform.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ICacheStore } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CachePlugin } from '../../src/plugin/cache-plugin.ts';
import { DatabasePlugin } from '../../../database-plugin/src/plugin/database-plugin.ts';
import type { IDatabaseService } from '../../../database-plugin/src/interfaces/index.ts';

/** A store over a map; a `set` of a held value waits for the test. */
class HeldStore implements ICacheStore {
  readonly values = new Map<string, unknown>();
  /** Every `set` that reached the store, in call order. */
  readonly started: unknown[] = [];
  readonly held = new Map<unknown, PromiseWithResolvers<void>>();

  hold(value: unknown): void {
    this.held.set(value, Promise.withResolvers<void>());
  }

  release(value: unknown): void {
    this.held.get(value)?.resolve();
  }

  get<T>(key: string): Promise<T | null> {
    return Promise.resolve((this.values.get(key) as T | undefined) ?? null);
  }

  async set<T>(key: string, value: T): Promise<void> {
    this.started.push(value);
    await this.held.get(value)?.promise;
    this.values.set(key, value);
  }

  delete(key: string): Promise<boolean> {
    return Promise.resolve(this.values.delete(key));
  }

  has(key: string): Promise<boolean> {
    return Promise.resolve(this.values.has(key));
  }

  clear(): Promise<void> {
    this.values.clear();
    return Promise.resolve();
  }
}

type Platform = 'cloudflare-workers' | 'node';

/** An application whose `GET /set?key=…&value=…` sets or deletes in one transaction per value. */
async function start(platform: Platform) {
  const store = new HeldStore();
  const app = createApplication({
    plugins: [
      RuntimePlugin({ platform }),
      DatabasePlugin(),
      CachePlugin({ store: 'custom', options: { store } }),
    ],
  });
  app.router.get('/set', async (ctx) => {
    const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const cache = ctx.services.get<ICacheStore>(CAPABILITIES.CACHE);
    const query = new URL(ctx.request.url).searchParams;
    const key = query.get('key')!;
    for (const value of query.getAll('value')) {
      await db.transaction(async () => {
        await (value === 'gone' ? cache.delete(key) : cache.set(key, value));
      });
    }
    return ctx.response.text('done');
  });
  await app.start();
  const set = async (key: string, ...values: string[]): Promise<void> => {
    const query = new URLSearchParams([['key', key], ...values.map((value) => ['value', value])]);
    const answer = await app.inject({ method: 'GET', url: `http://localhost/set?${query}` });
    expect(answer.body).toBe('done');
  };
  return { app, store, set };
}

/** Lets every started chain of promises finish. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
}

describe.each<Platform>(['cloudflare-workers', 'node'])(
  'two transactions of one request on %s',
  (platform) => {
    it('keep the newer value when the first write is slow', async () => {
      const { app, store, set } = await start(platform);
      store.hold('old');
      await set('k', 'old', 'new');
      await settle();
      expect(store.started).toEqual(['old']);
      store.release('old');
      await settle();
      expect([...store.values.values()]).toEqual(['new']);
      await app.stop();
    });

    it('keep the deletion when the write before it is slow', async () => {
      const { app, store, set } = await start(platform);
      store.hold('old');
      await set('k', 'old', 'gone');
      await settle();
      store.release('old');
      await settle();
      expect([...store.values.values()]).toEqual([]);
      await app.stop();
    });
  },
);

describe('the work of two requests', () => {
  it('does not wait for each other on Cloudflare Workers', async () => {
    const { app, store, set } = await start('cloudflare-workers');
    store.hold('never');
    await set('a', 'never', 'after');
    await set('b', 'other');
    await settle();
    // The first request's own second write still waits; the other request's does not.
    expect(store.started).toEqual(['never', 'other']);
    expect([...store.values.values()]).toEqual(['other']);
    store.release('never');
    await app.stop();
  });

  it('runs in one line on Node', async () => {
    const { app, store, set } = await start('node');
    store.hold('slow');
    await set('a', 'slow');
    await set('b', 'other');
    await settle();
    expect(store.started).toEqual(['slow']);
    store.release('slow');
    await settle();
    expect(store.started).toEqual(['slow', 'other']);
    await app.stop();
  });
});

describe('the middleware that carries the request', () => {
  it.each<[Platform, string[]]>([
    ['cloudflare-workers', ['cache-plugin-request', 'cache-plugin.pages-request']],
    ['node', []],
  ])('is added per instance on %s: %j', async (platform, names) => {
    const app = createApplication({
      plugins: [RuntimePlugin({ platform }), CachePlugin(), CachePlugin({ name: 'pages' })],
    });
    const added: (string | undefined)[] = [];
    const add = app.middleware.add.bind(app.middleware);
    app.middleware.add = (middleware, options) => {
      added.push(options?.name);
      return add(middleware, options);
    };
    await app.start();
    expect(added.filter((name) => name?.includes('cache'))).toEqual(names);
    await app.stop();
  });
});
