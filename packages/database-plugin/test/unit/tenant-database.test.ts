/**
 * The tenant data-store bridge's DATABASE arm, over per-tenant fake
 * adapters: isolation, LRU eviction closing the least recently used IDLE
 * service, an in-use service never closed (and an extra one staying open while
 * every service is in use), concurrent first use for one tenant building once
 * while two tenants build two that never cross, a failed build removed so the
 * next call retries with the error unchanged, `close` closing every service
 * and refusing later use, the `maxOpen`/`databases` option validation, the
 * field-level-encryption refusal, and the `withUnitOfWork` refusal.
 *
 * The per-tenant services are built by the REAL construction path
 * (`constructDatabaseService`, the one `DatabasePlugin.register` uses) over a
 * recording `'custom'` adapter, so connect, disconnect and the row store are
 * observable per tenant.
 *
 * The `onClose` callback runs after each tenant's service has closed — on
 * eviction, on `close()`, and for a build `close()` waited for — with the exact
 * options `databases(tenantId)` returned for that build; a rejection warns and
 * never propagates. Over a real kernel application, per-tenant services emit
 * through the registered data-change source, and a listener rejection rolls
 * that tenant's write back.
 *
 * @module
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type {
  DataChangeEvent,
  EntityKey,
  IAdapterTransaction,
  IApplication,
  IDataChangeSource,
  IDataSource,
  IDatabaseAdapter,
  IServiceRegistry,
  IRuntimeServices,
  ITenantUnitOfWork,
  RuntimePlatform,
  TimerHandle,
} from '@setu-ts/common';
import { CAPABILITIES, EntityNotFoundError, httpStatusHintOf } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import {
  DatabaseUnavailableError,
  InvalidQueryError,
  TenantIdRefusedError,
} from '../../src/errors.ts';
import type { DatabasePluginOptions, IDatabaseService } from '../../src/interfaces/index.ts';
import type { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';
import {
  createDatabaseTenantDataStore,
  TenantStoreStrategyUnsupportedError,
} from '../../src/tenancy/database-tenant-data-store.ts';
import { DatabasePlugin } from '../../src/plugin/database-plugin.ts';
import type { ConstructionLogger } from '../../src/plugin/database-plugin.ts';
import {
  DEFAULT_ACQUIRE_TIMEOUT_MS,
  DEFAULT_MIN_OPEN_MS,
  TenantDatabases,
} from '../../src/tenancy/tenant-databases.ts';
import { createDrizzleDatabase } from '../../src/query/drizzle-database.ts';
import { WriteStampConfigError } from '../../src/services/write-stamps.ts';
import {
  createFakeDrizzleInstance,
  createFakeDrizzleTable,
} from '../fixtures/fake-drizzle-instance.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/**
 * A recording per-tenant adapter: its own row map, connect/disconnect flags,
 * a `gate` its `findAll` waits on so a test can hold a lease open, and
 * connect/disconnect gates so a test can hold a BUILD (connect) or a service
 * CLOSE (disconnect) on a deferred promise.
 */
class RecordingDatabaseAdapter implements IDatabaseAdapter {
  readonly rows = new Map<string, Record<string, unknown>>();
  /** One `'findAll'` marker per `findAll` that reached the gate — the test's
   * deterministic signal that the lease-holding operation is inside the call. */
  readonly entered: string[] = [];
  connected = false;
  disconnected = false;
  disconnectError: Error | undefined;
  gate: Promise<void> | undefined;
  /** When set, `connect()` waits on it — the deferred that holds a BUILD. */
  connectGate: Promise<void> | undefined;
  /** When set, `connect()` REJECTS with it — a build that fails after the
   * factory returned its options. */
  connectError: Error | undefined;
  /** How many times `connect()` was entered. */
  connectAttempts = 0;
  /** How many times `disconnect()` was entered. */
  disconnectAttempts = 0;
  /** When set, `disconnect()` waits on it — the deferred that holds a CLOSE. */
  disconnectGate: Promise<void> | undefined;

  async connect(): Promise<void> {
    this.connectAttempts++;
    if (this.connectGate !== undefined) await this.connectGate;
    if (this.connectError !== undefined) throw this.connectError;
    // A connect after a disconnect is a fresh connection (a rebuilt pool),
    // so the disconnected flag does not outlive the reconnect.
    this.connected = true;
    this.disconnected = false;
  }

  async disconnect(): Promise<void> {
    this.disconnectAttempts++;
    if (this.disconnectGate !== undefined) await this.disconnectGate;
    if (this.disconnectError !== undefined) throw this.disconnectError;
    this.disconnected = true;
  }

  isReady(): boolean {
    return this.connected && !this.disconnected;
  }

  createDataSource(): IDataSource {
    return new FakeTenantDataSource(this);
  }

  // eslint-disable-next-line require-await
  async beginTransaction(): Promise<IAdapterTransaction> {
    return {
      createDataSource: (): IDataSource => new FakeTenantDataSource(this),
      async commit(): Promise<void> {},
      async rollback(): Promise<void> {},
    };
  }

  // eslint-disable-next-line require-await
  async rawQuery<T>(): Promise<T[]> {
    return [];
  }
}

/** The row store behind the tenant's repository calls. */
class FakeTenantDataSource implements IDataSource {
  constructor(private readonly adapter: RecordingDatabaseAdapter) {}

  async findAll(): Promise<Record<string, unknown>[]> {
    if (this.adapter.gate !== undefined) {
      this.adapter.entered.push('findAll');
      await this.adapter.gate;
    }
    return [...this.adapter.rows.values()];
  }

  // eslint-disable-next-line require-await
  async findById(id: EntityKey): Promise<Record<string, unknown> | null> {
    return this.adapter.rows.get(String(id)) ?? null;
  }

  // eslint-disable-next-line require-await
  async create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const row = { id: String(data['id'] ?? 'gen'), ...data };
    this.adapter.rows.set(String(row['id']), row);
    return row;
  }

  // eslint-disable-next-line require-await
  async update(
    id: EntityKey,
    data: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const existing = this.adapter.rows.get(String(id));
    if (existing === undefined) {
      throw new EntityNotFoundError("The 'Note' record does not exist.", { entity: 'Note' });
    }
    const merged = { ...existing, ...data };
    this.adapter.rows.set(String(id), merged);
    return merged;
  }

  // eslint-disable-next-line require-await
  async delete(id: EntityKey): Promise<boolean> {
    return this.adapter.rows.delete(String(id));
  }

  // eslint-disable-next-line require-await
  async count(): Promise<number> {
    return this.adapter.rows.size;
  }
}

/** The store's primary service — unused in the database arm, resolved anyway. */
function fakePrimaryService(): IDatabaseService {
  return {
    getRepository: (): never => {
      throw new Error('not used');
    },
    // eslint-disable-next-line require-await
    transaction: async (): Promise<never> => {
      throw new Error('not used');
    },
    // eslint-disable-next-line require-await
    query: async (): Promise<never[]> => {
      throw new Error('not used');
    },

    migrate: async (): Promise<void> => {},
    // eslint-disable-next-line require-await
    isHealthy: async (): Promise<boolean> => true,

    close: async (): Promise<void> => {},
  } as IDatabaseService;
}

/** The runtime the per-tenant services' timers would ride; never detached. */
function fakeRuntime(): IRuntimeServices {
  return {
    platform: (): RuntimePlatform => 'node',
    hrtime: (): number => performance.now(),
    setTimeout: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => setTimeout(fn, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>): void => clearTimeout(handle),
    env: {},
  } as unknown as IRuntimeServices;
}

/** A registry handing over the database capability, the runtime, and the logger. */
function registryWith(logger: ConstructionLogger | undefined): IServiceRegistry {
  return {
    get: (token: string): unknown => {
      if (token === CAPABILITIES.DATABASE) return fakePrimaryService();
      if (token === CAPABILITIES.RUNTIME) return fakeRuntime();
      if (token === 'logger' && logger !== undefined) return logger;
      throw new Error(`unexpected token: ${token}`);
    },
    has: (token: string): boolean =>
      token === CAPABILITIES.DATABASE ||
      token === CAPABILITIES.RUNTIME ||
      (logger !== undefined && token === 'logger'),
    register: (): void => {},
    registerFactory: (): void => {},
    getAll: (): unknown[] => [],
  } as unknown as IServiceRegistry;
}

const DATABASE_STRATEGY = {
  kind: 'database' as const,
  resolveDatabase: (tenantId: string): string => `tenant_${tenantId}`,
};

/** One `onClose` delivery: the tenant and the exact options object it received. */
interface ClosedEntry {
  readonly tenantId: string;
  readonly options: DatabasePluginOptions;
}

/**
 * The database-arm world: a store whose per-tenant services are built from
 * `adapters` (created on first use), in the database isolation mode.
 */
function databaseWorld(options?: {
  maxOpen?: number;
  /** `0` unless a test is about the minimum open time; `'default'` leaves it out. */
  minOpenMs?: number | 'default';
  logger?: ConstructionLogger;
  adapters?: Map<string, RecordingDatabaseAdapter>;
  onClose?: (tenantId: string, options: DatabasePluginOptions) => void | Promise<void>;
}): {
  store: DatabaseTenantDataStore;
  adapters: Map<string, RecordingDatabaseAdapter>;
  builds: string[];
  /** The exact options object `databases(tenantId)` returned, per tenant. */
  optionsByTenant: Map<string, DatabasePluginOptions>;
} {
  const adapters = options?.adapters ?? new Map<string, RecordingDatabaseAdapter>();
  const builds: string[] = [];
  const optionsByTenant = new Map<string, DatabasePluginOptions>();
  const databases = (tenantId: string): DatabasePluginOptions => {
    builds.push(tenantId);
    let adapter = adapters.get(tenantId);
    if (adapter === undefined) {
      adapter = new RecordingDatabaseAdapter();
      adapters.set(tenantId, adapter);
    }
    const returned: DatabasePluginOptions = { type: 'custom', adapter };
    optionsByTenant.set(tenantId, returned);
    return returned;
  };
  const store = createDatabaseTenantDataStore({
    databases,
    ...(options?.maxOpen === undefined ? {} : { maxOpen: options.maxOpen }),
    ...(options?.minOpenMs === 'default' ? {} : { minOpenMs: options?.minOpenMs ?? 0 }),
    ...(options?.onClose === undefined ? {} : { onClose: options.onClose }),
  })(registryWith(options?.logger)) as DatabaseTenantDataStore;
  store.useIsolation(DATABASE_STRATEGY);
  return { store, adapters, builds, optionsByTenant };
}

describe('tenant database arm — isolation', () => {
  it('keeps every tenant inside its own database', async () => {
    const { store, adapters } = databaseWorld();
    await store.create('a', 'Note', { id: '1', body: 'A' });
    await store.create('b', 'Note', { id: '2', body: 'B' });
    expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', body: 'A' }]);
    expect(await store.findAll('b', 'Note')).toEqual([{ id: '2', body: 'B' }]);
    // A foreign tenant's id simply does not exist in this tenant's database.
    expect(await store.findById('a', 'Note', '2')).toBeNull();
    expect(await store.findById('b', 'Note', '1')).toBeNull();
    expect(await store.update('a', 'Note', '2', { body: 'x' })).toBeNull();
    expect(adapters.get('a')?.rows.has('2')).toBe(false);
    expect(adapters.get('b')?.rows.has('1')).toBe(false);
  });

  it('runs update, delete and the conditional members on the tenant service', async () => {
    const { store, adapters } = databaseWorld();
    await store.create('a', 'Note', { id: '1', body: 'old' });
    expect(await store.update('a', 'Note', '1', { body: 'new' })).toMatchObject({ body: 'new' });
    expect(await store.delete('a', 'Note', '1')).toBe(true);
    expect(await store.delete('a', 'Note', '1')).toBe(false);
    expect(adapters.get('a')?.rows.size).toBe(0);
    // The tenant's own repository carries the conditional members; the fake
    // data source behind it does not, so the repository answers the same
    // named 'conditional-write' refusal the column arm documents.
    await expect(
      store.updateWhere('a', 'Note', '1', { version: 1 }, { body: 'new' }),
    ).rejects.toThrow(/updateWhere/);
    await expect(store.deleteWhere('a', 'Note', '1', { version: 1 })).rejects.toThrow(
      /deleteWhere/,
    );
  });
});

describe('tenant database arm — the LRU bound', () => {
  it('closes the least recently used IDLE service when the bound is exceeded', async () => {
    const { store, adapters } = databaseWorld({ maxOpen: 2 });
    await store.create('a', 'Note', { id: '1' });
    await store.create('b', 'Note', { id: '1' });
    // Re-acquiring `a` moves it to the most-recent end: `b` is now the LRU.
    await store.create('a', 'Note', { id: '2' });
    await store.create('c', 'Note', { id: '1' });
    expect(adapters.get('b')?.disconnected).toBe(true);
    expect(adapters.get('a')?.disconnected).toBe(false);
    expect(adapters.get('c')?.disconnected).toBe(false);
    // The evicted tenant builds a fresh service on its next use: the same
    // adapter reconnected, and its writes land in its own store again.
    await store.create('b', 'Note', { id: '3' });
    expect(adapters.get('b')?.connected).toBe(true);
    expect(adapters.get('b')?.disconnected).toBe(false);
    expect(adapters.get('b')?.rows.has('3')).toBe(true);
  });

  it('never closes an in-use service, and an extra one stays open while all are in use', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapterA = new RecordingDatabaseAdapter();
    const adapterB = new RecordingDatabaseAdapter();
    adapters.set('a', adapterA);
    adapters.set('b', adapterB);
    const gateA = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    adapterA.gate = gateA.promise;
    adapterB.gate = gateB.promise;
    const { store } = databaseWorld({ maxOpen: 1, adapters });
    const opA = store.findAll('a', 'Note');
    const opB = store.findAll('b', 'Note');
    // Both operations are inside their gated findAll: both leases are held,
    // and the second service stayed open past the bound because every open
    // service is in use.
    await vi.waitFor(() => expect(adapterA.entered).toContain('findAll'));
    await vi.waitFor(() => expect(adapterB.entered).toContain('findAll'));
    expect(adapterA.disconnected).toBe(false);
    expect(adapterB.disconnected).toBe(false);
    // Releasing B makes it idle; the eviction that runs on that release closes
    // it only because A is still in use past the bound — A itself is never
    // closed while a lease holds it.
    gateB.resolve();
    await opB;
    expect(adapterB.disconnected).toBe(true);
    expect(adapterA.disconnected).toBe(false);
    gateA.resolve();
    await opA;
    // A is idle now but within the bound: it stays open.
    expect(adapterA.disconnected).toBe(false);
  });

  it('warns when an evicted service fails to close, and moves on', async () => {
    const warnings: string[] = [];
    const logger: ConstructionLogger = {
      debug: (): void => {},
      warn: (message: string): void => {
        warnings.push(message);
      },
    };
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapterA = new RecordingDatabaseAdapter();
    adapterA.disconnectError = new Error('pool refused');
    adapters.set('a', adapterA);
    const { store } = databaseWorld({ maxOpen: 1, logger, adapters });
    await store.create('a', 'Note', { id: '1' });
    await store.create('b', 'Note', { id: '1' });
    expect(adapterA.disconnected).toBe(false);
    await vi.waitFor(() =>
      expect(warnings).toContain('A per-tenant database service failed to close.'),
    );
  });
});

