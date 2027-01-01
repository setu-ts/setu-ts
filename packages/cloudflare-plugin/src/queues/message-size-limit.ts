/**
 * The Queues message size limit, diagnosed when the platform refuses a send.
 *
 * A queue producer accepts at most 128 KB per message. The platform's own
 * refusal is an opaque error; measuring the body only after a send has failed
 * turns it into a named refusal that says which limit the message crossed.
 * Measuring on the success path would cost every send a serialization, and
 * only a JSON body has a stable size to measure — structured-clone and bytes
 * bodies are judged by the platform alone.
 *
 * @module
 * @since 0.15.0
 */

import { withHttpStatusHint } from '@setu-ts/common';
import { CloudflareUnsupportedError } from '../errors.ts';

/** The largest message a queue producer accepts, in bytes. */
export const QUEUE_MAX_MESSAGE_BYTES = 128_000;

/**
 * Builds the named refusal for a failed send whose JSON body is larger than
 * the platform takes, or `undefined` when the failure is not a size refusal:
 * the body is not JSON (its serialization throws or has no text), or its JSON
 * text is within {@linkcode QUEUE_MAX_MESSAGE_BYTES}. With `undefined` the
 * caller passes the original error unchanged.
 *
 * @param body - The body the failed `send`/`sendBatch` carried
 * @param failure - The error the platform rejected the send with
 * @returns The refusal carrying `failure` as its `cause`, or `undefined`
 * @since 0.15.0
 */
export function oversizedMessageError(
  body: unknown,
  failure: unknown,
): CloudflareUnsupportedError | undefined {
  let text: string | undefined;
  try {
    text = JSON.stringify(body);
  } catch {
    return undefined;
  }
  if (typeof text !== 'string') return undefined;
  if (new TextEncoder().encode(text).byteLength <= QUEUE_MAX_MESSAGE_BYTES) return undefined;
  const detail =
    `The message exceeds the ${QUEUE_MAX_MESSAGE_BYTES} bytes ` +
    '(128 KB) a queue message takes. Send a smaller message.';
  return withHttpStatusHint(new CloudflareUnsupportedError(detail, { cause: failure }), {
    status: 400,
    title: 'Bad Request',
    detail,
  });
}
