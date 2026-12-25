/**
 * The tenant condition of a write compares text exactly: the value that asks
 * for it, the statements Drizzle and MongoDB build, the encryption wrapper in
 * between, and which repositories get it instead of a read first.
 *
 * @module
 */
import * as orm from 'drizzle-orm';
import * as mysql from 'drizzle-orm/mysql-core';
import * as pg from 'drizzle-orm/pg-core';
import * as sqlite from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import { checkWritePrecondition, createFieldKeyring } from '@setu-ts/common';
import type { IDataSource, ITenantUnitOfWork, WritePrecondition } from '@setu-ts/common';
import { createDrizzleDataSource } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import type { DrizzleOperators } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { createMongoDataSource } from '../../src/adapters/mongo/mongo-data-source.ts';
import type { MongoEntityMapping } from '../../src/index.ts';
import { DatabaseService, DatabaseTenantDataStore, MemoryAdapter } from '../../src/index.ts';
import type { DatabaseAdapterType, IDatabaseService } from '../../src/index.ts';
import { compileEncryptionPlans, FieldCipher } from '../../src/encryption/field-encryption.ts';
import { encryptingDataSource } from '../../src/encryption/encrypting-data-source.ts';
import { BaseRepository } from '../../src/repositories/base-repository.ts';
import {
  declareExactText,
  ExactText,
  unwrapExactText,
  wrapExactText,
} from '../../src/tenancy/exact-text.ts';
import { sources } from '../fixtures/conditional-sources.ts';
import { fakeObjectIdCtor } from '../fixtures/fake-mongo-client.ts';

/** `ExactText` where a precondition's type allows only strings and numbers. */
const exact = (value: string): string => new ExactText(value) as unknown as string;

class Repo extends BaseRepository<Record<string, unknown>> {
  constructor(source: IDataSource) {
    super(source);
  }
}

describe('ExactText', () => {
  it('unwraps to checkable values and wraps the same fields again', () => {
    const plain = unwrapExactText({ tenant: new ExactText('Acme'), version: 1 });
    expect(plain).toEqual({ where: { tenant: 'Acme', version: 1 }, exact: ['tenant'] });
    const wrapped = wrapExactText(plain.where as WritePrecondition, plain.exact);
    expect(wrapped).toEqual({ tenant: new ExactText('Acme'), version: 1 });
    expect(wrapped['tenant']).toBeInstanceOf(ExactText);
  });

  it('returns any other precondition as it is, whatever its type', () => {
    const inherited = Object.create({ tenant: new ExactText('a') }) as object;
    for (const where of [{ a: 1 }, {}, null, undefined, 'x', [1], inherited]) {
      expect(unwrapExactText(where)).toEqual({ where, exact: [] });
    }
    for (const where of [null, [1], inherited, new Map()]) {
      expect(unwrapExactText(where).where).toBe(where);
    }
    const where = { a: 1 };
    expect(wrapExactText(where, [])).toBe(where);
  });

  it('reads each value once, so a changing one is checked as it was unwrapped', () => {
    let reads = 0;
    const where = {
      get tenant() {
        reads += 1;
        return new ExactText(`read ${reads}`);
      },
    };
    const plain = unwrapExactText(where);
    expect(plain).toEqual({ where: { tenant: 'read 1' }, exact: ['tenant'] });
    expect(checkWritePrecondition(plain.where)).toMatchObject({ where: { tenant: 'read 1' } });
    expect(reads).toBe(1);
  });

  it('keeps an own __proto__ key in sight of the check', () => {
    const where = JSON.parse('{"__proto__":"x"}') as Record<string, unknown>;
    where['tenant'] = new ExactText('a');
    expect(checkWritePrecondition(unwrapExactText(where).where).ok).toBe(false);
  });

  it('cannot come from JSON', () => {
    const parsed: unknown = JSON.parse(JSON.stringify({ tenant: new ExactText('a') }));
    expect(unwrapExactText(parsed).exact).toEqual([]);
    expect(checkWritePrecondition(parsed).ok).toBe(false);
  });

  // Each source either compares exactly or refuses; none may compare it as something else.
  for (const { name, make } of sources) {
    it(`${name} writes nothing for a value it does not know`, async () => {
      const calls: string[] = [];
      const source = make(calls);
      const refusal =
        name === 'd1'
          ? { name: 'CloudflareUnsupportedError' }
          : { name: 'UnsupportedQueryFeatureError', feature: 'write-precondition' };
      if (name !== 'mongodb') {
        await expect(
          source.updateWhere!('a', { role: exact('Owner') }, { name: 'x' }),
        ).rejects.toMatchObject(refusal);
        await expect(source.deleteWhere!('a', { role: exact('Owner') })).rejects.toMatchObject(
          refusal,
        );
        expect(calls).toEqual([]);
      }
    });
  }
});

