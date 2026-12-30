/**
 * Pure flag evaluation logic — `enabled: false` first, deterministic
 * percentage bucket.
 *
 * NOT exported from the barrel; consumed internally by providers and tested directly.
 *
 * @module
 */

import type { FlagContext } from '@setu-ts/common';
import type { FlagDefinition } from '../interfaces/index.ts';

// ── MurmurHash3 x86 32-bit ─────────────────────────────────────────────────

const MURMUR_C1 = 0xcc9e2d51;
const MURMUR_C2 = 0x1b873593;

/** Rotates a 32-bit value left by `bits` positions. */
function rotateLeft(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/**
 * MurmurHash3 x86 32-bit hash over UTF-8 bytes.
 *
 * Accepts a string (encoded as UTF-8) or a byte array. The seed is taken
 * modulo 2^32. Verified against the published vectors, including
 * `murmur3("test", 0) === 0xba6bd213`.
 *
 * @param input - Text or bytes to hash.
 * @param seed - Seed value.
 * @returns Unsigned 32-bit hash value.
 * @since 0.15.0
 */
export function murmur3(input: string | Uint8Array, seed: number): number {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let hash = seed >>> 0;
  const blockCount = Math.floor(bytes.length / 4);

  for (let block = 0; block < blockCount; block++) {
    const offset = block * 4;
    let k =
      (bytes[offset] |
        (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 24)) >>>
      0;
    k = rotateLeft(Math.imul(k, MURMUR_C1), 15);
    k = Math.imul(k, MURMUR_C2) >>> 0;
    hash ^= k;
    hash = rotateLeft(hash, 13);
    hash = (Math.imul(hash, 5) + 0xe6546b64) >>> 0;
  }

  const tailOffset = blockCount * 4;
  const tailLength = bytes.length - tailOffset;
  if (tailLength > 0) {
    let k = bytes[tailOffset];
    if (tailLength > 1) {
      k |= bytes[tailOffset + 1] << 8;
    }
    if (tailLength > 2) {
      k |= bytes[tailOffset + 2] << 16;
    }
    k = rotateLeft(Math.imul(k, MURMUR_C1), 15);
    k = Math.imul(k, MURMUR_C2) >>> 0;
    hash ^= k;
  }

  hash ^= bytes.length;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * Deterministic bucket value [0, 9999] for a `(flag, userId)` pair.
 *
 * The flag seeds the hash of the user id, so the two texts are never joined
 * and a colon in one text cannot move a pair onto another pair's placement.
 *
 * @param flag - Flag name.
 * @param userId - User identifier.
 * @returns Bucket index between 0 and 9999 inclusive.
 */
export function bucket(flag: string, userId: string): number {
  return murmur3(userId, murmur3(flag, 0)) % 10_000;
}

/**
 * The definition of a flag that is the map's own property. A flag named like
 * an inherited member (`constructor`, `toString`) is unknown unless it is
 * defined.
 *
 * @param flags - The checked flag map
 * @param flag - Flag name
 * @returns The definition, or `undefined` when the map does not define the flag
 */
export function ownFlag(
  flags: Readonly<Record<string, FlagDefinition>>,
  flag: string,
): FlagDefinition | undefined {
  return Object.hasOwn(flags, flag) ? flags[flag] : undefined;
}

/**
 * Evaluates whether a flag is enabled for the given context.
 *
 * Precedence:
 * 1. `def === undefined` → `false`
 * 2. `enabled === false` → `false` (for everyone, listed users included)
 * 3. `tenants` present and `context?.tenantId` not in it → `false` (a
 *    restriction, ahead of the user allowlist: a non-matching tenant is
 *    `false` even with the user allowlisted)
 * 4. `users` allowlist contains `context?.userId` → `true` (ahead of the
 *    percentage rollout)
 * 5. `percentage` present → deterministic bucket check. A percentage of
 *    `>= 100` is on and `<= 0` is off for everyone, before any hashing. The
 *    threshold is `Math.round(percentage * 100)` steps of 0.01, so a
 *    percentage above 0 that rounds to 0 steps is off.
 * 6. otherwise → `true`
 *
 * @param flag - Flag name.
 * @param def - Flag definition (may be `undefined`).
 * @param context - Targeting context.
 * @returns Whether the flag is enabled.
 */
export function evaluateFlag(
  flag: string,
  def: FlagDefinition | undefined,
  context: FlagContext | undefined,
): boolean {
  // Unknown flag → false (committed contract)
  if (def === undefined) {
    return false;
  }

  // Explicitly disabled — off for everyone, listed users included.
  if (def.enabled === false) {
    return false;
  }

  // Tenant restriction — ahead of the user allowlist. A flag scoped to
  // certain tenants is `false` for any context whose tenant is not in the
  // list, including a context with no tenant at all. When `tenants` is
  // absent (or empty) the rule is inert and evaluation continues.
  if (
    def.tenants !== undefined &&
    def.tenants.length > 0 &&
    (context?.tenantId === undefined || !def.tenants.includes(context.tenantId))
  ) {
    return false;
  }

  // User allowlist — on ahead of the percentage rollout.
  if (
    def.users !== undefined &&
    def.users.length > 0 &&
    context?.userId !== undefined &&
    def.users.includes(context.userId)
  ) {
    return true;
  }

  // Percentage rollout, in steps of 0.01.
  if (def.percentage !== undefined) {
    if (def.percentage >= 100) {
      return true;
    }
    if (def.percentage <= 0) {
      return false;
    }
    const steps = Math.round(def.percentage * 100);
    if (steps <= 0) {
      return false;
    }
    if (context?.userId === undefined) {
      return false;
    }
    return bucket(flag, context.userId) < steps;
  }

  // Default: enabled
  return true;
}
