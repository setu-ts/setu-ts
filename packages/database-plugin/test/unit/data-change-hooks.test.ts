/**
 * Data-change hooks — every write path emits once; a listener failure
 * rolls the write back; an outside-transaction write runs in its own
 * transaction so the listener's write is atomic with it; `before` is read
 * only when a subscriber asked; an unsubscribed entity is untouched; and the
 * plugin serves the source under `CAPABILITIES.DATA_CHANGES` (and the
 * derived name for a named instance).
 *
 * Three harnesses:
 *
 * - the MEMORY adapter through a directly constructed `DatabaseService` —
 *   the shipped backend, for the transaction, rollback, scope and recursion
 *   proofs, and through a real kernel application for registration;
 * - a RECORDING adapter — snapshot transactions, conditional writes at EVERY
 *   scope, and counters for `findById` reads and `beginTransaction` calls;
 * - a KERNEL application with field encryption over the RECORDING adapter —
 *   the encrypted-fields-in-events proofs: masking needs a real keyring.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CAPABILITIES,
  createFieldKeyring,
  DuplicateKeyError,
  SerializationConflictError,
} from '@setu-ts/common';
import type {
  DataChangeEvent,
  EntityKey,
  IAdapterTransaction,
  IApplication,
  IDataChangeSource,
  IDataSource,
  IDatabaseAdapter,
  IFieldKeyring,
  IOutboxWriteScope,
  WritePrecondition,
} from '@setu-ts/common';
import type { IPlugin, IPluginContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin } from '../../src/plugin/database-plugin.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { DataChangeHooks } from '../../src/services/data-change-hooks.ts';
import { DatabaseService, scopedDataSourceOf } from '../../src/services/database-service.ts';
import { UnitOfWork } from '../../src/unitOfWork/unit-of-work.ts';
import { deleteVersioned, updateVersioned } from '../../src/repositories/versioned-write.ts';
import {
  OuterWriteInTransactionError,
  TransactionRollbackOnlyError,
  VersionConflictError,
} from '../../src/errors.ts';
import type { DatabaseEncryptionOptions, IDatabaseService } from '../../src/interfaces/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

/**
 * A recording in-memory adapter: a committed row store per entity, snapshot
 * transactions (rollback restores the snapshot), conditional writes at every
 * scope, and counters for `findById` reads and `beginTransaction` calls. Rows
 * are plain objects keyed by their `id` field; the tests use scalar ids.
 */
class RecordingAdapter implements IDatabaseAdapter {
  readonly #stores = new Map<string, Record<string, unknown>[]>();
  #findByIdCalls = 0;
  #beginTransactionCalls = 0;

  /** `findById` calls seen by every data source, outer and transactional. */
  get findByIdCalls(): number {
    return this.#findByIdCalls;
  }

  /** `beginTransaction` calls seen by the adapter. */
  get beginTransactionCalls(): number {
    return this.#beginTransactionCalls;
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  disconnect(): Promise<void> {
    return Promise.resolve();
  }

  isReady(): boolean {
    return true;
  }

  // The tests never run a raw statement; the port requires the member, so it
  // refuses by name rather than pretending to serve one.
  rawQuery<T>(_sql: string, _params?: unknown[]): Promise<T[]> {
    return Promise.reject(new Error('RecordingAdapter does not serve raw queries'));
  }

  createDataSource(entity: string): IDataSource {
    return this.#source(entity);
  }

  beginTransaction(): Promise<IAdapterTransaction> {
    this.#beginTransactionCalls += 1;
    const snapshot = new Map<string, Record<string, unknown>[]>();
    for (const [entity, rows] of this.#stores) {
      snapshot.set(
        entity,
        rows.map((row) => ({ ...row })),
      );
    }
    return Promise.resolve({
      createDataSource: (entity: string): IDataSource => this.#source(entity),
      commit: (): Promise<void> => Promise.resolve(),
      rollback: (): Promise<void> => {
        this.#stores.clear();
        for (const [entity, rows] of snapshot) this.#stores.set(entity, rows);
        return Promise.resolve();
      },
    });
  }

  #source(entity: string): IDataSource {
    const rowsOf = (): Record<string, unknown>[] => {
      let rows = this.#stores.get(entity);
      if (rows === undefined) {
        rows = [];
        this.#stores.set(entity, rows);
      }
      return rows;
    };
    const indexOf = (id: EntityKey): number => rowsOf().findIndex((row) => row['id'] === id);
    const matches = (row: Record<string, unknown>, where: WritePrecondition): boolean =>
      Object.entries(where).every(([key, value]) => row[key] === value);
    return {
      findAll: (query) =>
        Promise.resolve(
          rowsOf()
            .filter((row) =>
              Object.entries(query.where).every(([key, value]) => row[key] === value),
            )
            .map((row) => ({ ...row })),
        ),
      findById: (id) => {
        this.#findByIdCalls += 1;
        const index = indexOf(id);
        return Promise.resolve(index === -1 ? null : { ...rowsOf()[index] });
      },
      create: (data) => {
        const record = { ...data };
        rowsOf().push(record);
        return Promise.resolve({ ...record });
      },
      update: (id, data) => {
        const index = indexOf(id);
        if (index === -1) {
          return Promise.reject(new Error(`Entity '${entity}' with id not found`));
        }
        const rows = rowsOf();
        const updated = { ...rows[index], ...data };
        rows[index] = updated;
        return Promise.resolve({ ...updated });
      },
      delete: (id) => {
        const index = indexOf(id);
        if (index === -1) return Promise.resolve(false);
        rowsOf().splice(index, 1);
        return Promise.resolve(true);
      },
      updateWhere: (id, where, data) => {
        const index = indexOf(id);
        if (index === -1) return Promise.resolve(null);
        const rows = rowsOf();
        const row = rows[index];
        if (!matches(row, where)) return Promise.resolve(null);
        const updated = { ...row, ...data };
        rows[index] = updated;
        return Promise.resolve({ ...updated });
      },
      deleteWhere: (id, where) => {
        const index = indexOf(id);
        if (index === -1) return Promise.resolve(false);
        const rows = rowsOf();
        if (!matches(rows[index], where)) return Promise.resolve(false);
        rows.splice(index, 1);
        return Promise.resolve(true);
      },
      count: (where) =>
        Promise.resolve(
          rowsOf().filter((row) =>
            Object.entries(where).every(([key, value]) => row[key] === value),
          ).length,
        ),
    };
  }
}

/** A recording-adapter service with its own hook registry. */
function buildRecordingService(): {
  service: DatabaseService;
  adapter: RecordingAdapter;
  hooks: DataChangeHooks;
} {
  const adapter = new RecordingAdapter();
  const hooks = new DataChangeHooks();
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'memory',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    hooks,
  );
  return { service, adapter, hooks };
}

/**
 * A memory-adapter service with its own hook registry. With
 * `withAmbientContext`, the service is built the way the plugin builds it —
 * the runtime's real `createAsyncContext` as the ambient-context factory —
 * so nested `transaction()` calls join their caller.
 */
