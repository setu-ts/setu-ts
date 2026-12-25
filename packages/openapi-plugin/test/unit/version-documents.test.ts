/**
 * OpenAPI documents by API version.
 *
 * A document with `apiVersion` keeps that version's routes, and a neutral route
 * only where no route of that version shares its method and path;
 * a document without it refuses when two versions of one method and path
 * would share one operation. `documents: {}` stays the single-document mode.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IApplication, RouteInfo } from '@setu-ts/common';
import { z } from 'zod-v4';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { OpenApiService } from '../../src/services/openapi-service.ts';
import { OpenApiPlugin } from '../../src/index.ts';
import { OpenApiDocumentOptionsError } from '../../src/errors.ts';
import type { OpenApiDocument } from '../../src/index.ts';

/** A minimal `RouteInfo`, optionally versioned, carrying its version in its operationId. */
function route(method: string, path: string, version?: string): RouteInfo {
  const id = `${method}${path}`.replace(/[^A-Za-z0-9]/g, '');
  return {
    method: method as RouteInfo['method'],
    path,
    definition: {
      handler: () => {
        throw new Error('not used');
      },
      // The operationId distinguishes which route a document documented while
      // staying unique per path.
      schema: {
        operationId:
          version === undefined ? `${id}Neutral` : `${id}${version.replace(/[^A-Za-z0-9]/g, '')}`,
      },
      ...(version === undefined ? {} : { version }),
    } as RouteInfo['definition'],
  };
}

/** A minimal application whose router reports the given routes. */
function appWith(routes: readonly RouteInfo[]): IApplication {
  return {
    router: { listRoutes: () => routes },
  } as unknown as IApplication;
}

describe('apiVersion documents', () => {
  it('keeps only the named version plus version-neutral routes', () => {
    const service = new OpenApiService({
      app: appWith([
        route('GET', '/items', 'v1'),
        route('GET', '/items', 'v2'),
        route('GET', '/health'),
      ]),
      documents: { v2: { prefixes: [/.*/], apiVersion: 'v2' } },
    });
    const doc = service.getDocument('v2') as unknown as OpenApiDocument;
    expect(Object.keys(doc.paths).sort()).toEqual(['/health', '/items']);
  });

  it('puts a neutral route in every versioned document that has no route of its own', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/items', 'v1'), route('GET', '/health')]),
      documents: {
        v1: { prefixes: [/.*/], apiVersion: 'v1' },
        v2: { prefixes: [/.*/], apiVersion: 'v2' },
      },
    });
    for (const name of ['v1', 'v2']) {
      const doc = service.getDocument(name) as unknown as OpenApiDocument;
      expect(Object.keys(doc.paths)).toContain('/health');
    }
    expect(Object.keys((service.getDocument('v1') as unknown as OpenApiDocument).paths)).toContain(
      '/items',
    );
    expect(
      Object.keys((service.getDocument('v2') as unknown as OpenApiDocument).paths),
    ).not.toContain('/items');
  });

  it('refuses a named document without apiVersion holding two versions of one operation', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/items', 'v1'), route('GET', '/items', 'v2')]),
      documents: { all: { prefixes: [/.*/] } },
    });
    let caught: unknown;
    try {
      service.getDocument('all');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenApiDocumentOptionsError);
    expect((caught as OpenApiDocumentOptionsError).reason).toBe('document-version');
    const message = (caught as Error).message;
    expect(message).toContain('GET /items');
    expect(message).toContain("'v1'");
    expect(message).toContain("'v2'");
    // A NAMED document's advice: what works there.
    expect(message).toContain('Set apiVersion on this document');
    expect(message).toContain('narrow its prefixes');
    expect(message).toContain('"all"');
  });

  it('refuses the whole document for the same collision', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/items', 'v1'), route('GET', '/items', 'v2')]),
    });
    expect(() => service.getSpec()).toThrow(
      expect.objectContaining({
        name: 'OpenApiDocumentOptionsError',
        reason: 'document-version',
        message: expect.stringContaining('"default" (the whole document)'),
      }),
    );
  });

  it('does not refuse two versions at different paths (the uri strategy)', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/v1/items', 'v1'), route('GET', '/v2/items', 'v2')]),
    });
    const doc = service.getSpec() as unknown as OpenApiDocument;
    expect(Object.keys(doc.paths).sort()).toEqual(['/v1/items', '/v2/items']);
  });
  it('keeps the single-document Swagger output for an empty documents map', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), OpenApiPlugin({ swagger: { assets: 'cdn' }, documents: {} })],
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: 'http://localhost/docs' });
      expect(response.statusCode).toBe(200);
      const html = response.body ?? '';
      expect(html).toContain('url: "/openapi.json"');
      expect(html).not.toContain('urls:');
    } finally {
      await app.stop();
    }
  });
});

