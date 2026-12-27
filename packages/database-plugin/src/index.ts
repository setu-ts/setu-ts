/**
 * @module
 *
 * Database plugin with repository pattern, Unit of Work, and ORM adapters.
 *
 * Provides `DatabasePlugin` for registering database access through the
 * framework's plugin system. Supports Prisma, Drizzle, and in-memory
 * adapters. Every export is documented in PUBLIC_API.md (AI_GUIDELINES §10).
 */

// Plugin factory
export { DatabasePlugin } from './plugin/database-plugin.ts';

// Public interfaces
export type {
  BigtableAdapterOptions,
  BigtableAdapterOptionsBase,
  BigtableDatabaseOptions,
  BuiltInDatabaseOptions,
  CosmosAdapterOptions,
  CosmosAdapterOptionsBase,
  CosmosDatabaseOptions,
  CosmosEntityMapping,
  CountOptions,
  CustomDatabaseOptions,
  DatabaseAdapterOptions,
  DatabaseAdapterType,
  DatabaseConnectionOptions,
  DatabaseReadinessOptions,
  DatabaseEncryptionOptions,
  EncryptedEntityOptions,
  EncryptedFieldOptions,
  IMigrationLedger,
  MigrationLedgerOptions,
  DatabasePluginOptions,
  DatabasePoolCapacity,
  DrizzleAdapterOptions,
  DrizzleCompositeKeyOptions,
  DrizzleDatabaseOptions,
  DynamoAdapterOptions,
  DynamoAdapterOptionsBase,
  DynamoDatabaseOptions,
  /** The field names `orderBy` and `select` take for an entity. @since 0.15.0 */
  FieldOf,
  FindOptions,
  IDatabaseService,
  IRepository,
  IUnitOfWork,
  MemoryDatabaseOptions,
  MongoAdapterOptions,
  MongoAdapterOptionsBase,
  MongoDatabaseOptions,
  MongoEntityMapping,
  OrderDirection,
  Page,
  PageOptions,
  PrismaAdapterOptions,
  PrismaCompositeKeyOptions,
  PrismaDatabaseOptions,
  PrismaSqlProvider,
  /** Opt-in write-stamp configuration. @since 0.14.0 */
  WriteStampOptions,
  /** The equality conditions `where` takes for an entity. @since 0.15.0 */
  WhereOf,
} from './interfaces/index.ts';

export {
  createMigrationLedger,
  MIGRATION_LEDGER_ENTITY,
  MigrationLedgerError,
} from './migrations/migration-ledger.ts';

// Mongo structural types the `'mongodb'` arm carries (injected-client seam),
// including the collection-level shapes the client's members reference so the
// seam's return types stay nameable from the package entry.
export type {
  IMongoClient,
  IMongoCollection,
  IMongoCollectionFindOneAndUpdateOptions,
  IMongoCursor,
  IMongoDatabase,
  IMongoObjectId,
  IMongoObjectIdCtor,
  IMongoSession,
  MongoOptions,
  MongoWriteOptions,
} from './adapters/mongo/mongo-client.ts';

// Cosmos structural types the `'cosmos'` arm carries (injected-client seam).
// An application injecting a real `CosmosClient` annotates it with these, and
// the data source calls exactly these members.
export type {
  CosmosAccessCondition,
  CosmosBatchDeleteOperation,
  CosmosBatchInsertOperation,
  CosmosBatchOperation,
  CosmosBatchPatchOperation,
  CosmosBatchReplaceOperation,
  CosmosBatchResponse,
  CosmosContainerDefinition,
  CosmosFeedResponse,
  CosmosItemResponse,
  CosmosPartitionKeyValue,
  CosmosPatchOperation,
  CosmosQueryParameter,
  CosmosQuerySpec,
  CosmosRequestOptions,
  ICosmosClient,
  ICosmosContainer,
  ICosmosDatabase,
  ICosmosItem,
  ICosmosItems,
  ICosmosQueryIterator,
} from './adapters/cosmos/cosmos-client.ts';

