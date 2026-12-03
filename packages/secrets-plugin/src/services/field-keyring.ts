/**
 * The field-encryption keyring `SecretsPlugin({ fieldKeys })` registers under
 * `CAPABILITIES.FIELD_KEYRING`: it names where the key secrets live and
 * derives the keys through `common`'s `createFieldKeyring`, the one
 * derivation every keyring uses.
 *
 * @module
 */

import type { IFieldKeyring, ISecretManager } from '@setu-ts/common';
import { assertFieldKeyIds, createFieldKeyring } from '@setu-ts/common';

import type { SecretsFieldKeysOptions } from '../interfaces/index.ts';

/**
 * Validates the `fieldKeys` option's key ids before any secret is read.
 *
 * @param options - The `fieldKeys` option
 * @throws {RangeError} On an invalid key id, no keys, or an unknown `current`
 */
export function validateFieldKeysOption(options: SecretsFieldKeysOptions): void {
  assertFieldKeyIds(options.current, Object.keys(options.keys), 'fieldKeys');
}

/**
 * Builds a keyring that reads its secrets through `secrets` on first use.
 * A failed read is not kept, so the next call retries; a successful one is
 * derived once.
 *
 * @param secrets - The plugin's own secret manager
 * @param subtle - Web Crypto, from the runtime
 * @param options - Key id → secret name, and the blind-index secret name
 * @returns The keyring
 */
export function createSecretsFieldKeyring(
  secrets: ISecretManager,
  subtle: SubtleCrypto,
  options: SecretsFieldKeysOptions,
): IFieldKeyring {
  // Read once, so a later change to the options object is never seen.
  const current = options.current;
  const keyNames = Object.entries(options.keys);
  const blindName = options.blindIndex;
  let loaded: Promise<IFieldKeyring> | undefined;

  const load = (): Promise<IFieldKeyring> => {
    loaded ??= (async (): Promise<IFieldKeyring> => {
      // Entries, then fromEntries: assigning into `{}` would turn an own
      // `__proto__` key id into the prototype and drop it.
      const entries: [string, string][] = [];
      for (const [id, name] of keyNames) entries.push([id, await secrets.get(name)]);
      const blindIndex = blindName === undefined ? undefined : await secrets.get(blindName);
      return createFieldKeyring(subtle, {
        current,
        keys: Object.fromEntries(entries),
        ...(blindIndex === undefined ? {} : { blindIndex }),
      });
    })().catch((error: unknown) => {
      loaded = undefined;
      throw error;
    });
    return loaded;
  };

  return {
    currentKeyId: current,
    async encryptionKey(keyId: string): Promise<CryptoKey | undefined> {
      return (await load()).encryptionKey(keyId);
    },
    async blindIndexKey(): Promise<CryptoKey | undefined> {
      return (await load()).blindIndexKey();
    },
  };
}
