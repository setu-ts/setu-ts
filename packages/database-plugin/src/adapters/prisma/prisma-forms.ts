/**
 * The form in which values are sent to Prisma, and its query plan cache.
 *
 * Prisma compiles a query once and keeps the plan. It moves a value out of the
 * plan only when the value has the exact form of its field's type; another
 * accepted form, such as a number for a `Decimal` field, becomes part of the
 * plan.
 *
 * @module
 */

/** The largest plan cache that connects without a warning. */
const MAX_PLAN_CACHE = 100;

/**
 * Text that is sent as a decimal. It takes `_` after a digit before the point;
 * text with `_` after the point is not read as a decimal here.
 */
export const DECIMAL_TEXT: RegExp = /^([-+]?)(\d[\d_]*)?(?:\.(\d*))?(?:e([-+]?\d+))?$/i;

/** The first and the last millisecond of the years 0000 to 9999, which a four-digit year can name. */
const FIRST_TIME = Date.parse('0000-01-01T00:00:00.000Z');
const LAST_TIME = Date.parse('9999-12-31T23:59:59.999Z');

/**
 * Whether the year of `time` in UTC has four digits.
 *
 * @param time - Milliseconds since 1970; `NaN` names no year
 * @returns `true` for a time in the years 0000 to 9999
 */
export function hasFourDigitYear(time: number): boolean {
  return time >= FIRST_TIME && time <= LAST_TIME;
}

/** The operations of Prisma on one field in the data of a write. */
const FIELD_OPERATIONS: ReadonlySet<string> = new Set([
  'set',
  'push',
  'increment',
  'decrement',
  'multiply',
  'divide',
]);

/** The most zeros an exponent adds when written out; a value that needs more keeps its exponent. */
const MAX_ADDED_ZEROS = 40;

/** Text Prisma reads as a `BigInt`. */
const WHOLE_TEXT = /^([-+]?)0*(\d{1,19})$/;

/** The spellings of a time that Prisma takes: its day, minute, second, fraction and offset. */
const TIME_TEXT =
  /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d):(\d\d)(?:\.(\d+))?(?:Z|([-+\u2212])((?:[01]\d|2[0-3]):[0-5]\d))$/i;

/**
 * A decimal number in the shape Prisma reads as one. The generated client has
 * the `Decimal` class, and the adapter receives only an instance of the client.
 */
class DecimalForm {
  readonly s: number;
  readonly e = 0;
  readonly d: readonly number[] = [0];
  readonly #digits: string;

  constructor(digits: string) {
    this.s = digits.startsWith('-') ? -1 : 1;
    this.#digits = digits;
  }

  toFixed(): string {
    return this.#digits;
  }

  toString(): string {
    return this.#digits;
  }

  toJSON(): string {
    return this.#digits;
  }
}

/**
 * The decimal number `text` names, or `text` when Prisma does not read it as
 * one. An exponent is written out unless it adds many zeros, so a short text
 * does not become a long one.
 */
function decimalForm(text: string): DecimalForm | string {
  const [, sign, grouped = '', fraction = '', exponent = '0'] = DECIMAL_TEXT.exec(text) ?? [];
  const whole = grouped.replaceAll('_', '');
  const digits = whole + fraction;
  if (digits === '') return text;
  const point = whole.length + Number(exponent);
  if (Math.max(-point, point - digits.length) > MAX_ADDED_ZEROS) {
    return new DecimalForm(`${sign}${whole || '0'}.${fraction || '0'}e${exponent}`);
  }
  const left = digits
    .slice(0, Math.max(point, 0))
    .padEnd(point, '0')
    .replace(/^0+(?=\d)/, '');
  const right = '0'.repeat(Math.max(-point, 0)) + digits.slice(Math.max(point, 0));
  return new DecimalForm(`${sign === '-' ? '-' : ''}${left || '0'}${right && `.${right}`}`);
}

/**
 * The text of a number for a `Decimal` field. Prisma takes a whole number
 * within the range of a signed 64-bit integer as it is written, and rounds any
 * other number to 16 digits.
 */
function numberText(value: number): string {
  return Number.isInteger(value) && Math.abs(value) < 2 ** 63
    ? String(value)
    : value.toPrecision(16).replace(/(\.\d*?)0+(?=e|$)/, '$1');
}

/**
 * The `Date` that `text` names, or `text` when Prisma does not read it as a
 * time. Prisma sends whole milliseconds, so a `Date` holds all it sends. Second
 * 60 becomes the first second of the next minute. A time whose year in UTC does
 * not have four digits stays text.
 */
function timeForm(text: string): Date | string {
  const [, day, minute, second = '', fraction = '', sign, offset] = TIME_TEXT.exec(text) ?? [];
  if (day === undefined || Number(second) > 60) return text;
  // `Date` moves a day the month does not have to the next month.
  const midnight = new Date(`${day}T00:00Z`);
  if (Number.isNaN(midnight.getTime()) || !midnight.toISOString().startsWith(day)) return text;
  const zone = sign === undefined ? 'Z' : (sign === '+' ? '+' : '-') + offset;
  const start = Date.parse(`${day}T${minute}${zone}`);
  if (Number.isNaN(start) || minute!.startsWith('24')) return text;
  const time = start + Number(second) * 1000 + Number(fraction.slice(0, 3).padEnd(3, '0'));
  return hasFourDigitYear(time) ? new Date(time) : text;
}

