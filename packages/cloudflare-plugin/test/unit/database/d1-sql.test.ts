import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * The pure D1 SQL builders.
 *
 * Generated text is asserted **verbatim** rather than through a fake, so the
 * statement is pinned independently of how any double chooses to interpret it.
 */

import { describe, expect, it } from 'vitest';
import type { NormalizedQuery } from '@setu-ts/common';
import { httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';

import { CloudflareUnsupportedError } from '../../../src/index.ts';
import {
  buildCount,
  buildDelete,
  buildInsert,
  buildSelect,
  buildSelectById,
  buildUpdate,
  buildUpdateWhere,
  D1_MAX_BOUND_PARAMS,
  quoteIdentifier,
} from '../../../src/database/d1-sql.ts';

const TARGET = { entity: 'users', table: 'users', primaryKey: ['id'] } as const;
const COMPOSITE_TARGET = {
  entity: 'orders',
  table: 'orders',
  primaryKey: ['tenantId', 'orderId'],
} as const;

/** A normalized query with every field at its documented default. */
function query(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
  return { where: {}, orderBy: {}, limit: -1, offset: 0, select: [], ...partial };
}

/** The error a builder refuses with; fails the test when it builds instead. */
function refusalOf(build: () => unknown): unknown {
  try {
    build();
  } catch (error) {
    return error;
  }
  throw new Error('expected the builder to refuse');
}

/** `count` numbered columns. */
function columns(count: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`c${i}`, i]));
}

describe('quoteIdentifier', () => {
  it('double-quotes a bare identifier', () => {
    expect(quoteIdentifier('user_id', 'column')).toBe('"user_id"');
  });

  it('rejects an identifier carrying SQL punctuation, naming its position', () => {
    expect(() => quoteIdentifier('id; DROP TABLE users --', 'filter column')).toThrow(
      CloudflareUnsupportedError,
    );
    expect(() => quoteIdentifier('id; DROP TABLE users --', 'filter column')).toThrow(
      /filter column/,
    );
  });

  it('rejects an identifier starting with a digit, and an empty one', () => {
    expect(() => quoteIdentifier('2fa', 'column')).toThrow(CloudflareUnsupportedError);
    expect(() => quoteIdentifier('', 'column')).toThrow(CloudflareUnsupportedError);
  });
});

