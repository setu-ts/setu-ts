/** The form in which Prisma is sent a value, and the plan cache its client is advised to have. */
import { describe, expect, it } from 'vitest';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import {
  dataForm,
  planCacheWarning,
  staysInPlan,
  valueForm,
} from '../../src/adapters/prisma/prisma-forms.ts';

/** What Prisma reads from a decimal it is given as an object. */
function digits(value: unknown): string {
  expect(value).toMatchObject({ s: expect.any(Number), e: expect.any(Number), d: [0] });
  return (value as { toFixed(): string }).toFixed();
}

describe('the form of a value for Prisma', () => {
  it.each<[unknown, string]>([
    ['1', '1'],
    ['+1.50', '1.50'],
    ['-.5', '-0.5'],
    ['5.', '5'],
    ['007', '7'],
    ['1__0_0', '100'],
    ['1.25e2', '125'],
    ['1.25e1', '12.5'],
    ['125E-4', '0.0125'],
    ['1e40', `1${'0'.repeat(40)}`],
    ['-1e999', '-1.0e999'],
    ['1.5e-500', '1.5e-500'],
    ['.5e900', '0.5e900'],
    [0.1, '0.1'],
    [-3, '-3'],
    [1e-9, '0.000000001'],
    [1e21, `1${'0'.repeat(21)}`],
    [22117157.714285713, '22117157.71428571'],
    [-164487856637471650, '-164487856637471650'],
  ])('writes the decimal %s as %s', (value, text) => {
    const sent = valueForm('Decimal', value);
    expect(digits(sent)).toBe(text);
    expect([String(sent), JSON.stringify(sent)]).toEqual([text, `"${text}"`]);
    expect((sent as { s: number }).s).toBe(text.startsWith('-') ? -1 : 1);
  });

  it.each<[string, string]>([
    ['2024-01-02T03:04:05Z', '2024-01-02T03:04:05.000Z'],
    ['2024-01-02t03:04:05.6z', '2024-01-02T03:04:05.600Z'],
    ['2024-01-02 03:04:05.123999Z', '2024-01-02T03:04:05.123Z'],
    ['2024-01-02T03:04:05+05:30', '2024-01-01T21:34:05.000Z'],
    ['2024-01-02T03:04:05\u221205:30', '2024-01-02T08:34:05.000Z'],
    ['1969-12-31T23:59:59.999999Z', '1969-12-31T23:59:59.999Z'],
    ['2016-12-31T23:59:60Z', '2017-01-01T00:00:00.000Z'],
    ['0000-01-01T00:00:00Z', '0000-01-01T00:00:00.000Z'],
  ])('sends the time %s as a Date', (text, iso) => {
    expect((valueForm('DateTime', text) as Date).toISOString()).toBe(iso);
  });

  it.each<[string, unknown, unknown]>([
    ['BigInt', '+0042', 42n],
    ['BigInt', '-9223372036854775808', -(2n ** 63n)],
    ['Bytes', 'YWI=', new Uint8Array([97, 98])],
    ['Bytes', '', new Uint8Array()],
  ])('sends a %s given as the text %s in its own type', (type, text, value) => {
    expect(valueForm(type, text)).toEqual(value);
  });

  it.each<[unknown, unknown]>([
    ...['', '.', '1.5_', '_1', '1e', 'abc'].map((text): [string, string] => ['Decimal', text]),
    ...[
      '2023-02-29T00:00:00Z',
      '2024-13-01T00:00:00Z',
      '2024-01-01T24:00:00Z',
      '9999-12-31T23:59:59-14:00',
      '9999-12-31T23:59:60Z',
      '0000-01-01T00:00:00+23:59',
      '2024-01-01T01:60:00Z',
      '2024-01-01T01:02:61Z',
      '2024-01-01T01:02:03+24:00',
      '2024-01-01T01:02:03',
      '2024-01-01',
      'now',
    ].map((text): [string, string] => ['DateTime', text]),
    ...['YQ', 'YR==', 'Y Q==', '*'].map((text): [string, string] => ['Bytes', text]),
    ...['', '1.0', ' 1', '9223372036854775808'].map((text): [string, string] => ['BigInt', text]),
    ['String', '1'],
    ['Int', 5],
    ['Decimal', null],
    [undefined, '1'],
  ])('leaves a %s of %s to Prisma', (type, value) => {
    expect(valueForm(type, value)).toBe(value);
  });
});

