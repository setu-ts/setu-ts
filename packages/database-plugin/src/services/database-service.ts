/**
 * DatabaseService — the primary service that adapters register under
 * `CAPABILITIES.DATABASE`.
 *
 * Wraps an {@linkcode IDatabaseAdapter} and exposes repository access,
 * unit-of-work transactions, raw queries, and lifecycle management.
 *
 * The service owns the **single** query-logging wrapper: every data-source
 * operation (both service-level repositories AND UoW-scoped ones) passes
 * through {@linkcode wrapDataSource}, which logs entity, operation, and
 * monotonic duration when `logQueries` is enabled.
 *
 * @module
 */
import type { DatabaseAdapterOptions, IDatabaseService, IRepository } from '../interfaces/index.ts';
import type { IUnitOfWork } from '../interfaces/index.ts';
import { BaseRepository, type DataSource } from '../repositories/base-repository.ts';
import { encryptingDataSource } from '../encryption/encrypting-data-source.ts';
import type { EntityEncryptionPlan, FieldCipher } from '../encryption/field-encryption.ts';

/**
 * The field-level encryption a {@linkcode DatabaseService} applies: the
 * validated plan per entity and the cipher over the configured keyring.
 *
 * @internal
 */
export interface DatabaseServiceEncryption {
  /** The plan per encrypted entity. */
  readonly plans: ReadonlyMap<string, EntityEncryptionPlan>;
  /** The cipher over the keyring. */
  readonly cipher: FieldCipher;
}

/** Each service's field encryption, set once by the plugin. */
const FIELD_ENCRYPTION = new WeakMap<DatabaseService, DatabaseServiceEncryption>();

/**
 * Gives a service field-level encryption, from `DatabasePlugin`'s `encryption`
 * option. `wrapDataSource` then applies it innermost, so every repository and
 * unit of work sees plaintext. Not
 * exported from the package barrel: the plugin is the one caller.
 *
 * @param service - The service
 * @param encryption - The validated plans and the cipher
 * @internal
 */
export function applyFieldEncryption(
  service: DatabaseService,
  encryption: DatabaseServiceEncryption,
): void {
  FIELD_ENCRYPTION.set(service, encryption);
}
import { UnitOfWork } from '../unitOfWork/unit-of-work.ts';
import type { DatabaseAdapterType } from '../interfaces/index.ts';
import type {
  EntityKey,
  IDatabaseAdapter,
  NormalizedQuery,
  PageResult,
  TransactionOptions,
} from '@setu-ts/common';
import { FIELD_FOR_COLUMN, ENTITY_FIELD_RESOLVER } from '../adapters/drizzle/field-for-column.ts';
import { httpStatusHintOf, DuplicateKeyError, withHttpStatusHint } from '@setu-ts/common';
import {
  assertDrizzleAdapter,
  DRIZZLE_QUERY_HANDLE,
  type DrizzleQueryHandleProvider,
  readDrizzleQueryHandle,
} from '../query/drizzle-query.ts';
import type { IDynamoAccessPathReportingDataSource } from '../adapters/dynamo/dynamo-data-source.ts';
import {
  DatabaseTimeoutError,
  DatabaseUnavailableError,
  SerializationConflictError,
  ForeignKeyViolationError,
  NotNullViolationError,
  UnsupportedIsolationLevelError,
  UnsupportedMigrationError,
  UnsupportedRawQueryError,
} from '../errors.ts';
import {
  classifyDriverError,
  isConnectionLostMidCall,
  isLockTimeout,
  isPoolAcquireTimeout,
  hasUnknownCommitResult,
} from '../errors/classify.ts';
import { refusalErrorOf } from '../errors/refusal.ts';
import { scrubDriverError } from '../errors/scrub.ts';

/**
 * Reachability-probe bound (M95b §3.5), in ms. A probe that has not
 * answered within it is reported `undefined` — could not determine —
 * never `true`.
 */
const REACHABILITY_TIMEOUT_MS = 2000;

/**
 * Timer fallbacks for a DIRECTLY constructed service (tests, hand-wired
 * applications). The plugin always injects `ctx.runtime`'s arms, so
 * production never reads a global timer here — the `_now` fallback carries
 * the same precedent.
 */
function defaultSetTimer(fn: () => void, ms: number): unknown {
  return setTimeout(fn, ms);
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as number);
}