const operators = {
  ...orm,
  sqlClass: orm.SQL,
} as unknown as DrizzleOperators;

/** The predicate a Drizzle source builds for one tenant column, as SQL text and parameters. */
async function rendered(
  dialect: 'postgresql' | 'mysql' | 'sqlite',
  table: object,
  operation: 'updateWhere' | 'deleteWhere' = 'updateWhere',
): Promise<{ sql: string; params: unknown[] }> {
  let predicate: unknown;
  const statement = {
    set: () => statement,
    where: (value: unknown) => {
      predicate = value;
      return statement;
    },
    returning: () => Promise.resolve([{ id: '1' }]),
  };
  const db = { update: () => statement, delete: () => statement };
  const source = createDrizzleDataSource(
    db as never,
    'Row',
    { Row: table },
    {
      ...operators,
      jsonDialect: dialect,
    },
  );
  const where = { tenant: exact('Acme') };
  if (operation === 'updateWhere') await source.updateWhere!('1', where, { name: 'x' });
  else await source.deleteWhere!('1', where);
  const renderer = {
    postgresql: () => new pg.PgDialect(),
    mysql: () => new mysql.MySqlDialect(),
    sqlite: () => new sqlite.SQLiteSyncDialect(),
  }[dialect]();
  const { sql, params } = renderer.sqlToQuery(predicate as orm.SQL);
  return { sql, params };
}

const pgTable = (tenant: unknown): object =>
  pg.pgTable('t', { id: pg.text('id').primaryKey(), tenant: tenant as never, name: pg.text() });
const mysqlTable = (tenant: unknown): object =>
  mysql.mysqlTable('t', {
    id: mysql.varchar('id', { length: 9 }).primaryKey(),
    tenant: tenant as never,
    name: mysql.text(),
  });

