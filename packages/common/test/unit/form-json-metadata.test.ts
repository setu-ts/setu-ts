import { describe, expect, it } from 'vitest';
import { FORM_JSON_METADATA, formJsonMetadataOf, withFormJsonMetadata } from '../../src/index.ts';

describe('form-json metadata', () => {
  it('brands in place, hides its keys and shares a global symbol', () => {
    const schema = { marker: 1 };
    const metadata = { schema: { type: 'object' } };
    expect(withFormJsonMetadata(schema, metadata)).toBe(schema);
    expect(formJsonMetadataOf(schema)).toBe(metadata);
    expect(Object.keys(schema)).toEqual(['marker']);
    expect({ ...schema }).toEqual({ marker: 1 });
    expect(JSON.stringify(schema)).toBe('{"marker":1}');
    expect(Object.getOwnPropertyDescriptor(schema, FORM_JSON_METADATA)).toMatchObject({
      enumerable: false,
      writable: false,
    });
    expect(FORM_JSON_METADATA).toBe(Symbol.for('setu.form-json.metadata'));
    // An absent `schema` key is a conforming (empty) metadata value.
    expect(formJsonMetadataOf(withFormJsonMetadata({}, {}))).toEqual({});
    // `null` is a valid `unknown` schema value, so it must read back.
    expect(formJsonMetadataOf(withFormJsonMetadata({}, { schema: null }))).toEqual({
      schema: null,
    });
  });

  it('treats every foreign shape as absent', () => {
    for (const value of [undefined, null, 1, 'json', () => {}, {}, []])
      expect(formJsonMetadataOf(value)).toBeUndefined();
  });

  it('treats malformed metadata as absent', () => {
    for (const metadata of [
      null,
      'json',
      1,
      { schema: 1 },
      { schema: 'json' },
      { schema: true },
      { schema: undefined },
    ]) {
      expect(formJsonMetadataOf({ [FORM_JSON_METADATA]: metadata })).toBeUndefined();
    }
  });
});
