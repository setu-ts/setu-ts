/** How a value reaches a MySQL column, rendered by Drizzle itself. */
import { describe, expect, it } from 'vitest';
import * as orm from 'drizzle-orm';
import * as mysql from 'drizzle-orm/mysql-core';
import { text as pgText } from 'drizzle-orm/pg-core';
import { httpStatusHintOf, InvalidFieldValueError } from '@setu-ts/common';
import type { DrizzleOperators } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { mysqlOperators } from '../../src/adapters/drizzle/mysql-values.ts';

const table = mysql.mysqlTable('rows', {
  name: mysql.varchar('name', { length: 40 }),
  kind: mysql.mysqlEnum('kind', ['a', 'b']),
  bytes: mysql.varbinary('bytes', { length: 20 }),
  day: mysql.date('day', { mode: 'string' }),
  count: mysql.int('count'),
  big: mysql.bigint('big', { mode: 'bigint' }),
  amount: mysql.decimal('amount', { precision: 30, scale: 2 }),
  total: mysql.decimal('total', { precision: 30, scale: 2, mode: 'number' }),
  ratio: mysql.double('ratio'),
  active: mysql.boolean('active'),
  made: mysql.year('made'),
  body: mysql.json('body'),
  price: mysql.customType<{ data: { cents: number }; driverData: number }>({
    dataType: () => 'varchar(20)',
    toDriver: (value) => value.cents,
  })('price'),
  serial: mysql.serial('serial'),
  unsigned: mysql.bigint('unsigned', { mode: 'bigint', unsigned: true }),
  inverted: mysql.customType<{ data: boolean }>({
    dataType: () => 'tinyint',
    toDriver: (value) => (value ? '0' : '1'),
  })('inverted'),
  blank: mysql.customType<{ data: string }>({
    dataType: () => 'int',
    toDriver: (value) => (value === '' ? null : value),
  })('blank'),
  lowered: mysql.customType<{ data: string }>({
    dataType: () => 'varchar(20)',
    toDriver: (value) => orm.sql`lower(${value})`,
  })('lowered'),
});

const operators = mysqlOperators(orm as unknown as DrizzleOperators, 'Row');
const params = (condition: unknown): unknown[] =>
  new mysql.MySqlDialect().sqlToQuery(condition as orm.SQL).params;
const rendered = (condition: unknown): string =>
  new mysql.MySqlDialect().sqlToQuery(condition as orm.SQL).sql;

class Decimal {
  constructor(readonly digits: string) {}
  toString(): string {
    return this.digits;
  }
}

/** Column, value, and the parameter MySQL receives. */
const SENT: readonly (readonly [keyof typeof table.$inferSelect, unknown, unknown])[] = [
  ['name', 0, '0'],
  ['name', 42, '42'],
  ['name', 42n, '42'],
  ['name', true, '1'],
  ['name', false, '0'],
  ['name', '42', '42'],
  ['kind', 1, '1'],
  ['bytes', 0, '0'],
  ['day', 20270101, '20270101'],
  ['price', { cents: 5 }, '5'],
  ['count', 42, 42],
  ['count', '42', '42'],
  ['count', ' -42 ', ' -42 '],
  ['count', false, false],
  ['big', '9007199254740993', '9007199254740993'],
  ['amount', '.5', '.5'],
  ['active', true, true],
  ['total', 1.5, '1.5'],
  ['total', true, 1],
  ['total', false, 0],
  ['made', 2027, 2027],
  ['body', 5, '5'],
];

const REFUSED: readonly (readonly [keyof typeof table.$inferSelect, unknown])[] = [
  ...(['count', 'big', 'amount', 'ratio', 'active', 'made'] as const).flatMap((name) =>
    ['abc', '1abc', '', '0x1F', 'NaN', '\u00a042', '42\u3000', '\ufeff42'].map(
      (value) => [name, value] as const,
    ),
  ),
  ...['1.5', '42.0', '4.2e1', '.5'].map((value) => ['big', value] as const),
  ['made', '2024.4'],
  ['count', new Date(0)],
  ['count', new Decimal('abc')],
];

