/**
 * Tests for apq/apq-resolver.ts
 */

import { describe, expect, it } from 'vitest';
import { ApqResolver, APQ_WRITE_FAILED_LOG } from '../../src/apq/apq-resolver.ts';
import { persistedQueryHash } from '../../src/apq/persisted-query.ts';
import type { ICacheStore, ILogger } from '@setu-ts/common';

const subtle = globalThis.crypto.subtle;

describe('ApqResolver', () => {
  function createFakeCacheStore(): ICacheStore {
    const store = new Map<string, unknown>();
    return {
      get: <T>(key: string): Promise<T | null> => {
        const v = store.get(key);
        return Promise.resolve((v as T) ?? null);
      },
      set: <T>(key: string, value: T, _ttlSeconds?: number): Promise<void> => {
        store.set(key, value as unknown);
        return Promise.resolve();
      },
      delete: (key: string): Promise<boolean> => {
        return Promise.resolve(store.delete(key));
      },
      has: (key: string): Promise<boolean> => {
        return Promise.resolve(store.has(key));
      },
      clear: (): Promise<void> => {
        store.clear();
        return Promise.resolve();
      },
    };
  }

  it('passes through when no APQ extensions', async () => {
    const resolver = new ApqResolver(createFakeCacheStore(), subtle, {});
    const result = await resolver.resolve({ query: '{ hello }' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query).toBe('{ hello }');
  });

  it('passes through query when extensions has no persistedQuery', async () => {
    const resolver = new ApqResolver(createFakeCacheStore(), subtle, {});
    const result = await resolver.resolve({
      query: '{ hello }',
      extensions: { other: 'data' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query).toBe('{ hello }');
  });

  it('persists and returns on verified query+hash', async () => {
    const cacheStore = createFakeCacheStore();
    const resolver = new ApqResolver(cacheStore, subtle, {});
    const query = '{ hello }';
    const hash = await persistedQueryHash(query, subtle);
    const result = await resolver.resolve({
      query,
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query).toBe(query);

    // Verify cache entry was created
    const cached = await cacheStore.get<string>(`apq:${hash}`);
    expect(cached).toBe(query);
  });

  it('returns PERSISTED_QUERY_HASH_MISMATCH on bad hash', async () => {
    const resolver = new ApqResolver(createFakeCacheStore(), subtle, {});
    const result = await resolver.resolve({
      query: '{ hello }',
      extensions: { persistedQuery: { version: 1, sha256Hash: 'badhash' } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('PERSISTED_QUERY_HASH_MISMATCH');
      expect(result.status).toBe(400);
    }
  });

  it('returns cached document on hash-only hit', async () => {
    const cacheStore = createFakeCacheStore();
    const resolver = new ApqResolver(cacheStore, subtle, {});
    const query = '{ hello }';
    const hash = await persistedQueryHash(query, subtle);

    // Pre-populate cache
    await cacheStore.set(`apq:${hash}`, query);

    const result = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query).toBe(query);
  });

  it('returns PERSISTED_QUERY_NOT_FOUND on hash-only miss', async () => {
    const resolver = new ApqResolver(createFakeCacheStore(), subtle, {});
    const result = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: 'unknown-hash' } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('PERSISTED_QUERY_NOT_FOUND');
      expect(result.status).toBe(400);
    }
  });

  it('refuses when query is undefined and no APQ info', async () => {
    const resolver = new ApqResolver(createFakeCacheStore(), subtle, {});
    const result = await resolver.resolve({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
    }
  });

  it('uses in-memory LRU when no cache store', async () => {
    const resolver = new ApqResolver(null, subtle, { maxEntries: 2 });
    const query = '{ hello }';
    const hash = await persistedQueryHash(query, subtle);

    // Persist
    let result = await resolver.resolve({
      query,
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    expect(result.ok).toBe(true);

    // Hit
    result = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query).toBe(query);
  });

  it('evicts oldest entry when maxEntries exceeded', async () => {
    const resolver = new ApqResolver(null, subtle, { maxEntries: 2 });

    // Insert two entries
    const q1 = '{ a }';
    const h1 = await persistedQueryHash(q1, subtle);
    await resolver.resolve({
      query: q1,
      extensions: { persistedQuery: { version: 1, sha256Hash: h1 } },
    });

    const q2 = '{ b }';
    const h2 = await persistedQueryHash(q2, subtle);
    await resolver.resolve({
      query: q2,
      extensions: { persistedQuery: { version: 1, sha256Hash: h2 } },
    });

    // Third entry should evict q1
    const q3 = '{ c }';
    const h3 = await persistedQueryHash(q3, subtle);
    await resolver.resolve({
      query: q3,
      extensions: { persistedQuery: { version: 1, sha256Hash: h3 } },
    });

    // q1 should be evicted
    let result = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: h1 } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PERSISTED_QUERY_NOT_FOUND');

    // q2 and q3 should still be present
    result = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: h2 } },
    });
    expect(result.ok).toBe(true);

    result = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: h3 } },
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['0', 0],
    ['a negative number', -1],
    ['a string', '300' as unknown as number],
  ])('refuses a ttlSeconds of %s when constructed', (_label, ttlSeconds) => {
    expect(() => new ApqResolver(createFakeCacheStore(), subtle, { ttlSeconds })).toThrow(
      new RangeError(
        `GraphQL APQ: ttlSeconds must be a finite number of seconds above 0, received ` +
          `${typeof ttlSeconds === 'number' ? String(ttlSeconds) : 'a string'}. ` +
          `Omit it for the 300-second default.`,
      ),
    );
    // The check does not depend on a cache store being present.
    expect(() => new ApqResolver(null, subtle, { ttlSeconds })).toThrow(RangeError);
  });

  it.each([0.5, 1, 300, 86_400])('accepts a ttlSeconds of %s', (ttlSeconds) => {
    expect(() => new ApqResolver(createFakeCacheStore(), subtle, { ttlSeconds })).not.toThrow();
  });

  it('passes the 300-second default to the cache store when ttlSeconds is omitted', async () => {
    let receivedTtl: number | undefined;
    const cacheStore = createFakeCacheStore();
    const set = cacheStore.set.bind(cacheStore);
    cacheStore.set = <T>(key: string, value: T, ttlSeconds?: number) => {
      receivedTtl = ttlSeconds;
      return set(key, value, ttlSeconds);
    };
    const resolver = new ApqResolver(cacheStore, subtle, {});
    const query = '{ hello }';
    const hash = await persistedQueryHash(query, subtle);
    await resolver.resolve({
      query,
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    expect(receivedTtl).toBe(300);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['0', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['a string', '10' as unknown as number],
  ])('refuses a maxEntries of %s when constructed', (_label, maxEntries) => {
    expect(() => new ApqResolver(null, subtle, { maxEntries })).toThrow(
      new RangeError(
        `GraphQL APQ: maxEntries must be a whole number of at least 1, received ` +
          `${typeof maxEntries === 'number' ? String(maxEntries) : 'a string'}. ` +
          `Omit it for the 1000-entry default.`,
      ),
    );
    // Refused with a cache store too, so a value is not valid on one deployment only.
    expect(() => new ApqResolver(createFakeCacheStore(), subtle, { maxEntries })).toThrow(
      RangeError,
    );
  });

  it.each([
    ['10' as unknown, 'a string'],
    [null, 'null'],
    [{}, 'an object'],
    [[], 'an object'],
    [Object.create(null) as unknown, 'an object'],
    [true, 'a boolean'],
    [10n, 'a bigint'],
    [Symbol('x'), 'a symbol'],
    [() => 10, 'a function'],
  ])('names a refused option that is not a number by its type: %s', (value, named) => {
    expect(() => new ApqResolver(null, subtle, { maxEntries: value as number })).toThrow(
      new RangeError(
        `GraphQL APQ: maxEntries must be a whole number of at least 1, received ${named}. ` +
          'Omit it for the 1000-entry default.',
      ),
    );
    expect(() => new ApqResolver(null, subtle, { ttlSeconds: value as number })).toThrow(
      new RangeError(
        `GraphQL APQ: ttlSeconds must be a finite number of seconds above 0, received ${named}. ` +
          'Omit it for the 300-second default.',
      ),
    );
  });

  it('accepts a whole-number maxEntries above the safe-integer range', () => {
    expect(() => new ApqResolver(null, subtle, { maxEntries: 2 ** 53 })).not.toThrow();
  });

  it('accepts a maxEntries of 1 and bounds the fallback to it', async () => {
    const resolver = new ApqResolver(null, subtle, { maxEntries: 1 });
    const register = async (query: string): Promise<string> => {
      const hash = await persistedQueryHash(query, subtle);
      await resolver.resolve({
        query,
        extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
      });
      return hash;
    };
    const first = await register('{ a }');
    const second = await register('{ b }');
    const lookup = (hash: string) =>
      resolver.resolve({ extensions: { persistedQuery: { version: 1, sha256Hash: hash } } });
    expect(await lookup(second)).toMatchObject({ ok: true });
    expect(await lookup(first)).toMatchObject({ ok: false });
  });

  it('passes ttlSeconds to cache store set', async () => {
    let receivedTtl: number | undefined;
    const cacheStore: ICacheStore = {
      get: () => Promise.resolve(null),
      set: <T>(_key: string, _value: T, ttlSeconds?: number) => {
        receivedTtl = ttlSeconds;
        return Promise.resolve();
      },
      delete: () => Promise.resolve(true),
      has: () => Promise.resolve(false),
      clear: () => Promise.resolve(),
    };
    const resolver = new ApqResolver(cacheStore, subtle, { ttlSeconds: 600 });
    const query = '{ hello }';
    const hash = await persistedQueryHash(query, subtle);
    await resolver.resolve({
      query,
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    expect(receivedTtl).toBe(600);
  });

  it('writes a document at once where the store has a way to', async () => {
    const written: unknown[] = [];
    const cacheStore: ICacheStore = {
      get: () => Promise.resolve(null),
      set: () => Promise.reject(new Error('not used')),
      setNow: (key, value, ttlSeconds) => {
        written.push([key, value, ttlSeconds]);
        return Promise.resolve();
      },
      delete: () => Promise.resolve(true),
      has: () => Promise.resolve(false),
      clear: () => Promise.resolve(),
    };
    const resolver = new ApqResolver(cacheStore, subtle, { ttlSeconds: 600 });
    const query = '{ hello }';
    const sha256Hash = await persistedQueryHash(query, subtle);
    await resolver.resolve({ query, extensions: { persistedQuery: { version: 1, sha256Hash } } });
    expect(written).toEqual([[`apq:${sha256Hash}`, query, 600]]);
  });

  it('treats an empty-string query with a hash as hash-only (lookup, not verify)', async () => {
    // The branch `params.query !== undefined && params.query.length > 0` is
    // false for `''`, so the resolver falls through to the hash-only lookup.
    const cacheStore = createFakeCacheStore();
    const resolver = new ApqResolver(cacheStore, subtle, {});
    const query = '{ hello }';
    const hash = await persistedQueryHash(query, subtle);
    await cacheStore.set(`apq:${hash}`, query);

    const result = await resolver.resolve({
      query: '',
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query).toBe(query);
  });

  it('returns BAD_REQUEST when query is undefined and no APQ info (N3)', async () => {
    // N3: missing query without persisted-query extensions is a bad request,
    // not a persisted-query-not-found.
    const resolver = new ApqResolver(createFakeCacheStore(), subtle, {});
    const result = await resolver.resolve({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('BAD_REQUEST');
      expect(result.status).toBe(400);
    }
  });

  it('InMemoryLru.has() returns true for existing keys and false for missing keys', async () => {
    const resolver = new ApqResolver(null, subtle, { maxEntries: 2 });
    const q1 = '{ a }';
    const h1 = await persistedQueryHash(q1, subtle);

    // Pre-populate via resolve
    await resolver.resolve({
      query: q1,
      extensions: { persistedQuery: { version: 1, sha256Hash: h1 } },
    });

    // Access the internal LRU store via the resolver's resolve path to confirm has() works.
    // We verify by checking that the key is present via a hash-only lookup.
    const r = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: h1 } },
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.query).toBe(q1);

    // A non-existent hash should miss
    const r2 = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: 'nonexistent' } },
    });
    expect(r2.ok).toBe(false);
  });

  it('InMemoryLru re-orders on get so the most-recently-used survives eviction', async () => {
    const resolver = new ApqResolver(null, subtle, { maxEntries: 2 });
    const q1 = '{ a }';
    const h1 = await persistedQueryHash(q1, subtle);
    const q2 = '{ b }';
    const h2 = await persistedQueryHash(q2, subtle);

    await resolver.resolve({
      query: q1,
      extensions: { persistedQuery: { version: 1, sha256Hash: h1 } },
    });
    await resolver.resolve({
      query: q2,
      extensions: { persistedQuery: { version: 1, sha256Hash: h2 } },
    });

    // Touch q1 so q2 becomes the LRU candidate.
    let r = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: h1 } },
    });
    expect(r.ok).toBe(true);

    // Inserting a third entry evicts q2 (the least-recently-used), not q1.
    const q3 = '{ c }';
    const h3 = await persistedQueryHash(q3, subtle);
    await resolver.resolve({
      query: q3,
      extensions: { persistedQuery: { version: 1, sha256Hash: h3 } },
    });

    r = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: h1 } },
    });
    expect(r.ok).toBe(true); // q1 survived
    r = await resolver.resolve({
      extensions: { persistedQuery: { version: 1, sha256Hash: h2 } },
    });
    expect(r.ok).toBe(false); // q2 evicted
    if (!r.ok) expect(r.code).toBe('PERSISTED_QUERY_NOT_FOUND');
  });
});

