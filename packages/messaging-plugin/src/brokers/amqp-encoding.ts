/**
 * What a message's headers and properties take, known before it is published.
 *
 * @module
 */

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/** How far a value may go into tables and lists. */
const MAX_DEPTH = 100;

/** The largest finite number of a 4-byte float. */
const MAX_FLOAT = (2 - 2 ** -23) * 2 ** 127;

/**
 * The size and the range of the types with a fixed size. Numbers that are not
 * finite are not valid here.
 */
const FIXED: Readonly<Record<string, readonly [bytes: number, min: number, max: number]>> = {
  __proto__: null as never,
  double: [8, -Number.MAX_VALUE, Number.MAX_VALUE],
  float64: [8, -Number.MAX_VALUE, Number.MAX_VALUE],
  float: [4, -MAX_FLOAT, MAX_FLOAT],
  byte: [1, -(2 ** 7), 2 ** 7 - 1],
  int8: [1, -(2 ** 7), 2 ** 7 - 1],
  unsignedbyte: [1, 0, 2 ** 8 - 1],
  uint8: [1, 0, 2 ** 8 - 1],
  short: [2, -(2 ** 15), 2 ** 15 - 1],
  int16: [2, -(2 ** 15), 2 ** 15 - 1],
  unsignedshort: [2, 0, 2 ** 16 - 1],
  uint16: [2, 0, 2 ** 16 - 1],
  int: [4, -(2 ** 31), 2 ** 31 - 1],
  int32: [4, -(2 ** 31), 2 ** 31 - 1],
  unsignedint: [4, 0, 2 ** 32 - 1],
  uint32: [4, 0, 2 ** 32 - 1],
  // amqplib reads the largest ones as 2^63 and 2^64, and writes those.
  long: [8, -(2 ** 63), 2 ** 63],
  int64: [8, -(2 ** 63), 2 ** 63],
  timestamp: [8, 0, 2 ** 64],
};

/** The type a plain number is written as; see {@linkcode valueSize} for the rest. */
function typeOfNumber(value: number): string {
  if (value >= 2 ** 63 || (Math.abs(value) < 2 ** 50 && !Number.isInteger(value))) return 'double';
  if (value >= -(2 ** 7) && value < 2 ** 7) return 'byte';
  if (value >= -(2 ** 15) && value < 2 ** 15) return 'short';
  if (value >= -(2 ** 31) && value < 2 ** 31) return 'int';
  return 'long';
}

/** The size of a number written as a type, or `Infinity` when it is not to be sent. */
function fixedSize(type: unknown, value: unknown): number {
  const known = typeof type === 'string' ? FIXED[type] : undefined;
  if (known === undefined || typeof value !== 'number') return Infinity;
  const [bytes, min, max] = known;
  if (!(value >= min && value <= max)) return Infinity;
  const isWhole = bytes === 8 && max !== Number.MAX_VALUE;
  return isWhole && !Number.isInteger(value) ? Infinity : 1 + bytes;
}

/** The size of a value with its type spelled out: `{ '!': type, value }`. */
function typedSize({ '!': type, value }: { '!'?: unknown; value?: unknown }): number {
  if (type !== 'decimal') return fixedSize(type, value);
  if (typeof value !== 'object' || value === null) return Infinity;
  const { places, digits } = value as { places?: unknown; digits?: unknown };
  if (typeof value.hasOwnProperty !== 'function') return Infinity;
  if (!Object.hasOwn(value, 'places') || !Object.hasOwn(value, 'digits')) return Infinity;
  return fixedSize('uint8', places) + fixedSize('uint32', digits) - 1;
}

/**
 * The size of one value, or `Infinity` when it is not to be sent. The rules fit
 * every supported version of amqplib, 0.10 on a connection of the application included.
 */
function valueSize(value: unknown, depth: number): number {
  if (typeof value === 'string') return 5 + byteLength(value);
  if (typeof value === 'number') return fixedSize(typeOfNumber(value), value);
  if (typeof value === 'boolean') return 2;
  if (value === null) return 1;
  if (typeof value !== 'object' || depth > MAX_DEPTH) return Infinity;
  // A table can have one as its prototype, without being one.
  if (value instanceof Uint8Array) return ArrayBuffer.isView(value) ? 5 + value.length : Infinity;
  if (Array.isArray(value)) {
    return value.reduce<number>((size, item) => size + valueSize(item, depth + 1), 5);
  }
  if (typeof value.hasOwnProperty !== 'function') return Infinity;
  return Object.hasOwn(value, '!') ? typedSize(value) : 1 + tableSize(value, depth);
}

function tableSize(table: object, depth: number): number {
  let size = 4;
  // As amqplib does, which writes the entries of a prototype too.
  for (const name in table) {
    const value: unknown = table[name as keyof typeof table];
    if (value === undefined) continue;
    size += fitsAmqpShortString(name)
      ? 1 + byteLength(name) + valueSize(value, depth + 1)
      : Infinity;
  }
  return size;
}

/**
 * The bytes amqplib writes for a header table.
 *
 * @param table - The headers
 * @returns The size, or `Infinity` for a table that is not to be written
 */
export function amqpTableSize(table: object): number {
  return tableSize(table, 0);
}

/**
 * The most bytes a message's header frame has beside its header table.
 *
 * @param properties - The properties other than the headers
 * @returns The size
 */
export function amqpPropertiesSize(properties: Readonly<Record<string, unknown>>): number {
  // The frame's own 8 bytes, and 14 before the first property.
  return Object.values(properties).reduce<number>(
    (size, value) => size + (typeof value === 'string' ? 1 + byteLength(value) : 8),
    22,
  );
}

/**
 * Whether a text fits AMQP's short string, which holds names and most
 * properties: 255 UTF-8 bytes. A name another client wrote in another encoding
 * grows when it is read.
 *
 * @param value - The text
 * @returns Whether amqplib can write it
 */
export function fitsAmqpShortString(value: string): boolean {
  return byteLength(value) <= 255;
}

/**
 * Whether amqplib can write a property other than the headers.
 *
 * @param entry - Its name and value
 * @returns `false` for a text or a time it refuses
 */
export function isWritableProperty([name, value]: readonly [string, unknown]): boolean {
  if (typeof value === 'string') return fitsAmqpShortString(value);
  return name !== 'timestamp' || value === undefined || fixedSize(name, value) !== Infinity;
}

/**
 * Whether a header can be sent, however large.
 *
 * @param entry - Its name and value
 * @returns `false` when its name or its value cannot be sent
 */
export function isWritableHeader([name, value]: readonly [string, unknown]): boolean {
  return amqpTableSize({ [name]: value }) !== Infinity;
}
