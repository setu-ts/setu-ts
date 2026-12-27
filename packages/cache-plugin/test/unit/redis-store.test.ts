/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
import { describe, expect, it, vi } from 'vitest';

import { CacheClosedError } from '../../src/errors.ts';
import { RedisStore, validateClient } from '../../src/stores/redis-store.ts';
import type { IRedisClient } from '../../src/interfaces/index.ts';
import { createFakeIoredis } from '../fixtures/fake-ioredis-client.ts';

describe('RedisStore', () => {
  describe('validateClient', () => {
    it('returns true for a structurally valid client', () => {
      const { client } = createFakeIoredis();
      expect(validateClient(client)).toBe(true);
    });

    it('returns false for null', () => {
      expect(validateClient(null)).toBe(false);
    });

    it('returns false for plain object missing methods', () => {
      expect(validateClient({})).toBe(false);
    });

    it('returns false when a required method is missing', () => {
      const partial: Partial<IRedisClient> = {
        get: async () => null,
        set: async () => null,
        del: async () => 0,
        exists: async () => 0,
        scan: async () => ['0', []],
      };
      expect(validateClient(partial)).toBe(false); // missing quit
    });

    it('returns false when the client lacks ping — the probe needs it', () => {
      // M90b: a client without `ping` would register and then fail every
      // health poll inside isHealthy's catch; reject it at validation.
      const withoutPing: Partial<IRedisClient> = {
        get: async () => null,
        set: async () => null,
        del: async () => 0,
        exists: async () => 0,
        scan: async () => ['0', []],
        quit: async () => {},
      };
      expect(validateClient(withoutPing)).toBe(false); // missing ping
    });
  });

  describe('with injected fake client', () => {
    it('resolves injected client (options.client)', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('m11:', { client });
      await store.connect();
      expect(store.isReady()).toBe(true);
    });

    it('rejects invalid injected client at connect time', async () => {
      const store = new RedisStore('', {
        client: { invalid: true } as unknown as IRedisClient,
      });
      await expect(store.connect()).rejects.toThrow();
    });

    it('rejects a client missing ping at connect time, not at health poll', async () => {
      const withoutPing = {
        get: async () => null,
        set: async () => null,
        del: async () => 0,
        exists: async () => 0,
        scan: async () => ['0', []],
        quit: async () => {},
      } as unknown as IRedisClient;
      const store = new RedisStore('', { client: withoutPing });
      await expect(store.connect()).rejects.toThrow(/ping/);
    });

    it('get returns null when key missing', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      expect(await store.get<string>('missing')).toBeNull();
    });

    it('set/get round-trip serializes via JSON', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      await store.set('k', { a: 1 });
      const result = await store.get('k');
      expect(result).toEqual({ a: 1 });
    });

    it('SET emits EX only when ttl > 0', async () => {
      const { client, calls } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      await store.set('ttl-k', 'val', 30);
      const ttlCall = calls.find((c) => c.method === 'set' && c.args[2] === 'EX');
      expect(ttlCall).toBeDefined();
      expect(ttlCall?.args[3]).toBe(30);
    });

    it('SET omits EX when ttlSeconds is 0 or undefined', async () => {
      const { client, calls } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      await store.set('no-ttl', 'val');
      const setCall = calls.find((c) => c.method === 'set');
      expect(setCall?.args[2]).toBeUndefined();
    });

    it('delete returns true when key removed', async () => {
      const { client } = createFakeIoredis({
        initialData: { k: 'v' },
      });
      const store = new RedisStore('', { client });
      await store.connect();
      expect(await store.delete('k')).toBe(true);
    });

    it('delete returns false when key absent', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      expect(await store.delete('missing')).toBe(false);
    });

    it('has returns true when key exists', async () => {
      const { client } = createFakeIoredis({
        initialData: { k: 'v' },
      });
      const store = new RedisStore('', { client });
      await store.connect();
      expect(await store.has('k')).toBe(true);
    });

    it('has returns false when key absent', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      expect(await store.has('missing')).toBe(false);
    });

    it('clear() deletes the keys under its prefix, one command per key', async () => {
      const { client, calls, data } = createFakeIoredis({
        initialData: { 'm11:foo': 1, 'm11:bar': 2, 'other:baz': 3 },
      });
      const store = new RedisStore('m11:', { client });
      await store.connect();
      await store.clear();
      expect(calls.filter((c) => c.method === 'scan').map((c) => c.args)).toEqual([
        ['0', 'MATCH', 'm11:*'],
      ]);
      expect(calls.filter((c) => c.method === 'del').map((c) => c.args)).toEqual([
        ['m11:foo'],
        ['m11:bar'],
      ]);
      expect([...data.keys()]).toEqual(['other:baz']);
    });

    it('clear() goes through every page of the scan', async () => {
      const initialData = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p:${i}`, i]));
      const { client, calls, data } = createFakeIoredis({ initialData, scanPage: 10 });
      const store = new RedisStore('p:', { client });
      await store.connect();
      await store.clear();
      expect(data.size).toBe(0);
      expect(calls.filter((c) => c.method === 'scan')).toHaveLength(3);
    });

    it.each(['a*:', 'a?:', '[ab]:', 'a\\\\:'])(
      'clear() takes the prefix %s literally',
      async (prefix) => {
        const others = ['ax:1', 'a:1', 'b:1', 'a*x:1'].filter((key) => !key.startsWith(prefix));
        const { client, data } = createFakeIoredis({
          initialData: Object.fromEntries([`${prefix}1`, ...others].map((key) => [key, 1])),
        });
        const store = new RedisStore(prefix, { client });
        await store.connect();
        await store.clear();
        expect([...data.keys()]).toEqual(others);
      },
    );

    it('clear() works with a client that has a key prefix of its own', async () => {
      const { client, data } = createFakeIoredis({
        keyPrefix: 'app1:',
        initialData: { 'app1:c:1': 1, 'app2:c:1': 2, 'c:1': 3 },
      });
      const store = new RedisStore('c:', { client });
      await store.connect();
      await store.clear();
      expect([...data.keys()]).toEqual(['app2:c:1', 'c:1']);
    });

    it('clear() without a prefix is refused before any command', async () => {
      const { client, calls } = createFakeIoredis({ initialData: { a: 1 } });
      const store = new RedisStore('', { client });
      await store.connect();
      await expect(store.clear()).rejects.toThrow(/needs a key prefix/);
      expect(calls.map((call) => call.method)).toEqual(['connect']);
    });

    it('answers as if empty, and refuses writes, once disconnected', async () => {
      const { client, calls } = createFakeIoredis({ initialData: { 'p:k': 1 } });
      const store = new RedisStore('p:', { client });
      await store.connect();
      await store.disconnect();
      expect(store.isReady()).toBe(false);
      expect(await store.get('p:k')).toBeNull();
      expect(await store.has('p:k')).toBe(false);
      expect(await store.delete('p:k')).toBe(false);
      await expect(store.set('p:k', 'v')).rejects.toBeInstanceOf(CacheClosedError);
      await expect(store.clear()).rejects.toBeInstanceOf(CacheClosedError);
      expect(calls.map((call) => call.method)).toEqual(['connect']);
    });

    it('operations return safe defaults when not connected', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      // Do NOT call connect
      expect(await store.get<string>('k')).toBeNull();
      expect(await store.delete('k')).toBe(false);
      expect(await store.has('k')).toBe(false);
    });

    it('set throws when not connected', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await expect(store.set('k', 'v')).rejects.toBeInstanceOf(CacheClosedError);
    });

    it('clear throws when not connected', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('p:', { client });
      await expect(store.clear()).rejects.toBeInstanceOf(CacheClosedError);
    });
  });

  describe('REAL ioredis import (guarded)', () => {
    // This test only runs when ioredis is actually available on the system.
    // Skip gracefully when the import fails.
    it('can lazy-import ioredis when available', async () => {
      let RedisCtor: unknown;
      try {
        const mod = await import('ioredis');
        RedisCtor = mod.Redis;
      } catch {
        // ioredis not available — skip this test
        return;
      }
      expect(RedisCtor).toBeDefined();
      expect(typeof RedisCtor).toBe('function');
    });
  });

  describe('isHealthy (M90b)', () => {
    it('resolves true when the client answers ping', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      await expect(store.isHealthy()).resolves.toBe(true);
    });

    it('resolves false when ping rejects (outage)', async () => {
      const { client } = createFakeIoredis({ pingSucceeds: false });
      const store = new RedisStore('', { client });
      await store.connect();
      await expect(store.isHealthy()).resolves.toBe(false);
    });

    it('resolves false after disconnect — no client, no answer', async () => {
      const { client } = createFakeIoredis();
      const store = new RedisStore('', { client });
      await store.connect();
      await store.disconnect();
      await expect(store.isHealthy()).resolves.toBe(false);
    });
  });
});

describe('RedisStore — the guarded import (M113d §3.1)', () => {
  it('connect rejects with OptionalDependencyUnavailableError when ioredis is absent', async () => {
    const { RedisStore } = await import('../../src/stores/redis-store.ts');
    vi.doMock('ioredis', () => {
      throw new Error('Cannot find package');
    });
    try {
      const store = new RedisStore('m113d:', { url: 'redis://localhost:6379' });
      let caught: unknown;
      try {
        await store.connect();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('ioredis');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('ioredis');
    }
  });
});
