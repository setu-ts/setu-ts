/**
 * `@Version` under each kernel versioning strategy.
 *
 * The decorated form and the function form are registered side by side in one
 * real application and read through `inject()`, so the two forms must produce
 * identical responses under `'uri'`, `'header'` and `'media-type'`. Under
 * `'uri'` the kernel keeps today's `/v1/...` paths.
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import type { VersioningStrategy } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { Controller, Get, Version } from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/** One strategy, named for the table. */
const STRATEGIES: readonly { readonly name: string; readonly versioning: VersioningStrategy }[] = [
  { name: 'uri', versioning: { strategy: 'uri' } },
  { name: 'header', versioning: { strategy: 'header', header: 'X-API-Version' } },
  { name: 'media-type', versioning: { strategy: 'media-type', parameter: 'version' } },
];

/** The request that selects version `v1` under a strategy. */
function requestFor(
  versioning: VersioningStrategy,
  path: string,
): { method: 'GET'; url: string; headers?: Record<string, string> } {
  switch (versioning.strategy) {
    case 'uri':
      return { method: 'GET', url: `/v1${path}` };
    case 'header':
      return { method: 'GET', url: path, headers: { 'x-api-version': 'v1' } };
    case 'media-type':
      return { method: 'GET', url: path, headers: { accept: 'application/json; version=v1' } };
  }
}

describe('@Version strategies', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it.each(STRATEGIES)('$name: decorated and function forms answer identically', async (row) => {
    @Controller('/decorated')
    @Version('v1')
    class Decorated {
      @Get('/')
      read(): { answer: number } {
        return { answer: 42 };
      }
    }
    const app = createApplication({
      versioning: row.versioning,
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Decorated] })],
    });
    app.router.get('/function', {
      version: 'v1',
      handler: (ctx) => ctx.response.json({ answer: 42 }),
    });
    await app.start();
    try {
      if (row.versioning.strategy === 'uri') {
        expect(
          app.router
            .listRoutes()
            .map((route) => route.path)
            .sort(),
        ).toEqual(['/v1/decorated', '/v1/function']);
      }
      const decorated = await app.inject(requestFor(row.versioning, '/decorated'));
      const fn = await app.inject(requestFor(row.versioning, '/function'));
      expect(decorated.statusCode).toBe(200);
      expect(fn.statusCode).toBe(200);
      expect(await decorated.json()).toEqual(await fn.json());
    } finally {
      await app.stop();
    }
  });

  it('registers a function route with a version at /<version><path> under uri', () => {
    const app = createApplication();
    app.router.get('/users', {
      version: 'v2',
      handler: () => ({ __handlerResult: true }) as never,
    });
    expect(app.router.listRoutes()[0]?.path).toBe('/v2/users');
    // urlFor builds the same prefixed path.
    app.router.get('/named', {
      name: 'named',
      version: 'v2',
      handler: () => ({ __handlerResult: true }) as never,
    });
    expect(app.router.urlFor('named')).toBe('/v2/named');
  });

  it('keeps a multi-segment version as a path prefix under uri', async () => {
    @Controller('/nested')
    @Version('api/v1')
    class Nested {
      @Get('/x')
      read(): { ok: boolean } {
        return { ok: true };
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Nested] })],
    });
    await app.start();
    try {
      expect(app.router.listRoutes()[0]?.path).toBe('/api/v1/nested/x');
      const response = await app.inject({ method: 'GET', url: '/api/v1/nested/x' });
      expect(response.statusCode).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    } finally {
      await app.stop();
    }
  });

  it('header strategy refuses a decorated request without the version', async () => {
    @Controller('/decorated')
    @Version('v1')
    class Decorated {
      @Get('/')
      read(): { answer: number } {
        return { answer: 42 };
      }
    }
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [RuntimePlugin(), DecoratorPlugin({ controllers: [Decorated] })],
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/decorated' });
      expect(response.statusCode).toBe(400);
    } finally {
      await app.stop();
    }
  });
});