describe('tenant database arm — building', () => {
  it('builds once for concurrent first use of one tenant, and two for two tenants that never cross', async () => {
    const { store, builds, adapters } = databaseWorld();
    await Promise.all([
      store.create('a', 'Note', { id: '1' }),
      store.create('a', 'Note', { id: '2' }),
    ]);
    expect(builds).toEqual(['a']);
    await store.create('b', 'Note', { id: '3' });
    expect(builds).toEqual(['a', 'b']);
    expect(adapters.get('a')?.rows.has('3')).toBe(false);
    expect(adapters.get('b')?.rows.has('1')).toBe(false);
  });

  it('builds once even when a first use arrives at every microtask tick of another build', async () => {
    const { store, builds } = databaseWorld();
    // One call starts the build; one more call is issued at each of the next
    // 60 microtask ticks. One of those ticks falls between the build's end and
    // the first caller's lease, the gap a second build used to start in.
    const calls: Array<Promise<unknown>> = [store.findAll('a', 'Note')];
    for (let tick = 0; tick < 60; tick++) {
      await Promise.resolve();
      calls.push(store.findAll('a', 'Note'));
    }
    await Promise.all(calls);
    expect(builds).toEqual(['a']);
  });

  it('removes a failed build so the next call retries, with the error unchanged', async () => {
    const boom = new Error('boom');
    let failed = false;
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const databases = (tenantId: string): DatabasePluginOptions => {
      if (tenantId === 'x' && !failed) {
        failed = true;
        throw boom;
      }
      let adapter = adapters.get(tenantId);
      if (adapter === undefined) {
        adapter = new RecordingDatabaseAdapter();
        adapters.set(tenantId, adapter);
      }
      return { type: 'custom', adapter };
    };
    const store = createDatabaseTenantDataStore({ databases })(
      registryWith(undefined),
    ) as DatabaseTenantDataStore;
    store.useIsolation(DATABASE_STRATEGY);
    const error = await store.create('x', 'Note', { id: '1' }).catch((caught: unknown) => caught);
    expect(error).toBe(boom);
    expect(await store.create('x', 'Note', { id: '1' })).toMatchObject({ id: '1' });
  });

  it('runs onClose when a build fails after databases() returned its options, and the retry builds again', async () => {
    const boom = new Error('connect refused');
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const builds: string[] = [];
    /** The exact options object the FIRST `databases('x')` returned. */
    const firstOptions: DatabasePluginOptions[] = [];
    const closed: ClosedEntry[] = [];
    const databases = (tenantId: string): DatabasePluginOptions => {
      builds.push(tenantId);
      let adapter = adapters.get(tenantId);
      if (adapter === undefined) {
        adapter = new RecordingDatabaseAdapter();
        adapters.set(tenantId, adapter);
      }
      const returned: DatabasePluginOptions = { type: 'custom', adapter };
      if (builds.length === 1) {
        // The build fails INSIDE construction: the adapter's connect rejects
        // — after `databases(tenantId)` returned its options.
        adapter.connectError = boom;
        firstOptions.push(returned);
      } else {
        adapter.connectError = undefined;
      }
      return returned;
    };
    const store = createDatabaseTenantDataStore({
      databases,
      onClose: (tenantId, options): void => {
        closed.push({ tenantId, options });
      },
    })(registryWith(undefined)) as DatabaseTenantDataStore;
    store.useIsolation(DATABASE_STRATEGY);
    const error = await store.create('x', 'Note', { id: '1' }).catch((caught: unknown) => caught);
    // The caller sees the original build error, unchanged.
    expect(error).toBe(boom);
    // The callback ran ONCE, with the EXACT options that build got.
    expect(closed).toHaveLength(1);
    expect(closed[0]?.tenantId).toBe('x');
    expect(closed[0]?.options).toBe(firstOptions[0]);
    // A retry builds again — and this time the connect succeeds.
    expect(await store.create('x', 'Note', { id: '1' })).toMatchObject({ id: '1' });
    expect(builds).toEqual(['x', 'x']);
  });

  it('warns when that build-failure onClose rejects, and the build error still propagates', async () => {
    const warnings: string[] = [];
    const logger: ConstructionLogger = {
      debug: (): void => {},
      warn: (message: string): void => {
        warnings.push(message);
      },
    };
    const boom = new Error('connect refused');
    const adapter = new RecordingDatabaseAdapter();
    adapter.connectError = boom;
    const store = createDatabaseTenantDataStore({
      databases: (): DatabasePluginOptions => ({ type: 'custom', adapter }),
      onClose: (): Promise<void> => Promise.reject(new Error('pool teardown failed')),
    })(registryWith(logger)) as DatabaseTenantDataStore;
    store.useIsolation(DATABASE_STRATEGY);
    const error = await store.create('x', 'Note', { id: '1' }).catch((caught: unknown) => caught);
    // The build error reaches the caller unchanged; the failing callback is
    // warned about like every other onClose failure, never propagated.
    expect(error).toBe(boom);
    expect(warnings).toContain('The onClose hook of a per-tenant database service failed.');
  });

  it("refuses field-level encryption in a tenant's options, before building", async () => {
    const adapter = new RecordingDatabaseAdapter();
    const refused = createDatabaseTenantDataStore({
      databases: (): DatabasePluginOptions => ({
        type: 'custom',
        adapter,
        encryption: { entities: {} },
      }),
    })(registryWith(undefined)) as DatabaseTenantDataStore;
    refused.useIsolation(DATABASE_STRATEGY);
    const error = await refused.create('a', 'Note', { id: '1' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('field-level encryption');
    // The refusal sits before construction: nothing was built or connected.
    expect(adapter.connected).toBe(false);
    expect(adapter.rows.size).toBe(0);
  });

  it('closes a build that finishes after close(), and refuses later use', async () => {
    const { store, adapters } = databaseWorld();
    const operation = store.create('a', 'Note', { id: '1' });
    await store.close();
    await expect(operation).rejects.toThrow('TenantDatabases is closed');
    expect(adapters.get('a')?.disconnected).toBe(true);
    await expect(store.create('a', 'Note', { id: '2' })).rejects.toThrow(
      'TenantDatabases is closed',
    );
  });
});

describe('tenant database arm — the tenant id grammar', () => {
  /**
   * Ids outside the grammar, as a JavaScript caller hands them over. The
   * table IS the contract: every entry must be refused with a
   * `TenantIdRefusedError` — the 404 the registry answers an unknown tenant
   * with — before `databases` runs and before anything is cached.
   */
  const REFUSED: ReadonlyArray<readonly [string, unknown]> = [
    ['a query fragment', 'acme?host=evil'],
    ['a path separator', 'a/b'],
    ['a space', 'a b'],
    ['an at sign', 'a@b'],
    ['the empty string', ''],
    ['129 characters', 'a'.repeat(129)],
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
  ];

  /** Ids the grammar allows; each builds its own service, once. */
  const ACCEPTED: readonly string[] = [
    'acme',
    'Acme_1',
    't-123',
    '550e8400-e29b-41d4-a716-446655440000',
    'a'.repeat(128),
  ];

  it('refuses every id outside the grammar before databases() runs or anything is cached', async () => {
    const closed: ClosedEntry[] = [];
    const { store, builds, adapters } = databaseWorld({
      onClose: (tenantId, options): void => {
        closed.push({ tenantId, options });
      },
    });
    for (const [label, id] of REFUSED) {
      const error = await store
        .create(id as string, 'Note', { id: '1' })
        .catch((caught: unknown): unknown => caught);
      expect(error, label).toBeInstanceOf(TenantIdRefusedError);
      // The named 404 error replaced the `TypeError`; a caller that still
      // branched on `TypeError` must NOT match, so the replacement is
      // asserted, not assumed.
      expect(error, label).not.toBeInstanceOf(TypeError);
    }
    // `databases` was never called for a refused id: no build, no adapter,
    // no entry, no LRU slot — and no onClose call, which only ever runs for
    // a service a build produced.
    expect(builds).toEqual([]);
    expect(adapters.size).toBe(0);
    expect(closed).toEqual([]);
    // Nothing was cached against the refused ids either: a later valid
    // lookup still builds ONCE.
    await store.create('acme', 'Note', { id: '1' });
    expect(builds).toEqual(['acme']);
    expect(adapters.get('acme')?.rows.has('1')).toBe(true);
    expect(closed).toEqual([]);
  });

  it('accepts every id the grammar allows, each building once', async () => {
    const { store, builds } = databaseWorld();
    for (const id of ACCEPTED) {
      await store.create(id, 'Note', { id: '1' });
    }
    expect(builds).toEqual(ACCEPTED);
  });

  it('names the grammar in the refusal and never the refused id', async () => {
    const { store } = databaseWorld();
    for (const [label, id] of REFUSED) {
      const error = await store
        .create(id as string, 'Note', { id: '1' })
        .catch((caught: unknown): unknown => caught);
      expect(error, label).toBeInstanceOf(TenantIdRefusedError);
      const message = (error as Error).message;
      expect(message, label).toContain('^[A-Za-z0-9_-]{1,128}$');
      for (const [, refused] of REFUSED) {
        if (typeof refused === 'string' && refused.length > 0) {
          expect(message, label).not.toContain(refused);
        }
      }
    }
  });

  it('answers a refused id 404, the registry unknown-tenant answer', async () => {
    const { store } = databaseWorld();
    for (const [label, id] of REFUSED) {
      const error = await store
        .create(id as string, 'Note', { id: '1' })
        .catch((caught: unknown): unknown => caught);
      expect(error, label).toBeInstanceOf(TenantIdRefusedError);
      // The accessor the framework reads hints with — the same one this
      // package's error-hint tests use — sees the 404, and the served fields
      // are the fixed ones: no Problem Details type (the sibling 404,
      // `EntityNotFoundError`, sets none, and `DATABASE_PROBLEM_TYPES` has
      // no 404 row), and never the refused id.
      expect(httpStatusHintOf(error), label).toEqual({
        status: 404,
        title: 'Not Found',
        detail: 'The tenant does not exist.',
      });
      const message = (error as Error).message;
      for (const [, refused] of REFUSED) {
        if (typeof refused === 'string' && refused.length > 0) {
          expect(message, label).not.toContain(refused);
        }
      }
    }
  });
});

describe('tenant database arm — close', () => {
  it('closes every open service and refuses later acquires', async () => {
    const { store, adapters } = databaseWorld();
    await store.create('a', 'Note', { id: '1' });
    await store.create('b', 'Note', { id: '1' });
    await store.close();
    expect(adapters.get('a')?.disconnected).toBe(true);
    expect(adapters.get('b')?.disconnected).toBe(true);
    await expect(store.create('c', 'Note', { id: '1' })).rejects.toThrow(Error);
    await expect(store.findAll('a', 'Note')).rejects.toThrow('TenantDatabases is closed');
  });

  it('close() waits for an in-flight build and the service close before resolving', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapter = new RecordingDatabaseAdapter();
    adapters.set('a', adapter);
    const connectGate = Promise.withResolvers<void>();
    const disconnectGate = Promise.withResolvers<void>();
    adapter.connectGate = connectGate.promise;
    adapter.disconnectGate = disconnectGate.promise;
    const { store } = databaseWorld({ adapters });
    // The first use starts the build, which is held inside the adapter's
    // connect(): the service does not exist yet when close() runs. The
    // rejection handler rides along from the start — the first use rejects
    // while the test still holds the gates, and a rejection left unhandled
    // across the waits below would taint the run.
    const operation = store.create('a', 'Note', { id: '1' });
    const operationError = operation.catch((caught: unknown): unknown => caught);
    await vi.waitFor(() => expect(adapter.connectAttempts).toBe(1));
    // Whether close() resolved while the service's close was still pending:
    // it may only resolve once that close has RAN to completion.
    let resolvedWhileServiceClosePending: boolean | undefined;
    const closing = store.close().then(() => {
      resolvedWhileServiceClosePending = !adapter.disconnected;
    });
    // Release the build: it settles and produces the service.
    connectGate.resolve();
    // The service's close begins — and is held on its own gate, so it is
    // still pending below.
    await vi.waitFor(() => expect(adapter.disconnectAttempts).toBe(1));
    disconnectGate.resolve();
    await closing;
    // close() resolved only after the service's close ran: it never resolved
    // while the produced service was still open.
    expect(resolvedWhileServiceClosePending).toBe(false);
    expect(adapter.disconnected).toBe(true);
    // The first use rejects with the same closed error later calls get.
    const firstError = await operationError;
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('TenantDatabases is closed');
    await expect(store.create('a', 'Note', { id: '2' })).rejects.toThrow(
      'TenantDatabases is closed',
    );
  });

  it('close() waits for an eviction close still in flight before resolving', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapterA = new RecordingDatabaseAdapter();
    const adapterB = new RecordingDatabaseAdapter();
    const disconnectGate = Promise.withResolvers<void>();
    adapterB.disconnectGate = disconnectGate.promise;
    const findAllGate = Promise.withResolvers<void>();
    adapterA.gate = findAllGate.promise;
    adapters.set('a', adapterA);
    adapters.set('b', adapterB);
    const closedIds: string[] = [];
    const { store } = databaseWorld({
      maxOpen: 1,
      adapters,
      onClose: (tenantId): void => {
        closedIds.push(tenantId);
      },
    });
    // A's lease is held inside its gated findAll, so B's acquire overshoots
    // the bound (every open entry is leased — the documented overshoot). B's
    // release then evicts it: its service close begins, fire-and-forget, and
    // is held on the disconnect gate. (An entry still closing counts against
    // maxOpen: an at-capacity acquire's eviction moves ahead of the build —
    // where the close is awaited, not in flight — so the overshoot path is
    // how an eviction close stays pending for close() to wait for.)
    const opA = store.findAll('a', 'Note');
    await vi.waitFor(() => expect(adapterA.entered).toContain('findAll'));
    await store.create('b', 'Note', { id: '1' });
    await vi.waitFor(() => expect(adapterB.disconnectAttempts).toBe(1));
    // Whether close() resolved while the eviction's close was still pending:
    // it may only resolve once that close — and the callback behind it —
    // has run to completion.
    let resolvedWhileEvictionPending: boolean | undefined;
    const closing = store.close().then(() => {
      resolvedWhileEvictionPending = !closedIds.includes('b');
    });
    // Give a wrongly-resolving close() every chance: macrotask ticks.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolvedWhileEvictionPending).toBeUndefined();
    disconnectGate.resolve();
    await closing;
    // close() resolved only after the eviction's close AND its callback ran.
    expect(resolvedWhileEvictionPending).toBe(false);
    expect(closedIds).toContain('b');
    expect(adapterB.disconnected).toBe(true);
    // Release A: its lease ends, the store releases it, and the operation
    // settles — the pool is closed, so nothing is evicted from it.
    findAllGate.resolve();
    await opA;
  });
});

