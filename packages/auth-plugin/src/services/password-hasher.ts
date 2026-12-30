/**
 * Password hashing service: scrypt for new hashes, with stored PBKDF2-SHA256
 * hashes still verified.
 *
 * @module
 */

import type { IRuntimeServices } from '@setu-ts/common';
import { describeValueKind } from '@setu-ts/common';
import { toBuffer } from '../utils/buffer.ts';
import { requireMethods } from '../utils/options.ts';

/**
 * Default PBKDF2-SHA256 work factor, used when `algorithm: 'pbkdf2'` is
 * configured without `iterations`. Raised from 100,000; existing hashes keep
 * verifying because `verify` reads the count stored in each hash, and
 * `needsRehash` tells the application when to upgrade one.
 */
const DEFAULT_ITERATIONS = 600_000;
/**
 * Lowest configurable PBKDF2 work factor — the previous default, so no
 * configuration is weaker than what shipped before. It is also the most a
 * deployed Worker is reported to accept.
 */
const MIN_ITERATIONS = 100_000;
const HASH_LENGTH = 32; // 256 bits
const SALT_LENGTH = 16; // 128 bits

/**
 * scrypt cost for NEW hashes, as RFC 7914 parameters: N (CPU/memory cost),
 * r (block size), p (lanes). Not configurable; every stored hash records the
 * cost it was made with, so raising these constants later only affects new
 * hashes and `needsRehash`.
 */
const DEFAULT_SCRYPT_N = 16_384; // 2^14
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 5;

/**
 * What `verify` accepts from a stored scrypt hash: N a power of two between
 * these bounds, r and p at most 16 each, and the parameters' 128*N*r-byte
 * working set at most 128 MiB. A sanity cap, not a policy: it exists so a
 * corrupted or hostile hash cannot drive an unbounded key derivation.
 */
const MIN_SCRYPT_N = 1_024; // 2^10
const MAX_SCRYPT_N = 131_072; // 2^17
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 16;
const MAX_SCRYPT_MEMORY = 128 * 1024 * 1024; // 128 MiB of working set

/**
 * Largest PBKDF2 iteration count `verify` will accept from a stored credential,
 * and the largest a hasher may be configured with. A sanity cap, not a policy:
 * it exists so a corrupted or hostile hash cannot drive an unbounded key
 * derivation.
 */
const MAX_ITERATIONS = 10_000_000;

/**
 * The asynchronous `scrypt` of `node:crypto`, as this class calls it: the
 * password and the salt as bytes, the length in bytes, the cost, and a
 * callback carrying the derived bytes or the failure.
 */
type ScryptFunction = (
  password: Uint8Array,
  salt: Uint8Array,
  keylen: number,
  options: { readonly N: number; readonly r: number; readonly p: number; readonly maxmem: number },
  callback: (error: Error | null, derivedKey: Uint8Array) => void,
) => void;

/**
 * The Error for hashing with scrypt where `node:crypto` is unusable — the
 * dynamic import failed, or the module it resolved has no `scrypt`.
 *
 * @param cause - The import failure, when there was one
 * @returns The Error `hash` and `verify` reject with
 */
function scryptNeedsNodeCryptoError(cause?: unknown): Error {
  return new Error(
    "PasswordHasher: the 'scrypt' algorithm needs node:crypto; a Worker needs " +
      "the nodejs_compat flag, and algorithm: 'pbkdf2' works without it.",
    cause === undefined ? {} : { cause },
  );
}

/**
 * The `scrypt` function of a loaded `node:crypto` module. Internal seam:
 * exported from this module for tests and not from the package barrel, so
 * tests can stand in for the loaded module, whose `scrypt` a runtime without
 * `node:crypto` lacks.
 *
 * @param nodeCrypto - What `await import('node:crypto')` resolved to
 * @returns The module's asynchronous `scrypt`
 * @throws {Error} When the module has no `scrypt` function: it says scrypt
 *   needs `node:crypto`, that a Worker needs the `nodejs_compat` flag, and
 *   that `algorithm: 'pbkdf2'` works without it
 */
