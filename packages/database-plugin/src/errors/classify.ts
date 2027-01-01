/**
 * The driver-error classifier (X38-1/X35-2, M90f).
 *
 * Backends carry their own machine-readable retry classifier — PostgreSQL
 * answers a serialization failure with SQLSTATE `40001`, the canonical
 * "this did not happen, run it again" — and before M90f the boundary
 * discarded it: the condition reached the client as a masked `500`, which by
 * convention means the opposite, so a well-behaved client did not retry and
 * the write was silently dropped. This module reads the classifier the
 * backend supplied and maps it onto the statuses the framework answers
 * caller-actionable database conditions with. A duplicate key, the third
 * class, was masked the same way and is read from the same table.
 *
 * The signal table is per backend (§3.2 of the M90f plan). A **code** is
 * read first — SQLSTATE for the SQL backends, a gRPC status for Bigtable,
 * the Cosmos HTTP status — and driver **error names** and **message
 * anchors** cover the remaining signals. Every anchor has a
 * real-backend test that fails if the driver's text changes, which is the
 * only thing that makes a message match safe.
 *
 * @module
 */
import { isConnectionFaultCode, DuplicateKeyError } from '@setu-ts/common';
import {
  DatabaseTimeoutError,
  DatabaseUnavailableError,
  SerializationConflictError,
  ForeignKeyViolationError,
  CheckConstraintViolationError,
  NotNullViolationError,
} from '../errors.ts';
import type { DatabaseAdapterType } from '../interfaces/index.ts';

/**
 * The caller-actionable classes a driver error can be mapped onto.
 *
 * - `'conflict'` — the write was rejected because of concurrent work; the
 *   operation did not happen and **may be retried** (`409`).
 * - `'unavailable'` — the database, its pool, or its network is temporarily
 *   unreachable, including a failed socket connect or MongoDB handshake (`503`).
 * - `'duplicate'` — the write would duplicate a primary key or a unique
 *   index; the operation did not happen and repeating it fails the same way
 *   (`409`).
 * - `'timeout'` — the driver call bound elapsed, or the connection was lost
 *   while a statement may have been in flight; a write's outcome is unknown
 *   and retries must be idempotent (`504`).
 * - `'foreign-key'` — the write refers to a missing record or removes a
 *   referenced record; the caller must change the write (`409`).
 * - `'not-null'` — a required field has no value (`400`).
 * - `'check'` — a CHECK constraint refused the write (`400`).
 *
 * @since 0.5.0
 */
export type DriverErrorClass =
  'conflict' | 'unavailable' | 'duplicate' | 'timeout' | 'foreign-key' | 'not-null' | 'check';

/**
 * The maximum number of `cause` hops the walk performs.
 *
 * A measured drizzle-orm cause chain is two deep (drizzle's own
 * `"Failed query: …"` wrapper, then the pg error carrying `code`); five
 * bounds the walk well past anything real while keeping it finite.
 */
export const MAX_CAUSE_DEPTH = 5;

/** gRPC `ABORTED` — Bigtable's concurrency-conflict status. */
const GRPC_ABORTED = 10;

/** gRPC `UNAVAILABLE` — Bigtable's transient-unavailability status. */
const GRPC_UNAVAILABLE = 14;

/** Cosmos DB "Retry With" — a transient write conflict. */
const COSMOS_RETRY_WITH = 449;

/** Cosmos DB throttled — transient backpressure. */
const COSMOS_TOO_MANY_REQUESTS = 429;

/** Cosmos DB server-side unavailability. */
const COSMOS_UNAVAILABLE = 503;

/** MongoDB's duplicate-key code (`E11000`), measured on a real server. */
export const MONGO_DUPLICATE_KEY = 11000;

/** Cosmos DB `409` — an existing `id` in the partition, or a unique-key violation. */
const COSMOS_CONFLICT = 409;

/**
 * The string codes that mean "duplicate key": PostgreSQL SQLSTATE `23505`
 * (`unique_violation`), Prisma's `P2002` (its own mapping of that SQLSTATE,
 * measured through the Prisma 7 pg driver adapter), and mysql2's
 * `ER_DUP_ENTRY`. PostgreSQL and Prisma are pinned by the guarded live
 * suites; `ER_DUP_ENTRY` was measured against MySQL 8 by probe, since CI runs
 * no MySQL.
 */
const DUPLICATE_KEY_CODES: ReadonlySet<string> = new Set(['23505', 'P2002', 'ER_DUP_ENTRY']);

/**
 * The message anchor for SQLite's unique violation, which is the only signal
 * Cloudflare D1 carries: measured on workerd's local D1, the error has no
 * code and reads `D1_ERROR: UNIQUE constraint failed: a.id: SQLITE_CONSTRAINT
 * (extended: SQLITE_CONSTRAINT_PRIMARYKEY)`. The same words open
 * `node:sqlite`'s message and the SQLite drivers Drizzle supports, for a
 * primary key and a unique index alike.
 */
const SQLITE_UNIQUE_ANCHOR = 'UNIQUE constraint failed:';

/** SQLSTATE `57P03` — `cannot_connect_now`, refused by the server itself. */
const PG_CANNOT_CONNECT_NOW = '57P03';

/**
 * SQLSTATE class 08, exactly five characters: a connection exception, which
 * can arrive after a statement was sent. `08007` (`transaction_resolution_unknown`)
 * — whether the transaction committed was never reported — is one of them, and
 * the three that mean no connection existed — `08001` (client cannot connect),
 * `08003` (connection does not exist) and `08004` (rejected connection) — sent
 * nothing, so they stay `'unavailable'` while the rest of the class is
 * outcome unknown.
 */
const PG_CONNECTION_EXCEPTION = /^08[0-9A-Z]{3}$/;
const PG_CONNECTION_ABSENT: ReadonlySet<string> = new Set(['08001', '08003', '08004']);

/**
 * The gRPC `UNAVAILABLE` detail texts measured with the real Bigtable client
 * that say nothing was sent, so the call stayed unavailable. Each may stand
 * with or without the `14 UNAVAILABLE: ` prefix, and is anchored at the
 * start.
 */
const BIGTABLE_NOTHING_SENT_PREFIX = '14 UNAVAILABLE: ';
const BIGTABLE_NOTHING_SENT_ANCHORS: readonly string[] = [
  'No connection established',
  'Name resolution failed for',
  'Stream refused by server',
];

