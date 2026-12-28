/**
 * `createFieldKeyring` and `assertFieldKeyIds`: HKDF derivation from secret
 * strings, the refusals, memoization and non-extractable keys.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { assertFieldKeyIds, createFieldKeyring } from '../../src/index.ts';

const SECRET_A = 'a'.repeat(32);
const SECRET_B = 'b'.repeat(40);
const subtle = globalThis.crypto.subtle;

async function roundTrip(encryptWith: CryptoKey, decryptWith: CryptoKey): Promise<string> {
  const iv = new Uint8Array(12);
  const sealed = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    encryptWith,
    new TextEncoder().encode('hi'),
  );
  return new TextDecoder().decode(
    await subtle.decrypt({ name: 'AES-GCM', iv }, decryptWith, sealed),
  );
}

describe('createFieldKeyring', () => {
  it('should derive the same AES key from the same secret in two keyrings', async () => {
    const one = createFieldKeyring(subtle, { current: 'v1', keys: { v1: SECRET_A } });
    const two = createFieldKeyring(subtle, { current: 'v1', keys: { v1: SECRET_A, v2: SECRET_B } });
    const a = await one.encryptionKey('v1');
    const b = await two.encryptionKey('v1');
    expect(a).toBeDefined();
    expect(await roundTrip(a!, b!)).toBe('hi');
    expect(a!.extractable).toBe(false);
    expect(a!.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
  });

  it('should derive different keys for different ids', async () => {
    const ring = createFieldKeyring(subtle, {
      current: 'v2',
      keys: { v1: SECRET_A, v2: SECRET_B },
    });
    expect(ring.currentKeyId).toBe('v2');
    await expect(
      roundTrip((await ring.encryptionKey('v1'))!, (await ring.encryptionKey('v2'))!),
    ).rejects.toThrow();
  });

  it('should use the material as it was at construction, whatever the caller changes later', async () => {
    const keys: Record<string, string> = { v1: SECRET_A };
    const material = { current: 'v1', keys, blindIndex: SECRET_B } as {
      current: string;
      keys: Record<string, string>;
      blindIndex?: string;
    };
    const ring = createFieldKeyring(subtle, material);
    keys['v1'] = 'short';
    keys['v2'] = 'short';
    material.current = 'v2';
    delete material.blindIndex;
    expect(ring.currentKeyId).toBe('v1');
    expect(await ring.encryptionKey('v2')).toBeUndefined();
    const reference = createFieldKeyring(subtle, { current: 'v1', keys: { v1: SECRET_A } });
    expect(
      await roundTrip((await ring.encryptionKey('v1'))!, (await reference.encryptionKey('v1'))!),
    ).toBe('hi');
    expect(await ring.blindIndexKey()).toBeDefined();
  });

  it('should keep an own __proto__ key id as an ordinary key', async () => {
    const keys = JSON.parse(`{"__proto__":"${SECRET_A}"}`) as Record<string, string>;
    const ring = createFieldKeyring(subtle, { current: '__proto__', keys });
    expect(await ring.encryptionKey('__proto__')).toBeDefined();
  });

  it('should keep each derived key, and answer undefined for an unknown id', async () => {
    const ring = createFieldKeyring(subtle, { current: 'v1', keys: { v1: SECRET_A } });
    expect(ring.encryptionKey('v1')).toBe(ring.encryptionKey('v1'));
    expect(await ring.encryptionKey('v9')).toBeUndefined();
    expect(await ring.encryptionKey('toString')).toBeUndefined();
  });

  it('should derive a non-extractable HMAC key for blind indexes, or none', async () => {
    const ring = createFieldKeyring(subtle, {
      current: 'v1',
      keys: { v1: SECRET_A },
      blindIndex: SECRET_B,
    });
    const key = await ring.blindIndexKey();
    expect(key?.algorithm).toMatchObject({ name: 'HMAC' });
    expect(key?.extractable).toBe(false);
    expect(ring.blindIndexKey()).toBe(ring.blindIndexKey());
    const none = createFieldKeyring(subtle, { current: 'v1', keys: { v1: SECRET_A } });
    expect(await none.blindIndexKey()).toBeUndefined();
  });

  it.each([
    [{ current: 'v1', keys: { v1: 'tiny-x' } }, /keyring keys\.v1 is shorter than 32 bytes/],
    [
      { current: 'v1', keys: { v1: SECRET_A }, blindIndex: 'tiny-x' },
      /keyring blindIndex is shorter/,
    ],
    [{ current: 'v2', keys: { v1: SECRET_A } }, /current 'v2' names no entry/],
    [{ current: 'v1', keys: {} }, /names no key/],
    [{ current: 'v:1', keys: { 'v:1': SECRET_A } }, /key id "v:1"/],
  ])('should refuse %j without naming a secret value', (material, message) => {
    let thrown: unknown;
    try {
      createFieldKeyring(subtle, material);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(RangeError);
    expect(String(thrown)).toMatch(message);
    expect(String(thrown)).not.toContain('tiny-x');
  });
});

describe('assertFieldKeyIds', () => {
  it('should accept valid ids and name the option in a refusal', () => {
    expect(() => assertFieldKeyIds('v1', ['v1', 'key_2-b'], 'fieldKeys')).not.toThrow();
    expect(() => assertFieldKeyIds('x', ['v1'], 'myOption')).toThrow(/myOption\.current 'x'/);
    expect(() => assertFieldKeyIds('a', ['a'.repeat(33)], 'f')).toThrow(RangeError);
  });
});

it('requires key IDs to be a list', () => {
  expect(() => assertFieldKeyIds('v1', 'v1' as unknown as readonly string[], 'fieldKeys')).toThrow(
    /fieldKeys.keys.*list/,
  );
});