describe('Drizzle, exact text', () => {
  const PG = ['"t"."tenant" = $2', '"t"."tenant"::text COLLATE "C" = ($3)::text'];
  const citext = pg.customType<{ data: string }>({ dataType: () => 'citext' });
  const lowered = pg.customType<{ data: string }>({
    dataType: () => 'text',
    toDriver: (value) => orm.sql`lower(${value})`,
  });
  it.each([
    ['text', pg.text('tenant'), PG, 'Acme'],
    ['citext', citext('tenant'), PG, 'Acme'],
    ['jsonb', pg.jsonb('tenant'), PG, '"Acme"'],
    [
      'an encoder that returns SQL',
      lowered('tenant'),
      ['"t"."tenant" = lower($2)', '"t"."tenant"::text COLLATE "C" = (lower($3))::text'],
      'Acme',
    ],
  ])('PostgreSQL %s compares under the C collation', async (_type, column, parts, value) => {
    for (const operation of ['updateWhere', 'deleteWhere'] as const) {
      expect(await rendered('postgresql', pgTable(column), operation)).toEqual({
        sql: `("t"."id" = $1 and ${parts[0]} and ${parts[1]})`,
        params: ['1', value, value],
      });
    }
  });

  it.each([
    ['varchar', mysql.varchar('tenant', { length: 9 })],
    ['text', mysql.text('tenant')],
    ['enum', mysql.mysqlEnum('tenant', ['Acme', 'b'])],
    // Named like a byte type without being one.
    ['a type that only starts alike', mysql.customType({ dataType: () => 'blobby' })('tenant')],
  ])('MySQL %s compares the bytes of the text', async (_type, column) => {
    expect(await rendered('mysql', mysqlTable(column))).toEqual({
      sql:
        '(`t`.`id` = ? and `t`.`tenant` = ? and ' +
        'CAST(CONVERT(`t`.`tenant` USING utf8mb4) AS BINARY) = CAST(CONVERT(? USING utf8mb4) AS BINARY))',
      params: ['1', 'Acme', 'Acme'],
    });
  });

  it.each([
    'binary(16)',
    'BINARY(16)',
    'varbinary(9)',
    'blob',
    'TinyBlob',
    'longblob',
    'mediumblob',
  ])('MySQL %s is already exact, and gets no conversion that would yield NULL', async (type) => {
    const column = mysql.customType<{ data: string }>({ dataType: () => type })('tenant');
    expect((await rendered('mysql', mysqlTable(column))).sql).toBe(
      '(`t`.`id` = ? and `t`.`tenant` = ?)',
    );
  });

  it('SQLite compares under BINARY, whatever collation the column declares', async () => {
    const table = sqlite.sqliteTable('t', {
      id: sqlite.text('id').primaryKey(),
      tenant: sqlite.text('tenant'),
      name: sqlite.text('name'),
    });
    expect(await rendered('sqlite', table)).toEqual({
      sql: '("t"."id" = ? and "t"."tenant" = ? and "t"."tenant" COLLATE BINARY = ?)',
      params: ['1', 'Acme', 'Acme'],
    });
  });

  it.each([
    ['number', 7],
    ['bigint', 7n],
    ['bytes', new Uint8Array([1])],
    ['a buffer', new ArrayBuffer(1)],
  ])('an id stored as %s needs no text comparison', async (_type, stored) => {
    const column = pg.customType<{ data: string }>({
      dataType: () => 'x',
      toDriver: () => stored,
    })('tenant');
    expect((await rendered('postgresql', pgTable(column))).sql).toBe(
      '("t"."id" = $1 and "t"."tenant" = $2)',
    );
  });

  it.each([
    ['a Date', new Date(0)],
    ['a boolean', true],
    ['null', null],
  ])('refuses an id stored as %s, without naming it', async (_type, stored) => {
    const column = pg.customType<{ data: string }>({
      dataType: () => 'x',
      toDriver: () => stored,
    })('tenant');
    const error = await rendered('postgresql', pgTable(column)).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ feature: 'write-precondition' });
    expect(String(error)).not.toMatch(/Acme|tenant/);
  });
});

describe('MongoDB, exact text', () => {
  /** The filter a Mongo source sends with a write whose tenant must match exactly. */
  async function filterOf(
    tenant: string,
    mapping?: MongoEntityMapping,
    id: unknown = '1',
    more: Record<string, string> = {},
  ): Promise<unknown> {
    const filters: unknown[] = [];
    const collection = {
      findOneAndUpdate: (filter: unknown) => {
        filters.push(filter);
        return Promise.resolve(null);
      },
      deleteOne: (filter: unknown) => {
        filters.push(filter);
        return Promise.resolve({ deletedCount: 0 });
      },
    };
    const source = createMongoDataSource(
      { db: () => ({ collection: () => collection }) } as never,
      'db',
      'Row',
      mapping === undefined ? undefined : { Row: mapping },
      fakeObjectIdCtor,
    );
    const where = { tenant: exact(tenant), ...more };
    await source.updateWhere!(id as string, where, { name: 'x' });
    await source.deleteWhere!(id as string, where);
    expect(filters[1]).toEqual(filters[0]);
    return (filters[0] as { $and: unknown[] }).$and[1];
  }

  it.each([
    ['Acme', '\\AAcme\\z'],
    ['a.c+m(e)|[x]{2}^$*?\\z', '\\Aa\\.c\\+m\\(e\\)\\|\\[x\\]\\{2\\}\\^\\$\\*\\?\\\\z\\z'],
    ['a\0b', '\\Aa\\x00b\\z'],
    ['two\nlines\n', '\\Atwo\nlines\n\\z'],
    ['', '\\A\\z'],
  ])('escapes %j and anchors it at both ends', async (tenant, pattern) => {
    expect(await filterOf(tenant)).toEqual({ tenant: { $eq: tenant, $regex: pattern } });
  });

  it('leaves the other conditions as plain equalities', async () => {
    expect(await filterOf('Acme', undefined, '1', { role: 'owner' })).toEqual({
      tenant: { $eq: 'Acme', $regex: '\\AAcme\\z' },
      role: 'owner',
    });
  });

  it('follows a tenant column that is the key, or a part of it', async () => {
    const hex = 'a'.repeat(24);
    expect(await filterOf('Acme', { primaryKey: 'tenant' })).toEqual({
      _id: { $eq: 'Acme', $regex: '\\AAcme\\z' },
    });
    // An ObjectId compares exactly already.
    expect(Object.keys((await filterOf(hex, { primaryKey: 'tenant' })) as object)).toEqual(['_id']);
    expect(JSON.stringify(await filterOf(hex, { primaryKey: 'tenant' }))).not.toContain('$regex');

    const key = { tenant: 'Acme', id: '1' };
    const compound = { primaryKey: ['tenant', 'id'], idType: 'compound' } as const;
    expect(await filterOf('Acme', compound, key)).toEqual({
      '_id.tenant': { $eq: 'Acme', $regex: '\\AAcme\\z' },
    });
    expect(await filterOf('Acme', compound, key, { id: '1' })).toEqual({
      _id: { tenant: 'Acme', id: '1' },
      '_id.tenant': { $regex: '\\AAcme\\z' },
    });
    expect(await filterOf('Acme', { primaryKey: ['tenant', 'id'] }, key)).toEqual({
      tenant: { $eq: 'Acme', $regex: '\\AAcme\\z' },
    });
  });

  it('refuses an id no pattern can hold, without naming it', async () => {
    await expect(filterOf('a'.repeat(32_760))).resolves.toBeDefined();
    for (const long of ['a'.repeat(32_761), 'é'.repeat(16_381), '.'.repeat(16_381)]) {
      const error = await filterOf(long).catch((cause: unknown) => cause);
      expect(error).toMatchObject({ feature: 'write-precondition' });
      expect(String(error).length).toBeLessThan(300);
    }
  });
});

