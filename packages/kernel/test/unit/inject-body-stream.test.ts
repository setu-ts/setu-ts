/**
 * `bodyStream()` on the kernel's two in-process requests: `inject()` and
 * `dispatch()`. They know no server bound, so only `maxBytes` applies.
 *
 * @module
 */
import process from 'node:process';
import { describe, expect, it } from 'vitest';
import { RequestBodyTooLargeError } from '@setu-ts/common';
import type { IRequest } from '@setu-ts/common';

import { DispatchedRequest } from '../../src/application/dispatched-request.ts';
import { InjectedRequest } from '../../src/application/inject-body.ts';

const URL_ = 'http://a.test/';
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (stream: ReadableStream<Uint8Array>): Promise<string> => new Response(stream).text();

async function failureOf(stream: ReadableStream<Uint8Array>): Promise<unknown> {
  const reader = stream.getReader();
  try {
    while (!(await reader.read()).done);
  } catch (error) {
    return error;
  }
  return undefined;
}

const makers: [string, (body: string | undefined) => IRequest][] = [
  [
    'inject()',
    (body) =>
      new InjectedRequest(
        'POST',
        URL_,
        new Headers(),
        body === undefined ? undefined : encode(body),
        undefined,
        undefined,
      ),
  ],
  [
    'dispatch()',
    (body) => new DispatchedRequest(new Request(URL_, { method: 'POST', body: body ?? null })),
  ],
];

describe.each(makers)('bodyStream() under %s', (_name, make) => {
  it('streams the body, or nothing', async () => {
    expect(await textOf(make('hello').bodyStream!())).toBe('hello');
    expect(await textOf(make('hello').bodyStream!({ maxBytes: 5 }))).toBe('hello');
    expect(await textOf(make(undefined).bodyStream!())).toBe('');
  });

  it('refuses a body past maxBytes, and a bad maxBytes', async () => {
    const error = await failureOf(make('hello').bodyStream!({ maxBytes: 4 }));
    expect(error).toBeInstanceOf(RequestBodyTooLargeError);
    expect((error as Error).message).toContain('(maxBytes)');
    const request = make('hello');
    expect(() => request.bodyStream!({ maxBytes: 0.5 })).toThrow(RangeError);
    expect(await request.text()).toBe('hello');
  });

  it('gives a body already read, and refuses a read after the stream', async () => {
    const read = make('"hello"');
    expect(await read.json()).toBe('hello');
    expect(await textOf(read.bodyStream!())).toBe('"hello"');
    expect(await textOf(read.bodyStream!())).toBe('"hello"');

    const taken = make('hello');
    const stream = taken.bodyStream!();
    expect(() => taken.bodyStream!()).toThrow('already taken with bodyStream()');
    for (const reader of ['bytes', 'text', 'json', 'formData'] as const) {
      await expect(taken[reader]!()).rejects.toThrow('already taken with bodyStream()');
    }
    expect(await textOf(stream)).toBe('hello');
  });
});

describe('a FormData body made in this process', () => {
  it('survives being refused and being left by dispatch()', async () => {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(300_000)]), 'a.bin');
    const request = (): DispatchedRequest =>
      new DispatchedRequest(new Request(URL_, { method: 'POST', body: form }));
    expect(await failureOf(request().bodyStream({ maxBytes: 10 }))).toBeInstanceOf(
      RequestBodyTooLargeError,
    );
    const reader = request().bodyStream().getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

describe('bodyStream() after a buffered read', () => {
  it('fails as the read did, also with a larger maxBytes', async () => {
    const request = new InjectedRequest(
      'POST',
      URL_,
      new Headers(),
      encode('hello'),
      undefined,
      undefined,
      undefined,
      4,
    );
    await expect(request.bytes()).rejects.toBeInstanceOf(RequestBodyTooLargeError);
    for (const options of [undefined, { maxBytes: 8 }]) {
      const error = await failureOf(request.bodyStream(options));
      expect(error).toBeInstanceOf(RequestBodyTooLargeError);
      expect((error as RequestBodyTooLargeError).message).toContain('4');
    }
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', note);
    try {
      const unread = request.bodyStream();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
      expect(await failureOf(unread)).toBeInstanceOf(RequestBodyTooLargeError);
    } finally {
      process.off('unhandledRejection', note);
    }
  });
});
