/**
 * Public interfaces for the database plugin.
 *
 * These contracts define what application code depends on; adapters provide
 * the implementations.
 *
 * @module
 */
import type {
  EntityKey,
  IDatabaseAdapter,
  ITransactionRunner,
  TransactionOptions,
  WritePrecondition,
} from '@setu-ts/common';
import type { IFieldKeyring } from '@setu-ts/common';
import type { DrizzleDatabaseIdentity } from '../query/drizzle-database.ts';
import type { CountOptions, FindOptions, Page, PageOptions } from '../query/find-options.ts';
import type { SqlJsonDialect } from '../query/json-path.ts';
import type { IMongoClient, IMongoObjectIdCtor } from '../adapters/mongo/mongo-client.ts';
import type { MongoEntityMapping } from '../adapters/mongo/mongo-mapping.ts';
import type { IDynamoClient } from '../adapters/dynamo/dynamo-client-types.ts';
import type { DynamoEntityMapping } from '../adapters/dynamo/dynamo-mapping.ts';
import type { ICosmosClient } from '../adapters/cosmos/cosmos-client.ts';
import type { CosmosEntityMapping } from '../adapters/cosmos/cosmos-mapping.ts';
import type { IBigtableClient } from '../adapters/bigtable/bigtable-client-types.ts';
import type { BigtableEntityMapping } from '../adapters/bigtable/bigtable-mapping.ts';

// Re-export query option types so consumers don't need internal paths.
export type {
  CountOptions,
  FieldOf,
  FindOptions,
  OrderDirection,
  Page,
  PageOptions,
  WhereOf,
} from '../query/find-options.ts';

/**
 * The SQL connector a Prisma client is bound to.
 *
 * Only `contains` is connector-sensitive in the Prisma adapter, and only
 * because the escaping it applies is correct solely on connectors whose `LIKE`
 * defaults the escape character to backslash. The three groups are:
 *
 * - **Escaped** (`postgresql`/`postgres`, `mysql`, `sqlserver`, `cockroachdb`)
 *   — `LIKE`-based with a backslash default escape, so the value is escaped.
 * - **Passed through** (`mongodb`) — `contains` compiles to a `$regex` match in
 *   which `%` and `_` are already literal, so escaping them would be wrong.
 *   **This arm is unreachable on Prisma v7**: a Prisma client for MongoDB
 *   cannot be constructed (generation succeeds, construction fails — MongoDB
 *   did not make the Prisma 7 release and returns in Prisma 8). It is retained
 *   because it is a published export (AI_GUIDELINES §9.2), and the reasoning
 *   stays correct for any future Prisma-Mongo client. The supported MongoDB
 *   route is the `'mongodb'` **adapter arm** ({@linkcode MongoDatabaseOptions}).
 * - **Refused** (`sqlite`) — `LIKE`-based with no default escape character and
 *   no `ESCAPE` clause from Prisma, so a literal `contains` is inexpressible.
 *
 * `'postgres'` is accepted alongside `'postgresql'` because the schema spells
 * it the long way while the driver adapter reports the short one. An
 * application whose connector cannot be detected passes `provider` explicitly
 * rather than have the adapter guess.
 *
 * @since 0.2.0
 */
export type PrismaSqlProvider =
  'postgresql' | 'postgres' | 'mysql' | 'sqlserver' | 'cockroachdb' | 'mongodb' | 'sqlite';

/**
 * Generic repository providing CRUD operations over an entity type.
 *
 * @typeParam Entity - The entity shape the repository manages
 * @typeParam Id - Primary key type, constrained to {@linkcode EntityKey} (scalar `string`/`number` or composite record). Defaults to `string`.
 * @typeParam Create - The data {@linkcode IRepository.create} takes. Defaults to `Partial<Entity>`.
 * @since 0.1.0
 */
export interface IRepository<Entity, Id extends EntityKey = string, Create = Partial<Entity>> {
  /**
   * Fetch a single entity by its primary key.
   *
   * @param id - Primary key value
   * @returns The entity or `null` when not found
   * @since 0.1.0
   */
  findById(id: Id): Promise<Entity | null>;

  /**
   * Fetch entities with optional filtering, sorting, and pagination.
   *
   * A misspelled field name in `where`, `orderBy` or `select` does not
   * compile. Pass the entity type as the first type argument of
   * `getRepository` to get that check.
   *
   * @param options - Find options (filter, sort, paginate)
   * @returns Matching entities
   * @since 0.1.0
   */
  findAll(options?: FindOptions<Entity>): Promise<Entity[]>;

  /**
   * Fetch the first entity matching the optional filter.
   *
   * @param options - Find options; at most one matching entity is returned
   * @returns The first matching entity, or `null` when none matches
   * @since 0.2.0
   */
  findOne(options?: FindOptions<Entity>): Promise<Entity | null>;

  /**
   * Insert a new entity.
   *
   * @param data - The fields {@linkcode IRepository.create} takes for this repository: `Create`, by default `Partial<Entity>`
   * @returns The persisted entity (with generated fields populated)
   * @since 0.1.0
   */
  create(data: Create): Promise<Entity>;

  /**
   * Update an existing entity by primary key.
   *
   * @param id - Primary key of the entity to update
   * @param data - Fields to merge into the entity
   * @returns The updated entity
   * @throws {Error} If the entity does not exist
   * @since 0.1.0
   */
  update(id: Id, data: Partial<Entity>): Promise<Entity>;

  /**
   * Delete an entity by primary key.
   *
   * @param id - Primary key of the entity to delete
   * @returns `true` if an entity was deleted, `false` if not found
   * @since 0.1.0
   */
  delete(id: Id): Promise<boolean>;

  /**
   * Update only while the key and every equality precondition match.
   * Optional permanently. BaseRepository rejects before I/O if the source lacks it.
   * In a transaction that defers its writes, as on D1 and the memory adapter,
   * the condition is checked again at the commit, which throws
   * `SerializationConflictError` and saves nothing when it no longer holds.
   *
   * @param id - Primary key
   * @param where - Non-empty string/number equality map on stored values
   * @param data - Non-empty update payload
   * @returns Updated entity, or `null` for a missing key or predicate mismatch
   * @throws {UnsupportedQueryFeatureError} For an invalid predicate or unsupported source
   * @since 0.9.0
   */
  updateWhere?(id: Id, where: WritePrecondition, data: Partial<Entity>): Promise<Entity | null>;

  /**
   * Delete only while the key and every equality precondition match.
   * Optional permanently. BaseRepository rejects before I/O if the source lacks it.
   * In a transaction that defers its writes, as on D1 and the memory adapter,
   * the condition is checked again at the commit, which throws
   * `SerializationConflictError` and saves nothing when it no longer holds.
   *
   * @param id - Primary key
   * @param where - Non-empty string/number equality map on stored values
   * @returns Whether the conditional delete applied
   * @throws {UnsupportedQueryFeatureError} For an invalid predicate or unsupported source
   * @since 0.9.0
   */
  deleteWhere?(id: Id, where: WritePrecondition): Promise<boolean>;

  /**
   * Check whether an entity with the given primary key exists.
   *
   * @param id - Primary key value
   * @returns `true` when the entity exists
   * @since 0.1.0
   */
  exists(id: Id): Promise<boolean>;

  /**
   * Count entities with optional filtering.
   *
   * A misspelled field name in `where` does not compile.
   *
   * @param options - Count options (equality and portable expression filters)
   * @returns Matching entity count
   * @since 0.1.0
   */
  count(options?: CountOptions<Entity>): Promise<number>;

  /**
   * Find a page of entities by cursor pagination.
   *
   * A misspelled field name in `where`, `orderBy` or `select` does not compile.
   *
   * @param options - Find options, optionally carrying a cursor position
   * @returns The page of entities plus a `nextCursor` that is `null` when the page is the last
   * @throws {UnsupportedQueryFeatureError} When the bound data source lacks `findPage`
   * @since 0.2.0
   */
  findPage(options: PageOptions<Entity>): Promise<Page<Entity>>;
}

/**
 * Unit of Work: transaction-scoped repository access.
 *
 * All repositories obtained from a Unit of Work share the same underlying
 * transaction and commit or roll back together.
 *
 * @since 0.1.0
 */
