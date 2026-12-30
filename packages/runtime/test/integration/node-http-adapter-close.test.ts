import { connect as connectHttp2 } from 'node:http2';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { connect as connectNet } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, setUpgradeIntent } from '@setu-ts/common';
import type { IResponse, ServerHandle, WebSocketEventSink } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { createTestContext } from '@setu-ts/testing';

import {
  isNodeHttpServerHandle,
  NodeHttpAdapter,
} from '../../src/adapters/node/node-http-adapter.ts';
import type { NodeServer } from '../../src/adapters/node/node-http-adapter.ts';

import { createRuntimeServices } from '../../src/adapters/shared/runtime-services-factory.ts';
import { readSlowResponse } from '../fixtures/slow-http-reader.ts';

/** Returns the TCP port from an adapter's real Node listener. */
function portOf(handle: ServerHandle): number {
  if (!isNodeHttpServerHandle(handle) || handle.server === null) {
    throw new Error('expected a listening Node HTTP server');
  }
  const server = handle.server as NodeServer & { address(): AddressInfo | string | null };
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected TCP address');
  return address.port;
}

/** Resolves after a socket closes or after the supplied timeout. */
function closesWithin(closed: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), timeoutMs);
    closed.then(
      () => {
        clearTimeout(timeout);
        resolve(true);
      },
      () => {
        clearTimeout(timeout);
        resolve(false);
      },
    );
  });
}

/** Creates a response through the testing package's contract-faithful response double. */
function response(body: string): IResponse {
  const result = createTestContext().response;
  result.text(body);
  return result;
}

