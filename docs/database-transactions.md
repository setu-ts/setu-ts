# Database: transactions and concurrency

How `@setu-ts/database-plugin` runs work in a transaction, what each isolation level protects
against on each backend, and how versioned writes, hooks and write stamps fit in. The
[package README](../packages/database-plugin/README.md) covers installation and the repository
surface.

## Transaction isolation

Pass an isolation level when a read-modify-write needs an explicit concurrency guarantee. Note that
MySQL's default `repeatable-read` does not refuse a lost update: a second writer's committed row is
invisible to the open transaction's read, and the write succeeds. Use `serializable`, or
`updateVersioned`/`deleteVersioned`, to refuse one:

```typescript
await db.transaction(
  async (uow) => {
    // Read and update through transaction-scoped repositories.
  },
  { isolation: 'serializable' },
);
```

Omitting the option preserves each adapter's current default. A requested level is never silently
downgraded: this package's adapters throw `UnsupportedIsolationLevelError`; D1 throws its own
`CloudflareUnsupportedError` because plugins must not depend on one another.

A nested `transaction()` call JOINS the outer transaction and cannot change its isolation: asking
for a level the outer transaction is not running at throws `NestedTransactionOptionsError` before
the nested work runs. See [Transactions](#a-nested-transaction-joins-the-caller).

| Adapter                           | Supported isolation                                                                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prisma                            | PostgreSQL, MySQL, and SQL Server: all four (MySQL's `repeatable-read` accepts a lost update; use `serializable` or `updateVersioned`); CockroachDB and SQLite: `serializable`; MongoDB: none |
| Drizzle                           | All four, when its bridge is explicitly wrapped with `withIsolationSupport()`                                                                                                                 |
| Memory                            | `serializable`, process-local only                                                                                                                                                            |
| MongoDB                           | None                                                                                                                                                                                          |
| D1, DynamoDB, Cosmos DB, Bigtable | None; their transactional primitives are not levelled                                                                                                                                         |

A custom `IDatabaseAdapter` must declare `transactionIsolationLevels` before callers can request
isolation through the database service; an omitted declaration is refused rather than silently using
the adapter default. Prisma needs a resolved `provider` for an isolation request: when its client
provider cannot be detected, set `options.provider` explicitly.

**Prisma on MySQL under `repeatable-read` (MySQL's default)** can return the row as it was before
from `update()`. It happens when another session changed the row after your transaction first read
and your update writes the values the row already has: MySQL then changes nothing, and Prisma reads
the row from the transaction's older snapshot. The stored row is right. Read committed data with
`isolation: 'read-committed'`, or do not use the returned row there. Drizzle on MySQL reads the row
back with a lock and returns the stored one.

The same isolation hides a delete. When another session deleted the row after your transaction first
read it, `update()` writes nothing and still returns the old row. To notice the delete, use
`updateVersioned`, or read committed.

## Optimistic locking

`updateVersioned` and `deleteVersioned` write only while the record still carries the version you
read, and tell a lost race (`409`) from a missing record (`404`) for you:

```typescript
import type { HandlerResult, IRequestContext } from '@setu-ts/common';
import { updateVersioned, type IDatabaseService } from '@setu-ts/database-plugin';

interface Article {
  id: string;
  title: string;
  version: number;
}

export async function editArticle(
  ctx: IRequestContext,
  db: IDatabaseService,
): Promise<HandlerResult> {
  const body = (await ctx.request.json()) as { title: string; version: number };
  const repo = db.getRepository<Article>('Article');
  // Writes { title, version: body.version + 1 } only while version === body.version.
  const article = await updateVersioned(repo, ctx.params['id']!, body.version, {
    title: body.title,
  });
  return ctx.response.json(article);
}
```

- Outside a transaction, a stale version throws `VersionConflictError` (`409 Conflict`, "The record
  was changed after it was read. Reload it and try again."); a missing record throws
  `EntityNotFoundError` (`404 Not Found`, from `@setu-ts/common`), as a plain `update()` does. With
  `errorHandler` registered both are served as Problem Details, with no id or version in the body's
  `detail`. Pass `{ entity: 'Article' }` to have the errors carry the entity for your logs.
- The helper owns the version field (default `version`, or `{ field: 'lockVersion' }`): `data` must
  not set it, the expected version must be a non-negative safe integer, and both are refused before
  any I/O. `create` does not stamp a first version — include `version: 1` yourself.
- It works with any repository that has `updateWhere` — an outer repository, `uow.getRepository()`
  and a tenant repository. Inside a transaction it applies on every built-in adapter. A custom
  adapter whose transactions lack conditional writes answers
  `UnsupportedQueryFeatureError('conditional-write')` (`501`) rather than a non-atomic write. The
  refusal names the bound adapter, including `custom`; a directly constructed `BaseRepository`
  without an adapter type names `database-plugin`.

- **The outcome is decided by the write itself.** On PostgreSQL the conditional `UPDATE`/`DELETE`
  reports which row it changed; on MySQL, where there is no `RETURNING`, the adapters read the
  statement's affected-row count. A lost race therefore answers `409` on every SQL cell, MySQL
  included (except where Prisma's `relationMode = "prisma"`, or an unreadable mode, refuses the
  write, below): on MySQL 8.4 through `@prisma/adapter-mariadb`, 200 of 200 two-writer races (100 of
  `updateMany`, 100 of `deleteMany`) gave exactly one winner, with the predicate carried by the
  `UPDATE`/`DELETE` whose count Prisma reported.
- **Prisma uses two statements, chosen once at `connect()` by connector.** On `postgresql` /
  `postgres` a conditional write stays one `update`/`delete` with the predicate in `where`, and
  Prisma's `P2025` is the miss. Every other connector, and one that cannot be determined, takes the
  count path: `updateMany`/`deleteMany` with the key and the predicate, where `count: 0` is the
  miss, followed for `updateWhere` by a `findUnique` read-back of the key on the same transaction
  client (`deleteWhere` decides from the count alone). Outside a unit of work the write, with its
  read-back, runs in a short `$transaction` with the unit of work's own
  `{ maxWait: 2000, timeout: transactionTimeoutMs }`, so it holds a pool connection while it runs
  and a pool that cannot supply one within 2 s answers `503` (`P2028`); inside a unit of work it
  runs on that transaction's client. A `count` above 1 means `keyColumns` do not name the table's
  key: it throws; on the root client its short transaction rolls back, and inside a unit of work the
  unit of work rolls back when the throw reaches it, so a caller that catches a refusal inside a
  unit of work must rethrow it to roll the unit of work back (returning normally commits what ran).
  On MySQL the count is matched rows only while the driver keeps `foundRows` on, which is the
  default in both `mariadb` (Prisma's `@prisma/adapter-mariadb`) and mysql2: keep it on. With it
  off, an update whose values equal the stored ones counts zero and reads as a miss. An entity
  naming `compositeKeyName` without `keyColumns`, or setting an empty `keyColumns`, is refused when
  the adapter is constructed: set `keyColumns` to the `@@id` columns (or omit it for an `id` key). A
  client extension (`$extends` query hook) or middleware written for `update`/`delete` does not see
  these writes on the count path; hook `updateMany` / `deleteMany` too. A client whose datasource
  block sets `relationMode = "prisma"` has every conditional write on the count path refused with
  `UnsupportedRelationModeError`: Prisma's emulation drops the predicate (`updateMany` updates the
  selected ids without it, and the emulated cascade of `deleteMany` runs before it is checked), so a
  lost race would read as success. Use `relationMode = "foreignKeys"` (the default) until
  prisma/orm#30758 is fixed. The mode is read at `connect()` from the generated client; when it
  cannot be read, one `warn` is logged and the same writes are refused until the options assert
  `relationMode: 'foreignKeys'` (pass it once you have confirmed the schema uses that mode; it does
  not lift the refusal of a schema read as `"prisma"`). On MongoDB, where Prisma allows only
  `\"prisma\"`, they are always refused, whatever the options; use Setu's native MongoDB backend
  (`DatabasePlugin({ type: 'mongodb', … })`) instead. No application meets this today: Prisma 7 has
  no MongoDB adapter.
- **Inside a DynamoDB, Cosmos DB or Bigtable unit of work** the predicate is checked against the
  committed row at the call: a miss returns `null` / `false` and buffers nothing. A match buffers
  the write with its precondition carried to the commit (a DynamoDB `ConditionExpression`, a Cosmos
  `ifMatch` on the row's `_etag`, the Bigtable CheckAndMutateRow test). If the predicate no longer
  holds at the commit (on Cosmos DB, if the row changed at all), nothing is applied and the commit
  throws `SerializationConflictError` (`409`, rolled back: run the whole transaction again), with
  the driver's failure as `cause`; so `updateVersioned` in a unit of work returns the row at the
  call, and the unit of work fails at commit when it lost. A conditional write must be the row's
  only write in that unit of work: a conditional write to a row already written there, or any write
  to the row after one, is refused before it is buffered (before any read when the calls run one
  after another; two concurrent calls on one row may both read, and the second is refused when it
  buffers) (`CosmosTransactionScopeError`, `BigtableTransactionScopeError`, and on DynamoDB the
  existing one-write-per-key refusal). A Bigtable conditional write must be the unit of work's only
  write. Inside a transaction on MongoDB, and on SQL at `repeatable-read` or `serializable`, a lost
  race raises `SerializationConflictError` (`409`: run the whole transaction again) from the
  conflicting write, so one retry loop catches both shapes. MySQL at `repeatable-read`, its default,
  is the exception: the lost race raises `VersionConflictError` (`409`), so retry the whole
  transaction on that error too.
- **Inside a D1 unit of work** the predicate is also checked against the committed row at the call,
  and again when the commit sends its one `batch()`: checks run first, against the stored rows, and
  a row that no longer matches rolls the batch back with `SerializationConflictError` (`409`).
  Besides the write itself, each conditional write adds one check to the batch, or two when the unit
  of work already holds a write. Unlike the three above, it may share its row with other writes. But
  D1 reads never see the unit of work's own writes, so a second condition on a column it already
  changed misses at the call or fails the commit on every try: make one versioned write per row and
  unit of work. The commit also fails when a trigger or a foreign key's `ON DELETE SET NULL` changes
  a column before a later conditional write that names it.
- **Inside a memory-adapter transaction** the predicate sees the transaction's own writes. The
  commit throws the same `409` and saves nothing when the row is gone, or when a column that a
  condition named no longer holds the value the transaction first found there. It writes only the
  columns the transaction set, so another request's change of another column stays.
- On a miss the record is read once to choose the error, so a delete that lands in between is
  reported as not found (`404`) outside a transaction and at `read-committed`. Inside a transaction
  whose snapshot predates the delete — `repeatable-read` or `serializable` on PostgreSQL,
  `repeatable-read` on MySQL, any MongoDB transaction — the read still sees the deleted record, so
  the answer is `VersionConflictError` (`409`). Nothing is written in either case.
- An invalid expected version (a missing `?version` read with `Number(...)` is `NaN`) or a payload
  that sets the version field answers `400 Bad Request`, as every refused conditional-write
  precondition does.

`getRepository(entity)` returns the same repository for every call with that entity name. Pass
entity names from your code, never from request input: on the memory and MongoDB adapters every new
name is kept for the service's lifetime.

## Transactions

`IUnitOfWork` groups repository work into one transaction. Prisma exposes only callback-style
`$transaction` with a default timeout, so the adapter bridges that model rather than offering
imperative begin/commit.

`IDatabaseService.transaction(work)` is the only place a transaction is finalized: it commits when
`work` returns and rolls back when `work` throws. The unit of work has no `commit()` or `rollback()`
of its own.

```typescript
import type { IDatabaseService } from '@setu-ts/database-plugin';
declare const db: IDatabaseService;
interface User { id: string; name: string }

const user = await db.transaction(async (uow) => {
  return await uow.getRepository<User>('User').create({ name: 'Ada' });
});
```

### A nested `transaction()` joins the caller

A `transaction()` call running inside another one's work — the same async flow, on the same
`DatabaseService` — JOINS the outer transaction: it runs its work on the outer unit of work and
opens no transaction of its own. There is no savepoint: an inner failure never rolls the outer
transaction back on its own. The join is found through the runtime's ambient context
(`IRuntimeServices.createAsyncContext`, which `DatabaseService` holds one of per service); a
transaction of a DIFFERENT `DatabaseService` — a per-tenant service — is never joined.

If the inner work throws, the whole transaction becomes rollback-only: the error propagates, and if
the outer work catches it and returns anyway, the outer transaction rolls back and the outer
`transaction()` call rejects with `TransactionRollbackOnlyError`. A rejected data-change delivery —
a listener rejection, caught or not — marks the transaction rollback-only the same way, so a work
that swallows it still gets `TransactionRollbackOnlyError` at commit. A nested call cannot change
the outer transaction's isolation: asking for a level the outer transaction is not running at throws
`NestedTransactionOptionsError` before the nested work runs. Both are programmer errors with no
status hint: each stays a masked `500`.

Without `createAsyncContext` on the runtime, every nested call keeps opening its own transaction, as
before; `DatabasePlugin` logs one `warn` at registration naming the missing seam. Every runtime
adapter provides the member — a Worker whose compatibility date is before 2026-08-04 needs the
`nodejs_compat` compatibility flag, which is on by default from that date; see the
[runtime README](https://github.com/setu-ts/setu-ts/tree/main/packages/runtime#scope).

After the outer transaction ends — commit, rollback or throw — work it scheduled and run later opens
its OWN transaction: the ambient context no longer carries the finished one.

<!-- version:history -->

### A failed statement ends the transaction (since 0.15.0)

On PostgreSQL and CockroachDB a failed statement leaves the transaction aborted, and on MySQL a
deadlock or a full lock table (`1206`) ends it. When the work catches the error and returns,
`transaction()` rolls back and rejects with `TransactionRollbackOnlyError`,
`reason: 'failed-statement'`, and what its repository calls wrote is rolled back. The other reason,
`'nested-failure'`, names a nested call the outer work caught. Neither carries a status hint: each
stays a masked `500`. Setu makes this check on those three databases, and when the database cannot
be read from the Prisma client or the Drizzle instance; elsewhere the database decides at the
commit. Await every call: one that is still running at the commit is counted as a possible failure.

On MySQL, repository calls of one transaction run one at a time, and the commit waits for them. Each
call after a deadlock or a full lock table is refused with `TransactionRollbackOnlyError`, and
nothing is sent. On Drizzle, the plugin then opens a new transaction on the connection before the
failed call rejects, so the rollback also covers what the work sends later through the native
handle, but not a statement already sent beside the failed call. Run the whole `transaction()` again
to retry. A lock wait timeout undoes only its own statement, so the transaction goes on; on a server
started with `innodb_rollback_on_timeout` it ends the whole transaction, which its error does not
tell, so let that error leave the callback there. Setu does not see a deadlock in a statement sent
through the native Drizzle handle, or one that a Prisma client extension catches: MySQL then stores
what the work or the extension sends next. The same holds after the extension catches the deadlock
of a repository call it made. Rethrow the error in the extension, and let it leave the callback. A
call whose async context was lost waits without end when a running call awaits it: a Prisma
extension that hands a lookup to a loop or queue started earlier in the same process has to wrap it
with `AsyncResource.bind` from `node:async_hooks`, or run it itself. On a runtime whose services
have no `createAsyncContext`, no wrapping helps: there a running call must not await another call of
its transaction. Every runtime `RuntimePlugin` supports has it.

To keep writing after a statement that may fail on PostgreSQL or CockroachDB, do one of these:

- Let the error leave the callback. The transaction rolls back and rejects with that error.
- Check before the write, for example with a `findOne`, so the statement usually does not fail.
  Another transaction can still write the same key between the check and the write, so keep one of
  the other two for that case.
- Run the statement inside a savepoint through the native Drizzle handle. After the savepoint rolls
  back, the transaction is usable again and commits:

```typescript
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { createDrizzleDatabase, getDrizzleTransaction } from '@setu-ts/database-plugin';

const users = pgTable('users', { id: text('id').primaryKey(), name: text('name').notNull() });
declare const databaseUrl: string; // from your configuration
const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
const drizzleDatabase = createDrizzleDatabase(drizzle(pool), (database, work) =>
  database.transaction(work),
);

// `db` is the service of `DatabasePlugin({ type: 'drizzle', options: { drizzleInstance:
// drizzleDatabase, … } })`: pass the same object here and there.
await db.transaction(async (uow) => {
  const tx = getDrizzleTransaction(uow, drizzleDatabase);
  // A unique-key refusal inside the savepoint leaves the transaction usable.
  await tx
    .transaction((savepoint) => savepoint.insert(users).values({ id: 'u1', name: 'Ada' }))
    .catch(() => {});
  await tx.insert(users).values({ id: 'u2', name: 'Grace' });
});
```

On PostgreSQL and CockroachDB, before it commits a transaction in which a repository call failed or
is still running, or whose native Drizzle handle was taken, the plugin sends a `select 1` to ask
whether the transaction is still usable, and repeats it while a call is still running. A transaction
with none of these sends nothing extra.

### Deferring work until the caller's transaction settles

`DatabasePlugin` registers an `ITransactionScope` — a `@setu-ts/common` contract — beside the
database service: the default instance under the bare `CAPABILITIES.TRANSACTION_SCOPE` token, a
named instance under `transaction-scope.<name>`, an equivalent object either way.
`onSettled(callback)` registers `callback` on every transaction open (not `done`) in the calling
async context across the live services — per-tenant services included, since they are
`DatabaseService` instances too — and invokes it once after all of them have ended, with `committed`
true only when every one committed. It returns `false`, registering nothing, when none is open, so
the caller then runs its work immediately; a throwing callback is logged at `warn` by the settling
transaction and never reaches the transaction's caller.

`isOpen()` reports — registering nothing — whether any live service has an open (not `done`)
transaction in the calling async context, so a caller that must choose its path before doing the
work can ask first: the cache's `getOrSet` takes the joined loader path when it answers true and the
coalesced path when it does not. `openTransactions()`, an optional member since 0.15.0, returns one
object for each such transaction, the same object at every call, so a caller can keep what it knows
about a transaction in a `WeakMap`. No context is ever cleared and no `run` chain is built: a
transaction ends on its own terms, and the callback is owed that moment.

Reach for it when work a caller's request triggered must run AFTER that caller's transaction rather
than inside it: the cache plugin resolves its configured transaction-scope token at call time — the
bare token by default, `CachePlugin({ transactionScope })` for a named instance — so inside an open
transaction a `getOrSet` miss runs its loader joined (it sees the caller's own writes) and writes
the cache only after the transaction commits, and a stale hit starts its refresh after the
transaction ends.

### Only the unit of work reads and writes inside it

`db.getRepository()` returns the outer-scope repository even inside a transaction, and a write
through it never runs inside the caller's transaction. Only `uow.getRepository()` — or a nested
`transaction()`, which joins — writes inside the transaction. Read through it too. A read through
`db.getRepository()` takes a second connection: the transaction holds one, and the read waits for
another from the pool. With as many transactions open as the pool has connections, each waiting for
such a read, every one waits for a connection that none gives back, until the pool's own bound ends
the wait with `503` (`connectionTimeoutMillis` on node-postgres, `acquireTimeout` on Prisma for
MySQL); without a bound it never ends.

A watched entity's write through `db.getRepository()` runs in a transaction of its OWN, so the write
and its data-change listeners commit or roll back together — but only when no transaction is open on
that service. Inside an open one it throws `OuterWriteInTransactionError` before any transaction
opens: the second transaction could wait on the first forever, nothing is written, and catching the
refusal does not make the caller's transaction rollback-only.

The refusal reads the service's ambient context, so on a runtime without `createAsyncContext`
nothing is refused and the second transaction can still wait on the first. Deliberate writes that
must not join the caller's transaction — an outbox relay, an audit on failure — keep their own scope
only for an UNWATCHED entity, whose write opens no transaction, or after the caller's transaction
has ended; inside an open transaction a watched entity's write is the refusal above.

Once a transaction's work has settled — committed, rolled back or thrown — its unit of work is
ended. A `getRepository()` on it, or any call through a repository it handed out, then throws
`Error: The unit of work has ended: its transaction was committed or rolled back`, instead of
reaching a transaction that is over.

## Data-change hooks

`DatabasePlugin` registers an `IDataChangeSource` (a `@setu-ts/common` contract) under
`CAPABILITIES.DATA_CHANGES` beside the database service; a named instance registers under
`data-changes.<name>`, so a named connection never claims the default's source. Applications and
plugins subscribe to the writes they care about instead of wrapping every call site:

```typescript
import type { IPlugin, IPluginContext, IDataChangeSource } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

export const OrderAuditPlugin: IPlugin = {
  name: 'order-audit',
  version: '1.0.0',
  register(ctx: IPluginContext): void {
    // onInit is the first phase at which the registry holds every capability.
    ctx.lifecycle.onInit(() => {
      const changes = ctx.services.get<IDataChangeSource>(CAPABILITIES.DATA_CHANGES);
      const unsubscribe = changes.subscribe(
        { entities: ['Order'], before: true },
        async (event) => {
          // event.entity, event.operation ('create' | 'update' | 'delete'),
          // event.id, event.before, event.after, event.scope
        },
      );
      ctx.lifecycle.onClose(() => unsubscribe());
    });
  },
};
```

`subscribe({ entities, before? }, listener)` returns an unsubscribe function; calling it twice is a
no-op. A non-array `entities` — a string is refused, not iterated — an empty list, or a non-string
or empty entity throws `TypeError` before anything is registered. Listeners run in subscription
order, one at a time, AFTER the write returned and INSIDE the write's own transaction; the first
rejection propagates unchanged and later listeners do not run, so a listener failure rolls the write
back whether or not the work sees it: a rejection the work catches inside `db.transaction(...)`
marks the transaction rollback-only, so the commit throws `TransactionRollbackOnlyError` and the
write is rolled back anyway.

A watched entity's write made OUTSIDE a transaction runs in its own transaction, so the write and
its listeners are atomic with each other. The same write through a `db.getRepository()` repository
INSIDE an open transaction of the same service throws `OuterWriteInTransactionError` before any
transaction opens, because a second transaction could wait on the first forever. The refusal reads
the service's ambient context, so on a runtime without `createAsyncContext` nothing is refused and
the second transaction can still wait on the first. Nothing is written, and catching it does not
make the open transaction rollback-only. Write through `uow.getRepository()` inside the transaction,
or after it ends. Unwatched entities are unaffected.

Subscriptions match entity names through the WRITING service's adapter key
(`IDatabaseAdapter.entityKey`), so a subscription on one name receives the writes of every name
whose key equals its own — a mapped table name, a case-folded one on D1 — in and out of
`db.transaction(...)`; the event keeps the name the caller wrote. Two Drizzle table objects for one
SQLite or MySQL table that differ only in letter case get two keys, so declare each table once. An
adapter without the member matches by exact name, and a per-tenant service matches through its own
adapter's key, not the root's.

`before` is read — one extra `findById` — only when a subscriber asked for it: one extra read per
watched update and delete, never on `create`. The read runs through the same classified path as the
write, so a driver error from it reaches the caller classified like any other. On `create` the
event's `id` is the created row's `id` field when that is a string or number, and is otherwise
absent: a composite key is read from `after`. On `delete` the event carries no `after`: the removed
row is not returned.

These paths emit: `create`, `update`, `delete`, `updateWhere`, `deleteWhere`, and the versioned
writes `updateVersioned` / `deleteVersioned`, which go through `updateWhere` / `deleteWhere`. These
do not: `query()`, the typed Drizzle seam, a write a listener makes through the event's `scope` (the
recursion guard), and a write that changed nothing — a missing row or a failed precondition.

An outside-transaction `updateWhere`, `deleteWhere` or versioned write on a watched entity runs in
the write's own short transaction. On the adapters that check the condition again at the commit
(memory, D1, DynamoDB, Cosmos DB and Bigtable), a row that stops matching in between therefore
throws `SerializationConflictError` (`409`) instead of answering `null` or `false`. On MongoDB the
write itself can throw it, as in any transaction. A custom adapter whose transactions lack
conditional writes refuses the write with `UnsupportedQueryFeatureError` (`'conditional-write'`,
`501`).

On an entity with field encryption, each encrypted field present in `before` or `after` is the fixed
string `'[encrypted]'`; the value the write returns to its caller still carries the plaintext.

## Write stamps

`DatabasePlugin({ stamps })` opts the listed entities' writes into `createdAt`/`updatedAt` (and,
with an `actor`, `createdBy`/`updatedBy`) stamping at the repository write layer, on every adapter —
outer, unit-of-work, conditional and versioned writes included. `query()`, the typed Drizzle seam
and a driver client used directly are not covered, as for the data-change hooks:

```typescript
import { DatabasePlugin } from '@setu-ts/database-plugin';

export const database = DatabasePlugin({
  type: 'memory',
  stamps: {
    entities: ['Post'],
    fields: { createdAt: 'created_on' },
    actor: () => 'system',
    value: 'iso-string',
  },
});
```

Only the entities named in `stamps.entities` are stamped — the names `getRepository` receives; every
other write runs exactly as before. Entity names are matched through the adapter's key
(`IDatabaseAdapter.entityKey`), as field encryption and data-change hooks match them: every name
whose key equals a listed name's key is stamped — Prisma's `'Post'` and `'post'`, a mapped table
name, a case-folded name on D1 — and any other name is untouched. A custom adapter without
`entityKey` is matched by exact name, so one that sends several names to one table must implement
it. Two Drizzle table objects for one SQLite or MySQL table that differ only in letter case get two
keys, so declare each table once. On an adapter with `fieldKey`, such as D1, a write that names a
stamped field in another spelling is refused with `UnknownPayloadFieldError` (400).

`createdAt` and `updatedAt` are on by default; `createdBy` and `updatedBy` are on only when `actor`
is set, because the framework never guesses the current user — naming one without an `actor` is
refused at construction, as is two enabled fields mapping to one column. `stamps` and `fields` must
be plain objects, and `fields` accepts only `createdAt`, `updatedAt`, `createdBy` and `updatedBy`: a
string renames the field, `false` disables it, and any other member is refused at construction — a
typo such as `createAt` would otherwise leave the real field stamped over the application's own
value. A malformed option is refused at `DatabasePlugin` construction — and at a per-tenant
`databases(tenant)` build — never at the first write.

A `create` sets every enabled field, OVERWRITING caller-supplied values, so a request body passed
straight to `create` cannot forge attribution. An `update`/`updateWhere` sets `updatedAt`/
`updatedBy` and removes caller-supplied creation attribution at the ENABLED fields' names only: a
disabled `createdAt` (or a `*By` with no `actor`) is not a stamp field, so the application owns that
column and its value passes through on update exactly as on create.

`actor()` is called at most once per write, and an `undefined` answer — no signed-in user, a
background job — leaves the `*By` fields unset rather than forged. Time is read once per write from
the runtime's clock. The caller's data object is never mutated: the layer stamps a copy. Stamped
values reach the data-change hooks' `after`.

`actor()` takes no arguments, so to stamp the signed-in user the application keeps the current
request in an async context of its own:

```typescript
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IRequestContext } from '@setu-ts/common';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

const currentRequest = new AsyncLocalStorage<IRequestContext | undefined>();

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin({
      type: 'memory',
      stamps: {
        entities: ['Post'],
        actor: () => currentRequest.getStore()?.request.user?.id,
      },
    }),
  ],
});

app.middleware.add((ctx, next) => currentRequest.run(ctx, next), {
  priority: 15,
  name: 'current-request',
});
```

The context holds the request itself, so a user that authentication sets later is seen when the
write runs. Priority 15 is inside the error handler (0) and outside authentication (300). A write
outside a request, such as a queue job, or with no signed-in user gets `undefined`, so the `*By`
fields stay unset. Return a fixed id there instead if jobs should be named. Work a request starts
and does not await — a timer, a `scheduler.delay` job — still carries that request, so its writes
are stamped with that user (a paused job resumed while no run is in progress carries the request
that resumes it instead); run it as `currentRequest.run(undefined, () => work())` to leave them
unset.

The in-memory message broker and the events plugin call their handlers inside the request that
published, so a handler's write is stamped with that request's user. A networked broker delivers
outside it. An in-memory `subscribeBatch` handler runs once for messages from several requests,
inside only one of them, so take the author from each message instead. To leave such writes
unstamped everywhere, run the handler's work without the request:
`await currentRequest.run(undefined, () => handle(message))`.

`value` is the form a timestamp is written in: `'date'` (a `Date`, the default), `'iso-string'` or
`'epoch-ms'`. D1's `bind()` takes primitives, so a D1 deployment needs `'iso-string'` or
`'epoch-ms'`.

A database-per-tenant service is built only from the options `databases(tenantId)` returns, so the
root `stamps` option does not reach it: return `stamps` in each tenant's options as well.
