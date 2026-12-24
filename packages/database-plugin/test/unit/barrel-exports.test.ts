import { describe, expect, it } from 'vitest';
import * as common from '@setu-ts/common';
import * as database from '../../src/index.ts';

it('exports the integrity errors while keeping classification internal', () => {
  expect(new database.ForeignKeyViolationError('foreign key')).toBeInstanceOf(Error);
  expect(new database.NotNullViolationError('not null')).toBeInstanceOf(Error);
  expect('classifyDriverError' in database).toBe(false);
  expect('isLockTimeout' in database).toBe(false);
});
import type {
  DatabaseReadinessOptions,
  IMigrationLedger,
  MigrationLedgerOptions,
} from '../../src/index.ts';

describe('migration ledger barrel exports', () => {
  it('exports the ledger runtime surface and its three consumed types', async () => {
    expect(typeof database.createMigrationLedger).toBe('function');
    expect(database.MIGRATION_LEDGER_ENTITY).toBe('setu_migrations');
    expect(new database.MigrationLedgerError().reason).toBe('oversized');
    const readiness: DatabaseReadinessOptions = { migrations: [] };
    const options: MigrationLedgerOptions = { entity: 'history' };
    const applied: IMigrationLedger['applied'] = () => Promise.resolve(readiness.migrations);
    expect(options.entity).toBe('history');
    await expect(applied()).resolves.toEqual([]);
  });
});

describe('conditional fallback helper', () => {
  it('stays internal', () => {
    expect('conditionalUpdate' in database).toBe(false);
    expect('conditionalDelete' in database).toBe(false);
  });
});
import type {
  BigtableAdapterOptions,
  BigtableAdapterOptionsBase,
  BigtableDatabaseOptions,
  BigtableEntityMapping,
  BigtableRowKeyMapping,
  BigtableValueEncoding,
  CosmosAccessCondition,
  CosmosAdapterOptions,
  CosmosAdapterOptionsBase,
  CosmosBatchDeleteOperation,
  CosmosBatchInsertOperation,
  CosmosBatchOperation,
  CosmosBatchPatchOperation,
  CosmosBatchReplaceOperation,
  CosmosDatabaseOptions,
  CosmosEntityMapping,
  CosmosItemResponse,
  CosmosPartitionKeyValue,
  CosmosPatchOperation,
  CosmosQueryParameter,
  CosmosQuerySpec,
  CosmosRequestOptions,
  CursorValue,
  DatabasePoolCapacity,
  DrizzleAdapterOptions,
  DrizzleDatabaseOptions,
  DynamoAdapterOptions,
  DynamoAdapterOptionsBase,
  DynamoAttributeMap,
  DynamoAttributeValue,
  DynamoClientConfiguration,
  DynamoClientLoader,
  DynamoCommandConstructor,
  DynamoConditionExpression,
  DynamoDatabaseOptions,
  DynamoDateEncoding,
  DynamoDeleteItemCommandInput,
  DynamoDeleteItemCommandOutput,
  DynamoEntityMapping,
  DynamoExpressionAttributes,
  DynamoGetItemCommandInput,
  DynamoGetItemCommandOutput,
  DynamoIndexMapping,
  DynamoPutItemCommandInput,
  DynamoPutItemCommandOutput,
  DynamoQueryCommandInput,
  DynamoReadCommandInput,
  DynamoReadCommandOutput,
  DynamoScanCommandInput,
  DynamoSdkClient,
  DynamoSdkCommand,
  DynamoSdkModule,
  DynamoTransactDelete,
  DynamoTransactPut,
  DynamoTransactUpdate,
  DynamoTransactWriteItem,
  DynamoTransactWriteItemsCommandInput,
  DynamoTransactWriteItemsCommandOutput,
  DynamoUpdateItemCommandInput,
  DynamoUpdateItemCommandOutput,
  IBigtableClient,
  ICosmosClient,
  IDynamoClient,
  MemoryDatabaseOptions,
  MongoAdapterOptions,
  MongoDatabaseOptions,
  MongoEntityMapping,
  PrismaAdapterOptions,
  PrismaDatabaseOptions,
  SqlJsonDialect,
} from '../../src/index.ts';

