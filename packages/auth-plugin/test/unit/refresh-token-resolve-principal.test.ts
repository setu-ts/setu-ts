/**
 * Unit tests for RefreshTokenService's principal re-read (`resolvePrincipal`)
 * and the absolute family lifetime (`refreshTokenFamilyMaxAge`), V13-280.
 */

import { describe, expect, it } from 'vitest';
import type { IPrincipal } from '@setu-ts/common';
import type { RefreshPrincipal } from '../../src/interfaces/index.ts';
import { RefreshTokenService } from '../../src/services/refresh-token-service.ts';
import type { RefreshTokenOptions } from '../../src/services/refresh-token-service.ts';
import { MemoryRefreshTokenStore } from '../../src/stores/refresh-token-store.ts';
import type {
  IRefreshTokenRotation,
  RefreshTokenRecord,
  RefreshTokenStore,
} from '../../src/stores/refresh-token-store.ts';
import { MemoryAccessTokenRevocationStore } from '../../src/stores/access-token-revocation-store.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

interface AccessClaims {
  readonly sub: string;
  readonly roles?: readonly string[];
  readonly jti: string;
}

function setup(
  resolvePrincipal: RefreshPrincipal,
  options?: Partial<
    Pick<RefreshTokenOptions, 'refreshTokenExpiresIn' | 'refreshTokenFamilyMaxAge'>
  >,
  store?: RefreshTokenStore,
): {
  runtime: ReturnType<typeof createFakeRuntime>;
  jwt: JwtService;
  revocations: MemoryAccessTokenRevocationStore;
  service: RefreshTokenService;
} {
  const runtime = createFakeRuntime(0);
  const jwt = new JwtService(runtime, {
    algorithm: 'HS256',
    secret: 'test-secret-at-least-32-characters',
  });
  const revocations = new MemoryAccessTokenRevocationStore(runtime);
  const service = new RefreshTokenService({
    jwt,
    store: store ?? new MemoryRefreshTokenStore(runtime),
    runtime,
    accessToken: { expiresIn: '15m' },
    accessTokenRevocationStore: revocations,
    resolvePrincipal,
    ...options,
  });
  return { runtime, jwt, revocations, service };
}

/** An application's user table, read the way a real resolver would. */
function userTable(): {
  users: Map<string, { roles: string[]; disabled: boolean }>;
  resolve: RefreshPrincipal;
  seen: IPrincipal[];
} {
  const users = new Map([['u1', { roles: ['admin'], disabled: false }]]);
  const seen: IPrincipal[] = [];
  return {
    users,
    seen,
    resolve: (stored) => {
      seen.push(stored);
      const user = users.get(stored.id);
      return user === undefined || user.disabled ? null : { id: stored.id, roles: [...user.roles] };
    },
  };
}