async function buildMemoryService(withAmbientContext = false): Promise<{
  service: DatabaseService;
  adapter: MemoryAdapter;
  hooks: DataChangeHooks;
}> {
  const adapter = new MemoryAdapter();
  await adapter.connect();
  const hooks = new DataChangeHooks();
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'memory',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    withAmbientContext ? <T>() => createAsyncContext<T>() : undefined,
    hooks,
  );
  return { service, adapter, hooks };
}

/** A listener that records every event it receives and resolves. */
function recorder(into: DataChangeEvent[]): (event: DataChangeEvent) => Promise<void> {
  return (event) => {
    into.push(event);
    return Promise.resolve();
  };
}

/** A runtime plugin backed by the fake runtime — the e2e composition pattern. */
function createTestRuntimePlugin(): IPlugin {
  const runtime = createFakeRuntime();
  return {
    name: 'test-runtime',
    version: '0.1.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RUNTIME, runtime);
    },
  };
}

describe('DataChangeHooks — every write path emits once', () => {
  it('create, update, delete, updateWhere and deleteWhere each emit exactly once', async () => {
    const { service, hooks } = buildRecordingService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const repo = service.getRepository('Widget');

    await repo.create({ id: 'w1', name: 'a' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity: 'Widget', operation: 'create', id: 'w1' });
    expect(events[0]?.after).toMatchObject({ id: 'w1', name: 'a' });
    expect(events[0]?.scope).toBeDefined();

    await repo.update('w1', { name: 'b' });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ entity: 'Widget', operation: 'update', id: 'w1' });
    expect(events[1]?.after).toMatchObject({ id: 'w1', name: 'b' });

    await repo.updateWhere!('w1', { name: 'b' }, { name: 'c' });
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ entity: 'Widget', operation: 'update', id: 'w1' });
    expect(events[2]?.after).toMatchObject({ id: 'w1', name: 'c' });

    await repo.deleteWhere!('w1', { name: 'c' });
    expect(events).toHaveLength(4);
    expect(events[3]).toMatchObject({ entity: 'Widget', operation: 'delete', id: 'w1' });
    // `after` is absent on delete — the removed row is not returned.
    expect(events[3]?.after).toBeUndefined();

    await repo.create({ id: 'w2', name: 'd' });
    await repo.delete('w2');
    expect(events).toHaveLength(6);
    expect(events[4]).toMatchObject({ entity: 'Widget', operation: 'create', id: 'w2' });
    expect(events[5]).toMatchObject({ entity: 'Widget', operation: 'delete', id: 'w2' });
    expect(events[5]?.after).toBeUndefined();
  });

  it('updateVersioned and deleteVersioned emit through the conditional-write members', async () => {
    const { service, hooks } = buildRecordingService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const repo = service.getRepository('Widget');
    await repo.create({ id: 'v1', name: 'a', version: 1 });
    events.length = 0;

    const updated = await updateVersioned(repo, 'v1', 1, { name: 'new' });
    expect(updated).toMatchObject({ id: 'v1', name: 'new', version: 2 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity: 'Widget', operation: 'update', id: 'v1' });
    expect(events[0]?.after).toMatchObject({ version: 2, name: 'new' });

    await deleteVersioned(repo, 'v1', 2);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ entity: 'Widget', operation: 'delete', id: 'v1' });
    expect(events[1]?.after).toBeUndefined();
  });

  it('a stale versioned write changes nothing and emits nothing', async () => {
    const { service, hooks } = buildRecordingService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const repo = service.getRepository('Widget');
    await repo.create({ id: 'v1', name: 'a', version: 1 });
    events.length = 0;

    await expect(updateVersioned(repo, 'v1', 99, { name: 'x' })).rejects.toBeInstanceOf(
      VersionConflictError,
    );
    expect(events).toHaveLength(0);
  });

  it('a write through the unit of work emits once, inside the transaction', async () => {
    const { service, hooks } = buildRecordingService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    await service.transaction(async (uow) => {
      await uow.getRepository('Widget').create({ id: 'w1', name: 'a' });
      await uow.getRepository('Widget').update('w1', { name: 'b' });
    });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ entity: 'Widget', operation: 'create', id: 'w1' });
    expect(events[1]).toMatchObject({ entity: 'Widget', operation: 'update', id: 'w1' });
    // Both writes committed with the transaction.
    const repo = service.getRepository('Widget');
    expect(await repo.findById('w1')).toMatchObject({ name: 'b' });
  });

  it('a create carries the row id when it is a string or number, and nothing otherwise', async () => {
    const { service, hooks } = buildRecordingService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const repo = service.getRepository('Widget');
    await repo.create({ id: 7, name: 'numeric' });
    expect(events[0]?.id).toBe(7);
    await repo.create({ name: 'keyless' });
    expect(events[1]?.id).toBeUndefined();
  });
});

