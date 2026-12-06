import { describe, expect, it } from 'vitest';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';

import { createApplication } from '../../src/application/application.ts';

/** Builds an app whose route opens a stream and then throws an opaque failure. */
function appWithStreamThenThrow(withResponder: boolean): {
  readonly app: ReturnType<typeof createApplication>;
  readonly cancelled: () => number;
} {
  let cancelCount = 0;
  const app = createApplication({ plugins: [RuntimePlugin()] });
  if (withResponder) {
    app.middleware.add(
      errorHandler({
        logErrors: false,
        respond: (_error, ctx) => ctx.response.status(500).send(new Uint8Array([0x80, 0xff])),
      }),
    );
  }
  app.router.get('/stream-then-throw', (ctx) => {
    ctx.response.stream(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelCount++;
        },
      }),
    );
    throw new Error('private handler detail');
  });
  return { app, cancelled: () => cancelCount };
}

describe('stream then throw', () => {
  it.each([false, true])(
    'returns opaque 500 responses from fetch and inject with responder=%s and cancels each stream',
    async (withResponder) => {
      const { app, cancelled } = appWithStreamThenThrow(withResponder);
      await app.start();

      try {
        const fetched = await app.fetch(new Request('http://localhost/stream-then-throw'));
        expect(fetched.status).toBe(500);
        const fetchedBytes = new Uint8Array(await fetched.arrayBuffer());
        expect(new TextDecoder().decode(fetchedBytes)).not.toContain('private handler detail');

        const injected = await app.inject({
          method: 'GET',
          url: '/stream-then-throw',
        });
        expect(injected.statusCode).toBe(500);
        expect(injected.body).not.toContain('private handler detail');
        if (withResponder) {
          expect(injected.body).toBe(new TextDecoder().decode(new Uint8Array([0x80, 0xff])));
        } else {
          expect(injected.body).toContain('Internal Server Error');
        }
        expect(cancelled()).toBe(2);
      } finally {
        await app.stop();
      }
    },
  );

  it('keeps the 500 fallback when a handler throws without first streaming', async () => {
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.router.get('/throw', () => {
      throw new Error('private handler detail');
    });
    await app.start();

    try {
      const response = await app.inject({ method: 'GET', url: '/throw' });
      expect(response.statusCode).toBe(500);
      expect(response.body).toContain('Internal Server Error');
      expect(response.body).not.toContain('private handler detail');
    } finally {
      await app.stop();
    }
  });
});