/** Whether a Bigtable gRPC 14 detail text says nothing was sent. */
function bigtableNothingSent(message: unknown): boolean {
  if (typeof message !== 'string') return false;
  const text = message.startsWith(BIGTABLE_NOTHING_SENT_PREFIX)
    ? message.slice(BIGTABLE_NOTHING_SENT_PREFIX.length)
    : message;
  return BIGTABLE_NOTHING_SENT_ANCHORS.some((anchor) => text.startsWith(anchor));
}

/**
 * The message anchor for node-postgres pool exhaustion, which carries **no
 * code**: when `connectionTimeoutMillis` elapses the pool rejects with this
 * exact text. Pinned by the live-Drizzle guarded suite, which fails if the
 * driver's wording moves.
 */
const PG_POOL_TIMEOUT_ANCHOR = 'timeout exceeded when trying to connect';
/** pg-pool bounds a new connection handshake separately from pool waiting. */
const PG_NEW_CONNECTION_TIMEOUT_ANCHOR = 'Connection terminated due to connection timeout';
/** Client-side pg query bound; the statement may already have run. */
const PG_QUERY_TIMEOUT_ANCHOR = 'Query read timeout';

/**
 * mysql2's pool refusals, raised before anything is sent: `POOL_ENQUEUELIMIT`
 * when the queue is full (`Queue limit reached.`) and `POOL_CONNLIMIT` when
 * `waitForConnections: false` and every connection is busy (`No connections
 * available.`). Both are saturation, not an outage.
 */
const MYSQL2_POOL_SATURATION_CODES: ReadonlySet<string> = new Set([
  'POOL_ENQUEUELIMIT',
  'POOL_CONNLIMIT',
]);

/**
 * The connection-loss signals measured during the X94 outage cells (M128,
 * plan §3.2), each with the status rule that picks its class: a server
 * verdict that the statement did not run, or a refusal before anything was
 * sent, is `'unavailable'` (503, "not applied"); a connection lost while a
 * statement was in flight, with no verdict, is `'timeout'` (504, outcome
 * unknown). The full table, with how each row was measured, is the data in
 * `classify-driver-error.test.ts`.
 *
 * String codes: PostgreSQL `57P01` (the server terminated the backend),
 * Prisma `P1001` (server unreachable) and `P2028` (the transaction could not
 * start in time), mysql2's `ER_SERVER_SHUTDOWN` and libsql's `SQLITE_BUSY`.
 */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  '57P01',
  'P1001',
  'P2028',
  'ER_SERVER_SHUTDOWN',
  'SQLITE_BUSY',
  'P2037',
  '53300',
  'ER_CON_COUNT_ERROR',
  'ER_TOO_MANY_USER_CONNECTIONS',
]);

/** mysql2's code for a connection lost mid-statement — no verdict, so outcome unknown. */
const MYSQL_CONNECTION_LOST = 'PROTOCOL_CONNECTION_LOST';

/** mysql2's per-query timeout code: the driver's own bound elapsed mid-call. */
const MYSQL_QUERY_BOUND_TIMEOUT = 'PROTOCOL_SEQUENCE_TIMEOUT';

/**
 * Codes the mariadb driver reports through Prisma's MySQL adapter, read only
 * from that adapter's cause (`kind: 'mysql'`): numeric strings are not a
 * namespace of their own, and a user `SIGNAL SQLSTATE '45000'`-range value
 * must not be read as one. `45028` pool timeout, `45013` command on a closed
 * connection and `1053` server shutdown were refused before running;
 * `45009`, a socket closed under a statement, was not.
 */
const MARIADB_UNAVAILABLE_CODES: ReadonlySet<string> = new Set(['45028', '45013', '1053']);
const MARIADB_SOCKET_CLOSED = '45009';

/** MongoDB `NotWritablePrimary`: the server refused the write. */
const MONGO_NOT_WRITABLE_PRIMARY = 10107;

/** MongoDB `Interrupted`: the operation was stopped, for example by `killOp`. */
const MONGO_INTERRUPTED = 11601;

/** MongoDB `MaxTimeMSExpired`: the server ended the call at its own `maxTimeMS` bound. */
const MONGO_MAX_TIME_MS_EXPIRED = 50;

/**
 * A driver refuses a statement on a connection that already failed: node-postgres's two messages,
 * and mysql2's closed-connection message.
 */
const PG_NOT_QUERYABLE_ANCHORS: ReadonlySet<string> = new Set([
  "Can't add new command when connection is in closed state",
  'Client has encountered a connection error and is not queryable',
  'Client was closed and is not queryable',
]);

/** node-postgres's text for a connection that ended under a statement. */
const PG_TERMINATED_ANCHOR = 'Connection terminated unexpectedly';

/** The MongoDB error label marking a transaction conflict as retryable. */
const MONGO_TRANSIENT_TRANSACTION_ERROR = 'TransientTransactionError';

/**
 * Prisma's own code for a write conflict: it maps the backend's SQLSTATE
 * `40001`/`40P01` onto `P2034` ("Transaction failed due to a write conflict
 * or a deadlock") before the application sees it, so the SQLSTATE class arm
 * never fires through the Prisma adapter. Same signal, code-carried.
 */
const PRISMA_WRITE_CONFLICT = 'P2034';

/**
 * Classifies a driver error onto {@linkcode DriverErrorClass}, walking the
 * `cause` chain.
 *
 * The walk is **bounded and cycle-safe**, and both bounds are requirements
 * rather than defensive extras: a `cause` chain can be cyclic (an error
 * whose `cause` is itself, or a two-node loop) and a guarded read prevents a
 * throw, never a non-terminating loop — and the one `catch` whose job is to
 * contain a driver failure must not hang the request instead.
 *
 * An error this package already produced is reported as `null` — pass it
 * through untouched. `wrapDataSource` wraps the transaction-scoped data
 * source too, so an error already turned into a
 * {@linkcode SerializationConflictError} inside a repository call reaches
 * `transaction()`'s catch, where a second classification would wrap the
 * wrapper: the caller's `cause` would then be the first classified error
 * rather than the driver error the contract promises.
 *
 * @param error - The thrown value to classify
 * @param adapterType - Bound database namespace
 * @param site - Restrict transaction work to its own database-specific signals
 * @returns The class, or `null` when no signal in the table matches
 * @since 0.5.0
 */
