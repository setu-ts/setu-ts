/**
 * Connect's per-call context values, seen structurally. Internal.
 *
 * @module
 */

/** A key of the values; `defaultValue` is what an unset one reads as. */
export interface CallContextKey<T> {
  readonly id: symbol;
  readonly defaultValue: T;
}

/** The values of one call. */
export interface CallContextValues {
  get<T>(key: CallContextKey<T>): T;
  set<T>(key: CallContextKey<T>, value: T): CallContextValues;
  delete(key: CallContextKey<unknown>): CallContextValues;
}

/**
 * Context values with one entry that cannot be replaced, over the caller's own.
 *
 * @param own - The entry's key
 * @param value - The entry's value
 * @param caller - The values the caller supplied, which keep every other entry
 * @returns The values
 */
export function contextValuesOf<V>(
  own: CallContextKey<V>,
  value: V,
  caller?: CallContextValues,
): CallContextValues {
  const local = new Map<symbol, unknown>();
  const context: CallContextValues = {
    get<T>(key: CallContextKey<T>): T {
      if (key.id === own.id) return value as unknown as T;
      if (caller !== undefined) return caller.get(key);
      return local.has(key.id) ? (local.get(key.id) as T) : key.defaultValue;
    },
    set<T>(key: CallContextKey<T>, next: T): CallContextValues {
      if (caller === undefined) local.set(key.id, next);
      else caller.set(key, next);
      return context;
    },
    delete(key: CallContextKey<unknown>): CallContextValues {
      if (caller === undefined) local.delete(key.id);
      else caller.delete(key);
      return context;
    },
  };
  return context;
}
