/**
 * Coverage for the pure `NormalizedQuery` → native-driver translation.
 *
 * Exercises every member of `NormalizedQuery`, every `FilterComparison`
 * operator, `and`/`or`, an empty `in`, an `in` containing `null`, and the
 * `limit: -1` → no-limit edge, so `mongo-query.ts` clears the 90% bar without a
 * server.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { FilterComparison, FilterExpression, NormalizedQuery } from '@setu-ts/common';
import {
  escapeRegex,
  translateComparison,
  translateCountFilter,
  translateFilter,
  translateQuery,
} from '../../src/adapters/mongo/mongo-query.ts';
import { UnsupportedQueryFeatureError, InvalidQueryError } from '../../src/errors.ts';

function query(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
  return {
    where: partial.where ?? {},
    orderBy: partial.orderBy ?? {},
    limit: partial.limit ?? -1,
    offset: partial.offset ?? 0,
    select: partial.select ?? [],
    ...(partial.filter === undefined ? {} : { filter: partial.filter }),
  };
}

describe('translateQuery — every NormalizedQuery member maps natively', () => {
  it('carries the equality `where` into the match filter', () => {
    const { filter } = translateQuery(query({ where: { name: 'Bolt' } }));
    expect(filter).toEqual({ name: 'Bolt' });
  });

  it('maps orderBy → sort', () => {
    const { options } = translateQuery(query({ orderBy: { name: 'desc' } }));
    expect(options.sort).toEqual({ name: 'desc' });
  });

  it('maps offset → skip and limit → limit', () => {
    const { options } = translateQuery(query({ offset: 2, limit: 5 }));
    expect(options.skip).toBe(2);
    expect(options.limit).toBe(5);
  });

  it('maps limit: -1 to no limit option at all', () => {
    const { options } = translateQuery(query({ limit: -1 }));
    expect(options.limit).toBeUndefined();
  });

  it('maps select → a projection of field → 1', () => {
    const { options } = translateQuery(query({ select: ['name', 'role'] }));
    expect(options.projection).toEqual({ name: 1, role: 1 });
  });

  it('produces no options for a bare query', () => {
    const { options } = translateQuery(query());
    expect(options).toEqual({});
  });

  it('combines every clause into one filter + options', () => {
    const { filter, options } = translateQuery({
      where: { active: true },
      filter: {
        type: 'comparison',
        field: 'score',
        operator: 'gte',
        value: 80,
      },
      orderBy: { score: 'desc' },
      limit: 10,
      offset: 20,
      select: ['score'],
    } as NormalizedQuery);
    expect(filter).toEqual({
      $and: [{ active: true }, { score: { $gte: 80 } }],
    });
    expect(options).toEqual({
      sort: { score: 'desc' },
      skip: 20,
      limit: 10,
      projection: { score: 1 },
    });
  });
});

describe('translateFilter — and/or and nested comparisons', () => {
  it('maps an and to $and', () => {
    const expression: FilterExpression = {
      type: 'and',
      filters: [
        { type: 'comparison', field: 'a', operator: 'eq', value: 1 },
        { type: 'comparison', field: 'b', operator: 'gt', value: 2 },
      ],
    };
    expect(translateFilter(expression)).toEqual({
      $and: [{ a: { $eq: 1 } }, { b: { $gt: 2 } }],
    });
  });

  it('maps an or to $or', () => {
    const expression: FilterExpression = {
      type: 'or',
      filters: [{ type: 'comparison', field: 'a', operator: 'gt', value: 1 }],
    };
    expect(translateFilter(expression)).toEqual({ $or: [{ a: { $gt: 1 } }] });
  });

  it('folds a nested field comparison under its field name', () => {
    const expression: FilterComparison = {
      type: 'comparison',
      field: 'age',
      operator: 'lte',
      value: 30,
    };
    expect(translateFilter(expression)).toEqual({ age: { $lte: 30 } });
  });
});

describe('translateComparison — every operator maps', () => {
  const comparison = (operator: FilterComparison['operator'], value: unknown): FilterComparison =>
    ({
      type: 'comparison',
      field: 'x',
      operator,
      value,
    }) as FilterComparison;

  it('eq maps to $eq so a filter-only equality remains a predicate', () => {
    expect(translateComparison(comparison('eq', 1))).toEqual({ $eq: 1 });
  });

  it('contains → $regex with an escaped value and empty $options', () => {
    expect(translateComparison(comparison('contains', '3.5'))).toEqual({
      $regex: '3\\.5',
      $options: '',
    });
  });

  it('gt/gte/lt/lte map to $gt/$gte/$lt/$lte', () => {
    expect(translateComparison(comparison('gt', 5))).toEqual({ $gt: 5 });
    expect(translateComparison(comparison('gte', 5))).toEqual({ $gte: 5 });
    expect(translateComparison(comparison('lt', 5))).toEqual({ $lt: 5 });
    expect(translateComparison(comparison('lte', 5))).toEqual({ $lte: 5 });
  });

  it('in → $in spreading the value list', () => {
    expect(translateComparison(comparison('in', [1, 2, 3]))).toEqual({ $in: [1, 2, 3] });
  });

  it('an empty in → $in: [] (match nothing)', () => {
    expect(translateComparison(comparison('in', []))).toEqual({ $in: [] });
  });

  it('an in containing null keeps the null', () => {
    expect(translateComparison(comparison('in', [null, 'a']))).toEqual({
      $in: [null, 'a'],
    });
  });
});

describe('translateCountFilter — where + optional filter', () => {
  it('starts from where and merges a filter', () => {
    const doc = translateCountFilter(
      { active: true },
      { type: 'comparison', field: 'age', operator: 'gte', value: 18 },
    );
    expect(doc).toEqual({
      $and: [{ active: true }, { age: { $gte: 18 } }],
    });
  });

  it('keeps where and an equality filter on the same field conjunctive', () => {
    expect(
      translateCountFilter(
        { score: 10 },
        { type: 'comparison', field: 'score', operator: 'gt', value: 5 },
      ),
    ).toEqual({ $and: [{ score: 10 }, { score: { $gt: 5 } }] });
  });

  it('returns just where when no filter is supplied', () => {
    expect(translateCountFilter({ name: 'Bolt' })).toEqual({ name: 'Bolt' });
  });
});

describe('escapeRegex — the metacharacters the driver treats specially', () => {
  it('escapes . * + ? ^ $ { } ( ) | [ ] \\', () => {
    expect(escapeRegex('.*+?^${}()|[]\\')).toBe('\\.\\*\\+\\?\\^\\$\\{\\}\\(\\)\\|\\[\\]\\\\');
  });

  it('leaves a plain value untouched', () => {
    expect(escapeRegex('plainvalue')).toBe('plainvalue');
  });

  it('escapes a literal dot so 3.5 does not match 315', () => {
    const escaped = escapeRegex('3.5');
    expect(new RegExp(escaped).test('315')).toBe(false);
    expect(new RegExp(escaped).test('3.5')).toBe(true);
  });
});

describe('a contains search value the server cannot take as a pattern', () => {
  // The server refuses a `$regex` with an embedded NUL byte, and the SQL
  // adapters answer 400 for the same search, so the refusal is answered by
  // name rather than surfacing as a driver failure.
  it('refuses a NUL character by name, without echoing the value', () => {
    const search = 'needle\0in';
    let caught: unknown;
    try {
      translateFilter({ type: 'comparison', field: 'name', operator: 'contains', value: search });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InvalidQueryError);
    expect((caught as Error).message).not.toContain(search);
  });

  it('the same text under eq is still translated', () => {
    expect(
      translateFilter({ type: 'comparison', field: 'name', operator: 'eq', value: 'needle\0in' }),
    ).toEqual({ name: { $eq: 'needle\0in' } });
  });

  it('text without a NUL still translates to an escaped $regex', () => {
    expect(
      translateFilter({ type: 'comparison', field: 'name', operator: 'contains', value: '3.5' }),
    ).toEqual({ name: { $regex: '3\\.5', $options: '' } });
  });
});

describe('empty filter groups compile to their boolean identity', () => {
  // `FilterExpression.filters` is `readonly FilterExpression[]`, so an empty
  // group is a legal value that `normalizeQuery` forwards unchanged. MongoDB
  // refuses `$and: []`/`$or: []` outright ("must be a non-empty array"), so
  // emitting them verbatim turned a legal query into a driver error — while
  // Memory (`every`/`some`) and Drizzle (tautology/contradiction) both answer
  // with the identity.
  it('an empty `and` matches every document', () => {
    expect(translateFilter({ type: 'and', filters: [] })).toEqual({});
  });

  it('an empty `or` matches no document', () => {
    expect(translateFilter({ type: 'or', filters: [] })).toEqual({ $nor: [{}] });
  });

  it('never emits a `$and`/`$or` key with an empty array', () => {
    for (const type of ['and', 'or'] as const) {
      const emitted = translateFilter({ type, filters: [] });
      expect(emitted.$and).toBeUndefined();
      expect(emitted.$or).toBeUndefined();
    }
  });

  it('an empty group nested inside a populated one is still legal', () => {
    expect(
      translateFilter({
        type: 'and',
        filters: [
          { type: 'comparison', field: 'n', operator: 'eq', value: 1 },
          { type: 'or', filters: [] },
        ],
      }),
    ).toEqual({ $and: [{ n: { $eq: 1 } }, { $nor: [{}] }] });
  });

  it('a populated group is unchanged', () => {
    expect(
      translateFilter({
        type: 'or',
        filters: [{ type: 'comparison', field: 'n', operator: 'eq', value: 1 }],
      }),
    ).toEqual({ $or: [{ n: { $eq: 1 } }] });
  });
});

describe('nested field paths compile to dotted keys', () => {
  it('a two-segment path becomes a dotted key in the match document', () => {
    const expression: FilterExpression = {
      type: 'comparison',
      field: ['address', 'city'],
      operator: 'eq',
      value: 'NYC',
    };
    expect(translateFilter(expression)).toEqual({ 'address.city': { $eq: 'NYC' } });
  });

  it('a three-segment path joins all segments with dots', () => {
    const expression: FilterExpression = {
      type: 'comparison',
      field: ['profile', 'address', 'city'],
      operator: 'eq',
      value: 'Kolkata',
    };
    expect(translateFilter(expression)).toEqual({ 'profile.address.city': { $eq: 'Kolkata' } });
  });

  it('a scalar string field stays unchanged', () => {
    const expression: FilterExpression = {
      type: 'comparison',
      field: 'name',
      operator: 'eq',
      value: 'Bolt',
    };
    expect(translateFilter(expression)).toEqual({ name: { $eq: 'Bolt' } });
  });

  it('refuses an empty path array by name', () => {
    const expression: FilterExpression = {
      type: 'comparison',
      field: [],
      operator: 'eq',
      value: 'x',
    };
    expect(() => translateFilter(expression)).toThrow(UnsupportedQueryFeatureError);
    expect(() => translateFilter(expression)).toThrow('empty path');
  });
});
