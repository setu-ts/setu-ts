import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaPg } from '@prisma/adapter-pg';
import { sql } from 'drizzle-orm';
import { datetime, int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { drizzle as mysqlDrizzle } from 'drizzle-orm/mysql2';
import { drizzle as pgDrizzle } from 'drizzle-orm/node-postgres';
import { integer, pgSchema, text, timestamp } from 'drizzle-orm/pg-core';
import { integer as sqliteInteger, sqliteTable, text as sqliteText } from 'drizzle-orm/sqlite-core';
import { drizzle as sqliteDrizzle } from 'drizzle-orm/sqlite-proxy';
import { createConnection, createPool } from 'mysql2/promise';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import type { IDatabaseAdapter } from '@setu-ts/common';
import { D1Adapter } from '../../../cloudflare-plugin/src/database/d1-adapter.ts';
import { SqliteD1 } from '../../../cloudflare-plugin/test/d1-fakes.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';
import {
  CheckConstraintViolationError,
  DatabaseService,
  DatabaseTimeoutError,
  DrizzleAdapter,
  PrismaAdapter,
  TransactionRollbackOnlyError,
  type IUnitOfWork,
} from '../../src/index.ts';
import { createDrizzleDatabase, getDrizzleTransaction } from '../../src/query/drizzle-query.ts';
import { runTransactionStatement } from '../../src/query/transaction-statement.ts';

const pgUrl = process.env['POSTGRES_URL'];
const mysqlUrl = process.env['MYSQL_URL'];
const entity = 'OutcomeProbe';
const seenAt = new Date('2026-12-25T00:00:00.000Z');
const timeoutSql =
  'WITH RECURSIVE digits AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM digits WHERE i < 128) ' +
  'SELECT SUM(a.i * b.i * c.i) AS value FROM digits a CROSS JOIN digits b CROSS JOIN digits c';

type Adapter = 'drizzle' | 'prisma';
type Dialect = 'postgresql' | 'mysql';
type Work = (fixture: ILiveOutcome) => Promise<void>;

interface ILiveOutcome {
  readonly adapter: IDatabaseAdapter;
  readonly service: DatabaseService;
  readonly statements: string[];
  readonly native?: (uow: IUnitOfWork, statement: string) => Promise<unknown>;
}

function databaseService(adapter: IDatabaseAdapter, type: Adapter | 'custom'): DatabaseService {
  return new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    type,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    createAsyncContext,
  );
}

async function runBackend(
  adapter: IDatabaseAdapter,
  type: Adapter,
  statements: string[],
  work: Work,
  native?: ILiveOutcome['native'],
): Promise<void> {
  const service = databaseService(adapter, type);
  try {
    await adapter.connect();
    await work({ adapter, service, statements, ...(native === undefined ? {} : { native }) });
  } finally {
    await service.close();
  }
}

interface ILivePrismaClient {
  $disconnect(): Promise<void>;
  $on(name: 'query', listener: (event: { query: string }) => void): void;
}

