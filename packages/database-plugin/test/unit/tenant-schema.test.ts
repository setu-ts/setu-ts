/**
 * The tenant data-store bridge's SCHEMA arm (M148), over recording fakes:
 * `SET LOCAL search_path TO "<schema>"` is the FIRST statement of each tenant
 * transaction and runs through the transaction handle (never the pool), a
 * second operation for the same schema on one unit of work issues nothing, a
 * second tenant on one unit of work is refused and runs nothing, a schema name
 * failing the grammar is refused before any statement, a non-Drizzle service is
 * refused at `useIsolation`, a Drizzle transaction without the statement member
 * (a non-PostgreSQL dialect) is refused at the first statement, and no tenant
 * column is stamped, filtered or checked.
 *
 * The store-level cases run the REAL `DatabaseService` and the REAL
 * `UnitOfWork` over a recording fake Drizzle adapter, so the statement travels
 * store → `runTransactionStatement` → unit of work → transaction handle exactly
 * as it does in production; the adapter-level cases run the REAL
 * `DrizzleAdapter` over a fake Drizzle instance to pin the member's attachment
 * rule.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { SQL } from 'drizzle-orm';
import type {
  EntityKey,
  IAdapterTransaction,
  IDataSource,
  IDatabaseAdapter,
  ITenantUnitOfWork,
  NormalizedQuery,
  WritePrecondition,
} from '@setu-ts/common';
import { createDrizzleDatabase, DatabaseService } from '../../src/index.ts';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import {
  DatabaseTenantDataStore,
  TenantStoreStrategyUnsupportedError,
} from '../../src/tenancy/database-tenant-data-store.ts';
import { TenantSchemaConflictError } from '../../src/errors.ts';
import {
  runTransactionStatement,
  TRANSACTION_STATEMENT,
  type TransactionStatementProvider,
} from '../../src/query/transaction-statement.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

/** One recorded data-source call. */
interface RecordedCall {
  readonly method: string;
  readonly arg: unknown;
}

/**
 * A recording `IDataSource` over a row map, keyed by `id`. The conditional
 * members exist only when the fixture asks for them, so a store driving a
 * source without them meets the same `conditional-write` refusal the column
 * arm documents.
 */
class RecordingDataSource implements IDataSource {
  readonly calls: RecordedCall[] = [];
  readonly rows = new Map<string, Record<string, unknown>>();
  updateWhere?: (
    id: EntityKey,
    where: WritePrecondition,
    data: Partial<Record<string, unknown>>,
  ) => Promise<Record<string, unknown> | null>;
  deleteWhere?: (id: EntityKey, where: WritePrecondition) => Promise<boolean>;

  constructor(readonly conditional: boolean = false) {
    if (conditional) {
      // eslint-disable-next-line require-await
      this.updateWhere = async (id, where, data) => {
        this.calls.push({ method: 'updateWhere', arg: { id, where, data } });
        const row = this.rows.get(String(id));
        return row === undefined ? null : { ...row, ...data };
      };
      // eslint-disable-next-line require-await
      this.deleteWhere = async (id, where) => {
        this.calls.push({ method: 'deleteWhere', arg: { id, where } });
        return this.rows.delete(String(id));
      };
    }
  }

  // eslint-disable-next-line require-await
  async findAll(query: NormalizedQuery): Promise<Record<string, unknown>[]> {
    this.calls.push({ method: 'findAll', arg: query });
    return [...this.rows.values()];
  }

  // eslint-disable-next-line require-await
  async findById(id: EntityKey): Promise<Record<string, unknown> | null> {
    this.calls.push({ method: 'findById', arg: id });
    return this.rows.get(String(id)) ?? null;
  }

  // eslint-disable-next-line require-await
  async create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
    this.calls.push({ method: 'create', arg: data });
    const row = { id: String(data['id'] ?? 'gen'), ...data };
    this.rows.set(String(row['id']), row);
    return row;
  }

  // eslint-disable-next-line require-await
  async update(
    id: EntityKey,
    data: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    this.calls.push({ method: 'update', arg: { id, data } });
    const existing = this.rows.get(String(id));
    if (existing === undefined) throw new Error(`no row ${String(id)}`);
    const merged = { ...existing, ...data };
    this.rows.set(String(id), merged);
    return merged;
  }

  // eslint-disable-next-line require-await
  async delete(id: EntityKey): Promise<boolean> {
    this.calls.push({ method: 'delete', arg: id });
    return this.rows.delete(String(id));
  }

  // eslint-disable-next-line require-await
  async count(): Promise<number> {
    return this.rows.size;
  }
}

