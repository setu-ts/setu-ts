/**
 * A route's `maxBodyBytes` replaces BOTH application limits for that route:
 * http-security-plugin's `requestSize.maxBodySize` (the Content-Length check)
 * and the runtime's `maxBodyBytes` (the read bound). With both at 1 MiB, a
 * 5 MiB body reaches a 10 MiB route and is refused on another route and on the
 * same path with another method.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';
import type { HandlerResult, IPluginContext, IRequestContext } from '@setu-ts/common';

import { HttpSecurityPlugin } from '../../src/plugin/http-security-plugin.ts';

const MIB = 1024 * 1024;

/** Reads the body and reports how many bytes arrived. */
async function readBytes(ctx: IRequestContext): Promise<HandlerResult> {
  const bytes = await ctx.request.bytes();
  return ctx.response.json({ n: bytes.byteLength });
}

async function boot() {
  const app = createApplication({
    plugins: [
      RuntimePlugin({ maxBodyBytes: MIB }),
      HttpSecurityPlugin({ requestSize: { maxBodySize: MIB } }),
      {
        name: 'routes',
        version: '1.0.0',
        register(ctx: IPluginContext) {
          ctx.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }), {
            priority: 0,
          });
          ctx.router.post('/upload', { maxBodyBytes: 10 * MIB, handler: readBytes });
          ctx.router.post('/other', { handler: readBytes });
          ctx.router.put('/upload', { handler: readBytes });
        },
      },
    ],
  });
  await app.start();
  return app;
}

/** A 5 MiB POST/PUT whose declared length the size middleware can read. */
function bigRequest(method: 'POST' | 'PUT', path: string): Request {
  return new Request(`http://localhost${path}`, {
    method,
    body: new Uint8Array(5 * MIB),
    headers: { 'content-type': 'application/octet-stream' },
  });
}

describe('a route limit replaces both application limits', () => {
  it('a 5 MiB body reaches the 10 MiB route', async () => {
    const app = await boot();
    try {
      const response = await app.fetch(bigRequest('POST', '/upload'));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ n: 5 * MIB });
    } finally {
      await app.stop();
    }
  });

  it('the same 5 MiB body is refused on another route', async () => {
    const app = await boot();
    try {
      const response = await app.fetch(bigRequest('POST', '/other'));
      expect(response.status).toBe(413);
    } finally {
      await app.stop();
    }
  });

  it('the same 5 MiB body is refused on the same path with another method', async () => {
    const app = await boot();
    try {
      const response = await app.fetch(bigRequest('PUT', '/upload'));
      expect(response.status).toBe(413);
    } finally {
      await app.stop();
    }
  });
});