export interface IUnitOfWork {
  /**
   * Get a transaction-scoped repository for the named entity.
   *
   * @typeParam Entity - Entity shape
   * @typeParam Id - Primary key type
   * @typeParam Create - The data `create` takes. Defaults to `Partial<Entity>`
   * @param entity - Entity name (e.g. `'User'`)
   * @returns Repository bound to the current transaction
   * @since 0.1.0
   */
  getRepository<Entity, Id extends EntityKey = string, Create = Partial<Entity>>(
    entity: string,
  ): IRepository<Entity, Id, Create>;
}

/**
 * High-level database service combining repository access, unit of work,
 * raw queries, and lifecycle management. It is an `ITransactionRunner`, so
 * `@Transactional` runs a method through its `transaction()`.
 *
 * @since 0.1.0
 */
export interface IDatabaseService extends ITransactionRunner {
  /**
   * Get a repository for the named entity type.
   *
   * Pass the entity type as the first type argument: a misspelled field name
   * in `where`, `orderBy` or `select` then does not compile.
   *
   * @typeParam Entity - Entity shape
   * @typeParam Id - Primary key type
   * @typeParam Create - The data `create` takes. Defaults to `Partial<Entity>`
   * @param entity - Entity name (e.g. `'User'`)
   * @returns Repository for the entity
   * @since 0.1.0
   */
  getRepository<Entity, Id extends EntityKey = string, Create = Partial<Entity>>(
    entity: string,
  ): IRepository<Entity, Id, Create>;

  /**
   * Execute the `work` callback within a database transaction.
   *
   * On success the transaction commits and the callback result is returned.
   * On error the transaction rolls back and the error propagates.
   *
   * @typeParam T - Return type of the work callback
   * @param work - Function receiving a transaction-scoped Unit of Work
   * @param options - Optional transaction settings, including requested isolation
   * @returns The result of the `work` callback
   * @throws {Error} If the work callback throws — transaction is rolled back
   * @since 0.1.0
   */
  transaction<T>(work: (uow: IUnitOfWork) => Promise<T>, options?: TransactionOptions): Promise<T>;

  /**
   * Execute a raw SQL query and return results.
   *
   * @typeParam T - Expected row shape
   * @param sql - SQL query string
   * @param params - Query parameters (replaced positionally)
   * @returns Query result rows
   * @since 0.1.0
   */
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;

  /**
   * Programmatic migrations are unsupported by the current adapters. Each ORM
   * owns schema migration through its own CLI, so this rejects with
   * {@linkcode UnsupportedMigrationError}.
   *
   * @returns A rejected promise naming the unsupported operation
   * @since 0.1.0
   */
  migrate(): Promise<void>;

  /**
   * Health-check probe: verifies the database connection is alive.
   *
   * @returns `true` when the database is reachable
   * @since 0.1.0
   */
  isHealthy(): Promise<boolean>;

  /**
   * Gracefully close all database connections.
   *
   * @since 0.1.0
   */
  close(): Promise<void>;
}

/**
 * Supported adapter backends.
 *
 * `'custom'` accepts any {@linkcode IDatabaseAdapter}, so a backend can live
 * in another package — `cloudflare-plugin`'s `D1Adapter` is the first.
 *
 * @since 0.1.0
 */
export type DatabaseAdapterType =
  'prisma' | 'drizzle' | 'memory' | 'mongodb' | 'dynamodb' | 'cosmos' | 'bigtable' | 'custom';

// Re-export the Mongo structural types the `'mongodb'` arm carries, so an
// application annotating its configuration reaches them from the package
// barrel. The client and ObjectId constructor are the only parts of the
// inject-or-lazy seam application configuration needs; the remaining driver
// shapes stay internal.
export type { IMongoClient, IMongoObjectIdCtor } from '../adapters/mongo/mongo-client.ts';
export type { MongoEntityMapping } from '../adapters/mongo/mongo-mapping.ts';

// Re-export the Cosmos structural types the `'cosmos'` arm carries. The client
// facade is the only part of the inject-or-lazy seam application configuration
// needs; the remaining SDK shapes stay internal.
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
} from '../adapters/cosmos/cosmos-client.ts';
export type { CosmosEntityMapping } from '../adapters/cosmos/cosmos-mapping.ts';

/**
 * The options every {@linkcode DatabasePluginOptions} arm shares.
 *
 * @since 0.2.0
 */
export interface DatabaseConnectionOptions {
  /** Optional schema readiness, evaluated by this connection's health indicator. @since 0.10.0 */
  readonly readiness?: DatabaseReadinessOptions;
  /**
   * Named connection for multi-database support. Defaults to `'default'`.
   *
   * When a name is provided, the service registers under
   * `database.<name>` (e.g. `database.primary`); otherwise it uses the
   * canonical `CAPABILITIES.DATABASE` token. Dot notation, not a colon:
   * `createCapabilityToken` rejects colons.
   *
   * @since 0.1.0
   */
  readonly name?: string;

  /**
   * Adapter-specific options.
   *
   * On the `'custom'` arm the adapter is already constructed, so only the
   * options the *service* reads still apply — `logQueries` routes a custom
   * adapter's data sources through the same single logging wrapper every
   * built-in adapter uses.
   *
   * @since 0.1.0
   */
  readonly options?: DatabaseAdapterOptions;

  /**
   * Field-level encryption for this connection: named fields of named
   * entities are stored as AES-256-GCM ciphertext and read back decrypted,
   * on every adapter, through repositories and units of work alike.
   * `query()`, the typed Drizzle seam and a driver client used directly are
   * not covered.
   *
   * @since 0.14.0
   */
  readonly encryption?: DatabaseEncryptionOptions;

  /**
   * Opt-in write stamping for this connection: the listed entities' writes
   * carry `createdAt`/`updatedAt` (and, with an `actor`, `createdBy`/
   * `updatedBy`), set at the repository write layer on every adapter.
   * `query()`, the typed Drizzle seam and a driver client used directly are
   * not covered, as for the hooks.
   *
   * @since 0.14.0
   */
  readonly stamps?: WriteStampOptions;
}

/**
 * Opt-in `createdAt`/`updatedAt`/`createdBy`/`updatedBy` stamping
 * ({@linkcode DatabaseConnectionOptions.stamps}).
 *
 * The framework never guesses the current user: `actor` is the application's
 * (Spring Data's `AuditorAware`), read once per write. Time comes from the
 * runtime's `now()`, read once per write. A `create` overwrites caller-
 * supplied stamp fields; an `update` sets the update fields and removes
 * caller-supplied creation attribution at the enabled fields' names, so a
 * request body passed straight to a write cannot forge attribution the stamp
 * layer manages. A malformed option is refused at construction.
 *
 * @example
 * ```typescript
 * DatabasePlugin({
 *   type: 'drizzle',
 *   options: { drizzleInstance: db, drizzleTables: tables },
 *   stamps: {
 *     entities: ['Post'],
 *     fields: { createdAt: 'created_on' },
 *     actor: () => currentUserId(),
 *     value: 'iso-string',
 *   },
 * });
 * ```
 * @since 0.14.1
 */
export interface WriteStampOptions {
  /**
   * The entity names whose writes are stamped — the names passed to
   * `getRepository` and `uow.getRepository`, matched through the adapter's
   * `entityKey`: every name that reaches a listed entity's table (Prisma's
   * `'Post'` and `'post'`, a mapped table name) is stamped, and any other
   * name is untouched. An adapter without `entityKey` is matched by exact
   * name. A per-tenant
   * service built by `databases(tenantId)` stamps only when those options
   * carry `stamps` themselves.
   */
  readonly entities: readonly string[];
  /**
   * Per-field naming and disabling: a string renames the field, `false`
   * turns it off (the stamp never writes it). `createdAt` and `updatedAt`
   * default to their own names; `createdBy` and `updatedBy` are on only when
   * `actor` is set — naming one without an actor is refused at construction,
   * and so is two enabled fields resolving to one column.
   */
  readonly fields?: {
    /** The creation-timestamp field name, or `false` to disable it. */
    readonly createdAt?: string | false;
    /** The update-timestamp field name, or `false` to disable it. */
    readonly updatedAt?: string | false;
    /** The creation-actor field name, or `false` to disable it. */
    readonly createdBy?: string | false;
    /** The update-actor field name, or `false` to disable it. */
    readonly updatedBy?: string | false;
  };
  /**
   * The current actor, read once per write for the `*By` fields: its value
   * is what they carry. `undefined` — no signed-in user, a background job —
   * leaves the fields unset and removes any caller-supplied value, so
   * attribution is never forged. It takes no arguments: to stamp the
   * signed-in user, keep the current request in an async context of your own
   * (see `docs/database-transactions.md`, "Write stamps").
   */
  readonly actor?: () => string | number | undefined;
  /**
   * The form a timestamp is written in: a `Date` (the default), an ISO-8601
   * string, or epoch milliseconds. D1's `bind()` takes primitives, so a D1
   * deployment needs `'iso-string'` or `'epoch-ms'`.
   */
  readonly value?: 'date' | 'iso-string' | 'epoch-ms';
}

