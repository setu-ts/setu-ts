/**
 * Real Drizzle query-builder integration proof.
 *
 * The proxy driver performs no network I/O, but it runs Drizzle's actual
 * PostgreSQL SQL generator. That makes a fabricated `{ column: 'id' }`
 * expression fail this test while keeping the suite database-server-free.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { conditionalContract } from '../fixtures/conditional-contract.ts';
import { startFrozenRelay } from '../fixtures/frozen-relay.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { postgresConditionCells } from '../fixtures/postgres-condition-cells.ts';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle as nodePostgresDrizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { drizzle as sqliteDrizzle } from 'drizzle-orm/sqlite-proxy';
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { drizzle as mysqlDrizzle } from 'drizzle-orm/mysql-proxy';
import { mysqlTable, text as mysqlText } from 'drizzle-orm/mysql-core';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import {
  createDrizzleDataSource,
  DrizzleAdapter,
} from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HealthPlugin } from '@setu-ts/health-plugin';
import {
  createDrizzleDatabase,
  DatabasePlugin,
  DatabaseService,
  getDrizzleDatabase,
} from '../../src/index.ts';
import { classifyDriverError } from '../../src/errors/classify.ts';
import { describeError } from '@setu-ts/common';
import { probeHitAcquireTimeout } from '../../src/health/database-capacity.ts';
import {
  DatabaseTimeoutError,
  DatabaseUnavailableError,
  SerializationConflictError,
} from '../../src/errors.ts';
import {
  DuplicateKeyError,
  encodeCursor,
  httpStatusHintOf,
  InvalidCursorError,
  PrimaryKeyChangeError,
  sortFingerprint,
} from '@setu-ts/common';
import type { DrizzleAdapterOptions, IDatabaseService } from '../../src/interfaces/index.ts';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { NormalizedQuery, IRuntimeServices } from '@setu-ts/common';

const users = pgTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').notNull(),
});

/** The composite-key table the M79 extension exercises on real SQLite. */
const enrollments = sqliteTable('enrollments', {
  tenantId: sqliteText('tenant_id').notNull(),
  userId: sqliteText('user_id').notNull(),
  course: sqliteText('course').notNull(),
});

/** The tied-fixture table the M79 keyset walk exercises on real SQLite. */
const events = sqliteTable('events', {
  id: sqliteText('id').primaryKey(),
  score: sqliteInteger('score').notNull(),
  run: sqliteText('run').notNull(),
});

/** The JSON-column table the M79 nested-path translation exercises. */
const jsonRows = sqliteTable('json_rows', {
  id: sqliteText('id').primaryKey(),
  profile: sqliteText('profile').notNull(),
  run: sqliteText('run').notNull(),
});

/** The Postgres mirror of {@linkcode jsonRows}, for the PG dialect's SQL. */
const pgJsonRows = pgTable('json_rows', {
  id: text('id').primaryKey(),
  profile: text('profile').notNull(),
  run: text('run').notNull(),
});

/** The MySQL mirror of {@linkcode jsonRows}, for the MySQL dialect's SQL. */
const mysqlJsonRows = mysqlTable('json_rows', {
  id: mysqlText('id').primaryKey(),
  profile: mysqlText('profile').notNull(),
  run: mysqlText('run').notNull(),
});

/**
 * Drizzle's REAL operator namespace, cast once.
 *
 * Drizzle's own operators take `SQLWrapper`, so they are not assignable to the
 * adapter's structural `(col: unknown, …)` signatures — the adapter casts them
 * the same way when it loads the namespace. Declared once so five call sites
 * cannot drift about which operators the adapter is given.
 */
const REAL_OPERATORS = {
  eq,
  and,
  or,
  gt,
  gte,
  lt,
  lte,
  inArray,
  isNull,
  sql,
  asc,
  desc,
  count,
} as unknown as Parameters<typeof createDrizzleDataSource>[3];

/** {@linkcode REAL_OPERATORS} with an explicit JSON dialect for a nested path. */
function operatorsFor(
  dialect: 'postgresql' | 'mysql' | 'sqlite' | undefined,
): Parameters<typeof createDrizzleDataSource>[3] {
  // `exactOptionalPropertyTypes`: an absent dialect is OMITTED, never assigned
  // `undefined` — which is also what an adapter that could not detect one does.
  return dialect === undefined
    ? { ...REAL_OPERATORS }
    : { ...REAL_OPERATORS, jsonDialect: dialect };
}

/** A per-run discriminator keeping this run's rows from any other's. */
const suffix = crypto.randomUUID().replaceAll('-', '');

/**
 * node:sqlite statement widened with `setReturnArrays`, which the runtime
 * exposes but the Node type snapshot does not yet declare (same shape as the
 * T14 integration suite's helper).
 */
interface ArrayReturningStatement {
  run(...params: SQLInputValue[]): unknown;
  all(...params: SQLInputValue[]): unknown[];
  setReturnArrays(returnArrays: boolean): void;
}

/**
 * Execute one Drizzle statement against the real engine, returning array rows
 * for every reading method — the shape the sqlite-proxy callback must answer.
 */
function executeSqlite(
  engine: DatabaseSync,
  statement: string,
  params: readonly unknown[],
  method: 'run' | 'all' | 'values' | 'get',
): Promise<{ rows: unknown[] }> {
  const prepared = engine.prepare(statement) as unknown as ArrayReturningStatement;
  if (method === 'run') {
    prepared.run(...(params as SQLInputValue[]));
    return Promise.resolve({ rows: [] });
  }
  prepared.setReturnArrays(true);
  const rows = prepared.all(...(params as SQLInputValue[]));
  return Promise.resolve({ rows });
}

function query(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
  return {
    where: partial.where ?? {},
    orderBy: partial.orderBy ?? {},
    limit: partial.limit ?? -1,
    offset: partial.offset ?? 0,
    select: partial.select ?? [],
    ...(partial.filter === undefined ? {} : { filter: partial.filter }),
    ...(partial.cursor === undefined ? {} : { cursor: partial.cursor }),
  };
}

