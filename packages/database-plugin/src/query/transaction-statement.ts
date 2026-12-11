/**
 * Transaction-scoped raw statements — the seam the tenant schema isolation
 * (M148) uses to run `SET LOCAL search_path TO "<schema>"` on a transaction's
 * OWN connection, never on the pool: `SET LOCAL` ends with the transaction, so
 * a pooled connection never carries a tenant's search path to the next
 * request.
 *
 * Modelled on the typed Drizzle query seam (`drizzle-query.ts`): an internal
 * symbol key attached structurally to plugin-created transaction scopes, so no
 * portable contract is widened. Internal — not exported from the package
 * barrel.
 *
 * @module
 */
import { TenantStoreStrategyUnsupportedError } from '../tenancy/database-tenant-data-store.ts';

/** Internal key used to pass a transaction-scoped statement runner without widening portable contracts. */
export const TRANSACTION_STATEMENT: unique symbol = Symbol('setu.database.transaction-statement');

/** Internal structural provider implemented by plugin-created Drizzle transaction scopes. */
export interface TransactionStatementProvider {
  [TRANSACTION_STATEMENT](sql: string): Promise<void>;
}

/**
 * Runs `sql` as a transaction-scoped statement on `holder` — the unit of work
 * or adapter transaction handle the caller holds.
 *
 * @param holder - The transaction scope the statement runs on
 * @param sql - The statement text; it must already be safe (the tenant store
 *   validates every schema name against the identifier grammar before it
 *   reaches a statement, and quotes it)
 * @returns Resolves when the statement has run
 * @throws {TenantStoreStrategyUnsupportedError} When `holder` carries no
 *   {@linkcode TRANSACTION_STATEMENT} member — a transaction that cannot run
 *   one (a non-PostgreSQL Drizzle dialect, another adapter), which schema
 *   isolation cannot be served by
 * @since 0.14.0
 */
export async function runTransactionStatement(holder: unknown, sql: string): Promise<void> {
  if (
    holder !== null &&
    (typeof holder === 'object' || typeof holder === 'function') &&
    typeof (holder as Partial<TransactionStatementProvider>)[TRANSACTION_STATEMENT] === 'function'
  ) {
    await (holder as TransactionStatementProvider)[TRANSACTION_STATEMENT](sql);
    return;
  }
  throw new TenantStoreStrategyUnsupportedError(
    'schema isolation needs Drizzle on PostgreSQL: this transaction cannot run a transaction-scoped statement',
  );
}
