/**
 * The operators here send a value in the type of the MySQL column it is compared
 * with.
 *
 * @module
 */
import { InvalidFieldValueError } from '@setu-ts/common';
import type { DrizzleOperators } from './drizzle-adapter.ts';

/** The members of a Drizzle column these operators read. */
interface MysqlColumn {
  readonly columnType: string;
  getSQLType(): string;
  mapToDriverValue?(value: unknown): unknown;
}

const INTEGER_TYPE = /^\s*(?:(?:tiny|small|medium|big)?int\d?|integer|serial|bool(?:ean)?|year)\b/i;
const YEAR_TYPE = /^\s*year\b/i;
const DECIMAL_TYPE = /^\s*(?:dec(?:imal)?|numeric|fixed)\b/i;
const OTHER_NUMBER_TYPE = /^\s*(?:float\d?|double|real|bit)\b/i;
// MySQL skips only these spaces around a number; `\s` matches more.
const INTEGER_TEXT = /^[ \t-\r]*[+-]?\d+[ \t-\r]*$/;
const NUMBER_TEXT = /^[ \t-\r]*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[ \t-\r]*$/i;

function mysqlColumn(column: unknown): MysqlColumn | undefined {
  const { columnType, getSQLType } = (column ?? {}) as Partial<MysqlColumn>;
  return typeof columnType === 'string' &&
    columnType.startsWith('MySql') &&
    typeof getSQLType === 'function'
    ? (column as MysqlColumn)
    : undefined;
}

/** Whether Drizzle renders `value` itself: `sql`, a column, or a bound parameter. */
function isExpression(value: unknown): boolean {
  return typeof (value as { getSQL?: unknown } | null)?.getSQL === 'function';
}

/** Whether MySQL reads `value` as an exact integer literal. */
function isInteger(value: unknown): boolean {
  return (
    typeof value === 'bigint' ||
    typeof value === 'boolean' ||
    (Number.isInteger(value) && INTEGER_TEXT.test(String(value)))
  );
}

/**
 * Number text without an exponent or needless zeros, and its digits after the
 * point. `undefined` when no MySQL decimal column can hold the number.
 */
function exactNumber(text: string): { readonly text: string; readonly scale: number } | undefined {
  const [, sign = '', whole = '', part = '', exponent = '0'] =
    /^[ \t-\r]*([+-]?)(\d*)\.?(\d*)(?:e([+-]?\d+))?/i.exec(text)!;
  let digits = (whole + part).replace(/^0+/, '');
  let end = digits.length;
  while (end > 0 && digits[end - 1] === '0') end -= 1;
  if (end === 0) return { text: '0', scale: 0 };
  const scale = part.length - Number(exponent) - (digits.length - end);
  // A decimal column has at most 65 digits, 30 of them after the point.
  if (scale > 30 || end > 65 || end - scale > 65) return undefined;
  digits = digits.slice(0, end) + '0'.repeat(Math.max(-scale, 0));
  digits = digits.padStart(scale + 1, '0');
  const point = digits.length - Math.max(scale, 0);
  return {
    text: `${sign === '-' ? '-' : ''}${digits.slice(0, point)}${scale > 0 ? `.${digits.slice(point)}` : ''}`,
    scale: Math.max(scale, 0),
  };
}

/**
 * The text of a year in a list, or `undefined` for a number that is negative or
 * past the last year MySQL holds. The number 0 is the year 0000, and the text
 * `'0'` the year 2000. MySQL rounds a number to a whole year;
 * `comparable` has already refused text with a fraction.
 */
function yearText(value: string | number | bigint | boolean): string | undefined {
  if (typeof value === 'string') return value;
  const year = Math.round(Number(value));
  if (Number(value) < 0 || year > 2155) return undefined;
  return year === 0 ? '0000' : String(year);
}

/** Whether any MySQL integer column can hold `value`. */
function isMysqlInteger(value: bigint): boolean {
  return value >= -(2n ** 63n) && value < 2n ** 64n;
}

/**
 * Wraps the comparison operators for the MySQL columns of one entity.
 *
 * - A number, bigint or boolean for a column that is neither a number nor JSON is
 *   sent as text, unless Drizzle's encoder for the column refuses it. A boolean
 *   becomes `'1'` or `'0'`, the text MySQL stores for it.
 * - A `Date`, and text that is not a number, is refused on a number column, and
 *   text that is not a whole number on an integer column.
 * - A number that is not finite is refused on a number column.
 * - `IN` compares a list of mixed forms as doubles, so on an integer or decimal
 *   column its numbers are sent in one exact form. A number the column can never
 *   hold is left out. For a `year` column they are sent as text, in which MySQL
 *   reads `24` as 2024 for each value, as it does for one value alone.
 *
 * Any other column, value or left side passes through unchanged.
 *
 * @param operators - The operators loaded at connect
 * @param entity - The entity a refusal names
 * @returns The operators to compare the entity's columns with
 */
