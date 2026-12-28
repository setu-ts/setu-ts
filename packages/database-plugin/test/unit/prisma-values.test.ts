/** Which class instances Prisma receives as one value. */
import { describe, expect, it, vi } from 'vitest';
import { Decimal as PrismaDecimal, serializeJsonQuery } from '@prisma/client/runtime/client';
import {
  httpStatusHintOf,
  InvalidFieldValueError,
  UnknownPayloadFieldError,
} from '@setu-ts/common';
import type { FilterComparison, FilterExpression, NormalizedQuery } from '@setu-ts/common';
import { createPrismaDataSource } from '../../src/adapters/prisma/prisma-adapter.ts';
import { InvalidQueryError, UnsupportedQueryFeatureError } from '../../src/errors.ts';
import { valueForm } from '../../src/adapters/prisma/prisma-forms.ts';
import { PRISMA_RESERVED_NAME } from '../../src/query/query-input.ts';

const EVERY_ROW: NormalizedQuery = { where: {}, orderBy: {}, limit: -1, offset: 0, select: [] };

function setup(
  keys: readonly string[] = ['id'],
  fields?: Record<string, { typeName: string; modelName?: string }>,
  schema?: string,
  provider: 'postgresql' | 'mysql' = 'postgresql',
) {
  const wheres: unknown[] = [];
  const created: unknown[] = [];
  const read = <T>(result: T) =>
    vi.fn((args?: { where?: unknown; data?: Record<string, unknown> }) => {
      wheres.push(args?.where);
      return Promise.resolve(result);
    });
  const row = {
    ...(fields === undefined ? {} : { fields }),
    findMany: read([]),
    findUnique: read(null),
    delete: read({}),
    update: read({}),
    count: read(0),
    create: ({ data }: { data: unknown }) => {
      created.push(data);
      return Promise.resolve({});
    },
  };
  const client = {
    row,
    ...(schema === undefined ? {} : { _engineConfig: { inlineSchema: schema } }),
  };
  return {
    wheres,
    created,
    client,
    source: createPrismaDataSource(
      client as never,
      'Row',
      provider,
      keys,
      keys.length > 1 ? keys.join('_') : undefined,
    ),
  };
}

class Holder {
  constructor(name: string, value: unknown) {
    Object.assign(this, { [name]: value });
  }
}
class Json {
  constructor(readonly inner: unknown) {}
  toJSON(): unknown {
    return this.inner;
  }
}
class Hidden {
  readonly #name = 'a';
  name(): string {
    return this.#name;
  }
}
class Decimal {
  readonly s: number = 1;
  readonly e: number = 0;
  readonly d: number[] = [1];
  toFixed(): string {
    return '1';
  }
}
class DbNull {
  _getName(): string {
    return 'DbNull';
  }
}

const REFUSED: readonly (readonly [string, unknown])[] = [
  ...['not', 'in', 'contains', 'mode', 'string_contains', 'array_contains', 'text'].map(
    (name) => [`an instance with the field ${name}`, new Holder(name, 'a')] as const,
  ),
  ['a regular expression', /a/],
  ['an ArrayBuffer', new ArrayBuffer(2)],
  ['an error', new Error('a')],
  ['an instance without visible fields', new Hidden()],
  ['a toJSON() returning an object', new Json({ not: 'a' })],
  ['a toJSON() returning nothing', new Json(undefined)],
  ['a toJSON() returning null', new Json(null)],
];

const date = new Date(0);
const bytes = new Uint8Array([1]);
const decimal = new Decimal();
const dbNull = new DbNull();
const reference = Object.assign(new Holder('modelName', 'Row'), { typeName: 'String', name: 'a' });

const SENT: readonly (readonly [string, unknown, unknown])[] = [
  ['text', 'a', 'a'],
  ['a number', 1, 1],
  ['a bigint', 1n, 1n],
  ['null', null, null],
  ['a Date', date, date],
  ['bytes', bytes, bytes],
  ['a Decimal', decimal, decimal],
  ['Prisma.DbNull', dbNull, dbNull],
  ['a field reference', reference, reference],
  ['a toJSON() returning text', new Json('a'), 'a'],
  ['a toJSON() returning a number', new Json(1), 1],
  ['a toJSON() returning a boolean', new Json(false), false],
];

const filter = (operator: string, value: unknown): FilterComparison =>
  ({ type: 'comparison', field: 'name', operator, value }) as FilterComparison;

/** An instance Prisma sends as what `toJSON()` returns. */
class Text {
  constructor(private readonly sent: unknown) {}
  toJSON(): unknown {
    return this.sent;
  }
}

