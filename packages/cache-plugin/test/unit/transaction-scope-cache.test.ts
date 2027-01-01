/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
/**
 * The transaction-scope deferral on the cache: inside an open transaction,
 * `getOrSet`'s miss path makes ONE settle registration before its loader
 * runs, runs the loader JOINED — no second transaction the caller's could
 * wait on — off the coalescer, and writes the value only once that callback
 * reports a commit; an SWR stale hit starts its refresh only after the
 * transaction ends, whatever its outcome. A `set`, `delete` or `clear`
 * cancels the deferred after-commit write for its key — one still PENDING its
 * settle callback and one already QUEUED — and `delete` / `clear` queue a
 * second delete / clear after the transaction settles — which cancels the
 * joined writes pending at settle time before it is queued and, when it runs,
 * the writes queued behind it too, so a busy chain cannot slip an old value
 * in after it; a configured `transactionScope` is a hard plugin dependency. A
 * plain value carrying the envelope marker still round-trips whole.
 *
 * The database side is REAL, as the nested-transaction tests build it: the
 * memory adapter with the runtime's real `createAsyncContext`. Every
 * database-bearing case drives the REAL `DatabasePlugin` and `CachePlugin`
 * registrations over one fake plugin context, so the seam the cache
 * resolves is the very object `DatabasePlugin` registers — the shape a
 * real application wires. The fake-scope cases pin the seam's answers the
 * real producer cannot produce on its own (a transaction that ends while
 * the factory runs), and the `transactionScope` cases boot a REAL kernel
 * application.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { HttpMethod } from '@setu-ts/common';
import type {
  IAsyncContext,
  ICacheService,
  IDataChangeSource,
  IPluginContext,
  ITransactionScope,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { cacheMiddleware } from '../../src/middleware/cache-middleware.ts';
import { CachePlugin } from '../../src/plugin/cache-plugin.ts';
import { cachedResponseKey } from '../../src/utils/cache-key.ts';
import { CacheService } from '../../src/services/cache-service.ts';
import type { CacheSwrRuntime } from '../../src/services/cache-service.ts';
import { openTicketCount } from '../../src/services/load-registry.ts';
import type { CachePluginOptions } from '../../src/interfaces/index.ts';
import { MemoryStore } from '../../src/stores/memory-store.ts';
import type { CacheStore } from '../../src/stores/cache-store.ts';
import { DatabasePlugin } from '../../../database-plugin/src/plugin/database-plugin.ts';
import type {
  DatabasePluginOptions,
  IDatabaseService,
} from '../../../database-plugin/src/interfaces/index.ts';
import { MemoryAdapter } from '../../../database-plugin/src/adapters/memory/memory-adapter.ts';
import { OuterWriteInTransactionError } from '../../../database-plugin/src/errors.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

/** One row, identified by `id` — the shape every case here writes. */
interface User {
  id: string;
  name?: string;
}

const OPTIONS = { ttlSeconds: 60, staleSeconds: 300 } as const;

/**
 * The hang bound, in ms: the fixed code settles the serializable case in
 * microseconds, so a bound this generous still fails fast when a loader
 * opens a second transaction the caller's slot can never free.
 */
const HANG_BOUND_MS = 2_000;

/**
 * Races `work` against a timer — the hang detector: a loader that opens a
 * second transaction behind the caller's serializable slot never settles,
 * and the bound turns the hang into a failed assertion.
 */
function within<T>(work: Promise<T>, message: string): Promise<T> {
  return new Promise<T>((resolve, reject): void => {
    const handle = globalThis.setTimeout((): void => {
      reject(new Error(message));
    }, HANG_BOUND_MS);
    void work.then(
      (value): void => {
        globalThis.clearTimeout(handle);
        resolve(value);
      },
      (error: unknown): void => {
        globalThis.clearTimeout(handle);
        reject(error);
      },
    );
  });
}

/**
 * Builds the fake plugin context both plugins register over: the service
 * map, the no-op lifecycle, and a runtime carrying the REAL
 * `createAsyncContext` — the deferral only works over a runtime that has
 * one — plus a `waitUntil` that collects every promise the service hands it.
 */
function createFakeContext(): {
  ctx: IPluginContext;
  registered: Map<string, unknown>;
  /** Every promise the service handed to `waitUntil`, in call order. */
  handed: Array<Promise<unknown>>;
  /** Moves the wall clock forward. */
  passTime: (ms: number) => void;
} {
  let wall = 1_000_000;
  const registered = new Map<string, unknown>();
  const handed: Array<Promise<unknown>> = [];
  const ctx: IPluginContext = {
    services: {
      has: (token: string): boolean => registered.has(token),
      get: <T>(token: string): T => registered.get(token) as T,
      getAll: <T>(token: string): readonly T[] => {
        const v = registered.get(token);
        return v ? [v as T] : [];
      },
      register: (token: string, svc: unknown): void => {
        registered.set(token, svc);
      },
      registerFactory: (): void => {},
      unregister: (): boolean => false,
    },
    health: {
      register: (): void => {},
    },
    lifecycle: {
      onClose: (): void => {},
      onRegister: (): void => {},
      onInit: (): void => {},
      onBootstrap: (): void => {},
      onRequest: (): void => {},
      onResponse: (): void => {},
      onError: (): void => {},
      onStopping: (): void => {},
      onShutdown: (): void => {},
    },
    middleware: {
      add: (): void => {},
    },
    router: {
      get: (): void => {},
      post: (): void => {},
      put: (): void => {},
      patch: (): void => {},
      delete: (): void => {},
      head: (): void => {},
      options: (): void => {},
      group: (): void => {},
      urlFor: () => '',
      methodFor: () => 'GET' as HttpMethod,
      prefixesVersionsInPaths: () => true,
      listRoutes: (): [] => [],
    },
    environment: {
      validate: (): void => {},
    },
    metrics: {
      register: (): void => {},
    },
    openapi: {
      addSchema: (): void => {},
    },
    decorators: {
      register: (): void => {},
    },
    cli: {
      register: (): void => {},
    },
    runtime: {
      platform: () => 'node',
      env: {},
      hrtime: (): number => performance.now(),
      now: (): number => wall,
      uuid: (): string => 'w-fixed',
      waitUntil: (promise: Promise<unknown>): void => {
        handed.push(promise);
      },
      setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
      clearTimeout: (handle: unknown): void =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
      setInterval: (fn: () => void, ms: number): unknown => setInterval(fn, ms).unref(),
      clearInterval: (handle: unknown): void =>
        clearInterval(handle as ReturnType<typeof setInterval>),
      // The REAL ambient-context factory, the way the runtime
      // package builds it — the services below join their caller through it.
      createAsyncContext: <T>(): IAsyncContext<T> => createAsyncContext<T>(),
    } as unknown as IPluginContext['runtime'],
    app: null as unknown as IPluginContext['app'],
  };
  return { ctx, registered, handed, passTime: (ms) => void (wall += ms) };
}

/** One registered stack: the plugin context's service map and `waitUntil` arms. */
interface Stack {
  registered: Map<string, unknown>;
  handed: Array<Promise<unknown>>;
  passTime: (ms: number) => void;
}

/**
 * Registers the REAL `DatabasePlugin` and `CachePlugin` over one fake
 * context — the seam the cache resolves is the very object `DatabasePlugin`
 * registers, in both arms.
 */
async function buildStack(options?: {
  database?: DatabasePluginOptions;
  cache?: CachePluginOptions;
}): Promise<Stack> {
  const { ctx, registered, handed, passTime } = createFakeContext();
  await DatabasePlugin(options?.database).register(ctx);
  await CachePlugin(options?.cache).register(ctx);
  return { registered, handed, passTime };
}

/** Reads one registered service, by token. */
function serviceOf<T>(stack: Stack, token: string): T {
  return stack.registered.get(token) as T;
}

/** A loader that reads the table through its OWN `db.transaction()` call. */
function loaderFor(db: IDatabaseService): () => Promise<ReadonlyArray<User>> {
  return async (): Promise<ReadonlyArray<User>> =>
    db.transaction(async (uow): Promise<ReadonlyArray<User>> => {
      const rows = await uow.getRepository<User>('User').findAll();
      return [...rows];
    });
}

/**
 * Builds a cache service over a backend with a seam that answers `onSettled`
 * however the test dictates — the shape of a transaction-scope service whose
 * answer the test controls, which the real producer never produces on its
 * own. `isOpen` reports the same "a transaction is open" state the
 * supplied `onSettled` answers `true` for, so the miss takes the joined path.
 * Omitted: no seam member at all, the pre-deferral shape.
 */
function buildSeamedCache(
  backend: CacheStore,
  onSettled?: (callback: (committed: boolean) => void) => boolean,
): CacheService {
  const swr: CacheSwrRuntime = {
    now: (): number => 1_000_000,
    uuid: (): string => 'w-fixed',
    warn: (): void => {},
    ...(onSettled === undefined ? {} : { onSettled, isOpen: (): boolean => true }),
  };
  return new CacheService(backend, 'app:', undefined, swr);
}

/**
 * Lets the serial after-commit queue drain: every queued write runs on
 * microtasks (one entry at a time, the drain awaiting each), so a single
 * macrotask boundary guarantees the chain has finished everything it holds.
 */
function settleQueue(): Promise<void> {
  return new Promise((resolve): void => {
    globalThis.setTimeout(resolve, 0);
  });
}

/**
 * A "slow store": `get`/`has` answer immediately, but every
 * mutation (`set`/`delete`/`clear`) parks on a gate the test releases one
 * operation at a time, recording the order the operations STARTED in. The
 * serial chain shows up as exactly ONE parked operation at a time — a second
 * one only starts once the first is released.
 */
function createGatedStore(): {
  store: CacheStore;
  /** The mutation labels, in the order they started. */
  order: string[];
  /** Releases the gate of the operation parked longest. */
  releaseOldest: () => void;
  /** How many operations are parked on a gate right now. */
  pending: () => number;
  /** Reads a stored value directly, bypassing the gates. */
  peek: (key: string) => unknown;
} {
  const order: string[] = [];
  const parked: Array<() => void> = [];
  const values = new Map<string, unknown>();
  const park = (label: string): Promise<void> =>
    new Promise<void>((resolve): void => {
      order.push(label);
      parked.push(resolve);
    });
  const store: CacheStore = {
    connect: async (): Promise<void> => {},
    disconnect: async (): Promise<void> => {},
    isReady: (): boolean => true,
    get: async <T>(key: string): Promise<T | null> => {
      const value = values.get(key);
      return value === undefined ? null : (value as T);
    },
    set: async <T>(key: string, value: T): Promise<void> => {
      await park(`set:${key}:${JSON.stringify(value)}`);
      values.set(key, value);
    },
    delete: async (key: string): Promise<boolean> => {
      await park(`delete:${key}`);
      return values.delete(key);
    },
    has: async (key: string): Promise<boolean> => values.has(key),
    clear: async (): Promise<void> => {
      await park('clear');
      values.clear();
    },
  };
  return {
    store,
    order,
    releaseOldest: (): void => {
      parked.shift()?.();
    },
    pending: (): number => parked.length,
    peek: (key: string): unknown => values.get(key),
  };
}