describe('tenant database arm — the pool under churn and shutdown', () => {
  /**
   * Builds a `TenantDatabases` pool directly — the object the data store
   * drives — so a test can gate `onClose` and count the per-tenant services
   * that have been BUILT but not yet ENDED: the quantity `maxOpen` bounds.
   */
  function pool(options: {
    maxOpen: number;
    acquireTimeoutMs?: number;
    minOpenMs?: number;
    databases: (tenantId: string) => DatabasePluginOptions;
    onClose: (tenantId: string, options: DatabasePluginOptions) => void | Promise<void>;
    logger?: ConstructionLogger;
    runtime?: IRuntimeServices;
  }): TenantDatabases {
    return new TenantDatabases({
      databases: options.databases,
      maxOpen: options.maxOpen,
      acquireTimeoutMs: options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS,
      minOpenMs: options.minOpenMs ?? 0,
      runtime: options.runtime ?? createFakeRuntime(),
      logger: options.logger ?? undefined,
      hooks: undefined,
      onClose: options.onClose,
    });
  }

  it('refuses invalid tenant write stamps before connecting', async () => {
    const invalid = new RecordingDatabaseAdapter();
    const valid = new RecordingDatabaseAdapter();
    const tenants = pool({
      maxOpen: 2,
      databases: (id) => ({
        type: 'custom',
        adapter: id === 'invalid' ? invalid : valid,
        stamps: {
          entities: ['Note'],
          ...(id === 'invalid' ? { fields: { createdAt: 'stamp', updatedAt: 'stamp' } } : {}),
        },
      }),
      onClose: () => {},
    });
    try {
      await expect(tenants.acquire('invalid')).rejects.toThrow(WriteStampConfigError);
      expect(invalid.connectAttempts).toBe(0);
      const lease = await tenants.acquire('valid');
      try {
        await lease.service.getRepository('Note').create({ id: 'note' });
        expect(await lease.service.getRepository('Note').findById('note')).toMatchObject({
          id: 'note',
          createdAt: expect.any(Date),
          updatedAt: expect.any(Date),
        });
        expect(valid.connectAttempts).toBe(1);
      } finally {
        lease.release();
      }
    } finally {
      await tenants.close();
    }
  });

  it.each([false, true])(
    'disconnects a tenant adapter when service construction fails after connect (disconnect rejects: %s)',
    async (disconnectRejects) => {
      const adapter = new RecordingDatabaseAdapter();
      if (disconnectRejects) adapter.disconnectError = new Error('disconnect failed');
      const failure = new Error('ambient context failed');
      const runtime = Object.assign(createFakeRuntime(), {
        createAsyncContext: (): never => {
          throw failure;
        },
      });
      const attemptsAtClose: number[] = [];
      const warn = vi.fn();
      const tenants = pool({
        maxOpen: 1,
        databases: () => ({ type: 'custom', adapter }),
        runtime,
        logger: { debug: () => {}, warn },
        onClose: () => {
          attemptsAtClose.push(adapter.disconnectAttempts);
        },
      });
      try {
        await expect(tenants.acquire('tenant')).rejects.toBe(failure);
        expect(adapter.connectAttempts).toBe(1);
        expect(adapter.disconnectAttempts).toBe(1);
        expect(adapter.disconnected).toBe(!disconnectRejects);
        expect(attemptsAtClose).toEqual([1]);
        expect(warn).toHaveBeenCalledTimes(disconnectRejects ? 1 : 0);
      } finally {
        await tenants.close();
      }
    },
  );

  it('detaches tenant pool progress observation when construction fails after connect', async () => {
    const pgPool = Object.assign(new EventEmitter(), {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
    });
    const db = Object.assign(createFakeDrizzleInstance(), { $client: pgPool });
    const drizzleInstance = createDrizzleDatabase(db, (database, work) =>
      database.transaction(work),
    );
    const failure = new Error('ambient context failed');
    let observersAtFailure = 0;
    const runtime = Object.assign(createFakeRuntime(), {
      createAsyncContext: (): never => {
        observersAtFailure = pgPool.listenerCount('release');
        throw failure;
      },
    });
    const tenants = pool({
      maxOpen: 1,
      databases: () => ({
        type: 'drizzle',
        options: { drizzleInstance, drizzleTables: { Note: createFakeDrizzleTable('note') } },
      }),
      runtime,
      onClose: () => {},
    });
    try {
      await expect(tenants.acquire('tenant')).rejects.toBe(failure);
      expect(observersAtFailure).toBe(2);
      // The pool's shared error-reporting listener remains attached.
      expect(pgPool.listenerCount('release')).toBe(1);
    } finally {
      await tenants.close();
    }
  });

  /**
   * The fake runtime with REAL timers: the fake's `setTimeout` never fires,
   * which is right for tests that gate the wait by hand, but the wait bound
   * must actually fire, so its timer goes through the runtime seam for real.
   * Built over the fake by PROTOTYPE (never a spread): the fake's `subtle`
   * is a getter that throws, and spreading would evaluate it.
   */
  function realTimerRuntime(): IRuntimeServices {
    const base = createFakeRuntime();
    return Object.assign(Object.create(base) as IRuntimeServices, {
      setTimeout: (callback: () => void, ms: number): TimerHandle =>
        globalThis.setTimeout(callback, ms) as unknown as TimerHandle,
      clearTimeout: (handle: TimerHandle): void => {
        globalThis.clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
      },
    });
  }

  /**
   * The fake runtime with RECORDING timers: `setTimeout` never schedules —
   * it records an arm (with a manual `fire()`) — so a test can count how
   * many deadlines an acquire armed, fire exactly one of them, and check
   * which ones were cleared. Built over the fake by PROTOTYPE, never a
   * spread: the fake's `subtle` getter throws, and spreading would evaluate
   * it. `armed` holds the acquires' deadlines, the timers of `deadlineMs`; the
   * pool's own timer runs on `tick`, which moves the monotonic clock.
   */
  function recordingTimerRuntime(deadlineMs: number): {
    runtime: IRuntimeServices;
    armed: Array<{ fire(): void; fired: boolean; cleared: boolean }>;
    tick(ms: number): void;
    pending(): number;
  } {
    const base = createFakeRuntime();
    const armed: Array<{ fire(): void; fired: boolean; cleared: boolean }> = [];
    let now = 1_000;
    const own = new Set<{ due: number; callback: () => void }>();
    const runtime = Object.assign(Object.create(base) as IRuntimeServices, {
      setTimeout: (callback: () => void, ms: number): TimerHandle => {
        if (ms !== deadlineMs) {
          const timer = { due: now + ms, callback };
          own.add(timer);
          return { own: timer } as unknown as TimerHandle;
        }
        const entry = {
          fire: (): void => {
            entry.fired = true;
            callback();
          },
          fired: false,
          cleared: false,
        };
        armed.push(entry);
        return { armed: entry } as unknown as TimerHandle;
      },
      clearTimeout: (handle: TimerHandle): void => {
        const { armed: entry, own: timer } = handle as {
          armed?: { cleared: boolean };
          own?: { due: number; callback: () => void };
        };
        if (entry !== undefined) entry.cleared = true;
        if (timer !== undefined) own.delete(timer);
      },
      hrtime: (): number => now,
    });
    const tick = (ms: number): void => {
      const end = now + ms;
      for (;;) {
        const [next] = [...own].filter(({ due }) => due <= end).sort((a, b) => a.due - b.due);
        if (next === undefined) break;
        now = next.due;
        own.delete(next);
        next.callback();
      }
      now = end;
    };
    const pending = (): number =>
      own.size + armed.filter(({ fired, cleared }) => !fired && !cleared).length;
    return { runtime, armed, tick, pending };
  }

  it('an entry still closing counts against maxOpen — acquire waits for the close before building', async () => {
    let live = 0;
    let peak = 0;
    const t = pool({
      maxOpen: 1,
      databases: () => {
        // A service exists from the moment the factory built it until its
        // `onClose` has settled: the quantity the bound speaks about.
        live++;
        peak = Math.max(peak, live);
        return { type: 'custom', adapter: new RecordingDatabaseAdapter() };
      },
      onClose: async () => {
        // The close is SLOW: an acquire that does not wait for it builds the
        // next service on top of a pool that never dropped below one.
        await new Promise((resolve) => {
          globalThis.setTimeout(resolve, 20);
        });
        live--;
      },
    });
    // Five tenants acquired and released in turn: each previous service is
    // idle (its lease released) when the next tenant builds.
    for (const tenantId of ['a', 'b', 'c', 'd', 'e']) {
      const lease = await t.acquire(tenantId);
      lease.release();
    }
    // The bound held under churn: never more than ONE built-and-not-ended
    // service beyond the leases held (here: none held), because each acquire
    // waited for the previous service's close instead of building on top of
    // it. Without the wait, every build overlaps the slow close and the peak
    // climbs to five.
    expect(peak).toBe(1);
    await t.close();
  });

  it('cr-380a7280: two close() calls during a build run onClose once, and the second resolves only with the first', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapter = new RecordingDatabaseAdapter();
    const connectGate = Promise.withResolvers<void>();
    adapter.connectGate = connectGate.promise;
    adapters.set('a', adapter);
    const closed: string[] = [];
    const t = pool({
      maxOpen: 4,
      databases: () => {
        let entry = adapters.get('a');
        if (entry === undefined) {
          entry = new RecordingDatabaseAdapter();
          adapters.set('a', entry);
        }
        return { type: 'custom', adapter: entry };
      },
      onClose: (tenantId) => {
        closed.push(tenantId);
      },
    });
    // A build held inside connect(): close() runs twice while it is in flight.
    const acquiring = t.acquire('a').catch((error: unknown): unknown => error);
    await vi.waitFor(() => expect(adapter.connectAttempts).toBe(1));
    const first = t.close().then((): void => {
      expect(closed).toEqual(['a']);
    });
    const second = t.close();
    // Release the build; both closes settle through the ONE shutdown.
    connectGate.resolve();
    await Promise.all([first, second]);
    // The build's acquire found the pool closed and refused; the produced
    // service was closed — and closed, and its onClose run, exactly once.
    expect(closed).toEqual(['a']);
    expect(adapters.get('a')?.disconnected).toBe(true);
    expect(await acquiring).toBeInstanceOf(Error);
    await t.close(); // a third call joins the same settled shutdown
    expect(closed).toEqual(['a']);
  });

  it('cr-380a7280: the second close() does not resolve while the first is still closing', async () => {
    const onCloseGate = Promise.withResolvers<void>();
    let onCloseDone = false;
    const t = pool({
      maxOpen: 4,
      databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
      onClose: async () => {
        await onCloseGate.promise;
        onCloseDone = true;
      },
    });
    const lease = await t.acquire('a');
    lease.release();
    let firstDone = false;
    const first = t.close().then((): void => {
      firstDone = true;
    });
    const second = t.close();
    // The first close is held on the slow onClose. Give a second close that
    // ran its own shutdown — and had nothing left to await — every chance to
    // resolve early: macrotask ticks.
    const secondResolvedEarly = await Promise.race([
      second.then(() => true),
      new Promise<boolean>((resolve) => {
        globalThis.setTimeout(() => resolve(false), 20);
      }),
    ]);
    // It did not: the second call joined the first, which is still waiting
    // for the tenant's onClose.
    expect(secondResolvedEarly).toBe(false);
    onCloseGate.resolve();
    await Promise.all([first, second]);
    expect(firstDone).toBe(true);
    expect(onCloseDone).toBe(true);
  });

  it('cr-594702f7: a throwing warn never interrupts cleanup — close() still runs onClose and resolves', async () => {
    let onCloseRan = false;
    const t = pool({
      maxOpen: 4,
      databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
      onClose: (): void => {
        onCloseRan = true;
      },
      logger: {
        debug: (): void => {},
        warn: (): void => {
          throw new Error('logger down');
        },
      },
    });
    const lease = await t.acquire('x');
    // The tenant's service close fails AND the warn about it throws: neither
    // may stop the shutdown.
    const failing = lease.service as { close: () => Promise<void> };
    failing.close = (): Promise<void> => Promise.reject(new Error('disconnect failed'));
    lease.release();
    await expect(t.close()).resolves.toBeUndefined();
    expect(onCloseRan).toBe(true);
  });

  it('cr-594702f7: a throwing warn during a failed build never replaces the original error', async () => {
    const t = pool({
      maxOpen: 4,
      // The build refuses after the factory returned its options (the
      // per-tenant encryption refusal), the onClose hook throws, and the
      // logger throws on the warning about THAT: the acquire still carries
      // the ORIGINAL build error.
      databases: () => ({
        type: 'custom',
        adapter: new RecordingDatabaseAdapter(),
        encryption: { entities: { Secret: { fields: { body: true } } } },
      }),
      onClose: (): void => {
        throw new Error('onClose down');
      },
      logger: {
        debug: (): void => {},
        warn: (): void => {
          throw new Error('logger down');
        },
      },
    });
    await expect(t.acquire('x')).rejects.toThrow('may not carry field-level encryption');
    await t.close();
  });

  it('an acquire that waited at capacity leases the OPEN entry — one tenant never gets two services', async () => {
    // The reviewer's probe order: a waiter parked on a gated eviction close,
    // while a second acquire of the SAME tenant slips past it, builds, leases
    // and releases. When the gate opens, the waiter must lease that entry —
    // not build a second service `#lease` would overwrite, orphaning the
    // first one with no close and no onClose.
    const built: string[] = [];
    const closed: string[] = [];
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const t = pool({
      maxOpen: 2,
      databases: (tenantId) => {
        built.push(tenantId);
        return { type: 'custom', adapter: new RecordingDatabaseAdapter() };
      },
      onClose: async (tenantId) => {
        const gate = gates.get(tenantId);
        if (gate !== undefined) await gate.promise;
        closed.push(tenantId);
      },
    });
    const pGate = Promise.withResolvers<void>();
    gates.set('p', pGate);
    (await t.acquire('p')).release(); // p open idle
    const leaseL = await t.acquire('l'); // l open leased — the bound is full
    // The first `b` acquire is at capacity: it closes the idle `p` — whose
    // onClose is gated — and waits.
    const waited = t.acquire('b');
    await vi.waitFor(() => expect(built).toEqual(['p', 'l']));
    leaseL.release(); // l goes idle while the waiter is parked
    // The second `b` acquire joins the first in line: one build serves both.
    const joined = t.acquire('b');
    pGate.resolve();
    const direct = await joined;
    direct.release();
    const waitedLease = await waited;
    expect(waitedLease.service).toBe(direct.service);
    expect(built).toEqual(['p', 'l', 'b']);
    waitedLease.release();
    // Every built service is closed exactly once: `close()` reaches the one
    // open entry, and no orphan was left behind by an overwritten lease.
    await t.close();
    expect(closed).toHaveLength(3);
    expect(closed).toEqual(expect.arrayContaining(['p', 'l', 'b']));
  });

  it('builds count against maxOpen — concurrent first acquires build one at a time', async () => {
    // The reviewer's probe order: maxOpen 1, four concurrent first acquires
    // for four different tenants, no lease held between them. Counting only
    // open and closing entries, every waiter resumed the moment the seed
    // tenant's close settled and all four built at once.
    let building = 0;
    let peakBuilding = 0;
    let live = 0;
    let peak = 0;
    const t = pool({
      maxOpen: 1,
      databases: () => {
        live++;
        peak = Math.max(peak, live);
        building++;
        peakBuilding = Math.max(peakBuilding, building);
        const adapter = new RecordingDatabaseAdapter();
        adapter.connectGate = new Promise((resolve) => {
          globalThis.setTimeout(() => {
            building--;
            resolve();
          }, 5);
        });
        return { type: 'custom', adapter };
      },
      onClose: async () => {
        await new Promise((resolve) => {
          globalThis.setTimeout(resolve, 5);
        });
        live--;
      },
    });
    (await t.acquire('a')).release();
    await Promise.all(
      ['b', 'c', 'd', 'e'].map(async (tenantId) => {
        const lease = await t.acquire(tenantId);
        lease.release();
      }),
    );
    // Each waiter waited for the build of the tenant ahead of it. The next
    // build may start while that tenant still holds its lease: every open
    // service is then in use, the one case that goes past the bound.
    expect(peakBuilding).toBe(1);
    expect(peak).toBeLessThanOrEqual(2);
    await t.close();
  });

  it('an acquire still waiting at acquireTimeoutMs refuses with DatabaseUnavailableError pool-saturated, naming no tenant', async () => {
    const stuck = Promise.withResolvers<void>();
    const t = pool({
      maxOpen: 1,
      acquireTimeoutMs: 30,
      // REAL runtime timers: the bound is enforced through the runtime seam.
      runtime: realTimerRuntime(),
      databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
      onClose: async () => {
        await stuck.promise;
      },
    });
    (await t.acquire('a')).release(); // a open idle — its close will be gated
    // At capacity: the acquire closes `a` — whose onClose is stuck — and
    // waits. The bound must end the wait with the named refusal.
    // Monotonic: a wall-clock step cannot make the elapsed time look short.
    const started = performance.now();
    const error = await t.acquire('waiter').then(
      (): Error => {
        throw new Error('the acquire settled instead of timing out');
      },
      (caught: unknown): Error => caught as Error,
    );
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect((error as DatabaseUnavailableError).reason).toBe('pool-saturated');
    expect(error.message).toContain('maxOpen');
    expect(error.message).toContain('acquireTimeoutMs');
    expect(error.message).not.toContain('waiter');
    // The wait ran at least to the bound: the stuck close could not free the
    // slot, so only the timer could end it.
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    stuck.resolve();
    await t.close();
  });

  it('close() during the bounded wait refuses the waiter with the closed error', async () => {
    const disconnectGate = Promise.withResolvers<void>();
    let aEntry: RecordingDatabaseAdapter | undefined;
    const t = pool({
      maxOpen: 1,
      databases: (tenantId) => {
        const entry = new RecordingDatabaseAdapter();
        if (tenantId === 'a') {
          entry.disconnectGate = disconnectGate.promise;
          aEntry = entry;
        }
        return { type: 'custom', adapter: entry };
      },
      onClose: (): void => {},
    });
    (await t.acquire('a')).release(); // a open idle
    // The acquire starts a's close — held on the disconnect gate — and waits.
    const waiting = t.acquire('b').then(
      (lease): string => {
        lease.release();
        return 'leased';
      },
      (caught: unknown): string => (caught as Error).message,
    );
    // Hold the waiter until a's close is genuinely in flight — the adapter's
    // disconnect has been entered and is parked on its gate — then close.
    await vi.waitFor(() => expect(aEntry?.disconnectAttempts).toBe(1));
    const closing = t.close();
    disconnectGate.resolve();
    // The waiter's wait ends with a free slot, the pool is closed by then,
    // and the acquire refuses with the closed error — it builds nothing.
    expect(await waiting).toBe('TenantDatabases is closed');
    await closing;
    await expect(t.acquire('c')).rejects.toThrow('TenantDatabases is closed');
  });

  it('close() waits for an acquire-time eviction close still in flight', async () => {
    const disconnectGate = Promise.withResolvers<void>();
    const closedIds: string[] = [];
    let aEntry: RecordingDatabaseAdapter | undefined;
    const t = pool({
      maxOpen: 1,
      databases: (tenantId) => {
        const entry = new RecordingDatabaseAdapter();
        if (tenantId === 'a') {
          entry.disconnectGate = disconnectGate.promise;
          aEntry = entry;
        }
        return { type: 'custom', adapter: entry };
      },
      onClose: (tenantId) => {
        closedIds.push(tenantId);
      },
    });
    (await t.acquire('a')).release(); // a open idle
    // The acquire-time eviction: closing `a` starts here — tracked like every
    // close — and is held on the disconnect gate.
    const acquiring = t.acquire('b');
    // The refusal rides with a handler from the start: since a closed pool
    // refuses waiters at once (8d63c1465), the `close()` ten ms below rejects
    // this acquire immediately, and a rejection left unhandled until the
    // assertion at the end would taint the run.
    const acquiringError = acquiring.catch((caught: unknown): unknown => caught);
    // The eviction's close is genuinely in flight before close() arrives.
    await vi.waitFor(() => expect(aEntry?.disconnectAttempts).toBe(1));
    let resolvedWhileEvictionPending: boolean | undefined;
    const closing = t.close().then((): void => {
      resolvedWhileEvictionPending = !closedIds.includes('a');
    });
    // close() must still be waiting on the eviction: flush the microtask
    // queue — if `closing` had settled, its continuation would have run
    // within these hops. Deterministic: no timers.
    for (let hop = 0; hop < 25; hop++) await Promise.resolve();
    expect(resolvedWhileEvictionPending).toBeUndefined();
    disconnectGate.resolve();
    // close() arrived while `b` waited for capacity, so that waiter is refused.
    const refusal = await acquiringError;
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe('TenantDatabases is closed');
    await closing;
    expect(resolvedWhileEvictionPending).toBe(false);
    expect(closedIds).toEqual(['a']);
  });

  it('a closed pool refuses a waiter parked at capacity at once — the closed error, not pool-saturated', async () => {
    // A waiter parked at capacity wakes on the shutdown's notify and must
    // refuse with the CLOSED error — not park again on a signal that can
    // never resolve, and not wait for the deadline's 503.
    const neverSettling = Promise.withResolvers<void>();
    // RECORDING timers: the bound never fires on its own — only the closed
    // check can end this wait.
    const { runtime, armed } = recordingTimerRuntime(60);
    const t = pool({
      maxOpen: 1,
      acquireTimeoutMs: 60,
      runtime,
      databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
      onClose: async (tenantId) => {
        // a's close NEVER settles: the shutdown below hangs on it — which is
        // why this test does not await it until the very end.
        if (tenantId === 'a') await neverSettling.promise;
      },
    });
    const lease = await t.acquire('a');
    lease.release(); // a idle and open — its close has not started: nothing to evict yet
    // The waiter is at capacity: it starts a's close (hung) and parks.
    let refusal: string | undefined;
    const refused = t.acquire('b').then(
      (leaseB): string => {
        leaseB.release();
        return 'served';
      },
      (caught: unknown): string => {
        refusal =
          caught instanceof DatabaseUnavailableError
            ? `saturated:${caught.reason}`
            : `error:${(caught as Error).message}`;
        return refusal;
      },
    );
    // The waiter parks: its ONE deadline armed and uncleared — `a`'s acquire
    // started below the bound, so this is the only arm.
    await vi.waitFor(() => expect(armed).toHaveLength(1));
    // close() runs while the waiter is parked — and never resolves: the idle
    // entry's close hangs on its `onClose`. It is awaited only at the end.
    const closing = t.close();
    // The parked waiter wakes on the shutdown's notify, finds the pool
    // closed, and refuses AT ONCE with the closed error — not the deadline's
    // 503, and not another park.
    await vi.waitFor(() => expect(refusal).toBe('error:TenantDatabases is closed'));
    expect(await refused).toBe('error:TenantDatabases is closed');
    // A later acquire refuses the same way.
    await expect(t.acquire('c')).rejects.toThrow('TenantDatabases is closed');
    // Cleanup: release the hung close; the shutdown then completes.
    neverSettling.resolve();
    await closing;
  });

  it('a waiter at capacity is served when a leased entry is released idle — before the deadline', async () => {
    // The reviewer's probe order: three leased services over maxOpen 2, the
    // evicted one's close stuck in `onClose`, and then two leases released.
    // The releases turn entries IDLE — a capacity change — and the waiter
    // must be served from them, not refused at its deadline.
    const stuck = Promise.withResolvers<void>();
    let xCloseSettled = false;
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    // RECORDING timers: the 60 ms bound never fires on its own, so it cannot
    // race the releases on a loaded machine — a missing wake fails this test
    // by timing out its `vi.waitFor`, never by a deadline reading "refused".
    const { runtime, armed, tick } = recordingTimerRuntime(60);
    const t = pool({
      maxOpen: 2,
      acquireTimeoutMs: 60,
      runtime,
      databases: (tenantId) => {
        const entry = new RecordingDatabaseAdapter();
        adapters.set(tenantId, entry);
        return { type: 'custom', adapter: entry };
      },
      onClose: async (tenantId) => {
        if (tenantId === 'x') {
          await stuck.promise;
          xCloseSettled = true;
        }
      },
    });
    const lx = await t.acquire('x');
    const ly = await t.acquire('y');
    const lz = await t.acquire('z'); // documented overshoot: 3 open, all leased
    lx.release(); // over the bound: x's eviction close starts — and hangs
    await vi.waitFor(() => expect(adapters.get('x')?.disconnectAttempts).toBe(1));
    // The waiter parks while x's close is the only thing in flight.
    const waiter = t.acquire('w1').then(
      (lease): string => {
        lease.release();
        return 'served';
      },
      (caught: unknown): string => `refused: ${(caught as Error).message}`,
    );
    // The waiter parks: its ONE deadline armed and uncleared (z's overshoot
    // arm was cleared when z was served) — nothing else can wake it.
    await vi.waitFor(() => expect(armed.filter((entry) => !entry.cleared)).toHaveLength(1));
    // Two releases turn y and z idle: the waiter must re-evaluate, close
    // them (both fast), and take the freed slot — BEFORE its deadline.
    ly.release();
    lz.release();
    // y — the least recently used idle entry — is being closed. x's close has
    // hung for a second by then, so it no longer counts as a slot to wait for.
    await vi.waitFor(() => expect(adapters.get('y')?.disconnectAttempts).toBe(1));
    tick(1_000);
    expect(await waiter).toBe('served');
    // The wake came from the younger capacity changes, not from x's close:
    // the oldest close is still hanging.
    expect(xCloseSettled).toBe(false);
    stuck.resolve();
    await t.close();
  });

  it('a younger close settling wakes the waiter while the oldest close still hangs', async () => {
    // All three closes are IN FLIGHT before the waiter parks; the two younger
    // ones settle afterwards, one then the other. Each settle must re-evaluate
    // the waiter (the shared signal): on the old code it raced only the
    // OLDEST close — x's, the one that never settles — and timed out.
    let xSettled = false;
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    // RECORDING timers: the 60 ms bound never fires on its own — the gated
    // closes settling below are the only thing that can move the waiter.
    const { runtime, armed, tick } = recordingTimerRuntime(60);
    const t = pool({
      maxOpen: 2,
      acquireTimeoutMs: 60,
      runtime,
      databases: (tenantId) => {
        const entry = new RecordingDatabaseAdapter();
        adapters.set(tenantId, entry);
        return { type: 'custom', adapter: entry };
      },
      onClose: async (tenantId) => {
        const gate = gates.get(tenantId);
        if (gate !== undefined) await gate.promise;
        if (tenantId === 'x') xSettled = true;
      },
    });
    gates.set('x', Promise.withResolvers());
    gates.set('a', Promise.withResolvers());
    gates.set('b', Promise.withResolvers());
    const la = await t.acquire('a');
    const lx = await t.acquire('x');
    const lb = await t.acquire('b'); // documented overshoot: 3 open, all leased
    lx.release(); // x evicted: the OLDEST close starts — gated, never settles below
    la.release(); // a evicted: a YOUNGER close starts — gated
    lb.release(); // b evicted: the YOUNGEST close starts — gated
    const waiter = t.acquire('w1').then(
      (lease): string => {
        lease.release();
        return 'served';
      },
      (caught: unknown): string => `refused: ${(caught as Error).message}`,
    );
    // The waiter parks — its ONE deadline armed and uncleared (b's overshoot
    // arm was cleared when b was served) — while all three closes hang.
    await vi.waitFor(() => expect(armed.filter((entry) => !entry.cleared)).toHaveLength(1));
    // The younger closes settle — a, then b — while x still hangs.
    gates.get('a')?.resolve();
    await vi.waitFor(() => expect(adapters.get('a')?.disconnected).toBe(true));
    tick(1_000); // x has hung for a second: b is closed instead of waiting for it
    await vi.waitFor(() => expect(adapters.get('b')?.disconnectAttempts).toBe(1));
    gates.get('b')?.resolve();
    expect(await waiter).toBe('served');
    expect(xSettled).toBe(false); // the oldest close never had to settle
    gates.get('x')?.resolve();
    await t.close();
  });

  it('a younger build failing wakes the waiter while the oldest build still hangs', async () => {
    // Two builds are in flight when the waiter parks. The OLDER one hangs on
    // its connect gate; the YOUNGER one fails. The failure settles a counted
    // build out of `#building` — the waiter must re-evaluate and take the
    // freed slot, not stay parked on the older build's promise.
    const gateB = Promise.withResolvers<void>();
    const gateC = Promise.withResolvers<void>();
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    // RECORDING timers: the 60 ms bound never fires on its own — the failing
    // build below is the only thing that can wake the waiter.
    const { runtime, armed } = recordingTimerRuntime(60);
    const t = pool({
      maxOpen: 3,
      acquireTimeoutMs: 60,
      runtime,
      databases: (tenantId) => {
        const entry = new RecordingDatabaseAdapter();
        if (tenantId === 'b') {
          entry.connectGate = gateB.promise;
          entry.connectError = new Error('b connect refused');
        }
        if (tenantId === 'c') {
          entry.connectGate = gateC.promise;
          entry.connectError = new Error('c connect refused');
        }
        adapters.set(tenantId, entry);
        return { type: 'custom', adapter: entry };
      },
      onClose: (): void => {},
    });
    const la = await t.acquire('a'); // a open, leased
    const buildingB = t.acquire('b'); // build b starts — hangs on its connect
    const buildingC = t.acquire('c'); // build c starts — hangs on its connect
    // The build rejections ride with a handler from the start — a rejection
    // left unhandled across the waits below would taint the run — and are
    // asserted below, unchanged.
    const buildingBError = buildingB.catch((caught: unknown): unknown => caught);
    const buildingCError = buildingC.catch((caught: unknown): unknown => caught);
    await vi.waitFor(() => expect(adapters.get('c')?.connectAttempts).toBe(1));
    const waiter = t.acquire('w1').then(
      (lease): string => {
        lease.release();
        return 'served';
      },
      (caught: unknown): string => `refused: ${(caught as Error).message}`,
    );
    // The waiter parks: its ONE deadline armed and uncleared — the only arm,
    // a, b and c all started below the bound.
    await vi.waitFor(() => expect(armed.filter((entry) => !entry.cleared)).toHaveLength(1));
    // The YOUNGER build fails (connect refused once its gate opens). The
    // OLDER build keeps hanging.
    gateC.resolve();
    // The failure woke the waiter: it took the freed slot and is building w1.
    await vi.waitFor(() => expect(adapters.get('w1')?.connectAttempts).toBe(1));
    expect(await waiter).toBe('served');
    expect(adapters.get('b')?.connected).toBe(false);
    // Cleanup: fail the older build too, so nothing is left in flight, then
    // close the pool over the settled rows.
    gateB.resolve();
    const errorC = await buildingCError;
    expect(errorC).toBeInstanceOf(Error);
    expect((errorC as Error).message).toBe('c connect refused');
    const errorB = await buildingBError;
    expect(errorB).toBeInstanceOf(Error);
    expect((errorB as Error).message).toBe('b connect refused');
    la.release();
    await t.close();
  });

  it('the maxOpen wait deadline is armed once per acquire across wait rounds, and firing it refuses', async () => {
    // Two waiters lose the same freed slot race. The loser re-enters the
    // wait — a SECOND round — and must not re-arm: the one deadline covers
    // the whole acquire. The runtime records every arm; firing the
    // loser's single timer refuses the whole acquire.
    const { runtime, armed } = recordingTimerRuntime(5_000);
    const gateA = Promise.withResolvers<void>(); // a's onClose held
    const gateB = Promise.withResolvers<void>(); // b's connect held
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const t = pool({
      maxOpen: 1,
      acquireTimeoutMs: 5_000, // never fires on its own — the test fires it
      runtime,
      databases: (tenantId) => {
        const entry = new RecordingDatabaseAdapter();
        if (tenantId === 'b') entry.connectGate = gateB.promise;
        adapters.set(tenantId, entry);
        return { type: 'custom', adapter: entry };
      },
      onClose: async (tenantId) => {
        if (tenantId === 'a') await gateA.promise;
      },
    });
    const la = await t.acquire('a');
    la.release(); // a idle; its close — started by the first waiter — hangs
    const pb = t.acquire('b'); // waiter 1: arms its ONE timer, parks
    const pc = t.acquire('c'); // waiter 2: arms its ONE timer, parks
    await vi.waitFor(() => expect(armed.length).toBe(2));
    // Free the slot: both waiters wake; b (first in line) registers its
    // build; c re-enters the wait — ROUND 2, still on its one timer.
    gateA.resolve();
    await vi.waitFor(() => expect(adapters.get('b')?.connectAttempts).toBe(1));
    expect(armed.length).toBe(2); // b: one, c: one across its two rounds
    // Fire c's deadline: its whole acquire is refused — the pool-saturated
    // 503 — even though it already survived one round of waiting.
    armed[1]?.fire();
    await expect(pc).rejects.toBeInstanceOf(DatabaseUnavailableError);
    // b's timer was never fired and its acquire is unaffected.
    expect(armed[0]?.fired).toBe(false);
    // Cleanup: b's build settles into a lease, and close() ends everything.
    gateB.resolve();
    (await pb).release();
    await t.close();
  });

  it('a burst against a fully leased pool builds one overshoot service at a time', async () => {
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const built: string[] = [];
    const t = pool({
      maxOpen: 1,
      databases: (tenantId) => {
        built.push(tenantId);
        const adapter = new RecordingDatabaseAdapter();
        const gate = Promise.withResolvers<void>();
        gates.set(tenantId, gate);
        if (tenantId !== 'a') adapter.connectGate = gate.promise;
        return { type: 'custom', adapter };
      },
      onClose: (): void => {},
    });
    const la = await t.acquire('a'); // a open and LEASED: the pool is full
    // Two acquires in the same tick: before the fix both saw "nothing
    // building" and started two builds past maxOpen at once.
    const pb = t.acquire('b');
    const pc = t.acquire('c');
    await vi.waitFor(() => expect(built).toEqual(['a', 'b']));
    for (let hop = 0; hop < 50; hop++) await Promise.resolve();
    expect(built).toEqual(['a', 'b']); // c waits for b's build to settle
    gates.get('b')?.resolve();
    const lb = await pb;
    // b is leased now: c is the next overshoot, built after b, and served.
    await vi.waitFor(() => expect(built).toEqual(['a', 'b', 'c']));
    gates.get('c')?.resolve();
    const lc = await pc;
    lc.release();
    lb.release();
    la.release();
    await t.close();
  });

  it('a wait refused by the deadline leaves no waiter behind while the pool stays stuck', async () => {
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const { runtime, armed } = recordingTimerRuntime(5_000);
    const stuck = Promise.withResolvers<void>();
    const t = pool({
      maxOpen: 1,
      acquireTimeoutMs: 5_000,
      runtime,
      databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
      onClose: async () => {
        await stuck.promise; // the evicted close never settles: nothing notifies
      },
    });
    (await t.acquire('a')).release();
    const refs: WeakRef<object>[] = [];
    for (let index = 0; index < 20; index++) {
      const refused = t.acquire(`w${String(index)}`).catch((caught: unknown) => caught);
      await vi.waitFor(() => expect(armed.length).toBe(index + 1));
      armed[index]?.fire();
      const error = await refused;
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      refs.push(new WeakRef(error as object));
    }
    // The recording runtime keeps each fired deadline's callback, which still
    // reaches its refusal: drop those test-side references first.
    armed.length = 0;
    await new Promise((resolve) => {
      globalThis.setTimeout(resolve, 0);
    });
    gc();
    // Before the fix every refused round left a reaction on one shared,
    // never-resolved signal, and each kept its refusal reachable.
    // Every refusal but the newest (which the test's own frame may still
    // reach) must be collectable: none is held by the pool.
    const alive = refs
      .slice(0, -1)
      .map((ref, index) => (ref.deref() === undefined ? -1 : index))
      .filter((index) => index >= 0);
    expect(alive).toEqual([]);
    stuck.resolve();
    await t.close();
  });

  /** A pool on a hand-moved clock that records its builds and closes in order. */
  function clockedPool(
    options: { maxOpen: number; minOpenMs?: number },
    hooks: {
      connect?: (tenantId: string) => Promise<void> | undefined;
      onClose?: (tenantId: string) => void | Promise<void>;
      onBuild?: (tenantId: string) => void;
      logger?: ConstructionLogger;
    } = {},
  ) {
    const built: string[] = [];
    const closed: string[] = [];
    const timers = recordingTimerRuntime(30_000);
    const tenants = pool({
      minOpenMs: 100,
      ...options,
      runtime: timers.runtime,
      ...(hooks.logger === undefined ? {} : { logger: hooks.logger }),
      databases: (tenantId) => {
        built.push(tenantId);
        hooks.onBuild?.(tenantId);
        const adapter = new RecordingDatabaseAdapter();
        adapter.connectGate = hooks.connect?.(tenantId);
        return { type: 'custom', adapter };
      },
      onClose: async (tenantId) => {
        closed.push(tenantId);
        await hooks.onClose?.(tenantId);
      },
    });
    return { tenants, built, closed, ...timers };
  }

  /** Lets every settled promise run its reactions; no timer is involved. */
  const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  it('keeps a service open for minOpenMs before another tenant may take its place', async () => {
    const { tenants, built, closed, tick, pending } = clockedPool({ maxOpen: 1 });
    (await tenants.acquire('a')).release();
    const waiting = tenants.acquire('b');
    tick(99);
    await settled();
    expect(closed).toEqual([]);
    expect(built).toEqual(['a']);
    // Nothing else happens in the pool: its own timer ends the wait.
    tick(1);
    (await waiting).release();
    expect(closed).toEqual(['a']);
    expect(built).toEqual(['a', 'b']);
    await tenants.close();
    expect(pending()).toBe(0);
  });

  it('waits for the least recently used service instead of closing a more recent one', async () => {
    const { tenants, closed, tick } = clockedPool({ maxOpen: 2 });
    (await tenants.acquire('older')).release();
    tick(90);
    (await tenants.acquire('young')).release();
    (await tenants.acquire('older')).release(); // `older` is now the most recently used
    const waiting = tenants.acquire('c');
    tick(99); // `older` has been open for 189 ms, `young` for 99
    await settled();
    expect(closed).toEqual([]);
    tick(1);
    (await waiting).release();
    expect(closed).toEqual(['young']);
    await tenants.close();
  });

  it('builds past the bound when the last idle service is leased while a tenant waits', async () => {
    const { tenants, built, closed } = clockedPool({ maxOpen: 1 });
    (await tenants.acquire('a')).release();
    const waiting = tenants.acquire('b');
    const lease = await tenants.acquire('a'); // every service is in use from here
    const waited = await waiting;
    expect(built).toEqual(['a', 'b']);
    expect(closed).toEqual([]);
    waited.release();
    lease.release();
    await tenants.close();
  });

  it('returns to the bound after an overshoot, once the least recently used service is old enough', async () => {
    const { tenants, closed, tick } = clockedPool({ maxOpen: 1 });
    const a = await tenants.acquire('a');
    const b = await tenants.acquire('b');
    a.release();
    b.release();
    tick(99);
    expect(closed).toEqual([]);
    tick(1);
    await settled();
    expect(closed).toEqual(['a']);
    tick(10_000);
    await settled();
    expect(closed).toEqual(['a']);
    await tenants.close();
  });

  it('serves tenants in order of arrival, one group each, two slots at once', async () => {
    // `d` connects last, so `c` is idle again by then and nobody overshoots.
    const connected = Promise.withResolvers<void>();
    const { tenants, built, tick } = clockedPool(
      { maxOpen: 2 },
      { connect: (tenantId) => (tenantId === 'd' ? connected.promise : undefined) },
    );
    (await tenants.acquire('a')).release();
    (await tenants.acquire('b')).release();
    const order: string[] = [];
    const waits = ['c', 'd', 'e', 'c', 'f'].map(async (tenantId) => {
      const lease = await tenants.acquire(tenantId);
      order.push(tenantId);
      lease.release();
    });
    tick(100);
    await settled();
    connected.resolve();
    await settled();
    expect(built).toEqual(['a', 'b', 'c', 'd']);
    expect(order).toEqual(['c', 'c', 'd']);
    tick(100);
    await Promise.all(waits);
    expect(built).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    await tenants.close();
  });

  it('serves every tenant in line while one tenant never goes idle for long', async () => {
    const { tenants, built, tick } = clockedPool({ maxOpen: 2 });
    let hot = await tenants.acquire('hot');
    const others = Array.from({ length: 10 }, (_, index) => `t${String(index)}`);
    const waits = others.map(async (tenantId) => (await tenants.acquire(tenantId)).release());
    for (let step = 0; step < 200; step++) {
      const next = await tenants.acquire('hot');
      hot.release();
      hot = next;
      tick(10);
      await settled();
    }
    await Promise.all(waits);
    expect(built).toEqual(['hot', ...others]);
    hot.release();
    await tenants.close();
  });

  it('gives a slot to the next in line when the first tenant expires or its build fails', async () => {
    const { tenants, built, armed, tick } = clockedPool(
      { maxOpen: 1 },
      {
        connect: (tenantId) =>
          tenantId === 'c' ? Promise.reject(new Error('refused')) : undefined,
      },
    );
    (await tenants.acquire('a')).release();
    const expired = tenants.acquire('b').catch((error: unknown) => error);
    const failing = tenants.acquire('c').catch((error: unknown) => error);
    const served = tenants.acquire('d');
    armed[0]?.fire();
    expect(await expired).toMatchObject({ reason: 'pool-saturated' });
    tick(100);
    expect(await failing).toMatchObject({ message: 'refused' });
    (await served).release();
    expect(built).toEqual(['a', 'c', 'd']);
    await tenants.close();
  });

  it('keeps the slot with the tenant when its oldest waiter expires before it could build', async () => {
    const { tenants, built, armed } = clockedPool({ maxOpen: 1 });
    (await tenants.acquire('a')).release();
    const first = tenants.acquire('b').catch((error: unknown) => error);
    // Leasing the last idle service gives `b` a slot in this same step, before
    // its first waiter has resumed; the second arrives in between.
    const hold = tenants.acquire('a');
    const second = tenants.acquire('b');
    armed[0]?.fire();
    expect(await first).toBeInstanceOf(DatabaseUnavailableError);
    (await second).release();
    expect(built).toEqual(['a', 'b']);
    (await hold).release();
    await tenants.close();
  });

  it('frees the slot when the only waiter that held it expires', async () => {
    const { tenants, built, armed, pending } = clockedPool({ maxOpen: 1 });
    (await tenants.acquire('a')).release();
    const first = tenants.acquire('b').catch((error: unknown) => error);
    const next = tenants.acquire('c');
    const hold = tenants.acquire('a');
    armed[0]?.fire();
    expect(await first).toBeInstanceOf(DatabaseUnavailableError);
    (await next).release();
    expect(built).toEqual(['a', 'c']);
    (await hold).release();
    await tenants.close();
    expect(pending()).toBe(0);
  });

  it('close() refuses every waiter, one that already holds a slot included, and builds nothing', async () => {
    const { tenants, built, pending } = clockedPool({ maxOpen: 1 });
    (await tenants.acquire('a')).release();
    const waiters = ['b', 'b', 'c'].map((tenantId) =>
      tenants.acquire(tenantId).catch((error: unknown) => (error as Error).message),
    );
    const hold = tenants.acquire('a'); // `b` holds a slot from here
    const closing = tenants.close();
    expect(await Promise.all(waiters)).toEqual(Array(3).fill('TenantDatabases is closed'));
    (await hold).release();
    await closing;
    expect(built).toEqual(['a']);
    expect(pending()).toBe(0);
  });

  it("builds a tenant's service in a request for that tenant, whoever freed the slot", async () => {
    const request = new AsyncLocalStorage<string>();
    const seen: string[] = [];
    const { tenants } = clockedPool(
      { maxOpen: 1, minOpenMs: 0 },
      { onBuild: (tenantId) => seen.push(`${tenantId} in ${String(request.getStore())}`) },
    );
    const use = (tenantId: string) =>
      request.run(tenantId, async () => (await tenants.acquire(tenantId)).release());
    await use('a');
    await Promise.all(['b', 'c', 'd'].map(use));
    expect(seen).toEqual(['a in a', 'b in b', 'c in c', 'd in d']);
    await tenants.close();
  });

  it('closes another idle service when a running close has hung for a second', async () => {
    const stuck = Promise.withResolvers<void>();
    const { tenants, closed, tick } = clockedPool(
      { maxOpen: 2 },
      { onClose: (tenantId) => (tenantId === 'a' ? stuck.promise : undefined) },
    );
    (await tenants.acquire('a')).release();
    (await tenants.acquire('b')).release();
    tick(100);
    const waiting = tenants.acquire('c');
    await vi.waitFor(() => expect(closed).toEqual(['a']));
    tick(999);
    await settled();
    expect(closed).toEqual(['a']);
    tick(1);
    (await waiting).release();
    expect(closed).toEqual(['a', 'b']);
    stuck.resolve();
    await tenants.close();
  });

  it('closes no more services after two closes in a row have hung', async () => {
    const stuck = Promise.withResolvers<void>();
    const { tenants, closed, tick, armed } = clockedPool(
      { maxOpen: 4 },
      { onClose: () => stuck.promise },
    );
    for (const id of ['a', 'b', 'c', 'd']) (await tenants.acquire(id)).release();
    tick(100);
    const waiting = tenants.acquire('e');
    waiting.catch(() => undefined);
    await settled();
    const deadline = armed.at(-1);
    for (let i = 0; i < 8; i++) {
      tick(1_000);
      await settled();
    }
    expect(closed).toEqual(['a', 'b']);
    // The other two tenants are still served.
    for (const id of ['c', 'd']) (await tenants.acquire(id)).release();
    deadline?.fire();
    await expect(waiting).rejects.toThrow();
    stuck.resolve();
    await settled();
    (await tenants.acquire('f')).release();
    await tenants.close();
  });

  it('closes a service again after a while when hung closes never finish', async () => {
    const { tenants, closed, tick } = clockedPool(
      { maxOpen: 4 },
      {
        onClose: (tenantId) => (['a', 'b'].includes(tenantId) ? new Promise(() => {}) : undefined),
      },
    );
    for (const id of ['a', 'b', 'c', 'd']) (await tenants.acquire(id)).release();
    tick(100);
    const waiting = tenants.acquire('e');
    await settled();
    tick(1_000);
    await settled();
    tick(8_000);
    await settled();
    expect(closed).toEqual(['a', 'b']);
    tick(1_000);
    (await waiting).release();
    tick(100);
    // The next tenants arrive one at a time; `a` and `b` keep their two slots.
    for (const id of ['f', 'g', 'h']) {
      const lease = tenants.acquire(id);
      await settled();
      tick(2_000);
      (await lease).release();
      tick(100);
    }
    expect(closed).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('stops closing services for new tenants when no close ever finishes', async () => {
    const warnings: string[] = [];
    const logger = { warn: (message: string) => void warnings.push(message) } as ConstructionLogger;
    const { tenants, closed, tick } = clockedPool(
      { maxOpen: 8 },
      { onClose: () => new Promise(() => {}), logger },
    );
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    for (const id of ids) (await tenants.acquire(id)).release();
    tick(100);
    tenants.acquire('new').catch(() => undefined);
    for (let i = 0; i < 600; i++) {
      await settled();
      tick(1_000);
    }
    // Four hold half the slots and are replaced once more; then the pool stops.
    expect(closed).toEqual(['a', 'b', 'c', 'd', 'e']);
    // Many tenants in line do not change that.
    for (let i = 0; i < 8; i++) tenants.acquire(`more${i}`).catch(() => undefined);
    for (let i = 0; i < 100; i++) {
      await settled();
      tick(1_000);
    }
    for (const id of ['f', 'g', 'h']) (await tenants.acquire(id)).release();
    expect(closed).toHaveLength(5);
    expect([...new Set(warnings)]).toEqual([
      expect.stringContaining('5 of its closes have not finished (maxOpen 8)'),
    ]);
  });

  it('tries one close at a time after a hang, however many tenants are in line', async () => {
    const { tenants, closed, tick } = clockedPool(
      { maxOpen: 16 },
      { onClose: () => new Promise(() => {}) },
    );
    for (let i = 0; i < 16; i++) (await tenants.acquire(`t${i}`)).release();
    tick(100);
    for (let i = 0; i < 300; i++) {
      // One tenant finds the pool full at first, ten more join around the retry.
      if (i === 0 || (i >= 5 && i < 15)) tenants.acquire(`new${i}`).catch(() => undefined);
      await settled();
      tick(1_000);
    }
    expect(closed).toHaveLength(9);
  });

  it('starts no second close for tenants that join while one runs after a hang', async () => {
    const { tenants, closed, tick } = clockedPool(
      { maxOpen: 16 },
      { onClose: () => new Promise(() => {}) },
    );
    for (let i = 0; i < 16; i++) (await tenants.acquire(`t${i}`)).release();
    tick(100);
    tenants.acquire('first').catch(() => undefined);
    await settled();
    tick(1_000);
    for (let i = 0; i < 5; i++) {
      tenants.acquire(`new${i}`).catch(() => undefined);
      await settled();
      tick(100);
    }
    expect(closed).toEqual(['t0', 't1']);
  });

  it('closes nothing for a new tenant while hung closes hold every slot', async () => {
    const finish: (() => void)[] = [];
    const { tenants, closed, tick } = clockedPool(
      { maxOpen: 4 },
      { onClose: () => new Promise((resolve) => void finish.push(resolve)) },
    );
    const ids = Array.from({ length: 9 }, (_, i) => `t${i}`);
    const leases = await Promise.all(ids.map((id) => tenants.acquire(id)));
    tick(100);
    for (const lease of leases) lease.release();
    await settled();
    expect(closed).toHaveLength(5);
    // The last one finishes; the other four hold the slots.
    tick(500);
    finish[4]();
    await settled();
    tick(500);
    tenants.acquire('new').catch(() => undefined);
    await settled();
    expect(closed).toHaveLength(5);
  });

  it.each(['one by one', 'together'])(
    'returns to maxOpen while closing does not work, released %s',
    async (how) => {
      const { tenants, closed, tick } = clockedPool(
        { maxOpen: 4 },
        { onClose: () => new Promise(() => {}) },
      );
      const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
      const [first, ...others] = await Promise.all(ids.map((id) => tenants.acquire(id)));
      tick(100);
      first.release();
      await settled();
      tick(1_000);
      for (const lease of others) {
        lease.release();
        if (how === 'together') continue;
        await settled();
        tick(1_000);
        await settled();
      }
      // Six over the bound close at once; a tenant in line takes no further service.
      await settled();
      expect(closed).toHaveLength(6);
      tenants.acquire('new').catch(() => undefined);
      for (let i = 0; i < 100; i++) {
        await settled();
        tick(1_000);
      }
      expect(closed).toHaveLength(6);
    },
  );

  it('warns once a minute that closing does not work', async () => {
    const warnings: string[] = [];
    const logger = { warn: (message: string) => void warnings.push(message) } as ConstructionLogger;
    const finish: (() => void)[] = [];
    const { tenants, tick } = clockedPool(
      { maxOpen: 1 },
      { onClose: () => new Promise((resolve) => void finish.push(resolve)), logger },
    );
    for (const id of ['a', 'b', 'c', 'd']) {
      if (id === 'd') tick(60_000);
      const lease = tenants.acquire(id);
      await settled();
      tick(1_000);
      await settled();
      finish.at(-1)?.();
      (await lease).release();
      tick(100);
    }
    // Each of the three evictions held the only slot for a second.
    expect(warnings.filter((line) => line.includes('closes have not finished'))).toHaveLength(2);
  });

  it('keeps serving new tenants when a close hangs now and then', async () => {
    let closes = 0;
    let hung = 0;
    const { tenants, tick } = clockedPool(
      { maxOpen: 8 },
      {
        onClose: () => {
          if (closes++ % 10 !== 0) return undefined;
          hung++;
          return new Promise(() => {});
        },
      },
    );
    for (let i = 0; i < 64; i++) {
      const lease = tenants.acquire(`t${i}`);
      await settled();
      tick(1_000);
      await settled();
      (await lease).release();
      tick(100);
    }
    // More than half the pool hangs for good, but other closes finished in between.
    expect(hung).toBe(7);
  });

  it('replaces a hung close again once another close has finished', async () => {
    const stuck = Promise.withResolvers<void>();
    const { tenants, closed, tick } = clockedPool(
      { maxOpen: 3 },
      { onClose: (tenantId) => (['a', 'c'].includes(tenantId) ? stuck.promise : undefined) },
    );
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      const lease = tenants.acquire(id);
      for (let i = 0; i < 4; i++) {
        await settled();
        tick(1_000);
      }
      (await lease).release();
    }
    // a hung, b replaced it; c hung after b had finished, so d replaced c.
    expect(closed).toEqual(['a', 'b', 'c', 'd']);
    stuck.resolve();
    await tenants.close();
  });

  it('warns once a minute that it closes more services than maxOpen, naming no tenant', async () => {
    const warnings: string[] = [];
    const { tenants, tick } = clockedPool(
      { maxOpen: 2, minOpenMs: 0 },
      { logger: { debug: () => {}, warn: (message) => warnings.push(message) } },
    );
    const churn = async (count: number): Promise<void> => {
      for (let index = 0; index < count; index++) {
        (await tenants.acquire(`tenant-${String(index % 5)}`)).release();
        tick(10);
      }
    };
    await churn(4); // two closes: within the bound
    expect(warnings).toEqual([]);
    await churn(40);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/closed 3 services within \d+ ms.*raise maxOpen \(2\)/);
    expect(warnings[0]).not.toContain('tenant-');
    tick(60_000);
    await churn(40);
    expect(warnings).toHaveLength(2);
    await tenants.close();
  });

  it('holds its rules over random schedules', async () => {
    const overBuilt: number[] = [];
    for (let seed = 1; seed <= 150; seed++) {
      let state = seed;
      const random = (below: number): number => {
        state = (state * 48_271) % 2_147_483_647;
        return state % below;
      };
      const maxOpen = 1 + random(4);
      const minOpenMs = random(3) * 40;
      const leases = new Map<string, number>();
      const live = new Map<string, number>();
      const { tenants, built, closed, tick, pending } = clockedPool(
        { maxOpen, minOpenMs },
        {
          connect: () => {
            if (random(12) === 0) return Promise.reject(new Error('refused'));
            return random(2) === 0 ? settled() : undefined;
          },
          onBuild: (tenantId) => {
            live.set(tenantId, (live.get(tenantId) ?? 0) + 1);
            const total = [...live.values()].reduce((sum, count) => sum + count, 0);
            if (total <= maxOpen) return;
            // Past the bound only while every other service is in use. A lease is
            // counted a few reactions after the pool grants it; none ends that soon.
            void (async () => {
              for (let hop = 0; hop < 12; hop++) await Promise.resolve();
              const busy = [...leases.values()].filter((count) => count > 0).length;
              if (busy < total - 1) overBuilt.push(seed);
            })();
          },
          onClose: (tenantId) => {
            const done = (): void => void live.set(tenantId, (live.get(tenantId) ?? 0) - 1);
            return random(2) === 0 ? settled().then(done) : done();
          },
        },
      );
      const outcomes: Promise<string>[] = [];
      for (let step = 0; step < 60; step++) {
        const tenantId = `t${String(random(8))}`;
        const holdFor = 1 + random(3);
        outcomes.push(
          tenants.acquire(tenantId).then(
            async (lease) => {
              leases.set(tenantId, (leases.get(tenantId) ?? 0) + 1);
              for (let turn = 0; turn < holdFor; turn++) await settled();
              leases.set(tenantId, (leases.get(tenantId) ?? 0) - 1);
              lease.release();
              return 'served';
            },
            (error: unknown) => (error as Error).message,
          ),
        );
        if (random(3) === 0) await settled();
        tick(random(30));
      }
      // Nobody is lost: with time passing, every acquire settles.
      const all = Promise.all(outcomes);
      let finished = false;
      void all.then(() => (finished = true));
      for (let turn = 0; turn < 2_000 && !finished; turn++) {
        tick(10);
        await settled();
      }
      expect(finished, `seed ${String(seed)}`).toBe(true);
      expect((await all).filter((end) => end !== 'served' && end !== 'refused')).toEqual([]);
      await tenants.close();
      expect(closed.toSorted()).toEqual(built.toSorted());
      expect(pending()).toBe(0);
    }
    expect(overBuilt).toEqual([]);
  });

  it('the deadline timer is cleared on every exit of the acquire', async () => {
    // Four exits, one acquire each: served after waiting, refused by the
    // fired deadline, refused by close(), and the overshoot build. On every
    // one, every armed timer is cleared before the acquire settles.
    // 1. Served after waiting (the loser of round 1 is served in round 3).
    {
      const { runtime, armed } = recordingTimerRuntime(5_000);
      const gateA = Promise.withResolvers<void>();
      const t = pool({
        maxOpen: 1,
        acquireTimeoutMs: 5_000,
        runtime,
        databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
        onClose: async (tenantId) => {
          if (tenantId === 'a') await gateA.promise;
        },
      });
      const la = await t.acquire('a');
      la.release();
      const pb = t.acquire('b');
      const pc = t.acquire('c').then(
        (lease): string => {
          lease.release();
          return 'served';
        },
        (caught: unknown): string => `refused: ${(caught as Error).message}`,
      );
      await vi.waitFor(() => expect(armed.length).toBe(2));
      gateA.resolve();
      expect(await pc).toBe('served'); // served after its second round
      expect(armed.every((entry) => entry.cleared)).toBe(true);
      (await pb).release();
      await t.close();
    }
    // 2. Refused by the fired deadline: the close it watches hangs, so the
    // one deadline fires and refuses the acquire.
    {
      const { runtime, armed } = recordingTimerRuntime(5_000);
      const gateA = Promise.withResolvers<void>();
      const t = pool({
        maxOpen: 1,
        acquireTimeoutMs: 5_000,
        runtime,
        databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
        onClose: async (tenantId) => {
          if (tenantId === 'a') await gateA.promise;
        },
      });
      const la = await t.acquire('a');
      la.release();
      const refused = t.acquire('w').then(
        (): string => 'served',
        (caught: unknown): string =>
          caught instanceof DatabaseUnavailableError
            ? `refused:${caught.reason}`
            : `other: ${(caught as Error).message}`,
      );
      await vi.waitFor(() => expect(armed.length).toBe(1));
      armed[0]?.fire();
      expect(await refused).toBe('refused:pool-saturated');
      expect(armed).toHaveLength(1); // it fired, and nothing armed another
      // Cleanup: let the hanging close settle, then close the pool and wait
      // for its shutdown before the next case starts.
      gateA.resolve();
      await t.close();
    }
    // 3. Refused by close() during the wait.
    {
      const { runtime, armed } = recordingTimerRuntime(5_000);
      const disconnectGate = Promise.withResolvers<void>();
      const t = pool({
        maxOpen: 1,
        acquireTimeoutMs: 5_000,
        runtime,
        databases: (tenantId) => {
          const entry = new RecordingDatabaseAdapter();
          if (tenantId === 'a') entry.disconnectGate = disconnectGate.promise;
          return { type: 'custom', adapter: entry };
        },
        onClose: (): void => {},
      });
      const la = await t.acquire('a');
      la.release();
      const waiting = t.acquire('w').then(
        (): string => 'served',
        (caught: unknown): string => (caught as Error).message,
      );
      await vi.waitFor(() => expect(armed.length).toBe(1));
      // The close starts BEFORE the gate opens: this case is a close during
      // the wait. Its shutdown is awaited before the next case starts.
      const closing = t.close();
      disconnectGate.resolve();
      expect(await waiting).toBe('TenantDatabases is closed');
      expect(armed.every((entry) => entry.cleared)).toBe(true);
      await closing;
    }
    // 4. The overshoot build: every open entry is leased and nothing is
    // closing or building, so the acquire builds past the bound at once —
    // it never waits, so it arms no deadline at all.
    {
      const { runtime, armed } = recordingTimerRuntime(5_000);
      const t = pool({
        maxOpen: 1,
        acquireTimeoutMs: 5_000,
        runtime,
        databases: () => ({ type: 'custom', adapter: new RecordingDatabaseAdapter() }),
        onClose: (): void => {},
      });
      const la = await t.acquire('a'); // a open, LEASED — held for the wait
      const overshoot = await t.acquire('w');
      expect(armed.length).toBe(0);
      overshoot.release();
      la.release();
      await t.close();
    }
  });
});

