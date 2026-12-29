/**
 * Errors the database plugin throws, exported so consumers can branch on them
 * with `instanceof` rather than matching message text.
 *
 * Five of them additionally carry an `HttpStatusHint` from `@setu-ts/common`,
 * so `errorHandler` answers a safe, permanent refusal `501 Not Implemented`
 * with a caller-safe sentence instead of a masked `500` (M89b, X19-1):
 * {@linkcode UnsupportedIsolationLevelError}, {@linkcode UnsupportedFilterOperatorError} and
 * {@linkcode UnsupportedRawQueryError} always, and
 * {@linkcode UnsupportedMigrationError}, and
 * {@linkcode UnsupportedQueryFeatureError} for the `feature` values in
 * `QUERY_SHAPE_FEATURES` — that class is shared by caller-caused query
 * refusals AND by configuration refusals, so branding it unconditionally
 * turned a misconfigured deployment into a caller-facing `501`.
 *
 * The classified driver conditions carry hints too, each with a Problem
 * Details type from `DATABASE_PROBLEM_TYPES` (see `docs/problem-types.md`):
 * {@linkcode SerializationConflictError} (`409`), {@linkcode DatabaseUnavailableError}
 * (`503`) and {@linkcode DatabaseTimeoutError} (`504`), which are transient,
 * and {@linkcode ForeignKeyViolationError} (`409`), {@linkcode CheckConstraintViolationError}
 * and {@linkcode NotNullViolationError} (both `400`), which the caller fixes by changing
 * the input. They wrap the original driver error as `cause`, produced by
 * `classifyDriverError` (`errors/classify.ts`) at `DatabaseService`'s
 * interception sites. {@linkcode VersionConflictError} (`409`) comes from a
 * versioned write's own precondition.
 *
 * The pre-existing transaction/concurrency scope errors are deliberately NOT
 * branded: they may legitimately quote backend state, and they keep the
 * masked `500` that stops a driver diagnostic reaching a caller (X12-3).
 *
 * The served `detail` is composed from this package's own fields or a fixed
 * framework sentence, never from the `message`, which is the operator-facing
 * diagnostic. That is what makes the masking exemption safe rather than a
 * widening.
 *
 * @module
 */
import { describeValueKind, withHttpStatusHint, DATABASE_PROBLEM_TYPES } from '@setu-ts/common';
import { renderDiagnosticName } from './errors/diagnostic-name.ts';

/**
 * An isolation level as a refusal shows it: text as given, any other value by
 * its kind only.
 */
function shownLevel(level: unknown): string {
  return typeof level === 'string' ? `'${level}'` : describeValueKind(level);
}

/** Portable refusal, shared with D1. @since 0.11.0 */
export { UnknownPayloadFieldError } from '@setu-ts/common';

/**
 * The status every caller-safe refusal in this module is answered with.
 *
 * One constant rather than repeated literals keeps every permanent
 * not-implemented response consistent.
 */
const NOT_IMPLEMENTED = { status: 501, title: 'Not Implemented' } as const;

/**
 * Thrown when a database adapter cannot honour a requested transaction
 * isolation level.
 *
 * @since 0.5.0
 */
export class UnsupportedIsolationLevelError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'UnsupportedIsolationLevelError';

  /** Creates a named, caller-safe isolation refusal. */
  constructor(
    readonly adapter: string,
    readonly level: string,
  ) {
    const shown = shownLevel(level);
    super(`The '${adapter}' database adapter does not support ${shown} transaction isolation.`);
    withHttpStatusHint(this, {
      ...NOT_IMPLEMENTED,
      detail: `Transaction isolation ${shown} is not supported by the '${adapter}' database adapter.`,
    });
  }
}

/**
 * A transaction could only roll back after its work returned. What its
 * repository calls wrote is rolled back; the transactions guide names what a
 * rollback on MySQL does not cover.
 *
 * `reason` names which failure ended it:
 *
 * - `'nested-failure'`: a nested `transaction()` call failed, and the outer
 *   work caught the error and returned.
 * - `'failed-statement'` (since 0.15.0): a failed statement on PostgreSQL or
 *   CockroachDB, or a deadlock or full lock table on MySQL, ended the transaction, also when the
 *   work caught the error. Later repository calls in a MySQL transaction throw
 *   this too.
 *
 * The error stays a masked server failure. Let the database error leave the
 * callback. On PostgreSQL and CockroachDB you can also run a savepoint through
 * the native handle; a check before the write avoids most failures, but not one
 * another transaction causes in between.
 * @example
 * if (error instanceof TransactionRollbackOnlyError && error.reason === 'failed-statement') {
 *   reportAbortedTransaction();
 * }
 * @since 0.14.1
 */
export class TransactionRollbackOnlyError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'TransactionRollbackOnlyError';

  /**
   * @param reason - `'nested-failure'` for a failed nested call the outer work
   *   caught; `'failed-statement'` for a statement that left the transaction
   *   aborted (since 0.15.0)
   */
  constructor(readonly reason: 'nested-failure' | 'failed-statement' = 'nested-failure') {
    super(
      reason === 'failed-statement'
        ? 'The transaction was rolled back because a database statement failed and left it aborted.'
        : 'The transaction was rolled back because a nested transaction() call failed; the outer work caught the error and returned.',
    );
  }
}

/**
 * Thrown by {@linkcode IDatabaseService.transaction} when a nested call asks
 * for an isolation level the outer transaction is not running at. A nested
 * call JOINS the outer transaction — it never opens one of its own — so it
 * cannot change the outer transaction's isolation; the request is refused
 * before the nested work runs.
 *
 * A programmer error like {@linkcode TransactionRollbackOnlyError}, it
 * deliberately carries NO `HttpStatusHint`: it stays a masked `500` (X12-3),
 * never a caller-facing status.
 *
 * @since 0.14.1
 */
