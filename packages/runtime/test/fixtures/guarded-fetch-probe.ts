/**
 * Child probe for the guarded fetch on Bun and Deno (plan M151 §6): the same
 * real-listener cases as `guarded-fetch-real.test.ts`, run in this process
 * against this runtime's own services. Prints one JSON line per case; the
 * parent test asserts each. Started by the parent with `deno run
 * --allow-net` (Deno needs net only — probe 5) or plain `bun`.
 *
 * The Deno host is a minimal fake because the child runs with `--allow-net`
 * alone: the real factory would snapshot `Deno.env`, which that permission
 * set does not grant. The guarded fetch reads nothing from the host, so the
 * fake carries the env snapshot only; the factory wiring and the real
 * `node:http` transport in this file are the real ones.
 *
 * @module
 */
import * as nodeHttp from 'node:http';
import type { Server } from 'node:http';
import process from 'node:process';
import { OutboundRequestRefusedError } from '@setu-ts/common';
import type { IDnsResolver } from '@setu-ts/common';
import { createBunRuntimeServices, createDenoRuntimeServices } from '../../src/index.ts';
import { isPublicAddress } from '../../src/adapters/shared/address-policy.ts';
import {
  createGuardedFetchWith,
  defaultGuardedFetchDependencies,
  formDataLowerBound,
} from '../../src/adapters/shared/guarded-fetch.ts';
import type { IGuardedLookup } from '../../src/adapters/shared/guarded-fetch.ts';

