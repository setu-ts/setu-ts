/**
 * The encrypted credentials file: one AES-256-GCM envelope over a JSON object
 * of string values, under a 32-byte key kept outside the repository.
 *
 * @module
 */
import type { IRuntimeServices } from '@setu-ts/common';
import { CredentialsFileError } from '../errors.ts';

/** The envelope's algorithm label. */
const ALGORITHM = 'A256GCM';

/** The envelope version. */
const VERSION = 1;

/** Additional data bound into every envelope, so a file of another format never opens. */
const ADDITIONAL_DATA = new TextEncoder().encode('setu-ts-credentials-v1');

/** Key length in bytes. */
const KEY_BYTES = 32;

/** IV length in bytes (96 bits, the GCM recommendation). */
const IV_BYTES = 12;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Bytes per `String.fromCharCode` call: spreading a whole large file overflows the call stack. */
const CHUNK = 0x8000;

/** Encodes bytes as unpadded base64url. */
function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes unpadded base64url, or returns `undefined` for anything else. */
function decode(text: unknown): Uint8Array | undefined {
  if (typeof text !== 'string' || !BASE64URL.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** Copies bytes into a fresh `ArrayBuffer` for Web Crypto. */
function buffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.length);
  new Uint8Array(out).set(bytes);
  return out;
}

/** Imports a base64url key, refusing anything but 32 bytes. */
async function importKey(
  subtle: SubtleCrypto,
  key: string,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  const bytes = decode(key);
  if (bytes === undefined || bytes.length !== KEY_BYTES) {
    throw new CredentialsFileError(
      'key',
      'credentials file: the key must be 32 bytes, base64url-encoded (see generateCredentialsKey).',
    );
  }
  return await subtle.importKey('raw', buffer(bytes), 'AES-GCM', false, [usage]);
}

/**
 * Generates a credentials key: 32 random bytes, base64url-encoded. Keep it out
 * of the repository (`SETU_CREDENTIALS_KEY` in the deployment's secret store);
 * it is the only way to open the file.
 *
 * @param runtime - The runtime's random source
 * @returns The key
 * @example
 * ```typescript
 * const key = generateCredentialsKey(runtime);
 * ```
 * @since 0.14.0
 */
export function generateCredentialsKey(runtime: Pick<IRuntimeServices, 'randomBytes'>): string {
  return encode(runtime.randomBytes(KEY_BYTES));
}

/**
 * Encrypts credentials into the file's text.
 *
 * @param subtle - Web Crypto (`runtime.subtle`)
 * @param key - The base64url key
 * @param record - The credentials: names to string values
 * @param randomBytes - The random source for the IV (`runtime.randomBytes`)
 * @returns The file content: a JSON envelope `{ v, alg, iv, ct }`
 * @throws {CredentialsFileError} For a malformed key (`key`) or a non-string value (`value`)
 * @example
 * ```typescript
 * const text = await sealCredentials(subtle, key, { DATABASE_URL: 'postgres://…' }, randomBytes);
 * ```
 * @since 0.14.0
 */
export async function sealCredentials(
  subtle: SubtleCrypto,
  key: string,
  record: Readonly<Record<string, string>>,
  randomBytes: (length: number) => Uint8Array,
): Promise<string> {
  // One snapshot of the caller's own entries is validated and serialized before
  // the first await, so a record changed meanwhile cannot seal a file that does
  // not open.
  // A non-object, null or an array is passed through for assertValues to refuse;
  // any other object is copied by its own enumerable string-keyed entries.
  const snapshot: Readonly<Record<string, unknown>> =
    typeof record !== 'object' || record === null || Array.isArray(record)
      ? record
      : Object.fromEntries(Object.entries(record));
  assertValues(snapshot);
  const plaintext = new TextEncoder().encode(JSON.stringify(snapshot));
  const cryptoKey = await importKey(subtle, key, 'encrypt');
  // Copied at once: a source that reuses one scratch buffer must not change
  // this call's IV while the encryption is awaited.
  const iv = Uint8Array.from(randomBytes(IV_BYTES));
  const ciphertext = await subtle.encrypt(
    { name: 'AES-GCM', iv: buffer(iv), additionalData: buffer(ADDITIONAL_DATA), tagLength: 128 },
    cryptoKey,
    buffer(plaintext),
  );
  return `${JSON.stringify({
    v: VERSION,
    alg: ALGORITHM,
    iv: encode(iv),
    ct: encode(new Uint8Array(ciphertext)),
  })}\n`;
}

/**
 * Decrypts a credentials file's text.
 *
 * @param subtle - Web Crypto (`runtime.subtle`)
 * @param key - The base64url key
 * @param text - The file content
 * @returns The credentials, as a frozen object without a prototype
 * @throws {CredentialsFileError} `key`, `format`, `decrypt` or `value`; never with a key or value in the message
 * @since 0.14.0
 */
export async function openCredentials(
  subtle: SubtleCrypto,
  key: string,
  text: string,
): Promise<Readonly<Record<string, string>>> {
  const cryptoKey = await importKey(subtle, key, 'decrypt');
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    envelope = undefined;
  }
  const fields =
    typeof envelope === 'object' && envelope !== null && !Array.isArray(envelope)
      ? (envelope as Record<string, unknown>)
      : undefined;
  const iv = decode(fields?.['iv']);
  const ct = decode(fields?.['ct']);
  if (
    fields?.['v'] !== VERSION ||
    fields['alg'] !== ALGORITHM ||
    iv?.length !== IV_BYTES ||
    ct === undefined
  ) {
    throw new CredentialsFileError(
      'format',
      'credentials file: not a credentials envelope ({ "v": 1, "alg": "A256GCM", "iv", "ct" }).',
    );
  }
  let plaintext: ArrayBuffer;
  try {
    plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv: buffer(iv), additionalData: buffer(ADDITIONAL_DATA), tagLength: 128 },
      cryptoKey,
      buffer(ct),
    );
  } catch {
    throw new CredentialsFileError(
      'decrypt',
      'credentials file: the key does not open this file, or the file was altered.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CredentialsFileError(
      'value',
      'credentials file: the content is not an object of string values.',
    );
  }
  assertValues(parsed as Record<string, unknown>);
  const out = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(parsed as Record<string, string>)) out[name] = value;
  return Object.freeze(out);
}

/** Refuses a record whose values are not all strings, naming the entry, never its value. */
function assertValues(record: Readonly<Record<string, unknown>>): void {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw new CredentialsFileError('value', 'credentials file: credentials must be an object.');
  }
  for (const [name, value] of Object.entries(record)) {
    if (typeof value !== 'string') {
      throw new CredentialsFileError(
        'value',
        `credentials file: the value of '${name}' is not a string.`,
      );
    }
  }
}