export function classifyDriverError(
  error: unknown,
  adapterType?: DatabaseAdapterType,
  site?: 'transaction-work' | 'commit',
): DriverErrorClass | null {
  // Errors this milestone already classified are final. Only the TOP-LEVEL
  // value is checked: walking INTO a classified error's cause could
  // re-classify from the driver error it wraps, which is exactly the
  // double-wrap the pass-through exists to prevent.
  try {
    if (
      error instanceof SerializationConflictError ||
      error instanceof DatabaseUnavailableError ||
      error instanceof DatabaseTimeoutError ||
      error instanceof DuplicateKeyError ||
      error instanceof ForeignKeyViolationError ||
      error instanceof NotNullViolationError ||
      error instanceof CheckConstraintViolationError
    ) {
      return null;
    }
  } catch {
    return null;
  }
  // First of all: the code inside a write-concern error describes the concern,
  // so `10107` there would read as "not applied" for a write that was.
  if (isUnconfirmedCall(error, adapterType, site)) return 'timeout';
  const candidates = membersAtSite(error, site);

  const mongoLoss = mongoNetworkOutcome(candidates);

  // A code or label supplied by a driver is more authoritative than a
  // generic wrapper name or message. Search every cause first: an ORM may
  // wrap a SQLSTATE `40001` in an error named `TimeoutError`, and returning
  // 503 from that outer name would turn a retryable conflict into the wrong
  // caller contract.
  for (const members of candidates) {
    const matched = classifyStructured(members, adapterType, mongoLoss);
    if (matched !== null) return matched;
  }
  const hasStringCode = candidates.some(({ code }) => typeof code === 'string');
  for (const members of candidates) {
    const matched = classifyFallback(
      members,
      mongoLoss,
      classifyPgTimeout(members.message, hasStringCode) ??
        classifyPgConnectionLoss(members.message, hasStringCode),
    );
    if (matched !== null) return matched;
  }
  return null;
}

/**
 * The classifier's view of a cause chain: every member, plus the driver error
 * a Prisma driver adapter reports under `meta.driverAdapterError.cause`.
 *
 * Prisma 7 wraps a driver failure in its generic codes (`P2039` for a model
 * query, `P2010` for a raw one) and keeps the driver's own code there as
 * `originalCode` — measured for both adapter-pg (`'57P01'`) and
 * adapter-mariadb (`'45009'`, `'45028'`). That code is the backend's
 * classifier, so it joins the chain as one more member, after the error that
 * carries it.
 * Portable adapter kinds also join without `originalCode`, as socket failures
 * carry only `ConnectionClosed`, `SocketTimeout` or `DatabaseNotReachable`.
 */
function classificationMembers(error: unknown): DriverErrorMembers[] {
  const members: DriverErrorMembers[] = [];
  for (const node of causeChain(error)) {
    const own = safeMembers(node);
    if (own === undefined) continue;
    members.push(own);
    const adapterCause = prismaAdapterCause(node);
    if (adapterCause !== undefined) members.push(adapterCause);
  }
  return members;
}

/**
 * Reads a Prisma driver-adapter cause, guarded, into classifier members.
 * @param node - One error of the cause chain
 * @returns The adapter cause's members, or `undefined` when absent or unreadable
 */
export function prismaAdapterCause(node: object): DriverErrorMembers | undefined {
  try {
    const meta = (node as { meta?: unknown }).meta;
    if (typeof meta !== 'object' || meta === null) return undefined;
    const adapterError = (meta as { driverAdapterError?: unknown }).driverAdapterError;
    if (typeof adapterError !== 'object' || adapterError === null) return undefined;
    const cause = (adapterError as { cause?: unknown }).cause;
    if (typeof cause !== 'object' || cause === null) return undefined;
    const { originalCode, originalMessage, kind } = cause as {
      originalCode?: unknown;
      originalMessage?: unknown;
      kind?: unknown;
    };
    if (typeof originalCode !== 'string' && typeof kind !== 'string') return undefined;
    return {
      code: originalCode,
      name: undefined,
      labels: undefined,
      message: originalMessage,
      kind,
      namespace: kind === 'mysql' ? 'mysql-adapter' : 'prisma-driver',
    };
  } catch {
    return undefined;
  }
}

/**
 * Whether a statement was refused because its transaction was already aborted.
 * @example
 * isAbortedTransaction({ code: '25P02' }); // true
 * @since 0.15.0
 */
export function isAbortedTransaction(error: unknown): boolean {
  return classificationMembers(error).some(({ code }) => code === '25P02');
}

/**
 * Whether MySQL ended the whole transaction: a deadlock (`1213`) or a full lock
 * table (`1206`). A lock wait timeout (`1205`) does so only on a server started
 * with `innodb_rollback_on_timeout`, which its error does not tell.
 * @example
 * endsMysqlTransaction({ code: 'ER_LOCK_DEADLOCK' }); // true
 * @since 0.15.0
 */
export function endsMysqlTransaction(error: unknown): boolean {
  return classificationMembers(error).some(
    ({ code, namespace }) =>
      code === 'ER_LOCK_DEADLOCK' ||
      code === 'ER_LOCK_TABLE_FULL' ||
      (namespace !== undefined && (code === '1213' || code === '1206')),
  );
}

/**
 * Whether node-postgres timed out waiting for a pool client, a new
 * connection handshake, or a query answer, or mysql2's pool refused the call
 * (`POOL_ENQUEUELIMIT`, `POOL_CONNLIMIT`).
 *
 * Internal. The Drizzle reachability probe uses it to tell "every connection
 * is unanswered" from "the database refused": timeouts and mysql2 pool
 * refusals are rethrown, so the service reports `undefined` rather than
 * `false`. It matches the same message anchors and mysql2 pool codes
 * {@linkcode classifyDriverError} uses, over the same bounded, cycle-safe
 * cause walk, so the two cannot disagree about an unanswered call.
 *
 * @param error - The thrown value
 * @returns `true` when any error in the cause chain carries a mysql2
 *   pool-refusal code, or a chain with no string code carries a timeout anchor
 */
export function isUnansweredConnect(error: unknown): boolean {
  const candidates = causeChainMembers(error);
  if (
    candidates.some(
      ({ code }) => typeof code === 'string' && MYSQL2_POOL_SATURATION_CODES.has(code),
    )
  ) {
    return true;
  }
  const hasStringCode = candidates.some(({ code }) => typeof code === 'string');
  return candidates.some(({ message }) => classifyPgTimeout(message, hasStringCode) !== null);
}

/**
 * Whether node-postgres's pool timed out waiting for a busy client, or
 * mysql2's pool refused the call (`POOL_ENQUEUELIMIT`, `POOL_CONNLIMIT`).
 *
 * Internal (M139f V8-3). pg-pool raises this exact text only on the checkout
 * branch that waits for an existing client — the pool is full — and removes
 * the waiter before rejecting, so `waitingCount` already reads 0. The message
 * is therefore the saturation evidence the pool counters no longer show. A
 * new-connection handshake timeout is a different text and does not count.
 * mysql2's two pool-refusal codes are the same evidence, code-carried: the
 * pool refused before anything was sent.
 *
 * @param error - The thrown value
 * @returns `true` when a chain with no string code carries the pool anchor,
 *   or any member carries a mysql2 pool-refusal code
 */