describe('buildSelect', () => {
  it('selects every column with no clauses when the query is empty', () => {
    expect(buildSelect(TARGET, query())).toEqual({
      sql: 'SELECT * FROM "users"',
      params: [],
    });
  });

  it('projects only the selected columns', () => {
    expect(buildSelect(TARGET, query({ select: ['id', 'name'] })).sql).toBe(
      'SELECT "users"."id", "users"."name" FROM "users"',
    );
  });

  it('binds every where value and numbers the placeholders in order', () => {
    expect(buildSelect(TARGET, query({ where: { name: 'ada', age: 36 } }))).toEqual({
      sql: 'SELECT * FROM "users" WHERE "users"."name" = ?1 AND "users"."age" = ?2',
      params: ['ada', 36],
    });
  });

  it('compares null with IS NULL rather than = ?, which never matches', () => {
    expect(buildSelect(TARGET, query({ where: { deletedAt: null } }))).toEqual({
      sql: 'SELECT * FROM "users" WHERE "users"."deletedAt" IS NULL',
      params: [],
    });
  });

  it('mixes a null check with bound values, keeping placeholder numbering right', () => {
    expect(buildSelect(TARGET, query({ where: { deletedAt: null, name: 'ada' } }))).toEqual({
      sql: 'SELECT * FROM "users" WHERE "users"."deletedAt" IS NULL AND "users"."name" = ?1',
      params: ['ada'],
    });
  });

  it('combines equality filters with a nested portable expression', () => {
    expect(
      buildSelect(
        TARGET,
        query({
          where: { active: true },
          filter: {
            type: 'or',
            filters: [
              { type: 'comparison', field: 'name', operator: 'contains', value: 'ada' },
              { type: 'comparison', field: 'age', operator: 'gte', value: 21 },
              { type: 'comparison', field: 'id', operator: 'in', value: ['u1', 'u2'] },
            ],
          },
        }),
      ),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "users"."active" = ?1 AND (instr("users"."name", ?2) > 0 OR "users"."age" >= ?3 OR "users"."id" IN (?4, ?5))',
      params: [true, 'ada', 21, 'u1', 'u2'],
    });
  });

  it('compares an expression equality against null with IS NULL', () => {
    // `= ?` against NULL is never true in SQL, so an expression `eq` on null
    // has to become `IS NULL` exactly as the equality map already does.
    expect(
      buildSelect(
        TARGET,
        query({
          filter: { type: 'comparison', field: 'deletedAt', operator: 'eq', value: null },
        }),
      ),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "users"."deletedAt" IS NULL',
      params: [],
    });
  });

  it('compiles an empty membership list to a match-nothing predicate', () => {
    expect(
      buildSelect(
        TARGET,
        query({ filter: { type: 'comparison', field: 'id', operator: 'in', value: [] } }),
      ),
    ).toEqual({ sql: 'SELECT * FROM "users" WHERE 0 = 1', params: [] });
  });

  it('compiles a null-only membership list to IS NULL', () => {
    expect(
      buildSelect(
        TARGET,
        query({
          filter: { type: 'comparison', field: 'deletedAt', operator: 'in', value: [null] },
        }),
      ),
    ).toEqual({ sql: 'SELECT * FROM "users" WHERE "users"."deletedAt" IS NULL', params: [] });
  });

  it('compiles empty composition groups to their identity predicate', () => {
    expect(buildSelect(TARGET, query({ filter: { type: 'and', filters: [] } })).sql).toBe(
      'SELECT * FROM "users" WHERE 1 = 1',
    );
    expect(buildSelect(TARGET, query({ filter: { type: 'or', filters: [] } })).sql).toBe(
      'SELECT * FROM "users" WHERE 0 = 1',
    );
  });

  it('preserves null as a member of an in filter', () => {
    expect(
      buildSelect(
        TARGET,
        query({
          filter: {
            type: 'comparison',
            field: 'deletedAt',
            operator: 'in',
            value: [null, '2026-01-01'],
          },
        }),
      ),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE ("users"."deletedAt" IS NULL OR "users"."deletedAt" IN (?1))',
      params: ['2026-01-01'],
    });
  });

  it('orders by each field in the given direction', () => {
    expect(buildSelect(TARGET, query({ orderBy: { age: 'desc', name: 'asc' } })).sql).toBe(
      'SELECT * FROM "users" ORDER BY "users"."age" DESC, "users"."name" ASC',
    );
  });

  it('binds a positive limit', () => {
    expect(buildSelect(TARGET, query({ limit: 20 }))).toEqual({
      sql: 'SELECT * FROM "users" LIMIT ?1',
      params: [20],
    });
  });

  it('emits LIMIT -1 for an offset with no limit, since SQLite rejects a bare OFFSET', () => {
    expect(buildSelect(TARGET, query({ offset: 10 }))).toEqual({
      sql: 'SELECT * FROM "users" LIMIT -1 OFFSET ?1',
      params: [10],
    });
  });

  it('combines limit and offset', () => {
    expect(buildSelect(TARGET, query({ limit: 5, offset: 10 }))).toEqual({
      sql: 'SELECT * FROM "users" LIMIT ?1 OFFSET ?2',
      params: [5, 10],
    });
  });

  it('composes every clause in SQL order', () => {
    expect(
      buildSelect(
        TARGET,
        query({ select: ['id'], where: { active: true }, orderBy: { id: 'asc' }, limit: 2 }),
      ),
    ).toEqual({
      sql: 'SELECT "users"."id" FROM "users" WHERE "users"."active" = ?1 ORDER BY "users"."id" ASC LIMIT ?2',
      params: [true, 2],
    });
  });

  it('rejects an injected table, filter, order and select identifier', () => {
    const bad = 'x" OR "1"="1';
    expect(() => buildSelect({ entity: bad, table: bad, primaryKey: ['id'] }, query())).toThrow(
      CloudflareUnsupportedError,
    );
    // A configured key column is the configuration's name, any other the caller's.
    expect(() => buildSelect({ ...TARGET, primaryKey: [bad] }, query({ select: [bad] }))).toThrow(
      CloudflareUnsupportedError,
    );
    for (const part of [
      { where: { [bad]: 1 } },
      { orderBy: { [bad]: 'asc' } },
      { select: [bad] },
    ]) {
      expect(() => buildSelect(TARGET, query(part as Partial<NormalizedQuery>))).toThrow(
        UnknownPayloadFieldError,
      );
    }
  });

  it('accepts exactly the parameter budget and refuses one more', () => {
    const atLimit = Object.fromEntries(
      Array.from({ length: D1_MAX_BOUND_PARAMS }, (_, i) => [`c${i}`, i]),
    );
    expect(buildSelect(TARGET, query({ where: atLimit })).params).toHaveLength(D1_MAX_BOUND_PARAMS);

    const overLimit = { ...atLimit, one_too_many: 1 };
    expect(() => buildSelect(TARGET, query({ where: overLimit }))).toThrow(
      CloudflareUnsupportedError,
    );
    expect(() => buildSelect(TARGET, query({ where: overLimit }))).toThrow(/101 parameters/);
  });
});

