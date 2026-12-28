/**
 * Sessions kept in the cache, for requests that run inside a database transaction. Ending a session
 * reaches the other requests of that session at once and survives a rollback, as it does without a
 * transaction.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ICacheService } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getSession, SessionPlugin } from '@setu-ts/session-plugin';

import { CachePlugin } from '../../src/plugin/cache-plugin.ts';
import { DatabasePlugin } from '../../../database-plugin/src/plugin/database-plugin.ts';
import type { IDatabaseService } from '../../../database-plugin/src/interfaces/index.ts';

type Ending = 'commit' | 'rollback';

/** An application whose requests with `x-transaction` run inside one, session commit included. */
async function start(storeCommit: 'changes' | 'snapshot') {
  const running = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  /** Runs inside the transaction, after the response of the request is complete. */
  let beforeEnd = (): Promise<void> => Promise.resolve();
  const app: IKernelApplication = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin(),
      CachePlugin(),
      SessionPlugin({ secret: 's'.repeat(48), store: 'cache', storeCommit }),
    ],
  });
  // Outside the session middleware (260).
  app.middleware.add(
    async (ctx, next) => {
      const ending = ctx.request.headers.get('x-transaction');
      if (ending === null) return await next();
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const undone = new Error('undone');
      try {
        await db.transaction(async () => {
          await next();
          await beforeEnd();
          if (ending === 'rollback') throw undone;
        });
      } catch (error) {
        if (error !== undone) throw error;
      }
    },
    { priority: 200 },
  );
  app.router.post('/sign-in', (ctx) => {
    getSession(ctx).set('user', 'u1');
    return ctx.response.json({});
  });
  app.router.post('/sign-out', (ctx) => {
    getSession(ctx).destroy();
    return ctx.response.json({});
  });
  app.router.post('/new-id', (ctx) => {
    getSession(ctx).regenerate();
    return ctx.response.json({});
  });
  app.router.post('/slow-save', async (ctx) => {
    running.resolve();
    await release.promise;
    getSession(ctx).set('cart', 1);
    return ctx.response.json({});
  });
  app.router.post('/slow-new-id', async (ctx) => {
    running.resolve();
    await release.promise;
    getSession(ctx).regenerate();
    return ctx.response.json({});
  });
  app.router.get('/user', (ctx) =>
    ctx.response.json({ user: getSession(ctx).get('user') ?? null }),
  );
  await app.start();

  const send = (method: string, path: string, cookie?: string, ending?: Ending) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(cookie === undefined ? {} : { cookie }),
          ...(ending === undefined ? {} : { 'x-transaction': ending }),
        },
      }),
    );
  return {
    app,
    running: running.promise,
    release: release.resolve,
    send,
    atTheEnd: (work: () => Promise<void>) => void (beforeEnd = work),
    userOf: async (cookie: string): Promise<unknown> =>
      ((await (await send('GET', '/user', cookie)).json()) as { user: unknown }).user,
  };
}

/** The cookie a response sets, or `undefined` when it sets none or an empty one. */
function cookieOf(response: Response): string | undefined {
  const pair = response.headers.getSetCookie()[0]?.split(';')[0];
  return pair === undefined || pair.endsWith('=') ? undefined : pair;
}

const CASES = (['changes', 'snapshot'] as const).flatMap((storeCommit) =>
  (['commit', 'rollback'] as const).flatMap((ending) =>
    (['/slow-save', '/slow-new-id'] as const).map((other) => [storeCommit, ending, other] as const),
  ),
);

describe('a session in the cache, inside a database transaction', () => {
  it.each(CASES)(
    'ends for a running request too: %s commits, %s, %s',
    async (storeCommit, ending, other) => {
      const { app, running, release, send, atTheEnd, userOf } = await start(storeCommit);
      try {
        const cookie = cookieOf(await send('POST', '/sign-in'))!;
        expect(await userOf(cookie)).toBe('u1');
        const slow = send('POST', other, cookie);
        await running;
        const finish = async (): Promise<string | undefined> => {
          release();
          return cookieOf(await slow);
        };

        let later: string | undefined;
        // The other request ends before the commit, or after the rollback.
        if (ending === 'commit') atTheEnd(async () => void (later = await finish()));
        await send('POST', '/sign-out', cookie, ending);
        if (ending === 'rollback') later = await finish();

        expect(await userOf(cookie)).toBeNull();
        expect(later).toBeUndefined();
      } finally {
        await app.stop();
      }
    },
  );

  it.each(['commit', 'rollback'] as const)(
    'keeps the old id refused after a new one was given: %s',
    async (ending) => {
      const { app, running, release, send, atTheEnd, userOf } = await start('snapshot');
      try {
        const old = cookieOf(await send('POST', '/sign-in'))!;
        const slow = send('POST', '/slow-save', old);
        await running;
        const finish = async (): Promise<void> => {
          release();
          await slow;
        };
        if (ending === 'commit') atTheEnd(finish);
        const renewed = cookieOf(await send('POST', '/new-id', old, ending))!;
        if (ending === 'rollback') await finish();

        expect(await userOf(old)).toBeNull();
        expect(await userOf(renewed)).toBe('u1');
      } finally {
        await app.stop();
      }
    },
  );

  it.each(
    (['changes', 'snapshot'] as const).flatMap((storeCommit) =>
      (['/slow-save', '/slow-new-id'] as const).map((other) => [storeCommit, other] as const),
    ),
  )('stays ended when a transaction clears the cache: %s, %s', async (storeCommit, other) => {
    const { app, running, release, send, userOf } = await start(storeCommit);
    try {
      const cookie = cookieOf(await send('POST', '/sign-in'))!;
      const slow = send('POST', other, cookie);
      await running;
      const cache = app.services.get(CAPABILITIES.CACHE) as ICacheService;
      // The cache is emptied now, and again when the transaction ends.
      await app.services.get<IDatabaseService>(CAPABILITIES.DATABASE).transaction(async () => {
        await cache.clear();
        await send('POST', '/sign-in');
        await send('POST', '/sign-out', cookie);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      release();
      const later = cookieOf(await slow);

      expect(later).toBeUndefined();
      expect(await userOf(cookie)).toBeNull();
    } finally {
      await app.stop();
    }
  });
});
