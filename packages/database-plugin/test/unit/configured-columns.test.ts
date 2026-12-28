import { describe, expect, it, vi } from 'vitest';
import { createFieldKeyring, httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';
import type { IDatabaseAdapter, IDataSource, NormalizedQuery } from '@setu-ts/common';
import { eq } from 'drizzle-orm';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { createDrizzleDataSource } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import type {
  DrizzleInstance,
  DrizzleOperators,
} from '../../src/adapters/drizzle/drizzle-adapter.ts';
import { createPrismaDataSource } from '../../src/adapters/prisma/prisma-adapter.ts';
import { compileEncryptionPlans, FieldCipher } from '../../src/encryption/field-encryption.ts';
import { encryptingDataSource } from '../../src/encryption/encrypting-data-source.ts';
import { FieldEncryptionConfigError } from '../../src/encryption/errors.ts';
import { TenantColumnUnresolvedError } from '../../src/errors.ts';
import {
  applyFieldEncryption,
  DatabaseService,
  indexPlansByEntityKey,
} from '../../src/services/database-service.ts';
import { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';

const TABLE_COLUMNS = Symbol.for('setu.database.table-columns');
const row = { id: 'id', tenantId: 'a', secret: null };

function harness(
  read?: (entity: string) => Promise<readonly string[]>,
  makeSource?: (entity: string) => IDataSource,
) {
  const findById = vi.fn(() => Promise.resolve(row));
  const create = vi.fn(() => Promise.resolve(row));
  const statement = vi.fn(() => Promise.resolve([row]));
  const source: IDataSource = {
    findById,
    create,
    findAll: statement,
    update: () => Promise.resolve(row),
    delete: () => Promise.resolve(true),
    count: () => Promise.resolve(1),
    findPage: () => Promise.resolve({ rows: [row], nextCursor: null }),
    updateWhere: () => Promise.resolve(row),
    deleteWhere: () => Promise.resolve(true),
  };
  const sourceFor = makeSource ?? (() => source);
  const adapter: IDatabaseAdapter = {
    ...(read === undefined ? {} : { [TABLE_COLUMNS]: read }),
    createDataSource: sourceFor,
    entityKey: (entity) => entity.toLowerCase(),
    fieldKey: (field) => field.toLowerCase(),
    isReady: () => true,
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    rawQuery: () => Promise.resolve([]),
    beginTransaction: () =>
      Promise.resolve({
        createDataSource: sourceFor,
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      }),
  };
  const db = new DatabaseService(adapter, sourceFor, 'custom');
  return { db, adapter, findById, create, statement, source };
}

const subtle = crypto.subtle;
const cipher = new FieldCipher(
  createFieldKeyring(subtle, {
    current: 'v1',
    keys: { v1: 'k1-secret-0123456789-0123456789-0123' },
    blindIndex: 'blind-secret-0123456789-0123456789-01',
  }),
  { subtle, randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)) },
  'refuse',
);

function encrypt(
  ctx: ReturnType<typeof harness>,
  tenantColumn?: string,
  blindColumn?: string,
): void {
  const plans = compileEncryptionPlans({
    entities: {
      Note: {
        keyFields: ['id'],
        ...(tenantColumn === undefined ? {} : { tenantColumn }),
        fields: {
          secret: blindColumn === undefined ? true : { blindIndex: { column: blindColumn } },
        },
      },
    },
  });
  applyFieldEncryption(ctx.db, { plans, cipher }, indexPlansByEntityKey(ctx.adapter, plans));
}