describe('buildSelectById', () => {
  it('filters on the configured primary key with a scalar key', () => {
    expect(buildSelectById({ entity: 'users', table: 'users', primaryKey: ['id'] }, 'u1')).toEqual({
      sql: 'SELECT * FROM "users" WHERE "users"."id" = ?1 LIMIT 1',
      params: ['u1'],
    });
  });

  it('filters on the configured primary key with a custom name', () => {
    expect(
      buildSelectById({ entity: 'users', table: 'users', primaryKey: ['user_id'] }, 'u1'),
    ).toEqual({
      sql: 'SELECT * FROM "users" WHERE "users"."user_id" = ?1 LIMIT 1',
      params: ['u1'],
    });
  });

  it('emits multi-column predicates in declaration order for a composite target', () => {
    expect(buildSelectById(COMPOSITE_TARGET, { tenantId: 't1', orderId: 'o1' })).toEqual({
      sql: 'SELECT * FROM "orders" WHERE "orders"."tenantId" = ?1 AND "orders"."orderId" = ?2 LIMIT 1',
      params: ['t1', 'o1'],
    });
  });

  it('binds a scalar against a composite target, repeating the scalar for each column', () => {
    // A scalar key against a multi-column target still works — it binds the
    // same scalar for every declared column. This is the existing behavior
    // that a composite adapter would refuse; the SQL builder itself accepts it.
    expect(buildSelectById(COMPOSITE_TARGET, 'shared')).toEqual({
      sql: 'SELECT * FROM "orders" WHERE "orders"."tenantId" = ?1 AND "orders"."orderId" = ?2 LIMIT 1',
      params: ['shared', 'shared'],
    });
  });

  it('refuses a composite key missing a required column', () => {
    expect(() => buildSelectById(COMPOSITE_TARGET, { tenantId: 't1' })).toThrow(
      CloudflareUnsupportedError,
    );
    expect(() => buildSelectById(COMPOSITE_TARGET, { tenantId: 't1' })).toThrow(
      /missing required column 'orderId'/,
    );
  });

  it('respects the parameter budget with a composite key', () => {
    const keys = Array.from({ length: 101 }, (_, i) => `c${i}`);
    // A record with 101 string columns, each requiring a bound value.
    const wide = Object.fromEntries(keys.map((k) => [k, 0])) as Record<string, string | number>;
    expect(() => buildSelectById({ entity: 'x', table: 'x', primaryKey: keys }, wide)).toThrow(
      /key predicate/,
    );
  });
});

