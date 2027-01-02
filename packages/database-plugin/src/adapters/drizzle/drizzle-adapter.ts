/**
 * Drizzle ORM adapter — accepts an injected database instance and lazily
 * loads the matching Drizzle query operators.
 *
 * Transaction bridging uses the same two-deferred pattern as Prisma so that
 * `commit()` / `rollback()` properly await the outer transaction promise.
 *
 * @module
 */

import { checkedSource, checkValueCount } from '../../query/query-input.ts';
import { declareExactText, unwrapExactText } from '../../tenancy/exact-text.ts';
import { KEY_COLUMNS } from '../../encryption/key-columns.ts';
import {
  assertPrimaryKeyUnchanged,
  InvalidCursorError,
  InvalidFieldValueError,
  EntityNotFoundError,
  optionChecks,
} from '@setu-ts/common';
import type { SQL } from 'drizzle-orm';

import type { DatabaseAdapterOptions, DrizzleAdapterOptions } from '../../interfaces/index.ts';
import type { FilterComparison, TransactionOptions } from '@setu-ts/common';
import { escapeLikePattern } from '../../query/like-escape.ts';
import {
  dialectFromDrizzleClassName,
  jsonPathString,
  postgresPathArray,
  type SqlJsonDialect,
} from '../../query/json-path.ts';
import { mysqlOperators } from './mysql-values.ts';
import {
  CALL_CONTEXT,
  type CallContextConsumer,
  transactionOutcome,
} from '../../query/transaction-outcome.ts';
import { bindRawStatement, type RawStatementTag } from '../../query/raw-statement.ts';
import type {
  CursorPayload,
  KeysetClause,
  FilterExpression,
  IAdapterTransaction,
  IDatabaseAdapter,
  NormalizedQuery,
  PageResult,
  TransactionIsolationLevel,
} from '@setu-ts/common';
import {
  checkWritePrecondition,
  decodeCursor,
  assertCursorKinds,
  keysetAfter,
  mintNextCursor,
  resolveKeysetSort,
  sortFingerprint,
} from '@setu-ts/common';
import {
  DATABASE_POOL_CAPACITY,
  DATABASE_PROBE_ACQUIRE_TIMEOUT,
  DATABASE_PROBE_ERROR,
  DATABASE_QUERY_PROGRESS,
  DATABASE_UNCOUNTED_QUERIES,
  isSaturated,
  PoolSaturatedProbeSkipped,
  readPoolCapacity,
} from '../../health/database-capacity.ts';
import {
  isPoolAcquireTimeout,
  isStatementRefusal,
  isUnansweredConnect,
  isValueTypeRefusal,
  endsMysqlTransaction,
} from '../../errors/classify.ts';
import { scrubDriverError } from '../../errors/scrub.ts';
import { renderDiagnosticName } from '../../errors/diagnostic-name.ts';
import type { IDataSource } from '@setu-ts/common';
import { keyValues, resolveKeyColumns } from '../../query/key-target.ts';

/**
 * The symbols drizzle-orm registers every table's SQL schema and name under
 * (`Symbol.for`, so they are readable without importing drizzle-orm, which
 * is an optional peer). `entityKey` builds its table key from them.
 */
const DRIZZLE_SCHEMA_SYMBOL: symbol = Symbol.for('drizzle:Schema');
const DRIZZLE_NAME_SYMBOL: symbol = Symbol.for('drizzle:Name');

/** Reads the Drizzle adapter's options. */
const drizzleAdapterChecks: ReturnType<typeof optionChecks> = optionChecks('DrizzleAdapter');

import {
  UnknownPayloadFieldError,
  MissingKeyColumnError,
  UnsupportedIsolationLevelError,
  UnsupportedQueryFeatureError,
  UnsupportedSqlModeError,
} from '../../errors.ts';
import {
  guardMysql2Pool,
  hasNoBackslashEscapes,
  mysql2Targets,
  type Mysql2Target,
  READ_SESSION_MODE,
  READ_SESSION_MODE_TIMEOUT_MS,
  readSessionModeWithin,
} from './mysql2-escape-guard.ts';
import {
  normalizePageQuery,
  PageNormalizationError,
  projectFields,
} from '../../query/query-builder.ts';
import {
  DRIZZLE_QUERY_HANDLE,
  type DrizzleQueryHandleProvider,
  type NativeDrizzleQueryHandle,
} from '../../query/drizzle-query.ts';
import {
  TRANSACTION_STATEMENT,
  type TransactionStatementProvider,
} from '../../query/transaction-statement.ts';
import { FIELD_FOR_COLUMN, fieldForColumn, type FieldForColumn } from './field-for-column.ts';
import { readDrizzleDatabase } from '../../query/drizzle-database.ts';
import type { DrizzleDatabaseIdentity } from '../../query/drizzle-database.ts';

// ---------------------------------------------------------------------------
// Drizzle database type — lazily resolved at connect() time.
// ---------------------------------------------------------------------------

/**
 * Structural shape of the Drizzle instance used by this adapter.
 *
 * The instance is injected via `options.drizzleInstance`.
 */
export type DrizzleInstance = {
  select(fields?: Record<string, unknown>): DrizzleSelect;
  insert(table: DrizzleTable): DrizzleInsert;
  update(table: DrizzleTable): DrizzleUpdate;
  delete(table: DrizzleTable): DrizzleDelete;
  execute?(values: unknown): Promise<unknown>;
  query?: Record<string, unknown>;
  transaction<T>(cb: (tx: DrizzleInstance) => Promise<T>): Promise<T>;
};

/** A pg pool exposes these public counters; other clients have no inferred capacity. */
function defaultPoolStats(
  database: DrizzleInstance,
): NonNullable<DrizzleAdapterOptions['poolStats']> | undefined {
  try {
    const client = (database as DrizzleInstance & { $client?: unknown }).$client;
    if (typeof client !== 'object' || client === null) return undefined;
    const counters = client as Record<string, unknown>;
    if (
      typeof counters.totalCount !== 'number' ||
      typeof counters.idleCount !== 'number' ||
      typeof counters.waitingCount !== 'number'
    )
      return undefined;
    return () => ({
      total: counters.totalCount as number,
      idle: counters.idleCount as number,
      waiting: counters.waitingCount as number,
    });
  } catch {
    return undefined;
  }
}

/**
 * The client of a D1 binding behind a Drizzle instance, or `undefined`.
 *
 * Drizzle stores the driver client it was built over under `$client`. D1 is
 * the only supported driver whose client exposes **both** `prepare()` and
 * `batch()`: the PostgreSQL client exposes neither, mysql2 prepares but has
 * no batch, and the SQLite and libsql clients expose one of the two at most.
 * The shape, not a class name, is what identifies the binding.
 *
 * @param database - The configured Drizzle instance
 * @returns The D1-shaped client, or `undefined` for any other driver
 */
function d1ClientOf(database: DrizzleInstance | null): unknown {
  if (database === null) return undefined;
  const client = (database as DrizzleInstance & { $client?: unknown }).$client;
  if (typeof client !== 'object' || client === null) return undefined;
  const shape = client as Record<string, unknown>;
  return typeof shape.prepare === 'function' && typeof shape.batch === 'function'
    ? client
    : undefined;
}

/**
 * Why a Drizzle transaction cannot open on a D1 binding: the driver sends
 * `BEGIN`, which the platform refuses, because D1's only unit of atomicity is
 * a pre-declared `batch()`.
 */
const D1_TRANSACTION_REFUSAL =
  'D1 has no interactive transactions: the driver fails every BEGIN it sends. ' +
  'Open transactions with the D1Adapter from @setu-ts/cloudflare-plugin, whose transactions ' +
  "are sent as one batch, or send one atomic group of statements with Drizzle's own batch().";

type DrizzleSelect = {
  from(table: DrizzleTable): DrizzleSelectQuery;
};

type DrizzleSelectQuery = PromiseLike<Record<string, unknown>[]> & {
  where(expr: unknown): DrizzleSelectQuery;
  orderBy(...expressions: unknown[]): DrizzleSelectQuery;
  limit(value: number | SQL): DrizzleSelectQuery;
  offset(value: number): DrizzleSelectQuery;
  /** MySQL and PostgreSQL row locking; absent on SQLite. */
  for?(strength: 'update'): DrizzleSelectQuery;
};

type DrizzleInsert = {
  values(data: Record<string, unknown> | Record<string, unknown>[]): DrizzleWriteQuery;
};

type DrizzleWriteQuery = {
  then?: PromiseLike<unknown>['then'];
  where?(expr: unknown): DrizzleWriteQuery;
  returning?(): PromiseLike<Record<string, unknown>[]>;
  $returningId?(): PromiseLike<Record<string, unknown>[]>;
};

type DrizzleUpdate = {
  set(data: Record<string, unknown>): DrizzleWriteQuery;
};

type DrizzleDelete = {
  where(expr: unknown): DrizzleWriteQuery;
};

type DrizzleTable = Record<string, unknown>;

/**
 * Deferred promise — resolves or rejects exactly once.
 *
 * @internal
 */
class Deferred<T> {
  readonly promise: Promise<T>;
  private _resolve: (value: T) => void = () => {};
  private _reject: (reason: unknown) => void = () => {};
  private settled = false;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
    });
  }

  resolve(value: T): void {
    if (!this.settled) {
      this.settled = true;
      this._resolve(value);
    }
  }

  reject(reason: unknown): void {
    if (!this.settled) {
      this.settled = true;
      this._reject(reason);
    }
  }
}

