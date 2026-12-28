/**
 * Key material for field-level encryption: the port `database-plugin`'s
 * encrypting data source reads its keys through, and the one factory that
 * derives them from secret strings.
 *
 * @module
 */

import { optionChecks } from '../checks.ts';

/**
 * The keys field-level encryption uses: AES-256-GCM keys by id, of which one
 * is current, and an optional HMAC-SHA-256 key for blind indexes. Every key is
 * non-extractable.
 *
 * Registered under `CAPABILITIES.FIELD_KEYRING` by `secrets-plugin`'s
 * `fieldKeys` option, or passed to `DatabasePlugin({ encryption: { keyring } })`.
 *
 * @since 0.14.0
 */
export interface IFieldKeyring {
  /** The id new values are encrypted under. */
  readonly currentKeyId: string;
  /**
   * The AES-256-GCM key with this id, or `undefined` for an unknown id.
   *
   * @param keyId - A key id stored in an encrypted value
   * @returns The key, or `undefined`
   */
  encryptionKey(keyId: string): Promise<CryptoKey | undefined>;
  /**
   * The HMAC-SHA-256 key for blind indexes, or `undefined` when none is
   * configured.
   *
   * @returns The key, or `undefined`
   */
  blindIndexKey(): Promise<CryptoKey | undefined>;
}

/**
 * Secret strings to derive a keyring from, for {@linkcode createFieldKeyring}.
 *
 * @since 0.14.0
 */
export interface FieldKeyMaterial {
  /** The key id new values are encrypted under; must name an entry of `keys`. */
  readonly current: string;
  /**
   * Secret strings by key id. An id matches `^[A-Za-z0-9_-]{1,32}$` and is
   * stored in every value it encrypts, so it must never change; rotation adds
   * a new id and moves `current` to it. Each secret is at least 32 bytes.
   */
  readonly keys: Readonly<Record<string, string>>;
  /**
   * The secret string blind indexes are keyed by. It has no rotation path:
   * changing it makes every blind-index lookup miss until each row is
   * rewritten.
   */
  readonly blindIndex?: string;
}

/** The key id grammar: stored in every value, so short and delimiter-free. */
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
/** The minimum secret length in UTF-8 bytes, the same floor as `JWT_SECRET`. */
const MIN_SECRET_BYTES = 32;
const SALT = 'setu-ts-field-keys-v1';
const INFO_AES = 'aes-256-gcm';
const INFO_HMAC = 'hmac-sha256-blind-index';

/**
 * Refuses key ids outside the grammar and a `current` id that names no key.
 * Shared by {@linkcode createFieldKeyring} and `secrets-plugin`, which checks
 * the ids of its `fieldKeys` option when the plugin is constructed, before any secret is read.
 *
 * @param current - The current key id
 * @param keyIds - Every configured key id
 * @param option - The option name the error names
 * @throws {RangeError} On an invalid id, no ids, or an unknown `current`
 * @since 0.14.0
 */
export function assertFieldKeyIds(
  current: string,
  keyIds: readonly string[],
  option: string,
): void {
  const ids = optionChecks('common').required.textList(`${option}.keys`, keyIds);
  if (ids.length === 0) throw new RangeError(`${option}.keys names no key`);
  for (const id of ids) {
    if (!KEY_ID.test(id)) {
      throw new RangeError(
        `${option}.keys has the key id ${JSON.stringify(id)}; a key id matches ^[A-Za-z0-9_-]{1,32}$`,
      );
    }
  }
  if (!ids.includes(current)) {
    throw new RangeError(`${option}.current '${current}' names no entry of ${option}.keys`);
  }
}

/**
 * Derives a field keyring from secret strings with HKDF-SHA-256: one
 * AES-256-GCM key per id and, when `blindIndex` is set, one HMAC-SHA-256 key.
 * Keys are derived on first use and kept; none is extractable.
 *
 * @param subtle - Web Crypto, from `IRuntimeServices.subtle`
 * @param material - The secret strings by key id
 * @returns The keyring
 * @throws {RangeError} On an invalid key id, an unknown `current`, or a secret
 *   shorter than 32 bytes (named by its key id, never by its value)
 * @example
 * ```typescript
 * const keyring = createFieldKeyring(runtime.subtle, {
 *   current: 'v2',
 *   keys: { v1: oldSecret, v2: newSecret },
 *   blindIndex: blindIndexSecret,
 * });
 * ```
 * @since 0.14.0
 */
export function createFieldKeyring(
  subtle: SubtleCrypto,
  material: FieldKeyMaterial,
): IFieldKeyring {
  // Copied once, so a caller changing its object later cannot bypass the
  // checks below; an own `__proto__` key id stays an ordinary key.
  const keys: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(material.keys));
  const current = material.current;
  const blindSecret = material.blindIndex;
  const ids = Object.keys(keys);
  assertFieldKeyIds(current, ids, 'keyring');
  const encoder = new TextEncoder();
  for (const id of ids) assertSecretLength(encoder, keys[id] ?? '', `keys.${id}`);
  if (blindSecret !== undefined) {
    assertSecretLength(encoder, blindSecret, 'blindIndex');
  }

  const derive = async (
    secret: string,
    info: string,
    algorithm: AesKeyGenParams | HmacImportParams,
    usages: KeyUsage[],
  ): Promise<CryptoKey> => {
    const base = await subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, [
      'deriveKey',
    ]);
    return subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(SALT), info: encoder.encode(info) },
      base,
      algorithm,
      false,
      usages,
    );
  };

  const derived = new Map<string, Promise<CryptoKey>>();
  let blind: Promise<CryptoKey> | undefined;

  return {
    currentKeyId: current,
    encryptionKey(keyId: string): Promise<CryptoKey | undefined> {
      if (!Object.hasOwn(keys, keyId)) return Promise.resolve(undefined);
      let key = derived.get(keyId);
      if (key === undefined) {
        key = derive(keys[keyId] as string, INFO_AES, { name: 'AES-GCM', length: 256 }, [
          'encrypt',
          'decrypt',
        ]);
        derived.set(keyId, key);
      }
      return key;
    },
    blindIndexKey(): Promise<CryptoKey | undefined> {
      if (blindSecret === undefined) return Promise.resolve(undefined);
      blind ??= derive(blindSecret, INFO_HMAC, { name: 'HMAC', hash: 'SHA-256', length: 256 }, [
        'sign',
      ]);
      return blind;
    },
  };
}

/**
 * Refuses a secret below the floor, naming where it was configured.
 *
 * @throws {RangeError} When the secret is shorter than 32 UTF-8 bytes
 */
function assertSecretLength(encoder: TextEncoder, secret: string, name: string): void {
  if (encoder.encode(secret).length < MIN_SECRET_BYTES) {
    throw new RangeError(
      `keyring ${name} is shorter than ${MIN_SECRET_BYTES} bytes; use a random secret of at least ${MIN_SECRET_BYTES} bytes`,
    );
  }
}
