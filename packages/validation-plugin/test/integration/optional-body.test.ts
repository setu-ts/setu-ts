/**
 * Integration tests for an optional body: when the schema accepts
 * `undefined`, a request with no body and no content type validates
 * `undefined` instead of being refused for its media type. A request that
 * declares a content type, or carries bytes, and every required schema,
 * behaves as before.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { validatedStateKey } from '@setu-ts/common';

import { ValidationPlugin, validateBody } from '../../src/index.ts';

/** A body schema that accepts `undefined`, and the same schema required. */
const optionalSchema = z.object({ name: z.string().optional() }).optional();
const requiredSchema = z.object({ name: z.string().optional() });

/** An application whose `/echo` route validates a body with `schema`. */
async function echoApp(schema: unknown): Promise<IKernelApplication> {
  const app = createApplication({ plugins: [RuntimePlugin(), ValidationPlugin()] });
  await app.start();
  const middleware = validateBody(schema);
  app.router.post('/echo', {
    middleware: [middleware],
    handler: (ctx) => {
      const hasValue = ctx.state.has(validatedStateKey('body'));
      return ctx.response.json({
        hasValue,
        value: ctx.state.get(validatedStateKey('body')) ?? null,
      });
    },
  });
  return app;
}

/** A POST with neither a body nor a content type. */
function postEmpty(app: IKernelApplication): Promise<Response> {
  return app.fetch(new Request('http://localhost/echo', { method: 'POST' }));
}

describe('an optional body schema', () => {
  it('validates a request with no body and no content type as undefined', async () => {
    const app = await echoApp(optionalSchema);
    try {
      const response = await postEmpty(app);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hasValue: true, value: null });
    } finally {
      await app.stop();
    }
  });

  it('still answers 415 for a request with a content type and no bytes', async () => {
    const app = await echoApp(optionalSchema);
    try {
      const response = await app.fetch(
        new Request('http://localhost/echo', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      expect(response.status).toBe(415);
    } finally {
      await app.stop();
    }
  });

  it('still answers 415 for bytes without a content type', async () => {
    const app = await echoApp(optionalSchema);
    try {
      const response = await app.fetch(
        new Request('http://localhost/echo', {
          method: 'POST',
          body: new Uint8Array([1, 2, 3]),
        }),
      );
      expect(response.status).toBe(415);
    } finally {
      await app.stop();
    }
  });

  it('still parses a request with a JSON content type', async () => {
    const app = await echoApp(optionalSchema);
    try {
      const response = await app.fetch(
        new Request('http://localhost/echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Ada' }),
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hasValue: true, value: { name: 'Ada' } });
    } finally {
      await app.stop();
    }
  });

  it('still answers 400 for a malformed JSON body', async () => {
    const app = await echoApp(optionalSchema);
    try {
      const response = await app.fetch(
        new Request('http://localhost/echo', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{broken',
        }),
      );
      expect(response.status).toBe(400);
    } finally {
      await app.stop();
    }
  });
});

describe('a required body schema', () => {
  it('still answers 415 for a request with no body and no content type', async () => {
    const app = await echoApp(requiredSchema);
    try {
      const response = await postEmpty(app);
      expect(response.status).toBe(415);
    } finally {
      await app.stop();
    }
  });
});