describe('checking configured columns through the adapter', () => {
  it('reads once per call in a cold burst, then remembers the list for tenants and aliases', async () => {
    const { promise, resolve } = Promise.withResolvers<readonly string[]>();
    const read = vi.fn<(entity: string) => Promise<readonly string[]>>(() => promise);
    const ctx = harness(read);
    const store = new DatabaseTenantDataStore(ctx.db, 'tenantId');
    const calls = Array.from({ length: 12 }, (_, i) =>
      store.findById(i === 0 ? 'a' : String(i), i % 2 === 0 ? 'Note' : 'NOTE', 'id'),
    );
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(12);
    expect(ctx.findById).not.toHaveBeenCalled();
    resolve(['id', 'tenantId']);
    const result = await Promise.all(calls);
    expect(result[0]).toBe(row);
    expect(result.slice(1)).toEqual(Array(11).fill(null));
    await store.findAll('b', 'NOTE');
    expect(read).toHaveBeenCalledTimes(12);
  });

  it('a read that never ends holds up only the call that started it', async () => {
    const read = vi
      .fn<() => Promise<readonly string[]>>()
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue(['id', 'tenantId', 'secretIndex']);
    const ctx = harness(read);
    encrypt(ctx, 'tenantId', 'secretIndex');
    const store = new DatabaseTenantDataStore(ctx.db, 'tenantId');
    void store.findById('a', 'Note', 'id');
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(1);
    expect(await store.findById('a', 'Note', 'id')).toEqual(row);
    expect(await ctx.db.getRepository('Note').findById('id')).toMatchObject({ id: 'id' });
  });

  it.each(['reject', 'empty'] as const)(
    'continues after the %s schema answer and tries again',
    async (first) => {
      const read = vi
        .fn<() => Promise<readonly string[]>>()
        .mockImplementationOnce(() =>
          first === 'reject' ? Promise.reject(new Error('metadata')) : Promise.resolve([]),
        )
        .mockResolvedValue(['id']);
      const ctx = harness(read);
      const store = new DatabaseTenantDataStore(ctx.db, 'tenantId');
      expect(await store.findById('a', 'Note', 'id')).toBe(row);
      await expect(store.findById('a', 'Note', 'id')).rejects.toBeInstanceOf(
        TenantColumnUnresolvedError,
      );
      expect(read).toHaveBeenCalledTimes(2);
      expect(ctx.findById).toHaveBeenCalledTimes(1);
    },
  );

  it('retains the tenant-column refusal when the metadata makes no claim', async () => {
    const read = vi.fn(() => Promise.resolve([]));
    const ctx = harness(read);
    const refusal = new UnknownPayloadFieldError('Note', 'tenantId');
    ctx.statement.mockRejectedValueOnce(refusal);
    await expect(
      new DatabaseTenantDataStore(ctx.db, 'tenantId').findAll('a', 'Note'),
    ).rejects.toMatchObject({ name: 'TenantColumnUnresolvedError', cause: refusal });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads again when the remembered list lacks the configured spelling, and sees a migration', async () => {
    const read = vi
      .fn<() => Promise<readonly string[]>>()
      .mockResolvedValueOnce(['id', 'tenantId'])
      .mockResolvedValueOnce(['id', 'tenantId'])
      .mockResolvedValue(['id', 'tenantId', 'org']);
    const ctx = harness(read);
    const one = new DatabaseTenantDataStore(ctx.db, 'tenantId');
    expect(await one.findById('a', 'Note', 'id')).toBe(row);
    const two = new DatabaseTenantDataStore(ctx.db);
    two.useIsolation({ kind: 'column', getTenantColumn: () => 'org' });
    await expect(two.findById('a', 'Note', 'id')).rejects.toThrow(
      /tenantColumn.*"org"|"org".*tenantColumn/,
    );
    await expect(two.findById('a', 'Note', 'id')).resolves.toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('uses the filter and the key as they were when the call was made', async () => {
    const ctx = harness(() => Promise.resolve(['id', 'part', 'tenantId']));
    const calls = vi.fn((..._args: unknown[]) => Promise.resolve(row));
    const source = ctx.source as unknown as Record<string, unknown>;
    const list = vi.fn((_query: NormalizedQuery) => Promise.resolve([row]));
    source['findAll'] = list;
    for (const method of ['findById', 'update', 'updateWhere', 'deleteWhere']) {
      source[method] = calls;
    }
    const store = (): DatabaseTenantDataStore =>
      new DatabaseTenantDataStore(
        new DatabaseService({ ...ctx.adapter }, () => ctx.source, 'custom'),
        'tenantId',
      );
    const filter = { status: 'open' };
    const found = store().find('a', 'Note', filter);
    filter.status = 'closed';
    await found;
    expect(list.mock.calls[0]![0].where).toEqual({ status: 'open', tenantId: 'a' });
    const byKey: ((s: DatabaseTenantDataStore, id: object) => Promise<unknown>)[] = [
      (s, id) => s.findById('a', 'Note', id),
      (s, id) => s.update('a', 'Note', id, { title: 'x' }),
      (s, id) => s.delete('a', 'Note', id),
      (s, id) => s.updateWhere!('a', 'Note', id, { version: 1 }, { title: 'x' }),
      (s, id) => s.deleteWhere!('a', 'Note', id, { version: 1 }),
    ];
    for (const run of byKey) {
      calls.mockClear();
      const id = { id: 'id', part: '1' };
      const pending = run(store(), id);
      id.part = '2';
      await pending;
      expect(calls.mock.calls.length).toBeGreaterThan(0);
      for (const [asked] of calls.mock.calls) expect(asked).toEqual({ id: 'id', part: '1' });
    }
  });

  it('does not read metadata from an ended unit of work view', async () => {
    const read = vi.fn(() => Promise.resolve(['id']));
    const ctx = harness(read);
    const store = new DatabaseTenantDataStore(ctx.db, 'tenantId');
    const view = await ctx.db.transaction((work) => Promise.resolve(store.withUnitOfWork(work)));
    await expect(view.findById('a', 'Note', 'id')).rejects.toThrow('The unit of work has ended');
    expect(read).not.toHaveBeenCalled();
  });

  it('does not query unconfigured repositories or encryption entries without configured columns', async () => {
    const read = vi.fn(() => Promise.resolve(['id']));
    const ctx = harness(read);
    encrypt(ctx);
    await ctx.db.getRepository('Plain').findById('id');
    await ctx.db.getRepository('Note').findById('id');
    expect(read).not.toHaveBeenCalled();
    expect(ctx.findById).toHaveBeenCalledTimes(2);
  });

  it('shares a successful schema answer between a tenant store and an encrypted repository', async () => {
    const read = vi.fn(() => Promise.resolve(['id', 'tenantId', 'secretIndex']));
    const ctx = harness(read);
    encrypt(ctx, 'tenantId', 'secretIndex');
    const store = new DatabaseTenantDataStore(ctx.db, 'tenantId');
    await store.findById('a', 'Note', 'id');
    await ctx.db.transaction((work) => work.getRepository('NOTE').findById('id'));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['tenantColumn', 'TENANTID', undefined, 'tenantId'],
    ['blindIndex.column', undefined, 'SECRETINDEX', 'secretIndex'],
  ] as const)(
    'refuses an encrypted %s spelling before direct and transaction calls',
    async (option, tenant, blind, actual) => {
      const ctx = harness(() => Promise.resolve(['id', 'tenantId', 'secretIndex']));
      encrypt(ctx, tenant, blind);
      const repo = ctx.db.getRepository('Note');
      const result = await repo.findById('id').catch((error: unknown) => error);
      expect(result).toBeInstanceOf(FieldEncryptionConfigError);
      expect(httpStatusHintOf(result)).toBeUndefined();
      expect((result as Error).message).toContain(option);
      expect((result as Error).message).toContain(`"${tenant ?? blind}"`);
      expect((result as Error).message).toContain(`"${actual}"`);
      await ctx.db.transaction(async (work) => {
        await expect(work.getRepository('Note').create({})).rejects.toBeInstanceOf(
          FieldEncryptionConfigError,
        );
      });
      expect(ctx.findById).not.toHaveBeenCalled();
      expect(ctx.create).not.toHaveBeenCalled();
    },
  );
});

function drizzleSource(find = vi.fn(() => Promise.resolve([row]))): IDataSource {
  const Note = pgTable('notes', {
    id: text('id'),
    tenantId: text('tenant_id'),
    secretIndex: text('secret_index'),
  });
  const instance = { select: () => ({ from: () => ({ where: find }) }) };
  return createDrizzleDataSource(instance as unknown as DrizzleInstance, 'Note', { Note }, {
    eq,
  } as DrizzleOperators);
}

function prismaSource(find = vi.fn(() => Promise.resolve([row])), listFields = true): IDataSource {
  const fields = {
    id: { typeName: 'String' },
    tenantId: { typeName: 'String' },
    secretIndex: { typeName: 'String' },
  };
  return createPrismaDataSource(
    {
      note: {
        ...(listFields ? { fields } : {}),
        findUnique: () => find().then(([first]) => first ?? null),
      },
    } as never,
    'Note',
  );
}

describe.each([
  ['Drizzle', drizzleSource],
  ['Prisma', prismaSource],
] as const)('%s configured column metadata', (_name, makeSource) => {
  it('refuses a missing or miscapitalized tenant column before a read', async () => {
    const find = vi.fn(() => Promise.resolve([row]));
    const { db } = harness(undefined, () => makeSource(find));
    for (const [configured, spelling] of [
      ['missing', undefined],
      ['TENANTID', 'tenantId'],
    ] as const) {
      const store = new DatabaseTenantDataStore(db, configured);
      const error = await store.findById('a', 'Note', 'id').catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(TenantColumnUnresolvedError);
      expect(httpStatusHintOf(error)).toBeUndefined();
      expect((error as Error).message).toContain('tenantColumn');
      expect((error as Error).message).toContain(`"${configured}"`);
      if (spelling !== undefined) expect((error as Error).message).toContain(`"${spelling}"`);
    }
    expect(find).not.toHaveBeenCalled();
  });

  it.each([
    ['tenantColumn', 'TENANTID', undefined, 'tenantId'],
    ['blindIndex.column', undefined, 'SECRETINDEX', 'secretIndex'],
  ] as const)(
    'refuses encryption %s when the repository is built',
    (option, tenant, blind, actual) => {
      const find = vi.fn(() => Promise.resolve([row]));
      const ctx = harness(undefined, () => makeSource(find));
      encrypt(ctx, tenant, blind);
      const build = () => ctx.db.getRepository('Note');
      expect(build).toThrow(FieldEncryptionConfigError);
      expect(build).toThrow(option);
      expect(build).toThrow(`"${tenant ?? blind}"`);
      expect(build).toThrow(`"${actual}"`);
      expect(find).not.toHaveBeenCalled();
    },
  );
});

it('uses a Drizzle property for encryption and still resolves SQL column names for tenant stores', async () => {
  const ctx = harness(undefined, () => drizzleSource());
  encrypt(ctx, 'tenant_id');
  expect(() => ctx.db.getRepository('Note')).toThrow(FieldEncryptionConfigError);
  const good = harness(undefined, () => drizzleSource());
  encrypt(good, 'tenantId', 'secretIndex');
  expect(() => good.db.getRepository('Note')).not.toThrow();
  const store = new DatabaseTenantDataStore(good.db, 'tenant_id');
  await expect(store.findById('a', 'Note', 'id')).resolves.toEqual(row);
});

it('keeps a Prisma client without a field list usable', async () => {
  const ctx = harness(undefined, () => prismaSource(undefined, false));
  encrypt(ctx, 'tenantId', 'secretIndex');
  await expect(
    new DatabaseTenantDataStore(ctx.db, 'tenantId').findById('a', 'Note', 'id'),
  ).resolves.toEqual(row);
});

const query = { where: {}, orderBy: {}, limit: 10, offset: 0, select: [] };

const encryptionCalls: Readonly<Record<string, (source: IDataSource) => Promise<unknown>>> = {
  findAll: (source) => source.findAll(query),
  findById: (source) => source.findById('id'),
  create: (source) => source.create({ id: 'new' }),
  update: (source) => source.update('id', {}),
  delete: (source) => source.delete('id'),
  count: (source) => source.count({}),
  findPage: (source) => source.findPage!(query),
  updateWhere: (source) => source.updateWhere!('id', { id: 'id' }, {}),
  deleteWhere: (source) => source.deleteWhere!('id', { id: 'id' }),
};

it.each(Object.entries(encryptionCalls))(
  'checks configured columns before encrypted %s',
  async (_method, run) => {
    const ctx = harness(() => Promise.resolve(['id']));
    const plan = compileEncryptionPlans({
      entities: { Note: { tenantColumn: 'tenantId', keyFields: ['id'], fields: { secret: true } } },
    }).get('Note')!;
    const guard = encryptingDataSource(plan, ctx.source, cipher, undefined, {
      adapter: ctx.adapter,
      entity: 'Note',
    });
    await expect(run(guard)).rejects.toBeInstanceOf(FieldEncryptionConfigError);
  },
);
