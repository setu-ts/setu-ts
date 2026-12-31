/**
 * Automatic recording of data changes (opt-in per entity) through a REAL kernel app:
 * `DatabasePlugin({ type: 'memory' })` plus `AuditPlugin({ storage:
 * 'database', options: { client }, record: { dataChanges: { entities:
 * ['orders'] } } })`, where the client writes through the SAME memory
 * database the audit rows live in. A create/update/delete on `orders` each
 * leaves one audit row read back through `query()`; `before` appears only
 * when asked; the audit table is never recorded, even when listed; a write to
 * an unlisted entity leaves no row; an audit write that rejects rolls the
 * data change back; the two configured refusals fire at start with
 * `AuditRecordingUnavailableError`; and redaction applies to the recorded
 * `before`/`after` exactly as for `log()`.
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin, MemoryAdapter } from '@setu-ts/database-plugin';
import type { DatabaseEncryptionOptions, IDatabaseService } from '@setu-ts/database-plugin';
import { CAPABILITIES, createCapabilityToken, createFieldKeyring } from '@setu-ts/common';
import type {
  IAdapterTransaction,
  IApplication,
  IAuditLogger,
  IDataSource,
  IDatabaseAdapter,
  IPluginContext,
  IRuntimeServices,
  RedactionPolicy,
  TransactionOptions,
} from '@setu-ts/common';
import {
  AuditPlugin,
  AuditRecordingUnavailableError,
  DatabaseAuditStorage,
  verifyAuditEntries,
} from '../../src/index.ts';
import type { AuditIntegrityOptions, AuditRecordOptions, IAuditDbClient } from '../../src/index.ts';
import { dataChangeResourceId } from '../../src/recording/auto-record.ts';

const SECRET = 'recording-secret-that-is-at-least-32-bytes';
const KEYS: AuditIntegrityOptions['keys'] = { k1: SECRET };

/** Field-encryption material for the encrypted-record test: at least 32 bytes. */
const FIELD_KEY = 'record-field-secret-0123456789-0123456789-01';

interface Harness {
  readonly app: IApplication;
  readonly db: IDatabaseService;
  /** A sibling storage over the SAME client: the read-back path under test. */
  readonly audit: DatabaseAuditStorage;
}

interface HarnessOptions {
  readonly record: NonNullable<AuditRecordOptions['dataChanges']>;
  readonly table?: string;
  readonly redaction?: RedactionPolicy;
  readonly integrity?: AuditIntegrityOptions;
  readonly adapter?: IDatabaseAdapter;
  readonly encryption?: DatabaseEncryptionOptions;
  /** Names a NAMED `DatabasePlugin` instance. */
  readonly databaseName?: string;
}

/**
 * Starts the real app and hands back its database service plus a sibling
 * audit storage whose `query()` reads the rows the listener wrote.
 */
async function startHarness(options: HarnessOptions): Promise<Harness> {
  // The named instance registers `database.<name>`, the default `database`:
  // the client and the read-back resolve whichever the harness configured.
  const databaseToken =
    options.databaseName === undefined
      ? CAPABILITIES.DATABASE
      : createCapabilityToken(`database.${options.databaseName}`);
  // The client resolves the database service at CALL time through `app`:
  // the audit rows are written after `start()`, by which point the service
  // exists. The storage delegates its equality filters to the client's
  // WHERE, so the fake applies them exactly as the real database would.
  const client: IAuditDbClient = {
    insert: async (entity, row) => {
      await db().getRepository(entity).create(row);
    },
    select: async (entity, criteria) => {
      const rows = (await db().getRepository(entity).findAll()) as Record<string, unknown>[];
      if (criteria === undefined) return rows;
      return rows.filter((row) =>
        Object.entries(criteria).every(([key, value]) => row[key] === value),
      );
    },
  };
  function db(): IDatabaseService {
    return app.services.get<IDatabaseService>(databaseToken);
  }
  const tableOptions = options.table === undefined ? {} : { table: options.table };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DatabasePlugin({
        ...(options.adapter === undefined
          ? { type: 'memory' }
          : { type: 'custom', adapter: options.adapter }),
        ...(options.encryption === undefined ? {} : { encryption: options.encryption }),
        ...(options.databaseName === undefined ? {} : { name: options.databaseName }),
      }),
      AuditPlugin({
        storage: 'database',
        options: { client, ...tableOptions },
        ...(options.redaction === undefined ? {} : { redaction: options.redaction }),
        ...(options.integrity === undefined ? {} : { integrity: options.integrity }),
        record: { dataChanges: options.record },
      }),
    ],
  });
  await app.start();
  return {
    app,
    db: db(),
    audit: new DatabaseAuditStorage({ client, ...tableOptions }),
  };
}

