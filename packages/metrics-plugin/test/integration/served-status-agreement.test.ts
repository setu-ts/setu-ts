/**
 * M131b: the status label HTTP metrics record for a thrown error is the status
 * the request is actually served with, with and without `errorHandler`.
 *
 * Without `errorHandler` the kernel's fallback serves a 400–499 status hint as
 * hinted and everything else as `500`; with it, the error responder decides.
 * The collector reads `responder?.statusFor?.(error) ?? fallbackErrorStatus(error)`,
 * so this drives both entry points under the same throws and compares the
 * served status to the scraped label.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { CAPABILITIES, withHttpStatusHint } from '@setu-ts/common';
import type { IResponseSchemaService } from '@setu-ts/common';
import { errorHandler, notFound } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { MetricsPlugin } from '../../src/index.ts';

const THROWS = {
  '/conflict': () =>
    withHttpStatusHint(new Error('stale'), {
      status: 409,
      title: 'Conflict',
      detail: 'Stale version.',
    }),
  '/outage': () =>
    withHttpStatusHint(new Error('down'), {
      status: 503,
      title: 'Unavailable',
      detail: 'Try later.',
    }),
  '/missing': () => notFound('missing'),
  '/fault': () => new Error('fault'),
} as const;

describe('metrics label the served status for a thrown error (M131b)', () => {
  it('records the response schema failure as the same 500 the client receives', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin(),
        {
          name: 'schema-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.RESPONSE_SCHEMA],
          register(ctx) {
            ctx.services.register<IResponseSchemaService>(CAPABILITIES.RESPONSE_SCHEMA, {
              compile: () => ({
                shape: () => ({ success: false, error: [{ path: 'id', message: 'Invalid id' }] }),
              }),
            });
          },
        },
      ],
    });
    app.middleware.add(errorHandler(), { priority: 0 });
    app.router.get('/schema-failure', {
      schema: { response: { 200: { safeParse: () => undefined } } },
      handler: (ctx) => ctx.response.json({ id: null }),
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: '/schema-failure' });
      expect(res.statusCode).toBe(500);
      const scrape = await app.inject({ method: 'GET', url: '/metrics' });
      expect(scrape.body).toMatch(/http_requests_total\{[^}]*status="500"[^}]*\} 1\b/);
    } finally {
      await app.stop();
    }
  });

  for (const handler of [false, true]) {
    it(`agrees with the response (errorHandler=${handler})`, async () => {
      const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin()] });
      if (handler) app.middleware.add(errorHandler(), { priority: 0 });
      for (const [path, make] of Object.entries(THROWS))
        app.router.get(path, () => {
          throw make();
        });
      await app.start();
      try {
        const served = new Map<string, number>();
        for (const path of Object.keys(THROWS)) {
          const res = await app.inject({ method: 'GET', url: `http://localhost${path}` });
          served.set(path, res.statusCode);
        }
        const scrape = (await app.inject({ method: 'GET', url: 'http://localhost/metrics' })).body;
        for (const status of new Set(served.values())) {
          const count = [...served.values()].filter((value) => value === status).length;
          // One series per route, each with one request.
          const series = new RegExp(
            `http_requests_total\\{[^}]*status="${status}"[^}]*\\} 1\\b`,
            'g',
          );
          expect(scrape?.match(series), String(status)).toHaveLength(count);
        }
        // Without errorHandler the kernel serves a 4xx hint — the 409 hint and a
        // 4xx HttpError, which carries one — and 500 for the rest.
        if (!handler)
          expect(Object.fromEntries(served)).toEqual({
            '/conflict': 409,
            '/outage': 500,
            '/missing': 404,
            '/fault': 500,
          });
      } finally {
        await app.stop();
      }
    });
  }
});