export function isPoolAcquireTimeout(
  error: unknown,
  site?: 'transaction-work' | 'commit',
): boolean {
  const candidates = membersAtSite(error, site);
  if (
    candidates.some(
      ({ code }) => typeof code === 'string' && MYSQL2_POOL_SATURATION_CODES.has(code),
    )
  ) {
    return true;
  }
  if (candidates.some(({ code }) => typeof code === 'string')) return false;
  return candidates.some(({ message }) => message === PG_POOL_TIMEOUT_ANCHOR);
}

/**
 * Whether a `'timeout'` classification came from a connection lost under a
 * statement rather than from a bound elapsing.
 *
 * Internal (M139f V12-50). Both mean "outcome unknown" (504), so the class is
 * shared; only the message differs. It agrees with
 * {@linkcode classifyDriverError} by construction: it is `false` unless that
 * classifies the error as `'timeout'`, and then checks the same members.
 *
 * @param error - The thrown value
 * @param adapterType - The adapter that threw, as for `classifyDriverError`
 * @returns `true` when the connection was lost mid-statement
 */
export function isConnectionLostMidCall(
  error: unknown,
  adapterType?: DatabaseAdapterType,
  site?: 'transaction-work' | 'commit',
): boolean {
  if (classifyDriverError(error, adapterType, site) !== 'timeout') return false;
  const candidates = membersAtSite(error, site);
  const hasStringCode = candidates.some(({ code }) => typeof code === 'string');
  return (
    mongoNetworkOutcome(candidates) === 'timeout' ||
    candidates.some((members) => {
      const { code, syscall, namespace, message, name, kind } = members;
      // The driver's own bound; a socket that timed out names its `syscall`.
      if (name === 'TimeoutError' && code === 'ETIMEDOUT' && syscall === undefined) return false;
      return (
        code === MYSQL_CONNECTION_LOST ||
        code === 'P1017' ||
        kind === 'ConnectionClosed' ||
        socketOutcome(members) === 'timeout' ||
        (namespace === 'mysql-adapter' && code === MARIADB_SOCKET_CLOSED) ||
        classifyPgConnectionLoss(message, hasStringCode) === 'timeout'
      );
    })
  );
}

/**
 * Whether a readiness probe's failure means the service was not reached: it was
 * unavailable, or the connection was lost under the probe. A driver's own
 * `TimeoutError` says only that no answer came, so it is not that, whatever
 * socket code it carries, unless that code names a failed connect.
 *
 * Internal.
 *
 * @param error - The thrown value
 * @param adapterType - The adapter that threw, as for `classifyDriverError`
 * @returns `true` when the probe answers `false` rather than rejecting
 */
export function isUnreachableProbe(error: unknown, adapterType: DatabaseAdapterType): boolean {
  if (classifyDriverError(error, adapterType) === 'unavailable') return true;
  if (
    causeChainMembers(error).some(({ names, name }) => (names ?? [name]).includes('TimeoutError'))
  )
    return false;
  return isConnectionLostMidCall(error, adapterType);
}

/**
 * Whether the backend left a call unconfirmed, so the write may have been
 * applied. MongoDB: it applied the write without meeting the write concern
 * (`MongoWriteConcernError`), or interrupted the call (`11601`). PostgreSQL:
 * SQLSTATE `08007`, whether the transaction committed was never reported, and
 * every other five-character class 08 code except `08001`, `08003` and
 * `08004`, which mean no connection existed. Bigtable: gRPC `14` unless its
 * detail text says nothing was sent.
 *
 * Internal.
 *
 * @param error - The thrown value
 * @param adapterType - The adapter that threw; the number is read only for MongoDB and Bigtable
 * @returns `true` when the outcome is unknown for one of these reasons
 */
export function isUnconfirmedCall(
  error: unknown,
  adapterType?: DatabaseAdapterType,
  site?: 'transaction-work' | 'commit',
): boolean {
  return membersAtSite(error, site).some((member) => {
    const { code, names, message } = member;
    return (
      (site === 'commit' && isReachabilityCode(code) && socketOutcome(member) === 'timeout') ||
      names?.includes('MongoWriteConcernError') === true ||
      (adapterType === 'mongodb' && code === MONGO_INTERRUPTED) ||
      (typeof code === 'string' &&
        PG_CONNECTION_EXCEPTION.test(code) &&
        !PG_CONNECTION_ABSENT.has(code)) ||
      (adapterType === 'bigtable' && code === GRPC_UNAVAILABLE && !bigtableNothingSent(message))
    );
  });
}

/**
 * The class 22 codes and mysql2's length, range, wrong-type and wrong-value
 * code names a supplied value can cause; see {@linkcode isValueTypeRefusal}.
 */
const VALUE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  '22P02',
  '22001',
  '22003',
  '22007',
  '22008',
  '22021',
  '22P05',
  'ER_DATA_TOO_LONG',
  'ER_WARN_DATA_OUT_OF_RANGE',
  'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
  'ER_TRUNCATED_WRONG_VALUE',
  'ER_WRONG_VALUE',
  'WARN_DATA_TRUNCATED',
  'ER_JSON_DOCUMENT_TOO_DEEP',
]);

/**
 * The numeric strings Prisma's MySQL adapter reports for a refused value
 * (`1265` data truncated, such as a value an `ENUM` lacks, `1366` wrong type
 * for a column, `1292` truncated wrong value, `1525` wrong
 * value for a temporal column, `3157` JSON document too deep), read only from that adapter's cause
 * (`namespace === 'mysql-adapter'`): a bare numeric string is not a
 * value-refusal signal in any other namespace.
 */
const MARIADB_VALUE_REFUSAL_CODES: ReadonlySet<string> = new Set([
  '1265',
  '1366',
  '1292',
  '1525',
  '3157',
]);

/**
 * DynamoDB's words for a key value of another type than the key's. It reports
 * them, and every other refused input, as one `ValidationException`. A lookup
 * whose key names other attributes than the table's gets the second sentence too.
 */
const DYNAMO_KEY_REFUSAL =
  /Type mismatch for key|provided key element does not match the schema|parameter type does not match schema type/;

