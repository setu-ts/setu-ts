/**
 * The tenant data-store bridge over a recording fake `IDatabaseService`
 * (M101c, V8-8): every method's translated `IRepository` call, the tenant
 * column spread/stamped LAST, strip-on-update, the strategy table, key
 * lookups through the repository's own `findById` (so a key not named `id`
 * works), and the factory's `CAPABILITIES.DATABASE` resolution.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  EntityKey,
  IDataSource,
  IServiceRegistry,
  ITenantIsolationStrategy,
} from '@setu-ts/common';
import {
  EntityNotFoundError,
  CAPABILITIES,
  httpStatusHintOf,
  UnknownPayloadFieldError,
} from '@setu-ts/common';

import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import type { IDatabaseService, IRepository } from '../../src/interfaces/index.ts';
import { TenantColumnUnresolvedError, TenantIdRefusedError } from '../../src/errors.ts';
import {
  createDatabaseTenantDataStore,
  DatabaseTenantDataStore,
  TenantStoreStrategyUnsupportedError,
} from '../../src/tenancy/database-tenant-data-store.ts';

/** One recorded repository call: the method and its argument. */
interface RecordedCall {
  readonly method: string;
  readonly arg: unknown;
}

/**
 * A recording `IRepository` over a fixed row set, keyed by `keyField` the way a
 * real adapter is keyed by its configured primary key — so a repository whose
 * key is not `id` answers `findById` by THAT field, as Mongo's
 * `primaryKey: 'user_id'` does.
 */
class FakeRepository implements IRepository<Record<string, unknown>, EntityKey> {
  readonly calls: RecordedCall[] = [];
  /** Rows by their primary key. */
  readonly rows = new Map<string, Record<string, unknown>>();

  constructor(
    private readonly out: Record<string, unknown>[],
    keyField = 'id',
  ) {
    for (const row of this.out) {
      this.rows.set(String(row[keyField]), row);
    }
  }

  // eslint-disable-next-line require-await
  async findAll(options?: { where?: Record<string, unknown> }): Promise<Record<string, unknown>[]> {
    this.calls.push({ method: 'findAll', arg: options });
    return this.out;
  }

  // eslint-disable-next-line require-await
  async findOne(options?: {
    where?: Record<string, unknown>;
  }): Promise<Record<string, unknown> | null> {
    this.calls.push({ method: 'findOne', arg: options });
    const where = options?.where;
    if (where === undefined) return null;
    // Honor the FULL conjoin (id AND tenant column), not just the id: a foreign
    // tenant's id must not resolve to a row.
    for (const row of this.rows.values()) {
      if (Object.entries(where).every(([key, value]) => row[key] === value)) {
        return row;
      }
    }
    return null;
  }

  // eslint-disable-next-line require-await
  async create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
    this.calls.push({ method: 'create', arg: data });
    return { id: 'new', ...data };
  }

  // eslint-disable-next-line require-await
  async update(
    id: EntityKey,
    data: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    this.calls.push({ method: 'update', arg: { id, data } });
    return { ...this.rows.get(String(id)), ...data };
  }

  // eslint-disable-next-line require-await
  async delete(id: EntityKey): Promise<boolean> {
    this.calls.push({ method: 'delete', arg: { id } });
    return this.rows.delete(String(id));
  }

  // eslint-disable-next-line require-await
  async findById(id: EntityKey): Promise<Record<string, unknown> | null> {
    this.calls.push({ method: 'findById', arg: id });
    return this.rows.get(String(id)) ?? null;
  }

  // eslint-disable-next-line require-await
  async exists(id: EntityKey): Promise<boolean> {
    return this.rows.has(String(id));
  }

  // eslint-disable-next-line require-await
  async count(): Promise<number> {
    return this.out.length;
  }

  // eslint-disable-next-line require-await
  async findPage(): Promise<never> {
    throw new Error('not used');
  }
}

/** A recording `IDatabaseService` handing out one repository per entity. */
class FakeDatabaseService implements IDatabaseService {
  readonly repos = new Map<string, FakeRepository>();
  readonly service = this;

  getRepository<Entity, Id extends EntityKey = string, Create = Partial<Entity>>(
    entity: string,
  ): IRepository<Entity, Id, Create> {
    let repo = this.repos.get(entity);
    if (repo === undefined) {
      repo = new FakeRepository([]);
      this.repos.set(entity, repo);
    }
    return repo as unknown as IRepository<Entity, Id, Create>;
  }