/**
 * A recording fake Drizzle adapter. `statements` records what the TRANSACTION
 * handles ran through their statement member; `poolStatements` records anything
 * that reached the outer `rawQuery` — the two are told apart on purpose, so a
 * `SET LOCAL` issued on the pool instead of the transaction is a failing test.
 * Sources are cached per entity, so rows persist across a store's operations
 * the way a real table does.
 */
class FakeDrizzleAdapter implements IDatabaseAdapter {
  readonly statements: string[] = [];
  readonly poolStatements: string[] = [];
  readonly sources: RecordingDataSource[] = [];
  /**
   * When set, the NEXT statement a transaction handle runs rejects with this
   * error, once — the failed `SET LOCAL` a binding-retry test needs. The
   * statement is still recorded before it rejects.
   */
  failNextStatement: Error | undefined;
  private readonly sourceCache = new Map<string, RecordingDataSource>();
  connected = false;
  disconnected = false;

  /**
   * @param withStatement - When `false`, the transaction handles carry NO
   *   statement member — the shape a non-PostgreSQL Drizzle dialect produces
   * @param conditional - When `true`, the data sources carry the conditional
   *   write members
   */
  constructor(
    private readonly withStatement = true,
    private readonly conditional = false,
  ) {}

  // eslint-disable-next-line require-await
  async connect(): Promise<void> {
    this.connected = true;
  }

  // eslint-disable-next-line require-await
  async disconnect(): Promise<void> {
    this.disconnected = true;
  }

  isReady(): boolean {
    return this.connected && !this.disconnected;
  }

  createDataSource(entity: string): RecordingDataSource {
    let source = this.sourceCache.get(entity);
    if (source === undefined) {
      source = new RecordingDataSource(this.conditional);
      this.sourceCache.set(entity, source);
      this.sources.push(source);
    }
    return source;
  }

  // eslint-disable-next-line require-await
  async beginTransaction(): Promise<IAdapterTransaction> {
    const handle: IAdapterTransaction = {
      createDataSource: (entity: string): IDataSource => this.createDataSource(entity),
      async commit(): Promise<void> {},
      async rollback(): Promise<void> {},
    };
    if (this.withStatement) {
      (handle as unknown as TransactionStatementProvider)[TRANSACTION_STATEMENT] = (
        sql: string,
      ): Promise<void> => {
        this.statements.push(sql);
        if (this.failNextStatement !== undefined) {
          const failure = this.failNextStatement;
          this.failNextStatement = undefined;
          return Promise.reject(failure);
        }
        return Promise.resolve();
      };
    }
    return handle;
  }

  // eslint-disable-next-line require-await
  async rawQuery<T>(sql: string): Promise<T[]> {
    this.poolStatements.push(sql);
    return [];
  }
}

const SCHEMA_STRATEGY = {
  kind: 'schema' as const,
  resolveSchema: (tenantId: string): string => `tenant_${tenantId}`,
};

/** The store-level world: a real `DatabaseService` over the recording adapter. */
function schemaWorld(conditional = false): {
  store: DatabaseTenantDataStore;
  service: DatabaseService;
  adapter: FakeDrizzleAdapter;
} {
  const adapter = new FakeDrizzleAdapter(true, conditional);
  const service = new DatabaseService(
    adapter,
    (entity: string): IDataSource => adapter.createDataSource(entity),
    'drizzle',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    <T>() => createAsyncContext<T>(),
  );
  const store = new DatabaseTenantDataStore(service);
  store.useIsolation(SCHEMA_STRATEGY);
  return { store, service, adapter };
}