export class NestedTransactionOptionsError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'NestedTransactionOptionsError';

  /**
   * Creates the error, naming both isolation levels (`'default'` for the
   * outer transaction's absent level).
   *
   * @param outer - The outer transaction's isolation level, or `undefined`
   *   for the adapter default
   * @param inner - The nested call's requested isolation level
   */
  constructor(
    readonly outer: string | undefined,
    readonly inner: string,
  ) {
    super(
      `A nested transaction() call asked for isolation ${shownLevel(inner)} inside an outer transaction running at '${outer ?? 'default'}'; a nested call joins the outer transaction and cannot change its isolation.`,
    );
  }
}

/**
 * Thrown by the tenant data store when one unit of work is asked to
 * serve a second tenant's schema: the transaction is already bound to the
 * first tenant's schema through `SET LOCAL search_path`, and serving the
 * second would read (or write) the wrong tenant's rows. The refused operation
 * runs nothing.
 *
 * A programmer error like {@linkcode TransactionRollbackOnlyError}, it
 * deliberately carries NO `HttpStatusHint`: it stays a masked `500` (X12-3).
 * Both schema names have passed the identifier grammar before they are bound,
 * so the message may name them.
 *
 * @since 0.14.1
 */
export class TenantSchemaConflictError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'TenantSchemaConflictError';

  /** The schema the unit of work is already bound to. */
  readonly bound: string;

  /** The schema the refused operation asked for. */
  readonly requested: string;

  /**
   * Creates the error, naming both schemas.
   *
   * @param bound - The schema the unit of work was already bound to
   * @param requested - The schema the refused operation resolved to
   */
  constructor(bound: string, requested: string) {
    super(
      `The unit of work is already bound to schema '${bound}'; it cannot also serve schema '${requested}'. One transaction serves one tenant's schema.`,
    );
    this.bound = bound;
    this.requested = requested;
  }
}

/**
 * Thrown by the tenant data store for a tenant id that is not well-formed text
 * (since 0.15.0): a database driver stores U+FFFD for an unpaired surrogate, so
 * the id would name another tenant's rows. No database call is made.
 *
 * Also thrown by `TenantDatabases` when a tenant id
 * does not match the tenant-id grammar `^[A-Za-z0-9_-]{1,128}$`: the id is the
 * key the application builds a database from, and one carrying a query
 * fragment, a path separator or a space is an injection attempt, not a
 * tenant. The refusal runs BEFORE `databases(tenantId)` — no build, no entry,
 * no LRU slot, no `onClose` call — and the message names the grammar and NEVER
 * contains the refused id.
 *
 * A caller-caused refusal like `EntityNotFoundError`, it carries an
 * `HttpStatusHint` of `404 Not Found` — the same status the registry answers
 * `Unknown Tenant` with by default (`unknownTenantStatus` is configurable; this
 * error is always `404`): an id outside the grammar can never name a tenant, so
 * it is answered the way an unknown tenant is. Unlike `EntityNotFoundError` it carries NO
 * Problem Details type: `DATABASE_PROBLEM_TYPES` has no 404 row, and the one
 * sibling 404 sets none either.
 *
 * @since 0.14.1
 */
export class TenantIdRefusedError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'TenantIdRefusedError';

  /**
   * Creates the error, naming the rule the refused id failed (the grammar, or
   * well-formed text) and never the id itself.
   *
   * @param grammar - The tenant-id grammar the check tests against, as the
   *   regular expression source the refusal names. Without it, the id was not
   *   well-formed text (since 0.15.0)
   */
  constructor(grammar?: string) {
    super(
      grammar === undefined
        ? 'DatabaseTenantDataStore: the tenant id must be well-formed text; it holds an unpaired surrogate'
        : `TenantDatabases: the tenant id must be a string matching ${grammar}; an id is letters, digits, underscores and hyphens, 1 to 128 characters`,
    );
    withHttpStatusHint(this, {
      status: 404,
      title: 'Not Found',
      detail: 'The tenant does not exist.',
    });
  }
}

/**
 * Thrown by `wrapDataSource`'s outer write path when
 * a write to a WATCHED entity through a `db.getRepository()` repository runs
 * while the same `DatabaseService` has a joinable transaction open in the
 * ambient context: the outer write would open a SECOND transaction that can
 * wait on the first forever — the memory adapter's serializable slot hangs,
 * PostgreSQL waits on a pool connection or a row lock — so it is refused
 * BEFORE any transaction opens. Nothing touches the adapter, and the
 * caller's transaction is untouched: the refused write never joined it, so
 * catching the refusal does not make it rollback-only. Writes through
 * `uow.getRepository()` and through a listener's `event.scope` are unaffected,
 * as are unwatched entities.
 *
 * The refusal reads the service's ambient context, which exists only when the
 * runtime provides `createAsyncContext`: on a runtime without the member
 * nothing is refused, and the second transaction can still wait on the first.
 *
 * A programmer error like {@linkcode NestedTransactionOptionsError}, it
 * deliberately carries NO `HttpStatusHint`: it stays a masked `500` (X12-3),
 * never a caller-facing status.
 *
 * @since 0.14.1
 */
export class OuterWriteInTransactionError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'OuterWriteInTransactionError';

  /** The watched entity the refused write targeted. */
  readonly entity: string;

  /**
   * Creates the error, naming the entity and pointing at the unit of work.
   *
   * @param entity - The watched entity the refused write targeted
   */
  constructor(entity: string) {
    super(
      `A write to the watched entity '${entity}' through db.getRepository() ran inside an open transaction; use uow.getRepository() inside the transaction, or write after it`,
    );
    this.entity = entity;
  }
}