describe('class instances through Prisma', () => {
  it('refuses text that is not well-formed Unicode', async () => {
    const { source, wheres } = setup();
    const value = 'a\ud800';
    for (const run of [
      () => source.findAll({ ...EVERY_ROW, where: { name: value } }),
      () => source.count({}, { type: 'comparison', field: 'name', operator: 'contains', value }),
      () => source.count({}, { type: 'comparison', field: 'n', operator: 'in', value: [1, value] }),
      () => source.findById(value),
      () => source.updateWhere!('a', { name: value }, { n: 1 }),
      () => source.deleteWhere!('a', { name: value }),
      () => source.findAll({ ...EVERY_ROW, where: { name: new Text(value) } }),
      () => source.findAll({ ...EVERY_ROW, where: { name: new Text(Number.NaN) } }),
    ]) {
      await expect(run()).rejects.toMatchObject({ name: 'InvalidQueryError' });
    }
    expect(wheres).toEqual([]);
    await source.findAll({ ...EVERY_ROW, where: { name: 'a\u{1f600}' } });
    expect(wheres).toHaveLength(1);
  });

  it.each(REFUSED)('refuses %s before any query', async (_label, value) => {
    const { source, wheres } = setup();
    const { source: keyed, wheres: keyedWheres } = setup(['tenant', 'id']);
    const key = { tenant: 't', id: value } as never;
    const calls: (() => Promise<unknown>)[] = [
      () => source.findAll({ ...EVERY_ROW, where: { name: value } }),
      () => source.findPage!({ ...EVERY_ROW, limit: 1, where: { name: value } }),
      () => source.count({ name: value }),
      ...['eq', 'gt', 'gte', 'lt', 'lte'].map(
        (operator) => () => source.count({}, filter(operator, value)),
      ),
      () => source.count({}, filter('in', ['a', value])),
      () => keyed.findById(key),
      () => keyed.update(key, { name: 'b' }),
      () => keyed.delete(key),
      () => keyed.updateWhere!(key, { name: 'a' }, { name: 'b' }),
      () => keyed.deleteWhere!(key, { name: 'a' }),
    ];
    for (const call of calls) {
      await expect(Promise.resolve().then(call)).rejects.toThrow(
        expect.objectContaining({
          name: 'InvalidQueryError',
          message: expect.stringContaining(
            'a field reference, DbNull, JsonNull, AnyNull or has a toJSON()',
          ),
        }),
      );
    }
    expect([...wheres, ...keyedWheres]).toEqual([]);
  });

  it.each(SENT)('sends %s', async (_label, value, sent) => {
    const { source, wheres } = setup();
    await source.count({ name: value });
    await source.count({}, filter('eq', value));
    expect(wheres).toEqual([{ name: sent }, { name: sent }]);
    if (value === null) return;
    const { source: keyed, wheres: keyedWheres } = setup(['tenant', 'id']);
    await keyed.findById({ tenant: 't', id: value } as never);
    expect(keyedWheres).toEqual([{ tenant_id: { tenant: 't', id: sent } }]);
  });
});

class Digits extends Decimal {
  override readonly e: number;
  constructor(
    readonly digits: string,
    e = 0,
    override readonly d: number[] = [1],
  ) {
    super();
    this.e = e;
  }
  override toFixed(): string {
    if (Math.abs(this.e) > 1_000) throw new Error('writes every digit');
    return this.digits;
  }
  override valueOf(): string {
    return this.digits;
  }
}

describe('fractions on Prisma whole-number fields', () => {
  const fields = Object.fromEntries(
    Object.entries({ id: 'Int', n: 'Int', f: 'Float', js: 'Json' }).map(([name, typeName]) => [
      name,
      { typeName },
    ]),
  );
  it('refuses a fraction before any query', async () => {
    const { source, wheres } = setup(['id'], fields);
    const compare = (operator: string, value: unknown): FilterComparison =>
      ({ type: 'comparison', field: 'n', operator, value }) as FilterComparison;
    const calls: (() => Promise<unknown>)[] = [
      () => source.findAll({ ...EVERY_ROW, where: { n: 1.5 } }),
      () => source.findPage!({ ...EVERY_ROW, limit: 1, where: { n: 1.5 } }),
      () => source.count({ n: new Digits('1.5') }),
      () => source.count({ n: new Digits('1.99999999999999999999') }),
      () => source.count({ n: new Digits('1e100000000', 100_000_000) }),
      () => source.count({ n: new Digits('1e-100000000', -100_000_000) }),
      () => source.count({ n: new Digits(`1${'0'.repeat(20)}`, 20) }),
      () => source.count({ n: new Json(1.5) }),
      () => source.count({}, compare('eq', 5e-324)),
      () => source.count({}, compare('gte', 1.5)),
      () => source.count({}, compare('in', [1, 1.5])),
      () => source.count({}, { ...compare('eq', 1.5), field: ['n'] } as FilterComparison),
      () => source.findById(1.5),
      () => source.update(1.5, { f: 1 }),
      () => source.delete(-0.7),
      () => source.updateWhere!(1, { n: 1.5 }, { f: 1 }),
      () => source.deleteWhere!(1.5, { n: 1 }),
    ];
    for (const run of calls) {
      await expect(Promise.resolve().then(run)).rejects.toMatchObject({
        name: 'InvalidFieldValueError',
      });
    }
    expect(wheres).toEqual([]);
  });

  it('sends whole numbers, and fractions to any other field', async () => {
    const { source, wheres } = setup(['id'], fields);
    await source.count({ n: 2 });
    const two = new Digits('2');
    await source.count({ n: two });
    const zero = new Digits('0', -50, [0]);
    await source.count({ n: zero });
    await source.count({ f: 1.5 });
    await source.count({ unknown: 1.5 });
    await source.count({}, {
      type: 'comparison',
      field: ['js', 'a'],
      operator: 'eq',
      value: 1.5,
    } as FilterComparison);
    expect(wheres).toEqual([
      { n: 2 },
      { n: two },
      { n: zero },
      { f: 1.5 },
      { unknown: 1.5 },
      { js: { path: ['a'], equals: 1.5 } },
    ]);
  });
});

