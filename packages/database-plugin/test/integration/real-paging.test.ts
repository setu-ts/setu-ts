import { describe, expect, it } from 'vitest';
import { CosmosClient } from '@azure/cosmos';
import { MongoClient } from 'mongodb';
import { Pool } from 'pg';
import { createPool } from 'mysql2/promise';
import { drizzle as postgres } from 'drizzle-orm/node-postgres';
import { drizzle as mysql } from 'drizzle-orm/mysql2';
import * as pg from 'drizzle-orm/pg-core';
import * as my from 'drizzle-orm/mysql-core';
import { encodeCursor, InvalidCursorError, sortFingerprint } from '@setu-ts/common';
import type { IDataSource, NormalizedQuery } from '@setu-ts/common';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { createDrizzleDatabase } from '../../src/query/drizzle-query.ts';
import { createMongoDataSource } from '../../src/adapters/mongo/mongo-data-source.ts';
import type { IMongoClient } from '../../src/adapters/mongo/mongo-client-types.ts';
import { createCosmosDataSource } from '../../src/adapters/cosmos/cosmos-data-source.ts';
import { resolveCosmosTarget } from '../../src/adapters/cosmos/cosmos-mapping.ts';
import { PartitionKeyResolver } from '../../src/adapters/cosmos/cosmos-partition-key.ts';
import type { ICosmosDatabase } from '../../src/adapters/cosmos/cosmos-client-types.ts';
import { pagingCases, walkPagingCase } from '../fixtures/paging-cases.ts';

const fresh = (): string => `dbqfixc_${crypto.randomUUID().replaceAll('-', '')}`;
const pgUrl = process.env['POSTGRES_URL'];
const mysqlUrl = process.env['MYSQL_URL'];
const mongoUrl = process.env['MONGO_URL'] ?? process.env['MONGODB_URI'];
const endpoint = process.env['COSMOS_ENDPOINT'];
const emulatorKey =
  'C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==';

function query(overrides: Partial<NormalizedQuery>): NormalizedQuery {
  return { where: {}, orderBy: {}, select: [], offset: 0, limit: 1, ...overrides };
}

interface ILiveSqlPaging {
  readonly source: IDataSource;
  readonly insertTime: (
    id: string,
    value: string | null,
    other?: string | null,
  ) => Promise<unknown>;
  readonly transaction: (work: (source: IDataSource) => Promise<void>) => Promise<void>;
}

