/** Commit guard for databases that end a transaction without failing its commit. @module */
import type { IAsyncContext, IDataSource } from '@setu-ts/common';
import { TransactionRollbackOnlyError } from '../errors.ts';
import { isAbortedTransaction } from '../errors/classify.ts';

/** The calls of one transaction that wait for each other. */
interface CallQueue {
  /** The transaction the calls belong to. */
  readonly owner: object;
  /** The queue of the call this one was made from, in any transaction. */
  readonly parent: CallQueue | undefined;
  /** Whether the call this queue belongs to still runs; `true` for the transaction's own. */
  open: boolean;
  last: Promise<unknown>;
}

/** Internal key under which a transaction handle takes the context of its calls. */
export const CALL_CONTEXT: unique symbol = Symbol('setu.database.call-context');

/** Internal structural member of a handle whose calls run one at a time. */
export interface CallContextConsumer {
  /**
   * Takes the context that tells a call made from inside another one, for
   * example by a Prisma client extension. Without it such a call would wait for
   * the call that waits for it, as a call started elsewhere still does when a
   * running one awaits it.
   */
  [CALL_CONTEXT](context: IAsyncContext<CallQueue>): void;
}

interface ITransactionOutcome extends CallContextConsumer {
  mark(): void;
  observe<S extends IDataSource>(source: S): S;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * The most states one commit asks for, far above the times one call sends a
 * further statement after an answer. Only a call that never settles, or a long
 * run of calls the work did not await, gets there; neither may hold the commit
 * where the state is asked for. Where calls run one at a time, the commit waits
 * for them, as the connection itself would make it, and looks for further ones at
 * most this many times.
 */
const MAX_PROBES = 64;

/**
 * Track possible statement failures and refuse the commit of a transaction the
 * database has already ended.
 *
 * @param probe - Asks the open transaction for its state before the commit
 * @param commit - Commits the transaction
 * @param rollback - Rolls it back
 * @param ends - Whether an error means the database ended the transaction. When it
 *   is given, the calls of the transaction run one at a time, and none runs after
 *   a call that failed with such an error. A call made from inside another one runs
 *   within it. An error is not seen when the outer call sends the statement itself,
 *   as a Prisma client extension does, and catches it.
 * @param restart - Opens a new transaction on the connection after such an error,
 *   before the failed call rejects, so the rollback also covers a statement the
 *   work sends without `observe`. None opens once the rollback began, and a
 *   rollback waits for one that is opening
 * @example
 * const outcome = transactionOutcome(probe, commit, rollback);
 * await outcome.commit();
 * @since 0.15.0
 */
export function transactionOutcome(
  probe: (() => Promise<unknown>) | undefined,
  commit: () => Promise<void>,
  rollback: () => Promise<void>,
  ends?: (error: unknown) => boolean,
  restart?: () => Promise<void>,
): ITransactionOutcome {
  if (probe === undefined && ends === undefined) {
    return {
      mark: () => {},
      observe: (source) => source,
      commit,
      rollback,
      [CALL_CONTEXT]: () => {},
    };
  }
  let ended = false;
  let closed = false;
  let context: IAsyncContext<CallQueue> | undefined;
  const root: CallQueue = { owner: {}, parent: undefined, open: true, last: Promise.resolve() };
  let failures = 0;
  let running = 0;
  let committing: Promise<void> | undefined;
  let rollingBack: Promise<void> | undefined;
  let restarting: Promise<void> | undefined;

  const rollBackOnce = (): Promise<void> => {
    closed = true;
    // A new transaction after the rollback would stay open on the pooled connection.
    rollingBack ??= restarting === undefined ? rollback() : restarting.then(rollback);
    return rollingBack;
  };
  /** The refusal for an aborted transaction, `null` when it is usable, or `undefined` when unknown. */
  const ask = (): Promise<TransactionRollbackOnlyError | null | undefined> =>
    Promise.resolve()
      .then(probe)
      .then(
        () => null,
        (error: unknown) =>
          isAbortedTransaction(error)
            ? new TransactionRollbackOnlyError('failed-statement')
            : undefined,
      );
  /** Runs a call after the ones it waits for, unless one of them ended the transaction. */
  const inOrder = (call: () => Promise<unknown>): Promise<unknown> => {
    let parent = context?.get();
    // A closed queue never opens again, so no call keeps it.
    while (parent?.open === false) parent = parent.parent;
    let queue = parent;
    while (queue !== undefined && !(queue.open && queue.owner === root.owner)) queue = queue.parent;
    queue ??= root;
    const own: CallQueue = { owner: root.owner, parent, open: true, last: Promise.resolve() };
    const result = queue.last.then(async () => {
      if (ended) throw new TransactionRollbackOnlyError('failed-statement');
      // Its turn came after the connection went back to the pool.
      if (closed) throw new Error('The transaction has finished; await every call inside it.');
      try {
        return await (context === undefined ? call() : context.run(own, call));
      } catch (error) {
        if (!ended && ends!(error)) {
          ended = true;
          if (!closed) {
            restarting = restart?.().catch(() => {});
            await restarting;
          }
        }
        throw error;
      }
    });
    queue.last = (async (): Promise<void> => {
      await result.catch(() => {});
      own.open = false;
      await own.last;
    })();
    return result;
  };
  const finish = async (): Promise<void> => {
    // Calls the work did not await come first: one of them may end it.
    for (let waited = 0, seen; seen !== root.last && waited < MAX_PROBES; waited += 1) {
      seen = root.last;
      await seen;
    }
    if (ended) {
      await rollBackOnce().catch(() => {});
      throw new TransactionRollbackOnlyError('failed-statement');
    }
    let answered = 0;
    // A call the work did not await may still fail, so it counts as a possible
    // failure, and is asked about again while it runs.
    for (let asked = 0; probe !== undefined && asked < MAX_PROBES; asked += 1) {
      if (rollingBack !== undefined || (failures === answered && running === 0)) break;
      answered = failures;
      // Only an explicit aborted-state verdict changes the outcome. A successful
      // probe also covers an application that recovered through a savepoint.
      const refusal = await ask();
      if (refusal === undefined) break;
      if (refusal !== null) {
        await rollBackOnce().catch(() => {});
        throw refusal;
      }
    }
    closed = true;
    await commit();
  };

  return {
    mark: () => {
      failures += 1;
    },
    observe: <S extends IDataSource>(source: S): S => {
      const wrapped = { ...source } as Record<string, unknown>;
      for (const [name, value] of Object.entries(source)) {
        if (typeof value !== 'function') continue;
        const method = value as (...args: unknown[]) => unknown;
        wrapped[name] = async (...args: unknown[]): Promise<unknown> => {
          running += 1;
          try {
            const call = (): Promise<unknown> => Promise.resolve(method.apply(source, args));
            return await (ends === undefined ? call() : inOrder(call));
          } catch (error) {
            failures += 1;
            throw error;
          } finally {
            running -= 1;
          }
        };
      }
      return wrapped as unknown as S;
    },
    commit: () => (committing ??= finish()),
    rollback: rollBackOnce,
    [CALL_CONTEXT]: (shared) => {
      context = shared;
    },
  };
}
