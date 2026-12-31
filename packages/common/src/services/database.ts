/**
 * Database adapter contracts, implemented by database backends wherever they
 * live — the DatabasePlugin's own Prisma/Drizzle/Memory adapters, and
 * out-of-package backends such as `cloudflare-plugin`'s `D1Adapter`.
 *
 * The repository and unit-of-work interfaces stay owned by the database
 * plugin; `common` defines the adapter port and the query shape that port
 * speaks. Both are here because a backend in another package must be able to
 * implement the port without importing another plugin (AI_GUIDELINES §2.2).
 *
 * @module
 */

import type { WritePrecondition } from './write-precondition.ts';

/**
 * A database transaction handle.
 *
 * @since 0.1.0
 */
export interface ITransaction {
  /**
   * Commits the transaction.
   */
  commit(): Promise<void>;
  /**
   * Rolls the transaction back.
   */
  rollback(): Promise<void>;
}

/**
 * ORM adapter port — what the DatabasePlugin requires from any ORM
 * integration.
 *
 * This is the **lifecycle half** of the contract. A backend that also serves
 * data access implements {@linkcode IDatabaseAdapter}, which extends this.
 *
 * @since 0.1.0
 */
export interface IOrmAdapter {
  /**
   * Opens the underlying connection (pool).
   */
  connect(): Promise<void>;
  /**
   * Closes the underlying connection (pool).
   */
  disconnect(): Promise<void>;
  /**
   * Reports whether the adapter is connected and usable.
   *
   * @returns `true` when ready
   */
  isReady(): boolean;
  /**
   * Begins a transaction.
   *
   * @returns The transaction handle
   */
  beginTransaction(): Promise<ITransaction>;
}

/**
 * Sort direction for a single field.
 *
 * @since 0.2.0
 */
export type OrderDirection = 'asc' | 'desc';

/**
 * Operators supported by a portable repository filter comparison.
 *
 * @since 0.2.0
 */
export type FilterOperator = 'eq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'in';

/**
 * A comparison of one entity field against a scalar value or value list.
 *
 * @since 0.2.0
 */
export type FilterComparison =
  | {
      readonly type: 'comparison';
      readonly field: string | readonly string[];
      readonly operator: 'eq';
      readonly value: unknown;
    }
  | {
      readonly type: 'comparison';
      readonly field: string | readonly string[];
      readonly operator: 'contains';
      readonly value: string;
    }
  | {
      readonly type: 'comparison';
      readonly field: string | readonly string[];
      readonly operator: 'gt' | 'gte' | 'lt' | 'lte';
      readonly value: string | number | Date;
    }
  | {
      readonly type: 'comparison';
      readonly field: string | readonly string[];
      readonly operator: 'in';
      readonly value: readonly unknown[];
    };

/**
 * A portable filter tree evaluated by every repository backend.
 *
 * @since 0.2.0
 */
export type FilterExpression =
  | FilterComparison
  | {
      readonly type: 'and' | 'or';
      readonly filters: readonly FilterExpression[];
    };

/**
 * A primary key value: a scalar `string`, a scalar `number`, or a composite
 * key expressed as a readonly record of named columns to values.
 *
 * A composite key is a **record**, never an array, because a composite key is
 * named columns and an array would force the caller to depend on a column
 * order the mapping owns. The scalar arms are retained so every existing call
 * site and every existing adapter keeps compiling.
 *
 * @since 0.2.0
 */
export type EntityKey = string | number | Readonly<Record<string, string | number>>;

/**
 * A single page of rows returned by {@linkcode IDataSource.findPage}, plus the
 * cursor that continues to the next page (or `null` when the page is the last).
 *
 * @since 0.2.0
 */
export interface PageResult {
  /** The rows in this page, already filtered, sorted, paginated and projected. */
  readonly rows: Record<string, unknown>[];
  /**
   * A cursor to fetch the next page, or `null` when the page is the last.
   *
   * The guarantee: `nextCursor` is non-`null` if and only if the page is
   * non-terminal — including a page that returned zero rows while further
   * matching rows remain. It is never derived from `rows.length`.
   *
   * A backend produces the cursor by one of two mechanisms. A row-based
   * backend fetches `limit + 1` rows and sets `nextCursor` to `null` precisely
   * when it fetched no more than `limit` — a cursor that returned an empty
   * page would otherwise be indistinguishable from a genuine last page. A
   * token-based backend carries the server's own continuation key inside the
   * opaque token and sets `nextCursor` to `null` precisely when the server
   * answered without one; on such a backend a filtered page can return fewer
   * rows than `limit` — or none — and still not be the last page.
   */
  readonly nextCursor: string | null;
}