async function withSql(
  dialect: 'postgresql' | 'mysql',
  type: 'scalar' | 'time' | 'key' | 'calendar',
  run: (fixture: ILiveSqlPaging) => Promise<void>,
): Promise<void> {
  const name = fresh();
  const columns =
    type === 'scalar'
      ? 'id varchar(30) PRIMARY KEY, name varchar(30), version int, role varchar(30), active boolean'
      : type === 'time' || type === 'calendar'
        ? 'id varchar(30) PRIMARY KEY, instant TIME_TYPE, other TIME_TYPE'
        : 'id varchar(30) NOT NULL, instant TIME_TYPE NOT NULL, other TIME_TYPE, PRIMARY KEY (instant, id)';
  if (dialect === 'postgresql') {
    const pool = new Pool({ connectionString: pgUrl, max: 2 });
    try {
      await pool.query(
        `CREATE TABLE "${name}" (${columns.replaceAll('TIME_TYPE', type === 'calendar' ? 'date' : 'timestamptz(6)')})`,
      );
      const db = postgres(pool);
      const item =
        type === 'scalar'
          ? pg.pgTable(name, {
              id: pg.text().primaryKey(),
              name: pg.text(),
              version: pg.integer(),
              role: pg.text(),
              active: pg.boolean(),
            })
          : pg.pgTable(name, {
              id: pg.text().notNull(),
              instant:
                type === 'calendar'
                  ? pg.date({ mode: 'date' })
                  : pg.timestamp({ precision: 6, withTimezone: true }),
              other:
                type === 'calendar'
                  ? pg.date({ mode: 'date' })
                  : pg.timestamp({ precision: 6, withTimezone: true }),
            });
      const adapter = new DrizzleAdapter({
        drizzleInstance: createDrizzleDatabase(db, (db, work) => db.transaction(work)),
        drizzleTables: { Item: item },
        ...(type === 'key' ? { entities: { Item: { primaryKey: ['instant', 'id'] } } } : {}),
      });
      await adapter.connect();
      try {
        await run({
          source: adapter.createDataSource('Item'),
          insertTime: (id, value, other = value) => {
            const bind = (stamp: string | null): string | null =>
              stamp === null || type === 'calendar' ? stamp : stamp + '+00';
            return pool.query(`INSERT INTO "${name}" VALUES ($1, $2, $3)`, [
              id,
              bind(value),
              bind(other),
            ]);
          },
          transaction: async (work) => {
            const tx = await adapter.beginTransaction();
            try {
              await work(tx.createDataSource('Item'));
            } finally {
              await tx.rollback();
            }
          },
        });
      } finally {
        await adapter.disconnect();
      }
    } finally {
      try {
        await pool.query(`DROP TABLE IF EXISTS "${name}"`);
      } finally {
        await pool.end();
      }
    }
    return;
  }

  const pool = createPool(mysqlUrl!);
  try {
    await pool.query(
      `CREATE TABLE \`${name}\` (${columns.replaceAll('TIME_TYPE', type === 'calendar' ? 'date' : 'datetime(6)')})`,
    );
    const db = mysql(pool);
    const item =
      type === 'scalar'
        ? my.mysqlTable(name, {
            id: my.varchar({ length: 30 }).primaryKey(),
            name: my.varchar({ length: 30 }),
            version: my.int(),
            role: my.varchar({ length: 30 }),
            active: my.boolean(),
          })
        : my.mysqlTable(name, {
            id: my.varchar({ length: 30 }).notNull(),
            instant: type === 'calendar' ? my.date({ mode: 'date' }) : my.datetime({ fsp: 6 }),
            other: type === 'calendar' ? my.date({ mode: 'date' }) : my.datetime({ fsp: 6 }),
          });
    const adapter = new DrizzleAdapter({
      drizzleInstance: createDrizzleDatabase(db, (db, work) => db.transaction(work)),
      drizzleTables: { Item: item },
      dialect,
      ...(type === 'key' ? { entities: { Item: { primaryKey: ['instant', 'id'] } } } : {}),
    });
    await adapter.connect();
    try {
      await run({
        source: adapter.createDataSource('Item'),
        insertTime: (id, value, other = value) =>
          pool.query(`INSERT INTO \`${name}\` VALUES (?, ?, ?)`, [id, value, other]),
        transaction: async (work) => {
          const tx = await adapter.beginTransaction();
          try {
            await work(tx.createDataSource('Item'));
          } finally {
            await tx.rollback();
          }
        },
      });
    } finally {
      await adapter.disconnect();
    }
  } finally {
    try {
      await pool.query(`DROP TABLE IF EXISTS \`${name}\``);
    } finally {
      await pool.end();
    }
  }
}

const date = '2026-12-26 10:00:00.';
const precision = [
  {
    name: 'spreads microseconds within one millisecond',
    fractions: ['000100', '000200', '000300'],
    asc: ['a', 'b', 'c'],
    desc: ['c', 'b', 'a'],
  },
  {
    name: 'breaks ties at exactly one instant',
    fractions: ['000548', '000548', '000548'],
    asc: ['a', 'b', 'c'],
    desc: ['a', 'b', 'c'],
  },
  {
    name: 'walks millisecond timestamps',
    fractions: ['003000', '001000', '002000'],
    asc: ['b', 'c', 'a'],
    desc: ['a', 'c', 'b'],
  },
] as const;

async function walk(
  source: IDataSource,
  orderBy: NormalizedQuery['orderBy'],
  select: string[],
): Promise<unknown[]> {
  const ids: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    const result = await source.findPage!(
      query({ orderBy, select, ...(cursor === undefined ? {} : { cursor }) }),
    );
    for (const row of result.rows) {
      ids.push(row.id);
      expect(Object.keys(row).sort()).toEqual(select.length ? select : ['id', 'instant', 'other']);
    }
    if (result.nextCursor === null) return ids;
    cursor = result.nextCursor;
  }
  throw new Error('Cursor did not terminate');
}

