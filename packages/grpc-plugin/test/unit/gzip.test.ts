import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { gzipRouterOptions } from '../../src/transports/gzip.ts';
import type { CompressionLike } from '../../src/transports/gzip.ts';

const runtime = await loadConnectModule();
const gzip = (): CompressionLike =>
  (gzipRouterOptions(runtime)['acceptCompression'] as CompressionLike[])[0]!;
const text = new TextEncoder().encode('hello '.repeat(100));

describe('gzip messages', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('compresses and decompresses what zlib reads and writes', async () => {
    expect(new Uint8Array(gunzipSync(await gzip().compress(text)))).toEqual(text);
    expect(await gzip().decompress(new Uint8Array(gzipSync(text)), text.length)).toEqual(text);
    expect(await gzip().decompress(new Uint8Array(0), 1)).toEqual(new Uint8Array(0));
  });

  it('refuses a message past the limit and one that is not gzip', async () => {
    const past = gzip().decompress(new Uint8Array(gzipSync(text)), text.length - 1);
    await expect(past).rejects.toMatchObject({ code: Code.ResourceExhausted });
    await expect(gzip().decompress(text, 1000)).rejects.toMatchObject({
      code: Code.InvalidArgument,
    });
  });

  it('reports the size when the stream cannot be cancelled', async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(text),
      cancel: () => Promise.reject(new Error('cannot cancel')),
    });
    vi.stubGlobal(
      'DecompressionStream',
      class {
        readonly readable = body;
        readonly writable = new WritableStream();
      },
    );
    await expect(gzip().decompress(text, 1)).rejects.toMatchObject({
      code: Code.ResourceExhausted,
    });
  });

  it('accepts no compression on a platform without the streams', () => {
    vi.stubGlobal('DecompressionStream', undefined);
    expect(gzipRouterOptions(runtime)).toEqual({});
  });
});
