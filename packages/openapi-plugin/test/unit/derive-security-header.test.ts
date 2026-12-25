import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { MiddlewareFunction, RouteInfo, RouteSchema } from '@setu-ts/common';
import { withIdempotencyMetadata, withSecurityMetadata } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  OpenApiDocumentOptionsError,
  OpenApiGenerator,
  OpenApiPlugin,
  OpenApiService,
} from '../../src/index.ts';
import type { OpenApiGeneratorOptions } from '../../src/index.ts';

const securitySchemes = {
  apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
  partner: { type: 'apiKey', in: 'header', name: 'X-Partner' },
  query: { type: 'apiKey', in: 'query', name: 'key' },
  bearer: { type: 'http', scheme: 'bearer' },
  reserved: { type: 'apiKey', in: 'header', name: 'authorization' },
};
const field = (name: string) => ({
  name,
  in: 'header',
  required: false,
  schema: { type: 'string' },
});
const pass = (): MiddlewareFunction => async (_ctx, next) => {
  await next();
};
const guard = withSecurityMetadata(pass(), { authenticated: true });
const open = withSecurityMetadata(pass(), { authenticated: false });

const route = (middleware: readonly MiddlewareFunction[], schema: RouteSchema = {}): RouteInfo => ({
  method: 'POST',
  path: '/orders',
  definition: { handler: (ctx) => ctx.response.send(), middleware: [...middleware], schema },
});
const parametersOf = (info: RouteInfo, options: Partial<OpenApiGeneratorOptions> = {}) =>
  new OpenApiGenerator({
    title: 't',
    version: '1',
    securitySchemes,
    deriveSecurity: { scheme: 'apiKey', headerParameter: true },
    ...options,
  }).generate([info]).paths['/orders']?.post?.parameters;

describe('deriveSecurity.headerParameter', () => {
  it('lists the header of a guarded route, and only when it is on', () => {
    expect(parametersOf(route([guard]))).toEqual([field('X-API-Key')]);
    expect(parametersOf(route([guard]), { deriveSecurity: { scheme: 'apiKey' } })).toBeUndefined();
    expect(
      parametersOf(route([guard]), {
        deriveSecurity: { scheme: 'apiKey', headerParameter: false },
      }),
    ).toBeUndefined();
  });

  it.each([
    ['a public route', route([open])],
    ['a route without a guard', route([pass()])],
    ['a route declared public', route([guard], { security: [] })],
    ['a route declared for a bearer token', route([guard], { security: [{ bearer: [] }] })],
    ['a route declared for a key in the query', route([guard], { security: [{ query: [] }] })],
    ['a scheme whose header is reserved', route([guard], { security: [{ reserved: [] }] })],
  ])('adds nothing to %s', (_, info) => {
    expect(parametersOf(info)).toBeUndefined();
  });

  it('adds nothing to a route that only inherits the document requirement', () => {
    expect(parametersOf(route([]), { security: [{ apiKey: [] }] })).toBeUndefined();
  });

  it('lists each header of a declared requirement once', () => {
    const security = [{ apiKey: [], partner: [] }, { apiKey: [] }];
    expect(parametersOf(route([], { security }))).toEqual([field('X-API-Key'), field('X-Partner')]);
  });

  it('leaves a header alone that the route declares or its idempotency key uses', () => {
    const headers = z.object({ 'x-api-key': z.string().min(8) });
    expect(parametersOf(route([guard], { headers }))).toMatchObject([
      { name: 'x-api-key', required: true, schema: { minLength: 8 } },
    ]);
    const key = withIdempotencyMetadata(pass(), {
      idempotent: true,
      keyHeader: 'x-api-key',
      required: true,
    });
    expect(parametersOf(route([guard, key]))).toHaveLength(1);
  });

  const refused = [
    ['a bearer scheme', 'bearer', "is not declared as an apiKey scheme with in: 'header'"],
    ['a key in the query', 'query', "is not declared as an apiKey scheme with in: 'header'"],
    ['a reserved header', 'reserved', 'reads the header authorization'],
  ] as const;

  it.each(refused)('refuses %s in the generator, the service and the plugin', (_, scheme, text) => {
    const options = {
      title: 't',
      version: '1',
      securitySchemes,
      deriveSecurity: { scheme, headerParameter: true },
    };
    const app = createApplication({ plugins: [RuntimePlugin()] });
    for (const build of [
      () => new OpenApiGenerator(options),
      () => new OpenApiService({ ...options, app }),
      () => OpenApiPlugin(options),
    ]) {
      expect(build).toThrow(OpenApiDocumentOptionsError);
      expect(build).toThrow(text);
    }
    expect(() => new OpenApiGenerator({ ...options, deriveSecurity: { scheme } })).not.toThrow();
  });

  it('holds each named document to its own effective scheme', () => {
    const deriveSecurity = { scheme: 'apiKey', headerParameter: true };
    const v1 = { prefixes: ['/v1'] };
    const build = (documents: Parameters<typeof OpenApiPlugin>[0]) => () =>
      OpenApiPlugin({ securitySchemes, deriveSecurity, ...documents });
    expect(build({ documents: { v1 } })).not.toThrow();
    // The same name is another kind of scheme in this document.
    const own = { apiKey: securitySchemes.bearer };
    expect(build({ documents: { v1: { ...v1, securitySchemes: own } } })).toThrow(
      'OpenAPI document "v1": deriveSecurity.headerParameter',
    );
    expect(
      build({ documents: { v1: { ...v1, securitySchemes: own, deriveSecurity: false } } }),
    ).not.toThrow();
    expect(
      build({
        documents: { v1: { ...v1, deriveSecurity: { ...deriveSecurity, scheme: 'query' } } },
      }),
    ).toThrow(OpenApiDocumentOptionsError);
  });

  it('serves the field in the whole document and in a named one', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        OpenApiPlugin({
          swagger: false,
          securitySchemes,
          deriveSecurity: { scheme: 'apiKey', headerParameter: true },
          documents: {
            keys: { prefixes: ['/orders'] },
            plain: { prefixes: ['/orders'], deriveSecurity: { scheme: 'apiKey' } },
          },
        }),
      ],
    });
    app.router.post('/orders', { middleware: [guard], handler: (ctx) => ctx.response.send() });
    await app.start();
    try {
      const parameters = async (path: string) => {
        const { body } = await app.inject({ method: 'GET', url: path });
        return JSON.parse(String(body)).paths['/orders'].post.parameters;
      };
      expect(await parameters('/openapi.json')).toEqual([field('X-API-Key')]);
      expect(await parameters('/openapi/keys.json')).toEqual([field('X-API-Key')]);
      expect(await parameters('/openapi/plain.json')).toBeUndefined();
    } finally {
      await app.stop();
    }
  });
});