/**
 * A store whose `set` parks on a gate the test releases one at a time (the
 * reviewer's busy-queue probe): `get`, `has`, `delete` and `clear` answer at
 * once, so only the WRITE is slow and the serial chain stays busy behind it.
 * `sets` records every `set` that LANDED, in landing order.
 */
function createSetGatedStore(): {
  store: CacheStore;
  /** The (key, value) of every `set` that landed, in landing order. */
  sets: Array<{ key: string; value: unknown }>;
  /** Releases the gate of the parked `set` waiting longest. */
  releaseOldest: () => void;
  /** How many `set`s are parked on a gate right now. */
  parked: () => number;
} {
  const sets: Array<{ key: string; value: unknown }> = [];
  const waiting: Array<() => void> = [];
  const values = new Map<string, unknown>();
  const store: CacheStore = {
    connect: async (): Promise<void> => {},
    disconnect: async (): Promise<void> => {},
    isReady: (): boolean => true,
    get: async <T>(key: string): Promise<T | null> => {
      const value = values.get(key);
      return value === undefined ? null : (value as T);
    },
    set: async <T>(key: string, value: T): Promise<void> => {
      await new Promise<void>((resolve): void => {
        waiting.push(resolve);
      });
      values.set(key, value);
      sets.push({ key, value });
    },
    delete: async (key: string): Promise<boolean> => values.delete(key),
    has: async (key: string): Promise<boolean> => values.has(key),
    clear: async (): Promise<void> => {
      values.clear();
    },
  };
  return {
    store,
    sets,
    releaseOldest: (): void => {
      waiting.shift()?.();
    },
    parked: (): number => waiting.length,
  };
}

/**
 * A backend that records every `get` key it sees — the reviewer's probe for
 * One store read per miss. Backed by a MemoryStore so values
 * round-trip; `gets` collects the already-prefixed keys in call order.
 */
function createRecordingBackend(): { backend: CacheStore; gets: string[] } {
  const inner = new MemoryStore('app:', { clock: (): number => 0 });
  const gets: string[] = [];
  const backend: CacheStore = {
    connect: (): Promise<void> => inner.connect(),
    disconnect: (): Promise<void> => inner.disconnect(),
    isReady: (): boolean => inner.isReady(),
    get: async <T>(key: string): Promise<T | null> => {
      gets.push(key);
      return await inner.get<T>(key);
    },
    set: async <T>(key: string, value: T, ttlSeconds?: number): Promise<void> => {
      await inner.set(key, value, ttlSeconds);
    },
    delete: async (key: string): Promise<boolean> => inner.delete(key),
    has: async (key: string): Promise<boolean> => inner.has(key),
    clear: async (): Promise<void> => inner.clear(),
  };
  return { backend, gets };
}