/** Drizzle operator functions loaded once at connect. */
export type DrizzleOperators = {
  /** Whether the database is Drizzle's transactionless MySQL proxy. */
  mysqlProxy?: boolean;
  eq: (col: unknown, val: unknown) => unknown;
  and: (...exprs: unknown[]) => unknown;
  or?: (...exprs: unknown[]) => unknown;
  gt?: (col: unknown, val: unknown) => unknown;
  gte?: (col: unknown, val: unknown) => unknown;
  lt?: (col: unknown, val: unknown) => unknown;
  lte?: (col: unknown, val: unknown) => unknown;
  inArray?: (col: unknown, values: readonly unknown[]) => unknown;
  isNull?: (col: unknown) => unknown;
  isNotNull?: (col: unknown) => unknown;
  /**
   * Drizzle's `sql` template tag. `contains` needs it because a bare
   * `like(col, pattern)` cannot carry an `ESCAPE` clause, without which the
   * `%` and `_` a caller searches for stay wildcards on SQLite (which has no
   * default escape character) — a literal search then matches nothing.
   */
  sql?: ((strings: TemplateStringsArray, ...values: unknown[]) => unknown) & RawStatementTag;
  /**
   * Drizzle's `SQL` constructor. `rawQuery` needs it because `execute()` takes
   * an `SQLWrapper` — an object carrying `getSQL()` — and a chunk list is the
   * only way to emit a caller's statement text while binding its parameters
   * rather than interpolating them.
   */
  sqlClass?: new (chunks: readonly unknown[]) => unknown;
  asc: (col: unknown) => unknown;
  desc: (col: unknown) => unknown;
  /**
   * Builds Drizzle's `count(*)` aggregate. Selecting it makes the database
   * return the tally as a single row instead of streaming every matching row
   * back for the adapter to measure.
   */
  count: () => unknown;
  /**
   * The SQL dialect, needed only to translate a nested JSON filter path — no
   * two dialects spell JSON extraction alike. Resolved from the explicit
   * `dialect` option, else from the Drizzle instance's own dialect object.
   * `undefined` means it could not be determined, and a nested path is then
   * refused BY NAME rather than emitted in a guessed syntax.
   */
  jsonDialect?: SqlJsonDialect;
};

// ---------------------------------------------------------------------------
// Drizzle adapter
// ---------------------------------------------------------------------------

/**
 * Drizzle adapter wrapping a Drizzle database instance.
 *
 * The application injects a configured Drizzle driver through
 * `options.drizzleInstance`; this adapter lazily loads only Drizzle's query
 * operators. `options.drizzleTables` supplies the real table and column
 * objects used for every operation.
 *
 * @since 0.1.0
 */
export class DrizzleAdapter implements IDatabaseAdapter {
  /**
   * The branded transaction bridge either accepts every portable level or no
   * isolation request at all; it is the application's explicit guarantee.
   */
  get transactionIsolationLevels(): readonly TransactionIsolationLevel[] {
    return this._supportsIsolation
      ? ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable']
      : [];
  }

  /**
   * The internal capacity-reader seams (M90b, M101a V8-3) are attached in the
   * constructor under their symbol keys — see the constructor for what is
   * attached when. They are NOT declared as class members: a computed-key
   * member cannot be emitted under `isolatedDeclarations` (TS9038) even with
   * an explicit type, so the keys are assigned through a symbol-keyed record
   * cast and read back the same way (`database-capacity.ts`), leaving the
   * runtime shape and the feature-detection contract unchanged.
   */

  /**
   * Queries this adapter has seen the database answer, by resolving or by
   * refusing the statement: `rawQuery` and every data-source call.
   */
  #completedQueries = 0;

  /**
   * Whether the typed query seam (`getDrizzleDatabase` /
   * `getDrizzleTransaction`) has handed out a native instance. Its queries
   * bypass {@link #completedQueries}, so from then on a count that does not move
   * proves nothing.
   */
  #nativeHandleIssued = false;
  /** Whether the last reachability probe timed out waiting for a pool client (M139f V8-3). */
  #probeAcquireTimedOut = false;
  /**
   * The latest probe's token. A probe whose pool wait outlasts the health
   * cache can settle after a newer probe began; only the latest may write
   * {@link #probeAcquireTimedOut}.
   */
  #probeGeneration: object | null = null;
  /**
   * Whether a mysql2 session reported `NO_BACKSLASH_ESCAPES` (see
   * `mysql2-escape-guard.ts`). Once set, every call refuses for the life of
   * this adapter: the pool connection that reported it was stripped of the
   * mode, but the deployment still sets it.
   */
  #sqlModeRefused = false;
  /** Removes each guarded pool's `'connection'` listener (primary and replicas). */
  readonly #unguardPools: (() => void)[] = [];
  /** The validated callback to run once after disconnect. */
  #onClose: (() => void | Promise<void>) | undefined;
  /** Shared in-flight or completed callback promise, so disconnect() runs it once. */
  #closePromise: Promise<void> | undefined;

  private _db: DrizzleInstance | null = null;
  private _configuredDatabase: DrizzleDatabaseIdentity | null = null;
  private _transactionBridge:
    | ((
        work: (transaction: unknown) => Promise<void>,
        options?: TransactionOptions,
      ) => Promise<void>)
    | null = null;
  private _supportsIsolation = false;
  private _connected = false;
  private readonly _options: DatabaseAdapterOptions | undefined;
  private _operators: DrizzleOperators | null = null;
  /**
   * The reachability probe (M95b §3.5), assigned at `connect()` ONLY when
   * the configured instance can execute raw SQL. A SQLite-Proxy/libsql
   * instance — which the adapter already refuses `rawQuery` for — leaves
   * the member absent, and the service reports `hasReachabilityProbe:
   * false` instead of shipping a probe that can only fail.
   */
  isHealthy?: () => Promise<boolean>;

  private readonly _warn: ((message: string) => void) | undefined;
  private _proxyWarned = false;
  /** The error the last liveness probe answered `false` for, kept for the plugin's log. */
  #lastProbeError: unknown = undefined;

  /** Creates the adapter; warn reports a transactionless MySQL proxy read-back once. */
  constructor(
    options?: DatabaseAdapterOptions | DrizzleAdapterOptions,
    warn?: (message: string) => void,
  ) {
    if (options != null && 'transactionTimeout' in Object(options)) {
      throw new TypeError(
        "DrizzleAdapter: 'transactionTimeout' was renamed to 'transactionTimeoutMs'.",
      );
    }
    const drizzleOptions = options as DrizzleAdapterOptions | undefined;
    this.#onClose = drizzleAdapterChecks.func('onClose', drizzleOptions?.onClose);
    this._warn = warn;
    this._options = options ?? undefined;
    // An explicit application callback wins over inferred pg counters.
    const poolStats = (this._options as DrizzleAdapterOptions | undefined)?.poolStats;
    if (poolStats !== undefined) {
      this.attachPoolStats(poolStats);
    }
    const seams = this as unknown as Record<symbol, unknown>;
    seams[DATABASE_QUERY_PROGRESS] = () => this.#completedQueries;
    seams[DATABASE_UNCOUNTED_QUERIES] = () => this.#nativeHandleIssued;
    seams[DATABASE_PROBE_ACQUIRE_TIMEOUT] = () => this.#probeAcquireTimedOut;
    seams[DATABASE_PROBE_ERROR] = () => this.#lastProbeError;
    // The typed-query seam (M70j) is attached here rather than declared as a
    // computed-key method for the same TS9038 reason recorded on the capacity
    // seams above; `readDrizzleQueryHandle` reads it structurally.
    (this as unknown as DrizzleQueryHandleProvider)[DRIZZLE_QUERY_HANDLE] = () => {
      if (!this._db || !this._configuredDatabase) {
        throw new Error('DrizzleAdapter is not connected — call connect() first');
      }
      this.#assertSqlModeAccepted();
      this.#nativeHandleIssued = true;
      return { database: this._configuredDatabase, query: this._db, scope: 'outer' };
    };
  }

  /** Binds the capacity reader, from the option or from pg-pool's counters. */
  private attachPoolStats(poolStats: NonNullable<DrizzleAdapterOptions['poolStats']>): void {
    (this as unknown as Record<symbol, unknown>)[DATABASE_POOL_CAPACITY] = poolStats;
  }

  /** @inheritdoc */
  async connect(): Promise<void> {
    const configured = this.resolveDb();
    this._db = configured.database;
    this._configuredDatabase = configured.configured;
    this._transactionBridge = configured.transaction;
    this._supportsIsolation = configured.supportsIsolation;
    if ((this._options as DrizzleAdapterOptions | undefined)?.poolStats === undefined) {
      const inferred = defaultPoolStats(this._db);
      if (inferred !== undefined) this.attachPoolStats(inferred);
    }
    let entityKind: unknown;

    try {
      const orm = await import('drizzle-orm');
      const { MySqlRemoteDatabase } = await import('drizzle-orm/mysql-proxy');
      const ns = orm as Record<string, unknown>;
      // The explicit option wins; otherwise the instance's own dialect object
      // names it. Drizzle publishes no dialect discriminant, so the class name
      // is the only signal — which is why the option exists, and why an
      // unrecognised name refuses a nested path instead of guessing.
      const jsonDialect =
        (this._options as DrizzleAdapterOptions | undefined)?.dialect ??
        dialectFromDrizzleClassName(
          (this._db as { dialect?: { constructor?: { name?: string } } } | undefined)?.dialect
            ?.constructor?.name,
        );
      entityKind = ns.entityKind;
      const operators: DrizzleOperators = {
        mysqlProxy: orm.is(this._db, MySqlRemoteDatabase),
        eq: ns.eq as (col: unknown, val: unknown) => unknown,
        and: ns.and as (...exprs: unknown[]) => unknown,
        or: ns.or as (...exprs: unknown[]) => unknown,
        gt: ns.gt as (col: unknown, val: unknown) => unknown,
        gte: ns.gte as (col: unknown, val: unknown) => unknown,
        lt: ns.lt as (col: unknown, val: unknown) => unknown,
        lte: ns.lte as (col: unknown, val: unknown) => unknown,
        inArray: ns.inArray as (col: unknown, values: readonly unknown[]) => unknown,
        isNull: ns.isNull as (col: unknown) => unknown,
        isNotNull: ns.isNotNull as (col: unknown) => unknown,
        sql: ns.sql as NonNullable<DrizzleOperators['sql']>,
        sqlClass: ns.SQL as NonNullable<DrizzleOperators['sqlClass']>,
        asc: ns.asc as (col: unknown) => unknown,
        desc: ns.desc as (col: unknown) => unknown,
        count: ns.count as () => unknown,
        ...(jsonDialect === undefined ? {} : { jsonDialect }),
      };
      if (
        typeof operators.eq !== 'function' ||
        typeof operators.and !== 'function' ||
        typeof operators.or !== 'function' ||
        typeof operators.gt !== 'function' ||
        typeof operators.gte !== 'function' ||
        typeof operators.lt !== 'function' ||
        typeof operators.lte !== 'function' ||
        typeof operators.inArray !== 'function' ||
        typeof operators.isNull !== 'function' ||
        typeof operators.isNotNull !== 'function' ||
        typeof operators.sql !== 'function' ||
        typeof operators.sql.raw !== 'function' ||
        typeof operators.sql.param !== 'function' ||
        typeof operators.sqlClass !== 'function' ||
        typeof operators.asc !== 'function' ||
        typeof operators.desc !== 'function' ||
        typeof operators.count !== 'function'
      ) {
        throw new Error('drizzle-orm did not export the required query operators');
      }
      this._operators = operators;
      if (jsonDialect !== undefined) declareExactText(this, DrizzleAdapter.prototype);
      if (operators.mysqlProxy && !this._proxyWarned) {
        this._proxyWarned = true;
        this._warn?.(
          'Drizzle mysql-proxy writes read back committed data outside a transaction; a later writer may already have changed the row.',
        );
      }
    } catch (error) {
      throw new Error(
        `Failed to load Drizzle query operators: ${
          error instanceof Error ? error.message : String(error)
        }. ` + 'Install drizzle-orm alongside the injected drizzleInstance.',
        { cause: error },
      );
    }

    // A usable Drizzle adapter must know how entity names map to real tables.
    const tables = (
      this._options as DatabaseAdapterOptions & { drizzleTables?: Record<string, unknown> }
    ).drizzleTables;
    if (tables === undefined) {
      throw new Error(
        'DrizzleAdapter requires options.drizzleTables, a registry of real Drizzle table definitions.',
      );
    }
    // `IRepository.findById`/`update`/`delete` use the per-entity `primaryKey`
    // override (defaulting to `['id']`) when building predicates. A composite-
    // key table registered only so the typed query builder can reach it needs
    // no `id` column — `createDrizzleDataSourceInner` refuses by name at the
    // moment a repository is asked for, not at `connect()` time.
    const entities = (this._options as DrizzleAdapterOptions).entities;
    for (const [name, table] of Object.entries(tables)) {
      if (table == null || typeof table !== 'object') {
        throw new Error(
          `Drizzle table '${name}' must be a table definition; ` +
            'provide a proper Drizzle table definition in options.drizzleTables.',
        );
      }
    }

    for (const [entity, mapping] of Object.entries(entities ?? {})) {
      const table = tables[entity];
      if (mapping.primaryKey === undefined || table === undefined) continue;
      for (const column of resolveKeyColumns(mapping.primaryKey)) {
        if (!hasColumn(table, column)) throw new MissingKeyColumnError(entity, column);
      }
    }

    const mysql2 = mysql2Targets(this._db, entityKind);
    if (mysql2.length > 0) await this.#refuseNoBackslashEscapes(mysql2);

    // M95b §3.5: the probe exists only when the instance can execute raw
    // SQL. A SQLite-Proxy/libsql instance has no execute() and the adapter
    // already refuses `rawQuery` for that shape — the member is OMITTED
    // for it rather than shipping a probe that can only fail.
    if (typeof (this._db as { execute?: unknown } | null)?.execute === 'function') {
      this.isHealthy = () => this.#probeWithRawQuery();
    }

    this._connected = true;
  }