/** One JSON line on stdout. */
function emit(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** Starts a recording listener that answers `ok`, a 302, or a 2 MiB chunked body. */
async function startListener(host: '127.0.0.1' | '::1'): Promise<{
  readonly port: number;
  readonly requests: () => number;
  readonly setMode: (mode: 'ok' | 'redirect' | 'large') => void;
  readonly close: () => Promise<void>;
}> {
  let seen = 0;
  let mode: 'ok' | 'redirect' | 'large' = 'ok';
  const server: Server = nodeHttp.createServer((_request, response) => {
    seen += 1;
    if (mode === 'redirect') {
      response.writeHead(302, { location: 'http://example.com/' });
      response.end();
      return;
    }
    if (mode === 'large') {
      response.writeHead(200);
      response.write(Buffer.alloc(2 * 1024 * 1024, 0x61));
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
    requests: () => seen,
    setMode: (next: 'ok' | 'redirect' | 'large') => {
      mode = next;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** A lookup standing in for the name server, answering one address. */
function lookupAnswering(address: string, family: number): IGuardedLookup {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

const isDeno = typeof (globalThis as { Deno?: unknown }).Deno !== 'undefined';

// The Deno host is a fake ONLY because the child runs `--allow-net` alone;
// see the module doc. Everything the guarded fetch touches is real.
const denoHost = {
  build: { os: 'linux' },
  env: { toObject: () => ({}) },
  version: { deno: 'probe' },
  hostname: () => 'probe',
} as unknown as Parameters<typeof createDenoRuntimeServices>[0];

const services = isDeno
  ? createDenoRuntimeServices(denoHost, undefined, undefined, null)
  : createBunRuntimeServices();

emit({ case: 'wiring', member: typeof services.createGuardedFetch });
const guarded = services.createGuardedFetch!();

const loop4 = await startListener('127.0.0.1');
let lastFormContentType = '';
let lastFormBody = '';
let formConnections = 0;
const loop6 = await startListener('::1');

const pinnedResolver: IDnsResolver = {
  resolveHost: () => Promise.resolve(['10.0.0.1']),
  resolveSrv: () => Promise.resolve([]),
};
const withPinnedResolver = services.createGuardedFetch!({ resolver: pinnedResolver });
const withTrustedOrigin = services.createGuardedFetch!({
  trustedOrigins: [`http://127.0.0.1:${loop4.port}`],
});

/** One refused case: prints the refusal and the requests the listener saw. */
async function expectRefused(
  name: string,
  fetch: (url: string) => Promise<Response>,
  url: string,
): Promise<void> {
  const before = url.includes(`:${loop6.port}`) ? loop6.requests() : loop4.requests();
  let refused: unknown;
  try {
    await fetch(url);
  } catch (error) {
    refused = error;
  }
  const after = url.includes(`:${loop6.port}`) ? loop6.requests() : loop4.requests();
  const refusal = refused instanceof OutboundRequestRefusedError ? refused : undefined;
  emit({
    case: name,
    refused: refusal !== undefined,
    reason: refusal === undefined ? undefined : refusal.reason,
    status: refusal === undefined ? undefined : refusal.status,
    saw: after - before,
  });
}

await expectRefused('localhost', guarded, `http://localhost:${loop4.port}/`);
await expectRefused('127.0.0.1', guarded, `http://127.0.0.1:${loop4.port}/`);
await expectRefused('127.1', guarded, `http://127.1:${loop4.port}/`);
await expectRefused('0177.0.0.1', guarded, `http://0177.0.0.1:${loop4.port}/`);
await expectRefused('0x7f.1', guarded, `http://0x7f.1:${loop4.port}/`);
await expectRefused('2130706433', guarded, `http://2130706433:${loop4.port}/`);
await expectRefused('ipv6-loopback', guarded, `http://[::1]:${loop6.port}/`);
await expectRefused('mapped-loopback', guarded, `http://[::ffff:127.0.0.1]:${loop4.port}/`);
await expectRefused(
  'pinned-to-10.0.0.1',
  withPinnedResolver,
  `http://internal.invalid:${loop4.port}/`,
);

// Positive control: the trusted origin reaches the listener.
{
  const response = await withTrustedOrigin(`http://127.0.0.1:${loop4.port}/trusted`);
  const body = await response.text();
  emit({
    case: 'trusted-origin',
    reached: response.status === 200 && body === 'ok',
    saw: loop4.requests() > 0,
  });
}

// Positive control: a classifier that calls 127.0.0.1 public reaches the
// listener through the default transport — the ADDRESS check refused the
// refusals above, not the network.
{
  const deps = {
    ...defaultGuardedFetchDependencies(),
    lookup: lookupAnswering('127.0.0.1', 4),
    isPublicAddress: (literal: string): boolean =>
      literal === '127.0.0.1' || isPublicAddress(literal),
  };
  const seam = createGuardedFetchWith(deps);
  const response = await seam(`http://decide.invalid:${loop4.port}/decided`);
  const body = await response.text();
  emit({ case: 'decided-public', reached: response.status === 200 && body === 'ok' });
}

// A request body that never ends is stopped at the bound: nothing is sent.
const withHangBound = services.createGuardedFetch!({
  trustedOrigins: [`http://127.0.0.1:${loop4.port}`],
  timeoutMs: 300,
});
{
  const before = loop4.requests();
  const neverBody = new ReadableStream<Uint8Array>({
    start() {
      // Never enqueues, never closes.
    },
  });
  let rejection: unknown;
  try {
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: neverBody,
      duplex: 'half',
    };
    await withHangBound(`http://127.0.0.1:${loop4.port}/never-ends`, init);
  } catch (error) {
    rejection = error;
  }
  emit({
    case: 'endless-body',
    timedOut: (rejection as { name?: string } | undefined)?.name === 'TimeoutError',
    saw: loop4.requests() - before,
  });
}

// A request body whose pull enqueues synchronously cannot starve the bound:
// the drain yields to the timer queue, so the timeout still fires.
const withSyncPullBound = services.createGuardedFetch!({
  trustedOrigins: [`http://127.0.0.1:${loop4.port}`],
  timeoutMs: 1000,
  maxRequestBytes: 1_073_741_824,
});
{
  const before = loop4.requests();
  // 64-byte chunks: the request cap stays out of reach inside the bound, so
  // the time rule is what settles the call.
  const syncPullBody = new ReadableStream<Uint8Array>({
    pull(controller2) {
      controller2.enqueue(new Uint8Array(64));
    },
  });
  let rejection: unknown;
  try {
    // `duplex` is required by undici for a stream body; the DOM types omit it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: syncPullBody,
      duplex: 'half',
    };
    await withSyncPullBound(`http://127.0.0.1:${loop4.port}/sync-pull`, init);
  } catch (error) {
    rejection = error;
  }
  emit({
    case: 'sync-pull-body',
    timedOut: (rejection as { name?: string } | undefined)?.name === 'TimeoutError',
    saw: loop4.requests() - before,
  });
}

// A URL the parser refuses is rejected with fixed text carrying nothing of
// the input.
{
  const before = loop4.requests();
  let rejection: unknown;
  try {
    await guarded('http://u:pw@host:99999/p?q=s');
  } catch (error) {
    rejection = error;
  }
  const message = (rejection as { message?: string } | undefined)?.message ?? '';
  emit({
    case: 'invalid-url',
    typeError: (rejection as { name?: string } | undefined)?.name === 'TypeError',
    clean: message === 'Invalid URL' && !JSON.stringify(rejection).includes('q=s'),
    saw: loop4.requests() - before,
  });
}

// A one-mebibyte body of 64-byte chunks buffers whole, well inside the
// bound: the slice yield does not slow a many-chunk body to a crawl.
{
  const before = loop4.requests();
  let produced = 0;
  const manyChunks = new ReadableStream<Uint8Array>({
    pull(controller2) {
      if (produced < 16_384) {
        controller2.enqueue(new Uint8Array(64));
        produced += 1;
        return;
      }
      controller2.close();
    },
  });
  // `duplex` is required by undici for a stream body; the DOM types omit it.
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    body: manyChunks,
    duplex: 'half',
  };
  const response = await withTrustedOrigin(`http://127.0.0.1:${loop4.port}/many-chunks`, init);
  const body = await response.text();
  emit({
    case: 'many-chunk-body',
    sent: response.status === 200 && body === 'ok',
    saw: loop4.requests() - before,
  });
}

// A FormData body is sized up front and sent as one buffered multipart body
// (over the cap it is refused before anything is constructed). The requests
// land on a listener that records the REQUEST's content type.
const formServer = nodeHttp.createServer((request, response) => {
  lastFormContentType = request.headers['content-type'] ?? '';
  formConnections += 1;
  const received: Buffer[] = [];
  request.on('data', (chunk: Buffer) => received.push(chunk));
  request.on('end', () => {
    lastFormBody = Buffer.concat(received).toString('latin1');
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
});
await new Promise<void>((resolve, reject) => {
  formServer.once('error', reject);
  formServer.listen({ host: '127.0.0.1', port: 0 }, resolve);
});
const formAddress = formServer.address();
const formPort = formAddress === null || typeof formAddress === 'string' ? 0 : formAddress.port;
const withFormTrusted = services.createGuardedFetch!({
  trustedOrigins: [`http://127.0.0.1:${formPort}`],
});
const withFormOverCap = services.createGuardedFetch!({
  trustedOrigins: [`http://127.0.0.1:${formPort}`],
  maxRequestBytes: 1024,
});
{
  const before = formConnections;
  const under = new FormData();
  under.set('note', 'hello');
  const underResponse = await withFormTrusted(`http://127.0.0.1:${formPort}/form`, {
    method: 'POST',
    body: under,
  });
  const underBody = await underResponse.text();
  emit({
    case: 'form-data-under',
    sent: underResponse.status === 200 && underBody === 'ok',
    multipart: /^multipart\/form-data;\s*boundary=/.test(lastFormContentType),
    saw: formConnections - before,
  });
}
{
  // A caller-set content type loses to the generated one: the boundary the
  // receiver is told must be the one the encoded parts use.
  const before = formConnections;
  const typed = new FormData();
  typed.set('note', 'hello');
  const typedResponse = await withFormTrusted(`http://127.0.0.1:${formPort}/form`, {
    method: 'POST',
    body: typed,
    headers: { 'content-type': 'multipart/form-data; boundary=WRONG' },
  });
  await typedResponse.text();
  const boundary = /boundary=(.+)$/.exec(lastFormContentType)?.[1] ?? 'WRONG';
  emit({
    case: 'form-data-caller-type',
    generated: boundary !== 'WRONG' && lastFormBody.includes(`--${boundary}--`),
    saw: formConnections - before,
  });
}
{
  const before = formConnections;
  const over = new FormData();
  over.set('file', new File([new Uint8Array(2048).map((_, i) => i % 255)], 'big.bin'));
  let rejection: unknown;
  try {
    await withFormOverCap(`http://127.0.0.1:${formPort}/form`, { method: 'POST', body: over });
  } catch (error) {
    rejection = error;
  }
  const reason = (rejection as { reason?: string } | undefined)?.reason;
  emit({
    case: 'form-data-over',
    refused: reason === 'request-too-large',
    saw: formConnections - before,
  });
}
/** The refusal reason of a guarded-fetch rejection, or what else it was. */
function refusalReasonOf(error: unknown): string {
  if (error instanceof OutboundRequestRefusedError) return error.reason;
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
{
  // The up-front estimate is a lower bound: a cap set to a form's exact
  // encoded size must send it, and one byte less must refuse it before any
  // connection. String parts only: on Deno their framing and the closing line
  // encode at exactly the estimate (a file part adds 13 bytes there), so an
  // over-estimate in either constant refuses a form that fits and fails here.
  const exactForm = (): FormData => {
    const form = new FormData();
    form.set('a', '');
    form.set('b', 'x');
    return form;
  };
  const encoded = (await new Response(exactForm()).arrayBuffer()).byteLength;
  const atCap = services.createGuardedFetch!({
    trustedOrigins: [`http://127.0.0.1:${formPort}`],
    maxRequestBytes: encoded,
  });
  const belowCap = services.createGuardedFetch!({
    trustedOrigins: [`http://127.0.0.1:${formPort}`],
    maxRequestBytes: encoded - 1,
  });
  const before = formConnections;
  lastFormBody = '';
  // An over-estimate refuses this send: report it as a value, not a crash.
  let atStatus = 0;
  let atReason: string | undefined;
  try {
    const atResponse = await atCap(`http://127.0.0.1:${formPort}/form`, {
      method: 'POST',
      body: exactForm(),
    });
    await atResponse.text();
    atStatus = atResponse.status;
  } catch (error) {
    atReason = refusalReasonOf(error);
  }
  const receivedBytes = Buffer.byteLength(lastFormBody, 'latin1');
  const sawAt = formConnections - before;
  let belowReason: string | undefined;
  try {
    await belowCap(`http://127.0.0.1:${formPort}/form`, { method: 'POST', body: exactForm() });
  } catch (error) {
    belowReason = refusalReasonOf(error);
  }
  emit({
    case: 'form-data-exact-cap',
    sent: atStatus === 200,
    atReason,
    received: receivedBytes === encoded,
    sawAt,
    belowRefused: belowReason === 'request-too-large',
    sawBelow: formConnections - before - sawAt,
    estimate: formDataLowerBound(exactForm()),
    encoded,
  });
}
formServer.close();

// A 302 from the listener is refused, status carried.
loop4.setMode('redirect');
await expectRefused('redirect-302', withTrustedOrigin, `http://127.0.0.1:${loop4.port}/redirect`);
loop4.setMode('ok');

// A 2 MiB chunked body is refused mid-stream.
loop4.setMode('large');
{
  const response = await withTrustedOrigin(`http://127.0.0.1:${loop4.port}/large`);
  let refused: unknown;
  try {
    await response.arrayBuffer();
  } catch (error) {
    refused = error;
  }
  emit({
    case: 'two-mib-body',
    refused: refused instanceof OutboundRequestRefusedError,
    reason: refused instanceof OutboundRequestRefusedError ? refused.reason : undefined,
  });
}
loop4.setMode('ok');

await loop4.close();
await loop6.close();

// The public positive control, only when the parent passes a URL: one real
// HTTPS call over the real lookup and this runtime's own TLS verification,
// with the environment proxy still pointing at a closed port.
const publicUrl = process.argv[2];
if (publicUrl !== undefined && publicUrl !== '') {
  const response = await guarded(publicUrl);
  const text = await response.text();
  emit({ case: 'public-https', status: response.status, nonEmpty: text !== '' });
}

emit({ case: 'done', listeners: 'closed' });
