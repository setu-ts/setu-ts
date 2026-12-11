/**
 * Unit of Work implementation wrapping an {@linkcode ITransaction} and
 * providing transaction-scoped repository access.
 *
 * @module
 */
import type { EntityKey, ITransaction } from '@setu-ts/common';
import type { IRepository, IUnitOfWork } from '../interfaces/index.ts';
import type { DatabaseAdapterType } from '../interfaces/index.ts';
import {
  assertDrizzleAdapter,
  DRIZZLE_QUERY_HANDLE,
  type DrizzleQueryHandleProvider,
  readDrizzleQueryHandle,
} from '../query/drizzle-query.ts';
import {
  runTransactionStatement,
  TRANSACTION_STATEMENT,
  type TransactionStatementProvider,
} from '../query/transaction-statement.ts';

/**
 * The refusal every use of an ended unit of work raises — a plain `Error`,
 * never a new exported class: the condition is a programmer error (a write
 * scheduled past the commit), not a driver condition.
 */
const ENDED_MESSAGE = 'The unit of work has ended: its transaction was committed or rolled back';

/**
 * The units of work whose transaction has ended (committed or rolled back),
 * marked by {@linkcode markUnitOfWorkEnded}. Module-private: the check lives
 * in {@linkcode UnitOfWork.getRepository}, the marker in the database
 * service's transaction path, and no other module may end one.
 */
const ENDED = new WeakSet<IUnitOfWork>();

/**
 * Marks a unit of work as ended: the database service calls this the moment
 * the transaction's `work` settles — BEFORE the commit or rollback runs — so
 * from then on every `getRepository()` call on the unit of work refuses, every
 * data-source call made through a repository it already handed out (and
 * through the SILENT scope a data-change event carries) is refused by the
 * guard wrapped around its scoped data source, and the unit of work's
 * Drizzle query handle and transaction-scoped statement seams refuse too. A
 * write that runs after the commit would otherwise reach a transaction that
 * is over — on PostgreSQL the connection is back in the pool, inside someone
 * else's transaction.
 *
 * Internal — not exported from the package barrel: the plugin's service is
 * the one caller.
 *
 * @internal
 * @param uow - The unit of work whose transaction has ended
 * @since 0.14.0
 */
export function markUnitOfWorkEnded(uow: IUnitOfWork): void {
  ENDED.add(uow);
}

/**
 * Concrete Unit of Work that holds a transaction and delegates repository
 * creation to the database service within the transaction boundary.
 *
 * It does not commit or roll back: `IDatabaseService.transaction()` owns the
 * transaction it opened. Return from `work` to commit; throw to roll back.
 * (Before 0.14.0 this class also had `commit()` and `rollback()`, which
 * finalized the adapter transaction a second time behind the service's back.)
 *
 * @since 0.1.0
 */
export class UnitOfWork implements IUnitOfWork {
  /** Creates a Unit of Work over one active adapter transaction. */
  constructor(
    /** The underlying transaction handle from the adapter. */
    private readonly _transaction: ITransaction,
    /** Factory that creates a repository for the given entity name. */
    private readonly _repoFactory: (entity: string) => IRepository<unknown>,
    /** Adapter identity for package-created scopes; omitted by legacy direct callers. */
    private readonly _adapterType?: DatabaseAdapterType | undefined,
  ) {
    // The typed-query seam (M70j) is attached here rather than declared as a
    // computed-key method: a computed-key class member cannot be emitted under
    // `isolatedDeclarations` (TS9038) even with an explicit type, so the
    // symbol key is assigned through the structural provider cast and read
    // back structurally by `readDrizzleQueryHandle` — the runtime shape is
    // unchanged.
    (this as unknown as DrizzleQueryHandleProvider)[DRIZZLE_QUERY_HANDLE] = () => {
      // M148 fix round 2 (M1): the handle seam refuses once the unit of work
      // has ended. Every read of the seam goes through this provider — both
      // `readDrizzleQueryHandle` and `getDrizzleTransaction` call it — so it
      // is the single choke point: a native transaction handle read past the
      // commit would hand back a connection that is back in the pool.
      if (ENDED.has(this)) {
        throw new Error(ENDED_MESSAGE);
      }
      assertDrizzleAdapter(this._adapterType);
      const handle = readDrizzleQueryHandle(this._transaction);
      if (handle.scope !== 'transaction') {
        throw new Error(
          "Drizzle query access expected 'transaction' scope but received 'outer' scope.",
        );
      }
      return handle;
    };
    // M148: the transaction-scoped statement seam is forwarded the same
    // structural way — the unit of work carries `[TRANSACTION_STATEMENT](sql)`
    // that runs the statement on the adapter transaction it holds. Scopes
    // whose transaction cannot run one (a non-PostgreSQL Drizzle dialect,
    // another adapter) carry no member there, and `runTransactionStatement`
    // refuses by name.
    // M148 fix round 2 (M1): the forward refuses once the unit of work has
    // ended — the statement would run on a connection that is back in the
    // pool. The refusal rejects (the member is Promise-returning) rather
    // than throwing synchronously, so `runTransactionStatement`'s callers
    // see one failure shape.
    (this as unknown as TransactionStatementProvider)[TRANSACTION_STATEMENT] = async (
      sql: string,
    ): Promise<void> => {
      if (ENDED.has(this)) {
        throw new Error(ENDED_MESSAGE);
      }
      await runTransactionStatement(this._transaction, sql);
    };
  }

  /** @inheritdoc */
  getRepository<Entity, Id extends EntityKey = string>(entity: string): IRepository<Entity, Id> {
    // The check precedes the factory: a repository built after the commit
    // would wrap a data source bound to a transaction that is over, and the
    // factory's `createDataSource` call would touch the adapter for it.
    if (ENDED.has(this)) {
      throw new Error(ENDED_MESSAGE);
    }
    return this._repoFactory(entity) as IRepository<Entity, Id>;
  }
}
