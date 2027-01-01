/**
 * Closing a real server on each runtime while an answer is still being sent.
 *
 * @module
 */
import { once } from 'node:events';
import { connect } from 'node:net';
import type { Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import type { ChildServer } from '../fixtures/child-server.ts';
import { RUNTIMES, startServer } from '../fixtures/child-server.ts';

const FIXTURE = new URL('../fixtures/answer-close-server.ts', import.meta.url);
const BIG_BYTES = 48 * 1024 * 1024;

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Each runtime, and Node's port shared by HTTP/1.1 and HTTP/2. */
const LISTENERS = [
  ...RUNTIMES.map((runtime) => ({ name: runtime.name as string, runtime, args: [] as string[] })),
  { name: 'node with http2', runtime: RUNTIMES[0], args: ['http2'] },
];

describe.each(LISTENERS)('closing while an answer is being sent on $name', (listener) => {
  const { runtime, args } = listener;
  let server: ChildServer | undefined;
  const sockets: Socket[] = [];
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    server?.child.kill('SIGKILL');
  });

  async function start(drainTimeoutMs: number): Promise<ChildServer> {
    server = await startServer(runtime, FIXTURE, String(drainTimeoutMs), ...args);
    return server;
  }

  /** Counts the characters of the `/big` body; chunk framing holds none of them. */
  const bodyBytes = (chunk: Uint8Array): number => {
    let count = 0;
    for (const byte of chunk) if (byte === 0x78) count++;
    return count;
  };

  /** Requests a path and stops reading after the first bytes. */
  async function open(port: number, path: string) {
    const socket = connect(port, '127.0.0.1');
    sockets.push(socket);
    const state = { socket, bytes: 0, closed: Promise.resolve() };
    socket.on('error', () => socket.destroy());
    state.closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await once(socket, 'connect');
    socket.write(`GET ${path} HTTP/1.1\r\nHost: a.test\r\n\r\n`);
    const [first] = (await once(socket, 'data')) as [Uint8Array];
    socket.pause();
    state.bytes = bodyBytes(first.subarray(Buffer.from(first).indexOf('\r\n\r\n') + 4));
    socket.on('data', (chunk) => (state.bytes += bodyBytes(chunk)));
    socket.pause();
    return state;
  }

  /** Stops the application and returns how long that took. */
  async function stop({ port, lines }: ChildServer): Promise<() => Promise<number>> {
    await (await fetch(`http://127.0.0.1:${port}/stop`)).text();
    const stopped = () => lines.find((line) => line['msg'] === 'stopped');
    return async () => {
      await expect.poll(stopped, { timeout: 8_000 }).toBeDefined();
      return Number(stopped()!['ms']);
    };
  }

  it('sends all of a large answer to a slow reader', async () => {
    const running = await start(9_000);
    const reader = await open(running.port, '/big');
    const stopped = await stop(running);
    await wait(2_000);
    reader.socket.resume();
    await reader.closed;
    expect(reader.bytes).toBe(BIG_BYTES);
    const ms = await stopped();
    expect(ms).toBeGreaterThan(1_500);
    // It ended with the answer, not with the drain time; a slow machine needs several seconds.
    expect(ms).toBeLessThan(8_500);
  });

  it('stops waiting for a reader when the drain time is over', async () => {
    const running = await start(400);
    const reader = await open(running.port, '/big');
    const ms = await (await stop(running))();
    expect(ms).toBeGreaterThan(300);
    expect(ms).toBeLessThan(3_500);
    // The connection of a runtime that leaves it open ends with the process.
    if (running.child.exitCode === null) await once(running.child, 'exit');
    reader.socket.resume();
    await reader.closed;
    expect(reader.bytes).toBeLessThan(BIG_BYTES);
  });

  it('does not wait for an open event stream', async () => {
    const running = await start(9_000);
    const reader = await open(running.port, '/events');
    reader.socket.resume();
    expect(await (await stop(running))()).toBeLessThan(2_000);
  });

  it('does not wait when nothing is being sent', async () => {
    const running = await start(9_000);
    expect(await (await stop(running))()).toBeLessThan(1_000);
  });
});
