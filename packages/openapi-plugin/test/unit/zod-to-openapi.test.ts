/** Public transformer entry points with the supported Zod 4 range. @module */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { jsonSchemaOf, withJsonSchema } from '@setu-ts/common';
import { ZodToOpenApi, zodToOpenApi } from '../../src/transformers/zod-to-openapi.ts';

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