describe('DrizzleAdapter with the real Drizzle SQL generator', () => {
  it('uses real columns for every repository operation', async () => {
    const calls: Array<{ sql: string; params: readonly unknown[]; method: string }> = [];
    const database = drizzle((sql, params, method) => {
      calls.push({ sql, params, method });
      // A count query answers with one aggregate row; everything else is empty.
      return Promise.resolve({ rows: sql.includes('count(*)') ? [['4']] : [] });
    });
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (configured, work) =>
        configured.transaction(work),
      ),
      drizzleTables: { User: users },
    });
    await adapter.connect();
    const source = adapter.createDataSource('User');

    await source.findById('u1');
    await source.findAll(
      query({
        where: { role: 'admin' },
        orderBy: { name: 'desc' },
        limit: 2,
        offset: 1,
        select: ['name'],
      }),
    );
    const counted = await source.count({ role: 'admin' });
    await expect(source.create({ id: 'u1', name: 'Ada', role: 'admin' })).rejects.toThrow(
      'returned no row',
    );
    await expect(source.update('u1', { name: 'Ada Lovelace' })).rejects.toThrow(
      'record does not exist',
    );
    expect(await source.delete('u1')).toBe(false);

    expect(calls.map((call) => call.sql)).toEqual([
      expect.stringContaining('"users"."id"'),
      expect.stringContaining('"users"."role"'),
      expect.stringContaining('"users"."role"'),
      expect.stringContaining('insert into "users"'),
      expect.stringContaining('update "users"'),
      expect.stringContaining('delete from "users"'),
    ]);
    expect(calls[0]?.params).toEqual(['u1']);
    expect(calls[1]?.sql).toContain('order by "users"."name" desc');
    expect(calls[1]?.sql).toContain('limit $2 offset $3');
    expect(calls[1]?.params).toEqual(['admin', 2, 1]);

    // count() must aggregate in the database. Selecting the rows and measuring
    // the result set in JavaScript would pass every fake-backed test while
    // dragging the whole match set over the wire on a real server.
    expect(calls[2]?.sql).toContain('count(*)');
    expect(calls[2]?.sql).not.toContain('"users"."name"');
    expect(calls[2]?.params).toEqual(['admin']);
    expect(counted).toBe(4);
  });

  it('binds an escaped literal contains pattern', async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const database = drizzle((sql, params) => {
      calls.push({ sql, params });
      return Promise.resolve({ rows: [] });
    });
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (configured, work) =>
        configured.transaction(work),
      ),
      drizzleTables: { User: users },
    });
    await adapter.connect();

    await adapter.createDataSource('User').findAll(
      query({
        filter: {
          type: 'comparison',
          field: 'name',
          operator: 'contains',
          value: '50%_off\\now',
        },
      }),
    );

    expect(calls[0]?.sql).toContain("like $1 escape '\\'");
    expect(calls[0]?.params).toEqual(['%50\\%\\_off\\\\now%']);
  });

  it('matches a metacharacter search literally when executed on real SQLite', async () => {
    // The dialect this proves against is the point. Postgres and MySQL treat a
    // backslash as the default LIKE escape, so escaping the pattern happens to
    // be enough there and this file's other cases cannot tell the difference.
    // SQLite defines NO default escape character, so the search is literal
    // only because of the emitted `ESCAPE '\'` clause — drop the clause and
    // this returns zero rows.
    //
    // It runs through `createDrizzleDataSource` rather than `DrizzleAdapter`
    // because the adapter's structural check requires `execute`, which the
    // SQLite drivers do not expose; the data source is where the predicate is
    // built, and it is public API in its own right.
    const sqliteUsers = sqliteTable('users', {
      id: sqliteText('id').primaryKey(),
      name: sqliteText('name').notNull(),
    });
    const engine = new DatabaseSync(':memory:');
    engine.exec('CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)');
    engine.exec(
      "INSERT INTO users VALUES ('u1','50%_off now'), ('u2','50XYoff now'), ('u3','ADA')",
    );

    const database = sqliteDrizzle((statement, params) => {
      const rows = engine.prepare(statement).all(...(params as SQLInputValue[]));
      return Promise.resolve({ rows: rows.map((row) => Object.values(row)) });
    });
    const source = createDrizzleDataSource(
      // The SQLite drivers expose no `execute`, so this instance does not
      // satisfy `DrizzleInstance` — which is exactly why `DrizzleAdapter`
      // refuses one. The read path under test only uses `select`.
      database as unknown as Parameters<typeof createDrizzleDataSource>[0],
      'User',
      { User: sqliteUsers },
      // Drizzle's own operators take `SQLWrapper`, so they are not assignable
      // to the adapter's structural `(col: unknown, …)` signatures — the
      // adapter casts them the same way when it loads the namespace.
      {
        eq,
        and,
        or,
        gt,
        gte,
        lt,
        lte,
        inArray,
        isNull,
        sql,
        asc,
        desc,
        count,
      } as unknown as Parameters<typeof createDrizzleDataSource>[3],
    );

    const found = await source.findAll(
      query({
        select: ['id'],
        filter: { type: 'comparison', field: 'name', operator: 'contains', value: '50%_off' },
      }),
    );

    // `50XYoff now` is the negative control: it is exactly what an unescaped
    // `%_` wildcard pattern would also return.
    expect(found.map((row) => row.id)).toEqual(['u1']);
  });

  it('matches the NULL rows for `eq: null`, against a real SQLite engine', async () => {
    // V5-4: the plain-column `eq` arm bound the null, so Drizzle rendered
    // `name = ?` with params [null]. SQL evaluates `NULL = NULL` to UNKNOWN,
    // so the predicate matched NOTHING while the memory adapter, Prisma,
    // Mongo and D1 all returned the NULL rows — a silent wrong answer.
    //
    // This has to EXECUTE. `filter-conformance.test.ts` compares translated
    // predicates, and `eq(col, null)` and `isNull(col)` compare equal there,
    // so that table passes with the defect present — verified by reverting
    // the fix. Only a real engine can tell them apart.
    const sqliteUsers = sqliteTable('users', {
      id: sqliteText('id').primaryKey(),
      name: sqliteText('name'),
    });
    const engine = new DatabaseSync(':memory:');
    engine.exec('CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)');
    engine.exec("INSERT INTO users VALUES ('u1','Ada'), ('u2',NULL), ('u3',NULL)");

    const statements: string[] = [];
    const database = sqliteDrizzle((statement, params) => {
      statements.push(statement);
      const rows = engine.prepare(statement).all(...(params as SQLInputValue[]));
      return Promise.resolve({ rows: rows.map((row) => Object.values(row)) });
    });
    const source = createDrizzleDataSource(
      database as unknown as Parameters<typeof createDrizzleDataSource>[0],
      'User',
      { User: sqliteUsers },
      {
        eq,
        and,
        or,
        gt,
        gte,
        lt,
        lte,
        inArray,
        isNull,
        sql,
        asc,
        desc,
        count,
      } as unknown as Parameters<typeof createDrizzleDataSource>[3],
    );

    const found = await source.findAll(
      query({
        select: ['id'],
        filter: { type: 'comparison', field: 'name', operator: 'eq', value: null },
        orderBy: { id: 'asc' },
      }),
    );

    expect(found.map((row) => row.id)).toEqual(['u2', 'u3']);
    // The emitted SQL is pinned too, so a future change that happens to
    // return the right rows by another route still has to say why.
    expect(statements[0]).toContain('is null');
    expect(statements[0]).not.toContain('= ?');
  });

  it('runs IDatabaseService.query() through the real PostgreSQL SQL generator', async () => {
    // X12-2: the adapter used to call `execute({ sql, params })`, a shape no
    // Drizzle driver accepts — every `query()` failed with `query.getSQL is
    // not a function`. The unit fake accepted any argument, so the method had
    // a green test and no working path. This drives the REAL generator, so the
    // statement text and the bound parameters are observed on the wire.
    const seen: Array<{ sql: string; params: readonly unknown[] }> = [];
    const database = drizzle((sql, params) => {
      seen.push({ sql, params });
      return Promise.resolve({ rows: [{ id: 'u1', name: 'Ada' }] });
    });
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (configured, work) =>
        configured.transaction(work),
      ),
      drizzleTables: { User: users },
    });
    await adapter.connect();

    const rows = await adapter.rawQuery<{ id: string; name: string }>(
      'select id, name from users where role = $1 and name <> $2',
      ['admin', 'Bob'],
    );

    // The caller's placeholders survive verbatim, because Drizzle numbers its
    // `Param` chunks in encounter order and this statement is ascending.
    expect(seen[0]?.sql).toBe('select id, name from users where role = $1 and name <> $2');
    expect(seen[0]?.params).toEqual(['admin', 'Bob']);
    // Rows come back as OBJECTS, which is what `query<T>(): Promise<T[]>` promises.
    expect(rows).toEqual([{ id: 'u1', name: 'Ada' }]);
  });

  it('emits a parameter-free statement verbatim through the real generator', async () => {
    const seen: string[] = [];
    const database = drizzle((sql) => {
      seen.push(sql);
      return Promise.resolve({ rows: [] });
    });
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (configured, work) =>
        configured.transaction(work),
      ),
      drizzleTables: { User: users },
    });
    await adapter.connect();

    await adapter.rawQuery('select count(*) from users -- a comment with a ?');
    expect(seen[0]).toBe('select count(*) from users -- a comment with a ?');
  });

  it('never lets a parameter value reach the statement text', async () => {
    const seen: Array<{ sql: string; params: readonly unknown[] }> = [];
    const database = drizzle((sql, params) => {
      seen.push({ sql, params });
      return Promise.resolve({ rows: [] });
    });
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (configured, work) =>
        configured.transaction(work),
      ),
      drizzleTables: { User: users },
    });
    await adapter.connect();

    const hostile = "x'; drop table users; --";
    await adapter.rawQuery('select * from users where name = $1', [hostile]);
    expect(seen[0]?.sql).toBe('select * from users where name = $1');
    expect(seen[0]?.sql).not.toContain('drop table');
    expect(seen[0]?.params).toEqual([hostile]);
  });

  // ---------------------------------------------------------------------------
  // M79 — composite keys and the keyset predicate asserted in the emitted SQL
  // AND executed against the real node:sqlite engine (the M68 precedent: a
  // string assertion alone missed a live defect).
  // ---------------------------------------------------------------------------

  it('builds the composite-key WHERE and executes it on the real SQLite engine', async () => {
    const engine = new DatabaseSync(':memory:');
    engine.exec(
      'CREATE TABLE enrollments (' +
        'tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, course TEXT NOT NULL, ' +
        'PRIMARY KEY (tenant_id, user_id))',
    );
    engine.exec(
      `INSERT INTO enrollments VALUES ('acme', 'u1', 'algebra'), ('acme', 'u2', 'biology')`,
    );
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const database = sqliteDrizzle((statement, params, method) => {
      calls.push({ sql: statement, params });
      return executeSqlite(engine, statement, params, method);
    });
    const extra: Partial<DrizzleAdapterOptions> = {
      entities: { Enrollment: { primaryKey: ['tenantId', 'userId'] } },
    };
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (configured, work) =>
        configured.transaction(work),
      ),
      drizzleTables: { Enrollment: enrollments },
      ...extra,
    });
    await adapter.connect();
    const source = adapter.createDataSource('Enrollment');

    // The composite WHERE in the EMITTED SQL — both columns, mapping order…
    const found = await source.findById({ tenantId: 'acme', userId: 'u2' });
    expect(calls[0]?.sql).toContain('"enrollments"."tenant_id" = ?');
    expect(calls[0]?.sql).toContain('"enrollments"."user_id" = ?');
    expect(calls[0]?.params).toEqual(['acme', 'u2']);
    // …AND EXECUTED — the row the predicate addresses actually comes back,
    // which the string assertion alone cannot prove (M68).
    expect(found).toEqual({ tenantId: 'acme', userId: 'u2', course: 'biology' });

    // update returns the updated row; delete reports true — both executed.
    const updated = await source.update(
      { tenantId: 'acme', userId: 'u2' },
      {
        course: 'chemistry',
      },
    );
    expect(updated).toEqual({ tenantId: 'acme', userId: 'u2', course: 'chemistry' });
    expect(await source.delete({ tenantId: 'acme', userId: 'u1' })).toBe(true);
    expect(await source.findById({ tenantId: 'acme', userId: 'u1' })).toBeNull();
  });

  it('emits the keyset predicate and walks a tied fixture on the real SQLite engine', async () => {
    const engine = new DatabaseSync(':memory:');
    engine.exec(
      'CREATE TABLE events (id TEXT PRIMARY KEY, score INTEGER NOT NULL, run TEXT NOT NULL)',
    );
    const run = `w-${suffix}`;
    const scores = [30, 30, 30, 10, 10, 10];
    const ids = scores.map((_, i) => `r${i + 1}-${suffix}`);
    for (const [i, id] of ids.entries()) {
      engine.exec(`INSERT INTO events VALUES ('${id}', ${scores[i]}, '${run}')`);
    }
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const database = sqliteDrizzle((statement, params, method) => {
      calls.push({ sql: statement, params });
      return executeSqlite(engine, statement, params, method);
    });
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (configured, work) =>
        configured.transaction(work),
      ),
      drizzleTables: { Event: events },
    });
    await adapter.connect();
    const source = adapter.createDataSource('Event');

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (let page = 0; page < 10; page++) {
      const result = await source.findPage!(
        query({
          where: { run },
          orderBy: { score: 'desc' },
          limit: 2,
          ...(cursor === null ? {} : { cursor }),
        }),
      );
      pages += 1;
      seen.push(...result.rows.map((row) => String(row.id)));
      if (result.nextCursor === null) break;
      cursor = result.nextCursor;
    }

    // The executed walk: every row exactly once over three pages (P10/P11 —
    // six rows over two distinct scores, ties deliberate).
    expect([...seen].sort()).toEqual([...ids].sort());
    expect(new Set(seen).size).toBe(6);
    expect(pages).toBe(3);

    // The keyset predicate is IN the second page's EMITTED SQL: the
    // `or(lt(score), and(eq(score), gt(id)))` tree over the tiebreaker the
    // walk's correctness rests on.
    const keysetSql = calls[1]?.sql ?? '';
    expect(keysetSql).toContain('"events"."score" < ?');
    expect(keysetSql).toContain('"events"."score" = ?');
    expect(keysetSql).toContain('"events"."id" > ?');
    expect(keysetSql).toContain(' or (');
    // The caller's where is conjoined beside the predicate, and the bound
    // parameters carry the cursor row's values in predicate order.
    expect(keysetSql).toContain('"events"."run" = ?');
    expect(calls[1]?.params[0]).toBe(run);
    // The trailing 3 is the one-extra-row probe LIMIT — the SQLite dialect
    // binds `limit ?` where the PG dialect inlines it.
    expect(calls[1]?.params).toEqual([run, 30, 30, `r2-${suffix}`, 3]);
  });
  it('translates a nested JSON path per dialect and executes it on real SQLite', async () => {
    // A JSON path below a real column reaches a different function on every
    // dialect, and getting one wrong returns WRONG ROWS rather than failing —
    // so all three are pinned as emitted SQL and one is executed for real.
    const engine = new DatabaseSync(':memory:');
    engine.exec(
      'CREATE TABLE json_rows (id TEXT PRIMARY KEY, profile TEXT NOT NULL, run TEXT NOT NULL)',
    );
    const run = `j-${suffix}`;
    const seed: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['a', { city: 'Kolkata', age: 30 }],
      ['b', { city: 'Delhi', age: 41 }],
      ['c', { city: '50% off', age: 9 }],
    ];
    for (const [id, profile] of seed) {
      engine
        .prepare('INSERT INTO json_rows VALUES (?, ?, ?)')
        .run(`${id}-${suffix}`, JSON.stringify(profile), run);
    }

    const sqliteCalls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const sqliteSource = createDrizzleDataSource(
      sqliteDrizzle((statement, params, method) => {
        sqliteCalls.push({ sql: statement, params });
        return executeSqlite(engine, statement, params, method);
      }) as unknown as Parameters<typeof createDrizzleDataSource>[0],
      'JsonRow',
      { JsonRow: jsonRows },
      operatorsFor('sqlite'),
    );

    const idsFor = async (filter: NonNullable<NormalizedQuery['filter']>): Promise<string[]> => {
      const rows = await sqliteSource.findAll(query({ where: { run }, filter }));
      return rows.map((row) => String(row.id).split('-')[0] as string).sort();
    };

    // Equality through the path.
    expect(
      await idsFor({
        type: 'comparison',
        field: ['profile', 'city'],
        operator: 'eq',
        value: 'Kolkata',
      }),
    ).toEqual(['a']);

    // `contains` escapes LIKE metacharacters, so a stored '50% off' is found
    // by its LITERAL text and a searched '%' matches nothing else.
    expect(
      await idsFor({
        type: 'comparison',
        field: ['profile', 'city'],
        operator: 'contains',
        value: '50%',
      }),
    ).toEqual(['c']);

    // The discriminating case: an ordered comparison against a NUMBER must
    // compare numerically. As text, '30' > '9' and '41' > '9' are both FALSE,
    // so a text comparison would answer with no rows at all.
    expect(
      await idsFor({
        type: 'comparison',
        field: ['profile', 'age'],
        operator: 'gt',
        value: 9,
      }),
    ).toEqual(['a', 'b']);
    expect(
      await idsFor({
        type: 'comparison',
        field: ['profile', 'age'],
        operator: 'gte',
        value: 41,
      }),
    ).toEqual(['b']);
    expect(
      await idsFor({
        type: 'comparison',
        field: ['profile', 'age'],
        operator: 'lt',
        value: 30,
      }),
    ).toEqual(['c']);

    // `in` has no JSON-path membership form, so it expands to an OR of
    // equality legs; an EMPTY list compiles to a match-nothing predicate.
    expect(
      await idsFor({
        type: 'comparison',
        field: ['profile', 'city'],
        operator: 'in',
        value: ['Kolkata', 'Delhi'],
      }),
    ).toEqual(['a', 'b']);
    expect(
      await idsFor({
        type: 'comparison',
        field: ['profile', 'city'],
        operator: 'in',
        value: [],
      }),
    ).toEqual([]);

    // SQLite extracts to TEXT for equality and leaves `json_extract` bare for
    // an ordered numeric comparison (its extraction preserves the JSON type).
    const sqliteSql = sqliteCalls.map((c) => c.sql).join('\n');
    expect(sqliteSql).toContain('CAST(json_extract("json_rows"."profile", ?) AS TEXT) = ?');
    expect(sqliteSql).toContain('json_extract("json_rows"."profile", ?) > ?');
    expect(sqliteSql).toContain("like ? escape '\\'");
    // The path travels as a BOUND parameter, never as statement text.
    expect(sqliteCalls[0]?.params).toContain('$.city');

    // Postgres: `#>>` against a text-array path, cast to numeric for an
    // ordered numeric comparison.
    const pgCalls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const pgSource = createDrizzleDataSource(
      drizzle((statement, params) => {
        pgCalls.push({ sql: statement, params });
        return Promise.resolve({ rows: [] });
      }) as unknown as Parameters<typeof createDrizzleDataSource>[0],
      'JsonRow',
      { JsonRow: pgJsonRows },
      operatorsFor('postgresql'),
    );
    await pgSource.findAll(
      query({
        filter: {
          type: 'comparison',
          field: ['profile', 'city'],
          operator: 'eq',
          value: 'Kolkata',
        },
      }),
    );
    await pgSource.findAll(
      query({
        filter: { type: 'comparison', field: ['profile', 'age'], operator: 'gt', value: 9 },
      }),
    );
    expect(pgCalls[0]?.sql).toContain('("json_rows"."profile" #>> $1) = $2');
    expect(pgCalls[0]?.params).toContain('{city}');
    expect(pgCalls[1]?.sql).toContain('("json_rows"."profile" #>> $1)::numeric > $2');

    // MySQL: JSON_UNQUOTE(JSON_EXTRACT(...)), cast to DECIMAL for ordering.
    const mysqlCalls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const mysqlSource = createDrizzleDataSource(
      mysqlDrizzle((statement, params) => {
        mysqlCalls.push({ sql: statement, params });
        return Promise.resolve({ rows: [] });
      }) as unknown as Parameters<typeof createDrizzleDataSource>[0],
      'JsonRow',
      { JsonRow: mysqlJsonRows },
      operatorsFor('mysql'),
    );
    await mysqlSource.findAll(
      query({
        filter: {
          type: 'comparison',
          field: ['profile', 'city'],
          operator: 'eq',
          value: 'Kolkata',
        },
      }),
    );
    await mysqlSource.findAll(
      query({
        filter: { type: 'comparison', field: ['profile', 'age'], operator: 'gt', value: 9 },
      }),
    );
    expect(mysqlCalls[0]?.sql).toContain(
      'JSON_UNQUOTE(JSON_EXTRACT(`json_rows`.`profile`, ?)) = ?',
    );
    expect(mysqlCalls[1]?.sql).toContain('AS DECIMAL(65,30)) > ?');

    // A list is one `IN`, whatever its length.
    const list = query({
      filter: {
        type: 'comparison',
        field: ['profile', 'age'],
        operator: 'in',
        value: [9, 'x', null],
      },
    });
    await pgSource.findAll(list);
    await mysqlSource.findAll(list);
    expect(pgCalls[2]?.sql).toContain('("json_rows"."profile" #>> $2) in ($3, $4)');
    expect(pgCalls[2]?.params).toEqual(['{age}', '{age}', '9', 'x']);
    expect(mysqlCalls[2]?.sql).toContain(
      'JSON_UNQUOTE(JSON_EXTRACT(`json_rows`.`profile`, ?)) in (?, ?)',
    );
  });

  it('refuses a nested path it cannot translate, by name', async () => {
    // A dialect that cannot be determined is refused rather than guessed at:
    // guessing emits syntax another engine reads differently and returns wrong
    // rows, where a refusal names the option that fixes it.
    const source = createDrizzleDataSource(
      sqliteDrizzle(() => Promise.resolve({ rows: [] })) as unknown as Parameters<
        typeof createDrizzleDataSource
      >[0],
      'JsonRow',
      { JsonRow: jsonRows },
      operatorsFor(undefined),
    );
    await expect(
      source.findAll(
        query({
          filter: {
            type: 'comparison',
            field: ['profile', 'city'],
            operator: 'eq',
            value: 'x',
          },
        }),
      ),
    ).rejects.toThrow(/could not be determined/);

    // A Date has no JSON representation, so it is refused rather than
    // compared as whatever text the writer happened to store.
    const dated = createDrizzleDataSource(
      sqliteDrizzle(() => Promise.resolve({ rows: [] })) as unknown as Parameters<
        typeof createDrizzleDataSource
      >[0],
      'JsonRow',
      { JsonRow: jsonRows },
      operatorsFor('sqlite'),
    );
    await expect(
      dated.findAll(
        query({
          filter: {
            type: 'comparison',
            field: ['profile', 'at'],
            operator: 'gt',
            value: new Date('2024-01-01T00:00:00Z'),
          },
        }),
      ),
    ).rejects.toThrow(/cannot compare a Date/);

    // A path segment carrying a path metacharacter is refused rather than
    // escaped — a wrong escape reads a DIFFERENT field instead of failing.
    await expect(
      dated.findAll(
        query({
          filter: {
            type: 'comparison',
            field: ['profile', 'city"]. $.other'],
            operator: 'eq',
            value: 'x',
          },
        }),
      ),
    ).rejects.toThrow(/not a plain JSON key/);
  });
});

