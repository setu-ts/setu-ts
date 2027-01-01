/**
 * The tenant data-store bridge over `IDatabaseService` (M101c, V8-8).
 *
 * `ITenantDataStore` and `ITenantIsolationStrategy` are declared in
 * `@setu-ts/common` so this package can implement them by name without
 * importing `@setu-ts/multi-tenancy-plugin` (AI_GUIDELINES §2.2). The bridge
 * is the ONLY shipped `ITenantDataStore` that writes to the database an
 * application actually uses: the multi-tenancy plugin's default
 * `MemoryTenantDataStore` partitions an in-memory map and has no bridge to a
 * real backend.
 *
 * The bridge is a `RegistryFactory`, resolved by the multi-tenancy plugin in
 * `onInit` (the first phase at which the registry holds every capability), so
 * it can read `CAPABILITIES.DATABASE` even when `DatabasePlugin` is registered
 * after the tenancy plugin.
 *
 * **Isolation has three arms.** `column` stamps the tenant column on
 * every row and conjoins it to every read. `schema` (Drizzle on PostgreSQL,
 * no `databases` option) runs every tenant operation in a transaction whose
 * first statement is `SET LOCAL search_path TO "<schema>"` on the
 * transaction's OWN connection — `SET LOCAL` ends with the transaction, so a
 * pooled connection never carries a tenant's path to the next request — and
 * neither stamps nor filters a tenant column: the rows live in the tenant's
 * own schema. `database` (the `databases` option) runs every operation on a
 * per-tenant connected `IDatabaseService`, also with no tenant column. A
 * `'schema'` strategy beside the `databases` option is the database arm too —
 * one client per tenant schema, which is how Prisma serves schemas. Every
 * other combination is refused by name
 * (`TenantStoreStrategyUnsupportedError`) rather than silently accepted — a
 * silent accept would be the X18-5 defect in a shipped store.
 *
 * **No write can move a row between tenants.** In the column arm every read
 * conjoins the tenant column to its `where`, the tenant column is
 * spread/stamped LAST so a caller's filter or payload cannot override it, and
 * every `update` payload has the tenant column STRIPPED. `update` and
 * `delete` look the row up under the tenant, so a foreign tenant's id is a
 * no-op. On Prisma a payload names the model's own columns only; a
 * relation is refused. In the schema and database arms a row simply does not exist in
 * another tenant's schema or database, so the plain repository call is the
 * isolation.
 *
 * **One transaction serves one tenant's schema.** Inside a unit of work the
 * first tenant operation binds the transaction with `SET LOCAL` — the binding
 * is recorded synchronously, before the statement is awaited, so two
 * concurrent operations cannot both see "unbound" — and a second tenant in
 * the same unit of work throws `TenantSchemaConflictError` and runs nothing.
 *
 * **Conditional writes guard the tenant column at write time (column arm).**
 * The tenant is compared exactly, also on a column or collection that ignores
 * case: Drizzle and MongoDB get an extra comparison in the same statement, and
 * the memory, DynamoDB, Cosmos DB and Bigtable sources compare exactly already.
 * For any other source the store first reads the row and compares its tenant;
 * a row that changes owner after that read and before the write is checked, to
 * an id the column calls equal, can still be written.
 *
 * Every built-in data source supports them. Where a transaction defers its
 * writes, the commit checks the tenant again and throws
 * `SerializationConflictError` when the row is another tenant's by then. A
 * custom source lacking the members keeps the ownership-read then key-write
 * fallback: a delete-and-recreate under the same
 * key can then retarget the write to another tenant. Only a key that is never
 * issued twice avoids that: SQLite and D1 reuse a deleted last row's key
 * without `AUTOINCREMENT`. Both update paths check the returned tenant column
 * before returning it, including Bigtable's separate read-back.
 *
 * **`find` filters are equality only.** A filter key starting with `$` or a
 * non-scalar value is refused with {@linkcode InvalidQueryError} (`400`), because
 * some backends (MongoDB) read those as query operators rather than as values.
 *
 * **Lookup by key goes through the repository's own `findById`.** The bridge
 * never names the key field itself: an entity whose primary key is not `id`
 * (a Mongo `primaryKey: 'user_id'`, a Drizzle composite key) is addressed the
 * way its adapter is configured, and the tenant column is then checked on the
 * row that comes back. Writing `where: { id }` instead would silently answer
 * "not found" for every such entity.
 *
 * @module
 */
import type {
  EntityKey,
  IDataChangeSource,
  IServiceRegistry,
  IRuntimeServices,
  ITenantDataStore,
  ITenantIsolationStrategy,
  ITenantUnitOfWork,
  RegistryFactory,
  WritePrecondition,
} from '@setu-ts/common';
import { TENANT_WRITE_CHECK, type WriteDataCheck } from '../query/field-names.ts';
import { checkConfiguredColumns } from '../query/configured-columns.ts';
import { ENTITY_FIELD_RESOLVER } from '../adapters/drizzle/field-for-column.ts';
import {
  InvalidQueryError,
  TenantColumnUnresolvedError,
  TenantIdRefusedError,
  TenantSchemaConflictError,
  UnsupportedQueryFeatureError,
} from '../errors.ts';
import {
  CAPABILITIES,
  checkWritePrecondition,
  describeValueKind,
  EntityNotFoundError,
  UnknownPayloadFieldError,
} from '@setu-ts/common';
import { conditionalDelete, conditionalUpdate } from '../repositories/conditional-write.ts';
import { checkWriteData, isPlainObject } from '../query/query-input.ts';
import { runTransactionStatement } from '../query/transaction-statement.ts';
import { adapterInfoOf, repositoryAdapterOf } from '../services/database-service.ts';
import { ExactText, matchesExactText } from './exact-text.ts';
import { DataChangeHooks } from '../services/data-change-hooks.ts';
import type { IDatabaseService } from '../interfaces/index.ts';
import type { DatabaseAdapterType, DatabasePluginOptions } from '../interfaces/index.ts';

/** The runtime timer's largest delay, and so the largest `acquireTimeoutMs` and `minOpenMs`. */
const MAX_TIMER_MS = 2_147_483_647;
import {
  DEFAULT_ACQUIRE_TIMEOUT_MS,
  DEFAULT_MAX_OPEN,
  DEFAULT_MIN_OPEN_MS,
  TenantDatabases,
} from './tenant-databases.ts';
import { resolveLogger } from '../plugin/database-plugin.ts';

