/**
 * Which responses close their connection during the drain, as a rule and
 * through each adapter. The wire is proven in
 * `test/integration/drain-connections.test.ts`.
 *
 * @module
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNPROCESSED_HEADER } from '@setu-ts/common';
import type { IRequest, IResponse, ResponseSnapshot } from '@setu-ts/common';

import { BunHttpAdapter, DenoHttpAdapter } from '../../src/index.ts';
import type { BunServeHost, DenoServeHost } from '../../src/index.ts';
import { NodeHttpServerHandle } from '../../src/adapters/node/node-http-adapter.ts';
import type { NodeFetchEnv } from '../../src/adapters/node/node-http-adapter.ts';
import { closesWithResponse } from '../../src/adapters/shared/drain-connection.ts';
import {
  bodyReceived,
  mapWebRequestToFrameworkRequest,
} from '../../src/adapters/shared/fetch-mapping.ts';

const ANSWER: ResponseSnapshot = {
  streaming: false,
  status: 200,
  headers: new Headers(),
  body: 'ok',
};
const REFUSAL: ResponseSnapshot = {
  ...ANSWER,
  status: 503,
  headers: new Headers({ [UNPROCESSED_HEADER]: 'shutdown' }),
};
const respond = (snapshot: ResponseSnapshot) => (): IResponse =>
  ({ snapshot: () => snapshot }) as unknown as IResponse;

/** A request whose reader settles when the test says so. */
function reader(): { request: IRequest; settle: (error?: Error) => void; reads: () => number } {
  let reads = 0;
  let settle!: (error?: Error) => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      settle = (error) => (error === undefined ? controller.close() : controller.error(error));
    },
  });
  const request = { bodyStream: () => (reads++, body) } as unknown as IRequest;
  return { request, settle, reads: () => reads };
}

describe('closesWithResponse', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each<[string, unknown, unknown, boolean, ResponseSnapshot, boolean]>([
    ['no body', undefined, undefined, false, ANSWER, true],
    ['no body, as Bun reports it', null, null, false, ANSWER, true],
    ['an empty body', undefined, '0', false, ANSWER, true],
    ['a body that has arrived', undefined, '5', true, ANSWER, true],
    ['a chunked body that has arrived', 'chunked', undefined, true, ANSWER, true],
    ['a body still arriving', undefined, '5', false, ANSWER, false],
    ['a chunked body still arriving', 'chunked', undefined, false, ANSWER, false],
    ['a refused chunked body', 'chunked', undefined, false, REFUSAL, false],
    ['a refused body over 64 KiB', undefined, '65537', false, REFUSAL, false],
    ['a length that is no number', undefined, 'x', false, REFUSAL, false],
  ])('%s', (_name, transferEncoding, contentLength, arrived, snapshot, expected) => {
    const { request, reads } = reader();
    const body = { transferEncoding, contentLength, received: () => arrived };
    expect(closesWithResponse(body, request, snapshot)).toBe(expected);
    expect(reads()).toBe(0);
  });

  it('reads a refused body of 64 KiB, and closes once it has arrived', async () => {
    const { request, settle } = reader();
    let arrived = false;
    const body = {
      transferEncoding: undefined,
      contentLength: '65536',
      received: () => arrived,
    };
    const closes = closesWithResponse(body, request, REFUSAL);
    arrived = true;
    settle();
    expect(await closes).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the connection when that body was already taken', async () => {
    const request = {
      bodyStream: () => {
        throw new TypeError('locked');
      },
    } as unknown as IRequest;
    const body = { transferEncoding: undefined, contentLength: '5', received: () => false };
    expect(await closesWithResponse(body, request, REFUSAL)).toBe(false);
  });

  it.each(['never comes', 'fails'])('keeps the connection when that body %s', async (how) => {
    const { request, settle } = reader();
    const body = { transferEncoding: undefined, contentLength: '5', received: () => false };
    const closes = closesWithResponse(body, request, REFUSAL);
    if (how === 'fails') settle(new Error('reset'));
    else await vi.advanceTimersByTimeAsync(250);
    expect(await closes).toBe(false);
  });
});

describe('bodyReceived', () => {
  const post = (): Request => new Request('http://a.test/', { method: 'POST', body: 'hello' });

  it.each([undefined, 100])('is true once a reader has the whole body (limit %s)', async (max) => {
    const request = mapWebRequestToFrameworkRequest(post(), max);
    expect(bodyReceived(request)).toBe(false);
    await request.text();
    expect(bodyReceived(request)).toBe(true);
  });

  it('stays false for a body over the limit, and for a foreign request', async () => {
    const request = mapWebRequestToFrameworkRequest(post(), 2);
    await expect(request.text()).rejects.toThrow();
    expect(bodyReceived(request)).toBe(false);
    expect(bodyReceived({} as IRequest)).toBe(false);
  });
});