// Errors
export {
  BigtableTransactionScopeError,
  CosmosConcurrentModificationError,
  CosmosTransactionScopeError,
  DatabaseUnavailableError,
  DatabaseTimeoutError,
  /** Database integrity refusal. See docs/problem-types.md. @since 0.14.0 */
  ForeignKeyViolationError,
  /** Database check refusal. See docs/problem-types.md. @since 0.15.0 */
  CheckConstraintViolationError,
  /** Required value refusal. See docs/problem-types.md. @since 0.14.0 */
  NotNullViolationError,
  UnknownPayloadFieldError,
  MissingKeyColumnError,
  TenantColumnUnresolvedError,
  MongoTransactionUnavailableError,
  /** Refused query option. @since 0.15.0 */
  InvalidQueryError,
  /** Nested-transaction isolation refusal. @since 0.14.0 */
  NestedTransactionOptionsError,
  SerializationConflictError,
  /** Rolled-back-after-a-failure refusal: a nested failure, or a failed statement (since 0.15.0). @since 0.14.0 */
  TransactionRollbackOnlyError,
  /** One-transaction-one-tenant-schema refusal of the tenant data store. @since 0.14.0 */
  TenantSchemaConflictError,
  /** Tenant-id-outside-the-grammar refusal of the tenant data store. @since 0.14.0 */
  TenantIdRefusedError,
  /** Watched-entity outer-write refusal inside an open transaction. @since 0.14.0 */
  OuterWriteInTransactionError,
  UnsupportedFilterOperatorError,
  UnsupportedIsolationLevelError,
  UnsupportedMigrationError,
  UnsupportedQueryFeatureError,
  UnsupportedRawQueryError,
  UnsupportedRelationModeError,
  UnsupportedSqlModeError,
  VersionConflictError,
} from './errors.ts';

// Optimistic locking (M128)
export { deleteVersioned, updateVersioned } from './repositories/versioned-write.ts';
export type {
  VersionedDeletable,
  VersionedWritable,
  VersionedWriteOptions,
} from './repositories/versioned-write.ts';

// The data-access port, promoted to `common` in M52c. Re-exported here so a
// backend author can reach the whole contract from one import, and so the
// already-exported `DataSource.findAll` parameter type is finally nameable.
export type {
  CursorPayload,
  CursorValue,
  EntityKey,
  FilterComparison,
  FilterExpression,
  FilterOperator,
  IAdapterTransaction,
  IDatabaseAdapter,
  IDataSource,
  NormalizedQuery,
  PageResult,
  TransactionIsolationLevel,
  TransactionOptions,
} from '@setu-ts/common';
export { decodeCursor, encodeCursor, keysetPredicate } from '@setu-ts/common';
export {
  EncryptedFieldQueryError,
  FieldDecryptionError,
  FieldEncryptionConfigError,
} from './encryption/errors.ts';
export type { EncryptedFieldOperation, FieldDecryptionFailure } from './encryption/errors.ts';

// Services
export { DatabaseService } from './services/database-service.ts';

// Tenant data-store bridge (M101c, V8-8) — the one shipped `ITenantDataStore`
// over `IDatabaseService`, for the multi-tenancy plugin's `dataStore` option.
export {
  createDatabaseTenantDataStore,
  DatabaseTenantDataStore,
  TenantStoreStrategyUnsupportedError,
} from './tenancy/database-tenant-data-store.ts';
export type { DatabaseTenantDataStoreOptions } from './tenancy/database-tenant-data-store.ts';
// Tenant registry (M127) — tenants are rows, for the multi-tenancy plugin's
// `tenants` option.
export { createDatabaseTenantRegistry } from './tenancy/database-tenant-registry.ts';
export type { DatabaseTenantRegistryOptions } from './tenancy/database-tenant-registry.ts';

