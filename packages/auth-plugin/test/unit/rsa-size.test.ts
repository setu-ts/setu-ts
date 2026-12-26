import { describe, expect, it } from 'vitest';
import { encodeBase64Url } from '../../src/utils/base64url.ts';
import { isWeakRsaJwk, modulusBits } from '../../src/utils/rsa-size.ts';

describe('modulusBits', () => {
  it.each<[readonly number[], number]>([
    [[], 0],
    [[0, 0], 0],
    [[1], 1],
    [[0x80], 8],
    [[0, 0, 0x7f, 0xff], 15],
    [[0xff, 0], 16],
  ])('reads %j as %d bits', (bytes, bits) => {
    expect(modulusBits(Uint8Array.from(bytes))).toBe(bits);
  });
});

describe('isWeakRsaJwk', () => {
  /** A modulus of all-set bits; 0xff makes every fourth base64 character a `/`. */
  const modulus = (bytes: number) => encodeBase64Url(new Uint8Array(bytes).fill(0xff));

  it('reads the size whichever way the modulus is written', () => {
    const plain = modulus(256);
    const otherAlphabet = plain.replaceAll('-', '+').replaceAll('_', '/');
    for (const n of [plain, `${plain}==`, otherAlphabet, `${otherAlphabet}==`]) {
      expect(isWeakRsaJwk({ kty: 'RSA', n })).toBe(false);
    }
    for (const n of [modulus(128), `${modulus(128)}=`, `${modulus(128)}==`]) {
      expect(isWeakRsaJwk({ kty: 'RSA', n })).toBe(true);
    }
  });

  it('calls a modulus nobody can read weak, and leaves other key types alone', () => {
    const plain = modulus(256);
    for (const n of [undefined, 42, '', '%', `${plain}===`, `${modulus(128)}==${plain}`]) {
      expect(isWeakRsaJwk({ kty: 'RSA', n })).toBe(true);
    }
    expect(isWeakRsaJwk({ kty: 'EC' })).toBe(false);
  });
});
