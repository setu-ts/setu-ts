/**
 * M143l §3.6 (D6): several documents in one Swagger UI — the pure membership
 * and per-document option helpers in `generators/documents.ts`, plus the
 * service-level `getDocument` behaviours that live on `OpenApiService`
 * (unknown name, inheritance, the empty-document warning).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IApplication, RouteInfo } from '@setu-ts/common';
import { withSecurityMetadata } from '@setu-ts/common';
import { OpenApiService } from '../../src/services/openapi-service.ts';
import { OpenApiPlugin } from '../../src/index.ts';
import {
  documentContains,
  memberRoutes,
  validateDocuments,
} from '../../src/generators/documents.ts';
import { OpenApiDocumentOptionsError } from '../../src/errors.ts';
import type { OpenApiDocument } from '../../src/index.ts';

/**
 * Builds a minimal `RouteInfo` for membership tests. A route with no `schema`
 * and no `owner` is never excluded by `isRouteExcluded`, so it is included in
 * the whole document and is a member of any document whose prefix matches it.
 */
function route(method: string, path: string, owner?: string): RouteInfo {
  const definition: RouteInfo['definition'] = {
    handler: () => {
      throw new Error('not used');
    },
  };
  return {
    method: method as RouteInfo['method'],
    path,
    ...(owner !== undefined ? { owner } : {}),
    definition,
  };
}

/** A minimal application whose router reports the given routes. */
function appWith(routes: readonly RouteInfo[]): IApplication {
  return {
    router: { listRoutes: () => routes },
  } as unknown as IApplication;
}

