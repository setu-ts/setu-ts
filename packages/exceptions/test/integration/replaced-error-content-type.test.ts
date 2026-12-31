/**
 * The content type of an answer that replaces an error answer: the error's own
 * type goes with it, a type the application set stays.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { respondWithError } from '@setu-ts/common';
import type {
  IRequestContext,
  MiddlewareFunction,
  RouteDefinition,
  RouteHandler,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { errorHandler, HttpError } from '../../src/index.ts';
import type { ErrorHandlerOptions } from '../../src/index.ts';

const PROBLEM = 'application/problem+json';

/** Answers one request; `replace` runs in a middleware outside the error handler. */
async function answer(
  route: RouteHandler | RouteDefinition,
  replace: (ctx: IRequestContext) => unknown = () => {},
  options: ErrorHandlerOptions = {},
): Promise<{ status: number; type: string | null; body: string | null }> {
  const app = createApplication({ plugins: [RuntimePlugin()] });
  app.middleware.add(
    async (ctx, next) => {
      await next();
      replace(ctx);
    },
    { priority: 1 },
  );
  app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false, ...options }), {
    priority: 10,
  });
  app.router.get('/', route);
  await app.start();
  try {
    const res = await app.inject({ method: 'GET', url: '/' });
    return { status: res.statusCode, type: res.headers.get('content-type'), body: res.body };
  } finally {
    await app.stop();
  }
}

const fail: RouteHandler = () => {
  throw new HttpError(504, 'late');
};

const refuse: MiddlewareFunction = (ctx) => {
  respondWithError(ctx, { status: 409, title: 'Conflict' });
};

/** The two ways an error answer is written: a thrown error, and `respondWithError`. */
const WRITERS = [
  ['a thrown error', fail],
  ['respondWithError()', { middleware: [refuse], handler: fail }],
] as const;

describe.each(WRITERS)('an answer over %s', (_name, route) => {
  it('leaves an error that nothing replaces as Problem Details', async () => {
    const res = await answer(route);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.type).toBe(PROBLEM);
  });

  it.each([
    ['json', 'application/json; charset=utf-8', (c: IRequestContext) => c.response.json({ a: 1 })],
    ['text', 'text/plain; charset=utf-8', (c: IRequestContext) => c.response.text('a')],
    ['html', 'text/html; charset=utf-8', (c: IRequestContext) => c.response.html('<p>a</p>')],
  ])('%s() sends its own content type', async (_method, type, replace) => {
    expect((await answer(route, replace)).type).toBe(type);
  });

  it.each([PROBLEM, 'application/hal+json'])(
    'keeps %s when the replacing middleware sets it',
    async (type) => {
      const res = await answer(route, (c) =>
        c.response.header('content-type', type).json({ a: 1 }),
      );
      expect(res.type).toBe(type);
    },
  );

  it('keeps the error type for bytes, which bring none', async () => {
    const res = await answer(route, (c) => c.response.send(new TextEncoder().encode('{}')));
    expect(res.type).toBe(PROBLEM);
  });
});

describe('a content type the application set', () => {
  it('stays when a handler set it, also for Problem Details', async () => {
    const res = await answer(
      (c) => c.response.status(409).header('content-type', PROBLEM).json({ title: 'mine' }),
      (c) => c.response.json({ title: 'changed' }),
    );
    expect(res).toEqual({ status: 409, type: PROBLEM, body: '{"title":"changed"}' });
  });

  it('stays when the respond hook set it, also for Problem Details', async () => {
    const res = await answer(fail, (c) => c.response.json({ title: 'changed' }), {
      respond: (_e, c) => c.response.header('content-type', PROBLEM).json({ title: 'hook' }),
    });
    expect(res).toEqual({ status: 200, type: PROBLEM, body: '{"title":"changed"}' });
  });
});