/**
 * A memory adapter whose audit-table writes reject: the sink the audit row
 * would join is down, so the listener's `appendIn` rejects and the data
 * change must roll back with it.
 */
class SinkDownAdapter implements IDatabaseAdapter {
  readonly #inner = new MemoryAdapter();

  connect(): Promise<void> {
    return this.#inner.connect();
  }
  disconnect(): Promise<void> {
    return this.#inner.disconnect();
  }
  isReady(): boolean {
    return this.#inner.isReady();
  }
  rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.#inner.rawQuery<T>(sql, params);
  }
  createDataSource(entity: string): IDataSource {
    return this.#rejectAuditWrites(entity, this.#inner.createDataSource(entity));
  }
  beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
    return this.#inner.beginTransaction(options).then((tx) => ({
      createDataSource: (entity: string) =>
        this.#rejectAuditWrites(entity, tx.createDataSource(entity)),
      commit: () => tx.commit(),
      rollback: () => tx.rollback(),
    }));
  }

  #rejectAuditWrites(entity: string, ds: IDataSource): IDataSource {
    if (entity !== 'audit_logs') return ds;
    return {
      ...ds,
      create: () => Promise.reject(new Error('audit sink is down')),
    };
  }
}

/**
 * A memory-backed adapter whose `entityKey` aliases one extra name onto the
 * audit table's entity — the shape every mapping or case-folding adapter
 * ships: two names reach one table, while the memory store keeps the audit
 * rows under the table's own name, which is the name the audit storage
 * writes and the name the event carries.
 */
class AliasingAdapter implements IDatabaseAdapter {
  readonly #inner = new MemoryAdapter();

  connect(): Promise<void> {
    return this.#inner.connect();
  }

  disconnect(): Promise<void> {
    return this.#inner.disconnect();
  }

  isReady(): boolean {
    return this.#inner.isReady();
  }

  createDataSource(entity: string): IDataSource {
    return this.#inner.createDataSource(entity);
  }

  async beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
    return await this.#inner.beginTransaction(options);
  }

  rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.#inner.rawQuery<T>(sql, params);
  }

  entityKey(entity: string): string {
    // 'AuditLogs' is another name of the audit table's entity: per-entity
    // matching must treat the two as one table.
    return entity === 'AuditLogs' ? 'audit_logs' : entity;
  }
}

