/**
 * The pgvector adapter: one table per collection in the application's own
 * PostgreSQL database, reached through the application's Drizzle instance.
 * `drizzle-orm` is loaded lazily (AI_GUIDELINES §12.2); the scope is in the
 * primary key and in every statement (plan §3.7).
 *
 * @module
 */
import {
  attachPoolErrorListener,
  OptionalDependencyUnavailableError,
  VectorCollectionMismatchError,
  VectorOperationUnsupportedError,
  VectorVersionConflictError,
} from '@setu-ts/common';
import type {
  ILogger,
  IRuntimeServices,
  IVectorStoreAdapter,
  VectorCollectionSpec,
  VectorMatch,
  VectorMetadataValue,
  VectorQuery,
  VectorRecord,
} from '@setu-ts/common';
import {
  addVersionColumnStatement,
  countStatement,
  createExtensionStatement,
  createLockStatement,
  createStatements,
  deleteIdsStatement,
  deleteScopeStatement,
  deleteStaleStatement,
  describeStatement,
  exactQueryStatement,
  extensionVersionStatement,
  INDEX_CANDIDATES,
  indexQuerySettings,
  indexQueryStatement,
  sourceLockStatement,
  sourceVersionStatement,
  tableNames,
  upsertStatement,
} from './pgvector-sql.ts';
import type { SqlTag, Statement } from './pgvector-sql.ts';
import { pgVectorChecks } from '../../option-checks.ts';
import { MAX_RECORDS_PER_CALL } from '../../services/limits.ts';
import { statementFault } from './statement-error.ts';

/** HNSW indexes `vector` columns of at most this many dimensions. */
const MAX_INDEXED_DIMENSIONS = 2000;
/** `hnsw.iterative_scan` arrived in pgvector 0.8.0. */
const MIN_VERSION: readonly [number, number] = [0, 8];

/**
 * The default of `exactSearchLimit`. Comparing 20,000 records took 14 ms at 384 dimensions and
 * 104 ms at 1,536, measured with pgvector 0.8.1.
 */
export const DEFAULT_EXACT_SEARCH_LIMIT = 20_000;

/** The largest `exactSearchLimit`. */
export const MAX_EXACT_SEARCH_LIMIT = 1_000_000;

/** A Drizzle database or transaction: anything that can execute a statement. */
export interface PgVectorExecutor {
  /** Executes a built statement. */
  execute(statement: unknown): Promise<unknown>;
}

/**
 * A Drizzle PostgreSQL database — `drizzle(pool)` from `drizzle-orm/node-postgres`
 * or `drizzle(client)` from `drizzle-orm/postgres-js`. Not the opaque handle
 * given to DatabasePlugin.
 */
export interface PgVectorDatabase extends PgVectorExecutor {
  /** Runs `work` in one transaction. */
  transaction<T>(work: (tx: PgVectorExecutor) => Promise<T>): Promise<T>;
}

/**
 * Options for {@linkcode PgVectorStore}.
 *
 * @since 0.12.0
 */
export interface PgVectorStoreOptions {
  /** The application's Drizzle PostgreSQL database. */
  readonly db: PgVectorDatabase;
  /**
   * `'create'` (default) creates the extension, tables and indexes when
   * missing; `'verify'` only checks them, for applications whose migrations
   * create them (replicas starting together can race on DDL).
   */
  readonly ensure?: 'create' | 'verify';
  /** Called once from `close()` at shutdown, e.g. to end a pool the app created for this store. */
  readonly onClose?: () => void | Promise<void>;
  /**
   * Up to how many records a search compares every one of them, so no match is missed: a whole
   * number from 0 to 1,000,000, default 20,000. It counts the scope's records that fit the filter.
   * Above it the search uses the index, which can miss matches. `0` always tries the index first.
   *
   * @since 0.15.0
   */
  readonly exactSearchLimit?: number;
}

/** Loads `drizzle-orm`'s `sql` tag. A seam so tests can simulate an absent package. */
export type DrizzleLoader = () => Promise<SqlTag>;