/**
 * Thrown by {@linkcode DatabaseTenantDataStore.useIsolation} when the
 * resolved isolation strategy cannot be served by this store in its current
 * configuration.
 *
 * The `'schema'` arm needs Drizzle on PostgreSQL (or the `databases` option,
 * which serves schemas through one client per tenant schema); the `'database'`
 * arm needs the `databases` option; the `'column'` arm has no meaning beside
 * it. Each refusal names the supported pair at `useIsolation` time (during
 * the plugin's `register()`/`onInit`) rather than the store silently accepting
 * — a silent accept would leave the isolation logical-only, the X18-5 defect,
 * in a store that looks like it delivers it. A `'schema'` arm whose transaction
 * cannot run a transaction-scoped statement (a non-PostgreSQL Drizzle dialect)
 * is refused by name at the first statement instead.
 *
 * @since 0.9.0
 */
export class TenantStoreStrategyUnsupportedError extends Error {
  /**
   * Records the refused isolation strategy.
   *
   * @param message - The refusal, naming the strategy kind and why the bridge
   *   cannot express it
   */
  constructor(message: string) {
    super(message);
    this.name = 'TenantStoreStrategyUnsupportedError';
  }
}

/**
 * The schema-name grammar: a lowercase letter or underscore first,
 * then lowercase letters, digits and underscores, at most 63 characters. A
 * resolved name that does not match is refused BEFORE any database call, and a
 * name that does match is always double-quoted into the statement — a schema
 * name is never interpolated into SQL raw.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * The isolation arm the store adopted via {@linkcode
 * DatabaseTenantDataStore.useIsolation}. The default is the column arm;
 * the schema arm carries the strategy whose `resolveSchema` names the
 * tenant's schema, and the database arm routes every operation through the
 * per-tenant services.
 */
type IsolationMode =
  | { readonly kind: 'column' }
  | {
      readonly kind: 'schema';
      readonly strategy: Extract<ITenantIsolationStrategy, { kind: 'schema' }>;
    }
  | { readonly kind: 'database' };

/** The plain repository call every tenant operation routes through. */
type TenantRepository = import('../interfaces/index.ts').IRepository<
  Record<string, unknown>,
  EntityKey
>;

/**
 * One recorded binding: the tenant's schema together with the PENDING
 * statement promise that binds it.
 */
interface PendingSchemaBinding {
  readonly schema: string;
  readonly statement: Promise<void>;
}

/**
 * The schema each unit of work has been bound to: the first tenant
 * operation on a unit of work records its tenant's schema TOGETHER WITH the
 * pending `SET LOCAL search_path` statement promise, synchronously, BEFORE
 * the statement is awaited — two concurrent operations for different tenants
 * cannot both see "unbound" and both run the statement. A later operation for
 * the SAME schema awaits the SAME statement and issues nothing; one for a
 * DIFFERENT schema is refused at once — one transaction serves one tenant's
 * schema. Module-level, so the binding outlives the store instance but dies
 * with the unit of work.
 */
const SCHEMA_BINDINGS = new WeakMap<object, PendingSchemaBinding>();

/**
 * Binds a unit of work to a tenant's schema, or refuses.
 *
 * `SET LOCAL` ends with the transaction, so a pooled connection never carries
 * a tenant's search path to the next request. The name has passed
 * {@linkcode SCHEMA_NAME} (and the string check beside it) before it reaches
 * the statement, and is quoted.
 *
 * The binding is recorded SYNCHRONOUSLY, before the statement is awaited: a
 * second call for the SAME schema awaits the SAME statement promise and
 * issues nothing, and one for a DIFFERENT schema throws here and now — no
 * window in which two calls both see "unbound" and both run `SET LOCAL`. A
 * rejected statement leaves no binding, so the next call retries; only the
 * binding this call set is removed, checked by identity.
 *
 * @param unitOfWork - The transaction scope the statement runs on
 * @param schema - The validated, quoted-safe schema name
 * @throws {TenantSchemaConflictError} When the unit of work is already bound
 *   to a DIFFERENT schema — the refused operation runs nothing
 * @throws {TenantStoreStrategyUnsupportedError} When the transaction cannot
 *   run a transaction-scoped statement (a non-PostgreSQL Drizzle dialect)
 */
async function bindTenantSchema(unitOfWork: object, schema: string): Promise<void> {
  const bound = SCHEMA_BINDINGS.get(unitOfWork);
  if (bound !== undefined) {
    if (bound.schema === schema) return bound.statement;
    throw new TenantSchemaConflictError(bound.schema, schema);
  }
  const statement = runTransactionStatement(unitOfWork, `SET LOCAL search_path TO "${schema}"`);
  // Recorded BEFORE the await: a concurrent call for another tenant finds
  // this binding and is refused here and now, instead of both calls seeing
  // "unbound" and both running the statement on the one connection.
  SCHEMA_BINDINGS.set(unitOfWork, { schema, statement });
  try {
    await statement;
  } catch (error) {
    // A failed statement leaves no binding — unless the recorded binding is
    // no longer the one this call set, which the identity check refuses to
    // remove.
    const current = SCHEMA_BINDINGS.get(unitOfWork);
    if (current !== undefined && current.schema === schema && current.statement === statement) {
      SCHEMA_BINDINGS.delete(unitOfWork);
    }
    throw error;
  }
}

/**
 * Refuses a `find` filter that is not a plain equality map.
 *
 * `ITenantDataStore.find` is equality matching (the memory store's semantics),
 * but the filter reaches the backend's `where`, and MongoDB reads a `$`-prefixed
 * key (`$where`, `$or`) or an object value (`{ $ne: … }`) as a QUERY OPERATOR —
 * server-side JavaScript in the `$where` case. Neither the key nor the value is
 * echoed: a filter is often request-derived, so the refusal names the value's
 * kind only.
 *
 * A filter that is not a plain object is refused too, as the repository does.
 */