// ---------------------------------------------------------------------------
// M90f (X38-1/X35-2) — live PostgreSQL: the classified statuses come from
// REAL driver signals, not synthetic shapes. The server is the only thing
// that can prove node-postgres emits the signals the classifier reads.
// Guarded on `POSTGRES_URL` with `ignore:` — never an early return, so an
// unset variable is reported as IGNORED (the M70c trap).
// ---------------------------------------------------------------------------

const livePgUrl = process.env['POSTGRES_URL'];
const skipLivePg = livePgUrl === undefined;

it(
  'native queries against a frozen PostgreSQL fill the pool and readiness degrades without releases',
  { skip: skipLivePg, timeout: 15_000 },
  async () => {
    const upstream = new URL(livePgUrl!);
    const relay = await startFrozenRelay({
      host: upstream.hostname,
      port: Number(upstream.port || 5432),
    });
    const endpoint = new URL(livePgUrl!);
    endpoint.hostname = relay.host;
    endpoint.port = String(relay.port);
    const pool = new Pool({ connectionString: endpoint.href, max: 2 });
    const native = nodePostgresDrizzle(pool);
    const configured = createDrizzleDatabase(native, (db, work) => db.transaction(work));
    let now = 0;
    let restoreClock: (() => void) | undefined;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          // The probes keep the clock they are given at registration, so replace it before that.
          name: 'test-clock',
          version: '0.0.0',
          priority: PLUGIN_PRIORITY.HIGH,
          dependencies: ['runtime'],
          register(ctx) {
            const clock = vi.spyOn(ctx.runtime, 'hrtime').mockImplementation(() => now);
            restoreClock = () => clock.mockRestore();
          },
        },
        DatabasePlugin({
          type: 'drizzle',
          options: { drizzleInstance: configured, drizzleTables: { Item: users } },
        }),
        HealthPlugin({ details: true }),
      ],
    });
    const pending: Promise<unknown>[] = [];
    try {
      await app.start();
      const handle = getDrizzleDatabase(
        app.services.get<IDatabaseService>(CAPABILITIES.DATABASE),
        configured,
      );
      await Promise.all([handle.execute(sql`SELECT 1`), handle.execute(sql`SELECT 1`)]);
      expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
      // Observe the release from the initial reachability query before the freeze.
      expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
      relay.freeze();
      pending.push(...[1, 2, 3].map(() => handle.execute(sql`SELECT 1`).then((result) => result)));
      for (
        let attempt = 0;
        attempt < 200 && (pool.waitingCount !== 1 || pool.idleCount !== 0);
        attempt++
      )
        await sleep(5);
      expect(pool.waitingCount).toBe(1);
      expect(pool.idleCount).toBe(0);
      now = 10_001;
      const health = (await app.inject({ method: 'GET', url: '/health' })).json<{
        checks: { database: { status: string; data: { reachable: string } } };
      }>();
      expect(health.checks.database.status).toBe('degraded');
      expect(health.checks.database.data.reachable).toBe('unknown');
      expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
    } finally {
      relay.thaw();
      await Promise.allSettled(pending);
      restoreClock?.();
      await app.stop();
      await pool.end();
      await relay.close();
    }
  },
);