export function mysqlOperators(operators: DrizzleOperators, entity: string): DrizzleOperators {
  // Already in the driver's form, so the column's encoder must not run again.
  const bind = (value: unknown): unknown => operators.sql?.param(value) ?? value;
  /** The value to send, and the form the driver receives it in. */
  const comparable = (column: unknown, value: unknown): readonly [unknown, unknown] => {
    const target = mysqlColumn(column);
    if (target === undefined || value === null || isExpression(value)) return [value, value];
    let encoded = target.mapToDriverValue === undefined ? value : target.mapToDriverValue(value);
    if (isExpression(encoded)) return [value, value];
    const type = target.getSQLType();
    const integer = INTEGER_TYPE.test(type);
    if (integer || DECIMAL_TYPE.test(type) || OTHER_NUMBER_TYPE.test(type)) {
      if (typeof encoded === 'object' && encoded !== null && !ArrayBuffer.isView(encoded)) {
        encoded = String(encoded);
      }
      if (typeof encoded === 'number' && !Number.isFinite(encoded)) {
        throw new InvalidFieldValueError(entity);
      }
      if (typeof encoded !== 'string') return [value, encoded];
      if ((integer ? INTEGER_TEXT : NUMBER_TEXT).test(encoded)) return [value, encoded];
      // A decimal column that reads numbers encodes a boolean as `'true'`.
      if (typeof value !== 'boolean') throw new InvalidFieldValueError(entity);
      return [bind(Number(value)), Number(value)];
    }
    if (/^\s*json\b/i.test(type)) return [value, encoded];
    if (typeof encoded === 'boolean') encoded = Number(encoded);
    return typeof encoded === 'number' || typeof encoded === 'bigint'
      ? [bind(String(encoded)), encoded]
      : [value, encoded];
  };
  const wrap = <T>(compare: (column: unknown, value: unknown) => T) => {
    return (column: unknown, value: unknown): T => compare(column, comparable(column, value)[0]);
  };
  const { eq, gt, gte, lt, lte, inArray, or } = operators;
  return {
    ...operators,
    eq: wrap(eq),
    ...(gt === undefined ? {} : { gt: wrap(gt) }),
    ...(gte === undefined ? {} : { gte: wrap(gte) }),
    ...(lt === undefined ? {} : { lt: wrap(lt) }),
    ...(lte === undefined ? {} : { lte: wrap(lte) }),
    ...(inArray === undefined
      ? {}
      : {
          inArray: (column: unknown, values: readonly unknown[]): unknown => {
            const type = mysqlColumn(column)?.getSQLType() ?? '';
            const sent = values.map((value) => comparable(column, value));
            const integer = INTEGER_TYPE.test(type);
            const year = YEAR_TYPE.test(type);
            if (
              !(integer || DECIMAL_TYPE.test(type)) ||
              (!year && sent.every(([, encoded]) => isInteger(encoded)))
            ) {
              return inArray(
                column,
                sent.map(([value]) => value),
              );
            }
            const years = new Set<string>();
            const numbers = new Map<string, number>();
            const others: unknown[] = [];
            for (const [value, encoded] of sent) {
              if (encoded === null || typeof encoded === 'object') {
                others.push(value);
                continue;
              }
              if (year) {
                const text = yearText(encoded as string | number | bigint | boolean);
                if (text !== undefined) years.add(text);
                continue;
              }
              const number = exactNumber(
                String(typeof encoded === 'boolean' ? Number(encoded) : encoded),
              );
              if (number === undefined) continue;
              if (!integer) numbers.set(number.text, number.scale);
              else if (number.scale === 0 && isMysqlInteger(BigInt(number.text))) {
                numbers.set(number.text, 0);
              }
            }
            // For one value MySQL may round a cast to the scale of an indexed column.
            const exact =
              numbers.size === 1 || operators.sql === undefined
                ? [...numbers.keys()].map(bind)
                : [...numbers].map(([text, scale]) =>
                    integer
                      ? bind(Number.isSafeInteger(Number(text)) ? Number(text) : BigInt(text))
                      : operators.sql!`cast(${bind(text)} as ${operators.sql!.raw(`decimal(65,${scale})`)})`,
                  );
            const list = inArray(column, year ? [...years].map(bind) : exact);
            return others.length === 0 || or === undefined
              ? list
              : or(list, ...others.map((value) => eq(column, value)));
          },
        }),
  };
}