describe('cache transaction-scope deferral', () => {
  it('the serializable hang case completes and returns the loader value', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    // The caller's transaction holds the memory adapter's serializable
    // slot; a loader that opened a SECOND transaction would wait on it
    // forever. The transaction-scope deferral runs the loader JOINED instead.
    const value = await within(
      db.transaction(
        async (uow): Promise<ReadonlyArray<User>> => {
          await uow.getRepository<User>('User').create({ id: 'A' });
          return await cache.getOrSet('rows', loaderFor(db), 60);
        },
        { isolation: 'serializable' },
      ),
      'the in-transaction loader never settled — the serializable slot hung',
    );
    expect(value).toEqual([{ id: 'A' }]);
  });

  it('inside a transaction that commits, the loader value reaches the store only AFTER the commit', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'A' });
    });
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'B' }); // uncommitted
      const loaded = await cache.getOrSet('rows', loaderFor(db), 60);
      // The loader ran JOINED: it read the caller's own transaction view.
      expect(loaded.map((row): string => row.id)).toEqual(['A', 'B']);
      // The store is still EMPTY while the transaction is open: the write
      // waited for the commit.
      expect(await cache.get('rows')).toBeNull();
    });
    // The transaction committed: the deferred write landed.
    expect(await cache.get('rows')).toEqual([{ id: 'A' }, { id: 'B' }]);
  });

  it.each([
    ['commits', undefined],
    ['rolls back', new Error('rollback')],
  ])('setNow writes at once and stays when the transaction %s', async (_name, fault) => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    const opened = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const inside = db.transaction(async (): Promise<void> => {
      await cache.set('key', 'waiting');
      await cache.setNow('key', 'now', 60);
      // It replaces what this transaction has `set`.
      expect(await cache.get('key')).toBe('now');
      opened.resolve();
      await checked.promise;
      if (fault !== undefined) throw fault;
    });
    await opened.promise;
    expect(await cache.get('key')).toBe('now');
    checked.resolve();
    if (fault === undefined) await inside;
    else await expect(inside).rejects.toBe(fault);
    await settleQueue();
    expect(await cache.get('key')).toBe('now');
  });

  /** What a key holds after a transaction that made these calls. */
  const CALLS: ReadonlyArray<
    readonly [string, (cache: CacheService) => Promise<void>, string | null, string | null]
  > = [
    ['set', async (cache) => await cache.set('key', 'A'), 'A', null],
    [
      'set, then setNow',
      async (cache) => {
        await cache.set('key', 'A');
        await cache.setNow('key', 'B');
      },
      'B',
      'B',
    ],
    [
      'setNow, then set',
      async (cache) => {
        await cache.setNow('key', 'A');
        await cache.set('key', 'B');
      },
      'B',
      null,
    ],
    [
      'an expired setNow, then setNow',
      async (cache) => {
        await cache.setNow('key', 'A', 0);
        await cache.setNow('key', 'B', 60);
      },
      'B',
      'B',
    ],
    [
      'delete, then set',
      async (cache) => {
        await cache.delete('key');
        await cache.set('key', 'A');
      },
      'A',
      null,
    ],
    ['getOrSet', async (cache) => void (await cache.getOrSet('key', async () => 'A')), 'A', null],
  ];

  it.each(
    CALLS.flatMap(([name, calls, committed, undone]) =>
      (
        [
          'one cache',
          'a cache in front of another one',
          'a cache in front of one that sees no transaction',
        ] as const
      ).flatMap((setup) => [
        [name, setup, 'commit', calls, committed] as const,
        [name, setup, 'rollback', calls, undone] as const,
      ]),
    ),
  )('%s in %s, %s', async (_name, setup, ending, calls, expected) => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    let behind = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    if (setup === 'a cache in front of one that sees no transaction') {
      const { ctx, registered } = createFakeContext();
      await CachePlugin().register(ctx);
      behind = registered.get(CAPABILITIES.CACHE) as CacheService;
    }
    let cache = behind;
    if (setup !== 'one cache') {
      const { ctx, registered } = createFakeContext();
      registered.set(
        CAPABILITIES.TRANSACTION_SCOPE,
        serviceOf(stack, CAPABILITIES.TRANSACTION_SCOPE),
      );
      await CachePlugin({ store: 'custom', options: { store: behind } }).register(ctx);
      cache = registered.get(CAPABILITIES.CACHE) as CacheService;
    }
    const undone = new Error('rollback');
    const work = db.transaction(async (): Promise<void> => {
      await calls(cache);
      if (ending === 'rollback') throw undone;
    });
    if (ending === 'rollback') await expect(work).rejects.toBe(undone);
    else await work;
    await settleQueue();
    await settleQueue();
    expect(await cache.get('key')).toBe(expected);
    expect(await behind.get('key')).toBe(expected);
  });

  it('a load through a front cache does not write over what a transaction committed', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const { ctx, registered } = createFakeContext();
    registered.set(
      CAPABILITIES.TRANSACTION_SCOPE,
      serviceOf(stack, CAPABILITIES.TRANSACTION_SCOPE),
    );
    const store = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await CachePlugin({ store: 'custom', options: { store } }).register(ctx);
    const cache = registered.get(CAPABILITIES.CACHE) as CacheService;
    const isSet = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    const old = Promise.withResolvers<string>();
    const inside = db.transaction(async (): Promise<void> => {
      await cache.set('key', 'new');
      isSet.resolve();
      await loading.promise;
    });
    await isSet.promise;
    const load = cache.getOrSet('key', () => {
      loading.resolve();
      return old.promise;
    });
    await inside;
    await settleQueue();
    old.resolve('old');
    expect(await load).toBe('old');
    await settleQueue();
    expect(await cache.get('key')).toBe('new');
  });

  it.each([
    ['a lifetime that is no number', 'now', Number.NaN, RangeError],
    ['a value without a JSON form', undefined, 60, TypeError],
  ])('a setNow refused for %s keeps the waiting value', async (_name, value, ttl, error) => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (): Promise<void> => {
      await cache.set('key', 'waiting');
      await expect(cache.setNow('key', value, ttl)).rejects.toBeInstanceOf(error);
      expect(await cache.get('key')).toBe('waiting');
    });
    await settleQueue();
    expect(await cache.get('key')).toBe('waiting');
  });

  it('setNow follows the rules of set for the lifetime and the key', async () => {
    const stack = await buildStack({ cache: { options: { defaultTtlSeconds: 30 } } });
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await cache.setNow('key', 'value');
    await cache.setNow('key', 'value', 0);
    expect(await cache.get('key')).toBeNull();
    await expect(cache.setNow('key', 'value', Number.NaN)).rejects.toBeInstanceOf(RangeError);
    const responseKey = cachedResponseKey('http://localhost/a');
    await expect(cache.setNow(responseKey, 'value')).rejects.toBeInstanceOf(TypeError);
  });

  it('a value set in a transaction is absent when the store keeps nothing by default', async () => {
    const inner = new MemoryStore('', { clock: () => 0 });
    const store = {
      defaultTtlSeconds: 0,
      get: <T>(key: string) => inner.get<T>(key),
      set: <T>(key: string, value: T, ttl = 0) => inner.set(key, value, ttl),
      delete: (key: string) => inner.delete(key),
      has: (key: string) => inner.has(key),
      clear: () => inner.clear(),
    };
    const stack = await buildStack({ cache: { store: 'custom', options: { store } } });
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    await cache.set('kept', 'old', 60);
    const inside = await db.transaction(async () => {
      await cache.set('kept', 'new');
      await cache.set('named', 'value', 60);
      return [await cache.get('kept'), await cache.has('kept'), await cache.get('named')];
    });
    expect(inside).toEqual([null, false, 'value']);
    await settleQueue();
    expect(await cache.get('kept')).toBeNull();
    expect(await cache.get('named')).toBe('value');
  });

  it('inside a transaction that rolls back, the cache stays empty', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'A' });
    });
    await expect(
      db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'B' }); // uncommitted
        await cache.getOrSet('rows', loaderFor(db), 60);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    // The rollback dropped the deferred write: the cache holds nothing —
    // not even the committed rows the loader saw.
    expect(await cache.get('rows')).toBeNull();
  });

  it('two concurrent misses: the outside caller never receives the in-transaction loader value', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    let releaseLoader: (() => void) | undefined;
    const loaderGate = new Promise<void>((resolve): void => {
      releaseLoader = resolve;
    });
    let factoryStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve): void => {
      factoryStarted = resolve;
    });
    // The in-transaction miss: its loader stays in flight (gated) while the
    // outside caller misses the same key.
    const inside = db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'B' });
      const value = await cache.getOrSet(
        'rows',
        async (): Promise<string> => {
          factoryStarted?.();
          await loaderGate;
          return 'inside-value';
        },
        60,
      );
      expect(value).toBe('inside-value');
      throw new Error('rollback');
    });
    await started;
    // The outside caller misses the same key NOW. It must never join the
    // in-transaction loader — an uncommitted read must not reach it.
    const outsideValue = await cache.getOrSet(
      'rows',
      async (): Promise<string> => 'outside-value',
      60,
    );
    releaseLoader?.();
    await expect(inside).rejects.toThrow('rollback');
    expect(outsideValue).toBe('outside-value');
    // The in-transaction write was dropped by the rollback; the cache ends
    // holding only the outside caller's value.
    expect(await cache.get('rows')).toBe('outside-value');
  });

  it('an SWR stale hit inside a committing transaction defers its refresh past the commit', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await cache.getOrSet('k', async (): Promise<string> => 'stale', OPTIONS);
    stack.passTime(61_000);

    let refreshRan = false;
    const refreshFactory = async (): Promise<string> => {
      // The refresh's OWN transaction must open FRESH — after the caller's
      // ended. Joining it would roll the refresh's write back with it.
      await db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'refresh-row' });
      });
      refreshRan = true;
      return 'refreshed';
    };

    const outcome = await db.transaction(async (uow): Promise<string> => {
      const hit = await cache.getOrSet('k', refreshFactory, OPTIONS);
      expect(hit).toBe('stale'); // the stale hit never rejects
      // The refresh has NOT started: nothing was handed to `waitUntil` yet.
      expect(stack.handed).toHaveLength(0);
      expect(refreshRan).toBe(false);
      await uow.getRepository<User>('User').create({ id: 'caller' });
      return 'committed';
    });

    // The caller's transaction committed on its own terms: the refresh was
    // kept out of it.
    expect(outcome).toBe('committed');
    // The deferred refresh ran AFTER the settle: its own fresh transaction
    // committed its row.
    await Promise.all(stack.handed);
    expect(refreshRan).toBe(true);
    expect(await db.getRepository<User>('User').findById('refresh-row')).not.toBeNull();
    expect(await db.getRepository<User>('User').findById('caller')).not.toBeNull();
    // The refresh replaced the stale envelope.
    expect(await cache.get('k')).toBe('refreshed');
  });

  it('an SWR stale hit inside a rolled-back transaction still refreshes after the end', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await cache.getOrSet('k', async (): Promise<string> => 'stale', OPTIONS);
    stack.passTime(61_000);

    let refreshRan = false;
    const refreshFactory = async (): Promise<string> => {
      // Had the refresh run INSIDE the caller's transaction, its write would
      // have joined it and been rolled back with it.
      await db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'refresh-row' });
      });
      refreshRan = true;
      return 'refreshed';
    };

    await expect(
      db.transaction(async (): Promise<string> => {
        const hit = await cache.getOrSet('k', refreshFactory, OPTIONS);
        expect(hit).toBe('stale');
        expect(stack.handed).toHaveLength(0);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');

    // Whatever the caller's outcome, the refresh ran AFTER the end: its own
    // fresh transaction committed its row.
    await Promise.all(stack.handed);
    expect(refreshRan).toBe(true);
    expect(await db.getRepository<User>('User').findById('refresh-row')).not.toBeNull();
  });

  it('a failing refresh never changes the caller outcome', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await cache.getOrSet('k', async (): Promise<string> => 'stale', OPTIONS);
    stack.passTime(61_000);

    const refreshFactory = async (): Promise<string> => {
      await db.transaction(async (): Promise<void> => {
        throw new Error('origin unavailable');
      });
      return 'never';
    };

    const outcome = await db.transaction(async (): Promise<string> => {
      const hit = await cache.getOrSet('k', refreshFactory, OPTIONS);
      expect(hit).toBe('stale');
      return 'committed';
    });
    // The caller's outcome is its own: the refresh had not run at the hit,
    // and its later failure cannot reach it.
    expect(outcome).toBe('committed');
    // The refresh ran and failed — contained: nothing rejects to anyone.
    await Promise.all(stack.handed);
    // The stale entry is untouched: nothing was written over it.
    expect(await cache.getOrSet('k', refreshFactory, OPTIONS)).toBe('stale');
  });

  it('an SWR miss inside a committing transaction writes its envelope after the commit', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'B' });
      const loaded = await cache.getOrSet('rows', loaderFor(db), OPTIONS);
      expect(loaded.map((row): string => row.id)).toEqual(['B']);
      // Nothing stored yet — the envelope waits for the commit.
      expect(await cache.get('rows')).toBeNull();
    });
    // Committed: the envelope landed.
    expect(await cache.get('rows')).toEqual([{ id: 'B' }]);
  });

  it('a watched entity outer write inside a joined loader is still refused', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    // The plugin's own hook registry watches the entity, so an outer write
    // through `db.getRepository()` is the outer-write-refusal path.
    const hooks = serviceOf<IDataChangeSource>(stack, CAPABILITIES.DATA_CHANGES);
    hooks.subscribe({ entities: ['User'] }, async (): Promise<void> => {});

    await expect(
      db.transaction(async (): Promise<unknown> => {
        return await cache.getOrSet(
          'rows',
          async (): Promise<unknown> => {
            // The loader runs JOINED: this outer write sees the caller's
            // open transaction and is refused BEFORE any second transaction
            // could open — the hazard the deferral exists to remove.
            return await db.getRepository<User>('User').create({ id: 'outer' });
          },
          60,
        );
      }),
    ).rejects.toThrow(OuterWriteInTransactionError);
    // The refusal wrote nothing.
    expect(await db.getRepository<User>('User').findById('outer')).toBeNull();
  });

  it('a bad transactionScope token throws TypeError when CachePlugin is called', () => {
    expect(() => CachePlugin({ transactionScope: 'Transaction Scope!' })).toThrow(TypeError);
    expect(() => CachePlugin({ transactionScope: '' })).toThrow(TypeError);
    expect(() => CachePlugin({ transactionScope: 'transaction_scope' })).toThrow(TypeError);
    // A valid name — including a derived one — is accepted at construction.
    expect(() => CachePlugin({ transactionScope: 'transaction-scope.orders' })).not.toThrow();
  });

  it('a named scope token defers when only that database instance exists', async () => {
    const stack = await buildStack({
      database: { name: 'orders' },
      cache: { transactionScope: 'transaction-scope.orders' },
    });
    const db = serviceOf<IDatabaseService>(stack, 'database.orders');
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await expect(
      db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'B' });
        await cache.getOrSet('rows', loaderFor(db), 60);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    // The configured token was resolved at call time: the write was
    // deferred, and the rollback dropped it.
    expect(await cache.get('rows')).toBeNull();
  });

  it('the default cache does not defer when only a named scope exists', async () => {
    const stack = await buildStack({ database: { name: 'orders' } });
    const db = serviceOf<IDatabaseService>(stack, 'database.orders');
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    // The bare token is NOT registered — only `transaction-scope.orders` —
    // so the default cache finds no seam and runs the loader as today:
    // joined, written immediately.
    await expect(
      db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'B' });
        await cache.getOrSet('rows', loaderFor(db), 60);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await cache.get('rows')).toEqual([{ id: 'B' }]);
  });

  it('the default still resolves the bare token', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await expect(
      db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'B' });
        await cache.getOrSet('rows', loaderFor(db), 60);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    // The default cache deferred through the BARE token the default
    // `DatabasePlugin` registers: the rollback dropped the write.
    expect(await cache.get('rows')).toBeNull();
  });

  it('the seam resolves at call time — a cache registered before the database plugin still defers', async () => {
    const { ctx, registered } = createFakeContext();
    // The cache registers FIRST; the scope token appears only afterwards —
    // the resolution is at CALL time (the cache may register before the
    // database plugin).
    await CachePlugin({ options: { prefix: 'app:' } }).register(ctx);
    await DatabasePlugin().register(ctx);
    const db = serviceOf<IDatabaseService>(
      { registered, handed: [], passTime: () => {} },
      CAPABILITIES.DATABASE,
    );
    const cache = serviceOf<CacheService>(
      { registered, handed: [], passTime: () => {} },
      CAPABILITIES.CACHE,
    );
    await expect(
      db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'B' });
        await cache.getOrSet('rows', loaderFor(db), 60);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await cache.get('rows')).toBeNull();
  });

  it('a miss registers ONE settle callback before the loader: a commit writes, a rollback does not', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const onSettled = vi.fn((callback: (committed: boolean) => void): boolean => {
      callbacks.push(callback);
      return true;
    });
    const cache = buildSeamedCache(backend, onSettled);

    // The miss makes ONE registration — before its loader ran — and nothing
    // is written until the callback reports the outcome.
    const value = await cache.getOrSet('k', async (): Promise<string> => 'produced', 60);
    expect(value).toBe('produced');
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(callbacks).toHaveLength(1);
    expect(await cache.get('k')).toBeNull();

    // The transaction rolled back: the callback reports `false`, nothing lands.
    callbacks[0]?.(false);
    await settleQueue();
    expect(await cache.get('k')).toBeNull();

    // A second miss registers its own callback; a commit writes it.
    const second = await cache.getOrSet('k2', async (): Promise<string> => 'produced2', 60);
    expect(second).toBe('produced2');
    expect(onSettled).toHaveBeenCalledTimes(2);
    callbacks[1]?.(true);
    await settleQueue();
    expect(await cache.get('k2')).toBe('produced2');
  });

  it('an in-transaction miss that finds a cached value never runs the factory', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    await backend.set('app:k', 'cached', 60);
    // Every answer is "a transaction is open" — the hit must still win.
    const onSettled = vi.fn((): boolean => true);
    const cache = buildSeamedCache(backend, onSettled);
    const factory = vi.fn(async (): Promise<string> => 'produced');
    const value = await cache.getOrSet('k', factory, 60);
    expect(value).toBe('cached');
    expect(factory).not.toHaveBeenCalled();
  });

  it('a plain getOrSet that hits an SWR envelope returns the value inside it — today and inside a transaction', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    // An SWR envelope stored under the key (its fresh window is the future):
    await backend.set('app:k', { $setuSwr: 1, v: 'enveloped', f: 2_000_000 }, 60);
    const factory = vi.fn(async (): Promise<string> => 'produced');
    // Today's path — no seam: the coalesced miss path unwraps the envelope.
    const plain = buildSeamedCache(backend);
    await expect(plain.getOrSet('k', factory, 60)).resolves.toBe('enveloped');
    expect(factory).not.toHaveBeenCalled();
    // Inside an open transaction (the seam answers "open"): the same unwrap.
    const seamed = buildSeamedCache(backend, (): boolean => true);
    await expect(seamed.getOrSet('k', factory, 60)).resolves.toBe('enveloped');
    expect(factory).not.toHaveBeenCalled();
  });

  it('a marker-carrying plain value round-trips whole', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    // No seam member at all — the pre-deferral shape:
    const cache = buildSeamedCache(backend);
    const marker = { $setuSwr: 1, v: 'x' };
    await cache.set('k', marker);
    // get() returns the WHOLE object, not a fragment of it:
    expect(await cache.get('k')).toEqual(marker);
    // …because the stored entry is a never-stale escape envelope (no write id):
    const stored = await backend.get<Record<string, unknown>>('app:k');
    expect(stored).not.toBeNull();
    expect(stored).toMatchObject({ $setuSwr: 1, v: marker });
    expect(stored?.['f']).toBe(Number.MAX_SAFE_INTEGER);
    expect(Object.hasOwn(stored ?? {}, 'w')).toBe(false);
    // The same through plain getOrSet:
    await expect(
      cache.getOrSet('k2', async (): Promise<typeof marker> => marker, 60),
    ).resolves.toEqual(marker);
    expect(await cache.get('k2')).toEqual(marker);
    // A stale-window getOrSet of the escaped key serves it whole too — never
    // stale, so no refresh and no recompute:
    let factoryCalls = 0;
    await expect(
      cache.getOrSet(
        'k',
        async (): Promise<string> => {
          factoryCalls++;
          return 'refreshed';
        },
        OPTIONS,
      ),
    ).resolves.toEqual(marker);
    expect(factoryCalls).toBe(0);
    // A real SWR envelope still works — stored as the envelope it is:
    await expect(cache.getOrSet('k3', async (): Promise<string> => 'v1', OPTIONS)).resolves.toBe(
      'v1',
    );
    expect(await cache.get('k3')).toBe('v1');
    const storedSwr = await backend.get<Record<string, unknown>>('app:k3');
    expect(storedSwr).toMatchObject({ $setuSwr: 1, v: 'v1' });
    expect(typeof storedSwr?.['w']).toBe('string'); // the real envelope carries a write id
    expect(storedSwr?.['f']).not.toBe(Number.MAX_SAFE_INTEGER);
  });

  it('GHOST: a transaction that rolls back while the loader read-and-awaits caches nothing', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    let releaseLoader: (() => void) | undefined;
    const gate = new Promise<void>((resolve): void => {
      releaseLoader = resolve;
    });
    const misses: Array<Promise<ReadonlyArray<User>>> = [];
    await expect(
      db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'GHOST' });
        const miss = cache.getOrSet(
          'rows',
          async (): Promise<ReadonlyArray<User>> => {
            const rows = await uow.getRepository<User>('User').findAll();
            await gate;
            return [...rows];
          },
          60,
        );
        misses.push(miss);
        // The reviewer's probe: a sibling rejects, the transaction rolls back
        // while the loader is still in flight.
        await Promise.all([miss, Promise.reject(new Error('sibling'))]);
      }),
    ).rejects.toThrow('sibling');
    releaseLoader?.();
    await Promise.all(misses);
    // The rollback dropped the deferred write: the cache holds nothing — not
    // even the GHOST row the loader read inside the transaction.
    expect(await cache.get('rows')).toBeNull();
  });

  it('GHOST committed: the loader read-and-awaits, the transaction commits, the value is written', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'GHOST' });
    });
    let releaseLoader: (() => void) | undefined;
    const gate = new Promise<void>((resolve): void => {
      releaseLoader = resolve;
    });
    const txPromise = db.transaction(async (uow): Promise<ReadonlyArray<User>> => {
      return await cache.getOrSet(
        'rows',
        async (): Promise<ReadonlyArray<User>> => {
          const rows = await uow.getRepository<User>('User').findAll();
          await gate;
          return [...rows];
        },
        60,
      );
    });
    releaseLoader?.();
    const loaded = await txPromise;
    expect(loaded.map((row): string => row.id)).toEqual(['GHOST']);
    // The transaction committed: the deferred write landed.
    expect(await cache.get('rows')).toEqual([{ id: 'GHOST' }]);
  });

  it('a void getOrSet left running when its transaction rolls back writes nothing', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    let releaseLoader: (() => void) | undefined;
    const gate = new Promise<void>((resolve): void => {
      releaseLoader = resolve;
    });
    const misses: Array<Promise<ReadonlyArray<User>>> = [];
    let markRead: (() => void) | undefined;
    const read = new Promise<void>((resolve): void => {
      markRead = resolve;
    });
    await expect(
      db.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'A' });
        const miss = cache.getOrSet(
          'rows',
          async (): Promise<ReadonlyArray<User>> => {
            const rows = await uow.getRepository<User>('User').findAll();
            markRead?.();
            await gate;
            return [...rows];
          },
          60,
        );
        misses.push(miss);
        await read;
        // The miss is LEFT RUNNING (never awaited): the transaction rolls back.
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    releaseLoader?.();
    await Promise.all(misses);
    expect(await cache.get('rows')).toBeNull();
  });

  it('N getOrSet calls register one settle callback per miss and none per hit', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    await backend.set('app:hit1', 'c1', 60);
    await backend.set('app:hit2', 'c2', 60);
    const callbacks: Array<(committed: boolean) => void> = [];
    const onSettled = vi.fn((callback: (committed: boolean) => void): boolean => {
      callbacks.push(callback);
      return true;
    });
    const cache = buildSeamedCache(backend, onSettled);
    const never = vi.fn(async (): Promise<string> => 'never');
    const results = await Promise.all([
      cache.getOrSet('hit1', never, 60),
      cache.getOrSet('hit2', never, 60),
      cache.getOrSet('miss1', async (): Promise<string> => 'v1', 60),
      cache.getOrSet('miss2', async (): Promise<string> => 'v2', 60),
    ]);
    expect(results).toEqual(['c1', 'c2', 'v1', 'v2']);
    expect(never).not.toHaveBeenCalled();
    // ONE registration per miss, none per hit.
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(callbacks).toHaveLength(2);
    // The commit writes both misses — exactly once each.
    for (const callback of callbacks) {
      callback(true);
    }
    await settleQueue();
    expect(await cache.get('miss1')).toBe('v1');
    expect(await cache.get('miss2')).toBe('v2');
  });

  it('the after-commit write is handed to waitUntil and lands after the commit', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'A' });
      await cache.getOrSet('rows', loaderFor(db), 60);
    });
    // The deferred write was handed to the runtime's `waitUntil` — the same
    // arm the background refresh uses.
    expect(stack.handed).toHaveLength(1);
    await Promise.all(stack.handed);
    expect(await cache.get('rows')).toEqual([{ id: 'A' }]);
  });

  it('a rejecting after-commit write is logged at warn and never reaches the caller', async () => {
    const warnings: Array<{ message: string; meta: Record<string, unknown> }> = [];
    const callbacks: Array<(committed: boolean) => void> = [];
    const rejectingBackend: CacheStore = {
      connect: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => {},
      isReady: (): boolean => true,
      get: async (): Promise<null> => null,
      set: async (): Promise<void> => {
        throw new Error('store-down');
      },
      delete: async (): Promise<boolean> => false,
      has: async (): Promise<boolean> => false,
      clear: async (): Promise<void> => {},
    };
    const swr: CacheSwrRuntime = {
      now: (): number => 1_000_000,
      uuid: (): string => 'w-fixed',
      warn: (message: string, meta: Record<string, unknown>): void => {
        warnings.push({ message, meta });
      },
      onSettled: (callback: (committed: boolean) => void): boolean => {
        callbacks.push(callback);
        return true;
      },
      isOpen: (): boolean => true,
    };
    const cache = new CacheService(rejectingBackend, 'app:', undefined, swr);
    // The caller gets its value: the write is deferred, not awaited by it.
    const value = await cache.getOrSet('k', async (): Promise<string> => 'produced', 60);
    expect(value).toBe('produced');
    // The commit fires: the queued write runs and the store rejects.
    callbacks[0]?.(true);
    await settleQueue();
    // The failure is reported at the cache's own `warn`, without key or value,
    // and never reached the caller (which already resolved above).
    expect(warnings).toEqual([
      {
        message: 'Cache write failed; the caller was answered without it',
        meta: { operation: 'set', error: 'Error' },
      },
    ]);
  });

  it('a delete inside the transaction cancels the miss write — the old row is never cached', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'A' });
    });
    await db.transaction(async (uow): Promise<void> => {
      // Miss: the loader reads the committed row A.
      await cache.getOrSet('rows', loaderFor(db), 60);
      // Update the row.
      await uow.getRepository<User>('User').create({ id: 'B' });
      // Delete: runs now, cancels the (not-yet-queued) write, queues a follow-up.
      await cache.delete('rows');
    });
    // Committed: the miss write was queued, then the follow-up delete cleared
    // it — the cache never holds the old row.
    await settleQueue();
    expect(await cache.get('rows')).toBeNull();
  });

  it('an outside reader re-caching between the delete and the commit is cleared', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'A' });
    });
    let afterDelete: (() => void) | undefined;
    const deleteDone = new Promise<void>((resolve): void => {
      afterDelete = resolve;
    });
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve): void => {
      releaseGate = resolve;
    });
    const tx = db.transaction(async (): Promise<void> => {
      await cache.getOrSet('rows', loaderFor(db), 60); // miss, the loader reads [A]
      await cache.delete('rows'); // immediate delete + follow-up registration
      afterDelete?.();
      await gate; // hold the transaction open
    });
    await deleteDone; // the in-transaction getOrSet and delete have run
    // An outside reader — not in the transaction's async context — re-caches
    // the old row through today's coalesced path.
    await cache.getOrSet('rows', async (): Promise<ReadonlyArray<User>> => [{ id: 'A' }], 60);
    releaseGate?.();
    await tx; // commit
    await settleQueue();
    // The follow-up delete cleared the outside reader's re-cache.
    expect(await cache.get('rows')).toBeNull();
  });

  it('set cancels a queued after-commit write for the same key', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(backend, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    await cache.getOrSet('other', async (): Promise<string> => 'other-v', 60);
    await cache.getOrSet('k', async (): Promise<string> => 'k-v', 60);
    expect(callbacks).toHaveLength(2);
    // 'other' commit: its write starts (the drain parks on it), the chain is busy.
    callbacks[0]?.(true);
    // 'k' commit: its write queues behind 'other' — pending, not started.
    callbacks[1]?.(true);
    // An explicit set cancels the QUEUED write for 'k' and writes its own value.
    await cache.set('k', 'explicit', 60);
    // The set was made in a transaction too, and is written after its commit.
    callbacks[2]?.(true);
    await settleQueue();
    // The cancelled write never ran: 'k' holds the explicit value, not 'k-v'.
    expect(await cache.get('k')).toBe('explicit');
  });

  it('clear cancels every queued after-commit write', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(backend, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    await cache.getOrSet('other', async (): Promise<string> => 'other-v', 60);
    await cache.getOrSet('k', async (): Promise<string> => 'k-v', 60);
    callbacks[0]?.(true); // 'other' write starts (drain parks on it), chain busy
    callbacks[1]?.(true); // 'k' write queues behind — pending
    await cache.clear(); // immediate clear + cancel-all (drops the queued 'k' write)
    await settleQueue();
    // The cancelled write never ran; the clear left the cache empty.
    expect(await cache.get('k')).toBeNull();
    expect(await cache.get('other')).toBeNull();
  });

  it('clear queues a second clear after the transaction settles, whatever its outcome', async () => {
    const clears: string[] = [];
    const backend: CacheStore = {
      connect: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => {},
      isReady: (): boolean => true,
      get: async (): Promise<null> => null,
      set: async (): Promise<void> => {},
      delete: async (): Promise<boolean> => false,
      has: async (): Promise<boolean> => false,
      clear: async (): Promise<void> => {
        clears.push('clear');
      },
    };
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(backend, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    await cache.clear(); // the immediate clear runs now
    expect(clears).toHaveLength(1);
    // A rollback STILL queues the second clear — "whatever its outcome".
    callbacks[0]?.(false);
    await settleQueue();
    expect(clears).toHaveLength(2);
  });

  it('queued work runs serially in the order it was queued', async () => {
    const gated = createGatedStore();
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(gated.store, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    await cache.getOrSet('a', async (): Promise<string> => 'va', 60);
    await cache.getOrSet('b', async (): Promise<string> => 'vb', 60);
    await cache.getOrSet('c', async (): Promise<string> => 'vc', 60);
    callbacks[0]?.(true); // queue write(a) → the drain starts it → it parks
    callbacks[1]?.(true); // queue write(b) — pending behind (a)
    callbacks[2]?.(true); // queue write(c) — pending behind (b)
    // The chain is serial: exactly ONE operation is parked, in queue order.
    expect(gated.pending()).toBe(1);
    expect(gated.order).toEqual(['set:app:a:"va"']);
    gated.releaseOldest(); // release (a)
    await settleQueue(); // the drain picks up (b) — it parks
    expect(gated.pending()).toBe(1);
    expect(gated.order).toEqual(['set:app:a:"va"', 'set:app:b:"vb"']);
    gated.releaseOldest(); // release (b)
    await settleQueue(); // the drain picks up (c) — it parks
    gated.releaseOldest(); // release (c)
    await settleQueue();
    expect(gated.order).toEqual(['set:app:a:"va"', 'set:app:b:"vb"', 'set:app:c:"vc"']);
    expect(gated.peek('app:a')).toBe('va');
    expect(gated.peek('app:c')).toBe('vc');
  });

  it('fix1: a set inside the transaction cancels the pending joined write — the cache keeps the explicit value', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    await db.transaction(async (): Promise<void> => {
      // A joined miss: the loader's value stays PENDING while the transaction
      // is open — the after-commit queue holds nothing for it yet.
      await cache.getOrSet('rows', async (): Promise<ReadonlyArray<User>> => [{ id: 'old' }], 60);
      // An explicit set inside the SAME transaction: it cancels the pending
      // joined write (a queue-only cancel would find nothing to drop).
      await cache.set('rows', [{ id: 'new' }], 60);
    });
    // Committed: the pending joined write was cancelled — the explicit value
    // stands and the loader's old value never lands over it.
    await settleQueue();
    expect(await cache.get('rows')).toEqual([{ id: 'new' }]);
  });

  it('fix1: a delete outside the transaction cancels the pending joined write — the cache stays empty', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const cache = serviceOf<CacheService>(stack, CAPABILITIES.CACHE);
    let missSettled: (() => void) | undefined;
    const missDone = new Promise<void>((resolve): void => {
      missSettled = resolve;
    });
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve): void => {
      releaseGate = resolve;
    });
    // Transaction A: a joined miss whose write stays PENDING while A is open.
    const txA = db.transaction(async (): Promise<void> => {
      await cache.getOrSet('rows', async (): Promise<ReadonlyArray<User>> => [{ id: 'old' }], 60);
      missSettled?.();
      await gate; // hold A open
    });
    await missDone; // the miss ran; its write is pending (A has not committed)
    // Outside the transaction: a delete. It cancels the pending joined write.
    await cache.delete('rows');
    releaseGate?.();
    await txA; // A commits
    await settleQueue();
    // The pending joined write was cancelled: the cache stays empty, the old
    // row is never written after the delete.
    expect(await cache.get('rows')).toBeNull();
  });

  it('fix1: a set does not cancel a queued follow-up delete', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(backend, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    await cache.getOrSet('other', async (): Promise<string> => 'other-v', 60); // C0
    await cache.delete('k'); // immediate delete + C1 (the delete follow-up)
    expect(callbacks).toHaveLength(2);
    callbacks[0]?.(true); // C0: write('other') queues + starts — the drain parks on it
    callbacks[1]?.(true); // C1: the 'k' delete follow-up queues behind it — pending
    // A set for 'k' cancels a QUEUED WRITE for 'k' — there is none — and must
    // NOT remove the queued delete follow-up.
    await cache.set('k', 'new', 60);
    await settleQueue();
    // The delete follow-up survived the set and ran: the key is gone.
    expect(await cache.get('k')).toBeNull();
  });

  it('fix1: the pending map is empty after joined misses commit, roll back or are cancelled', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(backend, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    await cache.getOrSet('commit', async (): Promise<string> => 'v1', 60);
    await cache.getOrSet('rollback', async (): Promise<string> => 'v2', 60);
    await cache.getOrSet('cancel', async (): Promise<string> => 'v3', 60);
    expect(openTicketCount(backend)).toBe(3);
    callbacks[0]?.(true); // commit: the value is written, the record removed
    callbacks[1]?.(false); // rollback: the record removed
    await cache.set('cancel', 'explicit', 60); // cancel: the record removed
    await settleQueue();
    expect(openTicketCount(backend)).toBe(0);
    callbacks[2]?.(true); // fires after the cancel: dropped, nothing queued
    callbacks[3]?.(true); // the explicit set's own commit
    await settleQueue();
    expect(openTicketCount(backend)).toBe(0);
    expect(await cache.get('cancel')).toBe('explicit');
    expect(await cache.get('commit')).toBe('v1');
  });

  it('fix1: clear cancels every pending joined write — including two misses on the same key', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(backend, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // Two concurrent misses on the SAME key: the key's pending set holds both
    // records — the map groups by key and each miss adds its own record.
    await cache.getOrSet('k', async (): Promise<string> => 'v1', 60);
    await cache.getOrSet('k', async (): Promise<string> => 'v2', 60);
    expect(openTicketCount(backend)).toBe(2);
    // clear() cancels EVERY pending record — the branch that walks all keys —
    // while the transaction is open and the queue is still empty.
    await cache.clear();
    expect(openTicketCount(backend)).toBe(0);
    callbacks[0]?.(true); // both cancelled: nothing is queued
    callbacks[1]?.(true);
    await settleQueue();
    // The clear left the cache empty: neither cancelled write landed.
    expect(await cache.get('k')).toBeNull();
  });

  it('one store read per miss inside and outside a transaction, zero registrations per hit', async () => {
    const stack = await buildStack();
    const db = serviceOf<IDatabaseService>(stack, CAPABILITIES.DATABASE);
    const scope = serviceOf<ITransactionScope>(stack, CAPABILITIES.TRANSACTION_SCOPE);
    const { backend, gets } = createRecordingBackend();
    let registrations = 0;
    const swr: CacheSwrRuntime = {
      now: (): number => 1_000_000,
      uuid: (): string => 'w-fixed',
      warn: (): void => {},
      onSettled: (callback): boolean => {
        registrations += 1;
        return scope.onSettled(callback);
      },
      isOpen: (): boolean => scope.isOpen(),
      waitUntil: (promise): void => {
        stack.handed.push(promise);
      },
    };
    const cache = new CacheService(backend, 'app:', undefined, swr);
    const loader = async (): Promise<string> => 'v';

    // Outside a transaction: a miss costs exactly ONE store read — the
    // coalesced path's single read — and registers nothing.
    gets.length = 0;
    registrations = 0;
    await cache.getOrSet('outside', loader, 60);
    expect(gets).toEqual(['app:outside']);
    expect(registrations).toBe(0);

    // Inside a transaction: a miss costs exactly ONE store read — the joined
    // path's hit check — and makes its ONE registration.
    gets.length = 0;
    registrations = 0;
    await db.transaction(async (): Promise<void> => {
      await cache.getOrSet('inside', loader, 60);
    });
    expect(gets).toEqual(['app:inside']);
    expect(registrations).toBe(1);
    await Promise.all(stack.handed);

    // A HIT registers nothing — outside a transaction the coalesced path
    // serves it, inside it the joined path's hit check returns it.
    await cache.set('hit', 'stored', 60);
    gets.length = 0;
    registrations = 0;
    await cache.getOrSet('hit', loader, 60);
    expect(gets).toEqual(['app:hit']);
    expect(registrations).toBe(0);
    gets.length = 0;
    registrations = 0;
    await db.transaction(async (): Promise<void> => {
      await cache.getOrSet('hit', loader, 60);
    });
    expect(gets).toEqual(['app:hit']);
    expect(registrations).toBe(0);
  });

  it('a transaction ending between isOpen() and onSettled falls back to the coalesced path — the second read accepted there only', async () => {
    const { backend, gets } = createRecordingBackend();
    // The seam's two halves disagree: isOpen() still says open, but the
    // transaction ended before onSettled could register — the race the joined
    // path's fall-through exists for.
    const swr: CacheSwrRuntime = {
      now: (): number => 1_000_000,
      uuid: (): string => 'w-fixed',
      warn: (): void => {},
      onSettled: (): boolean => false,
      isOpen: (): boolean => true,
    };
    const cache = new CacheService(backend, 'app:', undefined, swr);
    let factoryCalls = 0;
    const value = await cache.getOrSet(
      'k',
      async (): Promise<string> => {
        factoryCalls++;
        return 'computed';
      },
      60,
    );
    expect(value).toBe('computed');
    expect(factoryCalls).toBe(1);
    // The joined path's hit check read the key, the fall-through's coalesced
    // work read it again — the ONE place the second read is accepted.
    expect(gets).toEqual(['app:k', 'app:k']);
    // The coalesced path's immediate write landed the value.
    expect(await cache.get('k')).toBe('computed');
  });

  it('a follow-up delete and clear are handed to waitUntil when they are queued', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const handed: Array<Promise<unknown>> = [];
    const callbacks: Array<(committed: boolean) => void> = [];
    const swr: CacheSwrRuntime = {
      now: (): number => 1_000_000,
      uuid: (): string => 'w-fixed',
      warn: (): void => {},
      onSettled: (callback): boolean => {
        callbacks.push(callback);
        return true;
      },
      isOpen: (): boolean => true,
      waitUntil: (promise): void => {
        handed.push(promise);
      },
    };
    const cache = new CacheService(backend, 'app:', undefined, swr);
    await cache.delete('k'); // registers the follow-up delete (callbacks[0])
    await cache.clear(); // registers the follow-up clear (callbacks[1])
    expect(callbacks).toHaveLength(2);
    // Nothing is queued yet: the settles have not fired, so waitUntil has
    // seen nothing.
    expect(handed).toHaveLength(0);
    // The settles fire: each follow-up is QUEUED and handed to waitUntil at
    // queue time — before the chain runs it to completion.
    callbacks[0]?.(true);
    callbacks[1]?.(true);
    expect(handed).toHaveLength(2);
    await settleQueue();
    // Both follow-ups ran: the delete left 'k' absent and the clear emptied
    // the store.
    expect(await cache.get('k')).toBeNull();
  });

  it('a throwing waitUntil is contained — the queued work still runs', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const swr: CacheSwrRuntime = {
      now: (): number => 1_000_000,
      uuid: (): string => 'w-fixed',
      warn: (): void => {},
      onSettled: (callback): boolean => {
        callbacks.push(callback);
        return true;
      },
      isOpen: (): boolean => true,
      // A host with no invocation to extend: every waitUntil throws.
      waitUntil: (): void => {
        throw new Error('no invocation');
      },
    };
    const cache = new CacheService(backend, 'app:', undefined, swr);
    await cache.delete('k'); // registers the follow-up delete (callbacks[0])
    // The settle fires: the follow-up is queued, its waitUntil throws — and the
    // throw stays contained, so the drain still runs the delete.
    callbacks[0]?.(true);
    await settleQueue();
    expect(await cache.get('k')).toBeNull();
  });

  it('a follow-up delete cancels a joined write that went pending after the delete — the key ends empty', async () => {
    const backend = new MemoryStore('app:', { clock: (): number => 0 });
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(backend, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // A's delete: registers the follow-up (callbacks[0]). No joined write is
    // pending for 'k' at this moment.
    await cache.delete('k');
    // B's joined miss registers a pending write AFTER A's delete — so A's
    // delete-time cancel found nothing to drop.
    await cache.getOrSet('k', async (): Promise<string> => 'old', 60); // callbacks[1]
    expect(callbacks).toHaveLength(2);
    // A commits: the follow-up delete is queued and RUNS — it cancels B's
    // still-pending write before deleting.
    callbacks[0]?.(true);
    await settleQueue();
    // B commits: its pending write was cancelled — nothing is queued.
    callbacks[1]?.(true);
    await settleQueue();
    // The key ends empty: B's old value never landed over the deletion.
    expect(await cache.get('k')).toBeNull();
  });

  it('a busy queue does not defeat the follow-up delete — the write queued behind it is dropped', async () => {
    const gated = createSetGatedStore();
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(gated.store, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // An unrelated joined miss: its commit queues a write that parks on the
    // gated store, keeping the chain BUSY through the probe.
    await cache.getOrSet('other', async (): Promise<string> => 'x', 60); // callbacks[0]
    // Transaction A updates the row and deletes 'k': the immediate delete
    // runs, and the settle registration for the follow-up is callbacks[1].
    await cache.delete('k');
    // Transaction B, still seeing the old row, misses on 'k': a pending
    // joined write (callbacks[2]).
    await cache.getOrSet('k', async (): Promise<string> => 'old', 60);
    expect(callbacks).toHaveLength(3);
    // A commits: the follow-up delete queues BEHIND the busy 'other' write.
    callbacks[0]?.(true);
    callbacks[1]?.(true);
    // B commits: its write leaves the pending map and queues BEHIND the
    // follow-up.
    callbacks[2]?.(true);
    // Release the busy write and drain the chain to the end: every parked
    // set is released until nothing is parked, so a queued write that
    // survived the follow-up really lands.
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    // The follow-up delete cancelled B's write before deleting: the key ends
    // empty, and only the unrelated write ever landed on the store.
    expect(await cache.get('k')).toBeNull();
    expect(gated.sets).toEqual([{ key: 'app:other', value: 'x' }]);
  });

  it('a busy queue does not defeat the follow-up clear — every write queued behind it is dropped', async () => {
    const gated = createSetGatedStore();
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(gated.store, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // An unrelated joined miss whose commit queues a write that parks on the
    // gated store, keeping the chain BUSY through the probe.
    await cache.getOrSet('other', async (): Promise<string> => 'x', 60); // callbacks[0]
    callbacks[0]?.(true); // write('other') starts and parks — the chain is busy
    // Transaction A clears: the immediate clear runs (the parked write is
    // running, not queued, so it survives) and the follow-up clear is
    // callbacks[1].
    await cache.clear();
    // Transaction B, still seeing the old row, misses on 'k': a pending
    // joined write (callbacks[2]).
    await cache.getOrSet('k', async (): Promise<string> => 'old', 60);
    expect(callbacks).toHaveLength(3);
    // A commits: the follow-up clear queues BEHIND the busy 'other' write.
    callbacks[1]?.(true);
    // B commits: its write leaves the pending map and queues BEHIND the
    // follow-up clear.
    callbacks[2]?.(true);
    // Release the busy write and drain the chain to the end: every parked
    // set is released until nothing is parked, so a queued write that
    // survived the follow-up clear really lands.
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    // The follow-up clear cancelled B's write before clearing: every key ends
    // empty, and only the unrelated write ever landed on the store.
    expect(await cache.get('k')).toBeNull();
    expect(gated.sets).toEqual([{ key: 'app:other', value: 'x' }]);
  });

  it('a write that registers pending after the settle is still dropped by the follow-up delete', async () => {
    const gated = createSetGatedStore();
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(gated.store, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // An unrelated joined miss whose commit queues a write that parks on the
    // gated store, keeping the chain BUSY through the probe.
    await cache.getOrSet('other', async (): Promise<string> => 'x', 60); // callbacks[0]
    callbacks[0]?.(true); // write('other') starts and parks — the chain is busy
    // Transaction A deletes 'k' and settles: no joined write is pending for
    // 'k' at either moment, so the settle-time cancel finds nothing — and the
    // follow-up delete (callbacks[1]) queues BEHIND the busy 'other' write.
    await cache.delete('k');
    callbacks[1]?.(true);
    // Transaction B, still seeing the old row, misses on 'k' AFTER A settled:
    // its pending write (callbacks[2]) registers too late for the settle-time
    // cancel — only the follow-up's run-time cancel can drop it.
    await cache.getOrSet('k', async (): Promise<string> => 'old', 60);
    expect(callbacks).toHaveLength(3);
    // B commits: its write leaves the pending map and queues BEHIND the
    // follow-up delete.
    callbacks[2]?.(true);
    // Release the busy write and drain the chain to the end: every parked
    // set is released until nothing is parked, so a queued write that
    // survived the follow-up really lands.
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    // The follow-up's run-time cancel dropped B's queued write before
    // deleting: the key ends empty, and the store never saw 'k'.
    expect(await cache.get('k')).toBeNull();
    expect(gated.sets).toEqual([{ key: 'app:other', value: 'x' }]);
  });

  it('a write that registers pending after the settle is still dropped by the follow-up clear', async () => {
    const gated = createSetGatedStore();
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(gated.store, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // An unrelated joined miss whose commit queues a write that parks on the
    // gated store, keeping the chain BUSY through the probe.
    await cache.getOrSet('other', async (): Promise<string> => 'x', 60); // callbacks[0]
    callbacks[0]?.(true); // write('other') starts and parks — the chain is busy
    // Transaction A clears and settles: no joined write is pending at either
    // moment, so the settle-time cancel finds nothing — and the follow-up
    // clear (callbacks[1]) queues BEHIND the busy 'other' write.
    await cache.clear();
    callbacks[1]?.(true);
    // Transaction B, still seeing the old row, misses on 'k' AFTER A settled:
    // its pending write (callbacks[2]) registers too late for the settle-time
    // cancel — only the follow-up's run-time cancel can drop it.
    await cache.getOrSet('k', async (): Promise<string> => 'old', 60);
    expect(callbacks).toHaveLength(3);
    // B commits: its write leaves the pending map and queues BEHIND the
    // follow-up clear.
    callbacks[2]?.(true);
    // Release the busy write and drain the chain to the end: every parked
    // set is released until nothing is parked, so a queued write that
    // survived the follow-up really lands.
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    // The follow-up's run-time cancel dropped B's queued write before
    // clearing: every key ends empty, and the store never saw 'k'.
    expect(await cache.get('k')).toBeNull();
    expect(gated.sets).toEqual([{ key: 'app:other', value: 'x' }]);
  });

  it('a joined write still pending when the follow-up delete runs is cancelled before its commit', async () => {
    const gated = createSetGatedStore();
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(gated.store, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // An unrelated joined miss whose commit queues a write that parks on the
    // gated store, keeping the chain BUSY through the probe.
    await cache.getOrSet('other', async (): Promise<string> => 'x', 60); // callbacks[0]
    callbacks[0]?.(true); // write('other') starts and parks — the chain is busy
    // Transaction A deletes 'k' and settles: no joined write is pending for
    // 'k' at either moment, so the settle-time cancel finds nothing — and the
    // follow-up delete (callbacks[1]) queues BEHIND the busy 'other' write.
    await cache.delete('k');
    callbacks[1]?.(true);
    // Transaction B, still seeing the old row, misses on 'k' AFTER A settled
    // (too late for the settle-time cancel) and STAYS PENDING — its commit
    // has not happened yet, so its write is queued nowhere either.
    await cache.getOrSet('k', async (): Promise<string> => 'old', 60); // callbacks[2]
    expect(callbacks).toHaveLength(3);
    // Release the busy write and drain: the follow-up delete RUNS while B's
    // write is still pending — its run-time pending cancel drops the record.
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    // THEN B commits: its pending write was already cancelled when the
    // follow-up ran, so the commit queues nothing. Release anything a
    // surviving write parked (a cancelled one parks nowhere) and drain.
    callbacks[2]?.(true);
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    await settleQueue();
    // The key ends empty, and the store never saw 'k'.
    expect(await cache.get('k')).toBeNull();
    expect(gated.sets).toEqual([{ key: 'app:other', value: 'x' }]);
  });

  it('a joined write still pending when the follow-up clear runs is cancelled before its commit', async () => {
    const gated = createSetGatedStore();
    const callbacks: Array<(committed: boolean) => void> = [];
    const cache = buildSeamedCache(gated.store, (callback): boolean => {
      callbacks.push(callback);
      return true;
    });
    // An unrelated joined miss whose commit queues a write that parks on the
    // gated store, keeping the chain BUSY through the probe.
    await cache.getOrSet('other', async (): Promise<string> => 'x', 60); // callbacks[0]
    callbacks[0]?.(true); // write('other') starts and parks — the chain is busy
    // Transaction A clears and settles: no joined write is pending at either
    // moment, so the settle-time cancel finds nothing — and the follow-up
    // clear (callbacks[1]) queues BEHIND the busy 'other' write.
    await cache.clear();
    callbacks[1]?.(true);
    // Transaction B, still seeing the old row, misses on 'k' AFTER A settled
    // (too late for the settle-time cancel) and STAYS PENDING — its commit
    // has not happened yet, so its write is queued nowhere either.
    await cache.getOrSet('k', async (): Promise<string> => 'old', 60); // callbacks[2]
    expect(callbacks).toHaveLength(3);
    // Release the busy write and drain: the follow-up clear RUNS while B's
    // write is still pending — its run-time pending cancel drops the record.
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    // THEN B commits: its pending write was already cancelled when the
    // follow-up ran, so the commit queues nothing. Release anything a
    // surviving write parked (a cancelled one parks nowhere) and drain.
    callbacks[2]?.(true);
    while (gated.parked() > 0) {
      gated.releaseOldest();
      await settleQueue();
    }
    await settleQueue();
    // Every key ends empty, and the store never saw 'k'.
    expect(await cache.get('k')).toBeNull();
    expect(gated.sets).toEqual([{ key: 'app:other', value: 'x' }]);
  });

  it.each([
    ['commits', ['HIT', 'run 1']],
    ['rolls back', ['HIT', 'run 2']],
    // The delete is repeated after the commit, so it ends the response of the other request too.
    ['commits after the key was deleted', ['MISS', 'run 3']],
  ])('a cached response waits for the transaction around it, which %s', async (end, next) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin(), CachePlugin()],
    });
    let runs = 0;
    const inside = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    app.middleware.add(async (ctx, next) => {
      if (ctx.request.headers.get('x-transaction') === null) return await next();
      const db = ctx.services.get(CAPABILITIES.DATABASE) as IDatabaseService;
      await db.transaction(async () => {
        await next();
        if (end.includes('deleted')) {
          const cache = ctx.services.get(CAPABILITIES.CACHE) as ICacheService;
          await cache.delete(cachedResponseKey('page'));
        }
        inside.resolve();
        await gate.promise;
        if (end === 'rolls back') throw new Error('undone');
      });
    });
    app.router.get('/page', {
      middleware: [cacheMiddleware({ key: () => 'page' })],
      handler: (ctx) => ctx.response.text(`run ${++runs}`),
    });
    await app.start();
    const get = async (headers: Record<string, string> = {}): Promise<[string, unknown]> => {
      const { headers: sent, body } = await app.inject({ method: 'GET', url: '/page', headers });
      return [new Headers(sent as HeadersInit).get('x-cache') ?? '', body];
    };
    const wrapped = get({ 'x-transaction': '1' });
    await inside.promise;
    // Not stored yet: this request runs the handler itself, and its own response is stored.
    expect(await get()).toEqual(['MISS', 'run 2']);
    gate.resolve();
    await wrapped;
    await settleQueue();
    expect(await get()).toEqual(next);
    await app.stop();
  });

  it.each(['kept', 'deleted'])(
    'a request that waits for a response from an open transaction runs its own handler: key %s',
    async (key) => {
      const app = createApplication({
        plugins: [RuntimePlugin(), DatabasePlugin(), CachePlugin()],
      });
      let runs = 0;
      const started = Promise.withResolvers<void>();
      const joined = Promise.withResolvers<void>();
      app.middleware.add(async (ctx, next) => {
        if (ctx.request.headers.get('x-transaction') === null) return await next();
        const db = ctx.services.get(CAPABILITIES.DATABASE) as IDatabaseService;
        await db.transaction(async () => {
          await next();
          throw new Error('undone');
        });
      });
      app.router.get('/page', {
        middleware: [cacheMiddleware({ key: () => 'page' })],
        handler: async (ctx) => {
          const run = ++runs;
          if (run === 1) {
            started.resolve();
            await joined.promise;
            const cache = ctx.services.get(CAPABILITIES.CACHE) as ICacheService;
            if (key === 'deleted') await cache.delete(cachedResponseKey('page'));
          }
          return ctx.response.text(`run ${run}`);
        },
      });
      await app.start();
      const first = app.inject({
        method: 'GET',
        url: '/page',
        headers: { 'x-transaction': '1' },
      });
      await started.promise;
      const second = app.inject({ method: 'GET', url: '/page' });
      await settleQueue();
      expect(runs).toBe(1);
      joined.resolve();
      expect((await second).body).toBe('run 2');
      await first;
      await app.stop();
    },
  );

  it.each([
    ['after its transaction rolled back', 'run 2'],
    ['after its transaction committed', 'run 1'],
    ['while its transaction rolls back', 'run 2'],
    ['while its transaction commits', 'run 2'],
  ])('a response whose handler ends %s', async (end, shared) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin(), CachePlugin()],
    });
    let runs = 0;
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const ending = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    const begin = MemoryAdapter.prototype.beginTransaction;
    const spy = vi.spyOn(MemoryAdapter.prototype, 'beginTransaction');
    spy.mockImplementation(async function (this: MemoryAdapter, ...args) {
      const transaction = await begin.apply(this, args);
      const held = (finish: () => Promise<void>) => async (): Promise<void> => {
        ending.resolve();
        await ended.promise;
        await finish();
      };
      return {
        ...transaction,
        commit: held(() => transaction.commit()),
        rollback: held(() => transaction.rollback()),
      };
    });
    app.middleware.add(async (ctx, next) => {
      if (ctx.request.headers.get('x-transaction') === null) return await next();
      const db = ctx.services.get(CAPABILITIES.DATABASE) as IDatabaseService;
      let handler: Promise<void> | undefined;
      const work = db.transaction(async () => {
        handler = Promise.resolve(next());
        await started.promise;
        if (end.includes('roll')) throw new Error('undone');
      });
      const done = work.catch(() => {});
      await ending.promise;
      if (end.startsWith('after')) {
        ended.resolve();
        await done;
        await settleQueue();
      }
      gate.resolve();
      await handler;
      ended.resolve();
      await done;
    });
    app.router.get('/page', {
      middleware: [cacheMiddleware({ key: () => 'page' })],
      handler: async (ctx) => {
        const run = ++runs;
        if (run === 1) {
          started.resolve();
          await gate.promise;
        }
        return ctx.response.text(`run ${run}`);
      },
    });
    await app.start();
    const first = app.inject({ method: 'GET', url: '/page', headers: { 'x-transaction': '1' } });
    await started.promise;
    const waiting = app.inject({ method: 'GET', url: '/page' });
    expect((await first).body).toBe('run 1');
    expect((await waiting).body).toBe(shared);
    expect((await app.inject({ method: 'GET', url: '/page' })).body).toBe(shared);
    await app.stop();
    spy.mockRestore();
  });

  it.each([
    ['rolls back', 'run 2'],
    ['commits', 'run 1'],
  ])('a response whose transaction %s during the lookup', async (end, next) => {
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin(), CachePlugin()],
    });
    let runs = 0;
    const looking = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    app.middleware.add(async (ctx, proceed) => {
      if (ctx.request.headers.get('x-transaction') === null) return await proceed();
      const db = ctx.services.get(CAPABILITIES.DATABASE) as IDatabaseService;
      let rest: Promise<void> | undefined;
      const work = db.transaction(async () => {
        rest = Promise.resolve(proceed());
        await looking.promise;
        if (end === 'rolls back') throw new Error('undone');
      });
      await work.catch(() => {});
      await settleQueue();
      ended.resolve();
      await rest;
    });
    app.router.get('/page', {
      middleware: [cacheMiddleware({ key: () => 'page' })],
      handler: (ctx) => ctx.response.text(`run ${++runs}`),
    });
    await app.start();
    const lookUp = vi.spyOn(MemoryStore.prototype, 'get').mockImplementationOnce(async () => {
      looking.resolve();
      await ended.promise;
      return null;
    });
    try {
      const first = await app.inject({
        method: 'GET',
        url: '/page',
        headers: { 'x-transaction': '1' },
      });
      expect(first.body).toBe('run 1');
      expect((await app.inject({ method: 'GET', url: '/page' })).body).toBe(next);
    } finally {
      lookUp.mockRestore();
      await app.stop();
    }
  });

  it.each(['bypass', 'key', 'vary'] as const)(
    'a response whose transaction rolls back during the %s callback is not stored',
    async (option) => {
      const app = createApplication({
        plugins: [RuntimePlugin(), DatabasePlugin(), CachePlugin()],
      });
      let runs = 0;
      const waiting = Promise.withResolvers<void>();
      const ended = Promise.withResolvers<void>();
      const answers = { bypass: false, key: 'page', vary: ['a'] };
      app.middleware.add(async (ctx, proceed) => {
        if (ctx.request.headers.get('x-transaction') === null) return await proceed();
        const db = ctx.services.get(CAPABILITIES.DATABASE) as IDatabaseService;
        let rest: Promise<void> | undefined;
        const work = db.transaction(async () => {
          rest = Promise.resolve(proceed());
          await waiting.promise;
          throw new Error('undone');
        });
        await work.catch(() => {});
        await settleQueue();
        ended.resolve();
        await rest;
      });
      app.router.get('/page', {
        middleware: [
          cacheMiddleware({
            [option]: async () => {
              waiting.resolve();
              await ended.promise;
              return answers[option];
            },
          }),
        ],
        handler: (ctx) => ctx.response.text(`run ${++runs}`),
      });
      await app.start();
      try {
        const first = await app.inject({
          method: 'GET',
          url: '/page',
          headers: { 'x-transaction': '1' },
        });
        expect(first.body).toBe('run 1');
        expect((await app.inject({ method: 'GET', url: '/page' })).body).toBe('run 2');
        // The second response came in no transaction, so it is stored.
        expect((await app.inject({ method: 'GET', url: '/page' })).body).toBe('run 2');
      } finally {
        await app.stop();
      }
    },
  );

  it.each([
    [undefined, [40]],
    ['accept-language', [100, 40]],
  ])('a late commit stores a response for the rest of its time: Vary %s', async (vary, ttls) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const app = createApplication({
        plugins: [RuntimePlugin(), DatabasePlugin(), CachePlugin()],
      });
      app.middleware.add(async (ctx, next) => {
        const db = ctx.services.get(CAPABILITIES.DATABASE) as IDatabaseService;
        await db.transaction(async () => {
          await next();
          vi.setSystemTime(Date.now() + 20_000);
        });
      });
      app.router.get('/page', {
        middleware: [cacheMiddleware({ key: () => 'page', ttlSeconds: 60 })],
        handler: (ctx) => {
          if (vary !== undefined) ctx.response.header('Vary', vary);
          return ctx.response.text('page');
        },
      });
      await app.start();
      const stored = vi.spyOn(MemoryStore.prototype, 'set');
      await app.inject({ method: 'GET', url: '/page' });
      // The key of a variant is a hash, which is computed on another thread.
      for (let turn = 0; turn < 500 && stored.mock.calls.length < ttls.length; turn++) {
        await settleQueue();
      }
      // One turn more, for a write that should not come.
      await settleQueue();
      const seconds = stored.mock.calls.map(([, , ttlSeconds]) => ttlSeconds);
      stored.mockRestore();
      // With `Vary` the list of names comes first and outlives its variants by a minute.
      expect(seconds).toEqual(ttls);
      await app.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a response whose time has passed by the commit does not replace a newer one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const app = createApplication({
        plugins: [RuntimePlugin(), DatabasePlugin(), CachePlugin()],
      });
      let runs = 0;
      const inside = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      app.middleware.add(async (ctx, next) => {
        if (ctx.request.headers.get('x-transaction') === null) return await next();
        const db = ctx.services.get(CAPABILITIES.DATABASE) as IDatabaseService;
        await db.transaction(async () => {
          await next();
          inside.resolve();
          await gate.promise;
        });
      });
      app.router.get('/page', {
        middleware: [cacheMiddleware({ key: () => 'page', ttlSeconds: 60 })],
        handler: (ctx) => ctx.response.text(`run ${++runs}`),
      });
      await app.start();
      const wrapped = app.inject({
        method: 'GET',
        url: '/page',
        headers: { 'x-transaction': '1' },
      });
      await inside.promise;
      vi.setSystemTime(Date.now() + 61_000);
      expect((await app.inject({ method: 'GET', url: '/page' })).body).toBe('run 2');
      gate.resolve();
      await wrapped;
      await settleQueue();
      expect((await app.inject({ method: 'GET', url: '/page' })).body).toBe('run 2');
      await app.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a configured transactionScope is a hard dependency — boot fails when nothing provides it', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), CachePlugin({ transactionScope: 'transaction-scope.orders' })],
    });
    await expect(app.start()).rejects.toThrow('transaction-scope.orders');
  });

  it('the configured scope starts once the named database provides it', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ name: 'orders' }),
        CachePlugin({ transactionScope: 'transaction-scope.orders' }),
      ],
    });
    await app.start();
    await app.stop();
  });

  it('the default cache starts with no database at all', async () => {
    const app = createApplication({ plugins: [RuntimePlugin(), CachePlugin()] });
    await app.start();
    await app.stop();
  });
});

