# Database problem types

A status alone does not tell a client what to do. Several different refusals use 409. With
`errorHandler({ format: 'rfc9457' })` (or the older `rfc7807`, which writes the same body), use the
Problem Details `type` to distinguish them. The `default` error format has no `type` and ignores
problem metadata.

The base is `https://setu-ts.dev/errors`, exported as `ERROR_TYPE_BASE` from `@setu-ts/common`. Each
slug below identifies `https://setu-ts.dev/errors/<slug>`. That address is also a page, which says
what the type means to a client; [the index](https://setu-ts.dev/errors/) lists them all. A type of
your own is an identifier and need not resolve to a web page. `DATABASE_PROBLEM_TYPES` holds the
named database types and their titles. The table and each entry are frozen at runtime.

| Slug / Problem Details title                          | Status | Class and reason                                         | Meaning and client action                                                                                                                                                                                                                                                                |
| ----------------------------------------------------- | ------ | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write-conflict` / Write Conflict                     | 409    | `SerializationConflictError`, `reason: 'write-conflict'` | Concurrent work rejected the write. Retry the whole transaction as is, with backoff.                                                                                                                                                                                                     |
| `lock-timeout` / Lock Timeout                         | 409    | `SerializationConflictError`, `reason: 'lock-timeout'`   | The write could not acquire a lock in time. Retry the transaction as is, with backoff.                                                                                                                                                                                                   |
| `version-conflict` / Version Conflict                 | 409    | `VersionConflictError`; no reason field                  | The stored version differs from the version read. Reload, reconcile the change, then retry with the new version.                                                                                                                                                                         |
| `duplicate-key` / Duplicate Key                       | 409    | `DuplicateKeyError`; no reason field                     | A unique key already exists. Change the input or use the existing record. Repeating the same insert is not a conflict retry.                                                                                                                                                             |
| `foreign-key-violation` / Foreign Key Violation       | 409    | `ForeignKeyViolationError`; no reason field              | A referenced record is missing, or another record still refers to one being removed. Change the input or satisfy the relationship first.                                                                                                                                                 |
| `not-null-violation` / Not Null Violation             | 400    | `NotNullViolationError`; no reason field                 | A required field has no value. Supply it before retrying.                                                                                                                                                                                                                                |
| `check-violation` / Check Violation                   | 400    | `CheckConstraintViolationError`; no reason field         | A database check rejected the write. Correct the input before retrying. This also covers a check that refuses an atomic batch at commit.                                                                                                                                                 |
| `invalid-field-value` / Invalid Field Value           | 400    | `InvalidFieldValueError`; no reason field                | A repository value has the wrong type, format, length or range. Change the input. A trigger or bad stored data can raise the same codes.                                                                                                                                                 |
| `database-unavailable` / Database Unavailable         | 503    | `DatabaseUnavailableError`, `reason: 'unreachable'`      | The database or its connection could not serve the call. Back off and retry when it is available; see the lost-connection note below before retrying writes.                                                                                                                             |
| `database-pool-saturated` / Database Pool Saturated   | 503    | `DatabaseUnavailableError`, `reason: 'pool-saturated'`   | pg-pool timed out waiting for a client, mysql2's pool refused (`POOL_ENQUEUELIMIT`/`POOL_CONNLIMIT`), or the per-tenant pool's bounded wait for a slot ran out. The call was not applied; earlier writes outside its transaction stay. Back off, then retry the whole transaction as is. |
| `database-timeout` / Database Timeout                 | 504    | `DatabaseTimeoutError`, `reason: 'bound'`                | A driver or SDK call timed out, or the database cancelled a statement. A write may have run. Its outcome is unknown: retry only idempotently or reconcile the stored result first.                                                                                                       |
| `database-connection-lost` / Database Connection Lost | 504    | `DatabaseTimeoutError`, `reason: 'connection-lost'`      | The connection closed before the call completed (`ECONNRESET`, `EPIPE`, `ETIMEDOUT`, `MongoNetworkError`). The write outcome is unknown: retry only idempotently or reconcile it first.                                                                                                  |
| `database-unconfirmed` / Database Unconfirmed         | 504    | `DatabaseTimeoutError`, `reason: 'unconfirmed'`          | MongoDB did not meet the write concern or interrupted the call, PostgreSQL answered an outcome-unknown connection-exception code, or Bigtable lost the acknowledgement (gRPC `14`). The write may already be stored: read it back or retry only idempotently. Since 0.15.0.              |

`DuplicateKeyError`, `InvalidFieldValueError` and `SerializationConflictError` come from
`@setu-ts/common` (`@setu-ts/database-plugin` exports the last one too). The other classes come from
`@setu-ts/database-plugin`. The `reason` fields are on errors in application code; they select the
problem type and are not separate fields in the HTTP body.

For example, a version mismatch on `PUT /items/42` under `rfc9457` is:

```json
{
  "type": "https://setu-ts.dev/errors/version-conflict",
  "title": "Version Conflict",
  "status": 409,
  "detail": "The record was changed after it was read. Reload it and try again.",
  "instance": "/items/42"
}
```

Details are fixed sentences. They contain no driver text, bound values, keys or field values.
Changing the response format does not change the error class or its status hint.

These types do not cause an automatic retry. Bound attempts in the caller and use backoff for
transient failures. A timeout response does not undo an already committed write. No classified
database error adds `Retry-After`.

**Lost connections:** a connection lost during a call maps to 504, because a write may have been
applied; a connection that was never made maps to 503. When the driver repeats a call by itself
(MongoDB's `retryWrites`, the AWS SDK), a 503 can also follow a first attempt that was sent: repeat
a write after it only when it is idempotent. See the
[database driver signal table](./database-errors-health.md#what-a-driver-condition-returns-to-the-client).

PostgreSQL statement cancellation (`57014`) and MySQL query timeout (`ER_QUERY_TIMEOUT`) use
`database-timeout` with reason `bound`. A statement-timeout signal at commit stays unclassified
because the commit outcome is unknown.

Raw `query()` and native transaction work do not turn field-value refusals into 400: those mappings
need a repository entity. Commit-time unavailable and timeout errors are not reclassified, because
the commit outcome can be unknown; only `database-unconfirmed` is answered at a commit too. The
types describe classified errors, not every possible driver rejection. See [upgrading](upgrading.md)
for the application changes.

Resilience's default retry predicate skips 409. When using `wrap` or `@Retryable` for transaction
retries, supply a predicate that selects the transaction faults you can safely retry.

## HTTP negotiation problem types

These types and extensions apply with `errorHandler({ format: 'rfc9457' })` or `'rfc7807'`.

- **406 `not-acceptable`.** Select a representation from the `offered` extension. The default
  formatter lists the offers in `details.detail`.
- **400 `unsupported-api-version`.** Use a value from the `versions` extension in the configured
  header or Accept parameter.

## Idempotency problem types

`idempotent()` from `@setu-ts/idempotency-plugin` writes these with `format: 'rfc9457'` or
`'rfc7807'`.

- **409 `idempotency-key-in-use`.** A request with the same key is still running. Wait for the
  `Retry-After` header, then send the same request with the same key.
- **422 `idempotency-key-reused`.** The key was already used with a different request. Check what
  the first request saved, then use a new key for the changed request.
