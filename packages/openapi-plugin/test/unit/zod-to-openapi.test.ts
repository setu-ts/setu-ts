/** Public transformer entry points with the supported Zod 4 range. @module */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { jsonSchemaOf, withJsonSchema } from '@setu-ts/common';
import { ZodToOpenApi, zodToOpenApi } from '../../src/transformers/zod-to-openapi.ts';
import { OpenApiGenerator } from '../../src/index.ts';
import type { OpenApiSchemaObject } from '../../src/index.ts';
import type { RouteInfo } from '@setu-ts/common';

describe('Zod to OpenAPI public entry points', () => {
  it('converts supported schemas through the convenience function', () => {
    expect(zodToOpenApi(z.string())).toEqual({ type: 'string' });
    expect(zodToOpenApi(z.object({ id: z.string() }))).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    });
  });

  it.each([undefined, null, 'not a schema', {}, { toJSONSchema: true }])(
    'degrades unrecognized input %j through both entry points',
    (schema) => {
      const reasons: string[] = [];
      const transformer = new ZodToOpenApi(undefined, {
        onUnrepresentable: ({ reason }) => reasons.push(reason),
      });
      expect(zodToOpenApi(schema)).toEqual({});
      expect(transformer.transform(schema)).toEqual({});
      expect(reasons).toEqual(['not a recognized zod schema']);
    },
  );

  it('lets a hook replace the root before conversion', () => {
    const schema = z.string();
    const transformer = new ZodToOpenApi((node) =>
      node === schema ? { $ref: '#/components/schemas/Named' } : undefined,
    );
    expect(transformer.transform(schema)).toEqual({ $ref: '#/components/schemas/Named' });
  });
});

describe('Branded JSON Schema pass-through (M143l §3.14)', () => {
  it('passes a branded schema through verbatim as a deep-frozen copy', () => {
    const source = withJsonSchema({
      type: 'object',
      properties: { id: { type: 'string' }, nested: { type: 'array', items: { type: 'number' } } },
      required: ['id'],
      enum: ['a', 'b'],
    });
    const result = new ZodToOpenApi().transform(source);
    expect(result).toEqual(source);
    expect(result).not.toBe(source);
    expect(Object.isFrozen(result)).toBe(true);
    const properties = (result as { properties: Record<string, unknown> }).properties;
    expect(Object.isFrozen(properties)).toBe(true);
    expect(Object.isFrozen(properties.id as object)).toBe(true);
    expect(Object.isFrozen(properties.nested as object)).toBe(true);
    expect(Object.isFrozen((properties.nested as { items: unknown }).items as object)).toBe(true);
    // The deep-freeze reaches ARRAY levels too, not just object levels.
    const asRecord = result as { enum: readonly unknown[] };
    expect(Object.isFrozen(asRecord.enum)).toBe(true);
    // Mutating the copy cannot reach the branded source: a strict-mode write
    // to a frozen property throws, and either way the source keeps its shape.
    expect(() => {
      (result as { type: string }).type = 'array';
      (properties.id as { type: string }).type = 'number';
    }).toThrow();
    expect(source).toEqual({
      type: 'object',
      properties: { id: { type: 'string' }, nested: { type: 'array', items: { type: 'number' } } },
      required: ['id'],
      enum: ['a', 'b'],
    });
    expect(jsonSchemaOf(source)).toBe(source);
  });

  it('returns a copy for the input side too and never the branded source', () => {
    const source = withJsonSchema({ type: 'string' });
    const transformer = new ZodToOpenApi();
    const inputSide = transformer.transform(source, 'input');
    expect(inputSide).toEqual({ type: 'string' });
    expect(inputSide).not.toBe(source);
    expect(Object.isFrozen(inputSide)).toBe(true);
  });

  it('lets the onSchema hook win over the brand', () => {
    const source = withJsonSchema({ type: 'string' });
    const transformer = new ZodToOpenApi((node) =>
      node === source ? { $ref: '#/components/schemas/Named' } : undefined,
    );
    expect(transformer.transform(source)).toEqual({ $ref: '#/components/schemas/Named' });
  });

  it('passes a branded object with a foreign toJSONSchema through via the brand', () => {
    const source = withJsonSchema({ type: 'object', properties: { a: { type: 'string' } } });
    (source as { toJSONSchema?: unknown }).toJSONSchema = () => ({ type: 'string' });
    const result = new ZodToOpenApi().transform(source);
    // The brand check comes first: the copy carries the object's own schema
    // shape, not the foreign `toJSONSchema()` output.
    expect(result).toEqual(
      expect.objectContaining({ type: 'object', properties: { a: { type: 'string' } } }),
    );
    expect(result).not.toEqual({ type: 'string' });
  });

  it('still degrades an unbranded plain object to {} and reports it', () => {
    const reasons: string[] = [];
    const transformer = new ZodToOpenApi(undefined, {
      onUnrepresentable: ({ reason }) => reasons.push(reason),
    });
    const plain = { type: 'object', properties: { id: { type: 'string' } } };
    expect(transformer.transform(plain)).toEqual({});
    expect(reasons).toEqual(['not a recognized zod schema']);
    expect(zodToOpenApi(plain)).toEqual({});
  });
});