describe('values compared with a MySQL column', () => {
  it.each(SENT)('compares %s with %s as %s', (name, value, sent) => {
    for (const operator of ['eq', 'gt', 'gte', 'lt', 'lte'] as const) {
      expect(params(operators[operator]!(table[name], value))).toEqual([sent]);
    }
  });

  it.each(REFUSED)('refuses %s = %s with a 400 that repeats nothing', (name, value) => {
    for (const compare of [
      () => operators.eq(table[name], value),
      () => operators.gt!(table[name], value),
      () => operators.gte!(table[name], value),
      () => operators.lt!(table[name], value),
      () => operators.lte!(table[name], value),
      () => operators.inArray!(table[name], [value]),
    ]) {
      expect(compare).toThrow(InvalidFieldValueError);
    }
    const error = new InvalidFieldValueError('Row');
    expect(httpStatusHintOf(error)?.status).toBe(400);
  });

  const cast = (scale: number): string => `cast(? as decimal(65,${scale}))`;
  it.each([
    ['count', [1, 2n, true], '?, ?, ?', [1, 2n, true]],
    ['count', ['1', ' -2 ', '+3', '1'], '?, ?, ?', [1, -2, 3]],
    ['count', ['1', 2, 2.5, false], '?, ?, ?', [1, 2, 0]],
    ['big', ['1', 9007199254740993n], '?, ?', [1, 9007199254740993n]],
    ['big', [0.5, '9'], '?', ['9']],
    [
      'big',
      ['18446744073709551615', '18446744073709551616', 1],
      '?, ?',
      [18446744073709551615n, 1],
    ],
    [
      'big',
      ['-9223372036854775808', '-9223372036854775809', 1e21, 1],
      '?, ?',
      [-9223372036854775808n, 1],
    ],
    ['made', ['2024', 2025], '?, ?', ['2024', '2025']],
    ['made', [24, 99, 2024], '?, ?, ?', ['24', '99', '2024']],
    ['made', [0, false, '0', ' 24 ', 23.5, 2156, -0.1], '?, ?, ?, ?', ['0000', '0', ' 24 ', '24']],
    ['amount', [1, 2n], '?, ?', [1, 2n]],
    ['amount', ['1.50', '2'], `${cast(1)}, ${cast(0)}`, ['1.5', '2']],
    ['amount', ['1.5', '01.50', '15e-1'], '?', ['1.5']],
    [
      'amount',
      ['-.005', '1.2e3', '0e9', '-0'],
      `${cast(3)}, ${cast(0)}, ${cast(0)}`,
      ['-0.005', '1200', '0'],
    ],
    [
      'amount',
      ['1', '2', '1e65', '1e-31', '1e999999999999', `${'9'.repeat(66)}`],
      `${cast(0)}, ${cast(0)}`,
      ['1', '2'],
    ],
    [
      'amount',
      ['1e64', `0.${'0'.repeat(29)}1`],
      `${cast(0)}, ${cast(30)}`,
      [`1${'0'.repeat(64)}`, `0.${'0'.repeat(29)}1`],
    ],
    [
      'amount',
      ['9'.repeat(65), `${'9'.repeat(36)}.${'9'.repeat(30)}`, '1'],
      `${cast(0)}, ${cast(0)}`,
      ['9'.repeat(65), '1'],
    ],
    ['total', [1.5, true], `${cast(1)}, ${cast(0)}`, ['1.5', '1']],
    ['ratio', ['1.5', 2], '?, ?', ['1.5', 2]],
    ['name', ['a', 2, true], '?, ?, ?', ['a', '2', '1']],
    ['day', [20270101, 20270102], '?, ?', ['20270101', '20270102']],
    ['active', [true, false], '?, ?', [true, false]],
  ] as const)('sends a list for %s in one exact form: %s', (name, values, list, sent) => {
    const condition = operators.inArray!(table[name], values);
    expect(rendered(condition)).toBe(`\`rows\`.\`${name}\` in (${list})`);
    expect(params(condition)).toEqual(sent);
  });

  it('matches nothing when the column can hold no value of the list', () => {
    expect(rendered(operators.inArray!(table.count, [0.5, '1e-3'].slice(0, 1)))).toBe('false');
    expect(rendered(operators.inArray!(table.amount, ['1e99']))).toBe('false');
  });

  it('compares an expression in a list on its own', () => {
    const condition = operators.inArray!(table.amount, ['1', '2', orm.sql`3`]);
    expect(rendered(condition)).toBe(
      `(\`rows\`.\`amount\` in (${cast(0)}, ${cast(0)}) or \`rows\`.\`amount\` = 3)`,
    );
    const { sql: _tag, ...withoutTag } = orm;
    expect(_tag).toBeDefined();
    const plain = mysqlOperators(withoutTag as never, 'Row');
    expect(rendered(plain.inArray!(table.amount, ['1.0', '2']))).toBe('`rows`.`amount` in (?, ?)');
  });

  it('refuses a number that is not finite on a number column', () => {
    for (const value of [Number.NaN, Infinity, -Infinity]) {
      for (const name of ['count', 'big', 'ratio', 'amount', 'made'] as const) {
        expect(() => operators.eq(table[name], value)).toThrow(InvalidFieldValueError);
        expect(() => operators.inArray!(table[name], [1, value])).toThrow(InvalidFieldValueError);
      }
    }
  });

  it('keeps what a custom encoder returns', () => {
    expect(params(operators.eq(table.inverted, true))).toEqual(['0']);
    expect(params(operators.eq(table.inverted, false))).toEqual(['1']);
    expect(params(operators.eq(table.blank, ''))).toEqual([null]);
    expect(rendered(operators.inArray!(table.amount, []))).toBe('false');
  });

  it('leaves expressions, objects a decimal prints, and other columns alone', () => {
    const digits = new Decimal('1.5');
    expect(params(operators.eq(table.amount, digits))).toEqual([digits]);
    expect(rendered(operators.eq(table.name, orm.sql`upper('a')`))).toBe(
      "`rows`.`name` = upper('a')",
    );
    expect(rendered(operators.eq(table.lowered, 'A'))).toBe('`rows`.`lowered` = lower(?)');
    expect(params(operators.gt!(orm.sql`UNIX_TIMESTAMP(${table.day})`, 5))).toEqual([5]);
    const seen: unknown[] = [];
    const plain = { eq: (_column: unknown, value: unknown) => seen.push(value) };
    const wrapped = mysqlOperators(plain as unknown as DrizzleOperators, 'Row');
    wrapped.eq(pgText('name'), 0);
    wrapped.eq({ name: 'fake' }, 0);
    wrapped.eq(table.name, null);
    wrapped.eq(table.name, 7);
    expect(seen).toEqual([0, 0, null, '7']);
    expect(wrapped).not.toHaveProperty('gt');
    expect(wrapped).not.toHaveProperty('inArray');
  });
});
