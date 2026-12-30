/**
 * Declared column types for the D1 backend.
 *
 * SQLite — and with it D1 — stores text, numbers, booleans, null and byte
 * buffers. A mapping can declare a column `boolean`, `date` or `json`, and
 * {@linkcode wrapD1ColumnTypes} converts every declared column between the
 * application value and the stored one — reads and writes, inside and outside
 * a transaction. Undeclared columns pass through exactly as the data source
 * produced them, and rows come back unchanged when no column is declared.
 *
 * @module
 */

import { InvalidFieldValueError } from '@setu-ts/common';
import type {
  EntityKey,
  FilterComparison,
  FilterExpression,
  IDataSource,
  NormalizedQuery,
  PageResult,
  WritePrecondition,
} from '@setu-ts/common';

import { foldName } from './d1-sql.ts';

/** The storage type a mapping can declare for one column. @since 0.15.0 */
export type D1ColumnType = 'boolean' | 'date' | 'json';

/** The words {@linkcode D1ColumnType} takes in a mapping, for the option checks. */
export const D1_COLUMN_TYPE_NAMES: readonly D1ColumnType[] = ['boolean', 'date', 'json'];

/**
 * The date texts read as an instant: a day, or a day and a time of day with an
 * optional zone. The engine's own parser is laxer and would read a date into
 * other text.
 */
const DATE_TEXT =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * Read stored date text as a {@linkcode Date}.
 *
 * Text without a zone, such as SQLite's own `YYYY-MM-DD HH:MM:SS`, means UTC.
 *
 * @param text - The text as the row stores it
 * @returns The instant, or `null` when the text is no date
 */