  /**
   * Refuses Drizzle over mysql2 while a session reports
   * `NO_BACKSLASH_ESCAPES`, and guards every connection a pool opens later.
   * A `withReplicas()` instance is read and guarded on its primary and on
   * every replica. Each read is bounded at the readiness probe's 2000 ms.
   * The guard is attached first, so a connection this read opens is guarded
   * too. A Drizzle mysql-proxy instance is not checked: its callback owns how
   * a statement reaches the server, and the adapter holds no connection.
   *
   * @throws {UnsupportedSqlModeError} When the session reports the mode
   */
  async #refuseNoBackslashEscapes(targets: readonly Mysql2Target[]): Promise<void> {
    this.#unguard();
    const onRefused = (): void => {
      if (this.#sqlModeRefused) return;
      this.#sqlModeRefused = true;
      this._warn?.(
        'A new mysql2 pool connection reported sql_mode NO_BACKSLASH_ESCAPES; the Drizzle adapter now refuses every call with UnsupportedSqlModeError.',
      );
    };
    for (const client of new Set(targets.map((target) => target.$client))) {
      const unguard = guardMysql2Pool(client, onRefused);
      if (unguard !== undefined) this.#unguardPools.push(unguard);
    }
    try {
      // `connect()` refuses an operator set without `sql.raw`.
      const statement = this._operators!.sql!.raw(READ_SESSION_MODE);
      for (const target of targets) {
        const mode = await readSessionModeWithin(target, statement, READ_SESSION_MODE_TIMEOUT_MS);
        if (hasNoBackslashEscapes(mode)) this.#sqlModeRefused = true;
      }
      this.#assertSqlModeAccepted();
    } catch (error) {
      this.#unguard();
      throw error;
    }
  }

  /** Removes every pool guard this adapter attached. */
  #unguard(): void {
    for (const unguard of this.#unguardPools.splice(0)) unguard();
  }

  /** @throws {UnsupportedSqlModeError} Once a mysql2 session reported `NO_BACKSLASH_ESCAPES` */
  #assertSqlModeAccepted(): void {
    if (this.#sqlModeRefused) throw new UnsupportedSqlModeError();
  }

  /** @inheritdoc */
  disconnect(): Promise<void> {
    this.#unguard();
    this._connected = false;
    this._db = null;
    this._configuredDatabase = null;
    this._transactionBridge = null;
    this.#closePromise ??= this.#runOnClose();
    return this.#closePromise;
  }

