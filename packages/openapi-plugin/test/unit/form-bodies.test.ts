import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { MiddlewareFunction, RouteInfo } from '@setu-ts/common';
import { withValidationMetadata } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { Controller, DecoratorPlugin, Post, ValidateBody } from '@setu-ts/decorator-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { formFile, formJson } from '@setu-ts/validation-plugin/zod';
import { OpenApiGenerator } from '../../src/index.ts';

const TYPES = ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data'];
const binary = { type: 'string', format: 'binary', contentMediaType: 'application/octet-stream' };
const brand = (schema: unknown, forms = true): MiddlewareFunction =>
  withValidationMetadata(
    async (_ctx, next) => {
      await next();
    },
    { target: 'body', schema, ...(forms ? { forms: true } : {}) },
  );
const route = (
  body: unknown,
  middleware: readonly MiddlewareFunction[] = [brand(body)],
  declared = false,
): RouteInfo => ({
  method: 'POST',
  path: '/form',
  definition: {
    handler: (ctx) => ctx.response.json({}),
    middleware: [...middleware],
    ...(declared ? { schema: { body } } : {}),
  },
});
const generator = () => new OpenApiGenerator({ title: 'Forms', version: '1' });
const simple = z.object({ title: z.string() });

@Controller('/decorated-form')
class FormController {
  @Post('/')
  @ValidateBody(simple, { forms: true })
  create(): object {
    return {};
  }
}

