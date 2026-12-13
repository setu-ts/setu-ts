import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { FormFile } from '@setu-ts/common';
import { formJsonMetadataOf } from '@setu-ts/common';
import { formJson } from '../../src/zod/index.ts';

const inner = z.object({ id: z.string() });

/** A parsed file part as the web platform's `FormData` hands one over. */
const jsonFile = (mimeType: string, data: string | Uint8Array): FormFile => ({
  filename: 'blob',
  mimeType,
  data: typeof data === 'string' ? new TextEncoder().encode(data) : data,
});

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
  it("reports the inner issue's own path and message when the inner schema rejects", () => {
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
  it('parses a JSON file part and validates the result with the inner schema', () => {
    // FormData.append(name, blob) gives the part filename="blob", and the
    // parser turns any part with a filename into a FormFile.
    expect(formJson(inner).parse(jsonFile('application/json', '{"id":"x"}'))).toEqual({ id: 'x' });
    // Parameters are dropped and the essence lower-cased before matching.
    expect(
      formJson(inner).parse(jsonFile('Application/JSON; charset=utf-8', '{"id":"x"}')),
    ).toEqual({ id: 'x' });
  });
  it('parses a +json file part', () => {
    expect(formJson(inner).parse(jsonFile('application/vnd.x+json', '{"id":"x"}'))).toEqual({
      id: 'x',
    });
  });
  it('reports exactly one custom issue for a file part whose MIME type is not JSON', () => {
    // The table the JSDoc's "any other MIME type" sentence claims, including
    // the same refusals formFile makes before matching: a comma list is read
    // by the Fetch MIME extraction as its LAST type, and a non-ASCII
    // parameter cannot be a header value.
    for (const mimeType of ['text/plain', 'image/png, text/html', 'application/json; x=\u2603']) {
      const result = formJson(inner).safeParse(jsonFile(mimeType, '{"id":"x"}'));
      expect(result.success, mimeType).toBe(false);
      if (result.success) continue;
      expect(result.error.issues, mimeType).toHaveLength(1);
      expect(result.error.issues[0], mimeType).toMatchObject({
        code: 'custom',
        message: 'Expected a JSON value',
      });
    }
  });
  it('reports the custom issue for invalid UTF-8 in a JSON file part, not a silent U+FFFD parse', () => {
    // 0xff inside the string value: a NON-fatal decoder yields
    // `{"id":"\uFFFD"}` — valid JSON that parses and validates. The fatal
    // decoder must refuse the bytes instead, so this test fails without
    // `{ fatal: true }`.
    const prefix = new TextEncoder().encode('{"id":"');
    const suffix = new TextEncoder().encode('"}');
    const bytes = new Uint8Array(prefix.length + 1 + suffix.length);
    bytes.set(prefix, 0);
    bytes[prefix.length] = 0xff;
    bytes.set(suffix, prefix.length + 1);
    const result = formJson(inner).safeParse(jsonFile('application/json', bytes));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]).toMatchObject({
      code: 'custom',
      message: 'Expected a JSON value',
    });
  });
  it('reports the custom issue for invalid JSON in a file part', () => {
    const result = formJson(inner).safeParse(jsonFile('application/json', 'not json'));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]).toMatchObject({
      code: 'custom',
      message: 'Expected a JSON value',
    });
  });
  it("keeps the inner issue's own path for a JSON file part the inner schema rejects", () => {
    const result = formJson(inner).safeParse(jsonFile('application/json', '{"id":123}'));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]).toMatchObject({
        code: 'invalid_type',
        path: ['id'],
      });
      expect(result.error.issues[0]).not.toMatchObject({ message: 'Expected a JSON value' });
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