async function loadDrizzleSql(): Promise<SqlTag> {
  let orm: typeof import('drizzle-orm');
  try {
    orm = await import('drizzle-orm');
  } catch (cause) {
    throw new OptionalDependencyUnavailableError('drizzle-orm', {
      requiredBy: '@setu-ts/vector-store-plugin',
      cause,
    });
  }
  return orm.sql as unknown as SqlTag;
}

/**
 * Stores vectors in PostgreSQL with the pgvector extension (0.8.0 or later),
 * through the application's Drizzle instance.
 *
 * @example
 * ```typescript
 * const pool = new Pool({
 *   connectionString: env.DATABASE_URL,
 *   connectionTimeoutMillis: 5_000,
 *   query_timeout: 15_000,
 * });
 * VectorStorePlugin({
 *   adapter: new PgVectorStore({ db: drizzle(pool), onClose: () => pool.end() }),
 *   collections: [{ name: 'documents', dimensions: 1024, filterable: { tag: 'string' } }],
 * });
 * ```
 * @since 0.12.0
 */
export class PgVectorStore implements IVectorStoreAdapter {
  /** @inheritdoc */
  readonly name = 'pgvector';
  /** @inheritdoc */
  readonly versionedReplace = true;
  readonly #db: PgVectorDatabase;
  readonly #ensure: 'create' | 'verify';
  readonly #onClose: (() => void | Promise<void>) | undefined;
  readonly #exactSearchLimit: number;
  readonly #load: DrizzleLoader;
  #sql: SqlTag | undefined;
  /** The runtime's monotonic clock, from `open()`; without it progress is unobservable. */
  #hrtime: (() => number) | undefined;
  /** This adapter's statements now running, for the readiness progress rule. */
  #inFlight = 0;
  /**
   * When one of this adapter's statements last completed, or the first of a
   * busy spell started, on {@linkcode #hrtime}: a statement that has only just
   * begun waiting for a connection is not yet evidence of a stall.
   */
  #lastProgressAt: number | undefined;
  /**
   * When each readiness probe still unsettled was started: a probe the indicator
   * gave up on keeps its pool checkout pending, and enough of them fill the
   * pool, so one outstanding past the window is evidence of a stall too.
   */
  readonly #probeStarts: number[] = [];

  /**
   * @param options - The database, ensure mode, shutdown callback and search limit
   * @param load - Internal seam: how `drizzle-orm` is loaded
   * @throws {TypeError} When `db` cannot execute statements and transactions,
   *   `ensure` is not a listed word, or `onClose` is not a function
   * @throws {RangeError} When `exactSearchLimit` is not an integer from 0 to
   *   1,000,000
   */
  constructor(options: PgVectorStoreOptions, load: DrizzleLoader = loadDrizzleSql) {
    const db = (options as { db?: unknown } | undefined)?.db as Record<string, unknown> | undefined;
    if (
      db === null ||
      typeof db !== 'object' ||
      typeof db['execute'] !== 'function' ||
      typeof db['transaction'] !== 'function'
    ) {
      throw new TypeError(
        'PgVectorStore: db must be a Drizzle PostgreSQL database with execute() and transaction() (node-postgres or postgres-js).',
      );
    }
    this.#db = options.db;
    this.#ensure = pgVectorChecks.oneOf('ensure', options.ensure, ['create', 'verify']) ?? 'create';
    this.#onClose = pgVectorChecks.func('onClose', options.onClose);
    this.#exactSearchLimit =
      pgVectorChecks.number('exactSearchLimit', options.exactSearchLimit, {
        min: 0,
        max: MAX_EXACT_SEARCH_LIMIT,
        integer: true,
      }) ?? DEFAULT_EXACT_SEARCH_LIMIT;
    this.#load = load;
  }

