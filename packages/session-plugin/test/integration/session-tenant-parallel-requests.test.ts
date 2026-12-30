/**
 * Integration test — two overlapping requests under two tenants on one stored session that has no
 * tenant yet, through a real kernel app. The request that saves first ties the session to its
 * tenant; the later one must not move it.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { ILogger, IRequestContext, ISession, SessionData } from '@setu-ts/common';
import { CAPABILITIES, replaceTenant, SESSION_TENANT_BINDING_KEY } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';

import { getSession, SessionPlugin } from '../../src/index.ts';

const SECRET = 'x'.repeat(32);
const OTHER_TENANT =
  'session commit refused: another request tied the session to a different tenant';

type Change = (session: ISession, ctx: IRequestContext) => void;
type App = Awaited<ReturnType<typeof setup>>;

let running: { stop(): Promise<void> } | undefined;
afterEach(async () => {
  await running?.stop();
  running = undefined;
});

/** Starts an app whose `/late` request loads the session, then waits for `release()`. */
async function setup(
  late: Change,
  options: { storeCommit: 'changes' | 'snapshot'; tenantBinding?: boolean; rolling?: boolean },
) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let loaded = () => {};
  const isLoaded = new Promise<void>((resolve) => (loaded = resolve));
  const debug: string[] = [];
  const logger = {
    debug: (message: string) => debug.push(message),
    info() {},
    warn() {},
    error() {},
    fatal() {},
    trace() {},
  } as unknown as ILogger;

  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      {
        name: 'recording-logger',
        version: '1.0.0',
        provides: [CAPABILITIES.LOGGER],
        register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
      },
      MultiTenancyPlugin({ resolver: 'header' }),
      SessionPlugin({ secret: SECRET, store: 'memory', ...options }),
    ],
  });
  app.router.get('/start', (ctx) => {
    getSession(ctx).set('cart', 1);
    return ctx.response.text('ok');
  });
  app.router.get('/first', (ctx) => {
    getSession(ctx).set('first', 'acme data');
    // Without tenant binding the key is ordinary data, so a test can see that it is left alone.
    if (options.tenantBinding === false) getSession(ctx).set(SESSION_TENANT_BINDING_KEY, 'acme');
    return ctx.response.text('ok');
  });
  app.router.get('/late', async (ctx) => {
    late(getSession(ctx), ctx);
    loaded();
    await released;
    return ctx.response.text('ok');
  });
  app.router.get('/read', (ctx) => ctx.response.json(getSession(ctx).toJSON()));
  await app.start();
  running = app;

  const get = async (path: string, cookie?: string, tenant?: string) => {
    const response = await app.inject({
      method: 'GET',
      url: `http://localhost${path}`,
      headers: {
        ...(cookie === undefined ? {} : { cookie }),
        ...(tenant === undefined ? {} : { 'x-tenant-id': tenant }),
      },
    });
    return {
      status: response.statusCode,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
      json: () => response.json<Record<string, unknown>>(),
      data: (): SessionData => {
        const { __setu_tenant: _tenant, ...own } = response.json<Record<string, unknown>>();
        return own;
      },
    };
  };
  return { get, release: () => release(), isLoaded, debug };
}

/** Runs `/first` under `acme` while `/late` holds the session it loaded, under `tenant`. */
async function overlap(app: App, tenant: string | undefined) {
  const cookie = (await app.get('/start')).cookie!;
  const pending = app.get('/late', cookie, tenant);
  await app.isLoaded;
  expect((await app.get('/first', cookie, 'acme')).cookie).toBeDefined();
  app.release();
  return { cookie, late: await pending };
}

const ACME_ONLY = { cart: 1, first: 'acme data' };

