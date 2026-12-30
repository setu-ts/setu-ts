/**
 * Header and media-type API versioning.
 *
 * One method and path answers several versions; selection happens before the
 * handler, a request naming an unsupported version (or none, with no default)
 * is refused with `400` listing only the supported versions, and `Vary` names
 * the header the kernel read. The `'uri'` strategy must be untouched.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, RouteRegistrationError } from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';
import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** The fake runtime every application in this file needs. */
function runtimePlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
    },
  };
}

/** Registers `GET /items` per version and returns the handlers' answers. */
function twoVersions(): IPlugin {
  return {
    name: 'items-plugin',
    version: '1.0.0',
    register(ctx: IPluginContext): void {
      ctx.router.get('/items', {
        version: '1',
        handler: (c) => c.response.json({ version: '1' }),
      });
      ctx.router.get('/items', {
        version: '2',
        handler: (c) => c.response.json({ version: '2' }),
      });
    },
  };
}

describe('header versioning', () => {
  it('serves the requested version, the default, and refuses the rest with a 400', async () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version', defaultVersion: '1' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    app.router.get('/health', (c) => c.response.json({ ok: true }));
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), { priority: 0 });
    await app.start();

    try {
      const v2 = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { 'x-api-version': '2' },
      });
      expect(v2.statusCode).toBe(200);
      expect(await v2.json()).toEqual({ version: '2' });
      expect(v2.headers.get('vary')?.toLowerCase()).toBe('x-api-version');

      const fallback = await app.inject({ method: 'GET', url: '/items' });
      expect(fallback.statusCode).toBe(200);
      expect(await fallback.json()).toEqual({ version: '1' });

      const neutral = await app.inject({ method: 'GET', url: '/health' });
      expect(neutral.statusCode).toBe(200);
      expect(neutral.headers.get('vary')).toBeNull();

      const refused = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { 'x-api-version': '9' },
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.headers.get('content-type')?.startsWith('application/problem+json')).toBe(
        true,
      );
      const problem = (await refused.json()) as Record<string, unknown>;
      expect(problem).toMatchObject({
        type: expect.stringContaining('/unsupported-api-version'),
        title: 'Bad Request',
        status: 400,
        detail: 'The requested API version is not supported.',
        versions: ['1', '2'],
      });
      expect(JSON.stringify(problem)).not.toContain('"9"');
      expect(problem).not.toHaveProperty('message');
    } finally {
      await app.stop();
    }
  });

  it('refuses an unsupported version without echoing it', async () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), { priority: 0 });
    await app.start();
    try {
      const refused = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { 'x-api-version': 'raw-request-value' },
      });
      expect(refused.statusCode).toBe(400);
      const text = refused.body ?? '';
      expect(text).not.toContain('raw-request-value');
      expect(JSON.parse(text)).toMatchObject({ versions: ['1', '2'] });
    } finally {
      await app.stop();
    }
  });

  it('requires a version when no default is configured', async () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), { priority: 0 });
    await app.start();
    try {
      const refused = await app.inject({ method: 'GET', url: '/items' });
      expect(refused.statusCode).toBe(400);
      expect(await refused.json()).toMatchObject({
        detail: 'This endpoint is versioned; send one of the supported versions.',
        versions: ['1', '2'],
      });
    } finally {
      await app.stop();
    }
  });

  it('lets a neutral route answer when the request names no version — with Vary', async () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin()],
    });
    app.router.get('/items', { version: '1', handler: (c) => c.response.json({ version: '1' }) });
    app.router.get('/items', (c) => c.response.json({ version: 'neutral' }));
    await app.start();
    try {
      const neutral = await app.inject({ method: 'GET', url: '/items' });
      expect(await neutral.json()).toEqual({ version: 'neutral' });
      // Item 2: the matched path HAS versioned siblings, so the response
      // varies on the version header whichever route answered.
      expect(neutral.headers.get('vary')?.toLowerCase()).toBe('x-api-version');
      const versioned = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { 'x-api-version': '1' },
      });
      expect(await versioned.json()).toEqual({ version: '1' });
    } finally {
      await app.stop();
    }
  });

  it('sets no Vary on a path with no versioned sibling', async () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin()],
    });
    app.router.get('/health', (c) => c.response.json({ ok: true }));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      expect(response.statusCode).toBe(200);
      expect(response.headers.get('vary')).toBeNull();
    } finally {
      await app.stop();
    }
  });

  it('answers HEAD with the versioned GET', async () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    await app.start();
    try {
      const response = await app.inject({
        method: 'HEAD',
        url: '/items',
        headers: { 'x-api-version': '2' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers.get('vary')?.toLowerCase()).toBe('x-api-version');
    } finally {
      await app.stop();
    }
  });

  it('refuses a multi-segment version id at registration', () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin()],
    });
    let caught: unknown;
    try {
      app.router.get('/items', {
        version: 'v1 beta',
        handler: (c) => c.response.json({}),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RouteRegistrationError);
    expect((caught as RouteRegistrationError).reason).toBe('invalid-version');
    expect((caught as Error).message).toContain('v1 beta');
  });

  it('still refuses two registrations of the same version', () => {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [runtimePlugin()],
    });
    const route = { version: '1', handler: () => ({ __handlerResult: true }) as never };
    app.router.get('/items', route);
    expect(() => app.router.get('/items', route as never)).toThrow(/already registered/);
  });
});

