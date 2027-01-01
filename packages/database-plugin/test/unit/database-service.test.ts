/* eslint-disable require-await -- interface methods must be async */
/**
 * Unit tests for DatabaseService.
 *
 * Tests cover:
 * - Constructor accepts IDatabaseAdapter + now()
 * - wrapDataSource logs when logQueries true (monotonic duration)
 * - wrapDataSource is silent when logQueries false
 * - query() delegates rawQuery
 * - migrate() throws uniform error
 * - transaction() builds UoW from scoped factory
 *
 * @module
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { DatabaseService } from '../../src/services/database-service.ts';
import { httpStatusHintOf } from '@setu-ts/common';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import type { IDatabaseAdapter, NormalizedQuery, PageResult } from '@setu-ts/common';
import {
  DatabaseTimeoutError,
  DatabaseUnavailableError,
  TenantColumnUnresolvedError,
  UnsupportedQueryFeatureError,
} from '../../src/errors.ts';
import type { IDataSource } from '@setu-ts/common';
import { DrizzleAdapter } from '../../src/adapters/drizzle/drizzle-adapter.ts';
import {
  createDrizzleDatabase,
  getDrizzleDatabase,
  getDrizzleTransaction,
} from '../../src/index.ts';
import {
  createFakeDrizzleInstance,
  createFakeDrizzleTable,
} from '../fixtures/fake-drizzle-instance.ts';

describe('DatabaseService', () => {
  let adapter: IDatabaseAdapter;
  let createDs: (entity: string) => IDataSource;
  let logs: string[];
  let service: DatabaseService;
  let nowValue = 0;

  beforeEach(async () => {
    logs = [];
    nowValue = 0;
    adapter = new MemoryAdapter() as unknown as IDatabaseAdapter;
    await adapter.connect();
    createDs = (entity: string) => {
      const ma = adapter as MemoryAdapter;
      return {
        async findAll(query) {
          return ma.queryEntities(entity, query);
        },
        async findById(id) {
          return ma.findEntityById(entity, String(id));
        },
        async create(data) {
          return ma.insertEntity(entity, data);
        },
        async update(id, data) {
          return ma.updateEntity(entity, String(id), data);
        },
        async delete(id) {
          return ma.deleteEntity(entity, String(id));
        },
        async count(where) {
          return ma.countEntities(entity, where);
        },
      };
    };
    service = new DatabaseService(
      adapter,
      createDs,
      'memory',
      {},
      { debug: (msg: string) => logs.push(msg) },
      () => {
        nowValue += 10;
        return nowValue;
      },
    );
  });

  describe('getRepository', () => {
    it('refuses transactionTimeout in its adapter options', () => {
      const options = { transactionTimeoutMs: 100, transactionTimeout: undefined };
      expect(() => new DatabaseService(adapter, createDs, 'memory', options)).toThrow(
        /transactionTimeout.*transactionTimeoutMs/,
      );
    });

    it('returns a repository', () => {
      const repo = service.getRepository('User');
      expect(repo).toBeDefined();
    });

    it('throws when service is closed', async () => {
      await service.close();
      expect(() => service.getRepository('User')).toThrow();
    });
  });

  describe('isHealthy', () => {
    it('returns true when open', async () => {
      expect(await service.isHealthy()).toBe(true);
    });

    it('returns false after close', async () => {
      await service.close();
      expect(await service.isHealthy()).toBe(false);
    });
  });

  describe('close', () => {
    it('disconnects the adapter', async () => {
      await service.close();
      expect(adapter.isReady()).toBe(false);
    });

    it('does not throw when closing twice', async () => {
      await service.close();
      await service.close();
    });
  });

  describe('query', () => {
    it('rejects for memory adapter', async () => {
      await expect(service.query('SELECT 1')).rejects.toThrow();
    });
  });

  describe('migrate', () => {
    it('rejects for all adapters', async () => {
      await expect(service.migrate()).rejects.toThrow();
    });
  });

  describe('transaction', () => {
    it('passes requested transaction options to the adapter', async () => {
      let received: unknown;
      const original = adapter.beginTransaction.bind(adapter);
      adapter.beginTransaction = (options) => {
        received = options;
        return original(options);
      };

      await service.transaction(async () => 'done', { isolation: 'serializable' });
      expect(received).toEqual({ isolation: 'serializable' });
    });

    it('commits on success', async () => {
      const result = await service.transaction(async (uow) => {
        const repo = uow.getRepository('User');
        await repo.create({ name: 'Alice' });
        return 'done';
      });
      expect(result).toBe('done');
    });

    it('rolls back on error', async () => {
      await expect(
        service.transaction(async (uow) => {
          const repo = uow.getRepository('User');
          await repo.create({ name: 'Alice' });
          throw new Error('fail');
        }),
      ).rejects.toThrow('fail');
    });

    it('throws when service is closed', async () => {
      await service.close();
      await expect(service.transaction(async () => 'no')).rejects.toThrow();
    });

    it('uses one Drizzle transaction for repositories and native access', async () => {
      const fakeDb = createFakeDrizzleInstance();
      const database = createDrizzleDatabase(fakeDb, (database, work) =>
        database.transaction(work),
      );
      const drizzleAdapter = new DrizzleAdapter({
        drizzleInstance: database,
        drizzleTables: { User: createFakeDrizzleTable('user') },
      });
      await drizzleAdapter.connect();
      const drizzleService = new DatabaseService(
        drizzleAdapter,
        (entity) => drizzleAdapter.createDataSource(entity),
        'drizzle',
      );

      expect(getDrizzleDatabase(drizzleService, database)).toBe(fakeDb);
      await drizzleService.transaction(async (uow) => {
        expect(getDrizzleTransaction(uow, database)).toBe(fakeDb);
        await uow.getRepository('User').create({ id: 'u1', name: 'Ada' });
      });
      expect(await drizzleService.getRepository('User').findById('u1')).toEqual({
        id: 'u1',
        name: 'Ada',
      });
    });
  });

  describe('logging with logQueries', () => {
    it('logs entity + operation + duration when logQueries true', async () => {
      const loggingLogs: string[] = [];
      const loggingAdapter = new MemoryAdapter() as unknown as IDatabaseAdapter;
      await loggingAdapter.connect();
      const loggingCreateDs: (entity: string) => IDataSource = (entity: string) => {
        const ma = loggingAdapter as MemoryAdapter;
        return {
          async findAll(query) {
            return ma.queryEntities(entity, query);
          },
          async findById(id) {
            return ma.findEntityById(entity, String(id));
          },
          async create(data) {
            return ma.insertEntity(entity, data);
          },
          async update(id, data) {
            return ma.updateEntity(entity, String(id), data);
          },
          async delete(id) {
            return ma.deleteEntity(entity, String(id));
          },
          async count(where) {
            return ma.countEntities(entity, where);
          },
        };
      };
      const loggingService = new DatabaseService(
        loggingAdapter,
        loggingCreateDs,
        'memory',
        { logQueries: true },
        { debug: (msg: string) => loggingLogs.push(msg) },
        () => 100,
      );

      const repo = loggingService.getRepository('User');
      await repo.create({ name: 'Alice' });
      await repo.findAll();
      expect(loggingLogs.length).toBeGreaterThanOrEqual(1);
      const logLine = loggingLogs.find((l) => l.includes('User') && l.includes('findAll'));
      expect(logLine).toBeDefined();
    });

    it('is silent when no logger provided', async () => {
      const silentAdapter = new MemoryAdapter() as unknown as IDatabaseAdapter;
      await silentAdapter.connect();
      const silentCreateDs: (entity: string) => IDataSource = (entity: string) => {
        const ma = silentAdapter as MemoryAdapter;
        return {
          async findAll(query) {
            return ma.queryEntities(entity, query);
          },
          async findById(id) {
            return ma.findEntityById(entity, String(id));
          },
          async create(data) {
            return ma.insertEntity(entity, data);
          },
          async update(id, data) {
            return ma.updateEntity(entity, String(id), data);
          },
          async delete(id) {
            return ma.deleteEntity(entity, String(id));
          },
          async count(where) {
            return ma.countEntities(entity, where);
          },
        };
      };
      const silentService = new DatabaseService(silentAdapter, silentCreateDs, 'memory', {});

      const repo = silentService.getRepository('User');
      await repo.create({ name: 'Alice' });
      await repo.findAll();
    });
  });

  describe('now() injection', () => {
    it('uses injected now() for duration', async () => {
      const adapter2 = new MemoryAdapter() as unknown as IDatabaseAdapter;
      await adapter2.connect();
      const nowLogs: number[] = [];
      const createDs2: (entity: string) => IDataSource = (entity: string) => {
        const ma = adapter2 as MemoryAdapter;
        return {
          async findAll(query) {
            return ma.queryEntities(entity, query);
          },
          async findById(id) {
            return ma.findEntityById(entity, String(id));
          },
          async create(data) {
            return ma.insertEntity(entity, data);
          },
          async update(id, data) {
            return ma.updateEntity(entity, String(id), data);
          },
          async delete(id) {
            return ma.deleteEntity(entity, String(id));
          },
          async count(where) {
            return ma.countEntities(entity, where);
          },
        };
      };
      const service2 = new DatabaseService(
        adapter2,
        createDs2,
        'memory',
        { logQueries: true },
        { debug: () => {} },
        () => {
          const t = Date.now();
          nowLogs.push(t);
          return t;
        },
      );

      const repo = service2.getRepository('User');
      await repo.create({ name: 'Alice' });
      expect(nowLogs.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('findPage forwarding through the logging wrapper', () => {
    /**
     * A data source whose members live on the PROTOTYPE — the shape a class
     * implementation of `IDataSource` has. The wrapper's `...ds` spread
     * carries only own enumerable members, so this member reaches the wrapped
     * source only through the wrapper's explicit forwarding.
     */
    class PrototypeDataSource {
      readonly #ma: MemoryAdapter;
      readonly #entity: string;

      constructor(ma: MemoryAdapter, entity: string) {
        this.#ma = ma;
        this.#entity = entity;
      }

      findAll(query: NormalizedQuery): Promise<Record<string, unknown>[]> {
        return this.#ma.queryEntities(this.#entity, query);
      }

      findById(id: string | number): Promise<Record<string, unknown> | null> {
        return this.#ma.findEntityById(this.#entity, String(id));
      }

      create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>> {
        return this.#ma.insertEntity(this.#entity, data);
      }

      update(
        id: string | number,
        data: Partial<Record<string, unknown>>,
      ): Promise<Record<string, unknown>> {
        return this.#ma.updateEntity(this.#entity, String(id), data);
      }

      delete(id: string | number): Promise<boolean> {
        return this.#ma.deleteEntity(this.#entity, String(id));
      }

      count(where: Record<string, unknown>): Promise<number> {
        return this.#ma.countEntities(this.#entity, where);
      }

      /**
       * A minimal honest page over the store: evaluate the query as-is. The
       * cursor-walk CORRECTNESS is proven against the real adapters; this
       * member only needs to exist on the prototype so the forwarding (and
       * its logging) is observable through the wrapper.
       */
      async findPage(query: NormalizedQuery): Promise<PageResult> {
        const rows = await this.#ma.queryEntities(this.#entity, query);
        return { rows, nextCursor: null };
      }
    }

    it('forwards a prototype findPage — the wrapper does not lose the member', async () => {
      // A bare object spread drops prototype members, so before the explicit
      // forwarding this configuration made `BaseRepository.findPage` refuse by
      // name on an adapter that supports cursor pagination — exactly when
      // `logQueries` was on.
      const logs: string[] = [];
      const protoAdapter = new MemoryAdapter() as unknown as IDatabaseAdapter;
      await protoAdapter.connect();
      const protoService = new DatabaseService(
        protoAdapter,
        (entity) => new PrototypeDataSource(protoAdapter as MemoryAdapter, entity),
        'memory',
        { logQueries: true },
        { debug: (msg: string) => logs.push(msg) },
        () => 10,
      );

      const repo = protoService.getRepository<{ id: string; n: number }>('User');
      await repo.create({ id: 'u1', n: 1 });
      await repo.create({ id: 'u2', n: 2 });

      const page = await repo.findPage({ orderBy: { n: 'asc' }, limit: 5 });
      expect(page.rows.map((row) => row.id)).toEqual(['u1', 'u2']);
      expect(page.nextCursor).toBeNull();
      // The forwarded operation is logged like every other member.
      expect(logs).toContain('[User] findPage');
    });

    it('logs findPage for an own-member source too, through the same override', async () => {
      // The memory adapter's data source carries `findPage` as an own
      // property, so the spread alone forwards it — but only the explicit
      // override logs it. This is the one-capability-one-implementation rule:
      // both source shapes funnel through the single logged forward.
      const logs: string[] = [];
      const ownAdapter = new MemoryAdapter() as unknown as IDatabaseAdapter;
      await ownAdapter.connect();
      const ownService = new DatabaseService(
        ownAdapter,
        (entity) => (ownAdapter as MemoryAdapter).createDataSource(entity),
        'memory',
        { logQueries: true },
        { debug: (msg: string) => logs.push(msg) },
        () => 10,
      );

      const repo = ownService.getRepository<{ id: string; n: number }>('User');
      await repo.create({ id: 'u1', n: 1 });
      const page = await repo.findPage({ orderBy: { n: 'asc' }, limit: 5 });
      expect(page.rows.map((row) => row.id)).toEqual(['u1']);
      expect(logs).toContain('[User] findPage');
    });

    it('keeps absence as absence — a source without findPage still refuses by name', async () => {
      // §3.7: absence of the member means "this adapter cannot page by
      // cursor", never "there are no more rows". The wrapper must not
      // fabricate a `findPage` for a source that has none.
      const plainAdapter = new MemoryAdapter() as unknown as IDatabaseAdapter;
      await plainAdapter.connect();
      const plainService = new DatabaseService(
        plainAdapter,
        createDs,
        'memory',
        { logQueries: true },
        { debug: () => {} },
        () => 10,
      );

      const repo = plainService.getRepository<{ id: string; n: number }>('User');
      await repo.create({ id: 'u1', n: 1 });
      // Refusals reject — never a synchronous throw (§3.12).
      await expect(repo.findPage({ orderBy: { n: 'asc' } })).rejects.toThrow(
        UnsupportedQueryFeatureError,
      );
      await expect(repo.findPage({ orderBy: { n: 'asc' } })).rejects.toThrow('no findPage member');
    });
  });
});

