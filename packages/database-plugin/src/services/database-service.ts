/**
 * DatabaseService — the primary service that adapters register under
 * `CAPABILITIES.DATABASE`.
 *
 * Wraps an {@linkcode IDatabaseAdapter} and exposes repository access,
 * unit-of-work transactions, raw queries, and lifecycle management.
 *
 * The service owns the **single** query-logging wrapper: every data-source
 * operation (both service-level repositories AND UoW-scoped ones) passes
 * through `wrapDataSource`, which logs entity, operation, and
 * monotonic duration when `logQueries` is enabled.
 *
 * @module
 */
import type { DatabaseAdapterOptions, IDatabaseService, IRepository } from '../interfaces/index.ts';
import type { IUnitOfWork } from '../interfaces/index.ts';
import type { IDataSource } from '@setu-ts/common';
import { BaseRepository } from '../repositories/base-repository.ts';
import type { DataChangeHooks } from './data-change-hooks.ts';
import {
  registerTransactionContext,
  unregisterTransactionContext,
} from './transaction-scope-registry.ts';
import type { TxSettleListener } from './transaction-scope-registry.ts';
import { encryptingDataSource } from '../encryption/encrypting-data-source.ts';
import { FieldEncryptionConfigError } from '../encryption/errors.ts';
import type { EntityEncryptionPlan, FieldCipher } from '../encryption/field-encryption.ts';
import { stampedNames, stampWriteData, type WriteStamps } from './write-stamps.ts';
import { checkWriteData, isPlainObject, tooManyValues } from '../query/query-input.ts';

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
 * Each service's encryption plans keyed by the ADAPTER'S entity key instead
 * of the configured name — built once by
 * {@linkcode indexPlansByEntityKey} BEFORE the adapter connects, so a write
 * through any name that reaches the planned table finds the plan.
 */
const PLANS_BY_KEY = new WeakMap<DatabaseService, ReadonlyMap<string, EntityEncryptionPlan>>();

/** The exact-name matching an adapter without `entityKey` falls back to. */
function identityEntityKey(entity: string): string {
  return entity;
}

/**
 * The adapter key function entity names are matched through: the adapter's
 * `entityKey`, bound to it, or the identity when the adapter omits the
 * member. The ONE binding of that rule — the service's constructor and the
 * pre-connect encryption index both take the key function from here, so
 * they can never disagree.
 *
 * @param adapter - The adapter the service is built over
 * @returns The key function, bound to the adapter
 * @internal
 */
export function entityKeyFunctionOf(adapter: IDatabaseAdapter): (entity: string) => string {
  return typeof adapter.entityKey === 'function'
    ? adapter.entityKey.bind(adapter)
    : identityEntityKey;
}

/** The adapter's `fieldKey`, bound to it, or `undefined` when the adapter omits it. */
function fieldKeyOf(adapter: IDatabaseAdapter): FieldKey {
  return typeof adapter.fieldKey === 'function' ? adapter.fieldKey.bind(adapter) : undefined;
}

/**
 * Indexes the validated plans by the ADAPTER'S entity key, refusing two
 * configured names the adapter keys alike — Prisma's `'Post'` and
 * `'post'` — because each would bind the same table's columns under a
 * different associated-data name, and neither plan could decrypt the
 * other's rows. The ONE build of that index: `constructDatabaseService`
 * runs it right after the adapter is built and BEFORE it connects, so a
 * refused configuration never opens a connection, and
 * {@linkcode applyFieldEncryption} stores the index it is handed instead of
 * building a second one.
 *
 * @param adapter - The adapter the service is being built over (not yet connected)
 * @param plans - The validated plan per configured entity name
 * @returns The plan per entity key
 * @throws {FieldEncryptionConfigError} When two configured names produce one
 *   key — the message names both
 * @internal
 */
export function indexPlansByEntityKey(
  adapter: IDatabaseAdapter,
  plans: ReadonlyMap<string, EntityEncryptionPlan>,
): ReadonlyMap<string, EntityEncryptionPlan> {
  const key = entityKeyFunctionOf(adapter);
  const byKey = new Map<string, EntityEncryptionPlan>();
  for (const [entity, plan] of plans) {
    const entityKey = key(entity);
    const held = byKey.get(entityKey);
    if (held !== undefined) {
      throw new FieldEncryptionConfigError(
        `encryption.entities lists '${held.entity}' and '${entity}', whose names this adapter ` +
          'keys to one table; list one of them',
        entity,
      );
    }
    byKey.set(entityKey, plan);
  }
  return byKey;
}

/**
 * Gives a service field-level encryption, from `DatabasePlugin`'s `encryption`
 * option. `wrapDataSource` then applies it innermost, so every repository and
 * unit of work sees plaintext. Not
 * exported from the package barrel: the plugin is the one caller.
 *
 * Entity names are matched through the service's adapter key against
 * `plansByKey` — the index {@linkcode indexPlansByEntityKey} built before the
 * adapter connected — so every name the adapter keys alike is covered by one
 * plan. `plan.entity` stays the configured name, the name the cipher
 * binds into its associated data and blind index, so a row written through
 * one spelling decrypts when read through another.
 *
 * @param service - The service
 * @param encryption - The validated plans and the cipher
 * @param plansByKey - The key→plan index built from this encryption by
 *   {@linkcode indexPlansByEntityKey}, before the adapter connected
 * @internal
 */