/**
 * A repository query with every option resolved to a concrete value — the
 * shape a {@linkcode IDataSource} evaluates.
 *
 * Produced by the database plugin's `normalizeQuery()` from the caller's
 * `FindOptions`, so an adapter never has to reason about absent fields.
 *
 * @since 0.2.0
 */
export interface NormalizedQuery {
  /** Filter conditions, matched by equality. Empty means no filter. */
  readonly where: Record<string, unknown>;
  /** Optional portable expression conjoined with {@linkcode where}. */
  readonly filter?: FilterExpression;
  /** Field-to-direction sort specification. Empty means no ordering. */
  readonly orderBy: Record<string, OrderDirection>;
  /** Maximum results, or `-1` for unlimited. */
  readonly limit: number;
  /** Number of leading rows to skip. */
  readonly offset: number;
  /**
   * A keyset cursor position, or `undefined` when the query starts at the
   * first page. Carried alongside {@linkcode offset} rather than replacing it:
   * an offset says "skip this many from the start" and a cursor says "after
   * this row", and the two are contradictory — a query carrying both is
   * refused by name (§3.10).
   */
  readonly cursor?: string;
  /** Field projection. Empty means all fields. */
  readonly select: readonly string[];
}

/**
 * The data-access seam a backend provides per entity.
 *
 * One instance is bound to one entity (table/model/collection). The data
 * source owns query evaluation end to end: it applies `where`, `orderBy`,
 * `offset`/`limit` and `select` itself, and the repository above it must not
 * re-apply any of them.
 *
 * **Transaction-scoped instances may defer their writes.** A backend whose
 * store has no interactive transaction (Cloudflare D1, where a pre-declared
 * `batch()` is the only unit of atomicity) has to buffer writes and apply them
 * at commit. On such a backend the write methods below describe what WILL be
 * written rather than what already is, and reads observe committed state only.
 * A backend that defers must document it; `D1Adapter` is the worked example.
 *
 * @since 0.2.0
 */