describe('database-plugin barrel exports — M90f driver classifications', () => {
  it('exports SerializationConflictError and DatabaseUnavailableError', () => {
    // Pinned against the BARREL: an application's retry loop reaches these
    // by `instanceof` from `@setu-ts/database-plugin`, and dropping the
    // re-export leaves the errors unit tests green (the M56 defect class).
    expect(typeof database.SerializationConflictError).toBe('function');
    expect(typeof database.DatabaseUnavailableError).toBe('function');
    expect(typeof database.DatabaseTimeoutError).toBe('function');
    expect(typeof database.UnknownPayloadFieldError).toBe('function');
    const unknownField = new database.UnknownPayloadFieldError('User', 'extra');
    expect(unknownField.name).toBe('UnknownPayloadFieldError');
    expect(unknownField.message).toBe('Entity \'User\' has no payload field "extra".');
    expect(common.httpStatusHintOf(unknownField)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The request names a field this resource does not have.',
    });

    const conflict = new database.SerializationConflictError('diagnostic', {
      cause: { code: '40001' },
    });
    expect(conflict.name).toBe('SerializationConflictError');
    expect(common.httpStatusHintOf(conflict)?.status).toBe(409);

    const unavailable = new database.DatabaseUnavailableError('diagnostic', {
      cause: new Error('timeout exceeded when trying to connect'),
    });
    expect(unavailable.name).toBe('DatabaseUnavailableError');
    expect(common.httpStatusHintOf(unavailable)?.status).toBe(503);
  });

  it('keeps the classifier INTERNAL — classifyDriverError is not public surface', () => {
    expect(Object.hasOwn(database, 'classifyDriverError')).toBe(false);
  });

  it('keeps the M101a saturation and progress internals OUT of the public surface', () => {
    for (const name of [
      'isUnansweredConnect',
      'PoolSaturatedProbeSkipped',
      'QueryProgressTracker',
      'readQueryProgress',
      'DATABASE_QUERY_PROGRESS',
      'hasUncountedQueries',
      'DATABASE_UNCOUNTED_QUERIES',
    ]) {
      expect(Object.hasOwn(database, name)).toBe(false);
      expect(Object.hasOwn(common, name)).toBe(false);
    }
  });
});