describe('DataChangeHooks — the write and its listeners are atomic', () => {
  it('a listener rejection the work CATCHES marks the transaction rollback-only: commit throws TransactionRollbackOnlyError and the write is rolled back', async () => {
    const { service, hooks } = await buildMemoryService();
    const repo = service.getRepository('Widget');
    const listenerError = new Error('listener failed');
    hooks.subscribe({ entities: ['Widget'] }, () => {
      throw listenerError;
    });

    await expect(
      service.transaction(async (uow) => {
        try {
          await uow.getRepository('Widget').create({ id: 'ghost', name: 'x' });
        } catch {
          // The work swallows the rejection and returns normally — the case
          // that used to commit over the failed delivery.
        }
        return 'ok';
      }),
    ).rejects.toBeInstanceOf(TransactionRollbackOnlyError);
    // The commit was refused: the caught rejection still rolled the write back.
    expect(await repo.findById('ghost')).toBeNull();
  });

  it('an UNCAUGHT listener rejection still rejects the transaction with the listener error itself', async () => {
    const { service, hooks } = await buildMemoryService();
    const repo = service.getRepository('Widget');
    const listenerError = new Error('listener failed');
    hooks.subscribe({ entities: ['Widget'] }, () => {
      throw listenerError;
    });

    await expect(
      service.transaction(async (uow) => {
        await uow.getRepository('Widget').create({ id: 'ghost', name: 'x' });
      }),
    ).rejects.toBe(listenerError);
    expect(await repo.findById('ghost')).toBeNull();
  });

  it('a rejection a NESTED work catches marks the OUTER transaction rollback-only', async () => {
    // The ambient context is what makes the nested call JOIN the outer one.
    const { service, hooks } = await buildMemoryService(true);
    const listenerError = new Error('listener failed');
    hooks.subscribe({ entities: ['Widget'] }, () => {
      throw listenerError;
    });

    await expect(
      service.transaction(async () => {
        await service.transaction(async (inner) => {
          try {
            // Written through the unit of work the NESTED call received.
            await inner.getRepository('Widget').create({ id: 'ghost', name: 'x' });
          } catch {
            // The nested work catches the rejection; the outer commit must
            // still refuse — both levels share the one unit of work.
          }
        });
      }),
    ).rejects.toBeInstanceOf(TransactionRollbackOnlyError);
    expect(await service.getRepository('Widget').findById('ghost')).toBeNull();
  });

  it('a listener rejection inside transaction() rolls the write back and reaches the caller unchanged', async () => {
    const { service, hooks } = await buildMemoryService();
    const repo = service.getRepository('Widget');
    // Seeded BEFORE the subscription: the seed is a plain write.
    await repo.create({ id: 'seed', name: 'orig' });
    const listenerError = new Error('listener failed');
    hooks.subscribe({ entities: ['Widget'] }, () => {
      throw listenerError;
    });

    await expect(
      service.transaction(async (uow) => {
        await uow.getRepository('Widget').update('seed', { name: 'changed' });
      }),
    ).rejects.toBe(listenerError);
    // The update rolled back: the row is unchanged.
    expect(await repo.findById('seed')).toMatchObject({ name: 'orig' });

    await expect(
      service.transaction(async (uow) => {
        await uow.getRepository('Widget').create({ id: 'ghost', name: 'x' });
      }),
    ).rejects.toBe(listenerError);
    // The create rolled back: the row is absent.
    expect(await repo.findById('ghost')).toBeNull();
  });

  it('an outside-transaction write whose listener writes through event.scope and rejects leaves neither row', async () => {
    const { service, hooks } = await buildMemoryService();
    const listenerError = new Error('listener failed');
    hooks.subscribe({ entities: ['Widget'] }, async (event) => {
      await event.scope.getRepository('Widget').create({ id: 'second', name: 'via-listener' });
      throw listenerError;
    });

    await expect(
      service.getRepository('Widget').create({ id: 'first', name: 'outer' }),
    ).rejects.toBe(listenerError);
    const repo = service.getRepository('Widget');
    expect(await repo.findById('first')).toBeNull();
    expect(await repo.findById('second')).toBeNull();
  });

  it('the same outside-transaction write with a resolving listener leaves both rows', async () => {
    const { service, hooks } = await buildMemoryService();
    hooks.subscribe({ entities: ['Widget'] }, async (event) => {
      await event.scope.getRepository('Widget').create({ id: 'second', name: 'via-listener' });
    });

    await service.getRepository('Widget').create({ id: 'first', name: 'outer' });
    const repo = service.getRepository('Widget');
    expect(await repo.findById('first')).toMatchObject({ name: 'outer' });
    expect(await repo.findById('second')).toMatchObject({ name: 'via-listener' });
  });

  it('a listener writing to a watched entity through event.scope is not called again', async () => {
    const { service, hooks } = await buildMemoryService();
    let calls = 0;
    hooks.subscribe({ entities: ['Widget'] }, async (event) => {
      calls += 1;
      await event.scope.getRepository('Widget').create({ id: `nested-${calls}`, name: 'n' });
    });

    await service.getRepository('Widget').create({ id: 'root', name: 'r' });
    // The silent scope's write emitted nothing: the listener ran exactly once.
    expect(calls).toBe(1);
    const repo = service.getRepository('Widget');
    expect(await repo.findById('root')).not.toBeNull();
    expect(await repo.findById('nested-1')).not.toBeNull();
  });
});

describe('DataChangeHooks — the listener scope ends with its transaction', () => {
  /** Every {@linkcode IDataSource} member the ended-refusal guard must cover. */
  const DATA_SOURCE_MEMBERS = [
    'findAll',
    'findById',
    'create',
    'update',
    'delete',
    'count',
    'updateWhere',
    'deleteWhere',
    'findPage',
  ] as const;

  it('a scope the listener held past the commit refuses its writes and reaches no adapter call', async () => {
    const { service, adapter, hooks } = await buildMemoryService();
    let capturedScope: IOutboxWriteScope | undefined;
    hooks.subscribe({ entities: ['Widget'] }, (event) => {
      capturedScope = event.scope;
      return Promise.resolve();
    });
    // The recording fake of the ended-refusal tests: every data-source
    // member call the transaction's OWN sources receive is recorded — the
    // silent scope's sources included, because they are built from the same
    // `txn.createDataSource`.
    const calls: string[] = [];
    const originalBegin = adapter.beginTransaction.bind(adapter);
    vi.spyOn(adapter, 'beginTransaction').mockImplementation(async (options) => {
      const txn = await originalBegin(options);
      const createDataSource = txn.createDataSource.bind(txn);
      txn.createDataSource = (entity: string): IDataSource => {
        const source = createDataSource(entity);
        const wrapped: Record<string, unknown> = { ...source };
        for (const member of DATA_SOURCE_MEMBERS) {
          const fn: unknown = source[member];
          if (typeof fn === 'function') {
            const call = fn as (...args: unknown[]) => unknown;
            wrapped[member] = (...args: unknown[]): unknown => {
              calls.push(member);
              return call.apply(source, args);
            };
          }
        }
        return wrapped as unknown as IDataSource;
      };
      return txn;
    });
    await service.transaction(async (uow) => {
      await uow.getRepository('Widget').create({ id: 'w1', name: 'a' });
    });
    expect(capturedScope).toBeDefined();
    // The in-transaction write is the only call the adapter has seen.
    expect(calls).toEqual(['create']);
    // The scope the listener held is the transaction's SILENT scope: once
    // the transaction committed, a write through it refuses — it would
    // otherwise reach a transaction that is over.
    await expect(
      capturedScope?.getRepository('Widget').create({ id: 'late', name: 'b' }),
    ).rejects.toThrow('The unit of work has ended: its transaction was committed or rolled back');
    expect(calls).toEqual(['create']);
  });
});

