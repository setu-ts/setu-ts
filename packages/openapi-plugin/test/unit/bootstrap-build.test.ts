/**
 * M143l §3.6 (D17): the plugin's `onBootstrap` hook builds the whole document
 * and every named document once, after `claimDeclaredOperationIds`. So a
 * `schema`+`content` refusal (B2) fails the start, the empty-document warning
 * fires at start-up, and the built documents are the cached ones the spec
 * routes serve (a later `addSchema` invalidates them as today).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext, ILogger } from '@setu-ts/common';
import { z } from 'zod-v4';
import { OpenApiPlugin } from '../../src/plugin/openapi-plugin.ts';
import type { OpenApiDocument } from '../../src/index.ts';

/**
 * A priority-0 plugin that registers a fake `CAPABILITIES.LOGGER` before
 * `OpenApiPlugin` (priority 700) reads it, capturing every `warn` call.
 */
function fakeLoggerPlugin(warnings: string[]): IPlugin {
  return {
    name: 'fake-logger',
    version: '0.0.0',
    priority: 0,
    provides: [CAPABILITIES.LOGGER],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.LOGGER, {
        warn: (message: string): void => {
          warnings.push(message);
        },
      } as ILogger);
    },
  };
}

describe('D17: documents are built at start-up', () => {
  it('a schema+content conflict on a route fails the start, not the first request', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), OpenApiPlugin({ swagger: false })],
    });
    app.router.post('/conflict', {
      handler: (ctx) => ctx.response.json({}),
      schema: {
        response: {
          200: {
            schema: z.object({ id: z.string() }),
            content: { 'application/pdf': {} },
          },
        },
      },
    });
    // The refusal surfaces at start (bootstrap build), not on the first request.
    const startup = app.start();
    await expect(startup).rejects.toMatchObject({
      name: 'OpenApiDocumentOptionsError',
      reason: 'response-schema-and-content',
    });
    await app.stop();
  });

  it('an empty named document warns at bootstrap, before any request', async () => {
    const warnings: string[] = [];
    const app = createApplication({
      plugins: [
        fakeLoggerPlugin(warnings),
        RuntimePlugin(),
        OpenApiPlugin({ swagger: false, documents: { empty: { prefixes: ['/nothing'] } } }),
      ],
    });
    app.router.get('/other', { handler: (ctx) => ctx.response.json({}) });
    // No request is made before start; the warning must fire during bootstrap.
    await app.start();
    try {
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings.some((message) => message.includes('empty'))).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it('serves the bootstrap build: a route added after bootstrap is absent until addSchema invalidates', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), OpenApiPlugin({ swagger: false })],
    });
    app.router.get('/early', { handler: (ctx) => ctx.response.json({}) });
    await app.start();
    try {
      // A route registered AFTER the bootstrap build.
      app.router.get('/late', { handler: (ctx) => ctx.response.json({}) });

      // The served spec is the bootstrap build: it has `/early`, not `/late`.
      const before = (
        await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' })
      ).json() as OpenApiDocument;
      expect(before.paths['/early']).toBeDefined();
      expect(before.paths['/late']).toBeUndefined();

      // A later addSchema invalidates the cache; the next build includes /late.
      const service = app.services.get<{ addSchema(name: string, schema: unknown): void }>(
        CAPABILITIES.OPENAPI,
      );
      service.addSchema('late-invalidation', { type: 'object' });
      const after = (
        await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' })
      ).json() as OpenApiDocument;
      expect(after.paths['/late']).toBeDefined();
    } finally {
      await app.stop();
    }
  });
});