/**
 * The {@linkcode UnsupportedQueryFeatureError} `feature` values that name a
 * condition the **caller** caused, and are therefore answered `501` rather
 * than a masked `500`.
 *
 * This class is shared by two kinds of refusal, which is why the brand is not
 * unconditional (M89b code review, Qodo finding 3). A caller-caused refusal
 * describes the query or payload the application just sent — its sort, its
 * pagination capability, its key, a value the backend cannot represent — and `501` is honest:
 * the backend does not implement what was asked for, permanently.
 *
 * The values deliberately absent describe the **deployment**, not the request:
 *
 * - `'mapping'` — the application's own `tables`/`entities` configuration
 *   (a blank column family, an unusable qualifier). Measured: before this
 *   allowlist a blank `columnFamily` answered every request
 *   `501 "Query feature 'mapping' is not supported by the 'bigtable' database
 *   adapter."` — which is a lie twice over, since the deployment is
 *   misconfigured and no query feature is missing.
 * - `'endpoint'` — a malformed endpoint URL, and the refusal of a plaintext
 *   HTTP endpoint to a remote host. Both are raised from the client loader at
 *   `connect()`, so they fail `app.start()` and cannot reach a response at
 *   all; they are listed here so the split reads completely.
 * - `'date-encoding'` — an attribute missing from the `dateAttributes`
 *   declaration: configuration, surfaced by a query.
 * - `'transaction'` — a duplicate key or an over-limit batch in the caller's
 *   own buffer. Kept unbranded so that NO transaction-scope condition is
 *   branded, matching the three dedicated scope-error classes below.
 *
 * **An unlisted value is NOT branded**, and that default is the point: a
 * feature name added later keeps the masked `500` it has today until someone
 * decides otherwise, so a mistake here can never invent a caller-facing status
 * for an internal fault. Un-branding is never a regression; branding is.
 */
/**
 * The caller-input refusal of a conditional write, answered `400` rather than
 * the `501` of an unsupported query shape (M128 audit L2).
 */
const WRITE_PRECONDITION = 'write-precondition';

const QUERY_SHAPE_FEATURES: ReadonlySet<string> = new Set([
  'attribute-value',
  'composite-key',
  'cursor-pagination',
  'conditional-write',
  'key',
  'nested-path',
  'offset',
  // BOTH spellings, deliberately: the DynamoDB adapter throws `'orderBy'`
  // (`dynamo-access-path.ts`) while the Bigtable one throws `'order-by'`
  // (`bigtable-scan.ts`). That inconsistency predates this milestone and is
  // NOT normalised here — `feature` is a released field a consumer may branch
  // on — but listing only one spelling silently drops the other back to a
  // masked 500. An enumeration that missed `'orderBy'` is exactly how the
  // first draft of this list shipped, caught by the Dynamo integration test.
  'order-by',
  'orderBy',
  'row-key',
  'update',
]);

/**
 * Thrown at translation time when a filter operator cannot be honoured by the
 * active backend **with the connector in use**.
 *
 * The current case is the Prisma adapter's `contains` on SQLite: Prisma emits
 * no `ESCAPE` clause and SQLite defines no default escape character, so a
 * literal substring match is not expressible through Prisma's filter API there.
 * Returning wrong rows quietly is the defect; returning a named error is the
 * repair. The error names the operator, the connector, and the adapters that
 * do support the operator, so the caller can choose a path (switch adapters,
 * use a raw query, or pass `provider` to disambiguate).
 *
 * @example
 * ```typescript
 * import { UnsupportedFilterOperatorError } from '@setu-ts/database-plugin';
 *
 * try {
 *   await repo.findAll({ filter: { type: 'comparison', field: 'name', operator: 'contains', value: '50%' } });
 * } catch (err) {
 *   if (err instanceof UnsupportedFilterOperatorError) {
 *     console.error(`'${err.operator}' is unsupported on ${err.connector ?? 'an unknown connector'}`);
 *   }
 * }
 * ```
 * @since 0.2.0
 */
export class UnsupportedFilterOperatorError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'UnsupportedFilterOperatorError';

  /** The filter operator that could not be translated (e.g. `'contains'`). */
  readonly operator: string;

  /**
   * The connector the operator failed on, or `undefined` when the connector
   * could not be determined. `'sqlite'` names the concrete refusal; `undefined`
   * means the adapter could not identify its connector and the `provider`
   * option is the fix.
   */
  readonly connector: string | undefined;

  /**
   * Creates the error. The `message` is the full diagnostic — safe to log, never
   * to serve — and names the operator and, when known, the connector.
   *
   * @param operator - The filter operator that could not be translated
   * @param connector - The connector, or `undefined` when undetermined
   * @param message - The full diagnostic, safe to log
   */
  constructor(operator: string, connector: string | undefined, message: string) {
    super(message);
    this.operator = operator;
    this.connector = connector;
    withHttpStatusHint(this, {
      ...NOT_IMPLEMENTED,
      detail:
        connector === undefined
          ? `Filter operator '${operator}' is not supported by the active database connector.`
          : `Filter operator '${operator}' is not supported on the '${connector}' connector.`,
    });
  }
}

/**
 * Thrown by {@linkcode MongoAdapter.rawQuery} — MongoDB has no SQL, so a raw
 * query is refused by name rather than emulated (the silent-divergence defect
 * M70j closed). The error names the adapter and points at the injected client
 * for native commands.
 *
 * It rejects, never throws synchronously — a synchronous throw from a
 * `Promise`-typed method is the M52b/M52c/M70j defect class.
 *
 * @example
 * ```typescript
 * import { UnsupportedRawQueryError } from '@setu-ts/database-plugin';
 * try {
 *   await adapter.rawQuery('SELECT 1');
 * } catch (err) {
 *   if (err instanceof UnsupportedRawQueryError) {
 *     console.error(err.message);
 *   }
 * }
 * ```
 * @since 0.2.0
 */