function assertEqualityFilter(filter: Readonly<Record<string, unknown>>): void {
  if (!isPlainObject(filter)) {
    throw new InvalidQueryError(
      `DatabaseTenantDataStore.find: the filter must be a plain object of field names; received ${describeValueKind(filter)}.`,
    );
  }
  for (const [key, value] of Object.entries(filter)) {
    if (key.startsWith('$')) {
      throw new InvalidQueryError(
        "DatabaseTenantDataStore.find: a filter key may not start with '$' (equality only)",
      );
    }
    const scalar =
      value === null ||
      value instanceof Date ||
      ['string', 'number', 'boolean', 'bigint'].includes(typeof value);
    if (!scalar) {
      throw new InvalidQueryError(
        `DatabaseTenantDataStore.find: filter values must be scalars (equality only); received ${describeValueKind(value)}`,
      );
    }
  }
}

/** Adapters that compare a precondition's text exactly without being asked. */
const EXACT_ADAPTERS: ReadonlySet<DatabaseAdapterType> = new Set([
  'memory',
  'dynamodb',
  'cosmos',
  'bigtable',
] as const);

/** The default tenant column, when neither the option nor a strategy names one. */
const DEFAULT_TENANT_COLUMN = 'tenant_id';

/**
 * Keeps only the tenant's rows. The query already filters by the tenant column;
 * this re-check means a repository (or a unit of work's repository) that ignores
 * the filter still cannot hand back another tenant's rows, as the single-row
 * paths already refuse.
 */
function ownedRows(
  rows: readonly Record<string, unknown>[],
  column: string,
  tenantId: string,
): readonly Record<string, unknown>[] {
  return rows.filter((row) => row[column] === tenantId);
}

/** A record key read once, before a call waits; any other key as it is. */
function keySnapshot<Id>(id: Id): Id {
  if (typeof id !== 'object' || id === null) return id;
  const prototype: unknown = Object.getPrototypeOf(id);
  return prototype === Object.prototype || prototype === null
    ? (Object.fromEntries(Object.entries(id)) as Id)
    : id;
}

/**
 * A plain update that answers `null` for a row that does not exist, as
 * `ITenantDataStore.update` says. The second read keeps an identical error
 * about another record, such as one a data-change listener threw, an error.
 */
