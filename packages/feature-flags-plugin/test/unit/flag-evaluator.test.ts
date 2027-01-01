/**
 * Tests for `evaluateFlag` and `bucket` — pure evaluation seam.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import { bucket, evaluateFlag } from '../../src/evaluation/flag-evaluator.ts';
import type { FlagDefinition } from '../../src/interfaces/index.ts';

describe('flag-evaluator', () => {
  describe('bucket', () => {
    it('returns a value in [0, 9999]', () => {
      const value = bucket('test-flag', 'user1');
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(10_000);
    });

    it('is stable across calls with the same (flag, userId)', () => {
      const v1 = bucket('my-flag', 'user-42');
      const v2 = bucket('my-flag', 'user-42');
      expect(v1).toBe(v2);
    });

    // Pinned bucket value — murmur3("user", murmur3("flag", 0)) % 10000 = 3938
    it('bucket("flag", "user") === 3938 (pinned)', () => {
      expect(bucket('flag', 'user')).toBe(3938);
    });
  });

  describe('evaluateFlag', () => {
    it('unknown flag (def === undefined) → false', () => {
      expect(evaluateFlag('nonexistent', undefined, undefined)).toBe(false);
    });

    it('enabled:false alone → false', () => {
      const def: FlagDefinition = { enabled: false };
      expect(evaluateFlag('flag', def, undefined)).toBe(false);
    });

    it('enabled:true with no percentage/users → true', () => {
      const def: FlagDefinition = { enabled: true };
      expect(evaluateFlag('flag', def, undefined)).toBe(true);
    });

    it('{ enabled: false, users: ["user1"] } with userId "user1" → false', () => {
      const def: FlagDefinition = { enabled: false, users: ['user1'] };
      expect(evaluateFlag('flag', def, { userId: 'user1' })).toBe(false);
    });

    it('{ enabled: false, users: ["user1"] } with userId "other" → false', () => {
      const def: FlagDefinition = { enabled: false, users: ['user1'] };
      expect(evaluateFlag('flag', def, { userId: 'other' })).toBe(false);
    });

    it('allowlist hit bypasses a set percentage', () => {
      const def: FlagDefinition = { enabled: true, users: ['user1'], percentage: 0 };
      expect(evaluateFlag('flag', def, { userId: 'user1' })).toBe(true);
    });

    // Percentage: >= 100
    it('percentage >= 100 → true', () => {
      const def: FlagDefinition = { enabled: true, percentage: 100 };
      expect(evaluateFlag('flag', def, { userId: 'any' })).toBe(true);
    });

    // Percentage: <= 0
    it('percentage <= 0 with userId → false', () => {
      const def: FlagDefinition = { enabled: true, percentage: 0 };
      expect(evaluateFlag('flag', def, { userId: 'any' })).toBe(false);
    });

    // Percentage: deterministic bucket
    it('userId whose bucket is below threshold → true', () => {
      const def: FlagDefinition = { enabled: true, percentage: 50 };
      // bucket("flag", "user") = 3938, below the 5000 steps for 50%.
      expect(evaluateFlag('flag', def, { userId: 'user' })).toBe(true);
    });

    it('userId whose bucket is above threshold → false', () => {
      const def: FlagDefinition = { enabled: true, percentage: 50 };
      // Find a user whose bucket >= 5000
      for (const testUser of ['user', 'aaa', 'bbb', 'ccc', 'ddd', 'eee']) {
        const b = bucket('flag', testUser);
        if (b >= 5000) {
          expect(evaluateFlag('flag', def, { userId: testUser })).toBe(false);
          break;
        }
      }
    });

    // No-userId partial rollout
    it('no userId with percentage → false', () => {
      const def: FlagDefinition = { enabled: true, percentage: 50 };
      expect(evaluateFlag('flag', def, undefined)).toBe(false);
    });

    it('same (flag, userId) always yields the same verdict', () => {
      const def: FlagDefinition = { enabled: true, percentage: 30 };
      const v1 = evaluateFlag('stable-flag', def, { userId: 'stable-user' });
      const v2 = evaluateFlag('stable-flag', def, { userId: 'stable-user' });
      const v3 = evaluateFlag('stable-flag', def, { userId: 'stable-user' });
      expect(v1).toBe(v2);
      expect(v2).toBe(v3);
    });

    // Attributes are accepted but not consumed by this evaluator
    it('context with attributes does not change the verdict', () => {
      const def: FlagDefinition = { enabled: true, percentage: 0 };
      const resultNoAttrs = evaluateFlag('flag', def, { userId: 'u1' });
      const resultWithAttrs = evaluateFlag('flag', def, {
        userId: 'u1',
        attributes: { tier: 'premium', country: 'US' },
      });
      expect(resultNoAttrs).toBe(resultWithAttrs);
    });

    describe('tenants', () => {
      it('absent tenants keeps enabled: false ahead of the user allowlist', () => {
        const def: FlagDefinition = { enabled: false, users: ['user1'] };
        expect(evaluateFlag('flag', def, { userId: 'user1', tenantId: 'acme' })).toBe(false);
        expect(evaluateFlag('flag', def, { userId: 'user2', tenantId: 'acme' })).toBe(false);
        expect(evaluateFlag('flag', def, undefined)).toBe(false);
        const on: FlagDefinition = { enabled: true, users: ['user1'] };
        expect(evaluateFlag('flag', on, { userId: 'user1', tenantId: 'acme' })).toBe(true);
      });

      it('a non-matching tenant is false even with the user allowlisted and enabled: true', () => {
        const def: FlagDefinition = { enabled: true, users: ['user1'], tenants: ['acme'] };
        expect(evaluateFlag('flag', def, { userId: 'user1', tenantId: 'globex' })).toBe(false);
      });

      it('a matching tenant falls through to the remaining rules', () => {
        const def: FlagDefinition = { enabled: true, tenants: ['acme'] };
        expect(evaluateFlag('flag', def, { tenantId: 'acme' })).toBe(true);
        // A matching tenant still honours enabled: false.
        const off: FlagDefinition = { enabled: false, tenants: ['acme'] };
        expect(evaluateFlag('flag', off, { tenantId: 'acme' })).toBe(false);
      });

      it('a matching tenant falls through to percentage targeting', () => {
        const def: FlagDefinition = { enabled: true, percentage: 100, tenants: ['acme'] };
        expect(evaluateFlag('flag', def, { userId: 'user1', tenantId: 'acme' })).toBe(true);
      });

      it('no tenantId against a scoped flag is false', () => {
        const def: FlagDefinition = { enabled: true, users: ['user1'], tenants: ['acme'] };
        // A user in the allowlist but no tenant resolved → the restriction holds.
        expect(evaluateFlag('flag', def, { userId: 'user1' })).toBe(false);
        expect(evaluateFlag('flag', def, undefined)).toBe(false);
      });

      it('the restriction is ahead of the user allowlist (not an allowlist)', () => {
        // user1 is allowlisted AND in the tenant list → true (both satisfied).
        const def: FlagDefinition = { enabled: true, users: ['user1'], tenants: ['acme'] };
        expect(evaluateFlag('flag', def, { userId: 'user1', tenantId: 'acme' })).toBe(true);
        // user1 is allowlisted but the tenant does not match → false (restriction wins).
        expect(evaluateFlag('flag', def, { userId: 'user1', tenantId: 'globex' })).toBe(false);
      });
    });
  });
});
