/**
 * Form bodies on a REAL kernel application: multipart and urlencoded requests
 * are compared by their fields and files, the published form token is left
 * out, and `key: { bodyField }` reads both encodings.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IPluginContext, MiddlewareFunction } from '@setu-ts/common';
import { CSRF_TOKEN_ACCESS_STATE_KEY } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { getCsrfToken, getSession, SessionPlugin } from '@setu-ts/session-plugin';
import type { IKernelApplication } from '@setu-ts/kernel';
import type { IdempotentRouteOptions } from '@setu-ts/common';
import { IdempotencyPlugin, idempotent } from '../../src/index.ts';

/** Builds an application with one idempotent POST route. */
async function buildFormApp(
  options: {
    route?: IdempotentRouteOptions;
    /** Publishes a form-token field name, as the form-CSRF middleware does. */
    readonly publishField?: string;
  } = {},
): Promise<{ app: IKernelApplication; count: { value: number } }> {
  const count = { value: 0 };
  const publisher: MiddlewareFunction | undefined =
    options.publishField === undefined
      ? undefined
      : (ctx, next) => {
          ctx.state.set(CSRF_TOKEN_ACCESS_STATE_KEY, { fieldName: options.publishField });
          return next();
        };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      IdempotencyPlugin(),
      {
        name: 'test-form-routes',
        version: '1.0.0',
        register(ctx: IPluginContext): void {
          if (publisher !== undefined) ctx.middleware.add(publisher);
          ctx.middleware.add(idempotent({ principal: 'optional', ...options.route }));
          ctx.router.post('/orders', (c) => {
            count.value += 1;
            return c.response.status(201).json({ run: count.value });
          });
        },
      },
    ],
  });
  await app.start();
  return { app, count };
}