export function scryptOf(nodeCrypto: { readonly scrypt?: unknown }): ScryptFunction {
  const scrypt: unknown = nodeCrypto.scrypt;
  if (typeof scrypt !== 'function') {
    throw scryptNeedsNodeCryptoError();
  }
  // The runtime check above is the only shape guarantee `node:crypto` gives.
  return scrypt as ScryptFunction;
}

/**
 * Thrown by {@linkcode PasswordHasher.verify} when the stored value is not a
 * well-formed `scrypt$<N>$<r>$<p>$<salt>$<hash>` or
 * `pbkdf2$<iterations>$<salt>$<hash>` string.
 *
 * This usually means the arguments were passed in reverse order — a plaintext
 * password in the `stored` position makes every correct verification fail, so
 * it is reported loudly here instead of indistinguishably as `false`.
 *
 * @example
 * ```typescript
 * try {
 *   const ok = await hasher.verify(stored, password);
 * } catch (error) {
 *   if (error instanceof MalformedPasswordHashError) {
 *     // The stored credential is corrupt, or verify's arguments are swapped
 *   }
 * }
 * ```
 * @since 0.3.0
 */
export class MalformedPasswordHashError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'MalformedPasswordHashError';
}

/**
 * Options for {@linkcode PasswordHasher}.
 *
 * @since 0.10.0
 */
export interface PasswordHasherOptions {
  /**
   * The algorithm for NEW hashes: `'scrypt'` (default) or `'pbkdf2'`.
   *
   * `verify` reads the algorithm recorded in each stored hash, so this choice
   * only decides what `hash` writes and which cost a verification of a `null`
   * stored value is worked at. scrypt needs `node:crypto`; PBKDF2-SHA256 uses
   * Web Crypto and works without it.
   *
   * @since 0.15.0
   */
  readonly algorithm?: 'scrypt' | 'pbkdf2';

  /**
   * PBKDF2-SHA256 iterations for NEW hashes: an integer from 100,000 to
   * 10,000,000, default 600,000. Accepted only together with
   * `algorithm: 'pbkdf2'`; scrypt's cost is fixed. `verify` ignores it — every
   * hash records its own count — so changing it never breaks a stored
   * credential.
   *
   * A deployed Worker is reported to refuse PBKDF2 counts above 100,000; a
   * Workers application passes `algorithm: 'pbkdf2', iterations: 100_000`.
   */
  readonly iterations?: number;
}

/**
 * A parsed stored credential: `pbkdf2$<iterations>$<salt>$<hash>` or
 * `scrypt$<N>$<r>$<p>$<salt>$<hash>`, salt and hash in base64url.
 */
type StoredHash =
  | {
      readonly algorithm: 'pbkdf2';
      readonly iterations: number;
      readonly salt: Uint8Array;
      readonly hash: Uint8Array;
    }
  | {
      readonly algorithm: 'scrypt';
      readonly N: number;
      readonly r: number;
      readonly p: number;
      readonly salt: Uint8Array;
      readonly hash: Uint8Array;
    };

/**
 * Password hasher. New hashes use scrypt by default, or PBKDF2-SHA256 with
 * `algorithm: 'pbkdf2'`; each stored hash names its own algorithm and cost,
 * so `verify` accepts both formats and `needsRehash` tells the application
 * when to replace one.
 *
 * @example
 * ```typescript
 * const hasher = new PasswordHasher(runtime); // scrypt, N=16384, r=8, p=5
 * if (await hasher.verify(user.passwordHash, password)) {
 *   if (hasher.needsRehash(user.passwordHash)) {
 *     await users.update(user.id, { passwordHash: await hasher.hash(password) });
 *   }
 * }
 * ```
 */
export class PasswordHasher {
  private readonly runtime: IRuntimeServices;
  private readonly algorithm: 'scrypt' | 'pbkdf2';
  private readonly iterations: number;
  /**
   * The asynchronous `scrypt` of `node:crypto`, loaded at the first scrypt
   * derivation and kept, so the module is imported once.
   */
  private scrypt: ScryptFunction | undefined;

