/**
 * Signed links to named routes.
 *
 * `signRoute` builds the path with the kernel's `urlFor` and signs it with the
 * one existing signer, binding the named route's own method by default. Each
 * case is read back through the real `requireSignedUrl` guard on a real
 * application, so the proof is a verified link, not a string shape.
 *
 * @module
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ISignedValues } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, requireSignedUrl } from '../../src/index.ts';
import { SignedValuesService } from '../../src/signing/signed-values.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

let app: IKernelApplication | undefined;

afterEach(async () => {
  await app?.stop();
  app = undefined;
});

/** An application with named signed routes and the signer from its registry. */
async function build(): Promise<{
  readonly app: IKernelApplication;
  readonly signed: ISignedValues;
}> {
  app = createApplication({
    plugins: [
      RuntimePlugin(),
      AuthPlugin({
        jwt: { secret: 'sign-route-jwt-secret-at-least-32-bytes' },
        signedValues: { secret: 'sign-route-secret-at-least-32-bytes' },
      }),
    ],
  });
  app.router.get('/files/:id', {
    name: 'files.show',
    middleware: [requireSignedUrl()],
    handler: (ctx) => ctx.response.json({ id: ctx.params['id'] }),
  });
  for (const method of ['get', 'head'] as const) {
    app.router[method]('/metadata/:id', {
      name: method === 'head' ? 'files.metadata' : 'files.metadata.get',
      middleware: [requireSignedUrl()],
      handler: (ctx) => ctx.response.status(204).send(),
    });
  }
  app.router.post('/files/:id', {
    name: 'files.update',
    middleware: [requireSignedUrl()],
    handler: (ctx) => ctx.response.json({ updated: ctx.params['id'] }),
  });
  app.router.get('/tenant/files/:id', {
    name: 'tenant.files.show',
    middleware: [
      async (ctx, next) => {
        const id = ctx.request.headers.get('x-tenant');
        if (id !== null) ctx.request.tenant = { id };
        await next();
      },
      requireSignedUrl(),
    ],
    handler: (ctx) => ctx.response.json({ id: ctx.params['id'] }),
  });
  await app.start();
  return { app, signed: app.services.get(CAPABILITIES.SIGNED_VALUES) };
}

describe('ISignedValues.signRoute', () => {
  it('signs a named route so requireSignedUrl passes it', async () => {
    const { app: target, signed } = await build();
    const url = await signed.signRoute('files.show', { id: '7' }, { expiresIn: '5m' });
    expect(url.startsWith('/files/7?signature=')).toBe(true);
    const response = await target.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(200);
    expect(await response.json()).toEqual({ id: '7' });
  });

  it('refuses signing a named HEAD route and verifies the named GET link on HEAD', async () => {
    const { app: target, signed } = await build();
    const params = { id: '7' };
    const options = { expiresIn: '5m' };
    await expect(signed.signRoute('files.metadata', params, options)).rejects.toThrow(TypeError);
    await expect(
      signed.signRoute('files.metadata', params, { ...options, method: 'GET' }),
    ).rejects.toThrow('Name and sign the GET route');
    const url = await signed.signRoute('files.metadata.get', params, options);
    for (const method of ['HEAD', 'GET'] as const) {
      expect((await target.inject({ method, url })).statusCode).toBe(204);
    }
  });

  it('appends query entries through urlFor', async () => {
    const { signed } = await build();
    const url = await signed.signRoute(
      'files.show',
      { id: '7' },
      { expiresIn: '5m', query: { download: '1' } },
    );
    expect(url.startsWith('/files/7?download=1&signature=')).toBe(true);
  });

  it('refuses a tampered parameter', async () => {
    const { app: target, signed } = await build();
    const url = await signed.signRoute('files.show', { id: '7' }, { expiresIn: '5m' });
    const response = await target.inject({
      method: 'GET',
      url: url.replace('/files/7', '/files/8'),
    });
    expect(response.statusCode).toBe(403);
  });

  it('refuses another method', async () => {
    const { signed } = await build();
    await expect(
      signed.signRoute('files.show', { id: '7' }, { expiresIn: '5m', method: 'DELETE' }),
    ).rejects.toThrow(TypeError);
    await expect(
      signed.signRoute('files.show', { id: '7' }, { expiresIn: '5m', method: 'DELETE' }),
    ).rejects.toThrow(/route 'files.show' is GET/);
  });

  it('refuses another tenant, and no tenant where one was signed', async () => {
    const { app: target, signed } = await build();
    const url = await signed.signRoute(
      'tenant.files.show',
      { id: '7' },
      { expiresIn: '5m', tenant: 'a' },
    );
    const call = (tenant?: string): Promise<Response> =>
      target.fetch(
        new Request(`http://localhost${url}`, {
          headers: tenant === undefined ? {} : { 'x-tenant': tenant },
        }),
      );
    expect((await call('a')).status).toBe(200);
    expect((await call('b')).status).toBe(403);
    expect((await call()).status).toBe(403);
  });

  it("binds a POST route's link to POST", async () => {
    const { app: target, signed } = await build();
    const url = await signed.signRoute('files.update', { id: '7' }, { expiresIn: '5m' });
    // The same path has a GET route: the link is bound to POST, so GET fails.
    const get = await target.inject({ method: 'GET', url });
    expect(get.statusCode).toBe(403);
    const post = await target.inject({ method: 'POST', url });
    expect(post.statusCode).toBe(200);
  });

  it('refuses dot-segment parameters, so a link cannot name another path', async () => {
    const { signed } = await build();
    for (const id of ['.', '..']) {
      await expect(signed.signRoute('files.show', { id }, { expiresIn: '5m' })).rejects.toThrow(
        TypeError,
      );
    }
  });

  it('refuses an unknown route name with urlFor’s error', async () => {
    const { signed } = await build();
    await expect(signed.signRoute('missing', {}, { expiresIn: '5m' })).rejects.toThrow(
      "no route is registered with the name 'missing'",
    );
  });

  it('refuses when the signer was given no route-url capability', async () => {
    const signer = new SignedValuesService(createFakeRuntime(), [
      'sign-route-secret-at-least-32-bytes',
    ]);
    await expect(signer.signRoute('files.show', { id: '7' }, { expiresIn: '5m' })).rejects.toThrow(
      /route-urls capability/,
    );
  });
});