  // eslint-disable-next-line require-await
  async transaction(): Promise<never> {
    throw new Error('not used');
  }

  // eslint-disable-next-line require-await
  async query(): Promise<never[]> {
    throw new Error('not used');
  }

  // eslint-disable-next-line require-await
  async migrate(): Promise<void> {
    throw new Error('not used');
  }

  // eslint-disable-next-line require-await
  async isHealthy(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {}
}

const ROWS = [
  { id: '1', name: 'alpha', tenant_id: 'a' },
  { id: '2', name: 'beta', tenant_id: 'b' },
];

function storeWith(
  rows: Record<string, unknown>[] = ROWS,
  tenantColumn?: string,
): {
  store: DatabaseTenantDataStore;
  service: FakeDatabaseService;
  repo: () => FakeRepository;
} {
  const service = new FakeDatabaseService();
  service.repos.set('Patient', new FakeRepository(rows));
  const store = new DatabaseTenantDataStore(service, tenantColumn);
  return { store, service, repo: () => service.repos.get('Patient')! };
}

describe('DatabaseTenantDataStore (M101c, V8-8)', () => {
  it('M139c refuses malformed units of work before binding', () => {
    const { store } = storeWith();
    expect(typeof store.withUnitOfWork).toBe('function');
    for (const uow of [null, undefined, 0, '', {}, { getRepository: 1 }])
      expect(() => store.withUnitOfWork(uow as never)).toThrow(TypeError);
  });
  it("M139c drops another tenant's rows a repository returns despite the filter", async () => {
    // FakeRepository.findAll ignores `where`, standing in for a repository (or a unit
    // of work's repository) that does not apply the tenant filter.
    const rows = [
      { id: 'own', tenant_id: 'a' },
      { id: 'foreign', tenant_id: 'b' },
      { id: 'untagged' },
    ];
    for (const bound of [false, true]) {
      const { store: parent } = storeWith(rows);
      const repo = new FakeRepository(rows);
      const store = bound ? parent.withUnitOfWork({ getRepository: () => repo }) : parent;
      expect(await store.findAll('a', 'Patient')).toEqual([{ id: 'own', tenant_id: 'a' }]);
      expect(await store.find('a', 'Patient', { id: 'foreign' })).toEqual([
        { id: 'own', tenant_id: 'a' },
      ]);
    }
  });
  it('M139c bound and unbound views share all tenant guards and the parent column', async () => {
    for (const bound of [false, true]) {
      const { store: parent, service } = storeWith([]);
      const repo = new FakeRepository([
        { id: 'own', org_id: 'a', version: 1 },
        { id: 'foreign', org_id: 'b', version: 1 },
      ]);
      const requested: string[] = [];
      const store = bound
        ? parent.withUnitOfWork({
            getRepository: (entity) => {
              requested.push(entity);
              return repo;
            },
          })
        : parent;
      if (!bound) service.repos.set('Patient', repo);
      // Adopt after binding: the view reads its parent's current column.
      parent.useIsolation({ kind: 'column', getTenantColumn: () => 'org_id' });
      if (bound) {
        expect(store).not.toHaveProperty('useIsolation');
        expect(store).not.toHaveProperty('close');
      }
      await store.findAll('a', 'Patient');
      expect(repo.calls.at(-1)!.arg).toEqual({ where: { org_id: 'a' } });
      await store.find('a', 'Patient', { org_id: 'b' });
      expect(repo.calls.at(-1)!.arg).toEqual({ where: { org_id: 'a' } });
      expect(await store.findById('a', 'Patient', 'foreign')).toBeNull();
      expect(await store.create('a', 'Patient', { org_id: 'b' })).toEqual({
        id: 'new',
        org_id: 'a',
      });
      expect(await store.update('a', 'Patient', 'foreign', { x: 1 })).toBeNull();
      expect(await store.update('a', 'Patient', 'own', { org_id: 'b' })).toMatchObject({
        org_id: 'a',
      });
      expect(await store.update('a', 'Patient', 'own', { org_id: 'b', x: 1 })).toMatchObject({
        org_id: 'a',
        x: 1,
      });
      expect(repo.calls.at(-1)!.arg).toEqual({ id: 'own', data: { x: 1 } });
      expect(await store.delete('a', 'Patient', 'foreign')).toBe(false);
      const conditional: IRepository<Record<string, unknown>, EntityKey> = repo;
      conditional.updateWhere = (id, where, data) => {
        expect(where).toEqual({ version: 1, org_id: 'a' });
        expect(data).toEqual({ x: 2 });
        const row = repo.rows.get(String(id));
        return Promise.resolve(row?.org_id === 'a' ? { ...row, ...data } : null);
      };
      conditional.deleteWhere = (id, where) => {
        expect(where).toEqual({ version: 1, org_id: 'a' });
        return Promise.resolve(repo.rows.get(String(id))?.org_id === 'a');
      };
      expect(
        await store.updateWhere?.('a', 'Patient', 'foreign', { version: 1 }, { x: 2 }),
      ).toBeNull();
      expect(
        await store.updateWhere?.('a', 'Patient', 'own', { version: 1 }, { x: 2, org_id: 'b' }),
      ).toMatchObject({ org_id: 'a', x: 2 });
      expect(await store.deleteWhere?.('a', 'Patient', 'foreign', { version: 1 })).toBe(false);
      expect(await store.deleteWhere?.('a', 'Patient', 'own', { version: 1 })).toBe(true);
      await expect(store.deleteWhere?.('a', 'Patient', 'own', { org_id: 'b' })).rejects.toThrow(
        'must not name',
      );
      if (bound) {
        expect(requested.length).toBeGreaterThan(10);
        expect(new Set(requested)).toEqual(new Set(['Patient']));
        expect(service.repos.get('Patient')!.calls).toHaveLength(0);
      }
    }
  });
  for (const column of ['tenant_id', 'org_id']) {
    it(`conditional writes forward the ${column} predicate and strip its payload, after reading the owner`, async () => {
      const { store, repo } = storeWith([{ id: '1', [column]: 'a', name: 'old' }], column);
      const fake = repo();
      const conditional: IRepository<Record<string, unknown>, EntityKey> = fake;
      conditional.updateWhere = (id, where, data) => {
        fake.calls.push({ method: 'updateWhere', arg: { id, where, data } });
        const row = fake.rows.get(String(id));
        return Promise.resolve(
          row !== undefined && Object.entries(where).every(([key, value]) => row[key] === value)
            ? { ...row, ...data }
            : null,
        );
      };
      conditional.deleteWhere = (id, where) => {
        fake.calls.push({ method: 'deleteWhere', arg: { id, where } });
        const row = fake.rows.get(String(id));
        return Promise.resolve(
          row !== undefined &&
            Object.entries(where).every(([key, value]) => row[key] === value) &&
            fake.rows.delete(String(id)),
        );
      };
      expect(await store.update('a', 'Patient', '1', { name: 'new', [column]: 'b' })).toMatchObject(
        { name: 'new', [column]: 'a' },
      );
      expect(fake.calls).toEqual([
        // A hand-written service says nothing about how its column compares text.
        { method: 'findById', arg: '1' },
        {
          method: 'updateWhere',
          arg: { id: '1', where: { [column]: 'a' }, data: { name: 'new' } },
        },
      ]);
      expect(await store.update('b', 'Patient', '1', { name: 'bad' })).toBeNull();
      expect(await store.delete('b', 'Patient', '1')).toBe(false);
      expect(await store.delete('a', 'Patient', '1')).toBe(true);
      expect(fake.calls.filter((call) => call.method !== 'findById')).toHaveLength(2);
    });
  }
  it('refuses a tenant id with an unpaired surrogate before any database call', async () => {
    // A driver stores U+FFFD for the surrogate, which is this row's tenant.
    const { store: parent, repo } = storeWith([{ id: '1', name: 'alpha', tenant_id: 'x\uFFFD' }]);
    for (const store of [parent, parent.withUnitOfWork({ getRepository: () => repo() })]) {
      const calls = [
        () => store.findAll('x\uD800', 'Patient'),
        () => store.findById('x\uD800', 'Patient', '1'),
        () => store.find('x\uD800', 'Patient', { name: 'alpha' }),
        () => store.create('x\uD800', 'Patient', { name: 'new' }),
        () => store.update('x\uD800', 'Patient', '1', { name: 'changed' }),
        () => store.update('x\uD800', 'Patient', '1', {}),
        () => store.delete('x\uDFFF', 'Patient', '1'),
        () => store.updateWhere!('x\uD800', 'Patient', '1', { name: 'alpha' }, { name: 'b' }),
        () => store.deleteWhere!('x\uD800', 'Patient', '1', { name: 'alpha' }),
      ];
      for (const call of calls) {
        const error = await call().then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(TenantIdRefusedError);
        expect((error as Error).message).toMatch(/well-formed text/);
        expect(httpStatusHintOf(error)?.status).toBe(404);
      }
    }
    expect(repo().calls).toEqual([]);
    // Whole characters outside the basic plane are pairs, and pass.
    expect(await parent.findById('x\uFFFD', 'Patient', '1')).toMatchObject({ name: 'alpha' });
    expect(await parent.create('t\u{1F600}', 'Patient', {})).toMatchObject({
      tenant_id: 't\u{1F600}',
    });
  });

  it('findAll conjoins the tenant column to where', async () => {
    const { store, repo } = storeWith();
    await store.findAll('a', 'Patient');
    const [call] = repo().calls;
    expect(call.method).toBe('findAll');
    expect(call.arg).toEqual({ where: { tenant_id: 'a' } });
  });

  it('findById reads by key through the repository and checks the tenant column', async () => {
    const { store, repo } = storeWith();
    const row = await store.findById('a', 'Patient', '1');
    expect(repo().calls).toEqual([{ method: 'findById', arg: '1' }]);
    expect(row).toEqual(ROWS[0]);
  });

  it('findById returns null when the id is unknown', async () => {
    const { store } = storeWith();
    expect(await store.findById('a', 'Patient', '99')).toBeNull();
  });

  it("findById returns null for another tenant's row", async () => {
    const { store } = storeWith();
    expect(await store.findById('a', 'Patient', '2')).toBeNull();
  });

  it('find spreads the tenant column LAST so a caller filter cannot override it', async () => {
    const { store, repo } = storeWith();
    // A malicious filter naming the tenant column is overridden by the
    // store's own stamp, which is spread after it.
    await store.find('b', 'Patient', { tenant_id: 'a', name: 'alpha' });
    const [call] = repo().calls;
    expect(call.method).toBe('findAll');
    expect(call.arg).toEqual({ where: { name: 'alpha', tenant_id: 'b' } });
  });

  it('create stamps the tenant column LAST so a caller payload cannot override it', async () => {
    const { store, repo } = storeWith();
    await store.create('a', 'Patient', { name: 'alpha', tenant_id: 'b' });
    const [call] = repo().calls;
    expect(call.method).toBe('create');
    expect(call.arg).toEqual({ name: 'alpha', tenant_id: 'a' });
  });

  it('update looks the row up under the tenant first and strips the column from the payload', async () => {
    const { store, repo } = storeWith();
    const updated = await store.update('a', 'Patient', '1', { name: 'renamed', tenant_id: 'b' });
    const [lookup, write] = repo().calls;
    expect(lookup).toEqual({ method: 'findById', arg: '1' });
    expect(write.method).toBe('update');
    expect(write.arg).toEqual({ id: '1', data: { name: 'renamed' } });
    expect(updated).toMatchObject({ id: '1', name: 'renamed' });
  });

  it('update with nothing left after stripping answers the owned row and writes nothing', async () => {
    for (const payload of [{}, { tenant_id: 'b' }]) {
      const { store, repo } = storeWith();
      expect(await store.update('a', 'Patient', '1', payload)).toEqual({
        id: '1',
        name: 'alpha',
        tenant_id: 'a',
      });
      expect(await store.update('b', 'Patient', '1', payload)).toBeNull();
      expect(repo().calls.map((c) => c.method)).toEqual(['findById', 'findById']);
      expect(repo().rows.get('1')).toEqual({ id: '1', name: 'alpha', tenant_id: 'a' });
    }
  });

  it('update returns null when the id is unknown under the tenant (no write)', async () => {
    const { store, repo } = storeWith();
    expect(await store.update('a', 'Patient', '2', { name: 'x' })).toBeNull();
    expect(repo().calls.map((c) => c.method)).toEqual(['findById']);
  });

  it('delete looks the row up under the tenant first and returns false when absent', async () => {
    const { store, repo } = storeWith();
    expect(await store.delete('a', 'Patient', '2')).toBe(false);
    expect(repo().calls.map((c) => c.method)).toEqual(['findById']);
  });

  it('delete removes the row when it exists under the tenant', async () => {
    const { store, repo } = storeWith();
    expect(await store.delete('a', 'Patient', '1')).toBe(true);
    expect(repo().calls.map((c) => c.method)).toEqual(['findById', 'delete']);
  });

  it('answers null for a row deleted between the ownership read and the update', async () => {
    const { store, repo } = storeWith();
    const fake = repo();
    const missing = new EntityNotFoundError("The 'Patient' record does not exist.");
    fake.update = () => {
      fake.rows.delete('1');
      return Promise.reject(missing);
    };
    expect(await store.update('a', 'Patient', '1', { name: 'x' })).toBeNull();
  });

  it('keeps a not-found error about another record, and any other error, an error', async () => {
    for (const error of [
      new EntityNotFoundError("The 'Other' record does not exist."),
      new Error('x'),
    ]) {
      const { store, repo } = storeWith();
      repo().update = () => Promise.reject(error);
      await expect(store.update('a', 'Patient', '1', { name: 'x' })).rejects.toBe(error);
    }
  });

  it('refuses to return an update the race retargeted to another tenant', async () => {
    // The ownership check and the write are two calls; if the row under the id
    // changed tenant in between, the written row must not be handed back.
    const { store, repo } = storeWith();
    const fake = repo();
    fake.update = (id: EntityKey, data: Partial<Record<string, unknown>>) => {
      fake.calls.push({ method: 'update', arg: { id, data } });
      return Promise.resolve({ id, name: 'secret-of-b', tenant_id: 'b', ...data });
    };
    const refusal = await store.update('a', 'Patient', '1', { name: 'x' }).catch((e: Error) => e);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(/changed tenant/);
    expect((refusal as Error).message).not.toContain('secret-of-b');
  });

  it('find refuses operator-shaped filters and accepts scalar equality', async () => {
    const { store, repo } = storeWith();
    for (const filter of [
      { $where: 'sleep(1) || true' },
      { name: { $ne: null } },
      { name: ['a'] },
    ]) {
      await expect(store.find('a', 'Patient', filter)).rejects.toThrow(TypeError);
    }
    expect(repo().calls).toEqual([]); // nothing reached the backend
    await store.find('a', 'Patient', {
      name: 'alpha',
      at: new Date(0),
      gone: null,
      n: 1,
      ok: true,
    });
    expect(repo().calls).toHaveLength(1);
  });

  it('addresses an entity whose primary key is not `id` (findById, update, delete)', async () => {
    // A repository keyed by `user_id`, the shape a Mongo `primaryKey: 'user_id'`
    // mapping has. A bridge that wrote `where: { id }` answered not-found for
    // every row here while the row stayed in the store.
    const service = new FakeDatabaseService();
    const repo = new FakeRepository([{ user_id: 'u-1', name: 'Ann', tenant_id: 'a' }], 'user_id');
    service.repos.set('User', repo);
    const store = new DatabaseTenantDataStore(service);

    expect(await store.findById('a', 'User', 'u-1')).toMatchObject({ user_id: 'u-1' });
    expect(await store.findById('b', 'User', 'u-1')).toBeNull();
    expect(await store.update('a', 'User', 'u-1', { name: 'Ann2' })).toMatchObject({
      name: 'Ann2',
    });
    expect(await store.delete('b', 'User', 'u-1')).toBe(false);
    expect(await store.delete('a', 'User', 'u-1')).toBe(true);
    expect(repo.rows.size).toBe(0);
  });

  it('a custom tenantColumn is used for the stamp and the conjoin', async () => {
    const { store, repo } = storeWith(ROWS, 'org_id');
    await store.findAll('a', 'Patient');
    expect(repo().calls[0].arg).toEqual({ where: { org_id: 'a' } });
  });
});

describe('DatabaseTenantDataStore.useIsolation — the strategy table (M101c, §3.4)', () => {
  // A table the test iterates rather than prose: a fourth kind forces a
  // decision instead of drifting silently (the M90h secrets-table rule).
  const TABLE = [
    {
      kind: 'column',
      strategy: { kind: 'column' as const, getTenantColumn: () => 'tenant_id' },
      expected: 'adopts',
    },
    {
      kind: 'schema',
      strategy: { kind: 'schema' as const, resolveSchema: (t: string) => `s_${t}` },
      expected: 'throws',
    },
    {
      kind: 'database',
      strategy: { kind: 'database' as const, resolveDatabase: (t: string) => `db_${t}` },
      expected: 'throws',
    },
  ] as const;

  for (const row of TABLE) {
    it(`kind '${row.kind}' → ${row.expected}`, () => {
      const { store } = storeWith();
      if (row.expected === 'adopts') {
        expect(() => store.useIsolation(row.strategy)).not.toThrow();
        // The adopted column is used for the conjoin.
        return;
      }
      expect(() => store.useIsolation(row.strategy)).toThrow(TenantStoreStrategyUnsupportedError);
    });
  }

  it('a column strategy naming a different column than tenantColumn throws naming both', () => {
    const { store } = storeWith(ROWS, 'org_id');
    expect(() =>
      store.useIsolation({ kind: 'column', getTenantColumn: () => 'tenant_id' }),
    ).toThrow(/org_id.*tenant_id|tenant_id.*org_id/);
  });

  it('a column strategy agreeing with tenantColumn adopts cleanly', () => {
    const { store } = storeWith(ROWS, 'tenant_id');
    expect(() =>
      store.useIsolation({ kind: 'column', getTenantColumn: () => 'tenant_id' }),
    ).not.toThrow();
  });
});

describe('createDatabaseTenantDataStore (M101c, V8-8)', () => {
  it('returns a factory that resolves CAPABILITIES.DATABASE from the registry it is handed', () => {
    const service = new FakeDatabaseService();
    const services: IServiceRegistry = {
      get: (token: string) => {
        expect(token).toBe(CAPABILITIES.DATABASE);
        return service;
      },
      register: () => {},
      registerFactory: () => {},
      getAll: () => [],
      has: () => true,
    } as unknown as IServiceRegistry;

    const store = createDatabaseTenantDataStore()(services);
    expect(store).toBeInstanceOf(DatabaseTenantDataStore);
  });

  it("takes its column from the plugin's strategy, with no second place to name it", async () => {
    const service = new FakeDatabaseService();
    service.repos.set('Patient', new FakeRepository(ROWS));
    const services = { get: () => service } as unknown as IServiceRegistry;
    const store = createDatabaseTenantDataStore()(services);
    store.useIsolation?.({ kind: 'column', getTenantColumn: () => 'org_id' });
    await store.findAll('a', 'Patient');
    expect(service.repos.get('Patient')!.calls[0].arg).toEqual({ where: { org_id: 'a' } });
  });
});

describe('M119e resolved tenant field', () => {
  it('caches resolution and uses it for every read, stamp, strip and write predicate', async () => {
    const { ENTITY_FIELD_RESOLVER } =
      await import('../../src/adapters/drizzle/field-for-column.ts');
    const { store, service, repo } = storeWith([{ id: '1', tenantId: 'a', name: 'old' }]);
    const resolutions: string[] = [];
    Object.assign(service, {
      [ENTITY_FIELD_RESOLVER]: (entity: string, column: string) => {
        resolutions.push(`${entity}:${column}`);
        return 'tenantId';
      },
    });
    await store.findAll('a', 'Patient');
    expect(repo().calls.pop()?.arg).toEqual({ where: { tenantId: 'a' } });
    await store.find('a', 'Patient', { tenantId: 'b' });
    expect(repo().calls.pop()?.arg).toEqual({ where: { tenantId: 'a' } });
    expect(await store.findById('a', 'Patient', '1')).toMatchObject({ tenantId: 'a' });
    expect(await store.findById('b', 'Patient', '1')).toBeNull();
    await store.create('a', 'Patient', { id: '2', tenantId: 'b' });
    expect(repo().calls.pop()?.arg).toMatchObject({ tenantId: 'a' });
    await store.update('a', 'Patient', '1', { name: 'new', tenantId: 'b' });
    expect(repo().calls.pop()?.arg).toMatchObject({ data: { name: 'new' } });
    const conditional: IRepository<Record<string, unknown>, EntityKey> = repo();
    conditional.updateWhere = (id, where, data) => {
      expect(where).toEqual({ tenantId: 'a' });
      expect(data).toEqual({ name: 'conditional' });
      return Promise.resolve({ id, ...data, tenantId: 'a' });
    };
    conditional.deleteWhere = (id, where) => {
      expect(id).toBe('1');
      expect(where).toEqual({ tenantId: 'a' });
      return Promise.resolve(true);
    };
    await store.update('a', 'Patient', '1', { name: 'conditional', tenantId: 'b' });
    expect(await store.delete('a', 'Patient', '1')).toBe(true);
    expect(resolutions).toEqual(['Patient:tenant_id']);
  });
  it('fails unresolved columns before all repository I/O', async () => {
    const { ENTITY_FIELD_RESOLVER } =
      await import('../../src/adapters/drizzle/field-for-column.ts');
    const { TenantColumnUnresolvedError } = await import('../../src/errors.ts');
    const { store, service, repo } = storeWith();
    Object.assign(service, { [ENTITY_FIELD_RESOLVER]: () => undefined });
    for (const call of [
      () => store.findAll('a', 'Patient'),
      () => store.find('a', 'Patient', {}),
      () => store.findById('a', 'Patient', '1'),
      () => store.create('a', 'Patient', {}),
      () => store.update('a', 'Patient', '1', { name: 'x' }),
      () => store.delete('a', 'Patient', '1'),
    ]) {
      await expect(call()).rejects.toThrow(TenantColumnUnresolvedError);
    }
    expect(repo().calls).toEqual([]);
  });
});

describe('an adapter that refuses a column only when it runs', () => {
  it('names the tenant column as the configuration fault, and no other field', async () => {
    const service = new FakeDatabaseService();
    const repo = service.getRepository('Note') as unknown as FakeRepository;
    const store = new DatabaseTenantDataStore(service, 'tenantId');
    const answer = (refusal: unknown): Promise<unknown> => {
      repo.findAll = () => Promise.reject(refusal);
      return store.findAll('t1', 'Note').catch((error: unknown) => error);
    };
    const own = new UnknownPayloadFieldError('Note', 'tenantId');
    const mapped = await answer(own);
    expect(mapped).toBeInstanceOf(TenantColumnUnresolvedError);
    expect((mapped as Error).cause).toBe(own);
    for (const other of [
      new UnknownPayloadFieldError('Note', 'tenantIdentity'),
      new UnknownPayloadFieldError('Other', 'tenantId'),
      new Error(own.message),
    ]) {
      expect(await answer(other)).toBe(other);
    }
  });

  it('leaves a longer name alone, which the message does not show whole', async () => {
    const service = new FakeDatabaseService();
    const repo = service.getRepository('Note') as unknown as FakeRepository;
    const refusal = new UnknownPayloadFieldError('Note', `${'t'.repeat(64)}_b`);
    repo.findAll = () => Promise.reject(refusal);
    const store = new DatabaseTenantDataStore(service, `${'t'.repeat(64)}_a`);
    expect(await store.findAll('t1', 'Note').catch((error: unknown) => error)).toBe(refusal);
  });

  /** A custom adapter whose row has no tenant, and whose list read answers `read`. */
  const custom = (read: () => Promise<Record<string, unknown>[]>): DatabaseService => {
    const adapter = new MemoryAdapter();
    const source = (entity: string): IDataSource => ({
      ...adapter.createDataSource(entity),
      findById: () => Promise.resolve({ id: 'n1', title: 'one' }),
      findAll: read,
    });
    adapter.beginTransaction = () =>
      Promise.resolve({
        createDataSource: source,
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      });
    return new DatabaseService(adapter, source, 'custom');
  };

  it('answers no row when the read fails for another reason, but fails a unit of work', async () => {
    const refusal = new Error('no scan');
    const service = custom(() => Promise.reject(refusal));
    const store = new DatabaseTenantDataStore(service, 'tenantId');
    expect(await store.findById('t1', 'Note', 'n1')).toBeNull();
    // The failed read can have ended the transaction, so its error must be seen.
    const error = await service
      .transaction((unitOfWork) => store.withUnitOfWork(unitOfWork).findById('t1', 'Note', 'n1'))
      .catch((error: unknown) => error);
    expect(error).toBe(refusal);
  });

  it('reads once for an entity whose rows can lack the field', async () => {
    let reads = 0;
    const service = custom(() => {
      reads += 1;
      return Promise.resolve([]);
    });
    const store = new DatabaseTenantDataStore(service);
    for (let call = 0; call < 3; call += 1) {
      expect(await store.findById('t1', 'Note', 'n1')).toBeNull();
    }
    await service.transaction((unitOfWork) =>
      store.withUnitOfWork(unitOfWork).findById('t1', 'Note', 'n1'),
    );
    expect(reads).toBe(1);
    // Another column is another question.
    store.useIsolation({
      kind: 'column',
      getTenantColumn: () => 'org',
    } as ITenantIsolationStrategy);
    await store.findById('t1', 'Note', 'n1');
    expect(reads).toBe(2);
  });
});