describe('M113g driver timeout interception', () => {
  it('returns DatabaseTimeoutError with a 504 hint and scrubbed cause', async () => {
    const adapter = new MemoryAdapter();
    const source = adapter.createDataSource('PrivateEntity');
    source.findById = () =>
      Promise.reject(
        Object.assign(
          new Error('Failed query: select secret where id = $1\nparams: private-key', {
            cause: new Error('Query read timeout'),
          }),
          { query: 'select secret where id = $1', params: ['private-key'] },
        ),
      );
    const service = new DatabaseService(adapter, () => source, 'drizzle');
    const error: unknown = await service
      .getRepository('PrivateEntity')
      .findById('private-key')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DatabaseTimeoutError);
    expect(httpStatusHintOf(error)).toEqual({
      status: 504,
      title: 'Gateway Timeout',
      detail: 'The database did not answer in time.',
      problem: { type: 'https://setu-ts.dev/errors/database-timeout', title: 'Database Timeout' },
    });
    const cause = (error as Error).cause;
    expect(cause).toBeInstanceOf(Error);
    expect(cause).not.toHaveProperty('params');
    expect((cause as Error).message).toBe('Failed query: select secret where id = $1');
    expect((cause as Error).stack).not.toContain('private-key');
    expect((cause as Error).cause).toMatchObject({ message: 'Query read timeout' });
    const bare = new DatabaseTimeoutError('bounded');
    expect(bare.name).toBe('DatabaseTimeoutError');
    expect(bare.cause).toBeUndefined();
  });

  // M139f V12-50: both are outcome-unknown 504s, but only one is a bound.
  for (const [cause, message] of [
    ['Query read timeout', 'The database did not answer within the driver call bound.'],
    [
      'Connection terminated unexpectedly',
      'The database connection closed before the call completed; the outcome is unknown.',
    ],
  ] as const) {
    it(`logs "${message}" for ${cause}, still a 504 DatabaseTimeoutError`, async () => {
      const adapter = new MemoryAdapter();
      const source = adapter.createDataSource('Entity');
      source.findById = () =>
        Promise.reject(new Error('Failed query: select 1', { cause: new Error(cause) }));
      const service = new DatabaseService(adapter, () => source, 'drizzle');
      const error: unknown = await service
        .getRepository('Entity')
        .findById('id')
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(DatabaseTimeoutError);
      expect((error as Error).message).toBe(message);
      expect(httpStatusHintOf(error)).toEqual({
        status: 504,
        title: 'Gateway Timeout',
        detail:
          cause === 'Query read timeout'
            ? 'The database did not answer in time.'
            : 'The database connection closed before the call completed.',
        problem:
          cause === 'Query read timeout'
            ? { type: 'https://setu-ts.dev/errors/database-timeout', title: 'Database Timeout' }
            : {
                type: 'https://setu-ts.dev/errors/database-connection-lost',
                title: 'Database Connection Lost',
              },
      });
    });
  }
});