/**
 * Field-level encryption for one connection.
 *
 * @example
 * ```typescript
 * DatabasePlugin({
 *   type: 'drizzle',
 *   options: { drizzleInstance: db, drizzleTables: tables },
 *   encryption: {
 *     entities: {
 *       identityDocuments: {
 *         tenantColumn: 'tenantId',
 *         fields: {
 *           documentNumber: { blindIndex: { column: 'documentNumberIndex' } },
 *           fullName: true,
 *           dateOfBirth: true,
 *         },
 *       },
 *     },
 *   },
 * });
 * ```
 * @since 0.14.1
 */
export interface DatabaseEncryptionOptions {
  /** The encrypted fields, by entity name (the name passed to `getRepository`). */
  readonly entities: Readonly<Record<string, EncryptedEntityOptions>>;
  /**
   * The keys. Absent, the plugin depends on the `field-keyring` capability,
   * which `SecretsPlugin({ fieldKeys })` provides, and start fails by name
   * without it.
   */
  readonly keyring?: IFieldKeyring;
  /**
   * `'refuse'` (default): a stored value without the `sfe1:` prefix throws
   * `FieldDecryptionError`. `'allow'` returns it as it is — for migrating
   * existing plaintext rows only, and to be removed once they are rewritten:
   * while it is on, anyone who can write to the database can substitute a
   * plaintext value that reads back as genuine.
   */
  readonly plaintextReads?: 'refuse' | 'allow';
}

/**
 * The encrypted fields of one entity.
 *
 * @since 0.14.1
 */
export interface EncryptedEntityOptions {
  /**
   * Field name → `true`, or a blind index for equality lookups. Each column
   * must be a text type: the stored value is `sfe1:…` text, and a value
   * reads back as `JSON.parse` of its JSON (a `Date` as its ISO string).
   */
  readonly fields: Readonly<Record<string, true | EncryptedFieldOptions>>;
  /**
   * The tenant column of a tenant-scoped entity. Its value is bound into each
   * ciphertext and blind index, so a value copied into another tenant's row
   * fails to decrypt and equal values in two tenants index differently.
   * A write that changes a row's tenant is refused; to move a row, delete it
   * and create it again under the new tenant.
   */
  readonly tenantColumn?: string;
  /**
   * The entity's key columns, needed only on a `'custom'` adapter whose data
   * source does not report them; every built-in adapter does.
   */
  readonly keyFields?: readonly string[];
}

/**
 * A blind index for an encrypted field: an HMAC column that answers equality
 * (`where`, a filter `eq` or `in`, a write precondition) without decrypting.
 * Rows with equal values share a blind-index value; the index leaks that much.
 *
 * @since 0.14.1
 */
export interface EncryptedFieldOptions {
  /** The blind-index column and how a value is canonicalized for it. */
  readonly blindIndex: {
    /** The text column that holds the index; never returned in a row. */
    readonly column: string;
    /**
     * Canonicalizes a value before indexing (`(v) => String(v).toUpperCase()`
     * for a case-insensitive document number). The default accepts a string,
     * a finite number, a boolean or a `Date` (as its ISO string) and refuses
     * anything else; it indexes a value by its text, so `1` matches `'1'`. A result holding a lone surrogate is refused with
     * `FieldEncryptionConfigError`.
     */
    readonly normalize?: (value: unknown) => string;
  };
}

/** Expected migration set for a connection's readiness check. @since 0.10.0 */
export interface DatabaseReadinessOptions {
  /** Unique non-empty names, at most 10,000. Only counts appear in health data. */
  readonly migrations: readonly string[];
  /** Application-owned entity; defaults to MIGRATION_LEDGER_ENTITY. Match the ledger's entity override. */
  readonly ledgerEntity?: string;
}

/** Migration history consumed by runners and readiness. @since 0.10.0 */
export interface IMigrationLedger {
  /** @returns Applied names; rejects with MigrationLedgerError above 10,000 rows. */
  applied(): Promise<readonly string[]>;
  /**
   * Records a successful migration; duplicate names propagate the adapter's create error.
   * @param name - Migration filename without extension
   * @param appliedAt - Caller-supplied ISO-8601 timestamp
   * @returns Completion of the insert
   */
  record(name: string, appliedAt: string): Promise<void>;
  /**
   * Removes a reversed migration, resolving even when absent.
   * @param name - Migration filename without extension
   * @returns Completion of the delete
   */
  remove(name: string): Promise<void>;
}

/** Repository-backed migration ledger configuration. @since 0.10.0 */
export interface MigrationLedgerOptions {
  /** Non-empty entity, default MIGRATION_LEDGER_ENTITY. Match readiness.ledgerEntity when overriding. */
  readonly entity?: string;
}

/**
 * The arm selecting the zero-dependency in-memory adapter, which is also what
 * an omitted `type` means.
 *
 * @since 0.2.0
 */
export interface MemoryDatabaseOptions extends DatabaseConnectionOptions {
  /**
   * ORM adapter type. Defaults to `'memory'`.
   *
   * @since 0.1.0
   */
  readonly type?: 'memory';
}

/**
 * The arm selecting the Prisma adapter.
 *
 * `options.prismaClient` is required by the union rather than optional on a
 * nested bag, so a registration that forgets it is a compile error instead of
 * a `connect()` throw — the same guarantee the `'custom'` arm gives `adapter`.
 *
 * @example
 * ```typescript
 * import { PrismaPg } from '@prisma/adapter-pg';
 * import { PrismaClient } from './generated/prisma/client.ts';
 *
 * DatabasePlugin({
 *   type: 'prisma',
 *   options: {
 *     prismaClient: new PrismaClient({
 *       adapter: new PrismaPg({ connectionString: config.getOrThrow('DATABASE_URL') }),
 *       queryPlanCacheMaxSize: 100, // Prisma 7.8 or later
 *     }),
 *   },
 * });
 * ```
 * @since 0.2.0
 */
export interface PrismaDatabaseOptions extends DatabaseConnectionOptions {
  /** Selects the Prisma arm. */
  readonly type: 'prisma';
  /** Prisma adapter configuration; `prismaClient` is required. */
  readonly options: PrismaAdapterOptions;
}

/**
 * The arm selecting the Drizzle adapter.
 *
 * Both `options.drizzleInstance` and `options.drizzleTables` are required by
 * the union, so omitting either is a compile error rather than a `connect()`
 * throw.
 *
 * @since 0.2.0
 */
export interface DrizzleDatabaseOptions extends DatabaseConnectionOptions {
  /** Selects the Drizzle arm. */
  readonly type: 'drizzle';
  /** Drizzle adapter configuration; the instance and table registry are required. */
  readonly options: DrizzleAdapterOptions;
}

/**
 * The arm selecting one of the adapters this package ships.
 *
 * A union of the built-in arms: each names the options its adapter cannot run
 * without, so the compiler rejects a configuration the adapter would only
 * reject at startup.
 *
 * @since 0.2.0
 */
export type BuiltInDatabaseOptions =
  | MemoryDatabaseOptions
  | PrismaDatabaseOptions
  | DrizzleDatabaseOptions
  | MongoDatabaseOptions
  | DynamoDatabaseOptions
  | CosmosDatabaseOptions
  | BigtableDatabaseOptions;