describe('tenant database arm — minOpenMs through the factory', () => {
  it('keeps an idle service open for 100 ms unless the option says otherwise', async () => {
    const { store, adapters } = databaseWorld({ maxOpen: 1, minOpenMs: 'default' });
    const started = performance.now();
    await store.create('a', 'Note', { id: '1' });
    await store.create('b', 'Note', { id: '1' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(DEFAULT_MIN_OPEN_MS - 1);
    expect(adapters.get('a')?.disconnected).toBe(true);
    await store.close();
  });
});

describe('tenant database arm — the onClose callback', () => {
  it('calls onClose once after an eviction, with the tenant id and the exact options object', async () => {
    const closed: ClosedEntry[] = [];
    const { store, adapters, optionsByTenant } = databaseWorld({
      maxOpen: 2,
      onClose: (tenantId, options): void => {
        closed.push({ tenantId, options });
      },
    });
    await store.create('a', 'Note', { id: '1' });
    await store.create('b', 'Note', { id: '1' });
    // Re-acquiring `a` moves it to the most-recent end: `b` is now the LRU.
    await store.create('a', 'Note', { id: '2' });
    await store.create('c', 'Note', { id: '1' });
    // `b` is evicted on c's acquire: its service closes, then onClose runs.
    await vi.waitFor(() => expect(closed).toHaveLength(1));
    expect(adapters.get('b')?.disconnected).toBe(true);
    expect(closed[0]?.tenantId).toBe('b');
    expect(closed[0]?.options).toBe(optionsByTenant.get('b'));
    // The tenants that stayed open got no callback.
    expect(closed.map((entry) => entry.tenantId)).toEqual(['b']);
  });

  it('calls onClose for every open tenant on close(), after each service closed', async () => {
    const closed: ClosedEntry[] = [];
    const disconnectedAtCallback: boolean[] = [];
    const { store, adapters, optionsByTenant } = databaseWorld({
      onClose: (tenantId, options): void => {
        // The callback runs only AFTER that tenant's service closed.
        disconnectedAtCallback.push(adapters.get(tenantId)?.disconnected === true);
        closed.push({ tenantId, options });
      },
    });
    await store.create('a', 'Note', { id: '1' });
    await store.create('b', 'Note', { id: '1' });
    await store.close();
    expect(closed).toHaveLength(2);
    expect(disconnectedAtCallback).toEqual([true, true]);
    expect(closed.find((entry) => entry.tenantId === 'a')?.options).toBe(optionsByTenant.get('a'));
    expect(closed.find((entry) => entry.tenantId === 'b')?.options).toBe(optionsByTenant.get('b'));
  });

  it('does not call onClose for a service an in-use lease holds', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapterA = new RecordingDatabaseAdapter();
    const adapterB = new RecordingDatabaseAdapter();
    adapters.set('a', adapterA);
    adapters.set('b', adapterB);
    const gateA = Promise.withResolvers<void>();
    const gateB = Promise.withResolvers<void>();
    adapterA.gate = gateA.promise;
    adapterB.gate = gateB.promise;
    const closed: ClosedEntry[] = [];
    const { store, optionsByTenant } = databaseWorld({
      maxOpen: 1,
      adapters,
      onClose: (tenantId, options): void => {
        closed.push({ tenantId, options });
      },
    });
    const opA = store.findAll('a', 'Note');
    const opB = store.findAll('b', 'Note');
    await vi.waitFor(() => expect(adapterA.entered).toContain('findAll'));
    await vi.waitFor(() => expect(adapterB.entered).toContain('findAll'));
    // Both leases are held past the bound: neither service is closed and
    // neither tenant got a callback.
    expect(adapterA.disconnected).toBe(false);
    expect(adapterB.disconnected).toBe(false);
    expect(closed).toHaveLength(0);
    // Releasing B makes it idle: the eviction on that release closes it —
    // and only then does its callback run. A is still in use: untouched.
    gateB.resolve();
    await opB;
    await vi.waitFor(() => expect(closed.map((entry) => entry.tenantId)).toEqual(['b']));
    expect(adapterB.disconnected).toBe(true);
    expect(adapterA.disconnected).toBe(false);
    gateA.resolve();
    await opA;
    // A is idle now but within the bound: it stays open, still no callback.
    expect(adapterA.disconnected).toBe(false);
    expect(closed).toHaveLength(1);
    // close() closes A — and its callback runs with A's exact options.
    await store.close();
    expect(closed).toHaveLength(2);
    expect(closed.find((entry) => entry.tenantId === 'a')?.options).toBe(optionsByTenant.get('a'));
  });

  it('warns when onClose rejects, and neither later use nor close() breaks', async () => {
    const warnings: string[] = [];
    const logger: ConstructionLogger = {
      debug: (): void => {},
      warn: (message: string): void => {
        warnings.push(message);
      },
    };
    const closedIds: string[] = [];
    const { store, adapters } = databaseWorld({
      maxOpen: 1,
      logger,
      onClose: (tenantId): Promise<void> => {
        closedIds.push(tenantId);
        if (tenantId === 'a') return Promise.reject(new Error('pool teardown failed'));
        return Promise.resolve();
      },
    });
    await store.create('a', 'Note', { id: '1' });
    // Building b evicts a: a's service closes and its callback REJECTS —
    // warned, never thrown into the acquire.
    await store.create('b', 'Note', { id: '1' });
    await vi.waitFor(() =>
      expect(warnings).toContain('The onClose hook of a per-tenant database service failed.'),
    );
    expect(closedIds).toEqual(['a']);
    expect(adapters.get('a')?.disconnected).toBe(true);
    // Later use still works: a rebuilds, and evicting b runs its resolving
    // callback.
    await store.create('a', 'Note', { id: '2' });
    await vi.waitFor(() => expect(closedIds).toEqual(['a', 'b']));
    expect(adapters.get('a')?.rows.has('2')).toBe(true);
    // close() resolves even though a's callback rejects again.
    await store.close();
    expect(closedIds).toEqual(['a', 'b', 'a']);
  });

  it('calls onClose for a build close() waited for', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapter = new RecordingDatabaseAdapter();
    adapters.set('a', adapter);
    const connectGate = Promise.withResolvers<void>();
    adapter.connectGate = connectGate.promise;
    const closed: ClosedEntry[] = [];
    const { store, optionsByTenant } = databaseWorld({
      adapters,
      onClose: (tenantId, options): void => {
        closed.push({ tenantId, options });
      },
    });
    // The first use starts a build held inside connect(): close() waits for
    // it and closes the service it produces — and its callback runs there too.
    const operation = store.create('a', 'Note', { id: '1' });
    const operationError = operation.catch((caught: unknown): unknown => caught);
    await vi.waitFor(() => expect(adapter.connectAttempts).toBe(1));
    const closing = store.close();
    connectGate.resolve();
    await closing;
    expect(adapter.disconnected).toBe(true);
    expect(closed).toHaveLength(1);
    expect(closed[0]?.tenantId).toBe('a');
    expect(closed[0]?.options).toBe(optionsByTenant.get('a'));
    expect(await operationError).toBeInstanceOf(Error);
  });
});