describe('specEndpoint: false', () => {
  /** A header-versioned app with GET /items in versions 1 and 2, one document each. */
  function versionedApp(
    options: { readonly specEndpoint?: string | false; readonly exclude?: string[] } = {},
  ): ReturnType<typeof createApplication> {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [
        RuntimePlugin(),
        OpenApiPlugin({
          swagger: { assets: 'cdn' },
          documents: {
            v1: { prefixes: ['/items'], apiVersion: '1' },
            v2: { prefixes: ['/items'], apiVersion: '2' },
          },
          ...(options.specEndpoint === undefined ? {} : { specEndpoint: options.specEndpoint }),
          ...(options.exclude === undefined ? {} : { exclude: options.exclude }),
        }),
      ],
    });
    app.router.get('/items', {
      version: '1',
      handler: (ctx) => ctx.response.json({ version: '1' }),
    });
    app.router.get('/items', {
      version: '2',
      handler: (ctx) => ctx.response.json({ version: '2' }),
    });
    return app;
  }

  it('serves both named documents and no whole document, and Swagger lists no default', async () => {
    const app = versionedApp({ specEndpoint: false });
    await app.start();
    try {
      for (const name of ['v1', 'v2']) {
        const response = await app.inject({
          method: 'GET',
          url: `http://localhost/openapi/${name}.json`,
        });
        expect(response.statusCode).toBe(200);
        expect(Object.keys((response.json() as OpenApiDocument).paths)).toEqual(['/items']);
      }
      const whole = await app.inject({ method: 'GET', url: 'http://localhost/openapi.json' });
      expect(whole.statusCode).toBe(404);

      const docs = await app.inject({ method: 'GET', url: 'http://localhost/docs' });
      const html = docs.body ?? '';
      expect(html).toContain('"name":"v1"');
      expect(html).toContain('"name":"v2"');
      expect(html).not.toContain('"name":"default"');
      expect(html).not.toContain('urls.primaryName');
    } finally {
      await app.stop();
    }
  });

  it('refuses at start without it, naming the way out', async () => {
    const app = versionedApp();
    let caught: unknown;
    try {
      await app.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenApiDocumentOptionsError);
    expect((caught as Error).message).toMatch(/specEndpoint: false/);
    expect((caught as Error).message).toMatch(/apiVersion/);
  });

  it('lets exclude remove one path from the whole document', async () => {
    const app = versionedApp({ exclude: ['/items'] });
    await app.start();
    await app.stop();
  });

  it('refuses at construction with no named document to serve', () => {
    expect(() => OpenApiPlugin({ specEndpoint: false })).toThrow(/specEndpoint.*documents/s);
    expect(() => OpenApiPlugin({ specEndpoint: false, documents: {} })).toThrow(
      /specEndpoint.*documents/s,
    );
  });

  it("refuses swagger.primary 'default' when the whole document is off", () => {
    expect(() =>
      OpenApiPlugin({
        specEndpoint: false,
        documents: { v1: { prefixes: ['/items'] } },
        swagger: { primary: 'default' },
      }),
    ).toThrow(/swagger\.primary.*default.*specEndpoint/s);
  });

  it('advises only the registered documents when an unknown primary meets specEndpoint: false', () => {
    expect(() =>
      OpenApiPlugin({
        specEndpoint: false,
        documents: { v1: { prefixes: ['/items'] }, v2: { prefixes: ['/orders'] } },
        swagger: { primary: 'v9' },
      }),
    ).toThrow(/v9/);
    const refusal = (() => {
      try {
        OpenApiPlugin({
          specEndpoint: false,
          documents: { v1: { prefixes: ['/items'] }, v2: { prefixes: ['/orders'] } },
          swagger: { primary: 'v9' },
        });
        return '';
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(refusal).toContain('v1');
    expect(refusal).toContain('v2');
    expect(refusal).not.toContain("'default' for the whole document");
  });
});

describe('a neutral route beside a versioned one', () => {
  /** Header-versioned app: GET /items version 2, plus a neutral GET /items. */
  function neutralApp(
    options: { readonly specEndpoint?: string | false } = {},
  ): ReturnType<typeof createApplication> {
    const app = createApplication({
      versioning: { strategy: 'header', header: 'X-API-Version' },
      plugins: [
        RuntimePlugin(),
        OpenApiPlugin({
          swagger: false,
          documents: {
            v1: { prefixes: ['/items'], apiVersion: '1' },
            v2: { prefixes: ['/items'], apiVersion: '2' },
          },
          ...(options.specEndpoint === undefined ? {} : { specEndpoint: options.specEndpoint }),
        }),
      ],
    });
    app.router.get('/items', {
      version: '2',
      // Distinct operationIds, so the document's operation names the route it
      // documented.
      handler: (ctx: import('@setu-ts/common').IRequestContext) =>
        ctx.response.json({ version: '2' }),
      schema: { operationId: 'listItemsV2' },
    } as never);
    app.router.get('/items', {
      handler: (ctx: import('@setu-ts/common').IRequestContext) =>
        ctx.response.json({ version: 'neutral' }),
      schema: { operationId: 'listItemsNeutral' },
    } as never);
    return app;
  }

  it('is shadowed in an apiVersion document that names the versioned sibling', () => {
    for (const [label, routes] of [
      ['neutral-first', [route('GET', '/items'), route('GET', '/items', '2')]],
      ['versioned-first', [route('GET', '/items', '2'), route('GET', '/items')]],
    ] as const) {
      const service = new OpenApiService({
        app: appWith(routes),
        documents: { v2: { prefixes: [/.*/], apiVersion: '2' } },
      });
      const doc = service.getDocument('v2') as unknown as OpenApiDocument;
      expect(Object.keys(doc.paths), label).toEqual(['/items']);
      // The operation is the VERSIONED route's, whichever registered first:
      // the neutral sibling carries a different operationId.
      expect(doc.paths['/items']?.get?.operationId, label).toBe('GETitems2');
      expect(doc.paths['/items']?.get?.operationId, label).not.toBe('GETitemsNeutral');
    }
  });

  it('starts with one document per version, and each holds the right operation', async () => {
    const app = neutralApp({ specEndpoint: false });
    await app.start();
    try {
      const v1 = await app.inject({ method: 'GET', url: 'http://localhost/openapi/v1.json' });
      expect(v1.statusCode).toBe(200);
      // No route of version 1 exists, so the neutral route stands in.
      const v1Doc = v1.json() as OpenApiDocument;
      expect(Object.keys(v1Doc.paths)).toEqual(['/items']);
      expect(v1Doc.paths['/items']?.get?.operationId).toBe('listItemsNeutral');

      const v2 = await app.inject({ method: 'GET', url: 'http://localhost/openapi/v2.json' });
      expect(v2.statusCode).toBe(200);
      const v2Doc = v2.json() as OpenApiDocument;
      expect(Object.keys(v2Doc.paths)).toEqual(['/items']);
      expect(v2Doc.paths['/items']?.get?.operationId).toBe('listItemsV2');

      // The kernel serves the requested version over the neutral sibling, and
      // the anonymous request falls through to it.
      const anonymous = await app.inject({ method: 'GET', url: 'http://localhost/items' });
      expect(await anonymous.json()).toEqual({ version: 'neutral' });
      const versioned = await app.inject({
        method: 'GET',
        url: 'http://localhost/items',
        headers: { 'x-api-version': '2' },
      });
      expect(await versioned.json()).toEqual({ version: '2' });
    } finally {
      await app.stop();
    }
  });

  it('warns once when an apiVersion filter leaves the document empty', () => {
    const warnings: string[] = [];
    const service = new OpenApiService({
      app: appWith([route('GET', '/items', '1')]),
      onWarning: (message: string): void => {
        warnings.push(message);
      },
      documents: { v2: { prefixes: ['/items'], apiVersion: '2' } },
    });
    const doc = service.getDocument('v2') as unknown as OpenApiDocument;
    expect(Object.keys(doc.paths)).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"v2"');
    expect(warnings[0]).toContain('"2"');
    // Cached — must not warn a second time.
    service.getDocument('v2');
    expect(warnings).toHaveLength(1);
  });

  it('does not warn about apiVersion when the prefixes matched a route of that version', () => {
    const warnings: string[] = [];
    const service = new OpenApiService({
      app: appWith([route('GET', '/items', '2')]),
      onWarning: (message: string): void => {
        warnings.push(message);
      },
      documents: { v2: { prefixes: ['/items'], apiVersion: '2' } },
    });
    const doc = service.getDocument('v2') as unknown as OpenApiDocument;
    expect(Object.keys(doc.paths)).toEqual(['/items']);
    expect(warnings).toHaveLength(0);
  });

  it('is refused in the whole document, with the corrected message', async () => {
    const app = neutralApp();
    let caught: unknown;
    try {
      await app.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenApiDocumentOptionsError);
    expect((caught as Error).message).toContain('version-neutral');
    expect((caught as Error).message).toContain("version '2'");
    expect((caught as Error).message).toContain('GET /items');
    // The whole document's way out: named documents already exist here, so the
    // message offers no second copy of them.
    expect((caught as Error).message).toContain('specEndpoint: false');
  });

  it('is refused in a named document without a filter, naming the fixes that work there', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/items'), route('GET', '/items', '2')]),
      documents: { all: { prefixes: [/.*/] } },
    });
    let caught: unknown;
    try {
      service.getDocument('all');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OpenApiDocumentOptionsError);
    const message = (caught as Error).message;
    // Named-document fixes: apiVersion or narrower prefixes. specEndpoint:
    // false is already in effect for a named document, and `exclude` applies
    // to every document, so neither is offered.
    expect(message).toContain('Set apiVersion on this document');
    expect(message).toContain('narrow its prefixes');
    expect(message).not.toContain('specEndpoint');
    expect(message).not.toContain('exclude');
  });
});

