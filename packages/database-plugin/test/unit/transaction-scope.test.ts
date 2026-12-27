/* eslint-disable require-await -- work callbacks are Promise-returning by IDatabaseService.transaction */
/**
 * The transaction-scope seam: the module-level registry of live
 * services' ambient contexts, `onSettled()` registering one callback on
 * every open transaction across them, and the `ITransactionScope`
 * `DatabasePlugin` registers — the bare token for the default instance,
 * `transaction-scope.<name>` for a named one. The services are built the
 * way the nested-transaction tests build them: the memory adapter with the
 * runtime's REAL `createAsyncContext`.
 *
 * The first test runs while the module-level registry is still empty — it
 * must stay first: no service in this file has been constructed before it.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IAdapterTransaction,
  IAsyncContext,
  IDatabaseAdapter,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { DatabaseService } from '../../src/services/database-service.ts';
import { constructDatabaseService, DatabasePlugin } from '../../src/plugin/database-plugin.ts';
import {
  isTransactionOpen,
  onSettled,
  transactionContextCount,
} from '../../src/services/transaction-scope-registry.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { TransactionRollbackOnlyError } from '../../src/errors.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';

/** One row, identified by `id` — the shape every case here writes. */
interface User {
  id: string;
  name?: string;
}

/** A logger recording the warnings the service emits. */
interface RecordingLogger {
  readonly warnings: Array<{ message: string; meta: Record<string, unknown> }>;
  readonly debug: (msg: string, meta?: Record<string, unknown>) => void;
  readonly warn: (msg: string, meta?: Record<string, unknown>) => void;
}

/** The logger shape the service's settle-failure seam accepts. */
interface ServiceLogger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  warn?(msg: string, meta?: Record<string, unknown>): void;
}

/** Builds the recording logger: every warning lands in `warnings`. */
function buildRecordingLogger(): RecordingLogger {
  const warnings: Array<{ message: string; meta: Record<string, unknown> }> = [];
  return {
    warnings,
    debug: (): void => {},
    warn: (message: string, meta?: Record<string, unknown>): void => {
      warnings.push({ message, meta: meta ?? {} });
    },
  };
}

/**
 * Flushes the microtask queue: a detached settle-listener failure lands
 * before the next macrotask, so a warning is observable by then.
 */
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve): void => {
    globalThis.setTimeout(resolve, 0);
  });
}