it(
  'default pg pool counters observe native releases and distinguish a busy pool from a hung pool',
  { skip: skipLivePg },
  async () => {
    const pool = new Pool({ connectionString: livePgUrl!, max: 2 });
    const name = `pool_counters_${crypto.randomUUID().replaceAll('-', '')}`;
    const table = pgTable(name, { id: text('id').primaryKey() });
    const native = nodePostgresDrizzle(pool);
    const configured = createDrizzleDatabase(native, (db, work) => db.transaction(work));
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: configured,
            drizzleTables: { Item: table },
          },
        }),
        HealthPlugin({ details: true }),
      ],
    });
    let holders: PoolClient[] = [];
    let waiting: Promise<unknown> | undefined;
    let restoreClock: (() => void) | undefined;
    try {
      await pool.query(`CREATE TABLE "${name}" (id text PRIMARY KEY)`);
      await app.start();
      let now = 0;
      const clock = vi
        .spyOn(app.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME), 'hrtime')
        .mockImplementation(() => now);
      restoreClock = () => clock.mockRestore();
      const handle = getDrizzleDatabase(
        app.services.get<IDatabaseService>(CAPABILITIES.DATABASE),
        configured,
      );
      await handle.execute(sql`SELECT 1`);
      holders = await Promise.all([pool.connect(), pool.connect()]);
      waiting = pool.query('SELECT 1');
      expect(pool.waitingCount).toBe(1);
      const ready = await app.inject({ method: 'GET', url: '/ready' });
      expect(ready.statusCode).toBe(200);
      const health = (await app.inject({ method: 'GET', url: '/health' })).json<{
        checks: { database: { data: { reachable: unknown; capacity: unknown } } };
      }>();
      expect(health.checks.database.data.reachable).toBe('unknown');
      expect(health.checks.database.data.capacity).toEqual({ total: 2, idle: 0, waiting: 1 });
      now = 10_001;
      expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
      const hung = (await app.inject({ method: 'GET', url: '/health' })).json<{
        checks: { database: { status: string } };
      }>();
      expect(hung.checks.database.status).toBe('degraded');
      holders.pop()!.release();
      await waiting;
      holders.push(await pool.connect());
      waiting = pool.query('SELECT 1');
      expect(pool.waitingCount).toBe(1);
      expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
    } finally {
      for (const holder of holders) holder.release();
      await waiting;
      restoreClock?.();
      await app.stop();
      await pool.query(`DROP TABLE IF EXISTS "${name}"`);
      await pool.end();
    }
  },
);