describe('RefreshTokenService — resolvePrincipal', () => {
  it('refuses construction without a resolver, naming the snapshot opt-out', () => {
    const runtime = createFakeRuntime(0);
    const jwt = new JwtService(runtime, { algorithm: 'HS256', secret: 'x'.repeat(40) });
    const options = { jwt, store: new MemoryRefreshTokenStore(runtime), runtime };
    expect(() => new RefreshTokenService(options as unknown as RefreshTokenOptions)).toThrow(
      TypeError,
    );
    expect(() => new RefreshTokenService(options as unknown as RefreshTokenOptions)).toThrow(
      '(stored) => stored',
    );
  });

  it('mints the CURRENT roles after a role is removed, not the sign-in snapshot', async () => {
    const table = userTable();
    const { jwt, service } = setup(table.resolve);
    const first = await service.issue({ id: 'u1', roles: ['admin'] });

    table.users.get('u1')!.roles = [];
    const second = await service.refresh(first.refreshToken);

    expect(second).not.toBeNull();
    expect((await jwt.verify<AccessClaims>(second!.accessToken)).roles).toEqual([]);
    // The next refresh hands the resolver what it last returned.
    await service.refresh(second!.refreshToken);
    expect(table.seen.map((principal) => principal.roles)).toEqual([['admin'], []]);
  });

  it('refuses a disabled user and revokes the family and its paired access tokens', async () => {
    const table = userTable();
    const { jwt, revocations, service } = setup(table.resolve);
    const first = await service.issue({ id: 'u1', roles: ['admin'] });
    const second = await service.refresh(first.refreshToken);
    const accessJti = (await jwt.verify<AccessClaims>(second!.accessToken)).jti;

    table.users.get('u1')!.disabled = true;
    expect(await service.refresh(second!.refreshToken)).toBeNull();
    expect(await revocations.isRevoked(accessJti)).toBe(true);

    // Re-enabling the user does not revive the refused family.
    table.users.get('u1')!.disabled = false;
    expect(await service.refresh(second!.refreshToken)).toBeNull();
  });

  it('refuses and revokes when the resolver returns another user', async () => {
    let swap = false;
    const { service } = setup((stored) => (swap ? { id: 'someone-else' } : stored));
    const first = await service.issue({ id: 'u1' });

    swap = true;
    expect(await service.refresh(first.refreshToken)).toBeNull();
    swap = false;
    expect(await service.refresh(first.refreshToken)).toBeNull();
  });

  it('propagates a resolver fault and revokes nothing', async () => {
    let failing = true;
    const { service } = setup((stored) => {
      if (failing) {
        throw new Error('user store unreachable');
      }
      return stored;
    });
    const first = await service.issue({ id: 'u1' });

    await expect(service.refresh(first.refreshToken)).rejects.toThrow('user store unreachable');
    failing = false;
    expect(await service.refresh(first.refreshToken)).not.toBeNull();
  });

  it('keeps the stored scopes and actor whatever the resolver returns', async () => {
    // A resolver that rebuilds the principal from the user record knows nothing
    // of how this token was issued: it must not widen a scope-confined token,
    // nor turn a delegated one into the user.
    const { jwt, service } = setup((stored) => ({
      id: stored.id,
      roles: ['admin'],
      scopes: ['orders:write', 'admin:all'],
    }));
    const first = await service.issue({
      id: 'u1',
      roles: ['admin'],
      scopes: ['orders:read'],
      actor: { id: 'agent-9', claims: {} },
    });

    const second = await service.refresh(first.refreshToken);
    const claims = await jwt.verify<{ scope?: string; act?: { sub: string }; roles?: string[] }>(
      second!.accessToken,
    );
    expect(claims.scope).toBe('orders:read');
    expect(claims.act?.sub).toBe('agent-9');
    expect(claims.roles).toEqual(['admin']);
  });

  it('mints a resolver principal whose fields are getters, as an ORM document has', async () => {
    class UserDocument {
      readonly #roles: string[];
      constructor(
        readonly raw: { id: string },
        roles: string[],
      ) {
        this.#roles = roles;
      }
      get id(): string {
        return this.raw.id;
      }
      get roles(): string[] {
        return this.#roles;
      }
    }
    const { jwt, service } = setup((stored) => new UserDocument({ id: stored.id }, ['viewer']));
    const first = await service.issue({ id: 'u1', roles: ['admin'] });
    const second = await service.refresh(first.refreshToken);
    const claims = await jwt.verify<{ sub?: string; roles?: string[] }>(second!.accessToken);
    expect(claims.sub).toBe('u1');
    expect(claims.roles).toEqual(['viewer']);
  });

  it('mints every identity field the resolver returns and hands it to the next refresh', async () => {
    const seen: IPrincipal[] = [];
    const current = {
      id: 'u1',
      roles: ['editor'],
      permissions: ['posts:write'],
      claims: { tenant: 'acme' },
    };
    const { jwt, service } = setup((stored) => {
      seen.push(stored);
      return current;
    });
    const first = await service.issue({ id: 'u1' });
    const second = await service.refresh(first.refreshToken);
    const claims = await jwt.verify<{
      sub: string;
      roles?: string[];
      permissions?: string[];
      tenant?: string;
    }>(second!.accessToken);
    expect(claims).toMatchObject({
      sub: 'u1',
      roles: ['editor'],
      permissions: ['posts:write'],
      tenant: 'acme',
    });
    expect(claims).not.toHaveProperty('claims');
    await service.refresh(second!.refreshToken);
    expect(seen[1]).toEqual(current);
  });

  it('mints the stored id even when a getter answers differently after the check', async () => {
    let reads = 0;
    const { jwt, service } = setup((stored) => ({
      get id(): string {
        reads += 1;
        return reads <= 2 ? stored.id : 'u2';
      },
      roles: ['viewer'],
    }));
    const first = await service.issue({ id: 'u1' });
    const second = await service.refresh(first.refreshToken);
    expect((await jwt.verify<{ sub: string }>(second!.accessToken)).sub).toBe('u1');
  });

  it('never adds scopes or an actor to a token issued without them', async () => {
    const { jwt, service } = setup((stored) => ({
      ...stored,
      scopes: ['admin:all'],
      actor: { id: 'someone', claims: {} },
    }));
    const first = await service.issue({ id: 'u1' });
    const second = await service.refresh(first.refreshToken);
    const claims = await jwt.verify<{ scope?: string; act?: unknown }>(second!.accessToken);
    expect(claims.scope).toBeUndefined();
    expect(claims.act).toBeUndefined();
  });

  it('re-checks the family end after a slow resolver', async () => {
    const clock: { runtime?: ReturnType<typeof createFakeRuntime> } = {};
    const { runtime, service } = setup(
      (stored) => {
        // The resolver takes three seconds of the family's last two.
        clock.runtime!.setNow(clock.runtime!.now() + 3_000);
        return stored;
      },
      { refreshTokenFamilyMaxAge: '10s', refreshTokenExpiresIn: '20s' },
    );
    clock.runtime = runtime;
    const first = await service.issue({ id: 'u1' });
    // At 8 s the token and its family are live; the resolver returns at 11 s,
    // past the family end, so nothing may be minted (before the fix the
    // remaining lifetime was negative and refresh() threw).
    runtime.setNow(8_000);
    await expect(service.refresh(first.refreshToken)).resolves.toBeNull();
    runtime.setNow(0);
    await expect(service.refresh(first.refreshToken)).resolves.toBeNull();
  });

  it('re-checks the family end after a slow session-stamp read', async () => {
    const runtime = createFakeRuntime(0);
    const jwt = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: 'test-secret-at-least-32-characters',
    });
    let issuing = true;
    const service = new RefreshTokenService({
      jwt,
      store: new MemoryRefreshTokenStore(runtime),
      runtime,
      accessToken: { expiresIn: '15m' },
      accessTokenRevocationStore: new MemoryAccessTokenRevocationStore(runtime),
      resolvePrincipal: (stored) => stored,
      // The reader takes three seconds once the pair has been issued.
      sessionStamp: () => {
        if (!issuing) runtime.setNow(runtime.now() + 3_000);
        return 's1';
      },
      refreshTokenFamilyMaxAge: '10s',
      refreshTokenExpiresIn: '20s',
    });
    const first = await service.issue({ id: 'u1' });
    issuing = false;
    // Refreshed at 0 s the read ends at 3 s, well inside the family: a pair.
    const second = await service.refresh(first.refreshToken);
    expect(second).not.toBeNull();
    // Refreshed at 8 s the read ends at 11 s, past the family end: nothing.
    runtime.setNow(8_000);
    await expect(service.refresh(second!.refreshToken)).resolves.toBeNull();
  });

  it('starts a new family after a slow session-stamp read, not before it', async () => {
    const runtime = createFakeRuntime(0);
    const jwt = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: 'test-secret-at-least-32-characters',
    });
    const service = new RefreshTokenService({
      jwt,
      store: new MemoryRefreshTokenStore(runtime),
      runtime,
      accessToken: { expiresIn: '15m' },
      accessTokenRevocationStore: new MemoryAccessTokenRevocationStore(runtime),
      resolvePrincipal: (stored) => stored,
      // Each read takes 8.5 s of a 10 s family.
      sessionStamp: () => {
        runtime.setNow(runtime.now() + 8_500);
        return 's1';
      },
      refreshTokenFamilyMaxAge: '10s',
      refreshTokenExpiresIn: '20s',
    });
    const first = await service.issue({ id: 'u1' });
    // The family began when the first read ended (8.5 s); its refresh read
    // ends at 17 s, inside the family that runs to 18.5 s (from 0 s it would
    // have ended at 10 s).
    await expect(service.refresh(first.refreshToken)).resolves.not.toBeNull();
  });

  it('awaits an asynchronous resolver', async () => {
    const { jwt, service } = setup((stored) => Promise.resolve({ ...stored, roles: ['viewer'] }));
    const first = await service.issue({ id: 'u1', roles: ['admin'] });
    const second = await service.refresh(first.refreshToken);
    expect((await jwt.verify<AccessClaims>(second!.accessToken)).roles).toEqual(['viewer']);
  });
});

