import { describe, expect, it } from 'vitest';
import { z } from 'zod-v4';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';
import { ValidationPlugin, validateBody } from '../../src/index.ts';

it.each(['default', 'rfc9457'] as const)(
  'a refused body drops the headers of the answer it replaces (%s)',
  async (errorFormat) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin({ errorFormat })],
    });
    app.router.post('/body', {
      middleware: [
        (ctx, next) => {
          ctx.response
            .header('etag', '"v1"')
            .header('cache-control', 'public, max-age=60')
            .header('content-type', 'text/csv')
            .header('vary', 'Origin');
          return next();
        },
        validateBody(z.object({ name: z.string() })),
      ],
      handler: (ctx) => ctx.response.text('unreached'),
    });
    await app.start();
    try {
      const { statusCode, headers } = await app.inject({ method: 'POST', url: '/body', body: {} });
      expect(statusCode).toBe(400);
      expect([headers.get('etag'), headers.get('cache-control')]).toEqual([null, null]);
      expect(headers.get('vary')).toBe('Origin');
      expect(headers.get('content-type')).toMatch(
        errorFormat === 'default' ? /^application\/json/ : /^application\/problem\+json/,
      );
    } finally {
      await app.stop();
    }
  },
);

it.each([
  ['its own type', undefined, 'application/json; charset=utf-8'],
  ['a type the middleware set', 'application/problem+json', 'application/problem+json'],
])('json() over a refused body sends %s', async (_name, set, expected) => {
  const app = createApplication({
    plugins: [RuntimePlugin(), ValidationPlugin({ errorFormat: 'rfc9457' })],
  });
  app.router.post('/body', {
    middleware: [
      async (ctx, next) => {
        await next();
        if (set !== undefined) ctx.response.header('content-type', set);
        ctx.response.json({ replaced: true });
      },
      validateBody(z.object({ name: z.string() })),
    ],
    handler: (ctx) => ctx.response.text('unreached'),
  });
  await app.start();
  try {
    const res = await app.inject({ method: 'POST', url: '/body', body: {} });
    expect(res.body).toBe('{"replaced":true}');
    expect(res.headers.get('content-type')).toBe(expected);
  } finally {
    await app.stop();
  }
});

describe('body validation preserves runtime status hints', () => {
  for (const [encoding, payload, status] of [
    ['application/json', JSON.stringify({ name: 'too large for the limit' }), 413],
    ['application/x-www-form-urlencoded', 'name=too+large+for+the+limit', 413],
    ['application/json', '{broken', 400],
  ] as const) {
    it(`${encoding} ${status === 413 ? 'oversized body stays 413' : 'malformed JSON stays 400'}`, async () => {
      const app = createApplication();
      app.register(RuntimePlugin({ maxBodyBytes: 16 }));
      app.register(ValidationPlugin({ errorFormat: 'rfc9457' }));
      app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), {
        priority: 0,
        name: 'error-handler',
      });
      const body = validateBody(z.object({ name: z.string() }), { forms: true });
      let calls = 0;
      app.router.post('/body', {
        middleware: [body],
        handler: (ctx) => {
          calls++;
          return ctx.response.json(body.value(ctx));
        },
      });
      try {
        await app.start();
        const response = await app.fetch(
          new Request('http://localhost/body', {
            method: 'POST',
            headers: { 'content-type': encoding },
            body: payload,
          }),
        );
        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toContain('application/problem+json');
        const problem: unknown = await response.json();
        expect(problem).toMatchObject({ status });
        if (status === 400)
          expect(problem).toMatchObject({
            errors: [{ message: 'Invalid JSON in request body' }],
          });
        expect(calls).toBe(0);
      } finally {
        await app.stop();
      }
    });
  }
});
