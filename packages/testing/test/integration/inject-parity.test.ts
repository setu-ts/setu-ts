/** One application, asked through inject() and through its real fetch entry. */
import { expect, it } from 'vitest';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createTestApp } from '../../src/index.ts';

it('answers a body under and over maxBodyBytes as the served request does', async () => {
  const app = await createTestApp({ plugins: [RuntimePlugin({ maxBodyBytes: 8 })] });
  app.router.post('/echo', async (ctx) => {
    try {
      return ctx.response.send(await ctx.request.bytes());
    } catch (error) {
      return ctx.response.status(413).text((error as Error).name);
    }
  });
  try {
    for (const [length, status] of [
      [8, 200],
      [9, 413],
    ] as const) {
      const body = new Uint8Array(length).fill(0xff);
      const injected = await app.inject({ method: 'POST', url: '/echo', body });
      const served = await app.fetch(
        new Request('http://localhost/echo', { method: 'POST', body }),
      );
      expect([injected.statusCode, served.status]).toEqual([status, status]);
      expect(injected.bytes).toEqual(new Uint8Array(await served.arrayBuffer()));
    }
  } finally {
    await app.stop();
  }
});
