/**
 * The headers an error answer carries: everything that described the body it
 * replaces is removed before the error is written, and everything else an
 * application set stays. Asserted through a real application, and on the wire
 * over a real listener, where a stale `content-encoding` would make the
 * client unread the body it receives.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { unusedPort } from '../../../../test/node-helpers.ts';

/** Middleware that writes a body's headers, then throws. */
const WRITE_BODY_HEADERS_AND_THROW: MiddlewareFunction = (ctx: IRequestContext) => {
  ctx.response
    .header('etag', '"v1"')
    .header('last-modified', 'Wed, 21 Oct 2015 07:28:00 GMT')
    .header('cache-control', 'public, max-age=60')
    .header('content-language', 'de')
    .header('accept-ranges', 'bytes')
    // Kept: not body headers.
    .header('vary', 'Origin')
    .header('x-request-id', 'fixed')
    .appendHeader('set-cookie', 'sid=1; Path=/');
  return Promise.reject(new Error('handler failed'));
};

/** The application under test: one route whose middleware answers nothing. */
async function startedApp(format: 'default' | 'rfc9457'): Promise<IKernelApplication> {
  const app = createApplication({ plugins: [RuntimePlugin()] });
  app.middleware.add(errorHandler({ format, logErrors: false }));
  app.router.get('/boom', {
    middleware: [WRITE_BODY_HEADERS_AND_THROW],
    handler: () => {
      throw new Error('unreached');
    },
  });
  await app.start();
  return app;
}

describe('an error answer keeps only its own headers', () => {
  for (const format of ['default', 'rfc9457'] as const) {
    it(`drops the replaced body's headers through inject() (${format} format)`, async () => {
      const app = await startedApp(format);
      try {
        const response = await app.inject({ method: 'GET', url: '/boom' });
        expect(response.statusCode).toBe(500);
        const headers = response.headers;
        // Replaced-body headers are gone.
        expect(headers.has('etag')).toBe(false);
        expect(headers.has('last-modified')).toBe(false);
        expect(headers.has('cache-control')).toBe(false);
        expect(headers.has('content-language')).toBe(false);
        expect(headers.has('accept-ranges')).toBe(false);
        expect(headers.has('content-length')).toBe(false);
        // Everything else an application set stays.
        expect(headers.get('vary')).toBe('Origin');
        expect(headers.get('x-request-id')).toBe('fixed');
        expect(headers.getSetCookie()).toEqual(['sid=1; Path=/']);
        // The error's own content type is the only one left.
        expect(headers.get('content-type')).toBe(
          format === 'rfc9457' ? 'application/problem+json' : 'application/json; charset=utf-8',
        );
      } finally {
        await app.stop();
      }
    });
  }

  it('keeps a no-store cache policy the middleware set', async () => {
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.middleware.add(errorHandler({ logErrors: false }));
    app.router.get('/boom', {
      middleware: [
        (ctx) => {
          ctx.response.header('cache-control', 'private, no-store');
          return Promise.reject(new Error('handler failed'));
        },
      ],
      handler: () => {
        throw new Error('unreached');
      },
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/boom' });
      expect(response.statusCode).toBe(500);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    } finally {
      await app.stop();
    }
  });

  it('leaves a respond-hook caching header on the answer', async () => {
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.middleware.add(
      errorHandler({
        format: 'rfc9457',
        logErrors: false,
        respond: (error, ctx) =>
          ctx.response.status(error.statusCode).header('retry-after', '30').send(),
      }),
    );
    app.router.get('/boom', {
      middleware: [WRITE_BODY_HEADERS_AND_THROW],
      handler: () => {
        throw new Error('unreached');
      },
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/boom' });
      expect(response.statusCode).toBe(500);
      expect(response.headers.get('retry-after')).toBe('30');
      expect(response.headers.has('etag')).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('serves the error without the stale body headers on the wire', async () => {
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.middleware.add(errorHandler({ logErrors: false }));
    app.router.get('/boom', {
      middleware: [
        (ctx) => {
          // What a handler that streamed the WRONG bytes would leave behind.
          ctx.response
            .header('content-encoding', 'gzip')
            .header('content-length', '999')
            .header('content-type', 'text/csv')
            .header('etag', '"v1"');
          return Promise.reject(new Error('handler failed'));
        },
      ],
      handler: () => {
        throw new Error('unreached');
      },
    });
    const port = await unusedPort();
    await app.start({ port, hostname: '127.0.0.1' });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/boom`);
      expect(response.status).toBe(500);
      // A client told the body is gzipped cannot read the error at all.
      expect(response.headers.has('content-encoding')).toBe(false);
      expect(response.headers.has('etag')).toBe(false);
      expect(await response.json()).toEqual({ statusCode: 500, message: 'Internal Server Error' });
    } finally {
      await app.stop();
    }
  });
});
