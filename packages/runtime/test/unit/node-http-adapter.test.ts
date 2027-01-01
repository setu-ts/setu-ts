/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Unit tests for NodeHttpAdapter — uses a fake NodeServeHost.
 *
 * @module
 */

import { EventEmitter } from 'node:events';
import type { NodeServeHost, NodeServer } from '../../src/adapters/node/node-http-adapter.ts';
import {
  isNodeHttpServerHandle,
  NodeHttpAdapter,
  NodeHttpServerHandle,
} from '../../src/adapters/node/node-http-adapter.ts';
import { UPGRADE_INTENT } from '@setu-ts/common';
import type { ServerHandle } from '@setu-ts/common';
import { describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@setu-ts/testing';

describe('Node body refusal response', () => {
  it('closes only an HTTP/1 connection whose body read was refused', async () => {
    const handle = new NodeHttpServerHandle(undefined, { maxBodyBytes: 1 });
    handle.setHandler(async (request) => {
      await request.bytes().catch(() => undefined);
      return createTestContext().response.status(413);
    });
    const fetch = handle.createFetchHandler();
    const post = (body: string) => new Request('http://localhost/', { method: 'POST', body });
    const http1 = { incoming: {} };
    const http2 = { incoming: { stream: {} } };

    expect((await fetch(post('ab'), http1)).headers.get('connection')).toBe('close');
    expect((await fetch(post('ab'), http2)).headers.has('connection')).toBe(false);
    expect((await fetch(post('ab'))).headers.has('connection')).toBe(false);
    expect((await fetch(post('a'), http1)).headers.has('connection')).toBe(false);
  });
});

describe('Node socket peer', () => {
  it('reads incoming.socket.remoteAddress and tolerates absent env members', async () => {
    const handle = new NodeHttpServerHandle();
    let peer: string | undefined;
    handle.setHandler((request) => {
      peer = request.ip;
      return createTestContext().response;
    });
    const fetch = handle.createFetchHandler();
    for (const env of [undefined, {}, { incoming: {} }, { incoming: { socket: {} } }]) {
      await fetch(new Request('http://localhost/'), env);
      expect(peer).toBeUndefined();
    }
    await fetch(new Request('http://localhost/'), {
      incoming: { socket: { remoteAddress: '::ffff:10.1.2.3' } },
    });
    expect(peer).toBe('10.1.2.3');
  });
  it('V12-139 releases an in-process FormData and cancels a served one of the same shape', async () => {
    const faults: unknown[] = [];
    const record = (error: unknown): void => {
      faults.push(error);
    };
    process.on('uncaughtException', record);
    process.on('unhandledRejection', record);
    try {
      const handle = new NodeHttpServerHandle(undefined, { maxBodyBytes: 1 });
      let refused: unknown;
      handle.setHandler(async (request) => {
        refused = await request.bytes().catch((error: unknown) => error);
        return createTestContext().response;
      });
      const fetch = handle.createFetchHandler();
      const form = new FormData();
      form.set('file', new Blob(['y'.repeat(4096)]), 'file.txt');
      const inProcess = new Request('http://localhost/upload', { method: 'POST', body: form });
      await fetch(inProcess);
      expect(refused).toHaveProperty('name', 'RequestBodyTooLargeError');
      expect(inProcess.body?.locked).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(faults).toEqual([]);

      let cancelled = false;
      const served = new Request('http://localhost/upload', {
        method: 'POST',
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(10));
          },
          cancel() {
            cancelled = true;
          },
        }),
        duplex: 'half',
        headers: { 'content-type': inProcess.headers.get('content-type') ?? '' },
      } as RequestInit);
      await fetch(served, { incoming: { socket: { remoteAddress: '203.0.113.7' } } } as never);
      expect(refused).toHaveProperty('name', 'RequestBodyTooLargeError');
      expect(cancelled).toBe(true);

      // A served Node request whose socket reports no address (already closed) releases,
      // like an in-process call: there is no connection left to drain.
      let closedCancelled = false;
      const closed = new Request('http://localhost/upload', {
        method: 'POST',
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(10));
          },
          cancel() {
            closedCancelled = true;
          },
        }),
        duplex: 'half',
        headers: { 'content-type': inProcess.headers.get('content-type') ?? '' },
      } as RequestInit);
      refused = undefined;
      await fetch(closed, { incoming: { socket: {} } } as never);
      expect(refused).toHaveProperty('name', 'RequestBodyTooLargeError');
      expect(closedCancelled).toBe(false);
      expect(closed.body?.locked).toBe(false);
      await closed.body?.cancel();
    } finally {
      process.off('uncaughtException', record);
      process.off('unhandledRejection', record);
    }
  });
  it('carries the peer through the raw upgrade pipeline', async () => {
    const handle = new NodeHttpServerHandle();
    const seen = Promise.withResolvers<string | undefined>();
    handle.setUpgradeRouter(() => Promise.resolve(null));
    handle.setHandler((request) => {
      seen.resolve(request.ip);
      return createTestContext().response;
    });
    let listener: ((...args: never[]) => void) | undefined;
    const server = {
      close() {},
      on(_event: string, fn: (...args: never[]) => void) {
        listener = fn;
      },
    };
    handle.attachUpgradeListener(server);
    listener!(
      ...([
        {
          url: '/ws',
          headers: { host: 'localhost' },
          socket: { remoteAddress: '::ffff:192.0.2.1' },
        },
        { write() {}, destroy() {} },
        new Uint8Array(),
      ] as unknown as never[]),
    );
    expect(await seen.promise).toBe('192.0.2.1');
    await Promise.resolve();
  });
});