/**
 * Reads DynamoDB's optional access-path diagnostic without widening the
 * portable data-source contract all adapters implement.
 */
function accessPathOf(dataSource: DataSource): string | undefined {
  const reporter = dataSource as DataSource & Partial<IDynamoAccessPathReportingDataSource>;
  return reporter.getLastAccessPath?.();
}

/** Whether a data source carries the per-call access-path diagnostic at all. */
function hasAccessPathReporter(dataSource: DataSource): boolean {
  const reporter = dataSource as DataSource & Partial<IDynamoAccessPathReportingDataSource>;
  return typeof reporter.getLastAccessPath === 'function';
}

/** Scrubs a rejection, keeping the status hint on a scrubbed copy. */
function scrubKeepingHint(error: unknown): unknown {
  // A tagged driver error (a `Failed query:` wrapper, a pg 22xxx, a frozen
  // wrapper whose cause is relinked) is replaced by a scrubbed copy; the copy
  // carries the tag, so its status survives.
  const hint = httpStatusHintOf(error);
  const scrubbed = scrubDriverError(error);
  return hint !== undefined && scrubbed !== error && scrubbed instanceof Error
    ? withHttpStatusHint(scrubbed, hint)
    : scrubbed;
}

/**
 * Maps a driver rejection onto the package-owned classified error
 * (X38-1/X35-2, M90f), or returns the scrubbed diagnostic when no signal matches.
 *
 * The classifier returns a KIND; the caller-facing object is built HERE,
 * carrying the scrubbed driver error as `cause` so the operator's diagnostic — the
 * SQLSTATE, the statement — stays reachable for the log while the served
 * `detail` stays the class's fixed sentence.
 */
function classifiedOrOriginal(
  error: unknown,
  adapterType: DatabaseAdapterType,
  entity?: string,
  site?: 'transaction-work',
): unknown {
  if (httpStatusHintOf(error) !== undefined) return scrubKeepingHint(error);
  const kind = classifyDriverError(error, adapterType, site);
  const refused = entity === undefined ? undefined : refusalErrorOf(error, entity);
  const lost = kind === 'timeout' && isConnectionLostMidCall(error, adapterType, site);
  const lock = kind === 'conflict' && isLockTimeout(error, adapterType, site);
  const saturated = kind === 'unavailable' && isPoolAcquireTimeout(error, site);
  error = scrubDriverError(error);
  if (kind === 'duplicate') return duplicateKeyError(error, entity);
  if (kind === 'foreign-key' || kind === 'not-null') {
    const ErrorClass = kind === 'foreign-key' ? ForeignKeyViolationError : NotNullViolationError;
    return new ErrorClass('The database refused a constraint-violating write.', {
      cause: error,
      ...(entity === undefined ? {} : { entity }),
    });
  }
  if (kind === 'timeout') {
    // M139f V12-50: a connection lost under a statement is also outcome-unknown
    // (504), but no bound fired, so the log must not say one did.
    if (lost) {
      return new DatabaseTimeoutError(
        'The database connection closed before the call completed; the outcome is unknown.',
        { cause: error, reason: 'connection-lost' },
      );
    }
    return new DatabaseTimeoutError('The database did not answer within the driver call bound.', {
      cause: error,
    });
  }
  if (kind === 'conflict') {
    return new SerializationConflictError(
      'The database rejected the write because a concurrent transaction changed the same data.',
      { cause: error, reason: lock ? 'lock-timeout' : 'write-conflict' },
    );
  }
  if (kind === 'unavailable') {
    return new DatabaseUnavailableError(
      'The database or its connection pool is temporarily unavailable.',
      { cause: error, reason: saturated ? 'pool-saturated' : 'unreachable' },
    );
  }
  return refused ?? error;
}

/**
 * The adapter type of every constructed {@linkcode DatabaseService}, keyed by
 * the instance. Module-private: `_adapterType` is a TypeScript `private`
 * member, and the inbox bridge (M108 §3.10) must refuse Cosmos and Bigtable by
 * name without widening `IDatabaseService` or the exported class's surface.
 */
const ADAPTER_TYPES = new WeakMap<
  object,
  { readonly type: DatabaseAdapterType; readonly adapter: IDatabaseAdapter }
>();

