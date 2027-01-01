/* eslint-disable @typescript-eslint/no-explicit-any, require-await */
import { describe, expect, it } from 'vitest';
import { CloudflareWorkersHttpAdapter } from '../../src/adapters/workers/cf-http-adapter.ts';

// ---------------------------------------------------------------------------
// RPC interceptor — post-M70a behavior
//
// The framework handler (kernel pipeline) runs FIRST, and gRPC dispatch
// ---------------------------------------------------------------------------

describe('cf-http-adapter | RPC interceptor (post-M70a)', () => {
  it('routes requests through the framework handler', async () => {
    const adapter = new CloudflareWorkersHttpAdapter();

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
