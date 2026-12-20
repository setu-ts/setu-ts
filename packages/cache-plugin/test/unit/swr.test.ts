/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
/**
 * Stale-while-revalidate on `CacheService.getOrSet`, on a fake
 * wall clock, a real MemoryStore backend, and fake `waitUntil`/`warn`.
 *
 * Two clocks move together here: the MemoryStore's monotonic TTL clock and
 * the service's wall clock (`swr.now()`). `advance(ms)` moves both, so a
 * test can walk one entry through fresh → stale → expired deterministically.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { CacheService } from '../../src/services/cache-service.ts';
import { MemoryStore } from '../../src/stores/memory-store.ts';

interface SwrHarness {
  service: CacheService;
  backend: MemoryStore;
  /** Every promise the service handed to `waitUntil`, in call order. */
  waitUntilCalls: Array<Promise<unknown>>;
  warnings: Array<{ message: string; meta: Record<string, unknown> }>;
  advance: (ms: number) => void;
}

const FRESH_SECONDS = 60;
const STALE_SECONDS = 300;
const OPTIONS = { ttlSeconds: FRESH_SECONDS, staleSeconds: STALE_SECONDS } as const;

function createHarness(defaultTtl?: number): SwrHarness {
  let monotonic = 0;
  let wall = 1_000_000;
  let writes = 0;
  const backend = new MemoryStore('app:', { clock: (): number => monotonic });
  const waitUntilCalls: Array<Promise<unknown>> = [];
  const warnings: Array<{ message: string; meta: Record<string, unknown> }> = [];
  const service = new CacheService(backend, 'app:', defaultTtl, {
    now: (): number => wall,
    // Every envelope write takes a fresh id: a counter stands in for
    // the runtime's uuid().
    uuid: (): string => `w-${++writes}`,
    waitUntil: (promise: Promise<unknown>): void => {
      waitUntilCalls.push(promise);
    },
    warn: (message: string, meta: Record<string, unknown>): void => {
      warnings.push({ message, meta });
    },
  });
  return {
    service,
    backend,
    waitUntilCalls,
    warnings,
    advance: (ms: number): void => {
      monotonic += ms;
      wall += ms;
    },
  };
}