async function withPostgres(type: Adapter, work: Work): Promise<void> {
  const name = `dbqfixc_${crypto.randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ connectionString: pgUrl, max: 1 });
  const statements: string[] = [];
  try {
    await pool.query(`CREATE SCHEMA "${name}"`);
    await pool.query(`CREATE TABLE "${name}".outcome_probe (
      id text PRIMARY KEY, rank int NOT NULL CONSTRAINT positive_rank CHECK (rank > 0), seen timestamptz(3)
    )`);
    if (type === 'drizzle') {
      const native = pgDrizzle(pool, {
        logger: {
          logQuery: (text) => {
            statements.push(text);
          },
        },
      });
      const configured = createDrizzleDatabase(native, (db, run) => db.transaction(run));
      const table = pgSchema(name).table('outcome_probe', {
        id: text().primaryKey(),
        rank: integer().notNull(),
        seen: timestamp({ withTimezone: true, precision: 3 }),
      });
      const adapter = new DrizzleAdapter({
        drizzleInstance: configured,
        drizzleTables: { [entity]: table },
      });
      await runBackend(
        adapter,
        type,
        statements,
        work,
        async (uow, statement) =>
          await getDrizzleTransaction(uow, configured).execute(sql.raw(statement)),
      );
    } else {
      const module = new URL('../fixtures/prisma-client-generated/client.ts', import.meta.url).href;
      const { PrismaClient } = (await import(module)) as {
        PrismaClient: new (options: {
          adapter: PrismaPg;
          log: { emit: 'event'; level: 'query' }[];
        }) => ILivePrismaClient;
      };
      const client = new PrismaClient({
        adapter: new PrismaPg({ connectionString: pgUrl, max: 1 }, { schema: name }),
        log: [{ emit: 'event', level: 'query' }],
      });
      client.$on('query', ({ query }) => statements.push(query));
      const adapter = new PrismaAdapter({ prismaClient: client, provider: 'postgresql' });
      await runBackend(adapter, type, statements, work);
    }
  } finally {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    } finally {
      await pool.end();
    }
  }
}

async function withMysql(type: Adapter, work: Work): Promise<void> {
  const name = `dbqfixc_${crypto.randomUUID().replaceAll('-', '')}`;
  const url = new URL(mysqlUrl!);
  const options = {
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    allowPublicKeyRetrieval: true,
  };
  const admin = await createConnection(options);
  try {
    await admin.query(`CREATE DATABASE \`${name}\``);
    try {
      const pool = createPool({ ...options, database: name, connectionLimit: 1 });
      const statements: string[] = [];
      try {
        await pool.query(
          'CREATE TABLE outcome_probe (id varchar(191) PRIMARY KEY, `rank` int NOT NULL CHECK (`rank` > 0), seen datetime(3))',
        );
        if (type === 'drizzle') {
          const native = mysqlDrizzle(pool, {
            logger: {
              logQuery: (text) => {
                statements.push(text);
              },
            },
          });
          const configured = createDrizzleDatabase(native, (db, run) => db.transaction(run));
          const table = mysqlTable('outcome_probe', {
            id: varchar({ length: 191 }).primaryKey(),
            rank: int().notNull(),
            seen: datetime({ fsp: 3 }),
          });
          const adapter = new DrizzleAdapter({
            drizzleInstance: configured,
            drizzleTables: { [entity]: table },
          });
          await runBackend(adapter, type, statements, work);
        } else {
          const module = new URL(
            '../fixtures/prisma-client-generated-mysql/client.ts',
            import.meta.url,
          ).href;
          const { PrismaClient } = (await import(module)) as {
            PrismaClient: new (options: {
              adapter: PrismaMariaDb;
              log: { emit: 'event'; level: 'query' }[];
            }) => ILivePrismaClient;
          };
          const client = new PrismaClient({
            adapter: new PrismaMariaDb({ ...options, database: name, connectionLimit: 1 }),
            log: [{ emit: 'event', level: 'query' }],
          });
          client.$on('query', ({ query }) => statements.push(query));
          const adapter = new PrismaAdapter({ prismaClient: client, provider: 'mysql' });
          await runBackend(adapter, type, statements, work);
        }
      } finally {
        await pool.end();
      }
    } finally {
      await admin.query(`DROP DATABASE \`${name}\``);
    }
  } finally {
    await admin.end();
  }
}

async function nullReads(adapter: IDatabaseAdapter, seen: Date | string): Promise<void> {
  const source = adapter.createDataSource(entity);
  await source.create({ id: 'first', rank: 1, seen: null });
  await source.create({ id: 'second', rank: 1, seen });
  const where = { rank: 1, seen: null };
  const query = { where, limit: 5, orderBy: { id: 'asc' as const }, offset: 0, select: ['id'] };
  expect(await source.count(where)).toBe(1);
  expect(await source.findAll(query)).toEqual([{ id: 'first' }]);
  expect((await source.findPage!(query)).rows).toEqual([{ id: 'first' }]);
}

async function expectCheck(fail: Promise<unknown>): Promise<void> {
  const error: unknown = await fail.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(CheckConstraintViolationError);
  expect(httpStatusHintOf(error)).toMatchObject({
    status: 400,
    detail: 'The write did not satisfy a database check constraint.',
    problem: { type: 'https://setu-ts.dev/errors/check-violation' },
  });
}