/**
 * The arm supplying an externally-implemented backend.
 *
 * `adapter` is required by the union, so a `'custom'` registration that
 * forgets it is a compile error rather than a startup throw.
 *
 * @example
 * ```typescript
 * import { D1Adapter } from '@setu-ts/cloudflare-plugin';
 *
 * app.register(DatabasePlugin({
 *   type: 'custom',
 *   adapter: new D1Adapter(env.DB as ID1Database),
 * }));
 * ```
 * @since 0.2.0
 */
export interface CustomDatabaseOptions extends DatabaseConnectionOptions {
  /** Selects the external-adapter arm. */
  readonly type: 'custom';
  /**
   * The backend to use, already constructed. The plugin calls `connect()` on
   * it during `register()` and `disconnect()` during shutdown; it never
   * constructs or replaces it.
   *
   * @since 0.2.0
   */
  readonly adapter: IDatabaseAdapter;
}

/**
 * Options for the {@link DatabasePlugin | DatabasePlugin} factory.
 *
 * A union discriminated on `type`: the built-in arm keeps `type` optional
 * (so an omitted `type` still means `'memory'`), while `'custom'` requires an
 * `adapter`.
 *
 * @since 0.1.0
 */
export type DatabasePluginOptions = BuiltInDatabaseOptions | CustomDatabaseOptions;

/**
 * Adapter-specific configuration passed to the database adapter.
 *
 * @since 0.1.0
 */
export interface DatabaseAdapterOptions {
  /**
   * Database connection URL (e.g., `postgresql://localhost:5432/mydb`).
   *
   * @deprecated Prisma v7 clients are generated at an application-selected
   * output path and receive their connection configuration when the
   * application constructs them. Inject that generated client through
   * `prismaClient` instead. This field remains for source compatibility and
   * is not read by the Prisma adapter.
   *
   * @since 0.1.0
   */
  readonly url?: string;

  /**
   * When `true`, log SQL queries to the registered logger.
   *
   * @since 0.1.0
   */
  readonly logQueries?: boolean;

  /**
   * Inject an application-generated Prisma v7 client. This is required for
   * the Prisma adapter because generated-client output belongs to the
   * application rather than this package — see
   * {@linkcode PrismaAdapterOptions}, which makes that a compile error rather
   * than a startup throw.
   *
   * A Prisma 7 client needs a driver adapter of its own
   * (`new PrismaClient({ adapter: new PrismaPg({ connectionString }) })`); the
   * engine-bundled `new PrismaClient()` constructor was removed in v7. Without
   * `queryPlanCacheMaxSize` of 100 or less (Prisma 7.8 or later), the adapter logs
   * a warning when it connects.
   *
   * @since 0.1.0
   */
  readonly prismaClient?: unknown;

  /**
   * The SQL connector the injected Prisma client is bound to.
   *
   * Only `contains` is connector-sensitive in the Prisma adapter. When omitted
   * the adapter reads the client's active provider structurally at
   * `connect()` time; when that cannot be determined, a `contains` filter
   * throws `UnsupportedFilterOperatorError` naming this option as the fix.
   * Pass it explicitly when the adapter cannot detect the connector.
   *
   * The connector also picks the conditional-write path: `postgresql` /
   * `postgres` keep one `update` / `delete`; every other connector (and an
   * undetermined one) takes the `updateMany` / `deleteMany` count path, on
   * which a client whose datasource block sets `relationMode = "prisma"` has
   * every `updateWhere` / `deleteWhere` (so `updateVersioned` /
   * `deleteVersioned`) refused with `UnsupportedRelationModeError`: Prisma's
   * relation emulation drops the write's predicate there (prisma/orm#30758).
   * Use `relationMode = "foreignKeys"` (the default). When the mode cannot be
   * read from the client, `connect()` logs one `warn` and conditional writes
   * are refused the same way unless `relationMode: 'foreignKeys'` is set.
   *
   * @since 0.2.0
   */
  readonly provider?: PrismaSqlProvider;

  /**
   * Registry mapping entity name → a real Drizzle table definition. Required
   * when `type: 'drizzle'` — see {@linkcode DrizzleAdapterOptions}, which makes
   * that a compile error rather than a startup throw.
   *
   * The registry accepts any table definition, including one with a composite
   * primary key. An `id` column is a REPOSITORY precondition (`findById`,
   * `update` and `delete` are single-key by contract), so it is checked when a
   * repository is asked for rather than at `connect()` — a table registered
   * only so the typed query builder can name it needs none.
   *
   * @since 0.1.0
   */
  readonly drizzleTables?: Record<string, unknown>;

  /**
   * Timeout (ms) for Prisma interactive transactions. Defaults to 30_000.
   * Prisma's default is ~5s which is too short for a full Unit of Work.
   *
   * Read by the Prisma adapter only; Memory and Drizzle ignore it.
   *
   * @since 0.1.0
   */
  readonly transactionTimeoutMs?: number;

  /**
   * Inject the application's opaque configured Drizzle database, created by
   * `createDrizzleDatabase(database, transactionBridge)`. Required when
   * `type: 'drizzle'` — see {@linkcode DrizzleAdapterOptions}, which makes that
   * a compile error rather than a startup throw. The explicit bridge positively
   * guarantees Promise-aware native callback semantics instead of inferring
   * them from a structural transaction method.
   *
   * @since 0.1.0
   */
  readonly drizzleInstance?: DrizzleDatabaseIdentity;
}

/**
 * Per-entity overrides for the Prisma adapter.
 *
 * Used to customise how the adapter addresses compound-key fields on a Prisma
 * model — in particular the {@linkcode PrismaCompositeKeyOptions.compositeKeyName}
 * override that is mandatory when a model uses a named `@@id` constraint.
 *
 * @since 0.2.0
 */
export interface PrismaCompositeKeyOptions {
  /**
   * Override for the derived compound-key field name.
   *
   * Prisma generates an unnamed `@@id([a, b])` as `a_b`; a named
   * `@@id([...], name: "custom")` generates only `custom`. When the derived
   * name does not match the schema (e.g. a named `@@id`), set this to the
   * Prisma-side generated field name so `findById`/`update`/`delete` emit the
   * correct compound-key `where` argument.
   *
   * @since 0.2.0
   */
  readonly compositeKeyName?: string;

  /**
   * The primary-key columns for this entity, in Prisma schema declaration order.
   *
   * Required when {@linkcode compositeKeyName} is set: the adapter needs the
   * column names to build the compound-key object that Prisma expects inside
   * the `where` argument. Naming a `compositeKeyName` without it is refused
   * when the adapter is constructed (`UnsupportedQueryFeatureError`,
   * `'composite-key'`): the columns would default to `['id']`, and a
   * conditional write decided by the affected-row count would then address
   * every row sharing that `id`. Supply every column, in declaration order, for
   * both unnamed `@@id` (derived field `tenantId_userId`) and named `@@id` models.
   *
   * Defaults to `['id']` when absent (scalar-key path). An empty list is
   * refused at construction: a conditional write would match by its predicate
   * alone.
   *
   * @example
   * ```typescript
   * // Named @@id: columns must be supplied explicitly.
   * entities: {
   *   Enrollment: { compositeKeyName: 'enrollmentKey', keyColumns: ['courseId', 'personId'] },
   * }
   * ```
   * @since 0.2.0
   */
  readonly keyColumns?: readonly string[];
}

/**
 * {@linkcode DatabaseAdapterOptions} narrowed for the Prisma arm: the injected
 * client is required.
 *
 * @since 0.2.0
 */
export interface PrismaAdapterOptions extends DatabaseAdapterOptions {
  /**
   * The application-generated Prisma v7 client. Required — a framework package
   * cannot locate an application-selected generated-client output path, and
   * `PrismaAdapter.connect()` rejects without it. Create it with
   * `queryPlanCacheMaxSize: 100` (Prisma 7.8 or later); without that, or above
   * 100, the adapter logs a warning when it connects.
   *
   * Its schema's `relationMode` is read at `connect()` (see `provider`): off
   * PostgreSQL, `"prisma"` refuses conditional writes with
   * `UnsupportedRelationModeError`.
   *
   * @since 0.2.0
   */
  readonly prismaClient: unknown;

