/**
 * Spare-bit variants of a canonical base64url string, for the canonicality
 * tests.
 *
 * A base64url string whose last character carries spare ("pad") bits has
 * alternate spellings that decode to the same bytes: `atob` ignores those
 * bits, so every spelling decodes alike. RFC 4648 §3.5 says encoders MUST
 * zero the spare bits and decoders MAY refuse the rest; this fixture
 * generates the inputs a canonicality check must refuse. A copy of
 * auth-plugin's fixture of the same name: plugins never import another
 * plugin's code, test fixtures included.
 *
 * @module
 */

/** The base64url alphabet, in index order. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * Decodes base64url to bytes leniently — the test's own copy, so a variant
 * test can measure the bytes a canonical string decodes to without going
 * through the decoder under test.
 *
 * @param text - Canonical base64url text
 * @returns The decoded bytes
 */
export function lenientDecode(text: string): Uint8Array {
  let base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4 !== 0) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * The number of spare bits the last character of `text`'s encoding carries:
 * 4 when the byte length is 1 modulo 3, 2 when it is 2 modulo 3, and 0 when
 * divisible by 3 — a length with no spare bits has no alternate spelling.
 *
 * @param text - Canonical base64url text
 * @returns The spare-bit count of the last character
 */
export function spareBitCount(text: string): number {
  const remainder = lenientDecode(text).length % 3;
  if (remainder === 1) return 4;
  if (remainder === 2) return 2;
  return 0;
}

/**
 * Every non-canonical spelling of `text` that decodes to the same bytes: for
 * each spare-bit mask `k`, the last character replaced by
 * `ALPHABET[(ALPHABET.indexOf(last) ^ k)]`. Empty when the encoding carries
 * no spare bits.
 *
 * @param text - Canonical base64url text
 * @returns The alternate spellings, one per spare-bit mask
 */
export function spareBitVariants(text: string): string[] {
  const spare = spareBitCount(text);
  if (spare === 0) return [];
  const index = ALPHABET.indexOf(text.slice(-1));
  // A last character outside the alphabet (padding, say) has no variant: the
  // caller's `variants.length > 0` check then fails loudly instead of the
  // helper inventing a string.
  if (index < 0) return [];
  const variants: string[] = [];
  for (let mask = 1; mask < 2 ** spare; mask++) {
    variants.push(text.slice(0, -1) + ALPHABET[index ^ mask]);
  }
  return variants;
}
