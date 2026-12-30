/**
 * Integration tests — a session is tied to its tenant only when it holds
 * application data.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { IRequestContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

import { getCsrfToken, getSession, SessionPlugin } from '../../src/index.ts';

const SECRET = 'tenant-application-data-secret-at-least-32-chars';

/** The two session strategies, iterated as data. */
const STRATEGIES = [
  ['cookie', undefined],
  ['store', 'memory'],
] as const;

let apps: IKernelApplication[] = [];
afterEach(async () => {
  await Promise.all(apps.map((app) => app.stop()));
  apps = [];
});

function get(
  app: IKernelApplication,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, { headers }));
}

function postForm(
  app: IKernelApplication,
  token: string,
  headers: Record<string, string>,
): Promise<Response> {
  return app.fetch(
    new Request('http://localhost/form', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: token }).toString(),
    }),
  );
}

function firstCookie(response: Response): string {
  const header = response.headers.getSetCookie()[0];
  expect(header).toBeDefined();
  return header!.split(';')[0]!;
}

async function startApp(store: 'memory' | undefined): Promise<{
  app: IKernelApplication;
  calls: string[];
}> {
  const calls: string[] = [];
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      MultiTenancyPlugin({ resolver: 'header' }),
      SessionPlugin({
        secret: SECRET,
        csrf: {},
        ...(store === undefined ? {} : { store }),
      }),
    ],
  });
  app.router.get('/read', (ctx: IRequestContext) => {
    calls.push('read');
    ctx.response.header('cache-control', 'public, max-age=60');
    return ctx.response.text('read');
  });
  app.router.get('/form', (ctx: IRequestContext) => {
    calls.push('form');
    return ctx.response.text(getCsrfToken(ctx));
  });
  app.router.post('/form', (ctx: IRequestContext) => {
    calls.push('form-post');
    return ctx.response.text('saved');
  });
  app.router.get('/signin', (ctx: IRequestContext) => {
    calls.push('signin');
    getSession(ctx).set('userId', 'u1');
    return ctx.response.text('signed-in');
  });
  app.router.get('/delete-user', (ctx: IRequestContext) => {
    calls.push('delete-user');
    getSession(ctx).delete('userId');
    return ctx.response.text('deleted');
  });
  app.router.get('/clear-form', (ctx: IRequestContext) => {
    calls.push('clear-form');
    const session = getSession(ctx);
    session.clear();
    return ctx.response.text(getCsrfToken(ctx));
  });
  app.router.get('/destroy', (ctx: IRequestContext) => {
    calls.push('destroy');
    getSession(ctx).destroy();
    return ctx.response.text('destroyed');
  });
  apps.push(app);
  await app.start();
  return { app, calls };
}

describe('tenant binding only ties sessions holding application data', () => {
  it.each(STRATEGIES)(
    '%s strategy: an empty read-only tenant request emits no cookie and keeps Cache-Control',
    async (_strategy, store) => {
      const { app, calls } = await startApp(store);

      const response = await get(app, '/read', { 'x-tenant-id': 'tenant-a' });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('read');
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get('cache-control')).toBe('public, max-age=60');
      expect(calls).toEqual(['read']);
    },
  );

  it.each(STRATEGIES)(
    '%s strategy: a form token alone is usable at another tenant',
    async (_strategy, store) => {
      const { app } = await startApp(store);
      const form = await get(app, '/form', { 'x-tenant-id': 'tenant-a' });
      expect(form.status).toBe(200);
      const token = await form.text();
      const cookie = firstCookie(form);

      const atB = await get(app, '/read', { 'x-tenant-id': 'tenant-b', cookie });
      expect(atB.status).toBe(200);

      const posted = await postForm(app, token, { 'x-tenant-id': 'tenant-b', cookie });
      expect(posted.status).toBe(200);
      expect(await posted.text()).toBe('saved');
    },
  );

  it.each(STRATEGIES)(
    '%s strategy: application data at A makes the same cookie refused at B',
    async (_strategy, store) => {
      const { app, calls } = await startApp(store);
      const signIn = await get(app, '/signin', { 'x-tenant-id': 'tenant-a' });
      expect(signIn.status).toBe(200);
      const cookie = firstCookie(signIn);

      calls.length = 0;
      const refused = await get(app, '/read', { 'x-tenant-id': 'tenant-b', cookie });

      expect(refused.status).toBe(403);
      expect(calls).toEqual([]);
    },
  );

  it.each(STRATEGIES)(
    '%s strategy: a form token at A then application data at B ties the session to B',
    async (_strategy, store) => {
      const { app, calls } = await startApp(store);
      const form = await get(app, '/form', { 'x-tenant-id': 'tenant-a' });
      const tokenCookie = firstCookie(form);

      const signIn = await get(app, '/signin', {
        'x-tenant-id': 'tenant-b',
        cookie: tokenCookie,
      });
      expect(signIn.status).toBe(200);
      const boundCookie = firstCookie(signIn);

      calls.length = 0;
      const atB = await get(app, '/read', { 'x-tenant-id': 'tenant-b', cookie: boundCookie });
      expect(atB.status).toBe(200);
      expect(calls).toEqual(['read']);

      calls.length = 0;
      const atA = await get(app, '/read', { 'x-tenant-id': 'tenant-a', cookie: boundCookie });
      expect(atA.status).toBe(403);
      expect(calls).toEqual([]);
    },
  );

  it.each(STRATEGIES)(
    '%s strategy: deleting the last application key leaves the session refused at B',
    async (_strategy, store) => {
      const { app, calls } = await startApp(store);
      const signIn = await get(app, '/signin', { 'x-tenant-id': 'tenant-a' });
      const cookie = firstCookie(signIn);

      const deleted = await get(app, '/delete-user', { 'x-tenant-id': 'tenant-a', cookie });
      expect(deleted.status).toBe(200);
      const recookie = firstCookie(deleted);

      calls.length = 0;
      const refused = await get(app, '/read', { 'x-tenant-id': 'tenant-b', cookie: recookie });

      expect(refused.status).toBe(403);
      expect(calls).toEqual([]);
    },
  );

  it.each(STRATEGIES)(
    '%s strategy: clear() then a form token at A is usable at B',
    async (_strategy, store) => {
      const { app } = await startApp(store);
      const signIn = await get(app, '/signin', { 'x-tenant-id': 'tenant-a' });
      const cookie = firstCookie(signIn);

      const cleared = await get(app, '/clear-form', { 'x-tenant-id': 'tenant-a', cookie });
      expect(cleared.status).toBe(200);
      const token = await cleared.text();
      const clearedCookie = firstCookie(cleared);

      const posted = await postForm(app, token, {
        'x-tenant-id': 'tenant-b',
        cookie: clearedCookie,
      });
      expect(posted.status).toBe(200);
      expect(await posted.text()).toBe('saved');
    },
  );

  it.each(STRATEGIES)(
    '%s strategy: destroy() then a new visit at B succeeds',
    async (_strategy, store) => {
      const { app, calls } = await startApp(store);
      const signIn = await get(app, '/signin', { 'x-tenant-id': 'tenant-a' });
      const cookie = firstCookie(signIn);

      const destroyed = await get(app, '/destroy', { 'x-tenant-id': 'tenant-a', cookie });
      expect(destroyed.status).toBe(200);

      calls.length = 0;
      const fresh = await get(app, '/read', { 'x-tenant-id': 'tenant-b' });
      expect(fresh.status).toBe(200);
      expect(calls).toEqual(['read']);
    },
  );
});