  /**
   * Per-entity overrides for key resolution and other model-specific tuning.
   *
   * The only override exercised today is `compositeKeyName` on entities that
   * carry a named `@@id` constraint — Prisma generates the field name from the
   * `name:` argument rather than joining column names with `_`, so the derived
   * name is wrong for such models. Setting the override tells the adapter the
   * correct field to address in the compound-key `where` argument.
   *
   * @example
   * ```typescript
   * new PrismaAdapter({
   *   prismaClient,
   *   entities: {
   *     Enrollment: { compositeKeyName: 'enrollmentKey', keyColumns: ['courseId', 'personId'] },
   *   },
   * });
   * ```
   * @since 0.2.0
   */
  readonly entities?: Readonly<Record<string, PrismaCompositeKeyOptions>>;

  /**
   * Asserts that the client's schema uses `relationMode = "foreignKeys"`, for
   * a client whose mode the adapter cannot read.
   *
   * On every connector except `postgresql` / `postgres`, conditional writes
   * (`updateWhere`, `deleteWhere`, so `updateVersioned`, `deleteVersioned`)
   * are refused with `UnsupportedRelationModeError` unless the mode read from
   * the client's datasource block at `connect()` is `foreignKeys`: under
   * `relationMode = "prisma"` Prisma drops the write's predicate
   * (prisma/orm#30758). When the mode cannot be read, they are refused too, and
   * one `warn` is logged. Set this option only once you have confirmed the
   * schema uses `foreignKeys`; it lifts that refusal and nothing else. A schema
   * read as `"prisma"` stays refused with it.
   *
   * @since 0.14.0
   */
  readonly relationMode?: 'foreignKeys';
}

/**
 * Per-entity overrides for the Drizzle adapter.
 *
 * The only override exercised today is {@linkcode DrizzleCompositeKeyOptions.primaryKey},
 * which replaces the hardcoded `'id'` column the adapter reads otherwise. A
 * scalar name yields a single-column key; an array yields a composite-key
 * predicate that ANDs every named column.
 *
 * @since 0.2.0
 */
export interface DrizzleCompositeKeyOptions {
  /**
   * Primary-key column(s) for this entity.
   *
   * Defaults to `['id']` when absent — the adapter's previous hardcoded path,
   * so an unconfigured entity behaves exactly as it did before, including its
   * refuse-by-name on an absent `id` column.
   *
   * Pass an array for a composite-key table that has no `id` column but carries
   * a compound primary key (e.g. `{ tenantId, flag }`).
   *
   * @example
   * ```typescript
   * // Scalar key (default path).
   * entities: { User: {} }
   *
   * // Composite key — replace the hardcoded 'id'.
   * entities: {
   *   TenantFlag: { primaryKey: ['tenantId', 'flag'] },
   * }
   * ```
   * @since 0.2.0
   */
  readonly primaryKey?: string | readonly string[];
}

/**
 * A point-in-time reading of the database driver's connection-pool counters
 * (M90b).
 *
 * The application supplies the reading — it owns the driver and its
 * documented pool API, which a framework package cannot reach through the
 * opaque configured Drizzle instance. The adapter publishes the snapshot to
 * the `database` health indicator verbatim. `idle === 0` with `waiting > 0`
 * marks the pool saturated: the probe is skipped, and the indicator reads `up`
 * while queries complete and `degraded` once they stop. On a client other than
 * pg-pool it stays `up` once a native handle is taken, because queries through
 * the handle are not counted. mysql2 has no public counters, so an application counts the queued callers itself.
 *
 * @since 0.5.0
 */
export interface DatabasePoolCapacity {
  /** Total connections the pool holds (idle + in use). */
  readonly total: number;
  /** Connections currently idle in the pool. */
  readonly idle: number;
  /** Callers currently waiting for a connection. */
  readonly waiting: number;
}

/**
 * {@linkcode DatabaseAdapterOptions} narrowed for the Drizzle arm: the
 * configured instance and the table registry are both required.
 *
 * @since 0.2.0
 */
export interface DrizzleAdapterOptions extends DatabaseAdapterOptions {
  /**
   * The opaque configuration returned by
   * `createDrizzleDatabase(database, transactionBridge)`. Required.
   *
   * @since 0.2.0
   */
  readonly drizzleInstance: DrizzleDatabaseIdentity;

  /**
   * The SQL dialect. It translates a **nested JSON filter path**
   * (`field: ['profile', 'city']`): no two dialects spell JSON extraction
   * alike, PostgreSQL uses `#>>`, MySQL `JSON_UNQUOTE(JSON_EXTRACT(...))` and
   * SQLite `json_extract`. Since 0.14.0 `'mysql'` also selects two MySQL
   * forms: a `contains` filter is emitted as `LIKE … ESCAPE '!'` with the
   * pattern escaped by `!` (a backslash escape does not parse under MySQL's
   * default `sql_mode`), and a `findAll` with an `offset` and no `limit`
   * carries `LIMIT 18446744073709551615`, because MySQL has no `OFFSET`
   * outside `LIMIT`.
   *
   * Absent, the adapter reads the dialect off the Drizzle instance, which
   * covers every instance Drizzle ships. Set it when that detection cannot
   * name the dialect — a nested-path filter is then refused by name rather
   * than emitted in a guessed syntax that would return wrong rows, and a
   * MySQL `contains` keeps the backslash form.
   *
   * @since 0.2.0
   */
  readonly dialect?: SqlJsonDialect;

  /**
   * Entity name → real Drizzle table definition. Required; an empty object
   * starts. Asking for a repository of an entity that is not listed fails
   * with the unknown-entity error.
   *
   * @since 0.2.0
   */
  readonly drizzleTables: Record<string, unknown>;

  /**
   * Called once after the adapter has disconnected: at shutdown, and when
   * startup fails after the adapter was built. Use it to close a pool the
   * application owns for this connection.
   *
   * @since 0.15.0
   */
  readonly onClose?: () => void | Promise<void>;

  /**
   * Per-entity overrides keyed by the entity name passed to
   * {@linkcode IDatabaseService.getRepository}.
   *
   * The only override exercised today is `primaryKey`, which replaces the
   * hardcoded `'id'` column the adapter reads when building `findById`/
   * `update`/`delete` predicates. An absent entry falls back to `['id']`,
   * preserving the prior behaviour (including its refuse-by-name when `id` is
   * missing from the table).
   *
   * @example
   * ```typescript
   * import { DatabasePlugin } from '@setu-ts/database-plugin';
   *
   * app.register(DatabasePlugin({
   *   type: 'drizzle',
   *   options: {
   *     drizzleInstance: createDrizzleDatabase(db, bridge),
   *     drizzleTables: { Tenant: tenants, TenantFlag: tenantFlags },
   *     entities: {
   *       TenantFlag: { primaryKey: ['tenantId', 'flag'] },
   *     },
   *   },
   * }));
   * ```
   * @since 0.2.0
   */
  readonly entities?: Readonly<Record<string, DrizzleCompositeKeyOptions>>;

  /**
   * Application-owned callback reporting the driver's connection-pool
   * counters (M90b). The application reads its own driver's documented pool
   * API, and
   * the adapter publishes the returned {@linkcode DatabasePoolCapacity}
   * snapshot to the `database` health indicator through an internal seam.
   *
   * An explicit callback wins. When omitted, numeric `totalCount`, `idleCount`
   * and `waitingCount` on the instance's public `$client` supply pg-pool's
   * default counters. mysql2 and Prisma have no such public counters. Without
   * either source the indicator carries no capacity fields. Error-free pg-pool
   * `release` events report progress, including queries through a native
   * Drizzle handle; other clients count adapter calls only, so queries through a
   * native handle are not seen there. An adapter call counts too when it fails
   * with a recognized code for a statement the database refused itself (a
   * duplicate, a refused value, a constraint). Without a callback, callers
   * queueing in a mysql2 pool show that it is full.
   *
   * @example
   * ```typescript
   * app.register(DatabasePlugin({
   *   type: 'drizzle',
   *   options: {
   *     drizzleInstance: createDrizzleDatabase(db, bridge),
   *     drizzleTables,
   *     poolStats: () => ({
   *       total: pool.totalCount,
   *       idle: pool.idleCount,
   *       waiting: pool.waitingCount,
   *     }),
   *   },
   * }));
   * ```
   * @since 0.5.0
   */
  readonly poolStats?: () => DatabasePoolCapacity;
}

