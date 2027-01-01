/** The request line of a streamed answer is written when its body has ended. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '../../src/index.ts';

afterEach(() => vi.restoreAllMocks());

async function start() {
  const lines: Record<string, unknown>[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  });
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      LoggerPlugin({ transport: 'console', requestLogging: true, slowRequestThreshold: 30 }),
    ],
  });
  app.router.get('/feed', (ctx) => {
    let part = 0;
    return ctx.response.stream(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (ctx.query.fail === '1' && part === 1) throw new Error('source broke');
          if (part++ === 3) controller.close();
          else controller.enqueue(new Uint8Array([97]));
        },
      }),
    );
  });
  await app.start();
  const completed = () => lines.filter((line) => line.msg === 'request completed');
  const get = (path: string) => app.fetch(new Request(`http://localhost${path}`));
  return { app, lines, completed, get };
}

describe('the line of a streamed answer', () => {
  it('has the time of the whole body, and does not call the stream slow', async () => {
    const { app, lines, completed, get } = await start();
    try {
      const answer = await get('/feed');
      expect(completed()).toEqual([]);
      await answer.text();
      expect(completed()).toMatchObject([{ path: '/feed', status: 200 }]);
      expect(completed()[0]!.duration).toBeGreaterThan(60);
      expect(completed()[0]).not.toHaveProperty('aborted');
      expect(lines.some((line) => String(line.msg).includes('slow'))).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('says that the body broke, or that the client left', async () => {
    const { app, completed, get } = await start();
    try {
      await expect((await get('/feed?fail=1')).text()).rejects.toThrow();
      expect(completed().at(-1)).toMatchObject({ status: 200, failed: true });
      await (await get('/feed')).body?.cancel();
      expect(completed().at(-1)).toMatchObject({ status: 200, aborted: true });
      expect(completed()).toHaveLength(2);
    } finally {
      await app.stop();
    }
  });

  it('does not mark a HEAD request aborted when the server drops the body itself', async () => {
    const { app, completed, get } = await start();
    try {
      const control = await get('/feed');
      expect(completed()).toEqual([]);
      await control.body?.cancel();
      // A cancelled GET is a client that left mid-body.
      expect(completed().at(-1)).toMatchObject({ status: 200, aborted: true });
      // A HEAD answer drops its body at the kernel: the stream ends
      // 'cancelled' without the client leaving, so only its signal marks it.
      await app.fetch(new Request('http://localhost/feed', { method: 'HEAD' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(completed().at(-1)).toMatchObject({ status: 200, method: 'HEAD' });
      expect(completed().at(-1)).not.toHaveProperty('aborted');
    } finally {
      await app.stop();
    }
  });
});
