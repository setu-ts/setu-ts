/**
 * `csrf.signInPage`: a form sent after the session ended goes to the sign-in
 * page, and every other refusal keeps its 403.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES, PAGE_DATA_REQUEST_STATE_KEY } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getCsrfToken, getSession, SessionPlugin } from '../../src/index.ts';
import type { CsrfFormOptions } from '../../src/index.ts';

const secret = 'a-test-secret-that-is-at-least-32-bytes-long';
let app: IKernelApplication | undefined;
afterEach(() => app?.stop());

async function start(
  csrf: CsrfFormOptions,
  configure?: (app: IKernelApplication) => void,
): Promise<IKernelApplication> {
  app = createApplication({ plugins: [RuntimePlugin(), SessionPlugin({ secret, csrf })] });
  // What ReactRouterPlugin publishes for a form its client sends.
  app.middleware.add(
    (ctx, next) => {
      if (ctx.request.headers.has('x-test-page-data')) {
        ctx.state.set(PAGE_DATA_REQUEST_STATE_KEY, { path: '/form' });
      }
      return next();
    },
    { priority: 255 },
  );
  app.router.get('/form', (ctx) => ctx.response.text(getCsrfToken(ctx)));
  for (const verb of ['post', 'put', 'patch', 'delete'] as const) {
    app.router[verb]('/form', (ctx) => ctx.response.text('saved'));
  }
  configure?.(app);
  await app.start();
  return app;
}

/** Registers a logger whose `warn` is the given one. */
const withWarn = (warn: ILogger['warn']) => (target: IKernelApplication) => {
  const quiet = () => {};
  const logger = { trace: quiet, debug: quiet, info: quiet, warn, error: quiet, fatal: quiet };
  target.services.register(CAPABILITIES.LOGGER, logger as unknown as ILogger);
};

const NAVIGATE = { 'sec-fetch-mode': 'navigate' };
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

const send = (
  target: IKernelApplication,
  headers: Record<string, string>,
  method = 'POST',
  body = '_csrf=stale',
) =>
  target.fetch(
    new Request('http://localhost/form', { method, headers: { ...FORM, ...headers }, body }),
  );