describe('tenant database arm — data changes through the application registry', () => {
  /** A kernel app over the memory database, with the tenancy store resolved from it. */
  async function dataChangeWorld(): Promise<{
    app: IApplication;
    store: DatabaseTenantDataStore;
    source: IDataChangeSource;
  }> {
    const app = createApplication({
      plugins: [RuntimePlugin(), DatabasePlugin({ type: 'memory' })],
    });
    await app.start();
    const source = app.services.get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES);
    const store = createDatabaseTenantDataStore({
      databases: (): DatabasePluginOptions => ({ type: 'memory' }),
    })(app.services) as DatabaseTenantDataStore;
    store.useIsolation(DATABASE_STRATEGY);
    return { app, store, source };
  }

  it('a create made through a tenant store emits through the registered source', async () => {
    const { app, store, source } = await dataChangeWorld();
    try {
      const events: DataChangeEvent[] = [];
      source.subscribe({ entities: ['Note'] }, (event) => {
        events.push(event);
        return Promise.resolve();
      });
      await store.create('a', 'Note', { id: 'n1', body: 'A' });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ entity: 'Note', operation: 'create', id: 'n1' });
      expect(events[0]?.after).toMatchObject({ id: 'n1', body: 'A' });
      expect(await store.findById('a', 'Note', 'n1')).toMatchObject({ body: 'A' });
      // Another tenant's write emits through the SAME registry.
      await store.create('b', 'Note', { id: 'n2', body: 'B' });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ entity: 'Note', operation: 'create', id: 'n2' });
      // The two tenants stay apart: each write landed in its own database.
      expect(await store.findById('a', 'Note', 'n2')).toBeNull();
    } finally {
      await store.close();
      await app.stop();
    }
  });

  it('a listener rejection rolls back that tenant write', async () => {
    const { app, store, source } = await dataChangeWorld();
    try {
      const listenerError = new Error('listener failed');
      const off = source.subscribe({ entities: ['Note'] }, () => Promise.reject(listenerError));
      await expect(store.create('a', 'Note', { id: 'n1', body: 'A' })).rejects.toBe(listenerError);
      // The rolled-back write is not in the tenant's database…
      expect(await store.findById('a', 'Note', 'n1')).toBeNull();
      // …and with the listener gone, the same tenant's store writes again.
      off();
      await store.create('a', 'Note', { id: 'n2', body: 'B' });
      expect(await store.findById('a', 'Note', 'n2')).toMatchObject({ body: 'B' });
    } finally {
      await store.close();
      await app.stop();
    }
  });
});

