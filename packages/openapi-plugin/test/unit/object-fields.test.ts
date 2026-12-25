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

  /** A record with the given key schema, whose values are `short`. */
  const record = (propertyNames: object, rest: object = {}) =>
    ({
      type: 'object',
      propertyNames,
      additionalProperties: short,
      ...rest,
    }) as OpenApiSchemaObject;

  // [a record's key schema, what it adds to an object with a field `a`]
  const keyed: readonly [object, object][] = [
    [{ type: 'string', enum: ['x', 'y'] }, { properties: { a: text, x: short, y: short } }],
    [{ type: 'string', const: 'x' }, { properties: { a: text, x: short } }],
    [
      { anyOf: [{ type: 'string', const: 'x' }, { enum: ['y'] }] },
      { properties: { a: text, x: short, y: short } },
    ],
    [
      { type: 'string', pattern: '^x' },
      { properties: { a: text }, patternProperties: { '^x': short } },
    ],
    [
      { type: 'string' },
      { properties: { a: { allOf: [text, short] } }, additionalProperties: short },
    ],
  ];
  it.each(keyed)('merges a record with the keys %j', (names, added) => {
    const { schema, complete } = merge(object({ a: text }), record(names));
    expect(schema).toEqual({ type: 'object', ...added });
    expect(complete).toBe(true);
  });

  it('closes two records only to the keys that neither has', () => {
    expect(merge(record({ pattern: '^a' }), record({ pattern: 'b$' })).schema).toEqual({
      type: 'object',
      properties: {},
      patternProperties: { '^a': short, b$: short },
      additionalProperties: false,
    });
  });

  it.each([
    ['a length', record({ type: 'string', minLength: 2 })],
    ['fields beside its keys', record({ enum: ['x'] }, { properties: { x: text } })],
  ])('leaves out a record whose keys have %s', (_name, part) => {
    expect(merge(object({ a: text }), part)).toEqual({
      schema: object({ a: text }),
      complete: false,
    });
  });

  it('accepts unknown fields when a part that may accept them is left out', () => {
    const closed = object({ a: text }, { additionalProperties: false });
    expect(merge(closed, { anyOf: [object({ b: text })] })).toEqual({
      schema: object({ a: text }),
      complete: false,
    });
  });

  it('merges what the parts say about the number of fields', () => {
    const sized = (minProperties: number, maxProperties: number) =>
      ({ type: 'object', properties: {}, minProperties, maxProperties }) as OpenApiSchemaObject;
    expect(merge(sized(1, 5), sized(2, 9))).toEqual({
      schema: { type: 'object', properties: {}, minProperties: 2, maxProperties: 5 },
      complete: true,
    });
  });

  it('keeps every field and the first rule when two rules cannot be one', () => {
    const rule = (name: string, needs: string) =>
      object({ [name]: text }, {
        dependentRequired: { [name]: [needs] },
      } as OpenApiSchemaObject);
    expect(merge(rule('a', 'b'), rule('b', 'a'))).toEqual({
      schema: { ...rule('a', 'b'), properties: { a: text, b: text } },
      complete: false,
    });
  });

  it("ignores an author's own keywords", () => {
    const owned = (name: string) =>
      ({ ...object({ [name]: text }), 'x-owner': name }) as OpenApiSchemaObject;
    expect(merge(owned('a'), owned('b'))).toEqual({
      schema: object({ a: text, b: text }),
      complete: true,
    });
  });

  it('merges a part that only adds a rule, and leaves unknown fields to the others', () => {
    const closed = object({ a: text }, { additionalProperties: false });
    expect(merge(closed, { required: ['a'] })).toEqual({
      schema: { ...closed, required: ['a'] },
      complete: true,
    });
    expect(merge({ required: ['a'] }, { required: ['b'] }).schema).toEqual(
      object({}, { required: ['a', 'b'] }),
    );
  });

  it('reads an intersection that is used many times once', () => {
    let nested: OpenApiSchemaObject = { allOf: [object({ a: text }), object({ b: text })] };
    for (let depth = 0; depth < 60; depth += 1) nested = { allOf: [nested, nested] };
    expect(objectFieldsOf(nested, keep).schema).toEqual(object({ a: text, b: text }));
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
    [{ 'x-owner': 'a' } as OpenApiSchemaObject, false],
    [{ default: 'd', type: 'string' }, true],
  ] as [OpenApiSchemaObject, boolean][])('%j refuses something: %s', (schema, expected) => {
    expect(constrains(schema)).toBe(expected);
  });
});
