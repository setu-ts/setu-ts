/**
 * A response with a media type of its own (M143l §3.1): a route response may
 * declare `content` keyed by media type; an entry with no `schema` is the
 * OpenAPI 3.1 form for raw bytes. `schema` and `content` together are refused
 * at document build; a bare-schema response stays byte-identical to the
 * pre-change output.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { RouteInfo } from '@setu-ts/common';
import { withJsonSchema } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
import { OpenApiDocumentOptionsError } from '../../src/errors.ts';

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

function generator(): OpenApiGenerator {
  return new OpenApiGenerator({ title: 'T', version: '1' });
}

function response(
  doc: ReturnType<OpenApiGenerator['generate']>,
  path: string,
  status: string,
): Record<string, unknown> {
  const op = doc.paths[path]?.post as
    { responses: Record<string, Record<string, unknown>> } | undefined;
  return op?.responses[status] as Record<string, unknown>;
}

describe('a response with a media type of its own (§3.1)', () => {
  it('writes a schemaless media type as an empty object (raw bytes)', () => {
    const doc = generator().generate([
      route('POST', '/file', {
        response: { 200: { content: { 'application/pdf': {} } } },
      }),
    ]);
    expect(response(doc, '/file', '200').content).toEqual({
      'application/pdf': {},
    });
  });

  it('writes every media type it lists, schema and schemaless together', () => {
    const doc = generator().generate([
      route('POST', '/file', {
        response: {
          200: {
            content: {
              'application/json': { schema: z.object({ id: z.string() }) },
              'application/pdf': {},
            },
          },
        },
      }),
    ]);
    const content = response(doc, '/file', '200').content as Record<string, { schema?: unknown }>;
    expect(Object.keys(content).sort()).toEqual(['application/json', 'application/pdf']);
    expect(content['application/pdf']).toEqual({});
    expect(content['application/json']?.schema).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    });
  });

  it('refuses a response that carries both a schema and content, naming the route and status', () => {
    const gen = generator();
    expect(() =>
      gen.generate([
        route('POST', '/conflict', {
          response: {
            200: {
              schema: z.object({ id: z.string() }),
              content: { 'application/pdf': {} },
            },
          },
        }),
      ]),
    ).toThrow(OpenApiDocumentOptionsError);
    try {
      gen.generate([
        route('POST', '/conflict', {
          response: {
            200: {
              schema: z.object({ id: z.string() }),
              content: { 'application/pdf': {} },
            },
          },
        }),
      ]);
    } catch (error) {
      expect(error).toBeInstanceOf(OpenApiDocumentOptionsError);
      expect((error as OpenApiDocumentOptionsError).reason).toBe('response-schema-and-content');
      const message = (error as Error).message;
      expect(message).toContain('POST');
      expect(message).toContain('/conflict');
      expect(message).toContain('200');
    }
  });

  it('keeps a bare-schema response byte-identical to the pre-change output', () => {
    const doc = generator().generate([
      route('POST', '/bare', {
        response: { 200: z.object({ id: z.string() }) },
      }),
    ]);
    const res = response(doc, '/bare', '200');
    // Exactly the `application/json` arm, nothing else — the pre-change shape.
    expect(Object.keys(res.content as Record<string, unknown>)).toEqual(['application/json']);
    expect(res.content).toEqual({
      'application/json': {
        schema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    });
    // The whole response is the pre-change bytes: description + the json arm.
    expect(JSON.stringify(res)).toBe(
      '{"description":"Successful response","content":{"application/json":{"schema":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}}}}',
    );
  });

  it('treats a branded JSON Schema carrying a description as a schema, not a wrapper', () => {
    // A `withJsonSchema` object with a top-level `description` keyword is a
    // SCHEMA (the brand wins over the wrapper read), so its body is kept.
    const branded = withJsonSchema({
      type: 'object',
      description: 'A user',
      properties: { id: { type: 'string' } },
      required: ['id'],
    });
    const doc = generator().generate([
      route('POST', '/branded', { response: { 200: branded } }),
    ]);
    const res = response(doc, '/branded', '200');
    // The branded copy passes through VERBATIM: the body is kept (with its
    // description) and no `additionalProperties` marker is added.
    expect(res.content).toEqual({
      'application/json': {
        schema: {
          type: 'object',
          description: 'A user',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
    });
  });
});
