/**
 * An upload route is documented as multipart (M143l §3.2): the generator reads
 * the upload brand off the route's middleware and documents the body as
 * `multipart/form-data` only, with the brand's field as a binary file.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import type { MiddlewareFunction, RouteInfo, UploadMetadata } from '@setu-ts/common';
import { withFormFileMetadata, withUploadMetadata, withValidationMetadata } from '@setu-ts/common';
import { formFile, formJson } from '@setu-ts/validation-plugin/zod';
import { OpenApiGenerator } from '../../src/index.ts';

const binary = {
  type: 'string',
  format: 'binary',
  contentMediaType: 'application/octet-stream',
};
const array = { type: 'array', items: binary };

/** A middleware branded as an upload (the shape `createUploadMiddleware` uses). */
const upload = (metadata: UploadMetadata): MiddlewareFunction =>
  withUploadMetadata(async (_ctx, next) => {
    await next();
  }, metadata);

const route = (
  path: string,
  body: unknown,
  middleware: readonly MiddlewareFunction[] = [],
): RouteInfo => ({
  method: 'POST',
  path,
  definition: {
    handler: (ctx) => ctx.response.json({}),
    middleware: [...middleware],
    schema: { body },
  },
});

const generator = () => new OpenApiGenerator({ title: 'Uploads', version: '1' });

const multipart = (path: string) =>
  generator().generate([
    route(path, z.object({ title: z.string() }), [upload({ fieldname: 'file', maxBytes: 10 })]),
  ]).paths[path]!.post!.requestBody!.content['multipart/form-data']!;