describe('documentContains (§3.6 membership)', () => {
  it('matches a string prefix at a segment boundary: the prefix itself and a child', () => {
    expect(documentContains(['/api/v1'], '/api/v1')).toBe(true);
    expect(documentContains(['/api/v1'], '/api/v1/users')).toBe(true);
    expect(documentContains(['/api/v1'], '/api/v1/users/:id')).toBe(true);
  });

  it('does NOT match a string prefix that is a prefix of a longer segment', () => {
    // `/api/v10` is a longer segment, not a child of `/api/v1`.
    expect(documentContains(['/api/v1'], '/api/v10')).toBe(false);
    expect(documentContains(['/api/v1'], '/api/v10/users')).toBe(false);
  });

  it('does not match a string prefix that is shorter than the path segment', () => {
    expect(documentContains(['/api'], '/api/v1')).toBe(true); // `/api` is a boundary parent
    expect(documentContains(['/ap'], '/api/v1')).toBe(false); // `/ap` is not a boundary
  });

  it('matches a RegExp entry with test()', () => {
    expect(documentContains([/\/internal\//], '/internal/metrics')).toBe(true);
    expect(documentContains([/\/internal\//], '/public/metrics')).toBe(false);
  });

  it('matches every route for a RegExp prefix with the g flag (no lastIndex skip)', () => {
    // A `g` flag makes `test()` advance `lastIndex`, so successive calls skip
    // routes; the membership check must match with a fresh copy.
    const prefix = /^\/api/g;
    for (const path of ['/api/a', '/api/b', '/api/c', '/api/d']) {
      expect(documentContains([prefix], path)).toBe(true);
    }
    // And through the full membership helper, over four routes.
    const members = memberRoutes(
      [
        route('GET', '/api/a'),
        route('GET', '/api/b'),
        route('GET', '/api/c'),
        route('GET', '/api/d'),
      ],
      [/^\/api/g],
      new Set(),
      new Set(),
    );
    expect(members.map((r) => r.path)).toEqual(['/api/a', '/api/b', '/api/c', '/api/d']);
  });

  it('keeps a sticky (y) RegExp prefix anchored at the start of the pattern', () => {
    // `y` changes what matches: `test()` matches only at `lastIndex`, which the
    // fresh copy starts at 0. Dropping it would make `/\/api/y` match anywhere.
    const prefix = /\/api/y;
    expect(documentContains([prefix], '/api/users')).toBe(true);
    expect(documentContains([prefix], '/internal/api/users')).toBe(false);
    // Stateless across calls, including a caller's regex left mid-string.
    prefix.lastIndex = 3;
    expect(documentContains([prefix], '/api/users')).toBe(true);
    expect(documentContains([prefix], '/api/orders')).toBe(true);
    expect(documentContains([prefix], '/internal/api/users')).toBe(false);
  });

  it('matches when ANY of several prefixes matches', () => {
    expect(documentContains(['/api/v1', /legacy/], '/legacy/orders')).toBe(true);
    expect(documentContains(['/api/v1', /legacy/], '/api/v1/x')).toBe(true);
    expect(documentContains(['/api/v1', /legacy/], '/other')).toBe(false);
  });

  it('matches nothing for an empty prefix list', () => {
    expect(documentContains([], '/api/v1')).toBe(false);
  });
});

describe('validateDocuments (§3.6 name grammar and prefix refusal)', () => {
  it('accepts a valid name and a valid prefix', () => {
    expect(() =>
      validateDocuments({ v1: { prefixes: ['/api/v1'] }, 'api-v1': { prefixes: [/x/] } }),
    ).not.toThrow();
  });

  it.each([
    { name: 'Default', why: 'an uppercase letter' },
    { name: 'a_b', why: 'an underscore' },
    { name: '9abc', why: 'a leading digit' },
    { name: 'default', why: 'the reserved name' },
  ])('refuses the name $name ($why) with reason document-name', ({ name }) => {
    expect(() => validateDocuments({ [name]: { prefixes: ['/x'] } })).toThrow(
      expect.objectContaining({ name: 'OpenApiDocumentOptionsError', reason: 'document-name' }),
    );
  });

  it.each([
    { prefix: '/api/v1/', why: 'a trailing slash' },
    { prefix: '/api/v1/*', why: 'a trailing glob' },
    { prefix: '/api/v1/**', why: 'the springdoc double-glob habit' },
  ])('refuses the string prefix $prefix ($why) with reason document-prefix', ({ prefix }) => {
    expect(() => validateDocuments({ v1: { prefixes: [prefix] } })).toThrow(
      expect.objectContaining({ name: 'OpenApiDocumentOptionsError', reason: 'document-prefix' }),
    );
  });

  it('allows a RegExp prefix as-is (no trailing-slash rule applies)', () => {
    expect(() => validateDocuments({ v1: { prefixes: [/\/api\/v1\//] } })).not.toThrow();
  });

  it('reports the offending name and prefix in the message', () => {
    try {
      validateDocuments({ Bad: { prefixes: ['/x/'] } });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(OpenApiDocumentOptionsError);
      expect((error as Error).message).toContain('Bad');
    }
    try {
      validateDocuments({ v1: { prefixes: ['/x/'] } });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as Error).message).toContain('/x/');
    }
  });
});

describe('memberRoutes (§3.6 membership minus whole-document exclusions)', () => {
  const routes = [
    route('GET', '/api/v1/users'),
    route('GET', '/api/v10/users'),
    route('GET', '/other'),
    route('GET', '/health', 'health-plugin'),
  ];

  it('includes only routes whose pattern matches a prefix AND that are not excluded', () => {
    const members = memberRoutes(
      routes,
      ['/api/v1'],
      new Set(['/other']),
      new Set(['health-plugin']),
    );
    expect(members.map((r) => r.path)).toEqual(['/api/v1/users']);
  });

  it('honours a RegExp prefix', () => {
    const members = memberRoutes(routes, [/\/api\/v10\//], new Set(), new Set());
    expect(members.map((r) => r.path)).toEqual(['/api/v10/users']);
  });

  it('excludes a route whose owner is in excludedOwners even if the prefix matches', () => {
    const health = route('GET', '/api/v1/health', 'health-plugin');
    const members = memberRoutes([health], ['/api/v1'], new Set(), new Set(['health-plugin']));
    expect(members).toEqual([]);
  });
});

describe('OpenApiService.getDocument (§3.6 named documents)', () => {
  it('validates documents in the constructor, refusing a bad name', () => {
    // The service is exported and a direct user can construct it, so an
    // invalid document name is refused at construction, not only in the plugin.
    expect(
      () => new OpenApiService({ app: appWith([]), documents: { Bad: { prefixes: ['/x'] } } }),
    ).toThrow(
      expect.objectContaining({ name: 'OpenApiDocumentOptionsError', reason: 'document-name' }),
    );
  });

  it('throws reason unknown-document for an unregistered name', () => {
    const service = new OpenApiService({
      app: appWith([]),
      documents: { v1: { prefixes: ['/api/v1'] } },
    });
    expect(() => service.getDocument('nope')).toThrow(
      expect.objectContaining({ name: 'OpenApiDocumentOptionsError', reason: 'unknown-document' }),
    );
  });

  it('throws unknown-document when no documents are configured at all', () => {
    const service = new OpenApiService({ app: appWith([]) });
    expect(() => service.getDocument('v1')).toThrow(
      expect.objectContaining({ reason: 'unknown-document' }),
    );
  });

  it('refuses a prototype name like constructor with reason unknown-document', () => {
    // `documents['constructor']` reads through the prototype chain; the lookup
    // must be an own-property check, so the name is refused as unknown.
    const service = new OpenApiService({
      app: appWith([]),
      documents: { v1: { prefixes: ['/api/v1'] } },
    });
    expect(() => service.getDocument('constructor')).toThrow(
      expect.objectContaining({ name: 'OpenApiDocumentOptionsError', reason: 'unknown-document' }),
    );
  });

  it('inherits the plugin title when the named document leaves it unset', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/api/v1/x')]),
      title: 'Plugin Title',
      documents: { v1: { prefixes: ['/api/v1'] } },
    });
    const doc = service.getDocument('v1');
    expect((doc.info as { title: string }).title).toBe('Plugin Title');
  });

  it('uses the named document title when it overrides the plugin title', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/api/v1/x')]),
      title: 'Plugin Title',
      documents: { v1: { prefixes: ['/api/v1'], title: 'Doc Title' } },
    });
    const doc = service.getDocument('v1');
    expect((doc.info as { title: string }).title).toBe('Doc Title');
  });

  it('builds an empty document when the prefixes match no route and warns exactly once', () => {
    const warnings: string[] = [];
    const service = new OpenApiService({
      app: appWith([route('GET', '/other')]),
      onWarning: (message: string): void => {
        warnings.push(message);
      },
      documents: { empty: { prefixes: ['/nothing'] } },
    });
    const doc = service.getDocument('empty');
    expect(Object.keys(doc.paths as Record<string, unknown>)).toEqual([]);
    service.getDocument('empty'); // Cached — must not warn a second time.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('empty');
  });

  it('does not warn when the document matches at least one route', () => {
    const warnings: string[] = [];
    const service = new OpenApiService({
      app: appWith([route('GET', '/api/v1/x')]),
      onWarning: (message: string): void => {
        warnings.push(message);
      },
      documents: { v1: { prefixes: ['/api/v1'] } },
    });
    const doc = service.getDocument('v1');
    expect(Object.keys(doc.paths as Record<string, unknown>)).toEqual(['/api/v1/x']);
    expect(warnings).toHaveLength(0);
  });

  it('inherits every plugin field a document leaves unset', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/api/v1/x')]),
      title: 'Plugin Title',
      version: '9.9.9',
      description: 'Plugin description',
      contact: { email: 'team@example.com' },
      license: { name: 'MIT', url: '/license' },
      termsOfService: '/terms',
      externalDocs: { url: '/guide' },
      tags: [{ name: 'users' }],
      servers: [{ url: 'https://api.example.com' }],
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      security: [{ bearerAuth: [] }],
      deriveSecurity: { scheme: 'bearerAuth' },
      deriveRequestSchemas: true,
      deriveResponseStatus: true,
      deriveErrorResponses: true,
      errorSchema: 'rfc9457',
      documents: { v1: { prefixes: ['/api/v1'] } },
    });
    const doc = service.getDocument('v1');
    const info = doc.info as {
      title: string;
      version: string;
      description?: string;
      contact?: { email?: string };
      license?: { name: string; url?: string };
      termsOfService?: string;
    };
    expect(info.title).toBe('Plugin Title');
    expect(info.version).toBe('9.9.9');
    expect(info.description).toBe('Plugin description');
    expect(info.contact?.email).toBe('team@example.com');
    expect(info.license?.name).toBe('MIT');
    expect(info.license?.url).toBe('/license');
    expect(info.termsOfService).toBe('/terms');
    expect(doc.externalDocs).toEqual({ url: '/guide' });
    expect(doc.tags).toEqual([{ name: 'users' }]);
    expect(doc.servers).toEqual([{ url: 'https://api.example.com' }]);
    expect(doc.security).toEqual([{ bearerAuth: [] }]);
  });

  it('includes only member routes in the named document, leaving the whole document intact', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/api/v1/a'), route('GET', '/other/b')]),
      documents: { v1: { prefixes: ['/api/v1'] } },
    });
    const named = service.getDocument('v1');
    expect(Object.keys(named.paths as Record<string, unknown>)).toEqual(['/api/v1/a']);
    const whole = service.getSpec();
    expect(Object.keys(whole.paths as Record<string, unknown>).sort()).toEqual([
      '/api/v1/a',
      '/other/b',
    ]);
  });
});

