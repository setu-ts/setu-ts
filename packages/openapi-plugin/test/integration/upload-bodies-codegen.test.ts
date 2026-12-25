/**
 * The generated client of a real upload route (M143l §3.2, review round 2):
 * the field the upload middleware documents must be a binary string, so the
 * SDK codegen types it `Blob` — not `string`, which would make the upload
 * arrive as a non-file part and be dropped.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin, validateBody } from '@setu-ts/validation-plugin';
import { formFile, formJson } from '@setu-ts/validation-plugin/zod';
import { createUploadMiddleware } from '@setu-ts/storage-plugin';
import { OpenApiPlugin } from '../../src/index.ts';
import type { OpenApiDocument } from '../../src/index.ts';
import { generateOpenApiClient } from '../../../sdk/src/codegen/openapi-codegen.ts';
import type { SdkOpenApiDocument } from '../../../sdk/src/codegen/openapi-types.ts';

describe('the generated client of a real upload route', () => {
  it('types the upload field as Blob, not string', async () => {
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
    try {
      await app.start();
      const served = await app.fetch(new Request('http://localhost/openapi.json'));
      expect(served.status).toBe(200);
      const doc = (await served.json()) as OpenApiDocument;
      const source = generateOpenApiClient(doc as unknown as SdkOpenApiDocument);
      expect(source).toContain("'file'?: globalThis.Blob[];");
      expect(source).not.toContain("'file'?: string[];");
    } finally {
      await app.stop();
    }
  });

  it('generates a client for two upload routes that share one body schema', async () => {
    const warnings: string[] = [];
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin(),
        OpenApiPlugin({
          title: 'Uploads',
          version: '1',
          swagger: false,
          onWarning: (message: string) => warnings.push(message),
        }),
      ],
    });
    const body = z.object({ title: z.string() });
    for (const path of ['/a', '/b']) {
      app.router.post(path, {
        middleware: [createUploadMiddleware(), validateBody(body, { forms: true })],
        handler: (ctx) => ctx.response.json({ ok: true }),
      });
    }
    // A non-upload route sharing the same schema keeps the hoisted component.
    app.router.post('/plain', {
      handler: (ctx) => ctx.response.json({ ok: true }),
      schema: { body },
    });
    try {
      await app.start();
      const served = await app.fetch(new Request('http://localhost/openapi.json'));
      expect(served.status).toBe(200);
      const doc = (await served.json()) as OpenApiDocument;
      // Both bodies are plain objects: no "not a plain object" warning.
      expect(warnings).toHaveLength(0);
      for (const path of ['/a', '/b']) {
        const media = doc.paths[path]!.post!.requestBody!.content['multipart/form-data']!;
        expect(media.schema.$ref, `${path} is flat`).toBeUndefined();
        expect(media.schema.allOf, `${path} is not allOf`).toBeUndefined();
        expect(media.schema.properties?.['title']).toEqual({ type: 'string' });
        expect(media.schema.properties?.['file']).toBeDefined();
      }
      const plain = doc.paths['/plain']!.post!.requestBody!.content['application/json']!;
      const ref = plain.schema.$ref;
      expect(ref, 'the non-upload route keeps its $ref').toMatch(/^#\/components\/schemas\//);
      const name = ref!.slice('#/components/schemas/'.length);
      expect(doc.components?.schemas?.[name], 'the component exists').toBeDefined();
      // The real SDK codegen accepts the whole document (no allOf in multipart).
      expect(() => generateOpenApiClient(doc as unknown as SdkOpenApiDocument)).not.toThrow();
    } finally {
      await app.stop();
    }
  });

  it.each([
    ['plain', (schema: z.ZodType) => schema],
    ['with ids', (schema: z.ZodType, id: string) => schema.meta({ id })],
  ])('generates a client for form fields in an intersection, %s', async (_name, mark) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin(),
        OpenApiPlugin({ title: 'Uploads', version: '1', swagger: false }),
      ],
    });
    const body = z.intersection(
      mark(z.object({ title: z.string() }), 'Titled'),
      mark(
        z.object({
          details: formJson(z.object({ size: z.number() })),
          photo: formFile({ mimeTypes: ['image/png'] }),
        }),
        'Detailed',
      ).and(z.record(z.enum(['extra']), formJson(z.object({ note: z.string() })))),
    );
    app.router.post('/upload', {
      middleware: [createUploadMiddleware(), validateBody(body, { forms: true })],
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    try {
      await app.start();
      const served = await app.fetch(new Request('http://localhost/openapi.json'));
      const doc = (await served.json()) as OpenApiDocument;
      const media = doc.paths['/upload']!.post!.requestBody!.content['multipart/form-data']!;
      expect(media.encoding).toEqual({
        details: { contentType: 'application/json' },
        extra: { contentType: 'application/json' },
        photo: { contentType: 'image/png' },
      });
      const source = generateOpenApiClient(doc as unknown as SdkOpenApiDocument);
      expect(source).toContain("'title': string;");
      expect(source).toContain("'photo': globalThis.Blob;");
    } finally {
      await app.stop();
    }
  });
});
