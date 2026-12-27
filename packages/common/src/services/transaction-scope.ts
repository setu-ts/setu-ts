/**
 * The transaction-scope seam — the one member a background
 * worker needs to run work AFTER every database transaction the caller's
 * async context holds has settled, so a cache write, a stale-while-
 * revalidate refresh, or a `getOrSet` loader the caller's transaction
 * triggered never runs INSIDE it and can never make it rollback-only.
 *
 * `@setu-ts/database-plugin` registers this under
 * `CAPABILITIES.TRANSACTION_SCOPE` (`transaction-scope.<name>` for a named
 * database instance); the cache plugin resolves the token it is configured
 * with — the bare token by default — at call time. The port
 * lives in `common` because the implementing package must name it without
 * importing the plugin that consumes it (AI_GUIDELINES §2.2).
 *
 * @module
 * @since 0.14.0
 */

/**
 * The seam a cache write, a stale-while-revalidate refresh, or a deferred
 * `getOrSet` loader defers through: the contract's one member registers that
 * work on the caller's open transactions and runs it once they have all
 * settled.
 */
export interface ITransactionScope {
  /**
   * Registers `callback` on every transaction open (not `done`) in the
   * calling async context across the live services, and invokes it once
   * after all of them have ended, with `committed` true only when every one
   * committed. Returns `false`, registering nothing, when none is open, so
   * the caller then runs its work immediately; a throwing callback is
   * logged at `warn` by the settling transaction and never reaches the
   * transaction's caller.
   *
   * @param callback - Invoked once after every open transaction has ended,
   *   with `true` only when every one committed
   * @returns `true` when at least one transaction was open and the callback
   *   was registered on it; `false` when none was
   * @since 0.14.0
   */
  onSettled(callback: (committed: boolean) => void): boolean;

  /**
   * Reports whether any live service has a transaction open (not `done`) in
   * the calling async context, registering NOTHING. `getOrSet`
   * asks it to choose the joined path — one read, one registration — over
   * the out-of-transaction coalesced path, so a plain miss costs exactly one
   * store read either way and a hit never registers.
   *
   * @returns `true` when a transaction is open in the calling async context
   * @since 0.14.0
   */
  isOpen(): boolean;

  /**
   * The transactions {@linkcode onSettled} would wait for, one object each. A transaction is
   * represented by the same object for as long as it is open, so a value kept beside it (in a
   * `WeakMap`) is visible inside that transaction only. The cache plugin uses it to give a value
   * that was `set` inside a transaction to later reads in the same transaction, before the commit.
   *
   * Without this member such a read goes to the store, where the value is missing until the commit.
   *
   * @returns The open transactions of the calling async context; empty when there is none
   * @since 0.15.0
   */
  openTransactions?(): readonly object[];
}
