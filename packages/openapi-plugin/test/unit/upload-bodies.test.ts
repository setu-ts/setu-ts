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
import { withUploadMetadata } from '@setu-ts/common';
import { OpenApiGenerator } from '../../src/index.ts';

const binary = { type: 'string', contentMediaType: 'application/octet-stream' };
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

  it('combines a shared (hoisted) body with the field through allOf', () => {
    const shared = z.object({ title: z.string() });
    const doc = generator().generate([
      route('/a', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
      route('/b', shared, [upload({ fieldname: 'file', maxBytes: 10 })]),
    ]);
    const media = doc.paths['/a']!.post!.requestBody!.content['multipart/form-data']!;
    expect(media.schema.$ref).toBeUndefined();
    expect(media.schema.allOf?.[0].$ref).toBeDefined();
    expect(media.schema.allOf?.[1]).toEqual({
      type: 'object',
      properties: { file: array },
    });
  });
});