describe('tenant database arm — option validation and refusals', () => {
  const databases = (): DatabasePluginOptions => ({ type: 'memory' });

  it('throws RangeError when maxOpen is not an integer >= 1', () => {
    for (const maxOpen of [0, 1.5, NaN, -1, Infinity]) {
      expect(() => createDatabaseTenantDataStore({ databases, maxOpen })).toThrow(RangeError);
    }
  });

  it('throws RangeError when acquireTimeoutMs is not an integer from 1 to 2147483647', () => {
    for (const acquireTimeoutMs of [0, 1.5, NaN, -1, Infinity, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
      expect(() => createDatabaseTenantDataStore({ databases, acquireTimeoutMs })).toThrow(
        RangeError,
      );
    }
    // The timer's own ceiling is accepted: the deadline can be armed for it.
    expect(() =>
      createDatabaseTenantDataStore({ databases, acquireTimeoutMs: 2147483647 }),
    ).not.toThrow();
  });

  it('throws TypeError when acquireTimeoutMs is given without databases', () => {
    expect(() => createDatabaseTenantDataStore({ minOpenMs: 100 })).toThrow(
      /minOpenMs.*databases option/,
    );
    for (const minOpenMs of [-1, 1.5, Number.NaN, 2147483648]) {
      expect(() => createDatabaseTenantDataStore({ databases, minOpenMs })).toThrow(RangeError);
    }
    for (const minOpenMs of [0, 2147483647]) {
      expect(() => createDatabaseTenantDataStore({ databases, minOpenMs })).not.toThrow();
    }
    expect(() => createDatabaseTenantDataStore({ acquireTimeoutMs: 1000 })).toThrow(TypeError);
    expect(() => createDatabaseTenantDataStore({ acquireTimeoutMs: 1000 })).toThrow(
      /databases option/,
    );
  });

  it('throws TypeError when maxOpen is given without databases', () => {
    expect(() => createDatabaseTenantDataStore({ maxOpen: 2 })).toThrow(TypeError);
    expect(() => createDatabaseTenantDataStore({ maxOpen: 2 })).toThrow(/databases option/);
  });

  it('throws TypeError when onClose is given without databases', () => {
    expect(() => createDatabaseTenantDataStore({ onClose: (): void => {} })).toThrow(TypeError);
    expect(() => createDatabaseTenantDataStore({ onClose: (): void => {} })).toThrow(
      /databases option/,
    );
  });

  it('throws TypeError when onClose is not a function', () => {
    // @ts-expect-error — a JavaScript caller can pass a non-function.
    expect(() => createDatabaseTenantDataStore({ databases, onClose: 42 })).toThrow(TypeError);
  });

  it('refuses the database strategy without the databases option, naming it', () => {
    const store = createDatabaseTenantDataStore()(
      registryWith(undefined),
    ) as DatabaseTenantDataStore;
    expect(() => store.useIsolation(DATABASE_STRATEGY)).toThrow(
      TenantStoreStrategyUnsupportedError,
    );
    expect(() => store.useIsolation(DATABASE_STRATEGY)).toThrow(/databases/);
  });

  it('refuses the column strategy beside the databases option', () => {
    const store = createDatabaseTenantDataStore({ databases })(
      registryWith(undefined),
    ) as DatabaseTenantDataStore;
    expect(() =>
      store.useIsolation({ kind: 'column', getTenantColumn: (): string => 'tenant_id' }),
    ).toThrow(TenantStoreStrategyUnsupportedError);
  });

  it('refuses data that is not an object of fields before a tenant database is built', async () => {
    const { store, builds } = databaseWorld();
    for (const call of [
      () => store.create('a', 'Note', 'name' as never),
      () => store.update('a', 'Note', '1', 'name' as never),
      () => store.updateWhere('a', 'Note', '1', { version: 1 }, 'name' as never),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(InvalidQueryError);
    }
    expect(builds).toEqual([]);
  });

  it('serves the schema strategy as the database arm when databases is given', async () => {
    const { store, builds, adapters } = databaseWorld();
    // Re-adopt: the schema strategy with the databases option is the database
    // arm — one client per tenant schema (how Prisma serves schemas).
    store.useIsolation({ kind: 'schema', resolveSchema: (tenantId: string): string => tenantId });
    await store.create('a', 'Note', { id: '1' });
    expect(builds).toEqual(['a']);
    expect(adapters.get('a')?.rows.has('1')).toBe(true);
  });

  it('refuses withUnitOfWork in the database arm, and for a view outlived by the mode switch', async () => {
    const { store } = databaseWorld();
    const unitOfWork: ITenantUnitOfWork = { getRepository: (): Record<string, unknown> => ({}) };
    expect(() => store.withUnitOfWork(unitOfWork)).toThrow(TenantStoreStrategyUnsupportedError);
    expect(() => store.withUnitOfWork(unitOfWork)).toThrow(
      /a unit of work spans one database; use the tenant's own service/,
    );

    // A view created while the store was in the column arm, then switched to
    // the database arm: the view's operations refuse rather than silently
    // ignoring the unit of work.
    const switched = createDatabaseTenantDataStore({ databases })(
      registryWith(undefined),
    ) as DatabaseTenantDataStore;
    const view = switched.withUnitOfWork(unitOfWork);
    switched.useIsolation(DATABASE_STRATEGY);
    await expect(view.findAll('a', 'Note')).rejects.toBeInstanceOf(
      TenantStoreStrategyUnsupportedError,
    );
  });
});

describe('tenant database arm — the request-bound hand-over', () => {
  /** Flushes pending microtasks so started builds and closes reach their hand-over. */
  async function settle(): Promise<void> {
    for (let n = 0; n < 20; n++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  /** The registry whose runtime collects every promise handed to `waitUntil`. */
  function registryWithHandover(logger: ConstructionLogger | undefined): {
    services: IServiceRegistry;
    handed: Promise<unknown>[];
  } {
    const handed: Promise<unknown>[] = [];
    const services = {
      get: (token: string): unknown => {
        if (token === CAPABILITIES.DATABASE) return fakePrimaryService();
        if (token === CAPABILITIES.RUNTIME) {
          return Object.assign(fakeRuntime(), {
            waitUntil: (promise: Promise<unknown>): void => {
              handed.push(promise);
            },
          });
        }
        if (token === 'logger' && logger !== undefined) return logger;
        throw new Error(`unexpected token: ${token}`);
      },
      has: (token: string): boolean =>
        token === CAPABILITIES.DATABASE ||
        token === CAPABILITIES.RUNTIME ||
        (logger !== undefined && token === 'logger'),
      register: (): void => {},
      registerFactory: (): void => {},
      getAll: (): unknown[] => [],
    } as unknown as IServiceRegistry;
    return { services, handed };
  }

  function worldWithHandover(): {
    store: DatabaseTenantDataStore;
    adapters: Map<string, RecordingDatabaseAdapter>;
    handed: Promise<unknown>[];
  } {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const { services, handed } = registryWithHandover(undefined);
    const store = createDatabaseTenantDataStore({
      databases: (tenantId) => {
        let adapter = adapters.get(tenantId);
        if (adapter === undefined) {
          adapter = new RecordingDatabaseAdapter();
          adapters.set(tenantId, adapter);
        }
        return { type: 'custom', adapter };
      },
      maxOpen: 4,
      minOpenMs: 0,
    })(services) as DatabaseTenantDataStore;
    store.useIsolation(DATABASE_STRATEGY);
    return { store, adapters, handed };
  }

  it('hands the whole lease, operation and release over, and it settles once the slot is free', async () => {
    const { store, adapters, handed } = worldWithHandover();
    const adapter = new RecordingDatabaseAdapter();
    adapters.set('a', adapter);
    const gate = Promise.withResolvers<void>();
    adapter.gate = gate.promise;

    const operation = store.findAll('a', 'Note');
    await settle();
    // One hand-over for the first build, one for the run itself.
    expect(handed.length).toBe(2);
    let settled = false;
    const run = handed[handed.length - 1]!;
    void run.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // The operation is inside the lease: the slot is not free yet.
    expect(adapter.entered).toEqual(['findAll']);
    await settle();
    expect(settled).toBe(false);

    gate.resolve();
    const rows = await operation;
    expect(rows).toEqual([]);
    await settle();
    expect(settled).toBe(true);
    expect(adapter.disconnectAttempts).toBe(0);
  });

  it('a failing operation rejects the caller with the same error, and the handed promise settles', async () => {
    const { store, adapters, handed } = worldWithHandover();
    const adapter = new RecordingDatabaseAdapter();
    adapters.set('a', adapter);

    const failure = store.updateWhere('a', 'Note', '1', { version: 1 }, { body: 'x' });
    await expect(failure).rejects.toThrow('updateWhere');
    await settle();
    // One hand-over for the first build, one for the run itself.
    expect(handed.length).toBe(2);
    let outcome: unknown;
    void handed[1]!.then(
      () => {
        outcome = 'resolved';
      },
      (reason: unknown) => {
        outcome = reason;
      },
    );
    await settle();
    expect(outcome).toBe('resolved');
    // The release ran: the lease is back and the next operation reuses the service.
    await store.findAll('a', 'Note');
    expect(adapters.get('a')!.connectAttempts).toBe(1);
  });

  it('a background close is handed over and settles once the close has', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const first = new RecordingDatabaseAdapter();
    adapters.set('a', first);
    const { services, handed } = registryWithHandover(undefined);
    const store = createDatabaseTenantDataStore({
      databases: (tenantId) => {
        let adapter = adapters.get(tenantId);
        if (adapter === undefined) {
          adapter = new RecordingDatabaseAdapter();
          adapters.set(tenantId, adapter);
        }
        return { type: 'custom', adapter };
      },
      maxOpen: 1,
      minOpenMs: 0,
    })(services) as DatabaseTenantDataStore;
    store.useIsolation(DATABASE_STRATEGY);

    const held = await store.findAll('a', 'Note');
    // Acquiring another tenant at the bound evicts the idle one; the acquire
    // itself waits behind the gated close, so it is not awaited here.
    const closing = Promise.withResolvers<void>();
    first.disconnectGate = closing.promise;
    const next = store.findAll('b', 'Note');
    await settle();

    // Two hand-overs for the first operation (build, run), one per background
    // close, one per following build.
    expect(handed.length).toBe(4);
    let settled = false;
    void handed[2]!.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    expect(first.disconnectAttempts).toBe(1);
    await settle();
    expect(settled).toBe(false);
    closing.resolve();
    await settle();
    expect(settled).toBe(true);
    expect(first.disconnected).toBe(true);
    await next;
    void held;
  });

  it('a waitUntil that throws changes nothing', async () => {
    const adapters = new Map<string, RecordingDatabaseAdapter>();
    const adapter = new RecordingDatabaseAdapter();
    adapters.set('a', adapter);
    const services = {
      get: (token: string): unknown => {
        if (token === CAPABILITIES.DATABASE) return fakePrimaryService();
        if (token === CAPABILITIES.RUNTIME) {
          return Object.assign(fakeRuntime(), {
            waitUntil: (): void => {
              throw new Error('no request to extend');
            },
          });
        }
        throw new Error(`unexpected token: ${token}`);
      },
      has: (token: string): boolean =>
        token === CAPABILITIES.DATABASE || token === CAPABILITIES.RUNTIME,
      register: (): void => {},
      registerFactory: (): void => {},
      getAll: (): unknown[] => [],
    } as unknown as IServiceRegistry;
    const store = createDatabaseTenantDataStore({
      databases: (tenantId) => {
        let known = adapters.get(tenantId);
        if (known === undefined) {
          known = new RecordingDatabaseAdapter();
          adapters.set(tenantId, known);
        }
        return { type: 'custom', adapter: known };
      },
      maxOpen: 4,
      minOpenMs: 0,
    })(services) as DatabaseTenantDataStore;
    store.useIsolation(DATABASE_STRATEGY);
    await store.create('a', 'Note', { id: '1', body: 'A' });
    expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', body: 'A' }]);
  });

  it('without waitUntil every operation works as before', async () => {
    const { store, adapters } = databaseWorld();
    await store.create('a', 'Note', { id: '1', body: 'A' });
    expect(await store.findAll('a', 'Note')).toEqual([{ id: '1', body: 'A' }]);
    expect(adapters.get('a')!.connectAttempts).toBe(1);
  });

  it('leaves no unhandled rejection behind', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { store, handed } = worldWithHandover();
      await expect(
        store.updateWhere('a', 'Note', '1', { version: 1 }, { body: 'x' }),
      ).rejects.toThrow('updateWhere');
      for (const promise of handed) {
        void promise.then(
          () => {},
          () => {},
        );
      }
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('the pool hands the build and its settle step over, and it settles once the build has', async () => {
    const handed: Promise<unknown>[] = [];
    const runtime = Object.assign(fakeRuntime(), {
      waitUntil: (promise: Promise<unknown>): void => {
        handed.push(promise);
      },
    });
    const adapter = new RecordingDatabaseAdapter();
    const build = Promise.withResolvers<void>();
    adapter.connectGate = build.promise;
    const tenants = new TenantDatabases({
      databases: () => ({ type: 'custom', adapter }),
      maxOpen: 1,
      acquireTimeoutMs: DEFAULT_ACQUIRE_TIMEOUT_MS,
      minOpenMs: 0,
      runtime,
      logger: undefined,
      hooks: undefined,
      onClose: () => {},
    });
    try {
      const acquire = tenants.acquire('t');
      await settle();
      expect(handed.length).toBe(1);
      let settled = false;
      void handed[0]!.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await settle();
      expect(settled).toBe(false);
      build.resolve();
      const lease = await acquire;
      lease.release();
      await settle();
      expect(settled).toBe(true);
    } finally {
      await tenants.close();
    }
  });

  it('a failed build rejects the caller with the same error, and the handed promise settles', async () => {
    const handed: Promise<unknown>[] = [];
    const runtime = Object.assign(fakeRuntime(), {
      waitUntil: (promise: Promise<unknown>): void => {
        handed.push(promise);
      },
    });
    const failure = new Error('connect refused');
    const adapter = new RecordingDatabaseAdapter();
    adapter.connectError = failure;
    const tenants = new TenantDatabases({
      databases: () => ({ type: 'custom', adapter }),
      maxOpen: 1,
      acquireTimeoutMs: DEFAULT_ACQUIRE_TIMEOUT_MS,
      minOpenMs: 0,
      runtime,
      logger: undefined,
      hooks: undefined,
      onClose: () => {},
    });
    try {
      await expect(tenants.acquire('t')).rejects.toBe(failure);
      expect(handed.length).toBe(1);
      let outcome: unknown;
      void handed[0]!.then(
        () => {
          outcome = 'resolved';
        },
        (reason: unknown) => {
          outcome = reason;
        },
      );
      await settle();
      expect(outcome).toBe('resolved');
    } finally {
      await tenants.close();
    }
  });
});

describe('tenant database pool — a request that waits for another request', () => {
  /** A pool of one slot whose connects wait for the test, and the timers it still has. */
  function pool(platform: RuntimePlatform) {
    const pending = new Map<unknown, () => void>();
    const base = fakeRuntime();
    const runtime = Object.assign(base, {
      platform: () => platform,
      setTimeout: (callback: () => void, ms: number): TimerHandle => {
        const handle = setTimeout(() => {
          pending.delete(handle);
          callback();
        }, ms) as unknown as TimerHandle;
        pending.set(handle, callback);
        return handle;
      },
      clearTimeout: (handle: TimerHandle): void => {
        pending.delete(handle);
        clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
      },
    });
    const connect = Promise.withResolvers<void>();
    /** Lets the database of tenant `b` open. */
    const late = Promise.withResolvers<void>();
    const databases = new TenantDatabases({
      databases: (tenantId) => {
        const adapter = new RecordingDatabaseAdapter();
        const open = adapter.connect.bind(adapter);
        adapter.connect = async () => {
          await (tenantId === 'b' ? late : connect).promise;
          await open();
        };
        return { type: 'custom', adapter };
      },
      maxOpen: 1,
      acquireTimeoutMs: 30,
      minOpenMs: 0,
      runtime,
      logger: undefined,
      hooks: undefined,
      onClose: undefined,
    });
    /** The timers that still wait: a wait for a slot has one, and so has a held request. */
    const timers = (): number => pending.size;
    /** Fires one pending timer now, counted in the order they were set. */
    const fire = (index: number): void => {
      const [handle, callback] = [...pending][index]!;
      runtime.clearTimeout(handle as TimerHandle);
      callback();
    };
    return { databases, connect, late, timers, fire };
  }

  it.each([
    ['cloudflare-workers', 1],
    ['node', 0],
  ] as const)('on %s the second request gets the database and held %i timer', async (on, count) => {
    const { databases, connect, timers } = pool(on);
    const first = databases.acquire('a');
    expect(timers()).toBe(0);
    const second = databases.acquire('a');
    expect(timers()).toBe(count);
    connect.resolve();
    expect((await second).service).toBe((await first).service);
    expect(timers()).toBe(0);
    await databases.close();
  });

  it('ends the hold when the build fails', async () => {
    const { databases, connect, timers } = pool('cloudflare-workers');
    const both = Promise.allSettled([databases.acquire('a'), databases.acquire('a')]);
    expect(timers()).toBe(1);
    connect.reject(new Error('no such database'));
    expect((await both).map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    expect(timers()).toBe(0);
    await databases.close();
  });

  it('refuses as a full pool when the wait for a slot runs out', async () => {
    const { databases, connect, timers } = pool('cloudflare-workers');
    const first = databases.acquire('a');
    const other = databases.acquire('b');
    expect(timers()).toBe(2);
    // The database of `b` never got a slot, so this one is the full pool.
    await expect(other).rejects.toMatchObject({ reason: 'pool-saturated' });
    expect(timers()).toBe(0);
    connect.resolve();
    (await first).release();
    await databases.close();
  });

  it('ends the wait with a 503 when the database does not open in time', async () => {
    const { databases, connect, timers } = pool('cloudflare-workers');
    // Nobody reads the first outcome: its request is gone.
    void databases.acquire('a').catch(() => undefined);
    const waiting = databases.acquire('a');
    const error: unknown = await waiting.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect(error).toMatchObject({ reason: 'unreachable' });
    expect((error as Error).message).toContain('acquireTimeoutMs (30 ms)');
    expect((error as Error).message).not.toContain('maxOpen');
    expect(httpStatusHintOf(error)).toMatchObject({
      status: 503,
      detail: 'The database is temporarily unavailable.',
    });
    expect(timers()).toBe(0);
    // Once it is open, the next request gets it.
    connect.resolve();
    (await databases.acquire('a')).release();
    await databases.close();
  });

  it('counts the wait for a slot in the same limit', async () => {
    vi.useFakeTimers();
    try {
      const { databases, connect, late } = pool('cloudflare-workers');
      const first = databases.acquire('a');
      const opening = databases.acquire('b');
      let refused: unknown;
      void databases.acquire('b').catch((reason: unknown) => {
        refused = reason;
      });
      await vi.advanceTimersByTimeAsync(20);
      connect.resolve();
      (await first).release();
      await vi.advanceTimersByTimeAsync(9);
      expect(refused).toBeUndefined();
      // 30 ms of waiting, although `b` has been opening for only 10 ms.
      await vi.advanceTimersByTimeAsync(1);
      expect(refused).toMatchObject({
        reason: 'unreachable',
        message:
          'This request waited acquireTimeoutMs (30 ms) for a tenant database that another request is opening, including any wait for a slot.',
      });
      late.resolve();
      (await opening).release();
      await databases.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the limit when a slot comes free between the two timers of a request', async () => {
    vi.useFakeTimers();
    try {
      const { databases, connect, late, timers, fire } = pool('cloudflare-workers');
      const first = databases.acquire('a');
      const opening = databases.acquire('b');
      let refused: unknown;
      void databases.acquire('b').catch((reason: unknown) => {
        refused = reason;
      });
      // Two for each request of `b`. Only the first one of the second request fires here.
      expect(timers()).toBe(4);
      fire(2);
      // Now the slot comes free, and the older request opens the database.
      connect.resolve();
      (await first).release();
      await vi.advanceTimersByTimeAsync(30);
      expect(refused).toMatchObject({ reason: 'pool-saturated' });
      late.resolve();
      (await opening).release();
      expect(timers()).toBe(0);
      await databases.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not end the request that opens the database itself', async () => {
    vi.useFakeTimers();
    try {
      const { databases, connect, late } = pool('cloudflare-workers');
      const first = databases.acquire('a');
      const opening = databases.acquire('b');
      const waiting = databases.acquire('b').catch((reason: unknown) => reason);
      await vi.advanceTimersByTimeAsync(10);
      // `a` gives its slot up, so the first request of `b` opens the database from here on.
      connect.resolve();
      (await first).release();
      await vi.advanceTimersByTimeAsync(20);
      expect(await waiting).toMatchObject({ reason: 'unreachable' });
      await vi.advanceTimersByTimeAsync(30);
      late.resolve();
      (await opening).release();
      await databases.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('has no limit on node, where the opening always goes on', async () => {
    const { databases, connect } = pool('node');
    const first = databases.acquire('a');
    const second = databases.acquire('a');
    await new Promise((resolve) => setTimeout(resolve, 60));
    connect.resolve();
    expect((await second).service).toBe((await first).service);
    await databases.close();
  });

  it('ends the hold when the pool closes', async () => {
    const { databases, connect, timers } = pool('cloudflare-workers');
    const outcomes = Promise.allSettled([databases.acquire('a'), databases.acquire('b')]);
    expect(timers()).toBe(2);
    const closed = databases.close();
    connect.resolve();
    await closed;
    expect((await outcomes)[1]!.status).toBe('rejected');
    expect(timers()).toBe(0);
  });
});