describe('the digits of a Prisma Decimal field', () => {
  const fields = {
    id: { typeName: 'Decimal' },
    n: { typeName: 'Decimal' },
    t: { typeName: 'String' },
  };
  const long = '1'.repeat(1_001);
  const refused: readonly (readonly [string, unknown])[] = [
    ['1,001 digits', long],
    ['1,001 digits after the point', `0.${long}`],
    ['a large exponent', '1e1000'],
    ['a small exponent', '-1E-1001'],
    ['a separator in the exponent', '1e1_000'],
    ['a zero with a large exponent', '0e1001'],
    ['an exponent beyond any number', `1e${'9'.repeat(400)}`],
    ['long text that is no number', '_'.repeat(3_000)],
    ['text that is no number', 'abc'],
    ['a separator after the point', '1.5_'],
    ['a decimal with a large exponent', new Digits('1', 100_000_000)],
    ['a decimal with many digits', new Digits('1', 0, Array<number>(1_001).fill(1))],
    ['a decimal of 1,001 digits', new Digits(long)],
    ['an instance answering such text', new Json('1e1000')],
  ];
  const sent = (value: unknown): unknown => valueForm('Decimal', value);
  // `toEqual` does not see the digits of a decimal; its JSON text has them.
  const expectSent = (actual: unknown, expected: unknown): void => {
    expect(actual).toEqual(expected);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  };
  const kept: readonly unknown[] = [
    '1',
    '+1.5',
    '.5',
    '5.',
    '1_0',
    '1e999',
    '1e-1000',
    '1'.repeat(1_000),
    1.5,
    new Digits('1.5'),
  ];

  it.each(refused)('refuses %s before any query', async (_name, value) => {
    const { source, wheres } = setup(['id'], fields);
    const calls: (() => Promise<unknown>)[] = [
      () => source.findAll({ ...EVERY_ROW, where: { n: value } }),
      () => source.count({}, { type: 'comparison', field: 'n', operator: 'gt', value } as never),
      () =>
        source.count({}, {
          type: 'comparison',
          field: 'n',
          operator: 'in',
          value: [value],
        } as never),
      () => source.create({ n: value }),
      () => source.create({ n: [value] }),
      () => source.update('1', { n: value }),
      () => source.update('1', { n: { increment: value } }),
      () => source.update('1', { n: { set: ['1', value] } }),
      () => source.updateWhere!('1', { t: 1 }, { n: value }),
    ];
    // A key and a write condition take text and numbers only.
    if (typeof value === 'string') {
      calls.push(
        () => source.findById(value),
        () => source.updateWhere!('1', { n: value }, { t: 1 }),
      );
    }
    for (const run of calls) {
      await expect(run()).rejects.toMatchObject({ name: 'InvalidFieldValueError' });
    }
    expect(wheres).toEqual([]);
  });

  it('sends up to 1,000 digits on either side of the point, and any text to another field', async () => {
    const { source, wheres } = setup(['id'], fields);
    for (const value of kept) await source.count({ n: value });
    await source.count({ t: long, other: long });
    expectSent(wheres, [...kept.map((n) => ({ n: sent(n) })), { t: long, other: long }]);
  });

  it('writes values, lists, operations and null', async () => {
    const f = setup(['id'], fields);
    const data: readonly (readonly [unknown, unknown])[] = [
      ...kept.map((n) => [n, sent(n)] as const),
      [['1', '2'], { set: [sent('1'), sent('2')] }],
      [{ increment: '1' }, { increment: sent('1') }],
      ...[{ set: null }, null, undefined].map((n) => [n, n] as const),
    ];
    for (const [n] of data) await f.source.create({ n, t: long });
    expectSent(
      f.created,
      data.map(([, n]) => ({ n, t: long })),
    );
  });
});

it('refuses a list on a JSON path with more than 1,000 values', async () => {
  const { source, wheres } = setup();
  const list = (length: number): FilterComparison => ({
    type: 'comparison',
    field: ['doc', 'a'],
    operator: 'in',
    value: Array(length).fill('a'),
  });
  await expect(source.count({}, list(1_001))).rejects.toMatchObject({ name: 'InvalidQueryError' });
  expect(wheres).toEqual([]);
  await source.count({}, list(1_000));
  expect(wheres).toHaveLength(1);
});

it('refuses more than 1,000 whole numbers outside the signed 32-bit range on an Int or a Float field', async () => {
  const { source, wheres } = setup(['id'], {
    f: { typeName: 'Float' },
    big: { typeName: 'BigInt' },
  });
  const list = (field: string, length: number): FilterComparison => ({
    type: 'comparison',
    field,
    operator: 'in',
    value: [0.5, ...Array.from({ length }, (_, i) => 2 ** 32 + i)],
  });
  const two: FilterExpression = { type: 'or', filters: [list('f', 600), list('f', 600)] };
  for (const refused of [list('f', 1_001), two]) {
    await expect(source.count({}, refused)).rejects.toMatchObject({ name: 'InvalidQueryError' });
  }
  expect(wheres).toEqual([]);
  await source.count({}, list('f', 1_000));
  await source.count({}, list('big', 1_001));
  expect(wheres).toHaveLength(2);
});

it('sends the text of a contains as it is, and a repeated value of a list once', async () => {
  const types = ['Decimal', 'DateTime', 'BigInt', 'Bytes', 'String'];
  const { source, wheres } = setup(
    ['id'],
    Object.fromEntries(types.map((typeName) => [typeName, { typeName }])),
  );
  for (const field of types) {
    await source.count({}, { type: 'comparison', field, operator: 'contains', value: '1' });
  }
  expect(wheres).toEqual(types.map((field) => ({ [field]: { contains: '1' } })));
  await source.count(
    {},
    { type: 'comparison', field: 'String', operator: 'in', value: ['a', 'b', 'a'] },
  );
  expect(wheres.at(-1)).toEqual({ String: { in: ['a', 'b'] } });
  for (const [field, value] of [
    ['Decimal', 1],
    ['DateTime', '2024-01-02T03:04:05Z'],
    ['BigInt', '1'],
    ['Bytes', 'YQ=='],
  ] as const) {
    await source.count(
      {},
      { type: 'comparison', field, operator: 'in', value: [value, value, null, value] },
    );
    expect(wheres.at(-1)).toEqual({
      OR: [{ [field]: null }, { [field]: { in: [valueForm(field, value)] } }],
    });
  }
});

it('sends a write condition in the type of its field', async () => {
  const { source, wheres } = setup(['id'], { at: { typeName: 'DateTime' } });
  await source.updateWhere!('1', { at: '2024-01-02T03:04:05Z' }, { at: null });
  expect(wheres).toEqual([{ id: '1', AND: [{ at: new Date('2024-01-02T03:04:05Z') }] }]);
});

