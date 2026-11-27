/**
 * The document of a real upload route (M143l §3.2): `createUploadMiddleware`
 * brands its middleware, and the generator reads the brand to document the
 * body as `multipart/form-data` with the middleware's field.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin, validateBody } from '@setu-ts/validation-plugin';
import { createUploadMiddleware } from '@setu-ts/storage-plugin';
import { OpenApiPlugin } from '../../src/index.ts';
import type { OpenApiDocument } from '../../src/index.ts';

describe('a real upload route is documented as multipart (§3.2)', () => {
  it('documents the body multipart-only with the middleware field', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin(),
        OpenApiPlugin({ title: 'Uploads', version: '1', swagger: false }),
      ],
    });
    const body = z.object({ title: z.string() });
    app.router.post('/upload', {
      middleware: [createUploadMiddleware(), validateBody(body, { forms: true })],
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    app.router.post('/upload-one', {
      middleware: [createUploadMiddleware({ maxFiles: 1, allowedMimeTypes: ['image/png'] })],
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    try {
      await app.start();
      const served = await app.fetch(new Request('http://localhost/openapi.json'));
      expect(served.status).toBe(200);
      const doc = (await served.json()) as OpenApiDocument;

      // The default field is `file`; an unset maxFiles means an array.
      const media = doc.paths['/upload']!.post!.requestBody!.content['multipart/form-data']!;
      expect(Object.keys(doc.paths['/upload']!.post!.requestBody!.content)).toEqual([
        'multipart/form-data',
      ]);
      expect(media.schema.properties?.['file']).toEqual({
        type: 'array',
        items: {
          type: 'string',
          format: 'binary',
          contentMediaType: 'application/octet-stream',
        },
      });
      expect(media.schema.properties?.['title']).toEqual({ type: 'string' });

      // maxFiles: 1 documents a single file; the MIME allow-list names the
      // encoding.
      const one = doc.paths['/upload-one']!.post!.requestBody!.content['multipart/form-data']!;
      expect(one.schema.properties?.['file']).toEqual({
        type: 'string',
        format: 'binary',
        contentMediaType: 'application/octet-stream',
      });
      expect(one.encoding).toEqual({ file: { contentType: 'image/png' } });
    } finally {
      await app.stop();
    }
  });
});
