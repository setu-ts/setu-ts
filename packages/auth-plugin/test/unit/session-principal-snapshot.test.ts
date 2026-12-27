/**
 * Unit tests for how a session's `refreshPrincipal` re-read is copied onto the
 * request (V13-323): every own enumerable extra property survives as a spread
 * would keep it — symbol keys and a `__proto__` key included — while each
 * principal field is read exactly once.
 */

import { describe, expect, it } from 'vitest';
import type { IPrincipal } from '@setu-ts/common';
import { AuthCheckError } from '../../src/utils/auth-check.ts';
import { verifyAuthSessionRecord } from '../../src/sign-in/auth-session-service.ts';
import type { AuthSessionRecord } from '../../src/sign-in/auth-session-service.ts';

const record: AuthSessionRecord = {
  principal: { id: 'alice', roles: ['user'] },
  methods: ['pwd'],
  at: 0,
};

describe('session refreshPrincipal snapshot', () => {
  it('keeps an enumerable symbol-keyed extra', async () => {
    const marker = Symbol('marker');
    const principal = await verifyAuthSessionRecord(record, {
      refreshPrincipal: (stored) => ({ ...stored, [marker]: 'value' }),
    });
    expect((principal as unknown as Record<symbol, unknown>)[marker]).toBe('value');
  });

  it('keeps a __proto__ key from parsed JSON as an own property', async () => {
    const principal = await verifyAuthSessionRecord(record, {
      refreshPrincipal: () =>
        JSON.parse('{"id":"alice","__proto__":{"tag":"value"}}') as IPrincipal,
    });
    expect(Object.getOwnPropertyDescriptor(principal, '__proto__')?.value).toEqual({
      tag: 'value',
    });
    expect(Object.getPrototypeOf(principal)).toBe(Object.prototype);
  });

  it('skips a non-enumerable extra, as a spread does', async () => {
    const principal = await verifyAuthSessionRecord(record, {
      refreshPrincipal: (stored) =>
        Object.defineProperty({ ...stored }, 'hidden', { value: 1, enumerable: false }),
    });
    expect(Object.hasOwn(principal as object, 'hidden')).toBe(false);
  });

  it('cannot decide, and ends no session, when a re-read getter throws', async () => {
    class UnloadedId {
      get id(): string {
        throw new Error('relation not loaded');
      }
    }
    class UnloadedRoles {
      readonly id = 'alice';
      get roles(): string[] {
        throw new Error('relation not loaded');
      }
    }
    for (const Unloaded of [UnloadedId, UnloadedRoles]) {
      await expect(
        verifyAuthSessionRecord(record, {
          refreshPrincipal: () => new Unloaded() as unknown as IPrincipal,
        }),
      ).rejects.toThrow(AuthCheckError);
    }
  });

  it('cannot decide, and ends no session, when a getter inside claims throws', async () => {
    await expect(
      verifyAuthSessionRecord(record, {
        refreshPrincipal: () => ({
          id: 'alice',
          claims: {
            get tenant(): string {
              throw new Error('relation not loaded');
            },
          },
        }),
      }),
    ).rejects.toThrow(AuthCheckError);
  });

  it('keeps the extras of a null-prototype plain object', async () => {
    const principal = await verifyAuthSessionRecord(record, {
      refreshPrincipal: () =>
        Object.assign(Object.create(null) as Record<string, unknown>, {
          id: 'alice',
          email: 'alice@example.test',
        }) as unknown as IPrincipal,
    });
    expect((principal as unknown as Record<string, unknown>).email).toBe('alice@example.test');
  });
});
