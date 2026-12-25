/**
 * The merge rules behind intersection parameters and upload bodies.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { constrains, isObjectSchema, objectFieldsOf } from '../../src/generators/object-fields.ts';
import type { OpenApiSchemaObject } from '../../src/transformers/zod-to-openapi.ts';

const text = { type: 'string' } as const;
const short = { type: 'string', maxLength: 5 } as const;
const object = (
  properties: Record<string, OpenApiSchemaObject>,
  rest: OpenApiSchemaObject = {},
): OpenApiSchemaObject => ({ type: 'object', properties, ...rest });
const keep = (schema: OpenApiSchemaObject) => schema;
const merge = (...allOf: OpenApiSchemaObject[]) => objectFieldsOf({ allOf }, keep);

describe('objectFieldsOf', () => {
  it('returns a schema that is no intersection as it is', () => {
    expect(objectFieldsOf(object({ a: text }), keep)).toEqual({
      schema: object({ a: text }),
      complete: true,
    });
    expect(objectFieldsOf({ anyOf: [text] }, keep).schema).toEqual({ anyOf: [text] });
  });

  it('unites the fields and the required names', () => {
    const merged = merge(
      object({ a: text }, { required: ['a'] }),
      object({ a: text, b: text }, { required: ['b', 'a'] }),
    );
    expect(merged).toEqual({
      schema: object({ a: text, b: text }, { required: ['a', 'b'] }),
      complete: true,
    });
  });

  // [what one part says of unknown fields, what the other says, the result]
  const closures: readonly [
    OpenApiSchemaObject['additionalProperties'],
    OpenApiSchemaObject['additionalProperties'],
    OpenApiSchemaObject['additionalProperties'],
  ][] = [
    [false, false, false],
    [false, undefined, undefined],
    [undefined, false, undefined],
    [false, true, undefined],
    [{}, false, undefined],
    [{}, text, text],
    [false, text, text],
    [text, false, text],
    [text, undefined, text],
    [undefined, text, text],
    [text, text, text],
    [text, short, { allOf: [text, short] }],
  ];
  it.each(closures)('reads unknown fields of %j and %j as %j', (first, second, expected) => {
    const part = (closure: OpenApiSchemaObject['additionalProperties']) =>
      object({}, closure === undefined ? {} : { additionalProperties: closure });
    expect(merge(part(first), part(second)).schema.additionalProperties).toEqual(expected);
  });

  it("applies a record part's rule to the fields of the others", () => {
    const record: OpenApiSchemaObject = { type: 'object', additionalProperties: short };
    expect(merge(object({ a: text }), record).schema).toEqual(
      object({ a: { allOf: [text, short] } }, { additionalProperties: short }),
    );
  });

  it('keeps other keywords, joins key patterns and reports a contradiction', () => {
    const names = (pattern: string, minProperties: number) =>
      ({
        type: 'object',
        propertyNames: { type: 'string', pattern },
        minProperties,
      }) as OpenApiSchemaObject;
    expect(merge(names('^a', 1), names('b$', 1))).toEqual({
      schema: {
        type: 'object',
        properties: {},
        minProperties: 1,
        propertyNames: {
          allOf: [
            { type: 'string', pattern: '^a' },
            { type: 'string', pattern: 'b$' },
          ],
        },
      },
      complete: true,
    });
    expect(merge(names('^a', 1), names('^a', 2))).toEqual({
      schema: { ...names('^a', 1), properties: {} },
      complete: false,
    });
  });

  it('counts what stands beside `allOf` as a part', () => {
    const closed = object({ a: text }, { additionalProperties: false });
    expect(objectFieldsOf({ allOf: [closed], default: {}, required: ['a'] }, keep).schema).toEqual({
      ...closed,
      required: ['a'],
      default: {},
    });
    expect(objectFieldsOf({ allOf: [closed], properties: { b: text } }, keep).schema).toEqual(
      object({ a: text, b: text }),
    );
  });

  it('reports an intersection of no objects as incomplete and unchanged', () => {
    expect(merge(text, short)).toEqual({ schema: { allOf: [text, short] }, complete: false });
  });

  it('ends for an intersection that refers to itself', () => {
    const schemas: Record<string, OpenApiSchemaObject> = {
      Loop: { allOf: [{ $ref: 'Loop' }, object({ a: text })] },
    };
    const resolve = (schema: OpenApiSchemaObject) =>
      schema.$ref === undefined ? schema : schemas[schema.$ref]!;
    expect(objectFieldsOf({ $ref: 'Loop' }, resolve)).toEqual({
      schema: object({ a: text }),
      complete: true,
    });
  });

  it('writes the rules of several parts once and side by side', () => {
    const loose: OpenApiSchemaObject = { type: 'object', additionalProperties: {} };
    const inner = { allOf: [object({ a: text }), object({ a: short }), loose] };
    expect(merge(inner, object({ a: text }), object({ a: { default: 1 } })).schema).toEqual(
      object({ a: { allOf: [text, short, { default: 1 }] } }),
    );
  });

  it('keeps a field named like an object method', () => {
    const merged = merge(object({ constructor: text }), object({ a: text })).schema;
    expect(Object.entries(merged.properties!)).toEqual([
      ['constructor', text],
      ['a', text],
    ]);
  });
});

describe('isObjectSchema and constrains', () => {
  it.each([
    [{ type: 'object' }, true],
    [{ properties: {} }, true],
    [{ $ref: '#/x', type: 'object' }, false],
    [{ type: 'string' }, false],
  ] as const)('%j is an object schema: %s', (schema, expected) => {
    expect(isObjectSchema(schema)).toBe(expected);
  });

  it.each([
    [{}, false],
    [{ default: 'd' }, false],
    [{ default: 'd', type: 'string' }, true],
  ] as [OpenApiSchemaObject, boolean][])('%j refuses something: %s', (schema, expected) => {
    expect(constrains(schema)).toBe(expected);
  });
});