for (const { dialect, enabled, nulls } of [
  { dialect: 'postgresql', enabled: pgUrl !== undefined, nulls: 'highest' },
  { dialect: 'mysql', enabled: mysqlUrl !== undefined, nulls: 'lowest' },
] as const) {
  describe(`real ${dialect} Drizzle paging`, { skip: !enabled }, () => {
    for (const scenario of pagingCases(nulls, 'none')) {
      it(scenario.name, async () => {
        await withSql(dialect, 'scalar', async ({ source }) => {
          expect((await walkPagingCase(source, scenario)).ids).toEqual(scenario.expected);
        });
      });
    }
    for (const scenario of precision) {
      it(scenario.name, async () => {
        await withSql(dialect, 'time', async ({ source, insertTime }) => {
          for (const index of [2, 1, 0])
            await insertTime('abc'[index], date + scenario.fractions[index]);
          expect(await walk(source, { instant: 'asc' }, [])).toEqual(scenario.asc);
          expect(await walk(source, { instant: 'desc' }, ['id'])).toEqual(scenario.desc);
        });
      });
    }
    it('pages over calendar dates in date mode', async () => {
      await withSql(dialect, 'calendar', async ({ source, insertTime }) => {
        await insertTime('c', '2024-03-01');
        await insertTime('b', '2024-02-29');
        await insertTime('a', '2024-02-29');
        expect(await walk(source, { instant: 'asc' }, ['id'])).toEqual(['a', 'b', 'c']);
      });
    });
    it('uses nullable date fields in either sort position and direction', async () => {
      await withSql(dialect, 'time', async ({ source, insertTime }) => {
        const stamp = (millis: string): string => date + millis;
        await insertTime('e', stamp('002000'), null);
        await insertTime('d', stamp('001000'), stamp('002000'));
        await insertTime('c', null, stamp('001000'));
        await insertTime('b', stamp('001000'), null);
        await insertTime('a', null, null);
        const expectations =
          nulls === 'highest'
            ? ['dbeca', 'acebd', 'cdbea', 'aebdc']
            : ['acbde', 'edbca', 'abecd', 'dceba'];
        expect(await walk(source, { instant: 'asc', other: 'asc' }, ['id'])).toEqual(
          expectations[0].split(''),
        );
        expect(await walk(source, { instant: 'desc', other: 'desc' }, ['id'])).toEqual(
          expectations[1].split(''),
        );
        expect(await walk(source, { other: 'asc', instant: 'asc' }, ['id'])).toEqual(
          expectations[2].split(''),
        );
        expect(await walk(source, { other: 'desc', instant: 'desc' }, ['id'])).toEqual(
          expectations[3].split(''),
        );
      });
    });
    it('preserves a time tiebreaker inside a composite primary key', async () => {
      await withSql(dialect, 'key', async ({ source, insertTime }) => {
        await insertTime('c', date + '000300');
        await insertTime('b', date + '000100');
        await insertTime('a', date + '000100');
        expect(await walk(source, {}, ['id'])).toEqual(['a', 'b', 'c']);
        expect(await walk(source, { instant: 'desc' }, ['id'])).toEqual(['c', 'a', 'b']);
      });
    });
    it('continues within a transaction using its uncommitted rows', async () => {
      await withSql(dialect, 'time', async ({ source, transaction }) => {
        await transaction(async (inside) => {
          await inside.create({ id: 'b', instant: new Date('2026-12-26T10:00:00.000Z') });
          await inside.create({ id: 'a', instant: new Date('2026-12-26T10:00:00.000Z') });
          expect(await walk(inside, { instant: 'asc' }, [])).toEqual(['a', 'b']);
        });
        expect((await source.findPage!(query({ orderBy: { instant: 'asc' } }))).rows).toEqual([]);
      });
    });
    it.each(['junk', '2026-02-31 10:00:00.000100', '2026-12-26 10:00:00.000100\n'])(
      'refuses malformed exact time %j with a cursor error',
      async (text) => {
        await withSql(dialect, 'time', async ({ source }) => {
          const orderBy = { instant: 'asc' } as const;
          const cursor = encodeCursor({
            orderedValues: [
              {
                t: 'X',
                v: dialect === 'postgresql' && text.startsWith('2026-02') ? text + '+00' : text,
              },
            ],
            keyValues: ['a'],
            sortFingerprint: sortFingerprint(orderBy, { entity: 'Item', keyColumns: ['id'] }),
          });
          await expect(source.findPage!(query({ orderBy, cursor }))).rejects.toBeInstanceOf(
            InvalidCursorError,
          );
        });
      },
    );
  });
}

