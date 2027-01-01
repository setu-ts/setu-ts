/**
 * Unit tests for RefreshTokenService.
 *
 * Covers: issue, refresh (rotation), replay rejection, revocation, option
 * handling (accessToken vs refreshTokenExpiresIn lifetimes), and the
 * invalid/expired/tampered-token null paths.
 */

import { describe, expect, it, vi } from 'vitest';
import type { IPrincipal, IRequest } from '@setu-ts/common';
import { JwtStrategy } from '../../src/strategies/jwt-strategy.ts';
import { RefreshTokenService } from '../../src/services/refresh-token-service.ts';
import type { TokenPair } from '../../src/services/refresh-token-service.ts';
import { MemoryRefreshTokenStore } from '../../src/stores/refresh-token-store.ts';
import type {
  RefreshTokenRecord,
  RefreshTokenStore,
} from '../../src/stores/refresh-token-store.ts';
import { MemoryAccessTokenRevocationStore } from '../../src/stores/access-token-revocation-store.ts';
import type { IAccessTokenRevocationStore } from '../../src/stores/access-token-revocation-store.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

function makeService(options?: {
  accessToken?: { expiresIn?: string; audience?: string; issuer?: string };
  refreshTokenExpiresIn?: string;
  withAccessTokenRevocationStore?: boolean;
}): {
  runtime: ReturnType<typeof createFakeRuntime>;
  jwt: JwtService;
  store: MemoryRefreshTokenStore;
  accessTokenRevocationStore: MemoryAccessTokenRevocationStore | undefined;
  service: RefreshTokenService;
} {
  const runtime = createFakeRuntime();
  const jwt = new JwtService(runtime, {
    algorithm: 'HS256',
    secret: 'test-secret-at-least-32-characters',
  });
  const store = new MemoryRefreshTokenStore(runtime);
  const accessTokenRevocationStore = options?.withAccessTokenRevocationStore
    ? new MemoryAccessTokenRevocationStore(runtime)
    : undefined;
  const service = new RefreshTokenService({
    resolvePrincipal: (stored) => stored,
    jwt,
    store,
    runtime,
    ...(options?.accessToken !== undefined ? { accessToken: options.accessToken } : {}),
    ...(options?.refreshTokenExpiresIn !== undefined
      ? { refreshTokenExpiresIn: options.refreshTokenExpiresIn }
      : {}),
    ...(accessTokenRevocationStore === undefined ? {} : { accessTokenRevocationStore }),
  });
  return { runtime, jwt, store, accessTokenRevocationStore, service };
}