  /**
   * @param runtime - Runtime services supplying `randomBytes` and, for stored
   *   PBKDF2 hashes, `subtle.importKey` and `subtle.deriveBits`
   * @param options - Algorithm and work factor for new hashes
   * @throws {TypeError} If `options.algorithm` is neither `'scrypt'` nor
   *   `'pbkdf2'`, or `options.iterations` is given without
   *   `algorithm: 'pbkdf2'`, or is not an integer from 100,000 to 10,000,000,
   *   or `runtime` lacks `randomBytes`, `subtle.importKey` or `subtle.deriveBits`
   */
  constructor(runtime: IRuntimeServices, options: PasswordHasherOptions = {}) {
    const algorithm = options.algorithm ?? 'scrypt';
    if (algorithm !== 'scrypt' && algorithm !== 'pbkdf2') {
      // The refused value is not repeated in the message.
      throw new TypeError("PasswordHasher option 'algorithm' must be 'scrypt' or 'pbkdf2'.");
    }
    if (options.iterations !== undefined && algorithm !== 'pbkdf2') {
      throw new TypeError(
        "PasswordHasher option 'iterations' is only accepted with option 'algorithm' " +
          "set to 'pbkdf2'.",
      );
    }
    const iterations = options.iterations ?? DEFAULT_ITERATIONS;
    // `Number.isInteger` refuses NaN, infinities and fractions: an unset
    // environment variable read through `Number(...)` is NaN, and a work
    // factor that silently fell back would weaken every new hash.
    if (
      !Number.isInteger(iterations) ||
      iterations < MIN_ITERATIONS ||
      iterations > MAX_ITERATIONS
    ) {
      throw new TypeError(
        `PasswordHasher option 'iterations' must be an integer from ${MIN_ITERATIONS} to ` +
          `${MAX_ITERATIONS}.`,
      );
    }
    this.runtime = requireMethods('PasswordHasher', 'runtime', runtime, ['randomBytes']);
    // Kept even with scrypt: a stored pbkdf2$… hash must keep verifying
    // whatever this hasher is configured to write.
    requireMethods('PasswordHasher', 'runtime.subtle', runtime.subtle, ['importKey', 'deriveBits']);
    this.algorithm = algorithm;
    this.iterations = iterations;
  }

  /**
   * Hash a secret (password) with a random salt.
   *
   * The secret is normalized to Unicode NFC first, as {@linkcode verify} does, so
   * the same password typed on two systems gives the same hash.
   *
   * New hashes use scrypt (N=16384, r=8, p=5) unless `algorithm: 'pbkdf2'` is
   * configured.
   *
   * @param secret - The password to hash; an account without a password stores no hash
   * @returns Stored string in format `scrypt$<N>$<r>$<p>$<salt>$<hash>`, or
   *   `pbkdf2$<iterations>$<salt>$<hash>` with `algorithm: 'pbkdf2'`
   * @throws {TypeError} If `secret` is not a non-empty string, as with a form field left empty
   * @throws {Error} If `node:crypto` is unavailable where scrypt needs it
   */
  async hash(secret: string): Promise<string> {
    if (typeof secret !== 'string' || secret === '') {
      throw new TypeError(
        `PasswordHasher.hash needs a non-empty string; received ${describeValueKind(secret)}.`,
      );
    }
    const salt = this.runtime.randomBytes(SALT_LENGTH);
    const hash =
      this.algorithm === 'scrypt'
        ? await this.deriveScrypt(
            secret,
            salt,
            DEFAULT_SCRYPT_N,
            DEFAULT_SCRYPT_R,
            DEFAULT_SCRYPT_P,
          )
        : await this.derivePbkdf2(secret, salt, this.iterations);
    const head =
      this.algorithm === 'scrypt'
        ? `scrypt$${DEFAULT_SCRYPT_N}$${DEFAULT_SCRYPT_R}$${DEFAULT_SCRYPT_P}$`
        : `pbkdf2$${this.iterations}$`;
    return `${head}${this.base64UrlEncode(salt)}$${this.base64UrlEncode(hash)}`;
  }