describe('DataChangeHooks — an outer write to a watched entity inside an open transaction is refused', () => {
  /** The refusal's exact message, for the entity each case names. */
  const refusalMessage = (entity: string): string =>
    `A write to the watched entity '${entity}' through db.getRepository() ran inside an open transaction; use uow.getRepository() inside the transaction, or write after it`;

  /** Settles a promise to its rejection value, so instance and message are both assertable. */
  const settle = (promise: Promise<unknown>): Promise<unknown> =>
    promise.catch((error: unknown) => error);

  it('create, update, delete, updateWhere, deleteWhere and the versioned writes each reject with OuterWriteInTransactionError, and the outer transaction still commits when the work catches the refusal', async () => {
    const { service, adapter, hooks } = await buildMemoryService(true);
    // Seeded BEFORE the subscription: the seed is a plain write.
    const repo = service.getRepository('Widget');
    await repo.create({ id: 'w1', name: 'a', version: 1 });
    hooks.subscribe({ entities: ['Widget'] }, () => Promise.resolve());
    const begin = vi.spyOn(adapter, 'beginTransaction');

    const refusals: unknown[] = [];
    const result = await service.transaction(async (uow) => {
      // Every outer write member refuses; each rejection is captured, not
      // thrown, so the outer work returns and its transaction commits.
      refusals.push(
        await settle(repo.create({ id: 'c1', name: 'x' })),
        await settle(repo.update('w1', { name: 'x' })),
        await settle(repo.delete('w1')),
        await settle(repo.updateWhere!('w1', { name: 'a' }, { name: 'x' })),
        await settle(repo.deleteWhere!('w1', { name: 'a' })),
        await settle(updateVersioned(repo, 'w1', 1, { name: 'x' })),
        await settle(deleteVersioned(repo, 'w1', 1)),
      );
      // The refusals never joined: the caller's unit of work is untouched —
      // it still commits.
      await uow.getRepository('Other').create({ id: 'o1' });
      return 'returned';
    });
    expect(result).toBe('returned');
    expect(await service.getRepository('Other').findById('o1')).not.toBeNull();
    for (const refusal of refusals) {
      expect(refusal).toBeInstanceOf(OuterWriteInTransactionError);
      const named = refusal as OuterWriteInTransactionError;
      expect(named.message).toBe(refusalMessage('Widget'));
      expect(named.entity).toBe('Widget');
    }
    // The adapter recorded no begin for any refused write: the outer
    // transaction's begin is the only one it saw.
    expect(begin).toHaveBeenCalledTimes(1);
    // Nothing a refused write would have done happened.
    expect(await repo.findById('w1')).toMatchObject({ name: 'a', version: 1 });
  });

  it('the same refusal with isolation serializable settles instead of hanging — the probe scenario', async () => {
    const { service, hooks } = await buildMemoryService(true);
    hooks.subscribe({ entities: ['Widget'] }, () => Promise.resolve());
    // Without the refusal the outer write would open a SECOND transaction on
    // the memory adapter while the caller's serializable transaction holds
    // the exclusive slot: the second waits on the first forever, and the
    // outer work waits on the second. The refusal precedes any adapter
    // call, so this settles inside the test timeout instead of hanging.
    const rejection = await settle(
      service.transaction(
        async () => {
          await service.getRepository('Widget').create({ id: 'w1' });
        },
        { isolation: 'serializable' },
      ),
    );
    expect(rejection).toBeInstanceOf(OuterWriteInTransactionError);
    expect((rejection as OuterWriteInTransactionError).message).toBe(refusalMessage('Widget'));
    // The refused write touched nothing: no row was written.
    expect(await service.getRepository('Widget').findById('w1')).toBeNull();
  });

  it('outside any transaction the watched outer write still runs in its own transaction and emits', async () => {
    const { service, adapter, hooks } = await buildMemoryService(true);
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const begin = vi.spyOn(adapter, 'beginTransaction');
    await service.getRepository('Widget').create({ id: 'w1', name: 'a' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity: 'Widget', operation: 'create', id: 'w1' });
    expect(await service.getRepository('Widget').findById('w1')).toMatchObject({ name: 'a' });
    // Its own transaction, committed: one begin.
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('inside a transaction, a write through uow.getRepository() still works and emits', async () => {
    const { service, hooks } = await buildMemoryService(true);
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    await service.transaction(async (uow) => {
      await uow.getRepository('Widget').create({ id: 'w1', name: 'a' });
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity: 'Widget', operation: 'create', id: 'w1' });
    expect(await service.getRepository('Widget').findById('w1')).toMatchObject({ name: 'a' });
  });

  it("an unwatched entity's db.getRepository() write inside a transaction still writes outside it", async () => {
    const { service, adapter, hooks } = await buildMemoryService(true);
    // A subscription exists — for a DIFFERENT entity — so the registry is
    // live and only the watch list decides.
    hooks.subscribe({ entities: ['Widget'] }, () => Promise.resolve());
    const begin = vi.spyOn(adapter, 'beginTransaction');
    await expect(
      service.transaction(async () => {
        await service.getRepository('Other').create({ id: 'o1' });
        throw new Error('outer failed');
      }),
    ).rejects.toThrow('outer failed');
    // The unwatched write ran outside the caller's transaction and survived
    // its rollback — and opened no transaction of its own.
    expect(await service.getRepository('Other').findById('o1')).not.toBeNull();
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('a transaction that has ENDED does not block: a timer firing after the outer work returned writes through db.getRepository() in its own transaction', async () => {
    const { service, adapter, hooks } = await buildMemoryService(true);
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const begin = vi.spyOn(adapter, 'beginTransaction');
    let scheduled: Promise<unknown> | undefined;
    await service.transaction(() => {
      scheduled = new Promise((resolve) => {
        globalThis.setTimeout(() => {
          service.getRepository('Widget').create({ id: 'late', name: 'l' }).then(resolve, resolve);
        }, 0);
      });
      return Promise.resolve();
    });
    await scheduled;
    expect(await service.getRepository('Widget').findById('late')).toMatchObject({ name: 'l' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity: 'Widget', operation: 'create', id: 'late' });
    // The outer transaction plus the late write's own.
    expect(begin).toHaveBeenCalledTimes(2);
  });
});

describe('DataChangeHooks — before is read only when a subscriber asked', () => {
  it('zero findById calls with before off, one per write with it on, holding the prior row', async () => {
    {
      const { service, adapter, hooks } = buildRecordingService();
      const events: DataChangeEvent[] = [];
      hooks.subscribe({ entities: ['Widget'] }, recorder(events));
      const repo = service.getRepository('Widget');
      await repo.create({ id: 'w1', name: 'a', version: 1 });
      expect(adapter.findByIdCalls).toBe(0);
      await repo.update('w1', { name: 'b' });
      await repo.delete('w1');
      expect(adapter.findByIdCalls).toBe(0);
      expect(events.every((event) => !('before' in event))).toBe(true);
    }
    {
      const { service, adapter, hooks } = buildRecordingService();
      const events: DataChangeEvent[] = [];
      hooks.subscribe({ entities: ['Widget'], before: true }, recorder(events));
      const repo = service.getRepository('Widget');
      await repo.create({ id: 'w1', name: 'a', version: 1 });
      // `create` never reads the prior row.
      expect(adapter.findByIdCalls).toBe(0);
      expect(!('before' in (events[0] as DataChangeEvent))).toBe(true);

      await repo.update('w1', { name: 'b' });
      expect(adapter.findByIdCalls).toBe(1);
      expect(events[1]?.before).toEqual({ id: 'w1', name: 'a', version: 1 });

      await repo.updateWhere!('w1', { name: 'b' }, { name: 'c' });
      expect(adapter.findByIdCalls).toBe(2);
      expect(events[2]?.before).toEqual({ id: 'w1', name: 'b', version: 1 });

      await repo.delete('w1');
      expect(adapter.findByIdCalls).toBe(3);
      expect(events[3]?.before).toEqual({ id: 'w1', name: 'c', version: 1 });

      await repo.create({ id: 'w2', name: 'd', version: 1 });
      await repo.deleteWhere!('w2', { name: 'd' });
      expect(adapter.findByIdCalls).toBe(4);
      expect(events[5]?.before).toEqual({ id: 'w2', name: 'd', version: 1 });
    }
  });

  it('a driver failure on the before read reaches the caller classified like any other read', async () => {
    // A PostgreSQL-shaped duplicate-key verdict (SQLSTATE 23505) — the
    // classifier's input for a 409 DuplicateKeyError, whatever the bound
    // adapter type. The fake's findById ALWAYS rejects with it.
    const driverError = Object.assign(
      new Error('duplicate key value violates unique constraint "widgets_pkey"'),
      { code: '23505' },
    );
    const source: IDataSource = {
      findAll: () => Promise.resolve([]),
      findById: () => Promise.reject(driverError),
      create: (data) => Promise.resolve({ ...data }),
      update: (id, data) => Promise.resolve({ id, ...data }),
      delete: () => Promise.resolve(true),
      updateWhere: (id, _where, data) => Promise.resolve({ id, ...data }),
      deleteWhere: () => Promise.resolve(true),
      count: () => Promise.resolve(0),
    };
    const adapter: IDatabaseAdapter = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      rawQuery: <T>(): Promise<T[]> => Promise.reject(new Error('no raw queries')),
      createDataSource: () => source,
      beginTransaction: (): Promise<IAdapterTransaction> =>
        Promise.resolve({
          commit: () => Promise.resolve(),
          rollback: () => Promise.resolve(),
          createDataSource: () => source,
        }),
    };
    const hooks = new DataChangeHooks();
    const service = new DatabaseService(
      adapter,
      () => source,
      'memory',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      hooks,
    );
    hooks.subscribe({ entities: ['Widget'], before: true }, () => Promise.resolve());
    // The before reads run in the unit of work's scoped paths — every one of
    // them reads the prior row through the same classified read.
    await service.transaction(async (uow) => {
      const repo = uow.getRepository('Widget');
      await expect(repo.update('w1', { name: 'b' })).rejects.toBeInstanceOf(DuplicateKeyError);
      await expect(repo.delete('w1')).rejects.toBeInstanceOf(DuplicateKeyError);
      await expect(repo.updateWhere!('w1', { name: 'a' }, { name: 'b' })).rejects.toBeInstanceOf(
        DuplicateKeyError,
      );
      await expect(repo.deleteWhere!('w1', { name: 'a' })).rejects.toBeInstanceOf(
        DuplicateKeyError,
      );
    });
  });
});

describe('DataChangeHooks — an unsubscribed entity is untouched', () => {
  it('no findById, no transaction opened, no listener call', async () => {
    const { service, adapter, hooks } = buildRecordingService();
    const seen: DataChangeEvent[] = [];
    // A subscription exists — for ANOTHER entity — so the registry is live
    // and only the watch list decides.
    hooks.subscribe({ entities: ['Other'] }, recorder(seen));
    const repo = service.getRepository('Widget');
    await repo.create({ id: 'w1', name: 'a' });
    await repo.update('w1', { name: 'b' });
    await repo.delete('w1');
    expect(adapter.beginTransactionCalls).toBe(0);
    expect(adapter.findByIdCalls).toBe(0);
    expect(seen).toHaveLength(0);
  });
});

describe('DataChangeHooks — no-change writes emit nothing', () => {
  it('a delete of a missing row emits nothing', async () => {
    const { service, hooks } = buildRecordingService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    expect(await service.getRepository('Widget').delete('missing')).toBe(false);
    expect(events).toHaveLength(0);
  });

  it('a failed updateWhere/deleteWhere precondition emits nothing', async () => {
    const { service, hooks } = buildRecordingService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const repo = service.getRepository('Widget');
    await repo.create({ id: 'w1', name: 'a', version: 1 });
    events.length = 0;

    expect(await repo.updateWhere!('w1', { version: 99 }, { name: 'b' })).toBeNull();
    expect(await repo.deleteWhere!('w1', { version: 99 })).toBe(false);
    expect(events).toHaveLength(0);
    // The row is intact.
    expect(await repo.findById('w1')).toMatchObject({ name: 'a', version: 1 });
  });
});

describe('DataChangeHooks — outer conditional writes on the memory adapter', () => {
  it('run on a watched entity and emit once each', async () => {
    const { service, hooks } = await buildMemoryService();
    const events: DataChangeEvent[] = [];
    hooks.subscribe({ entities: ['Widget'] }, recorder(events));
    const repo = service.getRepository('Widget');
    await repo.create({ id: 'w1', name: 'a' });

    expect(await repo.updateWhere!('w1', { name: 'x' }, { name: 'b' })).toBeNull();
    expect(await repo.updateWhere!('w1', { name: 'a' }, { name: 'b' })).toMatchObject({
      name: 'b',
    });
    expect(await repo.deleteWhere!('w1', { name: 'a' })).toBe(false);
    expect(await repo.deleteWhere!('w1', { name: 'b' })).toBe(true);
    expect(await repo.findById('w1')).toBeNull();
    expect(events.map((event) => event.operation)).toEqual(['create', 'update', 'delete']);
  });

  it('are refused at the commit when the row was re-created for another owner', async () => {
    const { service, adapter, hooks } = await buildMemoryService();
    const stored = adapter.createDataSource('Widget');
    const theirs = { id: 'w1', owner: 'b', name: 'theirs' };
    // The listener runs between the write and its commit, where another request can get in.
    hooks.subscribe({ entities: ['Widget'] }, async () => {
      await stored.delete('w1');
      await stored.create({ ...theirs });
    });
    const repo = service.getRepository('Widget');

    await stored.create({ id: 'w1', owner: 'a', name: 'mine' });
    await expect(repo.updateWhere!('w1', { owner: 'a' }, { name: 'new' })).rejects.toBeInstanceOf(
      SerializationConflictError,
    );
    expect(await stored.findById('w1')).toEqual(theirs);

    await stored.update('w1', { owner: 'a' });
    await expect(repo.deleteWhere!('w1', { owner: 'a' })).rejects.toBeInstanceOf(
      SerializationConflictError,
    );
    expect(await stored.findById('w1')).toEqual(theirs);
  });
});

describe('DataChangeHooks — an adapter whose transactions lack conditional writes', () => {
  it('refuses the outer conditional write on a watched entity by name', async () => {
    const { service, adapter, hooks } = await buildMemoryService();
    const begin = adapter.beginTransaction.bind(adapter);
    adapter.beginTransaction = async (options) => {
      const tx = await begin(options);
      return {
        ...tx,
        createDataSource: (entity) => {
          const {
            updateWhere: _update,
            deleteWhere: _delete,
            ...source
          } = tx.createDataSource(entity);
          return source;
        },
      };
    };
    hooks.subscribe({ entities: ['Widget'] }, () => Promise.resolve());
    const repo = service.getRepository('Widget');
    await repo.create({ id: 'w1', name: 'a' });

    await expect(repo.updateWhere!('w1', { name: 'a' }, { name: 'b' })).rejects.toMatchObject({
      feature: 'conditional-write',
    });
    await expect(repo.deleteWhere!('w1', { name: 'a' })).rejects.toMatchObject({
      feature: 'conditional-write',
    });
    expect(await repo.findById('w1')).toMatchObject({ name: 'a' });
  });
});

describe('DataChangeHooks — subscription order and rejection', () => {
  it('two listeners run in subscription order', async () => {
    const { service, hooks } = buildRecordingService();
    const order: string[] = [];
    hooks.subscribe({ entities: ['Widget'] }, async () => {
      order.push('first');
      await Promise.resolve();
    });
    hooks.subscribe({ entities: ['Widget'] }, () => {
      order.push('second');
      return Promise.resolve();
    });
    await service.getRepository('Widget').create({ id: 'w1' });
    expect(order).toEqual(['first', 'second']);
  });

  it('the first rejecting listener stops the second, and the rejection reaches the caller', async () => {
    const { service, hooks } = buildRecordingService();
    const order: string[] = [];
    hooks.subscribe({ entities: ['Widget'] }, async () => {
      order.push('first');
      await Promise.resolve();
      throw new Error('first failed');
    });
    hooks.subscribe({ entities: ['Widget'] }, () => {
      order.push('second');
      return Promise.resolve();
    });
    await expect(service.getRepository('Widget').create({ id: 'w1' })).rejects.toThrow(
      'first failed',
    );
    expect(order).toEqual(['first']);
    // The write rolled back with the transaction: nothing was committed.
    expect(await service.getRepository('Widget').findById('w1')).toBeNull();
  });
});

/**
 * The identity adapter key — the matching an adapter without `entityKey`
 * does, and the key function the registry's own unit tests hand in.
 */
function identity(entity: string): string {
  return entity;
}

describe('DataChangeHooks — the registry itself', () => {
  it('subscribe refuses an empty or non-string entity list before registering anything', () => {
    const hooks = new DataChangeHooks();
    expect(() => hooks.subscribe({ entities: [] }, () => Promise.resolve())).toThrow(TypeError);
    // @ts-expect-error — a JavaScript caller can pass a non-string element.
    expect(() => hooks.subscribe({ entities: [42] }, () => Promise.resolve())).toThrow(TypeError);
    expect(() => hooks.subscribe({ entities: [''] }, () => Promise.resolve())).toThrow(TypeError);
    // Every refusal left the registry empty.
    expect(hooks.watches('Widget', identity)).toBe(false);
  });

  it('subscribe refuses a non-array entities instead of reading it as a list of characters', () => {
    const hooks = new DataChangeHooks();
    // @ts-expect-error — a JavaScript caller can pass a string.
    expect(() => hooks.subscribe({ entities: 'Widget' }, () => Promise.resolve())).toThrow(
      'subscribe: entities must be an array of entity names',
    );
    // @ts-expect-error — a JavaScript caller can pass null.
    expect(() => hooks.subscribe({ entities: null }, () => Promise.resolve())).toThrow(TypeError);
    // Nothing was registered — not even the string's individual characters.
    expect(hooks.watches('Widget', identity)).toBe(false);
    expect(hooks.watches('W', identity)).toBe(false);
  });

  it('subscribe names the kind of a refused entities and reads a refused promise in it', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const late = new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('late')), 5);
    });
    try {
      // `entities` itself refused: the kind is named, and the promise's later
      // failure is read.
      expect(() =>
        // @ts-expect-error — a JavaScript caller can pass a promise.
        new DataChangeHooks().subscribe({ entities: late }, () => Promise.resolve()),
      ).toThrow('subscribe: entities must be an array of entity names; received a promise');
      // One entry refused: the whole list is observed first, so a promise
      // behind the first bad entry is read too, then the entry's kind is named.
      const later = new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('late later')), 5);
      });
      const entries = [42, later];
      expect(() =>
        // @ts-expect-error — the list holds a number and a promise, not names.
        new DataChangeHooks().subscribe({ entities: entries }, () => Promise.resolve()),
      ).toThrow('every entity must be a non-empty string; received a number');
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('subscribe reads each entity once and registers the names it checked', () => {
    let reads = 0;
    const entities = ['Widget'];
    Object.defineProperty(entities, 0, {
      get: () => (++reads === 1 ? 'Widget' : 'Other'),
      enumerable: true,
    });
    const hooks = new DataChangeHooks();
    hooks.subscribe({ entities }, () => Promise.resolve());
    expect(reads).toBe(1);
    expect(hooks.watches('Widget', identity)).toBe(true);
    expect(hooks.watches('Other', identity)).toBe(false);
  });

  it('unsubscribing stops delivery and a second unsubscribe call is a no-op', async () => {
    const { service, hooks } = await buildMemoryService();
    const seen: DataChangeEvent[] = [];
    const off = hooks.subscribe({ entities: ['Widget'] }, recorder(seen));
    await service.getRepository('Widget').create({ id: 'a' });
    expect(seen).toHaveLength(1);
    off();
    off();
    expect(hooks.watches('Widget', identity)).toBe(false);
    await service.getRepository('Widget').create({ id: 'b' });
    expect(seen).toHaveLength(1);
  });

  it('emit skips other entities, treats a synchronous throw as a rejection, and snapshots the list', async () => {
    const scope: IOutboxWriteScope = {
      getRepository: () => ({ create: (): Promise<unknown> => Promise.resolve({}) }),
    };
    const event: DataChangeEvent = { entity: 'Widget', operation: 'create', after: {}, scope };

    // Other entities are skipped.
    const hooks = new DataChangeHooks();
    const seen: string[] = [];
    hooks.subscribe({ entities: ['Other'] }, () => {
      seen.push('other');
      return Promise.resolve();
    });
    hooks.subscribe({ entities: ['Widget'] }, () => {
      seen.push('widget');
      return Promise.resolve();
    });
    await hooks.emit(event, identity);
    expect(seen).toEqual(['widget']);

    // A synchronous throw is a rejection: it propagates unchanged and stops
    // the later listeners.
    const syncHooks = new DataChangeHooks();
    const ran: string[] = [];
    const syncError = new Error('sync throw');
    syncHooks.subscribe({ entities: ['Widget'] }, (): never => {
      throw syncError;
    });
    syncHooks.subscribe({ entities: ['Widget'] }, () => {
      ran.push('after');
      return Promise.resolve();
    });
    await expect(syncHooks.emit(event, identity)).rejects.toBe(syncError);
    expect(ran).toEqual([]);

    // A subscription removed or added DURING an emit does not change that
    // emit's list: the removed one still runs, the added one does not.
    const snapHooks = new DataChangeHooks();
    const snapRan: string[] = [];
    // The holder lets the first listener reach the second's unsubscribe
    // function, which does not exist yet when the first is subscribed.
    const snapState: { offSecond: (() => void) | undefined } = { offSecond: undefined };
    snapHooks.subscribe({ entities: ['Widget'] }, async () => {
      snapRan.push('first');
      snapState.offSecond?.();
      snapHooks.subscribe({ entities: ['Widget'] }, () => {
        snapRan.push('third');
        return Promise.resolve();
      });
      await Promise.resolve();
    });
    snapState.offSecond = snapHooks.subscribe({ entities: ['Widget'] }, async () => {
      snapRan.push('second');
      await Promise.resolve();
    });
    await snapHooks.emit(event, identity);
    expect(snapRan).toEqual(['first', 'second']);
  });

  it('matches the written name through the key function: one table, many spellings', async () => {
    const scope: IOutboxWriteScope = {
      getRepository: () => ({ create: (): Promise<unknown> => Promise.resolve({}) }),
    };
    // A case-fold key like D1's: 'Post', 'post' and 'POST' are one table.
    const fold = (entity: string): string => entity.toLowerCase();
    const hooks = new DataChangeHooks();
    const seen: string[] = [];
    hooks.subscribe({ entities: ['Post'] }, (event) => {
      seen.push(event.entity);
      return Promise.resolve();
    });
    // The listed spelling and every other spelling of the same table match;
    // the event keeps the name the caller wrote.
    expect(hooks.watches('post', fold)).toBe(true);
    expect(hooks.wantsBefore('POST', fold)).toBe(false);
    await hooks.emit({ entity: 'post', operation: 'create', after: {}, scope }, fold);
    expect(seen).toEqual(['post']);
    // A name reaching a DIFFERENT table does not match.
    expect(hooks.watches('Comment', fold)).toBe(false);
    await hooks.emit({ entity: 'Comment', operation: 'create', after: {}, scope }, fold);
    expect(seen).toEqual(['post']);
  });

  it('memoises each subscription’s keyed names per key function, so two adapters match separately', () => {
    const hooks = new DataChangeHooks();
    hooks.subscribe({ entities: ['Post'] }, () => Promise.resolve());
    let calls = 0;
    const counting = (entity: string): string => {
      calls++;
      return entity;
    };
    expect(hooks.watches('Post', counting)).toBe(true);
    const afterFirst = calls;
    // The same key function hits the memo: no new computation per write.
    expect(hooks.watches('Post', counting)).toBe(true);
    expect(hooks.wantsBefore('Post', counting)).toBe(false);
    expect(calls).toBe(afterFirst + 2); // 'Post' written once per call, listed names never recomputed
    // A DIFFERENT key function (a second service over another adapter)
    // builds its own keyed set. Folding keys `Post` as `post`, so `post`
    // matches through it while the identity set still refuses `post`; one
    // keyed set shared across key functions would answer both alike.
    const fold = (entity: string): string => entity.toLowerCase();
    expect(hooks.watches('post', fold)).toBe(true);
    expect(hooks.watches('post', counting)).toBe(false);
    expect(hooks.watches('Post', counting)).toBe(true);
  });

  it('lets a key function’s throw propagate instead of reading it as "not watched"', () => {
    const hooks = new DataChangeHooks();
    hooks.subscribe({ entities: ['Post'] }, () => Promise.resolve());
    const refusing = (entity: string): string => {
      throw new Error(`no key for ${entity}`);
    };
    expect(() => hooks.watches('Post', refusing)).toThrow('no key for Post');
    expect(() => hooks.wantsBefore('Post', refusing)).toThrow('no key for Post');
  });

  it('scopedDataSourceOf returns the factory-built source, builds on demand, and refuses a foreign unit of work', async () => {
    const { service } = buildRecordingService();
    await service.transaction((uow) => {
      // Miss: built on demand and recorded.
      const built = scopedDataSourceOf(uow, 'Widget');
      // Hit: the recorded one comes back.
      expect(scopedDataSourceOf(uow, 'Widget')).toBe(built);
      // The unit of work's own factory builds a fresh source and records it.
      uow.getRepository('Widget');
      const afterFactory = scopedDataSourceOf(uow, 'Widget');
      expect(afterFactory).not.toBe(built);
      expect(scopedDataSourceOf(uow, 'Widget')).toBe(afterFactory);
      return Promise.resolve();
    });
    const foreign = new UnitOfWork(
      {
        commit: (): Promise<void> => Promise.resolve(),
        rollback: (): Promise<void> => Promise.resolve(),
      },
      () => {
        throw new Error('the factory is never called here');
      },
    );
    expect(() => scopedDataSourceOf(foreign, 'Widget')).toThrow(
      'the unit of work was not built by this database service',
    );
  });
});

