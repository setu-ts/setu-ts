/**
 * An answer the drain limit cuts is reported: when the graceful bound ends
 * before every buffered answer left, the kernel logs one `warn` line instead
 * of the stop looking clean. A client that reads the whole answer, and an
 * open event stream, never see that line.
 *
 * @module
 */
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { once } from 'node:events';

import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';

import { RuntimePlugin } from '../../src/index.ts';
import { unusedPort } from '../../../../test/node-helpers.ts';

const BIG_BYTES = 8 * 1024 * 1024;
const CUT_LINE = 'Shutdown limit reached before every answer was sent';
const encoder = new TextEncoder();

/** A logger that records warn calls, so the kernel's stop lines are asserted. */
function capturingLogger(warnings: string[]): IPlugin {
  const logger: ILogger = {
    level: 'info',
    fatal: () => {},
    error: () => {},
    warn: (message) => {
      warnings.push(message);
    },
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return {
    name: 'capturing-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

interface Running {
  readonly app: ReturnType<typeof createApplication>;
  readonly warnings: string[];
  readonly port: number;
  /** Set by each handler once its request was served. */
  readonly served: Set<string>;
}

/** Starts an application on a real port with the given drain bound. */
async function start(drainTimeoutMs: number): Promise<Running> {
  const warnings: string[] = [];
  const app = createApplication({ plugins: [RuntimePlugin(), capturingLogger(warnings)] });
  const port = await unusedPort();
  const served = new Set<string>();
  app.router.get('/big', (ctx) => {
    served.add('/big');
    return ctx.response.text('x'.repeat(BIG_BYTES));
  });
  let pulse: ReturnType<typeof setInterval> | undefined;
  app.router.get('/events', (ctx) => {
    served.add('/events');
    return ctx.response.stream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('retry: 1000\n\n'));
          pulse = setInterval(() => {
            controller.enqueue(encoder.encode('data: 1\n\n'));
          }, 10);
        },
        cancel() {
          if (pulse !== undefined) clearInterval(pulse);
        },
      }),
    );
  });
  await app.start({ port, hostname: '127.0.0.1', drainTimeoutMs });
  return { app, warnings, port, served };
}

const sockets = new Set<Socket>();

/** A raw client that sends one request and never reads the answer. */
async function openWithoutReading(port: number, path: string): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  await once(socket, 'connect');
  socket.write(`GET ${path} HTTP/1.1\r\nHost: a.test\r\nConnection: keep-alive\r\n\r\n`);
  socket.pause();
  return socket;
}

/** A raw client that reads its answer to the end. */
async function openAndRead(port: number, path: string): Promise<void> {
  const socket = connect(port, '127.0.0.1');
  sockets.add(socket);
  socket.on('error', () => socket.destroy());
  await once(socket, 'connect');
  socket.write(`GET ${path} HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n\r\n`);
  const parts: Uint8Array[] = [];
  for await (const chunk of socket) parts.push(chunk as Uint8Array);
  const answer = Buffer.concat(parts);
  const head = answer.indexOf('\r\n\r\n');
  expect(head).toBeGreaterThan(0);
  expect(answer.byteLength - head - 4).toBe(BIG_BYTES);
}

afterEach(() => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
});

/** Waits until the handlers of the opened requests have run. */
async function untilServed(running: Running, paths: readonly string[]): Promise<void> {
  for (
    let waited = 0;
    waited < 2_000 && !paths.every((path) => running.served.has(path));
    waited += 5
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('the answer the drain limit cuts', () => {
  it('is logged once when the grace bound ends before it was sent', async () => {
    const running = await start(900);
    await openWithoutReading(running.port, '/big');
    await untilServed(running, ['/big']);
    await running.app.stop();
    expect(running.warnings.filter((message) => message === CUT_LINE)).toHaveLength(1);
  }, 20_000);

  it('is logged once when the drain timed out and no bound remains', async () => {
    const running = await start(200);
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    running.app.router.get('/held', async (ctx) => {
      running.served.add('/held');
      await held;
      return ctx.response.text('late');
    });
    await openWithoutReading(running.port, '/big');
    await openWithoutReading(running.port, '/held');
    await untilServed(running, ['/big', '/held']);
    await running.app.stop();
    expect(running.warnings.filter((message) => message === CUT_LINE)).toHaveLength(1);
    release?.();
  }, 20_000);

  it('is not logged for a client that reads the whole answer', async () => {
    const running = await start(2_000);
    await openAndRead(running.port, '/big');
    await running.app.stop();
    expect(running.warnings).not.toContain(CUT_LINE);
  }, 20_000);

  it('is not logged for an open event stream', async () => {
    const running = await start(2_000);
    const reader = await openWithoutReading(running.port, '/events');
    await untilServed(running, ['/events']);
    await running.app.stop();
    expect(running.warnings).not.toContain(CUT_LINE);
    reader.destroy();
  }, 20_000);
});
