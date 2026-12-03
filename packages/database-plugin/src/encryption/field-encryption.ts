/**
 * Field-level encryption: the validated per-entity plan, and the cipher that
 * encrypts, decrypts and blind-indexes one field value.
 *
 * Stored value: `sfe1:<keyId>:<iv>:<ciphertext>` (base64url), AES-256-GCM
 * with a 12-byte random IV and a 128-bit tag. The additional data binds the
 * value to its entity, field, key id and tenant, length-prefixed so no name
 * can collide with another; a value moved to another entity, field, key id
 * or tenant fails its tag. A value copied between two rows of the same field
 * and tenant still decrypts.
 *
 * @module
 */

import { assertFieldKeyIds, type IFieldKeyring } from '@setu-ts/common';

import type { DatabaseEncryptionOptions } from '../interfaces/index.ts';
import { FieldDecryptionError, FieldEncryptionConfigError } from './errors.ts';

/** The prefix every encrypted value carries. */
export const STORED_PREFIX = 'sfe1:';
const IV_BYTES = 12;

/** One encrypted field of an entity. */
export interface EncryptedFieldPlan {
  /** The blind-index column, when the field has one. */
  readonly blindColumn: string | undefined;
  /** Canonicalizes a value for the blind index. */
  readonly normalize: (value: unknown) => string;
}

/** The validated encryption plan of one entity. */
export interface EntityEncryptionPlan {
  readonly entity: string;
  readonly fields: ReadonlyMap<string, EncryptedFieldPlan>;
  /** Blind-index column → the field it indexes. */
  readonly blindColumns: ReadonlyMap<string, string>;
  readonly tenantColumn: string | undefined;
  readonly keyFields: readonly string[] | undefined;
}

/**
 * Validates the `encryption.entities` option into per-entity plans.
 *
 * @param options - The `encryption` option
 * @returns The plan per entity
 * @throws {FieldEncryptionConfigError} On a malformed field map
 */
export function compileEncryptionPlans(
  options: DatabaseEncryptionOptions,
): ReadonlyMap<string, EntityEncryptionPlan> {
  const plans = new Map<string, EntityEncryptionPlan>();
  for (const [entity, entityOptions] of Object.entries(options.entities)) {
    if (!isWellFormedText(entity)) {
      throw new FieldEncryptionConfigError(
        'encryption.entities has an entity name that is not well-formed text',
      );
    }
    const names = Object.keys(entityOptions.fields);
    if (names.length === 0) {
      throw new FieldEncryptionConfigError(
        `encryption.entities.${entity}.fields names no field`,
        entity,
      );
    }
    const fields = new Map<string, EncryptedFieldPlan>();
    const blindColumns = new Map<string, string>();
    for (const field of names) {
      if (field === '__proto__' || !isWellFormedText(field)) {
        throw new FieldEncryptionConfigError(
          `encryption.entities.${entity}.fields has a field name that cannot be encrypted safely`,
          entity,
        );
      }
      if (field.includes('.') || field === '') {
        throw new FieldEncryptionConfigError(
          `encryption.entities.${entity}.fields has '${field}'; name a top-level field, not a path`,
          entity,
        );
      }
      const fieldOptions = entityOptions.fields[field];
      const blind =
        fieldOptions === true || fieldOptions === undefined ? undefined : fieldOptions.blindIndex;
      if (blind !== undefined) {
        if (blind.column === '__proto__' || !isWellFormedText(blind.column)) {
          throw new FieldEncryptionConfigError(
            `encryption.entities.${entity}: a blind-index column name cannot be used safely`,
            entity,
          );
        }
        if (blindColumns.has(blind.column)) {
          throw new FieldEncryptionConfigError(
            `encryption.entities.${entity}: blind-index column '${blind.column}' is used twice`,
            entity,
          );
        }
        blindColumns.set(blind.column, field);
      }
      fields.set(field, {
        blindColumn: blind?.column,
        normalize: blind?.normalize ?? ((value) => canonicalBlindValue(entity, field, value)),
      });
    }
    for (const column of blindColumns.keys()) {
      if (fields.has(column)) {
        throw new FieldEncryptionConfigError(
          `encryption.entities.${entity}: blind-index column '${column}' is also an encrypted field`,
          entity,
        );
      }
    }
    const tenantColumn = entityOptions.tenantColumn;
    if (
      tenantColumn !== undefined &&
      (fields.has(tenantColumn) || blindColumns.has(tenantColumn))
    ) {
      throw new FieldEncryptionConfigError(
        `encryption.entities.${entity}: tenantColumn '${tenantColumn}' cannot be encrypted or a blind-index column`,
        entity,
      );
    }
    plans.set(entity, {
      entity,
      fields,
      blindColumns,
      tenantColumn,
      keyFields: entityOptions.keyFields,
    });
  }
  return plans;
}