describe('csrf.signInPage', () => {
  /** Headers of a post without a session, and whether the browser is sent to sign in. */
  const CASES: readonly (readonly [string, Record<string, string>, boolean])[] = [
    ['a browser form', NAVIGATE, true],
    ['a browser form without fetch metadata', { accept: 'text/html,*/*;q=0.8' }, true],
    [
      "a form of React Router's client",
      { 'sec-fetch-mode': 'cors', 'x-test-page-data': '1' },
      true,
    ],
    ['a session cookie nobody can open', { ...NAVIGATE, cookie: 'setu_session=garbage' }, true],
    ['a fetch call', { 'sec-fetch-mode': 'cors', accept: 'text/html' }, false],
    ['a webhook', { accept: '*/*' }, false],
    [
      'a JSON call whose client accepts text/html',
      { accept: 'text/html, image/gif, */*; q=0.2', 'content-type': 'application/json' },
      false,
    ],
    ['a request without either header', {}, false],
    ['XMLHttpRequest', { ...NAVIGATE, 'x-requested-with': 'XMLHttpRequest' }, false],
  ];
  it.each(CASES)('%s', async (_name, headers, redirected) => {
    const target = await start({ signInPage: '/login?expired=1' });
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const response = await send(target, headers, method);
      expect(response.status, method).toBe(redirected ? 303 : 403);
      expect(response.headers.get('location'), method).toBe(redirected ? '/login?expired=1' : null);
      expect(await response.text(), method).not.toBe('saved');
    }
  });

  it('keeps the 403 for a wrong token in a live session, and accepts the right one', async () => {
    const target = await start({ signInPage: '/login' }, (kernel) =>
      kernel.middleware.add(
        (ctx, next) => {
          getSession(ctx).set('userId', 'u1');
          return next();
        },
        { priority: 300 },
      ),
    );
    const page = await target.fetch(new Request('http://localhost/form'));
    const token = await page.text();
    const headers = { ...NAVIGATE, cookie: page.headers.getSetCookie()[0]!.split(';')[0]! };
    expect((await send(target, headers)).status).toBe(403);
    expect((await send(target, headers, 'POST', '')).status).toBe(403);
    const accepted = await send(
      target,
      headers,
      'POST',
      new URLSearchParams({ _csrf: token }).toString(),
    );
    expect(await accepted.text()).toBe('saved');
  });

  it('sends a form there whose session authentication ended in this request', async () => {
    // What auth-plugin does at 300 when the session stamp of the user changed.
    const target = await start({ signInPage: '/login' }, (kernel) =>
      kernel.middleware.add(
        (ctx, next) => {
          if (ctx.request.headers.has('x-test-ended')) getSession(ctx).regenerate();
          return next();
        },
        { priority: 300 },
      ),
    );
    const page = await target.fetch(new Request('http://localhost/form'));
    const body = new URLSearchParams({ _csrf: await page.text() }).toString();
    const headers = { ...NAVIGATE, cookie: page.headers.getSetCookie()[0]!.split(';')[0]! };
    expect(await (await send(target, headers, 'POST', body)).text()).toBe('saved');
    const ended = await send(target, { ...headers, 'x-test-ended': '1' }, 'POST', body);
    expect(ended.status).toBe(303);
    expect(ended.headers.get('location')).toBe('/login');
  });

  it.each([
    ['/form?expired=1', {}, 1],
    ['/form', { 'x-test-page-data': '1' }, 1],
    ['/login', {}, 0],
  ] as const)('warns once when the page %s reloads itself', async (signInPage, extra, count) => {
    const warnings: string[] = [];
    const target = await start(
      { signInPage },
      withWarn((message) => void warnings.push(message)),
    );
    for (let sent = 0; sent < 3; sent++) {
      expect((await send(target, { ...NAVIGATE, ...extra })).status).toBe(303);
    }
    expect(warnings).toHaveLength(count);
  });

  it('sends the browser there when the logger throws', async () => {
    let warned = false;
    const target = await start(
      { signInPage: '/form' },
      withWarn(() => {
        warned = true;
        throw new Error('disk full');
      }),
    );
    expect((await send(target, NAVIGATE)).status).toBe(303);
    expect(warned).toBe(true);
  });

  it('sends a browser with an anonymous restored session to the page without warning', async () => {
    const warnings: string[] = [];
    const target = await start(
      { signInPage: '/form' },
      withWarn((message) => void warnings.push(message)),
    );
    const earlier = await target.fetch(new Request('http://localhost/form'));
    const oldToken = await earlier.text();
    const current = await target.fetch(new Request('http://localhost/form'));
    await current.text();
    const cookie = current.headers.getSetCookie()[0]!.split(';')[0]!;

    const response = await send(
      target,
      { ...NAVIGATE, cookie },
      'POST',
      new URLSearchParams({ _csrf: oldToken }).toString(),
    );

    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/form');
    expect(await response.text()).not.toBe('saved');
    expect(warnings).toEqual([]);
  });

  it('keeps the 403 for a stale form token when the restored session holds application data', async () => {
    const target = await start({ signInPage: '/form' }, (kernel) =>
      kernel.router.get('/signin', (ctx) => {
        getSession(ctx).set('userId', 'u1');
        return ctx.response.text('signed-in');
      }),
    );
    const earlier = await target.fetch(new Request('http://localhost/form'));
    const oldToken = await earlier.text();
    const signIn = await target.fetch(new Request('http://localhost/signin'));
    const signedInCookie = signIn.headers.getSetCookie()[0]!.split(';')[0]!;
    const current = await target.fetch(
      new Request('http://localhost/form', { headers: { cookie: signedInCookie } }),
    );
    await current.text();
    const cookie = current.headers.getSetCookie()[0]?.split(';')[0] ?? signedInCookie;

    const response = await send(
      target,
      { ...NAVIGATE, cookie },
      'POST',
      new URLSearchParams({ _csrf: oldToken }).toString(),
    );

    expect(response.status).toBe(403);
    expect(await response.text()).not.toBe('saved');
  });

  it('keeps the 403 for an anonymous restored session from a non-browser client', async () => {
    const target = await start({ signInPage: '/form' });
    const earlier = await target.fetch(new Request('http://localhost/form'));
    const oldToken = await earlier.text();
    const current = await target.fetch(new Request('http://localhost/form'));
    await current.text();
    const cookie = current.headers.getSetCookie()[0]!.split(';')[0]!;

    const response = await send(
      target,
      { accept: '*/*', cookie },
      'POST',
      new URLSearchParams({ _csrf: oldToken }).toString(),
    );

    expect(response.status).toBe(403);
    expect(await response.text()).not.toBe('saved');
  });

  it('runs the handler for a matching token in an anonymous restored session', async () => {
    const target = await start({ signInPage: '/form' });
    const page = await target.fetch(new Request('http://localhost/form'));
    const token = await page.text();
    const cookie = page.headers.getSetCookie()[0]!.split(';')[0]!;

    const accepted = await send(
      target,
      { ...NAVIGATE, cookie },
      'POST',
      new URLSearchParams({ _csrf: token }).toString(),
    );

    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toBe('saved');
  });

  it('answers 403 without the option', async () => {
    expect((await send(await start({}), NAVIGATE)).status).toBe(403);
  });

  it.each([
    '',
    'login',
    '//evil.test/login',
    'https://evil.test',
    '/x/..//evil.test',
    '/a\\b',
    42,
    null,
  ])('refuses the page %j when the plugin is created', (signInPage) => {
    expect(() => SessionPlugin({ secret, csrf: { signInPage: signInPage as string } })).toThrow(
      new TypeError("session-plugin: 'csrf.signInPage' must be a same-origin absolute path."),
    );
  });
});