/**
 * Reports the adapter type behind a database service, and the adapter
 * instance itself (so a `'custom'` arm wrapping a shipped adapter can be
 * recognised by its class).
 *
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @param service - The service a store bridge resolved
 * @returns The adapter type and instance, or `undefined` for an
 *   `IDatabaseService` that is not this package's `DatabaseService` (an
 *   application's own implementation)
 */
export function adapterInfoOf(
  service: IDatabaseService,
): { readonly type: DatabaseAdapterType; readonly adapter: IDatabaseAdapter } | undefined {
  return ADAPTER_TYPES.get(service);
}

/**
 * Builds the {@linkcode DuplicateKeyError} for a classified driver error,
 * naming the entity when the interception site knows it.
 */
function duplicateKeyError(cause: unknown, entity: string | undefined): DuplicateKeyError {
  return new DuplicateKeyError(
    entity === undefined
      ? 'The database rejected the write because it would duplicate a unique key.'
      : `The database rejected the write to '${entity}' because it would duplicate a unique key.`,
    entity === undefined ? { cause } : { entity, cause },
  );
}

/**
 * Classifies only server verdicts raised by `commit()`.
 *
 * A commit rejection is otherwise rethrown, scrubbed but unclassified, because its outcome can
 * be unknown: a lost acknowledgement may follow a write the server applied,
 * so the retry-safe `409`/`503` contracts are not advertised there. A
 * duplicate key, conflict, FK or NOT NULL verdict is the server's own refusal,
 * and the backends that detect it at commit (D1's atomic `batch()`, a Cosmos
 * transactional batch, the memory and Bigtable deferred writes) apply nothing
 * when they refuse.
 */
function verdictAtCommitOrOriginal(error: unknown, adapterType: DatabaseAdapterType): unknown {
  // Classify the raw driver error, then scrub it: a commit rejection can
  // carry a Drizzle statement's bound values just as a repository call can.
  const kind = classifyDriverError(error, adapterType);
  if (
    !hasUnknownCommitResult(error) &&
    (kind === 'duplicate' || kind === 'conflict' || kind === 'foreign-key' || kind === 'not-null')
  ) {
    return classifiedOrOriginal(error, adapterType);
  }
  return scrubKeepingHint(error);
}

// ---------------------------------------------------------------------------
// Internal generic repository (was `MemoryRepository` — renamed because it
// serves ALL adapter types, not only memory).
// ---------------------------------------------------------------------------

/**
 * Internal repository implementation that delegates CRUD to a
 * {@linkcode DataSource}.
 *
 * @internal
 */
class InternalRepo<Entity, Id extends EntityKey = string> extends BaseRepository<Entity, Id> {
  constructor(dataSource: DataSource, adapterType: DatabaseAdapterType) {
    super(dataSource, adapterType);
  }
}

// ---------------------------------------------------------------------------
// DatabaseService
// ---------------------------------------------------------------------------

/**
 * Database service implementation wrapping an ORM adapter.
 *
 * @since 0.1.0
 */
export class DatabaseService implements IDatabaseService {
  private _closed = false;

  /**
   * Outer-scope repositories, one per entity (X94-3, M128). Building one —
   * the adapter's data source, the wrapper below and the repository — was
   * the whole point-read gap, and `getRepository`
   * per handler is the documented usage. A repository is a stateless facade
   * over the shared adapter, so concurrent requests can share it.
   * Transaction-scoped repositories are never stored here.
   */
  private readonly _repositories = new Map<string, IRepository<unknown, EntityKey>>();