async function expectAbort(result: Promise<unknown>): Promise<void> {
  const error: unknown = await result.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(TransactionRollbackOnlyError);
  expect(error).toHaveProperty('reason', 'failed-statement');
  expect((error as Error).cause).toBeUndefined();
  expect(httpStatusHintOf(error)).toBeUndefined();
}

for (const { dialect, url, withBackend } of [
  { dialect: 'postgresql', url: pgUrl, withBackend: withPostgres },
  { dialect: 'mysql', url: mysqlUrl, withBackend: withMysql },
] as const satisfies ReadonlyArray<{
  dialect: Dialect;
  url: string | undefined;
  withBackend: (type: Adapter, work: Work) => Promise<void>;
}>) {
  describe(`real ${dialect} database outcomes`, { skip: url === undefined }, () => {
    it('uses null equality in the Drizzle count, list and page', async () => {
      await withBackend('drizzle', async ({ adapter }) => {
        await nullReads(adapter, seenAt);
      });
    });

    for (const type of ['drizzle', 'prisma'] as const) {
      it(`${type} serves a fixed problem for a CHECK refusal`, async () => {
        await withBackend(type, async ({ service }) => {
          const repo = service.getRepository(entity);
          await expectCheck(repo.create({ id: 'private', rank: -1 }));
          expect(await repo.findById('private')).toBeNull();
        });
      });

      it(`${type} reports the outcome of a caught statement failure and releases the connection`, async () => {
        await withBackend(type, async ({ service, statements }) => {
          const result = service.transaction(async (uow) => {
            const repo = uow.getRepository(entity);
            await repo.create({ id: 'valid', rank: 1 });
            await expectCheck(repo.create({ id: 'invalid', rank: -1 }));
          });
          if (dialect === 'postgresql') await expectAbort(result);
          else await result;
          const probes = statements.filter((statement) => /^select 1$/i.test(statement.trim()));
          // Prisma emits no query event for a statement that fails, as this one does.
          expect(probes).toHaveLength(dialect === 'postgresql' && type === 'drizzle' ? 1 : 0);
          const outside = service.getRepository(entity);
          expect(await outside.findById('valid')).toEqual(
            dialect === 'postgresql' ? null : { id: 'valid', rank: 1, seen: null },
          );
          await outside.create({ id: 'reused', rank: 1 });
          expect(await outside.findById('reused')).toMatchObject({ id: 'reused' });
        });
      });

      it(`${type} commits clean work without an outcome probe and preserves the nested-failure reason`, async () => {
        await withBackend(type, async ({ service, statements }) => {
          const start = statements.length;
          await service.transaction(async (uow) => {
            await uow.getRepository(entity).create({ id: 'clean', rank: 1 });
          });
          expect(
            statements.slice(start).filter((statement) => /^select 1$/i.test(statement.trim())),
          ).toEqual([]);
          const error: unknown = await service
            .transaction(async (uow) => {
              await uow.getRepository(entity).create({ id: 'nested', rank: 1 });
              await service
                .transaction(() => Promise.reject(new Error('nested work failed')))
                .catch(() => {});
            })
            .catch((error: unknown) => error);
          expect(error).toBeInstanceOf(TransactionRollbackOnlyError);
          expect(error).toHaveProperty('reason', 'nested-failure');
          expect(await service.getRepository(entity).findById('nested')).toBeNull();
        });
      });

      // Only a Drizzle PostgreSQL transaction can run a raw statement.
      if (dialect === 'postgresql' && type === 'drizzle') {
        it(`${type} rolls back after a caught raw refusal and commits after savepoint recovery`, async () => {
          await withBackend(type, async ({ service }) => {
            await expectAbort(
              service.transaction(async (uow) => {
                await uow.getRepository(entity).create({ id: 'raw-aborted', rank: 1 });
                await expect(
                  runTransactionStatement(uow, 'SELECT * FROM missing_outcome_probe_table'),
                ).rejects.toThrow();
              }),
            );
            expect(await service.getRepository(entity).findById('raw-aborted')).toBeNull();
            await service.transaction(async (uow) => {
              const repo = uow.getRepository(entity);
              await repo.create({ id: 'before', rank: 1 });
              await runTransactionStatement(uow, 'SAVEPOINT check_recovery');
              await expectCheck(repo.create({ id: 'invalid', rank: -1 }));
              await runTransactionStatement(uow, 'ROLLBACK TO SAVEPOINT check_recovery');
              await repo.create({ id: 'after', rank: 1 });
            });
            expect(await service.getRepository(entity).findById('before')).toMatchObject({
              id: 'before',
            });
            expect(await service.getRepository(entity).findById('after')).toMatchObject({
              id: 'after',
            });
          });
        });
      }

      it(`${type} reports a backend statement timeout as bound`, async () => {
        await withBackend(type, async ({ service }) => {
          // Each pool has one connection, so the limit and the query share a session.
          const [limit, reset, slow] =
            dialect === 'postgresql'
              ? ['SET statement_timeout = 25', 'RESET statement_timeout', 'SELECT pg_sleep(0.3)']
              : [
                  'SET SESSION max_execution_time = 5',
                  'SET SESSION max_execution_time = DEFAULT',
                  timeoutSql,
                ];
          let failed: unknown;
          await service.query(limit);
          try {
            failed = await service.query(slow).catch((error: unknown) => error);
          } finally {
            await service.query(reset);
          }
          expect(failed).toBeInstanceOf(DatabaseTimeoutError);
          expect(failed).toHaveProperty('reason', 'bound');
          expect(httpStatusHintOf(failed)?.status).toBe(504);
        });
      });
    }

    if (dialect === 'postgresql') {
      it('checks the transaction after exposing the native Drizzle handle', async () => {
        await withBackend('drizzle', async ({ service, native }) => {
          await expectAbort(
            service.transaction(async (uow) => {
              await uow.getRepository(entity).create({ id: 'native', rank: 1 });
              await expect(
                native!(uow, 'SELECT * FROM missing_outcome_probe_table'),
              ).rejects.toThrow();
            }),
          );
          expect(await service.getRepository(entity).findById('native')).toBeNull();
        });
      });
    }
  });
}