  /**
   * Verify a secret against a stored hash.
   *
   * The algorithm and its numbers are read from the stored hash itself, so a
   * `pbkdf2$…` hash keeps verifying whatever this hasher is configured with,
   * and a `scrypt$…` hash is refused unless its numbers are in the supported
   * ranges. A wrong secret returns `false`; a stored value that is neither a
   * well-formed hash string throws {@linkcode MalformedPasswordHashError},
   * because that shape of failure is a programming error (most often reversed
   * arguments) rather than a failed login.
   *
   * With no stored hash the answer is `false` after the same work as a real
   * check with the configured algorithm, so `verify(user?.passwordHash, password)` does
   * not show by its speed that an account does not exist. A hash still in the
   * other algorithm, or at another cost, takes its own time until it is
   * renewed; rehash it on login ({@linkcode needsRehash}). An empty or
   * non-text secret is `false` too, after the same work.
   *
   * @param stored - The stored hash string in `scrypt$<N>$<r>$<p>$<salt>$<hash>` or
   *   `pbkdf2$<iterations>$<salt>$<hash>` format, or `null` / `undefined` for an account
   *   that does not exist or has no password
   * @param secret - The password to verify
   * @returns `true` if the secret matches, `false` otherwise
   * @throws {MalformedPasswordHashError} If `stored` is anything else than a well-formed
   *   hash string, `null` or `undefined`
   */
  async verify(stored: string | null | undefined, secret: string): Promise<boolean> {
    const parsed =
      stored === null || stored === undefined ? this.absentStored() : this.parseStoredHash(stored);
    const usable = typeof secret === 'string' && secret !== '';
    const actualHash = await this.deriveHash(usable ? secret : '', parsed);

    // Constant-time comparison
    const matches = this.constantTimeCompare(actualHash, parsed.hash);
    return matches && usable && stored !== null && stored !== undefined;
  }

  /**
   * Reports whether a stored hash was made with the other algorithm, or with a
   * lower cost than this hasher is configured for, so the application re-hashes
   * it after the next successful {@linkcode PasswordHasher.verify} — the only
   * moment the plaintext is available.
   *
   * A hash at or above the configured cost reports `false`, so lowering the
   * configuration never downgrades a stored credential.
   *
   * @param stored - The stored hash string in either stored format
   * @returns `true` when the hash should be replaced
   * @throws {MalformedPasswordHashError} On every input `verify` refuses
   * @since 0.10.0
   */
  needsRehash(stored: string): boolean {
    const parsed = this.parseStoredHash(stored);
    if (parsed.algorithm !== this.algorithm) return true;
    if (parsed.algorithm === 'pbkdf2') return parsed.iterations < this.iterations;
    return (
      parsed.N < DEFAULT_SCRYPT_N || parsed.r < DEFAULT_SCRYPT_R || parsed.p < DEFAULT_SCRYPT_P
    );
  }

  /**
   * The stored-shaped value a missing credential is verified against: the
   * configured algorithm with its configured numbers and no bytes, so the
   * answer takes the same work as a real check.
   */
  private absentStored(): StoredHash {
    const salt = new Uint8Array(SALT_LENGTH);
    const hash = new Uint8Array(HASH_LENGTH);
    return this.algorithm === 'scrypt'
      ? {
          algorithm: 'scrypt',
          N: DEFAULT_SCRYPT_N,
          r: DEFAULT_SCRYPT_R,
          p: DEFAULT_SCRYPT_P,
          salt,
          hash,
        }
      : { algorithm: 'pbkdf2', iterations: this.iterations, salt, hash };
  }