  /** Creates a database service over one adapter and repository data-source factory. */
  constructor(
    /** The underlying database adapter (internal contract with scoped tx factory). */
    private readonly _adapter: IDatabaseAdapter,
    /** Factory that creates a DataSource for a named entity (non-transactional). */
    private readonly _createDataSource: (entity: string) => DataSource,
    /** The adapter type (used for unsupported-operation checks). */
    private readonly _adapterType: DatabaseAdapterType,
    /** Adapter-specific options for logging and tuning. */
    private readonly _options?: DatabaseAdapterOptions | undefined,
    /** Optional logger for query logging. */
    private readonly _logger?: { debug(msg: string, meta?: Record<string, unknown>): void },
    /** Monotonic clock — injected from `ctx.runtime.hrtime()`. NEVER `Date.now()`. */
    private readonly _now: () => number = (): number => {
      // Fallback for tests that do not inject; uses the global monotonic clock.
      return typeof performance !== 'undefined' ? performance.now() : 0;
    },
    /** Timer arm for the bounded reachability probe — injected from `ctx.runtime`. */
    private readonly _setTimer: (fn: () => void, ms: number) => unknown = defaultSetTimer,
    /** Timer clearance arm — injected from `ctx.runtime`. */
    private readonly _clearTimer: (handle: unknown) => void = defaultClearTimer,
  ) {
    ADAPTER_TYPES.set(this, { type: _adapterType, adapter: _adapter });
    // The typed-query seam (M70j) is attached here rather than declared as a
    // computed-key method: a computed-key class member cannot be emitted under
    // `isolatedDeclarations` (TS9038) even with an explicit type, so the
    // symbol key is assigned through the structural provider cast and read
    // back structurally by `readDrizzleQueryHandle` — the runtime shape is
    // unchanged.
    (
      this as unknown as {
        [ENTITY_FIELD_RESOLVER]: (entity: string, name: string) => string | undefined;
      }
    )[ENTITY_FIELD_RESOLVER] = (entity, name) => {
      const source = this._createDataSource(entity) as DataSource & {
        [FIELD_FOR_COLUMN]?: (name: string) => string | undefined;
      };
      return source[FIELD_FOR_COLUMN] === undefined ? name : source[FIELD_FOR_COLUMN](name);
    };
    (this as unknown as DrizzleQueryHandleProvider)[DRIZZLE_QUERY_HANDLE] = () => {
      assertDrizzleAdapter(this._adapterType);
      const handle = readDrizzleQueryHandle(this._adapter);
      if (handle.scope !== 'outer') {
        throw new Error(
          "Drizzle query access expected 'outer' scope but received 'transaction' scope.",
        );
      }
      return handle;
    };
  }

  /**
   * Returns a repository bound to the named entity on the outer database
   * scope. Repeated calls for one entity return the same instance, except for
   * a data source that reports a per-call access path while `logQueries` is
   * on: that diagnostic is read after each call returns, so a shared source
   * would log another request's path.
   */
  getRepository<Entity, Id extends EntityKey = string>(entity: string): IRepository<Entity, Id> {
    if (this._closed) {
      throw new Error('DatabaseService is closed');
    }
    const cached = this._repositories.get(entity);
    if (cached !== undefined) return cached as unknown as IRepository<Entity, Id>;
    const source = this._createDataSource(entity);
    const repository = new InternalRepo<Entity, Id>(
      this.wrapDataSource(entity, source),
      this._adapterType,
    );
    if (!(hasAccessPathReporter(source) && this._options?.logQueries === true)) {
      this._repositories.set(entity, repository as unknown as IRepository<unknown, EntityKey>);
    }
    return repository;
  }

  /** @inheritdoc */
  async transaction<T>(
    work: (uow: IUnitOfWork) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    if (this._closed) {
      throw new Error('DatabaseService is closed');
    }
    if (
      options?.isolation !== undefined &&
      !this._adapter.transactionIsolationLevels?.includes(options.isolation)
    ) {
      throw new UnsupportedIsolationLevelError(this._adapterType, options.isolation);
    }

    // X35-2 (M90f): the acquisition sits OUTSIDE the try below, so a
    // connection-pool timeout — raised exactly here — never reached that
    // catch, and a classifier placed only there would leave the headline
    // row unfixed. The acquisition is classified itself.
    const txn = await this._adapter.beginTransaction(options).catch((error: unknown): never => {
      throw classifiedOrOriginal(error, this._adapterType);
    });
    let committing = false;
    try {
      const uow = new UnitOfWork(
        txn,
        (entity: string) => {
          const scopedDs = txn.createDataSource(entity);
          return new InternalRepo<unknown>(
            this.wrapDataSource(entity, scopedDs),
            this._adapterType,
          );
        },
        this._adapterType,
      );
      const result = await work(uow);
      committing = true;
      await txn.commit();
      return result;
    } catch (error) {
      // The primary operation error determines the client response. A lost
      // connection commonly makes rollback fail too; that secondary failure
      // must not replace the classified cause.
      await txn.rollback().catch(() => {});
      // A commit rejection can mean the server applied the write before its
      // acknowledgement was lost. Its outcome is unknown, so never advertise
      // the retry-safe contract reserved for definitely rejected operations.
      if (committing) throw verdictAtCommitOrOriginal(error, this._adapterType);
      // Native database handles cross this boundary too. Only the thrown
      // driver's own database-specific signals grant classification; a foreign
      // call or an application's wrapped cause still reaches its caller as itself.
      throw classifiedOrOriginal(error, this._adapterType, undefined, 'transaction-work');
    }
  }