// ---------------------------------------------------------------------------
// Fake host
// ---------------------------------------------------------------------------

function createFakeHost(): {
  host: NodeServeHost;
  recorded: {
    fetch?: (r: Request) => Response | Promise<Response>;
    port?: number;
    hostname?: string;
    // `| undefined` explicitly, so an ABSENT option is recordable and can be
    // asserted apart from an explicit `false` (M87).
    overrideGlobalObjects?: boolean | undefined;
  };
} {
  const recorded: {
    fetch?: (r: Request) => Response | Promise<Response>;
    port?: number;
    hostname?: string;
    // `| undefined` explicitly, so an ABSENT option is recordable and can be
    // asserted apart from an explicit `false` (M87).
    overrideGlobalObjects?: boolean | undefined;
  } = {};

  const host: NodeServeHost = {
    serve: async (options) => {
      // Await Promise.resolve to satisfy deno lint require-await rule
      await Promise.resolve();
      recorded.fetch = options.fetch;
      recorded.port = options.port;
      if (options.hostname !== undefined) {
        recorded.hostname = options.hostname;
      }
      // Record the RAW value, and only when it was actually passed — the
      // distinction that matters is "explicitly false" versus "not passed, so
      // node-server applies its own default" (M87). Assigning `undefined`
      // unconditionally materializes the key, so an omitted option would
      // still satisfy an `in` test. Guarded, exactly as `hostname` above is.
      if (options.overrideGlobalObjects !== undefined) {
        recorded.overrideGlobalObjects = options.overrideGlobalObjects;
      }

      return {
        close() {},
      } as NodeServer;
    },
  };

  return { host, recorded };
}

// ---------------------------------------------------------------------------
// setHandler / fetch round-trip
// ---------------------------------------------------------------------------

