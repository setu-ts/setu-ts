import { describe, expect, it } from 'vitest';
import { JSON_SCHEMA_BRAND, jsonSchemaOf, withJsonSchema } from '../../src/index.ts';

describe('json-schema brand', () => {
  it('brands in place, hides its keys and shares a global symbol', () => {
    const schema = { type: 'object', properties: { id: { type: 'string' } } };
    expect(withJsonSchema(schema)).toBe(schema);
    // The brand's value IS the schema object, so the reader hands it back
    // verbatim — the same reference, not a copy.
    expect(jsonSchemaOf(schema)).toBe(schema);
    expect(Object.keys(schema)).toEqual(['type', 'properties']);
    expect({ ...schema }).toEqual({ type: 'object', properties: { id: { type: 'string' } } });
    expect(JSON.stringify(schema)).toBe('{"type":"object","properties":{"id":{"type":"string"}}}');
    expect(Object.getOwnPropertyDescriptor(schema, JSON_SCHEMA_BRAND)).toMatchObject({
      enumerable: false,
      writable: false,
    });
    expect(JSON_SCHEMA_BRAND).toBe(Symbol.for('setu.json-schema'));
  });

  it('treats every foreign shape as absent', () => {
    for (const value of [undefined, null, 1, 'schema', () => {}, {}, []])
      expect(jsonSchemaOf(value)).toBeUndefined();
  });

  it('treats a brand whose value is not the branded object as absent', () => {
    expect(jsonSchemaOf({ [JSON_SCHEMA_BRAND]: { other: 1 } })).toBeUndefined();
  });
});