/**
 * The arm selecting the Mongo adapter over the native `mongodb` driver.
 *
 * `options.url` is required by the union unless `options.client` is supplied,
 * so a registration that forgets both is a compile error instead of a
 * `connect()` throw — the same guarantee the `'custom'` arm gives
 * `adapter`. The client is supplied inject-or-lazy (§12.2 of AI_GUIDELINES):
 * `client` is an already-constructed structural `IMongoClient`, and absent it
 * the adapter performs a literal `import('mongodb')` at connect time.
 *
 * @example
 * ```typescript
 * import { DatabasePlugin } from '@setu-ts/database-plugin';
 *
 * DatabasePlugin({
 *   type: 'mongodb',
 *   options: { url: 'mongodb://localhost:27017/mydb' },
 * });
 * ```
 * @since 0.2.0
 */
export interface MongoDatabaseOptions extends DatabaseConnectionOptions {
  /** Selects the Mongo arm. */
  readonly type: 'mongodb';
  /** Mongo adapter configuration; `url` (or `client`) is required. */
  readonly options: MongoAdapterOptions;
}

/**
 * The options both {@linkcode MongoAdapterOptions} arms share — everything
 * that is optional regardless of how the client is supplied.
 *
 * It is exported because the arms below reference it, so a caller building a
 * configuration incrementally can name the shared half.
 *
 * @since 0.2.0
 */
export interface MongoAdapterOptionsBase extends Pick<DatabaseAdapterOptions, 'logQueries'> {
  /**
   * The driver's `ObjectId` constructor when {@linkcode MongoAdapterOptions.client} is injected.
   *
   * A `MongoClient` instance does not expose the driver's `ObjectId` class.
   * Supplying it preserves the adapter's `_id` conversion for injected clients
   * while still avoiding a lazy driver import. It is not needed on the lazy
   * path because that import supplies the constructor.
   *
   * @since 0.1.0
   */
  readonly objectIdCtor?: IMongoObjectIdCtor;

  /**
   * The database the collections live in.
   *
   * Absent, the one encoded in {@linkcode url} is used; absent from both,
   * `connect()` fails at startup naming the option.
   *
   * @since 0.1.0
   */
  readonly database?: string;

  /**
   * Per-entity collection and primary-key overrides, keyed by the entity name
   * passed to `getRepository()`.
   *
   * An entity with no entry uses its own name as the collection and `'id'` as
   * the key, which is why the zero-config path works for a schema whose
   * collection names already match — the D1 two-layer shape.
   *
   * @example
   * ```typescript
   * new MongoAdapter({
   *   url: 'mongodb://127.0.0.1:27017/app',
   *   collections: { User: { collection: 'users', primaryKey: 'user_id', idType: 'raw' } },
   * });
   * ```
   * @since 0.1.0
   */
  readonly collections?: Readonly<Record<string, MongoEntityMapping>>;
}

/**
 * Options for the {@link MongoAdapter} — the `'mongodb'` arm.
 *
 * A **union of two arms**, so supplying neither `url` nor `client` is a
 * compile error rather than a `connect()` throw — the guarantee every other
 * built-in arm gives (`'prisma'` requires `prismaClient`, `'drizzle'` requires
 * both Drizzle options, `'custom'` requires `adapter`). Both members stay
 * readable on either arm, so the adapter reads `options.url` and
 * `options.client` without narrowing first.
 *
 * @example
 * ```typescript
 * const lazy: MongoAdapterOptions = { url: 'mongodb://127.0.0.1:27017/app' };
 * const injected: MongoAdapterOptions = { client: myMongoClient, database: 'app' };
 * ```
 * @since 0.2.0
 */
export type MongoAdapterOptions =
  | (MongoAdapterOptionsBase & {
      /**
       * The connection string used to construct a client when none is injected.
       *
       * The database the collections live in is taken from `database` when
       * present, otherwise the database encoded in this URI.
       */
      readonly url: string;
      /** An already-constructed client; omit it to load the driver lazily. */
      readonly client?: IMongoClient;
    })
  | (MongoAdapterOptionsBase & {
      /**
       * An already-constructed `IMongoClient`.
       *
       * When present, the lazy `import('mongodb')` never runs — the
       * seam that keeps the branching unit-testable.
       */
      readonly client: IMongoClient;
      /** The connection string; unread once a client is injected. */
      readonly url?: string;
    });

/**
 * The options both {@linkcode DynamoAdapterOptions} arms share — everything
 * that is optional regardless of how the client is supplied.
 *
 * It is exported because the arms below reference it, so a caller building a
 * configuration incrementally can name the shared half.
 *
 * @since 0.2.0
 */
export interface DynamoAdapterOptionsBase extends Pick<DatabaseAdapterOptions, 'logQueries'> {
  /**
   * A bound on every call this adapter makes to DynamoDB: the whole call,
   * retries included, unlike the SDK's own per-HTTP-request
   * `requestTimeout`. It is passed to `send` as an `abortSignal`, and the call also rejects at the deadline, so an injected facade that ignores the signal is still bounded (its own work runs on). A call that exceeds it rejects with
   * `DatabaseTimeoutError` (`504`, outcome unknown); its `cause` is the
   * driver's error when the driver answers the deadline, else the signal's
   * `TimeoutError`. The readiness probe is bounded by 2000 ms, or by this value
   * when it is non-zero and smaller.
   *
   * `0` disables the bound on calls, leaving the SDK's own defaults; the
   * readiness probe keeps its 2000 ms bound. A non-finite or
   * negative value, or one above 2147483647, is refused at construction with
   * a `RangeError`; a fraction is accepted.
   *
   * @default 15000
   * @since 0.14.0
   */
  readonly requestTimeoutMs?: number;
  /**
   * Options spread first into the SDK client constructor the lazy arm builds;
   * `region`, `endpoint` and `credentials` win over the same keys here when set. Use it for the SDK's own
   * settings, a per-request handler or connection policy among them; those
   * bound each HTTP request, `requestTimeoutMs` still bounds the whole call.
   * Unread when `client` is injected.
   *
   * @since 0.14.0
   */
  readonly clientOptions?: Readonly<Record<string, unknown>>;
  /**
   * The entity whose mapped table the readiness probe reads: a point read of
   * the absent key `'__setu_readiness__'` under the table's own key attribute
   * names. `true` when the service answers (a found or absent row, or a
   * `ValidationException` for a non-string key), `false` on a refusal (table
   * missing, access denied, unreachable). Defaults to the first entry of
   * `entities`; with neither, the adapter has no probe and logs one `warn`
   * at `connect()` naming this option.
   *
   * @since 0.14.0
   */
  readonly readinessEntity?: string;

  /**
   * Per-entity table and key mappings, keyed by the entity name passed to
   * `getRepository()`.
   *
   * An entity with no entry uses its own name as the table and `'id'` as the
   * partition key; a mapped entity states its partition key explicitly,
   * because DynamoDB has no implicit key to guess — the write guards and
   * every key builder read this attribute by name.
   *
   * @example
   * ```typescript
   * new DynamoAdapter({
   *   region: 'us-east-1',
   *   entities: { Order: { table: 'orders', partitionKey: 'tenantId', sortKey: 'orderId' } },
   * });
   * ```
   * @since 0.1.0
   */
  readonly entities?: Readonly<Record<string, DynamoEntityMapping>>;

  /**
   * The maximum number of server pages one `findPage` call fetches while
   * filling the page, defaulting to 10.
   *
   * DynamoDB applies `Limit` before `FilterExpression` (M80 plan §1A Q2), so a
   * sparse filter can return pages of fewer rows — or zero rows — that are
   * still not the last page. On reaching the bound the page returns with a
   * non-`null` cursor, never a terminal one, so the bound can only cost an
   * extra round trip, never a lost row.
   *
   * @since 0.1.0
   */
  readonly maxPageFetches?: number;
}