describe('database-plugin barrel exports', () => {
  it('exports the typed Drizzle seam without leaking internal symbols', () => {
    expect(typeof database.createDrizzleDatabase).toBe('function');
    expect(typeof database.withIsolationSupport).toBe('function');
    expect(typeof database.getDrizzleDatabase).toBe('function');
    expect(typeof database.getDrizzleTransaction).toBe('function');
    expect(Object.hasOwn(database, 'DRIZZLE_DATABASE')).toBe(false);
    expect(Object.hasOwn(database, 'DRIZZLE_QUERY_HANDLE')).toBe(false);
    expect(Object.hasOwn(database, 'DrizzleInstance')).toBe(false);
  });

  it('re-exports transaction isolation types and its named refusal', () => {
    const level: import('../../src/index.ts').TransactionIsolationLevel = 'serializable';
    const options: import('../../src/index.ts').TransactionOptions = { isolation: level };
    expect(options.isolation).toBe('serializable');
    expect(typeof database.UnsupportedIsolationLevelError).toBe('function');
  });

  it('retains the established runtime exports', () => {
    for (const name of [
      'DatabasePlugin',
      'DatabaseService',
      'BaseRepository',
      'UnitOfWork',
      'MemoryAdapter',
      'PrismaAdapter',
      'PrismaRepository',
      'createPrismaDataSource',
      'DrizzleAdapter',
      'DrizzleRepository',
      'createDrizzleDataSource',
    ]) {
      expect(Object.hasOwn(database, name)).toBe(true);
    }
  });

  it('exports the per-adapter option arms M70j added', () => {
    // Type-only exports leave no runtime trace, so the assertion has to be a
    // compile-time one: these annotations fail `deno check` if the barrel
    // stops exporting a name. Dropping one otherwise leaves every other test
    // green, because they all import the concrete module (the M56 defect).
    const memory: MemoryDatabaseOptions = { type: 'memory' };
    const prismaOptions: PrismaAdapterOptions = { prismaClient: {} };
    const prisma: PrismaDatabaseOptions = { type: 'prisma', options: prismaOptions };
    const drizzleOptions = {
      drizzleInstance: null,
      drizzleTables: {},
    } as unknown as DrizzleAdapterOptions;
    const drizzle: DrizzleDatabaseOptions = { type: 'drizzle', options: drizzleOptions };
    const mongoOptions: MongoAdapterOptions = {
      url: 'mongodb://localhost:27017/app',
    };
    const mongo: MongoDatabaseOptions = { type: 'mongodb', options: mongoOptions };
    const mapping: MongoEntityMapping = { collection: 'users', primaryKey: 'user_id' };
    expect([memory.type, prisma.type, drizzle.type, mongo.type, mapping.collection]).toEqual([
      'memory',
      'prisma',
      'drizzle',
      'mongodb',
      'users',
    ]);
  });

  it('re-exports CursorValue from the application-facing data-access contract', () => {
    const cursorValue: CursorValue = new Date('2026-08-31T00:00:00.000Z');
    expect(cursorValue).toBeInstanceOf(Date);
  });

  it('re-exports DatabasePoolCapacity, which types a published option (M90b)', () => {
    // Compile-time pin (the M56 defect class): a type export leaves no
    // runtime trace, so an annotation is the assertion.
    const capacity: DatabasePoolCapacity = { total: 10, idle: 4, waiting: 0 };
    expect(capacity.total).toBe(10);
  });

  it('re-exports SqlJsonDialect, which types a published option', () => {
    // `DrizzleAdapterOptions.dialect` is typed by this union, so without the
    // re-export the option's own type is unnameable by a consumer — the defect
    // M52c found on `NormalizedQuery` reaching a published `DataSource`
    // signature. Pinned at COMPILE time rather than by a runtime assertion: a
    // type export leaves no runtime trace, so dropping it would keep every
    // other assertion in this file green (the M56 defect class).
    const dialects: readonly SqlJsonDialect[] = ['postgresql', 'mysql', 'sqlite'];
    const configured: DrizzleAdapterOptions['dialect'] = dialects[0];
    expect(configured).toBe('postgresql');
    // The whole union is assignable to the option, so the two cannot drift.
    for (const dialect of dialects) {
      const arm: DrizzleAdapterOptions['dialect'] = dialect;
      expect(typeof arm).toBe('string');
    }
  });

  it('exports the Mongo adapter and only its application-facing surface', () => {
    expect(typeof database.MongoAdapter).toBe('function');
    expect(typeof database.UnsupportedMigrationError).toBe('function');
    expect(typeof database.UnsupportedRawQueryError).toBe('function');
    expect(typeof database.MongoTransactionUnavailableError).toBe('function');
    for (const internal of [
      'createMongoDataSource',
      'MongoTransaction',
      'createInjectedClientLoader',
      'createLazyClientLoader',
      'translateQuery',
      'resolveMongoTarget',
      'parseDatabaseFromUrl',
    ]) {
      expect(Object.hasOwn(database, internal)).toBe(false);
    }
  });

  it('exports the Cosmos adapter and only its application-facing surface', () => {
    expect(typeof database.CosmosAdapter).toBe('function');
    expect(typeof database.CosmosTransactionScopeError).toBe('function');
    expect(typeof database.CosmosConcurrentModificationError).toBe('function');
    for (const internal of [
      'createCosmosDataSource',
      'CosmosTransaction',
      'PartitionKeyResolver',
      'BatchBuffer',
      'buildQuery',
      'buildCountQuery',
      'resolveCosmosTarget',
      'fromDocument',
      'toDocument',
    ]) {
      expect(Object.hasOwn(database, internal)).toBe(false);
    }
  });

  it('exports the Cosmos option arms and injection seam at COMPILE time', () => {
    // Type-only exports leave no runtime trace, so dropping one would leave
    // every other assertion in this file green (the M56 defect class).
    const mapping: CosmosEntityMapping = { container: 'orders', partitionKey: 'tenantId' };
    const base: CosmosAdapterOptionsBase = { database: 'app', containers: { Order: mapping } };
    const options: CosmosAdapterOptions = {
      ...base,
      endpoint: 'https://acct.documents.azure.com:443/',
      key: 'k',
    };
    const arm: CosmosDatabaseOptions = { type: 'cosmos', options };
    const injected: CosmosAdapterOptions = { ...base, client: {} as ICosmosClient };
    const spec: CosmosQuerySpec = {
      query: 'SELECT * FROM c',
      parameters: [{ name: '@p0', value: 1 } satisfies CosmosQueryParameter],
    };
    const partitionKey: CosmosPartitionKeyValue = ['t1', 'in'];
    // The batch union's three arms, so a `Patch` carrying a document body — or
    // a `Delete` carrying one at all — is a compile error for a caller too.
    const insert: CosmosBatchInsertOperation = {
      operationType: 'Create',
      resourceBody: { id: 'o1' },
    };
    const write: CosmosBatchReplaceOperation = {
      operationType: 'Replace',
      id: 'o1',
      resourceBody: { id: 'o1' },
    };
    const patchOp: CosmosBatchPatchOperation = {
      operationType: 'Patch',
      id: 'o1',
      resourceBody: { operations: [{ op: 'set', path: '/total', value: 1 }] },
    };
    const removal: CosmosBatchDeleteOperation = { operationType: 'Delete', id: 'o1' };
    const batch: readonly CosmosBatchOperation[] = [insert, write, patchOp, removal];
    expect(batch.map((operation) => operation.operationType)).toEqual([
      'Create',
      'Replace',
      'Patch',
      'Delete',
    ]);
    // The shapes the seam's own members return and accept are exported too, so
    // an application injecting a client can name every signature it implements.
    const response: CosmosItemResponse<Record<string, unknown>> = { statusCode: 200 };
    const patch: CosmosPatchOperation = { op: 'set', path: '/total', value: 1 };
    const condition: CosmosAccessCondition = { type: 'IfMatch', condition: 'etag' };
    const request: CosmosRequestOptions = { accessCondition: condition };
    expect([response.statusCode, patch.path, request.accessCondition?.type]).toEqual([
      200,
      '/total',
      'IfMatch',
    ]);
    expect([arm.type, mapping.container, spec.query, partitionKey.length]).toEqual([
      'cosmos',
      'orders',
      'SELECT * FROM c',
      2,
    ]);
    expect(injected.database).toBe('app');
  });

  it('does not leak the internal raw-statement binder', () => {
    // `bindRawStatement` is a package-internal seam; exporting it would make
    // Drizzle's chunk protocol part of this package's published contract.
    expect(Object.hasOwn(database, 'bindRawStatement')).toBe(false);
    expect(Object.hasOwn(database, 'unknownColumnError')).toBe(false);
    expect(Object.hasOwn(database, 'observedColumns')).toBe(false);
  });

  it('exports the DynamoDB adapter and only its application-facing surface (M80 plan §4)', () => {
    expect(typeof database.DynamoAdapter).toBe('function');
    expect(typeof database.createInjectedDynamoLoader).toBe('function');
    expect(typeof database.createLazyDynamoLoader).toBe('function');
    for (const internal of [
      'DynamoTarget',
      'resolveDynamoTarget',
      'createDynamoDataSource',
      'createDynamoTransactionBuffer',
      'IDynamoTransactionBuffer',
      'resolveDynamoAccessPath',
      'translateDynamoFilter',
      'createDynamoExpressionBuilder',
      'marshalDynamoValue',
      'unmarshalDynamoItem',
      'adaptDynamoSdkModule',
    ]) {
      expect(Object.hasOwn(database, internal)).toBe(false);
    }
  });

  it('exports the DynamoDB option and seam types (compile-time pin)', () => {
    // Type-only exports leave no runtime trace, so the pin is the annotation:
    // these fail `deno check` if the barrel stops exporting a name (the M56
    // defect class). Both `DynamoAdapterOptions` arms type-check on their own.
    const lazy: DynamoAdapterOptions = { region: 'us-east-1' };
    const injected: DynamoAdapterOptions = { client: {} as never };
    const arm: DynamoDatabaseOptions = { type: 'dynamodb', options: lazy };
    const mapping: DynamoEntityMapping = { partitionKey: 'id', sortKey: 'sk' };
    const client: IDynamoClient = {
      query: () => Promise.resolve({}),
      scan: () => Promise.resolve({}),
      getItem: () => Promise.resolve({}),
      putItem: () => Promise.resolve({}),
      updateItem: () => Promise.resolve({}),
      deleteItem: () => Promise.resolve({}),
      transactWriteItems: () => Promise.resolve({}),
      destroy() {},
    };
    // The module shape the lazy loader adapts — the type the guarded
    // real-import test annotates against.
    const sdkModule: DynamoSdkModule = {} as never;
    void sdkModule;
    expect([arm.type, lazy.region, injected.client !== undefined, mapping.partitionKey]).toEqual([
      'dynamodb',
      'us-east-1',
      true,
      'id',
    ]);
    expect(typeof client.query).toBe('function');
  });

  it('exports the DynamoDB structural type closure (compile-time pin)', () => {
    // The public client and SDK seams refer to every type in this tuple. Keep
    // them nameable from the package root, like the Mongo structural closure;
    // otherwise `deno doc --lint` reports private-type references even though
    // consumers can inject these shapes.
    type DynamoStructuralClosure = readonly [
      DynamoAdapterOptionsBase,
      DynamoAttributeMap,
      DynamoAttributeValue,
      DynamoClientConfiguration,
      DynamoClientLoader,
      DynamoCommandConstructor<DynamoQueryCommandInput, DynamoReadCommandOutput>,
      DynamoConditionExpression,
      DynamoDateEncoding,
      DynamoDeleteItemCommandInput,
      DynamoDeleteItemCommandOutput,
      DynamoExpressionAttributes,
      DynamoGetItemCommandInput,
      DynamoGetItemCommandOutput,
      DynamoIndexMapping,
      DynamoPutItemCommandInput,
      DynamoPutItemCommandOutput,
      DynamoQueryCommandInput,
      DynamoReadCommandInput,
      DynamoReadCommandOutput,
      DynamoScanCommandInput,
      DynamoSdkClient,
      DynamoSdkCommand<DynamoQueryCommandInput, DynamoReadCommandOutput>,
      DynamoTransactDelete,
      DynamoTransactPut,
      DynamoTransactUpdate,
      DynamoTransactWriteItem,
      DynamoTransactWriteItemsCommandInput,
      DynamoTransactWriteItemsCommandOutput,
      DynamoUpdateItemCommandInput,
      DynamoUpdateItemCommandOutput,
    ];

    const closure: DynamoStructuralClosure | undefined = undefined;
    expect(closure).toBeUndefined();
  });

  it('leaves the common barrel unchanged — M80 adds nothing there (M80 plan §4)', () => {
    // The M80 plan commits `common` to ZERO new symbols: M79 already shipped
    // every contract member the DynamoDB backend consumes. Pinning the absence
    // by name catches a Dynamo export landing in the wrong package — every
    // other assertion here imports the concrete module and would stay green.
    for (const name of [
      'DynamoAdapter',
      'DynamoDatabaseOptions',
      'DynamoAdapterOptions',
      'DynamoEntityMapping',
      'IDynamoClient',
      'DynamoSdkModule',
      'createInjectedDynamoLoader',
      'createLazyDynamoLoader',
    ]) {
      expect(Object.hasOwn(common, name)).toBe(false);
    }
  });

  it('exports the Bigtable adapter and only its application-facing surface', () => {
    expect(typeof database.BigtableAdapter).toBe('function');
    expect(typeof database.BigtableTransactionScopeError).toBe('function');
    expect(typeof database.createInjectedBigtableLoader).toBe('function');
    expect(typeof database.createLazyBigtableLoader).toBe('function');
    for (const internal of [
      'BigtableTransaction',
      'createBigtableDataSource',
      'resolveBigtableTarget',
      'columnAddress',
      'planBigtableScan',
      'assertSupportedOrderBy',
      'assertNoOffset',
      'composeRowKey',
      'composeRowKeyFromFields',
      'parseRowKey',
      'prefixSuccessor',
      'renderKeySegment',
      'encodeCellValue',
      'decodeCellValue',
      'adaptBigtableSdkModule',
    ]) {
      expect(Object.hasOwn(database, internal)).toBe(false);
    }
  });

  it('exports the Bigtable option arms and injection seam at COMPILE time', () => {
    // Type-only exports leave no runtime trace, so dropping one would leave
    // every other assertion in this file green (the M56 defect class).
    const rowKey: BigtableRowKeyMapping = { fields: ['tenantId', 'orderId'], separator: '#' };
    const encoding: BigtableValueEncoding = 'tagged';
    const mapping: BigtableEntityMapping = {
      table: 'orders',
      rowKey,
      columnFamily: 'o',
      columns: { total: 'metrics:amount' },
      valueEncoding: encoding,
    };
    const base: BigtableAdapterOptionsBase = { instance: 'app', tables: { Order: mapping } };
    const lazy: BigtableAdapterOptions = { ...base, projectId: 'p', apiEndpoint: '127.0.0.1:8086' };
    const injected: BigtableAdapterOptions = { ...base, client: {} as IBigtableClient };
    const arm: BigtableDatabaseOptions = { type: 'bigtable', options: lazy };
    expect([arm.type, base.instance, mapping.table, injected.instance]).toEqual([
      'bigtable',
      'app',
      'orders',
      'app',
    ]);
  });

  it('keeps every Bigtable symbol OUT of @setu-ts/common', () => {
    // The M82 plan commits `common` to ZERO new symbols: Bigtable's row key is
    // one composed string, which shares no type with M80's partition/sort key
    // pair, so nothing about it belongs in the portable contract.
    for (const name of [
      'BigtableAdapter',
      'BigtableDatabaseOptions',
      'BigtableAdapterOptions',
      'BigtableEntityMapping',
      'IBigtableClient',
      'BigtableSdkModule',
      'createInjectedBigtableLoader',
      'createLazyBigtableLoader',
    ]) {
      expect(Object.hasOwn(common, name)).toBe(false);
    }
  });
});

