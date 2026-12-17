/**
 * The guarded fetch on real sockets (Node): a real `node:http` listener on
 * 127.0.0.1 and ::1 (plan M151 §6). The refused cases assert the listener
 * recorded ZERO requests, and the positive controls reach the same listener —
 * one through a trusted origin, one through the seam with a classifier that
 * calls 127.0.0.1 public — proving the ADDRESS check, not the network,
 * refused the others.
 *
 * @module
 */
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboundRequestRefusedError } from '@setu-ts/common';
import type { IDnsResolver } from '@setu-ts/common';
import {
  createGuardedFetch,
  createGuardedFetchWith,
  defaultGuardedFetchDependencies,
} from '../../src/adapters/shared/guarded-fetch.ts';
import type { IGuardedLookup } from '../../src/adapters/shared/guarded-fetch.ts';
import { isPublicAddress } from '../../src/adapters/shared/address-policy.ts';

/** The path of one committed TLS test fixture. */
function tlsFixture(name: string): string {
  return new URL(`../fixtures/tls/${name}`, import.meta.url).pathname;
}

/** What the listener answers while a mode is set. */
type ListenerMode = 'ok' | 'redirect' | 'large';

/** The bytes the 'large' mode streams, with no declared length: chunked. */
const LARGE_BODY_BYTES = 2 * 1024 * 1024;

