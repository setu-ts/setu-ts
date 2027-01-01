import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';
/**
 * Integration test for SSE plugin — real socket round-trip.
 *
 * Uses `createApplication` + `RuntimePlugin()` + `SsePlugin()`, `app.start({ port })`
 * + real `fetch()` + `response.body.getReader()`, following the M42 streaming test
 * template. `inject()` discards streaming bodies, so we cannot use it here.
 *
 * This test MUST FAIL when bug #1 (missing runtime into SseService) is present
 * and PASS after the fix.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { connect as netConnect, type Socket } from 'node:net';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type { ISseService, RouteHandler } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

import { SsePlugin } from '../../src/index.ts';

/** A free port, claimed for this test process by the shared helper. */
function findFreePort(): Promise<number> {
  return nodeUnusedPort();
}

/** Opens a TCP connection to the listening server. */
function connect(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1', () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Reads until the socket ends; fails when it stays open past the bound. */
function readUntilEnd(socket: Socket, boundMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`socket stayed open past ${boundMs}ms`));
    }, boundMs);
    socket.on('data', (chunk: Buffer) => void chunks.push(chunk));
    socket.once('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    socket.once('error', (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Reads until the given text arrives; fails when it does not within the bound. */
function readUntilText(socket: Socket, needle: string, boundMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`'${needle}' did not arrive within ${boundMs}ms`));
    }, boundMs);
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      if (text.includes(needle)) {
        clearTimeout(timer);
        resolve(text);
      }
    });
    socket.once('error', (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** Consume all chunks from a `ReadableStream<Uint8Array>` body until done. */
async function consumeAll(body: ReadableStream<Uint8Array>): Promise<string[]> {
  const chunks: string[] = [];
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  return chunks;
}

/** Decode SSE frames from raw text chunks. */
interface SseFrame {
  id?: string;
  event?: string;
  data: string;
  retry?: string;
}
function decodeSseFrames(rawChunks: string[]): SseFrame[] {
  const combined = rawChunks.join('');
  const frames: SseFrame[] = [];
  let current: Partial<SseFrame> = { data: '' };

  for (const line of combined.split('\n')) {
    if (line === '') {
      // Only push a frame if we actually have data.
      if (current.data && current.data.trim()) {
        frames.push(current as SseFrame);
        current = { data: '' };
      } else {
        current = { data: '' };
      }
    } else if (line.startsWith(':')) {
      // Comment — ignore.
    } else if (line.startsWith('data:')) {
      current.data = (current.data ? current.data + '\n' : '') + line.slice(5);
    } else if (line.startsWith('id:')) {
      current.id = line.slice(3).trim();
    } else if (line.startsWith('event:')) {
      current.event = line.slice(6).trim();
    } else if (line.startsWith('retry:')) {
      current.retry = line.slice(6).trim();
    }
  }
  return frames;
}

describe('SSE Integration (real plugin end-to-end)', () => {
  it('should deliver HTTP 200 with text/event-stream content-type and a streamed data frame', async () => {
    const port = await findFreePort();

    const app = createApplication({
      plugins: [RuntimePlugin(), SsePlugin()],
    });

    const handler: RouteHandler = (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse!.open(ctx);
      conn.send({ data: 'hello' });
      // Close after sending to allow the stream to terminate cleanly.
      setTimeout(() => {
        conn.close();
      }, 50);
      return conn.result;
    };

    app.router.get('/events', handler);

    await app.start({ port });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/events`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');

      if (!response.body) throw new Error('expected body');

      const chunks = await consumeAll(response.body);
      const frames = decodeSseFrames(chunks);
      expect(frames.length).toBeGreaterThanOrEqual(1);
      expect(frames[0].data.trim()).toBe('hello');
    } finally {
      await app.stop();
    }
  });

  it('ends the socket and removes a client that reads too slowly', async () => {
    const port = await findFreePort();
    const app = createApplication({
      plugins: [RuntimePlugin({ platform: 'node' }), SsePlugin({ heartbeatMs: 0 })],
    });
    app.router.get('/events', (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse.open(ctx);
      sse.channel('events').add(conn);
      conn.send({ data: 'ready' });
      return conn.result;
    });
    await app.start({ port });
    try {
      const sse = app.services.get<ISseService>(CAPABILITIES.SSE);
      const channel = sse.channel('events');
      const response = await fetch(`http://127.0.0.1:${port}/events`, {
        signal: AbortSignal.timeout(5_000),
      });
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('data: ready');
      expect(sse.connectionCount).toBe(1);
      expect(channel.size).toBe(1);

      const data = 'x'.repeat(100_000);
      for (let index = 0; index < 15; index++) channel.publish({ data });

      expect(sse.connectionCount).toBe(0);
      expect(channel.size).toBe(0);
      await expect(reader.closed).rejects.toThrow('terminated');
    } finally {
      await app.stop();
    }
  });

  it('answers close and ends the socket when the client asked to close', async () => {
    const port = await findFreePort();
    const app = createApplication({
      plugins: [RuntimePlugin({ platform: 'node' }), SsePlugin({ heartbeatMs: 0 })],
    });
    app.router.get('/events', (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse.open(ctx);
      conn.send({ data: 'ready' });
      setTimeout(() => conn.close(), 50);
      return conn.result;
    });
    await app.start({ port });
    try {
      const socket = await connect(port);
      socket.write('GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      const wire = await readUntilEnd(socket, 2_000);
      expect(wire.toLowerCase()).toContain('connection: close');
      expect(wire).toContain('data: ready');
    } finally {
      await app.stop();
    }
  });

  it('keeps the socket open for a client that did not ask to close', async () => {
    const port = await findFreePort();
    const app = createApplication({
      plugins: [RuntimePlugin({ platform: 'node' }), SsePlugin({ heartbeatMs: 0 })],
    });
    app.router.get('/events', (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse.open(ctx);
      conn.send({ data: 'ready' });
      setTimeout(() => conn.close(), 50);
      return conn.result;
    });
    await app.start({ port });
    try {
      const socket = await connect(port);
      socket.write('GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      // `0` is the last chunk: the first answer is complete.
      const wire = await readUntilText(socket, '\r\n0\r\n\r\n', 2_000);
      expect(wire.toLowerCase()).toContain('connection: keep-alive');
      expect(wire).toContain('data: ready');

      // The same socket serves a second request.
      socket.write('GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
      expect(await readUntilText(socket, 'data: ready', 2_000)).toContain('200');
      socket.destroy();
    } finally {
      await app.stop();
    }
  });

  it('should deliver heartbeat comment frames on the socket', async () => {
    const port = await findFreePort();

    const app = createApplication({
      plugins: [RuntimePlugin(), SsePlugin({ heartbeatMs: 30 })],
    });

    const handler: RouteHandler = (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse!.open(ctx);
      setTimeout(() => {
        conn.close();
      }, 200);
      return conn.result;
    };

    app.router.get('/events', handler);

    await app.start({ port });

    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 300);

      const response = await fetch(`http://127.0.0.1:${port}/events`, {
        signal: ac.signal,
      });
      expect(response.status).toBe(200);

      if (!response.body) throw new Error('expected body');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      let iterations = 0;
      const maxIterations = 20;

      while (iterations < maxIterations) {
        try {
          const { done, value } = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value?: never }>((r) =>
              setTimeout(() => r({ done: true }), 250),
            ),
          ]);
          if (done) break;
          chunks.push(decoder.decode(value, { stream: true }));
        } catch {
          break;
        }
        iterations++;
      }

      const combined = chunks.join('');
      expect(combined).toContain(': heartbeat');
    } finally {
      await app.stop();
    }
  });

  it('should track connectionCount through lifecycle', async () => {
    const port = await findFreePort();
    let serviceRef: ISseService | null = null;

    const app = createApplication({
      plugins: [RuntimePlugin(), SsePlugin({ heartbeatMs: 30 })],
    });

    const handler: RouteHandler = (ctx) => {
      serviceRef = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = serviceRef!.open(ctx);
      setTimeout(() => {
        conn.close();
      }, 100);
      return conn.result;
    };

    app.router.get('/events', handler);

    await app.start({ port });

    try {
      // Before any request: connectionCount should be 0. (serviceRef is
      // closure-assigned, so TS cannot narrow it; assert its declared union.)
      expect((serviceRef as ISseService | null)?.connectionCount ?? 0).toBe(0);

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 200);

      const response = await fetch(`http://127.0.0.1:${port}/events`, {
        signal: ac.signal,
      });
      expect(response.status).toBe(200);

      // A3: WHILE the connection is still open (before it closes at 100ms),
      // assert that connectionCount === 1. This ensures SseService.open
      // actually registers the connection in the live set.
      await new Promise((r) => setTimeout(r, 50));
      expect((serviceRef as ISseService | null)?.connectionCount ?? 0).toBe(1);

      // After the connection closes (~100ms) + buffer.
      await new Promise((r) => setTimeout(r, 150));
      expect((serviceRef as ISseService | null)?.connectionCount ?? 0).toBe(0);
    } finally {
      await app.stop();
    }
  });

  it('should fire id event and custom event types', async () => {
    const port = await findFreePort();

    const app = createApplication({
      plugins: [RuntimePlugin(), SsePlugin()],
    });

    const handler: RouteHandler = (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse!.open(ctx);
      conn.send({ id: '42', event: 'tick', data: '{ "n": 1 }' });
      setTimeout(() => {
        conn.close();
      }, 50);
      return conn.result;
    };

    app.router.get('/events', handler);

    await app.start({ port });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/events`);
      expect(response.status).toBe(200);

      if (!response.body) throw new Error('expected body');

      const chunks = await consumeAll(response.body);
      const frames = decodeSseFrames(chunks);
      expect(frames.length).toBeGreaterThanOrEqual(1);
      expect(frames[0].id).toBe('42');
      expect(frames[0].event).toBe('tick');
      expect(frames[0].data.trim()).toBe('{ "n": 1 }');
    } finally {
      await app.stop();
    }
  });

  it('should include retry frame when retryMs is provided', async () => {
    const port = await findFreePort();

    const app = createApplication({
      plugins: [RuntimePlugin(), SsePlugin({ retryMs: 5000 })],
    });

    const handler: RouteHandler = (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse!.open(ctx);
      setTimeout(() => {
        conn.close();
      }, 50);
      return conn.result;
    };

    app.router.get('/events', handler);

    await app.start({ port });

    try {
      const response = await fetch(`http://127.0.0.1:${port}/events`);
      expect(response.status).toBe(200);

      if (!response.body) throw new Error('expected body');

      const chunks = await consumeAll(response.body);
      const combined = chunks.join('');
      expect(combined).toContain('retry: 5000');
    } finally {
      await app.stop();
    }
  });
});