describe('RefreshTokenService', () => {
  describe('issue', () => {
    it('returns a valid token pair with round-tripping access claims', async () => {
      const { jwt, store, service } = makeService();
      const principal = {
        id: 'user-123',
        roles: ['user'],
        permissions: ['users:read'],
      };

      const pair = await service.issue(principal);

      const accessPayload = await jwt.verify<{
        sub: string;
        roles: string[];
        permissions: string[];
        type: string;
        jti: string;
      }>(pair.accessToken);
      expect(accessPayload.sub).toBe('user-123');
      expect(accessPayload.roles).toEqual(['user']);
      expect(accessPayload.permissions).toEqual(['users:read']);
      expect(accessPayload.type).toBe('access');
      expect(typeof accessPayload.jti).toBe('string');

      const refreshPayload = await jwt.verify<{
        sub: string;
        type: string;
        jti: string;
      }>(pair.refreshToken);
      expect(refreshPayload.type).toBe('refresh');
      expect(refreshPayload.sub).toBe('user-123');
      expect(typeof refreshPayload.jti).toBe('string');
      expect(refreshPayload.jti).not.toBe(accessPayload.jti);

      const record = await store.get(refreshPayload.jti);
      expect(record?.principalId).toBe('user-123');
      expect(record?.revoked).toBe(false);
    });

    it('signs the refresh token with refreshTokenExpiresIn, NOT the access lifetime', async () => {
      const { jwt, service } = makeService({
        accessToken: { expiresIn: '30m' },
        refreshTokenExpiresIn: '1h',
      });

      const pair = await service.issue({ id: 'user-123' });

      const accessPayload = await jwt.verify<{ iat: number; exp: number }>(pair.accessToken);
      expect(accessPayload.exp - accessPayload.iat).toBe(1800); // 30m

      const refreshPayload = await jwt.verify<{ iat: number; exp: number }>(pair.refreshToken);
      expect(refreshPayload.exp - refreshPayload.iat).toBe(3600); // 1h — the REFRESH lifetime
    });

    it('defaults the refresh token JWT lifetime to 7d', async () => {
      const { jwt, service } = makeService();

      const pair = await service.issue({ id: 'user-123' });

      const refreshPayload = await jwt.verify<{ iat: number; exp: number }>(pair.refreshToken);
      expect(refreshPayload.exp - refreshPayload.iat).toBe(7 * 24 * 60 * 60);
    });

    it('writes accessToken.audience and issuer into the access token only', async () => {
      const { jwt, service } = makeService({
        accessToken: { expiresIn: '15m', audience: 'my-app', issuer: 'auth-svc' },
      });

      const pair = await service.issue({ id: 'user-123', roles: ['user'] });

      const accessPayload = await jwt.verify<{ aud: string; iss: string }>(pair.accessToken);
      expect(accessPayload.aud).toBe('my-app');
      expect(accessPayload.iss).toBe('auth-svc');

      const refreshPayload = await jwt.verify<{ type: string; aud: string; iss: string }>(
        pair.refreshToken,
      );
      expect(refreshPayload.type).toBe('refresh');
      // They name who receives the access token; the refresh token comes back here.
      expect(refreshPayload.aud).toBeUndefined();
      expect(refreshPayload.iss).toBeUndefined();
      expect(await service.refresh(pair.refreshToken)).not.toBeNull();
    });

    it('refreshTokenExpiresIn controls the store record expiry', async () => {
      const { runtime, jwt, store, service } = makeService({ refreshTokenExpiresIn: '1h' });

      const pair = await service.issue({ id: 'user-123' });
      const refreshPayload = await jwt.verify<{ jti: string }>(pair.refreshToken);

      expect((await store.get(refreshPayload.jti))?.principalId).toBe('user-123');

      // Advance past 1h — record is lazily evicted
      runtime.setNow(runtime.now() + 3600001);
      expect(await store.get(refreshPayload.jti)).toBeNull();
    });

    it('defaults the store record expiry to 7d', async () => {
      const { runtime, jwt, store, service } = makeService();

      const pair = await service.issue({ id: 'user-123' });
      const refreshPayload = await jwt.verify<{ jti: string }>(pair.refreshToken);

      expect((await store.get(refreshPayload.jti))?.principalId).toBe('user-123');

      runtime.setNow(runtime.now() + 7 * 24 * 60 * 60 * 1000 + 1);
      expect(await store.get(refreshPayload.jti)).toBeNull();
    });
  });

  describe('delegated principals (M132)', () => {
    function bearer(token: string): IRequest {
      const headers = new Headers({ authorization: `Bearer ${token}` });
      return {
        method: 'GET',
        url: 'http://localhost/',
        path: '/',
        headers,
        json: <T>() => Promise.resolve({} as T),
        text: () => Promise.resolve(''),
        bytes: () => Promise.resolve(new Uint8Array()),
      };
    }

    it('keeps the actor on the minted token and on every rotation', async () => {
      const { jwt, service } = makeService();
      const strategy = new JwtStrategy({ jwtService: jwt });
      const delegated: IPrincipal = {
        id: 'user-1',
        actor: { id: 'agent-7', claims: { sub: 'agent-7', client_id: 'tools' } },
      };

      const pair = await service.issue(delegated);
      const minted = await strategy.authenticate(bearer(pair.accessToken));
      expect(minted?.actor).toEqual({
        id: 'agent-7',
        claims: { sub: 'agent-7', client_id: 'tools' },
      });

      const rotated = await service.refresh(pair.refreshToken);
      const again = await strategy.authenticate(bearer(rotated!.accessToken));
      expect(again?.actor?.id).toBe('agent-7');
    });

    it('writes the actor id as act.sub when its claims carry only client_id', async () => {
      const { jwt, service } = makeService();
      const pair = await service.issue({
        id: 'user-1',
        actor: { id: 'svc', claims: { client_id: 'svc' } },
      });
      const payload = await jwt.verify<{ act?: unknown }>(pair.accessToken);
      expect(payload.act).toEqual({ client_id: 'svc', sub: 'svc' });
    });

    it('keeps OAuth scopes on the minted token and on every rotation', async () => {
      const { jwt, service } = makeService();
      const strategy = new JwtStrategy({ jwtService: jwt });
      const pair = await service.issue({ id: 'user-1', scopes: ['tools:read', 'tools:write'] });
      const minted = await strategy.authenticate(bearer(pair.accessToken));
      expect(minted?.scopes).toEqual(['tools:read', 'tools:write']);

      const rotated = await service.refresh(pair.refreshToken);
      const again = await strategy.authenticate(bearer(rotated!.accessToken));
      expect(again?.scopes).toEqual(['tools:read', 'tools:write']);
    });

    it('drops a scope that is not a scope token instead of splitting it', async () => {
      const { jwt, service } = makeService();
      const strategy = new JwtStrategy({ jwtService: jwt });
      const pair = await service.issue({ id: 'user-1', scopes: ['read', 'a b', ''] });
      expect((await strategy.authenticate(bearer(pair.accessToken)))?.scopes).toEqual(['read']);
    });

    it('writes no scope claim for a user without scopes', async () => {
      const { jwt, service } = makeService();
      const pair = await service.issue({ id: 'u' });
      expect('scope' in (await jwt.verify<object>(pair.accessToken))).toBe(false);
    });

    it('keeps a user confined to no scopes confined, on every rotation', async () => {
      const { jwt, service } = makeService();
      const strategy = new JwtStrategy({ jwtService: jwt });
      for (const scopes of [[], ['a b']]) {
        let pair: TokenPair | null = await service.issue({ id: 'u', roles: ['admin'], scopes });
        for (let round = 0; round < 2; round++) {
          expect(await jwt.verify(pair!.accessToken)).toMatchObject({ scope: '' });
          expect((await strategy.authenticate(bearer(pair!.accessToken)))?.scopes).toEqual([]);
          pair = await service.refresh(pair!.refreshToken);
        }
      }
    });

    it('mints no act for a direct principal', async () => {
      const { jwt, service } = makeService();
      const pair = await service.issue({ id: 'user-1' });
      const payload = await jwt.verify<Record<string, unknown>>(pair.accessToken);
      expect('act' in payload).toBe(false);
    });
  });

  describe('refresh (rotation)', () => {
    it('returns a NEW pair and rotates the jti', async () => {
      const { jwt, service } = makeService();
      const pair1 = await service.issue({ id: 'user-123', roles: ['user'] });

      const pair2 = await service.refresh(pair1.refreshToken);

      expect(pair2).not.toBeNull();
      expect(pair2?.refreshToken).not.toBe(pair1.refreshToken);

      const oldJti = (await jwt.verify<{ jti: string }>(pair1.refreshToken)).jti;
      const newJti = (await jwt.verify<{ jti: string }>(pair2!.refreshToken)).jti;
      expect(oldJti).not.toBe(newJti);

      // The re-minted access token carries the snapshot principal's claims
      const accessPayload = await jwt.verify<{ sub: string; roles: string[] }>(pair2!.accessToken);
      expect(accessPayload.sub).toBe('user-123');
      expect(accessPayload.roles).toEqual(['user']);
    });

    it('rejects replay: refreshing the same token twice returns null the second time', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      const first = await service.refresh(pair.refreshToken);
      expect(first).not.toBeNull();

      const second = await service.refresh(pair.refreshToken);
      expect(second).toBeNull();
    });

    it('returns null for an expired refresh token (verify rejects, no throw)', async () => {
      const { runtime, service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      // Advance past the 7d default expiry
      runtime.setNow(runtime.now() + 8 * 24 * 60 * 60 * 1000);

      expect(await service.refresh(pair.refreshToken)).toBeNull();
    });

    it('returns null for a tampered refresh token (signature mismatch, no throw)', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      const parts = pair.refreshToken.split('.');
      const tamperedPayload = globalThis.btoa(
        JSON.stringify({ sub: 'user-123', type: 'refresh', jti: 'hacked' }),
      );
      const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

      expect(await service.refresh(tampered)).toBeNull();
    });

    it('returns null for a garbage token string', async () => {
      const { service } = makeService();
      expect(await service.refresh('not.a.token')).toBeNull();
    });

    it('returns null for a valid JWT that is not a refresh token (no type claim)', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      // The ACCESS token verifies fine but has no type:'refresh'
      expect(await service.refresh(pair.accessToken)).toBeNull();
    });

    it('returns null for a refresh-typed JWT without a jti claim', async () => {
      const { jwt, service } = makeService();
      const forged = await jwt.sign({ sub: 'user-123', type: 'refresh' }, { expiresIn: '1h' });

      expect(await service.refresh(forged)).toBeNull();
    });

    it('returns null after revoke (revoked record rejected)', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      expect(await service.revoke(pair.refreshToken)).toBe(true);
      expect(await service.refresh(pair.refreshToken)).toBeNull();
    });

    it('sequential double refresh of one token: first wins, second yields null', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      const [first, second] = [
        await service.refresh(pair.refreshToken),
        await service.refresh(pair.refreshToken),
      ];
      expect(first).not.toBeNull();
      expect(second).toBeNull();
    });

    it('concurrent refresh requests consume one token only and revoke its family', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      const [first, second] = await Promise.all([
        service.refresh(pair.refreshToken),
        service.refresh(pair.refreshToken),
      ]);

      expect([first, second].filter((candidate) => candidate !== null)).toHaveLength(1);
      const issued = first ?? second;
      expect(await service.refresh(issued!.refreshToken)).toBeNull();
    });

    it('revokes the replaced access token when rotation uses a revocation store', async () => {
      const { jwt, service, accessTokenRevocationStore } = makeService({
        accessToken: { expiresIn: '1h' },
        withAccessTokenRevocationStore: true,
      });
      const pair = await service.issue({ id: 'user-123' });
      const oldAccessJti = (await jwt.verify<{ jti: string }>(pair.accessToken)).jti;

      const rotated = await service.refresh(pair.refreshToken);

      expect(rotated).not.toBeNull();
      expect(await accessTokenRevocationStore?.isRevoked(oldAccessJti)).toBe(true);
    });

    it('revokes every descendant access token after replay of a rotated refresh token', async () => {
      const { jwt, service, accessTokenRevocationStore } = makeService({
        accessToken: { expiresIn: '1h' },
        withAccessTokenRevocationStore: true,
      });
      const first = await service.issue({ id: 'user-123' });
      const second = await service.refresh(first.refreshToken);
      const descendantJti = (await jwt.verify<{ jti: string }>(second!.accessToken)).jti;

      expect(await service.refresh(first.refreshToken)).toBeNull();

      expect(await accessTokenRevocationStore?.isRevoked(descendantJti)).toBe(true);
    });

    it('keeps a revoked access token blocked through JwtService expiry boundary', async () => {
      const runtime = createFakeRuntime(100);
      const jwt = new JwtService(runtime, {
        algorithm: 'HS256',
        secret: 'test-secret-at-least-32-characters',
      });
      const accessTokenRevocationStore = new MemoryAccessTokenRevocationStore(runtime);
      const service = new RefreshTokenService({
        resolvePrincipal: (stored) => stored,
        jwt,
        store: new MemoryRefreshTokenStore(runtime),
        runtime,
        accessToken: { expiresIn: '1s' },
        accessTokenRevocationStore,
      });
      const pair = await service.issue({ id: 'user-123' });
      const accessJti = (await jwt.verify<{ jti: string }>(pair.accessToken)).jti;

      await service.revoke(pair.refreshToken);
      runtime.setNow(1_000); // exp === floor(now / 1000), so JwtService still accepts it.

      expect(await accessTokenRevocationStore.isRevoked(accessJti)).toBe(true);

      runtime.setNow(2_000); // JwtService rejects it at this instant.
      expect(await accessTokenRevocationStore.isRevoked(accessJti)).toBe(false);
    });
  });

  describe('revoke', () => {
    it('returns true when a live record is revoked', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      expect(await service.revoke(pair.refreshToken)).toBe(true);
    });

    it('revokes the paired access credential at logout when a shared store is configured', async () => {
      const { jwt, service, accessTokenRevocationStore } = makeService({
        accessToken: { expiresIn: '1h' },
        withAccessTokenRevocationStore: true,
      });
      const pair = await service.issue({ id: 'user-123' });
      const accessJti = (await jwt.verify<{ jti: string }>(pair.accessToken)).jti;

      expect(await service.revoke(pair.refreshToken)).toBe(true);
      expect(await accessTokenRevocationStore?.isRevoked(accessJti)).toBe(true);
    });

    it('ends every access token: 15 minutes by default, and never without an exp', async () => {
      const runtime = createFakeRuntime();
      const jwt = new JwtService(runtime, {
        algorithm: 'HS256',
        secret: 'test-secret-at-least-32-characters',
      });
      const create = (accessToken?: { expiresIn?: string; audience?: string }) =>
        new RefreshTokenService({
          resolvePrincipal: (stored) => stored,
          jwt,
          store: new MemoryRefreshTokenStore(runtime),
          runtime,
          accessTokenRevocationStore: new MemoryAccessTokenRevocationStore(runtime),
          ...(accessToken === undefined ? {} : { accessToken }),
        });
      for (const [options, lifetime] of [
        [undefined, 900],
        [{}, 900],
        [{ audience: 'shop' }, 900],
        [{ expiresIn: '30m' }, 1_800],
      ] as const) {
        const service = create(options);
        const first = await service.issue({ id: 'u1' });
        const second = await service.refresh(first.refreshToken);
        for (const pair of [first, second!]) {
          const claims = await jwt.verify<{ iat: number; exp: number }>(pair.accessToken);
          expect(claims.exp - claims.iat).toBe(lifetime);
        }
      }
      // Including a number from untyped code: each would sign an expired token or one without `exp`.
      for (const expiresIn of ['', '   ', 'soon', '0s', '0.5s', 0, NaN, Infinity] as string[]) {
        expect(() => create({ expiresIn })).toThrow(
          /accessToken\.expiresIn (is not a duration|must be at least 1s)/,
        );
      }
    });

    it('refuses a numeric accessToken.expiresIn when the service is built', () => {
      const runtime = createFakeRuntime();
      const jwt = new JwtService(runtime, {
        algorithm: 'HS256',
        secret: 'test-secret-at-least-32-characters',
      });
      const build = (expiresIn: string) =>
        new RefreshTokenService({
          resolvePrincipal: (stored) => stored,
          jwt,
          store: new MemoryRefreshTokenStore(runtime),
          runtime,
          ...(expiresIn === '' ? {} : { accessToken: { expiresIn } }),
        });
      // From JavaScript or an untyped setting: a number parses as seconds, so
      // without the refusal every later issue() throws inside jwt.sign.
      for (const expiresIn of [900, 900_000] as unknown as string[]) {
        expect(() => build(expiresIn)).toThrow(TypeError);
        expect(() => build(expiresIn)).toThrow(
          "RefreshTokenService: accessToken.expiresIn is not a duration like '15m' or '7d'",
        );
      }
    });

    it('issues a 900s access token from the duration text 900s', async () => {
      const runtime = createFakeRuntime();
      const jwt = new JwtService(runtime, {
        algorithm: 'HS256',
        secret: 'test-secret-at-least-32-characters',
      });
      const service = new RefreshTokenService({
        resolvePrincipal: (stored) => stored,
        jwt,
        store: new MemoryRefreshTokenStore(runtime),
        runtime,
        accessToken: { expiresIn: '900s' },
      });
      const pair = await service.issue({ id: 'u1' });
      const claims = await jwt.verify<{ iat: number; exp: number }>(pair.accessToken);
      expect(claims.exp - claims.iat).toBe(900);
    });

    it('refuses an option object without the methods the service calls when it is built', () => {
      const runtime = createFakeRuntime();
      const jwt = new JwtService(runtime, {
        algorithm: 'HS256',
        secret: 'test-secret-at-least-32-characters',
      });
      const store = new MemoryRefreshTokenStore(runtime);
      const build = (over: Record<string, unknown>) =>
        new RefreshTokenService({
          resolvePrincipal: (stored: IPrincipal) => stored,
          runtime,
          ...over,
        } as never);
      // Each would otherwise fail at its first call, deep inside a request.
      expect(() => build({ jwt: {}, store })).toThrow(TypeError);
      expect(() => build({ jwt: {}, store })).toThrow(
        "RefreshTokenService: 'jwt.sign' must be a function; received undefined",
      );
      expect(() => build({ jwt, store: {} })).toThrow(TypeError);
      expect(() => build({ jwt, store: {} })).toThrow(
        "RefreshTokenService: 'store.save' must be a function; received undefined",
      );
      expect(() => build({ jwt, store, accessTokenRevocationStore: {} })).toThrow(TypeError);
      expect(() => build({ jwt, store, accessTokenRevocationStore: {} })).toThrow(
        "RefreshTokenService: 'accessTokenRevocationStore.revoke' must be a function; received undefined",
      );
      // The real collaborators still build.
      expect(() => build({ jwt, store })).not.toThrow();
    });

    it('returns false when the record is already revoked', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      expect(await service.revoke(pair.refreshToken)).toBe(true);
      expect(await service.revoke(pair.refreshToken)).toBe(false);
    });

    it('revokes descendants when logout presents an already-rotated ancestor', async () => {
      const { jwt, service, accessTokenRevocationStore } = makeService({
        accessToken: { expiresIn: '1h' },
        withAccessTokenRevocationStore: true,
      });
      const first = await service.issue({ id: 'user-123' });
      const second = await service.refresh(first.refreshToken);
      const descendantJti = (await jwt.verify<{ jti: string }>(second!.accessToken)).jti;

      expect(await service.revoke(first.refreshToken)).toBe(false);
      expect(await accessTokenRevocationStore?.isRevoked(descendantJti)).toBe(true);
      expect(await service.refresh(second!.refreshToken)).toBeNull();
    });

    it('revokes an expired ancestor access token when logging out through a live descendant', async () => {
      const runtime = createFakeRuntime(0);
      const jwt = new JwtService(runtime, {
        algorithm: 'HS256',
        secret: 'test-secret-at-least-32-characters',
      });
      const accessTokenRevocationStore = new MemoryAccessTokenRevocationStore(runtime);
      const service = new RefreshTokenService({
        resolvePrincipal: (stored) => stored,
        jwt,
        store: new MemoryRefreshTokenStore(runtime),
        runtime,
        accessToken: { expiresIn: '1h' },
        refreshTokenExpiresIn: '2s',
        accessTokenRevocationStore,
      });
      const first = await service.issue({ id: 'user-123' });
      const firstAccessJti = (await jwt.verify<{ jti: string }>(first.accessToken)).jti;
      runtime.setNow(1_500);
      const second = await service.refresh(first.refreshToken);

      // The ancestor expires at 2,000; the descendant JWT expires at 3,000
      // (iat is floored), and its store record remains live until 3,500.
      runtime.setNow(2_000);
      await expect(jwt.verify(first.refreshToken)).rejects.toThrow('Token expired');
      await expect(jwt.verify(second!.refreshToken)).resolves.toMatchObject({ type: 'refresh' });
      expect(await service.revoke(second!.refreshToken)).toBe(true);
      expect(await accessTokenRevocationStore.isRevoked(firstAccessJti)).toBe(true);
    });

    it.each([
      { accessTokenExpiresAt: null },
      { accessTokenExpiresAt: new Date(3_600_000).toISOString() },
      { accessTokenExpiresAt: NaN },
      { accessTokenExpiresAt: -Infinity },
      { accessTokenJti: null },
      { accessTokenJti: '' },
      { accessTokenJti: null, accessTokenExpiresAt: undefined },
    ])('refuses a sign-out and a rotation when the store answers with %o', async (stored) => {
      const message = 'accessTokenJti' in stored ? 'non-empty string' : 'finite number';
      const runtime = createFakeRuntime(0);
      const inner = new MemoryRefreshTokenStore(runtime);
      let broken = false;
      const damage = (record: RefreshTokenRecord): RefreshTokenRecord =>
        broken ? ({ ...record, ...stored } as unknown as RefreshTokenRecord) : record;
      const store: RefreshTokenStore = {
        save: (record) => inner.save(record),
        rotate: (jti, successor) => inner.rotate(jti, successor),
        revoke: (jti) => inner.revoke(jti),
        get: async (jti) => {
          const record = await inner.get(jti);
          return record === null ? null : damage(record);
        },
        revokeFamily: async (jti) => (await inner.revokeFamily(jti)).map(damage),
      };
      const revoke = vi.fn<IAccessTokenRevocationStore['revoke']>().mockResolvedValue();
      const service = new RefreshTokenService({
        resolvePrincipal: (stored) => stored,
        jwt: new JwtService(runtime, {
          algorithm: 'HS256',
          secret: 'test-secret-at-least-32-characters',
        }),
        store,
        runtime,
        accessToken: { expiresIn: '1h' },
        accessTokenRevocationStore: { revoke, isRevoked: () => Promise.resolve(false) },
      });
      const pair = await service.issue({ id: 'user-123' });
      broken = true;
      await expect(service.refresh(pair.refreshToken)).rejects.toThrow(message);
      await expect(service.revoke(pair.refreshToken)).rejects.toThrow(message);
      expect(revoke).not.toHaveBeenCalled();
    });

    it('revokes the rest of the family when one stored record is unusable', async () => {
      const { jwt, store, service, accessTokenRevocationStore } = makeService({
        accessToken: { expiresIn: '1h' },
        withAccessTokenRevocationStore: true,
      });
      const first = await service.issue({ id: 'user-123' });
      const second = await service.refresh(first.refreshToken);
      const firstJti = (await jwt.verify<{ jti: string }>(first.refreshToken)).jti;
      const revokeFamily = store.revokeFamily.bind(store);
      const damaged = vi
        .spyOn(store, 'revokeFamily')
        .mockImplementation(async (jti) =>
          (await revokeFamily(jti)).map((record) =>
            record.jti === firstJti
              ? ({ ...record, accessTokenExpiresAt: null } as unknown as RefreshTokenRecord)
              : record,
          ),
        );
      await expect(service.revoke(second!.refreshToken)).rejects.toThrow('finite number');
      const secondAccess = (await jwt.verify<{ jti: string }>(second!.accessToken)).jti;
      expect(await accessTokenRevocationStore!.isRevoked(secondAccess)).toBe(true);
      damaged.mockRestore();
      expect(await service.refresh(second!.refreshToken)).toBeNull();
    });

    it('signs out when the unusable id belongs to an access token that has expired', async () => {
      const { store, service, runtime } = makeService({
        accessToken: { expiresIn: '1s' },
        withAccessTokenRevocationStore: true,
      });
      const pair = await service.issue({ id: 'user-123' });
      const revokeFamily = store.revokeFamily.bind(store);
      vi.spyOn(store, 'revokeFamily').mockImplementation(async (jti) =>
        (await revokeFamily(jti)).map(
          (record) => ({ ...record, accessTokenJti: null }) as unknown as RefreshTokenRecord,
        ),
      );
      runtime.setNow(runtime.now() + 2_000);
      expect(await service.revoke(pair.refreshToken)).toBe(true);
    });

    it('returns false for a token that does not verify (tampered)', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      const parts = pair.refreshToken.split('.');
      const tamperedPayload = globalThis.btoa(
        JSON.stringify({ sub: 'user-123', type: 'refresh', jti: 'hacked' }),
      );
      const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

      expect(await service.revoke(tampered)).toBe(false);
    });

    it('returns false for a completely unparseable token', async () => {
      const { service } = makeService();
      expect(await service.revoke('not.a.token')).toBe(false);
    });

    it('returns false for a valid JWT without a jti claim', async () => {
      const { service } = makeService();
      const pair = await service.issue({ id: 'user-123' });

      // The access token verifies but carries no jti
      expect(await service.revoke(pair.accessToken)).toBe(false);
    });

    it('returns false for a validly-signed refresh token whose jti is unknown to the store', async () => {
      const { jwt, service } = makeService();

      const forged = await jwt.sign(
        { sub: 'user-123', type: 'refresh', jti: 'never-issued' },
        { expiresIn: '1h' },
      );

      expect(await service.revoke(forged)).toBe(false);
    });
  });
});

