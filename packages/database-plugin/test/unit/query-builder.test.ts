/**
 * Unit tests for the query builder module.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  applyOrderBy,
  applyPagination,
  matchesFilter,
  matchesWhere,
  normalizeCountOptions,
  normalizeQuery,
  projectFields,
} from '../../src/query/query-builder.ts';

describe('normalizeQuery', () => {
  it('returns defaults when no options provided', () => {
    const query = normalizeQuery();
    expect(query.where).toEqual({});
    expect(query.orderBy).toEqual({});
    expect(query.limit).toBe(-1);
    expect(query.offset).toBe(0);
    expect(query.select).toEqual([]);
  });

  it('preserves all options when provided', () => {
    const query = normalizeQuery({
      where: { active: true },
      orderBy: { name: 'asc' },
      limit: 10,
      offset: 20,
      select: ['id', 'name'],
    });
    expect(query.where).toEqual({ active: true });
    expect(query.orderBy).toEqual({ name: 'asc' });
    expect(query.limit).toBe(10);
    expect(query.offset).toBe(20);
    expect(query.select).toEqual(['id', 'name']);
  });

  it('preserves a portable filter expression', () => {
    const filter = {
      type: 'comparison' as const,
      field: 'name',
      operator: 'contains' as const,
      value: 'lic',
    };

    expect(normalizeQuery({ filter }).filter).toEqual(filter);
  });

  it('fills missing options with defaults', () => {
    const query = normalizeQuery({ where: { id: '1' } });
    expect(query.where).toEqual({ id: '1' });
    expect(query.orderBy).toEqual({});
    expect(query.limit).toBe(-1);
    expect(query.offset).toBe(0);
    expect(query.select).toEqual([]);
  });
});

describe('normalizeCountOptions', () => {
  it('returns empty conditions when no options', () => {
    expect(normalizeCountOptions()).toEqual({ where: {} });
  });

  it('returns where clause when provided', () => {
    expect(normalizeCountOptions({ where: { active: true } })).toEqual({
      where: { active: true },
    });
  });

  it('returns the filter when provided', () => {
    const filter = { type: 'comparison', field: 'active', operator: 'eq', value: true } as const;
    expect(normalizeCountOptions({ filter })).toEqual({ where: {}, filter });
  });
});

describe('matchesWhere', () => {
  it('returns true when all conditions match', () => {
    const entity = { id: '1', name: 'Alice', active: true };
    expect(matchesWhere(entity, { id: '1', active: true })).toBe(true);
  });

  it('returns true when where is empty', () => {
    const entity = { id: '1', name: 'Alice' };
    expect(matchesWhere(entity, {})).toBe(true);
  });

  it('returns false when one condition does not match', () => {
    const entity = { id: '1', name: 'Alice' };
    expect(matchesWhere(entity, { name: 'Bob' })).toBe(false);
  });

  it('returns false when entity lacks a filtered field', () => {
    const entity = { id: '1' };
    expect(matchesWhere(entity, { name: 'Alice' })).toBe(false);
  });
});

describe('matchesFilter', () => {
  const entity = { id: '1', name: 'Alice', score: 10, active: true };

  it('evaluates every comparison operator', () => {
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'name', operator: 'eq', value: 'Alice' }),
    ).toBe(true);
    expect(
      matchesFilter(entity, {
        type: 'comparison',
        field: 'name',
        operator: 'contains',
        value: 'lic',
      }),
    ).toBe(true);
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'score', operator: 'gt', value: 9 }),
    ).toBe(true);
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'score', operator: 'gte', value: 10 }),
    ).toBe(true);
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'score', operator: 'lt', value: 11 }),
    ).toBe(true);
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'score', operator: 'lte', value: 10 }),
    ).toBe(true);
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'id', operator: 'in', value: ['0', '1'] }),
    ).toBe(true);
  });

  it.each([
    ['a date at the same instant', new Date(5), [new Date(4), new Date(5)], true],
    ['a date at another instant', new Date(6), [new Date(5)], false],
    ['a number against a date', 5, [new Date(5)], false],
    ['a date against a number', new Date(5), [5], false],
    ['an invalid date', new Date(Number.NaN), [new Date(Number.NaN)], false],
    ['NaN', Number.NaN, [Number.NaN], false],
    ['text against a number', '1', [1], false],
    ['negative zero', -0, [0], true],
    ['null', null, [1, null], true],
  ])('decides membership for %s', (_name, actual, value, expected) => {
    expect(
      matchesFilter({ f: actual }, { type: 'comparison', field: 'f', operator: 'in', value }),
    ).toBe(expected);
  });

  it('reads a membership list once for all rows', () => {
    let reads = 0;
    const value = new Proxy([1, 2, 3], {
      get(list, key) {
        if (key === '0') reads += 1;
        return Reflect.get(list, key) as unknown;
      },
    });
    const filter = { type: 'comparison', field: 'f', operator: 'in', value } as const;
    expect(matchesFilter({ f: 3 }, filter)).toBe(true);
    const first = reads;
    expect(matchesFilter({ f: 4 }, filter)).toBe(false);
    expect(first).toBeGreaterThan(0);
    expect(reads).toBe(first);
  });

  it('returns false for incompatible values and an empty membership list', () => {
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'name', operator: 'gt', value: 1 }),
    ).toBe(false);
    expect(
      matchesFilter(entity, { type: 'comparison', field: 'id', operator: 'in', value: [] }),
    ).toBe(false);
    expect(
      matchesFilter(
        { ...entity, deletedAt: null },
        { type: 'comparison', field: 'deletedAt', operator: 'in', value: [null] },
      ),
    ).toBe(true);
  });

  it('composes nested AND and OR expressions', () => {
    expect(
      matchesFilter(entity, {
        type: 'and',
        filters: [
          { type: 'comparison', field: 'active', operator: 'eq', value: true },
          {
            type: 'or',
            filters: [
              { type: 'comparison', field: 'score', operator: 'lt', value: 5 },
              { type: 'comparison', field: 'name', operator: 'contains', value: 'lic' },
            ],
          },
        ],
      }),
    ).toBe(true);
  });

  it('uses identity values for empty composition groups', () => {
    expect(matchesFilter(entity, { type: 'and', filters: [] })).toBe(true);
    expect(matchesFilter(entity, { type: 'or', filters: [] })).toBe(false);
  });

  it('resolves a two-segment path and matches a nested value', () => {
    const addressEntity = {
      id: 'e1',
      name: 'Alice',
      profile: { address: { city: 'NYC' } },
    };
    expect(
      matchesFilter(addressEntity, {
        type: 'comparison',
        field: ['profile', 'address', 'city'],
        operator: 'eq',
        value: 'NYC',
      }),
    ).toBe(true);
    expect(
      matchesFilter(addressEntity, {
        type: 'comparison',
        field: ['profile', 'address', 'city'],
        operator: 'eq',
        value: 'London',
      }),
    ).toBe(false);
  });

  it('returns false for a missing intermediate path segment rather than throwing', () => {
    const sparseEntity = { id: 'e1', profile: null };
    expect(
      matchesFilter(sparseEntity, {
        type: 'comparison',
        field: ['profile', 'address', 'city'],
        operator: 'eq',
        value: 'NYC',
      }),
    ).toBe(false);
  });

  it('orders two Date values via comparableGreaterThan', () => {
    const earlier = new Date('2024-01-01');
    const later = new Date('2024-06-01');
    const dateEntity = { id: 'e1', createdAt: later };
    expect(
      matchesFilter(dateEntity, {
        type: 'comparison',
        field: 'createdAt',
        operator: 'gt',
        value: earlier,
      }),
    ).toBe(true);
    expect(
      matchesFilter(dateEntity, {
        type: 'comparison',
        field: 'createdAt',
        operator: 'lt',
        value: later,
      }),
    ).toBe(false);
  });
});

describe('applyOrderBy', () => {
  it('returns same array when orderBy is empty', () => {
    const items = [{ id: '2' }, { id: '1' }];
    const result = applyOrderBy(items, {});
    expect(result).toEqual(items);
  });

  it('sorts ascending by field', () => {
    const items = [{ name: 'Charlie' }, { name: 'Alice' }, { name: 'Bob' }];
    const result = applyOrderBy(items, { name: 'asc' });
    expect(result[0].name).toBe('Alice');
    expect(result[1].name).toBe('Bob');
    expect(result[2].name).toBe('Charlie');
  });

  it('sorts descending by field', () => {
    const items = [{ name: 'Charlie' }, { name: 'Alice' }, { name: 'Bob' }];
    const result = applyOrderBy(items, { name: 'desc' });
    expect(result[0].name).toBe('Charlie');
    expect(result[1].name).toBe('Bob');
    expect(result[2].name).toBe('Alice');
  });

  it('does not mutate original array', () => {
    const items = [{ name: 'Z' }, { name: 'A' }];
    const original = [...items];
    applyOrderBy(items, { name: 'asc' });
    expect(items).toEqual(original);
  });

  it('handles undefined values by pushing to end', () => {
    const items = [{ name: 'Alice' }, { name: undefined }, { name: 'Bob' }];
    const result = applyOrderBy(items, { name: 'asc' });
    expect(result[0].name).toBe('Alice');
    expect(result[1].name).toBe('Bob');
    expect(result[2].name).toBe(undefined);
  });
});

describe('applyPagination', () => {
  it('returns all items when offset is 0 and limit is -1', () => {
    const items = [1, 2, 3];
    expect(applyPagination(items, 0, -1)).toEqual([1, 2, 3]);
  });

  it('applies offset', () => {
    const items = [1, 2, 3, 4, 5];
    expect(applyPagination(items, 2, -1)).toEqual([3, 4, 5]);
  });

  it('applies limit', () => {
    const items = [1, 2, 3, 4, 5];
    expect(applyPagination(items, 0, 2)).toEqual([1, 2]);
  });

  it('applies both offset and limit', () => {
    const items = [1, 2, 3, 4, 5];
    expect(applyPagination(items, 1, 2)).toEqual([2, 3]);
  });

  it('returns empty when offset exceeds length', () => {
    const items = [1, 2];
    expect(applyPagination(items, 5, -1)).toEqual([]);
  });

  it('returns remaining items when limit exceeds available', () => {
    const items = [1, 2];
    expect(applyPagination(items, 0, 10)).toEqual([1, 2]);
  });
});

describe('projectFields', () => {
  it('returns all fields when select is empty', () => {
    const entity = { id: '1', name: 'Alice', email: 'a@b.com' };
    const result = projectFields(entity, []);
    expect(result).toEqual(entity);
  });

  it('returns only selected fields', () => {
    const entity = { id: '1', name: 'Alice', email: 'a@b.com' };
    const result = projectFields(entity, ['id', 'name']);
    expect(result).toEqual({ id: '1', name: 'Alice' });
  });

  it('ignores non-existent fields in select', () => {
    const entity = { id: '1', name: 'Alice' };
    const result = projectFields(entity, ['id', 'missing']);
    expect(result).toEqual({ id: '1' });
  });
});