/** The value refusals of repositories; {@linkcode isValueTypeRefusal} adds more for cursors. */
function isValueRefusal({ code, name, kind, namespace, message }: DriverErrorMembers): boolean {
  return (
    (name === 'ValidationException' &&
      typeof message === 'string' &&
      DYNAMO_KEY_REFUSAL.test(message)) ||
    (typeof code === 'string' && VALUE_REFUSAL_CODES.has(code)) ||
    (namespace === 'mysql-adapter' &&
      typeof code === 'string' &&
      MARIADB_VALUE_REFUSAL_CODES.has(code)) ||
    name === 'PrismaClientValidationError' ||
    (name === 'PrismaClientKnownRequestError' &&
      (code === 'P2000' || code === 'P2020' || code === 'P2007')) ||
    kind === 'LengthMismatch' ||
    kind === 'ValueOutOfRange'
  );
}

/**
 * Whether a classified conflict is a lock acquisition timeout.
 * @param error - Driver rejection
 * @param adapterType - The driver namespace
 * @returns Whether a lock timeout refused the write
 */
export function isLockTimeout(
  error: unknown,
  adapterType?: DatabaseAdapterType,
  site?: 'transaction-work' | 'commit',
): boolean {
  if (classifyDriverError(error, adapterType, site) !== 'conflict') return false;
  return membersAtSite(error, site).some(
    ({ code, namespace }) =>
      code === '55P03' ||
      code === 'ER_LOCK_WAIT_TIMEOUT' ||
      (namespace === 'mysql-adapter' && code === '1205'),
  );
}

/**
 * Whether the database refused a supplied value as the wrong type for its
 * column: a SQLSTATE input refusal (`22001` too long,
 * `22P02` invalid text representation, `22003` numeric value out of range,
 * `22007` invalid datetime format, `22008` datetime field overflow, `22021` a NUL
 * character in text, `22P05` a Unicode escape a JSON column cannot take)
 * anywhere in the cause chain, Prisma's input errors and adapter kinds, or mysql2's
 * length, range, wrong-type, wrong-value and JSON-depth codes (numeric codes are
 * read only from Prisma's MySQL adapter cause). Prisma client validation runs
 * before any SQL. The other class 22 codes count too, except division by zero (`22012`), a data fault the server
 * computes.
 *
 * Internal. The Drizzle and Prisma keyset pages use it to answer a forged,
 * well-formed cursor carrying a mistyped value with `InvalidCursorError`
 * instead of a masked `500` (M113g, plan §3.5a). Reads go through the same
 * bounded, guarded cause walk as the classifier.
 *
 * @param error - The thrown value
 * @returns `true` when the backend rejected a value's type
 */
export function isValueTypeRefusal(error: unknown): boolean {
  return classificationMembers(error).some(
    (members) =>
      isValueRefusal(members) ||
      (typeof members.code === 'string' && /^22(?!012)[0-9A-Z]{3}$/.test(members.code)),
  );
}

/**
 * Whether Prisma refused a query for holding more values than one statement
 * takes (`P2029`). It refuses before it sends that statement.
 *
 * @param error - The thrown value
 * @returns `true` when the query holds too many values
 */
export function isTooManyValues(error: unknown): boolean {
  return classificationMembers(error).some(
    ({ name, code }) => name === 'PrismaClientKnownRequestError' && code === 'P2029',
  );
}

/**
 * Every PostgreSQL data exception (class 22), integrity violation (class 23)
 * and exceeded limit (class 54, such as a value too long for an index), and a
 * trigger's `RAISE EXCEPTION` with the default SQLSTATE (`P0001`).
 */
const PG_STATEMENT_REFUSAL = /^(?:(?:22|23|54)[0-9A-Z]{3}|P0001)$/;

/**
 * The mysql2 codes for a duplicate, a foreign key, a NOT NULL column, a CHECK
 * constraint, a trigger's plain `SIGNAL`, and the refused values that
 * {@link isValueRefusal} leaves out because they do not always blame the
 * caller. MariaDB's CHECK failure (4025) is not counted: mysql2 names it after
 * an unrelated MySQL error.
 */
const MYSQL_STATEMENT_REFUSALS: ReadonlySet<string> = new Set([
  'ER_DUP_ENTRY',
  'ER_NO_REFERENCED_ROW',
  'ER_NO_REFERENCED_ROW_2',
  'ER_ROW_IS_REFERENCED',
  'ER_ROW_IS_REFERENCED_2',
  'ER_BAD_NULL_ERROR',
  'ER_NO_DEFAULT_FOR_FIELD',
  'ER_CHECK_CONSTRAINT_VIOLATED',
  'ER_SIGNAL_EXCEPTION',
  'ER_WRONG_VALUE_FOR_TYPE',
  'ER_NO_PARTITION_FOR_GIVEN_VALUE',
  'ER_DATA_OUT_OF_RANGE',
  'ER_CANNOT_CONVERT_STRING',
  'ER_INVALID_JSON_TEXT',
  'ER_INVALID_JSON_TEXT_IN_PARAM',
  'ER_JSON_KEY_TOO_BIG',
]);

/**
 * Whether the database answered a statement with its own refusal: a duplicate,
 * a refused value or another constraint. A database that has stopped answering
 * cannot send one, so the Drizzle adapter counts it as progress beside the
 * calls that resolve. Timeouts, lost connections and pool refusals carry other
 * codes and are not one. A refusal with a code outside the two lists, such as a
 * trigger's own PostgreSQL `ERRCODE`, is not counted, which errs towards not
 * ready. `docs/database-errors-health.md` lists every counted code.
 *
 * Internal.
 *
 * @param error - The thrown value
 * @returns `true` when the server refused the statement itself
 */
export function isStatementRefusal(error: unknown): boolean {
  return classificationMembers(error).some(
    (member) =>
      isValueRefusal(member) ||
      (typeof member.code === 'string' &&
        (PG_STATEMENT_REFUSAL.test(member.code) || MYSQL_STATEMENT_REFUSALS.has(member.code))),
  );
}

/**
 * PostgreSQL or Prisma refused repository input, separate from transient classification.
 * @param error - The thrown driver rejection
 * @returns The input refusal, or null for other driver conditions
 * @since 0.11.0
 */