it(
  'PostgreSQL native SERIALIZABLE work serves one 200 and one 409; FK, NOT NULL, length and lock timeout are classified',
  { skip: skipLivePg },
  async () => {
    const { varchar } = await import('drizzle-orm/pg-core');
    const { getDrizzleTransaction } = await import('../../src/index.ts');
    const { errorHandler } = await import('@setu-ts/exceptions');
    const pool = new Pool({ connectionString: livePgUrl!, max: 5 });
    const name = `condition_${crypto.randomUUID().replaceAll('-', '')}`;
    const parent = `${name}_parent`;
    const table = pgTable(name, {
      id: text('id').primaryKey(),
      parentId: text('parent_id'),
      label: varchar('label', { length: 8 }).notNull(),
    });
    const native = nodePostgresDrizzle(pool);
    const configured = createDrizzleDatabase(native, (db, work) =>
      db.transaction(work, { isolationLevel: 'serializable' }),
    );
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: { drizzleInstance: configured, drizzleTables: { Record: table } },
        }),
      ],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: false }));
    const bothRead = Promise.withResolvers<void>();
    let readers = 0;
    app.router.post('/serial', async (ctx) => {
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await db.transaction(async (uow) => {
        const tx = getDrizzleTransaction(uow, configured);
        await tx.select().from(table).where(eq(table.id, 'lock'));
        if (++readers === 2) bothRead.resolve();
        await bothRead.promise;
        await tx.update(table).set({ label: 'serial' }).where(eq(table.id, 'lock'));
      });
      return ctx.response.json({ applied: true });
    });
    try {
      await pool.query(`CREATE TABLE "${parent}" (id text PRIMARY KEY)`);
      await pool.query(
        `CREATE TABLE "${name}" (id text PRIMARY KEY, parent_id text REFERENCES "${parent}"(id), label varchar(8) NOT NULL)`,
      );
      await app.start();
      const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await postgresConditionCells(
        db,
        pool,
        `"${name}"`,
        'Record',
        { id: 'lock', label: 'before' },
        { id: 'long', label: '1234567890123456' },
        () =>
          db.transaction(async (uow) => {
            const tx = getDrizzleTransaction(uow, configured);
            await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
            await tx.insert(table).values({ id: 'rolled', label: 'before' });
            await tx.update(table).set({ label: 'after' }).where(eq(table.id, 'lock'));
          }),
      );
      const responses = await Promise.all([
        app.inject({ method: 'POST', url: '/serial' }),
        app.inject({ method: 'POST', url: '/serial' }),
      ]);
      expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(responses.find((r) => r.statusCode === 409)!.json()).toMatchObject({
        type: 'https://setu-ts.dev/errors/write-conflict',
      });
      expect(await db.getRepository('Record').findById('lock')).toMatchObject({ label: 'serial' });
    } finally {
      await app.stop();
      await pool.query(`DROP TABLE IF EXISTS "${name}"`);
      await pool.query(`DROP TABLE IF EXISTS "${parent}"`);
      await pool.end();
    }
  },
);

it('node:sqlite FK and NOT NULL anchors reach 409 and 400', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(
    'PRAGMA foreign_keys = ON; CREATE TABLE parent (id text PRIMARY KEY); CREATE TABLE child (id text PRIMARY KEY, parent_id text REFERENCES parent(id), label text NOT NULL)',
  );
  const adapter = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    isReady: () => true,
    beginTransaction: () => Promise.reject(new Error('unused')),
    createDataSource: () => {
      throw new Error('unused');
    },
    rawQuery: <T>(query: string): Promise<T[]> => {
      try {
        sqlite.exec(query);
        return Promise.resolve([]);
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
  const db = new DatabaseService(
    adapter,
    () => {
      throw new Error('unused');
    },
    'drizzle',
  );
  try {
    for (const [query, status, slug] of [
      ["INSERT INTO child VALUES ('fk', 'missing', 'ok')", 409, 'foreign-key-violation'],
      ["INSERT INTO child VALUES ('null', NULL, NULL)", 400, 'not-null-violation'],
    ] as const) {
      const error = await db.query(query).catch((value: unknown) => value);
      expect(httpStatusHintOf(error)?.status).toBe(status);
      expect(httpStatusHintOf(error)?.problem?.type).toBe(`https://setu-ts.dev/errors/${slug}`);
    }
    expect(sqlite.prepare('SELECT count(*) AS count FROM child').get()).toMatchObject({ count: 0 });
  } finally {
    sqlite.close();
  }
});

/** The one-row table the two live cases drive. Dropped on teardown. */
const pgAccounts = pgTable('x90f_classified_accounts', {
  id: text('id').primaryKey(),
  balance: integer('balance').notNull(),
});

/**
 * A primary key AND a secondary unique column, for the duplicate-key cases.
 * The table name is unique per run, so the case never adopts, empties or drops
 * a pre-existing table in whatever database `POSTGRES_URL` names.
 */
const pgMembersTable = `dupkey_members_${crypto.randomUUID().replaceAll('-', '')}`;
const pgMembers = pgTable(pgMembersTable, {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
});

describe('DrizzleAdapter over live PostgreSQL — duplicate keys', () => {
  it(
    'M105 conditional writes persist matches and leave misses unchanged, including in transactions',
    { skip: skipLivePg },
    async () => {
      const tableName = `m105_${crypto.randomUUID().replaceAll('-', '')}`;
      const table = pgTable(tableName, {
        id: text('id').primaryKey(),
        name: text('name'),
        role: text('role'),
      });
      const pool = new Pool({ connectionString: livePgUrl! });
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (db, work) =>
          db.transaction(work),
        ),
        drizzleTables: { Row: table },
      });
      await pool.query(`CREATE TABLE "${tableName}" (id text primary key, name text, role text)`);
      await adapter.connect();
      try {
        await conditionalContract(
          adapter.createDataSource('Row'),
          'a',
          'missing',
          { id: 'a', role: 'owner', name: 'old' },
          { role: 'owner' },
          { name: 'new' },
        );
        const tx = await adapter.beginTransaction();
        try {
          await conditionalContract(
            tx.createDataSource('Row'),
            'tx',
            'missing',
            { id: 'tx', role: 'owner', name: 'old' },
            { role: 'owner' },
            { name: 'new' },
          );
          await tx.commit();
        } catch (error) {
          await tx.rollback();
          throw error;
        }
      } finally {
        await adapter.disconnect();
        await pool.query(`DROP TABLE "${tableName}"`);
        await pool.end();
      }
    },
  );
  it(
    'a duplicate primary key or unique column reaches the caller as DuplicateKeyError',
    {
      skip: skipLivePg,
    },
    async () => {
      const pool = new Pool({ connectionString: livePgUrl!, max: 2 });
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (database, work) =>
          database.transaction(work),
        ),
        drizzleTables: { Member: pgMembers },
      });
      await adapter.connect();
      const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'drizzle');
      // No IF NOT EXISTS and no DELETE: the name is fresh, so creating it fails
      // loudly rather than adopting someone else's table.
      await pool.query(
        `CREATE TABLE "${pgMembersTable}" (id text primary key, email text not null unique)`,
      );
      try {
        const repo = service.getRepository('Member');
        await repo.create({ id: 'm1', email: 'ada@example.com' });

        for (const duplicate of [
          { id: 'm1', email: 'eve@example.com' },
          {
            id: 'm2',
            email: 'ada@example.com',
          },
        ]) {
          const refusal = await repo.create(duplicate).catch((e: unknown) => e);
          expect(refusal).toBeInstanceOf(DuplicateKeyError);
          expect((refusal as DuplicateKeyError).entity).toBe('Member');
          // SQLSTATE 23505 stays reachable through `cause` for the log.
          let cursor: unknown = (refusal as Error).cause;
          let sawUniqueViolation = false;
          for (let depth = 0; depth < 6 && cursor !== undefined && cursor !== null; depth++) {
            if ((cursor as { code?: unknown }).code === '23505') sawUniqueViolation = true;
            cursor = (cursor as { cause?: unknown }).cause;
          }
          expect(sawUniqueViolation).toBe(true);
        }
        expect(await repo.count()).toBe(1);
      } finally {
        await pool.query(`DROP TABLE IF EXISTS "${pgMembersTable}"`);
        await pool.end();
        await adapter.disconnect();
      }
    },
  );
});