describe('the adapters', () => {
  const post = (): Request =>
    new Request('http://a.test/', {
      method: 'POST',
      headers: { 'content-length': '5' },
      body: 'hello',
    });

  it('Bun: closes from the drain on, reading a refused body first', async () => {
    let serve!: Parameters<BunServeHost['serve']>[0];
    const server = { stop: () => {} };
    const adapter = new BunHttpAdapter({
      serve: (options) => ((serve = options), server),
    } as BunServeHost);
    const connection = async (request: Request): Promise<string | null> =>
      (await serve.fetch(request, server))!.headers.get('connection');
    adapter.setHandler(respond(ANSWER));
    const handle = await adapter.listen(0);
    expect(await connection(new Request('http://a.test/'))).toBeNull();
    adapter.beginDrain(handle);
    expect(await connection(new Request('http://a.test/'))).toBe('close');
    expect(await connection(post())).toBeNull();
    adapter.setHandler(respond(REFUSAL));
    expect(await connection(post())).toBe('close');
    // Bun has no body to read for some methods, such as GET, even when one is declared.
    const declared = { 'content-length': '5' };
    for (const method of ['GET', 'HEAD', 'DELETE']) {
      const request = new Request('http://a.test/', { method, headers: declared });
      expect(await connection(request)).toBeNull();
    }
    // A request refused for its host never reaches the handler.
    const bad = { host: 'a/b' };
    expect(await connection(new Request('http://a.test/', { headers: bad }))).toBe('close');
    const arriving = { headers: { ...bad, ...declared } };
    expect(await connection(new Request('http://a.test/', arriving))).toBeNull();
    expect(() => adapter.beginDrain({})).toThrow('Invalid server handle for BunHttpAdapter');
  });

  it('Deno: asks the client to close from the drain on, never an in-process caller', async () => {
    let serve!: Parameters<DenoServeHost['serve']>[0];
    const adapter = new DenoHttpAdapter({
      serve: (options) => ((serve = options), { shutdown: () => Promise.resolve() }),
    });
    const connection = async (request = post()): Promise<string | null> =>
      (await serve.fetch(request, {})).headers.get('connection');
    const bad = (): Request => new Request('http://a.test/', { headers: { host: 'a/b' } });
    adapter.setHandler(respond(ANSWER));
    const handle = await adapter.listen(0);
    expect(await connection()).toBeNull();
    expect(await connection(bad())).toBeNull();
    adapter.beginDrain(handle);
    expect(await connection()).toBe('close');
    expect(await connection(bad())).toBe('close');
    expect((await adapter.fetch(post())).headers.get('connection')).toBeNull();
    expect(() => adapter.beginDrain({})).toThrow('Invalid server handle for DenoHttpAdapter');
  });

  it('Node: ends keep-alive from the drain on, and leaves HTTP/2 to GOAWAY', async () => {
    const handle = new NodeHttpServerHandle();
    const keepsAlive = async (
      snapshot: ResponseSnapshot,
      incoming: NonNullable<NodeFetchEnv['incoming']>,
    ): Promise<boolean> => {
      handle.setHandler(respond(snapshot));
      const outgoing = { writeHead: () => undefined, shouldKeepAlive: true };
      const response = await handle.createFetchHandler()(post(), { incoming, outgoing });
      expect(response.status).toBe(snapshot.status);
      return outgoing.shouldKeepAlive;
    };
    const arrived = { complete: true, headers: { 'content-length': '5' } };
    const arriving = { complete: false, headers: { 'content-length': '5' } };
    expect(await keepsAlive(ANSWER, arrived)).toBe(true);
    handle.beginDrain();
    expect(await keepsAlive(ANSWER, arrived)).toBe(false);
    expect(await keepsAlive(ANSWER, arriving)).toBe(true);
    expect(await keepsAlive(ANSWER, { ...arrived, stream: {} })).toBe(true);
    // The refused body is read, but Node has not seen its end.
    expect(await keepsAlive(REFUSAL, arriving)).toBe(true);
    let reads = 0;
    const arrives = {
      headers: arriving.headers,
      get complete() {
        return reads++ > 0;
      },
    };
    expect(await keepsAlive(REFUSAL, arrives)).toBe(false);
    // A request refused for its host never reaches the handler.
    const bad = { status: 400 } as ResponseSnapshot;
    const rawHeaders = ['Host', 'a/b'];
    expect(await keepsAlive(bad, { ...arrived, rawHeaders })).toBe(false);
    expect(await keepsAlive(bad, { ...arriving, rawHeaders })).toBe(true);
    expect(await keepsAlive(bad, { ...arrived, rawHeaders, stream: {} })).toBe(true);
  });
});