/** One open transaction in the fake scope, the shape the real registry reads. */
interface FakeTxState {
  done: boolean;
  readonly settleListeners: ((committed: boolean) => void | Promise<void>)[];
}

/**
 * Builds a service over a gated store and a scope whose "calling context"
 * holds exactly the transaction the test names, the way the real ambient
 * context does. The store's `set` for a gated key waits until the test opens
 * it; every `set` key is recorded in call order.
 */
function buildGated(requestBound: boolean): {
  service: CacheService;
  newState: () => FakeTxState;
  inTransaction: <T>(state: FakeTxState, work: () => Promise<T>) => Promise<T>;
  written: string[];
  gates: Map<string, { promise: Promise<void>; open: () => void }>;
  handed: Promise<unknown>[];
} {
  const states: FakeTxState[] = [];
  let current: FakeTxState | undefined;
  const written: string[] = [];
  const handed: Promise<unknown>[] = [];
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
  const openTransactions = (): readonly FakeTxState[] =>
    current !== undefined && !current.done ? [current] : [];
  const onSettled = (callback: (committed: boolean) => void): boolean => {
    const open = openTransactions();
    if (open.length === 0) return false;
    let remaining = open.length;
    let committed = true;
    const waiter = (stateCommitted: boolean): void => {
      if (!stateCommitted) committed = false;
      remaining -= 1;
      if (remaining === 0) void callback(committed);
    };
    for (const state of open) state.settleListeners.push(waiter);
    return true;
  };
  const store: CacheStore = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    isReady: () => true,
    get: <T>() => Promise.resolve(null) as Promise<T | null>,
    set: (key: string): Promise<void> => {
      written.push(key);
      const held = gates.get(key);
      return held === undefined ? Promise.resolve() : held.promise;
    },
    delete: () => Promise.resolve(true),
    has: () => Promise.resolve(false),
    clear: () => Promise.resolve(),
  };
  const service = new CacheService(store, 'app:', undefined, {
    now: (): number => 0,
    uuid: (): string => 'w-fixed',
    warn: (): void => {},
    onSettled,
    isOpen: (): boolean => openTransactions().length > 0,
    openTransactions,
    waitUntil: (promise: Promise<unknown>): void => {
      handed.push(promise);
    },
    ...(requestBound ? { requestBound: true } : {}),
  });
  return {
    service,
    newState: (): FakeTxState => {
      const state: FakeTxState = { done: false, settleListeners: [] };
      states.push(state);
      return state;
    },
    // Runs `work` with the given transaction as the caller's own, the way the
    // ambient context holds exactly the caller's transactions.
    inTransaction: async <T>(state: FakeTxState, work: () => Promise<T>): Promise<T> => {
      const previous = current;
      current = state;
      try {
        return await work();
      } finally {
        current = previous;
      }
    },
    written,
    gates,
    handed,
  };
}