async function updateOrNull(
  repo: TenantRepository,
  id: EntityKey,
  data: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown> | null> {
  try {
    return await repo.update(id, data);
  } catch (error) {
    if (error instanceof EntityNotFoundError && (await repo.findById(id)) === null) return null;
    throw error;
  }
}

/**
 * An `ITenantDataStore` over `IDatabaseService`, isolating tenants by a
 * column stamped on every row.
 *
 * Constructed by {@linkcode createDatabaseTenantDataStore} (the factory the
 * multi-tenancy plugin resolves in `onInit`), or directly by an application
 * that holds its own `IDatabaseService` (a test, the `custom` arm).
 *
 * @since 0.9.0
 */
export class DatabaseTenantDataStore implements ITenantDataStore {
  #parent: DatabaseTenantDataStore | undefined;
  #unitOfWork: ITenantUnitOfWork | undefined;
  readonly #service: IDatabaseService;
  /** The column named by the constructor's `tenantColumn`, if any. */
  readonly #configuredColumn: string | undefined;
  /** The column adopted from a `'column'` strategy via `useIsolation`, if any. */
  #resolvedColumn: string | undefined;
  readonly #fields = new Map<string, string>();
  readonly #writeChecks = new Map<string, WriteDataCheck>();
  /**
   * The isolation arm adopted via {@linkcode useIsolation}; the column
   * arm until one is handed over.
   */
  #isolation: IsolationMode = { kind: 'column' };
  /**
   * The per-tenant database services, when the store was built with
   * the `databases` option. Only the root store holds them: a `withUnitOfWork`
   * view joins one transaction, and a unit of work spans one database.
   */
  readonly #databases: TenantDatabases | undefined;

  /**
   * Binds the store to the database service it reads and writes through.
   *
   * @param service - The database service the store reads and writes through
   * @param tenantColumn - The tenant column to stamp and conjoin; when omitted
   *   the column is adopted from a `'column'` strategy handed to
   *   {@linkcode useIsolation}, else it defaults to `'tenant_id'`. Meant for a
   *   store used OUTSIDE the multi-tenancy plugin; under the plugin, name the
   *   column on the strategy instead, since the plugin always hands one over
   *   and a different column here throws at `useIsolation`
   * @param databases - The per-tenant database services, built by
   *   {@linkcode createDatabaseTenantDataStore} from its `databases` option;
   *   absent for the column and Drizzle-schema arms
   * @since 0.9.0
   */
  constructor(service: IDatabaseService, tenantColumn?: string, databases?: TenantDatabases) {
    this.#service = service;
    this.#configuredColumn = tenantColumn;
    this.#databases = databases;
  }

  /**
   * Binds the existing operations to transaction repositories; column resolution
   * remains with this parent. The view owns no isolation or lifecycle hooks.
   *
   * In the database arm this refuses by name: a unit of work spans ONE
   * database, and every tenant's operations run on the tenant's own service —
   * there is no transaction the view could join.
   * @param unitOfWork - Transaction repository source
   * @returns A tenant-isolated transaction view
   * @throws {TypeError} When getRepository is not a function
   * @throws {TenantStoreStrategyUnsupportedError} In the database arm
   * @since 0.13.0
   */
  withUnitOfWork(unitOfWork: ITenantUnitOfWork): ITenantDataStore {
    if (
      unitOfWork === null ||
      typeof unitOfWork !== 'object' ||
      typeof unitOfWork.getRepository !== 'function'
    )
      throw new TypeError('DatabaseTenantDataStore: unit of work requires getRepository().');
    if (this.#effectiveIsolation().kind === 'database') {
      throw new TenantStoreStrategyUnsupportedError(
        "DatabaseTenantDataStore: a unit of work spans one database; use the tenant's own service",
      );
    }
    const bound = new DatabaseTenantDataStore(this.#service);
    bound.#parent = this;
    bound.#unitOfWork = unitOfWork;
    return {
      findAll: bound.findAll.bind(bound),
      findById: bound.findById.bind(bound),
      find: bound.find.bind(bound),
      create: bound.create.bind(bound),
      update: bound.update.bind(bound),
      delete: bound.delete.bind(bound),
      updateWhere: bound.updateWhere.bind(bound),
      deleteWhere: bound.deleteWhere.bind(bound),
    };
  }

  /**
   * The isolation arm in force: the parent's when this is a `withUnitOfWork`
   * view (adopted after binding, like the column), else this store's own.
   */
  #effectiveIsolation(): IsolationMode {
    if (this.#parent !== undefined) return this.#parent.#effectiveIsolation();
    return this.#isolation;
  }

  /**
   * The isolation arm one tenant's call runs in.
   *
   * @throws {TenantIdRefusedError} When the id holds an unpaired surrogate:
   *   database drivers store U+FFFD in its place, so such an id would read as
   *   itself and write as another tenant
   */
  #isolationFor(tenantId: string): IsolationMode {
    if (typeof tenantId === 'string' && !tenantId.isWellFormed()) throw new TenantIdRefusedError();
    return this.#effectiveIsolation();
  }

  /**
   * The effective tenant column: a `'column'` strategy's column if one was
   * handed to {@linkcode useIsolation}, else the configured `tenantColumn`,
   * else `'tenant_id'`.
   */
  #column(entity: string): string {
    if (this.#parent !== undefined) return this.#parent.#column(entity);
    const cached = this.#fields.get(entity);
    if (cached !== undefined) return cached;
    const column = this.#configuredTenantColumn();
    const resolver = (
      this.#service as IDatabaseService & {
        [ENTITY_FIELD_RESOLVER]?: (entity: string, name: string) => string;
      }
    )[ENTITY_FIELD_RESOLVER];
    const field = resolver === undefined ? column : resolver(entity, column);
    this.#fields.set(entity, field);
    return field;
  }

  #checkConfiguredColumn(entity: string, column: string): Promise<void> | undefined {
    const info = repositoryAdapterOf(this.#unitOfWork ?? this.#service, this.#service);
    return checkConfiguredColumns(
      info?.adapter,
      entity,
      [column],
      (name, actualColumn) =>
        new TenantColumnUnresolvedError(
          entity,
          name,
          actualColumn === undefined ? undefined : { actualColumn },
        ),
    );
  }

  /**
   * Translates the repository's unknown-field refusal for the tenant column
   * when metadata was unavailable.
   *
   * @throws {TenantColumnUnresolvedError} When the table lacks the tenant column
   *   and the name has at most 64 characters
   */
  async #scoped<T>(entity: string, col: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (
        error instanceof UnknownPayloadFieldError &&
        // The error names its field only in its message, which cuts a longer name.
        col.length <= 64 &&
        error.message === new UnknownPayloadFieldError(entity, col).message
      ) {
        throw new TenantColumnUnresolvedError(entity, col, { cause: error });
      }
      throw error;
    }
  }

  /**
   * Refuses write data that names a relation or an unknown field on Prisma, or the
   * tenant column in another spelling on an adapter with `fieldKey`.
   *
   * @throws {UnknownPayloadFieldError} For that name (400)
   */
  #checkColumns(entity: string, data: Readonly<Record<string, unknown>>): void {
    if (this.#parent !== undefined) return this.#parent.#checkColumns(entity, data);
    let check = this.#writeChecks.get(entity);
    if (check === undefined) {
      const build = (
        this.#service as IDatabaseService & {
          [TENANT_WRITE_CHECK]?: (entity: string, tenantColumn: string) => WriteDataCheck;
        }
      )[TENANT_WRITE_CHECK];
      check = build === undefined ? () => {} : build(entity, this.#column(entity));
      this.#writeChecks.set(entity, check);
    }
    check(data);
  }

  #configuredTenantColumn(): string {
    if (this.#parent !== undefined) return this.#parent.#configuredTenantColumn();
    if (this.#resolvedColumn !== undefined) return this.#resolvedColumn;
    if (this.#configuredColumn !== undefined) return this.#configuredColumn;
    return DEFAULT_TENANT_COLUMN;
  }

  /**
   * Receives the resolved isolation strategy.
   *
   * `'column'`: adopts its column unless a `tenantColumn` was given, in which
   * case a disagreement throws naming both; beside the `databases` option it
   * has no meaning and is refused. `'schema'`: with the `databases` option it
   * is the DATABASE arm (one client per tenant schema — how Prisma serves
   * schemas); without it, the store must be Drizzle (the PostgreSQL check
   * happens at the first statement) or the strategy is refused by name.
   * `'database'`: requires the `databases` option. Anything else throws
   * {@linkcode TenantStoreStrategyUnsupportedError} naming the supported pair.
   */
  useIsolation(strategy: ITenantIsolationStrategy): void {
    if (strategy.kind === 'column') {
      if (this.#databases !== undefined) {
        throw new TenantStoreStrategyUnsupportedError(
          "DatabaseTenantDataStore was built with the 'databases' option; the 'column' isolation strategy has no meaning beside it",
        );
      }
      const column = strategy.getTenantColumn();
      if (this.#configuredColumn !== undefined && this.#configuredColumn !== column) {
        throw new TenantStoreStrategyUnsupportedError(
          `new DatabaseTenantDataStore(service, '${this.#configuredColumn}') ` +
            `disagrees with the isolation strategy's column '${column}'; name the same column ` +
            `in both, or omit the tenantColumn argument to adopt the strategy's`,
        );
      }
      this.#resolvedColumn = column;
      this.#fields.clear();
      this.#writeChecks.clear();
      this.#isolation = { kind: 'column' };
      return;
    }
    if (strategy.kind === 'schema') {
      if (this.#databases !== undefined) {
        this.#isolation = { kind: 'database' };
        return;
      }
      if (adapterInfoOf(this.#service)?.type !== 'drizzle') {
        throw new TenantStoreStrategyUnsupportedError(
          "'schema' isolation needs Drizzle on PostgreSQL, or the databases option",
        );
      }
      this.#isolation = { kind: 'schema', strategy };
      return;
    }
    if (this.#databases === undefined) {
      throw new TenantStoreStrategyUnsupportedError(
        "DatabaseTenantDataStore's 'database' isolation strategy needs the 'databases' option: " +
          'createDatabaseTenantDataStore({ databases: (tenantId) => DatabasePluginOptions }) ' +
          'builds one connected service per tenant',
      );
    }
    this.#isolation = { kind: 'database' };
  }

  /** A repository over the named entity, addressed by a scalar/composite `EntityKey`. */
  #repo(
    entity: string,
  ): import('../interfaces/index.ts').IRepository<Record<string, unknown>, EntityKey> {
    if (this.#unitOfWork !== undefined)
      return this.#unitOfWork.getRepository(entity) as import('../interfaces/index.ts').IRepository<
        Record<string, unknown>,
        EntityKey
      >;
    return this.#service.getRepository<Record<string, unknown>, EntityKey>(entity);
  }

  /**
   * Runs a PLAIN repository operation in the tenant's isolation arm:
   * the schema arm binds the unit of work to the tenant's schema first, the
   * database arm leases the tenant's own service. Neither stamps, filters or
   * checks a tenant column — the rows already live in the tenant's own schema
   * or database.
   */
  #isolatedRun<E>(
    tenantId: string,
    entity: string,
    isolation: Exclude<IsolationMode, { kind: 'column' }>,
    operation: (repo: TenantRepository) => Promise<E>,
  ): Promise<E> {
    if (isolation.kind === 'schema') {
      return this.#schemaRun(entity, isolation, tenantId, operation);
    }
    return this.#databaseRun(tenantId, entity, operation);
  }

  /**
   * The schema arm: resolves and validates the tenant's schema name BEFORE any
   * database call, then runs the operation inside a transaction whose first
   * statement binds that schema — the store's own transaction, which JOINS an
   * ambient one when a unit of work is active, or the caller's unit of work in
   * a `withUnitOfWork` view.
   */
  async #schemaRun<E>(
    entity: string,
    isolation: Extract<IsolationMode, { kind: 'schema' }>,
    tenantId: string,
    operation: (repo: TenantRepository) => Promise<E>,
  ): Promise<E> {
    const schema = isolation.strategy.resolveSchema(tenantId);
    // The string check comes FIRST: a regex test coerces any value to a
    // string, so `undefined` and `null` would pass the grammar as the names
    // "undefined" and "null" and reach the statement.
    if (typeof schema !== 'string' || !SCHEMA_NAME.test(schema)) {
      throw new TypeError(
        'DatabaseTenantDataStore: the isolation strategy resolved a tenant schema name that does not match ' +
          `${SCHEMA_NAME.source}; a schema name starts with a lowercase letter or an underscore and ` +
          'continues with lowercase letters, digits and underscores (at most 63 characters)',
      );
    }
    if (this.#unitOfWork !== undefined) {
      const unitOfWork = this.#unitOfWork;
      await bindTenantSchema(unitOfWork, schema);
      return operation(this.#repo(entity));
    }
    return this.#service.transaction(async (unitOfWork) => {
      await bindTenantSchema(unitOfWork, schema);
      return operation(unitOfWork.getRepository(entity) as TenantRepository);
    });
  }

  /**
   * The database arm: leases the tenant's own connected service and runs the
   * plain operation on it, releasing the lease when the operation settles.
   * The whole run — the lease wait, the operation and the release that frees
   * the slot — is handed to `waitUntil`, so the slot frees once the work ends
   * even when the request that made it has ended first.
   */
  async #databaseRun<E>(
    tenantId: string,
    entity: string,
    operation: (repo: TenantRepository) => Promise<E>,
  ): Promise<E> {
    if (this.#unitOfWork !== undefined) {
      throw new TenantStoreStrategyUnsupportedError(
        "DatabaseTenantDataStore: a unit of work spans one database; use the tenant's own service",
      );
    }
    // The database arm is only reachable once `useIsolation` accepted the
    // strategy, and every acceptance path requires the `databases` option, so
    // the pool is present whenever this runs.
    const databases = this.#databases as TenantDatabases;
    const run = (async (): Promise<E> => {
      const { service, release } = await databases.acquire(tenantId);
      try {
        return await operation(service.getRepository(entity) as TenantRepository);
      } finally {
        release();
      }
    })();
    databases.keepAlive(run);
    return await run;
  }

  /**
   * Closes the per-tenant database services this store built (the database
   * arm). The column and Drizzle-schema arms own no connection of their own —
   * the application's `DatabasePlugin` close hook closes its service — so this
   * is a no-op for them. The multi-tenancy plugin runs it at shutdown.
   *
   * @since 0.14.0
   */
  async close(): Promise<void> {
    await this.#databases?.close();
  }

  async findAll<E>(tenantId: string, entity: string): Promise<readonly E[]> {
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      return this.#isolatedRun(
        tenantId,
        entity,
        isolation,
        (repo) => repo.findAll() as unknown as Promise<readonly E[]>,
      );
    }
    const col = this.#column(entity);
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    const rows = await this.#scoped(entity, col, () =>
      this.#repo(entity).findAll({ where: { [col]: tenantId } }),
    );
    return ownedRows(rows, col, tenantId) as unknown as readonly E[];
  }

  /**
   * Reads the row by key through the repository's own `findById` and returns
   * it only when it belongs to `tenantId`; `null` otherwise. In the schema and
   * database arms the row is read by key alone: it lives in the tenant's own
   * schema or database, so a foreign tenant's key simply does not exist there.
   */
  async #ownedRow(
    tenantId: string,
    entity: string,
    id: EntityKey,
  ): Promise<Record<string, unknown> | null> {
    const col = this.#column(entity);
    const row = await this.#repo(entity).findById(id);
    if (row === null || row[col] !== tenantId) return null;
    return row;
  }

  async findById<E, Id>(tenantId: string, entity: string, id: Id): Promise<E | null> {
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      return this.#isolatedRun(
        tenantId,
        entity,
        isolation,
        (repo) => repo.findById(id as EntityKey) as unknown as Promise<E | null>,
      );
    }
    const col = this.#column(entity);
    id = keySnapshot(id);
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    const row = await this.#ownedRow(tenantId, entity, id as EntityKey);
    return row as unknown as E | null;
  }

  async find<E>(
    tenantId: string,
    entity: string,
    filter: Readonly<Record<string, unknown>>,
  ): Promise<readonly E[]> {
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      assertEqualityFilter(filter);
      return this.#isolatedRun(
        tenantId,
        entity,
        isolation,
        (repo) => repo.findAll({ where: filter }) as unknown as Promise<readonly E[]>,
      );
    }
    const col = this.#column(entity);
    assertEqualityFilter(filter);
    // Copied before the wait: fields the caller sets or removes later have no effect.
    const where = { ...filter, [col]: tenantId };
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    // The tenant column is spread LAST so a caller's filter cannot override it.
    const rows = await this.#scoped(entity, col, () => this.#repo(entity).findAll({ where }));
    return ownedRows(rows, col, tenantId) as unknown as readonly E[];
  }

  async create<E>(
    tenantId: string,
    entity: string,
    data: Readonly<Record<string, unknown>>,
  ): Promise<E> {
    checkWriteData(data);
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      return this.#isolatedRun(
        tenantId,
        entity,
        isolation,
        (repo) => repo.create(data) as unknown as Promise<E>,
      );
    }
    const col = this.#column(entity);
    // Read once: what is checked is what is written.
    data = { ...data };
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    this.#checkColumns(entity, data);
    // The tenant column is stamped LAST so a caller's payload cannot override it.
    const created = await this.#scoped(entity, col, () =>
      this.#repo(entity).create({ ...data, [col]: tenantId }),
    );
    return created as unknown as E;
  }

  async update<E, Id>(
    tenantId: string,
    entity: string,
    id: Id,
    data: Readonly<Record<string, unknown>>,
  ): Promise<E | null> {
    checkWriteData(data);
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      return this.#isolatedRun(
        tenantId,
        entity,
        isolation,
        (repo) => updateOrNull(repo, id as EntityKey, data) as unknown as Promise<E | null>,
      );
    }
    const col = this.#column(entity);
    // Read once: what is checked is what is written.
    data = { ...data };
    id = keySnapshot(id);
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    this.#checkColumns(entity, data);
    const repo = this.#repo(entity);
    // Strip the tenant column from the payload so no update can move a row
    // between tenants.
    const stripped: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (key !== col) stripped[key] = value;
    }
    // Nothing left to write: answer the owned row unchanged, as the reference
    // memory store does, rather than sending a write with an empty payload.
    if (Object.keys(stripped).length === 0) {
      return (await this.#ownedRow(tenantId, entity, id as EntityKey)) as unknown as E | null;
    }
    const tenant = await this.#writeTenant(tenantId, entity, id as EntityKey);
    if (tenant === null) return null;
    const result = await this.#scoped(entity, col, () =>
      conditionalUpdate(repo, id as EntityKey, { [col]: tenant.value }, stripped),
    );
    if (result.outcome === 'not-matched') return null;
    let updated: Record<string, unknown> | null;
    if (result.outcome === 'unsupported') {
      if (!tenant.read && (await this.#ownedRow(tenantId, entity, id as EntityKey)) === null) {
        return null;
      }
      updated = await updateOrNull(repo, id as EntityKey, stripped);
      if (updated === null) return null;
    } else {
      updated = result.row;
    }
    // Bigtable reads back separately; the fallback also has a race.
    // Both paths must refuse a foreign row before returning it.
    if (updated[col] !== tenantId) {
      throw new Error(
        `DatabaseTenantDataStore: the '${entity}' row changed tenant between the ownership ` +
          `check and the update; the write was not returned`,
      );
    }
    return updated as unknown as E;
  }

  async delete<Id>(tenantId: string, entity: string, id: Id): Promise<boolean> {
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      return this.#isolatedRun(tenantId, entity, isolation, (repo) => repo.delete(id as EntityKey));
    }
    const col = this.#column(entity);
    id = keySnapshot(id);
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    const repo = this.#repo(entity);
    const tenant = await this.#writeTenant(tenantId, entity, id as EntityKey);
    if (tenant === null) return false;
    const result = await this.#scoped(entity, col, () =>
      conditionalDelete(repo, id as EntityKey, { [col]: tenant.value }),
    );
    if (result.outcome !== 'unsupported') return result.outcome === 'applied';
    if (!tenant.read && (await this.#ownedRow(tenantId, entity, id as EntityKey)) === null) {
      return false;
    }
    return this.#repo(entity).delete(id as EntityKey);
  }

  /**
   * The tenant condition of a write, compared by its exact characters.
   *
   * @returns The value for the precondition and whether the row was read to
   *   check it here, or `null` when that read found no row of this tenant
   */
  async #writeTenant(
    tenantId: string,
    entity: string,
    id: EntityKey,
  ): Promise<{ readonly value: string; readonly read: boolean } | null> {
    const info = repositoryAdapterOf(this.#unitOfWork ?? this.#service, this.#service);
    if (info !== undefined && matchesExactText(info.adapter)) {
      // Only the data sources that know the class accept it; others refuse it by name.
      return { value: new ExactText(tenantId) as unknown as string, read: false };
    }
    if (info !== undefined && EXACT_ADAPTERS.has(info.type)) {
      return { value: tenantId, read: false };
    }
    const owned = await this.#ownedRow(tenantId, entity, id);
    return owned === null ? null : { value: tenantId, read: true };
  }

  /**
   * Conditional update within the tenant (M128): the caller's `where` and the
   * tenant column form ONE precondition, so a version check and the
   * ownership check cannot be split by a concurrent write. There is no
   * check-then-write fallback here, unlike {@linkcode update}: a source
   * without conditional writes answers the `conditional-write` refusal, since
   * a fallback could not keep the precondition atomic. In the schema and
   * database arms the caller's `where` stands alone — the row lives in
   * the tenant's own schema or database — and the repository validates it.
   *
   * @throws {UnsupportedQueryFeatureError} When `where` names the tenant
   *   column (`'write-precondition'`, column arm), or the source has no
   *   conditional update
   * @throws {InvalidQueryError} When `data` is not an object of fields, or names
   *   more than 10,000
   * @throws {UnknownPayloadFieldError} When `data` names a relation or an
   *   unknown field on Prisma, or the tenant column in another spelling on an
   *   adapter with `fieldKey` (column arm)
   */
  async updateWhere<E, Id>(
    tenantId: string,
    entity: string,
    id: Id,
    where: WritePrecondition,
    data: Readonly<Record<string, unknown>>,
  ): Promise<E | null> {
    checkWriteData(data);
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      return this.#isolatedRun(tenantId, entity, isolation, async (repo) => {
        if (repo.updateWhere === undefined) throw conditionalWriteRefusal('updateWhere');
        return (await repo.updateWhere(id as EntityKey, where, data)) as unknown as E | null;
      });
    }
    const { col, where: checked } = this.#precondition(entity, where);
    data = { ...data };
    id = keySnapshot(id);
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    this.#checkColumns(entity, data);
    // `Object.fromEntries` defines own data properties: assigning an own
    // `__proto__` key from JSON would run the prototype setter and drop it,
    // where the repository's payload check must see it and refuse it.
    const stripped: Record<string, unknown> = Object.fromEntries(
      Object.entries(data).filter(([key]) => key !== col),
    );
    const repo = this.#repo(entity);
    const { updateWhere } = repo;
    if (updateWhere === undefined) throw conditionalWriteRefusal('updateWhere');
    const tenant = await this.#writeTenant(tenantId, entity, id as EntityKey);
    if (tenant === null) return null;
    const updated = await this.#scoped(entity, col, () =>
      updateWhere.call(repo, id as EntityKey, { ...checked, [col]: tenant.value }, stripped),
    );
    if (updated === null) return null;
    if (updated[col] !== tenantId) {
      throw new Error(
        `DatabaseTenantDataStore: the '${entity}' row changed tenant during the conditional ` +
          `update; the write was not returned`,
      );
    }
    return updated as unknown as E;
  }

  /**
   * Conditional delete within the tenant, with the single-precondition and
   * no-fallback rules of {@linkcode updateWhere}.
   *
   * @throws {UnsupportedQueryFeatureError} As {@linkcode updateWhere}
   */
  async deleteWhere<Id>(
    tenantId: string,
    entity: string,
    id: Id,
    where: WritePrecondition,
  ): Promise<boolean> {
    const isolation = this.#isolationFor(tenantId);
    if (isolation.kind !== 'column') {
      return this.#isolatedRun(tenantId, entity, isolation, async (repo) => {
        if (repo.deleteWhere === undefined) throw conditionalWriteRefusal('deleteWhere');
        return await repo.deleteWhere(id as EntityKey, where);
      });
    }
    const { col, where: checked } = this.#precondition(entity, where);
    id = keySnapshot(id);
    const columns = this.#checkConfiguredColumn(entity, col);
    if (columns !== undefined) await columns;
    const repo = this.#repo(entity);
    const { deleteWhere } = repo;
    if (deleteWhere === undefined) throw conditionalWriteRefusal('deleteWhere');
    const tenant = await this.#writeTenant(tenantId, entity, id as EntityKey);
    if (tenant === null) return false;
    return await this.#scoped(entity, col, () =>
      deleteWhere.call(repo, id as EntityKey, { ...checked, [col]: tenant.value }),
    );
  }

  /**
   * The tenant column for a conditional write, refusing a caller precondition
   * that names it — under its resolved property or its configured column —
   * since the store sets that member itself. The refusal does not echo the
   * column name. Everything after the check reads the checker's copy, never
   * the caller's object again, so what was validated is what is written.
   */
  #precondition(
    entity: string,
    where: WritePrecondition,
  ): { readonly col: string; readonly where: WritePrecondition } {
    // Checked BEFORE the tenant column joins it: an empty caller precondition
    // would otherwise become a plain tenant-scoped write (M128 audit O2).
    const checked = checkWritePrecondition(where);
    if (!checked.ok) {
      throw new UnsupportedQueryFeatureError(
        'write-precondition',
        'database-plugin',
        checked.problem,
      );
    }
    const col = this.#column(entity);
    if (
      Object.hasOwn(checked.where, col) ||
      Object.hasOwn(checked.where, this.#configuredTenantColumn())
    ) {
      throw new UnsupportedQueryFeatureError(
        'write-precondition',
        'database-plugin',
        'A tenant-scoped precondition must not name the tenant column; the store sets it.',
      );
    }
    return { col, where: checked.where };
  }
}