describe('form request body documents', () => {
  it('lists three media types in order with a single shared resolved schema', () => {
    const doc = generator().generate([route(simple)]);
    const content = doc.paths['/form']?.post?.requestBody?.content;
    expect(Object.keys(content ?? {})).toEqual(TYPES);
    expect(content?.['application/json']?.schema).toBe(content?.['multipart/form-data']?.schema);
    expect(content?.['application/json']?.schema).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    });
    expect(doc.components?.schemas).toBeUndefined();
  });
  it('uses JSON when no body brand or any body brand omits forms, regardless of order', () => {
    for (const middleware of [
      [],
      [brand(simple, false)],
      [brand(simple), brand(simple, false)],
      [brand(simple, false), brand(simple)],
    ]) {
      expect(
        Object.keys(
          generator().generate([route(simple, middleware, true)]).paths['/form']!.post!.requestBody!
            .content,
        ),
      ).toEqual(['application/json']);
    }
  });
  it('documents binary nodes, arrays, optional, described and nullable files without diagnostics', () => {
    const body = z.object({
      file: formFile({ mimeTypes: ['image/*', 'text/plain'], maxBytes: 5 })
        .describe('The upload')
        .optional(),
      files: z.array(formFile()),
      nullable: formFile().nullable(),
    });
    const doc = generator().generate([route(body)]);
    const operation = doc.paths['/form']!.post!;
    expect(Object.keys(operation.requestBody!.content)).toEqual(['multipart/form-data']);
    const media = operation.requestBody!.content['multipart/form-data']!;
    expect(media.encoding).toEqual({ file: { contentType: 'image/*, text/plain' } });
    expect(media.schema.properties?.['file']).toEqual({ ...binary, description: 'The upload' });
    expect(media.schema.properties?.['files']).toEqual({ type: 'array', items: binary });
    expect(media.schema.properties?.['nullable']).toEqual({ anyOf: [binary, { type: 'null' }] });
    expect(JSON.stringify(doc)).not.toContain('x-setu-unrepresentable');
  });
  it('omits encoding without MIME constraints and reads the effective declared body', () => {
    const body = z.object({ upload: formFile({ maxBytes: 10 }) });
    const doc = generator().generate([route(body, [brand(simple)], true)]);
    const content = doc.paths['/form']!.post!.requestBody!.content;
    expect(Object.keys(content)).toEqual(['multipart/form-data']);
    expect(content['multipart/form-data']).not.toHaveProperty('encoding');
    expect(content['multipart/form-data']!.schema.properties?.['upload']).toEqual(binary);
  });
  it('documents a .required() file body as multipart only, with its encoding (review)', () => {
    const body = z
      .object({ title: z.string(), upload: formFile({ mimeTypes: ['image/png'] }) })
      .required();
    const content = generator().generate([route(body)]).paths['/form']!.post!.requestBody!.content;
    expect(Object.keys(content)).toEqual(['multipart/form-data']);
    expect(content['multipart/form-data']).toMatchObject({
      encoding: { upload: { contentType: 'image/png' } },
    });
    expect(content['multipart/form-data']!.schema.properties?.['upload']).toEqual(binary);
  });
  it('keeps encoding on every operation when a shared body is hoisted', () => {
    const body = z.object({ upload: formFile({ mimeTypes: ['text/plain'] }) });
    const first = route(body);
    const doc = generator().generate([first, { ...first, path: '/other' }]);
    for (const path of ['/form', '/other']) {
      const media = doc.paths[path]!.post!.requestBody!.content['multipart/form-data']!;
      expect(media.schema.$ref).toBeDefined();
      expect(media.encoding).toEqual({ upload: { contentType: 'text/plain' } });
    }
  });
  it('allows Zod to share a reused file instance via a binary component', () => {
    const file = formFile();
    const doc = generator().generate([route(z.object({ first: file, second: file }))]);
    const properties =
      doc.paths['/form']!.post!.requestBody!.content['multipart/form-data']!.schema.properties!;
    expect(properties['first'].$ref).toBeDefined();
    expect(properties['second']).toEqual(properties['first']);
    expect(Object.values(doc.components?.schemas ?? {})).toContainEqual(binary);
    expect(JSON.stringify(doc)).not.toContain('x-setu-unrepresentable');
  });
  it('reads forms from decorated validation middleware through the real plugin', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin(),
        DecoratorPlugin({ controllers: [FormController] }),
      ],
    });
    try {
      await app.start();
      const doc = generator().generate(app.router.listRoutes());
      expect(Object.keys(doc.paths['/decorated-form']!.post!.requestBody!.content)).toEqual(TYPES);
    } finally {
      await app.stop();
    }
  });

  it('documents a formJson node as the inner object, not the wrapper string input', () => {
    const inner = z.object({ id: z.string() });
    const body = z.object({ part: formJson(inner), title: z.string() });
    const content = generator().generate([route(body)]).paths['/form']!.post!.requestBody!.content;
    // No file field: json, urlencoded and multipart; encoding on the multipart
    // and urlencoded arms (OpenAPI 3.1.1: `encoding` applies to both).
    expect(Object.keys(content)).toEqual(TYPES);
    const multipart = content['multipart/form-data']!;
    expect(multipart.encoding).toEqual({ part: { contentType: 'application/json' } });
    expect(multipart.schema.properties?.['part']).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    });
    // The JSON and urlencoded arms share the schema; the JSON arm carries no
    // encoding, the urlencoded arm carries the same one as multipart.
    expect(content['application/json']!.schema).toBe(multipart.schema);
    expect(content['application/json']).not.toHaveProperty('encoding');
    expect(content['application/x-www-form-urlencoded']!.schema).toBe(multipart.schema);
    expect(content['application/x-www-form-urlencoded']!.encoding).toEqual({
      part: { contentType: 'application/json' },
    });
    expect(JSON.stringify(multipart.schema)).not.toContain('binary');
  });
  it('documents the inner object through optional, nullable, described and array wrappers', () => {
    // Distinct inner per field: a shared node in N fields would count the inner
    // N times and hoist it, which is the reused-inner case, not the wrapper case.
    const node = (name: string) => formJson(z.object({ [name]: z.string() }));
    const body = z.object({
      a: node('a').optional(),
      b: node('b').nullable(),
      c: node('c').describe('the part'),
      d: z.array(node('d')),
    });
    const props = generator().generate([route(body)]).paths['/form']!.post!.requestBody!.content[
      'multipart/form-data'
    ]!.schema.properties!;
    const object = (key: string) => ({
      type: 'object',
      properties: { [key]: { type: 'string' } },
      required: [key],
    });
    // `.optional()` documents the object directly (no `anyOf`); only `.nullable()`
    // adds the null branch.
    expect(props['a']).toEqual(object('a'));
    expect(props['b']).toEqual({ anyOf: [object('b'), { type: 'null' }] });
    // `.describe()` documents the inner object natively (a `z.preprocess` over
    // the inner schema converts through `toJSONSchema`), with its description;
    // the brand is still read, but only for the multipart `encoding`.
    expect(props['c']).toEqual({ ...object('c'), description: 'the part' });
    expect(JSON.stringify(props['c'])).not.toContain('binary');
    expect(props['d']).toEqual({ type: 'array', items: object('d') });
  });
  it('hoists a reused formJson inner schema to one component and $refs it', () => {
    const inner = z.object({ id: z.string() });
    const node = formJson(inner);
    const body = z.object({ first: node, second: node });
    const doc = generator().generate([route(body)]);
    const props =
      doc.paths['/form']!.post!.requestBody!.content['multipart/form-data']!.schema.properties!;
    const object = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
    expect(props['first'].$ref).toBeDefined();
    expect(props['second']).toEqual(props['first']);
    expect(Object.values(doc.components?.schemas ?? {})).toContainEqual(object);
  });
  it('inlines single-use formJson inner schemas (no component)', () => {
    const body = z.object({
      first: formJson(z.object({ id: z.string() })),
      second: formJson(z.object({ id: z.string() })),
    });
    const doc = generator().generate([route(body)]);
    const props =
      doc.paths['/form']!.post!.requestBody!.content['multipart/form-data']!.schema.properties!;
    const object = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
    expect(props['first']).toEqual(object);
    expect(props['second']).toEqual(object);
    expect(props['first'].$ref).toBeUndefined();
    expect(props['second'].$ref).toBeUndefined();
    expect(doc.components?.schemas).toBeUndefined();
  });
  it('adds no application/json encoding to the JSON arm for a formJson field', () => {
    const inner = z.object({ id: z.string() });
    const body = z.object({ part: formJson(inner) });
    const content = generator().generate([route(body, [brand(body, false)])]).paths['/form']!.post!
      .requestBody!.content;
    expect(Object.keys(content)).toEqual(['application/json']);
    expect(content['application/json']).not.toHaveProperty('encoding');
    expect(content['application/json']!.schema.properties?.['part']).toEqual({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    });
  });
});
