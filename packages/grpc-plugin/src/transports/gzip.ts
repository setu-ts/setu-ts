/**
 * Reads gzip-compressed requests with the platform's own streams, so that a
 * server needs no further package for them. Internal.
 *
 * @module
 * @since 0.15.0
 */
import type { ConnectRuntime } from '../interfaces/connect-runtime.ts';
import { GRPC_CODE } from '../client/call-outcome.ts';

/** Connect's `Compression` contract, seen structurally. */
export interface CompressionLike {
  readonly name: string;
  compress(bytes: Uint8Array): Promise<Uint8Array>;
  decompress(bytes: Uint8Array, readMaxBytes: number): Promise<Uint8Array>;
}

/** Connect's largest threshold: no answer is large enough to be compressed. */
const NEVER_COMPRESS = 0xffffffff;

/**
 * The router options that accept gzip. Answers stay uncompressed, as before:
 * compressing them costs the server CPU that a proxy can spend instead.
 *
 * @param runtime - Builds the refusals
 * @returns The options, empty on a platform without `DecompressionStream`
 */
export function gzipRouterOptions(runtime: ConnectRuntime): Record<string, unknown> {
  if (typeof DecompressionStream === 'undefined') return {};
  return { acceptCompression: [gzip(runtime)], compressMinBytes: NEVER_COMPRESS };
}

function gzip(runtime: ConnectRuntime): CompressionLike {
  return {
    name: 'gzip',
    compress: (bytes) =>
      through(bytes, new CompressionStream('gzip'), Number.POSITIVE_INFINITY, runtime),
    async decompress(bytes, readMaxBytes) {
      if (bytes.length === 0) return bytes;
      try {
        return await through(bytes, new DecompressionStream('gzip'), readMaxBytes, runtime);
      } catch (error) {
        if (runtime.errorCode(error) !== undefined) throw error;
        throw runtime.failure(GRPC_CODE.InvalidArgument, 'the message is not valid gzip', error);
      }
    },
  };
}

/** Runs bytes through a transform and stops as soon as the result is too large. */
async function through(
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
  limit: number,
  runtime: ConnectRuntime,
): Promise<Uint8Array> {
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(transform).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.length;
    if (length > limit) {
      const refusal = runtime.failure(
        GRPC_CODE.ResourceExhausted,
        `the message is larger than ${limit} bytes when decompressed`,
      );
      // A few compressed bytes can hold gigabytes: nothing more is read.
      void reader.cancel(refusal).catch(() => {});
      throw refusal;
    }
    chunks.push(next.value);
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