it('refuses refresh when the store loses the record during atomic rotation', async () => {
  const { service, store } = makeService({
    withAccessTokenRevocationStore: true,
    accessToken: { expiresIn: '1h' },
  });
  const pair = await service.issue({ id: 'user' });
  store.rotate = () => Promise.resolve({ rotated: false, record: null });
  expect(await service.refresh(pair.refreshToken)).toBeNull();
});

describe('audience and issuer of a token pair', () => {
  it('names the receiver on the access token alone, so the refresh token still works', async () => {
    const runtime = createFakeRuntime();
    const jwt = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: 'test-secret-at-least-32-characters',
      expectedAudience: 'this-service',
      expectedIssuer: 'https://me.test',
    });
    const service = new RefreshTokenService({
      jwt,
      store: new MemoryRefreshTokenStore(runtime),
      runtime,
      resolvePrincipal: (stored) => stored,
      accessToken: { audience: 'orders-api', issuer: 'https://tokens.test' },
    });
    const first = await service.issue({ id: 'u' });
    expect(jwt.decode(first.accessToken)).toMatchObject({
      aud: 'orders-api',
      iss: 'https://tokens.test',
    });
    expect(jwt.decode(first.refreshToken)).toMatchObject({
      aud: 'this-service',
      iss: 'https://me.test',
    });
    const second = await service.refresh(first.refreshToken);
    expect(jwt.decode(second!.accessToken)).toMatchObject({ aud: 'orders-api' });
    expect(await service.revoke(second!.refreshToken)).toBe(true);
  });
});

