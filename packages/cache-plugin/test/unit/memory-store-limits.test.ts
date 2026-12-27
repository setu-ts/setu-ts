/**
 * The memory store's size limits, its sweep of expired entries, and its state after closing.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { CacheClosedError } from '../../src/errors.ts';
import type { MemoryStoreOptions, MemoryStoreTimers } from '../../src/stores/memory-store.ts';
import { MemoryStore, resolveMaxBytes } from '../../src/stores/memory-store.ts';

function harness(options: MemoryStoreOptions = {}): {
  store: MemoryStore;
  /** Moves the clock and runs the interval as often as it falls due. */
  advance(ms: number): void;
  intervals(): number;
  unreferenced(): number;
} {
  let now = 0;
  let nextTick = 0;
  let tick: (() => void) | undefined;
  let unreferenced = 0;
  const timers: MemoryStoreTimers = {
    setInterval: (callback, ms) => {
      expect(tick).toBeUndefined();
      expect(ms).toBe(60_000);
      tick = callback;
      nextTick = now + ms;
      return 1 as never;
    },
    clearInterval: () => {
      tick = undefined;
    },
    unrefTimer: () => void unreferenced++,
  };
  return {
    store: new MemoryStore('', { clock: () => now, timers, ...options }),
    advance: (ms) => {
      for (const end = now + ms; ; nextTick += 60_000) {
        if (tick === undefined || nextTick > end) {
          now = end;
          return;
        }
        now = nextTick;
        tick();
      }
    },
    intervals: () => (tick === undefined ? 0 : 1),
    unreferenced: () => unreferenced,
  };
}

/** Which of the keys are stored, without counting as a use. */
async function present(store: MemoryStore, keys: readonly string[]): Promise<string[]> {
  const found = await Promise.all(keys.map((key) => store.has(key)));
  return keys.filter((_, i) => found[i]);
}

describe('MemoryStore maxBytes', () => {
  // A one-letter key with an eight-letter text counts 2 × (1 + 10) = 22 bytes.
  const text = 'x'.repeat(8);

  it('drops the least recently used entries until a new one fits', async () => {
    const { store } = harness({ maxBytes: 66 });
    for (const key of ['a', 'b', 'c']) await store.set(key, text);
    await store.get('a');
    await store.set('d', text);
    expect(await present(store, ['a', 'b', 'c', 'd'])).toEqual(['a', 'c', 'd']);
  });

  it('drops expired entries before live ones', async () => {
    const { store, advance } = harness({ maxBytes: 66 });
    await store.set('a', text);
    await store.set('b', text, 1);
    await store.set('c', text);
    advance(1_001);
    await store.set('d', text);
    expect(await present(store, ['a', 'b', 'c', 'd'])).toEqual(['a', 'c', 'd']);
  });

  it('does not store an entry larger than the limit, and keeps the others', async () => {
    const { store } = harness({ maxBytes: 66 });
    await store.set('a', text);
    await store.set('b', text);
    await store.set('b', 'x'.repeat(100));
    // The old value of `b` must not answer for the new one.
    expect(await present(store, ['a', 'b'])).toEqual(['a']);
  });

  it('counts an overwritten entry once', async () => {
    const { store } = harness({ maxBytes: 44 });
    await store.set('a', text);
    for (let i = 0; i < 50; i++) await store.set('b', text, 60);
    expect(await present(store, ['a', 'b'])).toEqual(['a', 'b']);
  });

  it('defaults to 64 MiB and refuses what is no whole number of bytes', () => {
    expect(resolveMaxBytes(undefined)).toBe(67_108_864);
    expect(resolveMaxBytes(Infinity)).toBe(Infinity);
    expect(resolveMaxBytes(1)).toBe(1);
    for (const value of [0, -1, 1.5, NaN, null, '64mb', [1]]) {
      expect(() => resolveMaxBytes(value as number)).toThrow(RangeError);
    }
  });
});

describe('MemoryStore sweep', () => {
  it('removes expired entries nobody reads, and stops when nothing is left', async () => {
    const { store, advance, intervals, unreferenced } = harness();
    await store.set('forever', 1);
    expect(intervals()).toBe(0);
    await store.set('short', 1, 30);
    await store.set('long', 1, 300);
    expect([intervals(), unreferenced()]).toEqual([1, 1]);
    await store.delete('forever');
    advance(120_000);
    expect(intervals()).toBe(1);
    advance(240_000);
    // The sweep itself emptied the store: nothing was read since.
    expect(intervals()).toBe(0);
    expect(await present(store, ['short', 'long'])).toEqual([]);
  });

  it('starts again after clear', async () => {
    const { store, intervals } = harness();
    await store.set('a', 1, 30);
    await store.clear();
    expect(intervals()).toBe(0);
    await store.set('a', 1, 30);
    expect(intervals()).toBe(1);
  });
});

describe('MemoryStore after disconnect', () => {
  it('answers as if empty, refuses writes, and works again after connect', async () => {
    const { store, intervals } = harness();
    await store.connect();
    await store.set('a', 1, 30);
    await store.disconnect();
    expect(intervals()).toBe(0);
    expect(await store.get('a')).toBeNull();
    expect(await store.has('a')).toBe(false);
    expect(await store.delete('a')).toBe(false);
    await expect(store.set('a', 1)).rejects.toBeInstanceOf(CacheClosedError);
    await expect(store.clear()).rejects.toBeInstanceOf(CacheClosedError);
    await store.connect();
    await store.set('a', 2);
    expect(await store.get('a')).toBe(2);
  });
});