  /**
   * Loads Drizzle, checks the extension, and gives a node-postgres pool behind
   * `db` (Drizzle's `$client`) an `'error'` listener: a connection dropped while
   * idle, or while checked out for one of this adapter's transactions, would
   * otherwise be an unhandled `'error'` event that exits the process. The
   * application's own pool listener is kept.
   *
   * @param runtime - Its monotonic clock dates statement completions for the
   *   readiness progress rule (see {@linkcode isHealthy})
   * @param logger - Where a dropped connection is reported, when registered
   * @returns Once the extension is present and at least 0.8.0
   */
  async open(runtime?: IRuntimeServices, logger?: ILogger): Promise<void> {
    this.#hrtime = runtime === undefined ? undefined : () => runtime.hrtime();
    attachPoolErrorListener(this.#db, (message, meta) => logger?.warn(message, meta));
    this.#sql = await this.#load();
    const version = await this.#versionOf();
    if (version === undefined && this.#ensure === 'create') {
      await this.#create([createExtensionStatement(this.#tag())]);
    }
    const installed = version ?? (await this.#versionOf());
    if (installed === undefined || !atLeast(installed, MIN_VERSION)) {
      throw new VectorOperationUnsupportedError(
        `pgvector: the vector extension ${installed === undefined ? 'is not installed' : `is ${installed}`}; 0.8.0 or later is required.`,
      );
    }
  }

  /** @inheritdoc */
  async ensureCollection(spec: VectorCollectionSpec): Promise<void> {
    if (spec.dimensions > MAX_INDEXED_DIMENSIONS) {
      throw new VectorOperationUnsupportedError(
        `pgvector: collection '${spec.name}' has ${spec.dimensions} dimensions; HNSW indexes at most ${MAX_INDEXED_DIMENSIONS}.`,
      );
    }
    const sql = this.#tag();
    if (this.#ensure === 'create') {
      await this.#create(createStatements(sql, spec));
    }
    const [row] = await this.#rows<{
      dimensions: number;
      source_index: boolean;
      vector_index: boolean;
      vector_index_present: boolean;
      source_index_present: boolean;
      source_version: boolean;
    }>(this.#db, describeStatement(sql, spec));
    const { table } = tableNames(spec);
    if (row === undefined) {
      throw new VectorCollectionMismatchError(
        `pgvector: table '${table}' does not exist; create it in a migration or use ensure: 'create'.`,
      );
    }
    if (Number(row.dimensions) !== spec.dimensions) {
      throw new VectorCollectionMismatchError(
        `pgvector: '${table}' stores ${row.dimensions}-dimension vectors; collection '${spec.name}' declares ${spec.dimensions}.`,
      );
    }
    // Only a real boolean true passes: a driver returning 'f' must not read as present.
    if (row.source_index !== true || row.vector_index !== true) {
      const vector = row.vector_index !== true;
      const present = vector ? row.vector_index_present : row.source_index_present;
      if (present === true) {
        const name = vector ? `${table}_hnsw` : `${table}_src`;
        const definition = vector ? 'HNSW (embedding vector_cosine_ops)' : '(scope, source_id)';
        throw new VectorCollectionMismatchError(
          `pgvector: '${table}' has a relation named '${name}' that is not the expected valid, non-partial ${definition} index on '${table}'; drop it and create it as expected.`,
        );
      }
      throw new VectorCollectionMismatchError(
        `pgvector: '${table}' is missing its ${row.vector_index !== true ? 'HNSW' : 'source'} index: expected ${row.vector_index !== true ? `${table}_hnsw ON ${table} USING hnsw (embedding vector_cosine_ops)` : `${table}_src ON ${table} (scope, source_id)`}.`,
      );
    }
    if (!row.source_version && this.#ensure === 'create') {
      // A table created before versioned replaceSource gains the column once.
      await this.#create([addVersionColumnStatement(sql, spec)]);
    } else if (!row.source_version) {
      throw new VectorCollectionMismatchError(
        `pgvector: '${table}' is missing its source_version column; add it with ALTER TABLE ${table} ADD COLUMN source_version bigint.`,
      );
    }
  }

  /** @inheritdoc */
  async upsert(
    spec: VectorCollectionSpec,
    scope: string,
    records: readonly VectorRecord[],
  ): Promise<void> {
    await this.#run(() =>
      this.#db.execute(upsertStatement(this.#tag(), spec, scope, byIdOrder(records))),
    );
  }

  /** @inheritdoc */
  async replaceSource(
    spec: VectorCollectionSpec,
    scope: string,
    sourceId: string,
    records: readonly VectorRecord[],
    version?: number,
  ): Promise<void> {
    const sql = this.#tag();
    const ordered = byIdOrder(records);
    await this.#run(() =>
      this.#db.transaction(async (tx) => {
        await this.#step(() => tx.execute(sourceLockStatement(sql, spec, scope, sourceId)));
        if (version !== undefined) {
          const [row] = await this.#rows<{ version: number | string | null }>(
            tx,
            sourceVersionStatement(sql, spec, scope, sourceId),
          );
          const stored = row?.version ?? null;
          // bigint arrives as a string from node-postgres; a version is a safe integer.
          if (stored !== null && Number(stored) > version) {
            throw new VectorVersionConflictError(
              `pgvector: replaceSource version ${version} is older than the stored version ${stored}`,
            );
          }
        }
        for (let start = 0; start < ordered.length; start += MAX_RECORDS_PER_CALL) {
          await this.#step(() =>
            tx.execute(
              upsertStatement(
                sql,
                spec,
                scope,
                ordered.slice(start, start + MAX_RECORDS_PER_CALL),
                version,
              ),
            ),
          );
        }
        await this.#step(() =>
          tx.execute(
            deleteStaleStatement(
              sql,
              spec,
              scope,
              sourceId,
              ordered.map((record) => record.id),
            ),
          ),
        );
      }),
    );
  }

  /**
   * Compares every record up to `exactSearchLimit`, and uses the index above it.
   *
   * @param spec - The collection
   * @param scope - The tenant scope
   * @param query - A validated query
   * @returns The matches, best first
   */
  async query(
    spec: VectorCollectionSpec,
    scope: string,
    query: VectorQuery,
  ): Promise<readonly VectorMatch[]> {
    const sql = this.#tag();
    if (this.#exactSearchLimit > 0) {
      const [row] = await this.#rows<{ count: number | string }>(
        this.#db,
        countStatement(sql, spec, scope, query.filter, this.#exactSearchLimit),
      );
      if (Number(row?.count ?? 0) <= this.#exactSearchLimit) {
        return await this.#exactSearch(sql, spec, scope, query);
      }
    }
    const rows = await this.#run(() =>
      this.#db.transaction(async (tx) => {
        for (const setting of indexQuerySettings(sql)) {
          await this.#step(() => tx.execute(setting));
        }
        return await this.#rows<IndexRow>(tx, indexQueryStatement(sql, spec, scope, query));
      }),
    );
    // Too few candidates, for example with a narrow filter: the index may have missed matches.
    if (Number(rows[0]?.candidates ?? 0) < INDEX_CANDIDATES) {
      return await this.#exactSearch(sql, spec, scope, query);
    }
    return rows.flatMap(({ id, ...row }) => (id === null ? [] : [vectorMatchOf({ id, ...row })]));
  }

  /** Compares every record of the scope that fits the filter. */
  async #exactSearch(
    sql: SqlTag,
    spec: VectorCollectionSpec,
    scope: string,
    query: VectorQuery,
  ): Promise<readonly VectorMatch[]> {
    const rows = await this.#rows<QueryRow>(this.#db, exactQueryStatement(sql, spec, scope, query));
    return rows.map(vectorMatchOf);
  }

  /** @inheritdoc */
  async delete(spec: VectorCollectionSpec, scope: string, ids: readonly string[]): Promise<void> {
    await this.#run(() => this.#db.execute(deleteIdsStatement(this.#tag(), spec, scope, ids)));
  }

  /** @inheritdoc */
  async deleteScope(spec: VectorCollectionSpec, scope: string): Promise<void> {
    await this.#run(() => this.#db.execute(deleteScopeStatement(this.#tag(), spec, scope)));
  }

  /**
   * Reachability for readiness: `SELECT 1` through the application's database.
   *
   * A saturated pool is not by itself an outage, so it gets database-plugin's
   * progress rule (M101a V8-3, M139f): while the pool has no idle connection
   * and either callers waiting or every connection it may open already open (a
   * node-postgres pool's own counters), no probe is queued behind that traffic;
   * and when the probe itself times out waiting for a busy connection (pg-pool
   * drops the waiter first, so the counters no longer show it; only possible
   * when `connectionTimeoutMillis` is under the 2 s probe bound), the timeout is
   * that same evidence. Either way the answer is
   * `undefined` (could not tell) while this adapter's statements are still
   * completing, and `false` once they have stopped for
   * {@linkcode QUERY_PROGRESS_WINDOW_MS}. A pool exposing no counters is probed.
   *
   * @returns `true` once the database answered, `undefined` for a saturated
   *   pool that is still serving, `false` for one that has stopped
   */
  async isHealthy(): Promise<boolean | undefined> {
    if (poolSaturated((this.#db as { readonly $client?: unknown }).$client)) {
      return this.#progressing() ? undefined : false;
    }
    const sql = this.#tag();
    // Outside #run: the probe is not one of the application's statements, so a
    // probe still queued must not count as a stalled statement next poll. Its
    // own start is kept instead, until it settles; the oldest one counts.
    const started = this.#hrtime?.();
    if (started !== undefined) this.#probeStarts.push(started);
    try {
      await this.#db.execute(sql`SELECT 1`);
    } catch (error) {
      if (isPoolAcquireTimeout(error)) return this.#progressing() ? undefined : false;
      throw statementFault(error);
    } finally {
      const at = started === undefined ? -1 : this.#probeStarts.indexOf(started);
      if (at >= 0) this.#probeStarts.splice(at, 1);
    }
    return true;
  }

  /** @inheritdoc */
  async close(): Promise<void> {
    await this.#onClose?.();
  }

  /** Runs creation statements in one transaction, one instance at a time. */
  async #create(statements: readonly Statement[]): Promise<void> {
    await this.#run(() =>
      this.#db.transaction(async (tx) => {
        for (const statement of [createLockStatement(this.#tag()), ...statements])
          await this.#step(() => tx.execute(statement));
      }),
    );
  }

  async #versionOf(): Promise<string | undefined> {
    const [row] = await this.#rows<{ extversion: string }>(
      this.#db,
      extensionVersionStatement(this.#tag()),
    );
    return row?.extversion;
  }

  async #rows<T>(executor: PgVectorExecutor, statement: Statement): Promise<T[]> {
    const result = await this.#run(() => executor.execute(statement));
    // node-postgres answers `{ rows }`; postgres-js answers the row array.
    return ((result as { rows?: T[] }).rows ?? result) as T[];
  }

  /** Runs a driver call, turning a connection failure into a 503/504 backend fault. */
  async #run<T>(call: () => Promise<T>): Promise<T> {
    if (this.#inFlight === 0) this.#lastProgressAt = this.#hrtime?.();
    this.#inFlight += 1;
    try {
      const result = await call();
      this.#lastProgressAt = this.#hrtime?.();
      return result;
    } catch (error) {
      throw statementFault(error);
    } finally {
      this.#inFlight -= 1;
    }
  }

  /**
   * One statement inside a transaction {@linkcode #run} already counts: its
   * completion is progress, so a long transaction is not read as a stall.
   */
  async #step<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } finally {
      this.#lastProgressAt = this.#hrtime?.();
    }
  }

  /**
   * Whether a saturated pool is still serving, by database-plugin's rule
   * (M101a): one of this adapter's statements completed within
   * {@linkcode QUERY_PROGRESS_WINDOW_MS} (or the first of the current busy spell
   * started within it), or none is running (the pool is busy
   * with the application's own work, which this adapter cannot see), or there
   * is no clock to tell.
   */
  #progressing(): boolean {
    const now = this.#hrtime?.();
    if (now === undefined) return true;
    const recent =
      this.#lastProgressAt !== undefined && now - this.#lastProgressAt <= QUERY_PROGRESS_WINDOW_MS;
    // Starts are pushed in clock order, so the first is the oldest outstanding.
    // A probe waiting past the window is a stall only when no statement has
    // completed within it: behind traffic that is still completing, it is queued.
    const oldestProbe = this.#probeStarts[0];
    if (oldestProbe !== undefined && now - oldestProbe > QUERY_PROGRESS_WINDOW_MS) return recent;
    if (this.#inFlight === 0) return true;
    return recent;
  }

  #tag(): SqlTag {
    if (this.#sql === undefined) {
      throw new Error('PgVectorStore: open() must run before any other call.');
    }
    return this.#sql;
  }
}