describe('DrizzleAdapter over live PostgreSQL — classified statuses (X38-1/X35-2)', () => {
  it(
    'a real SERIALIZABLE conflict reaches the caller as SerializationConflictError',
    {
      skip: skipLivePg,
    },
    async () => {
      const pool = new Pool({ connectionString: livePgUrl!, max: 5 });
      const db = nodePostgresDrizzle(pool);
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(db, (database, work) =>
          database.transaction(work, { isolationLevel: 'serializable' }),
        ),
        drizzleTables: { Account: pgAccounts },
      });
      await adapter.connect();
      const service = new DatabaseService(
        adapter,
        (entity) => adapter.createDataSource(entity),
        'drizzle',
      );
      await pool.query(
        'CREATE TABLE IF NOT EXISTS x90f_classified_accounts (id text primary key, balance integer not null)',
      );
      await pool.query('DELETE FROM x90f_classified_accounts');
      await pool.query("INSERT INTO x90f_classified_accounts (id, balance) VALUES ('a1', 100)");

      try {
        // Both transactions READ the row before either WRITES, so under
        // SERIALIZABLE the second write answers SQLSTATE 40001 — the canonical
        // machine-readable "this did not happen, run it again".
        const firstRead = Promise.withResolvers<void>();
        const secondRead = Promise.withResolvers<void>();
        const releaseWrites = Promise.withResolvers<void>();
        let readers = 0;
        const conflict = (): Promise<unknown> =>
          service.transaction(async (uow) => {
            const repo = uow.getRepository('Account');
            const row = await repo.findById('a1');
            readers += 1;
            if (readers === 1) firstRead.resolve();
            if (readers === 2) secondRead.resolve();
            await releaseWrites.promise;
            await repo.update('a1', { balance: (row as { balance: number }).balance - 1 });
          });

        const first = conflict();
        await firstRead.promise;
        const second = conflict();
        await secondRead.promise;
        releaseWrites.resolve();
        const results = await Promise.allSettled([first, second]);

        const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(rejected.length).toBe(1);
        const error = rejected[0].reason;
        expect(error).toBeInstanceOf(SerializationConflictError);
        expect((error as Error).name).toBe('SerializationConflictError');

        // The driver diagnostic survives the wrap — M90j's operator-facing work
        // depends on the SQLSTATE staying reachable through `cause`.
        let cursor: unknown = (error as { cause?: unknown }).cause;
        let sawSqlstate40 = false;
        for (let depth = 0; depth < 6 && cursor !== undefined && cursor !== null; depth++) {
          const code = (cursor as { code?: unknown }).code;
          if (code === '40001' || code === '40P01') sawSqlstate40 = true;
          cursor = (cursor as { cause?: unknown }).cause;
        }
        expect(sawSqlstate40).toBe(true);
      } finally {
        await pool.query('DROP TABLE IF EXISTS x90f_classified_accounts');
        await pool.end();
        await adapter.disconnect();
      }
    },
  );

  it('an exhausted pool answers DatabaseUnavailableError', { skip: skipLivePg }, async () => {
    // X35-2: the application owns the pool, so the case is produced by a
    // bounded `connectionTimeoutMillis` exhausted by a held connection — the
    // exact shape a saturated deployment presents.
    const pool = new Pool({
      connectionString: livePgUrl!,
      max: 1,
      connectionTimeoutMillis: 300,
    });
    const holder = await pool.connect();
    let adapter: DrizzleAdapter | undefined;
    try {
      const db = nodePostgresDrizzle(pool);
      adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(db, (database, work) => database.transaction(work)),
        drizzleTables: { Account: pgAccounts },
      });
      await adapter.connect();
      const service = new DatabaseService(
        adapter,
        (entity) => adapter!.createDataSource(entity),
        'drizzle',
      );

      const error = await service
        .getRepository('Account')
        .findAll({})
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(DatabaseUnavailableError);
      expect((error as Error).name).toBe('DatabaseUnavailableError');
      // The pool's own timeout text reaches the log (the cause), never the
      // caller-facing sentence (the hint's fixed detail).
      expect((error as { cause?: unknown }).cause).toBeDefined();
    } finally {
      holder.release();
      await pool.end();
      await adapter?.disconnect();
    }
  });

  /**
   * Boots a plugin app over a 3-connection pool and, when `serveFirst` is
   * set, completes one repository read through it; then holds every
   * connection and queues a caller behind them.
   */
  async function saturatedPoolApp(serveFirst: boolean) {
    const pool = new Pool({ connectionString: livePgUrl!, max: 3 });
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (database, work) =>
              database.transaction(work),
            ),
            drizzleTables: { Account: pgAccounts },
            poolStats: () => ({
              total: pool.totalCount,
              idle: pool.idleCount,
              waiting: pool.waitingCount,
            }),
          },
        }),
        HealthPlugin({ details: true }),
      ],
    });
    await app.start();
    if (serveFirst) {
      await app.services.get<IDatabaseService>(CAPABILITIES.DATABASE).query('SELECT 1');
    }
    const holders = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
    const waiter = pool.connect();
    return {
      app,
      pool,
      async read() {
        const health = (
          await app.inject({ method: 'GET', url: 'http://localhost/health' })
        ).json() as {
          checks?: Record<string, { status: string; data?: { reachable?: unknown } }>;
        };
        const ready = (await app.inject({ method: 'GET', url: 'http://localhost/ready' }))
          .statusCode;
        return { database: health.checks?.['database'], ready };
      },
      async stop() {
        for (const holder of holders) holder.release();
        (await waiter).release();
        await app.stop();
        await pool.end();
      },
    };
  }

  it(
    'a saturated real pool still completing queries keeps /ready at 200 (M101a V8-3)',
    {
      skip: skipLivePg,
    },
    async () => {
      // Every connection held and a caller queued behind them: the shape that
      // used to queue the probe too, time it out at the 2 s bound and fail
      // `/ready` on a replica that was merely busy.
      const booted = await saturatedPoolApp(true);
      try {
        expect(booted.pool.waitingCount).toBeGreaterThan(0);
        const { database, ready } = await booted.read();
        expect(database?.status).toBe('up');
        expect(database?.data?.reachable).toBe('unknown');
        expect(ready).toBe(200);
      } finally {
        await booted.stop();
      }
    },
  );

  it(
    'a full real pool that has completed no query reads degraded (M101a V8-3)',
    {
      skip: skipLivePg,
    },
    async () => {
      // The same capacity snapshot a hung database presents: nothing finishes,
      // so the indicator must not call it saturation.
      const booted = await saturatedPoolApp(false);
      try {
        const { database, ready } = await booted.read();
        expect(database?.status).toBe('degraded');
        expect(ready).toBe(503);
      } finally {
        await booted.stop();
      }
    },
  );
});