describe('inlining a primitive definition (review: siblings and instance data)', () => {
  /** A structural stand-in for a zod schema that returns a fixed tree. */
  const producing = (tree: Record<string, unknown>) => ({
    toJSONSchema: () => structuredClone(tree),
  });
  /** The JSON body schema the generator documents for `body` (the hoisting path). */
  const bodyOf = (body: unknown): OpenApiSchemaObject => {
    const doc = new OpenApiGenerator({ title: 't', version: '1' }).generate([
      {
        method: 'POST',
        path: '/x',
        definition: { handler: () => undefined as never, schema: { body } },
      } as RouteInfo,
    ]);
    return doc.paths['/x']!.post!.requestBody!.content['application/json']!.schema;
  };

  it('conjoins an assertion sibling that names a keyword the definition carries', () => {
    const out = bodyOf(
      producing({
        type: 'object',
        properties: { code: { $ref: '#/$defs/__schema0', minLength: 2 } },
        $defs: { __schema0: { type: 'string', minLength: 5 } },
      }),
    );
    // Both constraints apply: the definition's 5 is not replaced by the 2.
    expect(out.properties?.['code']).toEqual({
      allOf: [{ type: 'string', minLength: 5 }],
      minLength: 2,
    });
  });

  it('keeps the definition when the reference also carries an allOf sibling', () => {
    const out = bodyOf(
      producing({
        type: 'object',
        properties: {
          code: { $ref: '#/$defs/__schema0', minLength: 2, allOf: [{ maxLength: 10 }] },
        },
        $defs: { __schema0: { type: 'string', minLength: 5 } },
      }),
    );
    expect(out.properties?.['code']).toEqual({
      allOf: [{ type: 'string', minLength: 5 }, { maxLength: 10 }],
      minLength: 2,
    });
  });

  it('lets an annotation sibling replace the copied annotation, merged flat', () => {
    const out = bodyOf(
      producing({
        type: 'object',
        properties: { code: { $ref: '#/$defs/__schema0', description: 'the code' } },
        $defs: { __schema0: { type: 'string', description: 'generic' } },
      }),
    );
    expect(out.properties?.['code']).toEqual({ type: 'string', description: 'the code' });
  });

  it('never splices or rewrites a `$ref` key inside a `default` value (instance data)', () => {
    const data = { $ref: '#/$defs/__schema0', count: 'x' };
    const out = bodyOf(
      producing({
        type: 'object',
        properties: {
          code: { $ref: '#/$defs/__schema0' },
          blob: { type: 'object', default: data, examples: [data] },
        },
        $defs: { __schema0: { type: 'string' } },
      }),
    );
    expect(out.properties?.['code']).toEqual({ type: 'string' });
    expect((out.properties?.['blob'] as { default?: unknown }).default).toEqual(data);
    expect((out.properties?.['blob'] as { examples?: unknown }).examples).toEqual([data]);
  });
});

