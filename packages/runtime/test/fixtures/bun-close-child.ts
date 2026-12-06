/**
 * Run under Bun by `runtime-edges-bun-deno.test.ts`: starts a real
 * `BunHttpAdapter`, holds a request open whose handler never settles (so Bun's
 * graceful stop cannot finish and the adapter must force it), then
 * calls `close()` and prints one JSON line with how long `close()` took and
 * whether the held socket was ended within 250 ms after it resolved.
 *
 * @module
 */
import { connect } from 'node:net';
import type { IResponse } from '@setu-ts/common';

import { BunHttpAdapter } from '../../src/adapters/bun/bun-http-adapter.ts';

const adapter = new BunHttpAdapter();
let handlerEntered = false;
adapter.setHandler(() => {
  handlerEntered = true;
  return new Promise<IResponse>(() => {});
});
const handle = await adapter.listen(0, '127.0.0.1');
const port = (handle as unknown as { readonly server: { readonly port: number } }).server.port;

const socket = connect(port, '127.0.0.1');
let socketClosed = false;
const closed = new Promise<void>((resolve) =>
  socket.once('close', () => {
    socketClosed = true;
    resolve();
  }),
);
await new Promise<void>((resolve) => socket.once('connect', resolve));
// Read the socket: an unread socket never emits 'close'.
socket.resume();
socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
while (!handlerEntered) await new Promise((resolve) => setTimeout(resolve, 5));

const started = performance.now();
let rejected: string | undefined;
try {
  await adapter.close(handle);
} catch (error) {
  rejected = error instanceof Error ? error.message : String(error);
}
const elapsedMs = performance.now() - started;
await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 250))]);
socket.destroy();
process.stdout.write(`${JSON.stringify({ elapsedMs, socketClosed, rejected })}\n`);
