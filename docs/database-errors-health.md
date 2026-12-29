# Database: errors, bounds and health

What a client receives when the database refuses a write or a query, how to bound a call on each
driver, and how `@setu-ts/database-plugin` reports health, readiness and migrations. The
[package README](../packages/database-plugin/README.md) covers installation and the repository
surface.

## What a driver condition returns to the client

The classifier maps seven driver conditions at `DatabaseService`. Repository input refusals also map
to 400 when the call names an entity, and a refused query option answers 400 on every adapter. The
same status can require different client actions:

| Condition and driver signals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Thrown as                                             | Served status |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------- |
| Write conflict: SQLSTATE `40001`/`40P01`, Prisma `P2034`, mysql2 `ER_LOCK_DEADLOCK`, adapter kind `TransactionWriteConflict`, MongoDB `TransientTransactionError`, DynamoDB `TransactionConflictException`, Bigtable gRPC `10` (`ABORTED`), Cosmos `449`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `SerializationConflictError`, reason `write-conflict` | 409           |
| Lock wait timeout: `55P03`, `ER_LOCK_WAIT_TIMEOUT`, mariadb `1205` only inside Prisma's `kind: 'mysql'` adapter cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `SerializationConflictError`, reason `lock-timeout`   | 409           |
| Unavailable: SQLSTATE `08001`/`08003`/`08004` (no connection existed), `57P01`/`57P03`, Prisma `P1001`/`P2028`, adapter kind `DatabaseNotReachable`, mysql2 `ER_SERVER_SHUTDOWN`, libsql `SQLITE_BUSY`, MongoDB server-selection (unless its cause is a connection reset)/wait-queue/pool-cleared names and a network error of the handshake, Bigtable gRPC `14` whose detail text says nothing was sent, Cosmos `429`/`503`, `NetworkingError`, and a socket error of a failed connect                                                                                                                                                                                                                                           | `DatabaseUnavailableError`, reason `unreachable`      | 503           |
| Connection limit: SQLSTATE `53300`, Prisma `P2037`, adapter kind `TooManyConnections`, mysql2 `ER_CON_COUNT_ERROR`/`ER_TOO_MANY_USER_CONNECTIONS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `DatabaseUnavailableError`, reason `unreachable`      | 503           |
| pg-pool acquire timeout: exact message `timeout exceeded when trying to connect`, with no string code in the chain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `DatabaseUnavailableError`, reason `pool-saturated`   | 503           |
| mysql2 pool refusal: `POOL_ENQUEUELIMIT` (queue full) or `POOL_CONNLIMIT` (`waitForConnections: false`, every connection busy), from mysql2 3.26.7, the first release with these codes; nothing was sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `DatabaseUnavailableError`, reason `pool-saturated`   | 503           |
| Per-tenant pool wait: `acquireTimeoutMs` elapsed at the `maxOpen` bound, no slot freed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `DatabaseUnavailableError`, reason `pool-saturated`   | 503           |
| On Cloudflare Workers: `acquireTimeoutMs` elapsed while another request was opening the tenant's database; a wait for a slot counts too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `DatabaseUnavailableError`, reason `unreachable`      | 503           |
| New pg connection handshake timeout: `Connection terminated due to connection timeout`, with no string code in the chain                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `DatabaseUnavailableError`, reason `unreachable`      | 503           |
| Bound elapsed: `Query read timeout`, `TimeoutError`, Cosmos `code: 'TimeoutError'`, Bigtable gRPC `4` (`DEADLINE_EXCEEDED`), Prisma `P1008`, adapter kind `SocketTimeout`, mysql2 `PROTOCOL_SEQUENCE_TIMEOUT` (its per-query `timeout`), MongoDB `MongoNetworkTimeoutError`/`MongoOperationTimeoutError`; a statement the database cancelled: PostgreSQL `57014` (`statement_timeout`), MySQL `ER_QUERY_TIMEOUT` (`max_execution_time`; `3024` only inside Prisma's adapter cause)                                                                                                                                                                                                                                                | `DatabaseTimeoutError`, reason `bound`                | 504           |
| Connection lost mid-call: Prisma `P1017`, adapter kind `ConnectionClosed`, mysql2 `PROTOCOL_CONNECTION_LOST`, the pg terminated-connection anchor, namespaced mariadb `45009`, `MongoNetworkError`, or a socket error that is not a failed connect: `ECONNRESET`/`EPIPE`/`ETIMEDOUT`, and `EHOSTUNREACH`/`ENETUNREACH` with `syscall` `read` or `write`                                                                                                                                                                                                                                                                                                                                                                           | `DatabaseTimeoutError`, reason `connection-lost`      | 504           |
| Unconfirmed (since 0.15.0): MongoDB `MongoWriteConcernError`, whatever code it carries, unless the server also refused the write (that answers as the refusal), or `11601` (`Interrupted`); PostgreSQL `08007` (transaction resolution unknown) and every other five-character class `08` code except `08001`/`08003`/`08004`; Bigtable gRPC `14` unless its detail text says nothing was sent                                                                                                                                                                                                                                                                                                                                    | `DatabaseTimeoutError`, reason `unconfirmed`          | 504           |
| Duplicate key: `23505`, `P2002`, adapter kind `UniqueConstraintViolation`, `ER_DUP_ENTRY`, MongoDB `11000`, Cosmos `409`, SQLite `UNIQUE constraint failed:` or `D1_ERROR: UNIQUE constraint failed:`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `DuplicateKeyError`                                   | 409           |
| Foreign key / restrict: `23503`/`23001`, `P2003`, kinds `ForeignKeyConstraintViolation`/`RestrictViolation`, `ER_NO_REFERENCED_ROW_2`/`ER_ROW_IS_REFERENCED_2`, SQLite `FOREIGN KEY constraint failed` or `D1_ERROR: FOREIGN KEY constraint failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `ForeignKeyViolationError`                            | 409           |
| NOT NULL: `23502`, `P2011`, kind `NullConstraintViolation`, `ER_BAD_NULL_ERROR`/`ER_NO_DEFAULT_FOR_FIELD`, SQLite `NOT NULL constraint failed:` or `D1_ERROR: NOT NULL constraint failed:`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `NotNullViolationError`                               | 400           |
| CHECK constraint: SQLSTATE `23514`, MySQL `ER_CHECK_CONSTRAINT_VIOLATED` and MariaDB `ER_CONSTRAINT_FAILED` (`3819` and `4025` only inside Prisma's adapter cause), SQLite `CHECK constraint failed` or `D1_ERROR: CHECK constraint failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `CheckConstraintViolationError`                       | 400           |
| Refused field value, on repository calls only: `22P02`, `22001`, `22003`, `22007`, `22008`, `22021`; `PrismaClientValidationError`; `P2000`/`P2007`/`P2020` on `PrismaClientKnownRequestError`; kinds `LengthMismatch`/`ValueOutOfRange`; `ER_DATA_TOO_LONG`/`ER_WARN_DATA_OUT_OF_RANGE`/`ER_TRUNCATED_WRONG_VALUE_FOR_FIELD`/`ER_TRUNCATED_WRONG_VALUE`/`ER_WRONG_VALUE`/`WARN_DATA_TRUNCATED`/`ER_JSON_DOCUMENT_TOO_DEEP`; since 0.15.0 a DynamoDB `ValidationException` that names a key of the wrong type, a Cosmos DB document id that is not text, and a value in a Bigtable key that is not text or a number; mariadb `1265` (since 0.15.0)/`1366`/`1292`/`1525`/`3157` only inside Prisma's `kind: 'mysql'` adapter cause | `InvalidFieldValueError`                              | 400           |

Numeric driver codes are read only in their backend's namespace. Prisma adapter kinds are read from
`meta.driverAdapterError.cause`, even without `originalCode`. mariadb numeric strings are read only
from that adapter cause with `kind: 'mysql'`; `45028` is an unavailable pool timeout, not pg-pool
saturation, and `1265`/`1366`/`1292`/`1525`/`3157` there are refused values. `1265` is what an
`ENUM` column answers for a value it lacks, and `3157` is JSON that nests more than 100 levels.
MySQL raises 1525 when a filter compares a date column with a non-date string sent as text (`=` or
`<`, but not an `IN` list); through `query()` the status is unchanged and only the value is dropped.

Structured signals are checked before generic names. A bare `TimeoutError` maps to 504, and so does
a connection errno that can follow a sent statement. A failed connect answers 503, also under a
`TimeoutError`: `ECONNREFUSED`, or `ETIMEDOUT` with `syscall: 'connect'`. An outer bare
`TimeoutError` over a `40001` cause remains a write conflict. Name matching walks guarded, bounded
prototype chains, so a subclass is read like its parent; `PoolClearedOnNetworkError`, which
interrupts a running call, is a lost connection. Unrecognised conditions keep their original error
path.

Under `rfc9457`, classified errors carry a problem `type` from `DATABASE_PROBLEM_TYPES` in
`@setu-ts/common`; the `default` response format is unchanged. `SerializationConflictError.reason`
distinguishes `write-conflict` from `lock-timeout`, and `DatabaseTimeoutError.reason` distinguishes
`bound`, `connection-lost` and `unconfirmed`. A pg-pool acquire timeout is
`DatabaseUnavailableError` with `reason: 'pool-saturated'` and type `database-pool-saturated` — so
are the tenant pool's bounded wait for a slot and mysql2's `POOL_ENQUEUELIMIT`/`POOL_CONNLIMIT` pool
refusals; other unavailable failures use `reason: 'unreachable'` and type `database-unavailable`.
The logged message follows the reason: a full pool had no free connection and sent nothing; for
`unreachable` the database was unavailable or could not be reached. A full pool the driver does not
name as one, such as the mariadb pool timeout `45028` or MongoDB's wait queue, stays `unreachable`.
Repository value refusals include SQLSTATE `22001`, Prisma `P2000`/`P2020` and
`LengthMismatch`/`ValueOutOfRange`, and mysql2 length, range, wrong-type and wrong-value codes, as
`InvalidFieldValueError`. See
[Database problem types](https://github.com/setu-ts/setu-ts/blob/main/docs/problem-types.md) for all
thirteen types, titles and client actions.

A `CheckConstraintViolationError` answers with the problem type `check-violation`, the fixed detail
`The write did not satisfy a database check constraint.`, and names no constraint. Its logged
`cause` reads `CHECK constraint failed: <name>` with the constraint's name and no row data.

`DuplicateKeyError` is exported from `@setu-ts/common`, not from this package, because more than one
package raises or recognises it (the D1 adapter in `@setu-ts/cloudflare-plugin`, and any store that
records "already processed" with a unique insert). Unlike a serialization conflict it is **not**
retryable: the same write fails the same way. The memory, DynamoDB and Bigtable adapters raise it
themselves, and it carries the targeted `entity` when the failing call names one. A duplicate found
at `commit()` (D1's batch, a Cosmos transactional batch, a DynamoDB `TransactWriteItems` cancelled
by a create's guard, a buffered memory or Bigtable create) is mapped too.

<!-- version:history -->

Since 0.14.0 a DynamoDB, Cosmos DB or Bigtable commit whose precondition failed (a conditional
write, or a buffered plain update of a row deleted meanwhile) or that DynamoDB cancelled with a
`TransactionConflict` reason is `SerializationConflictError` (`409`): each of those primitives
applies nothing when it refuses. Since 0.15.0 a memory or D1 commit whose conditional write no
longer matches is the same error. Commit also maps serialization and lock conflicts, foreign-key
violations, NOT NULL violations and CHECK violations: each is a server refusal. An
`UnknownTransactionCommitResult` label passes through, as do unavailable and timeout failures,
because their outcome can be unknown. Since 0.15.0 there are two exceptions: a MongoDB commit that
failed its write concern (`MongoWriteConcernError`) or was interrupted (`11601`), with or without
the label, and a commit that answered an outcome-unknown signal — a PostgreSQL class `08` code
except `08001`/`08003`/`08004`, or a Bigtable acknowledgement lost over gRPC `14` without a
nothing-sent detail — are `DatabaseTimeoutError` (`504`) with reason `unconfirmed`. The transaction
may be committed. A statement the database cancelled at the commit itself (`57014`, `3024`) stays
unclassified for the same reason.

<!-- version:history -->

**Through `query()` on MySQL (since 0.14.0).** Prisma reports a raw statement's failure as `P2010`,
with the driver error under `meta.driverAdapterError.cause`. Its `kind` is read on every connector:
`UniqueConstraintViolation` answers `409` as `DuplicateKeyError` and `TransactionWriteConflict`
answers `409` as `SerializationConflictError`, so a MySQL duplicate key (1062) or deadlock (1213)
through `query()` answers as it does on PostgreSQL. mysql2 reports a deadlock as `ER_LOCK_DEADLOCK`,
also `409`; InnoDB rolls the victim's whole transaction back, so a retry is safe.

<!-- version:history -->

**Connection loss during an outage.** The connection-loss signals measured during the `0.11.0`
outage runs are classified by one rule: if the server said the statement did not run, or the driver
refused before sending it, the answer is `DatabaseUnavailableError` (`503`); if the connection
dropped under a statement in flight, with no answer, it is `DatabaseTimeoutError` (`504`), because a
write's outcome is then unknown. Retry a write after a `504` only when it is idempotent.

<!-- version:history -->

| Driver        | `503` (not applied, for the signals listed)                                                                                  | `504` (outcome unknown)                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| node-postgres | SQLSTATE `57P01`; `Client has encountered a connection error and is not queryable`; `Client was closed and is not queryable` | `Connection terminated unexpectedly`                                                          |
| Prisma 7      | `P1001`, `P2028`; under `P2039`/`P2010`, the adapter's `originalCode` `57P01` (pg) or `45028`, `45013`, `1053` (mariadb)     | `P1017`/`ConnectionClosed`, `P1008`/`SocketTimeout`; adapter `originalCode` `45009` (mariadb) |
| mysql2        | `ER_SERVER_SHUTDOWN`; `Can't add new command when connection is in closed state` (since 0.14.0)                              | `PROTOCOL_CONNECTION_LOST`                                                                    |
| libsql        | `SQLITE_BUSY`                                                                                                                | —                                                                                             |
| MongoDB       | `MongoWaitQueueTimeoutError`, `MongoPoolClearedError`, code `10107`                                                          | `MongoNetworkTimeoutError`, `MongoOperationTimeoutError`, `PoolClearedOnNetworkError`         |

Since 0.15.0 `ECONNRESET`, `EPIPE`, `ETIMEDOUT` and `MongoNetworkError` answer `504`, on Cosmos and
DynamoDB too, unless the error says that the connection was never made (`syscall` `connect` or
`getaddrinfo`, an `AggregateError`, or MongoDB's `HandshakeError` label): then the answer is `503`.
`EHOSTUNREACH` and `ENETUNREACH` answer `504` only with `syscall` `read` or `write`. A connection
closed before its TLS setup ended answers `503`. A MongoDB server selection that failed over a
connection reset answers `504`. When the driver repeats a call by itself (MongoDB's `retryWrites`,
the AWS SDK), a `503` can also follow a first attempt that was sent: repeat a write after it only
when it is idempotent. When the driver marked its error as not worth repeating with `withRetryHint`,
the `503` or `504` error carries the same mark.

**A Drizzle transaction survives a lost connection.** A pg client checked out for a transaction has
no `'error'` listener of its own, so a backend killed mid-transaction used to exit the process. The
plugin attaches one to every checked-out client of the pool behind your `drizzleInstance` (through
pg-pool's `'acquire'`/`'release'` events) and logs the event at `warn`; the transaction's next
statement answers `503`.

<!-- version:history -->

**Database errors from transaction work (since 0.14.0).** Inside `db.transaction(async (uow) => …)`,
a driver error thrown by a native handle, including `getDrizzleTransaction`, is classified from its
own database-specific signals or a Drizzle query wrapper. An application error with a driver cause
stays itself, including an error carrying an HTTP status hint; bound values in its Drizzle cause are
still scrubbed. A frozen error whose cause must be relinked is replaced by a scrubbed copy, a plain
`Error` (or `AggregateError`) that keeps its name, message and any status hint but not its class.
Already-classified repository errors keep their hints.

Generic errno codes, AWS/Cosmos timeout names and numeric codes are excluded here, so a refused
webhook is not reported as database unavailability. An error with a numeric `statusCode` (an
`HttpError`, an HTTP client's error), thrown or as a Drizzle wrapper's cause, is never classified
here, whatever its message or code copies from a driver. Outside a transaction, `getDrizzleDatabase`
errors reach the application as thrown; inspect the Drizzle `cause` when handling them. Value
length/type refusals require a repository entity and remain unclassified through raw `query()` or
native transaction work.

Classified errors carry the scrubbed driver diagnostic as `cause` — the SQLSTATE and the failing
statement stay reachable for the log — and none serves driver text: the body's `detail` is a fixed
sentence. MySQL's wrong-type (1366), truncated-value (1292, whose quoted text can be a stored
value), wrong-value (1525, and 1411 for a function), no-partition (1526), out-of-range expression
(1690), character-set conversion (3854) and duplicate-entry (1062) causes are rebuilt from their
code, without mysql2's `sqlMessage` and `sql`; a duplicate entry keeps the name of the key it hit. A
CHECK refusal is rebuilt as `CHECK constraint failed` and the constraint's name, and a statement the
database cancelled as `The database cancelled the statement.` A PostgreSQL data exception (SQLSTATE
class 22) is rebuilt from its code too, and so is MongoDB's duplicate key (11000), which keeps the
index name and loses `keyValue`. An input Prisma refuses itself gets a fixed message on a repository
call; a native Prisma call inside `db.transaction` keeps Prisma's own message, which prints the
call's arguments, so that value reaches the log. Any other driver error keeps the driver's message,
on every database, and that message can itself quote a value: a trigger's own error text
(`RAISE EXCEPTION`, `SIGNAL`), a PostgreSQL cast such as `$1::regclass`, or a MySQL syntax error,
which quotes the statement near the fault. Drizzle's wrapper around such an error still loses its
bound values. The driver's own fields, such as mysql2's `sql` and `sqlMessage` or PostgreSQL's
`detail`, also stay on that `cause`: the framework's logger does not write them, so do not log the
raw `cause` yourself. On Prisma, a `P2010` (raw statement) or `P2039` (model query) error, whose
message embeds the driver's, is rebuilt when the driver error is one of the listed codes or a
PostgreSQL data exception (SQLSTATE class 22). Prisma's own duplicate error, `P2002`, is not
rebuilt: on MySQL its `meta.driverAdapterError` keeps the server's `Duplicate entry '<value>' …`
text, which the framework's logger does not write either. Outside `db.transaction`, an error from
`getDrizzleDatabase(...)` or a raw driver call is logged as the driver wrote it. The clean-up
follows nested causes five levels deep and is not a general log filter. It does not cover the
request paths that the [request logger](../packages/logger-plugin/README.md#request-logging) writes.

A database reports a refused input and bad stored data with the same codes. On a repository call, a
refused-value code that comes from a stored row or from a trigger therefore also answers `400`
`invalid-field-value` although the caller sent nothing wrong. Examples are a MySQL 1292 or 1366 for
a row an `update` or `delete` compares, and a PostgreSQL `22P02` when a numeric filter on a JSON
path meets stored text. When such a `400` surprises you, look at the `cause`: with Drizzle its chain
ends in the driver's code, while with Prisma it names at most Prisma's own code (such as `P2007` or
`P2039`), so check the statement on the database.

Unlike a `DatabaseUnavailableError`, a `DatabaseTimeoutError` does not say the operation did not
happen: the timed-out statement may have run, and with reason `unconfirmed` the write is often
stored already, so a write's outcome is unknown and a retry of a write must be idempotent. **No
classified answer carries `Retry-After`**: the hint channel has no header, and the framework holds
no honest horizon for a pool's saturation. A native Drizzle error thrown outside `db.transaction`
still bypasses this classifier. Inside transaction work the database-specific rule above applies.

## What a refused query returns to the client

`create` and `update` take an object of fields. Text, a list, bytes, `null` and `undefined` are
refused with `InvalidQueryError` (400) and the fixed detail `The write is not an object of fields.`
`updateVersioned` and `updateWhere` of `DatabaseTenantDataStore` refuse the same data. One write
names at most 10,000 fields; more is refused with the detail `The write names too many fields.` An
object in a field counts as one name. The tenant column, stamped fields, blind-index columns and the
version field of `updateVersioned` that the framework adds count too. Validate a request body first.

A query option that no adapter accepts is refused with `InvalidQueryError`, answered
**`400 Bad Request`** with the fixed detail `The query options are not valid.`, on every adapter and
before any query runs, except for a condition with too many values on Prisma for SQLite and SQL
Server, where earlier reads of the same call may have run:

- a `where` value that is `undefined`, `NaN`, an infinite number, an invalid `Date`, an array, a
  plain object, a `Map`, a `Set`, a promise or an instance with a field that begins with `$`; on
  Prisma also text that is not well-formed Unicode, and an instance that is not a `Date`, bytes, a
  decimal, a `prisma.<model>.fields` reference, `Prisma.DbNull`, `Prisma.JsonNull` or
  `Prisma.AnyNull`, and whose `toJSON()` does not return text, a finite number or a boolean (Prisma
  takes the reference only in a `filter` with `gt`, `gte`, `lt` and `lte`, and the three null values
  only in a `filter` with `eq` and `in` on a path inside a JSON field);
- a `where`, `orderBy` or `select` with more than 1,000 fields; in the condition of `updateWhere`
  and `deleteWhere` they are refused with `UnsupportedQueryFeatureError` (400);
- a `filter` with another operator than `eq`, `contains`, `gt`, `gte`, `lt`, `lte` and `in`, another
  node type than `comparison`, `and` and `or`, a `contains` value that is not text, another value
  that is not plain, more than 50 nested levels, the comparison included, or more than 1,000
  comparisons and groups inside the outermost one (on Prisma each value of an `in` on a path inside
  a JSON field counts as one more, and so does each whole number below -2,147,483,648 or above
  2,147,483,647 in an `in` on an `Int` or `Float` field), or paths of more than 10,000 names
  together below their fields;
- a sort direction other than `'asc'` or `'desc'`;
- a `where`, `orderBy`, `select`, `filter` or record-key field name that is empty, starts with `$`
  or is a reserved name such as `__proto__` (in a `filter` path, the names after the first may start
  with `$`);
- a `limit` other than `-1` or a whole number: `0` or more for a list, `1` or more for a page;
- a record key that is a boolean, a bigint, `null`, `undefined`, an array, a `Date`, bytes, a `Map`,
  a `Set`, a promise, `NaN`, an infinite number or an instance with a field that begins with `$`, or
  has a member `where` would refuse; on MongoDB also any record key on a collection with one key
  column, and a member that is not text or a number. A member that is missing or `undefined` is left
  to the adapter.

Two adapters also refuse a condition with too many values: Drizzle on PostgreSQL, CockroachDB and
MySQL above 65,000, where a path inside a document counts as one more value, and Prisma above
10,000, counted in the same way over `where` and `filter`. Prisma has a lower bound of its own for
one statement on SQLite (999 values) and SQL Server (2,098), the limit and the offset included.
Above it, a `findAll` without a sort, a limit or an offset may run as several statements; any other
read, `count` included, is refused with `InvalidQueryError` (400). Keep a query below the bound
there. D1 refuses a read that binds more than 100 values, the limit and the offset included, with
`CloudflareUnsupportedError`, a masked 500. Some databases take fewer than 1,000 conditions and
answer a masked 500 above their own limit: SQLite about 1,000 in one group (the `where` fields are a
group of their own), and DynamoDB 300 operators in one expression, which is about 150 conditions in
an `or`, and 100 values in one `in`.

Drizzle on MySQL compares a value in the type of its column, in `where`, a `filter`, a key and a
write condition: a number, bigint or boolean is sent as text to a text column, and a number column
refuses a `Date` and text that is not a number (a whole number for an integer column) with
`InvalidFieldValueError` (400), before the statement runs. A `timestamp` or `datetime` column takes
a `Date`, or text when it is declared with `mode: 'string'`. Without that mode, Drizzle refuses any
other value with a `TypeError`, a masked 500. A page cursor that holds a value of the wrong type for
its column is refused with `InvalidCursorError` (400).

On Drizzle and D1, `select`, `orderBy`, `where` and `filter` take the columns of the table; another
name is refused with `UnknownPayloadFieldError` (400), and so is one in a write condition on D1. The
memory adapter refuses a `select` or `orderBy` name that no stored row carries, once the entity
holds a row.

On Prisma, `select` takes the columns of the model; another name, such as a relation or a computed
field, is refused with `UnknownPayloadFieldError` (400), unless the client's models show no
`fields`. With such a client, check the names in `select` yourself.

The data of a Prisma write is refused with `InvalidFieldValueError` (400) when one field nests more
than 1,000 objects and lists, when an object in it has a `toStringTag` of `[object Decimal]` and
holds no finite decimal, or when the answer of a `toJSON()` holds an object with text in a `$type`
key. Prisma receives the answer that was checked: each `toJSON()` is called once for a write. MySQL
stores at most 100 levels, and more answers the same 400 on Prisma and Drizzle. A plain object with
a `$type` key is stored as it is, unless the key holds empty text, which is refused too. Inside an
object with text in `$type` the rules for `$type` do not apply; the others do.

On Prisma the data of a write names the columns of the model; another name, such as a relation, is
refused with `UnknownPayloadFieldError` (400), unless its value is `undefined` or `Prisma.skip`. A
client whose models show no `fields` cannot tell a relation from a JSON column, so there an object
or a function is refused as a value, but for a list, a time, bytes, a decimal, `Prisma.skip` and
`Prisma.DbNull` and its like. Write a related record through its own repository, in the same
transaction, or with your own client. A many-to-many relation without a model has no repository:
link its records with your own client after the transaction, do the whole write in that client's
`$transaction`, or give the join table a model.

Prisma drops the fraction of a number it sends to an `Int` field, so a fraction there is refused
with `InvalidFieldValueError` (400) in `where`, a `filter`, a key and a write condition. In the data
of a write Prisma still drops it: validate the input. A Prisma `Decimal` field takes at most 1,000
digits on either side of the point, in a condition, a key and the data of a write; more is refused
with `InvalidFieldValueError` (400), and so are text with `_` after the point and, in the data of a
write, `NaN` and an infinite number. Validate the length of such input yourself, or write it with
your own client. On a Prisma JSON field or a path inside one, `gt`, `gte`, `lt` and `lte` take text
or a number; `null` and a boolean are refused with `InvalidFieldValueError` (400). The lists in the
data of one write through Prisma hold at most 10,000 members together, and a `Date` in a condition,
a key or the data has a year from 0000 to 9999; anything else is refused with
`InvalidFieldValueError` (400). In the data of a write, a time that would not be read back is
refused the same way: on MySQL one before the year 0100, and one that a column with fewer than three
decimals would round to the year 10000 or, for `@db.Time` and `@db.Timetz`, to midnight. Within the
years 0000 to 9999, the year does not matter to a `@db.Time` column, and a `@db.Date` column takes
every time. The column is read from the schema the client carries; without it, only the rule for
MySQL applies, to every column. What is inside a JSON value is not counted, and each member of a
`Json[]` list counts as one; a `Date` there is not checked, so pass it as text. An object in the
data of a write through Prisma may not have a reserved name at any depth; it is refused with
`InvalidFieldValueError` (400). Prisma joins lookups made at the same moment into one query.
`findById` refuses a `String`, `Int` or `BigInt` key of the wrong type or range before that, and
before a client extension sees the key. Another key is checked by Prisma or the database, together
with the lookups joined with it: a number outside the range of a PostgreSQL column, text that is not
a UUID in a `uuid` column or an unknown enum value answers an error for each of them. Validate such
a key first. On a Prisma model with one key column, `findById`, `exists`, `update` and `delete`
answer 501 for a record key; `updateWhere` and `deleteWhere` take it.

DynamoDB has one text for a lookup with a key of the wrong type and with a key name it does not
know, so `findById`, `update` and `delete` with a wrong key name in the entity mapping also answer
`InvalidFieldValueError` (400). DynamoDB Local has another text for the name, and the answer there
is a masked 500. A `create` in a transaction with a key of the wrong type fails at the commit, with
a masked 500. A bigint in a DynamoDB record key answers 501, and a `Date` without a declared
encoding a masked 500.

The refusal rejects the promise the method returns. The `message` names the option and the rule,
never the field or the value.

The three query-shape refusals — `UnsupportedQueryFeatureError`, `UnsupportedFilterOperatorError`
and `UnsupportedRawQueryError` — are answered **`501 Not Implemented`** when `@setu-ts/exceptions`'
`errorHandler` is registered. The **status and the detail sentence are the invariant**; the body's
shape is the format that application configured. Under `format: 'rfc9457'`:

```json
{
  "type": "about:blank",
  "title": "Not Implemented",
  "status": 501,
  "detail": "Query feature 'orderBy' is not supported by the 'dynamodb' database adapter."
}
```

Under the `default` format the same refusal reads
`{"statusCode":501,"message":"Not Implemented","details":{"detail":"…"}}`, and with no
`errorHandler` registered, `{"error":"Not Implemented","detail":"…"}`.

`501` because the condition is permanent and the backend genuinely does not implement what the query
asked for. This is the shape you meet when **switching backends**, which is what the portable
contract is for: an application that works on MongoDB will answer `501` on an ordered endpoint under
DynamoDB rather than the `500 Internal Server Error` it used to.

A cursor the backend cannot use is not one of these. A `?cursor=` token that is malformed, that was
made under a different sort (a sort-fingerprint mismatch), whose decoded key-value list is the wrong
shape for the target, or whose value cannot be compared on its column (D1 refuses a `Date` and a
boolean) is refused with `InvalidCursorError` (from `@setu-ts/common`), answered
**`400 Bad Request`** with the fixed detail `The pagination cursor is not valid for this query.`,
before any backend call. On Prisma, when a sort time is finer than a millisecond and other rows
share its millisecond, a cursor whose row is no longer side by side with the row recorded after it
in the query's results is refused the same way, after the reads that look for it: start the walk
again (see [Cursor paging](./database-backends.md#cursor-paging)).

The error's `message` names the entity and which check failed, and never the token or its values. On
Drizzle and Prisma, a cursor that decodes cleanly but carries a value of the wrong type for its sort
column — PostgreSQL refuses it with a class 22 code other than `22012`, such as `22P02`, Prisma with
its own validation error — is answered the same `400`; a page requested without a cursor answers as
any other query does. `501` remains for a backend that cannot page the query at all.

**The error's `message` is never served.** It is the full diagnostic — it names entities, columns
and sort keys — and it reaches the log alone, where `errorHandler` records it unmasked along with
the cause chain. The served `detail` is composed from the framework's own identifiers, which is what
lets a refusal be readable without becoming a disclosure channel.

`migrate()` also answers `501`, through the separately named `UnsupportedMigrationError`.
Programmatic migration is unsupported by every current adapter and belongs to that adapter's CLI; it
is a framework capability boundary, not a raw query or query-shape refusal.

**Not every `UnsupportedQueryFeatureError` is branded, and that is deliberate.** The class is shared
by two kinds of refusal: a caller-caused query shape, and a **configuration** refusal. Only the
former is answered `501`; the latter keeps the masked `500` that is correct for an internal fault.
Branding the constructor unconditionally made a blank `columnFamily` — a value the developer wrote —
answer every request
`501 "Query feature 'mapping' is not supported by the 'bigtable' database adapter."`, which is a lie
twice over.

The split is an allowlist of `feature` values (`attribute-value`, `composite-key`,
`conditional-write`, `cursor-pagination`, `key`, `nested-path`, `offset`, `order-by`/`orderBy`,
`row-key`, `update`); `mapping`, `endpoint`, `date-encoding` and `transaction` are excluded, and
**an unclassified value is not branded** — so a feature name added later keeps its masked `500`
until someone decides otherwise.

The transaction and concurrency errors (`MongoTransactionUnavailableError`,
`CosmosTransactionScopeError`, `CosmosConcurrentModificationError`, `BigtableTransactionScopeError`)
deliberately keep the masked `500`: they may quote backend state, and a concurrency conflict is
transient rather than permanent. Branch on them with `instanceof` — every one is exported.

## Bounding a call

On a SQL call the plugin adds no JavaScript race. (On SQL its one race is outside any call: the
bounded `sql_mode` read at `connect()` on Drizzle over mysql2, which fails start rather than a
request.) The DynamoDB, Cosmos DB and Bigtable calls differ: they pass the driver a cancelling
signal or deadline AND reject the caller at `requestTimeoutMs` (below), since an SDK can keep
waiting without observing the signal; the driver's own work may then run on.

On SQL, a JavaScript deadline cannot cancel the statement — the connection stays occupied, so a
deadline only moves the hang from the caller to pool exhaustion — and inside a transaction it
rejects while the statement may still commit. The bound is the driver's own, enforced by the driver
that owns the connection.

For a SQL pool the application builds, the application sets it; for the DynamoDB, Cosmos DB and
Bigtable clients, which the plugin can build itself, the plugin sets the driver's own cancelling
deadline by default (`requestTimeoutMs`, below); on node-postgres a query that hits `query_timeout`
rejects with the driver's `Query read timeout`, and the timed-out client is released with the error
and removed from the pool, so the bound does not leak a connection.

<!-- version:history -->

A call that hits the bound is answered `504 Gateway Timeout` with `DatabaseTimeoutError`; the
statement may have run, so a write's outcome is unknown and a retry of a write must be idempotent. A
connection lost under a statement is answered the same way for the same reason, but its message says
the connection closed before the call completed, so the log does not claim a bound fired (since
0.13.0). A statement the database itself cancelled is answered the same way, with reason `bound`:
PostgreSQL's `statement_timeout` (`57014`) and MySQL's `max_execution_time` (`3024`). At the commit
itself these stay unclassified, because the outcome is unknown. When the work catches a failed
statement on PostgreSQL or CockroachDB, or a deadlock or a full lock table (`1206`) on MySQL, and
returns, `transaction()` rejects with `TransactionRollbackOnlyError`, a masked `500`; an error that
leaves the work keeps its own status. See
[A failed statement ends the transaction](./database-transactions.md#a-failed-statement-ends-the-transaction-since-0150).

<!-- version:history -->

| Adapter                                             | The driver's own call bound                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Status                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Drizzle on node-postgres                            | Set `query_timeout`, `statement_timeout` and `connectionTimeoutMillis` on the `Pool` you pass Drizzle. A statement stopped by either timeout answers 504: the driver's `Query read timeout`, or PostgreSQL's `57014`                                                                                                                                                                                                                                                                                                                                          | **verified**                   |
| Drizzle on mysql2                                   | None from a repository: mysql2's only call bound is a `timeout` on each query, which a repository call cannot set and the pool has no default for. It stops the wait of a query the application runs itself, not the wait for a connection. `queueLimit` bounds how many callers queue, not how long; a full queue (`POOL_ENQUEUELIMIT`) or a `POOL_CONNLIMIT` refusal answers 503 `database-pool-saturated` from mysql2 3.26.7. For reads, MySQL's own `max_execution_time` stops the `SELECT` (`3024`, `ER_QUERY_TIMEOUT`), answered 504 `database-timeout` | **measured** on MySQL 8.4      |
| Prisma on PostgreSQL (`@prisma/adapter-pg`)         | no per-call option; set the same `pg` `Pool` options as above on the adapter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | **unverified**                 |
| Prisma on MySQL (`@prisma/adapter-mariadb`)         | `acquireTimeout` in the pool config bounds the wait for a connection (default 10 s) and answers 503. **Do not set `queryTimeout` on MySQL:** it uses a MariaDB-only statement, so every connection fails and each call answers 503 after `acquireTimeout`. For reads set `sessionVariables: { max_execution_time: 5000 }`; a read it stops (`3024`) answers 504 `database-timeout`. No option bounds a running write; one that waits for a lock ends at MySQL's `innodb_lock_wait_timeout` (409)                                                              | **measured** on MySQL 8.4      |
| Drizzle on libsql, a local `file:` database         | `timeout` on `createClient`: how long a call waits for another process's lock (default 0, it fails at once), answered 503. The wait blocks the whole process, and a running statement has no bound                                                                                                                                                                                                                                                                                                                                                            | **measured**                   |
| Drizzle's SQLite proxy over `node:sqlite`           | `timeout` on `new DatabaseSync(file, { timeout })`, with the same meaning, default and blocking wait as libsql, answered as a masked 500                                                                                                                                                                                                                                                                                                                                                                                                                      | **measured**                   |
| Prisma on SQLite (`@prisma/adapter-better-sqlite3`) | `timeout` in the adapter's options: the wait for a lock (default 5 s), which blocks the whole process                                                                                                                                                                                                                                                                                                                                                                                                                                                         | **unverified**                 |
| MongoDB                                             | `MongoClient`'s `timeoutMS` (client-side operation timeout), or a per-operation `maxTimeMS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **unverified**                 |
| DynamoDB                                            | `requestTimeoutMs`, default 15 000 ms: an `abortSignal` on every `send`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **set by the plugin** (0.14.0) |
| Cosmos DB                                           | `requestTimeoutMs`, default 15 000 ms: an `abortSignal` in the request options of every call                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | **set by the plugin** (0.14.0) |
| Bigtable                                            | `requestTimeoutMs`, default 15 000 ms: `gaxOptions.timeout` on every read and conditional write, and a whole-read deadline                                                                                                                                                                                                                                                                                                                                                                                                                                    | **set by the plugin** (0.14.0) |
| D1                                                  | none the binding exposes; only the platform's own query limits apply                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | **unverified**                 |

With Drizzle on node-postgres or mysql2, or with Drizzle's `poolStats` callback, `/ready` stays 200
while calls wait for a connection, as long as calls keep completing; see
[Health reporting](#health-reporting) for what counts. Prisma, or Drizzle on another pool without
`poolStats`, gives the plugin no such sign: a probe that waits longer than its 2-second bound reads
`degraded`, so `/ready` answers 503.

Inside `service.transaction(...)` the bound applies twice. The timed-out statement rejects after
`query_timeout`, and the `ROLLBACK` that follows waits behind it on the same connection until its
own bound expires, so the caller receives `DatabaseTimeoutError` after about twice `query_timeout`
(measured: about 2.03 s with `query_timeout: 1000` against a paused PostgreSQL 16), still while the
database is paused. It is a bound on each statement, not a deadline on the transaction.

<!-- version:history -->

**`requestTimeoutMs` (DynamoDB, Cosmos DB, Bigtable, since 0.14.0)** bounds the whole call, retries
included, and applies by default: a call still running after 15 000 ms rejects with
`DatabaseTimeoutError` (`504`, outcome unknown). It cancels and also rejects: DynamoDB and Cosmos DB
receive an `AbortSignal` and Bigtable a gRPC deadline, and the call rejects at the deadline even
when the SDK keeps waiting (the Cosmos SDK sleeps through a throttle retry-after without observing
the signal). The `cause` is the driver's error when the driver answers the abort, else the signal's
`TimeoutError`.

Bigtable's SDK gives each attempt of a streaming read its own deadline and retries a failed attempt,
so the lazy arm also ends the read as a whole when `requestTimeoutMs` passes; its conditional write
is not retried by the SDK, so its gRPC deadline already bounds the whole call. Inside a unit of work
the bound applies to each call, the commit's single batch included.

`0` disables it on calls, leaving the SDK's own defaults (the readiness probe keeps its 2000 ms
bound); a non-finite or negative value, or one above 2147483647, is refused when the adapter is
constructed. An injected facade receives the signal (DynamoDB, Cosmos DB) or `{ timeoutMs }`
(Bigtable); one that ignores it is still rejected at the deadline, but its own work runs on.

This is not the SDKs' own per-request setting, which `clientOptions` can still carry — a DynamoDB
`requestHandler` with its `requestTimeout`, a Cosmos `connectionPolicy` with its `requestTimeout`.
Those bound one HTTP request; `requestTimeoutMs` bounds the call above them. `clientOptions` is
spread first into the SDK constructor the lazy arm builds, the arm's own options win over the same
keys (`region`, `endpoint` and `credentials` on DynamoDB, `endpoint` and `key` on Cosmos DB,
`projectId` and `apiEndpoint` on Bigtable), and it is unread when `client` is injected. For example,
`requestTimeoutMs: 5000` with `clientOptions: { maxAttempts: 2 }` on the DynamoDB arm bounds each
call at 5 s across at most two SDK attempts.

## Health reporting

<!-- version:history -->

The `database` indicator gates on the service's lifecycle first (a closed database reads `down`
immediately), then reports reachability from the adapter's own probe. **Since 0.7.0** the payload
carries `reachable` whenever the adapter can probe:

| `reachable`                                                        | Status     | `/ready` |
| ------------------------------------------------------------------ | ---------- | -------- |
| `true`                                                             | `up`       | 200      |
| `false`                                                            | `down`     | 503      |
| `'unknown'`                                                        | `degraded` | 503      |
| `'unknown'` while the pool is saturated and queries are completing | `up`       | 200      |
| omitted                                                            | `up`       | 200      |

<!-- version:history -->

**Since 0.9.0** a saturated pool is not an outage. When queries run that the plugin cannot count, a
readable capacity snapshot keeps the saturated row `up` as well; see below.

<!-- version:history -->

When the Drizzle adapter's capacity snapshot (`poolStats`, or pg-pool's counters by default) reports
every connection busy with callers waiting (`idle === 0` and `waiting > 0`), the probe queues no
`SELECT 1` behind the callers it would be measuring, and the indicator reports `up` with
`reachable: 'unknown'` and the snapshot in `data.capacity` — failing `/ready` there would pull every
saturated replica out of rotation at once. **Since 0.13.0** a probe that timed out waiting for a
pool client (node-postgres's `timeout exceeded when trying to connect`) is the same evidence:
pg-pool removes the timed-out waiter before it rejects, so with `connectionTimeoutMillis` under the
2-second probe bound the snapshot already reads `waiting: 0`. mysql2's `POOL_ENQUEUELIMIT` and
`POOL_CONNLIMIT` refusals are the same evidence: the pool refused before anything was sent. They
need mysql2 3.26.7 or later: an earlier release gives them no code, so a full pool answers `500` and
the probe reads it as an unreachable database, which fails `/ready`. mysql2 exposes no default
counters, but its default pool queues callers without a limit, and it emits an event when one has to
queue. So without `poolStats` a refusal, or an unanswered probe with a caller queued since that
probe started (the probe itself counts), is the evidence: with recent progress the indicator is `up`
with `reachable: 'unknown'` and no `data.capacity`, and without it `degraded`.

An explicit `poolStats` callback wins. Without it, a Drizzle instance whose public `$client` has
numeric `totalCount`, `idleCount` and `waitingCount` gets pg-pool counters by default. mysql2 and
Prisma expose no matching public counters, so `data.capacity` needs an explicit callback where
supported. When the probe goes unanswered, a callback that throws or returns malformed data leaves
the indicator `degraded`. A new-connection handshake timeout does not count as pool saturation.

A full pool can also mean a hung database. With pg-pool, the plugin counts `release` events as
progress for all traffic, including queries through `getDrizzleDatabase`, `getDrizzleTransaction`
and the application's own Drizzle instance. A `pool.query` release that carries an error (a failed
query, a client-side query timeout, a broken client) does not count as one. A transaction's client,
or one the application checked out with `pool.connect()`, is released without an error even when its
work failed, so it counts. The plugin removes its listener on shutdown.

The indicator samples progress on each poll: no observed completion in the last 10 seconds makes
saturation `degraded`, with `/ready` 503. Detection lags by one poll interval plus that window, and
by longer while transactions that were in flight when the database stopped answering are still
ending. A busy pool that keeps releasing clients stays `up` with `reachable: 'unknown'`. Other
clients (mysql2, with or without `poolStats`) count adapter calls only. On every client an adapter
call counts when it succeeds or when it fails with a code that shows the database refused the
statement itself, because a database that has stopped answering cannot refuse. Only these codes
count:

- PostgreSQL: SQLSTATE classes 22, 23 and 54, and `P0001` (a trigger's `RAISE EXCEPTION`).
- MySQL constraints: 1048, 1062, 1216, 1217, 1364, 1451, 1452 and 3819.
- MySQL refused values: 1264, 1265, 1292, 1366, 1406, 1411, 1525, 1526, 1690, 3140, 3141, 3151, 3157
  and 3854.
- MySQL 1644, a trigger's `SIGNAL` without its own `MYSQL_ERRNO`.

A timeout, a lost connection or a pool refusal does not count, and neither does a refusal with any
other code, for example a PostgreSQL trigger with its own `ERRCODE`, a MySQL trigger with its own
`MYSQL_ERRNO`, an SQLite constraint or MariaDB's CHECK failure (4025). A saturated pool whose only
traffic is such refusals reads `degraded`. Once such an application takes a native handle, its
queries through that handle are not counted. With a valid `poolStats` snapshot, a saturated pool or
a refused probe then stays `up` with `reachable: 'unknown'` for as long as it lasts, even if the
database has stopped answering. Without `poolStats`, a refused or queued probe is `up` only while
adapter calls count, so a busy replica whose traffic is mostly native can read `degraded`. To keep
it ready, set `poolStats` and return `total`, `idle: 0` and the number of queued callers as
`waiting`; mysql2 has no public counters for them, so count them yourself.

The vector-store plugin owns a different pool/probe. Its pgvector arm also treats `idle === 0` and
`totalCount >= options.max` as saturation, and counts its own statement completions. DatabasePlugin
uses `idle === 0 && waiting > 0`, a probe acquire timeout, a mysql2 pool refusal, or callers
queueing in a mysql2 pool, plus recent progress.

A probe that **exists and did not answer** inside the 2-second bound is evidence of trouble and
reports `degraded` — never `up`, which is the claim that let a stopped database keep taking traffic
(the indicator used to read the lifecycle `isReady()`, which only says `connect()` once succeeded).
An adapter that ships **no probe** is the opposite case: a probe that was never written is evidence
of nothing, so the payload omits `reachable` and the status is today's: a probe that was never
written says nothing about the backend.

<!-- version:history -->

Shipped probes: MongoDB (`db.command({ ping: 1 })` through the optional `IMongoDatabase.command?`
facade member), Prisma and Drizzle (`SELECT 1`; Drizzle omits the probe for instances without
`execute()`), memory (its own connection state — the process is the backend), and since 0.14.0
Cosmos DB, DynamoDB and Bigtable. Each of the three is bounded by 2000 ms, or by `requestTimeoutMs`
when that is non-zero and smaller (`0` does not lift the 2000 ms probe bound), so it settles before
the service stops waiting; a probe that expires rejects, which the indicator reports as `degraded`:

| Adapter   | Probe                                                                               | `false` (`down`) on                                                                                            |
| --------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Cosmos DB | `database.read()`, the call `connect()` already requires                            | `401`, `403`, `404`, or an unreachable service                                                                 |
| DynamoDB  | `GetItem` of the absent key `'__setu_readiness__'` on the `readinessEntity`'s table | `ResourceNotFoundException`, `AccessDeniedException`, `UnrecognizedClientException`, or an unreachable service |
| Bigtable  | a read of the absent row `'__setu_readiness__'` on the `readinessEntity`'s table    | gRPC `NOT_FOUND`, `PERMISSION_DENIED`, `UNAVAILABLE`, `UNAUTHENTICATED`                                        |

<!-- version:history -->

`readinessEntity` (DynamoDB and Bigtable) names the entity whose mapped table the probe reads, so
the probe needs only the read permission the application already holds. It defaults to the first
entity in `entities` / `tables`. With no entity mapped and no option, the adapter has no probe, as
before 0.14.0, and logs one `warn` at `connect()` naming `readinessEntity`. The DynamoDB key is
built from the table's own key attribute names, as strings; a `ValidationException` (a table whose
key is not a string) still means the service answered, so it counts as reachable. An answer of any
kind, a found or an absent row, is `true`.

The probe is cached for 5 seconds, so a connection costs at most one such read per 5 seconds, billed
by the provider (a point read for DynamoDB and Bigtable, `database.read()` for Cosmos DB); poll
`/ready` less often to read less. A custom adapter opts in by declaring
`isHealthy?(): Promise<boolean>` on the adapter — `true` when the backend answered, `false` when it
refused, or omit the member rather than inventing an answer. The lifecycle read still gates the
probe, so an adapter whose probe forgets to re-derive `isReady()` cannot report `up` for a
connection it has already dropped; a probe SHOULD still answer `false` once disconnected, because
`DatabaseService.reachability()` is also read directly.

## Migrations and readiness

Opt in on any connection with `DatabasePlugin({ readiness: { migrations: MIGRATION_NAMES } })`,
importing `MIGRATION_NAMES` from your generated `./src/migrations/index.ts`. Without `readiness`,
the indicator's status and data are unchanged. After the existing reachability checks, a separate
ledger probe caches reads for 5 seconds and bounds each read at 2 seconds:

| Ledger                                        | Indicator                               | Migration data                         |
| --------------------------------------------- | --------------------------------------- | -------------------------------------- |
| Expected names missing                        | `degraded`: `/ready` 503, `/health` 200 | `{ state: 'pending', pending: count }` |
| All expected names present                    | Existing `up` or `degraded` status      | `{ state: 'current', applied: count }` |
| Read rejected, timed out, or over 10,000 rows | `down`                                  | `{ state: 'unreadable' }`              |

<!-- version:history -->

Additional names from a newer build add `unknown: count` to current data and preserve status, so old
replicas stay ready during rolling deploys. Names never appear in health data. **Since 0.11.0** the
ledger is read only when the connection result is not `down` and its `data.reachable` is not `false`
or `'unknown'`; otherwise the result is returned unchanged with `data.migrations.state: 'unknown'`
added — an adapter with no reachability check (`reachable` omitted) is still checked.

A paused database therefore reads `degraded` within one ~2 s bound instead of `down` after two
stacked bounds. Expected names must be unique non-empty strings, at most 10,000; `ledgerEntity`,
when supplied, must be non-empty. Invalid options throw `TypeError` at construction without echoing
values. This checks migration history, not every application table: an intact ledger cannot prove
that someone has not independently dropped a business table.

`createMigrationLedger(database, { entity? })` returns `IMigrationLedger`: `applied()` reads names,
`record(name, appliedAt)` inserts caller-supplied ISO-8601 time, and `remove(name)` resolves even if
absent. `DatabaseReadinessOptions.ledgerEntity` defaults to `MIGRATION_LEDGER_ENTITY`
(`'setu_migrations'`). A ledger created without `MigrationLedgerOptions.entity` — which is how the
generated `run.ts` creates it — uses the `ledgerEntity` its connection was registered with, so
setting it once on `DatabasePlugin` is enough; an explicit `entity` overrides it. `applied()`
requests only `id`, with a limit of 10,001, and rejects above 10,000 rows with
`MigrationLedgerError`, whose `reason` is `'oversized'`. The framework reads no clock for ledger
writes and never creates schema.

Create this PostgreSQL table (also shipped in `test/fixtures/migration-ledger-postgres.sql`):

```sql
CREATE TABLE setu_migrations (
  id text PRIMARY KEY,
  applied_at text NOT NULL
);
```

SQLite / D1 (`test/fixtures/migration-ledger-sqlite.sql`):

```sql
CREATE TABLE setu_migrations (
  id TEXT PRIMARY KEY NOT NULL,
  appliedAt TEXT NOT NULL
);
```

| Adapter  | Application setup                                                                                                                                    |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prisma   | Create the SQL table and expose a `setu_migrations` model with `id` and `appliedAt` mapped to `applied_at`.                                          |
| Drizzle  | Create the SQL table and add `setu_migrations` to `drizzleTables`, with `id: text('id').primaryKey()` and `appliedAt: text('applied_at').notNull()`. |
| D1       | Create the SQLite table above, whose `appliedAt` column matches the repository field directly.                                                       |
| MongoDB  | No DDL; the default entity collection is sufficient, or map it through `collections`.                                                                |
| DynamoDB | Provision a table with partition key `id`; map `entities.setu_migrations` to `{ table: 'your-table', partitionKey: 'id' }`.                          |
| Cosmos   | Provision a container with partition path `/id`; map `containers.setu_migrations` to `{ container: 'your-container', partitionKey: 'id' }`.          |
| Bigtable | Provision a table and map `tables.setu_migrations` with its row-key and column-family configuration, as for other entities.                          |
| Memory   | No DDL. History is process-local; run migrations in the serving process. A separate runner process loses its history at exit.                        |

Measured locally through `createMigrationLedger` and repository read-back (2026-10-19):

| Adapter                   | Duplicate `record` rejection | Preserved driver cause                                                   |
| ------------------------- | ---------------------------- | ------------------------------------------------------------------------ |
| Memory                    | `DuplicateKeyError`          | None                                                                     |
| Drizzle / real PostgreSQL | `DuplicateKeyError`          | Drizzle `Error` → pg `DatabaseError` (`name: 'error'`, SQLSTATE `23505`) |
| MongoDB replica set       | `DuplicateKeyError`          | `MongoServerError`, code `11000`                                         |
| DynamoDB Local            | `DuplicateKeyError`          | `ConditionalCheckFailedException`                                        |

Other adapters were not measured for duplicate rejection. The ledger propagates the adapter's create
rejection unchanged. **Run one migration job**: no portable lock prevents two jobs from applying a
change concurrently. A duplicate ledger insert makes the race visible after execution. **The ledger
is only as trustworthy as whoever can write it**: a database principal able to write
`setu_migrations` can mark a replica ready, or make the runner skip or re-run a migration — the same
trust it already holds over the schema.

`setu generate migration` maintains `run.ts` and `index.ts` and exports `MIGRATION_NAMES` from the
barrel. Migrations receive `{ database }`. The runner applies only pending names oldest first;
`--down` reverses the newest applied name, `--down=<n>` the newest n, and `--down=all` every one,
newest first; any other value exits before the database is touched. It writes/removes the row after
each successful change, outside any transaction. A crash between a change and its ledger write
re-runs that change: make migrations idempotent. A failure stops the run and names the migration.

On socket targets, executing `run.ts` dynamically loads `setu.config.ts`, awaits `createApp()`,
starts the whole app without a port, resolves the default database and stops the app in `finally`.
Every plugin's start-up effects therefore run for the runner's lifetime — queue processors,
scheduled jobs and broker subscriptions included. On Deno, run it with the same permission flags as
your `start` task rather than `-A`. Importing `runMigrations` does not load the application. For a
named connection, call `runMigrations('up', { database, ledger: createMigrationLedger(database) })`
from your own module. Workers emit no entry block: call the function from code holding platform
bindings or use `wrangler d1 migrations`.

## Readiness and dependency outages

The database driver's existing unavailable-errno classification uses the shared
`isConnectionFaultCode(code)` predicate from `@setu-ts/common`. The eight-code set is
module-private; status classification is unchanged.
