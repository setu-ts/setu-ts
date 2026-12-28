/**
 * Pure SSE wire-format encoder — internal seam.
 *
 * Encodes {@linkcode SseMessage} objects into the exact byte-for-byte string
 * shape expected on the wire (CLAUDE.md self-review: spec-shaped output
 * asserted field-by-field). Not exported from `src/index.ts`; tested directly
 * via relative import.
 *
 * @module
 * @since 0.1.0
 */

import { describeValueKind } from '@setu-ts/common';
import type { SseMessage } from '@setu-ts/common';

/**
 * Encodes an SSE message into the wire-format string.
 *
 * Validation happens FIRST — before any output is built — and each failure
 * throws `TypeError`:
 * 1. `id` present and not a string → `SSE message id must be a string`
 * 2. `id` contains `\r`, `\n` or `\0` → `SSE message id must not contain a
 *    line break or NUL`
 * 3. `event` present and not a string → `SSE message event must be a string`
 * 4. `event` contains `\r` or `\n` → `SSE message event must not contain a
 *    line break`
 * 5. `data` is `undefined` → `SSE message data must not be undefined`
 * 6. `retry` present and not a safe integer ≥ 0 →
 *    `SSE message retry must be a non-negative whole number of milliseconds`
 *
 * A wrong-type refusal also names the kind of the value it received, and a
 * refused promise is read there, so its failure is never unhandled.
 *
 * Field order: `id:`, `event:`, `data:` (one `data:` line per line of payload),
 * `retry:`, terminated by a blank line. Omitted fields emit **no** line.
 * A string `data` is taken literally and split on `\r\n`, `\r` and `\n` into
 * one `data:` line per piece; a non-string `data` is `JSON.stringify`-ed on
 * one line (JSON escapes line breaks).
 *
 * @param msg - The message to encode
 * @returns The encoded SSE frame string
 * @throws {TypeError} If `id`/`event` are not strings or carry line breaks,
 *   or `data` is `undefined`, or `retry` is not a non-negative whole number
 *   of milliseconds
 * @example
 * ```typescript
 * encodeSseMessage({ id: '1', event: 'tick', data: { n: 1 } })
 * // → 'id: 1\nevent: tick\ndata: {"n":1}\n\n'
 * ```
 * @since 0.1.0
 */
export function encodeSseMessage(msg: SseMessage): string {
  // Read each field once: a getter-backed message could otherwise return a
  // safe value to a check and a line-broken one to the write.
  const { id, event, data, retry } = msg;

  if (id !== undefined && typeof id !== 'string') {
    throw new TypeError(`SSE message id must be a string; received ${describeValueKind(id)}`);
  }
  if (id !== undefined && /[\r\n\0]/.test(id)) {
    throw new TypeError('SSE message id must not contain a line break or NUL');
  }
  if (event !== undefined && typeof event !== 'string') {
    throw new TypeError(`SSE message event must be a string; received ${describeValueKind(event)}`);
  }
  if (event !== undefined && /[\r\n]/.test(event)) {
    throw new TypeError('SSE message event must not contain a line break');
  }
  if (data === undefined) {
    throw new TypeError('SSE message data must not be undefined');
  }
  if (retry !== undefined && !(Number.isSafeInteger(retry) && retry >= 0)) {
    throw new TypeError(
      `SSE message retry must be a non-negative whole number of milliseconds; received ${describeValueKind(retry)}`,
    );
  }

  let result = '';

  if (id !== undefined) {
    result += `id: ${id}\n`;
  }

  if (event !== undefined) {
    result += `event: ${event}\n`;
  }

  const dataLines = typeof data === 'string' ? data.split(/\r\n|\r|\n/) : [JSON.stringify(data)];
  for (const line of dataLines) {
    result += `data: ${line}\n`;
  }

  if (retry !== undefined) {
    result += `retry: ${retry}\n`;
  }

  result += '\n';
  return result;
}

/**
 * Encodes a plain-text SSE comment frame.
 *
 * Comments are used for keep-alive heartbeats (`: heartbeat\n\n`). The text is
 * split on `\r\n`, `\r` and `\n` and each piece becomes one `: <piece>` line;
 * the frame is terminated by a blank line. A single-line text gives exactly
 * `: <text>\n\n`.
 *
 * @param text - The comment text
 * @returns The encoded comment frame
 * @since 0.1.0
 */
export function encodeSseComment(text: string): string {
  const pieces = text.split(/\r\n|\r|\n/);
  let result = '';
  for (const piece of pieces) {
    result += `: ${piece}\n`;
  }
  result += '\n';
  return result;
}