  /** Calls `onClose` once with the options object the application gave as `this`. */
  async #runOnClose(): Promise<void> {
    const onClose = this.#onClose;
    if (onClose === undefined) return;
    await onClose.call(this._options);
  }

  /** @inheritdoc */
  isReady(): boolean {
    return this._connected && this._db !== null;
  }

  /**
   * Liveness probe (M95b §3.5): one `SELECT 1` through the adapter's own
   * `rawQuery`, so the probe cannot diverge from the query path. `false`
   * for an adapter that lost its connection or was refused, so an outage
   * reads as a fact.
   *
   * Pool saturation is NOT an outage (M101a V8-3), and the probe REJECTS for
   * it rather than answering `false`, so the service reports `undefined`:
   *
   * - When the capacity snapshot (`poolStats`, or pg-pool's counters) reports every connection busy with callers waiting
   *   (`idle === 0 && waiting > 0`), no `SELECT 1` is queued at all — a
   *   queued probe is one more waiter on the pool it is measuring.
   * - A pool-wait, new-connection or query-read timeout, or a mysql2 pool
   *   refusal (`POOL_ENQUEUELIMIT`, `POOL_CONNLIMIT`), is rethrown, since the
   *   database never answered either way.
   *
   * The `database` indicator then reads the capacity snapshot or, when there is
   * no capacity source, the refusal itself or a caller that had to queue in a
   * mysql2 pool, to tell a saturated pool (`up`,
   * `reachable: 'unknown'`) from an unanswered probe.
   */
  async #probeWithRawQuery(): Promise<boolean> {
    const generation = {};
    this.#probeGeneration = generation;
    this.#probeAcquireTimedOut = false;
    const capacity = readPoolCapacity(this);
    if (capacity !== undefined && isSaturated(capacity)) {
      throw new PoolSaturatedProbeSkipped();
    }
    try {
      await this.rawQuery('SELECT 1');
      this.#lastProbeError = undefined;
      return true;
    } catch (error) {
      if (isUnansweredConnect(error)) {
        if (this.#probeGeneration === generation) {
          this.#probeAcquireTimedOut = isPoolAcquireTimeout(error);
        }
        throw error;
      }
      this.#lastProbeError = error;
      return false;
    }
  }

  /**
   * @inheritdoc
   *
   * Uses the same two-deferred bridge pattern as Prisma.
   *
   * A database over a D1 binding has no interactive transaction to open —
   * the driver's own `transaction()` would fail on the `BEGIN` it sends — so
   * the transaction is refused here, before any statement, and everything
   * else on such a database keeps working.
   *
   * @throws {UnsupportedQueryFeatureError} When the configured database is
   *   over a D1 binding, which has no interactive transactions
   */
  async beginTransaction(options?: TransactionOptions): Promise<IAdapterTransaction> {
    if (!this.isReady()) {
      throw new Error('DrizzleAdapter is not connected — call connect() first');
    }
    this.#assertSqlModeAccepted();
    if (d1ClientOf(this._db) !== undefined) {
      throw new UnsupportedQueryFeatureError('transaction', 'drizzle', D1_TRANSACTION_REFUSAL);
    }
    const configuredDatabase = this._configuredDatabase!;
    const transactionBridge = this._transactionBridge!;
    if (options?.isolation !== undefined && !this._supportsIsolation) {
      throw new UnsupportedIsolationLevelError('drizzle', options.isolation);
    }

    const txReady = new Deferred<DrizzleInstance>();
    const hold = new Deferred<void>();
    const tables = this.resolveTables();
    const operators = this._operators!;
    const entities = (this._options as DrizzleAdapterOptions | undefined)?.entities;

    const outer = transactionBridge(async (tx) => {
      txReady.resolve(this.validateInstance(tx));
      await hold.promise;
    }, options);
    // If the transaction rejects before handing back `tx` (e.g. the driver
    // fails to open it), unblock the waiter so beginTransaction rejects
    // instead of hanging on a promise that never settles.
    outer.catch((err: unknown) => txReady.reject(err));

    let tx: DrizzleInstance;
    try {
      tx = await txReady.promise;
    } catch (error) {
      await outer.catch(() => {});
      throw error;
    }

    const rollbackSentinel = { code: 'ROLLBACK_SENTINEL' };
    // Every Drizzle PostgreSQL transaction has `execute`; SQLite's has none.
    const statement =
      typeof tx.execute !== 'function'
        ? undefined
        : async (text: string): Promise<void> => {
            const { sql: tag, sqlClass } = operators as Required<
              Pick<DrizzleOperators, 'sql' | 'sqlClass'>
            >;
            await tx.execute!(new sqlClass(bindRawStatement(text, [], tag)));
          };
    const outcome = transactionOutcome(
      statement === undefined ||
        operators.jsonDialect === 'mysql' ||
        operators.jsonDialect === 'sqlite'
        ? undefined
        : () => statement('select 1'),
      async () => {
        hold.resolve();
        await outer;
      },
      async () => {
        hold.reject(rollbackSentinel);
        try {
          await outer;
        } catch (err) {
          if (err !== rollbackSentinel) throw err;
        }
      },
      operators.jsonDialect === undefined || operators.jsonDialect === 'mysql'
        ? endsMysqlTransaction
        : undefined,
      statement === undefined
        ? undefined
        : async () => {
            // Without it a transaction the server still holds would be committed.
            await statement('rollback');
            await statement('start transaction');
          },
    );

    const handle: IAdapterTransaction & DrizzleQueryHandleProvider & CallContextConsumer = {
      [DRIZZLE_QUERY_HANDLE]: (): NativeDrizzleQueryHandle => {
        this.#assertSqlModeAccepted();
        this.#nativeHandleIssued = true;
        outcome.mark();
        return { database: configuredDatabase, query: tx, scope: 'transaction' };
      },

      createDataSource: (entity: string): IDataSource =>
        outcome.observe(
          this.#countingCompletions(
            createDrizzleDataSourceInner(tx, entity, tables, operators, entities, 'transaction'),
          ),
        ),

      commit: outcome.commit,
      rollback: outcome.rollback,
      [CALL_CONTEXT]: outcome[CALL_CONTEXT],
    };

    // Tenant schema isolation runs `SET LOCAL search_path` through this member.
    // Other dialects get none, so that isolation refuses there by name.
    if (operators.jsonDialect === 'postgresql' && statement !== undefined) {
      (handle as unknown as TransactionStatementProvider)[TRANSACTION_STATEMENT] = async (sql) => {
        try {
          await statement(sql);
        } catch (error) {
          outcome.mark();
          throw error;
        }
      };
    }
    return handle;
  }

  /** @inheritdoc */
  async rawQuery<T>(sql: string, params?: unknown[]): Promise<T[]> {
    if (!this.isReady()) {
      throw new Error('DrizzleAdapter is not connected — call connect() first');
    }
    this.#assertSqlModeAccepted();
    const execute = this._db!.execute;
    if (typeof execute !== 'function') {
      // SQLite Proxy and libsql-shaped instances expose `all()` instead, but
      // its raw-statement rows come back POSITIONAL (`[['a', 1]]`) because the
      // proxy protocol returns array rows and Drizzle has no field map for a
      // statement it did not build. `query<T>()` promises row objects, which
      // Prisma and D1 both return, so routing through `all()` would trade a
      // loud refusal for a silent shape divergence.
      throw new Error(
        "Configured Drizzle instance does not support raw execute(); use Drizzle's typed query builder for this driver.",
      );
    }
    // Both are non-null because `isReady()` above implies `connect()` ran, and
    // `connect()` refuses a namespace missing either — so a guard here would be
    // a branch no input can reach.
    const { sql: tag, sqlClass } = this._operators as Required<
      Pick<DrizzleOperators, 'sql' | 'sqlClass'>
    >;
    // `execute()` takes an SQLWrapper. Passing `{ sql, params }` — which this
    // adapter used to do — fails inside Drizzle with `query.getSQL is not a
    // function`, so `query()` could never work on any driver.
    const statement = new sqlClass(bindRawStatement(sql, params ?? [], tag));
    const result = await this.#countingAnswer(() => execute.call(this._db, statement));
    return (result as { rows?: T[] }).rows ?? (result as T[]);
  }

  /**
   * @inheritdoc
   *
   * Builds a non-transactional data source over the main instance.
   */
  createDataSource(entity: string): IDataSource {
    if (!this._db) {
      throw new Error('DrizzleAdapter is not connected — call connect() first');
    }
    this.#assertSqlModeAccepted();
    const entities = (this._options as DrizzleAdapterOptions | undefined)?.entities;
    return this.#countingCompletions(
      createDrizzleDataSourceInner(
        this._db,
        entity,
        this.resolveTables(),
        this._operators!,
        entities,
      ),
    );
  }

  /**
   * Runs one call and counts it when the database answered: it resolved, or the
   * server refused the statement itself (a duplicate, a refused value, a
   * constraint). No other rejection is progress: a hung database rejects at the
   * pool's connection timeout, if at all.
   *
   * @param call - The call to run
   * @returns The call's result
   */
  async #countingAnswer<T>(call: () => Promise<T>): Promise<T> {
    try {
      const result = await call();
      this.#completedQueries++;
      return result;
    } catch (error) {
      if (isStatementRefusal(error)) this.#completedQueries++;
      throw error;
    }
  }

  /**
   * Wraps every method of a data source in {@link #countingAnswer}. Each call
   * first refuses once a mysql2 session reported `NO_BACKSLASH_ESCAPES`, so a
   * repository obtained before the report refuses too.
   *
   * @param source - The data source to wrap
   * @returns A data source with the same methods and behavior
   */
  #countingCompletions(source: IDataSource): IDataSource {
    const wrapped: Record<string, unknown> = { ...source };
    for (const [name, method] of Object.entries(source)) {
      wrapped[name] = async (...args: unknown[]): Promise<unknown> => {
        this.#assertSqlModeAccepted();
        return await this.#countingAnswer(() =>
          (method as (...a: unknown[]) => Promise<unknown>)(...args),
        );
      };
    }
    return wrapped as unknown as IDataSource;
  }

  /** Resolve the validated drizzleTables option. */
  private resolveTables(): Record<string, unknown> {
    const opts = this._options as
      (DatabaseAdapterOptions & { drizzleTables?: Record<string, unknown> }) | undefined;
    return opts?.drizzleTables ?? {};
  }

  /**
   * The key of the table `entity` reaches: for an entity registered in
   * `options.drizzleTables`, the table's SQL name — the schema the table
   * object carries under drizzle-orm's own symbol (`'public'` when it
   * declares none) and the table name under the name symbol, serialized as
   * a JSON pair so a `.` in either cannot read as a separator. Those are
   * the two parts drizzle-orm's `getTableUniqueName` keys a table by, read
   * through `Symbol.for` so drizzle-orm — an optional peer — is never
   * imported statically. Two `drizzleTables` keys naming one table object
   * therefore share a key, and two tables never do.
   *
   * An entity whose key cannot be resolved keys to ITSELF, never to a
   * shared placeholder two entries could collide on: an entity outside the
   * registry; one whose registry entry is null or not an object — which
   * `connect()` refuses, as it refuses an absent `drizzleTables`; and one
   * whose entry is an object that does not carry a string table name under
   * drizzle-orm's name symbol, which nothing refuses.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @returns The key of the table that entity resolves to
   * @since 0.14.0
   */
  entityKey(entity: string): string {
    const table = this.resolveTables()[entity];
    if (table === null || typeof table !== 'object') return entity;
    const cells = table as Record<symbol, unknown>;
    const name = cells[DRIZZLE_NAME_SYMBOL];
    if (typeof name !== 'string') return entity;
    const schema = cells[DRIZZLE_SCHEMA_SYMBOL];
    return JSON.stringify([typeof schema === 'string' ? schema : 'public', name]);
  }

  /**
   * Whether `drizzleTables` has this entity.
   *
   * @param entity - The entity name passed to `getRepository()`
   * @returns `true` for a listed table
   * @since 0.15.0
   */
  hasEntity(entity: string): boolean {
    return Object.hasOwn(this.resolveTables(), entity);
  }

  /**
   * Resolve the application-configured Drizzle database instance.
   *
   * @returns Drizzle database instance
   * @throws {Error} If no configured Drizzle instance was injected
   */
  private resolveDb(): {
    readonly database: DrizzleInstance;
    readonly configured: DrizzleDatabaseIdentity;
    readonly transaction: (
      work: (transaction: unknown) => Promise<void>,
      options?: TransactionOptions,
    ) => Promise<void>;
    readonly supportsIsolation: boolean;
  } {
    // Prefer injected instance.
    if (this._options?.drizzleInstance) {
      const witness = this.validateWitness(this._options.drizzleInstance);
      const configured = readDrizzleDatabase(witness);
      return {
        database: this.validateInstance(configured.database),
        configured: witness,
        transaction: configured.transaction,
        supportsIsolation: configured.supportsIsolation,
      };
    }

    throw new Error(
      'DrizzleAdapter requires options.drizzleInstance: wrap a configured Promise-aware Drizzle ' +
        'driver with createDrizzleDatabase(), then inject that configuration into DatabasePlugin.',
    );
  }

  /** Require the source-owned wrapper so sync callback drivers cannot be selected accidentally. */
  private validateWitness(instance: unknown): DrizzleDatabaseIdentity {
    readDrizzleDatabase(instance);
    return instance as DrizzleDatabaseIdentity;
  }

  /** Structural validation for builders and transaction access. Raw execute is guarded at use. */
  private validateInstance(instance: unknown): DrizzleInstance {
    const ns = instance as Record<string, unknown>;
    if (
      typeof ns.select !== 'function' ||
      typeof ns.transaction !== 'function' ||
      typeof ns.insert !== 'function' ||
      typeof ns.update !== 'function' ||
      typeof ns.delete !== 'function'
    ) {
      throw new Error(
        'Injected drizzleInstance does not look like a Drizzle instance ' +
          '(missing select / insert / update / delete / transaction).',
      );
    }
    return instance as DrizzleInstance;
  }
}

// ---------------------------------------------------------------------------
// Drizzle data-source factory
// ---------------------------------------------------------------------------

/**
 * Creates a {@linkcode IDataSource} backed by a Drizzle instance for the given
 * entity name.
 *
 * The entity must exist in the `drizzleTables` registry; otherwise this throws
 * naming the entity and the option.
 *
 * @param instance - The Drizzle instance (or transaction instance)
 * @param entity - Entity / table name
 * @param tables - Table registry from adapter options
 * @param operators - Drizzle operators loaded at connect
 * @returns A data source bound to the Drizzle table
 * @since 0.1.0
 */
export function createDrizzleDataSource(
  instance: DrizzleInstance,
  entity: string,
  tables: Record<string, unknown>,
  operators: DrizzleOperators,
): IDataSource {
  return createDrizzleDataSourceInner(instance, entity, tables, operators);
}

