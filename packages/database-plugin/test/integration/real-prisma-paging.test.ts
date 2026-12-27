import { describe, expect, it } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { createConnection, createPool } from 'mysql2/promise';
import { Pool } from 'pg';
import { encodeCursor, InvalidCursorError, sortFingerprint } from '@setu-ts/common';
import type { IDataSource, NormalizedQuery } from '@setu-ts/common';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { UnsupportedQueryFeatureError } from '../../src/errors.ts';

const postgresUrl = process.env['POSTGRES_URL'];
const mysqlUrl = process.env['MYSQL_URL'];
const prefix = '2026-12-26 10:00:00.';
const postgresClient = new URL('../fixtures/prisma-client-generated/client.ts', import.meta.url)
  .href;

interface IPrismaPagingFixture {
  readonly source: IDataSource;
  readonly fineKey: IDataSource;
  readonly millisecondKey: IDataSource;
  readonly transaction: (run: (source: IDataSource) => Promise<void>) => Promise<void>;
  readonly insertTimeKey: (
    kind: 'fine' | 'millisecond',
    id: string,
    fraction: string,
    name?: string,
  ) => Promise<unknown>;
  readonly insert: (id: string, fraction: string, seen?: string) => Promise<unknown>;
  readonly move: (id: string, value: string) => Promise<unknown>;
}

const entities = {
  CursorPagingFineKey: { keyColumns: ['at'] },
  CursorPagingMillisecondKey: { keyColumns: ['at'] },
};
const timeKeyTables = {
  fine: 'cursor_paging_fine_keys',
  millisecond: 'cursor_paging_millisecond_keys',
} as const;

async function withPagingTransaction(
  adapter: PrismaAdapter,
  work: (source: IDataSource) => Promise<void>,
): Promise<void> {
  const transaction = await adapter.beginTransaction();
  try {
    await work(transaction.createDataSource('CursorPagingRow'));
  } finally {
    await transaction.rollback();
  }
}

async function withFixture(
  dialect: 'postgresql' | 'mysql',
  run: (fixture: IPrismaPagingFixture) => Promise<void>,
): Promise<void> {
  if (dialect === 'mysql') {
    const mysqlClient = new URL(
      '../fixtures/prisma-client-generated-mysql/client.ts',
      import.meta.url,
    ).href;
    const { PrismaClient } = (await import(mysqlClient)) as {
      PrismaClient: new (options: { adapter: PrismaMariaDb }) => { $disconnect(): Promise<void> };
    };
    const url = new URL(mysqlUrl!);
    const options = {
      host: url.hostname,
      port: Number(url.port || '3306'),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      allowPublicKeyRetrieval: true,
    };
    const admin = await createConnection(options);
    const database = `dbqfixc_${crypto.randomUUID().replaceAll('-', '')}`;
    try {
      await admin.query(`CREATE DATABASE \`${database}\``);
      try {
        const pool = createPool({ ...options, database, connectionLimit: 2 });
        try {
          const client = new PrismaClient({
            adapter: new PrismaMariaDb({ ...options, database, connectionLimit: 2 }),
          });
          const adapter = new PrismaAdapter({ prismaClient: client, provider: 'mysql', entities });
          try {
            await pool.query(
              'CREATE TABLE cursor_paging_rows (id varchar(191) PRIMARY KEY, name varchar(191) NOT NULL, createdAt datetime(6) NOT NULL, seen datetime(6), active boolean)',
            );
            for (const [kind, table] of Object.entries(timeKeyTables)) {
              await pool.query(
                `CREATE TABLE ${table} (at datetime(${kind === 'fine' ? 6 : 3}) PRIMARY KEY, id varchar(191) UNIQUE NOT NULL, name varchar(191) NOT NULL)`,
              );
            }
            await adapter.connect();
            await run({
              source: adapter.createDataSource('CursorPagingRow'),
              fineKey: adapter.createDataSource('CursorPagingFineKey'),
              millisecondKey: adapter.createDataSource('CursorPagingMillisecondKey'),
              transaction: (work) => withPagingTransaction(adapter, work),
              insertTimeKey: (kind, id, fraction, name = 'match') =>
                pool.query(`INSERT INTO ${timeKeyTables[kind]} VALUES (?, ?, ?)`, [
                  prefix + fraction,
                  id,
                  name,
                ]),
              insert: (id, fraction, seen) =>
                pool.query(
                  "INSERT INTO cursor_paging_rows (id, name, createdAt, seen, active) VALUES (?, 'match', ?, ?, NULL)",
                  [id, prefix + fraction, seen === undefined ? null : prefix + seen],
                ),
              move: (id, value) =>
                pool.query('UPDATE cursor_paging_rows SET createdAt = ? WHERE id = ?', [value, id]),
            });
          } finally {
            try {
              await adapter.disconnect();
            } finally {
              await client.$disconnect();
            }
          }
        } finally {
          await pool.end();
        }
      } finally {
        await admin.query(`DROP DATABASE \`${database}\``);
      }
    } finally {
      await admin.end();
    }
    return;
  }

  const { PrismaClient } = (await import(postgresClient)) as {
    PrismaClient: new (options: { adapter: PrismaPg }) => { $disconnect(): Promise<void> };
  };
  const pool = new Pool({ connectionString: postgresUrl, max: 2 });
  const schema = `dbqfixc_${crypto.randomUUID().replaceAll('-', '')}`;
  const table = `"${schema}".cursor_paging_rows`;
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: postgresUrl }, { schema }),
  });
  const adapter = new PrismaAdapter({ prismaClient: client, provider: 'postgresql', entities });
  try {
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await pool.query(
      `CREATE TABLE ${table} (id text PRIMARY KEY, name text NOT NULL, "createdAt" timestamptz(6) NOT NULL, seen timestamptz(6), active boolean)`,
    );
    for (const [kind, keyTable] of Object.entries(timeKeyTables)) {
      await pool.query(
        `CREATE TABLE "${schema}".${keyTable} (at timestamptz(${kind === 'fine' ? 6 : 3}) PRIMARY KEY, id text UNIQUE NOT NULL, name text NOT NULL)`,
      );
    }
    await adapter.connect();
    await run({
      source: adapter.createDataSource('CursorPagingRow'),
      fineKey: adapter.createDataSource('CursorPagingFineKey'),
      millisecondKey: adapter.createDataSource('CursorPagingMillisecondKey'),
      transaction: (work) => withPagingTransaction(adapter, work),
      insertTimeKey: (kind, id, fraction, name = 'match') =>
        pool.query(`INSERT INTO "${schema}".${timeKeyTables[kind]} VALUES ($1, $2, $3)`, [
          prefix + fraction + '+00',
          id,
          name,
        ]),
      insert: (id, fraction, seen) =>
        pool.query(
          `INSERT INTO ${table} (id, name, "createdAt", seen, active) VALUES ($1, 'match', $2, $3, NULL)`,
          [id, prefix + fraction + '+00', seen === undefined ? null : prefix + seen + '+00'],
        ),
      move: (id, value) =>
        pool.query(`UPDATE ${table} SET "createdAt" = $1 WHERE id = $2`, [value + '+00', id]),
    });
  } finally {
    try {
      try {
        await adapter.disconnect();
      } finally {
        await client.$disconnect();
      }
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await pool.end();
      }
    }
  }
}