  /**
   * @inheritdoc
   *
   * The memory adapter rejects with {@linkcode UnsupportedRawQueryError}, so
   * every refusal from this `Promise`-returning method is observable through
   * either `await` or `.catch()`.
   */
  query<T>(sql: string, params?: unknown[]): Promise<T[]> {
    if (this._adapterType === 'memory') {
      return Promise.reject(
        new UnsupportedRawQueryError(
          'memory',
          'The memory adapter does not support raw SQL queries.',
        ),
      );
    }
    // X38-1/X35-2 (M90f): a raw statement reaches the driver with no
    // wrapper around it — the fourth interception site.
    return this._adapter.rawQuery<T>(sql, params).catch((error: unknown): never => {
      throw classifiedOrOriginal(error, this._adapterType);
    });
  }

  /** @inheritdoc */
  migrate(): Promise<void> {
    return Promise.reject(
      new UnsupportedMigrationError(
        'Programmatic migrations are not supported by the current database adapters.',
      ),
    );
  }

  /**
   * Reports whether {@linkcode close} has run — a LIFECYCLE-only read that
   * reaches no adapter and performs no I/O (M90b).
   *
   * `isHealthy()` answers two questions at once: the service's own lifecycle
   * AND the adapter's readiness. The `database` health indicator gates on
   * lifecycle uncached — a closed database must read `down` immediately,
   * never from an outcome cached before close — and bounds the adapter
   * question inside its cached probe. Reading `isHealthy()` for the gate
   * therefore called the adapter on the ONE path that is deliberately
   * outside that bound, and made a poll cost two readiness reads instead of
   * one. This is the gate.
   *
   * @returns `true` once the service has been closed
   * @since 0.5.0
   */
  get isClosed(): boolean {
    return this._closed;
  }

  /** @inheritdoc */
  isHealthy(): Promise<boolean> {
    if (this._closed) return Promise.resolve(false);
    return Promise.resolve(this._adapter.isReady());
  }

  /**
   * Whether the adapter carries a reachability probe at all (M95b §3.5) —
   * a synchronous read, because once the call is wrapped in the bound this
   * is the only way absence is observable. The indicator maps absence to
   * today's behaviour (`up`, `reachable` OMITTED, `/ready` 200): a probe
   * that was never written is evidence of nothing.
   */
  get hasReachabilityProbe(): boolean {
    return typeof this._adapter.isHealthy === 'function';
  }

  /**
   * Bounded backend liveness (M95b §3.5) — the database twin of
   * `IMessageBroker.reachability()` (M70c's tri-state), so the two
   * capabilities report through one shape.
   *
   * `undefined` when the adapter carries no probe at all, when the probe
   * has not answered within the 2 s bound, or when it rejects: "could not
   * determine" is a different fact from "contacted and refused", and the
   * indicator maps the two differently (`degraded` vs `down`).
   * {@linkcode DatabaseService.isHealthy} keeps its lifecycle gate and its
   * published signature; this is the member the indicator reads.
   *
   * @returns `true`/`false` from the adapter's probe, `undefined` when no
   *   answer was produced inside the bound
   */
  async reachability(): Promise<boolean | undefined> {
    const isHealthy = this._adapter.isHealthy;
    if (typeof isHealthy !== 'function') {
      return undefined;
    }
    return await new Promise<boolean | undefined>((resolve) => {
      let settled = false;
      const settle = (value: boolean | undefined): void => {
        if (settled) return;
        settled = true;
        this._clearTimer(timer);
        resolve(value);
      };
      const timer = this._setTimer(() => settle(undefined), REACHABILITY_TIMEOUT_MS);
      // `Promise.resolve().then(...)` rather than a bare call: an adapter
      // whose `isHealthy` THROWS SYNCHRONOUSLY despite its `Promise` return
      // type would otherwise throw out of this executor, rejecting a method
      // documented to resolve `undefined` for exactly that case and leaving
      // the bound's timer to fire against an already-rejected promise. A
      // third-party adapter is the likely source, and this member is public
      // API, so the guarantee has to hold at the seam rather than only at
      // the health indicator (whose `createCachedProbe` catches it too).
      Promise.resolve()
        .then(() => isHealthy.call(this._adapter))
        .then(
          (value) => settle(value === true),
          () => settle(undefined),
        );
    });
  }