  /**
   * Parses a stored credential, refusing a malformed one. The single parse
   * `verify` and `needsRehash` share, so the two cannot disagree about which
   * inputs are well-formed.
   */
  private parseStoredHash(stored: unknown): StoredHash {
    const parts = typeof stored === 'string' ? stored.split('$') : [];
    if (parts[0] === 'scrypt' && parts.length === 6) {
      const N = this.parseScryptNumber(parts[1], 'N');
      const r = this.parseScryptNumber(parts[2], 'r');
      const p = this.parseScryptNumber(parts[3], 'p');
      // The N range check runs before the power-of-two bit test, so a digit
      // run that saturates `parseInt` to Infinity is refused as out of range
      // and never reaches the bitwise operator.
      if (N < MIN_SCRYPT_N || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0) {
        throw new MalformedPasswordHashError(
          `the stored credential's N part must be a power of two from ${MIN_SCRYPT_N} to ` +
            `${MAX_SCRYPT_N}`,
        );
      }
      if (r < 1 || r > MAX_SCRYPT_R) {
        throw new MalformedPasswordHashError(
          `the stored credential's r part must be a number from 1 to ${MAX_SCRYPT_R}`,
        );
      }
      if (p < 1 || p > MAX_SCRYPT_P) {
        throw new MalformedPasswordHashError(
          `the stored credential's p part must be a number from 1 to ${MAX_SCRYPT_P}`,
        );
      }
      if (128 * N * r > MAX_SCRYPT_MEMORY) {
        throw new MalformedPasswordHashError(
          `the stored credential's N and r parts exceed the supported working set of ` +
            `${MAX_SCRYPT_MEMORY} bytes`,
        );
      }
      return { algorithm: 'scrypt', N, r, p, ...this.saltAndHashOf(parts[4], parts[5]) };
    }
    if (parts[0] === 'pbkdf2' && parts.length === 4) {
      // Strict digits-only parse: `parseInt` would accept trailing junk
      // (`100000junk` → `100000`) and treat a corrupted hash as well-formed.
      if (!/^\d+$/.test(parts[1])) {
        throw new MalformedPasswordHashError(
          `the stored credential's iterations part '${parts[1]}' is not a positive integer`,
        );
      }
      // `parseInt` saturates to Infinity past ~308 digits, and Infinity passes
      // every `<=` bound — the classic disabled-bound case — so a corrupted hash
      // carrying a long digit run would otherwise reach `deriveBits`. The upper
      // bound below catches it: every value `/^\d+$/` admits that is not a safe
      // integer also exceeds MAX_ITERATIONS, so no separate finiteness check is
      // reachable. The bound is a sanity cap, well above any real work factor.
      const iterations = parseInt(parts[1], 10);
      if (iterations <= 0) {
        throw new MalformedPasswordHashError(
          `the stored credential's iterations part '${parts[1]}' is not a positive integer`,
        );
      }
      if (iterations > MAX_ITERATIONS) {
        throw new MalformedPasswordHashError(
          `the stored credential's iterations part '${parts[1]}' exceeds the maximum supported ` +
            `work factor (${MAX_ITERATIONS})`,
        );
      }
      return { algorithm: 'pbkdf2', iterations, ...this.saltAndHashOf(parts[2], parts[3]) };
    }
    throw new MalformedPasswordHashError(
      'the stored credential is not a scrypt$<N>$<r>$<p>$<salt>$<hash> or a ' +
        'pbkdf2$<iterations>$<salt>$<hash> string — ' +
        'check that the STORED HASH is passed first and the SECRET second to PasswordHasher.verify; ' +
        `received ${describeValueKind(stored)}`,
    );
  }

  /**
   * Strictly parses one digits-only number of a stored scrypt credential;
   * `parseInt` alone would accept trailing junk (`16384junk` → `16384`). A
   * digit run too long for a safe integer saturates to `Infinity` here and is
   * refused by the range bound that follows.
   */
  private parseScryptNumber(part: string, name: 'N' | 'r' | 'p'): number {
    const parsed = /^\d+$/.test(part) ? parseInt(part, 10) : 0;
    if (parsed <= 0) {
      throw new MalformedPasswordHashError(
        `the stored credential's ${name} part is not a positive integer`,
      );
    }
    return parsed;
  }

