/**
 * `SecretsPlugin({ fieldKeys })`: the option is checked at construction, the
 * keyring reads its secrets at start, fails it by name when one is missing or
 * short, and derives the same keys `createFieldKeyring` does.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { ISecretManager } from '@setu-ts/common';
import { CAPABILITIES, createFieldKeyring } from '@setu-ts/common';

import { SecretsPlugin } from '../../src/index.ts';
import { loadSecretsFieldKeyring } from '../../src/services/field-keyring.ts';

const subtle = globalThis.crypto.subtle;
const V1 = 'field-key-v1-0123456789-0123456789-0';
const BLIND = 'field-blind-0123456789-0123456789-01';

function manager(values: Record<string, string>, reads: string[] = []): ISecretManager {
  return {
    get: (name) => {
      reads.push(name);
      const value = values[name];
      return value === undefined
        ? Promise.reject(new Error(`Secret not found: ${name}`))
        : Promise.resolve(value);
    },
    has: (name) => Promise.resolve(name in values),
    rotate: () => Promise.resolve(),
  };
}

async function sameKey(a: CryptoKey, b: CryptoKey): Promise<boolean> {
  const iv = new Uint8Array(12);
  const sealed = await subtle.encrypt({ name: 'AES-GCM', iv }, a, new Uint8Array([1, 2, 3]));
  const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv }, b, sealed));
  return plain.join() === '1,2,3';
}

describe('SecretsPlugin fieldKeys', () => {
  it('should refuse invalid key ids at construction, before any secret is read', () => {
    expect(() => SecretsPlugin({ fieldKeys: { current: 'v2', keys: { v1: 'A' } } })).toThrow(
      /fieldKeys\.current 'v2' names no entry/,
    );
    expect(() => SecretsPlugin({ fieldKeys: { current: 'a b', keys: { 'a b': 'A' } } })).toThrow(
      RangeError,
    );
  });

  it('should provide the field-keyring capability only when fieldKeys is set', () => {
    expect(SecretsPlugin().provides).toEqual([CAPABILITIES.SECRETS]);
    expect(
      SecretsPlugin({ fieldKeys: { current: 'v1', keys: { v1: 'FIELD_KEY_V1' } } }).provides,
    ).toEqual([CAPABILITIES.SECRETS, CAPABILITIES.FIELD_KEYRING]);
  });
});

describe('loadSecretsFieldKeyring', () => {
  it('should read the named secrets once and derive createFieldKeyring keys', async () => {
    const reads: string[] = [];
    const ring = await loadSecretsFieldKeyring(manager({ K1: V1, B: BLIND }, reads), subtle, {
      current: 'v1',
      keys: { v1: 'K1' },
      blindIndex: 'B',
    });
    expect(ring.currentKeyId).toBe('v1');
    expect(reads).toEqual(['K1', 'B']);
    const key = await ring.encryptionKey('v1');
    await ring.encryptionKey('v1');
    expect(reads).toEqual(['K1', 'B']);
    const reference = createFieldKeyring(subtle, {
      current: 'v1',
      keys: { v1: V1 },
      blindIndex: BLIND,
    });
    expect(await sameKey(key!, (await reference.encryptionKey('v1'))!)).toBe(true);
    expect((await ring.blindIndexKey())?.algorithm).toMatchObject({ name: 'HMAC' });
    expect(await ring.encryptionKey('v9')).toBeUndefined();
  });

  it('should keep an own __proto__ key id, and read the options only at construction', async () => {
    const keys = JSON.parse('{"__proto__":"K1"}') as Record<string, string>;
    const options = { current: '__proto__', keys };
    const loading = loadSecretsFieldKeyring(manager({ K1: V1, K2: V1 }), subtle, options);
    options.current = 'v2';
    keys['v2'] = 'K2';
    const ring = await loading;
    expect(ring.currentKeyId).toBe('__proto__');
    expect(await ring.encryptionKey('__proto__')).toBeDefined();
    expect(await ring.encryptionKey('v2')).toBeUndefined();
  });

  it('should name the key and the secret it cannot use, never a value', async () => {
    const options = { current: 'v1', keys: { v1: 'K1', v2: 'K2' }, blindIndex: 'B' };
    const failure = (values: Record<string, string>) =>
      loadSecretsFieldKeyring(manager(values), subtle, options).then(
        () => new Error('the keyring loaded'),
        (error: unknown) => error as Error,
      );
    const short = 'short-secret-value';
    const cases: [Record<string, string>, string][] = [
      [
        { K2: V1, B: BLIND },
        "the secret 'K1' for the key id 'v1' could not be read: Secret not found: K1",
      ],
      [{ K1: V1, K2: short, B: BLIND }, "the secret 'K2' for the key id 'v2' is not usable: "],
      [{ K1: V1, K2: V1 }, "the secret 'B' for the blind index could not be read: "],
      [{ K1: V1, K2: V1, B: short }, "the secret 'B' for the blind index is not usable: "],
    ];
    for (const [values, message] of cases) {
      const error = await failure(values);
      expect(error.message).toContain(`SecretsPlugin fieldKeys: ${message}`);
      expect(error.message).not.toContain(short);
      expect(error.cause).toBeInstanceOf(Error);
    }
  });
});