function createDrizzleDataSourceInner(
  instance: DrizzleInstance,
  entity: string,
  tables: Record<string, unknown>,
  operators: DrizzleOperators,
  entities?: Readonly<Record<string, { primaryKey?: string | readonly string[] }>>,
  scope: 'root' | 'transaction' = 'root',
): IDataSource & { [FIELD_FOR_COLUMN]: FieldForColumn } {
  const table = tables[entity];
  if (table == null || typeof table !== 'object') {
    throw new Error(
      `Unknown entity '${entity}' for Drizzle adapter — register it in options.drizzleTables.`,
    );
  }
  const drizzleTable = table as DrizzleTable;
  // Column comparisons below go through these, keys and cursors included;
  // `contains` and JSON paths do not.
  operators = mysqlOperators(operators, entity);
  const primaryKeyOverride = entities?.[entity]?.primaryKey;
  const keyColumns = resolveKeyColumns(primaryKeyOverride ?? 'id');
  for (const column of keyColumns) {
    if (!hasColumn(drizzleTable, column)) throw new MissingKeyColumnError(entity, column);
  }
  const assertPayloadColumns = (data: Readonly<Record<string, unknown>>): void => {
    for (const field of Object.keys(data)) {
      if (data[field] !== undefined && !hasColumn(drizzleTable, field)) {
        throw new UnknownPayloadFieldError(entity, field);
      }
    }
  };

  const pair = async <T>(run: (db: DrizzleInstance) => Promise<T>): Promise<T> =>
    scope === 'transaction' || operators.mysqlProxy === true
      ? await run(instance)
      : await instance.transaction(run);
  /** Reads rows; `latest` takes the lock that shows a transaction the newest stored row. */
  const selectRows = async (
    db: DrizzleInstance,
    condition: unknown,
    latest: boolean,
  ): Promise<Record<string, unknown>[]> => {
    const query = db.select().from(drizzleTable).where(condition);
    // MySQL's snapshot still shows the old row after a write that changed no
    // value or after another transaction's commit. A locking read returns the
    // latest one. The proxy has no transaction for a lock to live in.
    return await (latest && operators.mysqlProxy !== true && query.for !== undefined
      ? query.for('update')
      : query);
  };
  const readBack = async (
    db: DrizzleInstance,
    id: import('@setu-ts/common').EntityKey,
    latest = false,
  ): Promise<Record<string, unknown> | null> => {
    const values = keyValues(id, keyColumns, `read-back on '${entity}'`);
    const predicates = keyColumns.map((column, index) =>
      operators.eq(columnFor(drizzleTable, entity, column), values[index]),
    );
    const rows = await selectRows(db, operators.and(...predicates), latest);
    return rows[0] ?? null;
  };
  const write = async (
    operation: 'create' | 'update' | 'delete',
    make: (db: DrizzleInstance) => DrizzleWriteQuery,
    id: import('@setu-ts/common').EntityKey,
    conditional = false,
  ): Promise<Record<string, unknown>[]> => {
    const query = make(instance);
    if (typeof query.returning === 'function') return refusedJsonDepth(entity, query.returning());
    const run = async (db: DrizzleInstance): Promise<Record<string, unknown>[]> => {
      const count = affectedRowsOf(await (make(db) as unknown), entity, operation);
      if (operation === 'delete') return count > 0 ? [{}] : [];
      if (conditional && count === 0) return [];
      const row = await readBack(db, id, true);
      return row === null ? [] : [row];
    };
    return operation === 'delete'
      ? await refusedJsonDepth(entity, run(instance))
      : await refusedJsonDepth(entity, pair(run));
  };

  return checkedSource({
    [KEY_COLUMNS]: keyColumns,
    [FIELD_FOR_COLUMN]: ((name, lookup) =>
      fieldForColumn(drizzleTable, name, lookup)) satisfies FieldForColumn,
    async findById(id) {
      const values = keyValues(id, keyColumns, `findById on '${entity}'`);
      const predicates = keyColumns.map((col, i) =>
        operators.eq(columnFor(drizzleTable, entity, col), values[i]),
      );
      const predicate = predicates.length === 1 ? predicates[0] : operators.and(...predicates);
      const rows = await instance.select().from(drizzleTable).where(predicate);
      return rows[0] ?? null;
    },

    async findAll(query) {
      assertReadColumns(drizzleTable, entity, query);
      const fields = selectedColumns(drizzleTable, entity, query.select);
      let builder = instance.select(fields).from(drizzleTable);
      const predicate = predicateFor(drizzleTable, entity, query.where, operators, query.filter);
      if (predicate !== undefined) {
        builder = builder.where(predicate);
      }
      const order = orderFor(drizzleTable, entity, query.orderBy, operators);
      if (order.length > 0) {
        builder = builder.orderBy(...order);
      }
      if (query.limit > 0) {
        builder = builder.limit(query.limit);
      } else if (query.offset > 0 && operators.jsonDialect === 'mysql') {
        builder = builder.limit(operators.sql!.raw('18446744073709551615') as SQL);
      }
      if (query.offset > 0) {
        builder = builder.offset(query.offset);
      }
      return await builder;
    },

    findPage: (query) =>
      findDrizzlePage(instance, drizzleTable, entity, query, operators, keyColumns),

    async create(data) {
      // One own-property snapshot, checked and written: a getter on the
      // caller's object cannot show the check one value and the write another.
      data = { ...data };
      assertPayloadColumns(data);
      const query = instance.insert(drizzleTable).values(data);
      if (typeof query.returning === 'function')
        return oneReturnedRow(entity, 'create', await refusedJsonDepth(entity, query.returning()));
      const missing = keyColumns.filter((column) => data[column] === undefined);
      const generated =
        missing.length === 1
          ? (drizzleTable[missing[0]!] as {
              primary?: boolean;
              autoIncrement?: boolean;
              defaultFn?: unknown;
            })
          : undefined;
      if (
        missing.length > 0 &&
        !(
          generated?.primary === true &&
          (generated.autoIncrement === true || typeof generated.defaultFn === 'function') &&
          typeof query.$returningId === 'function' &&
          operators.mysqlProxy !== true
        )
      ) {
        throw new UnsupportedQueryFeatureError(
          'create',
          'drizzle',
          `Drizzle create on ${entity} cannot learn the new key: the key is filled by a database default and the driver has no RETURNING`,
        );
      }
      const rows = await pair(async (db) => {
        const insert = db.insert(drizzleTable).values(data);
        let key = { ...data };
        if (missing.length > 0) {
          const ids = await refusedJsonDepth(entity, insert.$returningId!());
          if (ids[0] === undefined)
            throw new Error(`Drizzle create on '${entity}' returned no generated key`);
          key = { ...key, ...ids[0] };
        } else {
          affectedRowsOf(
            await refusedJsonDepth(entity, insert as unknown as Promise<unknown>),
            entity,
            'create',
          );
        }
        const row = await readBack(
          db,
          Object.fromEntries(
            keyColumns.map((column) => [column, key[column]]),
          ) as import('@setu-ts/common').EntityKey,
        );
        return row === null ? [] : [row];
      });
      return oneReturnedRow(entity, 'create', rows);
    },

    async update(id, data) {
      data = { ...data };
      assertPrimaryKeyUnchanged(entity, keyColumns, id, data);
      assertPayloadColumns(data);
      const values = keyValues(id, keyColumns, `update on '${entity}'`);
      const predicates = keyColumns.map((col, i) =>
        operators.eq(columnFor(drizzleTable, entity, col), values[i]),
      );
      const predicate = predicates.length === 1 ? predicates[0] : operators.and(...predicates);
      // Drizzle refuses `.set({})`. Nothing to set changes nothing, so the row is read, without a
      // transaction of its own: some drivers, such as neon-http, have none.
      const settable = Object.values(data).some((value) => value !== undefined);
      const rows = settable
        ? await write('update', (db) => db.update(drizzleTable).set(data).where!(predicate), id)
        : await readBack(instance, id, scope === 'transaction').then((row) =>
            row === null ? [] : [row],
          );
      return oneReturnedRow(entity, 'update', rows);
    },

    async delete(id) {
      const values = keyValues(id, keyColumns, `delete on '${entity}'`);
      const predicates = keyColumns.map((col, i) =>
        operators.eq(columnFor(drizzleTable, entity, col), values[i]),
      );
      const predicate = predicates.length === 1 ? predicates[0] : operators.and(...predicates);
      const rows = await write('delete', (db) => db.delete(drizzleTable).where(predicate), id);
      return rows.length > 0;
    },

    async updateWhere(id, where, data) {
      const plain = unwrapExactText(where);
      const checked = checkWritePrecondition(plain.where, data);
      if (!checked.ok) {
        throw new UnsupportedQueryFeatureError('write-precondition', 'drizzle', checked.problem);
      }
      where = checked.where;
      // The private copy checkWritePrecondition returns is the one checked and
      // the one written, so the caller's object is read exactly once.
      data = checked.data;
      assertPayloadColumns(data);
      assertPrimaryKeyUnchanged(entity, keyColumns, id, data);
      assertPreconditionColumns(drizzleTable, where);
      const values = keyValues(id, keyColumns, `updateWhere on '${entity}'`);
      const keyPredicates = keyColumns.map((col, index) =>
        operators.eq(columnFor(drizzleTable, entity, col), values[index]),
      );
      const predicate = operators.and(
        ...keyPredicates,
        predicateFor(drizzleTable, entity, where, operators),
        ...exactTextPredicates(drizzleTable, entity, where, plain.exact, operators),
      );
      // Nothing to set: the row is read under the condition of the write.
      const settable = Object.values(data).some((value) => value !== undefined);
      const rows = settable
        ? await write(
            'update',
            (db) => db.update(drizzleTable).set(data).where!(predicate),
            id,
            true,
          )
        : await selectRows(instance, predicate, scope === 'transaction');
      return rows[0] ?? null;
    },
    async deleteWhere(id, where) {
      const plain = unwrapExactText(where);
      const checked = checkWritePrecondition(plain.where);
      if (!checked.ok) {
        throw new UnsupportedQueryFeatureError('write-precondition', 'drizzle', checked.problem);
      }
      where = checked.where;
      assertPreconditionColumns(drizzleTable, where);
      const values = keyValues(id, keyColumns, `deleteWhere on '${entity}'`);
      const keyPredicates = keyColumns.map((col, index) =>
        operators.eq(columnFor(drizzleTable, entity, col), values[index]),
      );
      const predicate = operators.and(
        ...keyPredicates,
        predicateFor(drizzleTable, entity, where, operators),
        ...exactTextPredicates(drizzleTable, entity, where, plain.exact, operators),
      );
      const rows = await write(
        'delete',
        (db) => db.delete(drizzleTable).where(predicate),
        id,
        true,
      );
      return rows.length > 0;
    },
    async count(where, filter) {
      assertConditionColumns(drizzleTable, entity, where, filter);
      // `count(*)` is selected so the database returns one aggregate row. A
      // bare `select()` would stream every matching row back just to measure
      // its length, which is the in-memory evaluation this adapter avoids.
      let builder = instance.select({ [COUNT_ALIAS]: operators.count() }).from(drizzleTable);
      const predicate = predicateFor(drizzleTable, entity, where, operators, filter);
      if (predicate !== undefined) {
        builder = builder.where(predicate);
      }
      const rows = await builder;
      return Number(rows[0]?.[COUNT_ALIAS] ?? 0);
    },
  });
}

type DrizzleCursorTime = 'timestamptz' | 'timestamp' | 'date' | 'mysql-date' | 'datetime' | 'epoch';

function cursorColumn(column: unknown): {
  columnType?: string;
  dataType?: string;
  notNull?: boolean;
  withTimezone?: boolean;
} {
  return typeof column === 'object' && column !== null ? column : {};
}

