/**
 * Whether a connection may close with a response sent during the drain.
 *
 * Node and Bun close the socket as soon as such a response is written. A
 * client that is still sending its body then gets a reset, which can discard
 * the response it has not read. So the connection is kept while a declared
 * body is still arriving, save for a short one the kernel refused unread.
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
  const chunked = body.transferEncoding !== undefined && body.transferEncoding !== null;
  const length = Number(body.contentLength ?? 0);
  if ((!chunked && length === 0) || body.received()) return true;
  // Anything but the kernel's own refusal may have a handler still using the body.
  if (chunked || !(length <= MAX_DISCARDED_BYTES) || !snapshot.headers.has(UNPROCESSED_HEADER)) {
    return false;
  }
  return new Promise((resolve) => {
    const settle = (): void => {
      clearTimeout(timer);
      resolve(body.received());
    };
    const timer = setTimeout(settle, MAX_DISCARD_MS);
    request.bytes().then(settle, settle);
  });
}
