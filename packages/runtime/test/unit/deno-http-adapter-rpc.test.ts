/* eslint-disable @typescript-eslint/no-explicit-any, require-await */
import { describe, expect, it } from 'vitest';
import { DenoHttpAdapter } from '../../src/adapters/deno/deno-http-adapter.ts';
import type { DenoServeHost } from '../../src/adapters/deno/deno-http-adapter.ts';

// ---------------------------------------------------------------------------
// Fake host
// ---------------------------------------------------------------------------

function createFakeHost(): { host: DenoServeHost } {
  const host = {
    serve: () => ({
      shutdown: async () => {},
    }),
  };
  return { host };
}

// ---------------------------------------------------------------------------
// RPC interceptor — post-M70a behavior
//
// The framework handler (kernel pipeline) runs FIRST, and gRPC dispatch
// ---------------------------------------------------------------------------

describe('deno-http-adapter | RPC interceptor (post-M70a)', () => {
  it('routes requests through the framework handler', async () => {
    const { host } = createFakeHost();
    const adapter = new DenoHttpAdapter(host);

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