describe('buildInsert', () => {
  it('returns the persisted row so generated columns reach the caller', () => {
    expect(buildInsert(TARGET, { id: 'u1', name: 'ada' })).toEqual({
      sql: 'INSERT INTO "users" ("id", "name") VALUES (?1, ?2) RETURNING *',
      params: ['u1', 'ada'],
    });
  });

  it('refuses an empty row with a 400 and a caller-safe detail', () => {
    const error = refusalOf(() => buildInsert(TARGET, {}));
    expect(error).toBeInstanceOf(CloudflareUnsupportedError);
    // The class and the message (which names the table) stay for the log.
    expect((error as Error).message).toContain("'users'");
    // Before, this was a masked 500.
    expect(httpStatusHintOf(error)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The write has no fields.',
    });
    expect(JSON.stringify(httpStatusHintOf(error))).not.toContain('users');
  });

  it('rejects an injected column name', () => {
    expect(() => buildInsert(TARGET, { 'a" , "b': 1 })).toThrow(UnknownPayloadFieldError);
  });

  it('refuses a row wider than the parameter budget with a 400', () => {
    const wide = Object.fromEntries(
      Array.from({ length: D1_MAX_BOUND_PARAMS + 1 }, (_, i) => [`c${i}`, i]),
    );
    const error = refusalOf(() => buildInsert(TARGET, wide));
    expect(error).toBeInstanceOf(CloudflareUnsupportedError);
    expect((error as Error).message).toMatch(/insert would bind 101 parameters/);
    expect(httpStatusHintOf(error)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The write has too many fields.',
    });
  });
});

describe('buildUpdate', () => {
  it('assigns each column then filters on the key, with the key bound last', () => {
    expect(buildUpdate(TARGET, 'u1', { name: 'ada', age: 36 })).toEqual({
      sql: 'UPDATE "users" SET "name" = ?1, "age" = ?2 WHERE "users"."id" = ?3 RETURNING *',
      params: ['ada', 36, 'u1'],
    });
  });

  it('emits multi-column key predicates in declaration order for a composite target', () => {
    expect(
      buildUpdate(COMPOSITE_TARGET, { tenantId: 't1', orderId: 'o1' }, { status: 'shipped' }),
    ).toEqual({
      sql: 'UPDATE "orders" SET "status" = ?1 WHERE "orders"."tenantId" = ?2 AND "orders"."orderId" = ?3 RETURNING *',
      params: ['shipped', 't1', 'o1'],
    });
  });

  it('refuses an empty patch', () => {
    expect(() => buildUpdate(TARGET, 'u1', {})).toThrow(CloudflareUnsupportedError);
  });

  it('counts the key against the parameter budget, and answers 400', () => {
    const patch = Object.fromEntries(
      Array.from({ length: D1_MAX_BOUND_PARAMS }, (_, i) => [`c${i}`, i]),
    );
    // 100 columns + the key = 101 bound values.
    const error = refusalOf(() => buildUpdate(TARGET, 'u1', patch));
    expect((error as Error).message).toMatch(/101 parameters/);
    expect(httpStatusHintOf(error)?.status).toBe(400);
    expect(httpStatusHintOf(error)?.detail).toBe('The write has too many fields.');
  });

  it('counts the precondition against the parameter budget of a conditional write, and answers 400', () => {
    // 98 columns + the key + 2 precondition fields = 101 bound values: the
    // update alone fits, the precondition tips it over.
    const error = refusalOf(() =>
      buildUpdateWhere(TARGET, 'u1', { before: 1, after: 2 }, columns(D1_MAX_BOUND_PARAMS - 2)),
    );
    expect(error).toBeInstanceOf(CloudflareUnsupportedError);
    expect((error as Error).message).toMatch(/conditional write would bind 101 parameters/);
    expect(httpStatusHintOf(error)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The write has too many fields.',
    });
  });

  it('refuses a composite key missing a required column', () => {
    expect(() => buildUpdate(COMPOSITE_TARGET, { tenantId: 't1' }, { status: 'ok' })).toThrow(
      CloudflareUnsupportedError,
    );
    expect(() => buildUpdate(COMPOSITE_TARGET, { tenantId: 't1' }, { status: 'ok' })).toThrow(
      /missing required column 'orderId'/,
    );
  });
});