describe('cache transaction deferral where I/O ends with its request', () => {
  it('a write one transaction holds does not hold another transaction write', async () => {
    const built = buildGated(true);
    const first = built.newState();
    const second = built.newState();

    await built.inTransaction(first, () => built.service.set('a', 1, 60));
    await built.inTransaction(second, () => built.service.set('b', 2, 60));
    const never = Promise.withResolvers<void>();
    built.gates.set('app:a', { promise: never.promise, open: (): void => {} });
    // The first transaction commits; its write waits in the store.
    first.settleListeners.forEach((listener) => void listener(true));
    for (let n = 0; n < 20; n++) await Promise.resolve();
    expect(built.written).toEqual(['app:a']);

    // The second transaction commits: its write lands without waiting.
    second.settleListeners.forEach((listener) => void listener(true));
    for (let n = 0; n < 20; n++) await Promise.resolve();
    expect(built.written).toEqual(['app:a', 'app:b']);
    expect(built.handed.length).toBe(2);
  });

  it('on a process runtime one queue keeps the order over transactions', async () => {
    const built = buildGated(false);
    const first = built.newState();
    const second = built.newState();

    await built.inTransaction(first, () => built.service.set('a', 1, 60));
    await built.inTransaction(second, () => built.service.set('b', 2, 60));
    const hold = Promise.withResolvers<void>();
    built.gates.set('app:a', { promise: hold.promise, open: (): void => hold.resolve() });
    first.settleListeners.forEach((listener) => void listener(true));
    for (let n = 0; n < 20; n++) await Promise.resolve();
    expect(built.written).toEqual(['app:a']);

    // The second write waits behind the first piece, in the one queue.
    second.settleListeners.forEach((listener) => void listener(true));
    for (let n = 0; n < 20; n++) await Promise.resolve();
    expect(built.written).toEqual(['app:a']);
    hold.resolve();
    for (let n = 0; n < 20; n++) await Promise.resolve();
    expect(built.written).toEqual(['app:a', 'app:b']);
  });
});