describe('how a document says which version a call selects', () => {
  const HEADER = { in: 'header', name: 'X-API-Version' } as const;
  const MEDIA = { in: 'media-type', parameter: 'v' } as const;
  const handler = (): never => {
    throw new Error('not used');
  };

  /** The one operation of the document for version `1`, and the warnings of its build. */
  function operationOf(
    versionSelector: RouteInfo['versionSelector'],
    definition: Partial<RouteInfo['definition']> = {},
  ) {
    const warnings: string[] = [];
    const service = new OpenApiService({
      app: appWith([
        {
          method: 'POST',
          path: '/items',
          definition: { handler, version: '1', ...definition },
          ...(versionSelector === undefined ? {} : { versionSelector }),
        },
      ]),
      documents: { v1: { prefixes: [/.*/], apiVersion: '1' } },
      onWarning: (message) => warnings.push(message),
    });
    const document = service.getDocument('v1') as unknown as OpenApiDocument;
    return { operation: document.paths['/items']!.post!, warnings, service };
  }

  it('leaves an operation alone when the path names the version', () => {
    const { operation } = operationOf(undefined);
    expect(operation.parameters).toBeUndefined();
    expect(operation).not.toHaveProperty('x-setu-accept');
    expect(operation.responses['200']).toEqual({ description: 'Successful response' });
  });

  it('documents the version header, in the whole document too', () => {
    const parameter = {
      name: 'X-API-Version',
      in: 'header',
      required: true,
      description: 'Selects the API version of this operation.',
      schema: { type: 'string', enum: ['1'] },
      'x-setu-api-version': true,
    };
    const { operation, service, warnings } = operationOf(HEADER);
    expect(operation.parameters).toEqual([parameter]);
    expect(operation).not.toHaveProperty('x-setu-accept');
    expect(warnings).toEqual([]);
    const whole = service.getSpec() as unknown as OpenApiDocument;
    expect(whole.paths['/items']!.post!.parameters).toEqual([parameter]);
  });

  it('gives a neutral route the document’s version, and none in the whole document', () => {
    const neutral = operationOf(HEADER, { version: undefined } as never);
    expect(neutral.operation.parameters).toMatchObject([{ schema: { enum: ['1'] } }]);
    const whole = neutral.service.getSpec() as unknown as OpenApiDocument;
    expect(whole.paths['/items']!.post!.parameters).toBeUndefined();
  });

  it('leaves the header to a route that declares it, whatever its case', () => {
    const { operation } = operationOf(HEADER, {
      schema: { headers: z.object({ 'x-api-version': z.string() }) },
    });
    expect(operation.parameters).toEqual([
      { name: 'x-api-version', in: 'header', required: true, schema: { type: 'string' } },
    ]);
  });

  it.each(['application/json;v=1', 'application/json; v=1', 'Application/JSON;V="1"'])(
    'keeps %s, which names the version by hand, over its plain twin, and says so',
    (type) => {
      const byHand = z.object({ mine: z.string() });
      const content = { 'application/json': { schema: z.object({}) }, [type]: { schema: byHand } };
      const { operation, warnings } = operationOf(MEDIA, {
        schema: { response: { 200: { content } } } as never,
      });
      const documented = operation.responses['200']!.content!;
      expect(Object.keys(documented)).toEqual([type]);
      expect(operation['x-setu-accept']).toBe(type);
      expect(documented[type]!.schema!.properties).toHaveProperty('mine');
      expect(warnings).toEqual([
        `POST /items: response 200 declares both 'application/json' and '${type}', ` +
          `which are the same media type for this version; the document keeps '${type}'.`,
      ]);
    },
  );

  it('knows the same media type whatever the order of its parameters', () => {
    const content = { 'text/x;b=2;a=1': {}, 'text/x;v=1;a=1;b=2': {} };
    const { operation, warnings } = operationOf(MEDIA, {
      schema: { response: { 200: { content } } },
    });
    expect(Object.keys(operation.responses['200']!.content!)).toEqual(['text/x;v=1;a=1;b=2']);
    expect(warnings).toHaveLength(1);
  });

  it('adds the version to a media type it cannot read', () => {
    const { operation, warnings } = operationOf(MEDIA, {
      schema: { response: { 200: { content: { json: {} } } } },
    });
    expect(Object.keys(operation.responses['200']!.content!)).toEqual(['json;v=1']);
    expect(warnings).toEqual([]);
  });

  it.each(['Accept', 'content-type', 'Authorization'])(
    'warns once when the version header is %s, which OpenAPI ignores',
    (name) => {
      const { operation, warnings } = operationOf({ in: 'header', name });
      expect(operation.parameters).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining(`The API version header '${name}'`)]);
    },
  );

  it.each<[string, Record<number, unknown> | undefined, Record<string, string[]>, string]>([
    ['nothing declared', undefined, { 200: ['application/json;v=1'] }, '*/*;v=1'],
    ['a 204', { 204: { description: 'Gone' } }, { 204: [] }, '*/*;v=1'],
    ['a redirect', { 302: { description: 'Found' } }, { 302: [] }, '*/*;v=1'],
    [
      'a 201 without a schema beside a 409',
      { 201: { description: 'Made' }, 409: z.object({ why: z.string() }) },
      { 201: ['application/json;v=1'], 409: ['application/json'] },
      '*/*;v=1',
    ],
    [
      'two media types, and a second 2xx that repeats one',
      {
        200: { content: { 'application/pdf': {}, 'text/csv; charset=utf-8': {} } },
        206: { content: { 'application/pdf': {} } },
      },
      {
        200: ['application/pdf;v=1', 'text/csv; charset=utf-8;v=1'],
        206: ['application/pdf;v=1'],
      },
      'application/pdf;v=1, text/csv; charset=utf-8;v=1',
    ],
    [
      'a media type that names its version already',
      { 200: { content: { 'application/json; V=9': {} } } },
      { 200: ['application/json; V=9'] },
      'application/json; V=9',
    ],
  ])('versions the media types of %s', (_name, response, content, accept) => {
    const { operation } = operationOf(MEDIA, {
      ...(response === undefined ? {} : { schema: { response } }),
    });
    expect(operation.parameters).toBeUndefined();
    expect(operation['x-setu-accept']).toBe(accept);
    expect(
      Object.fromEntries(
        Object.entries(operation.responses).map(([status, value]) => [
          status,
          Object.keys(value.content ?? {}),
        ]),
      ),
    ).toEqual(content);
  });
});