describe('buildDelete', () => {
  it('returns the key, which is how a delete reports whether anything matched', () => {
    expect(buildDelete({ entity: 'users', table: 'users', primaryKey: ['user_id'] }, 7)).toEqual({
      sql: 'DELETE FROM "users" WHERE "users"."user_id" = ?1 RETURNING "users"."user_id"',
      params: [7],
    });
  });

  it('returns the composite key columns in declaration order', () => {
    expect(buildDelete(COMPOSITE_TARGET, { tenantId: 't1', orderId: 'o1' })).toEqual({
      sql: 'DELETE FROM "orders" WHERE "orders"."tenantId" = ?1 AND "orders"."orderId" = ?2 RETURNING "orders"."tenantId", "orders"."orderId"',
      params: ['t1', 'o1'],
    });
  });

  it('refuses a composite key missing a required column', () => {
    expect(() => buildDelete(COMPOSITE_TARGET, { tenantId: 't1' })).toThrow(
      CloudflareUnsupportedError,
    );
    expect(() => buildDelete(COMPOSITE_TARGET, { tenantId: 't1' })).toThrow(
      /missing required column 'orderId'/,
    );
  });
});

describe('buildCount', () => {
  it('counts every row when unfiltered', () => {
    expect(buildCount(TARGET, {})).toEqual({
      sql: 'SELECT COUNT(*) AS "count" FROM "users"',
      params: [],
    });
  });

  it('applies the filter', () => {
    expect(buildCount(TARGET, { active: true })).toEqual({
      sql: 'SELECT COUNT(*) AS "count" FROM "users" WHERE "users"."active" = ?1',
      params: [true],
    });
  });

  it('counts through a portable expression', () => {
    expect(
      buildCount(
        TARGET,
        {},
        {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'age', operator: 'gt', value: 18 },
            { type: 'comparison', field: 'role', operator: 'eq', value: 'admin' },
          ],
        },
      ),
    ).toEqual({
      sql: 'SELECT COUNT(*) AS "count" FROM "users" WHERE ("users"."age" > ?1 AND "users"."role" = ?2)',
      params: [18, 'admin'],
    });
  });

  it('refuses a filter wider than the parameter budget', () => {
    const wide = Object.fromEntries(
      Array.from({ length: D1_MAX_BOUND_PARAMS + 1 }, (_, i) => [`c${i}`, i]),
    );
    expect(() => buildCount(TARGET, wide)).toThrow(/count would bind 101 parameters/);
  });
});

describe('only a write the caller shaped is branded with a 400', () => {
  it('refuses an empty patch with a 400 and a caller-safe detail, like an empty row', () => {
    const error = refusalOf(() => buildUpdate(TARGET, 'u1', {}));
    expect(error).toBeInstanceOf(CloudflareUnsupportedError);
    // The class and the message (which names the table) stay for the log.
    expect((error as Error).message).toContain("'users'");
    expect(httpStatusHintOf(error)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The write has no fields.',
    });
    expect(JSON.stringify(httpStatusHintOf(error))).not.toContain('users');
  });

  it('leaves a read that is too wide, and an invalid identifier, without a status hint', () => {
    const keys = Array.from({ length: D1_MAX_BOUND_PARAMS + 1 }, (_, i) => `c${i}`);
    const refusals = [
      refusalOf(() => buildCount(TARGET, columns(D1_MAX_BOUND_PARAMS + 1))),
      refusalOf(() => buildSelect(TARGET, query({ where: columns(D1_MAX_BOUND_PARAMS + 1) }))),
      refusalOf(() =>
        buildSelectById({ entity: 'x', table: 'x', primaryKey: keys }, columns(keys.length)),
      ),
      refusalOf(() => quoteIdentifier('1bad', 'filter column')),
    ];
    for (const error of refusals) {
      expect(error).toBeInstanceOf(Error);
      expect(httpStatusHintOf(error)).toBeUndefined();
    }
  });
});
