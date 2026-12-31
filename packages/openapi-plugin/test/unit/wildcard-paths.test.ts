/**
 * A `*` wildcard route is documented as a path parameter, not a literal star.
 *
 * The router matches a trailing `*` against the rest of the path and an
 * earlier `*` against one segment, so the document says the same: the
 * template names a parameter (`/files/{wildcard}`), the parameter carries what
 * it matches as its description and, for the rest form, the
 * `x-setu-wildcard` extension. A params schema addresses the star under the
 * `'*'` key.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { RouteInfo } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
import type { OpenApiDocument, OpenApiParameter } from '../../src/generators/openapi-generator.ts';

function route(path: string, schema?: RouteInfo['definition']['schema']): RouteInfo {
  return {
    method: 'GET',
    path,
    definition: {
      handler: () => {
        throw new Error('not used');
      },
      ...(schema !== undefined ? { schema } : {}),
    },
  };
}

function pathParametersOf(doc: OpenApiDocument, path: string): readonly OpenApiParameter[] {
  return ((doc.paths[path] as { get?: { parameters?: readonly OpenApiParameter[] } })?.get
    ?.parameters ?? []) as readonly OpenApiParameter[];
}

describe('a `*` wildcard route is documented as a path parameter', () => {
  it('documents `/files/*` as `/files/{wildcard}` with the rest-of-path parameter', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([route('/files/*')]);
    expect(Object.keys(doc.paths)).toEqual(['/files/{wildcard}']);
    expect(pathParametersOf(doc, '/files/{wildcard}')).toEqual([
      {
        name: 'wildcard',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'The rest of the path. It may contain slashes.',
        'x-setu-wildcard': true,
      },
    ]);
  });

  it('documents a `prefix*` ending as `prefix{wildcard}`', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([route('/files/v*')]);
    expect(Object.keys(doc.paths)).toEqual(['/files/v{wildcard}']);
    const parameter = pathParametersOf(doc, '/files/v{wildcard}')[0];
    expect(parameter?.name).toBe('wildcard');
    expect(parameter?.description).toBe('The rest of the path. It may contain slashes.');
    expect(parameter?.['x-setu-wildcard']).toBe(true);
  });

  it('documents a star that is not the last segment as a one-segment parameter', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([
      route('/files/*/edit'),
    ]);
    expect(Object.keys(doc.paths)).toEqual(['/files/{wildcard}/edit']);
    expect(pathParametersOf(doc, '/files/{wildcard}/edit')).toEqual([
      {
        name: 'wildcard',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        description: 'One path segment.',
      },
    ]);
  });

  it('names the second star, and a star beside a `:wildcard`, `wildcard2` onward', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([
      route('/a/*/middle/*'),
      route('/b/:wildcard/*'),
    ]);
    const two = pathParametersOf(doc, '/a/{wildcard}/middle/{wildcard2}');
    expect(two.map((parameter) => parameter.name)).toEqual(['wildcard', 'wildcard2']);
    // The first (mid-path) star matches one segment; the trailing one the rest.
    expect(two[0]?.description).toBe('One path segment.');
    expect(two[0]).not.toHaveProperty('x-setu-wildcard');
    expect(two[1]?.description).toBe('The rest of the path. It may contain slashes.');
    const beside = pathParametersOf(doc, '/b/{wildcard}/{wildcard2}');
    expect(beside.map((parameter) => parameter.name)).toEqual(['wildcard', 'wildcard2']);
  });

  it('lets a params schema declaring `*` supply the schema, without a second parameter', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([
      route('/files/*', { params: z.object({ '*': z.string().min(1) }) }),
    ]);
    const parameters = pathParametersOf(doc, '/files/{wildcard}');
    expect(parameters).toHaveLength(1);
    expect(parameters[0]).toEqual({
      name: 'wildcard',
      in: 'path',
      required: true,
      schema: { type: 'string', minLength: 1 },
      description: 'The rest of the path. It may contain slashes.',
      'x-setu-wildcard': true,
    });
  });

  it('reads only the names the params schema declares', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([
      route('/r/:constructor', { params: z.object({ other: z.string() }) }),
    ]);
    expect(pathParametersOf(doc, '/r/{constructor}')[0]?.schema).toEqual({ type: 'string' });
  });

  it('derives the operation id from the parameter template', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([route('/files/*')]);
    expect(
      (doc.paths['/files/{wildcard}'] as { get?: { operationId: string } }).get?.operationId,
    ).toBe('get-files-by-wildcard');
  });

  it('leaves a route without a star exactly as it was', () => {
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([route('/users/:id')]);
    expect(Object.keys(doc.paths)).toEqual(['/users/{id}']);
    expect(pathParametersOf(doc, '/users/{id}')).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    ]);
  });
});
