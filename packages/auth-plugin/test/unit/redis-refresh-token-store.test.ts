import { describe, expect, it } from 'vitest';
import { httpStatusHintOf, serializeError } from '@setu-ts/common';
import type { IPrincipal } from '@setu-ts/common';
import { RedisRefreshTokenStore, RefreshTokenStoreUnavailableError } from '../../src/index.ts';
import type { IRefreshTokenRedisClient } from '../../src/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { familyRecord } from '../fixtures/refresh-token-store-contract.ts';

const runtime = createFakeRuntime();
const calls: (string | number)[][] = [];
const store = (reply: unknown): RedisRefreshTokenStore =>
  new RedisRefreshTokenStore({
    client: {
      eval: (_script, _keys, ...args) => {
        calls.push(args);
        return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
      },
    },
    namespace: 'app',
    runtime,
  });
const record = familyRecord(runtime.now(), 'fam', '1');
const successor = familyRecord(runtime.now(), 'fam', '2');
const withPrincipal = (principal: unknown) => ({ ...record, principal: principal as IPrincipal });

describe('RedisRefreshTokenStore', () => {
  it('refuses an unusable client or namespace', () => {
    const client: IRefreshTokenRedisClient = { eval: () => Promise.resolve(null) };
    for (const bad of [null, undefined, 'redis', {}, { eval: 1 }]) {
      expect(
        () => new RedisRefreshTokenStore({ client: bad as never, namespace: 'app', runtime }),
      ).toThrow('requires eval');
    }
    for (const namespace of ['', '\ud800', 7 as never]) {
      expect(() => new RedisRefreshTokenStore({ client, namespace, runtime })).toThrow(
        'namespace must be non-empty',
      );
    }
  });

  it('puts every operation of a family on one key', async () => {
    calls.length = 0;
    await store(1).save(record);
    await store(Array(7).fill(null)).get(record.jti);
    await store(1).revoke(record.jti);
    await store([0]).rotate(record.jti, successor);
    await store([]).revokeFamily(record.jti);
    expect(new Set(calls.map(([key]) => key))).toEqual(new Set(['3:app3:fam']));
    expect(calls).toHaveLength(5);
  });

  it('answers 503, not a conflict, when save gets a reply that is no number', async () => {
    for (const reply of ['1', '0', null, 2]) {
      await expect(store(reply).save(record)).rejects.toThrow(RefreshTokenStoreUnavailableError);
    }
    await expect(store(0).save(record)).rejects.toThrow('already has another token');
  });

  it('turns every client failure into a 503 whose log shows no command argument', async () => {
    const driver = Object.assign(new Error('EVALSHA failed'), {
      command: { args: [JSON.stringify(record.principal)] },
    });
    const failing = store(driver);
    for (const call of [
      () => failing.save(record),
      () => failing.get(record.jti),
      () => failing.revoke(record.jti),
      () => failing.rotate(record.jti, successor),
      () => failing.revokeFamily(record.jti),
    ]) {
      const error = await call().then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(RefreshTokenStoreUnavailableError);
      expect((error as Error).cause).toBe(driver);
      expect(httpStatusHintOf(error)).toMatchObject({
        status: 503,
        detail: 'Refresh token storage is temporarily unavailable.',
      });
      expect(JSON.stringify(serializeError(error))).not.toMatch(/posts:read|EVALSHA/);
    }
  });

  it('treats a reply it did not write as a storage fault, never as a missing token', async () => {
    const seven = (first: unknown, json: unknown) => [first, json, '1', '1', null, null, null];
    for (const reply of [
      null,
      'x',
      [],
      seven(1, '{}'),
      seven('fam.1', '{'),
      seven('fam.1', 'null'),
      seven('fam.1', '7'),
      seven('fam.1', null),
      seven('fam.1', '{"jti":7,"expiresAt":1}'),
      seven('fam.1', '{"jti":"fam.1"}'),
    ]) {
      await expect(store(reply).get(record.jti)).rejects.toThrow(RefreshTokenStoreUnavailableError);
    }
    for (const reply of [null, [], [3], [1], [2, '{}']]) {
      await expect(store(reply).rotate(record.jti, successor)).rejects.toThrow(
        RefreshTokenStoreUnavailableError,
      );
    }
    for (const reply of [null, ['{}']]) {
      await expect(store(reply).revokeFamily(record.jti)).rejects.toThrow(
        RefreshTokenStoreUnavailableError,
      );
    }
  });

  it('refuses a record or successor outside its family before calling Redis', async () => {
    calls.length = 0;
    const redis = store(1);
    await expect(redis.save({ ...record, familyId: 'other' })).rejects.toThrow(TypeError);
    await expect(redis.save({ ...record, jti: 'no-family' })).rejects.toThrow(TypeError);
    await expect(redis.rotate('other.1', successor)).rejects.toThrow('same family');
    await expect(redis.rotate(record.jti, record)).rejects.toThrow('needs a new id');
    await expect(redis.save({ ...record, expiresAt: NaN })).rejects.toThrow('finite expiry');
    await expect(redis.save({ ...record, accessTokenExpiresAt: Infinity })).rejects.toThrow(
      'finite expiry',
    );
    expect(calls).toEqual([]);
  });

  it('refuses a principal JSON would change, naming the member, before calling Redis', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    class User {
      readonly id = 'u1';
      get roles(): string[] {
        return ['admin'];
      }
    }
    calls.length = 0;
    // What toJSON() adds would reach a later token without ever being in the first one.
    class Promoted {
      readonly id = 'u1';
      toJSON() {
        return { id: this.id, roles: ['admin'] };
      }
    }
    class Extended {
      readonly id = 'u1';
      toJSON() {
        return { id: this.id, tenantId: 'acme' };
      }
    }
    class Renamed {
      readonly id = 'u1';
      readonly email = undefined;
      toJSON() {
        return { id: this.id, email: null };
      }
    }
    for (const [principal, message] of [
      [{ id: 'u1', claims: { at: new Date(0) } }, 'principal.claims.at does not survive'],
      [{ id: 'u1', claims: { map: new Map() } }, 'principal.claims.map does not survive'],
      [{ id: 'u1', claims: { n: NaN } }, 'principal.claims.n does not survive'],
      [{ id: 'u1', roles: new Set(['a']) }, 'principal.roles does not survive'],
      [{ id: 'u1', roles: ['a', undefined] }, 'principal.roles[1] does not survive'],
      [{ id: 'u1', claims: { f: () => 1 } }, 'principal.claims.f does not survive'],
      [new User(), 'principal.roles does not survive'],
      [new Promoted(), 'principal.roles does not survive'],
      [new Extended(), 'principal.tenantId does not survive'],
      [new Renamed(), 'principal.email does not survive'],
      [{ id: 'u1', claims: { list: { toJSON: () => [] } } }, 'principal.claims.list.toJSON'],
      [{ id: 'u1', claims: { a: Object.assign([1], { toJSON: () => 'x' }) } }, 'claims.a does not'],
      [
        { id: 'u1', claims: { a: Object.assign([1], { toJSON: () => ({}) }) } },
        'claims.a does not',
      ],
      [{ id: 'u1', claims: { big: 1n } }, 'cannot be written as JSON'],
      [{ id: 'u1', claims: circular }, 'cannot be written as JSON'],
    ] as const) {
      await expect(store(1).save(withPrincipal(principal))).rejects.toThrow(message);
      await expect(
        store([0]).rotate(record.jti, { ...successor, principal: principal as never }),
      ).rejects.toThrow(TypeError);
    }
    expect(calls).toEqual([]);
  });

  it('accepts absent members, nested plain values and a class instance that writes its own members', async () => {
    class Account {
      constructor(
        readonly id: string,
        readonly roles: string[],
      ) {}
    }
    class Document {
      readonly id = 'u1';
      get roles(): string[] {
        return ['admin'];
      }
      toJSON() {
        return { id: this.id, roles: this.roles };
      }
    }
    for (const principal of [
      new Document(),
      { id: 'u1', roles: undefined, claims: { a: [1, { b: null }], c: Object.create(null) } },
      new Account('u1', ['admin']),
    ]) {
      await store(1).save(withPrincipal(principal));
    }
    // A store that issues no access tokens still gets a key lifetime.
    const { accessTokenExpiresAt: _dropped, ...bare } = record;
    await store(1).save(bare);
    expect(calls.at(-1)).toContain(record.expiresAt);
  });
});
