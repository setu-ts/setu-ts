/**
 * Child server for the drain: `POST /stop` starts the shutdown and holds it
 * open for some seconds, and `POST /late` answers during it with a stream that
 * reads the request body only once it is pulled. The body limit is below every
 * body the tests send to `/x`. Argument: the port.
 *
 * @module
 */
import process from 'node:process';

import { createApplication } from '@setu-ts/kernel';

import { RuntimePlugin } from '../../src/index.ts';

/** How long `/stop` keeps the drain open. */
const HOLD_MS = 4_000;

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

let begin!: () => void;
const stopping = new Promise<void>((resolve) => (begin = resolve));

const app = createApplication({ plugins: [RuntimePlugin({ maxBodyBytes: 5 })] });
app.router.get('/x', (ctx) => ctx.response.text('ok'));
app.router.post('/stop', async (ctx) => {
  begin();
  void app.stop().then(() => process.exit(0));
  await wait(HOLD_MS);
  return ctx.response.text('stopped');
});
app.router.post('/late', async (ctx) => {
  await stopping;
  await wait(200);
  const { body } = ctx.request.raw!;
  return ctx.response.stream(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          for await (const chunk of body!) controller.enqueue(chunk);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
  );
});
await app.start({
  port: Number(process.argv[2]),
  hostname: '127.0.0.1',
  drainTimeoutMs: 20_000,
});
process.stdout.write('{"msg":"ready"}\n');