describe('CacheService stale-while-revalidate', () => {
  it('a fresh hit returns without calling the factory', async () => {
    const h = createHarness();
    let calls = 0;
    const factory = async (): Promise<string> => {
      calls++;
      return 'v1';
    };
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBe('v1');
    h.advance(FRESH_SECONDS * 1000 - 1000); // one second before the fresh window ends
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBe('v1');
    expect(calls).toBe(1);
    expect(h.waitUntilCalls).toHaveLength(0); // no refresh was started
  });

  it('a stale hit returns the old value immediately and the next read after the refresh returns the new one', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshCalls = 0;
    const refreshFactory = async (): Promise<string> => {
      refreshCalls++;
      await pending; // the refresh is slow: the stale hit must not wait for it
      return 'new';
    };
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS),
    ).resolves.toBe('old');
    h.advance((FRESH_SECONDS + 1) * 1000); // past the fresh window, inside the stale window

    const stale = h.service.getOrSet('k', refreshFactory, OPTIONS);
    await expect(stale).resolves.toBe('old'); // the OLD value, immediately
    expect(h.waitUntilCalls).toHaveLength(1); // a refresh was started, not awaited
    release?.();
    await h.waitUntilCalls[0];

    await expect(h.service.getOrSet('k', refreshFactory, OPTIONS)).resolves.toBe('new');
    expect(refreshCalls).toBe(1); // the fresh hit after the refresh did not recompute
  });

  it('a null result is a miss: nothing is stored and the next call runs the factory again', async () => {
    const h = createHarness();
    let calls = 0;
    const factory = async (): Promise<string | null> => {
      calls++;
      return null;
    };
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBeNull();
    expect(await h.backend.has('app:k')).toBe(false);
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBeNull();
    expect(calls).toBe(2);
  });

  it('a refresh that produces null removes the stale entry, so the next call computes afresh', async () => {
    const h = createHarness();
    await h.service.getOrSet('k', async (): Promise<string | null> => 'old', OPTIONS);
    h.advance((FRESH_SECONDS + 1) * 1000);
    await expect(
      h.service.getOrSet('k', async (): Promise<string | null> => null, OPTIONS),
    ).resolves.toBe('old');
    await h.waitUntilCalls[0];
    expect(await h.backend.has('app:k')).toBe(false);
    let calls = 0;
    await expect(
      h.service.getOrSet(
        'k',
        async (): Promise<string | null> => {
          calls++;
          return 'next';
        },
        OPTIONS,
      ),
    ).resolves.toBe('next');
    expect(calls).toBe(1);
  });

  it('refuses a result with no JSON form, as a plain write does, and stores nothing', async () => {
    const h = createHarness();
    const factory = async (): Promise<unknown> => undefined;
    await expect(h.service.getOrSet('k', factory, OPTIONS)).rejects.toThrow(
      'cache value has no JSON form (undefined)',
    );
    expect(await h.backend.has('app:k')).toBe(false);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an invalid Date', new Date(Number.NaN)],
  ])('a result whose JSON form is null (%s) is a miss too', async (_label, produced) => {
    const h = createHarness();
    let calls = 0;
    const factory = async (): Promise<unknown> => {
      calls++;
      return produced;
    };
    await h.service.getOrSet('k', factory, OPTIONS);
    expect(await h.backend.has('app:k')).toBe(false);
    await h.service.getOrSet('k', factory, OPTIONS);
    expect(calls).toBe(2);
  });

  it('a refresh producing a value with no JSON form fails even when the entry was deleted meanwhile', async () => {
    const h = createHarness();
    await h.service.getOrSet('k', async (): Promise<unknown> => 'stale', OPTIONS);
    h.advance((FRESH_SECONDS + 1) * 1000);
    await h.service.getOrSet(
      'k',
      async (): Promise<unknown> => {
        await h.service.delete('k'); // the entry is gone before the refresh re-reads it
        return undefined;
      },
      OPTIONS,
    );
    await h.waitUntilCalls[0];
    expect(h.warnings).toHaveLength(1);
    expect(await h.backend.has('app:k')).toBe(false);
  });

  it('a refresh producing a value with no JSON form fails: stale kept, one warn', async () => {
    const h = createHarness();
    await h.service.getOrSet('k', async (): Promise<unknown> => 'stale', OPTIONS);
    h.advance((FRESH_SECONDS + 1) * 1000);
    await expect(
      h.service.getOrSet('k', async (): Promise<unknown> => undefined, OPTIONS),
    ).resolves.toBe('stale');
    await h.waitUntilCalls[0];
    expect(h.warnings).toHaveLength(1);
    await expect(h.service.get('k')).resolves.toBe('stale');
  });

  it('two concurrent stale hits start ONE refresh', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshCalls = 0;
    const refreshFactory = async (): Promise<string> => {
      refreshCalls++;
      await pending;
      return 'refreshed';
    };
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS),
    ).resolves.toBe('old');
    h.advance((FRESH_SECONDS + 1) * 1000);

    const [a, b] = await Promise.all([
      h.service.getOrSet('k', refreshFactory, OPTIONS),
      h.service.getOrSet('k', refreshFactory, OPTIONS),
    ]);
    expect(a).toBe('old');
    expect(b).toBe('old');
    expect(refreshCalls).toBe(1); // ONE refresh, coalesced — not two
    release?.();
    await Promise.all(h.waitUntilCalls);

    await expect(h.service.getOrSet('k', refreshFactory, OPTIONS)).resolves.toBe('refreshed');
    expect(refreshCalls).toBe(1);
  });

  it('an entry past ttl + stale recomputes synchronously', async () => {
    const h = createHarness();
    let calls = 0;
    const factory = async (): Promise<string> => {
      calls++;
      return `v${calls}`;
    };
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBe('v1');
    h.advance((FRESH_SECONDS + STALE_SECONDS + 1) * 1000); // the store TTL (360 s) has passed
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBe('v2');
    expect(calls).toBe(2);
    expect(h.waitUntilCalls).toHaveLength(0); // a miss computes in the caller, not behind it
  });

  it('a failing refresh keeps the stale value and calls warn once with { key } only', async () => {
    const h = createHarness();
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'stale', OPTIONS),
    ).resolves.toBe('stale');
    h.advance((FRESH_SECONDS + 1) * 1000);
    await expect(
      h.service.getOrSet(
        'k',
        async (): Promise<string> => {
          throw new Error('origin unavailable');
        },
        OPTIONS,
      ),
    ).resolves.toBe('stale'); // the stale hit never rejects
    await h.waitUntilCalls[0]; // the failed refresh settles — no rejection escapes it
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]?.message).toBe('Cache refresh failed; serving the stale value');
    expect(Object.keys(h.warnings[0]?.meta ?? {})).toEqual(['key']);
    expect(h.warnings[0]?.meta['key']).toBe('k'); // the caller's key, never the error or the value
    await expect(h.service.get('k')).resolves.toBe('stale'); // the stale entry was kept
  });

  it('waitUntil receives the refresh promise', async () => {
    const h = createHarness();
    await expect(h.service.getOrSet('k', async (): Promise<string> => 'v1', OPTIONS)).resolves.toBe(
      'v1',
    );
    h.advance((FRESH_SECONDS + 1) * 1000);
    await expect(h.service.getOrSet('k', async (): Promise<string> => 'v2', OPTIONS)).resolves.toBe(
      'v1',
    ); // the stale hit
    expect(h.waitUntilCalls).toHaveLength(1);
    const handed = h.waitUntilCalls[0];
    expect(handed).toBeInstanceOf(Promise);
    await handed;
    // The handed promise IS the refresh: when it settled, the new value was stored.
    await expect(h.service.get('k')).resolves.toBe('v2');
  });

  it('get() returns the unwrapped value', async () => {
    const h = createHarness();
    await expect(
      h.service.getOrSet('k', async (): Promise<{ deep: string }> => ({ deep: 'value' }), OPTIONS),
    ).resolves.toEqual({ deep: 'value' });
    // The stored entry IS an envelope…
    const stored = await h.backend.get<unknown>('app:k');
    expect(stored).toEqual({
      $setuSwr: 1,
      v: { deep: 'value' },
      f: expect.any(Number),
      w: expect.any(String),
    });
    // …and get() unwraps it back to the value.
    await expect(h.service.get('k')).resolves.toEqual({ deep: 'value' });
  });

  it('the number form and { ttlSeconds } without staleSeconds store NO envelope', async () => {
    const h = createHarness();
    await expect(h.service.getOrSet('k1', async (): Promise<string> => 'plain', 60)).resolves.toBe(
      'plain',
    );
    await expect(
      h.service.getOrSet('k2', async (): Promise<string> => 'plain2', { ttlSeconds: 60 }),
    ).resolves.toBe('plain2');
    await expect(h.backend.get<unknown>('app:k1')).resolves.toBe('plain');
    await expect(h.backend.get<unknown>('app:k2')).resolves.toBe('plain2');
    expect(h.waitUntilCalls).toHaveLength(0);
  });

  it('staleSeconds: -1 and NaN throw RangeError naming staleSeconds', async () => {
    const h = createHarness();
    const factory = async (): Promise<string> => 'v';
    await expect(
      h.service.getOrSet('k', factory, { ttlSeconds: 60, staleSeconds: -1 }),
    ).rejects.toThrow(RangeError);
    await expect(
      h.service.getOrSet('k', factory, { ttlSeconds: 60, staleSeconds: -1 }),
    ).rejects.toThrow(/staleSeconds/);
    await expect(
      h.service.getOrSet('k', factory, { ttlSeconds: 60, staleSeconds: NaN }),
    ).rejects.toThrow(RangeError);
    await expect(
      h.service.getOrSet('k', factory, { ttlSeconds: 60, staleSeconds: NaN }),
    ).rejects.toThrow(/staleSeconds/);
  });

  it('staleSeconds without any TTL throws RangeError', async () => {
    const h = createHarness(); // no default TTL configured
    const factory = async (): Promise<string> => 'v';
    await expect(h.service.getOrSet('k', factory, { staleSeconds: STALE_SECONDS })).rejects.toThrow(
      RangeError,
    );
    await expect(h.service.getOrSet('k', factory, { staleSeconds: STALE_SECONDS })).rejects.toThrow(
      /fresh window/,
    );
  });

  it('staleSeconds falls back to the service default TTL', async () => {
    const h = createHarness(30); // default fresh window: 30 s
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'v1', { staleSeconds: STALE_SECONDS }),
    ).resolves.toBe('v1');
    h.advance(31_000); // past the DEFAULT fresh window, inside the stale window
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'v2', { staleSeconds: STALE_SECONDS }),
    ).resolves.toBe('v1'); // stale: the old value, refreshed behind it
    await h.waitUntilCalls[0];
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'v3', { staleSeconds: STALE_SECONDS }),
    ).resolves.toBe('v2');
  });

  it('a service without swr throws when staleSeconds is used', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const bare = new CacheService(backend, 'app:');
    await expect(
      bare.getOrSet('k', async (): Promise<string> => 'v', { ttlSeconds: 60, staleSeconds: 30 }),
    ).rejects.toThrow(Error);
    await expect(
      bare.getOrSet('k', async (): Promise<string> => 'v', { ttlSeconds: 60, staleSeconds: 30 }),
    ).rejects.toThrow(/clock/);
  });

  it('a failing factory on a miss rejects the caller and stores nothing', async () => {
    const h = createHarness();
    await expect(
      h.service.getOrSet(
        'k',
        async (): Promise<string> => {
          throw new Error('origin unavailable');
        },
        OPTIONS,
      ),
    ).rejects.toThrow('origin unavailable');
    await expect(h.backend.get<unknown>('app:k')).resolves.toBeNull();
    expect(h.waitUntilCalls).toHaveLength(0); // a miss computes in the caller, never behind it
    // The rejected load left no poisoned entry: the next caller gets a fresh attempt.
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'recovered', OPTIONS),
    ).resolves.toBe('recovered');
  });

  it('a joiner recomputes with its own factory when the leader it joined fails', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markLeaderStarted: (() => void) | undefined;
    const leaderStarted = new Promise<void>((resolve) => {
      markLeaderStarted = resolve;
    });
    let leaderCalls = 0;
    let joinerCalls = 0;
    // Both calls run for the same key on one service, so the first installs the
    // in-flight work and the second joins it. The leader hangs until released,
    // then fails; the joiner must recover with its OWN factory afterwards.
    const a = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        leaderCalls++;
        markLeaderStarted?.();
        await pending;
        throw new Error('leader failed');
      },
      OPTIONS,
    );
    const b = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        joinerCalls++;
        return 'recovered';
      },
      OPTIONS,
    );
    // The leader's work starting proves it is in flight; the joiner's path to
    // the coalescer is strictly shorter in the microtask queue, so by now it
    // has joined and is waiting — its factory cannot have run yet.
    await leaderStarted;
    expect(leaderCalls).toBe(1);
    expect(joinerCalls).toBe(0);
    release?.();
    await expect(a).rejects.toThrow('leader failed');
    await expect(b).resolves.toBe('recovered'); // the joiner recovered, not rejected
    expect(joinerCalls).toBe(1); // it ran its own factory once the leader failed
    // The recovered value is stored as an envelope, with the full store TTL.
    const stored = await h.backend.get<unknown>('app:k');
    expect(stored).toEqual({
      $setuSwr: 1,
      v: 'recovered',
      f: expect.any(Number),
      w: expect.any(String),
    });
  });
  /**
   * A backend whose FIRST read of `app:k` misses although an envelope is
   * stored: the shape of a leader that wrote the entry between the caller's
   * first read and its coalescer registration.
   */
  function racedHarness(): SwrHarness {
    const h = createHarness();
    const realGet = h.backend.get.bind(h.backend);
    let first = true;
    h.backend.get = async <T>(key: string): Promise<T | null> => {
      if (first) {
        first = false;
        return null;
      }
      return await realGet<T>(key);
    };
    return h;
  }

  it('a miss whose leader already wrote a fresh envelope returns it without running the factory', async () => {
    const h = racedHarness();
    await h.backend.set('app:k', { $setuSwr: 1, v: 'written', f: 1_000_000 + 60_000 }, 360);
    let calls = 0;
    const factory = async (): Promise<string> => {
      calls++;
      return 'computed';
    };
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBe('written');
    expect(calls).toBe(0);
    expect(h.waitUntilCalls).toHaveLength(0);
  });

  it('a miss whose leader already wrote a stale envelope returns it and starts one refresh', async () => {
    const h = racedHarness();
    await h.backend.set('app:k', { $setuSwr: 1, v: 'old', f: 1_000_000 - 1 }, 360);
    let calls = 0;
    const factory = async (): Promise<string> => {
      calls++;
      return 'new';
    };
    await expect(h.service.getOrSet('k', factory, OPTIONS)).resolves.toBe('old');
    expect(h.waitUntilCalls).toHaveLength(1);
    await h.waitUntilCalls[0];
    expect(calls).toBe(1);
    await expect(h.service.get('k')).resolves.toBe('new');
  });

  it('a plain getOrSet of a key ending in the refresh suffix runs its OWN factory, not the in-flight refresh', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS),
    ).resolves.toBe('old');
    h.advance((FRESH_SECONDS + 1) * 1000); // past the fresh window: the next hit refreshes behind it

    // The stale hit starts a refresh for 'k' that hangs until released, so the
    // refresh is in flight when the plain load below registers.
    const stale = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        return 'refreshed';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old');
    expect(h.waitUntilCalls).toHaveLength(1);

    // A concurrent PLAIN load of the user key 'k\u0000swr' — whose prefixed
    // form once collided with 'k's refresh registration — must run its own
    // factory and get its own value, never join 'k's refresh.
    let ownCalls = 0;
    const own = h.service.getOrSet(
      'k\u0000swr',
      async (): Promise<string> => {
        ownCalls++;
        return 'own';
      },
      60,
    );
    release?.();
    await expect(own).resolves.toBe('own');
    expect(ownCalls).toBe(1);
    await Promise.all(h.waitUntilCalls);
  });

  it('a delete during the refresh factory leaves the key absent', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS),
    ).resolves.toBe('old');
    h.advance((FRESH_SECONDS + 1) * 1000);

    const stale = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        return 'refreshed';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old');
    expect(h.waitUntilCalls).toHaveLength(1);

    // The application deletes the key WHILE the refresh's factory runs.
    await expect(h.service.delete('k')).resolves.toBe(true);
    release?.();
    await h.waitUntilCalls[0];

    // The refresh does not resurrect the deleted entry: the key stays absent
    // and the next read computes afresh.
    await expect(h.service.get('k')).resolves.toBeNull();
    await expect(h.backend.get<unknown>('app:k')).resolves.toBeNull();
  });

  it('a set during the refresh factory leaves the set value', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS),
    ).resolves.toBe('old');
    h.advance((FRESH_SECONDS + 1) * 1000);

    const stale = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        return 'refreshed';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old');
    expect(h.waitUntilCalls).toHaveLength(1);

    // The application writes a PLAIN value while the factory runs.
    await expect(h.service.set('k', 'interloper')).resolves.toBeUndefined();
    release?.();
    await h.waitUntilCalls[0];

    // The refresh does not overwrite the value written after it.
    await expect(h.service.get('k')).resolves.toBe('interloper');
  });

  it('a clear during the refresh factory leaves the key absent', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS),
    ).resolves.toBe('old');
    h.advance((FRESH_SECONDS + 1) * 1000);

    const stale = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        return 'refreshed';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old');
    expect(h.waitUntilCalls).toHaveLength(1);

    // The application clears the store WHILE the factory runs.
    await expect(h.service.clear()).resolves.toBeUndefined();
    release?.();
    await h.waitUntilCalls[0];

    await expect(h.service.get('k')).resolves.toBeNull();
    await expect(h.backend.get<unknown>('app:k')).resolves.toBeNull();
  });

  it('with no interference the refresh writes the new envelope over the stale one', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await expect(
      h.service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS),
    ).resolves.toBe('old');
    h.advance((FRESH_SECONDS + 1) * 1000);

    const stale = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        return 'refreshed';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old');
    release?.();
    await h.waitUntilCalls[0];

    // Nothing interfered: the refresh wrote, as before the guard.
    await expect(h.service.get('k')).resolves.toBe('refreshed');
    // The new envelope carries the SECOND write id — the first write took
    // `w-1`, the refresh's envelope takes `w-2`.
    const stored = await h.backend.get<unknown>('app:k');
    expect(stored).toMatchObject({ $setuSwr: 1, v: 'refreshed', w: 'w-2' });
  });

  it('replaces a stale envelope written without a write id', async () => {
    const h = createHarness();
    // An envelope stored before write ids existed carries no `w`: it is
    // treated as having no id, and the refresh replaces it normally.
    await h.backend.set('app:k', { $setuSwr: 1, v: 'old', f: 1_000_000 - 1 }, 360);
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        return 'new';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old');
    expect(h.waitUntilCalls).toHaveLength(1);
    release?.();
    await h.waitUntilCalls[0];
    await expect(h.service.get('k')).resolves.toBe('new');
  });

  it('a refresh of an id-less envelope skips when a different envelope is stored during the factory', async () => {
    const h = createHarness();
    await h.backend.set('app:k', { $setuSwr: 1, v: 'old', f: 1_000_000 - 1 }, 360);
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = h.service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        // While the factory runs, a NEWER envelope — one WITH a write id —
        // is stored under the key.
        await h.backend.set(
          'app:k',
          { $setuSwr: 1, v: 'newer', f: 1_000_000 + 60_000, w: 'w-other' },
          360,
        );
        return 'new';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old');
    release?.();
    await h.waitUntilCalls[0];
    // The id-less envelope the refresh read is gone, replaced by a different
    // one: the refresh skips its write and the newer envelope stands.
    await expect(h.service.get('k')).resolves.toBe('newer');
  });

  it('a waitUntil that throws still serves the stale value, and the refresh still completes', async () => {
    let monotonic = 0;
    let wall = 1_000_000;
    const backend = new MemoryStore('app:', { clock: (): number => monotonic });
    const handed: Array<Promise<unknown>> = [];
    const service = new CacheService(backend, 'app:', undefined, {
      now: (): number => wall,
      uuid: (): string => 'w-fixed',
      waitUntil: (promise: Promise<unknown>): void => {
        handed.push(promise);
        throw new Error('host refused the extension');
      },
    });
    await expect(service.getOrSet('k', async (): Promise<string> => 'old', OPTIONS)).resolves.toBe(
      'old',
    );
    monotonic = (FRESH_SECONDS + 1) * 1000;
    wall = 1_000_000 + (FRESH_SECONDS + 1) * 1000;

    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stale = service.getOrSet(
      'k',
      async (): Promise<string> => {
        await pending;
        return 'new';
      },
      OPTIONS,
    );
    await expect(stale).resolves.toBe('old'); // the stale value, not a rejection
    expect(handed).toHaveLength(1); // waitUntil WAS called — and threw
    release?.();
    await Promise.all(handed); // the refresh still ran to completion
    await expect(service.get('k')).resolves.toBe('new');
  });

  it('a warn that throws produces no unhandled rejection', async () => {
    let monotonic = 0;
    let wall = 1_000_000;
    const backend = new MemoryStore('app:', { clock: (): number => monotonic });
    const handed: Array<Promise<unknown>> = [];
    let warnCalls = 0;
    const service = new CacheService(backend, 'app:', undefined, {
      now: (): number => wall,
      uuid: (): string => 'w-fixed',
      waitUntil: (promise: Promise<unknown>): void => {
        handed.push(promise);
      },
      warn: (): void => {
        warnCalls++;
        throw new Error('logger is down');
      },
    });
    await expect(
      service.getOrSet('k', async (): Promise<string> => 'stale', OPTIONS),
    ).resolves.toBe('stale');
    monotonic = (FRESH_SECONDS + 1) * 1000;
    wall = 1_000_000 + (FRESH_SECONDS + 1) * 1000;

    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      await expect(
        service.getOrSet(
          'k',
          async (): Promise<string> => {
            throw new Error('origin unavailable');
          },
          OPTIONS,
        ),
      ).resolves.toBe('stale'); // the stale hit never rejects
      await Promise.all(handed); // the failed refresh settles
      await new Promise((resolve) => setTimeout(resolve, 10)); // a stray rejection has its moment
      expect(warnCalls).toBe(1); // the warn was attempted, throwing included
      expect(unhandled).toEqual([]); // …and never escaped as an unhandled rejection
      await expect(service.get('k')).resolves.toBe('stale'); // the stale entry was kept
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});