describe('DatabasePlugin — the source is registered', () => {
  it('serves IDataChangeSource under CAPABILITIES.DATA_CHANGES and the derived name, from a real kernel app', async () => {
    const app = createApplication({
      plugins: [
        createTestRuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        DatabasePlugin({ type: 'memory', name: 'analytics' }),
      ],
    });
    await app.start();
    try {
      const source = app.services.get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES);
      expect(source).toBeDefined();
      const named = app.services.get<IDataChangeSource>('data-changes.analytics');
      expect(named).toBeDefined();
      // One registry per plugin instance — never one shared source.
      expect(named).not.toBe(source);

      const seen: DataChangeEvent[] = [];
      source.subscribe({ entities: ['User'] }, recorder(seen));
      const namedSeen: DataChangeEvent[] = [];
      named.subscribe({ entities: ['User'] }, recorder(namedSeen));

      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await db.getRepository('User').create({ id: 'u1', name: 'x' });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ entity: 'User', operation: 'create', id: 'u1' });
      expect(namedSeen).toHaveLength(0);

      // The named source sees the NAMED instance's writes, and not the
      // default's.
      const namedDb = app.services.get<IDatabaseService>('database.analytics');
      await namedDb.getRepository('User').create({ id: 'u1', name: 'y' });
      expect(namedSeen).toHaveLength(1);
      expect(namedSeen[0]).toMatchObject({ entity: 'User', operation: 'create', id: 'u1' });
      expect(seen).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Encrypted fields in data-change events
// ---------------------------------------------------------------------------

/** Keyring material for the encrypted-event tests: secrets of at least 32 bytes. */
const EVENT_KEY = 'event-secret-0123456789-0123456789-0123';

/**
 * The encryption plan the tests below write through: `passports` carries two
 * encrypted fields, `notes` carries none. The recording adapter's data source
 * reports no key columns, so the entity declares its key — the declaration a
 * `'custom'` adapter makes.
 */
const EVENT_ENTITIES: DatabaseEncryptionOptions['entities'] = {
  passports: {
    keyFields: ['id'],
    fields: {
      number: true,
      holder: true,
    },
  },
};

function eventKeyring(): IFieldKeyring {
  return createFieldKeyring(globalThis.crypto.subtle, {
    current: 'v1',
    keys: { v1: EVENT_KEY },
  });
}

/**
 * A kernel app — the composition `field-encryption.test.ts` uses — whose
 * database writes through the RECORDING adapter with field encryption.
 */
async function makeEncryptedEventApp(): Promise<{
  app: IApplication;
  db: IDatabaseService;
  events: DataChangeEvent[];
}> {
  const adapter = new RecordingAdapter();
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({
        type: 'custom',
        adapter,
        encryption: { entities: EVENT_ENTITIES, keyring: eventKeyring() },
      }),
    ],
  });
  await app.start();
  const events: DataChangeEvent[] = [];
  app.services
    .get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES)
    .subscribe({ entities: ['passports', 'notes'], before: true }, recorder(events));
  return { app, db: app.services.get<IDatabaseService>(CAPABILITIES.DATABASE), events };
}