function drizzleCursorTime(column: ReturnType<typeof cursorColumn>): DrizzleCursorTime | undefined {
  if (column.dataType !== 'date') return undefined;
  switch (column.columnType) {
    case 'PgTimestamp':
      return column.withTimezone ? 'timestamptz' : 'timestamp';
    case 'PgDate':
      return 'date';
    case 'MySqlDate':
      return 'mysql-date';
    case 'MySqlDateTime':
      return 'datetime';
    case 'MySqlTimestamp':
      return 'epoch';
    default:
      return undefined;
  }
}

// Widen the indexed local-time range to cover a daylight-saving fold.
const MYSQL_TIMESTAMP_RANGE_PADDING_SECONDS = 10_800;
const MYSQL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MYSQL_DATETIME = /^(\d{4})-(\d{2})-(\d{2}) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/;
const PG_DATE = /^\d{4,7}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?: BC)?$/;
const PG_TIMESTAMP =
  /^\d{4,6}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?: BC)?$/;
const PG_TIMESTAMP_TZ =
  /^\d{4,6}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?[+-](?:0\d|1[0-5])(?::[0-5]\d(?::[0-5]\d)?)?(?: BC)?$/;

function isDrizzleCursorTime(kind: DrizzleCursorTime, text: string): boolean {
  if (text.trim() !== text) return false;
  switch (kind) {
    case 'date':
      return text === 'infinity' || text === '-infinity' || PG_DATE.test(text);
    case 'timestamp':
      return text === 'infinity' || text === '-infinity' || PG_TIMESTAMP.test(text);
    case 'timestamptz':
      return text === 'infinity' || text === '-infinity' || PG_TIMESTAMP_TZ.test(text);
    case 'epoch':
      // MySQL's TIMESTAMP starts one second after the epoch; 0 is its zero date.
      return /^\d{1,10}(?:\.\d{1,6})?$/.test(text) && Number(text) >= 1;
    default: {
      const parts = (kind === 'mysql-date' ? MYSQL_DATE : MYSQL_DATETIME).exec(text);
      if (parts === null) return false;
      const [, year, month, day] = parts.map(Number);
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return month >= 1 && month <= 12 && day >= 1 && day <= lastDay;
    }
  }
}

function drizzleKeyset(
  legs: readonly (readonly KeysetClause[])[],
  table: DrizzleTable,
  entity: string,
  operators: DrizzleOperators,
  times: ReadonlyMap<string, DrizzleCursorTime>,
): unknown {
  const { eq, and, or, gt, lt, isNull, isNotNull, sql } = operators;
  const readsNotNull = legs.some((leg) => leg.some((clause) => clause.op === 'not-null'));
  if (!or || !gt || !lt || !isNull || (readsNotNull && !isNotNull)) {
    throw new Error('Drizzle filter operators are unavailable');
  }
  const wrap = (terms: unknown[], connect: (...items: unknown[]) => unknown): unknown =>
    terms.length === 1 ? terms[0] : connect(...terms);
  return wrap(
    legs.map((leg) =>
      wrap(
        leg.map((clause) => {
          const column = columnFor(table, entity, clause.field);
          if (clause.op === 'is-null') return isNull(column);
          if (clause.op === 'not-null') return isNotNull!(column);
          if (!('value' in clause)) throw new InvalidCursorError('SQL columns cannot be missing.');
          const compare = clause.op === 'eq' ? eq : clause.op === 'gt' ? gt : lt;
          const value = clause.value;
          if (typeof value !== 'object' || value instanceof Date) return compare(column, value);
          const time = times.get(clause.field);
          if (time === 'epoch') {
            const epoch = Number(value.v);
            const exact = compare(
              sql!`UNIX_TIMESTAMP(${column})`,
              sql!`CAST(${value.v} AS DECIMAL(16,6))`,
            );
            const lower = Math.max(0, epoch - MYSQL_TIMESTAMP_RANGE_PADDING_SECONDS);
            const upper = epoch + MYSQL_TIMESTAMP_RANGE_PADDING_SECONDS;
            const from = sql!`${column} >= FROM_UNIXTIME(${lower})`;
            const to = sql!`${column} <= FROM_UNIXTIME(${upper})`;
            if (clause.op === 'gt') return and(from, exact);
            if (clause.op === 'lt') return and(to, exact);
            return and(from, to, exact);
          }
          if (time === 'datetime' || time === 'mysql-date') {
            return compare(column, sql!`CAST(${value.v} AS DATETIME(6))`);
          }
          return compare(column, sql!`CAST(${value.v} AS ${sql!.raw(time!)})`);
        }),
        and,
      ),
    ),
    or,
  );
}

/**
 * Walk the resolved sort using a one-row probe and the database's null order.
 * Read exact time values alongside the requested fields so cursor comparisons
 * preserve fractional seconds through both the ordinary and transaction paths.
 */
async function findDrizzlePage(
  instance: DrizzleInstance,
  table: DrizzleTable,
  entity: string,
  query: NormalizedQuery,
  operators: DrizzleOperators,
  keyColumns: readonly string[],
): Promise<PageResult> {
  const normalized = normalizePageQuery(query);
  if (normalized instanceof PageNormalizationError) {
    return Promise.reject(normalized);
  }

  let decoded: CursorPayload | null = null;
  if (normalized.cursor !== undefined) {
    decoded = decodeCursor(normalized.cursor);
    if (decoded === null) {
      return Promise.reject(new InvalidCursorError(`Entity '${entity}': malformed cursor token.`));
    }
  }

  const fingerprint = sortFingerprint(normalized.orderBy, { entity, keyColumns });
  if (decoded !== null && decoded.sortFingerprint !== fingerprint) {
    return Promise.reject(
      new InvalidCursorError(`Entity '${entity}': cursor fingerprint mismatch.`),
    );
  }
  if (
    decoded !== null &&
    (decoded.keyValues.length !== keyColumns.length ||
      decoded.orderedValues.length !== Object.keys(normalized.orderBy).length)
  ) {
    return Promise.reject(new InvalidCursorError(`Entity '${entity}': cursor key shape mismatch.`));
  }

  assertReadColumns(table, entity, normalized);
  const keysetSort = resolveKeysetSort(normalized.orderBy, keyColumns);
  const columns = Object.keys(keysetSort).map(
    (field) => [field, cursorColumn(columnFor(table, entity, field))] as const,
  );
  const dialect =
    operators.jsonDialect ??
    columns
      .map(([, column]) => column.columnType)
      .find(
        (type) => type?.startsWith('Pg') || type?.startsWith('MySql') || type?.startsWith('SQLite'),
      );
  const nulls = dialect === 'postgresql' || dialect?.startsWith('Pg') ? 'highest' : 'lowest';
  const nullable = (field: string): boolean =>
    dialect !== undefined && cursorColumn(table[field]).notNull === false;
  const times = new Map(
    columns.flatMap(([field, column]) => {
      const kind = drizzleCursorTime(column);
      return kind === undefined ? [] : [[field, kind] as const];
    }),
  );
  const writesNulls = (field: string): boolean => nulls === 'highest' && nullable(field);
  if (!operators.sql && (times.size > 0 || Object.keys(keysetSort).some(writesNulls))) {
    throw new Error('Drizzle filter operators are unavailable');
  }
  const probeLimit = normalized.limit > 0 ? normalized.limit + 1 : normalized.limit;
  const internalSelect =
    normalized.select.length > 0
      ? [...new Set([...normalized.select, ...Object.keys(keysetSort)])]
      : [];
  let where = predicateFor(table, entity, normalized.where, operators, normalized.filter);
  if (decoded !== null) {
    assertCursorKinds(decoded, normalized.orderBy, keyColumns, {
      nullable,
      exactTime: (field, value) => {
        const kind = times.get(field);
        return kind !== undefined && isDrizzleCursorTime(kind, value);
      },
      scalar: (field, value) => {
        if (dialect === undefined) return true;
        const type = cursorColumn(table[field]).dataType;
        if (type === 'boolean') return typeof value === 'boolean';
        if (typeof value === 'boolean') return false;
        if (type === 'date') return value instanceof Date;
        if (type === 'string') return typeof value === 'string';
        if (type === 'number') return typeof value === 'number';
        if (type === 'bigint' || type === 'array') return false;
        return true;
      },
    });
    const legs = keysetAfter(decoded, normalized.orderBy, keyColumns, { nulls, nullable });
    let continuation: unknown;
    try {
      continuation = drizzleKeyset(legs, table, entity, operators, times);
    } catch (error) {
      if (!(error instanceof InvalidFieldValueError)) throw error;
      throw new InvalidCursorError(`Entity '${entity}': cursor value of the wrong type.`, {
        cause: error,
      });
    }
    where = where === undefined ? continuation : operators.and(where, continuation);
  }

  const { sql } = operators;
  const tableColumns = (table as Record<symbol, Record<string, unknown>>)[
    Symbol.for('drizzle:Columns')
  ];
  let selection = selectedColumns(table, entity, internalSelect);
  const aliases = new Map<string, string>();
  if (times.size > 0) {
    selection = { ...(selection ?? tableColumns) };
    for (const [field, kind] of times) {
      let alias = `__setu_cursor_${aliases.size}`;
      while (Object.hasOwn(tableColumns, alias) || Object.hasOwn(selection, alias)) alias += '_';
      const column = table[field];
      const text =
        kind === 'epoch'
          ? sql!`CAST(UNIX_TIMESTAMP(${column}) AS CHAR)`
          : kind === 'datetime' || kind === 'mysql-date'
            ? sql!`CAST(${column} AS CHAR)`
            : sql!`${column}::text`;
      selection[alias] = (text as SQL).as(alias);
      aliases.set(field, alias);
    }
  }

  let builder = instance.select(selection).from(table);
  if (where !== undefined) {
    builder = builder.where(where);
  }
  // Written out so that a database speaking this dialect with another default
  // null order, such as CockroachDB, sorts the way the cursor compares.
  const order = Object.entries(keysetSort).flatMap(([field, direction]) => {
    const sorted = orderFor(table, entity, { [field]: direction }, operators);
    if (!writesNulls(field)) return sorted;
    return sorted.map((term) =>
      direction === 'asc' ? sql!`${term} nulls last` : sql!`${term} nulls first`,
    );
  });
  if (order.length > 0) {
    builder = builder.orderBy(...order);
  }
  if (probeLimit > 0) {
    builder = builder.limit(probeLimit);
  }
  let found: Record<string, unknown>[];
  try {
    found = await builder;
  } catch (error) {
    // PostgreSQL can reject a bound time whose calendar value is invalid.
    // drops-cause: the driver error can quote the cursor's values, so its scrubbed copy is kept.
    if (decoded !== null && isValueTypeRefusal(error)) {
      throw new InvalidCursorError(`Entity '${entity}': cursor value rejected by the database.`, {
        cause: scrubDriverError(error),
      });
    }
    throw error;
  }

  const hasMore = normalized.limit > 0 && found.length > normalized.limit;
  const pageRows = hasMore ? found.slice(0, normalized.limit) : found;
  const nextCursor = mintNextCursor(
    pageRows,
    normalized.orderBy,
    keyColumns,
    fingerprint,
    hasMore,
    (row, field) => {
      const alias = aliases.get(field);
      if (alias === undefined) {
        const value = row[field];
        if (value === null && !nullable(field)) {
          throw new Error(
            `cursor-pagination: cannot mint a cursor from field '${field}', which holds null. ` +
              'Order and key columns must be non-null string, finite number or valid Date values.',
          );
        }
        if (
          typeof value === 'boolean' &&
          dialect !== undefined &&
          cursorColumn(table[field]).dataType !== 'boolean'
        ) {
          throw new Error(
            `cursor-pagination: cannot mint a cursor from field '${field}', which holds a boolean but is not a boolean column.`,
          );
        }
        return value;
      }
      const text = row[alias];
      if (typeof text !== 'string') return text;
      if (!isDrizzleCursorTime(times.get(field)!, text)) {
        throw new Error(
          `cursor-pagination: cannot mint a cursor from field '${field}', whose stored time is not ` +
            'a valid ISO date or time. A MySQL zero date and a PostgreSQL DateStyle other than ' +
            'ISO cannot be paged by.',
        );
      }
      return { t: 'X', v: text };
    },
  );

  const rows = pageRows.map((row) => {
    if (internalSelect.length > 0)
      return projectFields(row, normalized.select) as Record<string, unknown>;
    if (aliases.size === 0) return row;
    const result = { ...row };
    for (const alias of aliases.values()) delete result[alias];
    return result;
  });
  return { rows, nextCursor };
}