describe('database-plugin barrel exports — M101c tenant store bridge', () => {
  it('exports createDatabaseTenantDataStore, DatabaseTenantDataStore and the named refusal', () => {
    // Pinned against the BARREL: an application reaches these from
    // `@setu-ts/database-plugin` and the multi-tenancy plugin's `dataStore`
    // option resolves the factory in `onInit` (the M56 defect class).
    expect(typeof database.createDatabaseTenantDataStore).toBe('function');
    expect(typeof database.DatabaseTenantDataStore).toBe('function');
    expect(typeof database.TenantStoreStrategyUnsupportedError).toBe('function');

    const error = new database.TenantStoreStrategyUnsupportedError('x');
    expect(error.name).toBe('TenantStoreStrategyUnsupportedError');

    // The factory returns an ITenantDataStore (declared against the common
    // barrel, which the bridge implements by name).
    const services = {
      get: () => ({}),
    } as unknown as common.IServiceRegistry;
    const store = database.createDatabaseTenantDataStore()(services);
    expect(typeof store.findAll).toBe('function');
    expect(typeof store.useIsolation).toBe('function');
  });
});

describe('database-plugin barrel exports — tenant database arm', () => {
  it('exports TenantIdRefusedError, the refused-tenant-id 404', () => {
    // Pinned against the BARREL (the M56 defect class): an application
    // `instanceof`s this refusal from `@setu-ts/database-plugin` to branch on
    // a refused tenant id, and the 404 is the registry's unknown-tenant
    // answer. Dropping the re-export leaves the unit tests green.
    expect(typeof database.TenantIdRefusedError).toBe('function');
    const error = new database.TenantIdRefusedError('^[A-Za-z0-9_-]{1,128}$');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('TenantIdRefusedError');
    expect(error.message).toContain('^[A-Za-z0-9_-]{1,128}$');
    expect(common.httpStatusHintOf(error)?.status).toBe(404);
  });
});

