/**
 * A route's `maxBodyBytes` over a real socket: the route limit replaces the
 * server's `RuntimePlugin({ maxBodyBytes })` up or down, for bodies with and
 * without a declared `Content-Length`, across every body reader.
 *
 * @module
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';
import type { HandlerResult, IPluginContext, IRequestContext } from '@setu-ts/common';
import { unusedPort } from '../../../../test/node-helpers.ts';

/** The server-wide bound; the routes sit above and below it. */
const SERVER = 100;
const LIMITS = { higher: 1_000, lower: 10 } as const;
type RouteName = keyof typeof LIMITS;
type Framing = 'declared' | 'chunked';
type Reader = 'bytes' | 'text' | 'json' | 'formData' | 'bodyStream';

/** Reads the body with the reader named by `?read=` and reports its size. */
async function readBy(ctx: IRequestContext): Promise<HandlerResult> {
  switch (ctx.query['read']) {
    case 'bytes':
      return ctx.response.json({ n: (await ctx.request.bytes()).byteLength });
    case 'text':
      return ctx.response.json({ n: (await ctx.request.text()).length });
    case 'json':
      return ctx.response.json({ got: await ctx.request.json() });
    case 'formData': {
      const form = await ctx.request.formData!();
      return ctx.response.json({ a: form.get('a') });
    }
    default: {
      const stream = ctx.request.bodyStream!();
      let n = 0;
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
      }
      return ctx.response.json({ n });
    }
  }
}

/** A body of exactly `n` bytes that the given reader can parse. */
function bodyFor(reader: Reader, n: number): string {
  if (reader === 'json') return `"${'x'.repeat(n - 2)}"`;
  if (reader === 'formData') return `a=${'x'.repeat(n - 2)}`;
  return 'x'.repeat(n);
}

/** A chunked stream of `content` in small pieces, declaring no length. */
function chunked(content: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(content);
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes.length) {
        controller.close();
        return;
      }
      const size = Math.min(7, bytes.length - sent);
      controller.enqueue(bytes.subarray(sent, sent + size));
      sent += size;
    },
  });
}

describe('route maxBodyBytes over a real server', () => {
  let app: ReturnType<typeof createApplication>;
  let port: number;

  beforeAll(async () => {
    app = createApplication({
      plugins: [
        RuntimePlugin({ maxBodyBytes: SERVER }),
        {
          name: 'upload-routes',
          version: '1.0.0',
          register(ctx: IPluginContext) {
            ctx.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), {
              priority: 0,
            });
            ctx.router.post('/higher', { maxBodyBytes: LIMITS.higher, handler: readBy });
            ctx.router.post('/lower', { maxBodyBytes: LIMITS.lower, handler: readBy });
          },
        },
      ],
    });
    port = await unusedPort();
    await app.start({ port, hostname: '127.0.0.1' });
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
  });

  async function upload(
    route: RouteName,
    framing: Framing,
    reader: Reader,
    n: number,
  ): Promise<number> {
    const content = bodyFor(reader, n);
    const headers: Record<string, string> =
      reader === 'formData'
        ? { 'content-type': 'application/x-www-form-urlencoded' }
        : reader === 'json'
          ? { 'content-type': 'application/json' }
          : {};
    const body = framing === 'chunked' ? chunked(content) : content;
    const response = await fetch(`http://127.0.0.1:${port}/${route}?read=${reader}`, {
      method: 'POST',
      headers,
      body,
      ...(framing === 'chunked' ? ({ duplex: 'half' } as Record<string, unknown>) : {}),
    } as RequestInit);
    // Drain so the connection is released before the next request.
    await response.arrayBuffer();
    return response.status;
  }

  const table: [RouteName, Framing, Reader][] = [];
  for (const route of ['higher', 'lower'] as const) {
    for (const framing of ['declared', 'chunked'] as const) {
      for (const reader of ['bytes', 'text', 'json', 'formData', 'bodyStream'] as const) {
        table.push([route, framing, reader]);
      }
    }
  }

  it.each(table)(
    '%s route, %s body, %s(): at the limit serves, one over is 413',
    async (route, framing, reader) => {
      const limit = LIMITS[route];
      expect(await upload(route, framing, reader, limit)).toBe(200);
      expect(await upload(route, framing, reader, limit + 1)).toBe(413);
    },
  );

  it('the higher route accepts a body the server bound would refuse', async () => {
    // 500 bytes is over the server's 100 but under the route's 1000.
    expect(await upload('higher', 'declared', 'bytes', 500)).toBe(200);
  });

  it('the lower route refuses a body the server bound would allow', async () => {
    // 50 bytes is under the server's 100 but over the route's 10.
    expect(await upload('lower', 'declared', 'bytes', 50)).toBe(413);
  });
});