/** The `conditional-write` refusal for a repository without the member (501). */
function conditionalWriteRefusal(member: string): UnsupportedQueryFeatureError {
  return new UnsupportedQueryFeatureError(
    'conditional-write',
    'database-plugin',
    `The tenant store's repository lacks ${member}.`,
  );
}

/**
 * Options for {@linkcode createDatabaseTenantDataStore}.
 *
 * @since 0.14.1
 */
export interface DatabaseTenantDataStoreOptions {
  /** Builds the database options for one tenant; the framework never builds a connection string. */
  readonly databases?: (tenantId: string) => DatabasePluginOptions;
  /** Most per-tenant database services open at once (default 16); an integer >= 1. */
  readonly maxOpen?: number;
  /**
   * Most an `acquire` waits at capacity, in ms (default 30 000; an integer
   * from 1 to 2147483647 — the runtime timer's range). It bounds the wait for
   * a slot, not the build that follows. Tenants wait in one line, in order of
   * arrival. Past the bound the acquire refuses with `DatabaseUnavailableError`
   * (`reason: 'pool-saturated'`, a 503) whose message names `maxOpen` and
   * `acquireTimeoutMs`, never the tenant id. At the bound the pool counts
   * services still building, open, and still closing. When every open
   * service is leased and nothing is closing or building, the build
   * proceeds past `maxOpen` — the documented overshoot; while a close or a
   * build is in flight, the acquire waits for it instead.
   *
   * On Cloudflare Workers it also bounds the wait for a database that another
   * request is opening; a wait for a slot counts too. Past it the acquire refuses with
   * `DatabaseUnavailableError` (`reason: 'unreachable'`, a 503).
   */
  readonly acquireTimeoutMs?: number;
  /**
   * How long a tenant's service stays open after it was built before it may be
   * closed for another tenant, in ms (default 100; an integer from 0 to
   * 2147483647; `0` closes an idle service at once). It limits how often the
   * pool reconnects when more than `maxOpen` tenants are active together: the
   * requests of a tenant without a service wait a little longer instead. When
   * the pool keeps closing services, raise `maxOpen`; the pool warns when it
   * closed more than `maxOpen` within a minute. The pool is for long-running
   * processes, not for Workers.
   *
   * @since 0.15.0
   */
  readonly minOpenMs?: number;
  /**
   * Called after a tenant's database service has closed — on LRU eviction, on
   * the store's `close()`, for a build `close()` waited for, and for a build
   * that failed after `databases(tenantId)` returned its options (the build's
   * own error is rethrown once the callback settles) — with the tenant id and
   * the exact options object `databases(tenantId)` returned for that build:
   * the application ends the pool it built there — without it a closed
   * Drizzle service keeps its connections (`maxOpen` is still not a hard
   * connection bound: the all-leased overshoot builds past it). An eviction's close can overlap a new build
   * of the same tenant, so key any per-tenant resource by this `options`
   * object, never by the tenant id. A throw or rejection is logged as a
   * warning and never propagates. Needs `databases`; a non-function is
   * refused with a `TypeError`.
   */
  readonly onClose?: (tenantId: string, options: DatabasePluginOptions) => void | Promise<void>;
}