it('M119e resolves the internal entity field member without widening the portable port', async () => {
  const { ENTITY_FIELD_RESOLVER, FIELD_FOR_COLUMN } =
    await import('../../src/adapters/drizzle/field-for-column.ts');
  const adapter = new MemoryAdapter();
  const source = adapter.createDataSource('User');
  for (const resolve of [
    undefined,
    (name: string) => (name === 'tenant_id' ? 'tenantId' : undefined),
  ]) {
    const service = new DatabaseService(
      adapter,
      () => ({ ...source, ...(resolve === undefined ? {} : { [FIELD_FOR_COLUMN]: resolve }) }),
      'memory',
    );
    const member = service as unknown as {
      [ENTITY_FIELD_RESOLVER]: (entity: string, name: string) => string;
    };
    expect(member[ENTITY_FIELD_RESOLVER]('User', 'tenant_id')).toBe(
      resolve === undefined ? 'tenant_id' : 'tenantId',
    );
    const absent = () => member[ENTITY_FIELD_RESOLVER]('User', 'absent');
    if (resolve === undefined) expect(absent()).toBe('absent');
    else expect(absent).toThrow(TenantColumnUnresolvedError);
  }
});

describe('M119e refused PostgreSQL input through the service', () => {
  it('normalizes every CRUD operation outside and inside transactions', async () => {
    const { InvalidFieldValueError, InvalidCursorError } = await import('@setu-ts/common');
    const driver = Object.assign(new Error('invalid value private-canary'), { code: '22P02' });
    const fail = (): Promise<never> => Promise.reject(driver);
    const source: IDataSource = {
      findById: fail,
      findAll: fail,
      create: fail,
      update: fail,
      delete: fail,
      count: fail,
      updateWhere: fail,
      deleteWhere: fail,
    };
    const adapter = new MemoryAdapter();
    adapter.beginTransaction = () =>
      Promise.resolve({
        createDataSource: () => source,
        commit: () => Promise.resolve(),
        rollback: () => Promise.resolve(),
      });
    const service = new DatabaseService(adapter, () => source, 'drizzle');
    const exercise = async (repo: ReturnType<DatabaseService['getRepository']>): Promise<void> => {
      for (const call of [
        () => repo.findById('abc'),
        () => repo.findAll(),
        () => repo.count(),
        () => repo.create({ value: 'x' }),
        () => repo.update('abc', { value: 'x' }),
        () => repo.delete('abc'),
        () => repo.updateWhere!('abc', { role: 'a' }, { value: 'x' }),
        () => repo.deleteWhere!('abc', { role: 'a' }),
      ]) {
        const error: unknown = await call().catch((error: unknown) => error);
        expect(error).toBeInstanceOf(InvalidFieldValueError);
        expect(httpStatusHintOf(error)).toEqual({
          status: 400,
          title: 'Bad Request',
          detail: 'A supplied value does not fit the type of its field.',
          problem: {
            type: 'https://setu-ts.dev/errors/invalid-field-value',
            title: 'Invalid Field Value',
          },
        });
        expect(JSON.stringify(error)).not.toContain('private-canary');
        expect(((error as Error).cause as Error).message).not.toContain('private-canary');
      }
    };
    await exercise(service.getRepository('User'));
    await service.transaction(async (uow) => {
      await exercise(uow.getRepository('User'));
    });
    const hinted = new InvalidCursorError('cursor refused', { cause: driver });
    const passthrough = new DatabaseService(
      adapter,
      () => ({ ...source, findById: () => Promise.reject(hinted) }),
      'drizzle',
    );
    await expect(passthrough.getRepository('User').findById('abc')).rejects.toBe(hinted);
  });
});