/**
 * Options for the {@link DynamoAdapter} — the `'dynamodb'` arm.
 *
 * A **union of two arms**, so supplying neither `region` nor `client` is a
 * compile error rather than a `connect()` throw — the guarantee every other
 * built-in arm gives (`'prisma'` requires `prismaClient`, `'mongodb'`
 * requires `url` or `client`, `'custom'` requires `adapter`). `region` is
 * the lazy arm's required member because the AWS SDK cannot resolve a region
 * from nothing, while `endpoint` stays optional: it can be any `http://` or
 * `https://` address — a local emulator such as DynamoDB Local, or a
 * self-hosted gateway — and is absent in production, where the region's own
 * endpoint applies. Plain `http://` is not encrypted, so use `https://`
 * outside a local or private network. Both members stay readable on either
 * arm, so the adapter reads `options.region` and `options.client` without
 * narrowing first.
 *
 * @example
 * ```typescript
 * const lazy: DynamoAdapterOptions = { region: 'us-east-1' };
 * const injected: DynamoAdapterOptions = { client: myDynamoClient };
 * ```
 * @since 0.2.0
 */
export type DynamoAdapterOptions =
  | (DynamoAdapterOptionsBase & {
      /**
       * The AWS region supplied to the constructed `DynamoDBClient`.
       *
       * Required on the lazy arm: the SDK's signer needs a region even against
       * DynamoDB Local, and M80's suite pins one (`'us-east-1'`) rather than
       * letting it vary.
       */
      readonly region: string;
      /**
       * An optional custom endpoint. It can be any `http://` or `https://`
       * address, such as DynamoDB Local. Absent in production, where the
       * region's own endpoint applies. Plain `http://` is not encrypted, so
       * use `https://` outside a local or private network.
       */
      readonly endpoint?: string;
      /**
       * AWS credentials or an SDK-supported credential provider. Omitted in
       * production so the SDK's own provider chain applies.
       */
      readonly credentials?: unknown;
      /** An already-constructed client; omit it to load the SDK lazily. */
      readonly client?: IDynamoClient;
    })
  | (DynamoAdapterOptionsBase & {
      /**
       * An already-constructed {@linkcode IDynamoClient}.
       *
       * When present, the lazy `import('@aws-sdk/client-dynamodb')`
       * never runs — the seam that keeps the branching unit-testable — and the
       * client is never destroyed on `disconnect()`, because it belongs to the
       * application.
       */
      readonly client: IDynamoClient;
      /** The AWS region; unread once a client is injected. */
      readonly region?: string;
      /**
       * The custom endpoint; unread once a client is injected. It can be any
       * `http://` or `https://` address. Plain `http://` is not encrypted, so
       * use `https://` outside a local or private network. It stays an
       * optional member on both arms so the adapter reads `options.endpoint`
       * without narrowing first — the `MongoAdapterOptions` shape.
       */
      readonly endpoint?: string;
      /** AWS credentials; unread once a client is injected. */
      readonly credentials?: unknown;
    });

/**
 * The arm selecting the DynamoDB adapter over the AWS SDK v3 client.
 *
 * `options.region` is required by the union unless `options.client` is
 * supplied, so a registration that forgets both is a compile error instead of
 * a `connect()` throw — the same guarantee the `'custom'` arm gives
 * `adapter`. The client is supplied inject-or-lazy (§12.2 of AI_GUIDELINES):
 * `client` is an already-constructed structural {@linkcode IDynamoClient},
 * and absent it the adapter performs a literal
 * `import('@aws-sdk/client-dynamodb')` at connect time.
 *
 * @example
 * ```typescript
 * import { DatabasePlugin } from '@setu-ts/database-plugin';
 *
 * DatabasePlugin({
 *   type: 'dynamodb',
 *   options: { region: 'us-east-1' },
 * });
 * ```
 * @since 0.2.0
 */
export interface DynamoDatabaseOptions extends DatabaseConnectionOptions {
  /** Selects the DynamoDB arm. */
  readonly type: 'dynamodb';
  /** DynamoDB adapter configuration; `region` (or `client`) is required. */
  readonly options: DynamoAdapterOptions;
}

/**
 * The arm selecting the Cosmos adapter over the `@azure/cosmos` SDK — Azure
 * Cosmos DB's NoSQL (SQL) API.
 *
 * `options.database` is required, and `options.endpoint` + `options.key` are
 * required unless `options.client` is supplied, so a registration that forgets
 * them is a compile error instead of a `connect()` throw — the guarantee every
 * other built-in arm gives.
 *
 * Cosmos DB's **MongoDB API** is a different wire protocol and is served by the
 * {@linkcode MongoDatabaseOptions} arm pointed at a Cosmos connection string,
 * not by this one.
 *
 * @example
 * ```typescript
 * import { DatabasePlugin } from '@setu-ts/database-plugin';
 *
 * DatabasePlugin({
 *   type: 'cosmos',
 *   options: {
 *     endpoint: 'https://my-account.documents.azure.com:443/',
 *     key: cosmosKey,
 *     database: 'app',
 *   },
 * });
 * ```
 * @since 0.2.0
 */
export interface CosmosDatabaseOptions extends DatabaseConnectionOptions {
  /** Selects the Cosmos arm. */
  readonly type: 'cosmos';
  /** Cosmos adapter configuration; `database` and one credential form are required. */
  readonly options: CosmosAdapterOptions;
}

/**
 * The options both {@linkcode CosmosAdapterOptions} arms share — everything
 * that is required or optional regardless of how the client is supplied.
 *
 * @since 0.2.0
 */
export interface CosmosAdapterOptionsBase extends Pick<DatabaseAdapterOptions, 'logQueries'> {
  /**
   * A bound on every call this adapter makes to Cosmos DB: the whole call,
   * retries included, unlike the SDK's own per-HTTP-request
   * `requestTimeout`. It is passed as an `abortSignal` in the request options of every call, and the call also rejects at the deadline, so an injected facade that ignores the signal is still bounded (its own work runs on). A call that exceeds it rejects with
   * `DatabaseTimeoutError` (`504`, outcome unknown); its `cause` is the
   * driver's error when the driver answers the deadline, else the signal's
   * `TimeoutError`. The readiness probe is bounded by 2000 ms, or by this value
   * when it is non-zero and smaller.
   *
   * `0` disables the bound on calls, leaving the SDK's own defaults; the
   * readiness probe keeps its 2000 ms bound. A non-finite or
   * negative value, or one above 2147483647, is refused at construction with
   * a `RangeError`; a fraction is accepted.
   *
   * @default 15000
   * @since 0.14.0
   */
  readonly requestTimeoutMs?: number;
  /**
   * Options spread first into the SDK client constructor the lazy arm builds;
   * `endpoint` and `key` win over the same keys here when set. Use it for the SDK's own
   * settings, a per-request handler or connection policy among them; those
   * bound each HTTP request, `requestTimeoutMs` still bounds the whole call.
   * Unread when `client` is injected.
   *
   * @since 0.14.0
   */
  readonly clientOptions?: Readonly<Record<string, unknown>>;

  /**
   * The database the containers live in. Required on both arms: a Cosmos
   * endpoint encodes no database name, so unlike a MongoDB URI there is
   * nothing to fall back to.
   *
   * @since 0.2.0
   */
  readonly database: string;

  /**
   * Per-entity container, primary-key and partition-key overrides, keyed by
   * the entity name passed to `getRepository()`.
   *
   * An entity with no entry uses its own name as the container and `'id'` as
   * the primary key, and its partition key is DISCOVERED from the container
   * definition — which is both less to configure and safer, since a wrong
   * partition key answers 404 rather than an error. A declared `partitionKey`
   * is validated against the container and refused by name when it disagrees.
   *
   * @example
   * ```typescript
   * new CosmosAdapter({
   *   endpoint,
   *   key,
   *   database: 'app',
   *   containers: { Order: { container: 'orders', partitionKey: 'tenantId' } },
   * });
   * ```
   * @since 0.2.0
   */
  readonly containers?: Readonly<Record<string, CosmosEntityMapping>>;
}

/**
 * Options for the {@link CosmosAdapter} — the `'cosmos'` arm.
 *
 * A **union of two arms**, so supplying neither an `endpoint`/`key` pair nor a
 * `client` is a compile error rather than a `connect()` throw. Both members
 * stay readable on either arm, so the adapter reads `options.client` and
 * `options.endpoint` without narrowing first. An application using Entra ID
 * (managed identity) constructs its own client and injects it, which is why
 * this carries no credential surface beyond the account key.
 *
 * @example
 * ```typescript
 * const lazy: CosmosAdapterOptions = { endpoint, key, database: 'app' };
 * const injected: CosmosAdapterOptions = { client: myCosmosClient, database: 'app' };
 * ```
 * @since 0.2.0
 */
