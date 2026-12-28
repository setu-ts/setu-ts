/**
 * A sign-out whose cookie names an id that a `regenerate()` replaced before the request arrived also
 * ends the session it was replaced with, and nobody else's.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { IRequestContext, ISession, ISessionStore, SessionData } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

import { csrfFormMiddleware, getSession, SessionPlugin } from '../../src/index.ts';
import type { SessionPluginOptions } from '../../src/options.ts';

/** A store that counts its calls and can fail to read links. */
class RecordingStore implements ISessionStore {
  readonly rows = new Map<string, SessionData>();
  readonly reads: string[] = [];
  readonly writes: string[] = [];
  linkFault: Error | undefined;

  read(id: string): Promise<SessionData | null> {
    this.reads.push(id);
    if (this.linkFault !== undefined && id.startsWith('successor:')) {
      return Promise.reject(this.linkFault);
    }
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  write(id: string, data: SessionData): Promise<void> {
    this.writes.push(id);
    this.rows.set(id, data);
    return Promise.resolve();
  }

  destroy(id: string): Promise<boolean> {
    return Promise.resolve(this.rows.delete(id));
  }

  /** Forgets the calls so far. */
  reset(): void {
    this.reads.length = 0;
    this.writes.length = 0;
  }
}

const SIGN_OUTS: Record<string, (session: ISession) => void> = {
  destroy: (session) => session.destroy(),
  clear: (session) => session.clear(),
  'clear-regenerate': (session) => {
    session.clear();
    session.regenerate();
  },
};

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function serve(options: Partial<SessionPluginOptions> = {}, csrf = false) {
  const store = new RecordingStore();
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      SessionPlugin({ secret: 'x'.repeat(48), store, ...options } as SessionPluginOptions),
    ],
  });
  if (csrf) app.middleware.add(csrfFormMiddleware(), { priority: 325 });
  const act = (path: string, run: (session: ISession) => void) =>
    app.router.get(path, (ctx: IRequestContext) => {
      const session = getSession(ctx);
      run(session);
      return ctx.response.json({ user: session.get('user') ?? null });
    });
  act('/in', (session) => session.set('user', 'u1'));
  act('/renew', (session) => session.regenerate());
  act('/me', () => {});
  act('/use-up', (session) => {
    session.set('once', 1);
    session.delete('once');
  });
  for (const [name, run] of Object.entries(SIGN_OUTS)) act(`/out/${name}`, run);
  app.router.get('/out/failing', (ctx) => {
    SIGN_OUTS['clear-regenerate']!(getSession(ctx));
    throw new Error('the page failed');
  });
  app.router.get('/headers-only', async (ctx) => {
    const view = await ctx.services.get(CAPABILITIES.SESSION).fromHeaders(ctx.request.headers);
    return ctx.response.json({ view });
  });
  app.router.post('/logout', (ctx) => {
    getSession(ctx).destroy();
    return ctx.response.json({});
  });
  await app.start();
  stops.push(() => app.stop());

  const go = async (path: string, cookie = '', method: 'GET' | 'POST' = 'GET') => {
    const response = await app.inject({
      method,
      url: `http://localhost${path}`,
      headers: cookie === '' ? {} : { cookie },
    });
    const set = new Headers(response.headers).get('set-cookie') ?? '';
    return { status: response.statusCode, set, cookie: set.split(';')[0]!, response };
  };
  const user = async (cookie: string) =>
    (await go('/me', cookie)).response.json<{ user: string | null }>().user;
  /** Signs in and renews the session `renewals` times; the cookies, oldest first. */
  const signedIn = async (renewals: number) => {
    const cookies = [(await go('/in')).cookie];
    for (let i = 0; i < renewals; i++) cookies.push((await go('/renew', cookies.at(-1))).cookie);
    expect(await user(cookies.at(-1)!)).toBe('u1');
    return cookies;
  };
  return { store, go, user, signedIn };
}

describe.each(['changes', 'snapshot'] as const)('a replaced cookie, %s commits', (storeCommit) => {
  it.each(Object.keys(SIGN_OUTS).flatMap((how) => [1, 2].map((renewals) => [how, renewals])))(
    'signs out by %s after %i renewals',
    async (how, renewals) => {
      const { go, user, signedIn } = await serve({ storeCommit });
      const cookies = await signedIn(renewals as number);
      const [other] = await signedIn(0);

      expect((await go(`/out/${how}`, cookies[0])).status).toBe(200);

      expect(await user(cookies.at(-1)!)).toBeNull();
      expect(await user(other!)).toBe('u1');
    },
  );
});

