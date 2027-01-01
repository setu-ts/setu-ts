/**
 * Child server for `bodyStream()`: `POST /upload?max=<bytes>` streams the body
 * under that bound, else the server's 1,000 bytes, and answers the byte count.
 * Every failed read is printed. Argument: the port.
 *
 * @module
 */
import process from 'node:process';

import { httpStatusHintOf } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';

import { RuntimePlugin } from '../../src/index.ts';

const app = createApplication({ plugins: [RuntimePlugin({ maxBodyBytes: 1_000 })] });
app.router.post('/upload', async (ctx) => {
  const max = ctx.query['max'];
  const stream = ctx.request.bodyStream!(max === undefined ? {} : { maxBytes: Number(max) });
  let total = 0;
  try {
    const reader = stream.getReader();
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      total += next.value.byteLength;
    }
  } catch (error) {
    const failed = { failed: (error as Error).name, status: httpStatusHintOf(error)?.status };
    process.stdout.write(`${JSON.stringify(failed)}\n`);
    throw error;
  }
  return ctx.response.json({ total });
});
app.router.post('/bytes', async (ctx) =>
  ctx.response.json({ total: (await ctx.request.bytes()).byteLength }),
);
app.router.post('/decline', (ctx) => ctx.response.status(413).send());
await app.start({ port: Number(process.argv[2]), hostname: '127.0.0.1' });
process.stdout.write('{"msg":"ready"}\n');
