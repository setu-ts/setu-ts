/**
 * One TTL rule and one value semantics across the memory and Redis stores
 * (V13-294, V13-295): a TTL of zero or less keeps nothing, a fraction is kept
 * to the millisecond, a non-finite TTL is refused, and every store hands back a
 * JSON copy rather than the caller's object.
 */

import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/stores/memory-store.ts';
import { RedisStore } from '../../src/stores/redis-store.ts';
import { CacheService } from '../../src/services/cache-service.ts';
import { CachePlugin } from '../../src/plugin/cache-plugin.ts';
import { cacheMiddleware } from '../../src/middleware/cache-middleware.ts';
import { classifyTtl } from '../../src/utils/ttl.ts';
import type { CacheStore } from '../../src/stores/cache-store.ts';
import { createFakeIoredis } from '../fixtures/fake-ioredis-client.ts';

interface StoreUnderTest {
  readonly name: string;
  readonly make: () => Promise<{ store: CacheStore; clientCalls: () => readonly string[] }>;
}

const STORES: readonly StoreUnderTest[] = [
  {
    name: 'memory',
    make: async () => {
      const store = new MemoryStore('');
      await store.connect();
      return { store, clientCalls: () => [] };
    },
  },
  {
    name: 'redis',
    make: async () => {
      const fake = createFakeIoredis();
      const store = new RedisStore('', { client: fake.client });
      await store.connect();
      fake.resetCalls();
      return { store, clientCalls: () => fake.calls.map((call) => call.method) };
    },
  },
];

describe('classifyTtl', () => {
  it('reads each TTL class', () => {
    expect(classifyTtl(undefined)).toEqual({ kind: 'none' });
    expect(classifyTtl(0)).toEqual({ kind: 'expired' });
    expect(classifyTtl(-5)).toEqual({ kind: 'expired' });
    expect(classifyTtl(1.5)).toEqual({ kind: 'expires', ms: 1500 });
  });

  for (const bad of [Number.NaN, Infinity, -Infinity, '5' as unknown as number]) {
    it(`refuses ${String(bad)} (${typeof bad})`, () => {
      expect(() => classifyTtl(bad)).toThrow(RangeError);
    });
  }
});

for (const { name, make } of STORES) {
  describe(`${name} store — TTL and value semantics`, () => {
    for (const ttl of [0, -1]) {
      it(`keeps nothing for ttl ${ttl}, and removes an existing entry`, async () => {
        const { store } = await make();
        await store.set('k', { v: 'old' }, 60);
        await store.set('k', { v: 'new' }, ttl);
        expect(await store.get('k')).toBeNull();
        expect(await store.has('k')).toBe(false);
      });
    }

    for (const ttl of [Number.NaN, Infinity]) {
      it(`refuses ttl ${String(ttl)} before touching the store`, async () => {
        const { store, clientCalls } = await make();
        await expect(store.set('k', 1, ttl)).rejects.toThrow(RangeError);
        expect(clientCalls()).toEqual([]);
      });
    }

    it('returns a copy: neither the set input nor a get result aliases the cache', async () => {
      const { store } = await make();
      const input = { role: 'user', tags: ['a'] };
      await store.set('k', input);
      input.role = 'mutated';
      const first = await store.get<{ role: string; tags: string[] }>('k');
      first!.tags.push('b');
      expect(await store.get('k')).toEqual({ role: 'user', tags: ['a'] });
      expect(await store.get('k')).not.toBe(first);
    });

    it('reads a Date back as its JSON string, as every serializing store does', async () => {
      const { store } = await make();
      await store.set('k', { at: new Date(0) });
      expect(await store.get('k')).toEqual({ at: '1970-01-01T00:00:00.000Z' });
    });

    it('refuses a value with no JSON form', async () => {
      const { store } = await make();
      await expect(store.set('k', undefined)).rejects.toThrow(TypeError);
      await expect(store.set('k', () => 1)).rejects.toThrow(TypeError);
    });
  });
}

describe('fractional TTLs', () => {
  it('memory expires a 1.5 s entry between 1.4 s and 1.6 s', async () => {
    let now = 0;
    const store = new MemoryStore('', { clock: () => now });
    await store.connect();
    await store.set('k', 'v', 1.5);
    now = 1_400;
    expect(await store.get('k')).toBe('v');
    now = 1_600;
    expect(await store.get('k')).toBeNull();
  });

  it('redis sends a fractional TTL as PX milliseconds and a whole one as EX', async () => {
    const fake = createFakeIoredis();
    const store = new RedisStore('', { client: fake.client });
    await store.connect();
    fake.resetCalls();
    await store.set('frac', 'v', 1.5);
    await store.set('tiny', 'v', 0.0004);
    await store.set('whole', 'v', 60);
    await store.set('zero', 'v', 0);
    expect(fake.calls.map((call) => [call.method, ...call.args.slice(2)])).toEqual([
      ['set', 'PX', 1500],
      ['set', 'PX', 1],
      ['set', 'EX', 60],
      ['del'],
    ]);
  });
});

describe('default TTL', () => {
  it('CacheService refuses a non-finite default', () => {
    expect(() => new CacheService(new MemoryStore(''), '', Number.NaN)).toThrow(RangeError);
  });

  it('cacheMiddleware refuses a non-finite ttlSeconds when it is built', () => {
    expect(() => cacheMiddleware({ ttlSeconds: Number.NaN })).toThrow(RangeError);
    expect(() => cacheMiddleware({ ttlSeconds: 60 })).not.toThrow();
  });

  it('CachePlugin refuses a non-finite default before any application exists', () => {
    expect(() => CachePlugin({ options: { defaultTtlSeconds: Infinity } })).toThrow(RangeError);
  });

  it('a zero default applies the expired rule to every set that omits a TTL', async () => {
    const backend = new MemoryStore('');
    await backend.connect();
    const service = new CacheService(backend, 'p:', 0);
    await service.set('k', 'v');
    expect(await service.get('k')).toBeNull();
  });
});
