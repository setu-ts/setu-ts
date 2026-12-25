/**
 * Clients generated from each API version's document reach that version of a
 * running application, under both strategies that keep it out of the path.
 *
 * @module
 */
import { stripTypeScriptTypes } from 'node:module';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RouteHandler } from '@setu-ts/common';
import { respondByAccept } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';

import { createClient, generateOpenApiClient } from '../../src/index.ts';
import type { IHttpClient, SdkOpenApiDocument } from '../../src/index.ts';

/** A documented JSON response, which needs no plugin to check it. */
const json = (shape: Record<string, z.ZodType>) => ({
  content: { 'application/json': { schema: z.object(shape) } },
});

type Generated = Record<string, (...args: unknown[]) => Promise<{ status: number; data: unknown }>>;

/** Loads a generated client module and binds it to the application. */
async function load(source: string, client: IHttpClient): Promise<Generated> {
  // The one value import of the module, which a data: URL cannot resolve.
  const code = stripTypeScriptTypes(source, { mode: 'transform' }).replace(
    /^import .*from '@setu-ts\/sdk';$/gm,
    '',
  );
  const module = (await import(
    `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
  )) as { createApi: (client: IHttpClient) => Generated };
  return module.createApi(client);
}

describe.each([
  ['header', { strategy: 'header', header: 'X-API-Version', defaultVersion: '1' }],
  ['media type', { strategy: 'media-type', parameter: 'v', defaultVersion: '1' }],
] as const)('clients of an application versioned by %s', (_name, versioning) => {
  it('each reach their own version', async () => {
    const app = createApplication({
      versioning,
      plugins: [
        RuntimePlugin(),
        OpenApiPlugin({
          swagger: false,
          specEndpoint: false,
          documents: {
            one: { prefixes: ['/items', '/other'], apiVersion: '1' },
            two: { prefixes: ['/items', '/other'], apiVersion: '2' },
          },
        }),
      ],
    });
    const deleted: string[] = [];
    for (const version of ['1', '2']) {
      const answer: RouteHandler = (ctx) => ctx.response.json({ version });
      app.router.get('/items', {
        version,
        schema: {
          operationId: `list${version}`,
          response: { 200: json({ version: z.string() }), 409: json({ why: z.string() }) },
        },
        handler: answer,
      });
      app.router.get('/items/plain', {
        version,
        schema: { operationId: `plain${version}` },
        handler: answer,
      });
      app.router.post('/items', {
        version,
        schema: { operationId: `make${version}`, response: { 201: { description: 'Made' } } },
        handler: (ctx) => {
          ctx.response.status(201);
          return ctx.response.json({ version });
        },
      });
      app.router.delete('/items/:id', {
        version,
        schema: { operationId: `remove${version}`, response: { 204: { description: 'Gone' } } },
        handler: (ctx) => {
          deleted.push(version);
          return ctx.response.status(204).send();
        },
      });
      app.router.get('/items/report', {
        version,
        schema: {
          operationId: `report${version}`,
          response: { 200: { content: { 'application/pdf': {} } } },
        },
        handler: (ctx) =>
          respondByAccept(
            ctx,
            {
              'application/pdf': () => {
                ctx.response.header('content-type', 'application/pdf');
                return ctx.response.send(new TextEncoder().encode(version));
              },
            },
            { onUnacceptable: 'refuse' },
          ),
      });
    }
    // Only version 1 has its own `/other/:name`; version 2 is served the
    // neutral one, which the default version must not take over.
    app.router.get('/other/:id', {
      version: '1',
      schema: { operationId: 'other' },
      handler: (ctx) => ctx.response.json({ served: 'one' }),
    });
    app.router.get('/other/:name', {
      schema: { operationId: 'neutral' },
      handler: (ctx) => ctx.response.json({ served: 'neutral' }),
    });
    await app.start();
    try {
      const http = createClient({
        baseUrl: 'http://app.test',
        fetch: (input, init) => app.fetch(new Request(input, init)),
      });
      for (const [document, version] of [
        ['one', '1'],
        ['two', '2'],
      ] as const) {
        const served = await app.fetch(new Request(`http://app.test/openapi/${document}.json`));
        const source = generateOpenApiClient((await served.json()) as SdkOpenApiDocument);
        const api = await load(source, http);
        expect((await api[`list${version}`]!()).data).toEqual({ version });
        expect((await api[`plain${version}`]!()).data).toEqual({ version });
        expect(await api[`make${version}`]!()).toMatchObject({ status: 201 });
        expect((await api[`remove${version}`]!('7')).status).toBe(204);
        expect(deleted.pop()).toBe(version);
        const report = (await api[`report${version}`]!()).data as Blob;
        expect(await report.text()).toBe(version);
        if (version === '2') {
          expect((await api['neutral']!('x')).data).toEqual({ served: 'neutral' });
        }
      }
    } finally {
      await app.stop();
    }
  });
});