/** Result alias the `count(*)` aggregate is read back under. */
const COUNT_ALIAS = 'value';

function hasColumn(value: unknown, field: string): boolean {
  if (value === null || typeof value !== 'object') return false;
  const columns = (value as Record<symbol, unknown>)[Symbol.for('drizzle:Columns')];
  if (columns !== null && typeof columns === 'object' && !Array.isArray(columns)) {
    return Object.prototype.hasOwnProperty.call(columns, field);
  }
  return (
    Object.prototype.hasOwnProperty.call(value, field) &&
    (value as Record<string, unknown>)[field] !== undefined
  );
}

/** Refuses the first field of a read, by clause, that is no column of the table. */
function assertReadColumns(
  table: DrizzleTable,
  entity: string,
  query: Pick<NormalizedQuery, 'select' | 'orderBy' | 'where' | 'filter'>,
): void {
  for (const field of [...query.select, ...Object.keys(query.orderBy)]) {
    if (!hasColumn(table, field)) throw new UnknownPayloadFieldError(entity, field);
  }
  assertConditionColumns(table, entity, query.where, query.filter);
}

/** Refuses a condition of a read on no column of the table. A path starts with its column. */
function assertConditionColumns(
  table: DrizzleTable,
  entity: string,
  where: Record<string, unknown>,
  filter: FilterExpression | undefined,
): void {
  for (const field of Object.keys(where)) {
    if (!hasColumn(table, field)) throw new UnknownPayloadFieldError(entity, field);
  }
  if (filter === undefined) return;
  const open: FilterExpression[] = [filter];
  while (open.length > 0) {
    const node = open.pop()!;
    if (node.type !== 'comparison') {
      for (const child of node.filters) open.push(child);
      continue;
    }
    const field = Array.isArray(node.field) ? node.field[0] : node.field;
    if (field !== undefined && !hasColumn(table, field)) {
      throw new UnknownPayloadFieldError(entity, field);
    }
  }
}

/**
 * Refuses a write precondition naming a column the table lacks, before any
 * statement is built. The refusal names neither the field nor its value, which
 * {@linkcode columnFor}'s message would.
 */
function assertPreconditionColumns(table: DrizzleTable, where: Record<string, unknown>): void {
  for (const field of Object.keys(where)) {
    if (!hasColumn(table, field)) {
      throw new UnsupportedQueryFeatureError(
        'write-precondition',
        'drizzle',
        'The write precondition names a column the table does not have.',
      );
    }
  }
}

function columnFor(table: DrizzleTable, entity: string, field: string): unknown {
  if (!hasColumn(table, field)) {
    throw new Error(
      `Drizzle table '${entity}' has no ${renderDiagnosticName(field)} column required by the database repository.`,
    );
  }
  return table[field];
}

/** MySQL types that already compare by their bytes, and that `CONVERT` would turn into `NULL`. */
const MYSQL_BYTE_TYPE = /^\s*(?:(?:var)?binary|(?:tiny|medium|long)?blob)\b/i;

/**
 * Builds the comparisons an `ExactText` needs beside the plain equality, which
 * the column's collation decides and which keeps the index in use.
 *
 * The value goes through the column's own encoder. A number or bytes compare
 * exactly already. Text does not, whatever the column's type, so both sides are
 * compared as text under a collation that ignores nothing.
 *
 * @throws {UnsupportedQueryFeatureError} When the dialect is unknown, or the
 *   encoder returns something no comparison is known for
 */
function exactTextPredicates(
  table: DrizzleTable,
  entity: string,
  where: Readonly<Record<string, unknown>>,
  exact: readonly string[],
  operators: DrizzleOperators,
): unknown[] {
  const refuse = (detail: string): never => {
    throw new UnsupportedQueryFeatureError('write-precondition', 'drizzle', detail);
  };
  return exact.flatMap((field) => {
    const { sql, sqlClass, jsonDialect: dialect } = operators;
    if (sql === undefined || dialect === undefined) {
      return refuse('An exact text comparison needs the SQL dialect; set the `dialect` option.');
    }
    const column = columnFor(table, entity, field) as {
      mapToDriverValue?: (value: unknown) => unknown;
      getSQLType?: () => string;
    };
    const value = where[field];
    const encoded =
      typeof column.mapToDriverValue === 'function' ? column.mapToDriverValue(value) : value;
    if (
      typeof encoded === 'number' ||
      typeof encoded === 'bigint' ||
      ArrayBuffer.isView(encoded) ||
      encoded instanceof ArrayBuffer
    ) {
      return [];
    }
    if (typeof encoded !== 'string' && !(sqlClass !== undefined && encoded instanceof sqlClass)) {
      return refuse('The column stores the value in a form that has no exact text comparison.');
    }
    const bound = sql.param(value, column);
    switch (dialect) {
      case 'postgresql':
        return [sql`${column}::text COLLATE "C" = (${bound})::text`];
      case 'mysql':
        return MYSQL_BYTE_TYPE.test(column.getSQLType?.() ?? '')
          ? []
          : [
              sql`CAST(CONVERT(${column} USING utf8mb4) AS BINARY) = CAST(CONVERT(${bound} USING utf8mb4) AS BINARY)`,
            ];
      case 'sqlite':
        return [sql`${column} COLLATE BINARY = ${bound}`];
    }
  });
}

function predicateFor(
  table: DrizzleTable,
  entity: string,
  where: Record<string, unknown>,
  operators: DrizzleOperators,
  filter?: FilterExpression,
): unknown | undefined {
  if (operators.jsonDialect === 'postgresql' || operators.jsonDialect === 'mysql') {
    checkValueCount(where, filter);
  }
  const predicates = Object.entries(where).map(([field, value]) => {
    const column = columnFor(table, entity, field);
    if (value !== null) return operators.eq(column, value);
    if (operators.isNull === undefined) {
      throw new UnsupportedQueryFeatureError(
        'where',
        'drizzle',
        'The Drizzle IS NULL operator is unavailable.',
      );
    }
    return operators.isNull(column);
  });
  if (filter !== undefined) {
    const filterPredicate = filterPredicateFor(table, entity, filter, operators);
    if (filterPredicate !== undefined) {
      predicates.push(filterPredicate);
    }
  }
  if (predicates.length === 0) return undefined;
  if (predicates.length === 1) return predicates[0];
  return operators.and(...predicates);
}

/** Translate the portable expression to Drizzle's native operator tree. */
function filterPredicateFor(
  table: DrizzleTable,
  entity: string,
  filter: FilterExpression,
  operators: DrizzleOperators,
): unknown | undefined {
  const filterOperators = requireFilterOperators(operators);
  if (isTautology(filter)) return undefined;
  if (isContradiction(filter)) {
    return filterOperators.inArray(columnFor(table, entity, 'id'), []);
  }
  if (filter.type !== 'comparison') {
    const predicates = filter.filters
      .map((item) => filterPredicateFor(table, entity, item, operators))
      .filter((item): item is unknown => item !== undefined);
    if (predicates.length === 0) {
      return filterOperators.inArray(columnFor(table, entity, 'id'), []);
    }
    if (predicates.length === 1) return predicates[0];
    return filter.type === 'and' ? operators.and(...predicates) : filterOperators.or(...predicates);
  }

  // A scalar field addresses the column directly. A multi-segment path
  // addresses INSIDE a JSON document, which no two dialects spell alike, so it
  // is translated per dialect below. Reading only `field[0]` compared the ROOT
  // column and silently returned wrong rows.
  const segments = Array.isArray(filter.field) ? filter.field : [filter.field];
  if (segments.length === 0) {
    throw new UnsupportedQueryFeatureError(
      'nested-path',
      'drizzle',
      `Filter on entity '${entity}' carries an empty field path. ` + 'Name at least one column.',
    );
  }
  const baseColumn = columnFor(table, entity, segments[0]);
  if (segments.length > 1) {
    return jsonPathPredicate(entity, baseColumn, segments.slice(1), filter, operators);
  }

  switch (filter.operator) {
    case 'eq':
      // `eq(col, null)` renders `col = $1` bound to NULL, and `NULL = NULL` is
      // UNKNOWN in SQL, so the predicate matches nothing — a silent wrong
      // answer rather than an error. Every other adapter matches the NULL
      // rows: the memory adapter compares `=== null`, Prisma and Mongo hand
      // the null to a driver that translates it, and D1 emits `IS NULL`. The
      // `in` arm below already splits nulls out for exactly this reason, and
      // so does this function's own JSON-path branch; only the plain-column
      // `eq` was left comparing against NULL. (V5-4)
      return filter.value === null
        ? filterOperators.isNull(baseColumn)
        : operators.eq(baseColumn, filter.value);
    case 'contains':
      // `ESCAPE '\'` is standard SQL and is required, not decorative: SQLite
      // defines no default escape character, so without the clause the
      // backslashes below are matched literally and a search for a value
      // holding `%` or `_` returns nothing at all.
      return containsExpression(
        baseColumn,
        filter.value,
        filterOperators.sql,
        operators.jsonDialect,
      );
    case 'gt':
      return filterOperators.gt(baseColumn, filter.value);
    case 'gte':
      return filterOperators.gte(baseColumn, filter.value);
    case 'lt':
      return filterOperators.lt(baseColumn, filter.value);
    case 'lte':
      return filterOperators.lte(baseColumn, filter.value);
    case 'in': {
      const nonNullValues = filter.value.filter((value) => value !== null);
      if (!filter.value.includes(null)) {
        return filterOperators.inArray(baseColumn, nonNullValues);
      }
      const nullPredicate = filterOperators.isNull(baseColumn);
      if (nonNullValues.length === 0) return nullPredicate;
      return filterOperators.or(nullPredicate, filterOperators.inArray(baseColumn, nonNullValues));
    }
  }
}