/** A source whose text comparisons ignore case, as many database columns do. */
function ignoringCase(knowsExactText: boolean) {
  const rows = new Map<string, Record<string, unknown>>();
  const calls: string[] = [];
  const same = (a: unknown, b: unknown): boolean =>
    b instanceof ExactText ? a === b.value : String(a).toLowerCase() === String(b).toLowerCase();
  const matches = (id: string, where: Record<string, unknown>): boolean => {
    const row = rows.get(id);
    return (
      row !== undefined && Object.entries(where).every(([key, value]) => same(row[key], value))
    );
  };
  const source = {
    findById: (id: string) => {
      calls.push('findById');
      return Promise.resolve(rows.get(id) ?? null);
    },
    updateWhere: (id: string, where: Record<string, unknown>, data: Record<string, unknown>) => {
      calls.push('updateWhere');
      if (!knowsExactText) expect(where).toEqual(unwrapExactText(where).where);
      if (!matches(id, where)) return Promise.resolve(null);
      rows.set(id, { ...rows.get(id), ...data });
      return Promise.resolve(rows.get(id)!);
    },
    deleteWhere: (id: string, where: Record<string, unknown>) => {
      calls.push('deleteWhere');
      return Promise.resolve(matches(id, where) && rows.delete(id));
    },
  } as unknown as IDataSource;
  return { source, rows, calls };
}

