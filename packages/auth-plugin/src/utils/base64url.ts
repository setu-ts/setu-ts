/**
 * Base64url encoding/decoding utilities.
 *
 * Base64url uses `-` and `_` instead of `+` and `/`, and omits padding.
 *
 * @module
 */

/**
 * Encode bytes to base64url string (without padding).
 *
 * @param bytes - The bytes to encode
 * @returns Base64url encoded string
 *
 * @example
 * ```typescript
 * encodeBase64Url(new Uint8Array([72, 101, 108, 108, 111])) // 'SGVsbG8'
 * ```
 */
export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  // Chunked so a large input cannot exceed the argument limit of
  // String.fromCharCode(...spread), which throws RangeError on big arrays.
  // decodeBase64Url re-encodes every input to check canonicality, so the
  // decoder inherits this bound.
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const base64 = btoa(binary);
  // Convert to base64url: replace + with -, / with _, and remove padding
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode a canonical base64url string to bytes.
 *
 * The input must be CANONICAL base64url — exactly the text
 * {@linkcode encodeBase64Url} writes for the decoded bytes: the alphabet
 * `A-Z a-z 0-9 - _`, no `=` padding, and the spare ("pad") bits of the last
 * character zero, as RFC 4648 §3.5 requires of encoders. `atob` ignores the
 * spare bits (and strips ASCII whitespace inside the input), so several
 * spellings can decode to the same bytes: a one-byte tail leaves four spare
 * bits, so sixteen spellings decode alike — fifteen alternates, three for a
 * two-byte tail; an RSA-2048 signature's 256-byte length is the same shape.
 * Every decoding is therefore checked by re-encoding the decoded bytes and
 * requiring the identical string. Without the check an application that keys
 * on the token string — a used-token denylist, an idempotency key, a cache —
 * can be bypassed by a spelling that verifies to the same bytes.
 *
 * @param input - The canonical base64url string to decode
 * @returns The decoded bytes
 * @throws {TypeError} When the input decodes but is not canonical base64url:
 * a `+`, `/` or `=` character, whitespace inside the input, or a non-zero
 * spare bit in the last character
 * @throws {Error} Whatever `atob` throws for input that is not even base64 —
 * a character outside the base64 alphabet, or a length of 1 modulo 4
 *
 * @example
 * ```typescript
 * decodeBase64Url('SGVsbG8') // Uint8Array([72, 101, 108, 108, 111])
 * ```
 */
export function decodeBase64Url(input: string): Uint8Array {
  // Add padding if needed
  let base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  // Canonicality: re-encode and require the identical string. This refuses
  // the spare-bit spellings `atob` accepts, and `+`, `/` and `=` padding,
  // none of which this encoder writes.
  if (encodeBase64Url(bytes) !== input) {
    throw new TypeError('decodeBase64Url: input is not canonical base64url.');
  }
  return bytes;
}
