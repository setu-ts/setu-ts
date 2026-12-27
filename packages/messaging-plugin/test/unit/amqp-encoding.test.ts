/** The header check against the encoder of the installed amqplib. */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  amqpPropertiesSize,
  amqpTableSize,
  isWritableHeader,
  isWritableProperty,
} from '../../src/brokers/amqp-encoding.ts';

const require = createRequire(import.meta.url);
// By its path: amqplib does not export it.
const { decodeFields, encodeTable } = require(
  join(dirname(require.resolve('amqplib')), 'lib/codec.js'),
) as {
  decodeFields(slice: Buffer): object;
  encodeTable(buffer: Buffer, table: object, offset: number): number;
};

/** What amqplib writes, or `Infinity` when it throws. */
function written(table: object): number {
  try {
    return encodeTable(Buffer.alloc(4_096), table, 0);
  } catch {
    return Infinity;
  }
}

const { encodeProperties } = require(join(dirname(require.resolve('amqplib')), 'lib/defs.js')) as {
  encodeProperties(id: number, channel: number, size: number, properties: object): Buffer;
};

const typed = (type: unknown, value: unknown): object => ({ '!': type, value });
const NUMBERS = [
  0,
  -1,
  127,
  128,
  -128,
  -129,
  255,
  256,
  32_767,
  32_768,
  -32_769,
  65_535,
  65_536,
  ...[31, 32, 53, 62, 63].flatMap((bits) => [2 ** bits, 2 ** bits - 1, -(2 ** bits)]),
  2 ** 64,
  1.5,
  1e30,
];
// Not every supported version of amqplib takes these.
const REFUSED_NUMBERS = [-(2 ** 64), 2 ** 50 + 0.5, -1e30];
// Numbers that are not finite are not valid here.
const NOT_FINITE = [Infinity, -Infinity, NaN];
const TYPES = [
  'double',
  'float64',
  'float',
  'byte',
  'int8',
  'unsignedbyte',
  'uint8',
  'short',
  'int16',
  'unsignedshort',
  'uint16',
  'int',
  'int32',
  'unsignedint',
  'uint32',
  'long',
  'int64',
  'timestamp',
  'bogus',
  'constructor',
];

describe('the size of a header table', () => {
  it.each<[string, unknown[]]>([
    ['plain numbers', NUMBERS],
    ['texts, bytes and nothing', ['', 'é€🙂', Buffer.from('ab'), true, false, null, undefined]],
    ['lists', [[], [1, 'a', [null]], [1e300, -1]]],
    ['tables', [{}, { a: { b: 1 } }, { value: 1 }, { a: undefined }]],
    ...TYPES.map((type): [string, unknown[]] => [
      type,
      [...NUMBERS, ...REFUSED_NUMBERS].map((n) => typed(type, n)),
    ]),
    [
      'decimals',
      [
        typed('decimal', { places: 2, digits: 5 }),
        typed('decimal', { places: 256, digits: 5 }),
        typed('decimal', { places: 2, digits: -1 }),
        typed('decimal', null),
      ],
    ],
    ['a type that is no text', [typed(1, 1), typed(null, 1)]],
  ])('is what amqplib writes for %s', (_label, values) => {
    for (const value of values) {
      const table = { name: value };
      expect([value, amqpTableSize(table)]).toEqual([value, written(table)]);
    }
  });

  it('is endless for values the broker leaves out', () => {
    const decimal = { places: 1, digits: 2, hasOwnProperty: 1 };
    for (const value of [...REFUSED_NUMBERS, { hasOwnProperty: 1 }, typed('decimal', decimal)]) {
      expect([value, amqpTableSize({ value })]).toEqual([value, Infinity]);
    }
  });

  it('counts every entry of a table amqplib has read, whatever its name', () => {
    const entry = (name: string, inner: Buffer): Buffer => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(inner.length);
      return Buffer.concat([Buffer.from([name.length]), Buffer.from(`${name}F`), length, inner]);
    };
    const number = Buffer.alloc(11);
    number.write('\x01nd', 'latin1');
    number.writeDoubleBE(1.5, 3);
    const table = { h: decodeFields(entry('__proto__', number)) };
    expect(amqpTableSize(table)).toBe(written(table));
    expect(amqpTableSize({ h: Object.create({ n: 1.5 }) })).toBe(22);
    expect(amqpTableSize({ h: Object.create({ n: -1e300 }) })).toBe(Infinity);
  });

  it('takes no table for the bytes or the decimal in its prototype', () => {
    const under = (prototype: object, own: object = {}): object =>
      Object.assign(Object.create(prototype) as object, own);
    const decimal = { places: 1, digits: 2 };
    for (const value of [
      under(Buffer.from('ab')),
      typed('decimal', under(decimal)),
      typed('decimal', under(decimal, { places: 1 })),
    ]) {
      expect([written({ value }), amqpTableSize({ value })]).toEqual([Infinity, Infinity]);
    }
  });

  it.each(['double', 'float', 'int'])('is endless for a %s that is not finite', (type) => {
    for (const value of NOT_FINITE) {
      expect(amqpTableSize({ name: typed(type, value) })).toBe(Infinity);
      expect(amqpTableSize({ name: value })).toBe(Infinity);
    }
  });

  it('is endless for a number that a float cannot hold', () => {
    expect(amqpTableSize({ name: typed('float', 1e300) })).toBe(Infinity);
  });

  it('is endless for a value that holds itself', () => {
    const table: Record<string, unknown> = {};
    table.again = [table];
    expect(amqpTableSize(table)).toBe(Infinity);
  });

  it('is endless with a name amqplib cannot write', () => {
    expect(amqpTableSize({ ['é'.repeat(127)]: 1 })).toBe(written({ ['é'.repeat(127)]: 1 }));
    expect(amqpTableSize({ ['é'.repeat(128)]: 1 })).toBe(Infinity);
  });
});

it.each<[string, unknown, boolean]>([
  ['correlationId', 'a'.repeat(255), true],
  ['correlationId', 'é'.repeat(200), false],
  ['timestamp', 1, true],
  ['timestamp', 2 ** 65, false],
  ['timestamp', undefined, true],
  ['priority', 3, true],
])('knows whether amqplib can write the property %s: %s', (name, value, writable) => {
  expect(isWritableProperty([name, value])).toBe(writable);
});

it.each<Record<string, unknown>>([
  {},
  { messageId: 'é', type: '', deliveryMode: 2, priority: 1, timestamp: 1 },
  Object.fromEntries(
    ['contentType', 'contentEncoding', 'correlationId', 'replyTo', 'appId', 'userId'].map(
      (name) => [name, 'x'.repeat(255)],
    ),
  ),
])('leaves room for the other properties of a message', (properties) => {
  const headers = { a: 'b' };
  const basicProperties = 60;
  const frame = encodeProperties(basicProperties, 1, 1, { ...properties, headers });
  expect(amqpPropertiesSize(properties) + amqpTableSize(headers)).toBeGreaterThanOrEqual(
    frame.length,
  );
});

it('knows whether a header can be sent', () => {
  expect(isWritableHeader(['a', { b: ['x'.repeat(100_000)] }])).toBe(true);
  expect(isWritableHeader(['a', { b: [-1e300] }])).toBe(false);
});