describe('AuditPlugin record.dataChanges — real kernel app', () => {
  it('a create, an update and a delete on orders each leave one audit row, read back through query()', async () => {
    const harness = await startHarness({
      record: { entities: ['orders'] },
      integrity: { keys: KEYS, current: 'k1' },
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await orders.create({ id: 'o1', total: 10 });
      await orders.update('o1', { total: 20 });
      await orders.delete('o1');
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(3);
      expect(entries.map((entry) => entry.action)).toEqual(['create', 'update', 'delete']);
      expect(entries.every((entry) => entry.resourceId === 'o1')).toBe(true);
      expect(entries[0]?.after).toMatchObject({ id: 'o1', total: 10 });
      expect(entries[1]?.after).toMatchObject({ total: 20 });
      // A delete carries no `after`: the removed row is not returned.
      expect(entries[2]?.after).toBeUndefined();
      // `before` was not asked for: no entry carries it.
      expect(entries.every((entry) => entry.before === undefined)).toBe(true);
      // Redaction and integrity apply exactly as for log(): the read-back
      // trail verifies.
      expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
    } finally {
      await harness.app.stop();
    }
  });

  it('carries before only when the subscription asked for it', async () => {
    const harness = await startHarness({ record: { entities: ['orders'], before: true } });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await orders.create({ id: 'o1', total: 10 });
      await orders.update('o1', { total: 20 });
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(2);
      // `create` never carries the prior row.
      expect(entries[0]?.before).toBeUndefined();
      expect(entries[1]?.before).toMatchObject({ id: 'o1', total: 10 });
      expect(entries[1]?.after).toMatchObject({ total: 20 });
    } finally {
      await harness.app.stop();
    }
  });

  it('never records the audit table, even when listed', async () => {
    const harness = await startHarness({ record: { entities: ['orders', 'audit_logs'] } });
    try {
      await harness.db.getRepository('orders').create({ id: 'o1' });
      expect(await harness.audit.query({ resource: 'orders' })).toHaveLength(1);
      // A direct write to the audit table itself is not recorded.
      await harness.db
        .getRepository('audit_logs')
        .create({ id: 'manual-1', action: 'manual', resource: 'manual', result: 'success' });
      expect(await harness.audit.query({ resource: 'audit_logs' })).toHaveLength(0);
      expect(await harness.audit.query({ resource: 'orders' })).toHaveLength(1);
    } finally {
      await harness.app.stop();
    }
  });

  it('never records the audit table when an alias of it is the listed name', async () => {
    const harness = await startHarness({
      record: { entities: ['orders', 'AuditLogs'] },
      adapter: new AliasingAdapter(),
    });
    try {
      // A write to the real entity is still recorded.
      await harness.db.getRepository('orders').create({ id: 'o1' });
      expect(await harness.audit.query({ resource: 'orders' })).toHaveLength(1);
      // ONE audit.log() call yields exactly ONE audit row: 'AuditLogs' keys
      // to the audit table's entity, so the audit write reaches the
      // subscription — and must not record itself.
      const audit = harness.app.services.get<IAuditLogger>(CAPABILITIES.AUDIT);
      await audit.log({ action: 'user.delete', resource: 'session', result: 'success' });
      const entries = await harness.audit.query();
      expect(entries).toHaveLength(2);
      expect(entries.filter((entry) => entry.resource === 'audit_logs')).toHaveLength(0);
      // The log's own row is the session entry, and orders is untouched.
      expect(await harness.audit.query({ resource: 'session' })).toHaveLength(1);
    } finally {
      await harness.app.stop();
    }
  });

  it('subscribes to nothing when the audit table was the only entity listed', async () => {
    const harness = await startHarness({ record: { entities: ['audit_logs'] } });
    try {
      await harness.db.getRepository('orders').create({ id: 'o1' });
      expect(await harness.audit.query()).toHaveLength(0);
    } finally {
      await harness.app.stop();
    }
  });

  it('leaves no row for a write to an unlisted entity', async () => {
    const harness = await startHarness({ record: { entities: ['orders'] } });
    try {
      await harness.db.getRepository('users').create({ id: 'u1' });
      expect(await harness.audit.query()).toHaveLength(0);
    } finally {
      await harness.app.stop();
    }
  });

  it('omits resourceId when the created row carries no scalar id', async () => {
    const harness = await startHarness({ record: { entities: ['orders'] } });
    try {
      // A composite record id: the create event carries no `id`, so the
      // recorded entry omits `resourceId` rather than inventing one.
      await harness.db
        .getRepository<Record<string, unknown>>('orders')
        .create({ id: { org: 'acme', num: 1 }, total: 5 });
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.resourceId).toBeUndefined();
      expect(entries[0]?.after).toMatchObject({ total: 5 });
    } finally {
      await harness.app.stop();
    }
  });

  it("rolls the data change back when the audit storage's appendIn rejects", async () => {
    const harness = await startHarness({
      record: { entities: ['orders'] },
      adapter: new SinkDownAdapter(),
    });
    try {
      await expect(harness.db.getRepository('orders').create({ id: 'o1' })).rejects.toThrow(
        'audit sink is down',
      );
      // The change rolled back with its (failed) audit row: neither survives.
      expect(await harness.db.getRepository('orders').findById('o1')).toBeNull();
      expect(await harness.audit.query()).toHaveLength(0);
    } finally {
      await harness.app.stop();
    }
  });

  it('applies redaction to the recorded before and after', async () => {
    const harness = await startHarness({
      record: { entities: ['orders'], before: true },
      redaction: { fields: { password: 'secret' } },
    });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await orders.create({ id: 'o1', password: 'plain-before' });
      await orders.update('o1', { password: 'plain-after' });
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries[0]?.after).toMatchObject({ password: '[Redacted]' });
      expect(entries[1]?.before).toMatchObject({ password: '[Redacted]' });
      expect(entries[1]?.after).toMatchObject({ password: '[Redacted]' });
      // The source row keeps its secret; only the audit copy is redacted.
      expect(await orders.findById('o1')).toMatchObject({ password: 'plain-after' });
    } finally {
      await harness.app.stop();
    }
  });

  it('commits an automatically recorded write of a row carrying a bigint and bytes', async () => {
    // The database storage serializes with JSON.stringify, which refuses a
    // bigint outright: before the normalization, this write's audit row
    // could not be written, the listener rejected, and the data change
    // rolled back with it. Now the audit copy carries the decimal string and
    // the base64 of the bytes, and the write commits.
    const harness = await startHarness({ record: { entities: ['orders'] } });
    try {
      const orders = harness.db.getRepository<Record<string, unknown>>('orders');
      await orders.create({
        id: 'o-big',
        total: 9007199254740993n,
        blob: new Uint8Array([1, 2, 3]),
      });
      // The write committed: the row is there…
      const row = await orders.findById('o-big');
      expect(row).toMatchObject({ id: 'o-big' });
      // …and the SOURCE row keeps its original values — only the audit copy
      // was normalized.
      expect(row?.total).toBe(9007199254740993n);
      expect(row?.blob).toBeInstanceOf(Uint8Array);
      // The audit row carries the normalized values.
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.after).toMatchObject({
        id: 'o-big',
        total: '9007199254740993',
        blob: 'AQID',
      });
    } finally {
      await harness.app.stop();
    }
  });

  it('never stores the plaintext of an encrypted field: the recorded rows arrive masked', async () => {
    const harness = await startHarness({
      record: { entities: ['passports'], before: true },
      adapter: new MemoryAdapter(),
      encryption: {
        entities: { passports: { fields: { holder: true } } },
        keyring: createFieldKeyring(globalThis.crypto.subtle, {
          current: 'v1',
          keys: { v1: FIELD_KEY },
        }),
      },
    });
    try {
      const passports = harness.db.getRepository<Record<string, unknown>>('passports');
      // The writes' own return values keep the plaintext; only the events
      // the audit plugin records carry the marker.
      const created = await passports.create({ id: 'p1', holder: 'Erika Mustermann', note: 'n1' });
      expect(created).toMatchObject({ holder: 'Erika Mustermann' });
      const updated = await passports.update('p1', { holder: 'House Mustermann' });
      expect(updated).toMatchObject({ holder: 'House Mustermann' });

      const entries = await harness.audit.query({ resource: 'passports' });
      expect(entries).toHaveLength(2);
      for (const entry of entries) {
        const stored = JSON.stringify(entry);
        expect(stored).not.toContain('Erika Mustermann');
        expect(stored).not.toContain('House Mustermann');
      }
      expect(entries[0]?.after).toMatchObject({ holder: '[encrypted]', note: 'n1' });
      expect(entries[1]?.before).toMatchObject({ holder: '[encrypted]' });
      expect(entries[1]?.after).toMatchObject({ holder: '[encrypted]', note: 'n1' });
    } finally {
      await harness.app.stop();
    }
  });

  it('refuses to start without a database plugin registering CAPABILITIES.DATA_CHANGES', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        AuditPlugin({
          storage: 'database',
          options: {
            client: {
              insert: () => Promise.resolve(),
              select: () => Promise.resolve([]),
            },
          },
          record: { dataChanges: { entities: ['orders'] } },
        }),
      ],
    });
    // ONE start attempt: a start that failed after registration is refused by
    // name on a second call, so the error is captured from the first.
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuditRecordingUnavailableError);
    expect((error as Error).message).toBe(
      'audit record.dataChanges needs a database plugin registering CAPABILITIES.DATA_CHANGES',
    );
  });

  it('refuses to start with a storage without appendIn', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory' }),
        AuditPlugin({ record: { dataChanges: { entities: ['orders'] } } }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuditRecordingUnavailableError);
    expect((error as Error).message).toBe(
      "audit record.dataChanges needs a storage with appendIn. Use storage: 'database' or give your own store an appendIn method.",
    );
  });
});

