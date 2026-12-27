/**
 * The one check for a user the application supplies, and how the role and
 * permission services read a user no callback checked.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { IPrincipal, PolicyCheck } from '@setu-ts/common';
import { InvalidPrincipalError } from '../../src/errors.ts';
import { RbacService } from '../../src/services/rbac-service.ts';
import { checkedPrincipal, checkedSnapshot, heldNames } from '../../src/utils/principal.ts';
import { NOT_A_USER, UNUSABLE_USERS } from '../fixtures/odd-values.ts';
import { scopedHarness } from '../fixtures/scoped.ts';

describe('checkedPrincipal', () => {
  it.each([...UNUSABLE_USERS, ...NOT_A_USER])('refuses a user $label', ({ user, says }) => {
    for (const check of [checkedPrincipal, checkedSnapshot]) {
      let error: unknown;
      try {
        check(user, 'apiKey.validate');
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(InvalidPrincipalError);
      expect((error as Error).name).toBe('InvalidPrincipalError');
      expect((error as Error).message).toContain(`auth-plugin: apiKey.validate supplied a user`);
      expect((error as Error).message).toContain(says);
      // The value itself could be a credential or personal data.
      expect((error as Error).message).not.toMatch(/alice|admin\b/);
    }
  });

  it('reads null and undefined as nobody', () => {
    for (const check of [checkedPrincipal, checkedSnapshot]) {
      expect(check(null, 's')).toBeNull();
      expect(check(undefined, 's')).toBeNull();
    }
  });

  it('names the kind of a refused member, and reads a refused promise', async () => {
    /** The error `run` throws, or `undefined`. */
    const thrownOf = (run: () => unknown): unknown => {
      try {
        return run();
      } catch (error) {
        return error;
      }
    };
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const late = new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('late')), 5);
      });
      const promiseError = thrownOf(() =>
        checkedPrincipal({ id: late } as unknown as IPrincipal, 'strategy'),
      );
      expect(promiseError).toBeInstanceOf(InvalidPrincipalError);
      expect((promiseError as Error).message).toContain("'id' is a promise");
      // An object and a function are named through the same kind reader.
      const objectError = thrownOf(() =>
        checkedPrincipal({ id: { a: 1 } } as unknown as IPrincipal, 'strategy'),
      );
      expect((objectError as Error).message).toContain("'id' is an object");
      const functionError = thrownOf(() =>
        checkedPrincipal({ id: (): string => 'a' } as unknown as IPrincipal, 'strategy'),
      );
      expect((functionError as Error).message).toContain("'id' is a function");
      await late.catch(() => undefined);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('answers the same object for a usable user, and a copy when it is stored', () => {
    const user = {
      id: '0',
      roles: [],
      permissions: ['x'.repeat(100_000), 'caf\u00e9', 'cafe\u0301'],
      scopes: ['read'],
      claims: {},
      actor: { id: 'agent', claims: {} },
      tenant: 'extra',
    };
    expect(checkedPrincipal(user, 's')).toBe(user);
    const copy = checkedSnapshot(user, 's');
    expect(copy).not.toBe(user);
    expect(copy).toEqual(user);
  });
});

describe('a user application middleware wrote itself', () => {
  const rbac = new RbacService({
    roles: { admin: { permissions: ['*'] }, reader: { permissions: ['read'] } },
  });

  it('holds nothing when its roles or permissions are text', () => {
    expect(heldNames('admin')).toEqual([]);
    expect(heldNames(undefined)).toEqual([]);
    const text = { id: 'u', roles: 'administrator', permissions: 'reader' };
    const user = text as unknown as IPrincipal;
    expect(rbac.hasRole(user, 'admin')).toBe(false);
    expect(rbac.hasAnyRole(user, ['admin', 'a'])).toBe(false);
    expect(rbac.hasPermission(user, 'read')).toBe(false);
    expect(rbac.hasAllPermissions(user, ['read'])).toBe(false);
    expect(rbac.hasRole({ id: 'u', roles: ['admin'] }, 'admin')).toBe(true);
    expect(rbac.hasPermission({ id: 'u', permissions: ['read'] }, 'read')).toBe(true);
  });

  it('is confined to its scopes whatever they are', async () => {
    const { policy } = scopedHarness({
      sources: [{ kind: 'static', grants: [{ subject: 'u', role: 'owner', scope: null }] }],
    });
    const mayRead = policy.abilities['perm:invoices:read'] as PolicyCheck<unknown>;
    expect(await mayRead({ id: 'u' }, { scope: null })).toBe(true);
    for (const scopes of ['read', null, []]) {
      const user = { id: 'u', roles: ['admin'], scopes } as unknown as IPrincipal;
      expect(rbac.hasPermission(user, 'anything')).toBe(false);
      expect(await mayRead(user, { scope: null })).toBe(false);
    }
    expect(rbac.hasPermission({ id: 'u', roles: ['admin'] }, 'anything')).toBe(true);
  });

  it('knows only the roles that were configured', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'x'.repeat(100_000)]) {
      const user = { id: 'u', roles: [name] };
      expect(rbac.hasRole(user, name)).toBe(true);
      expect(rbac.hasRole(user, 'admin')).toBe(false);
      expect(rbac.hasPermission(user, 'read')).toBe(false);
    }
  });
});