function parseStoredDate(text: string): Date | null {
  const match = DATE_TEXT.exec(text);
  if (match === null) return null;
  const [, year, month, day, time = '00:00', zone = 'Z'] = match;
  // A day the month does not have would move into the next month.
  if (Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) return null;
  const parsed = new Date(`${year}-${month}-${day}T${time}${zone}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isBytes(value: object): boolean {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

/** Refuses a value a declared column cannot take, naming only the entity. */
function refuseFieldValue(entity: string): never {
  throw new InvalidFieldValueError(entity);
}

/** Encodes one application value for a declared `boolean` column. */
function encodeBoolean(entity: string, value: unknown): number {
  if (value === true) return 1;
  if (value === false) return 0;
  if (value === 0 || value === 1) return value;
  return refuseFieldValue(entity);
}

/** Encodes one application value for a declared `date` column. */
function encodeDate(entity: string, value: unknown): string {
  const instant =
    value instanceof Date
      ? value
      : typeof value === 'number'
        ? new Date(value)
        : typeof value === 'string'
          ? parseStoredDate(value)
          : null;
  if (instant === null || Number.isNaN(instant.getTime())) refuseFieldValue(entity);
  // Text of a year outside 0000 to 9999 has a sign, which neither sorts as a
  // date nor reads back as one.
  const year = instant.getUTCFullYear();
  if (year < 0 || year > 9999) refuseFieldValue(entity);
  return instant.toISOString();
}

/** Encodes one application value for a declared `json` column. */
function encodeJson(entity: string, value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (text === undefined) refuseFieldValue(entity);
    return text;
  } catch {
    // A value that cannot reach text cannot be stored either.
    return refuseFieldValue(entity);
  }
}

/** Decodes one stored value of a declared `boolean` column. */
function decodeBoolean(value: unknown): unknown {
  if (value === 0) return false;
  if (value === 1) return true;
  return value;
}

/** Decodes one stored value of a declared `date` column. */
function decodeDate(value: unknown): unknown {
  if (typeof value === 'string') {
    const instant = parseStoredDate(value);
    return instant === null ? value : instant;
  }
  if (typeof value === 'number') return new Date(value);
  return value;
}

/** Decodes one stored value of a declared `json` column. */
function decodeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    // Text that is no JSON document comes back as the text it is.
    return value;
  }
}

function encodeOfType(entity: string, type: D1ColumnType, value: unknown): unknown {
  if (type === 'boolean') return encodeBoolean(entity, value);
  if (type === 'date') return encodeDate(entity, value);
  return encodeJson(entity, value);
}

/**
 * Encodes one value of a declared column that arrives as text, a number or a
 * `Date`, the values an ordered comparison and a write precondition take, to
 * the stored text or number it orders and compares by.
 */
function encodeStoredValue(
  entity: string,
  type: D1ColumnType,
  value: string | number | Date,
): string | number {
  if (type === 'date') return encodeDate(entity, value);
  if (type === 'boolean') return encodeBoolean(entity, value);
  return encodeJson(entity, value);
}

function decodeOfType(type: D1ColumnType, value: unknown): unknown {
  if (type === 'boolean') return decodeBoolean(value);
  if (type === 'date') return decodeDate(value);
  return decodeJson(value);
}

/**
 * Wrap a D1 data source so its declared columns convert between the
 * application values and the stored ones.
 *
 * Going in, the data of a write, a write precondition, a `where` and every
 * filter comparison convert. Coming out, the rows of the reads convert. A
 * page cursor holds stored values and passes through unchanged, so a walk by
 * a declared column compares stored values at every step. `null` stays `null`
 * in both directions, an `undefined` field passes through to be left out by
 * the write, and `contains` keeps its value, which works on the stored text
 * of any declared column. Names match without regard to ASCII case, the way
 * SQLite compares column names.
 *
 * @param source - The data source the backend built
 * @param entity - The entity name, for the refusal a value that cannot
 *   convert raises
 * @param types - Column name to declared type
 * @returns A data source with the same surface that converts declared columns
 * @throws {InvalidFieldValueError} When a value a declared column cannot take
 *   is written, filtered or compared (400)
 * @since 0.15.0
 */
export function wrapD1ColumnTypes(
  source: IDataSource,
  entity: string,
  types: Readonly<Record<string, D1ColumnType>>,
): IDataSource {
  const typeOf = new Map(
    Object.entries(types).map(([column, type]) => [foldName(column), type] as const),
  );

  const encodeValue = (field: string, value: unknown): unknown => {
    // `undefined` is left out by the write itself; `null` stays `null`.
    if (value === null || value === undefined) return value;
    const type = typeOf.get(foldName(field));
    return type === undefined ? value : encodeOfType(entity, type, value);
  };

  const decodeValue = (field: string, value: unknown): unknown => {
    const type = typeOf.get(foldName(field));
    return type === undefined ? value : decodeOfType(type, value);
  };

  const encodeRecord = (record: Readonly<Record<string, unknown>>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(record).map(([field, value]) => [field, encodeValue(field, value)]),
    );

  /** Data that is no record of fields goes on unchanged, for the source to refuse. */
  const encodeData = (data: Partial<Record<string, unknown>>): Partial<Record<string, unknown>> =>
    typeof data !== 'object' || data === null || Array.isArray(data) || isBytes(data)
      ? data
      : encodeRecord(data);

  const encodePrecondition = (where: WritePrecondition): WritePrecondition =>
    Object.fromEntries(
      Object.entries(where).map(([field, value]) => {
        const type = typeOf.get(foldName(field));
        return [field, type === undefined ? value : encodeStoredValue(entity, type, value)];
      }),
    );

  const decodeRow = (row: Readonly<Record<string, unknown>>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(row).map(([field, value]) => [field, decodeValue(field, value)]),
    );

  const encodeComparison = (filter: FilterComparison): FilterExpression => {
    const { field, operator, value } = filter;
    // `contains` works on the stored text of any declared column, and a
    // nested path matches no declared column.
    if (operator === 'contains' || typeof field !== 'string') return filter;
    const type = typeOf.get(foldName(field));
    if (type === undefined) return filter;
    if (operator === 'in') {
      return {
        type: 'comparison',
        field,
        operator,
        value: value.map((item) => encodeValue(field, item)),
      };
    }
    if (operator === 'eq') {
      return { type: 'comparison', field, operator, value: encodeValue(field, value) };
    }
    return { type: 'comparison', field, operator, value: encodeStoredValue(entity, type, value) };
  };

  const encodeFilter = (filter: FilterExpression): FilterExpression =>
    filter.type === 'comparison'
      ? encodeComparison(filter)
      : { type: filter.type, filters: filter.filters.map(encodeFilter) };

  const encodeQuery = (query: NormalizedQuery): NormalizedQuery => {
    // The cursor holds stored values and reaches the keyset unchanged.
    const filter = query.filter === undefined ? undefined : encodeFilter(query.filter);
    return {
      ...query,
      where: encodeRecord(query.where),
      ...(filter === undefined ? {} : { filter }),
    };
  };

  return {
    async findAll(query: NormalizedQuery): Promise<Record<string, unknown>[]> {
      return (await source.findAll(encodeQuery(query))).map(decodeRow);
    },

    async findById(id: EntityKey): Promise<Record<string, unknown> | null> {
      const row = await source.findById(id);
      return row === null ? null : decodeRow(row);
    },

    async create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
      return decodeRow(await source.create(encodeData(data)));
    },

    async update(
      id: EntityKey,
      data: Partial<Record<string, unknown>>,
    ): Promise<Record<string, unknown>> {
      return decodeRow(await source.update(id, encodeData(data)));
    },

    delete(id: EntityKey): Promise<boolean> {
      // Only a key column is addressed, and a key column takes no declared type.
      return source.delete(id);
    },

    async updateWhere(
      id: EntityKey,
      where: WritePrecondition,
      data: Partial<Record<string, unknown>>,
    ): Promise<Record<string, unknown> | null> {
      // The D1 sources define both conditional members; the port keeps them
      // optional so a source without them still compiles.
      const row = await source.updateWhere!(id, encodePrecondition(where), encodeData(data));
      return row === null ? null : decodeRow(row);
    },

    // eslint-disable-next-line require-await -- a refused value must reject, not throw synchronously
    async deleteWhere(id: EntityKey, where: WritePrecondition): Promise<boolean> {
      return source.deleteWhere!(id, encodePrecondition(where));
    },

    // eslint-disable-next-line require-await -- a refused value must reject, not throw synchronously
    async count(where: Record<string, unknown>, filter?: FilterExpression): Promise<number> {
      return source.count(
        encodeRecord(where),
        filter === undefined ? undefined : encodeFilter(filter),
      );
    },

    async findPage(query: NormalizedQuery): Promise<PageResult> {
      const page: PageResult = await source.findPage!(encodeQuery(query));
      return { rows: page.rows.map(decodeRow), nextCursor: page.nextCursor };
    },
  };
}
