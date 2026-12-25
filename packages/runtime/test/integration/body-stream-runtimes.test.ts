/**
 * `bodyStream()` on each runtime's own server, for bodies with and without a
 * declared length, and for a client that leaves.
 *
 * @module
 */
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RUNTIMES, startServer } from '../fixtures/child-server.ts';
import type { ChildServer } from '../fixtures/child-server.ts';

const LARGE = 4 * 1024 * 1024;

/** A chunked body of `total` bytes. */
function chunked(total: number): ReadableStream<Uint8Array> {
  let left = total;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const size = Math.min(left, 65_536);
      if (size === 0) controller.close();
      else controller.enqueue(new Uint8Array(size));
      left -= size;
    },
  });
}

describe.each(RUNTIMES)('bodyStream() on $name', (runtime) => {
  let server: ChildServer;
  beforeAll(async () => {
    server = await startServer(
      runtime,
      new URL('../fixtures/body-stream-server.ts', import.meta.url),
    );
  }, 60_000);
  afterAll(() => void server?.child.kill());

  /** Uploads and returns the status and body text. */
  async function upload(query: string, body: BodyInit | null): Promise<[number, string]> {
    const response = await fetch(`http://127.0.0.1:${server.port}/upload${query}`, {
      method: 'POST',
      body,
      duplex: 'half',
    } as RequestInit);
    return [response.status, await response.text()];
  }

  it.each([
    ['declared', (total: number): BodyInit => new Uint8Array(total)],
    ['chunked', (total: number): BodyInit => chunked(total)],
  ])('bounds a %s body', async (_kind, body) => {
    expect(await upload('', body(1_000))).toEqual([200, '{"total":1000}']);
    expect((await upload('', body(1_001)))[0]).toBe(413);
    // A call may allow more than the server does for buffered reads.
    expect(await upload(`?max=${LARGE}`, body(LARGE))).toEqual([200, `{"total":${LARGE}}`]);
    expect((await upload('?max=10', body(11)))[0]).toBe(413);
  });

  it('gives an empty stream for a request without a body', async () => {
    expect(await upload('', null)).toEqual([200, '{"total":0}']);
  });

  it('reports a client that leaves as a 400, never as a complete body', async () => {
    const socket = connect(server.port, '127.0.0.1', () => {
      socket.write('POST /upload HTTP/1.1\r\nHost: a.test\r\nContent-Length: 500\r\n\r\nhello');
      setTimeout(() => socket.destroy(), 200);
    });
    socket.on('error', () => {});
    socket.resume();
    await expect
      .poll(() => server.lines, { timeout: 5_000 })
      .toContainEqual({ failed: 'RequestBodyReadError', status: 400 });
  });
});