describe('the data of a write through Prisma', () => {
  const fields = {
    n: { typeName: 'Decimal' },
    i: { typeName: 'Int' },
    js: { typeName: 'Json', modelName: 'Row' },
  };
  // Prisma names the type of a list as that of one value, so only the schema tells them apart.
  const JSON_LIST = { list: { typeName: 'Json', modelName: 'Row' } };
  const SCHEMA = `model Other {
  id   Int  @id
  list Json
}

model Row {
  id   Int    @id
  js   Json   @default("{}") // Json[] is another type
  list Json[]
}
`;
  const reserved = (values: unknown) => ({ [PRISMA_RESERVED_NAME]: true, values });
  const inherited = (own: object, prototype: object) =>
    Object.assign(Object.create(prototype), own) as Record<string, unknown>;

  it.each([
    ['the reserved name around the data', reserved({ n: '1' })],
    ['the reserved name around a value', { n: reserved('1') }],
    ['the reserved name in an operation', { n: { set: reserved('1') } }],
    ['the reserved name in JSON', { js: [{ a: reserved(1) }] }],
    ['an inherited operation', { n: inherited({}, { set: '1e1001' }) }],
    ['a long decimal in an Int field', { i: new Digits('', 5_000) }],
    ['a long decimal in JSON', { js: { a: [new Digits('', 5_000)] } }],
  ])('refuses %s', async (_label, data) => {
    const f = setup(['id'], fields);
    for (const run of [
      () => f.source.create(data),
      () => f.source.update('1', data),
      () => f.source.updateWhere!('1', { t: 1 }, data),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(InvalidFieldValueError);
    }
    expect([f.created, f.wheres]).toEqual([[], []]);
  });

  it.each<[string, string, (count: number) => Record<string, unknown>]>([
    ['a list', 'n', (count) => ({ n: Array(count).fill('1') })],
    ['an operation', 'n', (count) => ({ n: { set: Array(count).fill('1') } })],
    ['a list of JSON', 'list', (count) => ({ list: Array(count).fill([1, 2]) })],
    [
      'an inherited set of JSON',
      'list',
      (count) => ({ list: inherited({}, { set: Array(count).fill(1) }) }),
    ],
    ['a push of JSON', 'list', (count) => ({ list: { push: Array(count).fill([1, 2]) } })],
    ['two fields', 'n', (count) => ({ n: Array(count - 1).fill('1'), i: [1] })],
  ])('takes 10,000 members in the lists of one write: %s', async (_label, field, data) => {
    const f = setup(['id'], { ...fields, ...JSON_LIST }, SCHEMA);
    await f.source.create(data(10_000));
    expect(Object.keys(f.created[0] as object)).toContain(field);
    for (const run of [
      () => f.source.create(data(10_001)),
      () => f.source.update('1', data(10_001)),
      () => f.source.updateWhere!('1', { t: 1 }, data(10_001)),
    ]) {
      await expect(run()).rejects.toBeInstanceOf(InvalidFieldValueError);
    }
    expect(f.created).toHaveLength(1);
  });

  it('takes the lists and the dates inside JSON as one value', async () => {
    const long = Array(20_000).fill(new Date(8.64e15));
    for (const schema of [
      SCHEMA,
      SCHEMA.replace('model Row', 'view Row'),
      undefined,
      'model Row {',
    ]) {
      const f = setup(['id'], { ...fields, ...JSON_LIST }, schema);
      await f.source.create({ js: long, list: [long] });
      await f.source.create({ js: { set: long }, list: [{ a: long }] });
      await f.source.create({ js: 'text' });
      expect(f.created).toHaveLength(3);
    }
  });

  it('takes a relation named model for a field', async () => {
    const schema = `model Car {\n  model Row @relation(fields: [id], references: [id])\n  list Json\n}\n${SCHEMA}`;
    const f = setup(['id'], { ...fields, ...JSON_LIST }, schema);
    await expect(f.source.create({ list: Array(10_001).fill(1) })).rejects.toBeInstanceOf(
      InvalidFieldValueError,
    );
  });

  it('takes a field without a model as one JSON value', async () => {
    const f = setup(
      ['id'],
      { ...fields, list: { typeName: 'Json' } },
      'enum Kind {\n  list Json[]\n}',
    );
    await f.source.create({ list: Array(10_001).fill(1) });
    expect(f.created).toHaveLength(1);
  });

  it('counts the lists of JSON of the model only', async () => {
    const long = { list: Array(10_001).fill(1) };
    const other = setup(
      ['id'],
      { ...fields, list: { typeName: 'Json', modelName: 'Other' } },
      SCHEMA,
    );
    await other.source.create(long);
    expect(other.created).toHaveLength(1);
    const view = setup(
      ['id'],
      { ...fields, ...JSON_LIST },
      SCHEMA.replace('model Row', 'view Row'),
    );
    await expect(view.source.create(long)).rejects.toBeInstanceOf(InvalidFieldValueError);
  });

  it('sends the own fields of a create and copies raw JSON', async () => {
    const f = setup(['id'], fields);
    const js = { $type: 'x', at: new Date(0), bytes: new Uint8Array([1]), long: '9'.repeat(2_000) };
    await f.source.create(inherited({ js }, { n: '1e1001' }));
    await f.source.create({ js: { a: 1 }, i: new Digits('1.5') });
    expect(Object.keys(f.created[0] as object)).toEqual(['js']);
    expect('n' in (f.created[0] as object)).toBe(false);
    expect((f.created[0] as { js: unknown }).js).toEqual({
      ...js,
      at: js.at.toISOString(),
      bytes: { 0: 1 },
    });
    expect(Object.keys(f.created[1] as object)).toEqual(['js', 'i']);
  });
});

describe('the values and times of a Prisma condition', () => {
  const list = (length: number): FilterComparison => ({
    type: 'comparison',
    field: 'name',
    operator: 'in',
    value: Array.from({ length }, (_, index) => String(index)),
  });

  it('takes 10,000 values in where and filter together', async () => {
    const { source, wheres } = setup();
    await source.count({ t: 1 }, list(9_999));
    expect(wheres).toHaveLength(1);
    const query = { ...EVERY_ROW, limit: 1, where: { t: 1 }, filter: list(10_000) };
    for (const run of [
      () => source.count(query.where, query.filter),
      () => source.findAll(query),
      () => source.findPage!(query),
    ]) {
      await expect(Promise.resolve().then<unknown>(run)).rejects.toMatchObject({
        name: 'InvalidQueryError',
      });
    }
    expect(wheres).toHaveLength(1);
  });

  it('takes a Date of the years 0000 to 9999', async () => {
    const f = setup(['id'], {
      at: { typeName: 'DateTime' },
      name: { typeName: 'String' },
      i: { typeName: 'Int' },
      n: { typeName: 'Decimal' },
    });
    const [first, last] = ['0000-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z'].map(Date.parse);
    for (const time of [first, last]) {
      await f.source.create({ at: new Date(time) });
      await f.source.count({ at: new Date(time) });
    }
    expect([f.created.length, f.wheres.length]).toEqual([2, 2]);
    for (const at of [new Date(first - 1), new Date(last + 1)]) {
      for (const run of [
        () => f.source.create({ at }),
        () => f.source.update('1', { at: { set: at } }),
        () => f.source.updateWhere!({ id: at } as never, { name: 'a' }, { name: 'n' }),
        () => f.source.count({ at }),
        () => f.source.count({ name: at }),
        () => f.source.count({ i: at }),
        () => f.source.count({ n: at }),
        () => f.source.count({}, { type: 'comparison', field: 'at', operator: 'in', value: [at] }),
      ]) {
        await expect(Promise.resolve().then<unknown>(run)).rejects.toBeInstanceOf(
          InvalidFieldValueError,
        );
      }
    }
    expect([f.created.length, f.wheres.length]).toEqual([2, 2]);
  });
});

describe('a time Prisma stores', () => {
  const at = (attribute: string): string =>
    `model Row {\n  id Int @id\n  at DateTime? ${attribute}\n}`;
  const DATE_TIME = { at: { typeName: 'DateTime', modelName: 'Row' } };
  /** Whether each way to write `time` into `at` is taken; they all agree. */
  async function taken(
    time: string,
    attribute: string | undefined,
    provider: 'postgresql' | 'mysql',
  ): Promise<boolean> {
    const f = setup(
      ['id'],
      DATE_TIME,
      attribute === undefined ? undefined : at(attribute),
      provider,
    );
    const answers = new Set<boolean>();
    for (const value of [
      new Date(time),
      time,
      { set: time },
      [time],
      { push: [new Date(time)] },
      new Json(time),
    ]) {
      for (const run of [
        () => f.source.create({ at: value }),
        () => f.source.update('1', { at: value }),
      ]) {
        answers.add(
          await run().then(
            () => true,
            (error: unknown) => {
              expect(error).toBeInstanceOf(InvalidFieldValueError);
              return false;
            },
          ),
        );
      }
    }
    expect(answers.size).toBe(1);
    return answers.has(true);
  }

  it.each([
    ['@db.Timestamp(0)', 'postgresql', '23:59:59.499', '23:59:59.500'],
    ['@db.Timestamptz( 1 )', 'postgresql', '23:59:59.949', '23:59:59.950'],
    ['@pg.Timestamp(2)', 'postgresql', '23:59:59.994', '23:59:59.995'],
    ['@db.DateTime(0)', 'mysql', '23:59:59.499', '23:59:59.500'],
    ['@db.DateTime', 'mysql', '23:59:59.499', '23:59:59.500'],
    ['@map("a // @db.Date") @db.Timestamp', 'mysql', '23:59:59.499', '23:59:59.500'],
  ] as const)(
    'refuses one that %s on %s rounds past 9999',
    async (column, provider, last, over) => {
      expect(await taken(`9999-12-31T${last}Z`, column, provider)).toBe(true);
      expect(await taken(`9999-12-31T${over}Z`, column, provider)).toBe(false);
      expect(await taken('2026-12-31T23:59:59.999Z', column, provider)).toBe(true);
    },
  );

  it.each([
    [undefined, 'postgresql'],
    ['', 'postgresql'],
    ['', 'mysql'],
    ['@db.Timestamp', 'postgresql'],
    ['@db.Timestamptz(3)', 'postgresql'],
    ['@db.Date', 'mysql'],
    ['@db.Time', 'postgresql'],
    ['@db.Timetz(3)', 'postgresql'],
    ['@map("@db.Timestamp(0)") // @db.Timestamp(0)', 'postgresql'],
    ['/* @db.Timestamp(0) */ @db.Timestamp(3)', 'postgresql'],
  ] as const)('takes the last time of 9999 for %s on %s', async (column, provider) => {
    expect(await taken('9999-12-31T23:59:59.999Z', column, provider)).toBe(true);
  });

  it.each([
    [undefined, false],
    ['', false],
    ['@db.DateTime(6)', false],
    ['@db.Date', true],
    ['@db.Time(3)', true],
  ] as const)('takes a time before the year 0100 for %s on MySQL: %s', async (column, answer) => {
    expect(await taken('0099-12-31T23:59:59.999Z', column, 'mysql')).toBe(answer);
    expect(await taken('0100-01-01T00:00:00.000Z', column, 'mysql')).toBe(true);
    expect(await taken('0000-01-01T00:00:00.000Z', column, 'postgresql')).toBe(true);
  });

  it.each([
    ['@db.Time(0)', 'postgresql', '23:59:59.499', '23:59:59.500'],
    ['@db.Timetz(2)', 'postgresql', '23:59:59.994', '23:59:59.995'],
    ['@db.Time', 'mysql', '23:59:59.499', '23:59:59.500'],
  ] as const)(
    'refuses a time of day that %s on %s rounds to midnight',
    async (column, provider, last, over) => {
      for (const day of ['0001-01-01', '1970-01-01', '2026-02-03']) {
        expect(await taken(`${day}T${last}Z`, column, provider)).toBe(true);
        expect(await taken(`${day}T${over}Z`, column, provider)).toBe(false);
        expect(await taken(`${day}T00:00:00.000Z`, column, provider)).toBe(true);
      }
    },
  );

  it('sends the checked toJSON() answer for JSON and text fields', async () => {
    const f = setup(['id'], { ...DATE_TIME, js: { typeName: 'Json' }, t: { typeName: 'String' } });
    const value = { toJSON: () => 1 };
    await f.source.create({ js: value, t: value });
    const sent = f.created[0] as { js: unknown; t: unknown };
    expect([serializeValue(sent.js), serializeValue(sent.t)]).toEqual([{ name: 1 }, { name: 1 }]);
  });

  it('takes the column of the declaration, not of a comment, and reads the schema once', async () => {
    let reads = 0;
    const client = {
      row: { fields: DATE_TIME, create: () => Promise.resolve({}) },
      _engineConfig: {
        get inlineSchema() {
          reads += 1;
          return 'model Row {\n  /* before\n  at DateTime @db.Timestamp(0)\n  */\n  at DateTime[] @db.Timestamp(3)\n}';
        },
      },
    };
    const source = createPrismaDataSource(client as never, 'Row', 'postgresql', ['id'], undefined);
    reads = 0;
    for (const at of [Array(100).fill('9999-12-31T23:59:59.999Z'), '2026-01-01T23:59:59.999Z']) {
      await source.create({ at });
    }
    expect(reads).toBe(1);
  });

  it('takes any in a condition', async () => {
    const f = setup(['id'], DATE_TIME, at(''), 'mysql');
    const early = new Date('0099-12-31T00:00:00Z');
    await f.source.count({ at: early });
    expect(f.wheres).toHaveLength(1);
  });
});

describe('the columns of a Prisma projection', () => {
  // Prisma's list of fields describes every name as an own property.
  const fields = new Proxy(
    { id: { typeName: 'Int' }, name: { typeName: 'String' } } as Record<
      string,
      { typeName: string }
    >,
    {
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, writable: true }),
    },
  );

  it('takes only the columns of the model', async () => {
    const { source, wheres } = setup(['id'], fields);
    for (const name of ['owner', '_count', 'toString']) {
      const query = { ...EVERY_ROW, limit: 1, select: ['id', name] };
      await expect(Promise.resolve().then(() => source.findAll(query))).rejects.toBeInstanceOf(
        UnknownPayloadFieldError,
      );
      await expect(Promise.resolve().then(() => source.findPage!(query))).rejects.toBeInstanceOf(
        UnknownPayloadFieldError,
      );
    }
    expect(wheres).toEqual([]);
    await source.findAll({ ...EVERY_ROW, select: ['id', 'name'] });
    expect(wheres).toHaveLength(1);
  });

  it('leaves the names to Prisma when the client describes no columns', async () => {
    const { source, wheres } = setup();
    await source.findAll({ ...EVERY_ROW, select: ['owner'] });
    expect(wheres).toHaveLength(1);
  });
});