/** Sends a urlencoded POST. */
const postForm = (
  app: IKernelApplication,
  key: string | undefined,
  body: string,
  extra: { cookie?: string; path?: string } = {},
): Promise<Response> =>
  app.fetch(
    new Request(`http://localhost${extra.path ?? '/orders'}`, {
      method: 'POST',
      headers: {
        ...(key === undefined ? {} : { 'Idempotency-Key': key }),
        ...(extra.cookie === undefined ? {} : { cookie: extra.cookie }),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    }),
  );

/** Builds a multipart POST from one FormData; every call gets its own boundary. */
const postMultipart = (
  app: IKernelApplication,
  key: string | undefined,
  form: FormData,
): Promise<Response> =>
  app.fetch(
    new Request('http://localhost/orders', {
      method: 'POST',
      ...(key === undefined ? {} : { headers: { 'Idempotency-Key': key } }),
      body: form,
    }),
  );

/** A form carrying one text field and one file. */
function textAndFileForm(title: string, file: File): FormData {
  const form = new FormData();
  form.set('title', title);
  form.set('upload', file, file.name);
  return form;
}

/** The file the multipart tables share. */
const sampleFile = (bytes: string, name = 'a.txt', type = 'text/plain'): File =>
  new File([bytes], name, { type });

describe('multipart forms are compared by their ordered fields and files', () => {
  it('replays two sends of the same FormData with different boundaries', async () => {
    const { app, count } = await buildFormApp();
    try {
      const first = await postMultipart(
        app,
        'mp-same',
        textAndFileForm('hello', sampleFile('file-a')),
      );
      expect(first.status).toBe(201);
      const repeat = await postMultipart(
        app,
        'mp-same',
        textAndFileForm('hello', sampleFile('file-a')),
      );
      expect(repeat.status).toBe(201);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it.each([
    ['a changed text field', (): FormData => textAndFileForm('changed', sampleFile('file-a'))],
    ['a changed file byte', (): FormData => textAndFileForm('hello', sampleFile('file-b'))],
    [
      'a changed file name',
      (): FormData => textAndFileForm('hello', sampleFile('file-a', 'b.txt')),
    ],
    [
      'a changed file type',
      (): FormData => textAndFileForm('hello', sampleFile('file-a', 'a.txt', 'image/png')),
    ],
    [
      'swapped entry order',
      (): FormData => {
        const form = new FormData();
        form.set('upload', sampleFile('file-a'));
        form.set('title', 'hello');
        return form;
      },
    ],
    [
      'one field split into two',
      (): FormData => {
        const form = new FormData();
        form.append('title', 'hel');
        form.append('title', 'lo');
        form.set('upload', sampleFile('file-a'));
        return form;
      },
    ],
  ])('answers 422 for %s under the same key', async (_name, build) => {
    const { app, count } = await buildFormApp();
    try {
      const first = await postMultipart(
        app,
        'mp-change',
        textAndFileForm('hello', sampleFile('file-a')),
      );
      expect(first.status).toBe(201);
      const repeat = await postMultipart(app, 'mp-change', build());
      expect(repeat.status).toBe(422);
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('answers 422 for a text field and a file that share a name and shape', async () => {
    const { app, count } = await buildFormApp();
    try {
      const first = await postMultipart(
        app,
        'mp-shape',
        textAndFileForm('hello', sampleFile('file-a')),
      );
      expect(first.status).toBe(201);
      // Same names in the same order, but the leading field moved from a file
      // to a text part with the value the file's bytes spell.
      const changed = new FormData();
      changed.set('a', 'b');
      changed.set('title', 'hello');
      changed.set('upload', sampleFile('file-a'));
      const repeat = await postMultipart(app, 'mp-shape', changed);
      expect(repeat.status).toBe(422);
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('compares an unparseable multipart body by its raw bytes', async () => {
    const { app, count } = await buildFormApp();
    try {
      const send = (body: string): Promise<Response> =>
        app.fetch(
          new Request('http://localhost/orders', {
            method: 'POST',
            headers: {
              'Idempotency-Key': 'mp-raw',
              'content-type': 'multipart/form-data; boundary=xyz',
            },
            body,
          }),
        );
      expect((await send('not a multipart body')).status).toBe(201);
      expect((await send('not a multipart body')).headers.get('Idempotent-Replayed')).toBe('true');
      expect((await send('not the same bytes')).status).toBe(422);
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });
});

describe('a published form token does not split a form request', () => {
  it.each([
    [
      'urlencoded',
      (target: IKernelApplication, token: string): Promise<Response> =>
        postForm(target, 'token-key', `a=1&_csrf=${token}&b=2`),
    ],
    [
      'multipart',
      (target: IKernelApplication, token: string): Promise<Response> => {
        const form = new FormData();
        form.set('a', '1');
        form.set('_csrf', token);
        form.set('b', '2');
        return postMultipart(target, 'token-key', form);
      },
    ],
  ])('a changed $encoding token replays', async (_label, send) => {
    const { app, count } = await buildFormApp({ publishField: '_csrf' });
    try {
      const first = await send(app, 'token-one');
      expect(first.status).toBe(201);
      const repeat = await send(app, 'token-two');
      expect(repeat.status).toBe(201);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('a token field absent the second time replays', async () => {
    const { app, count } = await buildFormApp({ publishField: '_csrf' });
    try {
      const first = await postForm(app, 'token-absent', 'a=1&_csrf=token-one');
      expect(first.status).toBe(201);
      const repeat = await postForm(app, 'token-absent', 'a=1');
      expect(repeat.status).toBe(201);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('without a published field name a changed _csrf answers 422', async () => {
    const { app, count } = await buildFormApp();
    try {
      expect((await postForm(app, 'no-publish', '_csrf=one&a=1')).status).toBe(201);
      expect((await postForm(app, 'no-publish', '_csrf=two&a=1')).status).toBe(422);
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });
});

describe('key: { bodyField } reads form bodies', () => {
  const route = { key: { bodyField: 'id' } } as const;

  it.each([
    [
      'a urlencoded form',
      (target: IKernelApplication): Promise<Response> =>
        postForm(target, undefined, 'id=shared-key&x=1'),
    ],
    [
      'a multipart form',
      (target: IKernelApplication): Promise<Response> => {
        const form = new FormData();
        form.set('id', 'shared-key');
        form.set('x', '1');
        return postMultipart(target, undefined, form);
      },
    ],
    [
      'a JSON body',
      (target: IKernelApplication): Promise<Response> =>
        target.fetch(
          new Request('http://localhost/orders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"id":"shared-key"}',
          }),
        ),
    ],
  ])('claims and replays through $encoding', async (_label, send) => {
    const { app, count } = await buildFormApp({ route });
    try {
      const first = await send(app);
      expect(first.status).toBe(201);
      expect(count.value).toBe(1);
      const repeat = await send(app);
      expect(repeat.status).toBe(201);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('answers 400 for a missing field, a file part and blank text', async () => {
    const { app, count } = await buildFormApp({ route });
    try {
      expect((await postForm(app, undefined, 'x=1')).status).toBe(400);
      expect((await postForm(app, undefined, 'id=')).status).toBe(400);
      const fileOnly = new FormData();
      fileOnly.set('id', sampleFile('key-1'), 'id.txt');
      expect((await postMultipart(app, undefined, fileOnly)).status).toBe(400);
      const missing = new FormData();
      missing.set('x', '1');
      expect((await postMultipart(app, undefined, missing)).status).toBe(400);
      expect(count.value).toBe(0);
    } finally {
      await app.stop();
    }
  });
});

describe('a session CSRF token that changes after a sign-in does not split the request', () => {
  const SECRET = 'a-test-secret-that-is-at-least-32-bytes-long';

  /** The principal the session carries, read after the session middleware. */
  const identity: MiddlewareFunction = (ctx, next) => {
    const userId = getSession(ctx).get<string>('userId');
    if (typeof userId === 'string') ctx.request.user = { id: userId };
    return next();
  };

  async function buildSessionApp(): Promise<{
    app: IKernelApplication;
    count: { value: number };
  }> {
    const count = { value: 0 };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        SessionPlugin({ secret: SECRET, csrf: {} }),
        IdempotencyPlugin(),
        {
          name: 'test-session-form-routes',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            ctx.middleware.add(identity, { priority: 310 });
            ctx.router.get('/form', (c) => c.response.text(getCsrfToken(c)));
            ctx.router.post('/sign-in', (c) => {
              const session = getSession(c);
              session.regenerate();
              session.set('userId', 'u1');
              return c.response.json({ ok: true });
            });
            ctx.router.post('/orders', {
              middleware: [idempotent({ principal: 'required' })],
              handler: (c) => {
                count.value += 1;
                return c.response.status(201).json({ run: count.value });
              },
            });
          },
        },
      ],
    });
    await app.start();
    return { app, count };
  }

  /** The session cookie a response set. */
  const cookieOf = (response: Response): string =>
    response.headers.getSetCookie()[0]!.split(';')[0]!;

  it('replays after the token was rotated', async () => {
    const { app, count } = await buildSessionApp();
    try {
      // Sign in once: the session now carries the principal and a form token.
      const firstPage = await app.fetch(new Request('http://localhost/form'));
      const signIn = await app.fetch(
        new Request('http://localhost/sign-in', {
          method: 'POST',
          headers: {
            cookie: cookieOf(firstPage),
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: `_csrf=${await firstPage.text()}`,
        }),
      );
      expect(signIn.status).toBe(200);
      const signedCookie = cookieOf(signIn);

      const page = await app.fetch(
        new Request('http://localhost/form', { headers: { cookie: signedCookie } }),
      );
      const tokenOne = await page.text();
      // The page's response commits the minted token into the session cookie.
      const pageCookie = cookieOf(page);

      const first = await postForm(app, 'session-key', `amount=1&_csrf=${tokenOne}`, {
        cookie: pageCookie,
      });
      expect(first.status).toBe(201);
      expect(count.value).toBe(1);

      // Signing in again rotates the session, so the next form page mints a
      // DIFFERENT token for the same principal.
      const secondSignIn = await app.fetch(
        new Request('http://localhost/sign-in', {
          method: 'POST',
          headers: {
            cookie: pageCookie,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: `_csrf=${tokenOne}`,
        }),
      );
      expect(secondSignIn.status).toBe(200);
      const rotatedPage = await app.fetch(
        new Request('http://localhost/form', { headers: { cookie: cookieOf(secondSignIn) } }),
      );
      const tokenTwo = await rotatedPage.text();
      expect(tokenTwo).not.toBe(tokenOne);
      const rotatedCookie = cookieOf(rotatedPage);

      // The same key, the same fields, the new token: replayed.
      const repeat = await app.fetch(
        new Request('http://localhost/orders', {
          method: 'POST',
          headers: {
            'Idempotency-Key': 'session-key',
            cookie: rotatedCookie,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: `amount=1&_csrf=${tokenTwo}`,
        }),
      );
      expect(repeat.status).toBe(201);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(count.value).toBe(1);
    } finally {
      await app.stop();
    }
  });
});
