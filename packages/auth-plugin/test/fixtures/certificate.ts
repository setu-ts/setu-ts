/**
 * X.509 certificates for tests, written byte by byte so no certificate and no
 * private key is committed. The signature is zeros: nothing that reads the
 * certificate's key verifies it.
 *
 * @module
 */

/** One DER element. */
function der(tag: number, ...parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const size =
    length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Uint8Array.from([tag, ...size, ...parts.flatMap((part) => [...part])]);
}

const text = (tag: number, value: string) => der(tag, new TextEncoder().encode(value));
const oid = (...bytes: number[]) => der(0x06, Uint8Array.from(bytes));

/** Formats DER bytes as PEM. */
export function toPem(label: string, bytes: ArrayBuffer | Uint8Array): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/**
 * A certificate for `publicKey`, as PEM. Its dates have passed: a SAML
 * certificate is trusted because it is configured, not for its dates.
 */
export async function certificateFor(publicKey: CryptoKey): Promise<string> {
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', publicKey));
  const sha256WithRsa = der(
    0x30,
    oid(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b),
    der(0x05),
  );
  const name = der(0x30, der(0x31, der(0x30, oid(0x55, 0x04, 0x03), text(0x0c, 'idp.test'))));
  const body = der(
    0x30,
    der(0x02, Uint8Array.of(1)),
    sha256WithRsa,
    name,
    der(0x30, text(0x17, '200101000000Z'), text(0x17, '210101000000Z')),
    name,
    spki,
  );
  return toPem('CERTIFICATE', der(0x30, body, sha256WithRsa, der(0x03, new Uint8Array(257))));
}

/** Generates an extractable RSA signing pair of the given size. */
export function rsaPair(modulusLength = 2048): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}