describe('RefreshTokenService — refreshTokenFamilyMaxAge', () => {
  it('refuses a family maximum age under one second', () => {
    expect(() => setup((stored) => stored, { refreshTokenFamilyMaxAge: '0s' })).toThrow(
      'refreshTokenFamilyMaxAge',
    );
  });

  it('caps every successor record and JWT at the family end, then refuses', async () => {
    const store = new MemoryRefreshTokenStore(createFakeRuntime(0));
    const { runtime, jwt, revocations, service } = setup(
      (stored) => stored,
      { refreshTokenExpiresIn: '7s', refreshTokenFamilyMaxAge: '10s' },
      undefined,
    );
    void store;
    const first = await service.issue({ id: 'u1' });

    runtime.setNow(5_000);
    const second = await service.refresh(first.refreshToken);
    const secondClaims = await jwt.verify<{ exp: number; jti: string }>(second!.refreshToken);
    // min(5s + 7s, 10s): the JWT ends at the family end, not 12s.
    expect(secondClaims.exp).toBeLessThanOrEqual(10);

    runtime.setNow(9_500);
    const accessJti = (await jwt.verify<AccessClaims>(second!.accessToken)).jti;
    expect(await service.refresh(second!.refreshToken)).toBeNull();
    expect(await revocations.isRevoked(accessJti)).toBe(true);
  });

  it('defaults the family lifetime to 30 days however often it rotates', async () => {
    const { runtime, service } = setup((stored) => stored);
    let pair = await service.issue({ id: 'u1' });
    const day = 24 * 60 * 60 * 1000;
    for (let elapsed = 6; elapsed < 30; elapsed += 6) {
      runtime.setNow(elapsed * day);
      const next = await service.refresh(pair.refreshToken);
      expect(next).not.toBeNull();
      pair = next!;
    }
    runtime.setNow(30 * day);
    expect(await service.refresh(pair.refreshToken)).toBeNull();
  });

  it('fails closed on a stored record without a family end', async () => {
    const runtime = createFakeRuntime(0);
    const inner = new MemoryRefreshTokenStore(runtime);
    // A store that drops the field it does not know, as a hand-written one might.
    const lossy: RefreshTokenStore = {
      save: (record) => inner.save(record),
      get: async (jti) => {
        const record = await inner.get(jti);
        if (record === null) {
          return null;
        }
        const { familyExpiresAt: _dropped, ...rest } = record;
        void _dropped;
        return rest as unknown as RefreshTokenRecord;
      },
      revoke: (jti) => inner.revoke(jti),
      rotate: (jti, successor): Promise<IRefreshTokenRotation> => inner.rotate(jti, successor),
      revokeFamily: (jti) => inner.revokeFamily(jti),
    };
    const { service } = setup((stored) => stored, {}, lossy);
    const first = await service.issue({ id: 'u1' });
    expect(await service.refresh(first.refreshToken)).toBeNull();
  });
});
