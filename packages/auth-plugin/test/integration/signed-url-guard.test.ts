import { afterEach, describe, expect, it } from 'vitest';
import { accessWasDecided, CAPABILITIES, securityMetadataOf } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, requireSignedUrl } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const START = 1_800_000_000_000;
let app: IKernelApplication | undefined;

afterEach(async () => {
  await app?.stop();
  app = undefined;
});

async function build(): Promise<{
  readonly app: IKernelApplication;
  readonly runtime: ReturnType<typeof createFakeRuntime>;
  readonly ran: string[];
}> {
  const runtime = createFakeRuntime(START);
  const ran: string[] = [];
  app = createApplication({
    plugins: [
      RuntimePlugin({ platform: 'node', adapters: { node: () => runtime } }),
      AuthPlugin({
        jwt: { secret: 'signed-url-guard-jwt-secret-at-least-32-bytes' },
        signedValues: { secret: 'signed-url-guard-secret-at-least-32-bytes' },
      }),
    ],
  });
  app.router.get('/files/:id', {
    middleware: [requireSignedUrl()],
    handler: (ctx) => {
      ran.push(accessWasDecided(ctx) ? 'relative' : 'relative, unmarked');
      return ctx.response.json({ id: ctx.params['id'] });
    },
  });
  app.router.get('/tenant/files/:id', {
    middleware: [
      async (ctx, next) => {
        // Stands in for a tenant resolver: the tenant comes from a header.
        const id = ctx.request.headers.get('x-tenant');
        if (id !== null) ctx.request.tenant = { id };
        await next();
      },
      requireSignedUrl(),
    ],
    handler: (ctx) => {
      ran.push('tenant');
      return ctx.response.json({ id: ctx.params['id'] });
    },
  });
  app.router.delete('/files/:id', {
    middleware: [requireSignedUrl()],
    handler: (ctx) => {
      ran.push('delete');
      return ctx.response.json({ deleted: ctx.params['id'] });
    },
  });
  app.router.get('/abs', {
    middleware: [requireSignedUrl({ absolute: true })],
    handler: (ctx) => {
      ran.push('absolute');
      return ctx.response.json({ ok: true });
    },
  });
  await app.start();
  return { app, runtime, ran };
}

async function get(target: IKernelApplication, url: string): Promise<Response> {
  return await target.fetch(new Request(url.startsWith('/') ? `http://localhost${url}` : url));
}

describe('requireSignedUrl', () => {
  it('passes a signed URL and refuses an altered, unsigned or expired one without running the handler', async () => {
    const { app: target, runtime, ran } = await build();
    const signed = target.services.get(CAPABILITIES.SIGNED_VALUES);
    const url = await signed.signUrl('/files/7?download=1', { expiresIn: '5m' });
    expect((await get(target, url)).status).toBe(200);
    expect(ran).toEqual(['relative']);

    for (const bad of [url.replace('/files/7', '/files/8'), '/files/7?download=1', `${url}&x=1`]) {
      const response = await get(target, bad);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('This link is not valid.');
    }
    runtime.setNow(START + 6 * 60_000);
    const expired = await get(target, url);
    expect(expired.status).toBe(403);
    expect(await expired.text()).toContain('This link has expired.');
    expect(ran).toEqual(['relative']);
  });

  it('binds the public origin when absolute', async () => {
    const { app: target, ran } = await build();
    const signed = target.services.get(CAPABILITIES.SIGNED_VALUES);
    const url = await signed.signUrl('/abs', { expiresIn: 60, origin: 'http://localhost' });
    expect((await get(target, url)).status).toBe(200);
    const elsewhere = await signed.signUrl('/abs', {
      expiresIn: 60,
      origin: 'https://other.example',
    });
    expect(
      (await get(target, elsewhere.replace('https://other.example', 'http://localhost'))).status,
    ).toBe(403);
    expect(ran).toEqual(['absolute']);
  });

  it('carries no security brand and refuses a non-boolean absolute', () => {
    expect(securityMetadataOf(requireSignedUrl())).toBeUndefined();
    expect(() => requireSignedUrl({ absolute: 'yes' as never })).toThrow(TypeError);
    expect(() => requireSignedUrl({ absolute: null as never })).toThrow(TypeError);
  });

  it('binds the resolved tenant and fails closed for another tenant or none', async () => {
    const { app: target, ran } = await build();
    const signed = target.services.get(CAPABILITIES.SIGNED_VALUES);
    const forA = await signed.signUrl('/tenant/files/7', { expiresIn: 60, tenant: 'a' });
    const call = (url: string, tenant?: string): Promise<Response> =>
      target.fetch(
        new Request(`http://localhost${url}`, {
          headers: tenant === undefined ? {} : { 'x-tenant': tenant },
        }),
      );
    expect((await call(forA, 'a')).status).toBe(200);
    expect((await call(forA, 'b')).status).toBe(403);
    expect((await call(forA)).status).toBe(403);
    const untenanted = await signed.signUrl('/tenant/files/7', { expiresIn: 60 });
    expect((await call(untenanted, 'a')).status).toBe(403);
    expect((await call(untenanted)).status).toBe(200);
    expect(ran).toEqual(['tenant', 'tenant']);
  });

  it('binds the request method: a download link cannot delete, and HEAD reads as GET', async () => {
    const { app: target, ran } = await build();
    const signed = target.services.get(CAPABILITIES.SIGNED_VALUES);
    const download = await signed.signUrl('/files/7', { expiresIn: 60 });
    const call = (url: string, method: string): Promise<Response> =>
      target.fetch(new Request(`http://localhost${url}`, { method }));
    expect((await call(download, 'DELETE')).status).toBe(403);
    expect((await call(download, 'HEAD')).status).toBe(200);
    const remove = await signed.signUrl('/files/7', { expiresIn: 60, method: 'DELETE' });
    expect((await call(remove, 'DELETE')).status).toBe(200);
    expect((await call(remove, 'GET')).status).toBe(403);
    expect(ran.filter((r) => r === 'delete')).toEqual(['delete']);
  });
});