describe('ITransactionScope — the onSettled seam', () => {
  /**
   * Builds the service the way the plugin builds it: the memory adapter and
   * the runtime's real `createAsyncContext` as the last constructor argument,
   * or — for the negative case — nothing.
   */
  const build = async (withContext: boolean, logger?: ServiceLogger): Promise<DatabaseService> => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    return new DatabaseService(
      adapter as unknown as IDatabaseAdapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
      undefined,
      logger,
      undefined,
      undefined,
      undefined,
      withContext ? <T>() => createAsyncContext<T>() : undefined,
    );
  };

  /** A test-runtime plugin carrying (or not) the real `createAsyncContext`. */
  const runtimePlugin = (withContext: boolean): IPlugin => {
    const base = createFakeRuntime();
    // `Object.assign`, not a spread: the fake runtime's `subtle` getter
    // THROWS, and a spread would evaluate every getter on the target. The
    // plugin path here never reads `subtle` (no encryption options), so the
    // only thing added is the ambient-context factory.
    const runtime: IRuntimeServices = withContext
      ? Object.assign(base, {
          createAsyncContext: <T>(): IAsyncContext<T> => createAsyncContext<T>(),
        })
      : base;
    return {
      name: 'test-runtime',
      version: '0.1.0',
      provides: [CAPABILITIES.RUNTIME],
      register(ctx: IPluginContext): void {
        ctx.services.register(CAPABILITIES.RUNTIME, runtime);
      },
    };
  };

  it('onSettled with no open transaction returns false and never calls the callback', async () => {
    // FIRST test in the file: no service has been constructed yet, so the
    // module-level registry is still empty — the shape of a runtime without
    // `createAsyncContext`, where nothing was ever registered.
    const callback = vi.fn((_committed: boolean): void => {});
    expect(onSettled(callback)).toBe(false);
    expect(callback).not.toHaveBeenCalled();

    // A live service with NO open transaction answers the same way.
    const service = await build(true);
    expect(onSettled(callback)).toBe(false);
    expect(callback).not.toHaveBeenCalled();
    await service.close();
  });

  it('a rolled-back transaction reports committed false, after the transaction has ended', async () => {
    const service = await build(true);
    const outcomes: boolean[] = [];
    let openAtCallback: boolean | undefined;
    let fired = 0;
    await expect(
      service.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'a' });
        const registered = onSettled((committed): void => {
          fired++;
          outcomes.push(committed);
          // The transaction has ENDED when the callback runs: nothing is
          // open in this context any more, so a fresh registration finds
          // nothing to attach to.
          openAtCallback = onSettled((_other): void => {});
        });
        expect(registered).toBe(true);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(fired).toBe(1);
    expect(outcomes).toEqual([false]);
    expect(openAtCallback).toBe(false);
    // The rollback discarded the row.
    expect(await service.getRepository<User>('User').findById('a')).toBeNull();
    await service.close();
  });

  it('a committed transaction reports committed true', async () => {
    const service = await build(true);
    let committedValue: boolean | undefined;
    let fired = 0;
    await service.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'a' });
      expect(
        onSettled((committed): void => {
          fired++;
          committedValue = committed;
        }),
      ).toBe(true);
    });
    expect(fired).toBe(1);
    expect(committedValue).toBe(true);
    expect(await service.getRepository<User>('User').findById('a')).not.toBeNull();
    await service.close();
  });

  it('a refused commit (TransactionRollbackOnlyError) reports committed false', async () => {
    const service = await build(true);
    let committedValue: boolean | undefined;
    await expect(
      service.transaction(async (uow): Promise<void> => {
        await uow.getRepository<User>('User').create({ id: 'outer' });
        expect(
          onSettled((committed): void => {
            committedValue = committed;
          }),
        ).toBe(true);
        try {
          await service.transaction(async (): Promise<void> => {
            throw new Error('nested failed');
          });
        } catch {
          // Swallowed on purpose: the outer work returns from it, and the
          // unit of work is marked rollback-only.
        }
      }),
    ).rejects.toBeInstanceOf(TransactionRollbackOnlyError);
    expect(committedValue).toBe(false);
    expect(await service.getRepository<User>('User').findById('outer')).toBeNull();
    await service.close();
  });

  it('a refused commit by the driver reports committed false and the caller sees the commit error', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const begin = adapter.beginTransaction.bind(adapter);
    vi.spyOn(adapter, 'beginTransaction').mockImplementation(
      async (): Promise<IAdapterTransaction> => {
        const txn = await begin();
        txn.commit = async (): Promise<void> => {
          throw new Error('commit refused');
        };
        return txn;
      },
    );
    const service = new DatabaseService(
      adapter as unknown as IDatabaseAdapter,
      (entity) => adapter.createDataSource(entity),
      'memory',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      <T>() => createAsyncContext<T>(),
    );
    let committedValue: boolean | undefined;
    const rejection = await service
      .transaction(async (uow): Promise<void> => {
        expect(
          onSettled((committed): void => {
            committedValue = committed;
          }),
        ).toBe(true);
        await uow.getRepository<User>('User').create({ id: 'a' });
      })
      .catch((error: unknown): unknown => error);
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe('commit refused');
    // The commit was refused: the settle outcome is `false`, and the row the
    // rolled-back transaction wrote never reached the store.
    expect(committedValue).toBe(false);
    expect(await service.getRepository<User>('User').findById('a')).toBeNull();
    await service.close();
  });

  it('with two services open the callback fires once after both ended — false if either rolled back', async () => {
    const serviceA = await build(true);
    const serviceB = await build(true);
    const outcomes: boolean[] = [];
    let fired = 0;
    // B rolls back inside A's work; A catches the failure and commits.
    await serviceA.transaction(async (uowA): Promise<void> => {
      await serviceB
        .transaction(async (uowB): Promise<void> => {
          await uowB.getRepository<User>('User').create({ id: 'b' });
          expect(
            onSettled((committed): void => {
              fired++;
              outcomes.push(committed);
            }),
          ).toBe(true);
          throw new Error('b fails');
        })
        .catch((): void => {
          // A catches B's failure: B's transaction rolled back, A's continues.
        });
      await uowA.getRepository<User>('User').create({ id: 'a' });
    });
    expect(fired).toBe(1);
    expect(outcomes).toEqual([false]);
    // B's rollback discarded its row; A's commit kept its own.
    expect(await serviceB.getRepository<User>('User').findById('b')).toBeNull();
    expect(await serviceA.getRepository<User>('User').findById('a')).not.toBeNull();
    await serviceA.close();
    await serviceB.close();
  });

  it('with two services open the callback fires once after both ended — true when every one committed', async () => {
    const serviceA = await build(true);
    const serviceB = await build(true);
    const outcomes: boolean[] = [];
    let fired = 0;
    await serviceA.transaction(async (uowA): Promise<void> => {
      await serviceB.transaction(async (uowB): Promise<void> => {
        await uowB.getRepository<User>('User').create({ id: 'b' });
        expect(
          onSettled((committed): void => {
            fired++;
            outcomes.push(committed);
          }),
        ).toBe(true);
      });
      await uowA.getRepository<User>('User').create({ id: 'a' });
    });
    expect(fired).toBe(1);
    expect(outcomes).toEqual([true]);
    expect(await serviceB.getRepository<User>('User').findById('b')).not.toBeNull();
    expect(await serviceA.getRepository<User>('User').findById('a')).not.toBeNull();
    await serviceA.close();
    await serviceB.close();
  });

  it('a registration made inside a nested joined call fires when the OUTER transaction ends', async () => {
    const service = await build(true);
    let fired = 0;
    let committedValue: boolean | undefined;
    await service.transaction(async (uow): Promise<void> => {
      await service.transaction(async (): Promise<void> => {
        // Joined: the nested call shares the outer state — it has no
        // transaction of its own to end.
        expect(
          onSettled((committed): void => {
            fired++;
            committedValue = committed;
          }),
        ).toBe(true);
      });
      // Nothing fired yet: the outer transaction is still open.
      expect(fired).toBe(0);
      await uow.getRepository<User>('User').create({ id: 'a' });
    });
    expect(fired).toBe(1);
    expect(committedValue).toBe(true);
    await service.close();
  });

  it('a throwing callback is logged at warn and does not affect the commit', async () => {
    const logger = buildRecordingLogger();
    const service = await build(true, logger);
    await service.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'a' });
      onSettled((): void => {
        throw new Error('callback failed');
      });
    });
    // The commit succeeded regardless of the listener's failure.
    expect(await service.getRepository<User>('User').findById('a')).not.toBeNull();
    await flushMicrotasks();
    expect(logger.warnings).toHaveLength(1);
    expect(logger.warnings[0]?.message).toContain('settle listener');
    await service.close();
  });

  it('a failing callback does not stop the listeners after it', async () => {
    const logger = buildRecordingLogger();
    const service = await build(true, logger);
    let secondFired = false;
    await service.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'a' });
      onSettled((): void => {
        throw new Error('first failed');
      });
      onSettled((): void => {
        secondFired = true;
      });
    });
    expect(await service.getRepository<User>('User').findById('a')).not.toBeNull();
    await flushMicrotasks();
    expect(secondFired).toBe(true);
    // Only the failing listener is reported.
    expect(logger.warnings).toHaveLength(1);
    await service.close();
  });

  it('a failing callback is still contained when the service carries no logger', async () => {
    const service = await build(true);
    await service.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'a' });
      onSettled((): void => {
        throw new Error('callback failed');
      });
    });
    expect(await service.getRepository<User>('User').findById('a')).not.toBeNull();
    await service.close();
  });

  it('a logger without a warn member still contains a failing callback', async () => {
    const service = await build(true, {
      // No `warn` at all — the seam's optional arm.
      debug: (): void => {},
    });
    await service.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'a' });
      onSettled((): void => {
        throw new Error('callback failed');
      });
    });
    expect(await service.getRepository<User>('User').findById('a')).not.toBeNull();
    await service.close();
  });

  it('a throwing logger never reaches the transaction caller either', async () => {
    const service = await build(true, {
      debug: (): void => {},
      warn: (): void => {
        throw new Error('logger failed');
      },
    });
    await service.transaction(async (uow): Promise<void> => {
      await uow.getRepository<User>('User').create({ id: 'a' });
      onSettled((): void => {
        throw new Error('callback failed');
      });
    });
    expect(await service.getRepository<User>('User').findById('a')).not.toBeNull();
    await service.close();
  });

  it('a closed service leaves the registry — no growth across a create/close loop', async () => {
    const before = transactionContextCount();
    for (let i = 0; i < 5; i++) {
      const service = await build(true);
      expect(transactionContextCount()).toBe(before + 1);
      await service.close();
      expect(transactionContextCount()).toBe(before);
    }
    expect(transactionContextCount()).toBe(before);
  });

  it('a service built without createAsyncContext never enters the registry', async () => {
    const before = transactionContextCount();
    const plain = await build(false);
    expect(transactionContextCount()).toBe(before);
    await plain.close();
    expect(transactionContextCount()).toBe(before);
  });

  it('a runtime without createAsyncContext registers nothing, and onSettled answers false', async () => {
    // The fixture runtime predates `createAsyncContext` and has none — the
    // degradation path: the ONE construction path passes no factory, so the
    // service registers nothing and nothing is ever open.
    const runtime = createFakeRuntime();
    const before = transactionContextCount();
    const { service } = await constructDatabaseService(undefined, runtime, undefined);
    expect(transactionContextCount()).toBe(before);
    const callback = vi.fn((_committed: boolean): void => {});
    expect(onSettled(callback)).toBe(false);
    expect(callback).not.toHaveBeenCalled();
    await service.close();
    expect(transactionContextCount()).toBe(before);
  });

  it('the default instance provides the bare token and a named one the derived token', () => {
    expect(DatabasePlugin().provides).toContain(CAPABILITIES.TRANSACTION_SCOPE);
    expect(DatabasePlugin({ name: 'secondary' }).provides).toContain('transaction-scope.secondary');
  });

  it('default and named instances start together — no duplicate provider', async () => {
    const app = createApplication({
      plugins: [runtimePlugin(true), DatabasePlugin(), DatabasePlugin({ name: 'secondary' })],
    });
    await app.start();
    expect(app.services.has(CAPABILITIES.TRANSACTION_SCOPE)).toBe(true);
    expect(app.services.has('transaction-scope.secondary')).toBe(true);
    await app.stop();
  });

  it('the scope the plugin registers defers through a live service transaction', async () => {
    const app = createApplication({
      plugins: [runtimePlugin(true), DatabasePlugin()],
    });
    await app.start();
    const db = app.services.get(CAPABILITIES.DATABASE);
    const scope = app.services.get(CAPABILITIES.TRANSACTION_SCOPE);
    let committedValue: boolean | undefined;
    let fired = 0;
    // Outside a transaction: nothing is open, nothing is registered.
    expect(
      scope.onSettled((_committed): void => {
        fired++;
      }),
    ).toBe(false);
    await db.transaction(async (uow): Promise<void> => {
      expect(
        scope.onSettled((committed): void => {
          fired++;
          committedValue = committed;
        }),
      ).toBe(true);
      await uow.getRepository<User>('User').create({ id: 'a' });
    });
    expect(fired).toBe(1);
    expect(committedValue).toBe(true);
    await app.stop();
  });

  it('isTransactionOpen scans the open state onSettled uses and registers nothing', async () => {
    const service = await build(true);
    // No open transaction: nothing is open.
    expect(isTransactionOpen()).toBe(false);
    await service.transaction(async (uow): Promise<void> => {
      // Inside: a transaction is open — and the scan registers nothing.
      expect(isTransactionOpen()).toBe(true);
      // The scan consumed nothing: onSettled still finds the same open
      // transaction and attaches to it.
      expect(onSettled((_committed): void => {})).toBe(true);
      await uow.getRepository<User>('User').create({ id: 'a' });
    });
    // After the transaction ended: nothing is open again.
    expect(isTransactionOpen()).toBe(false);
    await service.close();
  });

  it("the scope's isOpen reports an open transaction without registering", async () => {
    const app = createApplication({
      plugins: [runtimePlugin(true), DatabasePlugin()],
    });
    await app.start();
    const db = app.services.get(CAPABILITIES.DATABASE);
    const scope = app.services.get(CAPABILITIES.TRANSACTION_SCOPE);
    // Outside any transaction: nothing is open.
    expect(scope.isOpen()).toBe(false);
    await db.transaction(async (uow): Promise<void> => {
      // Inside: a transaction is open — and isOpen registers nothing.
      expect(scope.isOpen()).toBe(true);
      await uow.getRepository<User>('User').create({ id: 'a' });
    });
    // After the transaction ended: nothing is open again.
    expect(scope.isOpen()).toBe(false);
    await app.stop();
  });

  it("the scope's openTransactions gives each open transaction as one lasting object", async () => {
    const app = createApplication({
      plugins: [runtimePlugin(true), DatabasePlugin(), DatabasePlugin({ name: 'other' })],
    });
    await app.start();
    const db = app.services.get(CAPABILITIES.DATABASE);
    const other = app.services.get('database.other') as typeof db;
    const scope = app.services.get(CAPABILITIES.TRANSACTION_SCOPE);
    const open = (): readonly object[] => scope.openTransactions?.() ?? [{}];
    expect(open()).toEqual([]);
    const seen: object[] = [];
    for (let i = 0; i < 2; i++) {
      await db.transaction(async (): Promise<void> => {
        const [mine] = open();
        seen.push(mine!);
        await other.transaction((): Promise<void> => {
          expect(open()).toHaveLength(2);
          expect(open()).toContain(mine);
          return Promise.resolve();
        });
        expect(open()).toHaveLength(1);
        expect(open()[0]).toBe(mine);
      });
    }
    expect(seen[0]).not.toBe(seen[1]);
    expect(open()).toEqual([]);
    await app.stop();
  });
});