export interface IDataSource {
  /**
   * Find every entity matching the normalized query.
   *
   * @param query - The fully-resolved query
   * @returns The matching rows, already filtered, sorted, paginated and projected
   */
  findAll(query: NormalizedQuery): Promise<Record<string, unknown>[]>;
  /**
   * Find a single entity by its primary key value.
   *
   * The key is an {@linkcode EntityKey}: a scalar `string`/`number` or a
   * composite record. A composite record is refused by the backend when it
   * maps to a single column (e.g. Prisma's `where: { id }`), so widening this
   * parameter is source-compatible for callers but breaking for an
   * out-of-repo implementor whose method still declares the scalar-only form.
   *
   * @param id - The primary key value (scalar or composite record)
   * @returns The row, or `null` when no row has that key
   */
  findById(id: EntityKey): Promise<Record<string, unknown> | null>;
  /**
   * Insert a new entity.
   *
   * @param data - The column values to insert
   * @returns The persisted row, including any generated columns. On a
   * deferred-write transaction the row is the one that will be written, and a
   * generated column is therefore not yet known.
   */
  create(data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>>;
  /**
   * Update an existing entity by primary key.
   *
   * @param id - The primary key value
   * @param data - The columns to merge into the row
   * @returns The updated row
   * @throws {Error} When no row has that key
   */
  update(id: EntityKey, data: Partial<Record<string, unknown>>): Promise<Record<string, unknown>>;
  /**
   * Delete an entity by primary key.
   *
   * @param id - The primary key value (scalar or composite record)
   * @returns `true` when a row was deleted, `false` when none matched. On a
   * deferred-write transaction this reports whether a committed row matched,
   * and the delete itself lands at commit.
   */
  delete(id: EntityKey): Promise<boolean>;

  /**
   * Update a row only while every precondition field equals its value.
   * Optional permanently: absence means this source cannot write conditionally.
   * A transaction source that defers its writes checks the condition at the
   * call and again at the commit, which throws `SerializationConflictError`
   * and saves nothing when a row no longer matches.
   *
   * @param id - Primary key, conjoined with the precondition
   * @param where - Non-empty string/number equality map on stored values
   * @param data - Non-empty update payload
   * @returns The updated row, or `null` for a missing key or failed predicate
   * @throws {Error} When validation or the backend refuses the write
   * @since 0.9.0
   */
  updateWhere?(
    id: EntityKey,
    where: WritePrecondition,
    data: Partial<Record<string, unknown>>,
  ): Promise<Record<string, unknown> | null>;
  /**
   * Delete a row only while every precondition field equals its value.
   * Optional permanently; checked again at the commit, as `updateWhere` is.
   *
   * @param id - Primary key, conjoined with the precondition
   * @param where - Non-empty string/number equality map on stored values
   * @returns `true` when deleted, `false` for a missing key or failed predicate
   * @throws {Error} When validation or the backend refuses the write
   * @since 0.9.0
   */
  deleteWhere?(id: EntityKey, where: WritePrecondition): Promise<boolean>;

  /**
   * Find a page of entities by cursor pagination.
   *
   * **Optional.** The member exists on every in-repo adapter but is declared
   * optional so an out-of-repo implementor that cannot page by cursor keeps
   * compiling. When it is absent, the repository above refuses cursor paging
   * by name (`UnsupportedQueryFeatureError`): absence means "cannot page by
   * cursor", never "there are no more rows" — the distinction an absent
   * member cannot otherwise preserve.
   *
   * @param query - The fully-resolved query, carrying an incoming `cursor`
   * @returns The matching rows plus a `nextCursor` that is `null` when no
   * further page exists
   */
  findPage?(query: NormalizedQuery): Promise<PageResult>;
  /**
   * Count entities matching a filter.
   *
   * @param where - Equality conditions; empty alone counts all rows
   * @param filter - Optional portable expression conjoined with `where`
   * @returns The matching row count
   */
  count(where: Record<string, unknown>, filter?: FilterExpression): Promise<number>;
}

/**
 * A transaction handle that can also open entity data sources bound to
 * itself.
 *
 * The scoped factory is what makes a Unit of Work atomic: every repository
 * opened from one handle targets the same underlying transaction, so a single
 * commit or rollback covers all of them.
 *
 * @since 0.2.0
 */
export interface IAdapterTransaction extends ITransaction {
  /**
   * Open a data source for `entity` bound to THIS transaction.
   *
   * @param entity - Entity name (for example `'User'`)
   * @returns A data source whose reads and writes participate in this transaction
   */
  createDataSource(entity: string): IDataSource;
}

/**
 * Portable transaction isolation levels.
 *
 * An adapter must honour a requested level or refuse it by name; it must never
 * silently use its default isolation instead. Individual adapter support is
 * documented by `@setu-ts/database-plugin`.
 *
 * @since 0.5.0
 */
export type TransactionIsolationLevel =
  'read-uncommitted' | 'read-committed' | 'repeatable-read' | 'serializable';

/**
 * Optional controls for opening a transaction.
 *
 * @since 0.5.0
 */
export interface TransactionOptions {
  /** Requested isolation level; omitted preserves the adapter default. */
  readonly isolation?: TransactionIsolationLevel;
}

/**
 * An adapter's explicit declaration of portable transaction isolation support.
 *
 * This keeps existing adapters source-compatible while allowing the database
 * plugin to refuse an isolation request from an external adapter that has not
 * opted in, rather than silently falling back to a backend default.
 *
 * @since 0.5.0
 */
export interface ITransactionIsolationSupport {
  /** The portable isolation levels this adapter honours. */
  readonly transactionIsolationLevels: readonly TransactionIsolationLevel[];
}

/**
 * The full database backend port: lifecycle plus data access.
 *
 * This is the seam an application implements to plug a database the framework
 * does not ship an adapter for, and hand it to
 * `DatabasePlugin({ type: 'custom', adapter })`. It lives in `common` rather
 * than inside the database plugin precisely so a backend can be written in
 * another package — `cloudflare-plugin`'s `D1Adapter` is the first.
 *
 * `migrate()` is deliberately absent: programmatic migration is not honestly
 * implementable across the supported backends, and every one of them owns
 * migrations through its own CLI.
 *
 * @example
 * ```typescript
 * class MyAdapter implements IDatabaseAdapter {
 *   connect(): Promise<void> { return Promise.resolve(); }
 *   disconnect(): Promise<void> { return Promise.resolve(); }
 *   isReady(): boolean { return true; }
 *   createDataSource(entity: string): IDataSource { return makeSource(entity); }
 *   transactionIsolationLevels = ['serializable'] as const;
 *   beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
 *     return openTx(options);
 *   }
 *   rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]> { return run(sql, params); }
 * }
 * ```
 * @since 0.2.0
 */
export interface IDatabaseAdapter extends IOrmAdapter, Partial<ITransactionIsolationSupport> {
  /**
   * Reports whether the backend answers right now (optional, M95b).
   *
   * `isReady()` — the lifecycle member this interface inherits — reports
   * that `connect()` once succeeded; it says nothing about the backend now,
   * and a probe built on it reports `up` for a database that has been dead
   * for minutes (X51-1). This member is the liveness read the lifecycle
   * read was mistaken for. `true` — the backend answered; `false` — it was
   * contacted and refused or failed; a rejection reports as "could not
   * determine". An adapter that cannot probe honestly OMITS the member: a
   * probe that was never written is evidence of nothing, and the
   * `DatabaseService` reports its absence rather than inventing an answer.
   * Optional on the `fs?`/`workers?`/`dns?` precedent, so an out-of-repo
   * adapter without it is unaffected.
   *
   * An implementation SHOULD answer `false` once it has been disconnected,
   * rather than reporting on a connection it no longer holds. The health
   * indicator gates this probe behind the lifecycle read as well, so a
   * probe that forgets to is not a readiness defect — but this member is
   * also read directly through `DatabaseService.reachability()`, where
   * nothing else is watching.
   *
   * @returns `true` when the backend answered, `false` when it did not
   */
  isHealthy?(): Promise<boolean>;

