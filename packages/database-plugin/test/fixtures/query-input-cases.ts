/**
 * Read options no adapter accepts, and the ones every adapter does, as data:
 * one table drives the check itself, every repository and every data source.
 */
import type { NormalizedQuery } from '@setu-ts/common';
import { PRISMA_RESERVED_NAME } from '../../src/query/query-input.ts';

/** A class instance, which every adapter takes as one value. */
export class Token {
  constructor(readonly text: string) {}
}

/** A class instance whose one field has the given name. */
class Field {
  constructor(name: string) {
    Object.assign(this, { [name]: 'a' });
  }
}

const comparison = (over: Record<string, unknown>): unknown => ({
  type: 'comparison',
  field: 'name',
  operator: 'eq',
  value: 'x',
  ...over,
});

/** `{ [name]: value }` with `name` as an own key, `__proto__` included. */
const own = (name: string, value: unknown): unknown => Object.fromEntries([[name, value]]);

/** `count` different field names. */
const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `f${index}`);

/** A filter whose comparison sits `levels` nodes deep. */
export const nested = (levels: number): unknown => {
  let node = comparison({});
  for (let level = 1; level < levels; level++) node = { type: 'and', filters: [node] };
  return node;
};

/** Values refused wherever a plain value is expected. */
export const REFUSED_VALUES: readonly (readonly [string, unknown])[] = [
  ['undefined', undefined],
  ['an object', { a: 1 }],
  ['an empty object', {}],
  ['an object without a prototype', Object.assign(Object.create(null) as object, { a: 1 })],
  ['an array', ['a']],
  ['an empty array', []],
  ['a function', (): string => 'a'],
  ['a symbol', Symbol('a')],
  ['a Map', new Map([['a', 1]])],
  ['a Set', new Set(['a'])],
  ['a promise', Promise.resolve('a')],
  [
    'a query that was not awaited',
    new (class Query {
      then(): void {}
    })(),
  ],
  ["an instance with a field beginning with '$'", new Field('$gt')],
  ['NaN', Number.NaN],
  ['Infinity', Number.POSITIVE_INFINITY],
  ['-Infinity', Number.NEGATIVE_INFINITY],
  ['a Number object holding NaN', Object(Number.NaN)],
  ['an invalid Date', new Date(Number.NaN)],
];

/** Values accepted wherever a plain value is expected. */
export const ACCEPTED_VALUES: readonly (readonly [string, unknown])[] = [
  ['null', null],
  ['text', 'a'],
  ['empty text', ''],
  ['a number', 7],
  ['a negative fraction', -0.5],
  ['a boolean', false],
  ['a bigint', 7n],
  ['a Date', new Date(0)],
  ['bytes', new Uint8Array([1])],
  ['a buffer', Buffer.from('a')],
  ['a class instance', new Token('a')],
  ['an instance with a field named not', new Field('not')],
];

/** Refused `where` maps, whatever the values. */
export const REFUSED_WHERE: readonly (readonly [string, unknown])[] = [
  ['more than 1,000 fields', Object.fromEntries(names(1_001).map((name) => [name, null]))],
  ['null', null],
  ['an array', ['a']],
  ['text', 'a'],
  ['a Map', new Map([['name', 'a']])],
  ['an empty name', { '': 'a' }],
  ["a name beginning with '$'", { $a: 'a' }],
  ['a __proto__ name', own('__proto__', 'a')],
  ['a name Prisma reserves', { [PRISMA_RESERVED_NAME]: true }],
  ...REFUSED_VALUES.map(([label, value]) => [`the value ${label}`, { name: value }] as const),
];

/** An `or` of `length` comparisons. */
export function group(length: number): unknown {
  return {
    type: 'or',
    filters: Array.from({ length }, () => comparison({ operator: 'eq', value: 'a' })),
  };
}

