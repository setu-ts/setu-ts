/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Unit tests for BunHttpAdapter — uses a fake BunServeHost.
 *
 * @module
 */

import type { BunServeHost, BunServer } from '../../src/adapters/bun/bun-http-adapter.ts';
import type { ServerHandle, WebSocketEventSink } from '@setu-ts/common';
import { setUpgradeIntent } from '@setu-ts/common';
import {
  BunHttpAdapter,
  BunHttpServerHandle,
  isBunHttpServerHandle,
} from '../../src/adapters/bun/bun-http-adapter.ts';
import { describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@setu-ts/testing';

describe('Bun socket peer', () => {
  it('reads requestIP with the server receiver and tolerates null or absence', async () => {
    const handle = new BunHttpServerHandle();
    let peer: string | undefined;
    handle.setHandler((request) => {
      peer = request.ip;
      return createTestContext().response;
    });
    const callback = handle.createServeCallback();
    for (const server of [{ stop() {} }, { stop() {}, requestIP: () => null }]) {
      await callback(new Request('http://localhost/'), server);
      expect(peer).toBeUndefined();
    }
    const server = {
      stop() {},
      requestIP(request: Request) {
        expect(this).toBe(server);
        expect(request.url).toBe('http://localhost/');
        return { address: '::ffff:10.1.2.3' };
      },
    };
    await callback(new Request('http://localhost/'), server);
    expect(peer).toBe('10.1.2.3');
    await handle.createFetchHandler()(new Request('http://localhost/'));
    expect(peer).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Fake host
// ---------------------------------------------------------------------------

function createFakeHost(): {
  host: BunServeHost;
  recorded: {
    port?: number;
    hostname?: string;
    fetch?: (r: Request, server: BunServer) => Response | undefined | Promise<Response | undefined>;
  };
} {
  const recorded: {
    port?: number;
    hostname?: string;
    fetch?: (r: Request, server: BunServer) => Response | undefined | Promise<Response | undefined>;
  } = {};

  const host: BunServeHost = {
    serve: (options) => {
      recorded.port = options.port;
      if (options.hostname !== undefined) {
        recorded.hostname = options.hostname;
      }
      recorded.fetch = options.fetch;

      return {
        stop() {},
      } as unknown as BunServer;
    },
  };

  return { host, recorded };
}

// ---------------------------------------------------------------------------
// setHandler / fetch round-trip
// ---------------------------------------------------------------------------

describe('bun-http-adapter | setHandler/fetch', () => {
  it('stores handler; fetch round-trips', async () => {
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({
          streaming: false,
          status: 200,
          headers: new Headers({ 'x-bun': 'ok' }),
          body: 'bun',
        }),
      } as any;
    });

    const response = await adapter.fetch(new Request('https://example.com/'));
    expect(response.status).toBe(200);
    expect(response.headers.get('x-bun')).toBe('ok');
  });

  it('fetch without setHandler returns 500', async () => {
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    const response = await adapter.fetch(new Request('https://example.com/'));
    expect(response.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// listen calls host.serve with correct options
// ---------------------------------------------------------------------------

describe('bun-http-adapter | listen', () => {
  it('calls host.serve with port/hostname/fetch', async () => {
    const { host, recorded } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    const handle = await adapter.listen(9000, '127.0.0.1');

    expect(recorded.fetch).toBeDefined();
    expect(recorded.port).toBe(9000);
    expect(recorded.hostname).toBe('127.0.0.1');
    expect(isBunHttpServerHandle(handle)).toBe(true);
  });

  it('without hostname omits it', async () => {
    const { host, recorded } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    await adapter.listen(9000);

    expect(recorded.hostname).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// close calls server.stop
// ---------------------------------------------------------------------------

describe('bun-http-adapter | close', () => {
  it('a second close waits for the first one', async () => {
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);
    adapter.setHandler(() => createTestContext().response);
    const handle = await adapter.listen(8080);
    const ended = Promise.withResolvers<void>();
    let calls = 0;
    (handle as BunHttpServerHandle).server = {
      stop: () => {
        calls++;
        return ended.promise;
      },
    } as unknown as BunServer;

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
    (again as BunHttpServerHandle).server = {
      stop: () => {
        calls++;
        return Promise.resolve();
      },
    } as unknown as BunServer;
    await adapter.close(again);
    expect(calls).toBe(2);
  });

  it('calls server.stop on valid handle', async () => {
    let stopCalled = false;
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    const handle = await adapter.listen(9000);

    (handle as BunHttpServerHandle).server = {
      stop() {
        stopCalled = true;
      },
    } as unknown as BunServer;

    await adapter.close(handle);
    expect(stopCalled).toBe(true);
  });

  it.each([
    { name: 'waits until the last answer is out', graceMs: 5_000, min: 150, max: 4_000 },
    { name: 'stops waiting when the time is over', graceMs: 5, min: 4, max: 150 },
    { name: 'does not wait without a grace', graceMs: undefined, min: 0, max: 150 },
    { name: 'does not wait for a grace that is not a number', graceMs: NaN, min: 0, max: 150 },
  ])('$name', async ({ graceMs, min, max }) => {
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);
    const handle = await adapter.listen(9000);
    const server = { pendingRequests: 1, stop: () => {} };
    (handle as BunHttpServerHandle).server = server as unknown as BunServer;
    const sent = setTimeout(() => (server.pendingRequests = 0), 200);
    const from = performance.now();
    await adapter.close(handle, graceMs === undefined ? undefined : { graceMs });
    const ms = performance.now() - from;
    clearTimeout(sent);
    expect(ms).toBeGreaterThanOrEqual(min);
    expect(ms).toBeLessThan(max);
  });

  it('close with null server is a no-op', async () => {
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    const handle = await adapter.listen(9000);
    (handle as BunHttpServerHandle).server = null;

    await adapter.close(handle);
  });

  it('forces active connections after the graceful stop remains pending', async () => {
    const stopCalls: boolean[] = [];
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);
    adapter.setHandler(() => createTestContext().response);
    const handle = await adapter.listen(9000);
    (handle as BunHttpServerHandle).server = {
      stop(force?: boolean) {
        stopCalls.push(force ?? false);
        if (!force) return new Promise<void>(() => {});
        return Promise.resolve();
      },
    } as unknown as BunServer;

    await adapter.close(handle);

    expect(stopCalls).toEqual([false, true]);
  });

  it('resolves and reports a warning when the forced stop never settles', async () => {
    vi.useFakeTimers();
    try {
      const records: Readonly<Record<string, unknown>>[] = [];
      const { host } = createFakeHost();
      const adapter = new BunHttpAdapter(host, {
        reportError: (record) => {
          records.push(record);
        },
      });
      adapter.setHandler(() => createTestContext().response);
      const handle = await adapter.listen(9000);
      const stops: (boolean | undefined)[] = [];
      (handle as BunHttpServerHandle).server = {
        stop: (force?: boolean) => {
          stops.push(force);
          return new Promise<void>(() => {});
        },
      } as unknown as BunServer;

      let settled = false;
      const closed = adapter.close(handle).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(stops).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(1);
      expect(stops).toEqual([undefined, true]);
      await vi.advanceTimersByTimeAsync(999);
      // Still waiting just before the second bound: each stop gets its own 1000 ms.
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(101);
      await closed;
      expect(settled).toBe(true);
      expect(records).toEqual([
        { level: 'warn', msg: 'Bun server close exceeded its 2000 ms bound' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves when the close warning reporter throws', async () => {
    vi.useFakeTimers();
    try {
      const { host } = createFakeHost();
      const adapter = new BunHttpAdapter(host, {
        reportError: () => {
          throw new Error('sink down');
        },
      });
      adapter.setHandler(() => createTestContext().response);
      const handle = await adapter.listen(9000);
      (handle as BunHttpServerHandle).server = {
        stop: () => new Promise<void>(() => {}),
      } as unknown as BunServer;

      const closed = adapter.close(handle);
      await vi.advanceTimersByTimeAsync(2_100);
      await expect(closed).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// close throws on invalid handle type
// ---------------------------------------------------------------------------

describe('bun-http-adapter | close with invalid handle', () => {
  it('rejects when handle is not a BunHttpServerHandle', async () => {
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    // eslint-disable-next-line require-await
    adapter.setHandler(async (_request) => {
      return {
        snapshot: () => ({ streaming: false, status: 200, headers: new Headers(), body: null }),
      } as any;
    });

    await expect(adapter.close({} as ServerHandle)).rejects.toThrow(
      'Invalid server handle for BunHttpAdapter',
    );
  });
});

// ---------------------------------------------------------------------------
// Type guard
// ---------------------------------------------------------------------------

describe('bun-http-adapter | isBunHttpServerHandle', () => {
  it('accepts valid handles', () => {
    expect(isBunHttpServerHandle(new BunHttpServerHandle())).toBe(true);
  });

  it('rejects invalid handles', () => {
    expect(isBunHttpServerHandle({} as any)).toBe(false);
  });
});

describe('bun-http-adapter | WebSocket limits', () => {
  it('refuses a maxBufferedBytes it cannot use, naming the accepted range', () => {
    const adapter = new BunHttpAdapter(createFakeHost().host);
    const refusal = (maxBufferedBytes: unknown): unknown => {
      try {
        adapter.setUpgradeRouter(() => Promise.resolve(null), {
          maxBufferedBytes: maxBufferedBytes as number,
        });
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const message = 'runtime: maxBufferedBytes must be a whole number from 0 to 2147483647.';
    for (const value of [-1, 1.5, 2 ** 31]) {
      expect(refusal(value)).toBeInstanceOf(RangeError);
      expect(refusal(value)).toMatchObject({ message });
    }
    expect(refusal('16')).toBeInstanceOf(TypeError);
    expect(refusal('16')).toMatchObject({ message });
    expect(refusal(2 ** 31 - 1)).toBeUndefined();
  });
});

describe('bun-http-adapter | serve callback', () => {
  /** A server that counts one request as pending, as Bun does until an answer is out. */
  const busyServer = (): BunServer => {
    const server: BunServer & { readonly pendingRequests: number } = {
      stop() {},
      pendingRequests: 1,
    };
    return server;
  };

  /** True when the drain returned before its bound. */
  const drainsAtOnce = async (handle: BunHttpServerHandle, server: BunServer): Promise<boolean> => {
    vi.useFakeTimers();
    try {
      let drained = false;
      const drain = handle.drainBufferedResponses(server, 1_000).then(() => {
        drained = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      const atOnce = drained;
      await vi.advanceTimersByTimeAsync(1_000);
      await drain;
      return atOnce;
    } finally {
      vi.useRealTimers();
    }
  };

  const streaming = (): BunHttpServerHandle => {
    const handle = new BunHttpServerHandle();
    handle.setHandler(() => ({
      ...createTestContext().response,
      snapshot: () => ({
        streaming: true,
        status: 200,
        headers: new Headers(),
        body: new ReadableStream<Uint8Array>(),
      }),
    }));
    return handle;
  };

  it('answers 500 when no handler is set', async () => {
    const response = await new BunHttpServerHandle().createServeCallback()(
      new Request('http://localhost/'),
      { stop() {} },
    );
    expect(response?.status).toBe(500);
    expect(await response?.text()).toBe('Handler not set');
  });

  it('does not wait for a stream that is open, and counts it once until it ends', async () => {
    const handle = streaming();
    const server = busyServer();
    expect(await drainsAtOnce(handle, server)).toBe(false);
    const response = await handle.createServeCallback()(new Request('http://localhost/'), server);
    expect(await drainsAtOnce(handle, server)).toBe(true);
    await response?.body?.cancel();
    expect(await drainsAtOnce(handle, server)).toBe(false);
  });

  it('counts the end of a stream once when a read is pending', async () => {
    const handle = streaming();
    const response = await handle.createServeCallback()(
      new Request('http://localhost/'),
      busyServer(),
    );
    const reader = response!.body!.getReader();
    const read = reader.read();
    await reader.cancel();
    await read;
    const idle: BunServer & { readonly pendingRequests: number } = {
      stop() {},
      pendingRequests: 0,
    };
    expect(await drainsAtOnce(handle, idle)).toBe(true);
  });

  it('does not count the stream of a HEAD answer, which has no body to send', async () => {
    const handle = streaming();
    const server = busyServer();
    await handle.createServeCallback()(
      new Request('http://localhost/', { method: 'HEAD' }),
      server,
    );
    expect(await drainsAtOnce(handle, server)).toBe(false);
  });

  it('does not wait on a Bun that reports no pending requests', async () => {
    expect(await drainsAtOnce(new BunHttpServerHandle(), { stop() {} })).toBe(true);
  });

  it('refuses the handshake of a client that has left, without upgrading', async () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const sink: WebSocketEventSink = { onOpen, onClose, onMessage: vi.fn(), onError: vi.fn() };
    const handle = new BunHttpServerHandle();
    const client = new AbortController();
    handle.setHandler((request) => {
      setUpgradeIntent(request, { sink });
      client.abort();
      return createTestContext().response;
    });
    const upgrade = vi.fn(() => true);
    const response = await handle.createServeCallback()(
      new Request('http://localhost/ws', {
        headers: { upgrade: 'websocket', connection: 'Upgrade' },
        signal: client.signal,
      }),
      { stop() {}, upgrade },
    );
    expect(response?.status).toBe(400);
    expect(upgrade).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onClose.mock.calls).toEqual([[{ code: 1006, reason: 'Handshake refused' }]]);
  });
});
