/** The shared read check on its own: what passes, what is copied, what is refused. */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import type { EntityKey, FilterExpression, IDataSource, NormalizedQuery } from '@setu-ts/common';
import { InvalidQueryError } from '../../src/errors.ts';
import {
  checkedSource,
  checkEntityKey,
  checkExpandedPathLists,
  checkFilter,
  checkKeyValue,
  checkLimit,
  checkOrderBy,
  checkValueCount,
  checkSelect,
  checkWhere,
} from '../../src/query/query-input.ts';
import {
  normalizeCountOptions,
  normalizePageQuery,
  normalizeQuery,
} from '../../src/query/query-builder.ts';
import {
  ACCEPTED_VALUES,
  group,
  nested,
  REFUSED_FILTERS,
  REFUSED_KEYS,
  REFUSED_LIMITS,
  REFUSED_QUERIES,
  REFUSED_SELECTS,
  REFUSED_SORTS,
  REFUSED_WHERE,
} from '../fixtures/query-input-cases.ts';

/** The error `run` throws, or `undefined`. */
function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('query input', () => {
  it.each([
    [['address', undefined], 'undefined'],
    [['address', null], 'null'],
    [['$a', 'b'], 'a string'],
    [[], 'a list'],
    [5, 'a number'],
  ])('names the kind of the filter field entry at fault in %j', (field, kind) => {
    const refusal = thrown(() =>
      checkFilter({ type: 'comparison', field, operator: 'eq', value: 1 }),
    );
    expect(refusal).toBeInstanceOf(InvalidQueryError);
    expect((refusal as Error).message).toMatch(new RegExp(`; received ${kind}\\.$`));
  });

  it('refuses a filter node whose prototype cannot be read with its own error', () => {
    const node = new Proxy(
      { type: 'other' },
      {
        getPrototypeOf: () => {
          throw new Error('unreadable');
        },
      },
    );
    expect(thrown(() => checkFilter(node))).toBeInstanceOf(InvalidQueryError);
  });

  it('reads the path of a refused filter field once', () => {
    let reads = 0;
    const field = ['address'];
    Object.defineProperty(field, 1, {
      enumerable: true,
      get: () => {
        reads += 1;
        return 5;
      },
    });
    const filter = { type: 'comparison', field, operator: 'eq', value: 1 };
    expect(thrown(() => checkFilter(filter))).toBeInstanceOf(InvalidQueryError);
    expect(reads).toBe(1);
  });

  it.each(ACCEPTED_VALUES)('accepts %s as a value, unchanged', (_label, value) => {
    expect(checkWhere({ name: value }).name).toBe(value);
    for (const operator of ['eq', 'gt', 'gte', 'lt', 'lte']) {
      const node = { type: 'comparison', field: 'name', operator, value };
      expect(checkFilter(node)).toEqual(node);
    }
    const list = { type: 'comparison', field: ['doc', '$ref'], operator: 'in', value: [value] };
    expect(checkFilter(list)).toEqual(list);
    expect(checkEntityKey({ id: value } as EntityKey)).toEqual({ id: value });
  });

  it.each(REFUSED_WHERE)('refuses where: %s', (_label, where) => {
    expect(thrown(() => checkWhere(where))).toBeInstanceOf(InvalidQueryError);
  });

  it.each(REFUSED_FILTERS)('refuses filter: %s', (_label, filter) => {
    expect(thrown(() => checkFilter(filter))).toBeInstanceOf(InvalidQueryError);
  });

  it.each(REFUSED_SORTS)('refuses orderBy: %s', (_label, orderBy) => {
    expect(thrown(() => checkOrderBy(orderBy))).toBeInstanceOf(InvalidQueryError);
  });

  it.each(REFUSED_SELECTS)('refuses select: %s', (_label, select) => {
    expect(thrown(() => checkSelect(select))).toBeInstanceOf(InvalidQueryError);
  });

  it.each(REFUSED_KEYS)('refuses a key with %s', (_label, id) => {
    expect(thrown(() => checkEntityKey(id as EntityKey))).toBeInstanceOf(InvalidQueryError);
  });

  it('takes -1 and whole limits, and 0 only for a list', () => {
    for (const limit of REFUSED_LIMITS) {
      expect(thrown(() => checkLimit(limit, 0))).toBeInstanceOf(InvalidQueryError);
      expect(thrown(() => checkLimit(limit, 1))).toBeInstanceOf(InvalidQueryError);
    }
    expect([-1, 0, 1, 500].map((limit) => checkLimit(limit, 0))).toEqual([-1, 0, 1, 500]);
    expect([-1, 1, 500].map((limit) => checkLimit(limit, 1))).toEqual([-1, 1, 500]);
    expect(thrown(() => checkLimit(0, 1))).toBeInstanceOf(InvalidQueryError);
  });

  it('keeps groups, empty ones included, down to 50 levels', () => {
    const filter = { type: 'or', filters: [{ type: 'and', filters: [] }, nested(49)] };
    expect(checkFilter(filter)).toEqual(filter);
    expect(checkFilter(nested(50))).toEqual(nested(50));
  });

  it('keeps 1,000 fields in an equality map, a sort and a projection', () => {
    const names = Array.from({ length: 1_000 }, (_, index) => `f${index}`);
    const where = Object.fromEntries(names.map((name) => [name, 1]));
    const orderBy = Object.fromEntries(names.map((name) => [name, 'asc']));
    expect(checkWhere(where)).toEqual(where);
    expect(checkOrderBy(orderBy)).toEqual(orderBy);
    expect(checkSelect(names)).toEqual(names);
  });

  it('keeps paths of 10,000 names below their fields', () => {
    const paths = (...counts: number[]) => ({
      type: 'or',
      filters: counts.map((count) => ({
        type: 'comparison',
        field: ['doc', ...Array(count).fill('a')],
        operator: 'eq',
        value: 1,
      })),
    });
    for (const kept of [paths(10_000), paths(4_000, 6_000)])
      expect(checkFilter(kept)).toEqual(kept);
  });

  it('keeps 1,000 expressions below the outermost one', () => {
    expect(checkFilter(group(1_000))).toEqual(group(1_000));
    const groups = { type: 'and', filters: [group(998), group(0)] };
    expect(checkFilter(groups)).toEqual(groups);
  });

  it('counts each value of a list on a path as an expression of its own', () => {
    const list = (field: string | string[], length: number): FilterExpression => ({
      type: 'comparison',
      field,
      operator: 'in',
      value: Array(length).fill('a'),
    });
    const path = ['doc', 'a'];
    for (const kept of [list(path, 1_000), list('id', 5_000), list(['id'], 5_000)]) {
      expect(thrown(() => checkExpandedPathLists(kept))).toBeUndefined();
    }
    const two: FilterExpression = { type: 'or', filters: [list(path, 499), list(path, 499)] };
    expect(thrown(() => checkExpandedPathLists(two))).toBeUndefined();
    for (const refused of [
      list(path, 1_001),
      { type: 'or', filters: [list(path, 500), list(path, 499)] } as FilterExpression,
    ]) {
      expect(thrown(() => checkExpandedPathLists(refused))).toBeInstanceOf(InvalidQueryError);
    }
  });

  it('leaves a scalar key and a missing member for the adapter', () => {
    expect(checkEntityKey('a')).toBe('a');
    expect(checkEntityKey(7)).toBe(7);
    expect(checkEntityKey({ id: undefined } as unknown as EntityKey)).toEqual({ id: undefined });
    const instance = new (class Key {
      id = 'a';
    })() as unknown as EntityKey;
    expect(checkEntityKey(instance)).toBe(instance);
    expect(thrown(() => checkKeyValue({ a: 1 }))).toBeInstanceOf(InvalidQueryError);
  });

  it('refuses a promise or a Map as the whole key', () => {
    for (const id of [Promise.resolve('a'), new Map([['id', 'a']])])
      expect(thrown(() => checkEntityKey(id as unknown as EntityKey))).toBeInstanceOf(
        InvalidQueryError,
      );
  });

  it('counts the values of a condition against what PostgreSQL takes at once', () => {
    const list = (length: number): FilterExpression => ({
      type: 'or',
      filters: [
        { type: 'comparison', field: 'id', operator: 'in', value: Array(length).fill('a') },
        { type: 'comparison', field: 'name', operator: 'eq', value: 'a' },
      ],
    });
    expect(thrown(() => checkValueCount({ name: 'a' }, undefined))).toBeUndefined();
    expect(thrown(() => checkValueCount({ name: 'a' }, list(64_998)))).toBeUndefined();
    expect(thrown(() => checkValueCount({ name: 'a' }, list(64_999)))).toBeInstanceOf(
      InvalidQueryError,
    );
  });

  it('counts a path inside a document as one more value', () => {
    const at = (field: string | readonly string[], length: number): FilterExpression => ({
      type: 'comparison',
      field,
      operator: 'in',
      value: Array(length).fill('a'),
    });
    expect(thrown(() => checkValueCount({}, at(['doc', 'a'], 64_999)))).toBeUndefined();
    expect(thrown(() => checkValueCount({}, at(['doc', 'a'], 65_000)))).toBeInstanceOf(
      InvalidQueryError,
    );
    expect(thrown(() => checkValueCount({}, at(['id'], 65_000)))).toBeUndefined();
  });

  it('reads each value once, so a value that changes cannot pass the check', () => {
    let reads = 0;
    const where = {
      get name(): unknown {
        reads += 1;
        return reads === 1 ? 'a' : { a: 1 };
      },
    };
    expect(checkWhere(where)).toEqual({ name: 'a' });
    expect(reads).toBe(1);

    let filterReads = 0;
    const filter = {
      type: 'comparison',
      field: 'name',
      operator: 'eq',
      get value(): unknown {
        filterReads += 1;
        return filterReads === 1 ? 'a' : { a: 1 };
      },
    };
    expect(checkFilter(filter)).toMatchObject({ value: 'a' });
    expect(filterReads).toBe(1);
  });

  it('reads the filter of a query once', async () => {
    let calls = 0;
    const findAll = (): Promise<never[]> => {
      calls += 1;
      return Promise.resolve([]);
    };
    const source = checkedSource({
      findAll,
      count: () => Promise.resolve(0),
      create: findAll,
      update: findAll,
    } as unknown as IDataSource);
    let reads = 0;
    const query = {
      where: {},
      orderBy: {},
      limit: 1,
      offset: 0,
      select: [],
      get filter(): unknown {
        reads += 1;
        return reads === 1 ? { type: 'comparison', field: 'n', operator: 'near', value: 1 } : null;
      },
    };
    await expect(source.findAll(query as never)).rejects.toThrow(InvalidQueryError);
    expect([reads, calls]).toEqual([1, 0]);
  });

  it.each(['findAll', 'findPage'] as const)(
    '%s reads the options a query inherits',
    async (method) => {
      const seen: unknown[] = [];
      const read = (query: unknown) => {
        seen.push(query);
        return Promise.resolve([]);
      };
      const source = checkedSource({
        findAll: read,
        count: read,
        findPage: read,
        create: read,
        update: read,
      } as unknown as IDataSource);
      const options = {
        where: { a: 1 },
        filter: { type: 'comparison', field: 'a', operator: 'eq', value: 1 },
        orderBy: { a: 'asc' },
        limit: 2,
        offset: 3,
        cursor: 'next',
        select: ['a'],
      };
      await source[method]!(Object.create(options) as NormalizedQuery);
      expect(seen).toEqual([options]);
    },
  );

  it('counts the members it copies', () => {
    /** A list whose length says one member and whose iterator gives 11,000. */
    const uneven = (member: unknown): unknown[] =>
      Object.assign([member], {
        *[Symbol.iterator]() {
          for (let index = 0; index < 11_000; index += 1) yield member;
        },
      });
    const comparison = { type: 'comparison', field: 'n', operator: 'eq', value: 1 };
    for (const filter of [
      { type: 'and', filters: uneven(comparison) },
      { ...comparison, field: uneven('n') },
    ]) {
      expect(() => checkFilter(filter)).toThrow(InvalidQueryError);
    }
  });

  it('returns copies that later changes to the options do not reach', () => {
    const where: Record<string, unknown> = { name: 'a' };
    const members = ['a'];
    const orderBy: Record<string, 'asc' | 'desc'> = { name: 'asc' };
    const select = ['name'];
    const query = normalizeQuery({
      where,
      filter: { type: 'comparison', field: 'name', operator: 'in', value: members },
      orderBy,
      select,
    });
    where.name = { a: 1 };
    members.push('b');
    orderBy.name = 'desc';
    select.push('id');
    expect(query).toEqual({
      where: { name: 'a' },
      filter: { type: 'comparison', field: 'name', operator: 'in', value: ['a'] },
      orderBy: { name: 'asc' },
      limit: -1,
      offset: 0,
      select: ['name'],
    });
  });

  it.each(REFUSED_QUERIES)('the normalizers refuse %s', (_label, part) => {
    const options = part as Partial<NormalizedQuery>;
    expect(thrown(() => normalizeQuery(options))).toBeInstanceOf(InvalidQueryError);
    expect(thrown(() => normalizePageQuery(options))).toBeInstanceOf(InvalidQueryError);
    if ('where' in options || 'filter' in options) {
      expect(thrown(() => normalizeCountOptions(options))).toBeInstanceOf(InvalidQueryError);
    }
  });

  it('answers 400 with a fixed detail, and names no field or value', () => {
    const error = thrown(() => checkWhere({ secretField: { secretValue: 1 } }));
    expect(httpStatusHintOf(error)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The query options are not valid.',
    });
    expect((error as Error).name).toBe('InvalidQueryError');
    expect((error as Error).message).toContain("'where'");
    expect((error as Error).message).not.toContain('secret');
  });
});

