/**
 * Upload bounding and naming for the import pipeline.
 *
 * @module
 */
import type { IRequest, IRuntimeServices } from '@setu-ts/common';
import { badRequest } from '@setu-ts/exceptions';

/**
 * The most bytes one upload may stream into storage.
 *
 * The memory provider buffers whatever it is given, so the route sets its own
 * bound with `bodyStream({ maxBytes })`. An upload route's limit is usually
 * larger than the one `RuntimePlugin({ maxBodyBytes })` puts on JSON.
 */
export const UPLOAD_LIMIT_BYTES = 1_048_576;

/** Header naming the stored object, so a retry overwrites it instead of adding one. */
export const IMPORT_KEY_HEADER = 'x-import-key';

/** A caller-supplied import key: 1-64 lowercase letters, digits and dashes, starting with a letter or digit. */
const IMPORT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A bounded upload stream and the number of bytes that passed through it. */
export interface Upload {
  /** The stream to hand to storage. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Bytes passed on so far; final once the stream has been consumed. */
  readonly bytes: () => number;
}

/**
 * Opens the request body as a stream of at most `limit` bytes.
 *
 * It waits for the first bytes, so a request without a body is refused before
 * storage is touched and an object stored under the same key stays as it was.
 * Past the limit the stream errors and the client gets a 413: a provider that
 * buffers (memory) then stores nothing, and one that streams aborts its upload.
 *
 * @param request - The upload request
 * @param limit - The byte ceiling
 * @returns The bounded stream and its counter
 * @throws {HttpError} 400 when the request has no body
 */
export async function openUpload(request: IRequest, limit = UPLOAD_LIMIT_BYTES): Promise<Upload> {
  const reader = request.bodyStream?.({ maxBytes: limit }).getReader();
  let next = await reader?.read();
  while (next?.done === false && next.value.byteLength === 0) next = await reader?.read();
  if (reader === undefined || next === undefined || next.done) {
    throw badRequest('POST /imports needs a request body.');
  }
  let first: Uint8Array | undefined = next.value;
  let count = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      const chunk = first ?? (await reader.read()).value;
      first = undefined;
      if (chunk === undefined) {
        controller.close();
        return;
      }
      count += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel: (reason) => reader.cancel(reason),
  });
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
