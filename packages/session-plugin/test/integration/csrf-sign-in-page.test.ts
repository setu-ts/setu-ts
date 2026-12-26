/**
 * `csrf.signInPage`: a form sent after the session ended goes to the sign-in
 * page, and every other refusal keeps its 403.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PAGE_DATA_REQUEST_STATE_KEY } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getCsrfToken, SessionPlugin } from '../../src/index.ts';
import type { CsrfFormOptions } from '../../src/index.ts';

const secret = 'a-test-secret-that-is-at-least-32-bytes-long';
let app: IKernelApplication | undefined;
afterEach(() => app?.stop());

async function start(csrf: CsrfFormOptions): Promise<IKernelApplication> {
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
  await app.start();
  return app;
}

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
    const target = await start({ signInPage: '/login' });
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