describe('NodeHttpAdapter.close with real sockets', () => {
  it('ends a client holding a half-sent request within the close bound', async () => {
    const adapter = new NodeHttpAdapter();
    adapter.setHandler(() => response('ok'));
    const handle = await adapter.listen(0, '127.0.0.1');
    const server = (
      handle as unknown as {
        readonly server: {
          on(
            event: 'connection',
            listener: (socket: { readonly destroyed: boolean }) => void,
          ): unknown;
        };
      }
    ).server;
    let acceptedSocket: { readonly destroyed: boolean } | undefined;
    const accepted = new Promise<void>((resolve) => {
      server.on('connection', (connection) => {
        acceptedSocket = connection;
        resolve();
      });
    });
    const socket = connectNet(portOf(handle), '127.0.0.1');
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nx');
    await accepted;

    const started = performance.now();
    try {
      await adapter.close(handle);
      expect(performance.now() - started).toBeLessThan(1800);
      expect(acceptedSocket?.destroyed).toBe(true);
    } finally {
      socket.destroy();
    }
  });

  it('ends a held HTTP/1.1-over-TLS request on the TLS HTTP/2 listener', async () => {
    const [key, cert] = await Promise.all([
      readFile(new URL('../fixtures/tls/localhost-key.pem', import.meta.url), 'utf8'),
      readFile(new URL('../fixtures/tls/localhost-cert.pem', import.meta.url), 'utf8'),
    ]);
    const adapter = new NodeHttpAdapter(undefined, undefined, { http2: { key, cert } });
    adapter.setHandler(() => response('ok'));
    const handle = await adapter.listen(0, '127.0.0.1');
    // The server is closed even when the handshake or the request never arrives.
    let socket: ReturnType<typeof connectTls> | undefined;
    try {
      const server = (
        handle as unknown as {
          readonly server: {
            on(
              event: 'connection',
              listener: (socket: { readonly destroyed: boolean }) => void,
            ): unknown;
            on(event: 'request', listener: () => void): unknown;
            closeAllConnections?(): void;
          };
        }
      ).server;
      server.closeAllConnections = () => {};
      let acceptedSocket: { readonly destroyed: boolean } | undefined;
      const accepted = new Promise<void>((resolve) => {
        server.on('connection', (connection) => {
          acceptedSocket = connection;
          resolve();
        });
      });
      const requestStarted = new Promise<void>((resolve) => {
        server.on('request', () => resolve());
      });
      const tls = connectTls({
        port: portOf(handle),
        host: '127.0.0.1',
        rejectUnauthorized: false,
        ALPNProtocols: ['http/1.1'],
      });
      socket = tls;
      await new Promise<void>((resolve, reject) => {
        tls.once('secureConnect', resolve);
        tls.once('error', reject);
      });
      tls.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nx');
      await accepted;
      await requestStarted;

      const started = performance.now();
      await adapter.close(handle);
      expect(performance.now() - started).toBeLessThan(1800);
      expect(acceptedSocket?.destroyed).toBe(true);
    } finally {
      socket?.destroy();
      await adapter.close(handle);
    }
  });

  it('closes an idle keep-alive connection promptly', async () => {
    const adapter = new NodeHttpAdapter();
    adapter.setHandler(() => response('ok'));
    const handle = await adapter.listen(0, '127.0.0.1');
    const socket = connectNet(portOf(handle), '127.0.0.1');
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await new Promise<void>((resolve) => socket.once('data', () => resolve()));

    try {
      const startedAt = performance.now();
      await adapter.close(handle, { graceMs: 3000 });
      expect(performance.now() - startedAt).toBeLessThan(1000);
      expect(await closesWithin(closed, 250)).toBe(true);
    } finally {
      socket.destroy();
    }
  });

  it.each(['stream', 'session'] as const)(
    'does not wait for an HTTP/2 request whose %s ended before the answer',
    async (ended) => {
      const adapter = new NodeHttpAdapter(undefined, undefined, { http2: true });
      const entered = Promise.withResolvers<void>();
      const gone = Promise.withResolvers<void>();
      const answered = Promise.withResolvers<void>();
      adapter.setHandler(async (request) => {
        request.signal?.addEventListener('abort', () => gone.resolve());
        entered.resolve();
        await gone.promise;
        // The response's own `close` has fired by the next turn.
        await sleep(20);
        setImmediate(answered.resolve);
        return response('late');
      });
      const handle = await adapter.listen(0, '127.0.0.1');
      const session = connectHttp2(`http://127.0.0.1:${portOf(handle)}`);
      session.on('error', () => {});
      const stream = session.request({ ':path': '/' });
      stream.on('error', () => {});
      try {
        await entered.promise;
        if (ended === 'stream') stream.close(8);
        else session.destroy();
        await answered.promise;
        const startedAt = performance.now();
        await adapter.close(handle, { graceMs: 5000 });
        expect(performance.now() - startedAt).toBeLessThan(2500);
      } finally {
        session.destroy();
        await adapter.close(handle);
      }
    },
  );

  it('closes an idle HTTP/1.1 connection of the TLS listener as the drain starts', async () => {
    const [key, cert] = await Promise.all([
      readFile(new URL('../fixtures/tls/localhost-key.pem', import.meta.url), 'utf8'),
      readFile(new URL('../fixtures/tls/localhost-cert.pem', import.meta.url), 'utf8'),
    ]);
    const adapter = new NodeHttpAdapter(undefined, undefined, { http2: { key, cert } });
    adapter.setHandler(() => response('ok'));
    const handle = await adapter.listen(0, '127.0.0.1');
    const socket = connectTls({
      port: portOf(handle),
      host: '127.0.0.1',
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      socket.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
      await new Promise<void>((resolve) => socket.once('data', () => resolve()));
      socket.resume();
      await sleep(50);
      adapter.beginDrain(handle);
      expect(await closesWithin(closed, 1500)).toBe(true);
    } finally {
      socket.destroy();
      await adapter.close(handle);
    }
  });

  it('terminates a held WebSocket client', async () => {
    const adapter = new NodeHttpAdapter();
    const sink: WebSocketEventSink = {
      onOpen() {},
      onMessage() {},
      onClose() {},
      onError() {},
    };
    adapter.setHandler((request) => {
      setUpgradeIntent(request, { sink });
      return response('ok');
    });
    adapter.setUpgradeRouter(() => Promise.resolve(null));
    const handle = await adapter.listen(0, '127.0.0.1');
    const socket = new WebSocket(`ws://127.0.0.1:${portOf(handle)}/socket`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    try {
      await adapter.close(handle);
      expect(await closesWithin(closed, 1500)).toBe(true);
    } finally {
      socket.terminate();
    }
  });

  it('destroys a held h2c stream', async () => {
    const adapter = new NodeHttpAdapter(undefined, undefined, { http2: true });
    adapter.setHandler(() => {
      const result = createTestContext().response;
      result.stream(new ReadableStream<Uint8Array>());
      return result;
    });
    const handle = await adapter.listen(0, '127.0.0.1');
    const session = connectHttp2(`http://127.0.0.1:${portOf(handle)}`);
    const stream = session.request({ ':path': '/' });
    await new Promise<void>((resolve, reject) => {
      stream.once('response', () => resolve());
      stream.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));

    try {
      await adapter.close(handle);
      expect(await closesWithin(closed, 1500)).toBe(true);
    } finally {
      session.destroy();
    }
  });

  it('rejects a bad handle instead of throwing synchronously', async () => {
    const adapter = new NodeHttpAdapter();
    let closing: Promise<void> | undefined;
    expect(() => {
      closing = adapter.close({} as ServerHandle);
    }).not.toThrow();
    await expect(closing).rejects.toThrow('Invalid server handle');
  });
});

const BODY_SIZE = 16 * 1024 * 1024;

describe.each([{ label: 'HTTP/1.1' }, { label: 'shared port', http2: true as const }])(
  'buffered responses over $label',
  ({ http2 }) => {
    it.each([
      { graceMs: 3500, pauseMs: 1300, complete: true },
      { graceMs: 200, pauseMs: 1800, complete: false },
    ])('uses $graceMs ms of grace for a slow reader', async ({ graceMs, pauseMs, complete }) => {
      const adapter = new NodeHttpAdapter(
        undefined,
        undefined,
        http2 === undefined ? {} : { http2 },
      );
      adapter.setHandler(() =>
        response('x'.repeat(BODY_SIZE)).header('content-length', String(BODY_SIZE)),
      );
      const handle = await adapter.listen(0, '127.0.0.1');
      try {
        const read = await readSlowResponse(
          portOf(handle),
          () => adapter.close(handle, { graceMs }),
          pauseMs,
        );
        if (complete) {
          expect(read.bodyBytes).toBe(BODY_SIZE);
          expect(read.closeMs).toBeGreaterThan(1_000);
          expect(read.closeMs).toBeLessThan(graceMs);
        } else {
          expect(read.bodyBytes).toBeLessThan(BODY_SIZE);
          expect(read.closeMs).toBeLessThan(pauseMs);
        }
      } finally {
        await adapter.close(handle);
      }
    });
  },
);

it('finishes stop after an onClose hook ends an open SSE response', async () => {
  const adapter = new NodeHttpAdapter();
  let closeStream: (() => void) | undefined;
  let port = 0;
  const app = createApplication({
    plugins: [
      {
        name: 'event-stream-server',
        version: '1.0.0',
        provides: [CAPABILITIES.RUNTIME, CAPABILITIES.HTTP_ADAPTER],
        register(ctx) {
          ctx.services.register(CAPABILITIES.RUNTIME, createRuntimeServices());
          ctx.services.register(CAPABILITIES.HTTP_ADAPTER, {
            setHandler: adapter.setHandler.bind(adapter),
            fetch: adapter.fetch.bind(adapter),
            beginDrain: adapter.beginDrain.bind(adapter),
            close: adapter.close.bind(adapter),
            async listen(requestedPort, host) {
              const handle = await adapter.listen(requestedPort, host);
              port = portOf(handle);
              return handle;
            },
          });
          ctx.lifecycle.onClose(() => closeStream?.());
        },
      },
    ],
  });
  app.router.get('/events', (ctx) => {
    ctx.response.header('content-type', 'text/event-stream');
    return ctx.response.stream(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: first\n\n'));
          closeStream = () => controller.close();
        },
      }),
    );
  });
  await app.start({ port: 0, hostname: '127.0.0.1', drainTimeoutMs: 3500 });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/events`);
    const body = response.text();
    const startedAt = performance.now();
    await app.stop();
    expect(performance.now() - startedAt).toBeLessThan(2000);
    expect(await body).toBe('data: first\n\n');
  } finally {
    await app.stop();
  }
});

describe('buffered HTTP/2 responses', () => {
  it.each([
    { graceMs: 3500, complete: true },
    { graceMs: 200, complete: false },
  ])('uses $graceMs ms of grace for a slow stream reader', async ({ graceMs, complete }) => {
    const adapter = new NodeHttpAdapter(undefined, undefined, { http2: true });
    adapter.setHandler(() => response('x'.repeat(BODY_SIZE)));
    const handle = await adapter.listen(0, '127.0.0.1');
    const session = connectHttp2(`http://127.0.0.1:${portOf(handle)}`);
    const stream = session.request({ ':path': '/' });
    let bytes = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        stream.once('response', () => resolve());
        stream.once('error', reject);
      });
      stream.pause();
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
      });
      const closed = new Promise<void>((resolve) => {
        stream.on('error', () => stream.destroy());
        stream.once('close', () => resolve());
      });
      const stopping = adapter.close(handle, { graceMs });
      await sleep(1300);
      stream.resume();
      await Promise.all([stopping, closed]);
      if (complete) expect(bytes).toBe(BODY_SIZE);
      else expect(bytes).toBeLessThan(BODY_SIZE);
    } finally {
      session.destroy();
      await adapter.close(handle);
    }
  });
});