describe('real MongoDB paging', { skip: mongoUrl === undefined }, () => {
  for (const scenario of pagingCases('lowest', 'equal')) {
    it(scenario.name, async () => {
      const client = new MongoClient(mongoUrl!);
      const name = fresh();
      try {
        await client.connect();
        const source = createMongoDataSource(client as unknown as IMongoClient, name, 'Item', {
          Item: { collection: 'rows', idType: 'raw' },
        });
        expect((await walkPagingCase(source, scenario)).ids).toEqual(scenario.expected);
      } finally {
        try {
          await client.db(name).dropDatabase();
        } finally {
          await client.close();
        }
      }
    });
  }
});

describe('real Cosmos paging', { skip: endpoint === undefined }, () => {
  for (const scenario of pagingCases('lowest', 'distinct')) {
    it(scenario.name, async () => {
      const client = new CosmosClient({
        endpoint: endpoint!,
        key: process.env['COSMOS_KEY'] ?? emulatorKey,
      });
      const name = fresh();
      const { database } = await client.databases.create({ id: name });
      try {
        const fields = [...Object.keys(scenario.orderBy).filter((key) => key !== 'id'), 'id'];
        await database.containers.create({
          id: 'rows',
          partitionKey: { paths: ['/id'] },
          indexingPolicy: {
            automatic: true,
            indexingMode: 'consistent',
            includedPaths: [{ path: '/*' }],
            excludedPaths: [],
            ...(fields.length === 1
              ? {}
              : {
                  compositeIndexes: [
                    fields.map((field) => ({
                      path: '/' + field,
                      order:
                        scenario.orderBy[field] === 'desc'
                          ? ('descending' as const)
                          : ('ascending' as const),
                    })),
                  ],
                }),
          },
        });
        const db = database as unknown as ICosmosDatabase;
        const source = createCosmosDataSource({
          database: db,
          target: resolveCosmosTarget('Item', { Item: { container: 'rows' } }),
          partitionKeys: new PartitionKeyResolver(db),
        });
        expect((await walkPagingCase(source, scenario)).ids).toEqual(scenario.expected);
      } finally {
        await database.delete();
      }
    });
  }
});

it(
  'keeps the document sort ahead of a compound MongoDB key',
  { skip: mongoUrl === undefined },
  async () => {
    const client = new MongoClient(mongoUrl!);
    const name = fresh();
    try {
      await client.connect();
      const source = createMongoDataSource(client as unknown as IMongoClient, name, 'Item', {
        Item: { collection: 'rows', primaryKey: ['group', 'id'], idType: 'compound' },
      });
      const rows = [
        { id: 'a', group: 'a', version: 2 },
        { id: 'b', group: 'b', version: 1 },
        { id: 'c', group: 'a', version: 1 },
        { id: 'd', group: 'a', version: 1 },
      ];
      const expected = ['c', 'd', 'b', 'a'];
      expect(
        (
          await walkPagingCase(source, {
            name: 'compound sort',
            orderBy: { version: 'asc' },
            rows,
            expected,
          })
        ).ids,
      ).toEqual(expected);
    } finally {
      try {
        await client.db(name).dropDatabase();
      } finally {
        await client.close();
      }
    }
  },
);