describe('tenant schema arm — statement order and transport (M148)', () => {
  it('binds the tenant schema as the FIRST statement of the transaction, through the handle, not the pool', async () => {
    const { store, adapter } = schemaWorld();
    await store.create('a', 'Note', { id: '1', body: 'x' });
    expect(adapter.statements).toEqual(['SET LOCAL search_path TO "tenant_a"']);
    expect(adapter.poolStatements).toEqual([]);
    const source = adapter.sources[0];
    expect(source?.calls.map((call) => call.method)).toEqual(['create']);
  });

  it('issues no second SET LOCAL for the same schema on one unit of work', async () => {
    const { store, service, adapter } = schemaWorld();
    await service.transaction(async () => {
      await store.create('a', 'Note', { id: '1' });
      await store.create('a', 'Note', { id: '2' });
      await store.findAll('a', 'Note');
    });
    expect(adapter.statements).toEqual(['SET LOCAL search_path TO "tenant_a"']);
  });

  it('refuses a second tenant in one unit of work and runs nothing for it', async () => {
    const { store, service, adapter } = schemaWorld();
    await expect(
      service.transaction(async () => {
        await store.create('a', 'Note', { id: '1' });
        await store.create('b', 'Note', { id: '2' });
      }),
    ).rejects.toBeInstanceOf(TenantSchemaConflictError);
    expect(adapter.statements).toEqual(['SET LOCAL search_path TO "tenant_a"']);
    const creates = adapter.sources.flatMap((source) =>
      source.calls.filter((call) => call.method === 'create'),
    );
    expect(creates).toHaveLength(1);
    expect(creates[0]?.arg).toEqual({ id: '1' });
  });

  it('refuses two tenants in one unit of work even when both operations run concurrently', async () => {
    const { store, service, adapter } = schemaWorld();
    await expect(
      service.transaction(async () => {
        await Promise.all([store.findAll('a', 'Note'), store.findAll('b', 'Note')]);
      }),
    ).rejects.toBeInstanceOf(TenantSchemaConflictError);
    // Only the first tenant's statement was issued: the second tenant met
    // the recorded binding BEFORE any statement of its own, so its `SET
    // LOCAL` never reached the transaction.
    expect(adapter.statements).toEqual(['SET LOCAL search_path TO "tenant_a"']);
  });

  it('issues one statement for two concurrent operations on one tenant in one unit of work', async () => {
    const { store, service, adapter } = schemaWorld();
    await service.transaction(async () => {
      await Promise.all([store.findAll('a', 'Note'), store.findAll('a', 'Note')]);
    });
    // The second operation awaited the FIRST operation's pending statement:
    // the shared binding issues it once, not twice.
    expect(adapter.statements).toEqual(['SET LOCAL search_path TO "tenant_a"']);
  });

  it('leaves no binding when the binding statement fails, so the next call retries', async () => {
    const { store, adapter } = schemaWorld();
    const boom = new Error('statement refused');
    adapter.failNextStatement = boom;
    await expect(store.findAll('a', 'Note')).rejects.toBe(boom);
    // The failed statement left no binding behind: the next call records a
    // fresh one and the tenant binds again.
    await store.findAll('a', 'Note');
    expect(adapter.statements).toEqual([
      'SET LOCAL search_path TO "tenant_a"',
      'SET LOCAL search_path TO "tenant_a"',
    ]);
  });

  it("binds the caller's unit of work in a withUnitOfWork view, same binding rules", async () => {
    const { store, service, adapter } = schemaWorld();
    await service.transaction(async (unitOfWork) => {
      const view = store.withUnitOfWork(unitOfWork as unknown as ITenantUnitOfWork);
      await view.create('a', 'Note', { id: '1' });
      await view.findAll('a', 'Note');
      await expect(view.create('b', 'Note', { id: '2' })).rejects.toBeInstanceOf(
        TenantSchemaConflictError,
      );
    });
    expect(adapter.statements).toEqual(['SET LOCAL search_path TO "tenant_a"']);
  });

  it('refuses a schema name failing the grammar before any statement, on every operation', async () => {
    const { store, adapter } = schemaWorld();
    store.useIsolation({ kind: 'schema', resolveSchema: () => 'a"; drop schema b; --' });
    const calls = [
      () => store.findAll('a', 'Note'),
      () => store.findById('a', 'Note', '1'),
      () => store.find('a', 'Note', {}),
      () => store.create('a', 'Note', {}),
      () => store.update('a', 'Note', '1', {}),
      () => store.delete('a', 'Note', '1'),
      () => store.updateWhere?.('a', 'Note', '1', {}, {}),
      () => store.deleteWhere?.('a', 'Note', '1', {}),
    ];
    for (const call of calls) {
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain('^[a-z_][a-z0-9_]{0,62}$');
    }
    expect(adapter.statements).toEqual([]);
    expect(adapter.poolStatements).toEqual([]);
    expect(adapter.sources).toHaveLength(0);
  });

  it('refuses the concatenated name a dashed tenant id resolves to, before any statement', async () => {
    const { store, adapter } = schemaWorld();
    // The schema strategy checks nothing and derives by plain concatenation,
    // so `acme-corp` resolves to `tenant_acme-corp` — outside the grammar.
    // THIS store check is the one gate before SQL.
    const error = await store
      .create('acme-corp', 'Note', { id: '1' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain('^[a-z_][a-z0-9_]{0,62}$');
    expect(adapter.statements).toEqual([]);
    expect(adapter.poolStatements).toEqual([]);
    expect(adapter.sources).toHaveLength(0);
  });

  it('refuses a non-string schema name before any statement, on every operation', async () => {
    // A regex test coerces any value to a string: `undefined` and `null`
    // would otherwise pass the grammar AS the names "undefined" and "null"
    // and reach the statement as schemas. The string check refuses them
    // with the same error the grammar refusal uses.
    for (const resolved of [undefined, null]) {
      const { store, adapter } = schemaWorld();
      store.useIsolation({
        kind: 'schema',
        resolveSchema: (): string => resolved as unknown as string,
      });
      const calls = [
        () => store.findAll('a', 'Note'),
        () => store.findById('a', 'Note', '1'),
        () => store.find('a', 'Note', {}),
        () => store.create('a', 'Note', {}),
        () => store.update('a', 'Note', '1', {}),
        () => store.delete('a', 'Note', '1'),
        () => store.updateWhere?.('a', 'Note', '1', {}, {}),
        () => store.deleteWhere?.('a', 'Note', '1', {}),
      ];
      for (const call of calls) {
        const error = await call().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).toContain('^[a-z_][a-z0-9_]{0,62}$');
      }
      expect(adapter.statements).toEqual([]);
      expect(adapter.poolStatements).toEqual([]);
      expect(adapter.sources).toHaveLength(0);
    }
  });

  it('refuses at the first statement when the transaction cannot run one (non-PostgreSQL dialect)', async () => {
    const adapter = new FakeDrizzleAdapter(false);
    const service = new DatabaseService(
      adapter,
      (entity: string): IDataSource => adapter.createDataSource(entity),
      'drizzle',
    );
    const store = new DatabaseTenantDataStore(service);
    store.useIsolation(SCHEMA_STRATEGY);
    const error = await store.create('a', 'Note', { id: '1' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TenantStoreStrategyUnsupportedError);
    expect((error as Error).message).toContain(
      'this transaction cannot run a transaction-scoped statement',
    );
  });
});

describe('tenant schema arm — no tenant column (M148)', () => {
  it('neither stamps, filters nor checks a tenant column', async () => {
    const { store, adapter } = schemaWorld();
    // Create: the payload passes through untouched — no tenant column stamped.
    await store.create('a', 'Note', { id: '2', tenant_id: 'b', body: 'x' });
    let source = adapter.sources[0];
    expect(source?.calls[0]?.arg).toEqual({ id: '2', tenant_id: 'b', body: 'x' });

    // FindAll: no tenant column in the where.
    await store.findAll('a', 'Note');
    source = adapter.sources[0];
    const query = source.calls.at(-1)?.arg as NormalizedQuery;
    expect(Object.hasOwn(query.where, 'tenant_id')).toBe(false);

    // FindById: the row carrying another tenant's column value comes back
    // untouched — the isolation is the schema, not the column.
    expect(await store.findById('a', 'Note', '2')).toEqual({
      id: '2',
      tenant_id: 'b',
      body: 'x',
    });

    // Update: the payload is not stripped of a tenant column.
    await store.update('a', 'Note', '2', { tenant_id: 'c' });
    source = adapter.sources[0];
    expect(source.calls.at(-1)?.arg).toEqual({ id: '2', data: { tenant_id: 'c' } });
  });

  it('passes the caller precondition through updateWhere and deleteWhere unchanged', async () => {
    const { store, adapter } = schemaWorld(true);
    adapter.createDataSource('Note').rows.set('1', { id: '1', version: 1 });
    expect(await store.updateWhere('a', 'Note', '1', { version: 1 }, { body: 'y' })).toMatchObject({
      version: 1,
      body: 'y',
    });
    let source = adapter.sources[0];
    expect(source.calls.at(-1)?.arg).toEqual({
      id: '1',
      where: { version: 1 },
      data: { body: 'y' },
    });
    expect(await store.deleteWhere('a', 'Note', '1', { version: 1 })).toBe(true);
    source = adapter.sources[0];
    expect(source.calls.at(-1)?.arg).toEqual({ id: '1', where: { version: 1 } });
  });

  it('answers the conditional-write refusal when the source lacks the members', async () => {
    const { store } = schemaWorld();
    // A hand-built unit of work whose repository carries no conditional
    // members: the statement member is present (the binding succeeds), and the
    // operation then meets the same named refusal the column arm documents.
    const view = store.withUnitOfWork({
      getRepository: (): Record<string, unknown> => ({}),
      [TRANSACTION_STATEMENT]: async (): Promise<void> => {},
    } as unknown as ITenantUnitOfWork);
    await expect(view.updateWhere?.('a', 'Note', '1', {}, {})).rejects.toThrow(/lacks updateWhere/);
    await expect(view.deleteWhere?.('a', 'Note', '1', {})).rejects.toThrow(/lacks deleteWhere/);
  });

  it('refuses operator-shaped find filters before any statement', async () => {
    const { store, adapter } = schemaWorld();
    await expect(store.find('a', 'Note', { $where: 'sleep(1)' })).rejects.toThrow(TypeError);
    expect(adapter.statements).toEqual([]);
    expect(adapter.sources).toHaveLength(0);
  });
});

describe('useIsolation — the schema arm gate (M148)', () => {
  it('refuses a non-Drizzle service, naming the supported pair', () => {
    // A service this package does not know: no adapter info at all.
    const unknown = new DatabaseTenantDataStore({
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
    } as never);
    expect(() => unknown.useIsolation(SCHEMA_STRATEGY)).toThrow(
      TenantStoreStrategyUnsupportedError,
    );
    expect(() => unknown.useIsolation(SCHEMA_STRATEGY)).toThrow(
      /'schema' isolation needs Drizzle on PostgreSQL, or the databases option/,
    );

    // A real service over a memory adapter: the type is known, and not drizzle.
    const memory = new DatabaseService(
      new MemoryAdapter(),
      (): IDataSource => {
        throw new Error('not used');
      },
      'memory',
    );
    const store = new DatabaseTenantDataStore(memory);
    expect(() => store.useIsolation(SCHEMA_STRATEGY)).toThrow(TenantStoreStrategyUnsupportedError);
  });

  it('adopts the schema strategy on a Drizzle service', () => {
    const { store } = schemaWorld();
    expect(store).toBeDefined();
  });
});

describe('runTransactionStatement — the seam itself (M148)', () => {
  it('calls the member when the holder carries one', async () => {
    const seen: string[] = [];
    const holder: TransactionStatementProvider = {
      // eslint-disable-next-line require-await
      [TRANSACTION_STATEMENT]: async (sql: string): Promise<void> => {
        seen.push(sql);
      },
    };
    await runTransactionStatement(holder, 'SET LOCAL search_path TO "x"');
    expect(seen).toEqual(['SET LOCAL search_path TO "x"']);
  });

  it('refuses a holder without the member, by name', async () => {
    for (const holder of [null, undefined, 'string', 42, {}, () => {}]) {
      const error = await runTransactionStatement(holder, 'x').catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TenantStoreStrategyUnsupportedError);
      expect((error as Error).message).toContain('schema isolation needs Drizzle on PostgreSQL');
    }
  });
});

describe('DrizzleAdapter.beginTransaction — the member attachment rule (M148)', () => {
  /** The fake Drizzle transaction: `execute` records the statements it runs. */
  interface FakeTx {
    select: (...args: never[]) => never;
    insert: (...args: never[]) => never;
    update: (...args: never[]) => never;
    delete: (...args: never[]) => never;
    transaction: <T>(callback: (tx: FakeTx) => Promise<T>) => Promise<T>;
    execute?: (values: unknown) => Promise<{ rows: Record<string, unknown>[] }>;
  }

  /**
   * Builds the REAL adapter over a fake Drizzle instance. `dialect` is the
   * explicit adapter option (the resolved dialect); `txExecute` decides whether
   * the transaction the bridge hands over can execute at all.
   */
  async function adapterWorld(
    dialect: 'postgresql' | 'mysql' | 'sqlite' | undefined,
    txExecute: boolean,
  ): Promise<{ adapter: DrizzleAdapter; txStatements: unknown[]; outerStatements: unknown[] }> {
    const txStatements: unknown[] = [];
    const outerStatements: unknown[] = [];
    const tx: FakeTx = {
      select: (() => {}) as never,
      insert: (() => {}) as never,
      update: (() => {}) as never,
      delete: (() => {}) as never,
      transaction: <T>(callback: (tx: FakeTx) => Promise<T>): Promise<T> => callback(tx),
      ...(txExecute
        ? {
            // eslint-disable-next-line require-await
            execute: async (values: unknown): Promise<{ rows: Record<string, unknown>[] }> => {
              txStatements.push(values);
              return { rows: [] };
            },
          }
        : {}),
    };
    const outer = {
      select: tx.select,
      insert: tx.insert,
      update: tx.update,
      delete: tx.delete,
      transaction: tx.transaction,
      // eslint-disable-next-line require-await
      execute: async (values: unknown): Promise<{ rows: Record<string, unknown>[] }> => {
        outerStatements.push(values);
        return { rows: [] };
      },
    };
    const configured = createDrizzleDatabase(outer, (_database, work) => work(tx as never));
    const adapter = new DrizzleAdapter({
      drizzleInstance: configured,
      drizzleTables: { Note: {} },
      ...(dialect === undefined ? {} : { dialect }),
    });
    await adapter.connect();
    return { adapter, txStatements, outerStatements };
  }

  it('attaches the member on PostgreSQL and runs the statement on the transaction, not the pool', async () => {
    const { adapter, txStatements, outerStatements } = await adapterWorld('postgresql', true);
    const handle = await adapter.beginTransaction();
    await runTransactionStatement(handle, 'SET LOCAL search_path TO "tenant_a"');
    expect(txStatements).toHaveLength(1);
    expect(outerStatements).toHaveLength(0);
    // The statement is built exactly the way `rawQuery` builds one: a Drizzle
    // `SQL` object whose text is a literal chunk and whose parameters are
    // empty — no placeholder is bound.
    expect(txStatements[0]).toBeInstanceOf(SQL);
    const serialized = JSON.stringify(txStatements[0]);
    expect(serialized).toContain('SET LOCAL search_path TO');
    expect(serialized).toContain('tenant_a');
    expect(serialized).not.toContain('$1');
    await handle.commit();
  });

  it('attaches no member on another dialect', async () => {
    for (const dialect of ['mysql', 'sqlite'] as const) {
      const { adapter } = await adapterWorld(dialect, true);
      const handle = await adapter.beginTransaction();
      expect(
        (handle as unknown as Partial<TransactionStatementProvider>)[TRANSACTION_STATEMENT],
      ).toBeUndefined();
      await expect(
        runTransactionStatement(handle, 'SET LOCAL search_path TO "x"'),
      ).rejects.toBeInstanceOf(TenantStoreStrategyUnsupportedError);
      await handle.commit();
    }
  });

  it('attaches no member when the transaction cannot execute', async () => {
    const { adapter } = await adapterWorld('postgresql', false);
    const handle = await adapter.beginTransaction();
    expect(
      (handle as unknown as Partial<TransactionStatementProvider>)[TRANSACTION_STATEMENT],
    ).toBeUndefined();
    await handle.commit();
  });
});
