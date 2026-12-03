/**
 * M143l §3.6 (D6), live: an application that publishes a named document through
 * `OpenApiPlugin({ documents })`. The named spec route serves ONLY the routes
 * whose registered pattern is a member of the document; the spec routes and the
 * Swagger UI route are in NO document; the whole document still lists every
 * non-excluded route.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { OpenApiPlugin } from '../../src/plugin/openapi-plugin.ts';
import type { OpenApiDocument } from '../../src/index.ts';

type App = ReturnType<typeof createApplication>;

let app: App;

beforeAll(async () => {
  app = createApplication({
    plugins: [
      RuntimePlugin(),
      OpenApiPlugin({
        swagger: false,
        documents: { v1: { prefixes: ['/api/v1'] } },
      }),
    ],
  });
  app.router.get('/api/v1/users', { handler: (ctx) => ctx.response.json({}) });
  app.router.get('/api/v1/users/:id', { handler: (ctx) => ctx.response.json({}) });
  app.router.get('/other/thing', { handler: (ctx) => ctx.response.json({}) });
  await app.start();
});

afterAll(async () => {
  await app.stop();
});

describe('named documents live (§3.6)', () => {
  it('GET /openapi/v1.json lists ONLY the /api/v1/* routes', async () => {
    const response = await app.inject({ method: 'GET', url: 'http://localhost/openapi/v1.json' });
    expect(response.statusCode).toBe(200);
    const spec = response.json() as OpenApiDocument;
    // Served spec keys are OpenAPI-style (`{id}`), not router-style (`:id`).
    expect(Object.keys(spec.paths).sort()).toEqual(['/api/v1/users', '/api/v1/users/{id}']);
  });

  it('the whole /openapi.json still lists all non-excluded routes', async () => {
    const response = await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' });
    expect(response.statusCode).toBe(200);
    const spec = response.json() as OpenApiDocument;
    expect(Object.keys(spec.paths).sort()).toEqual([
      '/api/v1/users',
      '/api/v1/users/{id}',
      '/other/thing',
    ]);
  });

  it('the spec routes and the docs route are in NO document', async () => {
    const whole = (
      await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' })
    ).json() as OpenApiDocument;
    const named = (
      await app.inject({ method: 'GET', url: 'http://localhost/openapi/v1.json' })
    ).json() as OpenApiDocument;
    for (const spec of [whole, named]) {
      expect(spec.paths['/openapi.json']).toBeUndefined();
      expect(spec.paths['/openapi/v1.json']).toBeUndefined();
      expect(spec.paths['/docs']).toBeUndefined();
    }
  });

  it('serves the named document as JSON with the application/json content type', async () => {
    const response = await app.inject({ method: 'GET', url: 'http://localhost/openapi/v1.json' });
    expect(response.headers.get('content-type')).toContain('application/json');
  });
});

describe('Swagger UI page with an empty documents map', () => {
  it('keeps the single `url:` line and emits no spec selector for `documents: {}`', async () => {
    const empty = createApplication({
      plugins: [RuntimePlugin(), OpenApiPlugin({ swagger: { assets: 'cdn' }, documents: {} })],
    });
    await empty.start();
    try {
      const response = await empty.inject({ method: 'GET', url: 'http://localhost/docs' });
      expect(response.statusCode).toBe(200);
      const html = response.body ?? '';
      expect(html).toContain('url: "/openapi.json"');
      expect(html).not.toContain('urls:');
      expect(html).not.toContain('urls.primaryName');
    } finally {
      await empty.stop();
    }
  });
});

describe('operation security refused at start-up', () => {
  it('fails the start when a route in a named document names a scheme the document does not declare', async () => {
    const refused = createApplication({
      plugins: [
        RuntimePlugin(),
        OpenApiPlugin({
          swagger: false,
          securitySchemes: {
            bearer: { type: 'http', scheme: 'bearer' },
            apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key' },
          },
          documents: {
            partner: {
              prefixes: ['/partner'],
              securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
            },
          },
        }),
      ],
    });
    refused.router.get('/partner/orders', {
      schema: { security: [{ apiKey: [] }] },
      handler: (ctx) => ctx.response.json({}),
    });
    await expect(refused.start()).rejects.toThrow(
      /OpenAPI document "partner": GET \/partner\/orders requires the scheme 'apiKey'/,
    );
    await refused.stop().catch(() => undefined);
  });
});