describe('a branded JSON Schema carrying $defs is refused (review)', () => {
  const withDefs = (keyword: '$defs' | 'definitions') =>
    withJsonSchema({
      type: 'object',
      properties: { a: { $ref: `#/${keyword}/A` } },
      [keyword]: { A: { type: 'string' } },
    });
  const generate = (schema: Record<string, unknown>) =>
    new OpenApiGenerator({ title: 't', version: '1' }).generate([
      {
        method: 'POST',
        path: '/x/:a',
        definition: { handler: () => undefined as never, schema },
      } as RouteInfo,
    ]);
  const sites: readonly (readonly [string, (s: unknown) => Record<string, unknown>])[] = [
    ['params', (s) => ({ params: s })],
    ['query', (s) => ({ query: s })],
    ['headers', (s) => ({ headers: s })],
    ['body', (s) => ({ body: s })],
    ['response', (s) => ({ response: { 200: { schema: s } } })],
    [
      'response header',
      (s) => ({ response: { 200: { description: 'ok', headers: { 'x-a': { schema: s } } } } }),
    ],
  ];
  for (const [site, at] of sites) {
    for (const keyword of ['$defs', 'definitions'] as const) {
      it(`refuses one at the ${site} site (${keyword})`, () => {
        expect(() => generate(at(withDefs(keyword)))).toThrow(
          expect.objectContaining({
            name: 'OpenApiDocumentOptionsError',
            reason: 'json-schema-defs',
            message: expect.stringMatching(/addSchema.*#\/components\/schemas\//),
          }),
        );
      });
    }
  }

  it('refuses a nested $defs, and accepts a $defs key inside a default value', () => {
    expect(() =>
      zodToOpenApi(
        withJsonSchema({
          type: 'object',
          properties: { a: { type: 'object', $defs: { B: { type: 'string' } } } },
        }),
      ),
    ).toThrow(expect.objectContaining({ reason: 'json-schema-defs' }));
    expect(
      zodToOpenApi(withJsonSchema({ type: 'object', default: { $defs: { not: 'a schema' } } })),
    ).toEqual({ type: 'object', default: { $defs: { not: 'a schema' } } });
  });

  it('passes a branded email schema through with the pattern it wrote, and never changes the caller’s object', () => {
    const source = withJsonSchema({
      type: 'object',
      properties: {
        email: { type: 'string', format: 'email', pattern: '^x$' },
        other: { type: 'string', format: 'uri', pattern: '^y$' },
      },
    });
    const result = zodToOpenApi(source) as {
      properties: Record<string, { format?: string; pattern?: string }>;
    };
    expect(result.properties.email).toEqual({
      type: 'string',
      format: 'email',
      pattern: '^x$',
    });
    expect(result.properties.other).toEqual({ type: 'string', format: 'uri', pattern: '^y$' });
    // The caller's object keeps every key, and the copy stays a deep-frozen one.
    expect(
      (jsonSchemaOf(source) as { properties: Record<string, unknown> }).properties.email,
    ).toEqual({ type: 'string', format: 'email', pattern: '^x$' });
    expect(Object.isFrozen(result)).toBe(true);
  });
});

describe('a custom format beside the email pattern is kept', () => {
  const ZOD_EMAIL_PATTERN =
    "^(?:[A-Za-z0-9_'+\\-]+\\.)*[A-Za-z0-9_'+\\-]*[A-Za-z0-9_+-]@" +
    '(?:[A-Za-z0-9][A-Za-z0-9\\-]*\\.)+[A-Za-z]{2,}$';

  it('keeps the pattern when z.email carries a custom format', () => {
    expect(zodToOpenApi(z.email().meta({ format: 'company-email' }))).toEqual({
      type: 'string',
      format: 'company-email',
      pattern: ZOD_EMAIL_PATTERN,
    });
  });

  it('keeps the pattern when a regex email carries a custom format', () => {
    expect(zodToOpenApi(z.string().regex(z.regexes.email).meta({ format: 'x' }))).toEqual({
      type: 'string',
      pattern: ZOD_EMAIL_PATTERN,
      format: 'x',
    });
  });

  it('keeps the pattern in a branded JSON Schema with a custom format', () => {
    const source = withJsonSchema({
      type: 'string',
      format: 'company-email',
      pattern: ZOD_EMAIL_PATTERN,
    });
    expect(zodToOpenApi(source)).toEqual({
      type: 'string',
      format: 'company-email',
      pattern: ZOD_EMAIL_PATTERN,
    });
    expect(jsonSchemaOf(source)).toEqual({
      type: 'string',
      format: 'company-email',
      pattern: ZOD_EMAIL_PATTERN,
    });
  });

  it('drops the pattern for a plain z.email and leaves only the email format', () => {
    expect(zodToOpenApi(z.email())).toEqual({ type: 'string', format: 'email' });
  });

  it('drops the pattern in a branded JSON Schema with the email format', () => {
    const source = withJsonSchema({
      type: 'string',
      format: 'email',
      pattern: ZOD_EMAIL_PATTERN,
    });
    expect(zodToOpenApi(source)).toEqual({ type: 'string', format: 'email' });
    expect(jsonSchemaOf(source)).toEqual({
      type: 'string',
      format: 'email',
      pattern: ZOD_EMAIL_PATTERN,
    });
  });
});

describe('a `__proto__` key in instance data survives copying (review)', () => {
  const tree = (): Record<string, unknown> =>
    JSON.parse(
      '{"type":"object","properties":{"code":{"$ref":"#/$defs/__schema0"},' +
        '"blob":{"type":"object","default":{"__proto__":"literal","n":1}}},' +
        '"$defs":{"__schema0":{"type":"string"}}}',
    ) as Record<string, unknown>;
  const hasLiteralProto = (value: unknown): boolean =>
    typeof value === 'object' &&
    value !== null &&
    Object.hasOwn(value, '__proto__') &&
    (value as Record<string, unknown>)['__proto__'] === 'literal';

  it('keeps it through the branded pass-through copy', () => {
    // A branded schema may not carry `$defs`, so this one has none.
    const branded = JSON.parse(
      '{"type":"object","properties":{"blob":{"type":"object","default":{"__proto__":"literal","n":1}}}}',
    ) as Record<string, unknown>;
    const out = zodToOpenApi(withJsonSchema(branded));
    const blob = out.properties?.['blob'] as { default?: unknown };
    expect(hasLiteralProto(blob.default)).toBe(true);
  });

  it('keeps it through the generator path, where references are rewritten', () => {
    const source = { toJSONSchema: () => tree() };
    const doc = new OpenApiGenerator({ title: 't', version: '1' }).generate([
      {
        method: 'POST',
        path: '/x',
        definition: { handler: () => undefined as never, schema: { body: source } },
      } as RouteInfo,
    ]);
    const body = doc.paths['/x']!.post!.requestBody!.content['application/json']!.schema;
    const blob = body.properties?.['blob'] as { default?: unknown };
    expect(hasLiteralProto(blob.default)).toBe(true);
  });
});
