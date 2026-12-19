/**
 * Tests for base64url encoding/decoding utilities.
 */

import { describe, expect, it } from 'vitest';
import { decodeBase64Url, encodeBase64Url } from '../../src/utils/base64url.ts';
import { lenientDecode, spareBitVariants } from '../fixtures/base64url-variants.ts';

/** Deterministic bytes of `length`, exercising every alphabet position. */
function bytesOf(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = (i * 7 + 3) % 256;
  }
  return bytes;
}

describe('encodeBase64Url', () => {
  it('encodes empty bytes to empty string', () => {
    expect(encodeBase64Url(new Uint8Array([]))).toBe('');
  });

  it('encodes ASCII string bytes', () => {
    const bytes = new TextEncoder().encode('Hello');
    expect(encodeBase64Url(bytes)).toBe('SGVsbG8');
  });

  it('encodes bytes with + to - (base64url conversion)', () => {
    // Find bytes that produce + in standard base64
    // '+' appears at position 62 in base64 alphabet
    // Testing with known input that would produce +
    const bytes = new Uint8Array([255, 255, 255]);
    const result = encodeBase64Url(bytes);
    expect(result).not.toContain('+');
    expect(result).not.toContain('/');
  });

  it('does not include padding', () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const result = encodeBase64Url(bytes);
    expect(result).not.toContain('=');
  });

  it('handles multi-byte UTF-8 characters', () => {
    const bytes = new TextEncoder().encode('Hello 世界');
    const encoded = encodeBase64Url(bytes);
    expect(encoded).not.toContain('+');
    expect(encoded).not.toContain('/');
    expect(encoded).not.toContain('=');
  });
});

describe('decodeBase64Url', () => {
  it('decodes empty string to empty bytes', () => {
    expect(decodeBase64Url('')).toEqual(new Uint8Array([]));
  });

  it('decodes base64url string', () => {
    const bytes = decodeBase64Url('SGVsbG8');
    expect(new TextDecoder().decode(bytes)).toBe('Hello');
  });

  it('handles missing padding', () => {
    const bytes = decodeBase64Url('SGVsbG8');
    expect(bytes.length).toBe(5);
  });

  it('round-trips with encodeBase64Url', () => {
    const original = new TextEncoder().encode('Hello 世界!');
    const encoded = encodeBase64Url(original);
    const decoded = decodeBase64Url(encoded);
    expect(decoded).toEqual(original);
  });

  it('round-trips arbitrary bytes', () => {
    const original = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const encoded = encodeBase64Url(original);
    const decoded = decodeBase64Url(encoded);
    expect(decoded).toEqual(original);
  });
});

describe('encodeBase64Url and decodeBase64Url round-trip', () => {
  it('handles empty bytes', () => {
    const original = new Uint8Array([]);
    const encoded = encodeBase64Url(original);
    const decoded = decodeBase64Url(encoded);
    expect(decoded).toEqual(original);
  });

  it('handles single byte', () => {
    const original = new Uint8Array([42]);
    const encoded = encodeBase64Url(original);
    const decoded = decodeBase64Url(encoded);
    expect(decoded).toEqual(original);
  });

  it('handles various lengths', () => {
    for (const length of [1, 2, 3, 4, 16, 32, 64, 128]) {
      const original = new Uint8Array(length);
      crypto.getRandomValues(original);
      const encoded = encodeBase64Url(original);
      const decoded = decodeBase64Url(encoded);
      expect(decoded).toEqual(original);
    }
  });
});

describe('decodeBase64Url canonicality', () => {
  it('round-trips every canonical encoding of lengths 0 to 40', () => {
    for (let length = 0; length <= 40; length++) {
      const bytes = bytesOf(length);
      const encoded = encodeBase64Url(bytes);
      expect(decodeBase64Url(encoded), `length ${length}`).toEqual(bytes);
    }
  });

  it('throws TypeError for every spare-bit variant, at lengths with 1 and 2 remainder bytes', () => {
    for (let length = 0; length <= 40; length++) {
      if (length % 3 === 0) continue;
      const bytes = bytesOf(length);
      const canonical = encodeBase64Url(bytes);
      const variants = spareBitVariants(canonical);
      // A length with spare bits must yield variants, or the loop is vacuous.
      expect(variants.length, `length ${length} has variants`).toBeGreaterThan(0);
      for (const variant of variants) {
        // The variant decodes to the same bytes: without the canonicality
        // check it would be accepted.
        expect(lenientDecode(variant), variant).toEqual(bytes);
        expect(() => decodeBase64Url(variant), variant).toThrow(TypeError);
      }
    }
  });

  it('throws TypeError for the standard alphabet and for = padding', () => {
    const canonical = encodeBase64Url(bytesOf(3));
    for (const foreign of ['+', '/']) {
      const swapped = foreign + canonical.slice(1);
      // atob accepts the standard-alphabet character; only the canonicality
      // check refuses it.
      expect(() => atob(swapped.replace(/-/g, '+').replace(/_/g, '/'))).not.toThrow();
      expect(() => decodeBase64Url(swapped), swapped).toThrow(TypeError);
    }
    for (const padded of ['AA==', 'SGVsbG8=', 'QQ==', 'AAA=']) {
      // Properly padded, so `atob` accepts them and only the canonicality
      // check refuses: the re-encoding never writes the padding back.
      expect(() => atob(padded), padded).not.toThrow();
      expect(() => decodeBase64Url(padded), padded).toThrow(TypeError);
    }
  });

  it('throws for a length of 1 modulo 4, as atob does today', () => {
    // atob refuses these before any canonicality check; the throw type is
    // whatever atob gives, and every call site already handles a throw.
    for (const malformed of ['A', 'AAAAA', 'SGVsbG8XY']) {
      expect(() => decodeBase64Url(malformed), malformed).toThrow();
    }
  });

  it('round-trips 200 000 bytes, past the spread-argument limit', () => {
    // Guards the chunked String.fromCharCode path in the ENCODER: the decoder
    // re-encodes every input to check canonicality, so an unchunked encoder
    // would throw RangeError here instead of round-tripping.
    const big = new Uint8Array(200_000).map((_v, i) => i % 256);
    expect(decodeBase64Url(encodeBase64Url(big))).toEqual(big);
  });
});
