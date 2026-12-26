/**
 * The one RSA key-size rule: 2048 bits or more (RFC 7518 §3.3), for keys this
 * application holds, an issuer's keys, SAML certificates and passkeys. Internal.
 *
 * @module
 */

import { decodeBase64Url } from './base64url.ts';

/** The smallest RSA modulus accepted, in bits. */
export const MIN_RSA_BITS = 2048;

/**
 * The size of a big-endian modulus. Leading zero bits are not counted, so zeros
 * in front cannot make a small key look large.
 *
 * @param modulus - The modulus bytes
 * @returns Its size in bits
 */
export function modulusBits(modulus: Uint8Array): number {
  const first = modulus.findIndex((byte) => byte !== 0);
  if (first === -1) return 0;
  return (modulus.length - first) * 8 - (Math.clz32(modulus[first]!) - 24);
}

/**
 * Whether a JSON Web Key is an RSA key that is too small, or whose modulus cannot be read.
 *
 * @param key - The key, untrusted
 * @returns `true` when it must not be used; `false` for a key of any other type
 */
export function isWeakRsaJwk(key: Readonly<Record<string, unknown>>): boolean {
  if (key.kty !== 'RSA') return false;
  if (typeof key.n !== 'string') return true;
  // Only the size is read here, so padding and the other base64 alphabet, which
  // every runtime imports, are no reason to call the key small.
  const modulus = key.n
    .replace(/={1,2}$/, '')
    .replaceAll('+', '-')
    .replaceAll('/', '_');
  try {
    return modulusBits(decodeBase64Url(modulus)) < MIN_RSA_BITS;
  } catch {
    return true;
  }
}

/**
 * The size of an imported RSA key.
 *
 * @param key - A Web Crypto RSA key
 * @returns Its modulus size in bits
 */
export function rsaKeyBits(key: CryptoKey): number {
  return (key.algorithm as RsaHashedKeyAlgorithm).modulusLength;
}