describe('refused MySQL input through the service', () => {
  for (const [code, errno, message] of [
    [
      'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
      1366,
      "Incorrect integer value: 'private-canary' for column 'value' at row 1",
    ],
    [
      'ER_TRUNCATED_WRONG_VALUE',
      1292,
      "Incorrect datetime value: 'private-canary' for column 'value' at row 1",
    ],
    ['WARN_DATA_TRUNCATED', 1265, "Data truncated for column 'value' at row 1"],
  ] as const) {
    it(`${code} answers 400 invalid-field-value`, async () => {
      const { InvalidFieldValueError } = await import('@setu-ts/common');
      // The shape Drizzle throws: its wrapper renders the bound params into the message.
      const query = 'insert into `users` (`value`) values (?)';
      const params = ['private-canary'];
      const driver = Object.assign(
        new Error(`Failed query: ${query}\nparams: ${params.join(',')}`, {
          cause: Object.assign(new Error(message), {
            code,
            errno,
            sqlMessage: message,
          }),
        }),
        { query, params },
      );
      const fail = (): Promise<never> => Promise.reject(driver);
      const source: IDataSource = {
        findById: fail,
        findAll: fail,
        create: fail,
        update: fail,
        delete: fail,
        count: fail,
        updateWhere: fail,
        deleteWhere: fail,
      };
      const service = new DatabaseService(new MemoryAdapter(), () => source, 'drizzle');
      const repo = service.getRepository('User');
      for (const call of [
        () => repo.create({ value: 'x' }),
        () => repo.update('abc', { value: 'x' }),
      ]) {
        const error: unknown = await call().catch((error: unknown) => error);
        expect(error).toBeInstanceOf(InvalidFieldValueError);
        expect(httpStatusHintOf(error)).toEqual({
          status: 400,
          title: 'Bad Request',
          detail: 'A supplied value does not fit the type of its field.',
          problem: {
            type: 'https://setu-ts.dev/errors/invalid-field-value',
            title: 'Invalid Field Value',
          },
        });
        expect(JSON.stringify(error)).not.toContain('private-canary');
        expect(((error as Error).cause as Error).message).not.toContain('private-canary');
        const inner = ((error as Error).cause as Error).cause as Error & { code?: string };
        expect(inner.message).not.toContain('private-canary');
        expect(inner.code).toBe(code);
      }
    });
  }

  it('a MySQL duplicate key stays 409 and drops the duplicated value', async () => {
    const { DuplicateKeyError, serializeError } = await import('@setu-ts/common');
    const query = 'insert into `users` (`email`) values (?)';
    const message = "Duplicate entry 'private-canary' for key 'users.email'";
    const driver = Object.assign(
      new Error(`Failed query: ${query}\nparams: private-canary`, {
        cause: Object.assign(new Error(message), {
          code: 'ER_DUP_ENTRY',
          errno: 1062,
          sqlState: 'HY000',
          sqlMessage: message,
          sql: "insert into `users` (`email`) values ('private-canary')",
          stack: `Error: ${message}\n    at PromisePool.query (mysql2.js:1:2)`,
        }),
      }),
      { query, params: ['private-canary'] },
    );
    const fail = (): Promise<never> => Promise.reject(driver);
    const source: IDataSource = {
      findById: fail,
      findAll: fail,
      create: fail,
      update: fail,
      delete: fail,
      count: fail,
      updateWhere: fail,
      deleteWhere: fail,
    };
    const memory = new MemoryAdapter();
    await memory.connect();
    const service = new DatabaseService(memory, () => source, 'drizzle');
    const error: unknown = await service
      .getRepository('User')
      .create({ value: 'x' })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(DuplicateKeyError);
    expect(httpStatusHintOf(error)?.status).toBe(409);
    const serialized = JSON.stringify(serializeError(error));
    expect(serialized).toContain('users.email');
    expect(serialized).not.toContain('private-canary');

    // Thrown on through a transaction, it is scrubbed a second time.
    const rethrown: unknown = await service
      .transaction(() => service.getRepository('User').create({ value: 'x' }))
      .catch((error: unknown) => error);
    expect(rethrown).toBeInstanceOf(DuplicateKeyError);
    expect(JSON.stringify(serializeError(rethrown))).toContain('users.email');
  });

  it('a group of failed native writes in a transaction logs no submitted value', async () => {
    const { serializeError } = await import('@setu-ts/common');
    const failed = (): Promise<never> =>
      Promise.reject(
        Object.assign(new Error('Failed query: insert\nparams: private-canary'), {
          query: 'insert',
          params: ['private-canary'],
        }),
      );
    const memory = new MemoryAdapter();
    await memory.connect();
    const service = new DatabaseService(
      memory,
      (entity) => memory.createDataSource(entity),
      'drizzle',
    );
    const error: unknown = await service
      .transaction(() => Promise.any([failed(), failed()]))
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(AggregateError);
    const serialized = JSON.stringify(serializeError(error));
    expect(serialized).toContain('Failed query: insert');
    expect(serialized).not.toContain('private-canary');
  });

  it('a 1525 wrong value in a date filter answers 400 from findAll and count, not from query()', async () => {
    const { InvalidFieldValueError, serializeError } = await import('@setu-ts/common');
    const message = "Incorrect TIMESTAMP value: 'private-canary'";
    const query = 'select * from `users` where `createdAt` = ?';
    const driver = Object.assign(
      new Error(`Failed query: ${query}\nparams: private-canary`, {
        cause: Object.assign(new Error(message), {
          code: 'ER_WRONG_VALUE',
          errno: 1525,
          sqlState: 'HY000',
          sqlMessage: message,
          sql: "select * from `users` where `createdAt` = 'private-canary'",
          stack: `Error: ${message}\n    at PromisePool.query (mysql2.js:1:2)`,
        }),
      }),
      { query, params: ['private-canary'] },
    );
    const chainText = (error: unknown): string => {
      const parts: string[] = [];
      let node: unknown = error;
      while (node instanceof Error) {
        parts.push(node.message, node.stack ?? '');
        const own: Record<string, unknown> = {};
        for (const key of Object.getOwnPropertyNames(node)) {
          if (key !== 'cause') own[key] = (node as unknown as Record<string, unknown>)[key];
        }
        parts.push(JSON.stringify(own));
        node = node.cause;
      }
      return parts.join('\n');
    };
    expect(chainText(driver)).toContain('private-canary');
    const fail = (): Promise<never> => Promise.reject(driver);
    const source: IDataSource = {
      findById: fail,
      findAll: fail,
      create: fail,
      update: fail,
      delete: fail,
      count: fail,
      updateWhere: fail,
      deleteWhere: fail,
    };
    const filter = {
      type: 'comparison',
      field: 'createdAt',
      operator: 'eq',
      value: 'private-canary',
    } as const;
    const service = new DatabaseService(new MemoryAdapter(), () => source, 'drizzle');
    const repo = service.getRepository('User');
    for (const call of [() => repo.findAll({ filter }), () => repo.count({ filter })]) {
      const error: unknown = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(InvalidFieldValueError);
      expect(httpStatusHintOf(error)).toEqual({
        status: 400,
        title: 'Bad Request',
        detail: 'A supplied value does not fit the type of its field.',
        problem: {
          type: 'https://setu-ts.dev/errors/invalid-field-value',
          title: 'Invalid Field Value',
        },
      });
      expect(JSON.stringify(serializeError(error))).not.toContain('private-canary');
      expect(chainText(error)).not.toContain('private-canary');
    }
    const adapter: IDatabaseAdapter = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      createDataSource: () => source,
      rawQuery: () => Promise.reject(driver),
      beginTransaction: () => Promise.reject(new Error('unused')),
    };
    const rawService = new DatabaseService(adapter, () => source, 'drizzle');
    const rawError: unknown = await rawService.query('select 1').catch((caught: unknown) => caught);
    expect(rawError).not.toBeInstanceOf(InvalidFieldValueError);
    expect(chainText(rawError)).not.toContain('private-canary');
  });
});

