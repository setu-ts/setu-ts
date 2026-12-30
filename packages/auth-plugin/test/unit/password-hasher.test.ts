/**
 * Tests for PasswordHasher.
 */

import { scrypt as nodeScrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MalformedPasswordHashError, PasswordHasher } from '../../src/services/password-hasher.ts';
import type { PasswordHasherOptions } from '../../src/services/password-hasher.ts';
import { scryptOf } from '../../src/services/password-hasher.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** A 16-byte salt and a 32-byte hash, base64url. */
const SALT = 'c2FsdDEyMzRzYWx0MTIzNA';
const HASH = 'A'.repeat(43);

/** The scrypt cost new hashes are written with, as the stored prefix. */
const SCRYPT_HEAD = 'scrypt$16384$8$5$';

/** Values a form or a JSON body can put where a password belongs. */
const NOT_TEXT: readonly (readonly [string, unknown])[] = [
  ['undefined', undefined],
  ['null', null],
  ['a number', 42],
  ['a list', ['pw']],
  ['an object', {}],
];

/** The fake runtime, recording the iteration count of every pbkdf2 derivation. */
function countingRuntime(): {
  readonly runtime: ReturnType<typeof createFakeRuntime>;
  readonly derived: number[];
} {
  const runtime = createFakeRuntime();
  const derived: number[] = [];
  const subtle = new Proxy(runtime.subtle, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        if (prop === 'deriveBits') derived.push((args[0] as Pbkdf2Params).iterations);
        return value.apply(target, args) as unknown;
      };
    },
  });
  return { runtime: { ...runtime, subtle }, derived };
}

/** A fake runtime whose randomBytes always deals the same salt bytes. */
function fixedSaltRuntime(): ReturnType<typeof createFakeRuntime> {
  const salt = Buffer.from(SALT, 'base64url');
  return { ...createFakeRuntime(), randomBytes: (length: number) => salt.subarray(0, length) };
}

/** The scrypt output for `secret` at the new-hash cost over `salt`, computed with node:crypto. */
async function expectedScrypt(secret: string, salt: Buffer): Promise<string> {
  const derived = await new Promise<Buffer>((resolve, reject) => {
    nodeScrypt(
      secret.normalize('NFC'),
      salt,
      32,
      { N: 16_384, r: 8, p: 5, maxmem: 128 * 16_384 * 8 * 5 * 2 },
      (error, key) => {
        if (error !== null) reject(error);
        else resolve(key);
      },
    );
  });
  return derived.toString('base64url');
}

/**
 * A stand-in for the loaded node:crypto scrypt, counting each derivation. It
 * takes the cache slot the real loader fills, so the class runs every scrypt
 * call through it.
 */
function countingScrypt(hasher: PasswordHasher): {
  readonly calls: ReadonlyArray<{ readonly N: number; readonly r: number; readonly p: number }>;
} {
  const calls: Array<{ N: number; r: number; p: number }> = [];
  const fake = (
    _password: Uint8Array,
    _salt: Uint8Array,
    keylen: number,
    options: { N: number; r: number; p: number; maxmem: number },
    callback: (error: Error | null, derivedKey: Uint8Array) => void,
  ): void => {
    calls.push({ N: options.N, r: options.r, p: options.p });
    callback(null, new Uint8Array(keylen));
  };
  (hasher as unknown as { scrypt: unknown }).scrypt = fake;
  return { calls };
}

/** A stored value for `secret`, written in the pbkdf2 format without the class. */
async function derive(secret: string, iterations: number): Promise<string> {
  const salt = Buffer.from(SALT, 'base64url');
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    256,
  );
  return `pbkdf2$${iterations}$${SALT}$${Buffer.from(bits).toString('base64url')}`;
}

