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
  it('reports the inner issue\'s own path and message when the inner schema rejects', () => {
    // A well-formed JSON value the inner schema rejects must report the inner
    // issue's own path and message — not a top-level union "Invalid input"
    // with a false "Expected a JSON value" (the pre-fix union shape).
    const fromString = formJson(inner).safeParse('{"id":123}');
    expect(fromString.success).toBe(false);
    if (!fromString.success) {
      expect(fromString.error.issues).toHaveLength(1);
      expect(fromString.error.issues[0]).toMatchObject({
        code: 'invalid_type',
        path: ['id'],
      });
      expect(fromString.error.issues[0]).not.toMatchObject({ message: 'Expected a JSON value' });
    }
    // The same on the non-string (application/json) arm.
    const fromObject = formJson(inner).safeParse({ id: 123 });
    expect(fromObject.success).toBe(false);
    if (!fromObject.success) {
      expect(fromObject.error.issues[0]).toMatchObject({ code: 'invalid_type', path: ['id'] });
    }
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
