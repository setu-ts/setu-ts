/**
 * The transaction-runner seam: the one member a decorator needs to run a
 * method as a database transaction's work, without naming the database
 * plugin.
 *
 * `@setu-ts/database-plugin`'s `IDatabaseService` extends it, so the service
 * registered under `CAPABILITIES.DATABASE` (or `database.<name>`) is a runner;
 * `@Transactional` in `@setu-ts/decorator-plugin` resolves the token as this
 * interface and calls `transaction()`, so every nesting rule of the real
 * service applies unchanged.
 *
 * @module
 * @since 0.14.0
 */
import type { TransactionOptions } from './database.ts';

/**
 * Runs work inside a database transaction: commits when the work resolves,
 * rolls back and rethrows when it rejects, and joins a transaction the
 * caller's async context already holds on the same service.
 *
 * @since 0.14.0
 */
export interface ITransactionRunner {
  /**
   * Runs `work` as a transaction's work.
   *
   * @typeParam T - The work's result type
   * @param work - The work to run; it is called with no argument it must read
   * @param options - Optional transaction settings, including requested isolation
   * @returns The work's result once the transaction has committed
   * @throws The work's error, after the transaction is rolled back
   * @since 0.14.0
   */
  transaction<T>(work: () => Promise<T>, options?: TransactionOptions): Promise<T>;
}
