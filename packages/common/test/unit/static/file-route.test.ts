/**
 * `createStaticFileRoute` — path decoding, missing files, and the one place both
 * static-file packages answer a filesystem failure.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';

import type {
  HandlerResult,
  IFileSystem,
  IRequestContext,
  StaticFileRouteOptions,
} from '../../../src/index.ts';
import { createStaticFileRoute } from '../../../src/index.ts';
import { refusedValues } from '../../fixtures/odd-values.ts';

const PATH = '/srv/app.txt';
const BYTES = new TextEncoder().encode('0123456789');

type Fault = Error & { code?: string };
const fault = (code?: string): Fault =>
  Object.assign(new Error(`${PATH} detail`), code === undefined ? {} : { code });

class FakeResponse {
  code = 200;
  headers = new Headers();
  body: unknown;
  status(code: number): this {
    this.code = code;
    return this;
  }
  header(name: string, value: string): this {
    this.headers.set(name, value);
    return this;
  }
  appendHeader(name: string, value: string): this {
    this.headers.append(name, value);
    return this;
  }
  json(body: unknown): this {
    this.body = body;
    return this;
  }
  send(body: unknown): this {
    this.body = body;
    return this;
  }
  stream(body: unknown): this {
    this.body = body;
    return this;
  }
  snapshot(): { status: number } {
    return { status: this.code };
  }
}

function context(path: string, method = 'GET', appLogger?: unknown) {
  const response = new FakeResponse();
  const ctx = {
    request: { method, path, headers: new Headers() },
    response,
    state: new Map(),
    services: { has: () => appLogger !== undefined, get: () => appLogger },
  } as unknown as IRequestContext;
  return { ctx, response };
}

/** One file; `failing` names the operation that rejects, and with what. */
function fileSystem(failing: { on?: string; error?: Error; stream?: boolean } = {}): IFileSystem {
  const run = <T>(name: string, value: T): Promise<T> =>
    failing.on === name && failing.error !== undefined
      ? Promise.reject(failing.error)
      : Promise.resolve(value);
  return {
    readFile: () => run('readFile', BYTES),
    writeFile: vi.fn(() => Promise.resolve()),
    stat: (path) =>
      path === PATH || path === '/srv'
        ? run('stat', { isFile: true, isDirectory: false, size: BYTES.length })
        : Promise.reject(fault('ENOENT')),
    realPath: (path) => run('realPath', path),
    readdir: vi.fn(() => Promise.resolve([])),
    mkdir: vi.fn(() => Promise.resolve()),
    rm: vi.fn(() => Promise.resolve()),
    ...(failing.stream === true
      ? {
          readStream: () =>
            Promise.resolve(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (failing.on === 'readStream') controller.error(failing.error);
                  else {
                    controller.enqueue(BYTES);
                    controller.close();
                  }
                },
              }),
            ),
        }
      : {}),
  };
}

const answer = (status: number) => (ctx: IRequestContext) =>
  ctx.response.status(status).json({ status }) as unknown as HandlerResult;

function options(
  fs: IFileSystem,
  extra: Partial<StaticFileRouteOptions<HandlerResult>> = {},
): StaticFileRouteOptions<HandlerResult> {
  return {
    fs,
    create: (files, respond, contains) => async (ctx, path) => {
      const full = `/srv${path}`;
      const stat = await files.stat(full);
      if (!(await contains('/srv', full))) return answer(403)(ctx);
      return await respond(ctx, { path: full, stat, requestPath: path, maxBufferBytes: 5 });
    },
    missing: answer(404),
    notFound: answer(410),
    malformed: answer(400),
    ...extra,
  };
}

