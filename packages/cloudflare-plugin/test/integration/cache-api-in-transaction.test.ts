import { WorkersResponse } from '../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * The edge-cache middleware and a database transaction opened by a middleware
 * in front of it.
 *
 * The rule: when a transaction is already open as the request reaches
 * `cacheApiMiddleware`, the response is not stored — the transaction can still
 * be undone after the response was produced, and a stored copy would outlive
 * that undo. One warning names the mis-ordering. Reading a stored entry and
 * replaying a hit are untouched, as are BYPASS (non-GET, no cache handle).
 *
 * The database side is REAL: a kernel application over `RuntimePlugin` and the
 * real `DatabasePlugin()` (memory), whose `transaction-scope` service is the
 * very object the middleware consults. Driven through `app.fetch`, as the
 * neighbouring `cache-api-middleware` integration test is: a HIT is replayed
 * with `IResponse.stream`, which `inject()` cannot read.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IApplication,
  ILogger,
  IPlugin,
  IPluginContext,
  IRequestContext,
  MiddlewareFunction,
  RouteHandler,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';

import { cacheApiMiddleware } from '../../src/index.ts';
import { cacheApiKey } from '../../src/cache-api/cache-api-key.ts';
import { FakeCacheApi, RecordingLogger } from '../fakes.ts';

/** Drives one GET through the application's fetch entry. */
function get(app: IApplication, path: string): Promise<Response> {
  return app.fetch(new Request(`https://worker.test${path}`));
}

/** Drives one POST through the application's fetch entry. */
function post(app: IApplication, path: string): Promise<Response> {
  return app.fetch(new Request(`https://worker.test${path}`, { method: 'POST' }));
}