/** The `bigint` that `text` names, or `text` when a `BigInt` field cannot hold it. */
function wholeForm(text: string): bigint | string {
  const [, sign, digits] = WHOLE_TEXT.exec(text) ?? [];
  if (digits === undefined) return text;
  const whole = BigInt(digits) * (sign === '-' ? -1n : 1n);
  return BigInt.asIntN(64, whole) === whole ? whole : text;
}

/** The bytes that `text` encodes in base64, or `text` when it is not exact base64. */
function bytesForm(text: string): Uint8Array | string {
  try {
    const raw = atob(text);
    return btoa(raw) === text ? Uint8Array.from(raw, (char) => char.charCodeAt(0)) : text;
  } catch {
    return text;
  }
}

/**
 * The value to send for `value` to a field of `type`: the same value in the form
 * Prisma keeps out of its plans, or `value` when it has no such form.
 *
 * @param type - The type of the field in the Prisma schema, when it is known
 * @param value - A value that is already checked
 * @returns The value to send
 */
export function valueForm(type: unknown, value: unknown): unknown {
  if (type === 'Decimal' && (typeof value === 'number' || typeof value === 'string')) {
    return decimalForm(typeof value === 'number' ? numberText(value) : value);
  }
  if (typeof value !== 'string') return value;
  if (type === 'DateTime') return timeForm(value);
  if (type === 'BigInt') return wholeForm(value);
  return type === 'Bytes' ? bytesForm(value) : value;
}

/**
 * Whether Prisma keeps `value` in the plan because its type has no form for it:
 * a whole number outside the range of a signed 32-bit integer for an `Int` or
 * `Float` field.
 *
 * @param type - The type of the field in the Prisma schema, when it is known
 * @param value - The value of a condition
 * @returns `true` when each such value makes the plan larger
 */
export function staysInPlan(type: unknown, value: unknown): boolean {
  return (
    (type === 'Int' || type === 'Float') &&
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value !== (value | 0)
  );
}

/**
 * The value to send for a field in the data of a write: {@linkcode valueForm}
 * for one value, for each member of a scalar list, which is sent as `set`, and
 * inside an operation of Prisma such as `{ set }` or `{ increment }`. An object
 * with any other name is sent as it is, for Prisma to answer. `Json` data,
 * a `Json` list included, is sent as it is, and so is a list of `Bytes` or
 * `DateTime`, because `@prisma/adapter-pg` does not take every `Uint8Array` or
 * `Date` inside `{ set }`.
 *
 * @param type - The type of the field in the Prisma schema, when it is known
 * @param value - The value of the field
 * @returns The value to send
 */
export function dataForm(type: unknown, value: unknown): unknown {
  // A client that lists no fields gives no type, and Json data is one value.
  if (type === undefined || type === 'Json') return value;
  const listAsGiven = type === 'Bytes' || type === 'DateTime';
  if (listAsGiven && Array.isArray(value)) return value;
  const each = (one: unknown): unknown => {
    if (!Array.isArray(one)) return valueForm(type, one);
    return listAsGiven ? one : one.map((member) => valueForm(type, member));
  };
  if (Array.isArray(value)) return { set: each(value) };
  if (typeof value !== 'object' || value === null) return each(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  // Bytes are an instance: their entries are not listed.
  if (prototype !== Object.prototype && prototype !== null) return value;
  const entries = Object.entries(value);
  return entries.every(([name]) => FIELD_OPERATIONS.has(name))
    ? Object.fromEntries(
        entries.map(([name, one]) => [name, listAsGiven && name === 'push' ? one : each(one)]),
      )
    : value;
}

/**
 * The warning for a client whose plan cache is not limited as advised.
 *
 * The option is read from the client's own settings, which Prisma does not
 * document. A client that does not show them gets no warning, because nothing
 * is known about it. A client that shows them without the option, as every
 * Prisma before 7.8 does, gets one.
 *
 * @param client - The injected Prisma client
 * @returns The text to log, or `undefined` for none
 */
export function planCacheWarning(client: unknown): string | undefined {
  let size: unknown;
  try {
    const { _engineConfig: config } = client as { _engineConfig?: unknown };
    if (typeof config !== 'object' || config === null) return undefined;
    size = (config as { queryPlanCacheMaxSize?: unknown }).queryPlanCacheMaxSize;
  } catch {
    // A setting that cannot be read must not keep the application from starting.
    return undefined;
  }
  if (typeof size === 'number' && size <= MAX_PLAN_CACHE) return undefined;
  const now =
    typeof size === 'number'
      ? `The Prisma client has queryPlanCacheMaxSize: ${size}`
      : 'The Prisma client is created without queryPlanCacheMaxSize; from version 7.4 Prisma then keeps up to 1,000 query plans in memory';
  return (
    `${now}. ` +
    `Set queryPlanCacheMaxSize to ${MAX_PLAN_CACHE} or less; the option exists from Prisma 7.8.`
  );
}