/** One row of a search. Drivers return a number or `jsonb` value parsed or as text. */
interface QueryRow {
  readonly id: string;
  readonly source_id: string | null;
  readonly content: string | null;
  readonly metadata: Record<string, VectorMetadataValue> | string | null;
  readonly score: number | string;
}

/** A row of an index search; a null `id` means that no candidate is left to return. */
type IndexRow = Omit<QueryRow, 'id'> & {
  readonly id: string | null;
  readonly candidates: number | string;
};

/** Reads a query row as the match the service returns. */
function vectorMatchOf(row: QueryRow): VectorMatch {
  return {
    id: row.id,
    score: Number(row.score),
    ...(row.source_id === null ? {} : { sourceId: row.source_id }),
    ...(row.content === null ? {} : { content: row.content }),
    metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata ?? {}),
  };
}

/**
 * A copy of the records in plain code unit order by id. Writes that share records then lock their
 * rows in one order, so none waits for another that waits for it.
 */
function byIdOrder(records: readonly VectorRecord[]): VectorRecord[] {
  return [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function atLeast(version: string, [major, minor]: readonly [number, number]): boolean {
  const [a, b] = version.split('.').map((part) => Number.parseInt(part, 10));
  return a !== undefined && b !== undefined && (a > major || (a === major && b >= minor));
}

/** How long a saturated pool may go without one of this adapter's statements completing. */
export const QUERY_PROGRESS_WINDOW_MS = 10_000;

/** pg-pool's text when a checkout waited for a busy client past `connectionTimeoutMillis`. */
const PG_POOL_TIMEOUT_ANCHOR = 'timeout exceeded when trying to connect';

/**
 * Whether node-postgres's pool timed out waiting for a busy client: the exact
 * pg-pool text anywhere in the cause chain, with no driver error code (a code
 * means the database answered). database-plugin reads it the same way.
 */
export function isPoolAcquireTimeout(error: unknown): boolean {
  let hasCode = false;
  let anchored = false;
  const seen = new Set<unknown>();
  for (
    let current = error;
    current !== null && typeof current === 'object' && !seen.has(current);
  ) {
    seen.add(current);
    const { code, message, cause } = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (typeof code === 'string') hasCode = true;
    if (message === PG_POOL_TIMEOUT_ANCHOR) anchored = true;
    current = cause;
  }
  return anchored && !hasCode;
}

/**
 * Whether a node-postgres pool is saturated by its own counters: no idle
 * connection, and either callers waiting or every connection it may open
 * (`options.max`, pg's default 10) already open. A pool exposing no counters
 * is not judged saturated, so it is probed.
 */
export function poolSaturated(client: unknown): boolean {
  if (client === null || typeof client !== 'object') return false;
  const pool = client as {
    readonly idleCount?: unknown;
    readonly waitingCount?: unknown;
    readonly totalCount?: unknown;
    readonly options?: { readonly max?: unknown };
  };
  if (typeof pool.idleCount !== 'number' || pool.idleCount !== 0) return false;
  if (typeof pool.waitingCount === 'number' && pool.waitingCount > 0) return true;
  const max = typeof pool.options?.max === 'number' ? pool.options.max : 10;
  return typeof pool.totalCount === 'number' && pool.totalCount >= max;
}