describe('ApqResolver — a persisted-query write that fails', () => {
  // A document unlike any log text, so a line carrying it is recognisable.
  const query = '{ helloDistinctiveDocument }';

  /** A cache store whose `set` fails the way it is told to; `get` serves what was stored. */
  class FailingStore implements ICacheStore {
    failing: 'reject' | 'throw' | null = 'reject';
    sets = 0;
    gets = 0;
    readonly values = new Map<string, string>();

    get<T>(key: string): Promise<T | null> {
      this.gets++;
      const value = this.values.get(key);
      return Promise.resolve(value === undefined ? null : (value as T));
    }

    set<T>(key: string, value: T): Promise<void> {
      this.sets++;
      // A store's own error text may name the key, which carries the hash.
      if (this.failing === 'throw') throw new Error(`cannot write ${key}`);
      if (this.failing === 'reject') return Promise.reject(new Error(`cannot write ${key}`));
      this.values.set(key, String(value));
      return Promise.resolve();
    }

    delete(key: string): Promise<boolean> {
      return Promise.resolve(this.values.delete(key));
    }

    has(key: string): Promise<boolean> {
      return Promise.resolve(this.values.has(key));
    }

    clear(): Promise<void> {
      this.values.clear();
      return Promise.resolve();
    }
  }

  /** A resolver logger that records every argument of each `warn` call. */
  function recorder(): { logger: Pick<ILogger, 'warn'>; lines: unknown[][] } {
    const lines: unknown[][] = [];
    return {
      lines,
      logger: {
        warn: (...args: unknown[]) => {
          lines.push(args);
        },
      },
    };
  }

  /** Registers `query` under its own hash, as a client's first request does. */
  async function register(resolver: ApqResolver): Promise<{ hash: string; outcome: unknown }> {
    const hash = await persistedQueryHash(query, subtle);
    const outcome = await resolver.resolve({
      query,
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });
    return { hash, outcome };
  }

  it.each(['reject', 'throw'] as const)(
    'answers with the query when the store would %s the write, and warns once',
    async (failing) => {
      const store = new FailingStore();
      store.failing = failing;
      const { logger, lines } = recorder();
      const resolver = new ApqResolver(store, subtle, { logger });

      const { hash, outcome } = await register(resolver);

      expect(outcome).toEqual({ ok: true, query });
      expect(store.sets).toBe(1);
      expect(store.values.size).toBe(0);
      // One line, one fixed argument: no query text, no hash, nothing else.
      expect(lines).toEqual([[APQ_WRITE_FAILED_LOG]]);
      expect(String(lines[0])).not.toContain(query);
      expect(String(lines[0])).not.toContain(hash);
    },
  );

  it('writes one line for a run of failures and again after a success in between', async () => {
    const store = new FailingStore();
    const { logger, lines } = recorder();
    const resolver = new ApqResolver(store, subtle, { logger });

    for (let i = 0; i < 3; i++) {
      expect((await register(resolver)).outcome).toEqual({ ok: true, query });
    }
    expect(store.sets).toBe(3);
    expect(lines).toHaveLength(1);

    // A write the store takes stores the document and re-arms the report.
    store.failing = null;
    expect((await register(resolver)).outcome).toEqual({ ok: true, query });
    expect(store.values.size).toBe(1);
    expect(lines).toHaveLength(1);

    store.failing = 'reject';
    expect((await register(resolver)).outcome).toEqual({ ok: true, query });
    expect(lines).toHaveLength(2);
  });

  it('answers with the query when no logger is given', async () => {
    const store = new FailingStore();
    const resolver = new ApqResolver(store, subtle, {});
    expect((await register(resolver)).outcome).toEqual({ ok: true, query });
    expect(store.sets).toBe(1);
  });

  it('answers with the query when the logger throws', async () => {
    const store = new FailingStore();
    const logger: Pick<ILogger, 'warn'> = {
      warn: () => {
        throw new Error('logger is down');
      },
    };
    const resolver = new ApqResolver(store, subtle, { logger });
    expect((await register(resolver)).outcome).toEqual({ ok: true, query });
    expect(store.sets).toBe(1);
  });

  it('still fails a hash-only request when the store cannot be read', async () => {
    // The request carries no query here, so there is nothing to fall back to.
    const store = new FailingStore();
    store.get = <T>(_key: string): Promise<T | null> => Promise.reject(new Error('cannot read'));
    const { logger, lines } = recorder();
    const resolver = new ApqResolver(store, subtle, { logger });
    await expect(
      resolver.resolve({ extensions: { persistedQuery: { version: 1, sha256Hash: 'h' } } }),
    ).rejects.toThrow('cannot read');
    expect(lines).toEqual([]);
  });

  it('writes nothing when the store takes the write', async () => {
    const store = new FailingStore();
    store.failing = null;
    const { logger, lines } = recorder();
    const resolver = new ApqResolver(store, subtle, { logger });
    const { hash, outcome } = await register(resolver);
    expect(outcome).toEqual({ ok: true, query });
    // Read back: the hash-only request is served what the store took.
    expect(
      await resolver.resolve({ extensions: { persistedQuery: { version: 1, sha256Hash: hash } } }),
    ).toEqual({ ok: true, query });
    expect(lines).toEqual([]);
  });
});