  /**
   * Decodes and checks the base64url salt and hash that both stored formats
   * end with.
   */
  private saltAndHashOf(
    saltPart: string,
    hashPart: string,
  ): {
    salt: Uint8Array;
    hash: Uint8Array;
  } {
    let salt: Uint8Array;
    let hash: Uint8Array;
    try {
      salt = this.base64UrlDecode(saltPart);
      hash = this.base64UrlDecode(hashPart);
    } catch {
      throw new MalformedPasswordHashError(
        "the stored credential's salt/hash parts are not valid base64url",
      );
    }
    // Cut short, by a database column for example: a shorter hash would never
    // match, and a shorter salt is not one this class wrote.
    if (salt.length < SALT_LENGTH || hash.length !== HASH_LENGTH) {
      throw new MalformedPasswordHashError(
        `the stored credential is incomplete: its salt needs ${SALT_LENGTH} bytes or more and its ` +
          `hash ${HASH_LENGTH} bytes`,
      );
    }
    return { salt, hash };
  }

  /**
   * Derives with the parsed stored hash's algorithm, so a credential keeps
   * verifying at the algorithm and cost it was written with.
   */
  private deriveHash(secret: string, parsed: StoredHash): Promise<Uint8Array> {
    return parsed.algorithm === 'scrypt'
      ? this.deriveScrypt(secret, parsed.salt, parsed.N, parsed.r, parsed.p)
      : this.derivePbkdf2(secret, parsed.salt, parsed.iterations);
  }

  /**
   * Derives with scrypt, loading it from `node:crypto` here at the first use
   * and keeping the function on the instance, so a runtime without the module
   * (a Worker without the `nodejs_compat` flag) meets the refusal only when
   * scrypt is really needed.
   */
  private async deriveScrypt(
    secret: string,
    salt: Uint8Array,
    N: number,
    r: number,
    p: number,
  ): Promise<Uint8Array> {
    let scrypt = this.scrypt;
    if (scrypt === undefined) {
      let nodeCrypto: { readonly scrypt?: unknown };
      try {
        nodeCrypto = await import('node:crypto');
      } catch (cause) {
        throw scryptNeedsNodeCryptoError(cause);
      }
      scrypt = scryptOf(nodeCrypto);
      this.scrypt = scrypt;
    }
    // RFC 7914's working set is 128*N*r bytes. Node refuses a derivation whose
    // working set would exceed maxmem (default 32 MiB), so the cap is computed
    // from the parameters in use, with headroom for the p mixing passes.
    const maxmem = 128 * N * r * p * 2;
    return await new Promise<Uint8Array>((resolve, reject) => {
      scrypt(
        new TextEncoder().encode(secret.normalize('NFC')),
        salt,
        HASH_LENGTH,
        { N, r, p, maxmem },
        (error: Error | null, derivedKey: Uint8Array) => {
          if (error !== null) {
            reject(error);
          } else {
            resolve(new Uint8Array(derivedKey));
          }
        },
      );
    });
  }

  /**
   * Derive a hash using PBKDF2-SHA256.
   */
  private async derivePbkdf2(
    secret: string,
    salt: Uint8Array,
    iterations: number,
  ): Promise<Uint8Array> {
    const keyMaterial = await this.runtime.subtle.importKey(
      'raw',
      // NFC, so 'é' as one character and as two are the same password.
      toBuffer(new TextEncoder().encode(secret.normalize('NFC'))),
      { name: 'PBKDF2' },
      false,
      ['deriveBits'],
    );

    const derivedBits = await this.runtime.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: toBuffer(salt),
        iterations,
        hash: 'SHA-256',
      },
      keyMaterial,
      HASH_LENGTH * 8, // bits
    );

    return new Uint8Array(derivedBits);
  }

  /**
   * Base64url encode bytes.
   */
  private base64UrlEncode(bytes: Uint8Array): string {
    const binary = String.fromCharCode(...bytes);
    const base64 = btoa(binary);
    return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /**
   * Base64url decode to bytes.
   */
  private base64UrlDecode(input: string): Uint8Array {
    let base64 = input.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) {
      base64 += '=';
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  /**
   * Constant-time comparison to prevent timing attacks.
   */
  private constantTimeCompare(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) {
      return false;
    }

    let result = 0;
    for (let i = 0; i < a.length; i++) {
      result |= a[i] ^ b[i];
    }

    return result === 0;
  }
}