describe('an upload route is documented as multipart (§3.2)', () => {
  it('is multipart only, with the brand field as a binary file', () => {
    const doc = generator().generate([
      route('/upload', z.object({ title: z.string() }), [
        upload({ fieldname: 'file', maxBytes: 10 }),
      ]),
    ]);
    const content = doc.paths['/upload']!.post!.requestBody!.content;
    expect(Object.keys(content)).toEqual(['multipart/form-data']);
    expect(content['multipart/form-data']!.schema.properties?.['file']).toEqual(array);
  });

  it('merges the declared body properties and keeps the field optional', () => {
    const media = multipart('/upload');
    expect(media.schema.properties).toMatchObject({ title: { type: 'string' }, file: array });
    // The middleware accepts zero files, so the field is not required.
    expect(media.schema.required).toEqual(['title']);
  });

  it('documents a single file (not an array) when maxFiles is exactly 1', () => {
    const doc = generator().generate([
      route('/one', z.object({ title: z.string() }), [
        upload({ fieldname: 'file', maxBytes: 10, maxFiles: 1 }),
      ]),
    ]);
    expect(
      doc.paths['/one']!.post!.requestBody!.content['multipart/form-data']!.schema.properties?.[
        'file'
      ],
    ).toEqual(binary);
  });

  it('names the accepted MIME types in the field encoding', () => {
    const doc = generator().generate([
      route('/mime', z.object({ title: z.string() }), [
        upload({ fieldname: 'file', maxBytes: 10, mimeTypes: ['image/png', 'image/jpeg'] }),
      ]),
    ]);
    const media = doc.paths['/mime']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.encoding).toEqual({ file: { contentType: 'image/png, image/jpeg' } });
  });

  it('leaves a body without an upload brand unchanged', () => {
    const doc = generator().generate([route('/plain', z.object({ title: z.string() }))]);
    const content = doc.paths['/plain']!.post!.requestBody!.content;
    expect(Object.keys(content)).toEqual(['application/json']);
  });

  it('combines a shared (hoisted) body with the field into one flat object', () => {
    const shared = z.object({ title: z.string() });
    const warnings: string[] = [];
    const doc = new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([
      route('/a', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
      route('/b', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
    // The body is a plain object on both routes: the counting pass's
    // placeholder must not produce a "not a plain object" warning.
    expect(warnings).toHaveLength(0);
    const media = doc.paths['/a']!.post!.requestBody!.content['multipart/form-data']!;
    // One flat object, never allOf: the SDK codegen refuses allOf in a
    // multipart body.
    expect(media.schema.$ref).toBeUndefined();
    expect(media.schema.allOf).toBeUndefined();
    expect(media.schema.type).toBe('object');
    expect(media.schema.properties?.['title']).toEqual({ type: 'string' });
    expect(media.schema.properties?.['file']).toEqual(array);
    expect(media.schema.required).toEqual(['title']);
  });

  it('keeps the fields of a body that is a copy with an id of its own', () => {
    const warnings: string[] = [];
    const profile = z.object({ name: z.string() }).meta({ id: 'Profile' });
    const body = profile.meta({ id: 'NewProfile', description: 'A new profile' });
    const doc = new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([route('/a', body, [upload({ fieldname: 'file', maxBytes: 10 })])]);
    const { schema } = doc.paths['/a']!.post!.requestBody!.content['multipart/form-data']!;
    expect(schema).toMatchObject({
      description: 'A new profile',
      properties: { name: { type: 'string' }, file: array },
    });
    expect(warnings).toEqual([]);
  });
});

describe('upload routes: every upload middleware contributes (§3.2)', () => {
  it('documents every file field, not just the first', () => {
    const doc = generator().generate([
      route('/multi', z.object({ title: z.string() }), [
        upload({ fieldname: 'file', maxBytes: 10 }),
        upload({ fieldname: 'avatar', maxBytes: 10, mimeTypes: ['image/png'] }),
      ]),
    ]);
    const media = doc.paths['/multi']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.schema.properties?.['file']).toEqual(array);
    expect(media.schema.properties?.['avatar']).toEqual(array);
    expect(media.encoding).toEqual({ avatar: { contentType: 'image/png' } });
  });

  it('keeps the declared body’s own file-field encodings', () => {
    const body = z.object({
      title: z.string(),
      photo: withFormFileMetadata(z.custom<unknown>(), { mimeTypes: ['image/jpeg'] }),
    });
    const doc = generator().generate([
      route('/merge', body, [upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
    const media = doc.paths['/merge']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.encoding).toEqual({ photo: { contentType: 'image/jpeg' } });
  });

  it('merges the upload field, a formFile field and a formJson field into one encoding object', () => {
    const body = z.object({
      title: z.string(),
      photo: formFile({ mimeTypes: ['image/jpeg'] }),
      data: formJson(z.object({ id: z.string() })),
    });
    const doc = generator().generate([
      route('/all-encodings', body, [
        upload({ fieldname: 'file', maxBytes: 10, mimeTypes: ['image/png', 'image/jpeg'] }),
      ]),
    ]);
    const media = doc.paths['/all-encodings']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.encoding).toEqual({
      file: { contentType: 'image/png, image/jpeg' },
      photo: { contentType: 'image/jpeg' },
      data: { contentType: 'application/json' },
    });
  });

  it('warns once and documents the file fields alone when the body is not a plain object', () => {
    const warnings: string[] = [];
    const doc = new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([
      route('/union', z.union([z.object({ title: z.string() }), z.object({ other: z.string() })]), [
        upload({ fieldname: 'file', maxBytes: 10 }),
      ]),
    ]);
    const media = doc.paths['/union']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.schema.properties?.['file']).toEqual(array);
    expect(media.schema.properties?.['title']).toBeUndefined();
    const matching = warnings.filter((message) => message.includes('/union'));
    expect(matching).toHaveLength(1);
  });

  it('warns once and documents the file fields alone for a nullable object body', () => {
    const warnings: string[] = [];
    const doc = new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([
      route('/nullable', z.object({ title: z.string() }).nullable(), [
        upload({ fieldname: 'file', maxBytes: 10 }),
      ]),
    ]);
    const media = doc.paths['/nullable']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.schema.properties?.['file']).toEqual(array);
    expect(media.schema.properties?.['title']).toBeUndefined();
    const matching = warnings.filter((message) => message.includes('/nullable'));
    expect(matching).toHaveLength(1);
  });

  it('flattens an intersection body without warning', () => {
    const warnings: string[] = [];
    const doc = new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([
      route(
        '/both',
        z.intersection(z.object({ title: z.string() }), z.object({ other: z.string() })),
        [upload({ fieldname: 'file', maxBytes: 10 })],
      ),
    ]);
    const media = doc.paths['/both']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.schema.$ref).toBeUndefined();
    expect(media.schema.allOf).toBeUndefined();
    expect(media.schema.properties).toMatchObject({
      title: { type: 'string' },
      other: { type: 'string' },
      file: array,
    });
    expect(warnings.filter((message) => message.includes('/both'))).toHaveLength(0);
  });

  it('does not warn for a plain-object body', () => {
    const warnings: string[] = [];
    new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([
      route('/plain-body', z.object({ title: z.string() }), [
        upload({ fieldname: 'file', maxBytes: 10 }),
      ]),
    ]);
    expect(warnings).toHaveLength(0);
  });

  it('warns once when a body validator does not accept form bodies (D19)', () => {
    const warnings: string[] = [];
    const body = z.object({ title: z.string() });
    const validator = withValidationMetadata(
      async (_ctx, next) => {
        await next();
      },
      { target: 'body', schema: body },
    );
    const doc = new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([route('/warn', body, [validator, upload({ fieldname: 'file', maxBytes: 10 })])]);
    // The document is still multipart, and the warning names the route.
    expect(Object.keys(doc.paths['/warn']!.post!.requestBody!.content)).toEqual([
      'multipart/form-data',
    ]);
    const matching = warnings.filter((message) => message.includes('/warn'));
    expect(matching).toHaveLength(1);
    expect(matching[0]).toContain('forms: true');
  });

  it('does not warn when a body validator accepts form bodies', () => {
    const warnings: string[] = [];
    const body = z.object({ title: z.string() });
    const validator = withValidationMetadata(
      async (_ctx, next) => {
        await next();
      },
      { target: 'body', schema: body, forms: true },
    );
    new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([route('/ok', body, [validator, upload({ fieldname: 'file', maxBytes: 10 })])]);
    expect(warnings.filter((message) => message.includes('/ok'))).toHaveLength(0);
  });
});

/** Every `#/components/schemas/<name>` a document's `$ref`s reach from `paths`. */
function referencedComponents(doc: {
  paths: unknown;
  components?: { schemas?: Record<string, unknown> };
}): Set<string> {
  const schemas = doc.components?.schemas ?? {};
  const seen = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (
        key === '$ref' &&
        typeof value === 'string' &&
        value.startsWith('#/components/schemas/')
      ) {
        const name = value.slice('#/components/schemas/'.length);
        if (!seen.has(name)) {
          seen.add(name);
          visit(schemas[name]);
        }
      } else {
        visit(value);
      }
    }
  };
  visit(doc.paths);
  return seen;
}