export class UnsupportedRawQueryError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'UnsupportedRawQueryError';

  /** The adapter name that refused the raw query (e.g. `'mongodb'`). */
  readonly adapter: string;

  /**
   * Creates the error. The `message` is the full diagnostic — safe to log,
   * never to serve — and names the adapter plus the native alternative.
   *
   * @param adapter - The adapter name that refused the query
   * @param message - The full diagnostic, safe to log
   */
  constructor(adapter: string, message: string) {
    super(message);
    this.adapter = adapter;
    withHttpStatusHint(this, {
      ...NOT_IMPLEMENTED,
      detail: `Raw queries are not supported by the '${adapter}' database adapter.`,
    });
  }
}

/**
 * Thrown by {@linkcode IDatabaseService.migrate} because programmatic
 * migrations are not implemented by the current adapters.
 *
 * Each adapter owns schema migration through its own CLI. The refusal is a
 * permanent framework capability boundary, so it rejects with a `501` hint
 * rather than reading as an internal server fault.
 *
 * @example
 * ```typescript
 * import { UnsupportedMigrationError } from '@setu-ts/database-plugin';
 *
 * try {
 *   await db.migrate();
 * } catch (error) {
 *   if (error instanceof UnsupportedMigrationError) {
 *     console.error(error.message);
 *   }
 * }
 * ```
 * @since 0.5.0
 */
export class UnsupportedMigrationError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'UnsupportedMigrationError';

  /**
   * Creates the error with an operator-facing diagnostic that is never served.
   *
   * @param message - The full diagnostic, safe to log
   */
  constructor(message: string) {
    super(message);
    withHttpStatusHint(this, {
      ...NOT_IMPLEMENTED,
      detail: 'Programmatic migrations are not supported by the current database adapters.',
    });
  }
}

/**
 * Thrown when an adapter refuses a query feature that is expressible in the
 * portable {@linkcode IDataSource} contract but not supported by the active
 * backend.
 *
 * Carries the feature, the adapter, and a `name` discriminant so consumers
 * can branch with `instanceof` rather than matching message text. Every
 * refusal reachable from a `Promise`-returning method rejects rather than
 * throwing synchronously.
 *
 * The feature `'write-precondition'` is the one caller-INPUT refusal (an
 * invalid conditional-write predicate or payload, an expected version that is
 * not a non-negative safe integer, a tenant-scoped precondition naming the
 * tenant column): it answers `400 Bad Request` with a fixed detail (M128),
 * since the input usually comes from the request — a version read from a
 * query string, say.
 *
 * @example
 * ```typescript
 * import { UnsupportedQueryFeatureError } from '@setu-ts/database-plugin';
 * try {
 *   await repo.findById({ tenantId: 't1', userId: 7 });
 * } catch (err) {
 *   if (err instanceof UnsupportedQueryFeatureError) {
 *     console.error(`Feature '${err.feature}' unsupported on ${err.adapter}`);
 *   }
 * }
 * ```
 * @since 0.2.0
 */
export class UnsupportedQueryFeatureError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'UnsupportedQueryFeatureError';

  /** The query feature that could not be honoured (e.g. `'composite-key'`). */
  readonly feature: string;

  /** The adapter name (e.g. `'prisma'`, `'drizzle'`, `'memory'`). */
  readonly adapter: string;

  /**
   * Creates the error. The `message` is the full diagnostic — safe to log, never
   * to serve — and names the feature and the adapter.
   *
   * @param feature - The query feature that is not supported
   * @param adapter - The adapter name
   * @param message - The full diagnostic, safe to log
   * @param options - Native error options, including an underlying `cause`
   */
  constructor(feature: string, adapter: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.feature = feature;
    this.adapter = adapter;
    // Branded only for a caller-caused query shape — see
    // `QUERY_SHAPE_FEATURES`. A configuration or deployment refusal keeps the
    // masked `500` that is correct for an internal fault.
    if (feature === WRITE_PRECONDITION) {
      withHttpStatusHint(this, {
        status: 400,
        title: 'Bad Request',
        detail: 'The write precondition or its payload is invalid.',
      });
    } else if (QUERY_SHAPE_FEATURES.has(feature)) {
      withHttpStatusHint(this, {
        ...NOT_IMPLEMENTED,
        detail: `Query feature '${feature}' is not supported by the '${adapter}' database adapter.`,
      });
    }
  }
}

/**
 * A query option that no adapter accepts: a `where` value that is not plain, an
 * unknown filter operator, a sort direction other than `'asc'` or `'desc'`, a
 * limit that is not a whole number, a field name that is empty, begins with
 * `$` or is a reserved name such as `__proto__`, over 1,000 fields in a
 * `where`, a sort or a projection, a filter over 50 levels, 1,000 conditions or
 * 10,000 path names, a record key that is not text, a finite number or a
 * record, or that has a member `where` would refuse, except `undefined`, or
 * data of a `create`, an `update`, an `updateVersioned` or `updateWhere` of
 * `DatabaseTenantDataStore` that is not an object of fields or names more than
 * 10,000.
 *
 * It is raised before any query runs and answers `400 Bad Request` with a fixed
 * detail, one for query options and keys and two for the data of a write (no
 * object, or too many fields), because the value usually comes from the request.
 * The message names the option and the rule, never the field or the value.
 * Drizzle on PostgreSQL, CockroachDB and MySQL, and Prisma, also raise it for a
 * condition with too many values; on Prisma for SQLite and SQL Server, earlier
 * reads of the same call may have run.
 *
 * @example
 * ```typescript
 * import { InvalidQueryError } from '@setu-ts/database-plugin';
 * try {
 *   await repo.findAll({ limit: Number(ctx.query.limit) });
 * } catch (error) {
 *   if (error instanceof InvalidQueryError) {
 *     // the limit was not a whole number
 *   }
 * }
 * ```
 * @since 0.15.0
 */