/** Starts a recording `node:http` listener on the given loopback host. */
async function startListener(host: '127.0.0.1' | '::1'): Promise<{
  readonly port: number;
  readonly requests: () => readonly string[];
  readonly setMode: (mode: ListenerMode) => void;
  readonly close: () => Promise<void>;
}> {
  const seen: string[] = [];
  let mode: ListenerMode = 'ok';
  const server: Server = createServer((request, response) => {
    seen.push(request.url ?? '');
    if (mode === 'redirect') {
      response.writeHead(302, { location: 'http://example.com/' });
      response.end();
      return;
    }
    if (mode === 'large') {
      // Chunked on purpose: no declared length, so the guard must stop
      // reading mid-stream and destroy the socket.
      response.writeHead(200);
      response.write(Buffer.alloc(LARGE_BODY_BYTES, 0x61));
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port: 0 }, resolve);
  });
  const address = server.address();
  return {
    port: address === null || typeof address === 'string' ? 0 : address.port,
    requests: () => [...seen],
    setMode: (next: ListenerMode) => {
      mode = next;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** A fake lookup answering one address, standing in for the name server. */
function lookupAnswering(address: string, family: number): IGuardedLookup {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

/** Asserts a rejection is the refusal error with the given reason and status. */
async function expectRefused(
  promise: Promise<Response>,
  reason: string,
  status?: number,
): Promise<void> {
  let refused: unknown;
  try {
    await promise;
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
  const refusal = refused as OutboundRequestRefusedError;
  expect(refusal.reason).toBe(reason);
  if (status !== undefined) {
    expect(refusal.status).toBe(status);
  }
}

describe('guarded fetch on real sockets', () => {
  let loop4: Awaited<ReturnType<typeof startListener>>;
  let loop6: Awaited<ReturnType<typeof startListener>>;

  beforeAll(async () => {
    loop4 = await startListener('127.0.0.1');
    loop6 = await startListener('::1');
  }, 15_000);

  afterAll(async () => {
    await loop4.close();
    await loop6.close();
  });

  it('refuses every loopback spelling with zero requests on the listener', async () => {
    const guarded = createGuardedFetch();
    const refusedToInternal: IDnsResolver = {
      resolveHost: () => Promise.resolve(['10.0.0.1']),
      resolveSrv: () => Promise.resolve([]),
    };
    const withPinnedResolver = createGuardedFetch({ resolver: refusedToInternal });
    const cases: readonly { readonly name: string; readonly url: string }[] = [
      { name: 'a name that resolves loopback', url: `http://localhost:${loop4.port}/` },
      { name: 'the 127.0.0.1 literal', url: `http://127.0.0.1:${loop4.port}/` },
      { name: 'the 127.1 shorthand', url: `http://127.1:${loop4.port}/` },
      { name: 'the octal spelling', url: `http://0177.0.0.1:${loop4.port}/` },
      { name: 'the hex spelling', url: `http://0x7f.1:${loop4.port}/` },
      { name: 'the integer spelling', url: `http://2130706433:${loop4.port}/` },
      { name: 'the IPv6 loopback', url: `http://[::1]:${loop6.port}/` },
      { name: 'the mapped loopback', url: `http://[::ffff:127.0.0.1]:${loop4.port}/` },
      { name: 'a name resolving to 10.0.0.1', url: `http://internal.invalid:${loop4.port}/` },
    ];
    for (const testCase of cases) {
      const before4 = loop4.requests().length;
      const before6 = loop6.requests().length;
      let refused: unknown;
      try {
        await (testCase.name.includes('10.0.0.1') ? withPinnedResolver : guarded)(testCase.url);
      } catch (error) {
        refused = error;
      }
      expect(refused, testCase.name).toBeInstanceOf(OutboundRequestRefusedError);
      expect((refused as OutboundRequestRefusedError).reason, testCase.name).toBe('address');
      // The refusal happened before any socket: the listener saw nothing.
      expect(loop4.requests().length, testCase.name).toBe(before4);
      expect(loop6.requests().length, testCase.name).toBe(before6);
    }
    expect(loop4.requests()).toEqual([]);
    expect(loop6.requests()).toEqual([]);
  });

  it('reaches the listener through the trusted origin, body and repeated headers included', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    const headers = new Headers();
    headers.append('x-repeated', 'first');
    headers.append('x-repeated', 'second');
    headers.append('x-repeated', 'third');
    const response = await guarded(`http://127.0.0.1:${loop4.port}/trusted`, {
      method: 'POST',
      body: 'ping',
      headers,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(loop4.requests()).toContain('/trusted');
  });

  it('reaches the listener when the seam calls the address public — the address check refused the others', async () => {
    const deps = {
      ...defaultGuardedFetchDependencies(),
      lookup: lookupAnswering('127.0.0.1', 4),
      isPublicAddress: (literal: string): boolean =>
        literal === '127.0.0.1' || isPublicAddress(literal),
    };
    const guarded = createGuardedFetchWith(deps);
    const response = await guarded(`http://decide.invalid:${loop4.port}/decided`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(loop4.requests()).toContain('/decided');
  });

  it('refuses a 302 from the listener with the socket already recorded', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    loop4.setMode('redirect');
    try {
      await expectRefused(guarded(`http://127.0.0.1:${loop4.port}/redirect`), 'redirect', 302);
    } finally {
      loop4.setMode('ok');
    }
    expect(loop4.requests()).toContain('/redirect');
  });

  it('refuses a 2 MiB chunked body mid-stream', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    loop4.setMode('large');
    try {
      const response = await guarded(`http://127.0.0.1:${loop4.port}/large`);
      let refused: unknown;
      try {
        await response.arrayBuffer();
      } catch (error) {
        refused = error;
      }
      expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
      expect((refused as OutboundRequestRefusedError).reason).toBe('response-too-large');
    } finally {
      loop4.setMode('ok');
    }
    expect(loop4.requests()).toContain('/large');
  });

  it('rejects a self-signed TLS certificate — verification is on by default', async () => {
    const server = createTlsServer(
      {
        cert: readFileSync(tlsFixture('localhost-cert.pem')),
        key: readFileSync(tlsFixture('localhost-key.pem')),
      },
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('ok');
      },
    );
    // No host: binds `::` dual-stack, so both `localhost` answers (::1, 127.0.0.1) are reachable.
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port: 0 }, resolve);
    });
    const address = server.address();
    const port = address === null || typeof address === 'string' ? 0 : address.port;
    try {
      const guarded = createGuardedFetch({ trustedOrigins: [`https://localhost:${port}`] });
      let refused: unknown;
      try {
        await guarded(`https://localhost:${port}/tls`);
      } catch (error) {
        refused = error;
      }
      // The certificate is self-signed and the guard does not relax the
      // runtime's defaults: the handshake must fail with a certificate error.
      expect(refused, 'the self-signed certificate must be refused').toBeInstanceOf(Error);
      const carried = `${(refused as Error).message} ${(refused as { code?: string }).code ?? ''}`;
      expect(carried).toMatch(/certificate|TLS|SSL|self.?signed/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