/**
 * Build a predicate over a nested JSON path, in the active dialect's syntax.
 *
 * Extraction is normalised to TEXT on every dialect and cast back to a number
 * only for an ordered comparison against a number — see `json-path.ts` for why
 * the alternative (comparing SQLite's native JSON types against PostgreSQL's
 * text) makes one filter mean two different things.
 *
 * @param entity - Entity name, for diagnostics
 * @param column - The root column the path descends from
 * @param path - The path segments below the column, at least one
 * @param filter - The comparison to translate
 * @param operators - The Drizzle operator set
 * @returns The dialect-specific predicate
 * @throws {UnsupportedQueryFeatureError} When the dialect cannot be determined
 * or the operator has no JSON-path form
 */
function jsonPathPredicate(
  entity: string,
  column: unknown,
  path: readonly string[],
  filter: FilterComparison,
  operators: DrizzleOperators,
): unknown {
  const ops = requireFilterOperators(operators);
  const dialect = operators.jsonDialect;
  if (dialect === undefined) {
    throw new UnsupportedQueryFeatureError(
      'nested-path',
      'drizzle',
      `Nested filter path on entity '${entity}' needs the SQL dialect, which ` +
        'could not be determined from the Drizzle instance. Pass ' +
        "`dialect: 'postgresql' | 'mysql' | 'sqlite'` in DrizzleAdapterOptions.",
    );
  }

  // A `Date` has no JSON representation to compare against — a JSON document
  // stores it as whatever string the writer chose — so it is refused by name
  // rather than compared as text, the same call D1 makes for its own columns.
  if (filter.value instanceof Date) {
    throw new UnsupportedQueryFeatureError(
      'nested-path',
      'drizzle',
      `Nested filter path on entity '${entity}' cannot compare a Date: a JSON ` +
        'document has no date type, so the stored representation is unknown. ' +
        'Compare an ISO string, or store the value in its own column.',
    );
  }

  const text = (): unknown => {
    switch (dialect) {
      case 'postgresql':
        return ops.sql`(${column} #>> ${postgresPathArray(path)})`;
      case 'mysql':
        return ops.sql`JSON_UNQUOTE(JSON_EXTRACT(${column}, ${jsonPathString(path)}))`;
      case 'sqlite':
        return ops.sql`CAST(json_extract(${column}, ${jsonPathString(path)}) AS TEXT)`;
    }
  };
  const numeric = (): unknown => {
    switch (dialect) {
      case 'postgresql':
        return ops.sql`(${column} #>> ${postgresPathArray(path)})::numeric`;
      case 'mysql':
        return ops.sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${column}, ${jsonPathString(
          path,
        )})) AS DECIMAL(65,30))`;
      case 'sqlite':
        return ops.sql`json_extract(${column}, ${jsonPathString(path)})`;
    }
  };
  // An ordered comparison against a number must compare numerically; text
  // ordering makes '9' > '35'.
  const ordered = typeof filter.value === 'number' ? numeric() : text();

  switch (filter.operator) {
    case 'eq':
      return filter.value === null
        ? ops.sql`${text()} is null`
        : ops.sql`${text()} = ${String(filter.value)}`;
    case 'contains':
      return containsExpression(text(), filter.value, ops.sql, dialect);
    case 'gt':
      return ops.sql`${ordered} > ${filter.value}`;
    case 'gte':
      return ops.sql`${ordered} >= ${filter.value}`;
    case 'lt':
      return ops.sql`${ordered} < ${filter.value}`;
    case 'lte':
      return ops.sql`${ordered} <= ${filter.value}`;
    case 'in': {
      const values = filter.value.filter((value) => value !== null);
      const nullLeg = filter.value.includes(null) ? ops.sql`${text()} is null` : undefined;
      if (values.length === 0) {
        return nullLeg ?? ops.sql`1 = 0`;
      }
      const anyMatch = ops.inArray(text(), values.map(String));
      return nullLeg === undefined ? anyMatch : ops.or(nullLeg, anyMatch);
    }
  }
  // Unreachable: `filter.operator` is a closed union and every arm returns.
  throw new UnsupportedQueryFeatureError(
    'nested-path',
    'drizzle',
    `Unsupported filter operator on entity '${entity}'.`,
  );
}

type FilterOperators = Required<
  Pick<DrizzleOperators, 'or' | 'gt' | 'gte' | 'lt' | 'lte' | 'inArray' | 'isNull' | 'sql'>
>;

/** Ensure a directly-created source has the native operators its filter needs. */
function requireFilterOperators(operators: DrizzleOperators): FilterOperators {
  if (
    typeof operators.or !== 'function' ||
    typeof operators.gt !== 'function' ||
    typeof operators.gte !== 'function' ||
    typeof operators.lt !== 'function' ||
    typeof operators.lte !== 'function' ||
    typeof operators.inArray !== 'function' ||
    typeof operators.isNull !== 'function' ||
    typeof operators.sql !== 'function'
  ) {
    throw new Error('Drizzle filter operators are unavailable');
  }
  return operators as DrizzleOperators & FilterOperators;
}

/** Whether an expression is true by identity alone, without reading a row. */
function isTautology(filter: FilterExpression): boolean {
  if (filter.type === 'comparison') return false;
  return filter.type === 'and'
    ? filter.filters.every(isTautology)
    : filter.filters.some(isTautology);
}

/** Whether an expression is false by identity alone, without reading a row. */
function isContradiction(filter: FilterExpression): boolean {
  if (filter.type === 'comparison') return false;
  return filter.type === 'and'
    ? filter.filters.some(isContradiction)
    : filter.filters.every(isContradiction);
}

function orderFor(
  table: DrizzleTable,
  entity: string,
  orderBy: Record<string, 'asc' | 'desc'>,
  operators: DrizzleOperators,
): unknown[] {
  return Object.entries(orderBy).map(([field, direction]) => {
    const column = columnFor(table, entity, field);
    return direction === 'asc' ? operators.asc(column) : operators.desc(column);
  });
}

function selectedColumns(
  table: DrizzleTable,
  entity: string,
  fields: readonly string[],
): Record<string, unknown> | undefined {
  if (fields.length === 0) return undefined;
  const selected: Record<string, unknown> = {};
  for (const field of fields) {
    selected[field] = columnFor(table, entity, field);
  }
  return selected;
}

function oneReturnedRow(
  entity: string,
  operation: 'create' | 'update',
  rows: readonly Record<string, unknown>[],
): Record<string, unknown> {
  const row = rows[0];
  if (row !== undefined) return row;
  if (operation === 'update') {
    throw new EntityNotFoundError(`The '${entity}' record does not exist.`, { entity });
  }
  throw new Error(
    `Drizzle ${operation} for entity '${entity}' returned no row: RETURNING produced none, or on MySQL the read-back by key found none.`,
  );
}

/**
 * Waits for a write and turns a `RangeError` into the field refusal. Drizzle's
 * JSON columns throw one before anything is sent, for a payload nested deeper
 * than `JSON.stringify` can walk.
 *
 * @param entity - The addressed entity, for the error's message
 * @param work - The write
 * @returns What the write answered
 * @throws {InvalidFieldValueError} When the write threw a `RangeError`
 */
async function refusedJsonDepth<T>(entity: string, work: PromiseLike<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof RangeError) {
      throw new InvalidFieldValueError(entity, { cause: error });
    }
    throw error;
  }
}

/** Reads only the mysql2 matched-row result shapes established by the MySQL conformance cell. */
function affectedRowsOf(result: unknown, entity: string, operation: string): number {
  const header: unknown = Array.isArray(result) ? result[0] : result;
  const count =
    typeof header === 'object' && header !== null
      ? (header as { affectedRows?: unknown }).affectedRows
      : undefined;
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return count;
  throw new UnsupportedQueryFeatureError(
    'write',
    'drizzle',
    `Drizzle ${operation} on ${entity}: the driver reported no affected-row count this adapter can read (no RETURNING either)`,
  );
}

/** Builds the same literal-substring predicate for scalar and nested fields. */
function containsExpression(
  column: unknown,
  value: string,
  sql: NonNullable<DrizzleOperators['sql']>,
  dialect: SqlJsonDialect | undefined,
): unknown {
  const pattern = `%${escapeLikePattern(value, dialect === 'mysql' ? '!' : '\\')}%`;
  if (dialect !== 'mysql') return sql`${column} like ${pattern} escape '\\'`;
  // mysql2.query interpolates bound strings into the query text with
  // backslash escapes, so a backslash in the value is sent as char(92),
  // outside any literal. That does not make NO_BACKSLASH_ESCAPES supported:
  // mysql2 before 3.25.0 escapes a quote as \', which does not parse under
  // that mode, so the adapter refuses the mode on mysql2 (`mysql2-escape-guard.ts`).
  const segments = pattern.split('\\');
  if (segments.length === 1) return sql`${column} like ${pattern} escape '!'`;
  // One flat `concat(seg, char(92), seg, …)` with every segment bound. Nesting
  // one `concat` per backslash made the SQL builder recurse once per backslash,
  // so a search value of a few thousand backslashes overflowed the stack.
  const strings = ['concat(', ...segments.slice(1).map(() => ', char(92), '), ')'];
  const expression = sql(
    Object.assign(strings, { raw: strings }) as unknown as TemplateStringsArray,
    ...segments,
  );
  return sql`${column} like ${expression} escape '!'`;
}