export function refusedInputOf(
  error: unknown,
): { kind: 'unknown-field'; field: string } | { kind: 'value' } | null {
  const candidates = classificationMembers(error);
  for (const { name, message } of candidates) {
    if (name === 'PrismaClientValidationError' && typeof message === 'string') {
      // Prisma renders the whole invocation, payload values included, above
      // its summary line, so only a match that STARTS a line is Prisma's own:
      // a rendered value sits indented after its key, and its newlines are
      // escaped. The last such line wins (M119e audit F-2).
      const field = [...message.matchAll(/^Unknown argument `([^`]+)`/gm)].at(-1)?.[1];
      if (field !== undefined) return { kind: 'unknown-field', field };
    }
  }
  return candidates.some(isValueRefusal) ? { kind: 'value' } : null;
}

/**
 * Replace Prisma's query-rendering diagnostic with a value-free refusal cause.
 * Internal; other drivers retain the service's existing scrubber.
 * @param error - The thrown driver rejection
 * @returns A fresh diagnostic carrying only Prisma's name and code, when present
 */
export function prismaRefusalCause(error: unknown): Error | undefined {
  const prisma = causeChainMembers(error).find(
    ({ name }) =>
      name === 'PrismaClientValidationError' || name === 'PrismaClientKnownRequestError',
  );
  if (prisma === undefined) return undefined;
  const code = typeof prisma.code === 'string' ? ` ${prisma.code}` : '';
  return Object.assign(new Error(`Prisma refused the input (${String(prisma.name)}${code}).`), {
    name: String(prisma.name),
  });
}

/** pg's connection-loss texts, authoritative only on a chain without string codes. */
function classifyPgConnectionLoss(
  message: unknown,
  hasStringCode: boolean,
): 'unavailable' | 'timeout' | null {
  if (hasStringCode || typeof message !== 'string') return null;
  if (PG_NOT_QUERYABLE_ANCHORS.has(message)) return 'unavailable';
  if (message === PG_TERMINATED_ANCHOR) return 'timeout';
  return null;
}

/** Fixed pg timeout messages are authoritative only on a chain without string codes. */
function classifyPgTimeout(
  message: unknown,
  hasStringCode: boolean,
): 'unavailable' | 'timeout' | null {
  if (hasStringCode) return null;
  if (message === PG_POOL_TIMEOUT_ANCHOR || message === PG_NEW_CONNECTION_TIMEOUT_ANCHOR) {
    return 'unavailable';
  }
  if (message === PG_QUERY_TIMEOUT_ANCHOR) return 'timeout';
  return null;
}

/**
 * The objects of a cause chain — the error itself, then each `cause` hop —
 * bounded by `MAX_CAUSE_DEPTH` and stopping at a cycle or at a non-object.
 *
 * The one walk that reads driver SIGNALS: the classifier uses it, and so does
 * the outbox bridge's startup check, so the two cannot disagree about how deep
 * a signal may sit or what a cyclic chain is. The scrub walks grouped `errors`
 * as well, to the same depth, because a log prints them.
 *
 * @param error - The thrown value
 * @returns The chain's objects, outermost first
 */
export function causeChain(error: unknown): object[] {
  const visited = new Set<unknown>();
  const chain: object[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) break;
    if (visited.has(current)) break; // cyclic cause chain
    visited.add(current);
    chain.push(current);
    current = causeOf(current);
  }
  return chain;
}

function socketStage(value: object): Pick<DriverErrorMembers, 'syscall' | 'aggregate'> {
  try {
    return {
      syscall: (value as { syscall?: unknown }).syscall,
      aggregate: value instanceof AggregateError,
    };
  } catch {
    return {};
  }
}

/**
 * Reads the classifier members of every error in a cause chain.
 */
function causeChainMembers(error: unknown): DriverErrorMembers[] {
  const candidates: DriverErrorMembers[] = [];
  for (const member of causeChain(error)) {
    const members = safeMembers(member);
    if (members !== undefined) {
      candidates.push(members);
    }
  }
  return candidates;
}

/**
 * The classifier fields read from one driver error.
 */
type DriverErrorMembers = {
  code: unknown;
  name: unknown;
  names?: readonly string[];
  labels: readonly unknown[] | undefined;
  message: unknown;
  syscall?: unknown;
  aggregate?: boolean;
  /** Prisma driver adapter codes can include numeric strings. */
  namespace?: 'mysql-adapter' | 'prisma-driver';
  /** Prisma's portable driver-adapter discriminant, independent of numeric code namespaces. */
  kind?: unknown;
};

/** Node's message for a socket that closed before the TLS setup ended; it carries no `syscall`. */
const TLS_NOT_ESTABLISHED =
  'Client network socket disconnected before secure TLS connection was established';

function isReachabilityCode(code: unknown): boolean {
  return code === 'EHOSTUNREACH' || code === 'ENETUNREACH';
}

/** Whether a commit failed to reach its backend before sending. */
export function commitConnectionUnavailable(error: unknown): boolean {
  return classificationMembers(error).some(
    (member) => isReachabilityCode(member.code) && socketOutcome(member) === 'unavailable',
  );
}

function socketOutcome({
  code,
  syscall,
  aggregate,
  message,
}: DriverErrorMembers): 'timeout' | 'unavailable' | null {
  if (!isConnectionFaultCode(code)) return null;
  if (isReachabilityCode(code)) {
    return syscall === 'read' || syscall === 'write' ? 'timeout' : 'unavailable';
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT') {
    return aggregate ||
      syscall === 'connect' ||
      syscall === 'getaddrinfo' ||
      message === TLS_NOT_ESTABLISHED
      ? 'unavailable'
      : 'timeout';
  }
  return 'unavailable';
}

function mongoNetworkOutcome(
  candidates: readonly DriverErrorMembers[],
): 'timeout' | 'unavailable' | undefined {
  // The driver raises this subclass on connections in use, so a call may have run.
  if (candidates.some(({ names }) => names?.includes('PoolClearedOnNetworkError')))
    return 'timeout';
  if (candidates.some(({ names }) => names?.includes('MongoPoolClearedError')))
    return 'unavailable';
  if (!candidates.some(({ names }) => names?.includes('MongoNetworkError'))) return undefined;
  if (candidates.some(({ labels }) => labels?.includes('HandshakeError'))) return 'unavailable';
  if (
    candidates.some(
      ({ names }) =>
        names?.includes('MongoNetworkError') && !names.includes('MongoNetworkTimeoutError'),
    )
  )
    return 'timeout';
  return undefined;
}

/**
 * Classifies machine-readable driver signals.
 *
 * A code or Mongo label is a driver-supplied classifier, so it outranks names
 * and messages from wrappers elsewhere in the cause chain.
 */
function classifyStructured(
  members: DriverErrorMembers,
  adapterType: DatabaseAdapterType | undefined,
  mongoLoss: 'timeout' | 'unavailable' | undefined,
): DriverErrorClass | null {
  const { code, labels, namespace, kind, message } = members;
  if (kind === 'UniqueConstraintViolation') return 'duplicate';
  if (kind === 'TransactionWriteConflict') return 'conflict';
  if (kind === 'ForeignKeyConstraintViolation' || kind === 'RestrictViolation')
    return 'foreign-key';
  if (kind === 'NullConstraintViolation') return 'not-null';
  if (kind === 'ConnectionClosed' || kind === 'SocketTimeout') return 'timeout';
  if (kind === 'DatabaseNotReachable' || kind === 'TooManyConnections') return 'unavailable';
  // 1. Numeric codes have backend-local namespaces: Mongo's `10` means
  //    CannotMutateObject while Bigtable's gRPC `10` means ABORTED. Only read
  //    them when the active adapter identifies the namespace. An unmatched
  //    numeric code still does not veto the Mongo label below.
  if (typeof code === 'number') {
    if (adapterType === 'mongodb' && code === MONGO_DUPLICATE_KEY) return 'duplicate';
    if (adapterType === 'mongodb' && code === MONGO_NOT_WRITABLE_PRIMARY) return 'unavailable';
    if (adapterType === 'mongodb' && code === MONGO_MAX_TIME_MS_EXPIRED) return 'timeout';
    if (adapterType === 'bigtable') {
      if (code === 4) return 'timeout';
      if (code === GRPC_ABORTED) return 'conflict';
      if (code === GRPC_UNAVAILABLE) return 'unavailable';
    }
    if (adapterType === 'cosmos') {
      if (code === COSMOS_RETRY_WITH) return 'conflict';
      if (code === COSMOS_CONFLICT) return 'duplicate';
      if (code === COSMOS_TOO_MANY_REQUESTS || code === COSMOS_UNAVAILABLE) return 'unavailable';
    }
  }

  // 2. A string code — SQLSTATE (or Prisma's mapping of it). The whitelisted
  //    `40001` and `40P01` states mean the transaction rolled back and may be
  //    retried. Other class-40 states, including `40003` completion-unknown,
  //    do not establish that outcome and stay masked. Class `08` is
  //    "Connection Exception"; `57P03` is the server
  //    refusing connections. A matched string code is FINAL: SQLSTATE
  //    classes are the backend's own classifier and outrank any text.
  if (typeof code === 'string' && namespace === 'mysql-adapter') {
    if (MARIADB_UNAVAILABLE_CODES.has(code)) return 'unavailable';
    if (code === MARIADB_SOCKET_CLOSED) return 'timeout';
    if (code === '1205') return 'conflict';
    if (
      code === '4025' &&
      typeof message === 'string' &&
      /^(?:CHECK constraint failed|CONSTRAINT .+ failed for )/s.test(message)
    )
      return 'check';
  }
  if (typeof code === 'string') {
    if (DUPLICATE_KEY_CODES.has(code)) return 'duplicate';
    if (
      code === '23514' ||
      code === 'ER_CHECK_CONSTRAINT_VIOLATED' ||
      code === 'ER_CONSTRAINT_FAILED'
    )
      return 'check';
    if (code === '57014' || code === 'ER_QUERY_TIMEOUT') return 'timeout';
    if (namespace !== undefined) {
      if (code === '3819') return 'check';
      if (code === '3024') return 'timeout';
    }
    if (
      code === '23503' ||
      code === '23001' ||
      code === 'P2003' ||
      code === 'ER_NO_REFERENCED_ROW_2' ||
      code === 'ER_ROW_IS_REFERENCED_2'
    )
      return 'foreign-key';
    if (
      code === '23502' ||
      code === 'P2011' ||
      code === 'ER_BAD_NULL_ERROR' ||
      code === 'ER_NO_DEFAULT_FOR_FIELD'
    )
      return 'not-null';
    if (code === 'P1017' || code === 'P1008' || code === 'TimeoutError') return 'timeout';
    if (code === '55P03' || code === 'ER_LOCK_WAIT_TIMEOUT') return 'conflict';
    if (UNAVAILABLE_CODES.has(code)) return 'unavailable';
    if (MYSQL2_POOL_SATURATION_CODES.has(code)) return 'unavailable';
    if (code === MYSQL_CONNECTION_LOST) return 'timeout';
    // mysql2's per-query `timeout` bound: the driver gave up waiting, and the
    // statement may have run, so this is a bound, not a refusal to send.
    if (code === MYSQL_QUERY_BOUND_TIMEOUT) return 'timeout';
    if (code === PG_CANNOT_CONNECT_NOW) return 'unavailable';
    if (code === PRISMA_WRITE_CONFLICT) return 'conflict';
    if (code === 'ER_LOCK_DEADLOCK') return 'conflict';
    if (code === '40001' || code === '40P01') return 'conflict';
    // SQLSTATE class 08 (connection exception): exactly five characters, so an
    // application code such as `08-PHONE-INVALID` is not read as one. Every
    // outcome-unknown code of the class never reaches this rule — the
    // classifier asks `isUnconfirmedCall` first — so only the codes that mean
    // no connection existed (`08001`, `08003`, `08004`) answer `unavailable`
    // here.
    if (/^08[0-9A-Z]{3}$/.test(code)) return 'unavailable';
    // A bare net error (e.g. DynamoDB Local refusing a connection) carries
    // errno rather than the SDK's TimeoutError/NetworkingError name.
    const socket = socketOutcome(members);
    if (socket !== null) return mongoLoss === 'unavailable' ? mongoLoss : socket;
  }

  // 3. MongoDB carries its conflict signal as an error LABEL, not a code —
  //    measured on a real replica set: `code=112 codeName=WriteConflict,
  //    errorLabels=["TransientTransactionError"]`.
  if (labels?.includes(MONGO_TRANSIENT_TRANSACTION_ERROR)) return 'conflict';

  return null;
}

/**
 * Classifies fallback signals after no structured rule matched the cause chain.
 */
function classifyFallback(
  { names, name, message }: DriverErrorMembers,
  mongoLoss: 'timeout' | 'unavailable' | undefined,
  pgTimeout: 'unavailable' | 'timeout' | null,
): DriverErrorClass | null {
  // Driver error names, for the signals no code is carried on. These are
  //    `name` STRINGS, deliberately — the classifier sees foreign objects,
  //    not classes it could `instanceof`.
  for (const candidateName of names ?? (typeof name === 'string' ? [name] : [])) {
    const name = candidateName;
    // Before the pool-cleared name it extends: this one interrupts a running call.
    if (name === 'PoolClearedOnNetworkError') return 'timeout';
    if (name === 'MongoNetworkError') return mongoLoss ?? 'timeout';
    if (name === 'MongoNetworkTimeoutError' && mongoLoss === 'unavailable') return mongoLoss;
    if (name === 'MongoNetworkTimeoutError' || name === 'MongoOperationTimeoutError')
      return 'timeout';
    if (name === 'TransactionConflictException') return 'conflict'; // DynamoDB
    if (
      name === 'MongoServerSelectionError' ||
      name === 'MongoWaitQueueTimeoutError' ||
      name === 'MongoPoolClearedError'
    ) {
      return 'unavailable';
    }
    // The AWS SDK's own network failures. These names are generic, which is
    // why the code arms run first: a typed signal always wins over a name.
    if (name === 'TimeoutError') return 'timeout';
    if (name === 'NetworkingError') return 'unavailable';
  }

  // Message anchors — node-postgres connection/query timeouts and SQLite's
  //    unique violation. SQLite may carry ERR_SQLITE_ERROR. Reached last, only
  //    after every structured signal missed; each is pinned by a test against
  //    the real engine.
  if (pgTimeout !== null) return pgTimeout;
  if (typeof message === 'string') {
    const text = message.startsWith('D1_ERROR: ') ? message.slice('D1_ERROR: '.length) : message;
    if (text.startsWith('FOREIGN KEY constraint failed')) return 'foreign-key';
    if (text.startsWith('NOT NULL constraint failed:')) return 'not-null';
    if (text.startsWith('CHECK constraint failed')) return 'check';
    if (
      message.startsWith(SQLITE_UNIQUE_ANCHOR) ||
      message.startsWith(`D1_ERROR: ${SQLITE_UNIQUE_ANCHOR}`)
    )
      return 'duplicate';
  }

  return null;
}

/**
 * Reads the classifier members once, guarded, into locals.
 *
 * A `SyntaxError`-shaped getter on a hostile value reads as "no members"
 * rather than throwing into the error path.
 */
function safeMembers(value: object): DriverErrorMembers | undefined {
  try {
    const candidate = value as {
      code?: unknown;
      name?: unknown;
      message?: unknown;
      errorLabels?: unknown;
    };
    const names = prototypeNames(value);
    const refused = refusedMongoWrite(value, names);
    // Nothing was stored, so the refusal is the answer, not the write concern.
    if (refused !== undefined) {
      return { code: refused, name: undefined, message: candidate.message, labels: undefined };
    }
    const code = candidate.code;
    return {
      code,
      ...(isConnectionFaultCode(code) ? socketStage(value) : {}),
      name: names[0],
      names,
      message: candidate.message,
      labels: Array.isArray(candidate.errorLabels) ? candidate.errorLabels : undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * The code of a write MongoDB refused beside a missed write concern. The driver
 * throws the write-concern error first and leaves the refusal in its `result`.
 */
function refusedMongoWrite(value: object, names: readonly string[]): number | undefined {
  if (!names.includes('MongoWriteConcernError')) return undefined;
  const { result } = value as { result?: { writeErrors?: readonly { code?: unknown }[] } | null };
  const code = result?.writeErrors?.[0]?.code;
  return typeof code === 'number' ? code : undefined;
}

/**
 * Collects `name` along the prototype chain, at most eight levels. Each level
 * reads only its OWN `name` descriptor, so an inherited lookup cannot reach
 * past the bound; a getter runs against the original value.
 */
function prototypeNames(value: object): string[] {
  const names: string[] = [];
  const visited = new Set<object>();
  let current: object | null = value;
  for (let depth = 0; depth < 8 && current !== null; depth++) {
    if (visited.has(current)) break;
    visited.add(current);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(current, 'name');
      const name: unknown =
        descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(value);
      if (typeof name === 'string') names.push(name);
      current = Object.getPrototypeOf(current) as object | null;
    } catch {
      break;
    }
  }
  return names;
}

/**
 * Read only database-specific members at the transaction-work boundary.
 * Application causes are opaque; a real query-wrapper shape is the one exception.
 * @param error - Value thrown by transaction work
 * @param site - Transaction work restricts both the chain and signal vocabulary
 * @returns The members this interception site may read
 */
function membersAtSite(error: unknown, site?: 'transaction-work' | 'commit'): DriverErrorMembers[] {
  if (site !== 'transaction-work') return classificationMembers(error);
  if (typeof error !== 'object' || error === null) return [];
  let candidate: object = error;
  try {
    // A numeric HTTP `statusCode` marks an HTTP-layer error (the framework's
    // `HttpError`, an HTTP client's error): it stays the application's own,
    // whatever its message or code copies from a driver (audit F-2). The same
    // holds for the cause a Drizzle wrapper carries (a cache or type-parser
    // error). Cosmos SDK errors are unaffected: `RequestHandler` sets the
    // status on `code`, with `headers`, `activityId` and `substatus`, and no
    // `statusCode`.
    if (hasNumericStatusCode(error)) return [];
    const wrapper = error as { query?: unknown; params?: unknown; cause?: unknown };
    if (
      error instanceof Error &&
      typeof wrapper.query === 'string' &&
      Array.isArray(wrapper.params) &&
      typeof wrapper.cause === 'object' &&
      wrapper.cause !== null
    )
      candidate = wrapper.cause;
    if (candidate !== error && hasNumericStatusCode(candidate)) return [];
  } catch {
    return [];
  }
  const members = safeMembers(candidate);
  if (members === undefined) return [];
  // Do not search an application's cause chain. Prisma's adapter payload belongs
  // to this member, but it does not grant permission to inspect a deeper cause.
  const adapter = prismaAdapterCause(candidate);
  const candidates = adapter === undefined ? [members] : [members, adapter];
  return candidates.map((own) => {
    const { code } = own;
    const excludedCode =
      typeof code === 'number' || isConnectionFaultCode(code) || code === 'TimeoutError';
    const names = (own.names ?? []).filter(
      (name) => name !== 'TimeoutError' && name !== 'NetworkingError',
    );
    // Drop only the foreign-call signals: Mongo labels and database-specific
    // names remain authoritative beside a numeric code or an errno.
    return { ...own, code: excludedCode ? undefined : code, names, name: names[0] };
  });
}

/** Whether a value carries an HTTP-layer numeric `statusCode`; a throwing read propagates. */
function hasNumericStatusCode(value: object): boolean {
  return typeof (value as { statusCode?: unknown }).statusCode === 'number';
}

/** Unknown commit acknowledgements cannot be translated as server refusals. */
export function hasUnknownCommitResult(error: unknown): boolean {
  return classificationMembers(error).some(({ labels }) =>
    labels?.includes('UnknownTransactionCommitResult'),
  );
}

/**
 * Reads one `cause` hop, guarded the same way.
 */
function causeOf(value: object): unknown {
  try {
    const candidate = value as { cause?: unknown };
    return candidate.cause;
  } catch {
    return undefined;
  }
}