describe('M113g real PostgreSQL identity and mapping refusals', () => {
  for (const anchor of [
    'Query read timeout',
    'timeout exceeded when trying to connect',
    'Connection terminated due to connection timeout',
    'UNIQUE constraint failed',
    'UNIQUE constraint failed: t.id',
    'D1_ERROR: UNIQUE constraint failed: t.id',
  ]) {
    it(
      `an integer insert of ${anchor} is not a timeout, outage, or duplicate`,
      { skip: skipLivePg },
      async () => {
        const pool = new Pool({ connectionString: livePgUrl! });
        const tableName = `m113g_input_${crypto.randomUUID().replaceAll('-', '')}`;
        const table = pgTable(tableName, { id: text('id').primaryKey(), value: integer('value') });
        const database = nodePostgresDrizzle(pool);
        const adapter = new DrizzleAdapter({
          drizzleInstance: createDrizzleDatabase(database, (db, work) => db.transaction(work)),
          drizzleTables: { Number: table },
        });
        try {
          await pool.query(`CREATE TABLE "${tableName}" (id text primary key, value integer)`);
          await adapter.connect();
          const service = new DatabaseService(
            adapter,
            (entity) => adapter.createDataSource(entity),
            'drizzle',
          );
          const repo = service.getRepository('Number');
          const error: unknown = await repo.create({ id: 'invalid', value: anchor }).then(
            () => null,
            (error: unknown) => error,
          );
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(DatabaseTimeoutError);
          expect(error).not.toBeInstanceOf(DatabaseUnavailableError);
          expect(error).not.toBeInstanceOf(DuplicateKeyError);
          expect(error).toHaveProperty('name', 'InvalidFieldValueError');
          expect(((error as Error).cause as Error).cause).toMatchObject({ code: '22P02' });
          expect(await repo.findById('invalid')).toBeNull();
          await repo.create({ id: 'valid', value: 42 });
          expect(await repo.findById('valid')).toEqual({ id: 'valid', value: 42 });
        } finally {
          await pool.query(`DROP TABLE IF EXISTS "${tableName}"`);
          await pool.end();
          await adapter.disconnect();
        }
      },
    );
  }
  it(
    'answers a well-formed cursor carrying a mistyped sort value with InvalidCursorError',
    { skip: skipLivePg },
    async () => {
      const pool = new Pool({ connectionString: livePgUrl! });
      const tableName = `m113g_cursor_${crypto.randomUUID().replaceAll('-', '')}`;
      const table = pgTable(tableName, { id: text('id').primaryKey(), value: integer('value') });
      const database = nodePostgresDrizzle(pool);
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(database, (db, work) => db.transaction(work)),
        drizzleTables: { Number: table },
      });
      try {
        await pool.query(`CREATE TABLE "${tableName}" (id text primary key, value integer)`);
        await pool.query(`INSERT INTO "${tableName}" VALUES ('a', 1), ('b', 2), ('c', 3)`);
        await adapter.connect();
        const service = new DatabaseService(
          adapter,
          (entity) => adapter.createDataSource(entity),
          'drizzle',
        );
        const repo = service.getRepository('Number');
        const orderBy = { value: 'asc' as const };
        const forged = encodeCursor({
          orderedValues: ['private-not-a-number'],
          keyValues: ['a'],
          sortFingerprint: sortFingerprint(orderBy, { entity: 'Number', keyColumns: ['id'] }),
        });
        const error: unknown = await repo.findPage({ orderBy, limit: 2, cursor: forged }).then(
          () => null,
          (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(InvalidCursorError);
        expect((error as Error).message).not.toContain('private-not-a-number');
        // Control: the genuine cursor the first page mints still walks on.
        const first = await repo.findPage({ orderBy, limit: 2 });
        expect(first.rows.map((row) => (row as { id: string }).id)).toEqual(['a', 'b']);
        const second = await repo.findPage({ orderBy, limit: 2, cursor: first.nextCursor! });
        expect(second.rows.map((row) => (row as { id: string }).id)).toEqual(['c']);
      } finally {
        await pool.query(`DROP TABLE IF EXISTS "${tableName}"`);
        await pool.end();
        await adapter.disconnect();
      }
    },
  );
  it('refuses a changed key and leaves the stored row unmoved', { skip: skipLivePg }, async () => {
    const pool = new Pool({ connectionString: livePgUrl! });
    const tableName = `m113g_keys_${crypto.randomUUID().replaceAll('-', '')}`;
    const table = pgTable(tableName, { id: text('id').primaryKey(), name: text('name') });
    const database = nodePostgresDrizzle(pool);
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(database, (db, work) => db.transaction(work)),
      drizzleTables: { User: table },
    });
    try {
      await pool.query(`CREATE TABLE "${tableName}" (id text primary key, name text)`);
      await adapter.connect();
      const service = new DatabaseService(
        adapter,
        (entity) => adapter.createDataSource(entity),
        'drizzle',
      );
      const repo = service.getRepository<Record<string, unknown>>('User');
      await repo.create({ id: 'old', name: 'before' });
      await expect(repo.update('old', { id: 'new', name: 'after' })).rejects.toBeInstanceOf(
        PrimaryKeyChangeError,
      );
      await expect(
        repo.updateWhere!('old', { name: 'before' }, { id: 'new' }),
      ).rejects.toBeInstanceOf(PrimaryKeyChangeError);
      await service.transaction(async (uow) => {
        await expect(uow.getRepository('User').update('old', { id: 'new' })).rejects.toBeInstanceOf(
          PrimaryKeyChangeError,
        );
      });
      expect(await service.getRepository('User').findById('old')).toEqual({
        id: 'old',
        name: 'before',
      });
      expect(await repo.findById('new')).toBeNull();
    } finally {
      await pool.query(`DROP TABLE IF EXISTS "${tableName}"`);
      await pool.end();
    }
  });
  it(
    'refuses a non-id table eagerly and serves it with a primaryKey override',
    { skip: skipLivePg },
    async () => {
      const pool = new Pool({ connectionString: livePgUrl! });
      const tableName = `m113g_mapping_${crypto.randomUUID().replaceAll('-', '')}`;
      const table = pgTable(tableName, {
        userKey: text('user_key').primaryKey(),
        name: text('name'),
      });
      const database = nodePostgresDrizzle(pool);
      const configured = createDrizzleDatabase(database, (db, work) => db.transaction(work));
      const broken = new DrizzleAdapter({
        drizzleInstance: configured,
        drizzleTables: { User: table },
      });
      const mappedOptions: DrizzleAdapterOptions = {
        drizzleInstance: configured,
        drizzleTables: { User: table },
        entities: { User: { primaryKey: 'userKey' } },
      };
      const adapter = new DrizzleAdapter(mappedOptions);
      try {
        await pool.query(`CREATE TABLE "${tableName}" (user_key text primary key, name text)`);
        await broken.connect();
        const service = new DatabaseService(
          broken,
          (entity) => broken.createDataSource(entity),
          'drizzle',
        );
        expect(() => service.getRepository('User')).toThrow(
          'has no column "id" for its primary key',
        );
        await adapter.connect();
        const mapped = new DatabaseService(
          adapter,
          (entity) => adapter.createDataSource(entity),
          'drizzle',
        ).getRepository('User');
        await mapped.create({ userKey: 'u', name: 'before' });
        await mapped.update('u', { name: 'after' });
        expect(await mapped.findById('u')).toEqual({ userKey: 'u', name: 'after' });
      } finally {
        await pool.query(`DROP TABLE IF EXISTS "${tableName}"`);
        await pool.end();
      }
    },
  );
});

