/* eslint-disable @typescript-eslint/no-explicit-any, require-await */
import { describe, expect, it } from 'vitest';
import { BunHttpAdapter, BunHttpServerHandle } from '../../src/adapters/bun/bun-http-adapter.ts';
import type { BunServeHost } from '../../src/adapters/bun/bun-http-adapter.ts';

// ---------------------------------------------------------------------------
// Fake host
// ---------------------------------------------------------------------------

function createFakeHost(): { host: BunServeHost } {
  const host = {
    serve: () => ({
      stop: () => {},
    }),
  };
  return { host };
}

// ---------------------------------------------------------------------------
// RPC interceptor — post-M70a behavior
//
// The framework handler (kernel pipeline) runs FIRST, and gRPC dispatch
// ---------------------------------------------------------------------------

describe('bun-http-adapter | RPC interceptor (post-M70a)', () => {
  it('routes requests through the framework handler', async () => {
    const { host } = createFakeHost();
    const adapter = new BunHttpAdapter(host);

    adapter.setHandler(async (_request: any) => {
      return {
        snapshot: () => ({
          streaming: false,
          status: 200,
          headers: new Headers(),
          body: 'framework',
        }),
      } as any;
    });

    const request = new Request('http://localhost/');
    const response = await adapter.fetch(request);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('framework');
  });
});

// ---------------------------------------------------------------------------
// The serve callback — post-M70a
//
// It runs the framework handler (kernel pipeline) first, and gRPC dispatch
// happens inside the kernel terminal handler.
// ---------------------------------------------------------------------------

describe('bun-http-adapter | serve callback (post-M70a)', () => {
  /** Builds a handle whose framework handler answers a fixed body. */
  function createHandle() {
    const handle = new BunHttpServerHandle();
    handle.setHandler(async (_request: any) => {
      return {
        snapshot: () => ({
          streaming: false,
          status: 200,
          headers: new Headers(),
          body: 'framework',
        }),
      } as any;
    });
    return handle;
  }

  /** Bun's server stand-in for a request that is not a WebSocket upgrade. */
  const fakeServer = { upgrade: () => false } as any;

  it('serve callback runs the framework handler (no RPC consult)', async () => {
    const handle = createHandle();

    const response = await handle.createServeCallback()(
      new Request('http://localhost/grpc/pkg.Svc/Method', { method: 'POST' }),
      fakeServer,
    );

    // Framework handler response wins — RPC is handled in the kernel, not adapter
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe('framework');
  });

  it('serve callback returns a Response DIRECTLY when the handler is synchronous', () => {
    // `Bun.serve`'s `fetch` accepts a plain `Response`, so an `async` callback
    // would add a promise and a microtask hop per request even for a handler
    // that answered synchronously — losing on the socket path what M87 won on
    // the fetch path. Both pre-existing serve-callback tests `await` the
    // result, so they pass either way; this is the one that discriminates.
    const handle = new BunHttpServerHandle();
    handle.setHandler((_request: any) => {
      return {
        snapshot: () => ({
          streaming: false,
          status: 200,
          headers: new Headers(),
          body: 'sync',
        }),
      } as any;
    });

    const result = handle.createServeCallback()(new Request('http://localhost/'), fakeServer);

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(200);
  });

  it('serve callback still returns a promise when the handler is async', async () => {
    const handle = createHandle();

    const result = handle.createServeCallback()(new Request('http://localhost/'), fakeServer);

    expect(result).not.toBeInstanceOf(Response);
    const response = await result;
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe('framework');
  });

  it('serve callback lets the framework handler read the body', async () => {
    const handle = createHandle();

    const response = await handle.createServeCallback()(
      new Request('http://localhost/users', { method: 'POST', body: 'payload' }),
      fakeServer,
    );

    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe('framework');
  });
});