describe('the form of data for Prisma', () => {
  it('sends NaN and an infinite number for a Decimal as text, which Prisma refuses', () => {
    const numbers = [NaN, Infinity, -Infinity];
    expect(numbers.map((number) => dataForm('Decimal', number))).toEqual(numbers.map(String));
  });

  it('converts a value, a list and an operation', () => {
    expect(digits(dataForm('Decimal', 1))).toBe('1');
    expect(dataForm('BigInt', ['1', 2, null])).toEqual({ set: [1n, 2, null] });
    expect(dataForm('BigInt', { push: ['1'] })).toEqual({ push: [1n] });
    expect(dataForm('BigInt', { increment: '1' })).toEqual({ increment: 1n });
    expect(dataForm('BigInt', { set: null })).toEqual({ set: null });
  });

  it.each([
    ['Bytes', 'AQI=', new Uint8Array([1, 2])],
    ['DateTime', '2024-01-02T03:04:05Z', new Date('2024-01-02T03:04:05Z')],
  ])('leaves a list of %s as it is, and converts one value', (type, text, value) => {
    const list = [text, value];
    expect(dataForm(type, list)).toBe(list);
    for (const operation of [{ set: list }, { push: list }, { push: text }]) {
      expect(dataForm(type, operation)).toEqual(operation);
    }
    expect(dataForm(type, text)).toEqual(value);
    expect(dataForm(type, { set: text })).toEqual({ set: value });
  });

  it('converts the first and the last time of the years 0000 to 9999', () => {
    for (const text of ['0000-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z']) {
      expect(dataForm('DateTime', text)).toEqual(new Date(text));
    }
  });

  it.each(['{"$type":"x","value":"5"}', '{"set":"8","__proto__":"7"}', '{"set":"8","other":1}'])(
    'leaves %s, which has a name that is no operation, to Prisma',
    (json) => {
      const data: unknown = JSON.parse(json);
      for (const type of ['BigInt', 'Decimal', 'Bytes']) expect(dataForm(type, data)).toBe(data);
    },
  );

  it('sends bytes without listing them', () => {
    const bytes = new Proxy(new Uint8Array(2), {
      ownKeys: () => {
        throw new Error('lists every byte');
      },
    });
    expect(dataForm('Bytes', bytes)).toBe(bytes);
  });

  it('leaves null, instances, JSON and an unknown field as they are', () => {
    const date = new Date(0);
    const list = ['1'];
    expect(dataForm('DateTime', date)).toBe(date);
    expect(dataForm('Decimal', null)).toBeNull();
    expect(dataForm('Json', list)).toBe(list);
    expect(dataForm(undefined, list)).toBe(list);
  });
});

it.each<[unknown, unknown, boolean]>([
  ['Float', 2 ** 31, true],
  ['Int', -(2 ** 31) - 1, true],
  ['Float', 2 ** 31 - 1, false],
  ['Int', -(2 ** 31), false],
  ['Float', 0.5, false],
  ['BigInt', 2 ** 40, false],
  ['Decimal', 2 ** 40, false],
  [undefined, 2 ** 40, false],
  ['Float', '4294967296', false],
])('says whether a %s of %s stays in the plan', (type, value, stays) => {
  expect(staysInPlan(type, value)).toBe(stays);
});

describe('the plan cache of a Prisma client', () => {
  const withSize = (size?: unknown) => ({ _engineConfig: { queryPlanCacheMaxSize: size } });

  it.each([
    [undefined, 'without queryPlanCacheMaxSize'],
    ['100', 'without queryPlanCacheMaxSize'],
    [101, 'has queryPlanCacheMaxSize: 101.'],
    [Infinity, 'has queryPlanCacheMaxSize: Infinity.'],
  ])('warns for a size of %s, naming the version that has the option', (size, shown) => {
    const warning = planCacheWarning(withSize(size));
    expect(warning).toContain(shown);
    expect(warning).toContain('100 or less; the option exists from Prisma 7.8.');
  });

  it('says nothing when the settings of the client cannot be read', () => {
    const client = {
      get _engineConfig(): never {
        throw new Error('not here');
      },
    };
    expect(planCacheWarning(client)).toBeUndefined();
  });

  it.each([
    withSize(100),
    withSize(0),
    {},
    null,
    undefined,
    { _engineConfig: 'x' },
    { _engineConfig: null },
  ])('says nothing for %o', (client) => {
    expect(planCacheWarning(client)).toBeUndefined();
  });

  it('is reported once, however often the adapter connects', async () => {
    const warnings: string[] = [];
    const done = () => Promise.resolve();
    const client = { ...withSize(), $connect: done, $disconnect: done, $transaction: done };
    const adapter = new PrismaAdapter({ prismaClient: client, provider: 'postgresql' }, (text) =>
      warnings.push(text),
    );
    await adapter.connect();
    await adapter.connect();
    expect(warnings).toEqual([planCacheWarning(client)]);
  });
});