describe('an object whose prototype was replaced', () => {
  const crafted = (prototype: object): object =>
    Object.assign(Object.create(prototype) as object, { not: '', $ne: '' });
  class Money {
    constructor(readonly amount: number) {}
  }
  it.each([
    ['a literal', { x: 1 }],
    ['a literal with a constructor text', { constructor: 'Date' }],
    ['a literal of a literal', Object.create({ x: 1 }) as object],
  ])('is refused when the prototype is %s', (_label, prototype) => {
    const value = crafted(prototype);
    const node = { type: 'comparison', field: 'name', operator: 'eq', value };
    expect(thrown(() => checkWhere({ name: value }))).toBeInstanceOf(InvalidQueryError);
    expect(thrown(() => checkFilter(node))).toBeInstanceOf(InvalidQueryError);
    expect(thrown(() => checkEntityKey({ id: value } as unknown as EntityKey))).toBeInstanceOf(
      InvalidQueryError,
    );
  });

  it('leaves an instance of a class, and of a subclass, alone', () => {
    // The shape decimal.js-light and big.js build: methods on a literal prototype.
    const decimal = Object.assign(Object.create({ toFixed: () => '1.5' }) as object, {
      constructor: Money,
      s: 1,
      e: 0,
      d: [1],
    });
    for (const value of [decimal, new Money(1), new (class extends Money {})(2), new Date(0)])
      expect(checkWhere({ name: value }).name).toBe(value);
  });
});
