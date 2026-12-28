/**
 * The names a write may use: tenant stores, write stamps and field encryption
 * hold a name to the configured spelling of their columns on an adapter whose
 * database ignores case, and a tenant store takes the entity's own columns only.
 */
import { describe, expect, it } from 'vitest';
import { createFieldKeyring, httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';
import type { IDatabaseAdapter } from '@setu-ts/common';
import { D1Adapter } from '../../../cloudflare-plugin/src/database/d1-adapter.ts';
import { SqliteD1 } from '../../../cloudflare-plugin/test/d1-fakes.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { compileEncryptionPlans, FieldCipher } from '../../src/encryption/field-encryption.ts';
import { spellingCheck } from '../../src/query/field-names.ts';
import {
  applyFieldEncryption,
  DatabaseService,
  entityKeyFunctionOf,
  indexPlansByEntityKey,
} from '../../src/services/database-service.ts';
import { DataChangeHooks } from '../../src/services/data-change-hooks.ts';
import { compileWriteStamps } from '../../src/services/write-stamps.ts';
import { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';
import type { DatabaseEncryptionOptions, WriteStampOptions } from '../../src/interfaces/index.ts';

const DDL =
  'CREATE TABLE docs (id TEXT PRIMARY KEY, tenant_id TEXT, title TEXT, secret TEXT,' +
  ' secret_index TEXT, created_by TEXT, updated_by TEXT)';
const subtle = globalThis.crypto.subtle;
const STAMPS = {
  entities: ['docs'],
  fields: {
    createdAt: false,
    updatedAt: false,
    createdBy: 'created_by',
    updatedBy: 'updated_by',
  },
  actor: () => 'ann',
} as unknown as WriteStampOptions;

async function serviceOver(
  adapter: IDatabaseAdapter,
  options: {
    stamps?: WriteStampOptions;
    encryption?: DatabaseEncryptionOptions;
    hooks?: DataChangeHooks;
  } = {},
): Promise<DatabaseService> {
  await adapter.connect();
  const cipher = new FieldCipher(
    createFieldKeyring(subtle, {
      current: 'v1',
      keys: { v1: 'k1-secret-0123456789-0123456789-0123' },
      blindIndex: 'blind-secret-0123456789-0123456789-01',
    }),
    { subtle, randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) },
    'refuse',
  );
  const service = new DatabaseService(
    adapter,
    (entity) => adapter.createDataSource(entity),
    'custom',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    options.hooks,
    compileWriteStamps(options.stamps, () => 0, entityKeyFunctionOf(adapter)),
  );
  if (options.encryption !== undefined) {
    const plans = compileEncryptionPlans(options.encryption);
    applyFieldEncryption(service, { plans, cipher }, indexPlansByEntityKey(adapter, plans));
  }
  return service;
}

/** The message of what `run` refused, checked to answer 400. */
async function refusal(run: () => Promise<unknown>): Promise<string> {
  const error = await run().then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(UnknownPayloadFieldError);
  expect(httpStatusHintOf(error)?.status).toBe(400);
  return (error as Error).message;
}

describe('spellingCheck', () => {
  it('refuses another spelling of a known column only', () => {
    const check = spellingCheck('docs', (name) => name.toLowerCase(), ['tenantId', 'TITLE']);
    check(['tenantId', 'TITLE', 'other', 'OTHER']);
    for (const name of ['tenantid', 'TENANTID', 'title']) {
      expect(() => check(['other', name])).toThrow(UnknownPayloadFieldError);
    }
  });

  it('compares exact names without a fieldKey', () => {
    expect(() => spellingCheck('docs', undefined, ['tenantId'])(['TENANTID'])).not.toThrow();
  });
});

describe('a tenant store over a database that ignores the case of a column name', () => {
  it('takes the tenant column in its configured spelling only', async () => {
    const db = new SqliteD1(DDL);
    const service = await serviceOver(new D1Adapter(db));
    const store = new DatabaseTenantDataStore(service, 'tenant_id');
    await store.create('a', 'docs', { id: '1', title: 'x', tenant_id: 'b' });
    const before = db.executed.length;
    await service.transaction(async (uow) => {
      for (const view of [store, store.withUnitOfWork(uow)]) {
        for (const run of [
          () => view.create('a', 'docs', { id: '2', TENANT_ID: 'b' }),
          () => view.update('a', 'docs', '1', { TENANT_ID: 'b' }),
          () => view.updateWhere!('a', 'docs', '1', { title: 'x' }, { Tenant_Id: 'b' }),
        ]) {
          expect((await refusal(run)).toLowerCase()).toContain('tenant_id');
        }
      }
    });
    expect(db.executed).toHaveLength(before);
  });

  it('keeps a condition and a record key within the tenant, in any spelling', async () => {
    const service = await serviceOver(new D1Adapter(new SqliteD1(DDL)));
    const store = new DatabaseTenantDataStore(service, 'tenant_id');
    await store.create('a', 'docs', { id: '1', title: 'x' });
    await store.create('b', 'docs', { id: '2', title: 'y' });
    const before = await service.getRepository('docs').findAll();
    expect(await store.find('a', 'docs', { TENANT_ID: 'a' })).toHaveLength(1);
    expect(await store.find('a', 'docs', { TENANT_ID: 'b' })).toEqual([]);
    for (const TENANT_ID of ['a', 'b']) {
      expect(await store.updateWhere!('a', 'docs', '2', { TENANT_ID }, { title: 'z' })).toBeNull();
      expect(await store.deleteWhere!('a', 'docs', '2', { TENANT_ID })).toBe(false);
    }
    for (const run of [
      () => store.findById('a', 'docs', { ID: '2' }),
      () => store.update('a', 'docs', { ID: '2' }, { title: 'z' }),
      () => store.delete('a', 'docs', { ID: '2' }),
    ]) {
      await expect(run()).rejects.toThrow("missing required column 'id'");
    }
    expect(await service.getRepository('docs').findAll()).toEqual(before);
  });

  it('takes another column in any spelling', async () => {
    const service = await serviceOver(new D1Adapter(new SqliteD1(DDL)));
    const store = new DatabaseTenantDataStore(service, 'tenant_id');
    await store.create('a', 'docs', { id: '1', title: 'x' });
    expect(await store.update('a', 'docs', '1', { TITLE: 'y' })).toMatchObject({
      tenant_id: 'a',
      title: 'y',
    });
  });
});

describe('write stamps over a database that ignores the case of a column name', () => {
  it('take the stamped fields in their configured spelling only', async () => {
    const repo = (
      await serviceOver(new D1Adapter(new SqliteD1(DDL)), { stamps: STAMPS })
    ).getRepository<Record<string, unknown>>('docs');
    await repo.create({ id: '1' });
    expect(await refusal(() => repo.create({ id: '2', CREATED_BY: 'bo' }))).toContain('CREATED_BY');
    expect(await refusal(() => repo.update('1', { Updated_By: 'bo' }))).toContain('Updated_By');
    expect(
      await refusal(() => repo.updateWhere!('1', { created_by: 'ann' }, { CREATED_BY: 'bo' })),
    ).toContain('CREATED_BY');
    expect(await repo.findById('1')).toMatchObject({ created_by: 'ann', updated_by: 'ann' });
  });

  it('are kept when the caller changes its object during the write', async () => {
    const hooks = new DataChangeHooks();
    // The subscription keeps the write running while the object changes below.
    hooks.subscribe({ entities: ['docs'], before: true }, () => Promise.resolve());
    const service = await serviceOver(new D1Adapter(new SqliteD1(DDL)), { stamps: STAMPS, hooks });
    const created: Record<string, unknown> = { id: '1', title: 'new' };
    const create = service.getRepository('docs').create(created);
    created['title'] = 'changed';
    await create;
    expect(await service.getRepository('docs').findById('1')).toMatchObject({ title: 'new' });
    await service.transaction(async (uow) => {
      const data: Record<string, unknown> = { title: 'x' };
      const write = uow.getRepository('docs').update('1', data);
      data['CREATED_BY'] = 'bo';
      await write;
    });
    expect(await service.getRepository('docs').findById('1')).toMatchObject({
      created_by: 'ann',
      title: 'x',
    });
  });
});

describe('field encryption over a database that ignores the case of a column name', () => {
  it('takes the encrypted, index and tenant columns in their configured spelling only', async () => {
    const encryption = {
      entities: {
        docs: {
          keyFields: ['id'],
          tenantColumn: 'tenant_id',
          fields: { secret: { blindIndex: { column: 'secret_index' } } },
        },
      },
    } as DatabaseEncryptionOptions;
    const db = new SqliteD1(DDL);
    const repo = (await serviceOver(new D1Adapter(db), { encryption })).getRepository<
      Record<string, unknown>
    >('docs');
    await repo.create({ id: '1', tenant_id: 'a', secret: 's' });
    for (const name of ['SECRET', 'Secret_Index', 'TENANT_ID']) {
      const only = { [name]: 's' };
      for (const run of [
        () => repo.create({ id: '2', tenant_id: 'a', ...only }),
        () => repo.update('1', { tenant_id: 'a', ...only }),
        () => repo.findAll({ where: { tenant_id: 'a', ...only } }),
        () => repo.findAll({ orderBy: { [name]: 'asc' } }),
        () => repo.findAll({ select: [name] }),
      ]) {
        expect(await refusal(run)).toContain(name);
      }
    }
    const sent = db.executed.map(({ sql }) => sql).filter((sql) => !sql.startsWith('SELECT'));
    expect(sent).toEqual(['PRAGMA table_xinfo("docs")', expect.stringMatching(/^INSERT INTO/)]);
    expect(await repo.findAll({ where: { tenant_id: 'a', secret: 's' } })).toHaveLength(1);
  });
});

describe('a tenant store on Prisma', () => {
  const columns = Object.fromEntries(
    ['id', 'tenant_id', 'title'].map((name) => [name, { typeName: 'String' }]),
  );
  async function prismaStore(fields?: Record<string, { typeName: string }>) {
    const calls: unknown[] = [];
    const record = (args: { data?: unknown }) => {
      if (args.data !== undefined) calls.push(args.data);
      return Promise.resolve({ id: '1', tenant_id: 'a' });
    };
    const docs = {
      ...(fields === undefined ? {} : { fields }),
      create: record,
      update: record,
      updateMany: () => Promise.resolve({ count: 1 }),
      findUnique: record,
      findFirst: record,
      findMany: () => Promise.resolve([{ id: '1', tenant_id: 'a' }]),
      deleteMany: () => Promise.resolve({ count: 0 }),
      count: () => Promise.resolve(1),
    };
    const client = {
      _activeProvider: 'postgresql',
      docs,
      $connect: () => Promise.resolve(),
      $disconnect: () => Promise.resolve(),
      $queryRawUnsafe: () => Promise.resolve([]),
      $transaction: (work: (tx: unknown) => unknown) => Promise.resolve(work(client)),
    };
    const service = await serviceOver(new PrismaAdapter({ prismaClient: client } as never));
    return { calls, store: new DatabaseTenantDataStore(service, 'tenant_id'), service };
  }

  it.each([
    ['the client lists the columns', columns],
    ['the client lists none', undefined],
  ])('takes the columns of the model only, when %s', async (_label, fields) => {
    const { calls, store } = await prismaStore(fields);
    for (const lines of [{ create: { title: 'x' } }, { connect: { id: '2' } }, { set: [] }]) {
      for (const run of [
        () => store.create('a', 'docs', { id: '1', lines }),
        () => store.update('a', 'docs', '1', { lines }),
        () => store.updateWhere!('a', 'docs', '1', { title: 'x' }, { lines }),
      ]) {
        expect(await refusal(run)).toContain('lines');
      }
    }
    expect(calls).toEqual([]);
    await store.create('a', 'docs', { id: '1', title: 'x', lines: undefined });
    expect(calls).toMatchObject([{ id: '1', title: 'x', tenant_id: 'a' }]);
  });

  it('writes the data it checked', async () => {
    const { calls, store } = await prismaStore(columns);
    const changing = () => {
      let reads = 0;
      return Object.defineProperty({ title: 'x' }, 'lines', {
        enumerable: true,
        get: () => (reads++ === 0 ? undefined : { create: {} }),
      }) as Record<string, unknown>;
    };
    await store.create('a', 'docs', changing());
    await store.update('a', 'docs', '1', changing());
    await store.updateWhere!('a', 'docs', '1', { title: 'q' }, changing());
    expect(calls).toHaveLength(3);
    for (const data of calls) expect((data as { lines?: unknown }).lines).toBeUndefined();
  });

  it('takes an object Prisma reads as one value when the client lists no columns', async () => {
    const { calls, store } = await prismaStore();
    class Lines {
      readonly create = { title: 'x' };
    }
    expect(
      await refusal(() => store.create('a', 'docs', { id: '1', lines: new Lines() })),
    ).toContain('lines');
    // A function is no value of a column.
    const own = { id: '1', toJSON: () => ({ id: '1', lines: { create: {} } }) };
    expect(await refusal(() => store.create('a', 'docs', own))).toContain('toJSON');
    const one = {
      at: new Date(0),
      bytes: new Uint8Array(1),
      n: { d: [1], e: 0, s: 1, toFixed: () => '1' },
      js: new (class {
        _getName(): string {
          return 'DbNull';
        }
      })(),
      none: null,
      tags: ['x'],
    };
    await store.create('a', 'docs', { id: '1', ...one });
    expect(Object.keys(calls[0] as object)).toEqual(expect.arrayContaining(Object.keys(one)));
  });

  it('answers the same for a relation, whoever the row belongs to', async () => {
    const { calls, store } = await prismaStore(columns);
    const lines = { create: { title: 'x' } };
    for (const tenant of ['a', 'b']) {
      expect(await refusal(() => store.update(tenant, 'docs', '1', { lines }))).toContain('lines');
    }
    expect(calls).toEqual([]);
  });
});

describe('a tenant store over an adapter without fieldKey', () => {
  it('takes names as they are', async () => {
    const service = await serviceOver(new MemoryAdapter());
    const store = new DatabaseTenantDataStore(service, 'tenant_id');
    expect(await store.create('a', 'docs', { id: '1', TENANT_ID: 'b' })).toEqual({
      id: '1',
      TENANT_ID: 'b',
      tenant_id: 'a',
    });
  });
});