/**
 * The event's rows as one JSON string: the plaintext of an encrypted field
 * may appear nowhere in it — in `before` or `after`, under any key.
 */
function eventRowsJson(event: DataChangeEvent | undefined): string {
  return JSON.stringify({ before: event?.before ?? null, after: event?.after ?? null });
}

describe('encrypted fields in data-change events', () => {
  it('create, update and delete mask every encrypted field, and the caller keeps the plaintext', async () => {
    const { app, db, events } = await makeEncryptedEventApp();
    try {
      const passports = db.getRepository<Record<string, unknown>>('passports');

      const created = await passports.create({
        id: 'p1',
        number: 'P-1234567',
        holder: 'Erika Mustermann',
        issuedBy: 'BG Anchorage',
      });
      // The write's own return value keeps the plaintext: masking copies the
      // row for the event and never touches this object.
      expect(created).toMatchObject({ number: 'P-1234567', holder: 'Erika Mustermann' });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ entity: 'passports', operation: 'create', id: 'p1' });
      expect(events[0]?.after).toMatchObject({
        id: 'p1',
        number: '[encrypted]',
        holder: '[encrypted]',
        issuedBy: 'BG Anchorage',
      });
      expect(eventRowsJson(events[0])).not.toContain('Erika Mustermann');
      expect(eventRowsJson(events[0])).not.toContain('P-1234567');

      const updated = await passports.update('p1', { holder: 'House Mustermann' });
      expect(updated).toMatchObject({ holder: 'House Mustermann' });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ entity: 'passports', operation: 'update', id: 'p1' });
      // Both rows carry the marker: `before` held the prior plaintext,
      // `after` the new one; the unencrypted field keeps its real value.
      expect(events[1]?.before).toMatchObject({
        number: '[encrypted]',
        holder: '[encrypted]',
        issuedBy: 'BG Anchorage',
      });
      expect(events[1]?.after).toMatchObject({
        number: '[encrypted]',
        holder: '[encrypted]',
        issuedBy: 'BG Anchorage',
      });
      expect(eventRowsJson(events[1])).not.toContain('Erika Mustermann');
      expect(eventRowsJson(events[1])).not.toContain('House Mustermann');
      expect(eventRowsJson(events[1])).not.toContain('P-1234567');

      await passports.delete('p1');
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({ entity: 'passports', operation: 'delete', id: 'p1' });
      expect(events[2]?.before).toMatchObject({
        number: '[encrypted]',
        holder: '[encrypted]',
        issuedBy: 'BG Anchorage',
      });
      // `after` is absent on delete — the removed row is not returned.
      expect(events[2]?.after).toBeUndefined();
      expect(eventRowsJson(events[2])).not.toContain('Erika Mustermann');
      expect(eventRowsJson(events[2])).not.toContain('House Mustermann');
    } finally {
      await app.stop();
    }
  });

  it('updateWhere and deleteWhere on an encrypted entity emit masked rows', async () => {
    const { app, db, events } = await makeEncryptedEventApp();
    try {
      const passports = db.getRepository<Record<string, unknown>>('passports');
      const created = await passports.create({
        id: 'p2',
        number: 'P-987654',
        holder: 'Zoe Mustermann',
        issuedBy: 'BG Second',
      });
      expect(created).toMatchObject({ holder: 'Zoe Mustermann' });
      events.length = 0;

      const updated = await passports.updateWhere!(
        'p2',
        { issuedBy: 'BG Second' },
        { holder: 'Zoe Beispiel' },
      );
      expect(updated).toMatchObject({ holder: 'Zoe Beispiel' });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ entity: 'passports', operation: 'update', id: 'p2' });
      expect(events[0]?.before).toMatchObject({
        number: '[encrypted]',
        holder: '[encrypted]',
        issuedBy: 'BG Second',
      });
      expect(events[0]?.after).toMatchObject({
        number: '[encrypted]',
        holder: '[encrypted]',
        issuedBy: 'BG Second',
      });
      expect(eventRowsJson(events[0])).not.toContain('Zoe Mustermann');
      expect(eventRowsJson(events[0])).not.toContain('Zoe Beispiel');
      expect(eventRowsJson(events[0])).not.toContain('P-987654');
      events.length = 0;

      expect(await passports.deleteWhere!('p2', { issuedBy: 'BG Second' })).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ entity: 'passports', operation: 'delete', id: 'p2' });
      expect(events[0]?.before).toMatchObject({
        number: '[encrypted]',
        holder: '[encrypted]',
      });
      expect(events[0]?.after).toBeUndefined();
      expect(eventRowsJson(events[0])).not.toContain('Zoe Mustermann');
      expect(eventRowsJson(events[0])).not.toContain('Zoe Beispiel');
      expect(eventRowsJson(events[0])).not.toContain('P-987654');
    } finally {
      await app.stop();
    }
  });

  it('a field written as null arrives as the marker, in after and in the next before', async () => {
    const { app, db, events } = await makeEncryptedEventApp();
    try {
      const passports = db.getRepository<Record<string, unknown>>('passports');
      await passports.create({ id: 'p3', number: 'P-NULL-01', holder: null, issuedBy: 'BG Null' });
      expect(events).toHaveLength(1);
      // The stored null is masked like any other value: the event leaks
      // neither the null nor the plaintext.
      expect(events[0]?.after).toMatchObject({ holder: '[encrypted]', number: '[encrypted]' });
      expect(eventRowsJson(events[0])).not.toContain('P-NULL-01');
      events.length = 0;

      const updated = await passports.update('p3', { issuedBy: 'BG Null 2' });
      // The caller's row keeps the null; only the event's copies are masked.
      expect(updated).toMatchObject({ holder: null, issuedBy: 'BG Null 2' });
      expect(events).toHaveLength(1);
      expect(events[0]?.before).toMatchObject({ holder: '[encrypted]' });
      expect(events[0]?.after).toMatchObject({ holder: '[encrypted]' });
      expect(eventRowsJson(events[0])).not.toContain('P-NULL-01');
    } finally {
      await app.stop();
    }
  });

  it('an entity without a plan emits its values unchanged, beside an encrypted one that masks', async () => {
    const { app, db, events } = await makeEncryptedEventApp();
    try {
      const notes = db.getRepository<Record<string, unknown>>('notes');
      const created = await notes.create({
        id: 'n1',
        text: 'plain note',
        // The same key an encrypted plan masks on `passports` — here it is
        // an ordinary column and keeps its value.
        holder: 'Erika Mustermann',
      });
      expect(events).toHaveLength(1);
      expect(events[0]?.after).toMatchObject({
        id: 'n1',
        text: 'plain note',
        holder: 'Erika Mustermann',
      });
      // No plan, no copy: the event carries the very row the write returned.
      expect(events[0]?.after).toBe(created);
      expect(eventRowsJson(events[0])).toContain('Erika Mustermann');
      events.length = 0;

      const updated = await notes.update('n1', { text: 'edited' });
      expect(events).toHaveLength(1);
      expect(events[0]?.before).toMatchObject({ holder: 'Erika Mustermann', text: 'plain note' });
      expect(events[0]?.after).toBe(updated);
      expect(eventRowsJson(events[0])).toContain('Erika Mustermann');
      events.length = 0;

      // Beside it, the encrypted entity masks the same key on the same app.
      await db.getRepository('passports').create({ id: 'p4', holder: 'Erika Mustermann' });
      expect(events).toHaveLength(1);
      expect(events[0]?.after).toMatchObject({ holder: '[encrypted]' });
      expect(eventRowsJson(events[0])).not.toContain('Erika Mustermann');
    } finally {
      await app.stop();
    }
  });
});