describe('components nothing references are not emitted (D24)', () => {
  it('drops the body component two upload routes share when nothing else uses it', () => {
    const shared = z.object({ title: z.string() });
    const doc = generator().generate([
      route('/a', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
      route('/b', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
    const names = Object.keys(doc.components?.schemas ?? {});
    const referenced = referencedComponents(doc);
    expect(names.filter((name) => !referenced.has(name))).toEqual([]);
  });

  it('keeps the component when a non-upload route still references it', () => {
    const shared = z.object({ title: z.string() });
    const doc = generator().generate([
      route('/a', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
      route('/b', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
      route('/plain', shared),
    ]);
    const ref = doc.paths['/plain']!.post!.requestBody!.content['application/json']!.schema.$ref;
    expect(ref).toMatch(/^#\/components\/schemas\//);
    const name = ref!.slice('#/components/schemas/'.length);
    expect(doc.components?.schemas?.[name]).toBeDefined();
  });

  it('keeps a component referenced only by another component', () => {
    const child = z.object({ street: z.string() });
    const parent = z.object({ home: child, work: child });
    const doc = generator().generate([route('/x', parent), route('/y', parent)]);
    const schemas = doc.components?.schemas ?? {};
    const referenced = referencedComponents(doc);
    // The child is reached only through the parent component, and it stays.
    expect(Object.keys(schemas).length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(schemas).filter((name) => !referenced.has(name))).toEqual([]);
  });

  it('keeps a schema registered through addSchema that nothing references', () => {
    const generatorWithExtra = generator();
    generatorWithExtra.addSchema('Extra', z.object({ x: z.string() }));
    const doc = generatorWithExtra.generate([route('/z', z.object({ y: z.string() }))]);
    expect(doc.components?.schemas?.['Extra']).toBeDefined();
  });
});

describe('an upload body keeps its declared closure (review)', () => {
  it('keeps additionalProperties: false from a strict body', () => {
    const media = generator().generate([
      route('/strict', z.strictObject({ title: z.string() }), [
        upload({ fieldname: 'file', maxBytes: 10 }),
      ]),
    ]).paths['/strict']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.schema.additionalProperties).toBe(false);
    expect(Object.keys(media.schema.properties ?? {})).toEqual(['title', 'file']);
  });

  it('adds no closure to a body that declares none, or to an upload-only route', () => {
    const open = generator().generate([
      route('/open', z.looseObject({ title: z.string() }), [
        upload({ fieldname: 'file', maxBytes: 10 }),
      ]),
      route('/bare', undefined, [upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
    for (const path of ['/open', '/bare']) {
      const media = open.paths[path]!.post!.requestBody!.content['multipart/form-data']!;
      expect(media.schema.additionalProperties, path).not.toBe(false);
    }
  });
});

describe('an upload body keeps the declared body’s other keywords (review)', () => {
  it('keeps propertyNames from a z.record body, beside its additionalProperties', () => {
    const media = generator().generate([
      route('/record', z.record(z.string().regex(/^f_/), z.string()), [
        upload({ fieldname: 'f_file', maxBytes: 10 }),
      ]),
    ]).paths['/record']!.post!.requestBody!.content['multipart/form-data']!;
    const schema = media.schema as Record<string, unknown>;
    expect(schema['propertyNames']).toEqual({ type: 'string', pattern: '^f_' });
    expect(schema['additionalProperties']).toEqual({ type: 'string' });
    expect(schema['type']).toBe('object');
    expect(Object.keys(media.schema.properties ?? {})).toEqual(['f_file']);
  });

  it('keeps description and title, and never copies $ref or allOf', () => {
    const media = generator().generate([
      route(
        '/described',
        z.object({ title: z.string() }).describe('A described body').meta({ title: 'Body' }),
        [upload({ fieldname: 'file', maxBytes: 10 })],
      ),
    ]).paths['/described']!.post!.requestBody!.content['multipart/form-data']!;
    const schema = media.schema as Record<string, unknown>;
    expect(schema['description']).toBe('A described body');
    expect(schema['title']).toBe('Body');
    expect(schema).not.toHaveProperty('$ref');
    expect(schema).not.toHaveProperty('allOf');
    expect(media.schema.required).toEqual(['title']);
    expect(Object.keys(media.schema.properties ?? {})).toEqual(['title', 'file']);
  });
});
