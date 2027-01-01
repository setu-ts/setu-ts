/**
 * What a request that ends without an answer reports: the handler's own error
 * as the unanswered error's `cause` when one is known, no `cause` when nothing
 * is known, and the request path in the message when no route matched. The
 * controls pin the neighbours: an awaiting middleware still receives the
 * handler's error object itself, and one that catches it can answer.
 */

import { describe, expect, it } from 'vitest';
import type {
  IRequestContext,
  IPlugin,
  MiddlewareFunction,
  NextFunction,
  RouteHandler,
} from '@setu-ts/common';

import { createApplication } from '../../src/index.ts';
import { runtimePlugin } from '../fixtures/runtime-plugin.ts';

/** A middleware that starts the downstream and never awaits it. */
const voidNext = ((_ctx: IRequestContext, next: NextFunction): void => {
  void next();
}) as unknown as MiddlewareFunction;

/** A handler that returns without answering, which its type does not allow. */
const unanswered = (() => Promise.resolve()) as unknown as RouteHandler;

/** Registers one `onError` hook that records every error it sees. */
function errorRecorder(seen: Error[]): IPlugin {
  return {
    name: 'error-recorder',
    version: '1.0.0',
    register(ctx) {
      ctx.lifecycle.onError((error) => {
        seen.push(error);
      });
    },
  };
}

describe('a request that ends without an answer', () => {
  it('carries the handler error a rejected next() left behind as its cause', async () => {
    const seen: Error[] = [];
    const thrown = new Error('the handler failed alone');
    const app = createApplication({
      plugins: [runtimePlugin(), errorRecorder(seen)],
    });
    app.middleware.add(voidNext);
    app.router.get('/answers/thrown', (): Promise<never> => Promise.reject(thrown));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/answers/thrown' });
      expect(response.statusCode).toBe(500);
      const [error] = seen;
      expect(error?.name).toBe('UnansweredRequestError');
      expect(error?.cause).toBe(thrown);
    } finally {
      await app.stop();
    }
  });

  it('carries no cause when nothing is known about the handler', async () => {
    const seen: Error[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), errorRecorder(seen)],
    });
    app.middleware.add((_ctx) => {
      // Stops the chain without answering: no handler ever ran.
    });
    app.router.get('/answers/quiet', unanswered);
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/answers/quiet' });
      expect(response.statusCode).toBe(500);
      const [error] = seen;
      expect(error?.name).toBe('UnansweredRequestError');
      expect(error?.cause).toBeUndefined();
    } finally {
      await app.stop();
    }
  });

  it('names the request path when no route matched', async () => {
    const seen: Error[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), errorRecorder(seen)],
    });
    // Stops before dispatch on an existing route, so no pattern was installed.
    app.middleware.add((_ctx) => {});
    app.router.get('/answers/ok', unanswered);
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/answers/ok' });
      expect(response.statusCode).toBe(500);
      expect(seen).toEqual([
        expect.objectContaining({
          name: 'UnansweredRequestError',
          message: expect.stringContaining('GET /answers/ok ended without an answer'),
        }),
      ]);
    } finally {
      await app.stop();
    }
  });

  it('gives an awaiting middleware the handler error itself, without an unanswered error', async () => {
    const seen: Error[] = [];
    const thrown = new Error('the handler failed alone');
    let caught: unknown;
    const app = createApplication({
      plugins: [runtimePlugin(), errorRecorder(seen)],
    });
    app.middleware.add(async (_ctx, next) => {
      try {
        await next();
      } catch (error) {
        caught = error;
        throw error;
      }
    });
    app.router.get('/answers/thrown', (): Promise<never> => Promise.reject(thrown));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/answers/thrown' });
      expect(response.statusCode).toBe(500);
      expect(caught).toBe(thrown);
      expect(seen).toEqual([thrown]);
    } finally {
      await app.stop();
    }
  });

  it('lets a middleware that catches the rejection answer', async () => {
    const seen: Error[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), errorRecorder(seen)],
    });
    app.middleware.add(async (ctx, next) => {
      try {
        await next();
      } catch {
        ctx.response.status(503).text('answered by the middleware');
      }
    });
    app.router.get('/answers/thrown', (): Promise<never> =>
      Promise.reject(new Error('the handler failed alone')),
    );
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/answers/thrown' });
      expect(response.statusCode).toBe(503);
      expect(response.body).toBe('answered by the middleware');
      expect(seen).toEqual([]);
    } finally {
      await app.stop();
    }
  });
});