describe('database-plugin barrel exports — M127 tenant registry', () => {
  it('exports createDatabaseTenantRegistry and its options type', () => {
    const options: database.DatabaseTenantRegistryOptions = { entity: 'Org', idField: 'slug' };
    expect(typeof database.createDatabaseTenantRegistry).toBe('function');
    const services = {
      get: () => ({ getRepository: () => ({ findOne: () => Promise.resolve(null) }) }),
    } as unknown as common.IServiceRegistry;
    const registry: common.ITenantRegistry =
      database.createDatabaseTenantRegistry(options)(services);
    expect(typeof registry.lookup).toBe('function');
  });
});

describe('database-plugin barrel exports — M107 outbox store bridge', () => {
  it('exports createDatabaseOutboxStore, its options type and OutboxStoreUnavailableError', () => {
    // Pinned against the BARREL: an application passes the factory to the
    // messaging plugin's `outbox.store` option and `instanceof`s the refusal at
    // startup (the M56 defect class). The options type is checked at compile
    // time — dropping it from the barrel is a TS2305 here.
    const options: database.DatabaseOutboxStoreOptions = { entity: 'Outbox', database: 'main' };
    expect(typeof database.createDatabaseOutboxStore).toBe('function');
    expect(typeof database.OutboxStoreUnavailableError).toBe('function');

    const refusal = new database.OutboxStoreUnavailableError('Outbox', 'bigtable');
    expect(refusal.name).toBe('OutboxStoreUnavailableError');
    expect(refusal.reason).toBe('bigtable');

    // The factory returns an IOutboxStore — the port in the common barrel.
    const services = { get: () => ({}) } as unknown as common.IServiceRegistry;
    const store: common.IOutboxStore = database.createDatabaseOutboxStore(options)(services);
    expect(typeof store.verify).toBe('function');
  });

  it('keeps the store class and the cause walk internal', () => {
    for (const name of ['DatabaseOutboxStore', 'causeChain']) {
      expect(Object.hasOwn(database, name)).toBe(false);
    }
  });
});