describe('createStaticFileRoute', () => {
  it('serves a file, from memory and from a stream', async () => {
    for (const stream of [false, true]) {
      const { ctx, response } = context('/app.txt');
      await createStaticFileRoute(options(fileSystem({ stream })))(ctx);
      expect(response.code).toBe(200);
      expect(new Uint8Array(await new Response(response.body as BodyInit).arrayBuffer())).toEqual(
        BYTES,
      );
    }
  });

  it('serves from a filesystem without realPath', async () => {
    const { realPath: _realPath, ...fs } = fileSystem();
    const { ctx, response } = context('/app.txt');
    const create: StaticFileRouteOptions<HandlerResult>['create'] =
      (files, respond) => async (request, path) =>
        await respond(request, {
          path: PATH,
          stat: await files.stat(PATH),
          requestPath: path,
          maxBufferBytes: 5,
        });
    await createStaticFileRoute(options(fs, { create }))(ctx);
    expect(response.code).toBe(200);
  });

  it('closes the stream it opened for a HEAD request', async () => {
    const { ctx, response } = context('/app.txt', 'HEAD');
    await createStaticFileRoute(options(fileSystem({ stream: true })))(ctx);
    expect(response.code).toBe(200);
    expect(response.body).toBeUndefined();
  });

  it('answers malformed, control-character and missing paths with the matching responder', async () => {
    const route = createStaticFileRoute(options(fileSystem()));
    for (const [path, status] of [
      ['/%E0%A4%A', 400],
      ['/a%00b', 410],
      ['/absent.txt', 404],
    ] as const) {
      const { ctx, response } = context(path);
      await route(ctx);
      expect(response.code).toBe(status);
    }
  });

  // Whether each fault means "no such file" or "the filesystem failed".
  const faults = [
    { on: 'stat', code: 'EACCES', status: 500, log: ' (EACCES)' },
    { on: 'stat', code: 'ENAMETOOLONG', status: 404 },
    { on: 'realPath', code: 'EIO', status: 500, log: ' (EIO)' },
    { on: 'readFile', code: 'EACCES', status: 500, log: ' (EACCES)' },
    { on: 'readFile', code: 'ENOENT', status: 404 },
    { on: 'readFile', code: undefined, status: 500, log: '' },
    { on: 'readFile', code: 'not a code /srv', status: 500, log: '' },
    { on: 'readStream', code: 'EIO', status: 500, log: ' (EIO)', stream: true },
  ];
  for (const { on, code, status, log, stream = false } of faults) {
    it(`answers ${status} when ${on} rejects with ${String(code)}`, async () => {
      const logger = { warn: vi.fn(), info: vi.fn() };
      const fs = fileSystem({ on, error: fault(code), stream });
      const { ctx, response } = context('/app.txt');
      await createStaticFileRoute(options(fs, { logger }))(ctx);
      expect(response.code).toBe(status);
      expect([...response.headers.keys()]).toEqual([]);
      expect(JSON.stringify(response.body)).not.toContain('/srv');
      expect(logger.warn.mock.calls).toEqual(
        log === undefined ? [] : [[`Static file serving failed${log}.`]],
      );
      if (status === 500) expect(response.body).toEqual({ error: 'Internal Server Error' });
    });
  }

  it("logs a failure once and the recovery once, through the application's logger", async () => {
    const logger = { warn: vi.fn(), info: vi.fn() };
    const failing: { on?: string; error?: Error } = { on: 'readFile', error: fault('EACCES') };
    const route = createStaticFileRoute(options(fileSystem(failing)));
    const get = async (path = '/app.txt') => {
      const { ctx, response } = context(path, 'GET', logger);
      await route(ctx);
      return response.code;
    };
    expect([await get(), await get()]).toEqual([500, 500]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    delete failing.on;
    // A missing file says nothing about whether the filesystem works again.
    expect(await get('/absent.txt')).toBe(404);
    expect(logger.info).not.toHaveBeenCalled();
    expect([await get(), await get()]).toEqual([200, 200]);
    expect(logger.info.mock.calls).toEqual([['Static file serving recovered.']]);
  });

  it('still answers when there is no logger, or the logger throws', async () => {
    const throwing = () => {
      throw new Error('logger');
    };
    for (const logger of [undefined, { warn: throwing, info: throwing }]) {
      const { ctx, response } = context('/app.txt');
      const fs = fileSystem({ on: 'readFile', error: fault('EACCES') });
      await createStaticFileRoute(options(fs, { logger }))(ctx);
      expect(response.code).toBe(500);
    }
  });

  it('passes on an error that did not come from the filesystem', async () => {
    for (const code of [undefined, 'ENOENT']) {
      const failure = fault(code);
      const route = createStaticFileRoute(
        options(fileSystem(), { create: () => () => Promise.reject(failure) }),
      );
      await expect(route(context('/app.txt').ctx)).rejects.toBe(failure);
    }
  });

  it('stops a stream that fails or is cancelled after its first chunk', async () => {
    let cancelled: unknown;
    let pulls = 0;
    const fs: IFileSystem = {
      ...fileSystem(),
      readStream: () =>
        Promise.resolve(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (pulls++ === 0) controller.enqueue(BYTES);
                else controller.error(fault('EIO'));
              },
              cancel(reason) {
                cancelled = reason;
              },
            },
            { highWaterMark: 0 },
          ),
        ),
    };
    const open = async (): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
      const { ctx, response } = context('/app.txt');
      await createStaticFileRoute(options(fs))(ctx);
      return (response.body as ReadableStream<Uint8Array>).getReader();
    };
    const failing = await open();
    expect((await failing.read()).value).toEqual(BYTES);
    await expect(failing.read()).rejects.toMatchObject({ code: 'EIO' });
    pulls = 0;
    const reader = await open();
    await reader.cancel('gone');
    expect(cancelled).toBe('gone');
  });

  it('forwards the operations it does not guard', () => {
    const fs = fileSystem();
    createStaticFileRoute(
      options(fs, {
        create: (files) => {
          void files.writeFile('/a', BYTES);
          void files.readdir('/b');
          void files.mkdir('/c', { recursive: true });
          void files.rm('/d', { recursive: true });
          return () => Promise.reject(new Error('unused'));
        },
      }),
    );
    expect(fs.writeFile).toHaveBeenCalledWith('/a', BYTES);
    expect(fs.readdir).toHaveBeenCalledWith('/b');
    expect(fs.mkdir).toHaveBeenCalledWith('/c', { recursive: true });
    expect(fs.rm).toHaveBeenCalledWith('/d', { recursive: true });
  });

  for (const name of ['create', 'missing', 'malformed', 'notFound'] as const) {
    for (const { label, make } of refusedValues('func')) {
      it(`refuses ${label} as ${name}`, () => {
        expect(() =>
          createStaticFileRoute(options(fileSystem(), { [name]: make() as never })),
        ).toThrow(`common: '${name}' must be a function`);
      });
    }
  }

  for (const { label, make } of refusedValues('object')) {
    it(`refuses ${label} as its options`, () => {
      expect(() => createStaticFileRoute(make() as never)).toThrow(
        "common: 'options' must be an options object",
      );
    });
  }
});