describe('a replaced cookie', () => {
  it.each([
    [16, null],
    [17, 'u1'],
  ])('signed out %i renewals later leaves user %s', async (renewals, left) => {
    const { go, user, signedIn } = await serve();
    const cookies = await signedIn(renewals);
    await go('/out/destroy', cookies[0]);
    expect(await user(cookies.at(-1)!)).toBe(left);
  });

  it('signs out also when the request then throws', async () => {
    const { go, user, signedIn } = await serve();
    const cookies = await signedIn(1);
    expect((await go('/out/failing', cookies[0])).status).toBe(500);
    expect(await user(cookies[1]!)).toBeNull();
  });

  it.each(['/me', '/use-up', '/headers-only', '/in', '/renew'])(
    'leaves the renewed session alone on %s',
    async (path) => {
      const { go, user, signedIn } = await serve();
      const cookies = await signedIn(1);
      expect((await go(path, cookies[0])).status).toBe(200);
      expect(await user(cookies[1]!)).toBe('u1');
    },
  );

  it('is read from the headers without a write', async () => {
    const { store, go, signedIn } = await serve();
    const cookies = await signedIn(1);
    store.reset();
    expect((await go('/headers-only', cookies[0])).response.json()).toEqual({ view: null });
    expect(store.writes).toEqual([]);
    expect(store.reads.filter((id) => id.startsWith('successor:'))).toEqual([]);
  });

  it('answers no successful sign-out when the link cannot be read', async () => {
    const { store, go, user, signedIn } = await serve();
    const cookies = await signedIn(1);
    store.linkFault = new Error('store down');
    const out = await go('/out/destroy', cookies[0]);
    expect(out.status).toBe(500);
    expect(out.set).toBe('');
    store.linkFault = undefined;
    expect(await user(cookies[1]!)).toBe('u1');
  });

  it('is refused by form CSRF before the handler', async () => {
    const { go, user, signedIn } = await serve({}, true);
    const cookies = await signedIn(1);
    expect((await go('/logout', cookies[0], 'POST')).status).toBe(403);
    expect(await user(cookies[1]!)).toBe('u1');
  });
});

describe('a replaced cookie under another tenant', () => {
  it('signs out the renewed session, which a live cookie cannot', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MultiTenancyPlugin({ resolver: 'header' }),
        SessionPlugin({ secret: 'x'.repeat(48), store: 'memory' }),
      ],
    });
    const act = (path: string, run: (session: ISession) => void) =>
      app.router.get(path, (ctx: IRequestContext) => {
        run(getSession(ctx));
        return ctx.response.json({ user: getSession(ctx).get('user') ?? null });
      });
    act('/in', (session) => session.set('user', 'u1'));
    act('/renew', (session) => session.regenerate());
    act('/me', () => {});
    act('/out', (session) => session.destroy());
    await app.start();
    stops.push(() => app.stop());
    const go = async (path: string, tenant: string, cookie = '') => {
      const response = await app.inject({
        method: 'GET',
        url: `http://localhost${path}`,
        headers: { 'x-tenant-id': tenant, ...(cookie === '' ? {} : { cookie }) },
      });
      const set = new Headers(response.headers).get('set-cookie') ?? '';
      return { status: response.statusCode, cookie: set.split(';')[0]!, response };
    };
    const old = (await go('/in', 'a')).cookie;
    const renewed = (await go('/renew', 'a', old)).cookie;

    expect((await go('/out', 'b', renewed)).status).toBe(403);
    expect((await go('/me', 'a', renewed)).response.json()).toEqual({ user: 'u1' });

    expect((await go('/out', 'b', old)).status).toBe(200);
    expect((await go('/me', 'a', renewed)).response.json()).toEqual({ user: null });
  });
});

describe('a cookie that names no replaced session', () => {
  it.each(Object.keys(SIGN_OUTS))(
    'writes nothing on a sign-out by %s without a cookie or with a forged one',
    async (how) => {
      const { store, go, user, signedIn } = await serve();
      const cookies = await signedIn(1);
      const forged = `${cookies[0]!.slice(0, -4)}AAAA`;
      store.reset();
      for (const cookie of ['', forged]) await go(`/out/${how}`, cookie);
      expect(store.writes).toEqual([]);
      expect(store.reads).toEqual([]);
      expect(await user(cookies[1]!)).toBe('u1');
    },
  );

  it('writes nothing for a session that has ended without a renewal', async () => {
    const { store, go, signedIn } = await serve();
    const [cookie] = await signedIn(0);
    await go('/out/destroy', cookie);
    store.reset();
    await go('/out/destroy', cookie);
    expect(store.writes).toEqual([]);
    expect(store.reads.filter((id) => id.startsWith('successor:'))).toHaveLength(1);
  });

  it('reads no link while the session is there', async () => {
    const { store, go, signedIn } = await serve();
    const [cookie] = await signedIn(0);
    store.reset();
    await go('/me', cookie);
    expect(store.reads.filter((id) => id.startsWith('successor:'))).toEqual([]);
  });
});
