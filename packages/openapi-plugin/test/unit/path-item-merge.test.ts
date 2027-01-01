/**
 * Path items merged across templates that differ only in parameter names.
 *
 * Two routes whose registered patterns differ only in what they NAME a path
 * parameter (`/users/:id`, `/users/:userId`) describe one resource, so the
 * document carries one path item under the first registered template; the
 * later route's operations join it with their path parameters renamed by
 * position. Templates differing in anything else stay separate, and the merge
 * holds in named documents and version documents too.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { IApplication, RouteInfo } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
import type {
  OpenApiDocument,
  OpenApiGeneratorOptions,
} from '../../src/generators/openapi-generator.ts';
import { OpenApiService } from '../../src/services/openapi-service.ts';

function route(
  method: RouteInfo['method'],
  path: string,
  schema?: RouteInfo['definition']['schema'],
): RouteInfo {
  return {
    method,
    path,
    definition: {
      handler: () => {
        throw new Error('not used');
      },
      ...(schema !== undefined ? { schema } : {}),
    },
  };
}

function generate(
  routes: readonly RouteInfo[],
  options: Partial<OpenApiGeneratorOptions> = {},
): OpenApiDocument {
  return new OpenApiGenerator({ title: 'T', version: '1', ...options }).generate(routes);
}

function pathsOf(doc: OpenApiDocument): string[] {
  return Object.keys(doc.paths);
}

/** The operations of one path item, keyed by method. */
function operationsOf(
  doc: OpenApiDocument,
  path: string,
): Record<string, { operationId: string; parameters?: readonly { name: string }[] }> {
  return doc.paths[path] as Record<
    string,
    { operationId: string; parameters?: readonly { name: string }[] }
  >;
}

describe('two templates differing only in parameter names share one path item', () => {
  it('merges the later operations under the first template, renaming the path parameters', () => {
    const warnings: string[] = [];
    const doc = generate(
      [
        route('GET', '/users/:id'),
        route('POST', '/users/:userId', { params: z.object({ userId: z.string().min(2) }) }),
      ],
      { onWarning: (message) => warnings.push(message) },
    );
    expect(pathsOf(doc)).toEqual(['/users/{id}']);
    const item = operationsOf(doc, '/users/{id}');
    expect(Object.keys(item).sort()).toEqual(['get', 'post']);
    // The first operation keeps its own id; the later one keeps the id its
    // own template derives — the merge changes no id.
    expect(item.get?.operationId).toBe('get-users-by-id');
    expect(item.post?.operationId).toBe('post-users-by-userId');
    // The later operation's path parameter is renamed to the first route's
    // name, by position; its own schema stays.
    const parameter = item.post?.parameters?.find((entry) => entry.name === 'id');
    expect(parameter).toBeDefined();
    const full = doc.paths['/users/{id}'] as unknown as {
      post?: { parameters?: readonly { name: string; schema: Record<string, unknown> }[] };
    };
    expect(full.post?.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string', minLength: 2 } },
    ]);
    // One warning per later template, naming both templates.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('/users/:id');
    expect(warnings[0]).toContain('/users/:userId');
    expect(warnings[0]).toContain('/users/{id}');
  });

  it('keeps the first operation when both register the same method, and says so', () => {
    const warnings: string[] = [];
    const doc = generate([route('GET', '/users/:id'), route('GET', '/users/:userId')], {
      onWarning: (message) => warnings.push(message),
    });
    expect(pathsOf(doc)).toEqual(['/users/{id}']);
    const item = operationsOf(doc, '/users/{id}');
    expect(item.get?.operationId).toBe('get-users-by-id');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('left out');
    expect(warnings[0]).toContain('/users/:userId');
  });

  it.each([
    [['GET /users/:id', 'POST /users/:userId', 'POST /users/:id'], '/users/{id}', 'post'],
    [['GET /files/:wildcard', 'GET /files/*'], '/files/{wildcard}', 'get'],
  ] as const)('keeps the first operation of %j', (routes, path, method) => {
    const warnings: string[] = [];
    const list = routes.map((entry) => {
      const [verb, pattern] = entry.split(' ');
      return route(verb as RouteInfo['method'], pattern!);
    });
    const first = generate(list.slice(0, -1));
    const doc = generate(list, { onWarning: (message) => warnings.push(message) });
    expect(pathsOf(doc)).toEqual([path]);
    expect(operationsOf(doc, path)[method]).toEqual(operationsOf(first, path)[method]);
    expect(warnings.at(-1)).toContain('is left out');
    expect(warnings.at(-1)).toContain(routes.at(-1)!.split(' ')[1]);
  });

  it.each([
    ['/files/*', '/files/:wildcard', '/files/{wildcard}'],
    ['/p/{x}', '/p/:x', '/p/{x}'],
  ])('documents the route that answers: %s before %s', (left, answering, path) => {
    const warnings: string[] = [];
    const doc = generate([route('GET', left), route('GET', answering)], {
      onWarning: (message) => warnings.push(message),
    });
    const alone = generate([route('GET', answering)]);
    expect(pathsOf(doc)).toEqual([path]);
    expect(operationsOf(doc, path).get).toEqual(operationsOf(alone, path).get);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`GET operation of "${left}" is left out`);
    expect(warnings[0]).toContain(`the route "${answering}", which answers it`);
  });

  it('documents a route that joins a path whose first route is left out', () => {
    const doc = generate(
      [
        route('GET', '/files/:id/*'),
        route('POST', '/files/:name/*'),
        route('GET', '/files/:id/:wildcard'),
      ],
      { onWarning: () => undefined },
    );
    expect(pathsOf(doc)).toEqual(['/files/{id}/{wildcard}']);
    const item = operationsOf(doc, '/files/{id}/{wildcard}');
    expect(item.get).toBeDefined();
    expect(item.post).toBeDefined();
  });

  it('takes the template of whichever route registered first', () => {
    const doc = generate([route('GET', '/users/:userId'), route('PUT', '/users/:id')]);
    expect(pathsOf(doc)).toEqual(['/users/{userId}']);
    const item = operationsOf(doc, '/users/{userId}');
    expect(item.put?.operationId).toBe('put-users-by-id');
    expect(item.put?.parameters).toEqual([
      { name: 'userId', in: 'path', required: true, schema: { type: 'string' } },
    ]);
  });

  it('keeps templates that differ in anything else separate', () => {
    const warnings: string[] = [];
    const routes = [
      route('GET', '/users/:id/posts'),
      route('GET', '/users/:userId'),
      route('GET', '/users/:id/comments'),
      // A wildcard is its own shape: it never merges with a named parameter.
      route('GET', '/files/*'),
      route('GET', '/files/:id'),
      route('POST', '/files/:id'),
    ];
    const doc = generate(routes, { onWarning: (message) => warnings.push(message) });
    expect(pathsOf(doc).sort()).toEqual([
      '/files/{id}',
      '/files/{wildcard}',
      '/users/{id}/comments',
      '/users/{id}/posts',
      '/users/{userId}',
    ]);
    // The two `/files` paths differ only in the parameter name.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"/files/*" and "/files/:id"');
    expect(warnings[0]).toContain('excludeFromDocument');
  });
});

