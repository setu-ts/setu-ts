/**
 * The ValidationPlugin's `RESPONSE_SCHEMA` provider end to end.
 *
 * A route that declares a Zod schema for its 200 has that schema compiled once
 * at start; the strip policy applies at the TOP LEVEL only, so undeclared
 * fields leave the body while a nested `looseObject` keeps its extras.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { errorHandler } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { unusedPort } from '../../../../test/node-helpers.ts';
import { ValidationPlugin, validateBody } from '../../src/index.ts';

describe('declared response schemas', () => {
  it('sends the body without an undeclared field through inject()', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    app.router.get('/me', {
      schema: { response: { 200: z.object({ id: z.string() }) } },
      handler: (ctx) => ctx.response.json({ id: 'u1', passwordHash: 'hunter2' }),
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/me' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ id: 'u1' });
    } finally {
      await app.stop();
    }
  });

  it('strips over a real listener too', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    app.router.get('/me', {
      schema: { response: { 200: z.object({ id: z.string() }) } },
      handler: (ctx) => ctx.response.json({ id: 'u1', passwordHash: 'hunter2' }),
    });
    const port = await unusedPort();
    await app.start({ port, hostname: '127.0.0.1' });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/me`);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toEqual({ id: 'u1' });
    } finally {
      await app.stop();
    }
  });

  it('strips nested default objects and array items, and keeps a nested looseObject open', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    app.router.get('/nested', {
      schema: {
        response: {
          200: z.object({
            id: z.string(),
            profile: z.looseObject({ a: z.number() }),
            team: z.object({ name: z.string() }),
            users: z.array(z.object({ id: z.string() })),
          }),
        },
      },
      handler: (ctx) =>
        ctx.response.json({
          id: 'u1',
          topLevelExtra: 'gone',
          profile: { a: 1, keepsExtras: true },
          team: { name: 'core', secretKey: 'gone' },
          users: [{ id: 'u2', joinedExtra: 'gone' }],
        }),
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/nested' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        id: 'u1',
        profile: { a: 1, keepsExtras: true },
        team: { name: 'core' },
        users: [{ id: 'u2' }],
      });
    } finally {
      await app.stop();
    }
  });

  it('does not touch a route without a declared schema', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    app.router.get('/open', (ctx) => ctx.response.json({ passwordHash: 'hunter2' }));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/open' });
      expect(response.json()).toEqual({ passwordHash: 'hunter2' });
    } finally {
      await app.stop();
    }
  });

  it('serves a missing required field as a masked 500', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    app.router.get('/me', {
      schema: { response: { 200: z.object({ id: z.string() }) } },
      handler: (ctx) => ctx.response.json({ passwordHash: 'hunter2' }),
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/me' });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('hunter2');
    } finally {
      await app.stop();
    }
  });

  it('leaves text() and stream() responses untouched', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    app.router.get('/text', {
      schema: { response: { 200: z.object({ id: z.string() }) } },
      handler: (ctx) => ctx.response.text('<html>passwordHash</html>'),
    });
    app.router.get('/stream', {
      schema: { response: { 200: z.object({ id: z.string() }) } },
      handler: (ctx) =>
        ctx.response.stream(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('passwordHash'));
              controller.close();
            },
          }),
        ),
    });
    await app.start();
    try {
      const text = await app.inject({ method: 'GET', url: '/text' });
      expect(text.body).toBe('<html>passwordHash</html>');
      const response = await app.fetch(new Request('http://kernel/stream'));
      expect(response.body).toBeInstanceOf(ReadableStream);
      expect(await response.text()).toBe('passwordHash');
    } finally {
      await app.stop();
    }
  });

  it('answers a body failing the schema with Problem Details under errorHandler', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }));
    app.router.get('/me', {
      schema: { response: { 200: z.object({ id: z.string() }) } },
      handler: (ctx) => ctx.response.json({ passwordHash: 'hunter2' }),
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/me' });
      expect(response.statusCode).toBe(500);
      expect(response.headers.get('content-type')?.startsWith('application/problem+json')).toBe(
        true,
      );
      const problem = response.json() as Record<string, unknown>;
      expect(problem.title).toBe('Internal Server Error');
      expect(JSON.stringify(problem)).not.toContain('hunter2');
      expect(JSON.stringify(problem)).not.toContain('passwordHash');
    } finally {
      await app.stop();
    }
  });

  it('enforces a route registered AFTER start', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin()],
    });
    await app.start();
    try {
      app.router.get('/late', {
        schema: { response: { 200: z.object({ id: z.string() }) } },
        handler: (ctx) => ctx.response.json({ id: 'u1', passwordHash: 'hunter2' }),
      });
      const response = await app.inject({ method: 'GET', url: '/late' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ id: 'u1' });
    } finally {
      await app.stop();
    }
  });
});

describe('a validation 400 is never shaped', () => {
  // The route declares BOTH a 200 and a 400 response schema. If the validation
  // 400 went through the 400 shaper, the `z.object({ error: z.string() })`
  // would strip — or outright reject, then mask as a 500 — the validation body
  // itself.
  const responseSchemas = {
    200: z.object({ ok: z.boolean() }),
    400: z.object({ error: z.string() }),
  };

  function appWith(format: 'default' | 'nestjs'): ReturnType<typeof createApplication> {
    const app = createApplication({
      plugins: [RuntimePlugin(), ValidationPlugin({ errorFormat: format })],
    });
    app.router.post('/users', {
      middleware: [validateBody(z.object({ id: z.string() }))],
      schema: { response: responseSchemas },
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    return app;
  }

  it('sends the full default-formatter body', async () => {
    const app = appWith('default');
    await app.start();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/users',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'nope' }),
      });
      expect(response.statusCode).toBe(400);
      const body = response.json() as {
        message: string;
        errors: Array<{ field: string; message: string }>;
      };
      expect(body.message).toContain('Validation failed');
      expect(body.errors[0]?.field).toBe('id');
    } finally {
      await app.stop();
    }
  });

  it('sends the full nestjs-formatter body', async () => {
    const app = appWith('nestjs');
    await app.start();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/users',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'nope' }),
      });
      expect(response.statusCode).toBe(400);
      const body = response.json() as {
        statusCode: number;
        message: string[];
        error: string;
        errors: Array<{ field: string }>;
      };
      expect(body.statusCode).toBe(400);
      expect(body.error).toBe('Bad Request');
      expect(Array.isArray(body.message)).toBe(true);
      expect(body.errors[0]?.field).toBe('id');
    } finally {
      await app.stop();
    }
  });

  it('sends the full custom-formatter body', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ValidationPlugin({
          // The declared 400 schema names only `error`, so a shaped body would
          // have lost `detail` and `errors`.
          errorFormat: (issues) => ({
            error: 'Validation refused',
            detail: issues.map((issue) => issue.path).join(','),
            errors: issues.map((issue) => ({ field: issue.path, message: issue.message })),
          }),
        }),
      ],
    });
    app.router.post('/users', {
      middleware: [validateBody(z.object({ id: z.string() }))],
      schema: { response: responseSchemas },
      handler: (ctx) => ctx.response.json({ ok: true }),
    });
    await app.start();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/users',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'nope' }),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: 'Validation refused',
        detail: 'id',
        errors: [{ field: 'id', message: expect.any(String) }],
      });
    } finally {
      await app.stop();
    }
  });
});
