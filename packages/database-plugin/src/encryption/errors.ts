/**
 * The three refusals of field-level encryption. Each names the entity and the
 * field, never a value: a message is safe to log, and none is served (each
 * answers the masked 500 of an internal fault).
 *
 * @module
 */
import { renderKeyValue } from '../errors/diagnostic-name.ts';

/**
 * The `encryption` option, or a data source it is applied to, cannot be
 * honoured: a malformed field map, two `encryption.entities` entries whose
 * names the adapter keys alike (refused at start, before the adapter connects), an
 * encrypted key or tenant column, a
 * blind index with no blind-index key, a value the default blind-index
 * `normalize` cannot canonicalize, a blind-index value (after `normalize`)
 * that is not well-formed Unicode text, an entity whose key is unknown, or a
 * configured tenant or blind-index column absent from the entity.
 *
 * @since 0.14.1
 */
export class FieldEncryptionConfigError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'FieldEncryptionConfigError';

  /** The entity the configuration names, when it names one. */
  readonly entity: string | undefined;

  /**
   * Creates the error.
   *
   * @param message - The diagnostic, naming the option and never a value
   * @param entity - The entity the configuration names
   */
  constructor(message: string, entity?: string) {
    super(message);
    this.entity = entity;
  }
}

/**
 * The operation an {@linkcode EncryptedFieldQueryError} refused.
 *
 * @since 0.14.1
 */
export type EncryptedFieldOperation =
  'filter' | 'where' | 'precondition' | 'order' | 'select' | 'write' | 'key' | 'tenant';

/**
 * A query or write the encrypting layer cannot answer correctly over
 * ciphertext, refused rather than silently matching nothing: a comparison
 * other than equality on an encrypted field, an equality on a field with no
 * blind index, a sort on an encrypted field, a direct reference to a
 * blind-index column, an `EntityKey` naming an encrypted field, a path into
 * an encrypted field, a blind-index lookup on a tenant-scoped entity without
 * its tenant, a create that writes a non-null encrypted field without it, a
 * tenant id that is neither a string nor a number or is not well-formed
 * Unicode text, a write that changes a row's tenant, or an `update` whose row changed tenant
 * or was removed between the tenant read and the write.
 *
 * @since 0.14.1
 */
export class EncryptedFieldQueryError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'EncryptedFieldQueryError';

  /** The entity. */
  readonly entity: string;
  /** The encrypted field or blind-index column the operation named. */
  readonly field: string;
  /** What was refused. */
  readonly operation: EncryptedFieldOperation;

  /**
   * Creates the error.
   *
   * @param entity - The entity
   * @param field - The field or column
   * @param operation - What was refused
   * @param reason - Why, naming no value
   */
  constructor(entity: string, field: string, operation: EncryptedFieldOperation, reason: string) {
    super(`Encrypted field '${entity}.${field}' (${operation}): ${reason}`);
    this.entity = entity;
    this.field = field;
    this.operation = operation;
  }
}

/**
 * Why a stored value did not decrypt.
 *
 * - `malformed` — the value is not a well-formed `sfe1:` value.
 * - `unknown-key` — the keyring has no key with the value's key id.
 * - `tampered` — the authentication tag failed: the value was changed, or
 *   moved from another field, entity or tenant.
 * - `plaintext` — the value carries no `sfe1:` prefix and `plaintextReads`
 *   is `'refuse'`.
 *
 * @since 0.14.1
 */
export type FieldDecryptionFailure = 'malformed' | 'unknown-key' | 'tampered' | 'plaintext';

/**
 * A stored value of an encrypted field did not decrypt. The message names the
 * entity, the field, the row's primary key and the reason, never the stored
 * value.
 *
 * @since 0.14.1
 */
export class FieldDecryptionError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'FieldDecryptionError';

  /** The entity. */
  readonly entity: string;
  /** The encrypted field. */
  readonly field: string;
  /** Why it did not decrypt. */
  readonly reason: FieldDecryptionFailure;
  /**
   * The row's primary-key values by column, or `undefined` when the row
   * carried none.
   *
   * @since 0.15.0
   */
  readonly key: Readonly<Record<string, unknown>> | undefined;

  /**
   * Creates the error.
   *
   * @param entity - The entity
   * @param field - The field
   * @param reason - Why it did not decrypt
   * @param key - The row's primary-key values by column
   */
  constructor(
    entity: string,
    field: string,
    reason: FieldDecryptionFailure,
    key?: Readonly<Record<string, unknown>>,
  ) {
    const row = Object.entries(key ?? {})
      .map(([column, value]) => `${column} ${renderKeyValue(value)}`)
      .join(', ');
    super(
      `Encrypted field '${entity}.${field}'${row === '' ? '' : ` of the row with ${row}`} did not decrypt: ${reason}`,
    );
    this.key = key;
    this.entity = entity;
    this.field = field;
    this.reason = reason;
  }
}