describe('refused MySQL values through Prisma', () => {
  const originalMessage = "Incorrect integer value: 'private-canary' for column 'value' at row 1";
  const prismaError = (prismaCode: string, originalCode: string): Error =>
    Object.assign(
      new Error(
        '\nInvalid `prisma.user.create()` invocation:\n\n' +
          `Database error. Code: \`${originalCode}\`. Message: \`${originalMessage}\``,
      ),
      {
        name: 'PrismaClientKnownRequestError',
        code: prismaCode,
        meta: {
          driverAdapterError: { cause: { kind: 'mysql', originalCode, originalMessage } },
        },
      },
    );
  const failingSource = (error: Error): IDataSource => {
    const fail = (): Promise<never> => Promise.reject(error);
    return {
      findById: fail,
      findAll: fail,
      create: fail,
      update: fail,
      delete: fail,
      count: fail,
      updateWhere: fail,
      deleteWhere: fail,
    };
  };

  for (const originalCode of ['1265', '1366', '1292', '1525']) {
    it(`P2039 over mariadb ${originalCode} answers 400 invalid-field-value without the value`, async () => {
      const { InvalidFieldValueError } = await import('@setu-ts/common');
      const source = failingSource(prismaError('P2039', originalCode));
      const service = new DatabaseService(new MemoryAdapter(), () => source, 'prisma');
      const error: unknown = await service
        .getRepository('User')
        .create({ value: 'x' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(InvalidFieldValueError);
      expect(httpStatusHintOf(error)).toEqual({
        status: 400,
        title: 'Bad Request',
        detail: 'A supplied value does not fit the type of its field.',
        problem: {
          type: 'https://setu-ts.dev/errors/invalid-field-value',
          title: 'Invalid Field Value',
        },
      });
      expect(JSON.stringify(error)).not.toContain('private-canary');
      expect(((error as Error).cause as Error).message).not.toContain('private-canary');
    });
  }

  it('the same P2010 error through query() does not become InvalidFieldValueError', async () => {
    const { InvalidFieldValueError } = await import('@setu-ts/common');
    const driver = prismaError('P2010', '1366');
    const adapter: IDatabaseAdapter = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      createDataSource: () => failingSource(driver),
      rawQuery: () => Promise.reject(driver),
      beginTransaction: () => Promise.reject(new Error('unused')),
    };
    const service = new DatabaseService(adapter, () => failingSource(driver), 'prisma');
    const error: unknown = await service.query('select 1').catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(InvalidFieldValueError);
    expect((error as Error).message).toBe(
      'Raw query failed (P2010): Refused value (MySQL ER_TRUNCATED_WRONG_VALUE_FOR_FIELD)',
    );
    expect(JSON.stringify(error)).not.toContain('private-canary');
  });
});

describe('mysql2 pool refusals through the service', () => {
  it('a refused connection does not read as a full pool', async () => {
    const driver = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const adapter: IDatabaseAdapter = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      createDataSource: () => {
        throw new Error('unused');
      },
      rawQuery: () => Promise.reject(driver),
      beginTransaction: () => Promise.reject(new Error('unused')),
    };
    const service = new DatabaseService(adapter, adapter.createDataSource, 'drizzle');
    await expect(service.query('select 1')).rejects.toMatchObject({
      name: 'DatabaseUnavailableError',
      reason: 'unreachable',
      message: 'The database is temporarily unavailable or could not be reached.',
      cause: driver,
    });
  });

  for (const [code, message] of [
    ['POOL_ENQUEUELIMIT', 'Queue limit reached.'],
    ['POOL_CONNLIMIT', 'No connections available.'],
  ] as const) {
    it(`${code} answers 503 database-pool-saturated`, async () => {
      const driver = Object.assign(new Error(message), { code });
      const fail = (): Promise<never> => Promise.reject(driver);
      const source: IDataSource = {
        findById: fail,
        findAll: fail,
        create: fail,
        update: fail,
        delete: fail,
        count: fail,
        updateWhere: fail,
        deleteWhere: fail,
      };
      const adapter: IDatabaseAdapter = {
        connect: () => Promise.resolve(),
        disconnect: () => Promise.resolve(),
        isReady: () => true,
        createDataSource: () => source,
        rawQuery: () => Promise.reject(driver),
        beginTransaction: () => Promise.reject(new Error('unused')),
      };
      const service = new DatabaseService(adapter, () => source, 'drizzle');
      for (const call of [
        () => service.query('select 1'),
        () => service.getRepository('User').create({ value: 'x' }),
      ]) {
        const error: unknown = await call().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(DatabaseUnavailableError);
        expect(error).toHaveProperty('reason', 'pool-saturated');
        expect(error).toHaveProperty(
          'message',
          'The database connection pool had no free connection; nothing was sent.',
        );
        expect(httpStatusHintOf(error)).toEqual({
          status: 503,
          title: 'Service Unavailable',
          detail: 'The database connection pool is busy.',
          problem: {
            type: 'https://setu-ts.dev/errors/database-pool-saturated',
            title: 'Database Pool Saturated',
          },
        });
      }
    });
  }
});