describe.each(['changes', 'snapshot'] as const)(
  "parallel requests under two tenants, storeCommit: '%s'",
  (storeCommit) => {
    it('keeps the session with the tenant that was saved first', async () => {
      const app = await setup((s) => s.set('late', 'globex data'), { storeCommit });
      const { cookie, late } = await overlap(app, 'globex');

      expect(late.status).toBe(200);
      expect(late.cookie).toBeUndefined();
      expect(app.debug).toEqual([OTHER_TENANT]);
      expect((await app.get('/read', cookie, 'acme')).data()).toEqual(ACME_ONLY);
      expect((await app.get('/read', cookie, 'globex')).status).toBe(403);
    });

    it('saves a later request of the same tenant', async () => {
      const app = await setup((s) => s.set('late', 'acme too'), { storeCommit });
      const { cookie, late } = await overlap(app, 'acme');

      expect(late.cookie).toBeDefined();
      expect(app.debug).toEqual([]);
      const { data } = await app.get('/read', cookie, 'acme');
      expect(data()).toEqual(
        storeCommit === 'changes'
          ? { ...ACME_ONLY, late: 'acme too' }
          : { cart: 1, late: 'acme too' },
      );
      expect((await app.get('/read', cookie, 'globex')).status).toBe(403);
    });

    it('saves a later request that has no tenant', async () => {
      const app = await setup((s) => s.set('late', 'no tenant'), { storeCommit });
      const { cookie, late } = await overlap(app, undefined);

      expect(late.cookie).toBeDefined();
      expect(app.debug).toEqual([]);
      expect((await app.get('/read', cookie)).data()).toEqual(
        storeCommit === 'changes'
          ? { ...ACME_ONLY, late: 'no tenant' }
          : { cart: 1, late: 'no tenant' },
      );
      expect((await app.get('/read', cookie, 'globex')).status).toBe(403);
    });

    it.each<[string, Change, SessionData, merged?: boolean]>([
      ['a new value', (s) => s.set('late', 1), { cart: 1, late: 1 }, true],
      [
        'clear() and a new value',
        (s) => {
          s.clear();
          s.set('late', 1);
        },
        { late: 1 },
      ],
      ['regenerate()', (s) => s.regenerate(), { cart: 1 }],
      ['setPersistence()', (s) => s.setPersistence!('browser'), { cart: 1 }],
      [
        'clear(), regenerate() and a new value',
        (s) => {
          s.clear();
          s.regenerate();
          s.set('late', 1);
        },
        { late: 1 },
      ],
      ['a refresh', () => {}, { cart: 1 }, true],
    ])(
      'keeps the stored tenant when a request without one saves %s',
      async (_name, change, own, merged) => {
        const app = await setup(change, { storeCommit, rolling: true });
        const { late } = await overlap(app, undefined);

        expect(late.cookie).toBeDefined();
        expect((await app.get('/read', late.cookie, 'globex')).status).toBe(403);
        expect((await app.get('/read', late.cookie, 'acme')).data()).toEqual(
          merged && storeCommit === 'changes' ? { ...ACME_ONLY, ...own } : own,
        );
      },
    );

    it('drops the tenant with clear() when no other request saved it', async () => {
      const app = await setup(
        (s) => {
          s.clear();
          s.set('late', 1);
        },
        { storeCommit },
      );
      const start = (await app.get('/start', undefined, 'acme')).cookie!;
      app.release();
      const late = await app.get('/late', start);
      expect((await app.get('/read', late.cookie, 'globex')).data()).toEqual({ late: 1 });
    });

    it.each<[string, Change]>([
      ['clear()', (s) => s.clear()],
      [
        'clear() and regenerate()',
        (s) => {
          s.clear();
          s.regenerate();
        },
      ],
    ])('leaves no tenant after a request without one signs out by %s', async (_name, signOut) => {
      const app = await setup(signOut, { storeCommit });
      const { cookie, late } = await overlap(app, undefined);

      for (const used of [cookie, late.cookie!]) {
        const read = await app.get('/read', used, 'globex');
        expect([read.status, read.data()]).toEqual([200, {}]);
      }
    });

    it('does not carry the key over with tenantBinding: false', async () => {
      const app = await setup(
        (s) => {
          s.clear();
          s.set('late', 1);
        },
        { storeCommit, tenantBinding: false },
      );
      const { late } = await overlap(app, undefined);
      expect((await app.get('/read', late.cookie)).json()).toEqual({ late: 1 });
    });

    it.each<[string, Change]>([
      ['clear()', (s) => s.clear()],
      [
        'clear() and regenerate()',
        (s) => {
          s.clear();
          s.regenerate();
        },
      ],
      ['destroy()', (s) => s.destroy()],
    ])('ends the session when the later request signs out by %s', async (_name, signOut) => {
      const app = await setup(signOut, { storeCommit });
      const { cookie, late } = await overlap(app, 'globex');

      expect(late.cookie).toBeDefined();
      expect(app.debug).toEqual([]);
      for (const used of [cookie, late.cookie!]) {
        for (const tenant of ['acme', 'globex']) {
          const read = await app.get('/read', used, tenant);
          expect([read.status, read.data()]).toEqual([200, {}]);
        }
      }
    });

    it.each<[string, Change]>([
      ['regenerate()', (s) => s.regenerate()],
      ['setPersistence()', (s) => s.setPersistence!('browser')],
      ['clear()', (s) => s.clear()],
    ])('saves nothing after %s and a new value, and ends the old session', async (_name, end) => {
      const app = await setup(
        (s) => {
          end(s, undefined as never);
          s.set('late', 'globex data');
        },
        { storeCommit },
      );
      const { cookie, late } = await overlap(app, 'globex');

      expect(late.cookie).toBeUndefined();
      expect(app.debug).toEqual([OTHER_TENANT]);
      for (const tenant of ['acme', 'globex']) {
        const read = await app.get('/read', cookie, tenant);
        expect([read.status, read.data()]).toEqual([200, {}]);
      }
    });

    it('does not compare with tenantBinding: false', async () => {
      const app = await setup((s) => s.set('late', 'globex data'), {
        storeCommit,
        tenantBinding: false,
      });
      const { cookie, late } = await overlap(app, 'globex');

      expect(late.cookie).toBeDefined();
      expect(app.debug).toEqual([]);
      expect((await app.get('/read', cookie, 'globex')).data()).toMatchObject({
        late: 'globex data',
      });
    });

    it('still saves on its own session when a handler sets another tenant', async () => {
      const app = await setup(
        (s, ctx) => {
          s.set('late', 'kept');
          replaceTenant(ctx.request, { id: 'globex' });
        },
        { storeCommit },
      );
      const start = (await app.get('/start', undefined, 'acme')).cookie!;
      app.release();
      expect((await app.get('/late', start, 'acme')).cookie).toBeDefined();
      expect(app.debug).toEqual([]);
      expect((await app.get('/read', start, 'acme')).data()).toEqual({ cart: 1, late: 'kept' });
    });
  },
);
