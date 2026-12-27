/**
 * The ambient-context registry behind `ITransactionScope.onSettled`.
 *
 * Every live `DatabaseService` built on a runtime that has
 * `createAsyncContext` adds its ambient transaction context here on
 * construction and removes it in `close()` — per-tenant services are
 * `DatabaseService` instances too, so they are covered without any
 * tenancy code knowing this exists. {@linkcode onSettled} collects every
 * registered context's state that is open (`!done`) in the CALLING async
 * context and attaches ONE shared waiter to each: the caller's callback
 * fires once after all of them have ended, `committed` true only when
 * every one committed. No context is ever cleared and no `run` chain is
 * built — a transaction ends on its own terms, and the callback is owed
 * that moment, whatever the caller's context holds meanwhile.
 *
 * Internal — not exported from the package barrel: the plugin is the one
 * consumer, and a caller reaches it through the `common` contract.
 *
 * @module
 * @since 0.14.0
 */
import type { IAsyncContext } from '@setu-ts/common';

/**
 * One settle listener: called with the transaction's outcome (`committed`
 * true only on a successful commit) once the transaction's commit or
 * rollback has finished. A listener may return a promise; its rejection is
 * reported by the settling transaction, never rethrown into it.
 *
 * @since 0.14.1
 */
export type TxSettleListener = (committed: boolean) => void | Promise<void>;

/**
 * The structural half of a `DatabaseService` transaction state this
 * registry reads and writes: whether the transaction has ended, and the
 * settle listeners it owes when it does. `DatabaseService`'s `TxState`
 * carries both members, so its contexts register here without this module
 * importing the service (the dependency runs the other way).
 *
 * @since 0.14.1
 */
export interface TxSettleState {
  /**
   * Set the moment the transaction's work settled — resolve OR reject —
   * BEFORE the commit or rollback runs: an open state is one whose
   * transaction can still be joined.
   */
  readonly done: boolean;
  /**
   * The settle listeners attached to this state, in attachment order. The
   * settling transaction calls each once, after its commit or rollback has
   * finished; a listener that throws or rejects is logged, never rethrown.
   */
  readonly settleListeners: TxSettleListener[];
}

/**
 * Every live service's ambient transaction context, in registration order.
 * A `Set`: one context per construction, and removal by `close()` is
 * idempotent — a double close cannot remove a second service's context.
 */
const contexts = new Set<IAsyncContext<TxSettleState>>();

/**
 * Adds a live service's ambient transaction context to the registry.
 *
 * @param context - The service's ambient transaction context
 * @since 0.14.1
 */
export function registerTransactionContext(context: IAsyncContext<TxSettleState>): void {
  contexts.add(context);
}

/**
 * Removes a closed service's ambient transaction context from the registry,
 * so {@linkcode onSettled} never attaches a waiter to a context whose
 * service is gone. Removing a context that is not registered is a no-op.
 *
 * @param context - The closed service's ambient transaction context
 * @since 0.14.1
 */
export function unregisterTransactionContext(context: IAsyncContext<TxSettleState>): void {
  contexts.delete(context);
}

/**
 * The number of live contexts the registry holds — the observable a test
 * reads to prove a closed service left it (no growth across a create/close
 * loop) without the registry being exported from the package barrel.
 *
 * @returns The registry's current size
 * @since 0.14.1
 */
export function transactionContextCount(): number {
  return contexts.size;
}

/**
 * The states of the transactions open (not `done`) in the calling async context across the live
 * services — the `ITransactionScope.openTransactions` member the `DatabasePlugin` registers. Each
 * transaction is the same object until it ends.
 *
 * @returns The open states, in the order their services were created
 * @since 0.15.0
 */
export function openTransactions(): readonly TxSettleState[] {
  const open: TxSettleState[] = [];
  for (const context of contexts) {
    const state = context.get();
    if (state !== undefined && !state.done) {
      open.push(state);
    }
  }
  return open;
}

/**
 * Registers `callback` on every transaction open (not `done`) in the
 * calling async context across the live services — the `ITransactionScope`
 * member the `DatabasePlugin` registers. None open: `false`, registering
 * nothing, and the caller runs its work immediately. Otherwise ONE shared
 * waiter is attached to each open state and `true` is returned: when the
 * last of them has ended the waiter calls `callback` once, with `committed`
 * true only when every one committed. A service constructed or closed
 * while the wait runs is not touched by this call — the waiters ride the
 * states collected HERE.
 *
 * @param callback - Invoked once after every collected transaction has
 *   ended; `true` only when every one committed
 * @returns `true` when at least one transaction was open and the callback
 *   was registered; `false` when none was
 * @since 0.14.1
 */
export function onSettled(callback: TxSettleListener): boolean {
  const open = openTransactions();
  if (open.length === 0) {
    // Nothing is open in the calling async context: the caller's work runs
    // immediately, exactly as on a runtime without `createAsyncContext`.
    return false;
  }
  let remaining = open.length;
  let committed = true;
  // ONE waiter shared by every collected state: each state's settling call
  // marks its own outcome and steps the count down, and the LAST state to
  // end fires the caller's callback exactly once. A callback that throws or
  // rejects rejects this waiter's promise, which the settling transaction
  // reports — it never reaches the transaction's caller.
  const waiter: TxSettleListener = async (stateCommitted: boolean): Promise<void> => {
    if (!stateCommitted) {
      committed = false;
    }
    remaining -= 1;
    if (remaining === 0) {
      await callback(committed);
    }
  };
  for (const state of open) {
    state.settleListeners.push(waiter);
  }
  return true;
}

/**
 * Reports whether any transaction is open (not `done`) in the calling async
 * context across the live services — the SAME scan {@linkcode onSettled}
 * makes, registering nothing. The `ITransactionScope.isOpen`
 * member the `DatabasePlugin` registers: `getOrSet` asks it before reading,
 * so a miss outside a transaction never reads the key twice.
 *
 * @returns `true` when at least one transaction is open in the calling
 *   async context
 * @since 0.14.1
 */
export function isTransactionOpen(): boolean {
  for (const context of contexts) {
    const state = context.get();
    if (state !== undefined && !state.done) {
      return true;
    }
  }
  return false;
}