export class InvalidQueryError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'InvalidQueryError';

  /**
   * Creates the error.
   *
   * @param message - The option and the rule it broke, safe to log
   */
  constructor(message: string) {
    super(message);
    withHttpStatusHint(this, {
      status: 400,
      title: 'Bad Request',
      detail: 'The query options are not valid.',
    });
  }
}

/**
 * Thrown by {@linkcode MongoAdapter.beginTransaction} when the driver's
 * `startTransaction()` itself throws.
 *
 * The real `mongodb` driver does not throw there on a standalone `mongod`:
 * measured on `mongodb@7.10.0`, `startTransaction()` resolves and the refusal
 * surfaces at the first operation inside the transaction. On the write path
 * the driver rewraps the server's refusal in a retryable-writes
 * `MongoServerError`, with the server's `code: 20`,
 * `codeName: 'IllegalOperation'` under `originalError`; a first read can still
 * surface the server error directly. So on the real driver a deployment without a replica
 * set does NOT produce this error;
 * it wraps only a throwing `startTransaction()`. Either way the refusal is
 * late — never at `connect()`, where probing would cost a round trip on every
 * boot and refuse a working configuration for an application that never opens
 * a transaction.
 *
 * @example
 * ```typescript
 * import { MongoTransactionUnavailableError } from '@setu-ts/database-plugin';
 * try {
 *   await adapter.beginTransaction();
 * } catch (err) {
 *   if (err instanceof MongoTransactionUnavailableError) {
 *     console.error(err.message);
 *   }
 * }
 * ```
 * @since 0.2.0
 */
export class MongoTransactionUnavailableError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'MongoTransactionUnavailableError';

  /**
   * Creates the error.
   *
   * @param message - The full diagnostic, safe to log
   * @param options - Native error options, including an underlying `cause`
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

/**
 * Thrown when a Cosmos transaction is asked to do something a transactional
 * batch cannot express.
 *
 * Cosmos offers atomicity only as a batch that is scoped to ONE container and
 * ONE partition-key value, and capped at 100 operations (measured: a second
 * partition-key value answers 400, and the 101st operation is refused by the
 * SDK). A Unit of Work that crosses one of those bounds is refused at the
 * write that crosses it, rather than at commit, so the caller learns which
 * write broke the scope instead of merely that the batch did.
 *
 * @example
 * ```typescript
 * try {
 *   await db.transaction(async (uow) => {
 *     await uow.getRepository('Order').create({ id: 'o1', tenantId: 't1' });
 *     await uow.getRepository('Order').create({ id: 'o2', tenantId: 't2' });
 *   });
 * } catch (err) {
 *   if (err instanceof CosmosTransactionScopeError) {
 *     console.error(err.message);
 *   }
 * }
 * ```
 * @since 0.2.0
 */
export class CosmosTransactionScopeError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'CosmosTransactionScopeError';

  /**
   * Creates the error.
   *
   * @param message - The full diagnostic, safe to log
   */
  constructor(message: string) {
    super(message);
  }
}

/**
 * Thrown when a Cosmos update loses an optimistic-concurrency race.
 *
 * An update whose payload exceeds the per-request patch limit is served by a
 * read-merge-replace, and that replace is conditional on the `_etag` the read
 * returned. A concurrent writer between the two answers **412**, which is
 * surfaced here rather than silently overwriting the other writer's row.
 *
 * @since 0.2.0
 */
export class CosmosConcurrentModificationError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'CosmosConcurrentModificationError';

  /**
   * Creates the error.
   *
   * @param message - The full diagnostic, safe to log
   */
  constructor(message: string) {
    super(message);
  }
}

/**
 * Thrown when a Bigtable transaction is asked to write a second row.
 *
 * Bigtable's only atomicity unit is the **single row**: a multi-row batch is
 * atomic per entry and not as a whole. A handle that accepted several row keys
 * would therefore promise an atomicity the platform does not offer, so the
 * refusal happens at the write that crosses the bound rather than at commit,
 * naming both rows — the {@linkcode CosmosTransactionScopeError} precedent.
 *
 * @example
 * ```typescript
 * import { BigtableTransactionScopeError } from '@setu-ts/database-plugin';
 * try {
 *   await uow.getRepository('User').create({ id: 'u1' });
 *   await uow.getRepository('User').create({ id: 'u2' });
 * } catch (err) {
 *   if (err instanceof BigtableTransactionScopeError) {
 *     console.error(err.message);
 *   }
 * }
 * ```
 * @since 0.2.0
 */
export class BigtableTransactionScopeError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'BigtableTransactionScopeError';

  /**
   * Creates the error.
   *
   * @param message - The full diagnostic, safe to log, naming what was crossed
   */
  constructor(message: string) {
    super(message);
  }
}

/**
 * The status every caller-actionable driver condition in this module is
 * answered with, and its two titles.
 *
 * These are distinct from the `501` refusals above on purpose: a conflict or
 * an outage is TRANSIENT and the operation may be retried, where a `501`
 * marks a permanent capability boundary. `Retry-After` is deliberately not
 * carried — see `DatabaseUnavailableError`.
 */