describe('a range comparison on Prisma JSON', () => {
  const fields = { js: { typeName: 'Json' }, name: { typeName: 'String' } };
  const count = (field: string | string[], operator: string, value: unknown) => {
    const f = setup(['id'], fields);
    const filter = { type: 'comparison', field, operator, value } as FilterExpression;
    return f.source.count({}, filter).then(() => f.wheres);
  };

  it.each(['gt', 'gte', 'lt', 'lte'])('takes text or a number for %s', async (operator) => {
    for (const value of [null, true, false]) {
      for (const field of ['js', ['js', 'a']]) {
        await expect(count(field, operator, value)).rejects.toBeInstanceOf(InvalidFieldValueError);
      }
      expect(await count('name', operator, value)).toHaveLength(1);
    }
    for (const value of ['a', 1]) expect(await count(['js', 'a'], operator, value)).toHaveLength(1);
  });

  it('keeps null and booleans for equality', async () => {
    for (const value of [null, true]) expect(await count(['js', 'a'], 'eq', value)).toHaveLength(1);
  });

  it('refuses a long decimal on a path', async () => {
    await expect(count(['js', 'a'], 'eq', new Digits('', 5_000))).rejects.toBeInstanceOf(
      InvalidFieldValueError,
    );
  });
});

describe('the key of a Prisma lookup', () => {
  const fields = Object.fromEntries(
    ['String', 'Int', 'BigInt', 'Decimal'].map((type) => [type, { typeName: type }]),
  );
  const large = 2n ** 63n;
  const lookup = (type: string, key: unknown, provider: 'postgresql' | 'mysql') => {
    const findUnique = vi.fn((_args: { where: unknown }) => Promise.resolve(null));
    const row = { fields, findUnique };
    const source = createPrismaDataSource({ row } as never, 'Row', provider, [type], undefined);
    return { findUnique, answer: source.findById(key as string) };
  };

  it.each([
    ['String', 1, 'both'],
    ['String', 'a\0b', 'postgresql'],
    ['Int', 'x', 'both'],
    ['Int', '1', 'both'],
    ['Int', 1e300, 'both'],
    ['Int', -1e300, 'both'],
    ['Int', 1.5, 'both'],
    ['BigInt', 1.5, 'both'],
    ['BigInt', '', 'both'],
    ['BigInt', ' 5', 'both'],
    ['BigInt', '1e1', 'both'],
    ['BigInt', `${large}`, 'both'],
    ['BigInt', `${-large - 1n}`, 'both'],
    ['BigInt', '9'.repeat(5_000), 'both'],
    ['BigInt', 1e300, 'postgresql'],
  ] as const)('%s %s is not sent on %s', async (type, key, on) => {
    for (const provider of ['postgresql', 'mysql'] as const) {
      const { findUnique, answer } = lookup(type, key, provider);
      if (on === 'both' || on === provider) {
        await expect(answer).rejects.toBeInstanceOf(InvalidFieldValueError);
        expect(findUnique).not.toHaveBeenCalled();
      } else {
        expect(await answer).toBeNull();
        expect(findUnique).toHaveBeenCalledWith({ where: { [type]: key } });
      }
    }
  });

  it.each([
    ['String', 'x'],
    ['String', ''],
    ['Int', -(2 ** 31)],
    ['Int', 2 ** 31],
    ['Int', 4_294_967_295],
    ['BigInt', 2 ** 53],
  ])('%s %s is sent as it is', async (type, key) => {
    for (const provider of ['postgresql', 'mysql'] as const) {
      const { findUnique, answer } = lookup(type, key, provider);
      expect(await answer).toBeNull();
      expect(findUnique).toHaveBeenCalledWith({ where: { [type]: key } });
    }
  });

  it.each([
    ['BigInt', '+0005', 'bigint', '5'],
    ['BigInt', `${large - 1n}`, 'bigint', '9223372036854775807'],
    ['BigInt', `${-large}`, 'bigint', '-9223372036854775808'],
    ['Decimal', '1.50', 'object', '1.50'],
    ['Decimal', 0.1, 'object', '0.1'],
  ])('%s %s is sent as a %s of %s', async (type, key, kind, text) => {
    for (const provider of ['postgresql', 'mysql'] as const) {
      const { findUnique, answer } = lookup(type, key, provider);
      expect(await answer).toBeNull();
      const { [type]: sent } = findUnique.mock.calls[0]![0].where as Record<string, unknown>;
      expect([typeof sent, String(sent)]).toEqual([kind, text]);
    }
  });

  it('checks each column of a composite key', async () => {
    const two = setup(['String', 'Int'], fields);
    for (const Int of ['x', null]) {
      await expect(two.source.findById({ String: 'a', Int } as never)).rejects.toBeInstanceOf(
        InvalidFieldValueError,
      );
    }
    expect(two.wheres).toEqual([]);
    await two.source.findById({ String: 'a', Int: 1 });
    expect(two.wheres).toEqual([{ String_Int: { String: 'a', Int: 1 } }]);
  });
});

