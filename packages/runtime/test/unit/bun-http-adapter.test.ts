/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Unit tests for BunHttpAdapter — uses a fake BunServeHost.
 *
 * @module
 */

import type { BunServeHost, BunServer } from '../../src/adapters/bun/bun-http-adapter.ts';
import type { ServerHandle } from '@setu-ts/common';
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
