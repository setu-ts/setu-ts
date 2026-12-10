/**
 * `RefreshTokenOptions.sessionStamp`: a password reset that changes the stamp
 * ends every refresh-token family of that user.
 */
import { describe, expect, it } from 'vitest';
import type { SessionStamp } from '../../src/interfaces/index.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { RefreshTokenService } from '../../src/services/refresh-token-service.ts';
import { MemoryAccessTokenRevocationStore } from '../../src/stores/access-token-revocation-store.ts';
import { MemoryRefreshTokenStore } from '../../src/stores/refresh-token-store.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

function setup(sessionStamp?: SessionStamp): {
  readonly service: RefreshTokenService;
  readonly store: MemoryRefreshTokenStore;
  readonly jwt: JwtService;
  readonly revocations: MemoryAccessTokenRevocationStore;
} {
  const runtime = createFakeRuntime(0);
  const jwt = new JwtService(runtime, {
    algorithm: 'HS256',
    secret: 'test-secret-at-least-32-characters',
  });
  const store = new MemoryRefreshTokenStore(runtime);
  const revocations = new MemoryAccessTokenRevocationStore(runtime);
  const service = new RefreshTokenService({
    jwt,
    store,
    runtime,
    accessToken: { expiresIn: '15m' },
    accessTokenRevocationStore: revocations,
    resolvePrincipal: (stored) => stored,
    ...(sessionStamp === undefined ? {} : { sessionStamp }),
  });
  return { service, store, jwt, revocations };
}

async function jtiOf(jwt: JwtService, token: string): Promise<string> {
  return (await jwt.verify<{ jti: string }>(token)).jti;
}

describe('RefreshTokenService sessionStamp', () => {
  it('records a digest, not the stamp, and keeps refreshing while it holds', async () => {
    const { service, store, jwt } = setup(() => 'version-1');
    const pair = await service.issue({ id: 'u1' });
    const record = await store.get(await jtiOf(jwt, pair.refreshToken));
    expect(typeof record?.stamp).toBe('string');
    expect(record?.stamp).not.toContain('version-1');
    const next = await service.refresh(pair.refreshToken);
    expect(next).not.toBeNull();
    const successor = await store.get(await jtiOf(jwt, next!.refreshToken));
    expect(successor?.stamp).toBe(record?.stamp);
  });

  it('refuses and revokes the whole family, paired access tokens included, after the stamp changes', async () => {
    let stamp = 'v1';
    const { service, store, jwt, revocations } = setup(() => stamp);
    const first = await service.issue({ id: 'u1' });
    const second = await service.refresh(first.refreshToken);
    stamp = 'v2';
    expect(await service.refresh(second!.refreshToken)).toBeNull();
    expect((await store.get(await jtiOf(jwt, second!.refreshToken)))?.revoked).toBe(true);
    expect(await revocations.isRevoked(await jtiOf(jwt, second!.accessToken))).toBe(true);
    stamp = 'v1';
    expect(await service.refresh(second!.refreshToken)).toBeNull();
  });

  it('matches two null stamps, and refuses null against a string', async () => {
    let stamp: string | null = null;
    const { service } = setup(() => stamp);
    const pair = await service.issue({ id: 'u1' });
    const next = await service.refresh(pair.refreshToken);
    expect(next).not.toBeNull();
    stamp = 'now-set';
    expect(await service.refresh(next!.refreshToken)).toBeNull();
  });

  it('ends families issued before the option for users whose stamp is not null', async () => {
    const before = setup();
    const pair = await before.service.issue({ id: 'u1' });
    const later = new RefreshTokenService({
      jwt: before.jwt,
      store: before.store,
      runtime: createFakeRuntime(0),
      resolvePrincipal: (stored) => stored,
      sessionStamp: () => 'v1',
    });
    expect(await later.refresh(pair.refreshToken)).toBeNull();
  });

  it("hands the reader resolvePrincipal's own object, so an identity-keyed reader keeps refreshing", async () => {
    const runtime = createFakeRuntime(0);
    const jwt = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: 'test-secret-at-least-32-characters',
    });
    const loaded = new WeakSet<object>();
    const user = { id: 'u1' };
    loaded.add(user);
    const service = new RefreshTokenService({
      jwt,
      store: new MemoryRefreshTokenStore(runtime),
      runtime,
      accessToken: { expiresIn: '15m' },
      resolvePrincipal: (stored) => {
        const fresh = { id: stored.id };
        loaded.add(fresh);
        return fresh;
      },
      sessionStamp: (principal) => (loaded.has(principal) ? 'v1' : null),
    });
    const pair = await service.issue(user);
    const next = await service.refresh(pair.refreshToken);
    expect(next).not.toBeNull();
    expect(await service.refresh(next!.refreshToken)).not.toBeNull();
  });

  it('propagates a reader fault and revokes nothing', async () => {
    let fail = false;
    const { service, store, jwt } = setup(() => {
      if (fail) throw new Error('user store down');
      return 'v1';
    });
    const pair = await service.issue({ id: 'u1' });
    fail = true;
    await expect(service.refresh(pair.refreshToken)).rejects.toThrow('user store down');
    expect((await store.get(await jtiOf(jwt, pair.refreshToken)))?.revoked).toBe(false);
  });

  it('records nothing without the option, and refuses a non-function', async () => {
    const { service, store, jwt } = setup();
    const pair = await service.issue({ id: 'u1' });
    expect((await store.get(await jtiOf(jwt, pair.refreshToken)))?.stamp).toBeUndefined();
    expect(() => setup('v1' as unknown as SessionStamp)).toThrow(/sessionStamp must be a function/);
  });
});