describe('M119e Prisma refusal diagnostics contain no supplied values', () => {
  for (const [name, code, message, unknownField] of [
    [
      'PrismaClientValidationError',
      undefined,
      'Unknown argument `surprise`. data: private-prisma-canary',
      true,
    ],
    [
      'PrismaClientValidationError',
      undefined,
      'Argument `age`: Invalid value provided. Expected Int, provided String. private-prisma-canary',
      false,
    ],
    [
      'PrismaClientKnownRequestError',
      'P2007',
      'Invalid input value: invalid input syntax for type uuid: private-prisma-canary',
      false,
    ],
  ] as const) {
    it(`${name} ${code ?? (unknownField ? 'unknown field' : 'value')} drops the original object and cause chain`, async () => {
      const { inspect } = await import('node:util');
      const { InvalidFieldValueError, UnknownPayloadFieldError, serializeError } =
        await import('@setu-ts/common');
      const original = Object.assign(
        new Error(message, { cause: new Error('private-prisma-canary') }),
        {
          name,
          ...(code === undefined ? {} : { code }),
          meta: { value: 'private-prisma-canary' },
        },
      );
      const source = new MemoryAdapter().createDataSource('User');
      source.findById = () =>
        Promise.reject(new Error('wrapper private-prisma-canary', { cause: original }));
      const adapter = new MemoryAdapter();
      const service = new DatabaseService(adapter, () => source, 'prisma');
      const mapped: unknown = await service
        .getRepository('User')
        .findById('private-prisma-canary')
        .catch((error: unknown) => error);
      expect(mapped).toBeInstanceOf(
        unknownField ? UnknownPayloadFieldError : InvalidFieldValueError,
      );
      const cause = (mapped as Error).cause;
      expect(cause).toBeInstanceOf(Error);
      expect(cause).not.toBe(original);
      expect(cause).toMatchObject({
        name,
        message: `Prisma refused the input (${name}${code === undefined ? '' : ` ${code}`}).`,
      });
      expect(cause).not.toHaveProperty('cause');
      for (const diagnostic of [
        inspect(mapped, { depth: null, showHidden: true }),
        (mapped as Error).message,
        JSON.stringify(serializeError(mapped)),
        JSON.stringify(httpStatusHintOf(mapped)),
      ])
        expect(diagnostic).not.toContain('private-prisma-canary');
      expect(original.message).toContain('private-prisma-canary');
    });
  }
});