export type CosmosAdapterOptions =
  | (CosmosAdapterOptionsBase & {
      /** The account endpoint, used to construct a client when none is injected. */
      readonly endpoint: string;
      /** The account key. */
      readonly key: string;
      /** An already-constructed client; omit it to load the SDK lazily. */
      readonly client?: ICosmosClient;
    })
  | (CosmosAdapterOptionsBase & {
      /**
       * An already-constructed `ICosmosClient`.
       *
       * When present, the lazy `import('@azure/cosmos')` never runs — the
       * seam that keeps the branching unit-testable.
       */
      readonly client: ICosmosClient;
      /** The account endpoint; unread once a client is injected. */
      readonly endpoint?: string;
      /** The account key; unread once a client is injected. */
      readonly key?: string;
    });

// Re-export the Bigtable structural types the `'bigtable'` arm carries. The
// client facade is what an application implements to inject its own client;
// the read/write shapes are what such a facade must speak. The resolved target
// stays internal (the `D1Target` / `MongoTarget` / `DynamoTarget` precedent).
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
} from '../adapters/bigtable/bigtable-client-types.ts';
export type {
  BigtableEntityMapping,
  BigtableRowKeyMapping,
  BigtableValueEncoding,
} from '../adapters/bigtable/bigtable-mapping.ts';

/**
 * The `'bigtable'` arm — a Google Cloud Bigtable wide-column backend.
 *
 * @example
 * ```typescript
 * const options: BigtableDatabaseOptions = {
 *   type: 'bigtable',
 *   options: { projectId: 'my-project', instance: 'app-instance' },
 * };
 * ```
 * @since 0.2.0
 */
export interface BigtableDatabaseOptions extends DatabaseConnectionOptions {
  /** Selects the Bigtable arm. */
  readonly type: 'bigtable';
  /** Bigtable adapter configuration; `instance` and one client form are required. */
  readonly options: BigtableAdapterOptions;
}

/**
 * The options both {@linkcode BigtableAdapterOptions} arms share.
 *
 * @since 0.2.0
 */
export interface BigtableAdapterOptionsBase extends Pick<DatabaseAdapterOptions, 'logQueries'> {
  /**
   * A bound on every call this adapter makes to Bigtable: the whole call,
   * retries included, where the SDK's own gax `timeout` bounds one attempt.
   * It is mapped to `gaxOptions.timeout` on each read and conditional write, and a read is also ended at the deadline as a whole, since the SDK retries a streaming read with a fresh deadline per attempt; an injected facade receives it as `{ timeoutMs }`. A call that exceeds it rejects with
   * `DatabaseTimeoutError` (`504`, outcome unknown); its `cause` is the
   * driver's error when the driver answers the deadline, else the signal's
   * `TimeoutError`. The readiness probe is bounded by 2000 ms, or by this value
   * when it is non-zero and smaller.
   *
   * `0` disables the bound on calls, leaving the SDK's own defaults; the
   * readiness probe keeps its 2000 ms bound. A non-finite or
   * negative value, or one above 2147483647, is refused at construction with
   * a `RangeError`; a fraction is accepted.
   *
   * @default 15000
   * @since 0.14.0
   */
  readonly requestTimeoutMs?: number;
  /**
   * Options spread first into the SDK client constructor the lazy arm builds;
   * `projectId` and `apiEndpoint` win over the same keys here when set. Use it for the SDK's own
   * settings, credentials, `sslCreds` or gax settings among them; a gax
   * `timeout` bounds each attempt, `requestTimeoutMs` still bounds the whole call.
   * When an endpoint is set (`apiEndpoint`, `clientOptions.apiEndpoint`, or
   * `BIGTABLE_EMULATOR_HOST` read by the plugin) and this does not set
   * `metricsEnabled`, the arm passes `metricsEnabled: false`, because the
   * SDK's client-side metrics exporter needs Google credentials; set
   * `metricsEnabled: true` here to keep them. Against an emulator —
   * `BIGTABLE_EMULATOR_HOST`, or an endpoint with no `sslCreds` here — the arm
   * also passes `universeDomain: 'googleapis.com'`, unless a universe is
   * configured here (`universeDomain` or `universe_domain`) or in `GOOGLE_CLOUD_UNIVERSE_DOMAIN`
   * read by the plugin; a caller's `universeDomain` is passed unchanged.
   * Unread when `client` is injected.
   *
   * @since 0.14.0
   */
  readonly clientOptions?: Readonly<Record<string, unknown>>;
  /**
   * The entity whose mapped table the readiness probe reads: a point read of
   * the absent row `'__setu_readiness__'`, latest cell only. `true` when the
   * service answers, `false` on gRPC `NOT_FOUND`, `PERMISSION_DENIED`,
   * `UNAVAILABLE` or `UNAUTHENTICATED`. Defaults to the first entry of
   * `tables`; with neither, the adapter has no probe and logs one `warn` at
   * `connect()` naming this option. The probe is bounded by 2000 ms, or by
   * `requestTimeoutMs` when that is non-zero and smaller.
   *
   * @since 0.14.0
   */
  readonly readinessEntity?: string;

  /**
   * The Bigtable instance the tables live in. Required on both arms: a table
   * is addressed as `project/instance/table`, and neither an injected client
   * nor a project id encodes the instance.
   *
   * @since 0.2.0
   */
  readonly instance: string;

  /**
   * Per-entity table, row-key, column and value-encoding overrides, keyed by
   * the entity name passed to `getRepository()`.
   *
   * An entity with no entry uses its own name as the table, composes its row
   * key from `['id']`, writes to column family `'cf'` and stores tagged values.
   *
   * @example
   * ```typescript
   * const tables = {
   *   Order: {
   *     table: 'orders',
   *     rowKey: { fields: ['tenantId', 'orderId'], separator: '#' },
   *     columnFamily: 'o',
   *     columns: { total: 'metrics:total' },
   *   },
   * };
   * ```
   * @since 0.2.0
   */
  readonly tables?: Readonly<Record<string, BigtableEntityMapping>>;

  /**
   * How many server round trips one `findPage` may take before it returns a
   * bounded — but explicitly non-terminal — page. Defaults to `10`.
   *
   * The bound exists because a client-side filter can empty a whole raw batch:
   * without it, a highly selective predicate over a large key range would scan
   * indefinitely inside one request.
   *
   * @since 0.2.0
   */
  readonly maxPageFetches?: number;
}

/**
 * Options for the {@link BigtableAdapter} — the `'bigtable'` arm.
 *
 * A **union of two arms**, so supplying neither a `projectId` nor a `client`
 * is a compile error rather than a `connect()` throw. Both members stay
 * readable on either arm, so the adapter reads `options.client` and
 * `options.projectId` without narrowing first.
 *
 * @example
 * ```typescript
 * const lazy: BigtableAdapterOptions = { projectId: 'p', instance: 'i' };
 * const injected: BigtableAdapterOptions = { client: myBigtableClient, instance: 'i' };
 * ```
 * @since 0.2.0
 */
export type BigtableAdapterOptions =
  | (BigtableAdapterOptionsBase & {
      /** The GCP project, used to construct a client when none is injected. */
      readonly projectId: string;
      /**
       * An explicit API endpoint, such as `127.0.0.1:8086` for `cbtemulator`.
       * Measured: an endpoint alone reaches the emulator with no
       * `BIGTABLE_EMULATOR_HOST` and no credentials.
       */
      readonly apiEndpoint?: string;
      /** An already-constructed client; omit it to load the SDK lazily. */
      readonly client?: IBigtableClient;
    })
  | (BigtableAdapterOptionsBase & {
      /**
       * An already-constructed `IBigtableClient`.
       *
       * When present, the lazy `import('@google-cloud/bigtable')` never
       * runs — the seam that keeps the branching unit-testable.
       */
      readonly client: IBigtableClient;
      /** The GCP project; unread once a client is injected. */
      readonly projectId?: string;
      /** The API endpoint; unread once a client is injected. */
      readonly apiEndpoint?: string;
    });

/** Standard capability bindings. @since 0.13.0 */
declare module '@setu-ts/common' {
  interface CapabilityServices {
    /** Bound plugin service. @since 0.13.0 */
    database: IDatabaseService;
  }
}