const sqliteSchema =
  'CREATE TABLE outcome_probe (id text PRIMARY KEY, rank int NOT NULL CHECK (rank > 0), seen text)';

it('uses SQLite NULL equality and classifies a CHECK refusal', async () => {
  const engine = new DatabaseSync(':memory:');
  const native = sqliteDrizzle((statement, params, method) => {
    const prepared = engine.prepare(statement) as unknown as {
      run(...values: SQLInputValue[]): void;
      all(...values: SQLInputValue[]): unknown[];
      setReturnArrays(value: boolean): void;
    };
    if (method === 'run') {
      prepared.run(...params);
      return Promise.resolve({ rows: [] });
    }
    prepared.setReturnArrays(true);
    return Promise.resolve({ rows: prepared.all(...params) });
  });
  const table = sqliteTable('outcome_probe', {
    id: sqliteText().primaryKey(),
    rank: sqliteInteger().notNull(),
    seen: sqliteText(),
  });
  const adapter = new DrizzleAdapter({
    drizzleInstance: createDrizzleDatabase(native, (db, work) => db.transaction(work)),
    drizzleTables: { [entity]: table },
  });
  try {
    engine.exec(sqliteSchema);
    await runBackend(adapter, 'drizzle', [], async ({ service }) => {
      await nullReads(adapter, seenAt.toISOString());
      await expectCheck(service.getRepository(entity).create({ id: 'invalid', rank: -1 }));
    });
  } finally {
    engine.close();
  }
});

it('reports the D1 CHECK verdict at batch commit and leaves no partial writes', async () => {
  const sqlite = new SqliteD1(sqliteSchema);
  const adapter = new D1Adapter(sqlite, { tables: { [entity]: { table: 'outcome_probe' } } });
  const service = databaseService(adapter, 'custom');
  try {
    await adapter.connect();
    await expectCheck(service.getRepository(entity).create({ id: 'invalid', rank: -1 }));
    await expectCheck(
      service.transaction(async (uow) => {
        await uow.getRepository(entity).create({ id: 'valid', rank: 1 });
        await uow.getRepository(entity).create({ id: 'invalid', rank: -1 });
      }),
    );
    expect(sqlite.dump('outcome_probe')).toEqual([]);
  } finally {
    await service.close();
  }
});