describe('M119e live PostgreSQL tenant and pool contract', () => {
  it(
    'resolves tenant_id to tenantId for stamp, reads and conditional writes',
    { skip: skipLivePg },
    async () => {
      const { DatabaseTenantDataStore } = await import('../../src/index.ts');
      const pool = new Pool({ connectionString: livePgUrl! });
      const name = `m119e_tenant_${crypto.randomUUID().replaceAll('-', '')}`;
      const table = pgTable(name, {
        id: text('id').primaryKey(),
        tenantId: text('tenant_id'),
        name: text('name'),
      });
      const db = nodePostgresDrizzle(pool);
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(db, (database, work) => database.transaction(work)),
        drizzleTables: { User: table },
      });
      try {
        await pool.query(`CREATE TABLE "${name}" (id text PRIMARY KEY, tenant_id text, name text)`);
        await adapter.connect();
        const service = new DatabaseService(
          adapter,
          (entity) => adapter.createDataSource(entity),
          'drizzle',
        );
        const store = new DatabaseTenantDataStore(service);
        await store.create('a', 'User', { id: '1', tenantId: 'b', name: 'before' });
        expect(await store.findById('a', 'User', '1')).toEqual({
          id: '1',
          tenantId: 'a',
          name: 'before',
        });
        expect(await store.findById('b', 'User', '1')).toBeNull();
        expect(await store.find('b', 'User', {})).toEqual([]);
        expect(await store.findAll('a', 'User')).toHaveLength(1);
        await expect(store.create('a', 'User', { id: '2', tenant_id: 'b' })).rejects.toThrow(
          'has no payload field',
        );
        expect(await service.getRepository('User').findById('2')).toBeNull();
        expect(await store.update('b', 'User', '1', { name: 'foreign' })).toBeNull();
        expect(await store.delete('b', 'User', '1')).toBe(false);
        await store.update('a', 'User', '1', { name: 'after', tenantId: 'b' });
        expect(await store.findById('a', 'User', '1')).toEqual({
          id: '1',
          tenantId: 'a',
          name: 'after',
        });
        expect(await store.delete('a', 'User', '1')).toBe(true);
        expect(await store.findById('a', 'User', '1')).toBeNull();
      } finally {
        await adapter.disconnect();
        await pool.query(`DROP TABLE IF EXISTS "${name}"`);
        await pool.end();
      }
    },
  );
  /**
   * Boots a plugin app over its own pool and a fresh one-row table, so the
   * listener is attached by `register()` exactly as in production. The
   * application name lets the control pool terminate only this app's
   * connections.
   */
  async function x94App(applicationName: string) {
    const table = `x94_accounts_${crypto.randomUUID().replaceAll('-', '')}`;
    const accounts = pgTable(table, {
      id: text('id').primaryKey(),
      balance: integer('balance').notNull(),
    });
    const control = new Pool({ connectionString: livePgUrl! });
    await control.query(`CREATE TABLE "${table}" (id text PRIMARY KEY, balance integer NOT NULL)`);
    await control.query(`INSERT INTO "${table}" VALUES ('a', 10)`);
    const pool = new Pool({
      connectionString: livePgUrl!,
      max: 2,
      application_name: applicationName,
    });
    const configured = createDrizzleDatabase(nodePostgresDrizzle(pool), (database, work) =>
      database.transaction(work),
    );
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({
          type: 'drizzle',
          options: { drizzleInstance: configured, drizzleTables: { Account: accounts } },
        }),
      ],
    });
    await app.start();
    return {
      db: app.services.get<IDatabaseService>(CAPABILITIES.DATABASE),
      table,
      pool,
      control,
      balance: async () =>
        (await control.query(`SELECT balance FROM "${table}" WHERE id = 'a'`)).rows,
      terminate: (state: string) =>
        control.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity ' +
            'WHERE application_name = $1 AND state = $2',
          [applicationName, state],
        ),
      async stop() {
        await app.stop();
        await pool.end();
        await control.query(`DROP TABLE IF EXISTS "${table}"`);
        await control.end();
      },
    };
  }

  it(
    'X94-1: a backend killed during an open Drizzle transaction answers 503 and the process lives',
    { skip: skipLivePg },
    async () => {
      const fixture = await x94App('x94_idle_in_tx');
      try {
        let opened!: () => void;
        const isOpen = new Promise<void>((resolve) => (opened = resolve));
        let resume!: () => void;
        const held = new Promise<void>((resolve) => (resume = resolve));
        const outcome = fixture.db
          .transaction(async (uow) => {
            const repo = uow.getRepository<{ id: string; balance: number }>('Account');
            await repo.update('a', { balance: 9 });
            opened();
            await held;
            await repo.update('a', { balance: 8 });
          })
          .then(
            () => 'committed',
            (error: unknown) => error,
          );
        await isOpen;
        // The transaction's client is idle in transaction: before the fix
        // its `'error'` event had no listener and exited the process here.
        expect((await fixture.terminate('idle in transaction')).rowCount).toBe(1);
        await new Promise((resolve) => setTimeout(resolve, 300));
        resume();
        const error = await outcome;
        expect(error).toBeInstanceOf(DatabaseUnavailableError);
        expect(httpStatusHintOf(error)?.status).toBe(503);
        expect(await fixture.balance()).toEqual([{ balance: 10 }]);
        expect((await fixture.pool.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
      } finally {
        await fixture.stop();
      }
    },
  );

  it(
    'X94-1/X94-2: a repository statement killed in flight answers 503 (57P01) and the process lives',
    { skip: skipLivePg },
    async () => {
      const fixture = await x94App('x94_in_flight');
      const locker = await fixture.control.connect();
      try {
        await locker.query('BEGIN');
        await locker.query(`LOCK TABLE "${fixture.table}" IN ACCESS EXCLUSIVE MODE`);
        const outcome = fixture.db
          .transaction(async (uow) => {
            // Blocks on the lock, so the statement is in flight when killed.
            await uow.getRepository<{ id: string; balance: number }>('Account').findById('a');
          })
          .then(
            () => 'committed',
            (error: unknown) => error,
          );
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect((await fixture.terminate('active')).rowCount).toBe(1);
        const error = await outcome;
        expect(error).toBeInstanceOf(DatabaseUnavailableError);
        expect(httpStatusHintOf(error)?.status).toBe(503);
        await locker.query('ROLLBACK');
        expect((await fixture.pool.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
      } finally {
        locker.release();
        await fixture.stop();
      }
    },
  );

  it(
    'pins the closed-client anchor: a statement on an ended pg client answers 503',
    {
      skip: skipLivePg,
    },
    async () => {
      const fixture = await x94App('x94_closed');
      try {
        const client = await fixture.pool.connect();
        const ended = new Promise<void>((resolve) => client.once('end', () => resolve()));
        await client.end();
        await ended;
        const error = await client.query('SELECT 1').then(
          () => 'answered',
          (thrown: unknown) => thrown,
        );
        expect(classifyDriverError(error, 'drizzle')).toBe('unavailable');
        client.release(true);
      } finally {
        await fixture.stop();
      }
    },
  );

  it('reports a real idle-client termination once and survives', { skip: skipLivePg }, async () => {
    const { attachPoolErrorListener } = await import('@setu-ts/common');
    const pool = new Pool({ connectionString: livePgUrl!, max: 1, idleTimeoutMillis: 0 });
    const control = new Pool({ connectionString: livePgUrl! });
    const db = nodePostgresDrizzle(pool);
    const logs: { message: string; meta: Record<string, unknown> }[] = [];
    let reported: (() => void) | undefined;
    const event = new Promise<void>((resolve) => {
      reported = resolve;
    });
    try {
      expect(
        attachPoolErrorListener(db, (message, meta) => {
          logs.push({ message, meta });
          reported!();
        }),
      ).toBe(true);
      const client = await pool.connect();
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      client.release();
      expect(pool.idleCount).toBe(1);
      await control.query('SELECT pg_terminate_backend($1)', [pid]);
      await event;
      expect(logs).toHaveLength(1);
      expect(logs[0]!.message).toBe('Database pool reported an idle-connection error');
      expect(JSON.stringify(logs)).not.toContain('probe');
      expect(JSON.stringify(logs)).not.toContain('postgresql:');
      expect((await pool.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
    } finally {
      await pool.end();
      await control.end();
    }
  });
});

it(
  'M119e serves real UUID and integer refusals as one warn each, with a 500 error control',
  { skip: skipLivePg },
  async () => {
    const { uuid } = await import('drizzle-orm/pg-core');
    const { errorHandler } = await import('@setu-ts/exceptions');
    const { RecordingLogger } =
      await import('../../../logger-plugin/test/fixtures/recording-logger.ts');
    const pool = new Pool({ connectionString: livePgUrl! });
    const name = `m119e_value_${crypto.randomUUID().replaceAll('-', '')}`;
    const table = pgTable(name, { id: uuid('id').primaryKey(), age: integer('age') });
    const database = nodePostgresDrizzle(pool);
    const logger = new RecordingLogger();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'logger',
          version: '1.0.0',
          provides: [CAPABILITIES.LOGGER],
          register(ctx) {
            ctx.services.register(CAPABILITIES.LOGGER, logger);
          },
        },
        DatabasePlugin({
          type: 'drizzle',
          options: {
            drizzleInstance: createDrizzleDatabase(database, (db, work) => db.transaction(work)),
            drizzleTables: { User: table },
          },
        }),
      ],
    });
    app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0 });
    app.router.get('/bad-key', async (ctx) =>
      ctx.response.json(
        await ctx.services
          .get<IDatabaseService>(CAPABILITIES.DATABASE)
          .getRepository('User')
          .findById('private-canary-key'),
      ),
    );
    app.router.post('/bad-value', async (ctx) =>
      ctx.response.json(
        await ctx.services
          .get<IDatabaseService>(CAPABILITIES.DATABASE)
          .getRepository('User')
          .create({ id: crypto.randomUUID(), age: 'private-canary-value' }),
      ),
    );
    app.router.get('/server-fault', () => {
      throw new Error('server fault');
    });
    try {
      await pool.query(`CREATE TABLE "${name}" (id uuid PRIMARY KEY, age integer)`);
      await app.start();
      for (const [method, url] of [
        ['GET', '/bad-key'],
        ['POST', '/bad-value'],
      ] as const) {
        logger.calls.length = 0;
        const response = await app.inject({ method, url });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({
          type: 'https://setu-ts.dev/errors/invalid-field-value',
          title: 'Invalid Field Value',
          status: 400,
          detail: 'A supplied value does not fit the type of its field.',
          instance: url,
        });
        expect(logger.calls).toHaveLength(1);
        expect(logger.calls[0]!.level).toBe('warn');
        expect(JSON.stringify(logger.calls)).not.toContain('private-canary');
      }
      logger.calls.length = 0;
      expect((await app.inject({ method: 'GET', url: '/server-fault' })).statusCode).toBe(500);
      expect(logger.calls).toHaveLength(1);
      expect(logger.calls[0]!.level).toBe('error');
    } finally {
      await app.stop();
      await pool.query(`DROP TABLE IF EXISTS "${name}"`);
      await pool.end();
    }
  },
);

describe('DrizzleAdapter over live PostgreSQL — M139f V8-3 acquire timeout', () => {
  it(
    'a probe behind a full pool rejects with the acquire anchor, leaves waiting at 0, and sets the flag',
    { skip: skipLivePg },
    async () => {
      const pool = new Pool({ connectionString: livePgUrl!, max: 1, connectionTimeoutMillis: 500 });
      const options: DrizzleAdapterOptions = {
        drizzleInstance: createDrizzleDatabase(nodePostgresDrizzle(pool), (database, work) =>
          database.transaction(work),
        ),
        drizzleTables: { Account: pgAccounts },
        poolStats: () => ({
          total: pool.totalCount,
          idle: pool.idleCount,
          waiting: pool.waitingCount,
        }),
      };
      const adapter = new DrizzleAdapter(options);
      await adapter.connect();
      const held = await pool.connect();
      try {
        const error: unknown = await adapter.isHealthy!().then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        // The real driver's text, wherever Drizzle puts it on the chain.
        expect(describeError(error)).toContain('timeout exceeded when trying to connect');
        // The premise of the fix: pg-pool removed the waiter before rejecting,
        // so the counters alone no longer show saturation.
        expect(pool.waitingCount).toBe(0);
        expect(pool.idleCount).toBe(0);
        expect(probeHitAcquireTimeout(adapter)).toBe(true);
      } finally {
        held.release();
        await adapter.disconnect();
        await pool.end();
      }
    },
  );
});
