/**
 * The reason of a client that left is the platform's `AbortError` on the
 * served request: the handler reads `ctx.signal.reason` and
 * `ctx.signal.throwIfAborted()` throws it, as on the other runtimes, instead
 * of the plain text the host aborts with.
 *
 * @module
 */
import { connect } from 'node:net';
import { once } from 'node:events';

import { afterEach, describe, expect, it } from 'vitest';
import type { IRequestContext, RouteHandler } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';

import { RuntimePlugin } from '../../src/index.ts';
import { unusedPort } from '../../../../test/node-helpers.ts';

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let socket: ReturnType<typeof connect> | undefined;

afterEach(() => {
  socket?.destroy();
  socket = undefined;
});

describe('the reason of a client that left, on a real port', () => {
  it('is the platform AbortError, and throwIfAborted throws it', async () => {
    let reasonName: string | undefined;
    let thrownName: string | undefined;
    let listening!: () => void;
    const served = new Promise<void>((resolve) => {
      listening = resolve;
    });
    const app = createApplication({ plugins: [RuntimePlugin()] });
    app.router.get('/left', ((ctx: IRequestContext): Promise<void> => {
      const signal = ctx.signal;
      if (signal === undefined) throw new Error('the served request carries no signal');
      return new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          const reason: unknown = signal.reason;
          reasonName = (reason as { name?: string } | undefined)?.name;
          try {
            signal.throwIfAborted();
          } catch (error) {
            thrownName = (error as { name?: string }).name;
          }
          void ctx.response.text('gone');
          resolve();
        });
        listening();
      });
    }) as unknown as RouteHandler);
    const port = await unusedPort();
    await app.start({ port, hostname: '127.0.0.1' });
    try {
      socket = connect(port, '127.0.0.1');
      await once(socket, 'connect');
      socket.write('GET /left HTTP/1.1\r\nHost: a.test\r\n\r\n');
      await served;
      socket.destroy();
      for (let waited = 0; reasonName === undefined && waited < 2_000; waited += 20) {
        await wait(20);
      }
      expect(reasonName).toBe('AbortError');
      expect(thrownName).toBe('AbortError');
    } finally {
      await app.stop();
    }
  }, 20_000);
});