/** Refused filters. */
export const REFUSED_FILTERS: readonly (readonly [string, unknown])[] = [
  ['null', null],
  ['text', 'a'],
  ['an unknown node type', { type: 'nope', filters: [] }],
  ['no node type', { field: 'name', operator: 'eq', value: 'x' }],
  ['a promise as the node', Promise.resolve('a')],
  ['a group without a list', { type: 'and' }],
  ['a refused node inside groups', { type: 'or', filters: [{ type: 'and', filters: [null] }] }],
  ['an unknown operator', comparison({ operator: 'nope' })],
  ['an inherited name as operator', comparison({ operator: 'constructor' })],
  ['an array as operator', comparison({ operator: ['eq'] })],
  ['an empty field', comparison({ field: '' })],
  ['an empty path', comparison({ field: [] })],
  ['a path with an empty segment', comparison({ field: ['name', ''] })],
  ['a path with a number', comparison({ field: ['name', 0] })],
  ['a path with a __proto__ segment', comparison({ field: ['name', '__proto__'] })],
  ["a field beginning with '$'", comparison({ field: '$a' })],
  ["a path beginning with '$'", comparison({ field: ['$a', 'b'] })],
  ['a field Prisma reserves', comparison({ field: PRISMA_RESERVED_NAME, value: true })],
  ['an object as field', comparison({ field: { a: 1 } })],
  ['contains without text', comparison({ operator: 'contains', value: 7 })],
  ['in without an array', comparison({ operator: 'in', value: 'a' })],
  ['more than 50 levels', nested(51)],
  ['more than 1,000 expressions', group(1_001)],
  ['a path of more than 10,000 names', comparison({ field: ['doc', ...names(10_001)] })],
  [
    'paths of more than 10,000 names together',
    {
      type: 'or',
      filters: [5_000, 5_001].map((count) => comparison({ field: ['doc', ...names(count)] })),
    },
  ],
  [
    'more than 1,000 expressions, its groups counted',
    { type: 'and', filters: [group(999), group(0)] },
  ],
  ...(['eq', 'gt', 'gte', 'lt', 'lte'] as const).flatMap((operator) =>
    REFUSED_VALUES.map(
      ([label, value]) => [`${operator} ${label}`, comparison({ operator, value })] as const,
    ),
  ),
  ...REFUSED_VALUES.map(
    ([label, value]) =>
      [`in holding ${label}`, comparison({ operator: 'in', value: ['x', value] })] as const,
  ),
];

/** Refused sorts. */
export const REFUSED_SORTS: readonly (readonly [string, unknown])[] = [
  ['an array', ['name']],
  ['upper case', { name: 'DESC' }],
  ['a number', { name: 1 }],
  ['an object', { name: { sort: 'asc' } }],
  ['undefined', { name: undefined }],
  ["a name beginning with '$'", { $a: 'asc' }],
  ['a __proto__ name', own('__proto__', 'asc')],
  ['a name Prisma reserves', { [PRISMA_RESERVED_NAME]: 'asc' }],
  ['more than 1,000 fields', Object.fromEntries(names(1_001).map((name) => [name, 'asc']))],
];

/** Refused projections. */
export const REFUSED_SELECTS: readonly (readonly [string, unknown])[] = [
  ['text', 'name'],
  ['an empty name', ['']],
  ["a name beginning with '$'", ['$a']],
  ['a name Prisma reserves', [PRISMA_RESERVED_NAME]],
  ['more than 1,000 fields', names(1_001)],
  ['an object', [{ a: 1 }]],
];

/** Limits refused by a list and a page alike. */
export const REFUSED_LIMITS: readonly unknown[] = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -2,
  1.5,
  2 ** 53,
  '1',
  null,
  [1],
];

/** Record keys refused by every method that takes a key. */
export const REFUSED_KEYS: readonly (readonly [string, unknown])[] = [
  ["a member beginning with '$'", { id: 'a', $a: 1 }],
  ['a __proto__ member', { id: 'a', ...(own('__proto__', 'a') as object) }],
  ['a member Prisma reserves', { id: 'a', [PRISMA_RESERVED_NAME]: 'a' }],
  ...REFUSED_VALUES.filter(([label]) => label !== 'undefined').map(
    ([label, value]) => [`the member ${label}`, { id: value }] as const,
  ),
  ['a Date', new Date(0)],
  ['bytes', new Uint8Array([1])],
  ['an ArrayBuffer', new ArrayBuffer(1)],
  ...[true, 1n, null, undefined, ['a'], () => 'a', Symbol('a')].map(
    (key) =>
      [
        `the type ${Array.isArray(key) ? 'array' : key === null ? 'null' : typeof key}`,
        key,
      ] as const,
  ),
];

/** Each refused option as one part of a query. */
export const REFUSED_QUERIES: readonly (readonly [string, Partial<NormalizedQuery>])[] = [
  ...REFUSED_WHERE.map(([label, where]) => [`where: ${label}`, { where }] as const),
  ...REFUSED_FILTERS.map(([label, filter]) => [`filter: ${label}`, { filter }] as const),
  ...REFUSED_SORTS.map(([label, orderBy]) => [`orderBy: ${label}`, { orderBy }] as const),
  ...REFUSED_SELECTS.map(([label, select]) => [`select: ${label}`, { select }] as const),
  ...REFUSED_LIMITS.map((limit) => [`limit: ${String(limit)}`, { limit }] as const),
] as unknown as readonly (readonly [string, Partial<NormalizedQuery>])[];

/** Data of a write that is not an object of fields. */
export const REFUSED_DATA: readonly (readonly [string, unknown])[] = [
  ['text', 'name'],
  ['empty text', ''],
  ['a list', [0, 1]],
  ['a list of records', [{ name: 'x' }]],
  ['bytes', new Uint8Array(2)],
  ['a buffer', new ArrayBuffer(2)],
  ['null', null],
  ['a number', 1],
];
