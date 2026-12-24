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
import * as net from 'node:net';
import diagnosticsChannel from 'node:diagnostics_channel';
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
type ListenerMode = 'ok' | 'redirect' | 'large' | 'head-large' | 'not-modified-large';

/** The bytes the 'large' mode streams, with no declared length: chunked. */
const LARGE_BODY_BYTES = 2 * 1024 * 1024;

/** Starts a recording `node:http` listener on the given loopback host. */
async function startListener(host: '127.0.0.1' | '::1'): Promise<{
  readonly port: number;
  readonly requests: () => readonly string[];
  readonly encodings: () => readonly (string | undefined)[];
  readonly setMode: (mode: ListenerMode) => void;
  readonly close: () => Promise<void>;
}> {
  const seen: string[] = [];
  const encodings: (string | undefined)[] = [];
  let mode: ListenerMode = 'ok';
  const server: Server = createServer((request, response) => {
    seen.push(request.url ?? '');
    encodings.push(request.headers['accept-encoding']);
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
    if (mode === 'head-large' && request.method === 'HEAD') {
      // RFC 9110 §8.6: a HEAD response may state the length of the
      // representation it did not send.
      response.writeHead(200, { 'content-length': '5242880' });
      response.end();
      return;
    }
    if (mode === 'not-modified-large') {
      response.writeHead(304, { 'content-length': '5000000' });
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
    encodings: () => [...encodings],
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

/** Starts a raw TCP server that writes one canned response per connection. */
async function startRawServer(rawResponse: string): Promise<{
  readonly port: number;
  readonly sawClose: () => boolean;
  readonly close: () => Promise<void>;
}> {
  let closed = false;
  const server = net.createServer((socket) => {
    socket.write(rawResponse);
    // Flowing mode, so the socket's `close` fires when the guard destroys it.
    socket.resume();
    socket.on('close', () => {
      closed = true;
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, resolve);
  });
  const address = server.address();
  return {
    port: address === null || typeof address === 'string' ? 0 : address.port,
    sawClose: () => closed,
    close: () => new Promise((resolve) => server.close(() => resolve())),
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

  it('gives every request its own agent options, so changing one cannot proxy the next', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    const agents: Array<{ options: { proxyEnv?: Record<string, string> } }> = [];
    const onStart = (message: unknown): void => {
      const { request } = message as { request: { agent: (typeof agents)[number] } };
      agents.push(request.agent);
    };
    diagnosticsChannel.subscribe('http.client.request.start', onStart);
    try {
      await (await guarded(`http://127.0.0.1:${loop4.port}/agent-1`)).text();
      // In-process code that reached the first request's agent points its
      // proxy settings at a closed port.
      const first = agents[0]!;
      expect(first.options.proxyEnv).toEqual({});
      first.options.proxyEnv!['HTTP_PROXY'] = 'http://127.0.0.1:9';
      first.options.proxyEnv!['http_proxy'] = 'http://127.0.0.1:9';
      const response = await guarded(`http://127.0.0.1:${loop4.port}/agent-2`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
    } finally {
      diagnosticsChannel.unsubscribe('http.client.request.start', onStart);
      // Undo the write: if the options are ever shared again, this test fails
      // alone instead of proxying every later request in the file.
      const written = agents[0]?.options.proxyEnv;
      if (written !== undefined) {
        delete written['HTTP_PROXY'];
        delete written['http_proxy'];
      }
    }
    expect(agents).toHaveLength(2);
    expect(agents[1]).not.toBe(agents[0]);
    // The cleanup above emptied the first agent's object, so a shared object
    // would also read `{}` here: identity is what proves the options differ.
    expect(agents[1]!.options.proxyEnv).not.toBe(agents[0]!.options.proxyEnv);
    expect(agents[1]!.options.proxyEnv).toEqual({});
    expect(loop4.requests()).toContain('/agent-2');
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
      // A network failure rejects as plain `fetch` rejects one — a TypeError
      // wrapping the runtime's error — so the certificate diagnostic is on the
      // cause, not on the rejection itself.
      expect(refused, 'the self-signed certificate must be refused').toBeInstanceOf(TypeError);
      expect((refused as Error).message).toBe('fetch failed');
      const cause = (refused as { cause?: { message?: string; code?: string } }).cause;
      expect(cause).toBeInstanceOf(Error);
      const carried = `${cause?.message ?? ''} ${cause?.code ?? ''}`;
      expect(carried).toMatch(/certificate|TLS|SSL|self.?signed/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each([
    ['a status outside 200–599', 'HTTP/1.1 600 Weird\r\nContent-Length: 0\r\n\r\n'],
    [
      'a control byte in the reason phrase',
      'HTTP/1.1 200 Bad\x01Reason\r\nContent-Length: 0\r\n\r\n',
    ],
  ])('rejects %s with a TypeError and destroys the socket', async (_name, raw) => {
    const rawServer = await startRawServer(raw);
    try {
      const guarded = createGuardedFetch({
        trustedOrigins: [`http://127.0.0.1:${rawServer.port}`],
      });
      let refused: unknown;
      try {
        await guarded(`http://127.0.0.1:${rawServer.port}/raw`);
      } catch (error) {
        refused = error;
      }
      // The endpoint answered invalidly — not a refusal, and the same
      // TypeError shape fetch produces for such a response.
      expect(refused).toBeInstanceOf(TypeError);
      expect((refused as Error).message).toContain('not a valid HTTP response');
      // The guard did not merely clear its timer: the socket is destroyed.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rawServer.sawClose()).toBe(true);
    } finally {
      await rawServer.close();
    }
  });

  it('resolves a HEAD whose declared length exceeds the cap — it has no body', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    loop4.setMode('head-large');
    try {
      const response = await guarded(`http://127.0.0.1:${loop4.port}/large-head`, {
        method: 'HEAD',
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe('5242880');
      expect(await response.text()).toBe('');
    } finally {
      loop4.setMode('ok');
    }
  });

  it('resolves a 304 that carries a five-megabyte Content-Length', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    loop4.setMode('not-modified-large');
    try {
      const response = await guarded(`http://127.0.0.1:${loop4.port}/not-modified`);
      expect(response.status).toBe(304);
      expect(response.headers.get('content-length')).toBe('5000000');
      expect(response.body).toBeNull();
    } finally {
      loop4.setMode('ok');
    }
  });

  it('does not forward a caller accept-encoding — the guard reads identity', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    const response = await guarded(`http://127.0.0.1:${loop4.port}/encoded`, {
      headers: { 'accept-encoding': 'gzip' },
    });
    expect(response.status).toBe(200);
    await response.text();
    // This test's request carries no accept-encoding to the server — and no
    // request in this suite ever did (the header is never forwarded).
    const encodings = loop4.encodings();
    expect(encodings.at(-1)).toBeUndefined();
    expect(encodings).not.toContain('gzip');
  });

  it('stops at the bound on a body that never ends — the listener receives no request', async () => {
    const guarded = createGuardedFetch({
      trustedOrigins: [`http://127.0.0.1:${loop4.port}`],
      timeoutMs: 300,
    });
    const before = loop4.requests().length;
    const neverBody = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueues, never closes: the buffering cannot finish on its own.
      },
    });
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: neverBody,
      duplex: 'half',
    };
    // The bound (300 ms) must win long before the suite's 1.5 s ceiling.
    await expect(guarded(`http://127.0.0.1:${loop4.port}/never-ends`, init)).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(loop4.requests().length).toBe(before);
  }, 1_500);

  it('refuses credentials in a request URL, naming only the origin', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    const before = loop4.requests().length;
    let refused: unknown;
    try {
      await guarded(`http://canary-user:canary-pass@127.0.0.1:${loop4.port}/secret?token=hunter2`);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
    expect((refused as OutboundRequestRefusedError).reason).toBe('credentials');
    const rendered = `${(refused as Error).message} ${JSON.stringify(refused)}`;
    expect(rendered).not.toContain('canary-user');
    expect(rendered).not.toContain('canary-pass');
    expect(rendered).not.toContain('/secret');
    expect(rendered).not.toContain('hunter2');
    expect(loop4.requests().length).toBe(before);
  });

  it('sends an under-cap FormData with a multipart content type the receiver parses', async () => {
    let contentType = '';
    let bodyBytes = 0;
    const server = createServer((request, response) => {
      contentType = request.headers['content-type'] ?? '';
      request.on('data', (chunk: Buffer) => {
        bodyBytes += chunk.byteLength;
      });
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('ok');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0 }, resolve);
    });
    const serverAddress = server.address();
    const serverPort =
      serverAddress === null || typeof serverAddress === 'string' ? 0 : serverAddress.port;
    try {
      const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${serverPort}`] });
      const form = new FormData();
      form.set('note', 'hello');
      const response = await guarded(`http://127.0.0.1:${serverPort}/form`, {
        method: 'POST',
        body: form,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
      // The receiver parsed a real multipart payload: the generated boundary
      // content type, and the encoded parts framed with it on the wire.
      expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
      const boundary = /boundary=(.+)$/.exec(contentType)?.[1] ?? '';
      expect(boundary.length).toBeGreaterThan(0);
      expect(bodyBytes).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses an over-cap FormData before any connection', async () => {
    const guarded = createGuardedFetch({ trustedOrigins: [`http://127.0.0.1:${loop4.port}`] });
    const before = loop4.requests().length;
    const oversized = new FormData();
    oversized.set('file', new File([new Uint8Array(1_048_577).map((_, i) => i % 255)], 'big.bin'));
    let refused: unknown;
    try {
      await guarded(`http://127.0.0.1:${loop4.port}/form`, { method: 'POST', body: oversized });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(OutboundRequestRefusedError);
    expect((refused as OutboundRequestRefusedError).reason).toBe('request-too-large');
    expect(loop4.requests().length).toBe(before);
  });
});