describe('PasswordHasher', () => {
  describe('options', () => {
    it('refuses an algorithm that is neither scrypt nor pbkdf2, naming both and not the value', () => {
      let error: unknown;
      try {
        // 'bcrypt' is not a value the option's type admits; the runtime refusal
        // is for data that arrives untyped, as from a config file.
        new PasswordHasher(createFakeRuntime(), {
          algorithm: 'bcrypt',
        } as unknown as PasswordHasherOptions);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(TypeError);
      const message = (error as TypeError).message;
      expect(message).toContain("'scrypt'");
      expect(message).toContain("'pbkdf2'");
      expect(message).not.toContain('bcrypt');
    });

    it.each<PasswordHasherOptions>([{}, { algorithm: 'scrypt' }])(
      'refuses iterations with algorithm %j, naming both options',
      (leftOut) => {
        let error: unknown;
        try {
          new PasswordHasher(createFakeRuntime(), { ...leftOut, iterations: 100_000 });
        } catch (e) {
          error = e;
        }
        expect(error).toBeInstanceOf(TypeError);
        const message = (error as TypeError).message;
        expect(message).toContain("'iterations'");
        expect(message).toContain("'algorithm'");
      },
    );

    it('keeps the iteration range with pbkdf2, naming the bounds and not the value', () => {
      for (const iterations of [99_999, 10_000_001, Number.NaN, 100_000.5]) {
        let error: unknown;
        try {
          new PasswordHasher(createFakeRuntime(), { algorithm: 'pbkdf2', iterations });
        } catch (e) {
          error = e;
        }
        expect(error).toBeInstanceOf(TypeError);
        const message = (error as TypeError).message;
        expect(message).toContain('from 100000 to 10000000');
        expect(message).not.toContain(String(iterations));
      }
      expect(
        () => new PasswordHasher(createFakeRuntime(), { algorithm: 'pbkdf2', iterations: 100_000 }),
      ).not.toThrow();
    });
  });

  describe('scrypt (the default)', () => {
    it('hashes and verifies at the documented cost, matching node:crypto directly', async () => {
      const hasher = new PasswordHasher(fixedSaltRuntime());
      const secret = 'mypassword123';
      const stored = await hasher.hash(secret);
      expect(stored).toBe(
        `${SCRYPT_HEAD}${SALT}$${await expectedScrypt(secret, Buffer.from(SALT, 'base64url'))}`,
      );
      expect(await hasher.verify(stored, secret)).toBe(true);
      expect(await hasher.verify(stored, 'another password')).toBe(false);
    });

    it('hashes the NFC form of the secret, so composed and decomposed agree', async () => {
      const hasher = new PasswordHasher(fixedSaltRuntime());
      expect(await hasher.hash('caf\u00e9')).toBe(await hasher.hash('cafe\u0301'));
    });

    it('keeps verifying a pbkdf2 hash under the scrypt default', async () => {
      const old = await new PasswordHasher(createFakeRuntime(), {
        algorithm: 'pbkdf2',
        iterations: 100_000,
      }).hash('pw');
      expect(await new PasswordHasher(createFakeRuntime()).verify(old, 'pw')).toBe(true);
    });

    it('keeps verifying a scrypt hash under a pbkdf2 configuration', async () => {
      const stored = await new PasswordHasher(createFakeRuntime()).hash('pw');
      const pbkdf2Hasher = new PasswordHasher(createFakeRuntime(), {
        algorithm: 'pbkdf2',
        iterations: 100_000,
      });
      expect(await pbkdf2Hasher.verify(stored, 'pw')).toBe(true);
    });

    const REFUSED: readonly (readonly [string, string])[] = [
      ['an N below the floor', `scrypt$1023$8$5$${SALT}$${HASH}`],
      ['an N that is not a power of two', `scrypt$12288$8$5$${SALT}$${HASH}`],
      ['an N above the cap', `scrypt$262144$8$5$${SALT}$${HASH}`],
      ['an N of a saturated digit run', `scrypt$${'9'.repeat(400)}$8$5$${SALT}$${HASH}`],
      ['an r of zero', `scrypt$16384$0$5$${SALT}$${HASH}`],
      ['an r above 16', `scrypt$16384$17$5$${SALT}$${HASH}`],
      ['a p of zero', `scrypt$16384$8$0$${SALT}$${HASH}`],
      ['a p above 16', `scrypt$16384$8$17$${SALT}$${HASH}`],
      ['an N and r over the memory cap', `scrypt$131072$16$5$${SALT}$${HASH}`],
      ['trailing junk in a number', `scrypt$16384junk$8$5$${SALT}$${HASH}`],
      ['a negative number', `scrypt$-16384$8$5$${SALT}$${HASH}`],
      ['a non-numeric number', `scrypt$fast$8$5$${SALT}$${HASH}`],
      ['too few parts', `scrypt$16384$8$5$${SALT}`],
      ['too many parts', `scrypt$16384$8$5$${SALT}$${HASH}$extra`],
      ['a salt cut short', `scrypt$16384$8$5$${SALT.slice(0, 12)}$${HASH}`],
      ['a hash cut short', `scrypt$16384$8$5$${SALT}$${HASH.slice(0, 40)}`],
    ];

    it.each(REFUSED)('refuses %s before any derivation', async (_label, stored) => {
      const { runtime, derived } = countingRuntime();
      const hasher = new PasswordHasher(runtime);
      const scryptCalls = countingScrypt(hasher);
      await expect(hasher.verify(stored, 'pw')).rejects.toThrow(MalformedPasswordHashError);
      expect(() => hasher.needsRehash(stored)).toThrow(MalformedPasswordHashError);
      expect(derived).toEqual([]);
      expect(scryptCalls.calls).toEqual([]);
    });

    it('accepts a working set at the memory cap and refuses one over it, deriving for neither', () => {
      const hasher = new PasswordHasher(createFakeRuntime());
      // 128*131072*8 and 128*65536*16 are exactly the cap; needsRehash only parses.
      expect(hasher.needsRehash(`scrypt$131072$8$5$${SALT}$${HASH}`)).toBe(false);
      expect(hasher.needsRehash(`scrypt$65536$16$5$${SALT}$${HASH}`)).toBe(false);
      expect(() => hasher.needsRehash(`scrypt$131072$9$5$${SALT}$${HASH}`)).toThrow(
        MalformedPasswordHashError,
      );
    });

    it('runs a null, an undefined and an empty secret through one scrypt derivation each', async () => {
      const hasher = new PasswordHasher(createFakeRuntime());
      const scryptCalls = countingScrypt(hasher);
      const stored = await hasher.hash('pw'); // through the stand-in, so no real cost
      const before = scryptCalls.calls.length;
      expect(await hasher.verify(null, 'pw')).toBe(false);
      expect(await hasher.verify(undefined, 'pw')).toBe(false);
      expect(await hasher.verify(stored, '')).toBe(false);
      expect(scryptCalls.calls.slice(before)).toEqual([
        { N: 16_384, r: 8, p: 5 },
        { N: 16_384, r: 8, p: 5 },
        { N: 16_384, r: 8, p: 5 },
      ]);
    });

    it('rejects with the failure scrypt reports', async () => {
      const hasher = new PasswordHasher(createFakeRuntime());
      const failing = (
        _password: Uint8Array,
        _salt: Uint8Array,
        _keylen: number,
        _options: { N: number; r: number; p: number; maxmem: number },
        callback: (error: Error | null, derivedKey: Uint8Array) => void,
      ): void => {
        callback(new Error('working set over the memory cap'), new Uint8Array(0));
      };
      (hasher as unknown as { scrypt: unknown }).scrypt = failing;
      await expect(hasher.hash('pw')).rejects.toThrow('working set over the memory cap');
    });

    it('names node:crypto, the nodejs_compat flag and the pbkdf2 fallback when the module has no scrypt', () => {
      let error: unknown;
      try {
        scryptOf({});
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('node:crypto');
      expect(message).toContain('nodejs_compat');
      expect(message).toContain("algorithm: 'pbkdf2'");
    });
  });

  describe('pbkdf2 bounds in a stored hash', () => {
    it('rejects a digit run that saturates parseInt to Infinity', async () => {
      const hasher = new PasswordHasher(createFakeRuntime());
      // 400 nines parses to Infinity, which passes every `<=` bound and would
      // reach deriveBits — the disabled-bound case.
      const stored = `pbkdf2$${'9'.repeat(400)}$c2FsdA$aGFzaA`;
      await expect(hasher.verify(stored, 'pw')).rejects.toThrow(MalformedPasswordHashError);
    });

    it('rejects an iteration count above the supported work factor', async () => {
      const hasher = new PasswordHasher(createFakeRuntime());
      await expect(hasher.verify('pbkdf2$10000001$c2FsdA$aGFzaA', 'pw')).rejects.toThrow(
        /exceeds the maximum supported work factor/,
      );
    });

    it('accepts a real work factor at the cap', () => {
      const hasher = new PasswordHasher(createFakeRuntime(), { algorithm: 'pbkdf2' });
      // needsRehash reads the string alone, without deriving at this count.
      expect(hasher.needsRehash(`pbkdf2$10000000$${SALT}$${HASH}`)).toBe(false);
    });
  });

  it('hashes and verifies a password round-trip', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    const stored = await hasher.hash('mypassword123');
    expect(stored).toBeTruthy();
    expect(stored.startsWith('scrypt$')).toBe(true);

    const isValid = await hasher.verify(stored, 'mypassword123');
    expect(isValid).toBe(true);
  });

  it('returns false for wrong password', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    const stored = await hasher.hash('correct-password');
    const isValid = await hasher.verify(stored, 'wrong-password');
    expect(isValid).toBe(false);
  });

  it('produces different hashes for same password (random salt)', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    const hash1 = await hasher.hash('samepassword');
    const hash2 = await hasher.hash('samepassword');
    expect(hash1).not.toBe(hash2);

    // Both should verify
    expect(await hasher.verify(hash1, 'samepassword')).toBe(true);
    expect(await hasher.verify(hash2, 'samepassword')).toBe(true);
  });

  it('throws MalformedPasswordHashError for a plaintext password in the stored position (reversed arguments)', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify('plaintext-password', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('throws MalformedPasswordHashError for a malformed stored string', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify('not-a-valid-hash', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('names both stored formats when the string is neither', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    let error: unknown;
    try {
      await hasher.verify('plaintext-password', 'password');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(MalformedPasswordHashError);
    const message = (error as MalformedPasswordHashError).message;
    expect(message).toContain('scrypt$<N>$<r>$<p>$<salt>$<hash>');
    expect(message).toContain('pbkdf2$<iterations>$<salt>$<hash>');
    expect(message).toContain('STORED HASH');
    expect(message).toContain('SECRET');
  });

  it('throws MalformedPasswordHashError for a stored string with wrong prefix', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify('bcrypt$1000$salt$hash', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('throws MalformedPasswordHashError for a stored string with too few parts', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify('pbkdf2$1000$salt', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('throws MalformedPasswordHashError for a stored string with invalid iterations', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify('pbkdf2$notanumber$salt$hash', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('throws MalformedPasswordHashError for iterations with trailing junk', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    // `parseInt` would silently accept `100000junk` as `100000` and verify a
    // corrupted hash; the strict parse must reject it instead.
    await expect(hasher.verify('pbkdf2$100000junk$salt$hash', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('still verifies a genuinely valid hash', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    const stored = await hasher.hash('mypassword123');
    expect(await hasher.verify(stored, 'mypassword123')).toBe(true);
  });

  it('throws MalformedPasswordHashError for a stored string with zero iterations', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify('pbkdf2$0$salt$hash', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('throws MalformedPasswordHashError for a stored string with negative iterations', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify('pbkdf2$-1$salt$hash', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it('verifies against a manually constructed stored hash', async () => {
    const runtime = createFakeRuntime();
    const hasher = new PasswordHasher(runtime);

    // Hash a password, then verify the stored format
    const password = 'test-password';
    const stored = await hasher.hash(password);

    // The stored string should have 6 parts
    const parts = stored.split('$');
    expect(parts.length).toBe(6);
    expect(parts[0]).toBe('scrypt');
    expect(parts[1]).toBe('16384');
    expect(parts[2]).toBe('8');
    expect(parts[3]).toBe('5');

    // Verify works
    expect(await hasher.verify(stored, password)).toBe(true);
  });

  it.each([['an empty string', ''] as const, ...NOT_TEXT])(
    'hash refuses %s',
    async (_label, secret) => {
      const hasher = new PasswordHasher(createFakeRuntime());
      await expect(hasher.hash(secret as string)).rejects.toThrow(TypeError);
    },
  );

  it('verify answers false for a secret that is empty or not text, after the same work', async () => {
    const { runtime, derived } = countingRuntime();
    const hasher = new PasswordHasher(runtime, { algorithm: 'pbkdf2', iterations: 100_000 });
    // The hash an earlier release made of an empty password.
    const ofEmpty = await derive('', 100_000);
    for (const secret of ['', ...NOT_TEXT.map(([, value]) => value)]) {
      expect(await hasher.verify(ofEmpty, secret as string)).toBe(false);
    }
    expect(derived).toEqual(Array.from({ length: NOT_TEXT.length + 1 }, () => 100_000));
  });

  it.each([[null], [undefined]])(
    'verify answers false for the stored value %s, working at the configured count',
    async (stored) => {
      const { runtime, derived } = countingRuntime();
      const hasher = new PasswordHasher(runtime, { algorithm: 'pbkdf2', iterations: 120_000 });
      expect(await hasher.verify(stored, 'pw')).toBe(false);
      expect(derived).toEqual([120_000]);
    },
  );

  it('treats the composed and the decomposed form of a password as the same', async () => {
    const hasher = new PasswordHasher(createFakeRuntime(), {
      algorithm: 'pbkdf2',
      iterations: 100_000,
    });
    const composed = 'caf\u00e9';
    const decomposed = 'cafe\u0301';
    expect(composed).not.toBe(decomposed);
    expect(await hasher.verify(await hasher.hash(composed), decomposed)).toBe(true);
    expect(await hasher.verify(await hasher.hash(decomposed), composed)).toBe(true);
    expect(await hasher.verify(await hasher.hash(composed), 'cafe')).toBe(false);
  });

  it('handles unicode passwords', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    const password = '密码🔐password';
    const stored = await hasher.hash(password);
    expect(await hasher.verify(stored, password)).toBe(true);
    expect(await hasher.verify(stored, 'different')).toBe(false);
  });

  it('throws MalformedPasswordHashError for a stored string with invalid base64 hash', async () => {
    const hasher = new PasswordHasher(createFakeRuntime());
    // Valid prefix and iterations, but invalid base64 in salt/hash that throws
    await expect(hasher.verify('pbkdf2$1000$!!!$@@@', 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
  });

  it.each<[string, unknown]>([
    ['a hash cut short', `pbkdf2$100000$${SALT}$${HASH.slice(0, 40)}`],
    ['a hash that is too long', `pbkdf2$100000$${SALT}$${HASH}AAAA`],
    ['an empty hash', `pbkdf2$100000$${SALT}$`],
    ['a salt cut short', `pbkdf2$100000$${SALT.slice(0, 12)}$${HASH}`],
    ['a number', 42],
    ['an object', {}],
    ['an empty string', ''],
  ])('refuses %s as a stored value', async (_label, stored) => {
    const hasher = new PasswordHasher(createFakeRuntime());
    await expect(hasher.verify(stored as string, 'password')).rejects.toThrow(
      MalformedPasswordHashError,
    );
    expect(() => hasher.needsRehash(stored as string)).toThrow(MalformedPasswordHashError);
  });

  describe('needsRehash across algorithms and costs', () => {
    it('asks to rehash a hash in the other format', () => {
      expect(
        new PasswordHasher(createFakeRuntime()).needsRehash(`pbkdf2$1000000$${SALT}$${HASH}`),
      ).toBe(true);
      const pbkdf2Hasher = new PasswordHasher(createFakeRuntime(), { algorithm: 'pbkdf2' });
      expect(pbkdf2Hasher.needsRehash(`${SCRYPT_HEAD}${SALT}$${HASH}`)).toBe(true);
    });

    it('asks to rehash a scrypt hash below the configured cost in any number', () => {
      const hasher = new PasswordHasher(createFakeRuntime());
      expect(hasher.needsRehash(`scrypt$8192$8$5$${SALT}$${HASH}`)).toBe(true);
      expect(hasher.needsRehash(`scrypt$16384$4$5$${SALT}$${HASH}`)).toBe(true);
      expect(hasher.needsRehash(`scrypt$16384$8$2$${SALT}$${HASH}`)).toBe(true);
    });

    it('does not ask to rehash a scrypt hash at or above the configured cost', () => {
      const hasher = new PasswordHasher(createFakeRuntime());
      expect(hasher.needsRehash(`${SCRYPT_HEAD}${SALT}$${HASH}`)).toBe(false);
      expect(hasher.needsRehash(`scrypt$32768$16$16$${SALT}$${HASH}`)).toBe(false);
    });
  });

  describe('work factor', () => {
    it('hashes at 600,000 pbkdf2 iterations when pbkdf2 is configured', async () => {
      const stored = await new PasswordHasher(createFakeRuntime(), { algorithm: 'pbkdf2' }).hash(
        'pw',
      );
      expect(stored.split('$')[1]).toBe('600000');
    });

    it('hashes at a configured count', async () => {
      const hasher = new PasswordHasher(createFakeRuntime(), {
        algorithm: 'pbkdf2',
        iterations: 100_000,
      });
      const stored = await hasher.hash('pw');
      expect(stored.split('$')[1]).toBe('100000');
      expect(await hasher.verify(stored, 'pw')).toBe(true);
    });

    it.each([
      ['below the floor', 99_999],
      ['above the cap', 10_000_001],
      ['NaN', Number.NaN],
      ['a fraction', 100_000.5],
      ['infinity', Number.POSITIVE_INFINITY],
    ])('refuses %s at construction, naming the bounds and not the value', (_label, iterations) => {
      let error: unknown;
      try {
        new PasswordHasher(createFakeRuntime(), { algorithm: 'pbkdf2', iterations });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(TypeError);
      const message = (error as TypeError).message;
      expect(message).toContain('from 100000 to 10000000');
      expect(message).not.toContain(String(iterations));
    });

    it('reports a pbkdf2 hash below the configured count as needing a rehash', async () => {
      const old = await new PasswordHasher(createFakeRuntime(), {
        algorithm: 'pbkdf2',
        iterations: 100_000,
      }).hash('pw');
      expect(
        new PasswordHasher(createFakeRuntime(), { algorithm: 'pbkdf2' }).needsRehash(old),
      ).toBe(true);
    });

    it('does not ask to rehash a hash at the configured count', async () => {
      const hasher = new PasswordHasher(createFakeRuntime(), {
        algorithm: 'pbkdf2',
        iterations: 200_000,
      });
      expect(hasher.needsRehash(await hasher.hash('pw'))).toBe(false);
    });

    it('never downgrades a hash above the configured count', async () => {
      const strong = await new PasswordHasher(createFakeRuntime(), {
        algorithm: 'pbkdf2',
        iterations: 300_000,
      }).hash('pw');
      const lowered = new PasswordHasher(createFakeRuntime(), {
        algorithm: 'pbkdf2',
        iterations: 100_000,
      });
      expect(lowered.needsRehash(strong)).toBe(false);
    });

    it.each([
      ['plaintext', 'plaintext-password'],
      ['trailing junk', 'pbkdf2$100000junk$salt$hash'],
      ['zero iterations', 'pbkdf2$0$c2FsdA$aGFzaA'],
      ['over the cap', 'pbkdf2$10000001$c2FsdA$aGFzaA'],
      ['bad base64', 'pbkdf2$1000$!!!$@@@'],
    ])('refuses %s exactly as verify does', async (_label, stored) => {
      const hasher = new PasswordHasher(createFakeRuntime());
      expect(() => hasher.needsRehash(stored)).toThrow(MalformedPasswordHashError);
      await expect(hasher.verify(stored, 'pw')).rejects.toThrow(MalformedPasswordHashError);
    });

    it('drives the sign-in upgrade loop from a pbkdf2 hash to scrypt', async () => {
      const runtime = createFakeRuntime();
      let stored = await new PasswordHasher(runtime, {
        algorithm: 'pbkdf2',
        iterations: 100_000,
      }).hash('pw');
      const hasher = new PasswordHasher(runtime);
      if ((await hasher.verify(stored, 'pw')) && hasher.needsRehash(stored)) {
        stored = await hasher.hash('pw');
      }
      expect(stored.startsWith(SCRYPT_HEAD)).toBe(true);
      expect(hasher.needsRehash(stored)).toBe(false);
      expect(await hasher.verify(stored, 'pw')).toBe(true);
    });
  });
});
