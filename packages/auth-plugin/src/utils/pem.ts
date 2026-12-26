/**
 * PEM utilities for converting PEM-encoded keys to DER format.
 *
 * @module
 */

/** The two kinds of key that are read here. */
type KeyLabel = 'PUBLIC KEY' | 'PRIVATE KEY';

/** For each kind that is read, the commands that make it from another PEM kind. */
const CONVERSIONS: Readonly<Record<KeyLabel, Readonly<Record<string, string>>>> = {
  'PRIVATE KEY': {
    'RSA PRIVATE KEY': 'openssl pkcs8 -topk8 -nocrypt -in key.pem -out key-pkcs8.pem',
    'ENCRYPTED PRIVATE KEY': 'openssl pkcs8 -in key.pem -out key-pkcs8.pem',
  },
  'PUBLIC KEY': {
    'RSA PUBLIC KEY': 'openssl rsa -RSAPublicKey_in -in key.pem -pubout -out key-spki.pem',
    CERTIFICATE: 'openssl x509 -in cert.pem -pubkey -noout > key-spki.pem',
  },
};

/**
 * Turns the two characters `\n` into a line break. Environment files and secret
 * stores often keep a PEM on one line this way, and PEM text has no other use
 * for a backslash.
 *
 * @param pem - PEM text
 * @returns The text with real line breaks
 */
export function withRealLineBreaks(pem: string): string {
  return pem.replace(/\\r\\n|\\n|\r\n/g, '\n');
}

/**
 * Convert a PEM-encoded key to DER bytes.
 *
 * @param pem - PEM-encoded key string
 * @param label - Expected label ('PUBLIC KEY' or 'PRIVATE KEY')
 * @returns DER-encoded bytes
 * @throws {Error} If the PEM format is invalid or label doesn't match
 *
 * @example
 * ```typescript
 * const der = pemToDer(pemString, 'PUBLIC KEY');
 * const key = await subtle.importKey('spki', der, ...);
 * ```
 */
export function pemToDer(pem: string, label: KeyLabel): Uint8Array {
  // Blank lines are dropped so the standard trailing newline of a PEM key
  // file (and any surrounding blank lines) is tolerated.
  const lines = withRealLineBreaks(pem)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const expectedBegin = `-----BEGIN ${label}-----`;
  const expectedEnd = `-----END ${label}-----`;

  if (lines[0] !== expectedBegin) {
    // Only the kind is quoted, never the text: it may be a private key.
    const found = /^-----BEGIN ([A-Z0-9 ]+)-----$/.exec(lines[0] ?? '')?.[1];
    const command = found === undefined ? undefined : CONVERSIONS[label][found];
    throw new Error(
      `PEM must start with "${expectedBegin}"` +
        (found === undefined ? '' : `, but this is a ${found}`) +
        (command === undefined ? '' : `; convert it with: ${command}`),
    );
  }

  if (lines[lines.length - 1] !== expectedEnd) {
    throw new Error(`PEM must end with "${expectedEnd}"`);
  }

  // Extract base64 content (lines between header and footer)
  const base64 = lines.slice(1, -1).join('');

  if (!base64.trim()) {
    throw new Error('PEM contains no key data');
  }

  // Standard base64 decode (PEM uses standard base64, not base64url)
  return base64ToBytes(base64);
}

/**
 * Decode standard base64 to bytes.
 *
 * @param base64 - Standard base64 encoded string
 * @returns Decoded bytes
 */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
