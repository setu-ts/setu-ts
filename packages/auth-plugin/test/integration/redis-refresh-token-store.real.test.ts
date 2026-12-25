import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { createClient } from 'redis';
import { fromNodeRedis } from '@setu-ts/common';
import {
  MemoryAccessTokenRevocationStore,
  RedisRefreshTokenStore,
  RefreshTokenService,
} from '../../src/index.ts';
import { JwtService } from '../../src/services/jwt-service.ts';
import { quotaStoreKey } from '../../src/quota/store-key.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import {
  familyRecord,
  refreshTokenStoreContract,
} from '../fixtures/refresh-token-store-contract.ts';

const url = process.env['REDIS_URL'];

describe.skipIf(!url)('RedisRefreshTokenStore on a real Redis', () => {
  const runtime = createFakeRuntime();
  const namespace = `refresh-test-${runtime.uuid()}`;
  let client: Redis;
  let nodeClient: ReturnType<typeof createClient>;
  let store: RedisRefreshTokenStore;
  let nodeStore: RedisRefreshTokenStore;

  beforeAll(async () => {
    client = new Redis(url!);
    nodeClient = createClient({ url: url! });
    nodeClient.on('error', () => {});
    await nodeClient.connect();
    store = new RedisRefreshTokenStore({ client, namespace, runtime });
    nodeStore = new RedisRefreshTokenStore({
      client: fromNodeRedis(nodeClient),
      namespace,
      runtime,
    });
  });
  afterAll(async () => {
    const keys = await client.keys(`${quotaStoreKey(namespace)}*`);
    if (keys.length > 0) await client.del(...keys);
    await client.quit();
    await nodeClient.close();
  });

  describe('through ioredis', () => refreshTokenStoreContract(() => store, runtime));
  describe('through node-redis', () => refreshTokenStoreContract(() => nodeStore, runtime));

  it('keeps one key of constant size however often the family refreshes', async () => {
    const family = runtime.uuid();
    const key = quotaStoreKey(namespace, family);
    const record = (i: number) => familyRecord(runtime.now(), family, String(i).padStart(6, '0'));
    await store.save(record(0));
    await store.rotate(record(0).jti, record(1));
    const bytes = async () => (await client.hvals(key)).join('').length;
    const before = await bytes();
    for (let i = 2; i <= 500; i++) await store.rotate(record(i - 1).jti, record(i));
    expect(await bytes()).toBe(before);
    expect(await client.keys(`${quotaStoreKey(namespace)}*${family}*`)).toHaveLength(1);
  });

  it('accepts a rotation Redis received twice, and refuses it once the family is revoked', async () => {
    const family = runtime.uuid();
    const record = (part: string) => familyRecord(runtime.now(), family, part);
    await store.save(record('1'));
    const first = await store.rotate(record('1').jti, record('2'));
    expect(await store.rotate(record('1').jti, record('2'))).toEqual(first);
    await store.revokeFamily(record('2').jti);
    expect((await store.rotate(record('1').jti, record('2'))).rotated).toBe(false);
  });

  it('lives until the last access or refresh token it must still answer for', async () => {
    const family = runtime.uuid();
    const key = quotaStoreKey(namespace, family);
    const now = runtime.now();
    const ttl = async (expected: number) => {
      const left = await client.pttl(key);
      expect(left).toBeGreaterThan(expected - 5_000);
      expect(left).toBeLessThanOrEqual(expected);
    };
    await store.save(
      familyRecord(now, family, '1', {
        expiresAt: now + 60_000,
        accessTokenExpiresAt: now + 90_000,
      }),
    );
    await ttl(90_000);
    await store.rotate(
      `${family}.1`,
      familyRecord(now, family, '2', {
        expiresAt: now + 70_000,
        accessTokenExpiresAt: now + 10_000,
      }),
    );
    await ttl(90_000);
    await store.rotate(
      `${family}.2`,
      familyRecord(now, family, '3', {
        expiresAt: now + 70_000,
        accessTokenExpiresAt: now + 10_000,
      }),
    );
    await ttl(70_000);
    await store.revokeFamily(`${family}.3`);
    await ttl(70_000);
  });

  it('refuses a second first token in a family, and saves the same one again', async () => {
    const family = runtime.uuid();
    const record = (part: string) => familyRecord(runtime.now(), family, part);
    await store.save(record('1'));
    await store.save(record('1'));
    await expect(store.save(record('2'))).rejects.toThrow('already has another token');
    expect(await store.get(record('1').jti)).toMatchObject({ revoked: false });
    await store.save({ ...record('1'), revoked: true });
    expect(await store.get(record('1').jti)).toMatchObject({ revoked: true });
  });

  it('ends a family through the service when a consumed token comes back', async () => {
    const jwt = new JwtService(runtime, {
      algorithm: 'HS256',
      secret: 'test-secret-at-least-32-characters',
    });
    const revocations = new MemoryAccessTokenRevocationStore(runtime);
    const tokens = new RefreshTokenService({
      jwt,
      store,
      runtime,
      accessToken: { expiresIn: '15m' },
      accessTokenRevocationStore: revocations,
      resolvePrincipal: (stored) => stored,
    });
    const first = await tokens.issue({ id: 'u1', roles: [] });
    const second = await tokens.refresh(first.refreshToken);
    const third = await tokens.refresh(second!.refreshToken);
    expect(third).not.toBeNull();
    expect(await tokens.refresh(first.refreshToken)).toBeNull();
    expect(await tokens.refresh(third!.refreshToken)).toBeNull();
    for (const pair of [first, second!, third!]) {
      const { jti } = await jwt.verify<{ jti: string }>(pair.accessToken);
      expect(await revocations.isRevoked(jti)).toBe(true);
    }
  });
});