describe('node-http-adapter | setHandler/fetch', () => {
  it('stores handler; fetch round-trips', async () => {
    const { host } = createFakeHost();

    // Simpler: directly test fetch with a handler that returns a known response
    const adapter = new NodeHttpAdapter(host);
    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({
          streaming: false,
          status: 200,
          headers: new Headers({ 'x-test': 'ok' }),
          body: 'hello',
        }),
      } as any;
    });

    const response = await adapter.fetch(new Request('https://example.com/'));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-test')).toBe('ok');
  });

  it('fetch without setHandler returns 500', async () => {
    const { host } = createFakeHost();
    const adapter = new NodeHttpAdapter(host);

    const response = await adapter.fetch(new Request('https://example.com/'));
    expect(response.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// listen calls host.serve with correct options
// ---------------------------------------------------------------------------

describe('node-http-adapter | listen', () => {
  it('calls host.serve with fetch/port/hostname and does NOT pass overrideGlobalObjects', async () => {
    const { host, recorded } = createFakeHost();
    const adapter = new NodeHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    const handle = await adapter.listen(8080, 'localhost');

    expect(recorded.fetch).toBeDefined();
    expect(recorded.port).toBe(8080);
    expect(recorded.hostname).toBe('localhost');
    // NOT passed, so node-server installs its own `Request`/`Response` as
    // globals. That is load-bearing rather than incidental: its synchronous
    // response path is gated on the response carrying that class's internal
    // cache symbol, so passing `false` here — as this adapter did until M87 —
    // puts every response on the slow path. Asserting `undefined` rather than
    // a value is the point: the previous form of this test recorded
    // `options.overrideGlobalObjects ?? false` and so could not tell an
    // explicit `false` from an absent option, and passed either way.
    expect(recorded.overrideGlobalObjects).toBeUndefined();
    expect(isNodeHttpServerHandle(handle)).toBe(true);
  });

  it('without hostname omits it', async () => {
    const { host, recorded } = createFakeHost();
    const adapter = new NodeHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    await adapter.listen(8080);

    expect(recorded.hostname).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// close calls server.close
// ---------------------------------------------------------------------------

describe('node-http-adapter | close', () => {
  it('calls server.close on valid handle', async () => {
    let closeCalled = false;
    const { host } = createFakeHost();

    const adapter = new NodeHttpAdapter(host);
    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    const handle = await adapter.listen(8080);

    // Override the server to track close
    (handle as NodeHttpServerHandle).server = {
      close(callback?: (error?: Error) => void) {
        closeCalled = true;
        callback?.();
      },
    } as unknown as NodeServer;

    await adapter.close(handle);
    expect(closeCalled).toBe(true);
  });

  it('close with null server is a no-op', async () => {
    const { host } = createFakeHost();
    const adapter = new NodeHttpAdapter(host);
    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    const handle = await adapter.listen(8080);
    (handle as NodeHttpServerHandle).server = null;

    // Should not throw
    await adapter.close(handle);
  });
});

// ---------------------------------------------------------------------------
// close throws on invalid handle type
// ---------------------------------------------------------------------------

describe('node-http-adapter | close with invalid handle', () => {
  it('rejects when handle is not a NodeHttpServerHandle', async () => {
    const { host } = createFakeHost();
    const adapter = new NodeHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    await expect(adapter.close({} as ServerHandle)).rejects.toThrow(
      'Invalid server handle for NodeHttpAdapter',
    );
  });
});

// ---------------------------------------------------------------------------
// Type guard
// ---------------------------------------------------------------------------

describe('node-http-adapter | isNodeHttpServerHandle', () => {
  it('accepts valid handles', () => {
    expect(isNodeHttpServerHandle(new NodeHttpServerHandle())).toBe(true);
  });

  it('rejects invalid handles', () => {
    expect(isNodeHttpServerHandle({} as any)).toBe(false);
    expect(isNodeHttpServerHandle(null as any)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// performUpgrade (fetch path) returns 501
// ---------------------------------------------------------------------------

describe('node-http-adapter | performUpgrade via fetch path', () => {
  it('returns 501 when upgrade intent reaches fetch handler', async () => {
    const { host } = createFakeHost();
    const adapter = new NodeHttpAdapter(host);

    // Track whether onClose was called on the sink.
    let onCloseCalled = false;
    let onCloseReason = '';

    // eslint-disable-next-line require-await
    adapter.setHandler(async (request) => {
      // Write upgrade intent on the request (simulating kernel terminal handler).
      (request as unknown as Record<symbol, any>)[UPGRADE_INTENT] = {
        sink: {
          onClose(info: { code: number; reason: string }) {
            onCloseCalled = true;
            onCloseReason = info.reason;
          },
        },
      };
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    const response = await adapter.fetch(new Request('https://example.com/'));

    // #performUpgrade returns 501 and calls sink.onClose.
    expect(response.status).toBe(501);
    expect(onCloseCalled).toBe(true);
    expect(onCloseReason).toBe('Upgrade unsupported on fetch path');
  });
});

it('M131b 3.1 real Node bind rejects EADDRINUSE and resolves after free bind', async () => {
  const { createServer } = await import('node:net');
  const held = createServer();
  await new Promise<void>((resolve, reject) => {
    held.once('error', reject);
    held.listen(0, '127.0.0.1', resolve);
  });
  const address = held.address();
  if (address === null || typeof address === 'string') throw new Error('TCP address expected');
  const adapter = new NodeHttpAdapter();
  const uncaught: unknown[] = [];
  const observe = (error: unknown): void => {
    uncaught.push(error);
  };
  process.on('uncaughtException', observe);
  try {
    const result = await adapter.listen(address.port, '127.0.0.1').then(
      () => 'unexpected bind',
      (error: unknown) => error,
    );
    expect(result).toMatchObject({ code: 'EADDRINUSE' });
    expect(uncaught).toEqual([]);
    const handle = await adapter.listen(0, '127.0.0.1');
    await adapter.close(handle);
  } finally {
    process.removeListener('uncaughtException', observe);
    await new Promise<void>((resolve, reject) =>
      held.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

for (const fails of [false, true]) {
  it(`M131b 3.1 waits for the default host bind event fails=${fails}`, async () => {
    const { EventEmitter } = await import('node:events');
    const server = Object.assign(new EventEmitter(), { close: vi.fn() });
    const serve = vi.fn((_options: unknown, ready: () => void) => {
      server.once('listening', () => ready());
      return server;
    });
    vi.doMock('@hono/node-server', () => ({ serve }));
    try {
      const adapter = new NodeHttpAdapter();
      let settled = false;
      const listening = adapter.listen(12345, '127.0.0.1');
      const observed = listening.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.waitFor(() => expect(serve).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      expect(server.listenerCount('error')).toBe(1);
      if (fails) {
        const error = Object.assign(new Error('taken'), { code: 'EADDRINUSE' });
        server.emit('error', error);
        await expect(listening).rejects.toBe(error);
        expect(server.close).toHaveBeenCalledOnce();
        expect(server.listenerCount('listening')).toBe(0);
      } else {
        server.emit('listening');
        const handle = await listening;
        expect(server.listenerCount('error')).toBe(0);
        await adapter.close(handle);
      }
      await observed;
    } finally {
      vi.doUnmock('@hono/node-server');
    }
  });
}

// ---------------------------------------------------------------------------
// Close bound
// ---------------------------------------------------------------------------

describe('NodeHttpAdapter.close bound', () => {
  it('a second close waits for the first one', async () => {
    const { host } = createFakeHost();
    const adapter = new NodeHttpAdapter(host);
    adapter.setHandler(() => createTestContext().response);
    const handle = await adapter.listen(8080);
    const ended = Promise.withResolvers<void>();
    let calls = 0;
    (handle as NodeHttpServerHandle).server = {
      close: (done: () => void) => {
        calls++;
        void ended.promise.then(done);
      },
    } as unknown as NodeServer;

    const first = adapter.close(handle);
    let settled = false;
    const second = adapter.close(handle).then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    ended.resolve();
    await Promise.all([first, second]);
    await adapter.close(handle);
    expect(calls).toBe(1);

    // A server started again is closed again.
    const again = await adapter.listen(8080);
    (again as NodeHttpServerHandle).server = {
      close: (done: () => void) => {
        calls++;
        done();
      },
    } as unknown as NodeServer;
    await adapter.close(again);
    expect(calls).toBe(2);
  });

  it('reports the warning when the server never closes', async () => {
    const records: Array<Readonly<Record<string, unknown>>> = [];
    const { host } = createFakeHost();

    const adapter = new NodeHttpAdapter(host, undefined, {
      reportError: (record) => records.push(record),
    });
    adapter.setHandler(() => createTestContext().response);

    const handle = await adapter.listen(8080);
    (handle as NodeHttpServerHandle).server = {
      close: () => {
        // Never calls the callback, so the bounded waits must fire the warning.
      },
    } as unknown as NodeServer;

    vi.useFakeTimers();
    try {
      const done = adapter.close(handle);
      await vi.advanceTimersByTimeAsync(2100);
      await done;
    } finally {
      vi.useRealTimers();
    }

    expect(records).toEqual([
      { level: 'warn', msg: 'Node server close exceeded its 2000 ms bound' },
    ]);
  });

  it('a throwing reporter does not make close reject', async () => {
    const { host } = createFakeHost();

    const adapter = new NodeHttpAdapter(host, undefined, {
      reportError: () => {
        throw new Error('sink down');
      },
    });
    adapter.setHandler(() => createTestContext().response);

    const handle = await adapter.listen(8080);
    (handle as NodeHttpServerHandle).server = {
      close: () => {
        // Never calls the callback, so the bounded waits fire the warning.
      },
    } as unknown as NodeServer;

    vi.useFakeTimers();
    try {
      const done = adapter.close(handle);
      await vi.advanceTimersByTimeAsync(2100);
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('closing with buffered responses', () => {
  it.each(['sent', 'expiry'] as const)('keeps their connections until %s', async (outcome) => {
    const calls: string[] = [];
    let native: Parameters<NodeServeHost['serve']>[0] | undefined;
    const adapter = new NodeHttpAdapter({
      serve(options) {
        native = options;
        return Promise.resolve({
          close(callback?: () => void) {
            calls.push('close');
            callback?.();
          },
          closeIdleConnections: () => calls.push('idle'),
        });
      },
    });
    adapter.setHandler(() => {
      const response = createTestContext().response;
      response.text('buffered');
      return response;
    });
    const handle = await adapter.listen(0);
    const outgoing = Object.assign(new EventEmitter(), { writeHead: vi.fn(), destroy: vi.fn() });
    await native?.fetch(new Request('http://localhost'), { outgoing });
    adapter.beginDrain(handle);
    const stopping = adapter.close(handle, { graceMs: outcome === 'expiry' ? 300 : 5000 });
    await new Promise((resolve) => setTimeout(resolve, 1));
    expect(calls).toEqual([]);
    if (outcome === 'sent') outgoing.emit('close');
    await stopping;
    // Once sent, the drain start closes the idle connections it left open.
    expect(calls).toEqual(outcome === 'sent' ? ['idle', 'close', 'idle'] : ['close', 'idle']);
    expect(outgoing.destroy).not.toHaveBeenCalled();
  });
});
