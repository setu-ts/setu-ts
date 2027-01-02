/**
 * `bodyStream()` on a served request: which bound applies, and how it shares
 * the body with the buffered readers.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IRequest } from '@setu-ts/common';

import { RequestBodyReadError, RequestBodyTooLargeError } from '../../src/index.ts';
import {
  bodyReceived,
  mapWebRequestToFrameworkRequest,
} from '../../src/adapters/shared/fetch-mapping.ts';

const post = (body: BodyInit | null = 'hello'): Request =>
  new Request('http://a.test/', { method: 'POST', body });

const textOf = (stream: ReadableStream<Uint8Array>): Promise<string> => new Response(stream).text();

/** Reads a stream and returns the error itself, which `Response` may replace. */
async function failureOf(stream: ReadableStream<Uint8Array>): Promise<unknown> {
  const reader = stream.getReader();
  try {
    while (!(await reader.read()).done);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('bodyStream()', () => {
  it.each<[string, number | undefined, number | undefined, 'served' | string]>([
    ['no bound at all', undefined, undefined, 'served'],
    ['the server’s bound, met', 5, undefined, 'served'],
    ['the server’s bound, passed', 4, undefined, 'RuntimePlugin({ maxBodyBytes })'],
    ['a call above the server’s bound', 2, 5, 'served'],
    ['a call below the server’s bound', 100, 4, 'maxBytes'],
    ['a call for no byte', undefined, 0, 'maxBytes'],
  ])('%s', async (_name, maxBodyBytes, maxBytes, outcome) => {
    const request = mapWebRequestToFrameworkRequest(post(), maxBodyBytes);
    const stream = request.bodyStream!(maxBytes === undefined ? undefined : { maxBytes });
    if (outcome === 'served') {
      expect(await textOf(stream)).toBe('hello');
      expect(bodyReceived(request)).toBe(true);
    } else {
      const error = await failureOf(stream);
      expect(error).toBeInstanceOf(RequestBodyTooLargeError);
      expect((error as Error).message).toContain(`(${outcome})`);
      expect(bodyReceived(request)).toBe(false);
    }
  });

  it('gives an empty stream for a request without a body', async () => {
    const get = mapWebRequestToFrameworkRequest(new Request('http://a.test/'));
    expect(await textOf(get.bodyStream!({ maxBytes: 0 }))).toBe('');
    expect(await textOf(mapWebRequestToFrameworkRequest(post(null)).bodyStream!())).toBe('');
  });

  it('refuses a bad bound at the call, and leaves the body readable', async () => {
    const request = mapWebRequestToFrameworkRequest(post());
    expect(() => request.bodyStream!({ maxBytes: -1 })).toThrow(RangeError);
    expect(await request.text()).toBe('hello');
  });

  it.each<[string, (request: IRequest) => Promise<unknown>]>([
    ['bytes', (request) => request.bytes()],
    ['text', (request) => request.text()],
    ['json', (request) => request.json()],
    ['formData', (request) => request.formData!()],
  ])('gives the bytes %s() has read, as often as asked', async (_name, read) => {
    const request = mapWebRequestToFrameworkRequest(post('"hello"'));
    await read(request).catch(() => {});
    expect(await textOf(request.bodyStream!())).toBe('"hello"');
    expect(await textOf(request.bodyStream!())).toBe('"hello"');
    expect(await failureOf(request.bodyStream!({ maxBytes: 3 }))).toBeInstanceOf(
      RequestBodyTooLargeError,
    );
    expect(await request.text()).toBe('"hello"');
  });

  it('refuses every read after the stream', async () => {
    const request = mapWebRequestToFrameworkRequest(post());
    const stream = request.bodyStream!();
    expect(() => request.bodyStream!()).toThrow('already taken with bodyStream()');
    for (const read of ['bytes', 'text', 'json', 'formData'] as const) {
      await expect(request[read]!()).rejects.toThrow('already taken with bodyStream()');
    }
    expect(await textOf(stream)).toBe('hello');
  });

  it('reports a client that left as a client fault', async () => {
    const broken = new ReadableStream<Uint8Array>({
      start: (controller) => controller.error(new Error('reset')),
    });
    const request = mapWebRequestToFrameworkRequest(
      new Request('http://a.test/', {
        method: 'POST',
        body: broken,
        duplex: 'half',
      } as RequestInit),
    );
    expect(await failureOf(request.bodyStream!())).toBeInstanceOf(RequestBodyReadError);
  });

  it('survives stopping a FormData body made in this process', async () => {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(300_000)]), 'a.bin');
    expect(
      await failureOf(mapWebRequestToFrameworkRequest(post(form)).bodyStream!({ maxBytes: 10 })),
    ).toBeInstanceOf(RequestBodyTooLargeError);
    const reader = mapWebRequestToFrameworkRequest(post(form)).bodyStream!().getReader();
    await reader.read();
    await reader.cancel();
    // Node's FormData source enqueues once more; a cancelled one would throw.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

describe('bodyStream() where the platform has FixedLengthStream', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Records the length each stream was built with. */
  const stubFixedLength = (): number[] => {
    const lengths: number[] = [];
    vi.stubGlobal(
      'FixedLengthStream',
      class extends TransformStream<Uint8Array, Uint8Array> {
        constructor(length: number) {
          super();
          lengths.push(length);
        }
      },
    );
    return lengths;
  };
  const declaring = (length?: string): IRequest =>
    mapWebRequestToFrameworkRequest(
      new Request('http://a.test/', {
        method: 'POST',
        body: 'hello',
        ...(length === undefined ? {} : { headers: { 'content-length': length } }),
      }),
    );

  it('keeps the declared length, also after a buffered read', async () => {
    const lengths = stubFixedLength();
    expect(await textOf(declaring('5').bodyStream!())).toBe('hello');
    const read = declaring('5');
    await read.text();
    expect(await textOf(read.bodyStream!())).toBe('hello');
    expect(lengths).toEqual([5, 5]);
  });

  it('refuses a declared length above the bound before creating a fixed-length stream', () => {
    const lengths = stubFixedLength();
    expect(() => declaring('5').bodyStream!({ maxBytes: 4 })).toThrow(RequestBodyTooLargeError);
    expect(lengths).toEqual([]);
  });

  it('reports an invalid bound before comparing the declared length', () => {
    const lengths = stubFixedLength();
    expect(() => declaring('5').bodyStream!({ maxBytes: -1 })).toThrow(RangeError);
    expect(lengths).toEqual([]);
  });

  it.each([undefined, 'five', '-1'])('leaves a stream without a length for %s', async (length) => {
    const lengths = stubFixedLength();
    expect(await textOf(declaring(length).bodyStream!())).toBe('hello');
    expect(lengths).toEqual([]);
  });
});