describe('AuditPlugin record.dataChanges — named connections', () => {
  it('records writes from a named database connection', async () => {
    const harness = await startHarness({
      record: { entities: ['orders'], connection: 'reporting' },
      databaseName: 'reporting',
      integrity: { keys: KEYS, current: 'k1' },
    });
    try {
      await harness.db.getRepository('orders').create({ id: 'o1', total: 10 });
      const entries = await harness.audit.query({ resource: 'orders' });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.action).toBe('create');
      expect(entries[0]?.resourceId).toBe('o1');
      expect(entries[0]?.after).toMatchObject({ id: 'o1', total: 10 });
      // Redaction and integrity apply exactly as for log(): the read-back
      // trail verifies.
      expect((await verifyAuditEntries(entries, KEYS)).valid).toBe(true);
    } finally {
      await harness.app.stop();
    }
  });

  it('refuses to start without a connection when only a named source exists', async () => {
    // The named instance registers `data-changes.reporting`, NOT the bare
    // capability: a subscription that names no connection finds nothing.
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory', name: 'reporting' }),
        AuditPlugin({
          storage: 'database',
          options: {
            client: {
              insert: () => Promise.resolve(),
              select: () => Promise.resolve([]),
            },
          },
          record: { dataChanges: { entities: ['orders'] } },
        }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuditRecordingUnavailableError);
    expect((error as Error).message).toBe(
      'audit record.dataChanges needs a database plugin registering CAPABILITIES.DATA_CHANGES',
    );
  });

  it('refuses to start when the named connection has no database plugin', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DatabasePlugin({ type: 'memory', name: 'reporting' }),
        AuditPlugin({
          storage: 'database',
          options: {
            client: {
              insert: () => Promise.resolve(),
              select: () => Promise.resolve([]),
            },
          },
          record: { dataChanges: { entities: ['orders'], connection: 'missing' } },
        }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuditRecordingUnavailableError);
    expect((error as Error).message).toContain('data-changes.missing');
  });

  it('declares the derived data-changes edge for a named connection', () => {
    expect(
      AuditPlugin({
        record: { dataChanges: { entities: ['orders'], connection: 'reporting' } },
      }).optionalDependencies,
    ).toEqual(['logger', 'data-changes.reporting']);
    // The default instance's own name resolves to the bare capability.
    expect(
      AuditPlugin({
        record: { dataChanges: { entities: ['orders'], connection: 'default' } },
      }).optionalDependencies,
    ).toEqual(['logger', CAPABILITIES.DATA_CHANGES]);
  });

  it('refuses an invalid connection name at construction', () => {
    // Uppercase, a space and the empty string are all outside the token
    // grammar (or the non-empty-string rule): refused when the factory is
    // called, never at start.
    expect(() =>
      AuditPlugin({ record: { dataChanges: { entities: ['orders'], connection: 'Reporting' } } }),
    ).toThrow(TypeError);
    expect(() =>
      AuditPlugin({ record: { dataChanges: { entities: ['orders'], connection: 'rep orting' } } }),
    ).toThrow(/Invalid capability token/);
    expect(() =>
      AuditPlugin({ record: { dataChanges: { entities: ['orders'], connection: '' } } }),
    ).toThrow(TypeError);
    expect(() =>
      // @ts-expect-error — a JavaScript caller can pass a non-string connection.
      AuditPlugin({ record: { dataChanges: { entities: ['orders'], connection: 42 } } }),
    ).toThrow(TypeError);
    // A valid name constructs.
    expect(
      AuditPlugin({ record: { dataChanges: { entities: ['orders'], connection: 'reporting' } } })
        .name,
    ).toBe('audit-plugin');
  });
});

