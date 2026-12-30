/** R2 stream-upload and signed-upload refusal tests. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageOperationUnsupportedError } from '@setu-ts/common';
import type { IR2Bucket } from '../../src/bindings/facades.ts';
import { R2Storage } from '../../src/storage/r2-storage.ts';

describe('R2Storage stream uploads', () => {
  it('passes a web stream and translated metadata to the binding', async () => {
    let value: unknown;
    let options: unknown;
    const bucket: IR2Bucket = {
      head: () => Promise.resolve(null),
      get: () => Promise.resolve(null),
      put: (_key, input, putOptions) => {
        value = input;
        options = putOptions;
        return Promise.resolve(null);
      },
      delete: () => Promise.resolve(),
    };
    const body = new ReadableStream<Uint8Array>();
    await new R2Storage(bucket).putStream('object', body, {
      contentType: 'text/plain',
      metadata: { owner: 'u1' },
    });
    expect(value).toBe(body);
    expect(options).toEqual({
      httpMetadata: { contentType: 'text/plain' },
      customMetadata: { owner: 'u1' },
    });
  });

  it('refuses signed uploads because the binding cannot presign', async () => {
    const put = vi.fn(() => Promise.resolve(null));
    const bucket = {
      head: () => Promise.resolve(null),
      get: () => Promise.resolve(null),
      put,
      delete: () => Promise.resolve(),
    } as IR2Bucket;
    await expect(
      new R2Storage(bucket).getSignedUploadUrl('object', { expiresIn: 60 }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<StorageOperationUnsupportedError>>({
        provider: 'r2',
        operation: 'getSignedUploadUrl',
      }),
    );
    expect(put).not.toHaveBeenCalled();
  });

  it('translates binding length validation before any write, preserving other failures', async () => {
    const store = vi.fn();
    const failure = new Error('backend failure');
    const put = vi
      .fn()
      .mockRejectedValueOnce(
        new TypeError(
          'Provided readable stream must have a known length (request/response body or readable half of FixedLengthStream)',
        ),
      )
      .mockImplementationOnce(() => {
        store();
        return Promise.reject(failure);
      });
    const bucket: IR2Bucket = {
      head: () => Promise.resolve(null),
      get: () => Promise.resolve(null),
      put,
      delete: () => Promise.resolve(),
    };
    const r2 = new R2Storage(bucket);
    await expect(r2.putStream('key', new ReadableStream())).rejects.toMatchObject({
      provider: 'r2',
      operation: 'putStream unknown length',
    });
    expect(store).not.toHaveBeenCalled();
    await expect(r2.putStream('key', new ReadableStream())).rejects.toBe(failure);
  });

  describe('contentLength', () => {
    afterEach(() => vi.unstubAllGlobals());

    const recorder = () => {
      const values: unknown[] = [];
      const bucket: IR2Bucket = {
        head: () => Promise.resolve(null),
        get: () => Promise.resolve(null),
        put: (_key, value) => {
          values.push(value);
          return Promise.resolve(null);
        },
        delete: () => Promise.resolve(),
      };
      return { values, r2: new R2Storage(bucket) };
    };

    it('pipes the stream through a FixedLengthStream of that length', async () => {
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
      const { values, r2 } = recorder();
      const body = new Response('abc').body as ReadableStream<Uint8Array>;
      await r2.putStream('key', body, { contentLength: 3 });
      expect(lengths).toEqual([3]);
      expect(await new Response(values[0] as ReadableStream).text()).toBe('abc');
    });

    it('passes the stream on where the platform has no FixedLengthStream', async () => {
      const { values, r2 } = recorder();
      const body = new ReadableStream<Uint8Array>();
      await r2.putStream('key', body, { contentLength: 3 });
      expect(values).toEqual([body]);
    });

    it.each([-1, 1.5, Number.NaN, '3' as unknown as number])(
      'refuses the length %s before the upload',
      async (contentLength) => {
        const { values, r2 } = recorder();
        await expect(r2.putStream('key', new ReadableStream(), { contentLength })).rejects.toThrow(
          "'contentLength' must be a whole number",
        );
        expect(values).toEqual([]);
      },
    );
  });
});