  /** @inheritdoc */
  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this._repositories.clear();
    await this._adapter.disconnect();
  }

  /**
   * Wrap a data-source so that every CRUD op is logged with entity, operation,
   * and monotonic duration when `logQueries` is enabled, and every driver
   * rejection is classified onto a caller-actionable package error (M90f,
   * X38-1/X35-2) — ALWAYS, not only when logging is on.
   *
   * The classification is not a logging feature: the default configuration
   * has `logQueries` off, and a conflict that only became a `409` with
   * verbose logging on would be the defect X38-1 files, reintroduced by an
   * option. So the wrapper is installed unconditionally; only the log line
   * is conditional.
   *
   * @param entity - Entity name
   * @param ds - Underlying data source
   * @returns Wrapped data source
   */
  private wrapDataSource(entity: string, raw: DataSource): DataSource {
    const encryption = FIELD_ENCRYPTION.get(this);
    const plan = encryption?.plans.get(entity);
    const ds =
      plan === undefined || encryption === undefined
        ? raw
        : encryptingDataSource(plan, raw, encryption.cipher);
    const enabled = this._options?.logQueries === true && this._logger !== undefined;
    const logger = this._logger;
    const now = this._now;
    const adapterType = this._adapterType;

    // `findPage` is OPTIONAL on `IDataSource` and is bound here, before the
    // spread, for two reasons. (1) The spread below carries only OWN ENUMERABLE
    // members — a data source whose `findPage` lives on its PROTOTYPE (a class
    // implementation, which the contract's method signatures invite) would be
    // silently dropped, and `BaseRepository.findPage` would then refuse by name
    // on an adapter that supports cursor pagination exactly when
    // `logQueries` is on. (2) Forwarding is the wrapper's job, not the
    // spread's: the override below logs the operation like every other
    // member. The conditional spread also preserves the §3.7 semantics — when
    // the underlying source has no `findPage`, the wrapper fabricates none, so
    // absence still means "cannot page by cursor", never "no more rows".
    const findPageImpl = ds.findPage?.bind(ds);
    const updateWhereImpl = ds.updateWhere?.bind(ds);
    const deleteWhereImpl = ds.deleteWhere?.bind(ds);

    return {
      // Spread FIRST, so an OWN ENUMERABLE member `IDataSource` does not
      // REQUIRE — an optional method added to the contract later, or an
      // adapter-specific extra — passes through instead of being silently
      // dropped. The six required methods then override it below.
      //
      // Hand-listing every member is what let the `count` filter go missing:
      // an object literal satisfies `DataSource` with each optional member
      // absent, so the type checker cannot see the omission and the wrapper
      // only diverges when logging is on.
      //
      // A member reached through a PROTOTYPE is deliberately not carried, and
      // the obvious fix is worse than the gap. `Object.create(ds)` delegates
      // every unlisted member, but calls it with `this` bound to the wrapper
      // rather than to `ds` — measured: a class method reading a `#private`
      // field then throws `TypeError: Cannot read private member … from an
      // object whose class did not declare it`. That is the M52c detached-
      // method defect, and both loggers `logger-plugin` ships are written with
      // `#` fields. The six REQUIRED members are unaffected either way: each
      // override below calls `ds.method(...)`, so a class-based data source
      // keeps its receiver and its private state (pinned by a test).
      ...ds,
      ...(findPageImpl === undefined
        ? {}
        : {
            async findPage(query: NormalizedQuery): Promise<PageResult> {
              const start = now();
              try {
                const result = await findPageImpl(query);
                if (enabled && logger !== undefined) {
                  const accessPath = accessPathOf(raw);
                  logger.debug(`[${entity}] findPage`, {
                    operation: 'findPage',
                    durationMs: now() - start,
                    ...(accessPath === undefined ? {} : { accessPath }),
                  });
                }
                return result;
              } catch (error) {
                throw classifiedOrOriginal(error, adapterType, entity);
              }
            },
          }),
      ...(updateWhereImpl === undefined
        ? {}
        : {
            async updateWhere(id, where, data) {
              const start = now();
              try {
                const result = await updateWhereImpl(id, where, data);
                if (enabled && logger !== undefined) {
                  logger.debug(`[${entity}] updateWhere`, {
                    operation: 'updateWhere',
                    durationMs: now() - start,
                  });
                }
                return result;
              } catch (error) {
                throw classifiedOrOriginal(error, adapterType, entity);
              }
            },
          }),
      ...(deleteWhereImpl === undefined
        ? {}
        : {
            async deleteWhere(id, where) {
              const start = now();
              try {
                const result = await deleteWhereImpl(id, where);
                if (enabled && logger !== undefined) {
                  logger.debug(`[${entity}] deleteWhere`, {
                    operation: 'deleteWhere',
                    durationMs: now() - start,
                  });
                }
                return result;
              } catch (error) {
                throw classifiedOrOriginal(error, adapterType, entity);
              }
            },
          }),
      async findAll(query) {
        const start = now();
        try {
          const result = await ds.findAll(query);
          if (enabled && logger !== undefined) {
            const accessPath = accessPathOf(raw);
            logger.debug(`[${entity}] findAll`, {
              operation: 'findAll',
              durationMs: now() - start,
              ...(accessPath === undefined ? {} : { accessPath }),
            });
          }
          return result;
        } catch (error) {
          throw classifiedOrOriginal(error, adapterType, entity);
        }
      },
      async findById(id) {
        const start = now();
        try {
          const result = await ds.findById(id);
          if (enabled && logger !== undefined) {
            logger.debug(`[${entity}] findById`, {
              operation: 'findById',
              durationMs: now() - start,
            });
          }
          return result;
        } catch (error) {
          throw classifiedOrOriginal(error, adapterType, entity);
        }
      },
      async create(data) {
        const start = now();
        try {
          const result = await ds.create(data);
          if (enabled && logger !== undefined) {
            logger.debug(`[${entity}] create`, {
              operation: 'create',
              durationMs: now() - start,
            });
          }
          return result;
        } catch (error) {
          throw classifiedOrOriginal(error, adapterType, entity);
        }
      },
      async update(id, data) {
        const start = now();
        try {
          const result = await ds.update(id, data);
          if (enabled && logger !== undefined) {
            logger.debug(`[${entity}] update`, {
              operation: 'update',
              durationMs: now() - start,
            });
          }
          return result;
        } catch (error) {
          throw classifiedOrOriginal(error, adapterType, entity);
        }
      },
      async delete(id) {
        const start = now();
        try {
          const result = await ds.delete(id);
          if (enabled && logger !== undefined) {
            logger.debug(`[${entity}] delete`, {
              operation: 'delete',
              durationMs: now() - start,
            });
          }
          return result;
        } catch (error) {
          throw classifiedOrOriginal(error, adapterType, entity);
        }
      },
      // BOTH parameters are forwarded. Taking only `where` dropped the
      // portable `filter` argument, so `repo.count({ filter })` answered a
      // different number with `logQueries: true` than with it off.
      async count(where, filter) {
        const start = now();
        try {
          const result = await ds.count(where, filter);
          if (enabled && logger !== undefined) {
            const accessPath = accessPathOf(raw);
            logger.debug(`[${entity}] count`, {
              operation: 'count',
              durationMs: now() - start,
              ...(accessPath === undefined ? {} : { accessPath }),
            });
          }
          return result;
        } catch (error) {
          throw classifiedOrOriginal(error, adapterType, entity);
        }
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Memory data-source factory (kept here since memory adapter exposes its own
// CRUD methods directly rather than a generic IEntityDataSource).
// ---------------------------------------------------------------------------

/**
 * Creates a {@linkcode DataSource} backed by a {@linkcode MemoryAdapter}
 * for the given entity name.
 *
 * Delegates to `MemoryAdapter.createDataSource`, which owns the single
 * implementation — the promoted {@linkcode IDatabaseAdapter} port put it on
 * the adapter, so the plugin no longer has to cast to reach it.
 *
 * @param adapter - The memory adapter instance
 * @param entity - Entity name
 * @param primaryKey - Primary key field
 * @returns A data source bound to the entity
 */
export function createMemoryDataSource(
  adapter: import('../adapters/memory/memory-adapter.ts').MemoryAdapter,
  entity: string,
  primaryKey: string = 'id',
): DataSource {
  return adapter.createDataSource(entity, primaryKey);
}
