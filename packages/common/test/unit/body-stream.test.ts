/**
 * The bounded request-body stream shared by every `IRequest` implementer.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  asBodyReadFailure,
  bodyTakenError,
  boundedBodyStream,
  isInProcessFormData,
} from '../../src/body-stream.ts';
import {
  httpStatusHintOf,
  RequestBodyReadError,
  RequestBodyTooLargeError,
} from '../../src/index.ts';

/** A source of the given chunk sizes, recording what the wrapper does to it. */
function sourceOf(sizes: number[], failure?: Error) {
  const seen = { pulls: 0, cancelled: [] as unknown[] };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const size = sizes[seen.pulls++];
        if (size !== undefined) controller.enqueue(new Uint8Array(size));
        else if (failure !== undefined) controller.error(failure);
        else controller.close();
      },
      cancel: (reason) => void seen.cancelled.push(reason),
    },
    { highWaterMark: 0 },
  );
  return { stream, seen };
}

/** Reads a stream to its end, as the byte count. */
async function lengthOf(stream: ReadableStream<Uint8Array>): Promise<number> {
  let total = 0;
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
  }
  return total;
}

describe('boundedBodyStream', () => {
  it.each([
    [[3, 4], undefined, 7],
    [[3, 4], 7, 7],
    [[0, 5], 5, 5],
    [[], 0, 0],
  ])('passes chunks of %j under the bound %s', async (sizes, maxBytes, expected) => {
    const { stream, seen } = sourceOf(sizes);
    let ended = 0;
    const bounded = boundedBodyStream(stream, {
      ...(maxBytes === undefined ? {} : { maxBytes }),
      onEnd: () => ended++,
    });
    expect(await lengthOf(bounded)).toBe(expected);
    expect(ended).toBe(1);
    expect(seen.cancelled).toEqual([]);
  });

  it('gives an empty stream for no body', async () => {
    expect(await lengthOf(boundedBodyStream(null, { maxBytes: 0 }))).toBe(0);
  });

  it('streams the bytes of a finished buffered read, under the bound', async () => {
    const bytes = Promise.resolve(new Uint8Array(5));
    expect(await lengthOf(boundedBodyStream(bytes))).toBe(5);
    expect(await lengthOf(boundedBodyStream(bytes, { maxBytes: 5 }))).toBe(5);
    await expect(lengthOf(boundedBodyStream(bytes, { maxBytes: 4 }))).rejects.toThrow(
      RequestBodyTooLargeError,
    );
    const failed = Promise.reject(new RequestBodyTooLargeError(2));
    await expect(lengthOf(boundedBodyStream(failed))).rejects.toMatchObject({ maxBodyBytes: 2 });
    await boundedBodyStream(bytes).cancel();
  });

  it('errors past the bound with a 413 naming the limit, and stops the source', async () => {
    const { stream, seen } = sourceOf([4, 4, 4]);
    let ended = false;
    const error = await lengthOf(
      boundedBodyStream(stream, {
        maxBytes: 5,
        limitName: 'maxBytes',
        onEnd: () => (ended = true),
      }),
    ).catch((reason: unknown) => reason as RequestBodyTooLargeError);
    expect(error).toBeInstanceOf(RequestBodyTooLargeError);
    expect(error).toMatchObject({
      maxBodyBytes: 5,
      message: 'Request body exceeds the configured maximum of 5 bytes (maxBytes)',
    });
    expect(httpStatusHintOf(error)).toMatchObject({
      status: 413,
      detail: 'Request body exceeds the maximum of 5 bytes.',
    });
    expect(seen).toEqual({ pulls: 2, cancelled: [error] });
    expect(ended).toBe(false);
  });

  it('reads nothing before the consumer asks', async () => {
    const { stream, seen } = sourceOf([1]);
    boundedBodyStream(stream);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.pulls).toBe(0);
  });

  it('reports a failing source as a body that could not be read', async () => {
    const cause = new Error('reset');
    const { stream } = sourceOf([1], cause);
    const error = await lengthOf(boundedBodyStream(stream)).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RequestBodyReadError);
    expect((error as Error).cause).toBe(cause);
    expect(httpStatusHintOf(error)).toMatchObject({ status: 400 });
  });

  it('refuses a chunk that is not bytes, which has no length to count', async () => {
    const chunks = [
      'x'.repeat(50),
      7,
      null,
      { byteLength: 1 },
      { [Symbol.toStringTag]: 'Uint8Array', byteLength: -100 },
      [1, 2],
      new ArrayBuffer(2),
      new Uint16Array(1),
      new DataView(new ArrayBuffer(2)),
    ];
    for (const chunk of chunks) {
      const taken: unknown[] = [];
      const source = new ReadableStream<unknown>({
        start(controller) {
          controller.enqueue(chunk);
          controller.enqueue(new Uint8Array(50));
          controller.close();
        },
      }) as ReadableStream<Uint8Array>;
      const read = async (): Promise<void> => {
        for await (const value of boundedBodyStream(source, { maxBytes: 10 })) taken.push(value);
      };
      const error = await read().catch((reason: unknown) => reason);
      expect(error, String(chunk)).toBeInstanceOf(RequestBodyReadError);
      expect((error as Error).cause).toBeInstanceOf(TypeError);
      expect(taken).toEqual([]);
    }
  });

  it('cancels the source with the reader, and does not call that the end', async () => {
    let cancelled: unknown;
    let ended = false;
    const never = new ReadableStream<Uint8Array>({ cancel: (reason) => void (cancelled = reason) });
    const reader = boundedBodyStream(never, { onEnd: () => (ended = true) }).getReader();
    const pending = reader.read();
    await reader.cancel('gone');
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(cancelled).toBe('gone');
    expect(ended).toBe(false);
  });

  it('releases a source that must not be cancelled', async () => {
    const past = sourceOf([4, 4]);
    await expect(
      lengthOf(boundedBodyStream(past.stream, { maxBytes: 5, release: true })),
    ).rejects.toThrow(RequestBodyTooLargeError);
    const left = sourceOf([4, 4]);
    const reader = boundedBodyStream(left.stream, { release: true }).getReader();
    await reader.read();
    await reader.cancel();
    for (const { stream, seen } of [past, left]) {
      expect(seen.cancelled).toEqual([]);
      expect(stream.locked).toBe(false);
    }
  });

  it.each([-1, 1.5, NaN, Infinity, 2 ** 53])('refuses the bound %s at the call', (maxBytes) => {
    const { stream } = sourceOf([]);
    expect(() => boundedBodyStream(stream, { maxBytes })).toThrow(RangeError);
    expect(stream.locked).toBe(false);
  });

  it('refuses a source that is already being read', () => {
    const { stream } = sourceOf([]);
    stream.getReader();
    expect(() => boundedBodyStream(stream)).toThrow(TypeError);
  });
});

