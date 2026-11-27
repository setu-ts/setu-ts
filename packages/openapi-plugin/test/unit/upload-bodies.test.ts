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
import {
  withFormFileMetadata,
  withUploadMetadata,
  withValidationMetadata,
} from '@setu-ts/common';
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
    const doc = generator().generate([
      route('/a', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
      route('/b', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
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
});

describe('upload routes: every upload middleware contributes (§3.2)', () => {
  it('documents every file field, not just the first', () => {
    const doc = generator().generate([
      route(
        '/multi',
        z.object({ title: z.string() }),
        [
          upload({ fieldname: 'file', maxBytes: 10 }),
          upload({ fieldname: 'avatar', maxBytes: 10, mimeTypes: ['image/png'] }),
        ],
      ),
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

  it('warns and documents the file fields alone when the body is not a plain object', () => {
    const warnings: string[] = [];
    const doc = new OpenApiGenerator({
      title: 'Uploads',
      version: '1',
      onWarning: (message: string) => warnings.push(message),
    }).generate([
      route(
        '/union',
        z.union([z.object({ title: z.string() }), z.object({ other: z.string() })]),
        [upload({ fieldname: 'file', maxBytes: 10 })],
      ),
    ]);
    const media = doc.paths['/union']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.schema.properties?.['file']).toEqual(array);
    expect(media.schema.properties?.['title']).toBeUndefined();
    expect(warnings.some((message) => message.includes('/union'))).toBe(true);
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
    }).generate([
      route('/warn', body, [validator, upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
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
    }).generate([
      route('/ok', body, [validator, upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
    expect(warnings.filter((message) => message.includes('/ok'))).toHaveLength(0);
  });
});