describe('an optional last parameter documents without the marker', () => {
  it('documents /users/:id? as /users/{id} with a required parameter', () => {
    const doc = generate([route('GET', '/users/:id?')]);
    expect(pathsOf(doc)).toEqual(['/users/{id}']);
    const full = doc.paths['/users/{id}'] as unknown as {
      get?: { parameters?: readonly Record<string, unknown>[] };
    };
    expect(full.get?.parameters).toEqual([
      {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'Optional: the route also answers without it.',
      },
    ]);
  });

  it('shares one documented path with the required form and names both routes', () => {
    const warnings: string[] = [];
    const doc = generate([route('GET', '/users/:id?'), route('GET', '/users/:id')], {
      onWarning: (message) => warnings.push(message),
    });
    expect(pathsOf(doc)).toEqual(['/users/{id}']);
    expect(Object.keys(operationsOf(doc, '/users/{id}'))).toEqual(['get']);
    expect(operationsOf(doc, '/users/{id}').get?.operationId).toBe('get-users-by-id');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('left out');
    expect(warnings[0]).toContain('/users/:id?');
    expect(warnings[0]).toContain('/users/:id');
  });

  it('documents a parameter without the marker with no optional description', () => {
    const doc = generate([route('GET', '/users/:id')]);
    const full = doc.paths['/users/{id}'] as unknown as {
      get?: { parameters?: readonly Record<string, unknown>[] };
    };
    expect(full.get?.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    ]);
  });
});

describe('the merge holds in named and version documents', () => {
  const appWith = (routes: readonly RouteInfo[]): IApplication =>
    ({ router: { listRoutes: () => routes } }) as unknown as IApplication;

  it('merges inside a named document', () => {
    const service = new OpenApiService({
      app: appWith([route('GET', '/users/:id'), route('POST', '/users/:userId')]),
      documents: { users: { prefixes: ['/users'] } },
    });
    const doc = service.getDocument('users') as unknown as OpenApiDocument;
    expect(pathsOf(doc)).toEqual(['/users/{id}']);
    expect(Object.keys(operationsOf(doc, '/users/{id}')).sort()).toEqual(['get', 'post']);
  });

  it('merges inside a version document', () => {
    const versioned = (method: RouteInfo['method'], path: string): RouteInfo => ({
      method,
      path,
      definition: {
        handler: () => {
          throw new Error('not used');
        },
        version: 'v1',
      },
    });
    const service = new OpenApiService({
      app: appWith([versioned('GET', '/users/:id'), versioned('POST', '/users/:userId')]),
      documents: { v1: { prefixes: [/.*/], apiVersion: 'v1' } },
    });
    const doc = service.getDocument('v1') as unknown as OpenApiDocument;
    expect(pathsOf(doc)).toEqual(['/users/{id}']);
    expect(Object.keys(operationsOf(doc, '/users/{id}')).sort()).toEqual(['get', 'post']);
  });
});
