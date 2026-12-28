/** Configured-column checks for adapters that read table metadata. @module */
import type { IDatabaseAdapter } from '@setu-ts/common';

const TABLE_COLUMNS: unique symbol = Symbol.for('setu.database.table-columns');

interface IColumnRead {
  readonly names?: readonly string[];
  readonly pending?: Promise<readonly string[] | undefined>;
}

const tables = new WeakMap<IDatabaseAdapter, Map<string, IColumnRead>>();

/** Checks exact spellings, sharing reads and refreshing when a remembered list lacks a name. */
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
  const entry = entries.get(key);
  const remembered = entry?.names;
  if (remembered !== undefined && columns.every((column) => remembered.includes(column))) {
    return undefined;
  }
  let pending = entry?.pending;
  if (pending === undefined) {
    const cache = entries;
    pending = Promise.resolve()
      .then(() => read.call(adapter, entity))
      .catch(() => undefined)
      .then((names) => {
        if (names === undefined || names.length === 0) {
          cache.delete(key);
          return undefined;
        }
        cache.set(key, { names });
        return names;
      });
    entries.set(key, { ...entry, pending });
  }
  return pending.then((names) => {
    const missing =
      names === undefined ? undefined : columns.find((column) => !names.includes(column));
    if (names === undefined || missing === undefined) return;
    const fieldKey = (name: string): string => adapter.fieldKey?.(name) ?? name.toLowerCase();
    const folded = fieldKey(missing);
    throw unresolved(
      missing,
      names.find((name) => fieldKey(name) === folded),
    );
  });
}
