/**
 * The field-encryption keyring `SecretsPlugin({ fieldKeys })` registers under
 * `CAPABILITIES.FIELD_KEYRING`: it names where the key secrets live and
 * derives the keys through `common`'s `createFieldKeyring`, the one
 * derivation every keyring uses.
 *
 * @module
 */
import { checks } from '../providers/options.ts';

import type { IFieldKeyring, ISecretManager } from '@setu-ts/common';
import { assertFieldKeyIds, causeMessage, createFieldKeyring } from '@setu-ts/common';

import type { SecretsFieldKeysOptions } from '../interfaces/index.ts';

/**
 * Validates the `fieldKeys` option's key ids before any secret is read.
 *
 * @param options - The `fieldKeys` option
 * @throws {RangeError} On an invalid key id, no keys, or an unknown `current`
 */
export function validateFieldKeysOption(options: SecretsFieldKeysOptions): SecretsFieldKeysOptions {
  const checked = checks.required.object('fieldKeys', options);
  const current = checks.required.text('fieldKeys.current', checked.current);
  const names = checks.required.record('fieldKeys.keys', checked.keys);
  assertFieldKeyIds(current, Object.keys(names), 'fieldKeys');
  const keys = Object.fromEntries(
    Object.entries(names).map(([id, name]) => [id, checks.required.text('fieldKeys.keys', name)]),
  );
  const blindIndex = checks.text('fieldKeys.blindIndex', checked.blindIndex);
  return { current, keys, ...(blindIndex === undefined ? {} : { blindIndex }) };
}

/**
 * Reads the named secrets and derives the keyring, so a missing or short key
 * fails here, when the application starts, and not on the first encrypted row.
 *
 * @param secrets - The plugin's own secret manager
 * @param subtle - Web Crypto, from the runtime
 * @param options - Key id → secret name, and the blind-index secret name
 * @returns The keyring
 * @throws {Error} When a secret cannot be read or is shorter than 32 bytes; the
 *   message names the key and the secret, never the value, and `cause` is the
 *   original error
 */
export async function loadSecretsFieldKeyring(
  secrets: ISecretManager,
  subtle: SubtleCrypto,
  options: SecretsFieldKeysOptions,
): Promise<IFieldKeyring> {
  // Read once, so a later change to the options object is never seen.
  const current = options.current;
  const keyNames = Object.entries(options.keys);
  const blindName = options.blindIndex;

  const read = async (
    label: string,
    name: string,
    check: (value: string) => unknown,
  ): Promise<string> => {
    let problem = 'could not be read';
    try {
      const value = await secrets.get(name);
      problem = 'is not usable';
      check(value);
      return value;
    } catch (cause) {
      throw new Error(
        `SecretsPlugin fieldKeys: the secret '${name}' for ${label} ${problem}: ${causeMessage(cause)}`,
        { cause },
      );
    }
  };

  // Entries, then fromEntries: assigning into `{}` would turn an own
  // `__proto__` key id into the prototype and drop it.
  const entries: [string, string][] = [];
  for (const [id, name] of keyNames) {
    const value = await read(`the key id '${id}'`, name, (secret) =>
      createFieldKeyring(subtle, { current: id, keys: Object.fromEntries([[id, secret]]) }),
    );
    entries.push([id, value]);
  }
  const keys = Object.fromEntries(entries);
  if (blindName === undefined) return createFieldKeyring(subtle, { current, keys });
  const blindIndex = await read('the blind index', blindName, (secret) =>
    createFieldKeyring(subtle, { current, keys, blindIndex: secret }),
  );
  return createFieldKeyring(subtle, { current, keys, blindIndex });
}
