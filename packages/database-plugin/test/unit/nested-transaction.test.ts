/* eslint-disable require-await -- work callbacks are Promise-returning by IDatabaseService.transaction */
/**
 * Nested `transaction()` calls: a call running inside another one's
 * work JOINS the outer unit of work — the same `uow`, one adapter
 * transaction — instead of committing on its own and surviving the outer
 * rollback. The service is built with the runtime's real
 * `createAsyncContext` (from `packages/runtime/src/services/async-context.ts`),
 * never a stand-in; the last test covers the plugin path on a runtime that
 * lacks the factory.
 *
 * @module
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, createFieldKeyring } from '@setu-ts/common';
import type { IFieldKeyring } from '@setu-ts/common';
import type {
  IAdapterTransaction,
  IDataSource,
  IDatabaseAdapter,
  IPluginContext,
  ILogger,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import {
  DatabaseService,
  applyFieldEncryption,
  indexPlansByEntityKey,
} from '../../src/services/database-service.ts';
import { DataChangeHooks } from '../../src/services/data-change-hooks.ts';
import { compileEncryptionPlans, FieldCipher } from '../../src/encryption/field-encryption.ts';
import { DatabasePlugin } from '../../src/plugin/database-plugin.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { NestedTransactionOptionsError, TransactionRollbackOnlyError } from '../../src/errors.ts';
import type { IUnitOfWork } from '../../src/interfaces/index.ts';
import {
  runTransactionStatement,
  TRANSACTION_STATEMENT,
} from '../../src/query/transaction-statement.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

/** One row, identified by `id` — the shape every case here writes. */
interface User {
  id: string;
  name?: string;
}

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

/** The fixed refusal a unit of work's ended transaction raises. */
const ENDED_REFUSAL = 'The unit of work has ended: its transaction was committed or rolled back';

