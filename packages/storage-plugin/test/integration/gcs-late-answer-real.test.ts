/**
 * A GCS answer that arrives after `requestTimeoutMs`, and a body cut off half
 * way, driven through the real `@google-cloud/storage` against a local server.
 *
 * The SDK pipes a late answer into the stream it handed out. When that stream
 * had been destroyed at the bound, the pipe threw outside every promise and
 * ended the process, so each case also watches for uncaught errors and unhandled rejections.
 *
 * @module
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import { GcsProvider } from '../../src/providers/gcs-provider.ts';
import type { IGcsClient } from '../../src/interfaces/index.ts';

const BOUND_MS = 150;
const LATE_MS = 400;

const uncaught: unknown[] = [];
const collect = (error: unknown): void => {
  uncaught.push(error);
};
let server: Server | undefined;
let requestsClosed = 0;
// The SDK reads STORAGE_EMULATOR_HOST from the process itself: a developer's
// setting would send these requests elsewhere, so each test runs without it.
let emulatorHost: string | undefined;

beforeEach(() => {
  emulatorHost = process.env['STORAGE_EMULATOR_HOST'];
  delete process.env['STORAGE_EMULATOR_HOST'];
  uncaught.length = 0;
  requestsClosed = 0;
  process.on('uncaughtException', collect);
  process.on('unhandledRejection', collect);
});
afterEach(async () => {
  const closing = server;
  server = undefined;
  if (closing !== undefined) {
    closing.closeAllConnections();
    await new Promise<void>((resolve) => closing.close(() => resolve()));
  }
  process.off('uncaughtException', collect);
  process.off('unhandledRejection', collect);
  if (emulatorHost === undefined) delete process.env['STORAGE_EMULATOR_HOST'];
  else process.env['STORAGE_EMULATOR_HOST'] = emulatorHost;
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Serves every download with `answer`, and connects a provider to it. */
async function connected(
  answer: (req: IncomingMessage, res: ServerResponse) => void,
  requestTimeoutMs = BOUND_MS,
): Promise<GcsProvider> {
  const listening = createServer((req, res) => {
    res.on('close', () => requestsClosed++);
    answer(req, res);
  });
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  const provider = new GcsProvider(
    {
      bucket: 'b',
      projectId: 'p',
      endpoint: `http://127.0.0.1:${(listening.address() as { port: number }).port}`,
      endpointAuth: false,
      requestTimeoutMs,
    },
    undefined,
    undefined,
    {},
  );
  await provider.connect();
  return provider;
}

/** Reads a stream to its end, and reports the error that ended it. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<unknown> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) return undefined;
    }
  } catch (error) {
    return error;
  }
}

const lateAnswers: Record<string, (res: ServerResponse) => void> = {
  'a 200': (res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.alloc(64 * 1024));
  },
  'a 503': (res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end('{}');
  },
  'a body that is not the gzip it claims': (res) => {
    res.writeHead(200, { 'content-encoding': 'gzip' });
    res.end('not gzip');
  },
};

describe('a GCS answer after the bound', () => {
  for (const [name, answer] of Object.entries(lateAnswers)) {
    for (const call of ['get', 'getStream'] as const) {
      it(`${call}: ${name} ends nothing`, async () => {
        const provider = await connected((_req, res) => {
          setTimeout(() => answer(res), LATE_MS);
        });

        await expect(provider[call]('k')).rejects.toBeInstanceOf(BackendUnavailableError);
        await sleep(LATE_MS + 100);

        expect(uncaught).toEqual([]);
        expect(requestsClosed).toBe(1);
      });
    }
  }

  it('ends a request that is never answered about a second after the bound', async () => {
    const provider = await connected(() => {});

    await expect(provider.get('k')).rejects.toBeInstanceOf(BackendUnavailableError);
    expect(requestsClosed).toBe(0);
    await vi.waitFor(() => expect(requestsClosed).toBe(1), { timeout: 3000 });

    expect(uncaught).toEqual([]);
  });

  it('destroys a source nothing is piped into at once', async () => {
    const source = new Readable({ read: () => {} });
    const provider = new GcsProvider({
      bucket: 'b',
      requestTimeoutMs: BOUND_MS,
      client: {
        bucket: () => ({ file: () => ({ createReadStream: () => source }) }),
      } as unknown as IGcsClient,
    });
    await provider.connect();

    await expect(provider.getStream('k')).rejects.toBeInstanceOf(BackendUnavailableError);

    expect(source.destroyed).toBe(true);
  });

  it('destroys a duplex source when its answer is attached, not before', async () => {
    const source = new PassThrough();
    const provider = new GcsProvider({
      bucket: 'b',
      requestTimeoutMs: BOUND_MS,
      client: {
        bucket: () => ({ file: () => ({ createReadStream: () => source }) }),
      } as unknown as IGcsClient,
    });
    await provider.connect();

    await expect(provider.getStream('k')).rejects.toBeInstanceOf(BackendUnavailableError);
    expect(source.destroyed).toBe(false);
    Readable.from([new Uint8Array([1])]).pipe(source);

    expect(source.destroyed).toBe(true);
  });
});

describe('a GCS body cut off half way', () => {
  const cut = (headers: Record<string, string>) => (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, headers);
    res.write(Buffer.alloc(5000));
    setTimeout(() => res.socket?.destroy(), 50);
  };

  for (const [name, headers] of [
    ['with a Content-Length', { 'content-length': '100000' }],
    ['without a Content-Length', {}],
  ] as const) {
    it(`get and getStream answer 503 ${name}`, async () => {
      const provider = await connected(cut(headers), 500);

      await expect(provider.get('k')).rejects.toBeInstanceOf(BackendUnavailableError);
      const stream = await provider.getStream('k');
      const started = performance.now();
      const ended = await drain(stream!);

      expect(ended).toBeInstanceOf(BackendUnavailableError);
      expect(performance.now() - started).toBeLessThan(2500);
      expect(uncaught).toEqual([]);
    });
  }

  it('does not count the time the consumer takes, with a chunk still on its way', async () => {
    const provider = await connected((_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(10, 1));
      setTimeout(() => res.end(Buffer.alloc(10, 2)), 450);
    }, 200);
    const reader = (await provider.getStream('k'))!.getReader();
    // The SDK yields a `Buffer`, which `toEqual` tells apart from a `Uint8Array`.
    const chunk = async (): Promise<number[]> => [...((await reader.read()).value ?? [])];
    expect(await chunk()).toEqual(Array(10).fill(1));

    await sleep(600);

    expect(await chunk()).toEqual(Array(10).fill(2));
    expect((await reader.read()).done).toBe(true);
  });

  it('does not count the time the consumer takes', async () => {
    const provider = await connected((_req, res) => {
      res.writeHead(200);
      res.end(Buffer.alloc(3 * 1024 * 1024));
    }, 200);
    const stream = await provider.getStream('k');
    const reader = stream!.getReader();
    let size = 0;

    for (let reads = 0; ; reads++) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (reads < 2) await sleep(300);
    }

    expect(size).toBe(3 * 1024 * 1024);
  });
});