/** A plugin providing the recording logger, so the warnings can be asserted. */
function loggerPlugin(logger: ILogger): IPlugin {
  return {
    name: 'recording-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

/**
 * The middleware standing IN FRONT of the cache — the mis-ordered shape this
 * whole file is about: it opens ONE database transaction around the rest of
 * the chain, so the handler answers inside it. In the `rollback` mode the
 * callback throws after `next()` resolved — the response already exists by
 * then — so the transaction is undone while a 200 still leaves the
 * application.
 */
function transactionAroundNext(mode: 'commit' | 'rollback'): MiddlewareFunction {
  return async (ctx, next) => {
    const db: IDatabaseService = ctx.services.get(CAPABILITIES.DATABASE);
    await db
      .transaction(async (): Promise<void> => {
        await next();
        if (mode === 'rollback') {
          throw new Error('undo the transaction after the response was produced');
        }
      })
      .catch((): void => {
        // Deliberate: the transaction was undone after the response was
        // produced, and that undo must not replace the response the client
        // is about to receive.
      });
  };
}

/**
 * The middleware whose transaction ends while an asynchronous `bypass` or
 * `key` still answers: `next()` STARTS inside the transaction — the cache
 * middleware reads its flag while the transaction is open — but is not
 * awaited, so the transaction commits as soon as the callback returns, while
 * the stage still waits on the gate. The stage is released only after the
 * commit, and the rest of the chain completes outside the transaction.
 */
function transactionThatEndsWhile(release: () => void): MiddlewareFunction {
  return async (ctx, next) => {
    const db: IDatabaseService = ctx.services.get(CAPABILITIES.DATABASE);
    const chain = Promise.withResolvers<void>();
    await db.transaction((): Promise<void> => {
      void next().then(
        () => chain.resolve(),
        (error: unknown) => chain.reject(error),
      );
      // Not awaited: the transaction commits as soon as this promise
      // resolves, while the stage in front of the handler still waits.
      return Promise.resolve();
    });
    release();
    await chain.promise;
  };
}

describe('cacheApiMiddleware with a database transaction open', () => {
  it('a transaction opened in front of the cache and rolled back stores nothing, and the next request without a transaction runs the handler again', async () => {
    const cache = new FakeCacheApi();
    const app = createApplication({ plugins: [RuntimePlugin(), DatabasePlugin()] });
    let handlerCalls = 0;
    const handler: RouteHandler = (ctx) => {
      handlerCalls += 1;
      return ctx.response.json({ call: handlerCalls });
    };
    const key = (): string => 'https://worker.test/catalog';
    app.router.get('/in-transaction', {
      handler,
      middleware: [transactionAroundNext('rollback'), cacheApiMiddleware({ cache, key })],
    });
    app.router.get('/plain', { handler, middleware: [cacheApiMiddleware({ cache, key })] });

    await app.start();
    try {
      const undone = await get(app, '/in-transaction');
      expect(undone.status).toBe(200);
      expect(undone.headers.get('x-cache-api')).toBe('MISS');
      expect(await undone.json()).toEqual({ call: 1 });
      // Nothing was stored, although the response was a storable 200: the
      // transaction around it was undone after the response was produced.
      expect(cache.puts).toEqual([]);

      // The next request, with no transaction open, runs the handler again
      // and gets its own answer — never the rolled-back request's.
      const following = await get(app, '/plain');
      expect(following.headers.get('x-cache-api')).toBe('MISS');
      expect(await following.json()).toEqual({ call: 2 });
      expect(handlerCalls).toBe(2);
    } finally {
      await app.stop();
    }
  });

  it('a transaction opened in front of the cache and committed stores nothing either', async () => {
    const cache = new FakeCacheApi();
    const app = createApplication({ plugins: [RuntimePlugin(), DatabasePlugin()] });
    let handlerCalls = 0;
    const handler: RouteHandler = (ctx) => {
      handlerCalls += 1;
      return ctx.response.json({ call: handlerCalls });
    };
    const key = (): string => 'https://worker.test/catalog';
    app.router.get('/in-transaction', {
      handler,
      middleware: [transactionAroundNext('commit'), cacheApiMiddleware({ cache, key })],
    });
    app.router.get('/plain', { handler, middleware: [cacheApiMiddleware({ cache, key })] });

    await app.start();
    try {
      const committed = await get(app, '/in-transaction');
      expect(committed.status).toBe(200);
      expect(committed.headers.get('x-cache-api')).toBe('MISS');
      expect(await committed.json()).toEqual({ call: 1 });
      // A commit does not change the rule: the response was produced inside
      // the transaction, so it is not stored.
      expect(cache.puts).toEqual([]);

      const following = await get(app, '/plain');
      expect(following.headers.get('x-cache-api')).toBe('MISS');
      expect(await following.json()).toEqual({ call: 2 });
      expect(handlerCalls).toBe(2);
    } finally {
      await app.stop();
    }
  });

  it.each(['bypass', 'key'] as const)(
    'the transaction ends while an asynchronous %s answers: nothing is put',
    async (stage) => {
      const cache = new FakeCacheApi();
      const app = createApplication({ plugins: [RuntimePlugin(), DatabasePlugin()] });
      const gate = Promise.withResolvers<void>();
      let handlerCalls = 0;
      // The flag is read BEFORE this stage answers — the stage parks until the
      // transaction has ended, and the answer must not put the flag behind it.
      const cacheMiddleware = cacheApiMiddleware({
        cache,
        ...(stage === 'bypass'
          ? {
              bypass: async (): Promise<boolean> => {
                await gate.promise;
                return false;
              },
            }
          : {
              key: async (ctx: IRequestContext): Promise<string | undefined> => {
                await gate.promise;
                return cacheApiKey({ url: ctx.request.url });
              },
            }),
      });
      app.router.get('/catalog', {
        handler: (ctx) => {
          handlerCalls += 1;
          return ctx.response.json({ call: handlerCalls });
        },
        middleware: [transactionThatEndsWhile(() => gate.resolve()), cacheMiddleware],
      });

      await app.start();
      try {
        const response = await get(app, '/catalog');
        expect(response.status).toBe(200);
        expect(response.headers.get('x-cache-api')).toBe('MISS');
        expect(cache.puts).toEqual([]);
        expect(handlerCalls).toBe(1);
      } finally {
        await app.stop();
      }
    },
  );

  it('with no transaction open and the database plugin registered, the response is stored and the next request is a HIT', async () => {
    const cache = new FakeCacheApi();
    const app = createApplication({ plugins: [RuntimePlugin(), DatabasePlugin()] });
    let handlerCalls = 0;
    app.router.get('/catalog', {
      handler: (ctx) => {
        handlerCalls += 1;
        return ctx.response.json({ items: ['a', 'b'] });
      },
      middleware: [cacheApiMiddleware({ cache })],
    });

    await app.start();
    try {
      const first = await get(app, '/catalog');
      expect(first.headers.get('x-cache-api')).toBe('MISS');
      expect(await first.json()).toEqual({ items: ['a', 'b'] });
      expect(cache.puts).toHaveLength(1);

      const second = await get(app, '/catalog');
      expect(second.headers.get('x-cache-api')).toBe('HIT');
      expect(await second.json()).toEqual({ items: ['a', 'b'] });
      expect(handlerCalls).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('with no database plugin, the response is stored as before', async () => {
    const cache = new FakeCacheApi();
    const app = createApplication({ plugins: [RuntimePlugin()] });
    let handlerCalls = 0;
    app.router.get('/catalog', {
      handler: (ctx) => {
        handlerCalls += 1;
        return ctx.response.json({ ok: true });
      },
      middleware: [cacheApiMiddleware({ cache })],
    });

    await app.start();
    try {
      const first = await get(app, '/catalog');
      expect(first.headers.get('x-cache-api')).toBe('MISS');
      expect(cache.puts).toHaveLength(1);

      const second = await get(app, '/catalog');
      expect(second.headers.get('x-cache-api')).toBe('HIT');
      expect(handlerCalls).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('an entry stored earlier is replayed as a HIT inside a transaction', async () => {
    const cache = new FakeCacheApi();
    const app = createApplication({ plugins: [RuntimePlugin(), DatabasePlugin()] });
    let handlerCalls = 0;
    const handler: RouteHandler = (ctx) => {
      handlerCalls += 1;
      return ctx.response.json({ call: handlerCalls });
    };
    const key = (): string => 'https://worker.test/catalog';
    app.router.get('/plain', { handler, middleware: [cacheApiMiddleware({ cache, key })] });
    app.router.get('/in-transaction', {
      handler,
      middleware: [transactionAroundNext('commit'), cacheApiMiddleware({ cache, key })],
    });

    await app.start();
    try {
      const stored = await get(app, '/plain');
      expect(stored.headers.get('x-cache-api')).toBe('MISS');
      expect(cache.puts).toHaveLength(1);

      // Reading a stored entry and replaying a hit are untouched by the rule:
      // the transaction around this request never reaches the store path.
      const inside = await get(app, '/in-transaction');
      expect(inside.headers.get('x-cache-api')).toBe('HIT');
      expect(await inside.json()).toEqual({ call: 1 });
      expect(handlerCalls).toBe(1);
      expect(cache.puts).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('stores the response when the cache is in front of the middleware that opens the transaction', async () => {
    const cache = new FakeCacheApi();
    const app = createApplication({ plugins: [RuntimePlugin(), DatabasePlugin()] });
    app.router.get('/catalog', {
      handler: (ctx) => ctx.response.json({ ok: true }),
      middleware: [cacheApiMiddleware({ cache }), transactionAroundNext('commit')],
    });
    await app.start();
    try {
      await get(app, '/catalog');
      expect(cache.puts).toHaveLength(1);
      expect((await get(app, '/catalog')).headers.get('x-cache-api')).toBe('HIT');
    } finally {
      await app.stop();
    }
  });

  it.each([
    ['beside a default one is seen', [DatabasePlugin(), DatabasePlugin({ name: 'reports' })], 0],
    ['without a default one is not seen', [DatabasePlugin({ name: 'reports' })], 1],
  ])('a transaction of a named database %s', async (_title, databases, puts) => {
    const cache = new FakeCacheApi();
    const app = createApplication({ plugins: [RuntimePlugin(), ...databases] });
    app.router.get('/catalog', {
      handler: (ctx) => ctx.response.json({ ok: true }),
      middleware: [
        async (ctx, next) => {
          const db = ctx.services.get<IDatabaseService>('database.reports');
          await db.transaction(async () => await next());
        },
        cacheApiMiddleware({ cache }),
      ],
    });
    await app.start();
    try {
      await get(app, '/catalog');
      expect(cache.puts).toHaveLength(puts);
    } finally {
      await app.stop();
    }
  });

  it('three requests inside transactions write exactly one warning, and it names cacheApiMiddleware', async () => {
    const logger = new RecordingLogger();
    const cache = new FakeCacheApi();
    const app = createApplication({
      plugins: [RuntimePlugin(), loggerPlugin(logger), DatabasePlugin()],
    });
    app.router.get('/catalog', {
      handler: (ctx) => ctx.response.json({ ok: true }),
      middleware: [transactionAroundNext('commit'), cacheApiMiddleware({ cache })],
    });

    await app.start();
    try {
      for (let i = 0; i < 3; i++) {
        const response = await get(app, '/catalog');
        expect(response.headers.get('x-cache-api')).toBe('MISS');
      }
      const warnings = logger.records.filter((record) => record.level === 'warn');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain('cloudflare-cache-api: ');
      expect(warnings[0]?.message).toContain('cacheApiMiddleware');
      expect(warnings[0]?.message).toContain('transaction');
      // And nothing was stored on any of the three requests.
      expect(cache.puts).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  it('a POST, or a request with no cache handle, inside a transaction is a BYPASS with no warning', async () => {
    const logger = new RecordingLogger();
    const cache = new FakeCacheApi();
    const app = createApplication({
      plugins: [RuntimePlugin(), loggerPlugin(logger), DatabasePlugin()],
    });
    app.router.post('/submit', {
      handler: (ctx) => ctx.response.json({ ok: true }),
      middleware: [transactionAroundNext('commit'), cacheApiMiddleware({ cache })],
    });
    // No cache option, and no `caches.default` off Workers: no cache handle.
    app.router.get('/plain', {
      handler: (ctx) => ctx.response.json({ ok: true }),
      middleware: [transactionAroundNext('commit'), cacheApiMiddleware()],
    });

    await app.start();
    try {
      const submitted = await post(app, '/submit');
      expect(submitted.status).toBe(200);
      expect(submitted.headers.get('x-cache-api')).toBe('BYPASS');

      const plain = await get(app, '/plain');
      expect(plain.status).toBe(200);
      expect(plain.headers.get('x-cache-api')).toBe('BYPASS');

      // Neither case reads the transaction state, and neither warns.
      expect(logger.records.filter((record) => record.level === 'warn')).toEqual([]);
      expect(cache.matches).toEqual([]);
      expect(cache.puts).toEqual([]);
    } finally {
      await app.stop();
    }
  });
});