function page(orderBy: NormalizedQuery['orderBy'], limit: number): NormalizedQuery {
  return { orderBy, limit, offset: 0, select: ['id'], where: { name: 'match' } };
}

for (const { dialect, enabled } of [
  { dialect: 'postgresql', enabled: postgresUrl !== undefined },
  { dialect: 'mysql', enabled: mysqlUrl !== undefined },
] as const) {
  describe(`real ${dialect} Prisma fractional cursor boundaries`, { skip: !enabled }, () => {
    for (const direction of ['asc', 'desc'] as const) {
      const ascending = direction === 'asc';
      it(`refuses a row moved past its successor inside the millisecond (${direction})`, async () => {
        await withFixture(dialect, async ({ source, insert, move }) => {
          await insert('a', ascending ? '000100' : '000400');
          await insert('b', '000200');
          await insert('c', ascending ? '000400' : '000100');
          const query = page({ createdAt: direction }, 1);
          const first = await source.findPage!(query);
          expect(first.rows).toEqual([{ id: 'a' }]);
          expect(first.nextCursor).not.toBeNull();
          await move('a', prefix + (ascending ? '000300' : '000150'));
          await expect(
            source.findPage!({ ...query, cursor: first.nextCursor! }),
          ).rejects.toBeInstanceOf(InvalidCursorError);
        });
      });

      it(`pins an exact first time when a fractional second time stops matching (${direction})`, async () => {
        await withFixture(dialect, async ({ source, insert }) => {
          const exact = ascending ? '000000' : '001000';
          await insert('a', exact, ascending ? '000100' : '001100');
          await insert('b', exact, ascending ? '001000' : '000000');
          await insert('c', ascending ? '001000' : '000000', exact);
          const query = page({ createdAt: direction, seen: direction }, 1);
          const first = await source.findPage!(query);
          expect(first.rows).toEqual([{ id: 'a' }]);
          expect(first.nextCursor).not.toBeNull();
          await source.update('a', { name: 'gone' });
          const result = await source.findPage!({ ...query, cursor: first.nextCursor!, limit: 2 });
          expect(result.rows).toEqual([{ id: 'b' }, { id: 'c' }]);
        });
      });

      it(`refuses backward movement when the untouched successor is outside the window (${direction})`, async () => {
        await withFixture(dialect, async ({ source, insert, move }) => {
          await insert('a', ascending ? '000100' : '000900');
          await insert('b', '000500');
          await insert('c', '001000');
          if (!ascending) await move('c', '2026-12-26 09:59:59.999999');
          const query = page({ createdAt: direction }, 2);
          const first = await source.findPage!(query);
          expect(first.rows).toEqual([{ id: 'a' }, { id: 'b' }]);
          expect(first.nextCursor).not.toBeNull();
          await move('b', prefix + (ascending ? '000050' : '000950'));
          await expect(
            source.findPage!({ ...query, cursor: first.nextCursor! }),
          ).rejects.toBeInstanceOf(InvalidCursorError);
        });
      });
    }

    it.each(['asc', 'desc'] as const)(
      'refuses fractional primary keys in %s order',
      async (direction) => {
        await withFixture(dialect, async ({ fineKey, insertTimeKey }) => {
          await insertTimeKey('fine', 'older', '000000');
          await insertTimeKey('fine', 'one', '001000');
          await insertTimeKey('fine', 'two', '001500', 'outside filter');
          await insertTimeKey('fine', 'three', '002000');
          await expect(fineKey.findPage!(page({ at: direction }, 2))).rejects.toBeInstanceOf(
            UnsupportedQueryFeatureError,
          );
        });
      },
    );

    it('continues an exact millisecond time key', async () => {
      await withFixture(dialect, async ({ millisecondKey, insertTimeKey }) => {
        await insertTimeKey('millisecond', 'one', '000000');
        await insertTimeKey('millisecond', 'two', '001000');
        await insertTimeKey('millisecond', 'three', '002000');
        const query = page({ at: 'desc' }, 1);
        const first = await millisecondKey.findPage!(query);
        expect(first.rows).toEqual([{ id: 'three' }]);
        expect(first.nextCursor).not.toBeNull();
        const next = await millisecondKey.findPage!({
          ...query,
          cursor: first.nextCursor!,
          limit: 2,
        });
        expect(next.rows).toEqual([{ id: 'two' }, { id: 'one' }]);
        expect(next.nextCursor).toBeNull();
      });
    });

    it('pages over transaction-local times before rollback', async () => {
      await withFixture(dialect, async ({ source, transaction }) => {
        const query = page({ createdAt: 'asc' }, 1);
        await transaction(async (tx) => {
          const createdAt = new Date(prefix + '000Z');
          await tx.create({ id: 'a', name: 'match', createdAt });
          await tx.create({ id: 'b', name: 'match', createdAt });
          const first = await tx.findPage!(query);
          expect(first.rows).toEqual([{ id: 'a' }]);
          expect(first.nextCursor).not.toBeNull();
          const next = await tx.findPage!({ ...query, cursor: first.nextCursor! });
          expect(next.rows).toEqual([{ id: 'b' }]);
        });
        expect((await source.findPage!(query)).rows).toEqual([]);
      });
    });

    it.each(['asc', 'desc'] as const)(
      'walks a nullable boolean sort field %s',
      async (direction) => {
        await withFixture(dialect, async ({ source }) => {
          const createdAt = new Date(prefix + '000Z');
          for (const [id, active] of [
            ['a', true],
            ['b', false],
            ['c', null],
            ['d', false],
            ['e', true],
            ['f', null],
          ] as const)
            await source.create({ id, name: 'match', createdAt, active });
          const query = page({ active: direction }, 1);
          const ids: unknown[] = [];
          let cursor: string | undefined;
          for (let step = 0; step < 7; step++) {
            const next = await source.findPage!({
              ...query,
              ...(cursor === undefined ? {} : { cursor }),
            });
            ids.push(...next.rows.map((row) => row['id']));
            if (next.nextCursor === null) break;
            cursor = next.nextCursor;
          }
          const values = direction === 'asc' ? 'bdae' : 'aebd';
          const nullsFirst = (dialect === 'mysql') === (direction === 'asc');
          expect(ids.join('')).toBe(nullsFirst ? 'cf' + values : values + 'cf');
        });
      },
    );

    it('refuses a cursor without precision metadata', async () => {
      await withFixture(dialect, async ({ source }) => {
        const orderBy = { id: 'asc' } as const;
        const cursor = encodeCursor({
          orderedValues: ['a'],
          keyValues: ['a'],
          sortFingerprint: sortFingerprint(orderBy, {
            entity: 'CursorPagingRow',
            keyColumns: ['id'],
          }),
        });
        await expect(source.findPage!({ ...page(orderBy, 1), cursor })).rejects.toBeInstanceOf(
          InvalidCursorError,
        );
      });
    });
  });
}
