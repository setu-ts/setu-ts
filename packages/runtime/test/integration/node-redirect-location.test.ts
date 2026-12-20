import { unusedPort } from '../../../../test/node-helpers.ts';
/**
 * Redirect targets through the real Node adapter.
 *
 * Node's `writeHead` throws on a header value with a control or non-Latin-1
 * character, and a throw there is outside every request handler. A redirect to
 * a value taken from the request must therefore reach the socket already
 * percent-encoded, whether or not a stream was replaced first.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

describe('Node adapter redirect location', () => {
  it('sends an encoded location for a request-supplied target', async () => {
    const port = await unusedPort();
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.router.get('/go', (ctx) => ctx.response.redirect(String(ctx.query['next'] ?? '/')));
    app.router.get('/go-after-stream', (ctx) => {
      ctx.response.stream(new ReadableStream<Uint8Array>());
      return ctx.response.redirect(String(ctx.query['next'] ?? '/'), 307);
    });
    await app.start({ port });

    try {
      const cases = [
        ['/go?next=/home', 302, '/home'],
        ['/go?next=/%E4%B8%AD', 302, '/%E4%B8%AD'],
        ['/go?next=/a%0D%0Ax-injected:%201', 302, '/a%0D%0Ax-injected:%201'],
        ['/go-after-stream?next=/%C3%A9', 307, '/%C3%A9'],
      ] as const;
      for (const [path, status, location] of cases) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' });
        await response.body?.cancel();
        expect([path, response.status, response.headers.get('location')]).toEqual([
          path,
          status,
          location,
        ]);
        expect(response.headers.has('x-injected')).toBe(false);
      }
    } finally {
      await app.stop();
    }
  });
});
