/** What `inject()` shares with a served request beyond the body shapes. */
import { afterEach, describe, expect, it } from 'vitest';
import type { IKernelApplication } from '../../src/index.ts';
import { CAPABILITIES } from '@setu-ts/common';
import type { IHttpAdapter, IPlugin } from '@setu-ts/common';
import { createApplication } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

let app: IKernelApplication;
afterEach(() => app.stop());

function started(maxBodyBytes?: number): Promise<IKernelApplication> {
  const runtime: IPlugin = {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME, CAPABILITIES.HTTP_ADAPTER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.RUNTIME, createFakeRuntime().runtime);
      const adapter: IHttpAdapter = {
        ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
        setHandler: () => {},
        fetch: () => new Response(),
        listen: () => Promise.resolve({} as never),
        close: () => Promise.resolve(),
      };
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, adapter);
    },
  };
  app = createApplication({ plugins: [runtime] });
  return Promise.resolve(app);
}

const POST = { method: 'POST', url: '/read' };

describe('inject() under the body limit of the HTTP adapter', () => {
  async function reading(limit?: number): Promise<string[]> {
    const names: string[] = [];
    const running = await started(limit);
    const read = async (name: string, body: () => unknown): Promise<void> => {
      try {
        await body();
        names.push(`${name} ok`);
      } catch (error) {
        names.push(`${name} ${(error as Error).name}`);
      }
    };
    running.router.post('/read', async (ctx) => {
      await read('bytes', () => ctx.request.bytes());
      await read('text', () => ctx.request.text());
      await read('json', () => ctx.request.json());
      await read('stream', () => new Response(ctx.request.bodyStream?.()).text());
      await read('own', () => new Response(ctx.request.bodyStream?.({ maxBytes: 4 })).text());
      return ctx.response.text('done');
    });
    running.router.post('/unread', (ctx) => ctx.response.text('done'));
    await running.start();
    expect((await running.inject({ ...POST, url: '/unread', body: '1234567' })).statusCode).toBe(
      200,
    );
    await running.inject({ ...POST, body: '123456' });
    await running.inject({ ...POST, body: '1234567' });
    return names;
  }

  it('refuses a longer body in every reader, and lets maxBytes replace the limit', async () => {
    const own = 'own RequestBodyTooLargeError';
    const refused = ['bytes', 'text', 'json', 'stream'].map(
      (name) => `${name} RequestBodyTooLargeError`,
    );
    expect(await reading(6)).toEqual([
      'bytes ok',
      'text ok',
      'json ok',
      'stream ok',
      own,
      ...refused,
      own,
    ]);
  });

  it('reads any length when the adapter has no limit', async () => {
    const all = ['bytes ok', 'text ok', 'json ok', 'stream ok', 'own RequestBodyTooLargeError'];
    expect(await reading()).toEqual([...all, ...all]);
  });
});

describe('inject() answers as a server sends them', () => {
  it('gives the bytes of a file, and a copy of them', async () => {
    const running = await started();
    const file = new Uint8Array([0xff, 0xfe, 0x00, 0x01]);
    running.router.get('/file', (ctx) => ctx.response.send(file));
    running.router.get('/text', (ctx) => ctx.response.text('é'));
    await running.start();
    const answer = await running.inject({ method: 'GET', url: '/file' });
    expect([...answer.bytes]).toEqual([0xff, 0xfe, 0x00, 0x01]);
    answer.bytes[0] = 0;
    expect(file[0]).toBe(0xff);
    const text = await running.inject({ method: 'GET', url: '/text' });
    expect([text.body, [...text.bytes]]).toEqual(['é', [0xc3, 0xa9]]);
  });

  it.each([204, 205, 304])('drops the body of a %i', async (status) => {
    const running = await started();
    let cancelled = false;
    running.router.get('/json', (ctx) => ctx.response.status(status).json({ id: 1 }));
    running.router.get('/stream', (ctx) =>
      ctx.response.status(status).stream(
        new ReadableStream({
          cancel: () => {
            cancelled = true;
          },
        }),
      ),
    );
    await running.start();
    for (const url of ['/json', '/stream']) {
      const answer = await running.inject({ method: 'GET', url });
      expect([answer.statusCode, answer.body, answer.bytes.length]).toEqual([status, null, 0]);
      expect(() => answer.json()).toThrow('No JSON body available');
    }
    expect(cancelled).toBe(true);
  });
});

describe('inject() requests carry what a client sends', () => {
  it('adds host and content-length, and keeps the ones the test gives', async () => {
    const running = await started();
    running.router.post('/read', (ctx) =>
      ctx.response.json(
        ['host', 'content-length', 'content-type'].map((name) => ctx.request.headers.get(name)),
      ),
    );
    await running.start();
    const headers = async (request: object) =>
      (await running.inject({ ...POST, ...request })).json();
    const text = 'text/plain;charset=UTF-8';
    expect(await headers({ body: 'é' })).toEqual(['localhost', '2', text]);
    expect(await headers({ url: 'http://shop.test:8080/read' })).toEqual([
      'shop.test:8080',
      null,
      null,
    ]);
    expect(
      await headers({ body: { a: 1 }, headers: { host: 'other.test', 'content-length': '9' } }),
    ).toEqual(['other.test', '9', 'application/json']);
    expect(await headers({ body: 'x', headers: { 'transfer-encoding': 'chunked' } })).toEqual([
      'localhost',
      null,
      text,
    ]);
  });

  it.each([
    [{ url: '/read' }, "inject() needs a 'method', for example 'GET'; received undefined."],
    [{ method: 'GET' }, "inject() needs a 'url', for example '/users'; received undefined."],
    [undefined, "inject() needs a 'method'"],
  ])('says what %j lacks', async (request, message) => {
    const running = await started();
    await running.start();
    await expect(running.inject(request as never)).rejects.toThrow(message);
  });
});