const CONFLICT = { status: 409, title: 'Conflict' } as const;
const UNAVAILABLE = { status: 503, title: 'Service Unavailable' } as const;

/**
 * The write-conflict refusal, shared with the D1 adapter of
 * `@setu-ts/cloudflare-plugin`. @since 0.5.0
 */
export { SerializationConflictError } from '@setu-ts/common';

/**
 * Thrown when the database, its connection pool, or its network is
 * temporarily unreachable. In the usual case the operation did **not** happen
 * and **may be retried**. A connection lost during a call is
 * `DatabaseTimeoutError` instead. When the driver repeats a call by itself
 * (MongoDB's `retryWrites`, the AWS SDK), a failed repeat can read as
 * unavailable after a first attempt was sent, so retry a write there only when
 * it is idempotent (see `docs/problem-types.md`).
 *
 * The condition reaches the client as `503 Service Unavailable` — the
 * load-shedding status — instead of a masked `500`. **No `Retry-After` is
 * carried, and the hint channel cannot carry one**: `ErrorResponseInit` has
 * no header channel, and the framework holds no honest value to invent — a
 * pool's saturation has no published horizon. `503` is itself the retryable
 * signal (RFC 9110), and the rate limiter's `Retry-After` (which does know
 * its reset point) is the deliberate asymmetry, recorded in `PUBLIC_API.md`.
 *
 * Failed socket connects, MongoDB handshake failures, and cleared MongoDB pools
 * are classified as unavailable.
 *
 * @example
 * ```typescript
 * import { DatabaseUnavailableError } from '@setu-ts/database-plugin';
 * try {
 *   await repo.findAll(query);
 * } catch (err) {
 *   if (err instanceof DatabaseUnavailableError) {
 *     // Back off and retry: the pool or connection is saturated.
 *   }
 * }
 * ```
 * @since 0.5.0
 */
export class DatabaseUnavailableError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'DatabaseUnavailableError';

  /** Whether acquisition was refused by saturation or unreachability. See docs/problem-types.md. @since 0.14.0 */
  readonly reason: 'unreachable' | 'pool-saturated';

  /**
   * Creates the error. The `message` is the full diagnostic — safe to log,
   * never to serve.
   *
   * @param message - The full diagnostic, safe to log
   * @param options - The original driver error, preserved as `cause`
   */
  constructor(
    message: string,
    options?: { cause?: unknown; reason?: 'unreachable' | 'pool-saturated' },
  ) {
    super(message, options);
    this.reason = options?.reason ?? 'unreachable';
    withHttpStatusHint(this, {
      ...UNAVAILABLE,
      problem:
        DATABASE_PROBLEM_TYPES[
          this.reason === 'pool-saturated' ? 'database-pool-saturated' : 'database-unavailable'
        ],
      detail:
        this.reason === 'pool-saturated'
          ? 'The database connection pool is busy.'
          : 'The database is temporarily unavailable.',
    });
  }
}

/** What each {@linkcode DatabaseTimeoutError} reason serves. */
const TIMEOUT_PROBLEMS = {
  bound: {
    problem: DATABASE_PROBLEM_TYPES['database-timeout'],
    detail: 'The database did not answer in time.',
  },
  'connection-lost': {
    problem: DATABASE_PROBLEM_TYPES['database-connection-lost'],
    detail: 'The database connection closed before the call completed.',
  },
  unconfirmed: {
    problem: DATABASE_PROBLEM_TYPES['database-unconfirmed'],
    detail: 'The database did not confirm the call.',
  },
} as const;

/**
 * The call bound elapsed, the socket failed after a statement may have been sent,
 * or the database did not confirm the call (`504`).
 * The outcome of a write is **unknown**: the statement may have run.
 * Any retry must be idempotent. The scrubbed driver error is retained as cause.
 *
 * @example
 * ```typescript
 * if (error instanceof DatabaseTimeoutError) {
 *   // Reconcile the write's outcome before retrying without an idempotency key.
 * }
 * ```
 * @since 0.10.0
 */
export class DatabaseTimeoutError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'DatabaseTimeoutError';

  /**
   * The unanswered-call condition. `'unconfirmed'` (since 0.15.0): MongoDB did
   * not meet the write concern or interrupted the call, PostgreSQL answered an
   * outcome-unknown connection-exception code (`08007` and the rest of class
   * `08` except `08001`/`08003`/`08004`), or Bigtable lost the acknowledgement
   * (gRPC `14` without a nothing-sent detail). See docs/problem-types.md.
   * @since 0.14.0
   */
  readonly reason: 'bound' | 'connection-lost' | 'unconfirmed';

  /**
   * @param message - The diagnostic, never served
   * @param options - The scrubbed driver error as cause
   */
  constructor(
    message: string,
    options?: { cause?: unknown; reason?: 'bound' | 'connection-lost' | 'unconfirmed' },
  ) {
    super(message, options);
    this.reason = options?.reason ?? 'bound';
    withHttpStatusHint(this, {
      status: 504,
      title: 'Gateway Timeout',
      ...TIMEOUT_PROBLEMS[this.reason],
    });
  }
}

/**
 * Thrown by {@linkcode updateVersioned} and {@linkcode deleteVersioned} when
 * the record exists but its version no longer matches the one the caller
 * read: another write changed it in between (M128). Nothing was written.
 *
 * The condition reaches the client as `409 Conflict`. The served `detail` is
 * a fixed sentence; the entity, when the caller named it, is on
 * {@linkcode VersionConflictError.entity} and in the logged `message`, and no
 * id or version value appears in either.
 * Problem identity and client action: docs/problem-types.md.
 *
 * @example
 * ```typescript
 * import { updateVersioned, VersionConflictError } from '@setu-ts/database-plugin';
 * try {
 *   await updateVersioned(repo, id, body.version, { title: body.title }, { entity: 'Article' });
 * } catch (err) {
 *   if (err instanceof VersionConflictError) {
 *     // Reload the record and let the user reapply the change.
 *   }
 * }
 * ```
 * @since 0.12.0
 */