// Scoped RBAC sources (M110b) — grants and per-scope custom roles read from the
// application's database, for AuthPlugin's `scopedRbac` option.
export {
  createDatabaseGrantSource,
  createDatabaseRoleSource,
} from './authorization/database-grant-source.ts';
export type {
  DatabaseGrantSourceOptions,
  DatabaseRoleSourceOptions,
  GrantFields,
  RoleFields,
} from './authorization/database-grant-source.ts';

// Transactional outbox store bridge (M107) — the shipped `IOutboxStore` over
// `IDatabaseService`, for the messaging plugin's `outbox.store` option. The
// store class stays internal: it reaches an application only as `IOutboxStore`.
export { createDatabaseOutboxStore } from './outbox/database-outbox-store.ts';
export type { DatabaseOutboxStoreOptions } from './outbox/database-outbox-store.ts';
export { OutboxStoreUnavailableError } from './outbox/errors.ts';

// Consumer inbox store bridge (M108) — the shipped `IInboxStore` over
// `IDatabaseService`, for the messaging plugin's `inbox.store` option. The
// store class stays internal: it reaches an application only as `IInboxStore`.
export { createDatabaseInboxStore } from './inbox/database-inbox-store.ts';
export type { DatabaseInboxStoreOptions } from './inbox/database-inbox-store.ts';
export { InboxStoreUnavailableError } from './inbox/errors.ts';

// Notification store bridge (M149) — the shipped `INotificationStore` over
// `IDatabaseService`, for the notification plugin's `{ provider: 'store' }`
// channel. The store class stays internal: it reaches an application only as
// `INotificationStore`.
export { createDatabaseNotificationStore } from './notifications/database-notification-store.ts';
export type { DatabaseNotificationStoreOptions } from './notifications/database-notification-store.ts';
export { NotificationStoreUnavailableError } from './notifications/errors.ts';

// Tier-C idempotency store bridge (M109b) — the shipped
// `ITransactionalIdempotencyStore` over `IDatabaseService`, for the idempotency
// plugin's `transactional.store` option. The store class stays internal: it
// reaches an application only as `ITransactionalIdempotencyStore`.
export { createDatabaseIdempotencyStore } from './idempotency/database-idempotency-store.ts';
export type { DatabaseIdempotencyStoreOptions } from './idempotency/database-idempotency-store.ts';
export { TransactionalStoreUnavailableError } from './idempotency/errors.ts';

// Typed native Drizzle query access
export {
  createDrizzleDatabase,
  getDrizzleDatabase,
  getDrizzleTransaction,
  withIsolationSupport,
} from './query/drizzle-query.ts';
export type {
  DrizzleDatabase,
  DrizzleDatabaseIdentity,
  DrizzleTransaction,
  DrizzleTransactionBridge,
} from './query/drizzle-query.ts';

// The SQL dialect a nested JSON filter path is translated for. Exported
// because `DrizzleAdapterOptions.dialect` is typed by it: without this the
// option's own type is unnameable by a consumer, which is the defect M52c
// found on `NormalizedQuery` reaching a published `DataSource` signature.
export type { SqlJsonDialect } from './query/json-path.ts';

// Repository
export { BaseRepository } from './repositories/base-repository.ts';
export type { DataSource } from './repositories/base-repository.ts';

// Unit of Work
export { UnitOfWork } from './unitOfWork/unit-of-work.ts';

// Adapters
export { MemoryAdapter } from './adapters/memory/memory-adapter.ts';
export { PrismaAdapter } from './adapters/prisma/prisma-adapter.ts';
export { PrismaRepository } from './adapters/prisma/prisma-repository.ts';
export { createPrismaDataSource } from './adapters/prisma/prisma-repository.ts';
export { DrizzleAdapter } from './adapters/drizzle/drizzle-adapter.ts';
export { DrizzleRepository } from './adapters/drizzle/drizzle-repository.ts';
export { createDrizzleDataSource } from './adapters/drizzle/drizzle-repository.ts';

// Mongo adapter — document-store backend over the native `mongodb` driver.
export { MongoAdapter } from './adapters/mongo/mongo-adapter.ts';