/**
 * Builds the tenant data-store bridge as a {@linkcode RegistryFactory}, for
 * the multi-tenancy plugin's `dataStore` option.
 *
 * The returned factory resolves `CAPABILITIES.DATABASE` from the registry it
 * is handed — typed as `IDatabaseService`, the token's documented interface —
 * and returns a {@linkcode DatabaseTenantDataStore} over it. Resolving at
 * `onInit` (not `register()`) is what lets `DatabasePlugin` be registered
 * after the tenancy plugin: every `register()` phase completes before any
 * `onInit`, so no ordering edge is needed.
 *
 * The tenant column comes from the plugin's isolation strategy, which the
 * plugin always hands the store: `'column-per-tenant'` uses `'tenant_id'`, and
 * `database: new ColumnPerTenant('org_id')` names another column. There is no
 * second place to name it, so the two cannot disagree.
 *
 * With the `databases` option the store serves the schema strategy as
 * the DATABASE arm — one client per tenant schema, which is how Prisma serves
 * schemas — and the `database` strategy. The factory then also resolves
 * `CAPABILITIES.RUNTIME` (the per-tenant services' timers and ambient context
 * ride it), the logger when one is registered, and `CAPABILITIES.DATA_CHANGES`
 * when the registry serves this package's hooks — every per-tenant service is
 * built with those hooks, so its writes emit through the same subscriptions;
 * a foreign or absent source leaves the services built without hooks, as
 * today. The options are validated HERE, at the call: a number
 * outside its range throws `RangeError`; an option without `databases`
 * throws `TypeError`; a non-function `onClose` throws `TypeError`.
 *
 * @param options - The `databases` factory, the LRU bound and the close callback
 * @returns A factory the multi-tenancy plugin resolves in `onInit`
 *
 * @example
 * ```typescript
 * import { DatabasePlugin, createDatabaseTenantDataStore } from '@setu-ts/database-plugin';
 * import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
 *
 * const app = createApplication({
 *   plugins: [
 *     DatabasePlugin({ type: 'memory' }),
 *     MultiTenancyPlugin({
 *       resolver: 'header',
 *       dataStore: createDatabaseTenantDataStore(),
 *     }),
 *   ],
 * });
 * ```
 * @since 0.9.0
 */