describe('the errors of a body read', () => {
  it('keeps a refusal, names the runtime’s own limit, and wraps the rest', () => {
    const refusal = new RequestBodyTooLargeError(1);
    expect(asBodyReadFailure(refusal)).toBe(refusal);
    const read = new RequestBodyReadError(new Error('x'));
    expect(asBodyReadFailure(read)).toBe(read);
    const native = new Error('Request body exceeded maxRequestBodySize');
    expect(asBodyReadFailure(native)).toMatchObject({ maxBodyBytes: Infinity });
    expect(asBodyReadFailure(native, 9)).toMatchObject({
      maxBodyBytes: 9,
      message:
        'Request body exceeds the configured maximum of 9 bytes (RuntimePlugin({ maxBodyBytes }))',
    });
    expect(asBodyReadFailure('text')).toBeInstanceOf(RequestBodyReadError);
  });

  it('gives a second read no status hint, since the application caused it', () => {
    expect(bodyTakenError().message).toContain('already taken with bodyStream()');
    expect(httpStatusHintOf(bodyTakenError())).toBeUndefined();
  });
});

describe('isInProcessFormData', () => {
  it.each([
    ['multipart/form-data; boundary=----formdata-undici-012345678901', true],
    ['Multipart/Form-Data; Boundary=----FormData-Undici-012345678901', true],
    ['multipart/form-data; boundary=----WebKitFormBoundary', false],
    ['multipart/form-data; boundary="----formdata-undici-012345678901"', false],
    [null, false],
  ])('%s is %s', (contentType, expected) => {
    expect(isInProcessFormData(contentType)).toBe(expected);
  });
});

it('requires release to be a boolean and onEnd to be a function', () => {
  expect(() => boundedBodyStream(null, { release: 1 as unknown as boolean })).toThrow(/'release'/);
  expect(() => boundedBodyStream(null, { onEnd: 'no' as unknown as () => void })).toThrow(
    /'onEnd'/,
  );
});

it('rejects the read when the end callback rejects', async () => {
  const error = new Error('end callback failed');
  const stream = boundedBodyStream(null, { onEnd: () => Promise.reject(error) });
  await expect(stream.getReader().read()).rejects.toBe(error);
  await new Promise((resolve) => setTimeout(resolve, 0));
});