describe('DatabaseTenantDataStore writes on a source that ignores case', () => {
  /** A service over such a source; `declared` makes its adapter one that knows `ExactText`. */
  async function setup(
    declared: boolean,
    type: DatabaseAdapterType = 'custom',
    Service: typeof DatabaseService = DatabaseService,
  ) {
    const fake = ignoringCase(declared);
    fake.rows.set('1', { id: '1', tenant_id: 'Acme', name: 'old', version: 1 });
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const begin = adapter.beginTransaction.bind(adapter);
    adapter.beginTransaction = async (options) =>
      Object.assign(await begin(options), { createDataSource: () => fake.source });
    if (declared) declareExactText(adapter, adapter);
    const service = new Service(adapter, () => fake.source, type);
    return { ...fake, adapter, service };
  }

  /** Every write of the store, by a tenant whose id differs from the owner's in case only. */
  async function attack(
    store: Pick<DatabaseTenantDataStore, 'update' | 'delete' | 'updateWhere' | 'deleteWhere'>,
  ): Promise<void> {
    expect(await store.update('acme', 'Row', '1', { name: 'stolen' })).toBeNull();
    expect(await store.delete('acme', 'Row', '1')).toBe(false);
    expect(
      await store.updateWhere('acme', 'Row', '1', { version: 1 }, { name: 'stolen' }),
    ).toBeNull();
    expect(await store.deleteWhere('acme', 'Row', '1', { version: 1 })).toBe(false);
  }

  it('the database decides where the adapter compares exactly: no read, no window', async () => {
    const { service, rows, calls } = await setup(true);
    const store = new DatabaseTenantDataStore(service);
    await attack(store);
    expect(rows.get('1')).toMatchObject({ tenant_id: 'Acme', name: 'old' });
    expect(calls).toEqual(['updateWhere', 'deleteWhere', 'updateWhere', 'deleteWhere']);
    expect(await store.update('Acme', 'Row', '1', { name: 'new' })).toMatchObject({ name: 'new' });
    expect(await store.deleteWhere('Acme', 'Row', '1', { version: 1 })).toBe(true);
  });

  it('a unit of work this service opened is the same', async () => {
    const { service, rows, calls } = await setup(true);
    const store = new DatabaseTenantDataStore(service);
    await service.transaction(async (uow) => {
      await attack(store.withUnitOfWork(uow) as DatabaseTenantDataStore);
    });
    expect(rows.get('1')).toMatchObject({ name: 'old' });
    expect(calls).not.toContain('findById');
  });

  it('a built-in adapter that compares exactly gets the plain text and no read', async () => {
    for (const type of ['memory', 'dynamodb', 'cosmos', 'bigtable'] as const) {
      const { service, calls } = await setup(false, type);
      const store = new DatabaseTenantDataStore(service);
      await store.update('Acme', 'Row', '1', { name: 'new' });
      expect(calls).toEqual(['updateWhere']);
    }
  });

  describe('everything else reads the row first', () => {
    const readFirst = async (
      { rows, calls }: Awaited<ReturnType<typeof setup>>,
      store: Pick<DatabaseTenantDataStore, 'update' | 'delete' | 'updateWhere' | 'deleteWhere'>,
    ): Promise<void> => {
      await attack(store);
      expect(calls).toEqual(['findById', 'findById', 'findById', 'findById']);
      expect(rows.get('1')).toMatchObject({ tenant_id: 'Acme', name: 'old' });
      calls.length = 0;
      expect(await store.update('Acme', 'Row', '1', { name: 'new' })).toMatchObject({
        name: 'new',
      });
      expect(await store.delete('Acme', 'Row', '1')).toBe(true);
      expect(calls).toEqual(['findById', 'updateWhere', 'findById', 'deleteWhere']);
    };

    it.each(['prisma', 'custom', 'drizzle', 'mongodb'] as const)(
      'an undeclared %s adapter',
      async (type) => {
        const env = await setup(false, type);
        await readFirst(env, new DatabaseTenantDataStore(env.service));
      },
    );

    it("an application's own service, also one that forwards to a declared adapter", async () => {
      const env = await setup(false);
      declareExactText(env.adapter, env.adapter);
      const proxied = new Proxy(env.service, {
        get: (target, key) => {
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await readFirst(env, new DatabaseTenantDataStore(proxied));
    });

    it.each(['createDataSource', 'beginTransaction'] as const)(
      'an adapter whose %s is not the declared one',
      async (method) => {
        const env = await setup(false);
        declareExactText(env.adapter, env.adapter);
        Object.assign(env.adapter, { [method]: env.adapter[method].bind(env.adapter) });
        await readFirst(env, new DatabaseTenantDataStore(env.service));
      },
    );

    it('a subclass that chooses its repositories itself', async () => {
      class Sharded extends DatabaseService {
        override getRepository: DatabaseService['getRepository'] = (entity) =>
          DatabaseService.prototype.getRepository.call(this, entity) as never;
      }
      const env = await setup(false, 'custom', Sharded);
      declareExactText(env.adapter, env.adapter);
      await readFirst(env, new DatabaseTenantDataStore(env.service));
    });

    it("a hand-written unit of work, another service's, and one that was altered", async () => {
      for (const kind of ['written', 'foreign', 'altered'] as const) {
        const env = await setup(false);
        declareExactText(env.adapter, env.adapter);
        const repo = new Repo(env.source);
        const store = new DatabaseTenantDataStore(env.service);
        const run = (uow: ITenantUnitOfWork): Promise<void> =>
          readFirst(env, store.withUnitOfWork(uow) as DatabaseTenantDataStore);
        if (kind === 'written') {
          await run({ getRepository: () => repo as never });
        } else if (kind === 'foreign') {
          const other: IDatabaseService = new DatabaseService(
            env.adapter,
            () => env.source,
            'custom',
          );
          await other.transaction(run as never);
        } else {
          await env.service.transaction(async (uow) => {
            uow.getRepository = () => repo as never;
            await run(uow as never);
          });
        }
      }
    });
  });

  it('an encrypted tenant column is matched exactly through its blind index', async () => {
    const subtle = globalThis.crypto.subtle;
    const cipher = new FieldCipher(
      createFieldKeyring(subtle, {
        current: 'v1',
        keys: { v1: 'k1-secret-0123456789-0123456789-0123' },
        blindIndex: 'blind-secret-0123456789-0123456789-01',
      }),
      { subtle, randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) },
      'refuse',
    );
    const plan = compileEncryptionPlans({
      entities: { Row: { fields: { tenant: { blindIndex: { column: 'tenantIndex' } } } } },
    }).get('Row')!;
    const seen: Record<string, unknown>[] = [];
    const raw = new MemoryAdapter().createDataSource('Row');
    const enc = encryptingDataSource(
      plan,
      {
        ...raw,
        updateWhere: (id, where, data) => {
          seen.push(where);
          return raw.updateWhere!(id, unwrapExactText(where).where as WritePrecondition, data);
        },
        deleteWhere: (id, where) => {
          seen.push(where);
          return raw.deleteWhere!(id, unwrapExactText(where).where as WritePrecondition);
        },
      },
      cipher,
    );
    await enc.create({ id: '1', tenant: 'Acme', name: 'old' });
    const index = (await raw.findById('1'))!['tenantIndex'];
    expect(await enc.updateWhere!('1', { tenant: exact('acme') }, { name: 'bad' })).toBeNull();
    expect(await enc.updateWhere!('1', { tenant: exact('Acme') }, { name: 'new' })).toMatchObject({
      tenant: 'Acme',
      name: 'new',
    });
    expect(await enc.deleteWhere!('1', { tenant: exact('Acme') })).toBe(true);
    expect(seen[1]).toEqual({ tenantIndex: new ExactText(String(index)) });
    expect(seen[2]).toEqual(seen[1]);
    expect(seen[0]!['tenantIndex']).toBeInstanceOf(ExactText);
    expect(seen[0]).not.toEqual(seen[1]);
  });

  // The column the values are bound to may differ from the tenancy column, which is always `tenantId`.
  it.each(['tenantId', 'account'])('keeps the tenant exact, values bound to %s', async (column) => {
    const seen: Record<string, unknown>[] = [];
    const plan = compileEncryptionPlans({
      entities: { Row: { tenantColumn: column, fields: { secret: true } } },
    }).get('Row')!;
    const subtle = globalThis.crypto.subtle;
    const cipher = new FieldCipher(
      createFieldKeyring(subtle, {
        current: 'v1',
        keys: { v1: 'k1-secret-0123456789-0123456789-0123' },
        blindIndex: 'blind-secret-0123456789-0123456789-01',
      }),
      { subtle, randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) },
      'refuse',
    );
    const raw = new MemoryAdapter().createDataSource('Row');
    const enc = encryptingDataSource(
      plan,
      {
        ...raw,
        updateWhere: (id, where, data) => {
          seen.push(where);
          return raw.updateWhere!(id, unwrapExactText(where).where as WritePrecondition, data);
        },
      },
      cipher,
    );
    await enc.create({ id: '1', tenantId: 'Acme', account: 'x1', secret: 'a' });
    expect(await enc.updateWhere!('1', { tenantId: exact('Acme') }, { secret: 'b' })).toMatchObject(
      { secret: 'b' },
    );
    expect(seen).toEqual([
      { tenantId: new ExactText('Acme'), ...(column === 'account' ? { account: 'x1' } : {}) },
    ]);
    expect(await enc.findById('1')).toMatchObject({ secret: 'b' });
  });
});