describe('AuditPlugin record.dataChanges — factory-time validation', () => {
  it('refuses a malformed entities list with TypeError', () => {
    expect(() => AuditPlugin({ record: { dataChanges: { entities: [] } } })).toThrow(TypeError);
    expect(() => AuditPlugin({ record: { dataChanges: { entities: [''] } } })).toThrow(TypeError);
    // @ts-expect-error — a JavaScript caller can pass a non-string element.
    expect(() => AuditPlugin({ record: { dataChanges: { entities: [42] } } })).toThrow(TypeError);
    // @ts-expect-error — a JavaScript caller can pass a non-array.
    expect(() => AuditPlugin({ record: { dataChanges: { entities: 'orders' } } })).toThrow(
      TypeError,
    );
    expect(AuditPlugin({ record: { dataChanges: { entities: ['orders'] } } }).name).toBe(
      'audit-plugin',
    );
  });

  it('declares the DATA_CHANGES edge only with record.dataChanges', () => {
    expect(AuditPlugin().optionalDependencies).toEqual(['logger']);
    expect(
      AuditPlugin({ record: { dataChanges: { entities: ['orders'] } } }).optionalDependencies,
    ).toEqual(['logger', CAPABILITIES.DATA_CHANGES]);
  });

  it('maps an event key to the audit resourceId', () => {
    expect(dataChangeResourceId(undefined)).toBeUndefined();
    expect(dataChangeResourceId('o1')).toBe('o1');
    expect(dataChangeResourceId(7)).toBe('7');
    // A composite record becomes canonical sorted-key JSON.
    expect(dataChangeResourceId({ org: 'acme', num: 2 })).toBe('{"num":2,"org":"acme"}');
  });

  it('unsubscribes through the plugin close hook', async () => {
    let unsubscribeCalls = 0;
    const source = {
      subscribe: () => () => {
        unsubscribeCalls += 1;
      },
    };
    const runtime = makeTestRuntime();
    const services: Record<string, unknown> = {
      [CAPABILITIES.DATA_CHANGES]: source,
      [CAPABILITIES.RUNTIME]: runtime,
    };
    const initHooks: Array<() => void | Promise<void>> = [];
    const closeHooks: Array<() => void | Promise<void>> = [];
    const ctx = {
      services: {
        get: (token: string) => services[token],
        has: (token: string) => token in services,
        register: (token: string, service: unknown) => {
          services[token] = service;
        },
      },
      runtime,
      health: { register: () => {} },
      lifecycle: {
        onInit: (fn: () => void | Promise<void>) => {
          initHooks.push(fn);
        },
        onClose: (fn: () => void | Promise<void>) => {
          closeHooks.push(fn);
        },
      },
    } as unknown as IPluginContext;

    const plugin = AuditPlugin({
      storage: 'database',
      options: {
        client: {
          insert: () => Promise.resolve(),
          select: () => Promise.resolve([]),
        },
      },
      record: { dataChanges: { entities: ['orders'] } },
    });
    plugin.register(ctx);
    expect(initHooks).toHaveLength(1);
    expect(closeHooks).toHaveLength(1);
    expect(unsubscribeCalls).toBe(0);
    for (const hook of initHooks) await hook();
    expect(unsubscribeCalls).toBe(0);
    for (const hook of closeHooks) await hook();
    expect(unsubscribeCalls).toBe(1);
  });
});

/** A minimal runtime for the factory-level tests — `subtle` is never used. */
function makeTestRuntime(): IRuntimeServices {
  return {
    platform: () => 'node' as never,
    version: () => '1.0.0',
    hostname: () => 'localhost',
    uuid: () => 'test-uuid',
    randomBytes: () => new Uint8Array(),
    subtle: {} as SubtleCrypto,
    now: () => 1700000000000,
    hrtime: () => 0,
    setTimeout: () => 1 as never,
    clearTimeout: () => {},
    setInterval: () => 2 as never,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('exit');
    },
  };
}
