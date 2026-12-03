/**
 * How a built-in data source reports its entity's key columns, so field
 * encryption can refuse an encrypted key field: a key stored as ciphertext
 * would make every `findById`, `update`, `delete` and `*Where` miss.
 *
 * Internal: not exported from the package barrel. A `'custom'` adapter's data
 * source does not report, and its entity declares `keyFields` instead.
 *
 * @module
 */

import type { IDataSource } from '@setu-ts/common';

/**
 * The symbol under which a built-in data source carries its key columns.
 * Typed `symbol` rather than `unique symbol` so each factory can add it to the
 * object literal it already returns as `IDataSource`.
 * @internal
 */
export const KEY_COLUMNS: symbol = Symbol('setu.database.key-columns');

/**
 * Reads the key columns a data source reports.
 *
 * @param source - The data source
 * @returns The key columns, or `undefined` when the source does not report them
 * @internal
 */
export function reportedKeyColumns(source: IDataSource): readonly string[] | undefined {
  const value = (source as unknown as Record<symbol, unknown>)[KEY_COLUMNS];
  return Array.isArray(value) ? (value as readonly string[]) : undefined;
}

/**
 * The symbol under which a data source says its conditional writes are
 * exclusive: plain writes to a row combine, but a conditional write must be
 * the row's only write in the unit of work (a transaction-scoped Cosmos or
 * Bigtable source). Field encryption then updates with a plain write.
 * @internal
 */
export const CONDITIONAL_WRITES_EXCLUSIVE: symbol = Symbol(
  'setu.database.conditional-writes-exclusive',
);

/**
 * Whether a data source reports exclusive conditional writes.
 *
 * @param source - The data source
 * @returns `true` when it does
 * @internal
 */
export function conditionalWritesExclusive(source: IDataSource): boolean {
  return (source as unknown as Record<symbol, unknown>)[CONDITIONAL_WRITES_EXCLUSIVE] === true;
}
