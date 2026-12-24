/**
 * A request `@hono/node-server` refuses before routing, over a real socket on
 * both cleartext listeners: `fetch` normalizes these paths, so the request line
 * is written by hand.
 *
 * @module
 */
import { connect } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES, type ILogger, type IPlugin } from '@setu-ts/common';
import { unusedPort } from '../../../../test/node-helpers.ts';

function send(port: number, method: string, path: string, host = 'localhost'): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = connect(port, '127.0.0.1');
    socket.on('data', (chunk) => {
      received += chunk.toString();
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
    socket.write(`${method} ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  });
}

function recordingLogger(warnings: unknown[][]): IPlugin {
  const ignore = (): void => {};
  const logger = {
    debug: ignore,
    info: ignore,
    error: ignore,
    warn: (...args: unknown[]) => warnings.push(args),
  } as unknown as ILogger;
  return {
    name: 'recording-logger',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

describe('a request refused before routing on Node', () => {
  for (const [listener, http2] of [
    ['the HTTP/1.1 listener', undefined],
    ['the cleartext HTTP/2 listener', true],
  ] as const) {
    it(`answers a problem 400 and logs it on ${listener}`, async () => {
      const port = await unusedPort();
      const warnings: unknown[][] = [];
      let handled = 0;
      const app = createApplication({
        plugins: [RuntimePlugin(http2 === undefined ? {} : { http2 }), recordingLogger(warnings)],
      });
      app.router.get('/a', (ctx) => {
        handled++;
        return ctx.response.json({ ok: true });
      });
      await app.start({ port });
      try {
        for (const [path, host, reason] of [
          ['/x/%2e%2e/a', undefined, 'Encoded dot segment in request path'],
          ['/x\\a', undefined, 'Backslash in request path'],
          ['/a', 'private-canary/x', 'Invalid host header'],
        ] as const) {
          warnings.length = 0;
          const answer = await send(port, 'GET', path, host);

          expect(answer).toMatch(/^HTTP\/1\.1 400 /);
          expect(answer.toLowerCase()).toContain('content-type: application/problem+json');
          expect(answer.toLowerCase()).toContain('x-content-type-options: nosniff');
          expect(answer).toContain('"status":400');
          expect(answer).not.toContain('private-canary');
          expect(warnings).toEqual([
            ['Request refused before routing', { statusCode: 400, reason }],
          ]);
        }
        expect(handled).toBe(0);

        // Neither form is refused in a query string, and routing still works.
        expect(await send(port, 'GET', '/a?q=%2e%2e\\')).toMatch(/^HTTP\/1\.1 200 /);
        expect(handled).toBe(1);
        expect(await send(port, 'HEAD', '/x/%2e%2e/a')).toMatch(/\r\n\r\n$/);
      } finally {
        await app.stop();
      }
    });
  }
});