export function createDatabaseTenantDataStore(
  options?: DatabaseTenantDataStoreOptions,
): RegistryFactory<ITenantDataStore> {
  if (options?.maxOpen !== undefined && options.databases === undefined) {
    throw new TypeError(
      'createDatabaseTenantDataStore: maxOpen bounds the per-tenant database services; it needs the databases option',
    );
  }
  if (options?.onClose !== undefined && options.databases === undefined) {
    throw new TypeError(
      'createDatabaseTenantDataStore: onClose is called for the per-tenant database services after they close; it needs the databases option',
    );
  }
  if (
    options?.maxOpen !== undefined &&
    (!Number.isInteger(options.maxOpen) || options.maxOpen < 1)
  ) {
    throw new RangeError(
      `createDatabaseTenantDataStore: maxOpen must be an integer >= 1, got ${String(options.maxOpen)}`,
    );
  }
  if (options?.acquireTimeoutMs !== undefined && options.databases === undefined) {
    throw new TypeError(
      'createDatabaseTenantDataStore: acquireTimeoutMs bounds the per-tenant acquire wait; it needs the databases option',
    );
  }
  // The deadline rides the runtime's timer, whose largest delay is 2147483647
  // ms (the ceiling the sibling bounded options enforce): a larger value would
  // fire the timer at once and invert the bound. Unlike those options, 0 does
  // not disable this wait, so the range starts at 1.
  if (
    options?.acquireTimeoutMs !== undefined &&
    (!Number.isInteger(options.acquireTimeoutMs) ||
      options.acquireTimeoutMs < 1 ||
      options.acquireTimeoutMs > MAX_TIMER_MS)
  ) {
    throw new RangeError(
      `createDatabaseTenantDataStore: acquireTimeoutMs must be an integer from 1 to ${String(MAX_TIMER_MS)}, got ${String(options.acquireTimeoutMs)}`,
    );
  }
  if (options?.minOpenMs !== undefined && options.databases === undefined) {
    throw new TypeError(
      'createDatabaseTenantDataStore: minOpenMs keeps the per-tenant database services open; it needs the databases option',
    );
  }
  if (
    options?.minOpenMs !== undefined &&
    (!Number.isInteger(options.minOpenMs) ||
      options.minOpenMs < 0 ||
      options.minOpenMs > MAX_TIMER_MS)
  ) {
    throw new RangeError(
      `createDatabaseTenantDataStore: minOpenMs must be an integer from 0 to ${String(MAX_TIMER_MS)}, got ${String(options.minOpenMs)}`,
    );
  }
  if (options?.onClose !== undefined && typeof options.onClose !== 'function') {
    throw new TypeError('createDatabaseTenantDataStore: onClose must be a function');
  }
  return (services: IServiceRegistry): ITenantDataStore => {
    const service = services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    if (options?.databases === undefined) {
      return new DatabaseTenantDataStore(service);
    }
    const runtime = services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
    // The application's data-change hooks, when this package's registry serves
    // them: every per-tenant service is built with them, so its writes emit
    // through the same subscriptions. A foreign IDataChangeSource is not this
    // package's emit path — the services are built without hooks, as when
    // none is registered.
    let hooks: DataChangeHooks | undefined;
    if (services.has(CAPABILITIES.DATA_CHANGES)) {
      const source = services.get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES);
      if (source instanceof DataChangeHooks) hooks = source;
    }
    const databases = new TenantDatabases({
      databases: options.databases,
      maxOpen: options.maxOpen ?? DEFAULT_MAX_OPEN,
      acquireTimeoutMs: options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS,
      minOpenMs: options.minOpenMs ?? DEFAULT_MIN_OPEN_MS,
      runtime,
      logger: resolveLogger(services),
      hooks,
      onClose: options.onClose,
    });
    return new DatabaseTenantDataStore(service, undefined, databases);
  };
}