describe('media-type versioning', () => {
  it('reads the version parameter from Accept and varies on Accept', async () => {
    const app = createApplication({
      versioning: { strategy: 'media-type', parameter: 'version', defaultVersion: '1' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    await app.start();
    try {
      const v2 = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { accept: 'application/json; version=2' },
      });
      expect(await v2.json()).toEqual({ version: '2' });
      expect(v2.headers.get('vary')).toBe('Accept');

      const fallback = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { accept: 'application/json' },
      });
      expect(await fallback.json()).toEqual({ version: '1' });

      const refused = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { accept: 'application/json; version=3' },
      });
      expect(refused.statusCode).toBe(400);
    } finally {
      await app.stop();
    }
  });

  it('quotes and case-insensitive parameter names', async () => {
    const app = createApplication({
      versioning: { strategy: 'media-type', parameter: 'version' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    await app.start();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { accept: 'application/json; VERSION="2"' },
      });
      expect(await response.json()).toEqual({ version: '2' });
    } finally {
      await app.stop();
    }
  });

  it('ignores a q=0 range and falls back to the default', async () => {
    const app = createApplication({
      versioning: { strategy: 'media-type', parameter: 'v', defaultVersion: '1' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    await app.start();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { accept: 'application/json; v=2; q=0' },
      });
      expect(await response.json()).toEqual({ version: '1' });
    } finally {
      await app.stop();
    }
  });

  it('takes the version from the highest-q range carrying the parameter', async () => {
    const app = createApplication({
      versioning: { strategy: 'media-type', parameter: 'v' },
      plugins: [runtimePlugin(), twoVersions()],
    });
    await app.start();
    try {
      // text/html carries v=9 at q=0.1; application/json carries v=2 at q=1.
      const response = await app.inject({
        method: 'GET',
        url: '/items',
        headers: { accept: 'text/html; v=9; q=0.1, application/json; v=2' },
      });
      expect(await response.json()).toEqual({ version: '2' });
    } finally {
      await app.stop();
    }
  });
});

describe("'uri' versioning", () => {
  it('prefixes the path as @Version did, without token-checking the id', () => {
    const app = createApplication({
      versioning: { strategy: 'uri' },
      plugins: [runtimePlugin()],
    });
    app.router.get('/items', {
      name: 'items',
      version: 'v1 beta',
      handler: (c) => c.response.json({}),
    });
    // Different versions are different paths under `uri`, so both register.
    app.router.get('/items', { version: '2', handler: (c) => c.response.json({}) });
    expect(app.router.listRoutes().map((route) => route.path)).toEqual([
      '/v1 beta/items',
      '/2/items',
    ]);
    // urlFor builds the same prefixed path, encoded as a request carries it.
    expect(app.router.urlFor('items')).toBe('/v1%20beta/items');
  });

  it('puts the group prefix before the version, for nested groups and urlFor', async () => {
    const app = createApplication({
      versioning: { strategy: 'uri' },
      plugins: [runtimePlugin()],
    });
    app.router.group('/api', (group) => {
      group.get('/users', {
        name: 'users',
        version: 'v1',
        handler: (c) => c.response.json({ route: c.route }),
      });
      group.group('/admin', (admin) => {
        admin.get('/users', {
          name: 'admin-users',
          version: 'v1',
          handler: (c) => c.response.json({ route: c.route }),
        });
      });
    });
    app.router.group('/trail/', (group) => {
      group.get('/t/', {
        name: 'trail',
        version: 'v1',
        handler: (c) => c.response.json({ route: c.route }),
      });
    });
    await app.start();
    try {
      const paths = app.router.listRoutes().map((route) => route.path);
      expect(paths).toEqual(
        expect.arrayContaining(['/api/v1/users', '/api/admin/v1/users', '/trail/v1/t/']),
      );
      expect(app.router.urlFor('users')).toBe('/api/v1/users');
      expect(app.router.urlFor('admin-users')).toBe('/api/admin/v1/users');
      expect(app.router.urlFor('trail')).toBe('/trail/v1/t/');
      // The served path is what `ctx.route` reports, too.
      const served = await app.inject({ method: 'GET', url: '/api/v1/users' });
      expect(await served.json()).toEqual({ route: '/api/v1/users' });
      const nested = await app.inject({ method: 'GET', url: '/api/admin/v1/users' });
      expect(await nested.json()).toEqual({ route: '/api/admin/v1/users' });
      const trailing = await app.inject({ method: 'GET', url: '/trail/v1/t/' });
      expect(await trailing.json()).toEqual({ route: '/trail/v1/t/' });
      // A route outside a group keeps today's spelling.
      const outside = createApplication({ versioning: { strategy: 'uri' } });
      outside.router.get('/users', { version: 'v1', handler: (c) => c.response.json({}) });
      expect(outside.router.listRoutes()[0]?.path).toBe('/v1/users');
    } finally {
      await app.stop();
    }
  });
});
