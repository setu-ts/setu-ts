/**
 * Upload bounding and naming for the import pipeline.
 *
 * @module
 */
import type { IRuntimeServices } from '@setu-ts/common';
import { badRequest, HttpError } from '@setu-ts/exceptions';

/**
 * The most bytes one upload may stream into storage.
 *
 * `ctx.request.raw.body` is the undisturbed request stream, which
 * `RuntimePlugin({ maxBodyBytes })` does not bound, and the memory provider
 * buffers whatever it is given - so the route has to bound the stream itself.
 */
export const UPLOAD_LIMIT_BYTES = 1_048_576;

/** Header naming the stored object, so a retry overwrites it instead of adding one. */
export const IMPORT_KEY_HEADER = 'x-import-key';

/** A caller-supplied import key: 1-64 lowercase letters, digits and dashes, starting with a letter or digit. */
const IMPORT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A bounded upload stream and the number of bytes that passed through it. */
export interface LimitedUpload {
  /** The stream to hand to storage. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Bytes read so far; final once the stream has been consumed. */
  readonly bytes: () => number;
}

/**
 * Wraps an upload body in a counting transform that errors once more than
 * `limit` bytes have passed.
 *
 * The error is an {@linkcode HttpError} with status 413, so the application's
 * error handler serves a 413 Problem Details response. A provider that
 * buffers (memory) stores nothing when the stream errors; a provider that
 * streams aborts its upload.
 *
 * @param body - The raw request stream
 * @param limit - The byte ceiling
 * @returns The bounded stream and its counter
 */
export function limitUpload(
  body: ReadableStream<Uint8Array>,
  limit = UPLOAD_LIMIT_BYTES,
): LimitedUpload {
  let count = 0;
  const stream = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller): void {
        count += chunk.byteLength;
        if (count > limit) {
          controller.error(new HttpError(413, `The upload is larger than ${limit} bytes.`));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return { stream, bytes: () => count };
}

/**
 * Reads the import key from its header, or mints one.
 *
 * @param header - The `x-import-key` header, or `null`
 * @param runtime - Runtime services for the minted id
 * @returns The validated key
 * @throws {HttpError} 400 when a supplied key is malformed
 */
export function importKeyOf(header: string | null, runtime: IRuntimeServices): string {
  if (header === null) return runtime.uuid();
  if (!IMPORT_KEY.test(header)) {
    throw badRequest(
      `${IMPORT_KEY_HEADER} must be 1-64 lowercase letters, digits or dashes, starting with a letter or digit.`,
    );
  }
  return header;
}

/**
 * The storage key for one owner's import.
 *
 * Scoped by owner, so one caller's key can never name another's object.
 *
 * @param owner - The validated owner id
 * @param key - The validated import key
 * @returns The object key
 */
export function importObjectKey(owner: string, key: string): string {
  return `imports/${owner}/${key}.bin`;
}