export class VersionConflictError extends Error {
  /** Discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'VersionConflictError';

  /** The entity the write targeted, when the caller named it. */
  readonly entity: string | undefined;

  /**
   * @param message - The full diagnostic, safe to log, never served
   * @param options - The entity the write targeted
   */
  constructor(message: string, options?: { entity?: string }) {
    super(message);
    this.entity = options?.entity;
    withHttpStatusHint(this, {
      ...CONFLICT,
      detail: 'The record was changed after it was read. Reload it and try again.',
      problem: DATABASE_PROBLEM_TYPES['version-conflict'],
    });
  }
}

/**
 * The write refers to a missing record or removes a referenced record.
 * The server refused the write; changing the input is required.
 * Problem identity and client action: docs/problem-types.md.
 * @since 0.14.1
 */
export class ForeignKeyViolationError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'ForeignKeyViolationError';
  /** The addressed entity, when known. */
  readonly entity: string | undefined;

  /** @param message - Diagnostic, never served
   * @param options - Addressed entity and scrubbed driver cause */
  constructor(message: string, options?: { entity?: string; cause?: unknown }) {
    super(message, options);
    this.entity = options?.entity;
    withHttpStatusHint(this, {
      ...CONFLICT,
      detail:
        'The write refers to a record that does not exist, or would remove one that others refer to.',
      problem: DATABASE_PROBLEM_TYPES['foreign-key-violation'],
    });
  }
}

/**
 * A required field has no value and the server refused the write.
 * Problem identity and client action: docs/problem-types.md.
 * @since 0.14.1
 */
export class NotNullViolationError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'NotNullViolationError';
  /** The addressed entity, when known. */
  readonly entity: string | undefined;

  /** @param message - Diagnostic, never served
   * @param options - Addressed entity and scrubbed driver cause */
  constructor(message: string, options?: { entity?: string; cause?: unknown }) {
    super(message, options);
    this.entity = options?.entity;
    withHttpStatusHint(this, {
      status: 400,
      title: 'Bad Request',
      detail: 'A required field has no value.',
      problem: DATABASE_PROBLEM_TYPES['not-null-violation'],
    });
  }
}

/**
 * The database refused a write that violated a CHECK constraint. Change the
 * input before retrying.
 *
 * The served `detail` names no constraint. The logged `cause` keeps the
 * constraint's name and no row data.
 * @example
 * if (error instanceof CheckConstraintViolationError) requestCorrectedInput();
 * @since 0.15.0
 */
export class CheckConstraintViolationError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'CheckConstraintViolationError';
  /** The addressed entity, when known. */
  readonly entity: string | undefined;

  /** @param message - Diagnostic, never served
   * @param options - Addressed entity and scrubbed driver cause */
  constructor(message: string, options?: { entity?: string; cause?: unknown }) {
    super(message, options);
    this.entity = options?.entity;
    withHttpStatusHint(this, {
      status: 400,
      title: 'Bad Request',
      detail: 'The write did not satisfy a database check constraint.',
      problem: DATABASE_PROBLEM_TYPES['check-violation'],
    });
  }
}

/**
 * A registered Drizzle table lacks a repository key column.
 * This configuration fault has no HTTP status hint.
 * @since 0.11.0
 */
export class MissingKeyColumnError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'MissingKeyColumnError';
  /** @param entity - The entity name
   * @param column - The configured key column */
  constructor(entity: string, column: string) {
    super(
      `Drizzle table '${entity}' has no column ${renderDiagnosticName(column)} for its primary key; set entities.${entity}.primaryKey to the table's key column(s), or register a table that has one.`,
    );
  }
}

/**
 * A tenant column cannot be resolved to exactly one entity property, or the table
 * refused it when a call that names it ran.
 * This configuration fault has no HTTP status hint.
 * @since 0.11.0
 */
export class TenantColumnUnresolvedError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'TenantColumnUnresolvedError';
  /**
   * @param entity - The entity name
   * @param column - The configured tenant column
   * @param options - The refusal as `cause` or the spelling reported by the table
   */
  constructor(
    entity: string,
    column: string,
    options?: ErrorOptions & { readonly actualColumn?: string },
  ) {
    super(
      `Entity '${entity}': tenant column ${renderDiagnosticName(column)} cannot be resolved. Check tenantColumn or ColumnPerTenant.` +
        (options?.actualColumn === undefined
          ? ''
          : ` The table uses ${renderDiagnosticName(options.actualColumn)}.`),
      options,
    );
  }
}

/** Why `NO_BACKSLASH_ESCAPES` is refused, shared by both refusal messages. */
const SQL_MODE_HAZARD =
  ": mysql2 before 3.25.0 escapes a quote in a bound string as \\', which that mode does not honour, so a value holding ' could end its literal and change the statement.";

/**
 * Drizzle over mysql2 refuses a MySQL session whose `sql_mode` includes
 * `NO_BACKSLASH_ESCAPES`: mysql2 before 3.25.0 writes bound strings into the
 * statement text escaping `'` as `\'`, which that mode does not honour, so a bound
 * value could end its literal and append SQL. Thrown by `connect()` when a
 * session (the primary's or a `withReplicas()` replica's) reports the mode,
 * or when the mode cannot be read (a fixed 2000 ms bound, the readiness
 * probe's default; `requestTimeoutMs` does not change it — the driver error or
 * the expiry is the `cause`), and, once a connection a pool opened later
 * reported the mode, by every later call on the adapter. The unread case
 * carries `unreadReason`. This configuration fault has no HTTP status hint.
 * @since 0.14.1
 */