const DECIMAL_FIELDS = { name: { typeName: 'Decimal' } };

function writeValue(source: ReturnType<typeof setup>['source'], value: unknown) {
  return [
    () => source.create({ name: value }),
    () => source.update('1', { name: value }),
    () => source.updateWhere!('1', { id: '1' }, { name: value }),
  ];
}

function readValue(source: ReturnType<typeof setup>['source'], value: unknown) {
  return [
    () => source.findAll({ ...EVERY_ROW, where: { name: value } }),
    () => source.count({}, filter('eq', value)),
    () => source.count({}, filter('in', [value])),
  ];
}

function serializeValue(value: unknown): unknown {
  const args = serializeJsonQuery({
    modelName: 'Row',
    action: 'create',
    args: { data: { name: value } } as NonNullable<
      Parameters<typeof serializeJsonQuery>[0]['args']
    >,
    runtimeDataModel: { models: {}, enums: {}, types: {} },
    clientMethod: 'row.create',
    clientVersion: '7.10.1',
    errorFormat: 'minimal',
    previewFeatures: [],
  }).query.arguments;
  return args !== undefined && 'data' in args ? args.data : undefined;
}

describe.each(['with fields', 'without fields'] as const)(
  'reading a decimal as Prisma does %s',
  (mode) => {
    const fields = mode === 'with fields' ? DECIMAL_FIELDS : undefined;

    it.each([
      ['missing sign and exponent', {}],
      ['missing sign', { e: 0 }],
      ['missing exponent', { s: 1 }],
      ['text sign', { s: '1', e: 0 }],
      ['text exponent', { s: 1, e: '0' }],
    ] as const)('reads a shape with %s as an ordinary object', async (_label, members) => {
      const f = setup(['id'], fields);
      const toFixed = vi.fn(() => '1');
      const value = Object.assign(new Holder('d', [1]), { ...members, toFixed });
      if (fields === undefined) {
        for (const run of writeValue(f.source, value)) {
          await expect(run()).rejects.toBeInstanceOf(UnknownPayloadFieldError);
        }
        expect(f.created).toEqual([]);
        expect(f.client.row.update).not.toHaveBeenCalled();
      } else {
        for (const run of writeValue(f.source, value)) await run();
        expect((f.created[0] as { name: unknown }).name).toEqual({ ...value });
        expect(f.client.row.update.mock.calls.map(([args]) => args?.data?.name)).toEqual([
          { ...value },
          { ...value },
        ]);
        expect(() => serializeValue(value)).toThrow(
          'We could not serialize [object Function] value',
        );
      }
      for (const run of readValue(f.source, value)) {
        await expect(run()).rejects.toBeInstanceOf(InvalidQueryError);
      }
      expect(f.client.row.findMany).not.toHaveBeenCalled();
      expect(f.client.row.count).not.toHaveBeenCalled();
      expect(toFixed).not.toHaveBeenCalled();
    });

    class InheritedMembers {
      readonly s = 1;
      readonly e = 0;
      get d(): number[] {
        return [1];
      }
      toFixed(): string {
        return '1';
      }
    }

    it.each([
      [
        'own members and NaN sign and exponent',
        Object.assign(new Decimal(), { s: NaN, e: NaN }),
        '1',
      ],
      ['inherited members', new InheritedMembers(), '1'],
      [
        'non-enumerable members',
        Object.defineProperties(new Holder('s', 1), {
          e: { value: 0 },
          d: { value: [1] },
          toFixed: { value: () => '1' },
        }),
        '1',
      ],
      ['a negative decimal', new PrismaDecimal('-1.25'), '-1.25'],
      ['zero', new PrismaDecimal(0), '0'],
      ['decimal exponent form', new PrismaDecimal('1.25e-7'), '0.000000125'],
      ['1,000 whole digits', new PrismaDecimal('1'.repeat(1_000)), '1'.repeat(1_000)],
      ['1,000 fractional digits', new PrismaDecimal('1e-1000'), '0.' + '0'.repeat(999) + '1'],
    ] as const)('reads %s as a decimal', async (_label, value, text) => {
      const f = setup(['id'], fields);
      for (const run of writeValue(f.source, value)) await run();
      for (const run of readValue(f.source, value)) await run();
      expect((f.created[0] as { name: unknown }).name).toBe(value);
      expect(f.client.row.update).toHaveBeenCalledTimes(2);
      for (const [args] of f.client.row.update.mock.calls) expect(args?.data?.name).toBe(value);
      const [where, eq, inside] = f.wheres.slice(-3) as [
        { name: unknown },
        { name: unknown },
        { name: { in: unknown[] } },
      ];
      expect(where.name).toBe(value);
      expect(eq.name).toBe(value);
      expect(inside.name.in[0]).toBe(value);
      expect(serializeValue(value)).toEqual({ name: { $type: 'Decimal', value: text } });
    });

    it('accepts decimal text in a write condition', async () => {
      const f = setup(['id'], fields);
      const value = new PrismaDecimal('-1.25');
      await expect(
        f.source.updateWhere!('1', { name: value as unknown as string }, { name: value }),
      ).rejects.toBeInstanceOf(UnsupportedQueryFeatureError);
      expect(f.client.row.update).not.toHaveBeenCalled();
      await f.source.updateWhere!('1', { name: value.toFixed() }, { name: value });
      expect(f.wheres).toEqual([
        { id: '1', AND: [{ name: valueForm(fields?.name.typeName, value.toFixed()) }] },
      ]);
    });

    it.each([
      new PrismaDecimal('1e1000'),
      new PrismaDecimal('1e-1001'),
      Object.defineProperty(new InheritedMembers(), 'toFixed', { value: () => '1'.repeat(1_001) }),
    ])('refuses a decimal beyond the digit limit', async (value) => {
      const f = setup(['id'], fields);
      for (const run of [...writeValue(f.source, value), ...readValue(f.source, value)]) {
        await expect(run()).rejects.toBeInstanceOf(InvalidFieldValueError);
      }
      expect([f.created, f.wheres]).toEqual([[], []]);
    });

    describe.each(['own', 'non-enumerable', 'inherited'] as const)(
      'a %s reserved argument name',
      (placement) => {
        function withReserved(value: object, marker: boolean): object {
          const target =
            placement === 'inherited' ? (Object.getPrototypeOf(value) as object) : value;
          Object.defineProperty(target, PRISMA_RESERVED_NAME, {
            value: marker,
            enumerable: placement === 'own',
          });
          return value;
        }

        it.each([
          ['decimal', () => new (class extends Decimal {})()],
          ['DbNull mark', () => new (class extends DbNull {})()],
        ] as const)(
          'refuses a %s with the reserved name before the client call',
          async (_label, makeValue) => {
            const WriteError =
              fields === undefined ? UnknownPayloadFieldError : InvalidFieldValueError;
            for (const marker of [true, false]) {
              const f = setup(['id'], fields);
              const value = withReserved(makeValue(), marker);
              for (const run of writeValue(f.source, value)) {
                const error: unknown = await run().catch((error: unknown) => error);
                expect(error).toBeInstanceOf(WriteError);
                expect(httpStatusHintOf(error)?.status).toBe(400);
              }
              for (const run of readValue(f.source, value)) {
                const error: unknown = await run().catch((error: unknown) => error);
                expect(error).toBeInstanceOf(InvalidQueryError);
                expect(httpStatusHintOf(error)?.status).toBe(400);
              }
              const error: unknown = await f.source.updateWhere!(
                '1',
                { name: value as unknown as string },
                { name: new PrismaDecimal(1) },
              ).catch((error: unknown) => error);
              expect(error).toBeInstanceOf(UnsupportedQueryFeatureError);
              expect(httpStatusHintOf(error)?.status).toBe(400);
              expect([f.created, f.wheres]).toEqual([[], []]);
            }
          },
        );

        it('refuses data with a toJSON() and the reserved name before the client call', async () => {
          class Settings {
            toJSON(): string {
              return 'ready';
            }
          }
          const value = withReserved(new (class extends Settings {})(), true);
          const types = fields === undefined ? undefined : { name: { typeName: 'Json' } };
          const WriteError =
            fields === undefined ? UnknownPayloadFieldError : InvalidFieldValueError;
          for (const data of [value, { set: value }, { nested: [value] }]) {
            const f = setup(['id'], types);
            for (const run of writeValue(f.source, data)) {
              await expect(run()).rejects.toBeInstanceOf(WriteError);
            }
            expect([f.created, f.wheres]).toEqual([[], []]);
          }
          if (types === undefined) return;
          const f = setup(['id'], types);
          for (const run of writeValue(f.source, new Settings())) await run();
          expect(serializeValue((f.created[0] as { name: unknown }).name)).toEqual({
            name: 'ready',
          });
        });

        it('sends the text returned by toJSON from a condition with the reserved name', async () => {
          const value = withReserved(
            new (class extends Decimal {
              toJSON(): string {
                return 'ready';
              }
            })(),
            true,
          );
          const f = setup(
            ['id'],
            fields === undefined ? undefined : { name: { typeName: 'String' } },
          );
          for (const run of readValue(f.source, value)) await run();
          expect(f.wheres).toEqual([
            { name: 'ready' },
            { name: 'ready' },
            { name: { in: ['ready'] } },
          ]);
        });
      },
    );
  },
);
