/**
 * KV's key length limit, refused before any call reaches the binding.
 *
 * A KV key may be at most 512 bytes of UTF-8. Both KV-backed stores compose
 * their keys from a configured prefix, so a long id or cache key only fails at
 * the platform, far from the code that composed it. Checking here names the
 * limit instead — never the refused key, which a caller already knows.
 *
 * @module
 * @since 0.15.0
 */

import { withHttpStatusHint } from '@setu-ts/common';
import { CloudflareUnsupportedError } from '../errors.ts';

/** The largest key a KV namespace accepts, in UTF-8 bytes, prefix included. */
export const KV_MAX_KEY_BYTES = 512;

/**
 * Refuses a composed key longer than {@linkcode KV_MAX_KEY_BYTES}, before any
 * KV call.
 *
 * @param key - The key as it will reach KV, prefix included
 * @throws {CloudflareUnsupportedError} Naming the limit, never the key
 * @since 0.15.0
 */
export function assertKvKeyBytes(key: string): void {
  if (new TextEncoder().encode(key).byteLength > KV_MAX_KEY_BYTES) {
    const detail =
      `The key exceeds the ${KV_MAX_KEY_BYTES} bytes of UTF-8 a KV key takes, ` +
      'prefix included. Shorten the key or the configured prefix.';
    throw withHttpStatusHint(new CloudflareUnsupportedError(detail), {
      status: 400,
      title: 'Bad Request',
      detail,
    });
  }
}