// DynamoDB adapter — key-value backend over the native AWS SDK v3 client.
// The structural closure keeps the client and SDK seams nameable from this
// entrypoint, matching the MongoDB adapter's injected-client precedent. The
// target resolution, expression builder, marshaller, and access-path resolver
// remain internal (the `D1Target` / `MongoTarget` precedent).
export { DynamoAdapter } from './adapters/dynamo/dynamo-adapter.ts';
export {
  createInjectedDynamoLoader,
  createLazyDynamoLoader,
} from './adapters/dynamo/dynamo-client.ts';
export type {
  DynamoClientConfiguration,
  DynamoClientLoader,
  DynamoCommandConstructor,
  DynamoSdkClient,
  DynamoSdkCommand,
  DynamoSdkModule,
} from './adapters/dynamo/dynamo-client.ts';
export type {
  DynamoAttributeMap,
  DynamoAttributeValue,
  DynamoConditionExpression,
  DynamoDeleteItemCommandInput,
  DynamoDeleteItemCommandOutput,
  DynamoExpressionAttributes,
  DynamoGetItemCommandInput,
  DynamoGetItemCommandOutput,
  DynamoPutItemCommandInput,
  DynamoPutItemCommandOutput,
  DynamoQueryCommandInput,
  DynamoReadCommandInput,
  DynamoReadCommandOutput,
  DynamoScanCommandInput,
  DynamoTransactDelete,
  DynamoTransactPut,
  DynamoTransactUpdate,
  DynamoTransactWriteItem,
  DynamoTransactWriteItemsCommandInput,
  DynamoTransactWriteItemsCommandOutput,
  DynamoUpdateItemCommandInput,
  DynamoUpdateItemCommandOutput,
  IDynamoClient,
} from './adapters/dynamo/dynamo-client-types.ts';
export type {
  DynamoDateEncoding,
  DynamoEntityMapping,
  DynamoIndexMapping,
} from './adapters/dynamo/dynamo-mapping.ts';
// Cosmos adapter — Azure Cosmos DB NoSQL-API backend over `@azure/cosmos`.
export { CosmosAdapter } from './adapters/cosmos/cosmos-adapter.ts';

// Bigtable adapter — Google Cloud Bigtable wide-column backend over
// `@google-cloud/bigtable`. The client facade and the loaders are exported so
// an application can inject its own client or supply its own loader; the
// mapping resolution, scan planner, value codec, row-key composer, transaction
// handle and SDK-module shape stay internal (the `CosmosTransaction`
// precedent — the handle reaches an application only as `IAdapterTransaction`).
export { BigtableAdapter } from './adapters/bigtable/bigtable-adapter.ts';
export {
  createInjectedBigtableLoader,
  createLazyBigtableLoader,
} from './adapters/bigtable/bigtable-client.ts';
export type {
  BigtableClientConfiguration,
  BigtableClientLoader,
} from './adapters/bigtable/bigtable-client.ts';
export type {
  BigtableCell,
  BigtableFilter,
  BigtableMutation,
  BigtableReadOptions,
  BigtableReadRow,
  BigtableRowBoundary,
  BigtableRowData,
  BigtableRowRange,
  BigtableValueRange,
  IBigtableClient,
  IBigtableInstance,
  IBigtableRow,
  IBigtableTable,
} from './adapters/bigtable/bigtable-client-types.ts';
export type {
  BigtableEntityMapping,
  BigtableRowKeyMapping,
  BigtableValueEncoding,
} from './adapters/bigtable/bigtable-mapping.ts';
/** Database-backed durable agent run store and factory. @since 0.12.0 */
export {
  createDatabaseAgentRunStore,
  DatabaseAgentRunStore,
} from './agent-runs/database-agent-run-store.ts';
/** Entity and named-connection mapping for durable agent run storage. @since 0.12.0 */
export type { DatabaseAgentRunStoreOptions } from './agent-runs/database-agent-run-store.ts';