describe('named document security (review: undeclared schemes)', () => {
  const bearer = { type: 'http', scheme: 'bearer' };
  const apiKey = { type: 'apiKey', in: 'header', name: 'x-api-key' };

  it('refuses a document whose inherited security names a scheme it does not declare', () => {
    expect(
      () =>
        new OpenApiService({
          app: appWith([]),
          securitySchemes: { bearer },
          security: [{ bearer: [] }],
          documents: { partner: { prefixes: ['/p'], securitySchemes: { apiKey } } },
        }),
    ).toThrow(
      expect.objectContaining({
        name: 'OpenApiDocumentOptionsError',
        reason: 'document-security',
        message: expect.stringMatching(/"partner".*'bearer'.*the plugin's security/),
      }),
    );
  });

  it('refuses a document whose inherited deriveSecurity names an undeclared scheme', () => {
    expect(
      () =>
        new OpenApiService({
          app: appWith([]),
          securitySchemes: { bearer },
          deriveSecurity: { scheme: 'bearer' },
          documents: { partner: { prefixes: ['/p'], securitySchemes: { apiKey }, security: [] } },
        }),
    ).toThrow(
      expect.objectContaining({
        reason: 'document-security',
        message: expect.stringMatching(/the plugin's deriveSecurity/),
      }),
    );
  });

  it('deriveSecurity: false is the way out, and the document derives no security', () => {
    const guarded = withSecurityMetadata(
      async (_ctx, next) => {
        await next();
      },
      { authenticated: true },
    );
    const routes: RouteInfo[] = [
      {
        method: 'GET',
        path: '/p/x',
        definition: { handler: () => undefined as never, middleware: [guarded] },
      },
    ];
    const service = new OpenApiService({
      app: appWith(routes),
      securitySchemes: { bearer },
      deriveSecurity: { scheme: 'bearer' },
      documents: {
        partner: {
          prefixes: ['/p'],
          securitySchemes: { apiKey },
          security: [],
          deriveSecurity: false,
        },
      },
    });
    const doc = service.getDocument('partner') as unknown as OpenApiDocument;
    expect(doc.paths['/p/x']?.get).toBeDefined();
    expect(doc.paths['/p/x']?.get?.security).toBeUndefined();
    // The whole document still derives its own scheme.
    const whole = service.getSpec() as unknown as OpenApiDocument;
    expect(whole.paths['/p/x']?.get?.security).toEqual([{ bearer: [] }]);
  });

  it('the plugin factory refuses it too, before registration', () => {
    expect(() =>
      OpenApiPlugin({
        securitySchemes: { bearer },
        security: [{ bearer: [] }],
        documents: { partner: { prefixes: ['/p'], securitySchemes: { apiKey } } },
      }),
    ).toThrow(expect.objectContaining({ reason: 'document-security' }));
  });

  it('keeps building a document whose requirements name only declared schemes, or none', () => {
    expect(
      () =>
        new OpenApiService({
          app: appWith([]),
          securitySchemes: { bearer },
          security: [{ bearer: [] }],
          documents: {
            inherits: { prefixes: ['/a'] },
            own: { prefixes: ['/b'], securitySchemes: { apiKey }, security: [{ apiKey: [] }] },
            open: { prefixes: ['/c'], securitySchemes: { apiKey }, security: [] },
          },
        }),
    ).not.toThrow();
  });
});

describe('operation security at build (review: a route names an undeclared scheme)', () => {
  const bearer = { type: 'http', scheme: 'bearer' };
  const apiKey = { type: 'apiKey', in: 'header', name: 'x-api-key' };

  /** A route whose own `schema.security` names the given scheme. */
  function securedRoute(path: string, scheme: string): RouteInfo {
    return {
      method: 'GET',
      path,
      definition: {
        handler: () => undefined as never,
        schema: { security: [{ [scheme]: [] }] },
      },
    };
  }

  // One table, both document kinds: the whole document (`getSpec`) and a named
  // document (`getDocument`) run the same build check.
  const kinds = [
    {
      kind: 'the whole document',
      label: /"default" \(the whole document\)/,
      service: () =>
        new OpenApiService({
          app: appWith([securedRoute('/p/x/:id', 'apiKey')]),
          securitySchemes: { bearer },
        }),
      build: (service: OpenApiService) => service.getSpec(),
    },
    {
      kind: 'a named document',
      label: /"partner"/,
      service: () =>
        new OpenApiService({
          app: appWith([securedRoute('/p/x/:id', 'apiKey')]),
          securitySchemes: { bearer, apiKey },
          documents: { partner: { prefixes: ['/p'], securitySchemes: { bearer } } },
        }),
      build: (service: OpenApiService) => service.getDocument('partner'),
    },
  ];

  for (const { kind, label, service, build } of kinds) {
    it(`refuses ${kind} whose route schema.security names an undeclared scheme`, () => {
      expect(() => build(service())).toThrow(
        expect.objectContaining({
          name: 'OpenApiDocumentOptionsError',
          reason: 'document-security',
          message: expect.stringMatching(
            new RegExp(
              `${label.source}: GET /p/x/\\{id\\} requires the scheme 'apiKey'.*Declared: bearer\\.`,
            ),
          ),
        }),
      );
    });
  }

  it('builds the whole document when the route names a declared scheme, while the named one refuses', () => {
    const service = kinds[1]!.service();
    const whole = service.getSpec() as unknown as OpenApiDocument;
    expect(whole.paths['/p/x/{id}']?.get?.security).toEqual([{ apiKey: [] }]);
    expect(() => service.getDocument('partner')).toThrow(OpenApiDocumentOptionsError);
  });

  it('names (none) when the document declares no scheme', () => {
    const service = new OpenApiService({ app: appWith([securedRoute('/x', 'apiKey')]) });
    expect(() => service.getSpec()).toThrow(/Declared: \(none\)\./);
  });

  it('keeps building derived, public and declared operation requirements', () => {
    const guarded = withSecurityMetadata(
      async (_ctx, next) => {
        await next();
      },
      { authenticated: true },
    );
    const routes: RouteInfo[] = [
      {
        method: 'GET',
        path: '/p/derived',
        definition: { handler: () => undefined as never, middleware: [guarded] },
      },
      {
        method: 'POST',
        path: '/p/public',
        definition: { handler: () => undefined as never, schema: { security: [] } },
      },
      securedRoute('/p/declared', 'apiKey'),
    ];
    const service = new OpenApiService({
      app: appWith(routes),
      securitySchemes: { bearer, apiKey },
      deriveSecurity: { scheme: 'bearer' },
      documents: { partner: { prefixes: ['/p'] } },
    });
    const whole = service.getSpec() as unknown as OpenApiDocument;
    expect(whole.paths['/p/derived']?.get?.security).toEqual([{ bearer: [] }]);
    expect(whole.paths['/p/public']?.post?.security).toEqual([]);
    const named = service.getDocument('partner') as unknown as OpenApiDocument;
    expect(named.paths['/p/declared']?.get?.security).toEqual([{ apiKey: [] }]);
  });
});