export class UnsupportedSqlModeError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'UnsupportedSqlModeError';
  /** The refused `sql_mode` flag. */
  readonly mode = 'NO_BACKSLASH_ESCAPES';
  /**
   * Why the mode could not be read, when it could not; absent for a session
   * that reported the mode. Present means the check did not complete, not
   * that the mode is set: a failed or expired read (transient; `cause` holds
   * the driver error or the expiry), a result with no `sql_mode`, or a
   * `withReplicas()` wrapper whose members cannot all be read (both
   * configuration faults, with no `cause`; a retry does not help).
   */
  declare readonly unreadReason?: string;
  /**
   * Creates the refusal, naming the mode and the ways out.
   * @param unread - Set when the mode could not be read: why, and the driver
   * error or expiry as `cause`
   */
  constructor(unread?: { readonly reason: string; readonly cause?: unknown }) {
    super(
      unread === undefined
        ? 'Drizzle over mysql2 refuses a MySQL session whose sql_mode includes NO_BACKSLASH_ESCAPES' +
            SQL_MODE_HAZARD +
            " Turn NO_BACKSLASH_ESCAPES off for the application's sessions (the global sql_mode, init_connect, or the application's own SET SESSION), or keep the mode once a Setu release accepts it: mysql2 3.25.0 and later (sidorares/node-mysql2#4684) escape bound values for the mode the server reports, but this refusal does not read the mysql2 version."
        : `Drizzle over mysql2 could not read @@SESSION.sql_mode (${unread.reason}), so it cannot rule out NO_BACKSLASH_ESCAPES` +
            SQL_MODE_HAZARD +
            (unread.cause === undefined
              ? ' Check the database instance passed to the adapter: this is not a transient fault, so a retry does not help.'
              : ' Start the application once MySQL answers, or retry connect(); the cause holds the driver error or the expiry.'),
      unread?.cause === undefined ? undefined : { cause: unread.cause },
    );
    if (unread !== undefined) this.unreadReason = unread.reason;
  }
}

/**
 * A Prisma conditional write refused on a connector that takes the
 * affected-row count path (every connector except `postgresql` /
 * `postgres`), because the client's schema sets `relationMode = "prisma"`, or
 * because its mode could not be read and the options do not assert
 * `relationMode: 'foreignKeys'`. Prisma's relation emulation
 * (prisma/orm#30758, fix prisma-engines#5868, both open at the time of
 * writing) runs `updateMany` as a `SELECT` of the matching ids followed by an
 * `UPDATE` by id that no longer carries the predicate, and runs the emulated
 * cascade of `deleteMany` before the parent's predicate is checked: a lost
 * race reads as success. Thrown by `updateWhere` and `deleteWhere`, so by
 * `updateVersioned` and `deleteVersioned` too, at the call; the mode is read
 * at `connect()` from the client's datasource block. This configuration fault
 * has no HTTP status hint.
 * @since 0.14.1
 */
export class UnsupportedRelationModeError extends Error {
  /** Stable error discriminant. */
  override readonly name = 'UnsupportedRelationModeError';
  /**
   * The refused Prisma `relationMode`: `'prisma'` when the schema reads so or
   * the connector is MongoDB (which allows only that), `undefined` when the
   * mode could not be read.
   */
  readonly relationMode: 'prisma' | undefined;
  /**
   * Creates the refusal, naming the mode, the hazard and the ways out.
   * @param operation - The refused repository call
   * @param entity - The entity name
   * @param provider - The resolved connector, or `undefined` when undetermined
   * @param reason - `'prisma'` for a schema read as `"prisma"`, `'unread'` for
   *   a mode that could not be read, `'mongodb'` for Prisma on MongoDB, which
   *   allows only `"prisma"`
   */
  constructor(
    operation: 'updateWhere' | 'deleteWhere',
    entity: string,
    provider: string | undefined,
    reason: 'prisma' | 'unread' | 'mongodb' = 'prisma',
  ) {
    super(
      `Prisma ${operation} on '${entity}' is refused: ` +
        (reason === 'prisma'
          ? 'the client\'s schema sets relationMode = "prisma"'
          : reason === 'mongodb'
            ? 'Prisma on MongoDB allows only relationMode = "prisma" (emulated relations)'
            : "the client's relationMode could not be read (client._engineConfig.inlineSchema)") +
        ` on connector '${provider ?? 'undetermined'}', and under relationMode = "prisma" Prisma's relation emulation drops the write's predicate ` +
        '(updateMany updates the selected ids without it; the emulated cascade of deleteMany runs before it is checked), ' +
        'so a lost race would read as success. ' +
        (reason === 'mongodb'
          ? "Use Setu's native MongoDB backend instead, DatabasePlugin({ type: 'mongodb', options: { … } }), whose conditional writes are single-statement; no Prisma setting lifts this."
          : reason === 'prisma'
            ? 'Set relationMode = "foreignKeys" in the datasource block, or wait for prisma/orm#30758 (fix prisma-engines#5868) and a Setu release that accepts it.'
            : "Once you have confirmed the schema's datasource block uses relationMode = \"foreignKeys\" (the default), add relationMode: 'foreignKeys' to the Prisma adapter options (or to createPrismaDataSource's options argument); " +
              'or set relationMode = "foreignKeys" in a schema the adapter can read.'),
    );
    this.relationMode = reason === 'unread' ? undefined : 'prisma';
  }
}
