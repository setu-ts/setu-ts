/**
 * `CacheService.getOrSet` when callers, writes and failures overlap, and `set` inside a database
 * transaction.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IAsyncContext } from '@setu-ts/common';
import { cachedResponseKey } from '../../src/index.ts';
import { describe, expect, it } from 'vitest';

import { CacheClosedError, RecursiveCacheLoadError } from '../../src/errors.ts';
import type { CacheSwrRuntime } from '../../src/services/cache-service.ts';
import { CacheService } from '../../src/services/cache-service.ts';
import type { LoadFrame } from '../../src/services/load-registry.ts';
import { openTicketCount } from '../../src/services/load-registry.ts';
import { CustomStore } from '../../src/stores/custom-store.ts';
import { MemoryStore } from '../../src/stores/memory-store.ts';

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(e: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** One fake transaction: `inside` runs work in it, `end` settles it. */
class Transaction {
  readonly #callbacks: ((committed: boolean) => void)[] = [];
  done = false;
  add(callback: (committed: boolean) => void): void {
    this.#callbacks.push(callback);
  }
  async end(committed: boolean): Promise<void> {
    this.done = true;
    for (const callback of this.#callbacks) callback(committed);
    await settle();
  }
}

function harness(options: { identity?: boolean; defaultTtl?: number } = {}) {
  let now = 1_000_000;
  let ids = 0;
  const warnings: { message: string; meta: Record<string, unknown> }[] = [];
  const backend = new MemoryStore('', { clock: () => now });
  const ambient = new AsyncLocalStorage<Transaction>();
  const loads = new AsyncLocalStorage<LoadFrame>();
  const open = (): Transaction | undefined => {
    const transaction = ambient.getStore();
    return transaction?.done === false ? transaction : undefined;
  };
  const runtime: CacheSwrRuntime = {
    now: () => now,
    uuid: () => `id-${++ids}`,
    warn: (message, meta) => void warnings.push({ message, meta }),
    isOpen: () => open() !== undefined,
    onSettled: (callback) => {
      open()?.add(callback);
      return open() !== undefined;
    },
    ...(options.identity === false
      ? {}
      : { openTransactions: () => [open()].filter((t) => t !== undefined) }),
    loadContext: {
      run: (value, work) => loads.run(value, work),
      get: () => loads.getStore(),
    } as IAsyncContext<LoadFrame>,
  };
  return {
    backend,
    warnings,
    cache: new CacheService(backend, 'c:', options.defaultTtl, runtime),
    advance: (ms: number) => void (now += ms),
    inside: <T>(transaction: Transaction, work: () => Promise<T>) => ambient.run(transaction, work),
  };
}

describe('getOrSet with several callers', () => {
  it('gives a waiting caller a copy, as a later hit would', async () => {
    const { cache } = harness();
    const gate = deferred<{ when: Date; tags: string[] }>();
    const load = (): Promise<{ when: Date; tags: string[] }> => gate.promise;
    const both = Promise.all([cache.getOrSet('k', load), cache.getOrSet('k', load)]);
    await settle();
    gate.resolve({ when: new Date(0), tags: ['a'] });
    const [first, second] = await both;
    first.tags.push('changed');
    expect(second).toEqual({ when: '1970-01-01T00:00:00.000Z', tags: ['a'] });
    expect(await cache.get('k')).toEqual(second);
  });

  it('makes the copy before the first caller goes on, so its changes stay its own', async () => {
    const { cache } = harness();
    const gate = deferred<{ tags: string[] }>();
    const first = cache
      .getOrSet('k', () => gate.promise)
      .then((value) => void value.tags.push('changed'));
    const others = [1, 2].map(() => cache.getOrSet('k', () => gate.promise));
    await settle();
    gate.resolve({ tags: ['a'] });
    await first;
    const [second, third] = await Promise.all(others);
    second?.tags.push('of the second');
    expect(third).toEqual({ tags: ['a'] });
  });

  it('hands a value without a JSON form to every caller as it is', async () => {
    const { cache } = harness();
    const gate = deferred<bigint>();
    const both = Promise.all([1, 2].map(() => cache.getOrSet('k', () => gate.promise)));
    await settle();
    gate.resolve(1n);
    expect(await both).toEqual([1n, 1n]);
  });

  it('shares a failure with everybody waiting, and runs one loader for the next call', async () => {
    const { cache } = harness();
    const gate = deferred<string>();
    let calls = 0;
    const load = (): Promise<string> => {
      calls++;
      return gate.promise;
    };
    const callers = [1, 2, 3].map(() => cache.getOrSet('k', load));
    await settle();
    const error = new Error('database down');
    gate.reject(error);
    for (const caller of callers) await expect(caller).rejects.toBe(error);
    expect(calls).toBe(1);
    await expect(cache.getOrSet('k', () => Promise.resolve('ok'))).resolves.toBe('ok');
  });

  it('a cancelled first caller does not fail the others: one of them loads', async () => {
    const { cache } = harness();
    const gate = deferred<string>();
    const cancelled = cache.getOrSet('k', () => gate.promise);
    let calls = 0;
    const load = (): Promise<string> => {
      calls++;
      return Promise.resolve('loaded');
    };
    const others = [cache.getOrSet('k', load), cache.getOrSet('k', load)];
    await settle();
    gate.reject(new DOMException('gone', 'AbortError'));
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(Promise.all(others)).resolves.toEqual(['loaded', 'loaded']);
    expect(calls).toBe(1);
  });

  it('a loader that always aborts does not make its callers queue up', async () => {
    const { cache } = harness();
    let [calls, running, rounds] = [0, 0, 0];
    const load = async (): Promise<never> => {
      calls++;
      if (running++ === 0) rounds++;
      await settle();
      running--;
      throw new DOMException('too slow', 'AbortError');
    };
    const callers = Array.from({ length: 15 }, () => cache.getOrSet('k', load));
    const results = await Promise.allSettled(callers);
    expect(results.map(({ status }) => status)).toEqual(Array(15).fill('rejected'));
    // Two shared loads, then every other caller for itself, all at once.
    expect([calls, rounds]).toEqual([15, 3]);
  });

  it('a thrown object is a failure, not a cancellation: one load for all callers', async () => {
    const { cache } = harness();
    let calls = 0;
    const load = async (): Promise<never> => {
      calls++;
      await settle();
      throw { status: 503 };
    };
    const callers = Array.from({ length: 5 }, () => cache.getOrSet('k', load));
    const results = await Promise.allSettled(callers);
    expect(results).toEqual(Array(5).fill({ status: 'rejected', reason: { status: 503 } }));
    expect(calls).toBe(1);
  });

  it.each([
    ['an AbortError', new DOMException('gone', 'AbortError')],
    ['an error caused by one', new Error('query', { cause: new DOMException('', 'AbortError') })],
    ['the text a closed request gives as its reason on Node', 'Error: aborted'],
    ['an error caused by that text', new Error('query', { cause: 'Error: aborted' })],
  ])('two cancelled callers in a row fail nobody else: %s', async (_label, reason) => {
    const { cache } = harness();
    const gates = [deferred<string>(), deferred<string>()];
    const cancelled = gates.map((gate) => cache.getOrSet('k', () => gate.promise));
    const others = [1, 2].map((n) => cache.getOrSet('k', () => Promise.resolve(`own ${n}`)));
    const all = Promise.allSettled([...cancelled, ...others]);
    for (const gate of gates) {
      await settle();
      gate.reject(reason);
    }
    expect(await all).toEqual([
      { status: 'rejected', reason },
      { status: 'rejected', reason },
      { status: 'fulfilled', value: 'own 1' },
      { status: 'fulfilled', value: expect.stringMatching(/^own [12]$/) },
    ]);
    // What they loaded is stored.
    await expect(cache.getOrSet('k', () => Promise.resolve('again'))).resolves.toMatch(/^own/);
  });

  it('a loader that asks for its own key gets a named error', async () => {
    const { cache } = harness();
    const load = (): Promise<string> => cache.getOrSet('k', () => Promise.resolve('inner'));
    await expect(cache.getOrSet('k', load)).rejects.toBeInstanceOf(RecursiveCacheLoadError);
    const viaOther = (): Promise<string> => cache.getOrSet('other', load);
    await expect(cache.getOrSet('k', viaOther)).rejects.toBeInstanceOf(RecursiveCacheLoadError);
    // A hit needs no load.
    await cache.set('k', 'stored');
    await expect(cache.getOrSet('other', load)).resolves.toBe('stored');
  });

  it('hands on undefined and stores nothing', async () => {
    const { cache, backend } = harness();
    let calls = 0;
    const load = (): Promise<undefined> => {
      calls++;
      return Promise.resolve(undefined);
    };
    await expect(cache.getOrSet('k', load)).resolves.toBeUndefined();
    await expect(cache.getOrSet('k', load, { ttlSeconds: 5, staleSeconds: 5 })).resolves.toBe(
      undefined,
    );
    expect(calls).toBe(2);
    expect(await backend.has('c:k')).toBe(false);
  });

  it.each(['set', 'delete', 'clear'] as const)(
    'a %s during a load wins over the loaded value',
    async (change) => {
      const { cache, backend } = harness();
      const gate = deferred<string>();
      const loading = cache.getOrSet('k', () => gate.promise);
      await settle();
      if (change === 'set') await cache.set('k', 'new');
      else if (change === 'delete') await cache.delete('k');
      else await cache.clear();
      gate.resolve('old');
      await expect(loading).resolves.toBe('old');
      expect(await cache.get('k')).toBe(change === 'set' ? 'new' : null);
      expect(openTicketCount(backend)).toBe(0);
    },
  );
});

describe('writes that fail', () => {
  it('give the loaded value to the caller and log one line per outage, without key or value', async () => {
    const { cache, backend, warnings } = harness();
    await backend.disconnect();
    for (let i = 0; i < 3; i++) {
      await expect(cache.getOrSet('secret-key', () => Promise.resolve('secret'))).resolves.toBe(
        'secret',
      );
    }
    expect(warnings).toEqual([
      {
        message: 'Cache write failed; the caller was answered without it',
        meta: { operation: 'set', error: 'CacheClosedError' },
      },
    ]);
    await backend.connect();
    await cache.getOrSet('k', () => Promise.resolve(1));
    await backend.disconnect();
    await cache.getOrSet('k', () => Promise.resolve(1));
    expect(warnings).toHaveLength(2);
    // An explicit write still tells its caller.
    await expect(cache.set('k', 1)).rejects.toBeInstanceOf(CacheClosedError);
  });
});

describe('entries in their stale window', () => {
  const options = { ttlSeconds: 60, staleSeconds: 60 };

  it('count as absent for get, has and a plain getOrSet', async () => {
    const { cache, advance } = harness();
    await cache.getOrSet('k', () => Promise.resolve('v1'), options);
    expect([await cache.get('k'), await cache.has('k')]).toEqual(['v1', true]);
    advance(61_000);
    expect([await cache.get('k'), await cache.has('k')]).toEqual([null, false]);
    await expect(cache.getOrSet('k', () => Promise.resolve('v2'), 60)).resolves.toBe('v2');
    expect(await cache.get('k')).toBe('v2');
  });

  it('a stored null is still present for has', async () => {
    const { cache } = harness();
    await cache.set('k', null);
    expect(await cache.has('k')).toBe(true);
  });

  it('are refreshed at most every ten seconds while the refresh fails', async () => {
    const { cache, advance, warnings } = harness();
    await cache.getOrSet('k', () => Promise.resolve('v1'), options);
    advance(61_000);
    let calls = 0;
    const fail = (): Promise<string> => {
      calls++;
      return Promise.reject(new Error('down'));
    };
    for (let i = 0; i < 5; i++) {
      await expect(cache.getOrSet('k', fail, options)).resolves.toBe('v1');
      await settle();
    }
    expect(calls).toBe(1);
    advance(10_000);
    await cache.getOrSet('k', fail, options);
    await settle();
    expect(calls).toBe(2);
    expect(warnings).toHaveLength(2);
  });
});

describe('lifetimes', () => {
  it.each([NaN, Infinity, 1e300, null as unknown as number])('refuses a TTL of %s', async (ttl) => {
    const { cache } = harness();
    await expect(cache.set('k', 1, ttl)).rejects.toBeInstanceOf(RangeError);
    await expect(cache.getOrSet('k', () => Promise.resolve(1), ttl)).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(await cache.has('k')).toBe(false);
  });

  it('a TTL of zero removes the entry, also with a stale window', async () => {
    const { cache } = harness();
    await cache.set('k', 1);
    await cache.set('k', 2, 0);
    expect(await cache.has('k')).toBe(false);
    await cache.getOrSet('k', () => Promise.resolve(3), { ttlSeconds: 0, staleSeconds: 60 });
    expect(await cache.has('k')).toBe(false);
  });

  it('tells its default', () => {
    expect(harness({ defaultTtl: 30 }).cache.defaultTtlSeconds).toBe(30);
    expect(harness().cache.defaultTtlSeconds).toBeUndefined();
  });

  it('takes the default of an application-built store where it has none itself', async () => {
    const inner = new MemoryStore('', { clock: () => 0 });
    const ttls: (number | undefined)[] = [];
    const store = new CustomStore({
      defaultTtlSeconds: 90,
      get: (key) => inner.get(key),
      set: (key, value, ttl) => {
        ttls.push(ttl);
        return inner.set(key, value, ttl);
      },
      delete: (key) => inner.delete(key),
      has: (key) => inner.has(key),
      clear: () => inner.clear(),
    });
    const runtime = { now: () => 0, uuid: () => 'id' };
    expect(new CacheService(store, 'c:', 30, runtime).defaultTtlSeconds).toBe(30);
    const cache = new CacheService(store, 'c:', undefined, runtime);
    expect(cache.defaultTtlSeconds).toBe(90);
    await cache.getOrSet('k', () => Promise.resolve(1), { staleSeconds: 10 });
    expect(ttls).toEqual([100]);
  });
});

describe('keys of stored responses', () => {
  it('cannot be written by the application, and can be read and deleted', async () => {
    const { cache } = harness();
    const key = cachedResponseKey('https://shop.test/');
    await expect(cache.set(key, 'x')).rejects.toBeInstanceOf(TypeError);
    await expect(cache.getOrSet(key, () => Promise.resolve('x'))).rejects.toBeInstanceOf(TypeError);
    expect(await cache.get(key)).toBeNull();
    expect(await cache.delete(key)).toBe(false);
  });
});

describe('set inside a transaction', () => {
  it('removes the old value now, writes after the commit, and is seen inside only', async () => {
    const { cache, inside } = harness();
    await cache.set('k', 'old');
    const transaction = new Transaction();
    const value = { n: 1 };
    await inside(transaction, async () => {
      await cache.set('k', value, 60);
      value.n = 2;
      expect(await cache.get('k')).toEqual({ n: 1 });
      expect(await cache.has('k')).toBe(true);
      expect(await cache.getOrSet('k', () => Promise.reject(new Error('not needed')))).toEqual({
        n: 1,
      });
    });
    expect(await cache.get('k')).toBeNull();
    await transaction.end(true);
    expect(await cache.get('k')).toEqual({ n: 1 });
  });

  it('writes nothing after a rollback', async () => {
    const { cache, inside } = harness();
    await cache.set('k', 'old');
    const transaction = new Transaction();
    await inside(transaction, () => cache.set('k', 'new'));
    await transaction.end(false);
    expect(await cache.get('k')).toBeNull();
  });

  it.each<[string, (cache: CacheService) => Promise<unknown>, unknown]>([
    ['a second set', (cache) => cache.set('k', 'second'), 'second'],
    ['a delete', (cache) => cache.delete('k'), null],
    ['a clear', (cache) => cache.clear(), null],
    ['a set with no lifetime left', (cache) => cache.set('k', 'x', 0), null],
  ])('%s in the same transaction replaces the first', async (_, change, expected) => {
    const { cache, inside } = harness();
    const transaction = new Transaction();
    await inside(transaction, async () => {
      await cache.set('k', 'first');
      await change(cache);
      expect(await cache.get('k')).toBe(expected);
    });
    await transaction.end(true);
    expect(await cache.get('k')).toBe(expected);
  });

  it('a set that follows a delete is kept', async () => {
    const { cache, inside, backend } = harness();
    const transaction = new Transaction();
    await inside(transaction, async () => {
      await cache.delete('k');
      await cache.clear();
      await cache.set('k', 'new');
    });
    await transaction.end(true);
    expect(await cache.get('k')).toBe('new');
    expect(openTicketCount(backend)).toBe(0);
  });

  // `clear` keeps a rule that already held; `set` is the case that once lost the second commit.
  it.each(['set', 'clear'] as const)(
    'the last of two commits stays, also when it comes while the first is written (first: %s)',
    async (first) => {
      const { cache, inside, backend } = harness();
      const gates: (() => void)[] = [];
      const write = backend.set.bind(backend);
      const empty = backend.clear.bind(backend);
      const held = (): Promise<void> => new Promise((resolve) => gates.push(resolve));
      const [one, two] = [new Transaction(), new Transaction()];
      await inside(one, () => (first === 'set' ? cache.set('k', 1) : cache.clear()));
      await inside(two, () => cache.set('k', 2));
      backend.set = async (...args) => {
        await held();
        await write(...args);
      };
      backend.clear = async () => {
        await held();
        await empty();
      };
      await one.end(true);
      expect(gates).toHaveLength(1);
      await two.end(true);
      for (let i = 0; i < 2; i++) {
        gates[i]?.();
        await settle();
      }
      expect(await cache.get('k')).toBe(2);
      expect(openTicketCount(backend)).toBe(0);
    },
  );

  it('loses to a change made after the commit', async () => {
    const { cache, inside } = harness();
    const transaction = new Transaction();
    await inside(transaction, () => cache.set('k', 'in transaction'));
    const ended = transaction.end(true);
    await cache.set('k', 'after');
    await ended;
    expect(await cache.get('k')).toBe('after');
  });

  it('without the identity of transactions, a read inside finds nothing and the commit writes', async () => {
    const { cache, inside } = harness({ identity: false });
    await cache.set('k', 'old');
    const transaction = new Transaction();
    await inside(transaction, async () => {
      await cache.set('k', 'new');
      expect(await cache.get('k')).toBeNull();
    });
    await transaction.end(true);
    expect(await cache.get('k')).toBe('new');
  });

  it('refuses a value or a TTL that cannot be stored at the call, not after the commit', async () => {
    const { cache, inside, warnings } = harness();
    const transaction = new Transaction();
    await inside(transaction, async () => {
      await expect(cache.set('k', () => 1)).rejects.toBeInstanceOf(TypeError);
      await expect(cache.set('k', 1, NaN)).rejects.toBeInstanceOf(RangeError);
    });
    await transaction.end(true);
    expect(warnings).toEqual([]);
    expect(await cache.has('k')).toBe(false);
  });

  it('a write that fails after the commit is logged', async () => {
    const { cache, inside, backend, warnings } = harness();
    const transaction = new Transaction();
    await inside(transaction, () => cache.set('k', 1));
    await backend.disconnect();
    await transaction.end(true);
    expect(warnings.map((w) => w.meta)).toEqual([{ operation: 'set', error: 'CacheClosedError' }]);
  });
});