/**
 * The default blind-index canonical form: a string as it is, a finite number
 * or boolean as JSON, a `Date` as its ISO string (what the decrypted value
 * reads back as, independent of the server's time zone).
 *
 * @throws {FieldEncryptionConfigError} For any other value: without its own
 *   `normalize`, objects would all canonicalize alike
 */
function canonicalBlindValue(entity: string, field: string, value: unknown): string {
  if (typeof value === 'string') return value;
  if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  throw new FieldEncryptionConfigError(
    `encryption.entities.${entity}.fields.${field}: the default blind-index normalize accepts a ` +
      `string, a finite number, a boolean or a valid Date; configure blindIndex.normalize for this value`,
    entity,
  );
}

/**
 * Whether text holds no lone surrogate. A lone surrogate encodes to U+FFFD, so
 * two different names would otherwise bind to the same bytes.
 *
 * @param text - A name bound into the additional data or a blind index
 * @returns `true` for well-formed Unicode text
 */
export function isWellFormedText(text: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

/** The crypto sources the cipher needs, from `IRuntimeServices`. */
export interface CipherRuntime {
  readonly subtle: SubtleCrypto;
  readonly randomBytes: (length: number) => Uint8Array;
}

/**
 * Encrypts, decrypts and blind-indexes field values under one keyring.
 */
export class FieldCipher {
  readonly #keyring: IFieldKeyring;
  readonly #runtime: CipherRuntime;
  readonly #allowPlaintext: boolean;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();

  /**
   * @param keyring - The keys
   * @param runtime - Web Crypto and the random source
   * @param plaintextReads - Whether an unprefixed stored value reads back as it is
   */
  constructor(keyring: IFieldKeyring, runtime: CipherRuntime, plaintextReads: 'refuse' | 'allow') {
    this.#keyring = keyring;
    this.#runtime = runtime;
    this.#allowPlaintext = plaintextReads === 'allow';
  }

  /**
   * Encrypts one value under the current key.
   *
   * @throws {FieldEncryptionConfigError} When the value is not JSON-serializable
   *   or the current key is missing
   */
  async encrypt(entity: string, field: string, tenant: string, value: unknown): Promise<string> {
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      json = undefined;
    }
    if (json === undefined) {
      throw new FieldEncryptionConfigError(
        `encrypted field '${entity}.${field}' was given a value JSON cannot serialize`,
        entity,
      );
    }
    const keyId = this.#keyring.currentKeyId;
    // A keyring the application or another plugin supplies is not checked
    // where it is built; an id outside the grammar (a `:` in a KMS ARN) would
    // store a value nothing can parse back, so refuse it before writing.
    try {
      assertFieldKeyIds(keyId, [keyId], 'keyring');
    } catch {
      throw new FieldEncryptionConfigError(
        `the keyring's currentKeyId ${JSON.stringify(keyId)} is not a key id; a key id matches ^[A-Za-z0-9_-]{1,32}$`,
        entity,
      );
    }
    const key = await this.#keyring.encryptionKey(keyId);
    if (key === undefined) {
      throw new FieldEncryptionConfigError(
        `the keyring has no key for its currentKeyId '${keyId}'`,
        entity,
      );
    }
    const iv = this.#runtime.randomBytes(IV_BYTES);
    const sealed = await this.#runtime.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toBuffer(iv),
        additionalData: toBuffer(
          this.#encoder.encode(binding('sfe1', entity, field, keyId, tenant)),
        ),
        tagLength: 128,
      },
      key,
      toBuffer(this.#encoder.encode(json)),
    );
    return `${STORED_PREFIX}${keyId}:${toBase64Url(iv)}:${toBase64Url(new Uint8Array(sealed))}`;
  }

  /**
   * Decrypts one stored value; `null` and `undefined` pass through.
   *
   * @throws {FieldDecryptionError} On a malformed, unknown-key, tampered or
   *   (under `'refuse'`) plaintext value
   */
  async decrypt(entity: string, field: string, tenant: string, stored: unknown): Promise<unknown> {
    if (stored === null || stored === undefined) return stored;
    if (typeof stored !== 'string' || !stored.startsWith(STORED_PREFIX)) {
      if (this.#allowPlaintext) return stored;
      throw new FieldDecryptionError(entity, field, 'plaintext');
    }
    const parts = stored.slice(STORED_PREFIX.length).split(':');
    const [keyId, ivText, sealedText] = parts;
    const iv = parts.length === 3 ? fromBase64Url(ivText ?? '') : undefined;
    const sealed = parts.length === 3 ? fromBase64Url(sealedText ?? '') : undefined;
    if (keyId === undefined || iv === undefined || iv.length !== IV_BYTES || sealed === undefined) {
      throw new FieldDecryptionError(entity, field, 'malformed');
    }
    const key = await this.#keyring.encryptionKey(keyId);
    if (key === undefined) throw new FieldDecryptionError(entity, field, 'unknown-key');
    let plain: ArrayBuffer;
    try {
      plain = await this.#runtime.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: toBuffer(iv),
          additionalData: toBuffer(
            this.#encoder.encode(binding('sfe1', entity, field, keyId, tenant)),
          ),
          tagLength: 128,
        },
        key,
        toBuffer(sealed),
      );
    } catch {
      throw new FieldDecryptionError(entity, field, 'tampered');
    }
    try {
      return JSON.parse(this.#decoder.decode(plain)) as unknown;
    } catch {
      throw new FieldDecryptionError(entity, field, 'malformed');
    }
  }

  /**
   * The blind-index value of one field value: HMAC-SHA-256 over the
   * length-prefixed entity, field and tenant and the canonical value.
   *
   * @throws {FieldEncryptionConfigError} When the keyring has no blind-index key
   */
  async blindIndex(
    entity: string,
    field: string,
    tenant: string,
    canonical: string,
  ): Promise<string> {
    // A lone surrogate encodes to U+FFFD, so two different values would share an index.
    if (!isWellFormedText(canonical)) {
      throw new FieldEncryptionConfigError(
        `encrypted field '${entity}.${field}': a blind-index value must be well-formed Unicode text`,
        entity,
      );
    }
    const key = await this.#keyring.blindIndexKey();
    if (key === undefined) {
      throw new FieldEncryptionConfigError(
        `encrypted field '${entity}.${field}' has a blind index, but the keyring has no blind-index key`,
        entity,
      );
    }
    const mac = await this.#runtime.subtle.sign(
      'HMAC',
      key,
      toBuffer(this.#encoder.encode(binding('bidx1', entity, field, tenant) + canonical)),
    );
    return toBase64Url(new Uint8Array(mac));
  }
}

/**
 * Length-prefixes each part, so no entity, field, key id or tenant containing a
 * delimiter can make two different bindings equal.
 *
 * @param tag - The binding's purpose and version
 * @param parts - The bound names
 * @returns `tag|<len>:<part>|…`
 */
export function binding(tag: string, ...parts: readonly string[]): string {
  return [tag, ...parts.map((part) => `${part.length}:${part}`)].join('|');
}

/** Copies bytes into a fresh `ArrayBuffer`, the shape Web Crypto's typings accept. */
function toBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes base64url, or `undefined` for text that is not base64url. */
function fromBase64Url(text: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  const padded =
    text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return undefined;
  }
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