  /**
   * The key of the physical table (collection, container) `entity` reaches (optional).
   * Two entity names that reach the same table MUST return equal keys; names that reach
   * different tables MUST return different keys. Pure and synchronous: it must work before
   * `connect()` and after `disconnect()`, and must not throw for an entity the adapter
   * would refuse in `createDataSource`.
   * Per-entity features (field encryption, data-change hooks, write stamps) compare entity names
   * through this key; an adapter that omits it is matched by exact name. The key reflects
   * what the adapter can see: Drizzle keys a table object by its declared schema and name,
   * so two objects for one case-insensitive table that differ only in case get two keys.
   * @since 0.14.0
   */
  entityKey?(entity: string): string;

  /**
   * Whether the application defined this entity (optional). An adapter whose
   * database creates tables or collections on use omits it.
   *
   * @param entity - The name as passed to `getRepository()`
   * @returns `true` when `createDataSource` accepts the name
   * @since 0.15.0
   */
  hasEntity?(entity: string): boolean;

  /**
   * The key of the column a field name reaches (optional). Two names that reach
   * the same column MUST return equal keys. Pure and synchronous, like
   * {@linkcode IDatabaseAdapter.entityKey}. An adapter that sends field names as
   * column names to a database that ignores their case implements it; one that omits
   * it is matched by exact name.
   *
   * Tenant stores and write stamps refuse a name whose key is that of one of their
   * columns, but which is spelled another way, in the data of a write. Field
   * encryption refuses it in the data, a query, a condition and a record key.
   *
   * @param field - The field name of a write or a query
   * @returns The key of the column that name reaches
   * @since 0.15.0
   */
  fieldKey?(field: string): string;

  /**
   * Open a non-transactional data source for the named entity.
   *
   * @param entity - Entity name (for example `'User'`)
   * @returns A data source bound to that entity
   */
  createDataSource(entity: string): IDataSource;

  /**
   * Begin a transaction, returning a handle that can open transaction-scoped
   * data sources as well as commit and roll back.
   *
   * @param options - Optional transaction settings; omitted preserves the backend default
   * @returns The transaction handle
   */
  beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction>;

  /**
   * Execute a raw query in the backend's own dialect.
   *
   * @typeParam T - Expected row shape
   * @param sql - The query text
   * @param params - Positional parameters
   * @returns The result rows
   */
  rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]>;
}
