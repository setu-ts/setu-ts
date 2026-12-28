/** Internal data-source column resolution. @module */
/** Internal data-source column resolver marker. @since 0.11.0 */
export const FIELD_FOR_COLUMN: unique symbol = Symbol('field-for-column');
/** Internal service entity-field resolver marker. @since 0.11.0 */
export const ENTITY_FIELD_RESOLVER: unique symbol = Symbol('entity-field-resolver');

export interface IColumnLookup {
  readonly propertyOnly?: boolean;
  readonly ignoreCase?: boolean;
}

export type FieldForColumn = (name: string, lookup?: IColumnLookup) => string | undefined;

/**
 * Resolve a property first, then a unique SQL column name.
 * @param table - The registered table
 * @param name - The strategy's column or property name
 * @param lookup - Restrict to properties or look for a spelling to report
 * @returns The resolved property or the matching spelling, when unique
 * @since 0.11.0
 */
export function fieldForColumn(
  table: object,
  name: string,
  lookup?: IColumnLookup,
): string | undefined {
  const columns = (table as Record<symbol, unknown>)[Symbol.for('drizzle:Columns')];
  const fields =
    columns !== null && typeof columns === 'object' && !Array.isArray(columns)
      ? (columns as Record<string, unknown>)
      : (table as Record<string, unknown>);
  const ignoreCase = lookup?.ignoreCase === true;
  const matches = (candidate: unknown): boolean =>
    typeof candidate === 'string' &&
    (ignoreCase ? candidate.toLowerCase() === name.toLowerCase() : candidate === name);
  const properties = ignoreCase
    ? Object.keys(fields).filter(matches)
    : Object.hasOwn(fields, name)
      ? [name]
      : [];
  if (properties.length === 1) return properties[0];
  if (properties.length > 1 || lookup?.propertyOnly === true) return undefined;
  const physical = Object.entries(fields).flatMap(([property, column]) => {
    if (column === null || typeof column !== 'object') return [];
    const { name: spelling } = column as { name?: unknown };
    if (typeof spelling !== 'string' || !matches(spelling)) return [];
    return [ignoreCase ? spelling : property];
  });
  return physical.length === 1 ? physical[0] : undefined;
}
