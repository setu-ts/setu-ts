/**
 * Connections during the shutdown drain, on each runtime's own server: a
 * client that keeps its connection open is told to close it, and no client
 * loses a response because it was still sending.
 *
 * @module
 */
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UNPROCESSED_HEADER, UNPROCESSED_SHUTDOWN } from '@setu-ts/common';

import { RUNTIMES, startServer } from '../fixtures/child-server.ts';
import type { ChildServer } from '../fixtures/child-server.ts';

/** One raw connection, with what arrived and whether the server closed it. */
interface Exchange {
  readonly socket: Socket;
  readonly reply: () => string;
  readonly closed: () => boolean;
}

function open(port: number, request: string): Exchange {
  let reply = '';
  let closed = false;
  const socket = connect(port, '127.0.0.1', () => socket.write(request));
  socket.on('data', (chunk) => (reply += chunk.toString('latin1')));
  socket.on('error', () => {});
  socket.on('close', () => (closed = true));
  return { socket, reply: () => reply, closed: () => closed };
}

const POST = (path: string, length: number, body: string): string =>
  `POST ${path} HTTP/1.1\r\nHost: a.test\r\nContent-Type: application/json\r\n` +
  `Content-Length: ${length}\r\n\r\n${body}`;
const GET = 'GET /x HTTP/1.1\r\nHost: a.test\r\n\r\n';

/** Waits for a condition; a hook cannot use `expect.poll`. */
async function eventually(what: string, condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Waits until a reply holds `text`, and returns the milliseconds it took. */
async function until(exchange: Exchange, text: string): Promise<number> {
  const start = performance.now();
  await eventually(`"${text}" in ${exchange.reply()}`, () => exchange.reply().includes(text));
  return performance.now() - start;
}

describe.each(RUNTIMES)('connections during the drain on $name', (runtime) => {
  const closesItself = runtime.name !== 'deno';
  let server: ChildServer;
  let kept: Exchange;
  let late: Exchange;

  beforeAll(async () => {
    server = await startServer(runtime, new URL('../fixtures/drain-server.ts', import.meta.url));
    kept = open(server.port, GET);
    await until(kept, 'ok');
    late = open(server.port, POST('/late', 10, 'first'));
    open(server.port, POST('/stop', 0, ''));
    // The drain has begun once a new request is refused.
    for (let status = ''; status !== '503';) {
      const probe = open(server.port, GET.replace('\r\n\r\n', '\r\nConnection: close\r\n\r\n'));
      await eventually('the probe to close', probe.closed);
      status = probe.reply().split(' ')[1] ?? '';
    }
  }, 60_000);
  afterAll(() => {
    kept?.socket.destroy();
    late?.socket.destroy();
    server?.child.kill();
  });

  it('answers a small POST and closes its connection', async () => {
    const exchange = open(server.port, POST('/x', 11, '{"a": true}'));
    await until(exchange, '\r\n\r\n');
    expect(exchange.reply()).toMatch(/^HTTP\/1\.1 503 /);
    expect(exchange.reply()).toMatch(/\r\nconnection: close\r\n/i);
    if (closesItself) await expect.poll(exchange.closed).toBe(true);
    exchange.socket.destroy();
  });

  it('closes the connection of a request refused for its host', async () => {
    // `@hono/node-server` accepts this one, so the adapter is what refuses it.
    const exchange = open(server.port, GET.replace('a.test', 'a.test,b.test'));
    await until(exchange, '\r\n\r\n');
    expect(exchange.reply()).toMatch(/^HTTP\/1\.1 400 /);
    expect(exchange.reply()).toMatch(/\r\nconnection: close\r\n/i);
    if (closesItself) await expect.poll(exchange.closed).toBe(true);
    exchange.socket.destroy();
  });

  it('keeps the connection of a GET whose declared body is still arriving', async () => {
    const head = GET.replace('\r\n\r\n', '\r\nContent-Length: 5\r\n\r\n');
    const exchange = open(server.port, head);
    await until(exchange, '\r\n\r\n');
    expect(exchange.reply()).toMatch(/^HTTP\/1\.1 503 /);
    if (closesItself) expect(exchange.reply()).not.toMatch(/\r\nconnection: close\r\n/i);
    exchange.socket.destroy();
  });

  it('answers a client whose declared body never comes', async () => {
    const exchange = open(server.port, POST('/x', 11, ''));
    expect(await until(exchange, '\r\n\r\n')).toBeLessThan(2_000);
    expect(exchange.reply()).toMatch(/^HTTP\/1\.1 503 /);
    exchange.socket.destroy();
  });

  it('answers a client that is still uploading', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const response = await fetch(`http://127.0.0.1:${server.port}/x`, {
      method: 'POST',
      duplex: 'half',
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ < 128) controller.enqueue(chunk);
          else controller.close();
        },
      }),
    } as RequestInit);
    expect(response.status).toBe(503);
    expect(response.headers.get(UNPROCESSED_HEADER)).toBe(UNPROCESSED_SHUTDOWN);
    await response.body?.cancel();
  });

  it('serves in full a request admitted before the drain whose body is still arriving', async () => {
    await until(late, 'first');
    late.socket.write('later');
    await until(late, 'later');
    expect(late.reply()).toMatch(/^HTTP\/1\.1 200 /);
  });
});
