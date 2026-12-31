/**
 * An optional request body.
 *
 * A body schema whose outermost zod wrapper accepts `undefined` —
 * `.optional()`, `.default()`, `.prefault()`, `.catch()`, through the
 * transparent `.nullable()`/`.readonly()`/`.lazy()`/`.pipe()` wrappers — is
 * documented with `requestBody.required: false` in the JSON and form arms.
 * Every other schema stays required, and so does the multipart upload arm.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { MiddlewareFunction, RouteInfo, UploadMetadata } from '@setu-ts/common';
import { withJsonSchema, withUploadMetadata, withValidationMetadata } from '@setu-ts/common';
import { formFile } from '@setu-ts/validation-plugin/zod';
import { OpenApiGenerator } from '../../src/generators/openapi-generator.ts';
import type { OpenApiDocument } from '../../src/generators/openapi-generator.ts';
import { zodAcceptsUndefined } from '../../src/transformers/zod-to-openapi.ts';

const brand = (schema: unknown, forms = true): MiddlewareFunction =>
  withValidationMetadata(
    async (_ctx, next) => {
      await next();
    },
    { target: 'body', schema, ...(forms ? { forms: true } : {}) },
  );

const upload = (metadata: UploadMetadata): MiddlewareFunction =>
  withUploadMetadata(async (_ctx, next) => {
    await next();
  }, metadata);

function route(body: unknown, middleware: readonly MiddlewareFunction[] = []): RouteInfo {
  return {
    method: 'POST',
    path: '/a',
    definition: {
      handler: () => {
        throw new Error('not used');
      },
      middleware: [...middleware],
      schema: { body },
    },
  };
}

function requiredOf(doc: OpenApiDocument): boolean | undefined {
  return doc.paths['/a']?.post?.requestBody?.required;
}

function generate(body: unknown, middleware: readonly MiddlewareFunction[] = []): OpenApiDocument {
  return new OpenApiGenerator({ title: 'T', version: '1' }).generate([route(body, middleware)]);
}

describe('a request body checked by several validators', () => {
  const needed = z.object({ a: z.string() });
  it.each([
    ['one validator needs it', [needed, needed.optional()], true],
    ['every validator accepts none', [needed.optional(), needed.default({ a: '' })], false],
  ] as const)('is required when %s', (_name, schemas, expected) => {
    const entry = route(
      undefined,
      schemas.map((schema) => brand(schema)),
    );
    const { schema: _declared, ...definition } = entry.definition;
    const doc = new OpenApiGenerator({ title: 'T', version: '1' }).generate([
      { ...entry, definition },
    ]);
    expect(requiredOf(doc)).toBe(expected);
  });
});

describe('a request body whose outermost zod wrapper accepts undefined', () => {
  it.each([
    ['optional', z.object({ a: z.string() }).optional()],
    ['default', z.object({ a: z.string() }).default({ a: 'x' })],
    ['prefault', z.object({ a: z.string() }).prefault({ a: 'x' })],
    ['catch', z.object({ a: z.string() }).catch({ a: 'x' })],
    ['nullable over optional', z.object({ a: z.string() }).optional().nullable()],
    ['readonly over optional', z.object({ a: z.string() }).optional().readonly()],
    ['lazy holding an optional', z.lazy(() => z.object({ a: z.string() }).optional())],
    [
      'a pipe whose input side is optional',
      z
        .object({ a: z.string() })
        .optional()
        .transform((value) => value ?? null),
    ],
  ])('is documented optional in the JSON arm (%s)', (_name, body) => {
    expect(requiredOf(generate(body, [brand(body, false)]))).toBe(false);
  });

  it.each([
    ['nullable alone', z.object({ a: z.string() }).nullable()],
    ['a union carrying an undefined arm', z.union([z.object({ a: z.string() }), z.undefined()])],
    ['a branded JSON Schema', withJsonSchema({ type: 'object' })],
  ])('stays required for a schema that is no optional wrapper (%s)', (_name, body) => {
    expect(requiredOf(generate(body, [brand(body, false)]))).toBe(true);
  });

  it('is documented optional in the form arm', () => {
    const body = z.object({ title: z.string() }).optional();
    const doc = generate(body, [brand(body)]);
    const content = doc.paths['/a']?.post?.requestBody?.content as Record<string, unknown>;
    expect(Object.keys(content)).toEqual([
      'application/json',
      'application/x-www-form-urlencoded',
      'multipart/form-data',
    ]);
    expect(requiredOf(doc)).toBe(false);
  });

  it('stays required in the multipart upload arm', () => {
    const body = z.object({ title: z.string() }).optional();
    const doc = generate(body, [upload({ fieldname: 'file', maxBytes: 10 })]);
    expect(Object.keys(doc.paths['/a']?.post?.requestBody?.content ?? {})).toEqual([
      'multipart/form-data',
    ]);
    expect(requiredOf(doc)).toBe(true);
  });

  it('stays required in the file-field form arm', () => {
    const body = z.object({ title: z.string(), file: formFile() }).optional();
    const doc = generate(body, [brand(body)]);
    expect(Object.keys(doc.paths['/a']?.post?.requestBody?.content ?? {})).toEqual([
      'multipart/form-data',
    ]);
    expect(requiredOf(doc)).toBe(true);
  });
});

describe('zodAcceptsUndefined', () => {
  it('answers the wrapper list directly', () => {
    expect(zodAcceptsUndefined(z.string().optional())).toBe(true);
    expect(zodAcceptsUndefined(z.string().default('x'))).toBe(true);
    expect(zodAcceptsUndefined(z.string().prefault('x'))).toBe(true);
    expect(zodAcceptsUndefined(z.string().catch('x'))).toBe(true);
    expect(zodAcceptsUndefined(z.string())).toBe(false);
    expect(zodAcceptsUndefined(z.string().nullable())).toBe(false);
    // A `.nonoptional()` wrapper re-requires the value.
    expect(zodAcceptsUndefined(z.string().optional().nonoptional())).toBe(false);
    // A cycle among lazy wrappers ends the walk with no.
    const cycle: z.ZodType = z.lazy(() => cycle);
    expect(zodAcceptsUndefined(cycle)).toBe(false);
    expect(zodAcceptsUndefined(withJsonSchema({ type: 'string' }))).toBe(false);
    expect(zodAcceptsUndefined(undefined)).toBe(false);
    expect(zodAcceptsUndefined(null)).toBe(false);
  });
});