export function applyFieldEncryption(
  service: DatabaseService,
  encryption: DatabaseServiceEncryption,
  plansByKey: ReadonlyMap<string, EntityEncryptionPlan>,
): void {
  FIELD_ENCRYPTION.set(service, encryption);
  PLANS_BY_KEY.set(service, plansByKey);
}
import { UnitOfWork, markUnitOfWorkEnded } from '../unitOfWork/unit-of-work.ts';
import type { DatabaseAdapterType } from '../interfaces/index.ts';
import { CALL_CONTEXT, type CallContextConsumer } from '../query/transaction-outcome.ts';
import type {
  DataChangeEvent,
  EntityKey,
  IAsyncContext,
  IDatabaseAdapter,
  IOutboxWriteScope,
  NormalizedQuery,
  PageResult,
  TransactionOptions,
} from '@setu-ts/common';
import {
  type FieldKey,
  OWN_COLUMNS_ONLY,
  spellingCheck,
  TENANT_WRITE_CHECK,
  type WriteDataCheck,
} from '../query/field-names.ts';
import {
  FIELD_FOR_COLUMN,
  ENTITY_FIELD_RESOLVER,
  type FieldForColumn,
} from '../adapters/drizzle/field-for-column.ts';
import {
  describeError,
  httpStatusHintOf,
  retryHintOf,
  withRetryHint,
  DuplicateKeyError,
  withHttpStatusHint,
} from '@setu-ts/common';
import {
  assertDrizzleAdapter,
  DRIZZLE_QUERY_HANDLE,
  type DrizzleQueryHandleProvider,
  readDrizzleQueryHandle,
} from '../query/drizzle-query.ts';
import type { IDynamoAccessPathReportingDataSource } from '../adapters/dynamo/dynamo-data-source.ts';
import {
  DatabaseTimeoutError,
  TenantColumnUnresolvedError,
  DatabaseUnavailableError,
  SerializationConflictError,
  ForeignKeyViolationError,
  NestedTransactionOptionsError,
  CheckConstraintViolationError,
  NotNullViolationError,
  OuterWriteInTransactionError,
  TransactionRollbackOnlyError,
  UnsupportedIsolationLevelError,
  UnsupportedMigrationError,
  UnsupportedQueryFeatureError,
  UnsupportedRawQueryError,
} from '../errors.ts';
import {
  causeChain,
  classifyDriverError,
  isConnectionLostMidCall,
  commitConnectionUnavailable,
  isLockTimeout,
  isPoolAcquireTimeout,
  isTooManyValues,
  isUnconfirmedCall,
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
function accessPathOf(dataSource: IDataSource): string | undefined {
  const reporter = dataSource as IDataSource & Partial<IDynamoAccessPathReportingDataSource>;
  return reporter.getLastAccessPath?.();
}

/** Whether a data source carries the per-call access-path diagnostic at all. */
function hasAccessPathReporter(dataSource: IDataSource): boolean {
  const reporter = dataSource as IDataSource & Partial<IDynamoAccessPathReportingDataSource>;
  return typeof reporter.getLastAccessPath === 'function';
}

/** Scrubs a rejection, keeping the status hint on a scrubbed copy. */
function scrubKeepingHint(error: unknown): unknown {
  // A tagged driver error (a `Failed query:` wrapper, a pg 22xxx, a MySQL
  // 1366/1292/1525/1411/1526/1690/3854/1062, a MongoDB 11000, a Prisma
  // `P2010`/`P2039`, a frozen wrapper whose cause is relinked) is replaced by a
  // scrubbed copy; the copy carries the tag, so its status survives.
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
  site?: 'transaction-work' | 'commit',
): unknown {
  if (httpStatusHintOf(error) !== undefined) return scrubKeepingHint(error);
  if (entity !== undefined && isTooManyValues(error)) return tooManyValues();
  const kind = classifyDriverError(error, adapterType, site);
  const refused = entity === undefined ? undefined : refusalErrorOf(error, entity);
  const lost = kind === 'timeout' && isConnectionLostMidCall(error, adapterType, site);
  const unconfirmed = kind === 'timeout' && isUnconfirmedCall(error, adapterType, site);
  const lock = kind === 'conflict' && isLockTimeout(error, adapterType, site);
  const saturated = kind === 'unavailable' && isPoolAcquireTimeout(error, site);
  let hint: ReturnType<typeof retryHintOf>;
  if (kind === 'timeout' || kind === 'unavailable') {
    for (const member of causeChain(error)) {
      hint = retryHintOf(member);
      if (hint !== undefined) break;
    }
  }
  const keepRetryRefusal = (fault: Error): Error =>
    hint?.retryable === false ? withRetryHint(fault, { retryable: false }) : fault;
  error = scrubDriverError(error);
  if (kind === 'duplicate') return duplicateKeyError(error, entity);
  if (kind === 'foreign-key' || kind === 'not-null' || kind === 'check') {
    const ErrorClass =
      kind === 'foreign-key'
        ? ForeignKeyViolationError
        : kind === 'check'
          ? CheckConstraintViolationError
          : NotNullViolationError;
    return new ErrorClass('The database refused a constraint-violating write.', {
      cause: error,
      ...(entity === undefined ? {} : { entity }),
    });
  }
  if (kind === 'timeout') {
    if (unconfirmed) {
      return keepRetryRefusal(
        new DatabaseTimeoutError('The database did not confirm the call; the outcome is unknown.', {
          cause: error,
          reason: 'unconfirmed',
        }),
      );
    }
    // M139f V12-50: a connection lost under a statement is also outcome-unknown
    // (504), but no bound fired, so the log must not say one did.
    if (lost) {
      return keepRetryRefusal(
        new DatabaseTimeoutError(
          'The database connection closed before the call completed; the outcome is unknown.',
          { cause: error, reason: 'connection-lost' },
        ),
      );
    }
    return keepRetryRefusal(
      new DatabaseTimeoutError('The database did not answer within the driver call bound.', {
        cause: error,
      }),
    );
  }
  if (kind === 'conflict') {
    return new SerializationConflictError(
      'The database rejected the write because a concurrent transaction changed the same data.',
      { cause: error, reason: lock ? 'lock-timeout' : 'write-conflict' },
    );
  }
  if (kind === 'unavailable') {
    return keepRetryRefusal(
      new DatabaseUnavailableError(
        saturated
          ? 'The database connection pool had no free connection; nothing was sent.'
          : 'The database is temporarily unavailable or could not be reached.',
        { cause: error, reason: saturated ? 'pool-saturated' : 'unreachable' },
      ),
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

/** The service that opened each unit of work. */
const UNIT_OF_WORK_SERVICES = new WeakMap<object, IDatabaseService>();

/**
 * Reports the adapter whose data sources serve the repositories of `target`.
 *
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @param target - The service itself, or a unit of work
 * @param service - The service the caller was built with
 * @returns The adapter, or `undefined` when nothing guarantees it: an
 *   application's own service, a proxied one, an overridden `getRepository`,
 *   or a unit of work `service` did not open
 */
export function repositoryAdapterOf(
  target: object,
  service: IDatabaseService,
): { readonly type: DatabaseAdapterType; readonly adapter: IDatabaseAdapter } | undefined {
  if (service.getRepository !== DatabaseService.prototype.getRepository) return undefined;
  if (
    target !== service &&
    (UNIT_OF_WORK_SERVICES.get(target) !== service ||
      (target as IUnitOfWork).getRepository !== UnitOfWork.prototype.getRepository)
  ) {
    return undefined;
  }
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
 * duplicate key, conflict, foreign key, NOT NULL or CHECK verdict is the server's own refusal,
 * and the backends that detect it at commit (D1's atomic `batch()`, a Cosmos
 * transactional batch, the memory and Bigtable deferred writes) apply nothing
 * when they refuse. A MongoDB commit the server applied without meeting the
 * write concern, or interrupted, and a commit that answered an outcome-unknown
 * signal — a PostgreSQL class `08` code except `08001`/`08003`/`08004`, or a
 * Bigtable acknowledgement lost over gRPC `14`, or an unreachable host or network
 * during a read or write — are the unknown outcomes mapped
 * here: their `504` says exactly that.
 */
function verdictAtCommitOrOriginal(error: unknown, adapterType: DatabaseAdapterType): unknown {
  if (error instanceof TransactionRollbackOnlyError) return error;
  // Classify the raw driver error, then scrub it: a commit rejection can
  // carry a Drizzle statement's bound values just as a repository call can.
  const kind = classifyDriverError(error, adapterType);
  if (
    isUnconfirmedCall(error, adapterType, 'commit') ||
    (kind === 'unavailable' && commitConnectionUnavailable(error))
  ) {
    return classifiedOrOriginal(error, adapterType, undefined, 'commit');
  }
  if (
    !hasUnknownCommitResult(error) &&
    (kind === 'duplicate' ||
      kind === 'conflict' ||
      kind === 'foreign-key' ||
      kind === 'not-null' ||
      kind === 'check')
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
 * {@linkcode IDataSource}.
 *
 * @internal
 */
class InternalRepo<
  Entity,
  Id extends EntityKey = string,
  Create = Partial<Entity>,
> extends BaseRepository<Entity, Id, Create> {
  constructor(dataSource: IDataSource, adapterType: DatabaseAdapterType) {
    super(dataSource, adapterType);
  }
}

// ---------------------------------------------------------------------------
// DatabaseService
// ---------------------------------------------------------------------------

/**
 * The ambient state a nested `transaction()` call joins: the outer
 * call's unit of work, the isolation it was opened at, whether a nested
 * failure has marked the whole unit of work, and whether the outer call has
 * finished (commit, rollback or throw) — after which a `transaction()` call
 * from a callback the work scheduled opens its OWN transaction.
 *
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @since 0.14.1
 */
interface TxState {
  /** The outer call's unit of work, handed to every nested call. */
  uow: IUnitOfWork;
  /** The isolation the outer transaction was opened at, when one was asked for. */
  isolation: string | undefined;
  /** Set when a nested call failed: the outer call must roll back, not commit. */
  rollbackOnly: boolean;
  /**
   * Set the moment `work` settles — resolve OR reject — BEFORE the commit or
   * rollback runs, so a `transaction()` call that runs during or after the
   * finalization (a timer the work scheduled, a listener's continuation)
   * opens its OWN transaction instead of joining one that is ending.
   */
  done: boolean;
  /**
   * The settle listeners `ITransactionScope.onSettled` attached through the
   * registry, called with the transaction's outcome once the
   * commit or rollback has finished — `committed` true only on a successful
   * commit. A listener never reaches the transaction's caller: a failure it
   * throws or rejects is logged at `warn`, never rethrown, and never stops
   * the listeners after it.
   */
  settleListeners: TxSettleListener[];
}

/**
 * How a wrapped data source's five write members relate to the data-change
 * hook emit. Internal — not exported from the package barrel.
 *
 * - `outer` — the service-level repository: a watched entity's write runs
 *   through its own transaction, so the write and its listeners are atomic —
 *   and the write NEVER joins a transaction the caller already has open:
 *   inside an open transaction it is refused with
 *   {@linkcode OuterWriteInTransactionError} before any transaction opens,
 *   because the second transaction could wait on the
 *   first forever.
 * - `scoped` — a unit-of-work repository: the write runs inside the caller's
 *   transaction, and the event carries that transaction's SILENT scope.
 * - `silent` — the silent scope's repository: the write emits nothing. This
 *   is the recursion guard — a listener that writes to a watched entity
 *   through `event.scope` is not called again.
 *
 * @internal
 * @since 0.14.1
 */
type EmitMode =
  | { readonly kind: 'outer' }
  | {
      readonly kind: 'scoped';
      readonly scope: IOutboxWriteScope;
      /**
       * Marks the enclosing transaction's state rollback-only:
       * `emitChange` calls it when a listener rejects, BEFORE the rejection
       * is rethrown, so a work that catches the rejection and returns gets
       * `TransactionRollbackOnlyError` at commit instead of a commit over a
       * delivery that failed.
       */
      readonly markRollbackOnly: () => void;
    }
  | { readonly kind: 'silent' };

/**
 * One transaction's wrapped scoped data sources: the sources the unit
 * of work's repository factory built, plus the builder the outer write's emit
 * path uses for an entity the factory has not been asked for yet. Internal —
 * not exported from the package barrel.
 *
 * @internal
 * @since 0.14.1
 */
interface ScopedSourceRegistry {
  /**
   * Returns the wrapped scoped source for `entity` in THIS transaction,
   * building and recording it when the repository factory has not been asked
   * for that entity yet.
   *
   * @param entity - The entity name
   * @returns The wrapped scoped data source bound to this transaction
   */
  sourceFor(entity: string): IDataSource;
}

/**
 * Each unit of work's scoped-source registry, keyed by the unit of work.
 * Module-private like {@linkcode ADAPTER_TYPES}: the outer write's
 * emit path reads it through {@linkcode scopedDataSourceOf}, never by
 * reaching into `InternalRepo` privates.
 *
 * @internal
 * @since 0.14.1
 */
const SCOPED_SOURCES = new WeakMap<IUnitOfWork, ScopedSourceRegistry>();

/**
 * Reads the wrapped scoped data source a unit of work writes through:
 * the one its repository factory built for `entity`, or the one built now
 * when the factory has not been asked for that entity yet.
 *
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @param uow - The unit of work the write runs through
 * @param entity - The entity name
 * @returns The wrapped scoped data source bound to this unit of work's
 *   transaction
 * @throws {Error} When `uow` is not a unit of work this service built
 * @since 0.14.1
 */
export function scopedDataSourceOf(uow: IUnitOfWork, entity: string): IDataSource {
  const registry = SCOPED_SOURCES.get(uow);
  if (registry === undefined) {
    throw new Error('scopedDataSourceOf: the unit of work was not built by this database service.');
  }
  return registry.sourceFor(entity);
}

/**
 * Guards a scoped data source so every member call refuses once the
 * transaction's unit of work has ended (committed or rolled back), BEFORE
 * the underlying source is touched.
 *
 * A repository the unit of work handed out keeps a reference to its scoped
 * source, so a write it started but did not await — or one a callback
 * scheduled past the commit runs — would otherwise reach a transaction that
 * is over: on PostgreSQL the connection is back in the pool, inside someone
 * else's transaction. The guard wraps every member in one `get` trap, so a
 * source with extra members is guarded as completely as the contract ones.
 *
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @param source - The wrapped scoped data source to guard
 * @param isEnded - Reads the transaction's ended flag
 * @returns A data source that refuses every call once `isEnded()` is `true`
 * @since 0.14.1
 */
function guardEndedSource(source: IDataSource, isEnded: () => boolean): IDataSource {
  return new Proxy(source, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const call = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]): unknown => {
        if (isEnded()) {
          throw new Error(
            'The unit of work has ended: its transaction was committed or rolled back',
          );
        }
        return call.apply(target, args);
      };
    },
  });
}

/**
 * The fixed marker every encrypted field value carries on a data-change
 * event: an event must never carry the plaintext of an encrypted
 * field, and the marker must not reveal whether the stored value was set
 * or `null`.
 *
 * @internal
 * @since 0.14.1
 */
const ENCRYPTED_FIELD_MARKER = '[encrypted]';

/**
 * Masks the encrypted fields of one event row: a shallow copy whose
 * keys the entity's plan encrypts — and that the row actually carries — are
 * replaced by the fixed `ENCRYPTED_FIELD_MARKER` string. A key absent from
 * the row stays absent; a key stored as `null` is masked like any other, so
 * neither the value nor the null-versus-set distinction reaches a listener.
 * The row itself is never touched: the write's own caller still receives
 * plaintext.
 *
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @param plan - The entity's validated encryption plan
 * @param row - The event's `before` or `after` row
 * @returns A masked shallow copy of `row`
 * @since 0.14.1
 */
function maskEncryptedFields(
  plan: EntityEncryptionPlan,
  row: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const field of plan.fields.keys()) {
    // Only a key the row actually carries is replaced; a missing key stays
    // missing. `compileEncryptionPlans` refuses `__proto__` as a field name,
    // so the assignment below cannot touch the copy's prototype.
    if (Object.hasOwn(out, field)) out[field] = ENCRYPTED_FIELD_MARKER;
  }
  return out;
}

/**
 * Database service implementation wrapping an ORM adapter.
 *
 * @since 0.1.0
 */
export class DatabaseService implements IDatabaseService {
  private _closed = false;

  /**
   * The adapter key function entity names are matched through — the
   * adapter's `entityKey` bound to it, read once in the constructor, or the
   * identity when the adapter omits the member (exact-name matching). Field
   * encryption and data-change hooks both reach for it; per-tenant services
   * hold their own adapter's, so shared hooks match through the WRITING
   * service's key.
   */
  private readonly _entityKey: (entity: string) => string;

  /**
   * The ambient transaction context, created from the injected factory
   * only when the runtime provides one: `undefined` on a runtime without
   * `AsyncLocalStorage`, where a nested `transaction()` call cannot join its
   * caller and keeps opening its own transaction, as before.
   */
  private readonly _txContext: IAsyncContext<TxState> | undefined;

  /**
   * The context every Prisma and Drizzle transaction handle receives; only one
   * whose calls run one at a time uses it.
   */
  private readonly _callContext:
    Parameters<CallContextConsumer[typeof CALL_CONTEXT]>[0] | undefined;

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
    /** Factory that creates an IDataSource for a named entity (non-transactional). */
    private readonly _createDataSource: (entity: string) => IDataSource,
    /** The adapter type (used for unsupported-operation checks). */
    private readonly _adapterType: DatabaseAdapterType,
    /** Adapter-specific options for logging and tuning. */
    private readonly _options?: DatabaseAdapterOptions | undefined,
    /**
     * Optional logger for query logging, and for a settle-listener failure
     * — `warn` when the constructed logger carries one.
     */
    private readonly _logger?:
      | {
          debug(msg: string, meta?: Record<string, unknown>): void;
          warn?(msg: string, meta?: Record<string, unknown>): void;
        }
      | undefined,
    /** Monotonic clock — injected from `ctx.runtime.hrtime()`. NEVER `Date.now()`. */
    private readonly _now: () => number = (): number => {
      // Fallback for tests that do not inject; uses the global monotonic clock.
      return typeof performance !== 'undefined' ? performance.now() : 0;
    },
    /** Timer arm for the bounded reachability probe — injected from `ctx.runtime`. */
    private readonly _setTimer: (fn: () => void, ms: number) => unknown = defaultSetTimer,
    /** Timer clearance arm — injected from `ctx.runtime`. */
    private readonly _clearTimer: (handle: unknown) => void = defaultClearTimer,
    /**
     * Ambient-context factory, injected from `ctx.runtime.createAsyncContext`,
     * never detached from the runtime. When present, a
     * `transaction()` call running inside another one's work JOINS the outer
     * unit of work instead of opening its own transaction; when absent,
     * nested calls keep opening their own, as before.
     * @since 0.14.0
     */
    createAsyncContext?: (<T>() => IAsyncContext<T>) | undefined,
    /**
     * The data-change hook registry, which the plugin registers under
     * `CAPABILITIES.DATA_CHANGES`. When absent — a directly constructed
     * service — no write emits, and every member runs exactly as before.
     * @since 0.14.0
     */
    private readonly _hooks?: DataChangeHooks | undefined,
    /**
     * The compiled write-stamp layer, when the connection's options
     * carried `stamps`: the plugin builds it from the connection's own `stamps`
     * option with the runtime's wall clock: for the plugin instance, and for a
     * per-tenant service only from that tenant's own `databases(tenantId)`
     * options. When absent — the default — no write is
     * stamped, and every member runs exactly as before.
     * @since 0.14.0
     */
    private readonly _writeStamps?: WriteStamps | undefined,
  ) {
    if (_options != null && 'transactionTimeout' in Object(_options)) {
      throw new TypeError(
        "DatabaseService: 'transactionTimeout' was renamed to 'transactionTimeoutMs'.",
      );
    }
    ADAPTER_TYPES.set(this, { type: _adapterType, adapter: _adapter });
    // The adapter key every per-entity feature matches names through —
    // encryption plans and data-change subscriptions alike — read ONCE, so
    // one bound function serves both and an adapter without `entityKey`
    // falls back to exact-name matching (identity). No per-request read.
    // The same binding `indexPlansByEntityKey` used before the adapter
    // connected, so the refusal and the matching can never disagree.
    this._entityKey = entityKeyFunctionOf(_adapter);
    // One context per service, from the injected factory only. No
    // factory — a runtime without `AsyncLocalStorage` — means no context,
    // and every nested call then opens its own transaction.
    if (createAsyncContext !== undefined) {
      this._txContext = createAsyncContext<TxState>();
      this._callContext = createAsyncContext();
      // A live service's context joins the registry
      // `ITransactionScope.onSettled` reads — per-tenant services included,
      // since they are `DatabaseService` instances too.
      registerTransactionContext(this._txContext);
    }
    // The typed-query seam (M70j) is attached here rather than declared as a
    // computed-key method: a computed-key class member cannot be emitted under
    // `isolatedDeclarations` (TS9038) even with an explicit type, so the
    // symbol key is assigned through the structural provider cast and read
    // back structurally by `readDrizzleQueryHandle` — the runtime shape is
    // unchanged.
    (
      this as unknown as {
        [ENTITY_FIELD_RESOLVER]: (entity: string, name: string) => string;
      }
    )[ENTITY_FIELD_RESOLVER] = (entity, name) => {
      const source = this._createDataSource(entity) as IDataSource & {
        [FIELD_FOR_COLUMN]?: FieldForColumn;
      };
      const resolve = source[FIELD_FOR_COLUMN];
      if (resolve === undefined) return name;
      const field = resolve.call(source, name);
      if (field !== undefined) return field;
      const actualColumn = resolve.call(source, name, { ignoreCase: true });
      throw new TenantColumnUnresolvedError(
        entity,
        name,
        actualColumn === undefined ? undefined : { actualColumn },
      );
    };
    (
      this as unknown as {
        [TENANT_WRITE_CHECK]: (entity: string, tenantColumn: string) => WriteDataCheck;
      }
    )[TENANT_WRITE_CHECK] = (entity, tenantColumn) => {
      const source = this._createDataSource(entity) as IDataSource & {
        [OWN_COLUMNS_ONLY]?: WriteDataCheck;
      };
      const checkSpelling = spellingCheck(entity, fieldKeyOf(_adapter), [tenantColumn]);
      return (data) => {
        checkSpelling(Object.keys(data));
        source[OWN_COLUMNS_ONLY]?.(data);
      };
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
  getRepository<Entity, Id extends EntityKey = string, Create = Partial<Entity>>(
    entity: string,
  ): IRepository<Entity, Id, Create> {
    if (this._closed) {
      throw new Error('DatabaseService is closed');
    }
    const cached = this._repositories.get(entity);
    if (cached !== undefined) return cached as unknown as IRepository<Entity, Id, Create>;
    const source = this._createDataSource(entity);
    const repository = new InternalRepo<Entity, Id, Create>(
      // The outer scope — a watched entity's write through this
      // repository runs through its own transaction so the write and its
      // listeners are atomic, or is refused with
      // `OuterWriteInTransactionError` inside an open transaction.
      this.wrapDataSource(entity, source, { kind: 'outer' }),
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
    // A call running inside another one's work — the outer unit of work
    // is installed in the ambient context — JOINS it: the same uow, the same
    // transaction, and NO beginTransaction/commit/rollback of its own. The
    // `done` guard is what a callback the outer work SCHEDULED (a timer that
    // fires after `work` settled) reads: it opens its own transaction,
    // because the outer one is over.
    const ambient = this._txContext?.get();
    if (ambient !== undefined && !ambient.done) {
      if (options?.isolation !== undefined && options.isolation !== ambient.isolation) {
        // A nested call cannot change the outer transaction's isolation; the
        // refusal precedes the nested work — it never runs.
        throw new NestedTransactionOptionsError(ambient.isolation, options.isolation);
      }
      try {
        return await work(ambient.uow);
      } catch (error) {
        // The nested failure marks the WHOLE unit of work: if the outer work
        // catches the error and returns, the outer call rolls back and
        // refuses with TransactionRollbackOnlyError. The error itself stays
        // itself — the outer work decides what to do with it.
        ambient.rollbackOnly = true;
        throw error;
      }
    }
    return await this.openTransaction(work, options);
  }

  /**
   * Opens a NEW transaction — never joins an ambient one.
   * The public {@linkcode transaction} calls this only when no ambient
   * unit of work is joinable; `wrapDataSource`'s outer write path calls it
   * directly, so a watched entity's write through a `db.getRepository()`
   * repository runs in its OWN transaction outside any open unit of work
   * — and inside one it never reaches this method at all:
   * the outer-write guard refuses the write with {@linkcode OuterWriteInTransactionError}
   * first, because the second transaction could wait on the first forever. A
   * failed write the caller catches can never turn the caller's transaction
   * rollback-only.
   *
   * The new transaction installs its OWN unit of work in the ambient context
   * for its duration, so a listener's nested `transaction()` call joins IT.
   *
   * @param work - The transaction's work
   * @param options - Transaction options, carrying the isolation level
   * @returns The result of `work`
   * @since 0.14.0
   */
  private async openTransaction<T>(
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
    if (this._callContext !== undefined) {
      (txn as Partial<CallContextConsumer>)[CALL_CONTEXT]?.(this._callContext);
    }
    // Set the moment `work` settles — BEFORE the commit or rollback
    // below — and read by every scoped source's guard, so a data-source call
    // through a repository the unit of work handed out refuses instead of
    // reaching a transaction that is over.
    let ended = false;
    // The SILENT scope of THIS transaction — the scope a data-change
    // listener's own write runs through. Built once per outer transaction;
    // its writes emit nothing, so a listener that writes to a watched entity
    // through `event.scope` is not called again (the recursion guard).
    const scope: IOutboxWriteScope = {
      getRepository: (entity: string) =>
        new InternalRepo<unknown>(
          // The silent scope's sources carry the SAME
          // ended guard as the unit of work's scoped sources — a listener
          // that holds `event.scope` past the commit and writes through it
          // would otherwise reach a transaction that is over.
          guardEndedSource(
            this.wrapDataSource(
              entity,
              // The RAW transaction source carries the guard too,
              // so a write whose `before` read was still awaiting — or whose
              // encryption was — when the transaction ended refuses at the
              // next source call instead of reaching the ended transaction.
              guardEndedSource(txn.createDataSource(entity), () => ended),
              { kind: 'silent' },
            ),
            () => ended,
          ),
          this._adapterType,
        ),
    };
    // The wrapped scoped sources this unit of work's repository factory
    // builds, kept per transaction, so an outer write's emit path can run the
    // write through the transaction's OWN scoped source instead of a fresh
    // one. `sourceFor` extends it for an entity the factory has not been
    // asked for yet — the outer emit path's lookup. Each is guarded against
    // use after the transaction ends.
    const scopedSources = new Map<string, IDataSource>();
    const buildScopedSource = (entity: string): IDataSource => {
      const scopedDs = guardEndedSource(
        this.wrapDataSource(
          entity,
          // The raw source is guarded like the silent scope's —
          // the wrapper-level guard below checks only when a write member is
          // ENTERED, but the member awaits the `before` read (and an
          // encrypted entity awaits its encryption) after that, and the
          // transaction can end inside the await.
          guardEndedSource(txn.createDataSource(entity), () => ended),
          {
            kind: 'scoped',
            scope,
            // A listener rejection the work catches must not let
            // the transaction commit — `emitChange` marks the state
            // rollback-only before rethrowing, and the commit below refuses
            // with `TransactionRollbackOnlyError`, as a nested failure does.
            markRollbackOnly: (): void => {
              state.rollbackOnly = true;
            },
          },
        ),
        () => ended,
      );
      scopedSources.set(entity, scopedDs);
      return scopedDs;
    };
    const registry: ScopedSourceRegistry = {
      sourceFor: (entity: string): IDataSource =>
        scopedSources.get(entity) ?? buildScopedSource(entity),
    };
    const uow = new UnitOfWork(
      txn,
      (entity: string) => new InternalRepo<unknown>(buildScopedSource(entity), this._adapterType),
      this._adapterType,
    );
    SCOPED_SOURCES.set(uow, registry);
    UNIT_OF_WORK_SERVICES.set(uow, this);
    // The unit of work a nested call joins, installed in the ambient
    // context for the duration of `work` and everything it schedules.
    const state: TxState = {
      uow,
      isolation: options?.isolation,
      rollbackOnly: false,
      done: false,
      settleListeners: [],
    };
    let result: T;
    try {
      try {
        result =
          this._txContext === undefined
            ? await work(uow)
            : await this._txContext.run(state, () => work(uow));
      } finally {
        // The ambient state leaves the joinable state, and the
        // unit of work ends, the moment `work` settles — resolve OR reject —
        // BEFORE the commit or rollback runs. A `transaction()` call that
        // runs during the finalization opens its OWN transaction, and a write
        // through the unit of work is refused instead of reaching a
        // transaction that is over: on PostgreSQL the connection would be
        // back in the pool, inside someone else's transaction.
        state.done = true;
        ended = true;
        markUnitOfWorkEnded(uow);
        UNIT_OF_WORK_SERVICES.delete(uow);
      }
    } catch (error) {
      // The primary operation error determines the client response. A lost
      // connection commonly makes rollback fail too; that secondary failure
      // must not replace the classified cause.
      await txn.rollback().catch(() => {});
      // The rollback has finished — the settle listeners are owed
      // the outcome (`false`: the work threw) before the caller sees it.
      this.notifySettled(state, false);
      // Native database handles cross this boundary too. Only the thrown
      // driver's own database-specific signals grant classification; a foreign
      // call or an application's wrapped cause still reaches its caller as itself.
      throw classifiedOrOriginal(error, this._adapterType, undefined, 'transaction-work');
    }
    if (state.rollbackOnly) {
      // A nested call failed and the outer work caught it and returned:
      // the transaction is rolled back rather than committed, and the refusal
      // reaches the caller as itself — a programmer error, not a driver
      // condition — so it is never classified nor scrubbed.
      await txn.rollback().catch(() => {});
      this.notifySettled(state, false);
      throw new TransactionRollbackOnlyError();
    }
    try {
      await txn.commit();
      // The commit has finished — the settle listeners are owed
      // the outcome (`true`: committed) before the result reaches the caller.
      this.notifySettled(state, true);
      return result;
    } catch (error) {
      // A commit rejection can mean the server applied the write before its
      // acknowledgement was lost. Its outcome is unknown, so never advertise
      // the retry-safe contract reserved for definitely rejected operations.
      await txn.rollback().catch(() => {});
      this.notifySettled(state, false);
      throw verdictAtCommitOrOriginal(error, this._adapterType);
    }
  }

  /**
   * Calls one finished transaction's settle listeners — the ones
   * `ITransactionScope.onSettled` attached through the registry — with the
   * transaction's outcome: `committed` true only on a successful commit.
   * Runs AFTER the commit or rollback has finished, so a listener that
   * starts its own transaction (a deferred cache write or refresh) opens a
   * FRESH one instead of joining one that is over.
   *
   * A listener that throws or rejects is reported at `warn` and skipped:
   * its failure never reaches the transaction's caller and never stops the
   * listeners after it. Each call is detached through `Promise.resolve()`,
   * which turns a synchronous throw into a rejection the same way a
   * rejected promise is reported — one path, no listener ever escapes.
   *
   * @param state - The settled transaction's state
   * @param committed - Whether the transaction committed
   */
  private notifySettled(state: TxState, committed: boolean): void {
    for (const listener of state.settleListeners) {
      void Promise.resolve()
        .then((): void | Promise<void> => listener(committed))
        .catch((error: unknown): void => {
          this.logSettleListenerFailure(error);
        });
    }
  }

  /**
   * Reports one settle-listener failure through the service's
   * logger seam, describing the error rather than echoing it. A logger that
   * throws must not turn the reported failure into a failure of the
   * transaction's own caller, so the warning itself is guarded.
   *
   * @param error - The listener's failure
   */
  private logSettleListenerFailure(error: unknown): void {
    try {
      this._logger?.warn?.(
        'A transaction settle listener failed; the settled transaction is unaffected',
        { error: describeError(error) },
      );
    } catch {
      // The logger threw: there is no other channel to report through, and
      // the transaction's caller must not see this either.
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
    // The closed service leaves the registry — `onSettled` must
    // never attach a waiter to a context whose service is gone. A double
    // close returns above, so the removal happens exactly once.
    if (this._txContext !== undefined) {
      unregisterTransactionContext(this._txContext);
    }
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
   * The five write members also carry the data-change emit, keyed on
   * `emit` and on whether the hook registry watches `entity` — matched
   * through the service's ADAPTER KEY, so every name the adapter sends to
   * one table reaches the same subscriptions: `outer` runs a
   * watched entity's write through its own transaction (write and listeners
   * atomic) — refused with {@linkcode OuterWriteInTransactionError} when the
   * caller already has a joinable transaction open — `scoped` emits
   * inside the caller's transaction with the transaction's SILENT scope on
   * the event, and `silent` emits nothing. When no subscription watches the
   * entity, the current code runs unchanged — no extra read and no extra
   * transaction.
   *
   * The encryption plan is looked up by the same adapter key, against the
   * keyed index `indexPlansByEntityKey` built once, in
   * `constructDatabaseService`, before the adapter connects: the plan per
   * TABLE, not
   * per spelling. `plan.entity` stays the configured name — the name the
   * cipher binds into its associated data and blind index — so a row
   * written through one spelling decrypts when read through another.
   *
   * Every emit goes through the one `emitChange` arrow below, so
   * on an entity with an encryption plan the `before` and `after` rows
   * each event carries are masked — every encrypted field present in a row
   * is replaced by the fixed string `'[encrypted]'` — before any listener
   * sees them: automatic audit records exactly these rows and must never
   * store their plaintext. The write's own return value never passes through
   * the arrow and keeps the plaintext for its caller.
   *
   * @param entity - Entity name
   * @param raw - Underlying data source
   * @param emit - How this source's writes relate to the data-change emit
   * @returns Wrapped data source
   */
  private wrapDataSource(entity: string, raw: IDataSource, emit: EmitMode): IDataSource {
    const encryption = FIELD_ENCRYPTION.get(this);
    // The keyed plan index (built once by `indexPlansByEntityKey`, in
    // `constructDatabaseService`, before the adapter connects) decides by
    // the adapter's key for the name the CALLER wrote; `plan.entity` stays
    // the configured name, which the cipher binds into its associated data.
    const plan =
      encryption === undefined ? undefined : PLANS_BY_KEY.get(this)?.get(this._entityKey(entity));
    const ds =
      plan === undefined || encryption === undefined
        ? raw
        : encryptingDataSource(plan, raw, encryption.cipher, fieldKeyOf(this._adapter), {
            adapter: this._adapter,
            entity,
          });
    const enabled = this._options?.logQueries === true && this._logger !== undefined;
    const logger = this._logger;
    const now = this._now;
    const adapterType = this._adapterType;
    // The hook registry, an arrow that reaches this service's
    // `transaction()` from the members below, and this service's key
    // function. The members are object-literal
    // methods, so their `this` is the wrapper — the arrow captures the
    // service lexically instead of aliasing `this` into a local. All are
    // read PER WRITE: `getRepository` caches this wrapper for the service's
    // lifetime, so a subscription added after it was built must still be seen.
    const hooks = this._hooks;
    // The compiled write-stamp layer, read like the hook registry
    // below — the members call `stampWriteData` at the point the write
    // reaches `runWrite`, AFTER the watched-entity redirect, so a redirected
    // outer write is stamped once, on its scoped re-entry.
    const writeStamps = this._writeStamps;
    const entityKey = this._entityKey;
    const checkStampNames = spellingCheck(
      entity,
      fieldKeyOf(this._adapter),
      stampedNames(writeStamps, entity),
    );
    /**
     * Checks the data of a write and copies its own fields, so a caller that
     * changes its object during the write changes nothing that was checked.
     */
    const checkedCopy = (
      data: Partial<Record<string, unknown>>,
    ): Partial<Record<string, unknown>> => {
      checkWriteData(data);
      const copy = { ...data };
      checkStampNames(Object.keys(copy));
      return copy;
    };
    // The outer write path opens its OWN transaction — it calls
    // `openTransaction`, never the public `transaction()`, which would JOIN an
    // ambient unit of work. When the caller already has
    // a joinable transaction open on THIS service, that second transaction can
    // wait on the first forever — the memory adapter's serializable slot
    // hangs, PostgreSQL waits on a pool connection or a row lock — so the
    // write is refused with `OuterWriteInTransactionError` BEFORE
    // `openTransaction` runs: nothing touches the adapter, and the caller's
    // transaction is untouched, because the refused write never joined it
    // (catching the refusal does not make it rollback-only). The entity is
    // already in scope in this closure, and this one arrow is where the check
    // lives: every outer write member — create, update, delete, updateWhere,
    // deleteWhere, and the versioned writes through them — calls it.
    const runInTransaction = <T>(work: (uow: IUnitOfWork) => Promise<T>): Promise<T> => {
      const ambient = this._txContext?.get();
      if (ambient !== undefined && !ambient.done) {
        throw new OuterWriteInTransactionError(entity);
      }
      return this.openTransaction(work);
    };

    /**
     * One write through the classified, logged path — the single
     * implementation every emit mode shares. The emit itself stays OUTSIDE
     * this helper, so a listener rejection is never mistaken for a driver
     * condition.
     */
    const runWrite = async <T>(operation: string, write: () => Promise<T>): Promise<T> => {
      const start = now();
      try {
        const result = await write();
        if (enabled && logger !== undefined) {
          logger.debug(`[${entity}] ${operation}`, {
            operation,
            durationMs: now() - start,
          });
        }
        return result;
      } catch (error) {
        throw classifiedOrOriginal(error, adapterType, entity);
      }
    };

    /**
     * One read through the classified, logged path —
     * the `before` row reads below used to call the raw source directly and
     * bypassed the classification every other data-source operation gets, so
     * a driver error from them reached the caller unclassified.
     */
    const runRead = async <T>(operation: string, read: () => Promise<T>): Promise<T> => {
      const start = now();
      try {
        const result = await read();
        if (enabled && logger !== undefined) {
          logger.debug(`[${entity}] ${operation}`, {
            operation,
            durationMs: now() - start,
          });
        }
        return result;
      } catch (error) {
        throw classifiedOrOriginal(error, adapterType, entity);
      }
    };

    // The ONE emit path of this wrapper. Every write event goes through
    // here, so on an entity with an encryption plan the rows the event
    // carries are masked before any listener sees them — audit recording
    // stores exactly these rows. The caller-built event and the write's own
    // return value are left as they are: the masked rows are copies, and the
    // value the write hands back to its caller keeps its plaintext.
    const emitChange = async (event: DataChangeEvent): Promise<void> => {
      // Every caller checks `hooks !== undefined` before calling; this guard
      // is the closure's own narrowing, not a path any write takes.
      if (hooks === undefined) return;
      const masked: DataChangeEvent =
        plan === undefined
          ? event
          : {
              ...event,
              ...(event.before === undefined || event.before === null
                ? {}
                : { before: maskEncryptedFields(plan, event.before) }),
              ...(event.after === undefined
                ? {}
                : { after: maskEncryptedFields(plan, event.after) }),
            };
      try {
        await hooks.emit(masked, entityKey);
      } catch (error) {
        // A rejected delivery marks the ENCLOSING transaction
        // rollback-only before the rejection is rethrown. A work that catches
        // the rejection and returns normally used to commit over the failed
        // delivery; now its commit refuses with
        // `TransactionRollbackOnlyError` — the same rule a nested failure
        // already follows — so "a listener rejection rolls the write back"
        // holds whether or not the work catches it. An uncaught rejection
        // reaches this same state through the transaction's own catch below,
        // and a write outside a transaction has no enclosing state to mark:
        // its caller sees the rejection either way.
        if (emit.kind === 'scoped') emit.markRollbackOnly();
        throw error;
      }
    };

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
      // an object literal satisfies `IDataSource` with each optional member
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
              // A class instance is no payload here; the adapter refuses it.
              const copy = checkedCopy(data);
              if (isPlainObject(data)) data = copy;
              // An outer write on a watched entity runs through its own
              // transaction — or is refused with `OuterWriteInTransactionError`
              // inside an open transaction — so the write and its
              // listeners are atomic. A custom adapter's transaction source may
              // lack conditional writes; it gets the same named refusal the
              // repository gives, never a raw TypeError.
              if (
                hooks !== undefined &&
                emit.kind === 'outer' &&
                hooks.watches(entity, entityKey)
              ) {
                return await runInTransaction(
                  async (uow): Promise<Record<string, unknown> | null> => {
                    const source = scopedDataSourceOf(uow, entity);
                    if (source.updateWhere === undefined) {
                      throw new UnsupportedQueryFeatureError(
                        'conditional-write',
                        adapterType,
                        'The transaction-scoped data source lacks updateWhere, so the conditional write cannot run inside the transaction.',
                      );
                    }
                    return await source.updateWhere(id, where, data);
                  },
                );
              }
              const wantBefore =
                hooks !== undefined &&
                emit.kind === 'scoped' &&
                hooks.wantsBefore(entity, entityKey);
              const before = wantBefore ? await runRead('findById', () => ds.findById(id)) : null;
              // The stamp runs where the write reaches `runWrite`,
              // after the redirect above — the scoped re-entry stamps, and a
              // conditional write stamps like every update.
              const stamped = stampWriteData(writeStamps, entity, 'update', data);
              const result = await runWrite('updateWhere', () =>
                updateWhereImpl(id, where, stamped),
              );
              // A precondition that matched nothing changed nothing —
              // no emit. The emit sits outside `runWrite`, so a listener
              // rejection propagates unchanged and rolls the transaction back.
              if (
                result !== null &&
                hooks !== undefined &&
                emit.kind === 'scoped' &&
                hooks.watches(entity, entityKey)
              ) {
                await emitChange({
                  entity,
                  operation: 'update',
                  id,
                  ...(wantBefore ? { before } : {}),
                  after: result,
                  scope: emit.scope,
                });
              }
              return result;
            },
          }),
      ...(deleteWhereImpl === undefined
        ? {}
        : {
            async deleteWhere(id, where) {
              if (
                hooks !== undefined &&
                emit.kind === 'outer' &&
                hooks.watches(entity, entityKey)
              ) {
                return await runInTransaction(async (uow): Promise<boolean> => {
                  const source = scopedDataSourceOf(uow, entity);
                  if (source.deleteWhere === undefined) {
                    throw new UnsupportedQueryFeatureError(
                      'conditional-write',
                      adapterType,
                      'The transaction-scoped data source lacks deleteWhere, so the conditional delete cannot run inside the transaction.',
                    );
                  }
                  return await source.deleteWhere(id, where);
                });
              }
              const wantBefore =
                hooks !== undefined &&
                emit.kind === 'scoped' &&
                hooks.wantsBefore(entity, entityKey);
              const before = wantBefore ? await runRead('findById', () => ds.findById(id)) : null;
              const result = await runWrite('deleteWhere', () => deleteWhereImpl(id, where));
              // A failed precondition deleted nothing — no emit.
              if (
                result !== false &&
                hooks !== undefined &&
                emit.kind === 'scoped' &&
                hooks.watches(entity, entityKey)
              ) {
                await emitChange({
                  entity,
                  operation: 'delete',
                  id,
                  ...(wantBefore ? { before } : {}),
                  scope: emit.scope,
                });
              }
              return result;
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
        data = checkedCopy(data);
        // An outer write on a watched entity runs through its own
        // transaction — or is refused with `OuterWriteInTransactionError`
        // inside an open transaction — so the write and its listeners
        // are atomic.
        if (hooks !== undefined && emit.kind === 'outer' && hooks.watches(entity, entityKey)) {
          return await runInTransaction(async (uow): Promise<Record<string, unknown>> =>
            (await scopedDataSourceOf(uow, entity)).create(data),
          );
        }
        // The stamp runs where the write reaches `runWrite` —
        // AFTER the redirect above, so a watched entity's outer write is
        // stamped exactly once, on its scoped re-entry.
        const stamped = stampWriteData(writeStamps, entity, 'create', data);
        const result = await runWrite('create', () => ds.create(stamped));
        if (hooks !== undefined && emit.kind === 'scoped' && hooks.watches(entity, entityKey)) {
          const key = result['id'];
          await emitChange({
            entity,
            operation: 'create',
            // On `create` the event carries the created row's `id`
            // field when it is a string or number, and nothing otherwise.
            ...(typeof key === 'string' || typeof key === 'number' ? { id: key } : {}),
            after: result,
            scope: emit.scope,
          });
        }
        return result;
      },
      async update(id, data) {
        data = checkedCopy(data);
        if (hooks !== undefined && emit.kind === 'outer' && hooks.watches(entity, entityKey)) {
          return await runInTransaction(async (uow): Promise<Record<string, unknown>> =>
            (await scopedDataSourceOf(uow, entity)).update(id, data),
          );
        }
        const wantBefore =
          hooks !== undefined && emit.kind === 'scoped' && hooks.wantsBefore(entity, entityKey);
        const before = wantBefore ? await runRead('findById', () => ds.findById(id)) : null;
        // The stamp runs where the write reaches `runWrite`,
        // after the redirect above — a unit-of-work write stamps through the
        // scoped source's own member, exactly like this one.
        const stamped = stampWriteData(writeStamps, entity, 'update', data);
        const result = await runWrite('update', () => ds.update(id, stamped));
        if (hooks !== undefined && emit.kind === 'scoped' && hooks.watches(entity, entityKey)) {
          await emitChange({
            entity,
            operation: 'update',
            id,
            ...(wantBefore ? { before } : {}),
            after: result,
            scope: emit.scope,
          });
        }
        return result;
      },
      async delete(id) {
        if (hooks !== undefined && emit.kind === 'outer' && hooks.watches(entity, entityKey)) {
          return await runInTransaction(async (uow): Promise<boolean> =>
            (await scopedDataSourceOf(uow, entity)).delete(id),
          );
        }
        const wantBefore =
          hooks !== undefined && emit.kind === 'scoped' && hooks.wantsBefore(entity, entityKey);
        const before = wantBefore ? await runRead('findById', () => ds.findById(id)) : null;
        const result = await runWrite('delete', () => ds.delete(id));
        // A delete that matched no row changed nothing — no emit. The
        // event carries no `after`: the row the write removed is not returned.
        if (
          result !== false &&
          hooks !== undefined &&
          emit.kind === 'scoped' &&
          hooks.watches(entity, entityKey)
        ) {
          await emitChange({
            entity,
            operation: 'delete',
            id,
            ...(wantBefore ? { before } : {}),
            scope: emit.scope,
          });
        }
        return result;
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
 * Creates a {@linkcode IDataSource} backed by a {@linkcode MemoryAdapter}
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
): IDataSource {
  return adapter.createDataSource(entity, primaryKey);
}