describe('DatabaseService.transaction — nested calls join the caller', () => {
  let adapter: MemoryAdapter;
  let service: DatabaseService;

  /**
   * Builds the service the way the plugin builds it: the real
   * `createAsyncContext` from the runtime package as the last constructor
   * argument, or — for the negative case — nothing.
   */
  const build = (withContext: boolean): DatabaseService =>
    new DatabaseService(
      adapter as unknown as IDatabaseAdapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      withContext ? <T>() => createAsyncContext<T>() : undefined,
    );

  beforeEach(async () => {
    adapter = new MemoryAdapter();
    await adapter.connect();
    service = build(true);
  });

  it('a nested call receives the SAME uow object as the outer call', async () => {
    let outerUow: IUnitOfWork | undefined;
    await service.transaction(async (uow) => {
      outerUow = uow;
      await service.transaction(async (innerUow) => {
        expect(innerUow).toBe(uow);
      });
    });
    expect(outerUow).toBeDefined();
  });

  it('the adapter begins ONE transaction for an outer call containing two nested calls', async () => {
    const begin = vi.spyOn(adapter, 'beginTransaction');
    await service.transaction(async (uow) => {
      await service.transaction(async () => {});
      await service.transaction(async () => {});
      await uow.getRepository<User>('User').create({ id: 'u1' });
    });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(await service.getRepository<User>('User').findById('u1')).not.toBeNull();
  });

  it('outer rollback leaves no row from the nested create', async () => {
    await expect(
      service.transaction(async (uow) => {
        await service.transaction(async () => {
          await uow.getRepository<User>('User').create({ id: 'nested-1' });
        });
        throw new Error('outer failed');
      }),
    ).rejects.toThrow('outer failed');
    expect(await service.getRepository<User>('User').findById('nested-1')).toBeNull();
  });

  it('a nested throw the outer catches and returns from rejects the outer with TransactionRollbackOnlyError and leaves no row from either level', async () => {
    await expect(
      service.transaction(async (uow) => {
        await uow.getRepository<User>('User').create({ id: 'outer-1' });
        try {
          await service.transaction(async () => {
            await uow.getRepository<User>('User').create({ id: 'nested-1' });
            throw new Error('nested failed');
          });
        } catch {
          // Swallowed on purpose: the outer work returns from it, and the
          // unit of work is still marked rollback-only.
        }
        return 'returned';
      }),
    ).rejects.toBeInstanceOf(TransactionRollbackOnlyError);
    const repo = service.getRepository<User>('User');
    expect(await repo.findById('outer-1')).toBeNull();
    expect(await repo.findById('nested-1')).toBeNull();
  });

  it('a nested throw the outer does NOT catch rejects the outer with that same error object', async () => {
    const nestedFailure = new Error('nested failed');
    const rejection = await service
      .transaction(async () => {
        await service.transaction(async () => {
          throw nestedFailure;
        });
        return 'never';
      })
      .catch((error: unknown) => error);
    expect(rejection).toBe(nestedFailure);
    expect(rejection).not.toBeInstanceOf(TransactionRollbackOnlyError);
  });

  it('a nested isolation different from the outer refuses with NestedTransactionOptionsError and never calls the nested work', async () => {
    const nestedWork = vi.fn((): Promise<string> => Promise.resolve('never'));
    const rejection = await service
      .transaction(
        async () => {
          await service.transaction(nestedWork, { isolation: 'read-committed' });
          return 'never';
        },
        { isolation: 'serializable' },
      )
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(NestedTransactionOptionsError);
    expect((rejection as NestedTransactionOptionsError).outer).toBe('serializable');
    expect((rejection as NestedTransactionOptionsError).inner).toBe('read-committed');
    expect(nestedWork).not.toHaveBeenCalled();
  });

  it('a nested call with no isolation inside an outer with one joins (no error)', async () => {
    const result = await service.transaction(
      async (uow) =>
        service.transaction(async (innerUow) => {
          expect(innerUow).toBe(uow);
          await innerUow.getRepository<User>('User').create({ id: 'u1' });
          return 'joined';
        }),
      { isolation: 'serializable' },
    );
    expect(result).toBe('joined');
    expect(await service.getRepository<User>('User').findById('u1')).not.toBeNull();
  });

  it('without createAsyncContext a nested call opens a second transaction, as before', async () => {
    const plain = build(false);
    const begin = vi.spyOn(adapter, 'beginTransaction');
    await plain.transaction(async () => {
      await plain.transaction(async () => {});
    });
    expect(begin).toHaveBeenCalledTimes(2);
  });

  it('a transaction() started from a callback the outer work scheduled opens its OWN transaction', async () => {
    const begin = vi.spyOn(adapter, 'beginTransaction');
    let scheduled: Promise<unknown> | undefined;
    await service.transaction(async () => {
      scheduled = new Promise((resolve) => {
        globalThis.setTimeout(() => {
          service
            .transaction(async (uow) => {
              await uow.getRepository<User>('User').create({ id: 'late' });
            })
            .then(resolve, resolve);
        }, 0);
      });
    });
    await scheduled;
    expect(begin).toHaveBeenCalledTimes(2);
    expect(await service.getRepository<User>('User').findById('late')).not.toBeNull();
  });

  it('db.getRepository() inside a transaction writes outside it: the row survives the outer rollback', async () => {
    await expect(
      service.transaction(async () => {
        await service.getRepository<User>('User').create({ id: 'outside' });
        throw new Error('outer failed');
      }),
    ).rejects.toThrow('outer failed');
    expect(await service.getRepository<User>('User').findById('outside')).not.toBeNull();
  });

  it('a transaction() started after the outer work settled but before its commit finished opens its own transaction', async () => {
    const originalBegin = adapter.beginTransaction.bind(adapter);
    // The FIRST transaction's commit is held open; the second must not be,
    // or the nested call could never finish while the outer one finalizes.
    let releaseCommit: (() => void) | undefined;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let first = true;
    const begin = vi.spyOn(adapter, 'beginTransaction').mockImplementation(async (options) => {
      const txn = await originalBegin(options);
      if (!first) return txn;
      first = false;
      const commit = txn.commit.bind(txn);
      txn.commit = async (): Promise<void> => {
        await commitGate;
        return commit();
      };
      return txn;
    });
    let scheduled: Promise<unknown> | undefined;
    const outer = service.transaction(async () => {
      scheduled = new Promise((resolve) => {
        globalThis.setTimeout(() => {
          service
            .transaction(async (uow) => {
              await uow.getRepository<User>('User').create({ id: 'late' });
            })
            .then(resolve, resolve);
        }, 0);
      });
    });
    // The outer work has returned and its commit is gated: let the timer fire
    // while the commit is still pending.
    await new Promise((resolve) => {
      globalThis.setTimeout(resolve, 10);
    });
    // The nested call found the outer one no longer joinable — `work` had
    // settled — so it opened its OWN transaction and committed it.
    expect(begin).toHaveBeenCalledTimes(2);
    releaseCommit?.();
    await outer;
    await scheduled;
    expect(await service.getRepository<User>('User').findById('late')).not.toBeNull();
  });

  it('a write through the unit of work that runs after the commit rejects with the ended refusal and never reaches the adapter', async () => {
    // Every data-source member call is recorded at the transaction's own
    // source, so "the adapter receives no call for it" is observable.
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
    let outerUow: IUnitOfWork | undefined;
    let releaseWrite: (() => void) | undefined;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const lateCalls: Promise<unknown>[] = [];
    await service.transaction(async (uow) => {
      outerUow = uow;
      const repo = uow.getRepository<User>('User');
      // Reads inside the transaction run normally — the guard only refuses
      // once the transaction has ended.
      expect(await repo.findById('x')).toBeNull();
      expect(await repo.findAll()).toEqual([]);
      expect(await repo.count()).toBe(0);
      expect(await repo.delete('missing')).toBe(false);
      // Every member's call is held until AFTER the commit below.
      lateCalls.push(
        writeGate.then(() => repo.findById('x')),
        writeGate.then(() => repo.findAll()),
        writeGate.then(() => repo.create({ id: 'after' })),
        writeGate.then(() => repo.update('x', { name: 'b' })),
        writeGate.then(() => repo.delete('x')),
        writeGate.then(() => repo.count()),
        writeGate.then(() => repo.findPage({ limit: 1 })),
      );
    });
    // The transaction committed with every late call still pending: the only
    // adapter calls are the in-work reads above.
    expect(calls).toEqual(['findById', 'findAll', 'count', 'delete']);
    releaseWrite?.();
    for (const late of lateCalls) {
      await expect(late).rejects.toThrow(ENDED_REFUSAL);
    }
    // The adapter received no call for any of them.
    expect(calls).toEqual(['findById', 'findAll', 'count', 'delete']);
    // The unit of work itself refuses a repository after the commit.
    expect(() => outerUow?.getRepository<User>('User')).toThrow(ENDED_REFUSAL);
    expect(await service.getRepository<User>('User').findById('after')).toBeNull();
  });

  it('an unawaited delete whose before read is in flight at the commit refuses at its NEXT source call, and the raw delete never runs (cr-6e45b2a0)', async () => {
    // The service this test needs carries hooks: a `before: true` subscriber
    // is what sends the delete's `before` read through the raw source before
    // the write itself.
    const hooks = new DataChangeHooks();
    const hooked = new DatabaseService(
      adapter as unknown as IDatabaseAdapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      <T>() => createAsyncContext<T>(),
      hooks,
    );
    await hooked.getRepository<User>('User').create({ id: 'kept', name: 'orig' });
    hooks.subscribe({ entities: ['User'], before: true }, async (): Promise<void> => {});
    // Every raw transaction-source call is recorded, and the `before` read is
    // PARKED on a gate, so the commit below lands while the unawaited write
    // still sits inside that read.
    const calls: string[] = [];
    const readGate = Promise.withResolvers<void>();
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
        const recordedFind = wrapped['findById'];
        wrapped['findById'] = async (...args: unknown[]): Promise<unknown> => {
          await readGate.promise;
          return await (recordedFind as (...a: unknown[]) => Promise<unknown>)(...args);
        };
        return wrapped as unknown as IDataSource;
      };
      return txn;
    });
    let late: Promise<unknown> | undefined;
    await hooked.transaction(async (uow) => {
      const repo = uow.getRepository<User>('User');
      // NOT awaited: the work returns while the write is still inside its
      // `before` read, and the transaction commits underneath it.
      late = repo.delete('kept');
    });
    // The commit has run. Release the parked read: the write must refuse at
    // its next source call — the raw delete must never reach the ended
    // transaction's source, and the row must survive.
    readGate.resolve();
    await expect(late).rejects.toThrow(ENDED_REFUSAL);
    expect(calls).toEqual(['findById']);
    expect(await hooked.getRepository<User>('User').findById('kept')).not.toBeNull();
  });

  it('an unawaited create of an encrypted entity refuses after the commit while its encryption is still running, and the raw create never runs (cr-6e45b2a0)', async () => {
    // The cipher's key lookup is PARKED on a gate: an encrypted entity's
    // create awaits its encryption before the raw write, so the commit below
    // lands inside that await — the gap the wrapper-level guard cannot see.
    const encryptGate = Promise.withResolvers<void>();
    const base = createFieldKeyring(globalThis.crypto.subtle, {
      current: 'v1',
      keys: { v1: 'enc-key-0123456789-0123456789-01234567' },
    });
    const keyring: IFieldKeyring = {
      currentKeyId: base.currentKeyId,
      encryptionKey: async (keyId) => {
        await encryptGate.promise;
        return await base.encryptionKey(keyId);
      },
      blindIndexKey: (): Promise<CryptoKey | undefined> => base.blindIndexKey(),
    };
    applyFieldEncryption(
      service,
      {
        plans: compileEncryptionPlans({ entities: { Secret: { fields: { name: true } } } }),
        cipher: new FieldCipher(
          keyring,
          {
            subtle: globalThis.crypto.subtle,
            randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
          },
          'refuse',
        ),
      },
      indexPlansByEntityKey(
        adapter as unknown as IDatabaseAdapter,
        compileEncryptionPlans({ entities: { Secret: { fields: { name: true } } } }),
      ),
    );
    let late: Promise<unknown> | undefined;
    await service.transaction(async (uow) => {
      const repo = uow.getRepository<Record<string, unknown>>('Secret');
      // NOT awaited: the work returns while the create is still encrypting,
      // and the transaction commits underneath it.
      late = repo.create({ id: 's1', name: 'plain' });
    });
    encryptGate.resolve();
    await expect(late).rejects.toThrow(ENDED_REFUSAL);
    // The raw create never ran: an UNENCRYPTED view of the same store finds
    // no row — not even ciphertext.
    const raw = new DatabaseService(
      adapter as unknown as IDatabaseAdapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
    );
    expect(await raw.getRepository<Record<string, unknown>>('Secret').findById('s1')).toBeNull();
  });

  it('a transaction-scoped statement run after the commit refuses and reaches no adapter call', async () => {
    // The recording fake: the transaction is decorated with the statement
    // seam a PostgreSQL Drizzle transaction carries, and every statement
    // that reaches it is recorded — so "the adapter receives no call for it"
    // is observable.
    const statements: string[] = [];
    const originalBegin = adapter.beginTransaction.bind(adapter);
    vi.spyOn(adapter, 'beginTransaction').mockImplementation(async (options) => {
      const txn = await originalBegin(options);
      (
        txn as IAdapterTransaction & {
          [TRANSACTION_STATEMENT](sql: string): Promise<void>;
        }
      )[TRANSACTION_STATEMENT] = (sql: string): Promise<void> => {
        statements.push(sql);
        return Promise.resolve();
      };
      return txn;
    });
    let outerUow: IUnitOfWork | undefined;
    await service.transaction(async (uow) => {
      outerUow = uow;
      // The seam works while the transaction is live.
      await runTransactionStatement(uow, 'SELECT 1');
    });
    expect(statements).toEqual(['SELECT 1']);
    // Once the transaction committed, the unit of work's statement seam
    // refuses — the statement would run on a connection back in the pool.
    await expect(
      runTransactionStatement(outerUow!, 'SET LOCAL search_path TO "t"'),
    ).rejects.toThrow(ENDED_REFUSAL);
    expect(statements).toEqual(['SELECT 1']);
  });

  it("rethrowing ANOTHER service's TransactionRollbackOnlyError still rolls this transaction back", async () => {
    const otherAdapter = new MemoryAdapter();
    await otherAdapter.connect();
    const other = new DatabaseService(
      otherAdapter as unknown as IDatabaseAdapter,
      (entity) => otherAdapter.createDataSource(entity),
      'memory',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      <T>() => createAsyncContext<T>(),
    );
    const rollback = vi.fn();
    const begin = adapter.beginTransaction.bind(adapter);
    vi.spyOn(adapter, 'beginTransaction').mockImplementation(async (options) => {
      const txn = await begin(options);
      const original = txn.rollback.bind(txn);
      txn.rollback = async () => {
        rollback();
        await original();
      };
      return txn;
    });
    const foreign = await other
      .transaction(async () => {
        await other
          .transaction(async () => {
            throw new Error('inner');
          })
          .catch(() => {});
      })
      .catch((error: unknown) => error);
    expect(foreign).toBeInstanceOf(TransactionRollbackOnlyError);
    const outcome = service.transaction(async (uow) => {
      await uow.getRepository<User>('User').create({ id: 'foreign' });
      throw foreign;
    });
    await expect(outcome).rejects.toBe(foreign);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(await service.getRepository<User>('User').findById('foreign')).toBeNull();
  });

  it('two concurrent outer transactions do not join each other', async () => {
    const begin = vi.spyOn(adapter, 'beginTransaction');
    const uows: IUnitOfWork[] = [];
    await Promise.all([
      service.transaction(async (uow) => {
        uows.push(uow);
        await service.transaction(async () => {});
      }),
      service.transaction(async (uow) => {
        uows.push(uow);
        await service.transaction(async () => {});
      }),
    ]);
    expect(begin).toHaveBeenCalledTimes(2);
    expect(uows.length).toBe(2);
    expect(uows[0]).not.toBe(uows[1]);
  });

  it('a DatabasePlugin app whose runtime lacks createAsyncContext logs the warn once at register', async () => {
    const logs: { message: string; meta: unknown }[] = [];
    const app = createApplication({
      plugins: [
        {
          name: 'test-runtime',
          version: '0.1.0',
          // The fixture runtime predates `createAsyncContext` and has none —
          // the degradation path the plugin must announce.
          provides: [CAPABILITIES.RUNTIME],
          register(ctx: IPluginContext) {
            ctx.services.register(CAPABILITIES.RUNTIME, createFakeRuntime());
          },
        },
        {
          name: 'logger',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx: IPluginContext) {
            ctx.services.register(CAPABILITIES.LOGGER, {
              warn(message: string, meta: unknown): void {
                logs.push({ message, meta });
              },
            } as ILogger);
          },
        },
        DatabasePlugin(),
      ],
    });
    await app.start();
    expect(logs).toHaveLength(1);
    expect(logs[0]?.message).toBe(
      'Nested transaction() calls cannot join their caller: the runtime has no createAsyncContext',
    );
    expect(logs[0]?.meta).toEqual({
      hint: 'Use a runtime from @setu-ts/runtime, or pass the unit of work down',
    });
    await app.stop();
  });
});
