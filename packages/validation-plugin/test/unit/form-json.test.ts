import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formJsonMetadataOf } from '@setu-ts/common';
import { formJson } from '../../src/zod/index.ts';

const inner = z.object({ id: z.string() });

describe('formJson', () => {
  it('parses a string part and validates the result with the inner schema', () => {
    expect(formJson(inner).parse('{"id":"x"}')).toEqual({ id: 'x' });
  });
  it('validates a non-string part directly with the inner schema', () => {
    expect(formJson(inner).parse({ id: 'x' })).toEqual({ id: 'x' });
  });
  it('reports exactly one custom issue, "Expected a JSON value", for bad JSON', () => {
    const result = formJson(inner).safeParse('not json');
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]).toMatchObject({
      code: 'custom',
      message: 'Expected a JSON value',
    });
  });
  it('fails a valid-JSON value that the inner schema rejects', () => {
    expect(formJson(inner).safeParse('{"id":123}').success).toBe(false);
  });
  it('carries the form-json brand with the inner schema', () => {
    const schema = formJson(inner);
    expect(formJsonMetadataOf(schema)).toEqual({ schema: inner });
    expect(Object.isFrozen(formJsonMetadataOf(schema)!)).toBe(true);
  });
  it('refuses a schema that is not a Zod schema at call time', () => {
    expect(() => formJson({} as unknown as z.ZodType<unknown, unknown>)).toThrow(TypeError);
    expect(() => formJson('nope' as unknown as z.ZodType<unknown, unknown>)).toThrow(TypeError);
  });
});
