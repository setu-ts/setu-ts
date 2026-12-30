/**
 * The field cipher and the encryption plan: the stored format, the binding of
 * each value to its entity, field, key and tenant, rotation, the decryption
 * refusals, blind indexes and the configuration refusals.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { createFieldKeyring } from '@setu-ts/common';

import {
  binding,
  compileEncryptionPlans,
  FieldCipher,
} from '../../src/encryption/field-encryption.ts';
import { FieldDecryptionError, FieldEncryptionConfigError } from '../../src/encryption/errors.ts';

const subtle = globalThis.crypto.subtle;
const runtime = {
  subtle,
  randomBytes: (n: number) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
};
const K1 = 'k1-secret-0123456789-0123456789-0123';
const K2 = 'k2-secret-0123456789-0123456789-0123';
const BLIND = 'blind-secret-0123456789-0123456789-01';

function cipher(
  current = 'v1',
  keys: Record<string, string> = { v1: K1 },
  plaintextReads: 'refuse' | 'allow' = 'refuse',
  blindIndex: string | null = BLIND,
): FieldCipher {
  return new FieldCipher(
    createFieldKeyring(subtle, {
      current,
      keys,
      ...(blindIndex === null ? {} : { blindIndex }),
    }),
    runtime,
    plaintextReads,
  );
}

async function decryptionFailure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FieldDecryptionError);
    expect(String((error as Error).message)).not.toContain('Ada');
    return (error as FieldDecryptionError).reason;
  }
  throw new Error('expected a FieldDecryptionError');
}

describe('FieldCipher', () => {
  it('should store sfe1:<keyId>:<iv>:<ciphertext> and read the value back', async () => {
    const c = cipher();
    const stored = await c.encrypt('users', 'name', '', 'Ada');
    expect(stored).toMatch(/^sfe1:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]+$/);
    expect(stored).not.toContain('Ada');
    expect(await c.decrypt('users', 'name', '', stored)).toBe('Ada');
    expect(await c.encrypt('users', 'name', '', 'Ada')).not.toBe(stored);
  });

  it('should round-trip JSON values, a Date reading back as its ISO string', async () => {
    const c = cipher();
    const date = new Date('1990-05-01T00:00:00.000Z');
    for (const value of [42, true, { a: [1, 'x'] }, date]) {
      const out = await c.decrypt('u', 'f', '', await c.encrypt('u', 'f', '', value));
      expect(out).toEqual(value instanceof Date ? value.toISOString() : value);
    }
    expect(await c.decrypt('u', 'f', '', null)).toBeNull();
    expect(await c.decrypt('u', 'f', '', undefined)).toBeUndefined();
  });

  it('should refuse a value moved to another field, entity, tenant or key id', async () => {
    const c = cipher('v1', { v1: K1, v2: K1 });
    const stored = await c.encrypt('users', 'name', 't1', 'Ada');
    expect(await decryptionFailure(c.decrypt('users', 'other', 't1', stored))).toBe('tampered');
    expect(await decryptionFailure(c.decrypt('admins', 'name', 't1', stored))).toBe('tampered');
    expect(await decryptionFailure(c.decrypt('users', 'name', 't2', stored))).toBe('tampered');
    // Same key material under another id: the id is bound too.
    expect(
      await decryptionFailure(c.decrypt('users', 'name', 't1', stored.replace(':v1:', ':v2:'))),
    ).toBe('tampered');
    // The first character of the ciphertext carries six whole bits, so another one always changes it.
    const start = stored.lastIndexOf(':') + 1;
    const flipped =
      stored.slice(0, start) + (stored[start] === 'A' ? 'B' : 'A') + stored.slice(start + 1);
    expect(await decryptionFailure(c.decrypt('users', 'name', 't1', flipped))).toBe('tampered');
  });

  it('should decrypt old values after a rotation and encrypt new ones under the current key', async () => {
    const old = await cipher('v1', { v1: K1 }).encrypt('u', 'f', '', 'x');
    const rotated = cipher('v2', { v1: K1, v2: K2 });
    expect(await rotated.decrypt('u', 'f', '', old)).toBe('x');
    expect(await rotated.encrypt('u', 'f', '', 'x')).toMatch(/^sfe1:v2:/);
    const retired = cipher('v2', { v2: K2 });
    expect(await decryptionFailure(retired.decrypt('u', 'f', '', old))).toBe('unknown-key');
  });

  it.each([
    'sfe1:v1:only-two',
    'sfe1:v1:not base64!:abc',
    'sfe1:v1:AAAA:abc',
    'sfe1::AAAAAAAAAAAAAAAA:abc',
  ])('should refuse the malformed value %s', async (stored) => {
    const reason = await decryptionFailure(cipher().decrypt('u', 'f', '', stored));
    expect(['malformed', 'unknown-key']).toContain(reason);
  });

  it('should refuse plaintext by default and pass it through under allow', async () => {
    expect(await decryptionFailure(cipher().decrypt('u', 'f', '', 'Ada'))).toBe('plaintext');
    expect(await decryptionFailure(cipher().decrypt('u', 'f', '', 7))).toBe('plaintext');
    const allow = cipher('v1', { v1: K1 }, 'allow');
    expect(await allow.decrypt('u', 'f', '', 'Ada')).toBe('Ada');
    expect(await allow.decrypt('u', 'f', '', 7)).toBe(7);
  });

  it('should refuse a value JSON cannot serialize, naming the field', async () => {
    await expect(cipher().encrypt('u', 'f', '', 10n)).rejects.toThrow(FieldEncryptionConfigError);
    await expect(cipher().encrypt('u', 'f', '', () => 1)).rejects.toThrow(/'u\.f'/);
  });

  it('should refuse when the keyring has no key for its current id', async () => {
    const keyring = {
      currentKeyId: 'v9',
      encryptionKey: () => Promise.resolve(undefined),
      blindIndexKey: () => Promise.resolve(undefined),
    };
    await expect(
      new FieldCipher(keyring, runtime, 'refuse').encrypt('u', 'f', '', 'x'),
    ).rejects.toThrow(/no key for its currentKeyId 'v9'/);
  });

  it('should refuse a supplied keyring whose currentKeyId is outside the key-id grammar, before writing', async () => {
    const real = createFieldKeyring(subtle, { current: 'v1', keys: { v1: K1 } });
    for (const currentKeyId of ['arn:aws:kms:k', '', 'x'.repeat(33)]) {
      let looked = false;
      const keyring = {
        currentKeyId,
        encryptionKey: (id: string) => {
          looked = true;
          return real.encryptionKey(id === currentKeyId ? 'v1' : id);
        },
        blindIndexKey: () => Promise.resolve(undefined),
      };
      await expect(
        new FieldCipher(keyring, runtime, 'refuse').encrypt('u', 'f', '', 'x'),
      ).rejects.toThrow(/currentKeyId .* is not a key id/);
      expect(looked).toBe(false);
    }
  });

  it('should refuse a blind-index value that is not well-formed text', async () => {
    await expect(cipher().blindIndex('u', 'doc', 't1', 'X\uD800')).rejects.toThrow(
      /must be well-formed Unicode text/,
    );
    expect(await cipher().blindIndex('u', 'doc', 't1', 'X\uFFFD')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('should index deterministically, per field and tenant, and refuse without a blind key', async () => {
    const c = cipher();
    const a = await c.blindIndex('u', 'doc', 't1', 'X1');
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await c.blindIndex('u', 'doc', 't1', 'X1')).toBe(a);
    expect(await c.blindIndex('u', 'doc', 't2', 'X1')).not.toBe(a);
    expect(await c.blindIndex('u', 'other', 't1', 'X1')).not.toBe(a);
    await expect(
      cipher('v1', { v1: K1 }, 'refuse', null).blindIndex('u', 'doc', '', 'X1'),
    ).rejects.toThrow(/has a blind index, but the keyring has no blind-index key/);
  });
});

describe('binding', () => {
  it('should length-prefix each part so delimiters cannot collide', () => {
    expect(binding('t', 'a:b', 'c')).not.toBe(binding('t', 'a', 'b:c'));
    expect(binding('t', 'a|1:b', '')).not.toBe(binding('t', 'a', '1:b'));
    expect(binding('sfe1', 'users', 'name')).toBe('sfe1|5:users|4:name');
  });
});

describe('compileEncryptionPlans', () => {
  it('should compile fields, blind columns and the default normalize', () => {
    const plans = compileEncryptionPlans({
      entities: {
        users: {
          tenantColumn: 'tenantId',
          fields: { name: true, doc: { blindIndex: { column: 'docIndex' } } },
        },
      },
    });
    const plan = plans.get('users')!;
    expect(plan.tenantColumn).toBe('tenantId');
    expect(plan.blindColumns.get('docIndex')).toBe('doc');
    const normalize = plan.fields.get('doc')!.normalize;
    expect(normalize('A')).toBe('A');
    expect(normalize(5)).toBe('5');
    expect(normalize(false)).toBe('false');
    expect(normalize(new Date('2000-01-02T03:04:05.000Z'))).toBe('2000-01-02T03:04:05.000Z');
    for (const bad of [{}, [1], Number.NaN, 1n, new Date('x'), null]) {
      expect(() => normalize(bad)).toThrow(FieldEncryptionConfigError);
    }
    // Documented: a value is indexed by its text, so these pairs find each other.
    const date = new Date('2000-01-02T03:04:05.000Z');
    for (const [a, b] of [
      [1, '1'],
      [true, 'true'],
      [date, date.toISOString()],
    ] as const) {
      expect(normalize(a)).toBe(normalize(b));
    }
  });

  it('should keep a configured normalize', () => {
    const plans = compileEncryptionPlans({
      entities: {
        u: {
          fields: {
            doc: { blindIndex: { column: 'i', normalize: (v) => String(v).toUpperCase() } },
          },
        },
      },
    });
    expect(plans.get('u')!.fields.get('doc')!.normalize('ab')).toBe('AB');
  });

  it.each([
    [{ u: { fields: {} } }, /names no field/],
    [{ u: { fields: { 'a.b': true } } }, /not a path/],
    [{ u: { fields: { '': true } } }, /not a path/],
    [
      {
        u: {
          fields: { a: { blindIndex: { column: 'i' } }, b: { blindIndex: { column: 'i' } } },
        },
      },
      /'i' is used twice/,
    ],
    [
      { u: { fields: { a: { blindIndex: { column: 'b' } }, b: true } } },
      /'b' is also an encrypted field/,
    ],
    [{ u: { tenantColumn: 'a', fields: { a: true } } }, /tenantColumn 'a' cannot be encrypted/],
    [
      { u: { tenantColumn: 'i', fields: { a: { blindIndex: { column: 'i' } } } } },
      /tenantColumn 'i'/,
    ],
    [{ u: { fields: { ['__proto__']: true } } }, /cannot be encrypted safely/],
    [{ u: { fields: { ['a\uD800']: true } } }, /cannot be encrypted safely/],
    [{ u: { fields: { a: { blindIndex: { column: '__proto__' } } } } }, /cannot be used safely/],
  ] as const)('should refuse %j', (entities, message) => {
    expect(() => compileEncryptionPlans({ entities })).toThrow(message);
    try {
      compileEncryptionPlans({ entities });
    } catch (error) {
      expect((error as FieldEncryptionConfigError).entity).toBe('u');
    }
  });
});

describe('compileEncryptionPlans — entity names', () => {
  it('should refuse an entity name that is not well-formed text', () => {
    expect(() =>
      compileEncryptionPlans({ entities: { ['e\uDC00']: { fields: { a: true } } } }),
    ).toThrow(/not well-formed text/);
  });
});