describe('a revocation store that fails', () => {
  function withFailingStore() {
    const runtime = createFakeRuntime();
    const jwt = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: 'test-secret-at-least-32-characters',
    });
    const revocations = new MemoryAccessTokenRevocationStore(runtime);
    const real = revocations.revoke.bind(revocations);
    const tried: string[] = [];
    const failing = new Set<string>();
    const jtiOf = (token: string) => jwt.decode<{ jti: string }>(token)!.jti;
    revocations.revoke = async (jti, expiresAt) => {
      tried.push(jti);
      if (failing.has(jti)) throw new Error(`store down for ${jti}`);
      await real(jti, expiresAt);
    };
    const service = new RefreshTokenService({
      jwt,
      store: new MemoryRefreshTokenStore(runtime),
      runtime,
      resolvePrincipal: (stored) => stored,
      accessTokenRevocationStore: revocations,
    });
    return { runtime, service, revocations, tried, failing, jtiOf };
  }

  it('leaves the presented refresh token usable', async () => {
    const { service, revocations, failing, jtiOf } = withFailingStore();
    const pair = await service.issue({ id: 'u' });
    const jti = jtiOf(pair.accessToken);
    failing.add(jti);
    await expect(service.refresh(pair.refreshToken)).rejects.toThrow('store down');
    failing.clear();
    expect(await service.refresh(pair.refreshToken)).not.toBeNull();
    expect(await revocations.isRevoked(jti)).toBe(true);
  });

  it('still revokes the rest of the family, then reports the failure', async () => {
    const { runtime, service, revocations, tried, failing, jtiOf } = withFailingStore();
    const first = await service.issue({ id: 'u' });
    const second = await service.refresh(first.refreshToken);
    const third = await service.refresh(second!.refreshToken);
    const jtis = [first, second!, third!].map((pair) => jtiOf(pair.accessToken));
    tried.length = 0;
    // The first access token was revoked when the second was issued; the store leaves it out.
    failing.add(jtis[1]!);
    await expect(service.revoke(third!.refreshToken)).rejects.toThrow('store down');
    expect(new Set(tried)).toEqual(new Set([jtis[1], jtis[2]]));
    expect(await revocations.isRevoked(jtis[2]!)).toBe(true);
    // Access tokens past their end are refused anyway and cost no write.
    tried.length = 0;
    runtime.setNow(runtime.now() + 16 * 60_000);
    await service.revoke(third!.refreshToken);
    expect(tried).toEqual([]);
  });
});
