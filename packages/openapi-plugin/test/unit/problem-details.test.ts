/**
 * `errorSchema: 'rfc9457'` (M137b §3.7): one shared RFC 9457 `ProblemDetails`
 * component on every GENERATED error response, asserted field by field.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { MiddlewareFunction, RouteInfo } from '@setu-ts/common';
import { withValidationMetadata } from '@setu-ts/common';
import { requireAuth } from '@setu-ts/auth-plugin';

import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
import type {
  OpenApiDocument,
  OpenApiGeneratorOptions,
  OpenApiOperation,
} from '../../src/generators/openapi-generator.ts';
import { OpenApiService } from '../../src/services/openapi-service.ts';
import { OpenApiDocumentOptionsError } from '../../src/errors.ts';

const bodyBrand = (): MiddlewareFunction =>
  withValidationMetadata(() => Promise.resolve(), {
    target: 'body',
    schema: z.object({ a: z.string() }),
  });

function route(
  path: string,
  middleware: MiddlewareFunction[],
  response?: Record<number, unknown>,
): RouteInfo {
  return {
    method: 'POST',
    path,
    definition: {
      handler: () => undefined as never,
      middleware,
      ...(response !== undefined ? { schema: { response } } : {}),
    },
  };
}

function generate(
  routes: RouteInfo[],
  options: Partial<OpenApiGeneratorOptions> = {},
): OpenApiDocument {
  return new OpenApiGenerator({
    title: 'T',
    version: '1',
    errorSchema: 'rfc9457',
    ...options,
  }).generate(routes);
}

const post = (doc: OpenApiDocument, path: string): OpenApiOperation =>
  (doc.paths[path] as Record<string, OpenApiOperation>)['post'] as OpenApiOperation;

describe("errorSchema: 'rfc9457'", () => {
  it('declares a ProblemDetails component matching RFC 9457, field by field', () => {
    const doc = generate([route('/a', [requireAuth()])]);
    const component = (doc.components?.schemas as Record<string, unknown>)['ProblemDetails'];
    expect(component).toEqual({
      type: 'object',
      properties: {
        type: { type: 'string', format: 'uri-reference', default: 'about:blank' },
        title: { type: 'string' },
        status: { type: 'integer', minimum: 100, maximum: 599 },
        detail: { type: 'string' },
        instance: { type: 'string', format: 'uri-reference' },
        errors: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              message: { type: 'string' },
              code: { type: 'string' },
              location: {
                type: 'string',
                enum: ['body', 'query', 'params', 'headers', 'cookies'],
              },
            },
            required: ['field', 'message'],
          },
        },
        omittedErrors: { type: 'integer', minimum: 1 },
      },
    });
    const shape = component as { properties: Record<string, unknown>; required?: unknown };
    // RFC 9457 §3: every member optional, extension members allowed; and the
    // framework-default `message` member is not part of Problem Details.
    expect(shape.required).toBeUndefined();
    expect('additionalProperties' in shape).toBe(false);
    expect('message' in shape.properties).toBe(false);
    // The `errors` extension carries the check that failed: field and message
    // are required, code and location are not.
    const errors = shape.properties['errors'] as {
      items: { properties: Record<string, unknown>; required: string[] };
    };
    expect(errors.items.required).toEqual(['field', 'message']);
    expect(Object.keys(errors.items.properties).sort()).toEqual([
      'code',
      'field',
      'location',
      'message',
    ]);
    expect((errors.items.properties['location'] as { enum: string[] }).enum).toEqual([
      'body',
      'query',
      'params',
      'headers',
      'cookies',
    ]);
  });

  it('attaches it to every generated error response, including the validation 400', () => {
    const op = post(generate([route('/a', [requireAuth(), bodyBrand()])]), '/a');
    for (const status of ['400', '401', '415']) {
      expect(op.responses[status]?.content).toEqual({
        'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
      });
    }
    expect(op.responses['200']?.content).toBeUndefined();
  });

  it('gives a declared error response that names no body the Problem Details body', () => {
    const doc = generate([
      route('/a', [requireAuth()], {
        200: z.object({}),
        204: { description: 'Nothing' },
        302: { description: 'Elsewhere' },
        401: { description: 'Mine' },
        404: { description: 'Missing', headers: { 'X-Reason': { schema: z.string() } } },
        410: { description: 'Gone', content: {} },
      }),
    ]);
    const { responses } = post(doc, '/a');
    const content = {
      'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
    };
    expect(responses['401']).toEqual({ description: 'Mine', content });
    expect(responses['404']).toMatchObject({ description: 'Missing', content });
    expect(Object.keys(responses['404']?.headers ?? {})).toEqual(['X-Reason']);
    expect(responses['204']).not.toHaveProperty('content');
    expect(responses['302']).not.toHaveProperty('content');
    expect(responses['410']?.content ?? {}).toEqual({});
    expect(doc.components?.schemas).toHaveProperty('ProblemDetails');
  });

  it('documents no body for a declared error response without the option', () => {
    const op = post(
      generate([route('/a', [], { 404: { description: 'Missing' } })], {
        errorSchema: undefined,
      } as never),
      '/a',
    );
    expect(op.responses['404']).toEqual({ description: 'Missing' });
  });

  it('documents a declared bare-schema error response under both media types', () => {
    const schema = z.object({ missing: z.string() });
    const op = post(generate([route('/a', [], { 404: schema })]), '/a');
    const content = op.responses['404']?.content as Record<string, { schema: unknown }>;
    expect(Object.keys(content)).toEqual(['application/problem+json', 'application/json']);
    // Both keys carry the same schema — one resolved schema, two media types.
    expect(content['application/problem+json']).toBe(content['application/json']);
    expect(content['application/json'].schema).toEqual({
      type: 'object',
      properties: { missing: { type: 'string' } },
      required: ['missing'],
      additionalProperties: false,
    });
    expect(op.responses['404']?.description).toBe('Not found');
  });

  it('adds no ProblemDetails component for a declared schema alone', () => {
    const doc = generate([route('/a', [], { 404: z.object({ missing: z.string() }) })]);
    expect(doc.components?.schemas ?? {}).not.toHaveProperty('ProblemDetails');
  });

  it('documents a declared `{ schema, description }` error response under both media types', () => {
    const op = post(
      generate([
        route('/a', [], { 422: { schema: z.object({ a: z.string() }), description: 'Mine' } }),
      ]),
      '/a',
    );
    const content = op.responses['422']?.content as Record<string, unknown>;
    expect(Object.keys(content)).toEqual(['application/problem+json', 'application/json']);
    expect(op.responses['422']?.description).toBe('Mine');
  });

  it('keeps a bare-schema response at `application/json` only without the option', () => {
    const op = post(
      generate([route('/a', [], { 404: z.object({}) })], { errorSchema: undefined } as never),
      '/a',
    );
    expect(Object.keys(op.responses['404']?.content ?? {})).toEqual(['application/json']);
  });

  it('keeps a declared `content` response and every 2xx/3xx bare schema untouched', () => {
    const declared = { content: { 'application/pdf': {} } };
    const op = post(
      generate([
        route('/a', [], {
          200: z.object({ ok: z.boolean() }),
          302: z.object({ to: z.string() }),
          404: declared,
        }),
      ]),
      '/a',
    );
    expect(Object.keys(op.responses['200']?.content ?? {})).toEqual(['application/json']);
    expect(Object.keys(op.responses['302']?.content ?? {})).toEqual(['application/json']);
    expect(op.responses['404']?.content).toEqual({ 'application/pdf': {} });
  });

  it('survives a versioned document rewriting media types: both error keys stay', () => {
    // `versionMediaTypes` rewrites the media types of the 2xx responses only,
    // so a declared bare-schema error response keeps both keys.
    const versioned: RouteInfo = {
      method: 'POST',
      path: '/a',
      versionSelector: { in: 'media-type', parameter: 'v' },
      definition: {
        handler: () => undefined as never,
        schema: { response: { 200: z.object({}), 404: z.object({ missing: z.string() }) } },
      },
    };
    const doc = new OpenApiGenerator({
      title: 'T',
      version: '1',
      errorSchema: 'rfc9457',
    }).generate([versioned], '1');
    const op = post(doc, '/a');
    expect(Object.keys(op.responses['200']?.content ?? {})).toEqual(['application/json;v=1']);
    expect(Object.keys(op.responses['404']?.content ?? {})).toEqual([
      'application/problem+json',
      'application/json',
    ]);
  });

  it('adds no component when no generated error response exists', () => {
    const doc = generate([route('/a', [])]);
    expect(doc.components).toBeUndefined();
  });

  it('adds no body when omitted', () => {
    const op = post(
      generate([route('/a', [requireAuth()])], { errorSchema: undefined } as never),
      '/a',
    );
    expect(op.responses['401']).toEqual({ description: 'Unauthorized' });
  });

  it('lets an application schema named ProblemDetails keep its name', () => {
    const generator = new OpenApiGenerator({ title: 'T', version: '1', errorSchema: 'rfc9457' });
    generator.addSchema('ProblemDetails', z.object({ mine: z.string() }));
    const doc = generator.generate([route('/a', [requireAuth()])]);
    const schemas = doc.components?.schemas as Record<string, unknown>;
    expect(schemas['ProblemDetails']).toEqual({
      type: 'object',
      properties: { mine: { type: 'string' } },
      required: ['mine'],
      additionalProperties: false,
    });
    expect(schemas['ProblemDetails2']).toBeDefined();
    expect(post(doc, '/a').responses['401']?.content?.['application/problem+json']?.schema).toEqual(
      {
        $ref: '#/components/schemas/ProblemDetails2',
      },
    );
  });

  it('is purged and re-claimed on every generate()', () => {
    const generator = new OpenApiGenerator({ title: 'T', version: '1', errorSchema: 'rfc9457' });
    const first = generator.generate([route('/a', [requireAuth()])]);
    const second = generator.generate([route('/b', [])]);
    expect(first.components?.schemas).toHaveProperty('ProblemDetails');
    expect(second.components).toBeUndefined();
  });

  it('refuses any other value from the generator and the service', () => {
    const bad = {
      title: 'T',
      version: '1',
      errorSchema: 'rfc7807',
    } as unknown as OpenApiGeneratorOptions;
    for (const build of [
      () => new OpenApiGenerator(bad),
      () => new OpenApiService({ ...bad, app: {} as never, schemas: [] } as never),
    ]) {
      try {
        build();
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(OpenApiDocumentOptionsError);
        expect((error as OpenApiDocumentOptionsError).reason).toBe('error-schema');
        expect((error as Error).message).toContain('"rfc7807"');
      }
    }
  });
});
