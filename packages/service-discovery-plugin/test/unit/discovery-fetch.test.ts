/**
 * `discoveryFetch` against real HTTP servers.
 *
 * @module
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import type { ServiceInstance, ServiceOutcome } from '@setu-ts/common';
import { DiscoveryUnavailableError, discoveryFetch } from '../../src/index.ts';

const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** A server that answers with `status`, or never with `0`. */
async function serve(status: number): Promise<ServiceInstance> {
  const server = createServer((req, res) => {
    if (status < 0) req.socket.destroy();
    if (status > 0) res.writeHead(status).end(`${req.method} ${req.url}`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { id: 'one', serviceName: 'billing', host: '127.0.0.1', port };
}

function discoveryOf(instance: ServiceInstance | null) {
  const reports: [ServiceInstance, ServiceOutcome][] = [];
  return {
    reports,
    pick: () => Promise.resolve(instance),
    report: (called: ServiceInstance, outcome: ServiceOutcome) => {
      reports.push([called, outcome]);
    },
  };
}

describe('discoveryFetch', () => {
  it.each([
    [200, 'success'],
    [404, 'success'],
    [500, 'failure'],
    [503, 'failure'],
  ] as const)('returns a %d and reports a %s', async (status, outcome) => {
    const instance = await serve(status);
    const discovery = discoveryOf(instance);
    const response = await discoveryFetch(discovery, 'billing', '/invoices?page=2', {
      method: 'POST',
      body: 'x',
    });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('POST /invoices?page=2');
    expect(discovery.reports).toEqual([[instance, outcome]]);
  });

  it('reports an instance that refuses the connection', async () => {
    const instance = await serve(200);
    await new Promise((resolve) => servers.pop()!.close(resolve));
    const discovery = discoveryOf(instance);
    const error: unknown = await discoveryFetch(discovery, 'billing').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(httpStatusHintOf(error)?.status).toBe(503);
    expect(discovery.reports).toEqual([[instance, 'failure']]);
  });

  it('marks a connection dropped after the request arrived as 504', async () => {
    const discovery = discoveryOf(await serve(-1));
    const error: unknown = await discoveryFetch(discovery, 'billing').catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(httpStatusHintOf(error)?.status).toBe(504);
    expect(discovery.reports.map(([, outcome]) => outcome)).toEqual(['failure']);
  });

  it('reports a call that ran out of time, not one its caller cancelled', async () => {
    const discovery = discoveryOf(await serve(0));
    const caller = new AbortController();
    const call = discoveryFetch(discovery, 'billing', '/', { signal: caller.signal });
    const cancelled = expect(call).rejects.toThrow('left');
    caller.abort(new Error('left'));
    await cancelled;
    expect(discovery.reports).toEqual([]);

    await expect(
      discoveryFetch(discovery, 'billing', '/', { signal: AbortSignal.timeout(20) }),
    ).rejects.toThrow();
    expect(discovery.reports.map(([, outcome]) => outcome)).toEqual(['failure']);
  });

  it('does not blame the instance for a request that cannot be built', async () => {
    const discovery = discoveryOf(await serve(200));
    await expect(
      discoveryFetch(discovery, 'billing', '/', { headers: { 'bad name': 'x' } }),
    ).rejects.toThrow(TypeError);
    expect(discovery.reports).toEqual([]);
  });

  it('answers 503 when the service has no instance', async () => {
    const error: unknown = await discoveryFetch(discoveryOf(null), 'billing').catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(DiscoveryUnavailableError);
    expect(httpStatusHintOf(error)?.status).toBe(503);
  });
});
