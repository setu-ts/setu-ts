/** Configured-column checks for adapters that read table metadata. @module */
import type { IDatabaseAdapter } from '@setu-ts/common';

const TABLE_COLUMNS: unique symbol = Symbol.for('setu.database.table-columns');

/** Finished column lists only: a promise kept here could belong to a Workers request that has ended. */
const tables = new WeakMap<IDatabaseAdapter, Map<string, readonly string[]>>();

/**
 * Checks exact spellings against the remembered list. A call that finds no list, or one that lacks a
 * name, reads the table itself.
 */
export function checkConfiguredColumns(
  adapter: IDatabaseAdapter | undefined,
  entity: string,
  columns: readonly string[],
  unresolved: (column: string, actual: string | undefined) => Error,
): Promise<void> | undefined {
  if (adapter === undefined || columns.length === 0) return undefined;
  const read = (
    adapter as IDatabaseAdapter & {
      [TABLE_COLUMNS]?: (entity: string) => Promise<readonly string[]>;
    }
  )[TABLE_COLUMNS];
  if (typeof read !== 'function') return undefined;
  let entries = tables.get(adapter);
  if (entries === undefined) tables.set(adapter, (entries = new Map()));
  const key = adapter.entityKey?.(entity) ?? entity;
  const remembered = entries.get(key);
  if (remembered !== undefined && columns.every((column) => remembered.includes(column))) {
    return undefined;
  }
  const cache = entries;
  const reading = Promise.resolve()
    .then(() => read.call(adapter, entity))
    .catch(() => undefined);
  return reading.then((names) => {
    if (names === undefined || names.length === 0) return;
    const missing = columns.find((column) => !names.includes(column));
    if (missing === undefined) {
      cache.set(key, names);
      return;
    }
    const fieldKey = (name: string): string => adapter.fieldKey?.(name) ?? name.toLowerCase();
    const folded = fieldKey(missing);
    throw unresolved(
      missing,
      names.find((name) => fieldKey(name) === folded),
    );
  });
}