describe('database-plugin barrel exports — M108 inbox store bridge', () => {
  it('exports createDatabaseInboxStore, its options type and InboxStoreUnavailableError', () => {
    // Pinned against the BARREL (the M56 class); the options type is checked
    // at compile time.
    const options: database.DatabaseInboxStoreOptions = { entity: 'Inbox', database: 'main' };
    expect(typeof database.createDatabaseInboxStore).toBe('function');

    const refusal = new database.InboxStoreUnavailableError('Inbox', 'cosmos-unsupported');
    expect(refusal.name).toBe('InboxStoreUnavailableError');
    expect(refusal.reason).toBe('cosmos-unsupported');

    // The factory returns an IInboxStore — the port in the common barrel.
    const services = { get: () => ({ uuid: () => 'u' }) } as unknown as common.IServiceRegistry;
    const store: common.IInboxStore = database.createDatabaseInboxStore(options)(services);
    expect(typeof store.verify).toBe('function');
  });

  it('keeps the store class and the adapter-type lookup internal', () => {
    for (const name of ['DatabaseInboxStore', 'adapterInfoOf']) {
      expect(Object.hasOwn(database, name)).toBe(false);
    }
  });
});

describe('scoped RBAC source exports (M110b)', () => {
  it('exports both factories and their option types, implementing the common ports', () => {
    const grants: database.DatabaseGrantSourceOptions = {
      entity: 'grants',
      fields: { subject: 'subject' } satisfies database.GrantFields,
    };
    const roles: database.DatabaseRoleSourceOptions = {
      entity: 'roles',
      fields: { permission: 'permission' } satisfies database.RoleFields,
    };
    const services = { get: () => ({}) } as unknown as common.IServiceRegistry;
    const grantSource: common.IGrantSource = database.createDatabaseGrantSource(grants)(services);
    const roleSource: common.IScopedRoleSource = database.createDatabaseRoleSource(roles)(services);
    expect(typeof grantSource.grantsFor).toBe('function');
    expect(typeof roleSource.rolesFor).toBe('function');
  });
});

describe('write-stamp options barrel exports', () => {
  it('exports the WriteStampOptions type and keeps the stamp layer internal', () => {
    // Type-only exports leave no runtime trace, so the pin is the annotation:
    // these fail the type check if the barrel stops exporting the name (the
    // M56 defect class). `DatabasePluginOptions.stamps` is typed by it.
    const stamps: database.WriteStampOptions = {
      entities: ['Post'],
      fields: { createdAt: 'created_on', updatedAt: false, createdBy: false },
      actor: (): string | undefined => 'user-1',
      value: 'iso-string',
    };
    expect(stamps.entities).toEqual(['Post']);
    expect(stamps.value).toBe('iso-string');
    // The stamp layer itself is internal: the plugin is its one caller, and
    // the option type above is the whole public surface the feature adds.
    for (const internal of [
      'compileWriteStamps',
      'checkWriteStampOptions',
      'stampWriteData',
      'WriteStampConfigError',
    ]) {
      expect(Object.hasOwn(database, internal)).toBe(false);
    }
  });
});
