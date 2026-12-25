/**
 * Whether a connection may close with a response sent during the drain.
 *
 * Node and Bun close the socket as soon as such a response is written. A
 * client that is still sending its body then gets a reset, which can discard
 * the response it has not read. So the connection is kept while a declared
 * body may still be arriving, save for a short one the kernel refused unread.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 * @since 0.15.0
 */

import type { IRequest, ResponseSnapshot } from '@setu-ts/common';
import { UNPROCESSED_HEADER } from '@setu-ts/common';

/** The longest refused body that is read to let the connection close. */
const MAX_DISCARDED_BYTES = 64 * 1024;

/** How long that read may take; a client can declare a body and send none. */
const MAX_DISCARD_MS = 250;

/** The body of one request, as its adapter sees it. */
export interface DrainedBody {
  /** The `transfer-encoding` header, when there is one. */
  readonly transferEncoding: unknown;
  /** The `content-length` header, when there is one. */
  readonly contentLength: unknown;
  /** Whether the body has arrived to its end. */
  received(): boolean;
}

/**
 * Whether no part of the body can still be on its way, so that closing the
 * connection loses nothing.
 *
 * @param body - The request's body
 * @returns `true` when there is no body, or all of it has arrived
 * @since 0.15.0
 */
export function hasArrived(body: DrainedBody): boolean {
  return (!isChunked(body) && Number(body.contentLength ?? 0) === 0) || body.received();
}

const isChunked = ({ transferEncoding }: DrainedBody): boolean =>
  transferEncoding !== undefined && transferEncoding !== null;

/** Reads a body to its end, whatever limit the server puts on its own reads. */
async function discard(request: IRequest): Promise<void> {
  await request.bodyStream?.({ maxBytes: MAX_DISCARDED_BYTES }).pipeTo(new WritableStream());
}

/**
 * Decides whether the connection closes with this response.
 *
 * @param body - The request's body
 * @param request - The framework request, whose reader discards a short body
 * @param snapshot - The response about to be written
 * @returns The answer, or a promise of it while a short refused body is read
 * @since 0.15.0
 */
export function closesWithResponse(
  body: DrainedBody,
  request: IRequest,
  snapshot: ResponseSnapshot,
): boolean | Promise<boolean> {
  if (hasArrived(body)) return true;
  // Anything but the kernel's own refusal may have a handler still using the body.
  const isShort = !isChunked(body) && Number(body.contentLength) <= MAX_DISCARDED_BYTES;
  if (!isShort || !snapshot.headers.has(UNPROCESSED_HEADER)) return false;
  return new Promise((resolve) => {
    const settle = (): void => {
      clearTimeout(timer);
      resolve(body.received());
    };
    const timer = setTimeout(settle, MAX_DISCARD_MS);
    discard(request).then(settle, settle);
  });
}
