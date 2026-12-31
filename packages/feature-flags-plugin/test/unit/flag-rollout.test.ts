/**
 * Rollout placement proofs for the flag evaluator — hash vectors,
 * bucket separation, percentage steps, distribution, independence,
 * monotonicity, and the evaluation order.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { bucket, evaluateFlag, murmur3 } from '../../src/evaluation/flag-evaluator.ts';
import type { FlagDefinition } from '../../src/interfaces/index.ts';

/** Asserts a count is within four standard deviations of `expectedShare`. */
function expectWithinFourSd(count: number, expectedShare: number, n: number): void {
  const share = count / n;
  const tolerance = 4 * Math.sqrt((expectedShare * (1 - expectedShare)) / n);
  expect(share).toBeGreaterThanOrEqual(expectedShare - tolerance);
  expect(share).toBeLessThanOrEqual(expectedShare + tolerance);
}

/** Counts how many users are on for a percentage rollout of `flag`. */
function countOn(flag: string, userIds: readonly string[], percentage: number): number {
  const def: FlagDefinition = { enabled: true, percentage };
  let count = 0;
  for (const userId of userIds) {
    if (evaluateFlag(flag, def, { userId })) {
      count++;
    }
  }
  return count;
}

describe('flag-rollout', () => {
  describe('murmur3', () => {
    it('matches the published MurmurHash3 x86 32-bit vectors', () => {
      const vectors: ReadonlyArray<readonly [string, number, number]> = [
        ['', 0, 0x00000000],
        ['', 1, 0x514e28b7],
        ['', 0xffffffff, 0x81f16f39],
        ['test', 0, 0xba6bd213],
        ['test', 0x9747b28c, 0x704b81dc],
        ['Hello, world!', 0, 0xc0363e43],
        ['Hello, world!', 0x9747b28c, 0x24884cba],
        ['The quick brown fox jumps over the lazy dog', 0, 0x2e4ff723],
        ['The quick brown fox jumps over the lazy dog', 0x9747b28c, 0x2fa826cd],
      ];
      for (const [input, seed, expected] of vectors) {
        expect(murmur3(input, seed)).toBe(expected);
      }
      // Byte input hashes the same bytes as the UTF-8 encoding of the text.
      expect(murmur3(new TextEncoder().encode('test'), 0)).toBe(0xba6bd213);
    });

    it('handles tail lengths 1, 2 and 3', () => {
      expect(murmur3('a', 0)).toBe(0x3c2569b2);
      expect(murmur3('ab', 0)).toBe(0x9bbfd75f);
      expect(murmur3('abc', 0)).toBe(0xb3dd93fa);
    });
  });

  describe('bucket', () => {
    it('seeds the user hash from the flag hash and takes the value modulo 10000', () => {
      expect(bucket('flag', 'user')).toBe(murmur3('user', murmur3('flag', 0)) % 10_000);
      expect(bucket('rollout', 'user-42')).toBe(murmur3('user-42', murmur3('rollout', 0)) % 10_000);
    });

    it('never joins flag and user, so a:b/c and a/b:c are placed separately', () => {
      expect(bucket('a:b', 'c')).toBe(2799);
      expect(bucket('a', 'b:c')).toBe(7330);
      expect(bucket('a:b', 'c')).not.toBe(bucket('a', 'b:c'));
    });
  });

  describe('percentage steps', () => {
    it('uses Math.round(percentage * 100) steps of 0.01', () => {
      // bucket("flag", "user") = 3938.
      expect(evaluateFlag('flag', { enabled: true, percentage: 39.38 }, { userId: 'user' })).toBe(
        false,
      );
      expect(evaluateFlag('flag', { enabled: true, percentage: 39.39 }, { userId: 'user' })).toBe(
        true,
      );
      // 0.07 is 7 steps: bucket 6 is on, bucket 7 is off.
      let onUser: string | undefined;
      let offUser: string | undefined;
      for (let i = 0; i < 10_000 && (onUser === undefined || offUser === undefined); i++) {
        const userId = `step-${i}`;
        if (bucket('steps', userId) === 6) {
          onUser = userId;
        }
        if (bucket('steps', userId) === 7) {
          offUser = userId;
        }
      }
      expect(onUser).toBeDefined();
      expect(offUser).toBeDefined();
      if (onUser !== undefined && offUser !== undefined) {
        expect(evaluateFlag('steps', { enabled: true, percentage: 0.07 }, { userId: onUser })).toBe(
          true,
        );
        expect(
          evaluateFlag('steps', { enabled: true, percentage: 0.07 }, { userId: offUser }),
        ).toBe(false);
      }
    });

    it('treats >= 100 as on and <= 0 as off before any hashing', () => {
      expect(evaluateFlag('flag', { enabled: true, percentage: 100 }, undefined)).toBe(true);
      expect(evaluateFlag('flag', { enabled: true, percentage: 150 }, undefined)).toBe(true);
      expect(evaluateFlag('flag', { enabled: true, percentage: 0 }, undefined)).toBe(false);
      expect(evaluateFlag('flag', { enabled: true, percentage: -5 }, undefined)).toBe(false);
    });

    it('a percentage above 0 that rounds to 0 steps is off', () => {
      const def: FlagDefinition = { enabled: true, percentage: 0.004 };
      for (let i = 0; i < 1000; i++) {
        expect(evaluateFlag('flag', def, { userId: `user-${i}` })).toBe(false);
      }
    });
  });

  describe('distribution', () => {
    it('places 200,000 user-0… users at 0.1, 1, 2, 10 and 50 percent within four standard deviations', () => {
      const users: string[] = [];
      for (let i = 0; i < 200_000; i++) {
        users.push(`user-${i}`);
      }
      for (const percentage of [0.1, 1, 2, 10, 50]) {
        expectWithinFourSd(
          countOn('rollout-flag', users, percentage),
          percentage / 100,
          users.length,
        );
      }
    });

    it('places flag pairs differing in one character independently at 2 and 50 percent', () => {
      const users: string[] = [];
      for (let i = 0; i < 200_000; i++) {
        users.push(`user-${i}`);
      }
      const pairs: ReadonlyArray<readonly [string, string]> = [
        ['flag-a', 'flag-b'],
        ['flag-c', 'flag-d'],
        ['flag-e', 'flag-f'],
        ['flag-g', 'flag-h'],
        ['flag-i', 'flag-j'],
        ['flag-k', 'flag-l'],
        ['flag-m', 'flag-n'],
        ['flag-o', 'flag-p'],
        ['flag-q', 'flag-r'],
        ['flag-s', 'flag-t'],
      ];
      for (const percentage of [2, 50]) {
        const expectedBoth = (percentage / 100) ** 2;
        for (const [first, second] of pairs) {
          const firstDef: FlagDefinition = { enabled: true, percentage };
          const secondDef: FlagDefinition = { enabled: true, percentage };
          let both = 0;
          for (const userId of users) {
            if (
              evaluateFlag(first, firstDef, { userId }) &&
              evaluateFlag(second, secondDef, { userId })
            ) {
              both++;
            }
          }
          expectWithinFourSd(both, expectedBoth, users.length);
        }
      }
    });

    it('places sequential, UUID-like and e-mail-like ids at 1 and 50 percent within four standard deviations', () => {
      const idSets: ReadonlyArray<readonly string[]> = [
        Array.from({ length: 50_000 }, (_, i) => String(i)),
        Array.from(
          { length: 50_000 },
          (_, i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`,
        ),
        Array.from({ length: 50_000 }, (_, i) => `user-${i}@example.com`),
      ];
      for (const userIds of idSets) {
        for (const percentage of [1, 50]) {
          expectWithinFourSd(
            countOn('rollout-flag', userIds, percentage),
            percentage / 100,
            userIds.length,
          );
        }
      }
    });

    it('raising a percentage never removes a user who was in', () => {
      const steps = [1, 2, 10, 50, 100];
      for (let i = 0; i < 10_000; i++) {
        const userId = `user-${i}`;
        let wasOn = false;
        for (const percentage of steps) {
          const on = evaluateFlag('rollout-flag', { enabled: true, percentage }, { userId });
          if (wasOn) {
            expect(on).toBe(true);
          }
          if (on) {
            wasOn = true;
          }
        }
        expect(wasOn).toBe(true);
      }
    });
  });

  describe('switching off', () => {
    it('enabled: false is off for everyone, listed users included', () => {
      const def: FlagDefinition = { enabled: false, users: ['u1'], percentage: 100 };
      expect(evaluateFlag('flag', def, { userId: 'u1' })).toBe(false);
      expect(evaluateFlag('flag', def, { userId: 'other' })).toBe(false);
      expect(evaluateFlag('flag', def, undefined)).toBe(false);
    });

    it('order is unknown flag, then enabled: false, tenants, users, percentage, on', () => {
      expect(evaluateFlag('missing', undefined, { userId: 'u1' })).toBe(false);
      const disabled: FlagDefinition = {
        enabled: false,
        tenants: ['acme'],
        users: ['u1'],
        percentage: 100,
      };
      expect(evaluateFlag('flag', disabled, { userId: 'u1', tenantId: 'acme' })).toBe(false);
      const scoped: FlagDefinition = { enabled: true, tenants: ['acme'], users: ['u1'] };
      expect(evaluateFlag('flag', scoped, { userId: 'u1', tenantId: 'globex' })).toBe(false);
      expect(evaluateFlag('flag', scoped, { userId: 'u1', tenantId: 'acme' })).toBe(true);
      expect(
        evaluateFlag('flag', { enabled: true, users: ['u1'], percentage: 0 }, { userId: 'u1' }),
      ).toBe(true);
      expect(evaluateFlag('flag', { enabled: true, percentage: 0 }, { userId: 'u1' })).toBe(false);
      expect(evaluateFlag('flag', { enabled: true }, { userId: 'u1' })).toBe(true);
    });

    it('{ enabled: true, percentage: 0, users: ["u1"] } is on for u1 only', () => {
      const def: FlagDefinition = { enabled: true, percentage: 0, users: ['u1'] };
      expect(evaluateFlag('flag', def, { userId: 'u1' })).toBe(true);
      expect(evaluateFlag('flag', def, { userId: 'u2' })).toBe(false);
      expect(evaluateFlag('flag', def, undefined)).toBe(false);
    });
  });
});
