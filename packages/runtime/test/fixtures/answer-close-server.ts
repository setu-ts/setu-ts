/**
 * Child server for closing while an answer is still being sent: `/big` is one
 * large buffered answer, `/events` a stream that ends in `onClose`, and `/stop`
 * stops the application and prints how long that took. Arguments: the port,
 * `drainTimeoutMs`, and `http2` to serve HTTP/2 on the same port.
 *
 * @module
 */
import process from 'node:process';

import { createApplication } from '@setu-ts/kernel';

import { RuntimePlugin } from '../../src/index.ts';

/** Larger than the socket buffers of both ends together. */
const BIG_BYTES = 48 * 1024 * 1024;

const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();

const app = createApplication({
  plugins: [
    RuntimePlugin(process.argv[4] === 'http2' ? { http2: true } : {}),
    {
      name: 'events',
      version: '1.0.0',
      register(ctx) {
        ctx.lifecycle.onClose(() => {
          for (const stream of streams) stream.close();
        });
      },
    },
  ],
});
app.router.get('/big', (ctx) => ctx.response.text('x'.repeat(BIG_BYTES)));
app.router.get('/events', (ctx) =>
  ctx.response.stream(
    new ReadableStream<Uint8Array>({
      start(controller) {
        streams.add(controller);
        controller.enqueue(new TextEncoder().encode('data: 1\n\n'));
      },
    }),
  ),
);
app.router.get('/stop', (ctx) => {
  setTimeout(() => {
    const from = performance.now();
    void app.stop().then(() => {
      process.stdout.write(`${JSON.stringify({ msg: 'stopped', ms: performance.now() - from })}\n`);
      setTimeout(() => process.exit(0), 50);
    });
  }, 50);
  return ctx.response.text('stopping');
});
await app.start({
  port: Number(process.argv[2]),
  hostname: '127.0.0.1',
  drainTimeoutMs: Number(process.argv[3]),
});
process.stdout.write('{"msg":"ready"}\n');
