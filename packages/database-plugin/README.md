# @setu-ts/database-plugin

Database access with the repository pattern and Unit of Work. Registers an `IDatabaseService` under
`CAPABILITIES.DATABASE` (`'database'`).

Driver errors that pass through `IDatabaseService` (repositories, transactions, `query()`) are
scrubbed before they reach the caller or log. Classification reads the raw signals first. Drizzle's
`Failed query:` wrapper keeps its SQL with placeholders and loses its bound values, from the
message, the whole multiline stack header and `params`. A SQLSTATE class 22 cause (data exception:
invalid text, out of range, bad date, bad enum) is rebuilt from its code, because PostgreSQL's
message quotes the rejected input. MySQL's wrong-type (1366), truncated-value (1292), wrong-value
(1525, and 1411 for a function), no-partition (1526), out-of-range expression (1690), character-set
conversion (3854) and duplicate-entry (1062) errors are rebuilt the same way, without mysql2's
`sqlMessage` and `sql`; a duplicate entry keeps the name of the key it hit. A refused CHECK
constraint is rebuilt as `CHECK constraint failed` and the constraint's name, and a statement the
database cancelled (PostgreSQL `57014`, MySQL `ER_QUERY_TIMEOUT`) as
`The database cancelled the statement.` MongoDB's duplicate key (11000) is rebuilt too and keeps the
index name. An input Prisma refuses itself gets a fixed message on a repository call; a native
Prisma call inside `db.transaction` keeps Prisma's own message, which prints the call's arguments,
so that value reaches the log. Any other driver error keeps the driver's message, on every database,
and that message can itself quote a value: a trigger that puts one in its own error text is an
example. Drizzle's wrapper around such an error still loses its bound values. An error that is not
rebuilt keeps the driver's own fields on the `cause` (mysql2's `sql` and `sqlMessage`, PostgreSQL's
`detail`, the text in the `meta` of Prisma's `P2002`); the framework's logger does not write them,
so do not log the raw `cause`. On Prisma, a `P2010` (raw statement) or `P2039` (model query) error,
whose message embeds the driver's, is rebuilt when the driver error is one of the listed codes. The
scrub does not change how an error is classified. Two limits: an error from a query built through
`getDrizzleDatabase(...)`, or a raw driver call, never passes through the service and is logged as
the driver wrote it; and the scrub follows causes and grouped `errors` (`Promise.any`) at most five
levels deep, so a value deeper than that survives. Of the groups in one error it covers every member
the framework's logger prints and up to 4,096 more; members past that stay as they are, except that
a group holding a cleaned error can lose members when the error groups more than 100,000. It is not
a general log-redaction policy, and request paths logged by the request logger are outside it.

Seven built-in adapter arms ship — `memory` (the zero-dependency default), `prisma`, `drizzle`,
`mongodb` (the native `mongodb` driver), `dynamodb`, `cosmos` and `bigtable` — plus `custom` for an
application-supplied `IDatabaseAdapter`; D1 ships in `@setu-ts/cloudflare-plugin`. The application
owns the optional ORM and driver clients and injects them into the plugin.

## ORM compatibility

- **Drizzle:** `drizzle-orm` `^0.45.2`. The Drizzle suites run on `0.45.2` and on the newest `0.45`.
- **Prisma:** version 7 of `prisma`, `@prisma/client` and the driver adapter. Prisma 8 is not
  supported.

Both ranges are optional peer dependencies, so npm stops an install beside another version with
`ERESOLVE`. Pass `options.provider` for connector-sensitive `contains` filters rather than relying
on automatic connector detection: that fallback is not a compatibility promise.

## Installation

```typescript
import { DatabasePlugin } from '@setu-ts/database-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DatabasePlugin, type IDatabaseService } from '@setu-ts/database-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.ts';

const prismaClient = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env['DATABASE_URL']! }),
  queryPlanCacheMaxSize: 100,
});

const app = createApplication({
  plugins: [RuntimePlugin(), DatabasePlugin({ type: 'prisma', options: { prismaClient } })],
});
await app.start({ port: 3000 });

const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
const users = db.getRepository<User, string>('User');

const created = await users.create({ email: 'ada@example.com' });
const page = await users.findAll({
  where: { active: true },
  orderBy: { createdAt: 'desc' },
  limit: 20,
  offset: 0,
});

// Group work into one transaction; a throw rolls back and propagates.
await db.transaction(async (uow) => {
  await uow.getRepository<User, string>('User').update(created.id, { active: true });
});
```

A `transaction()` call running inside another one's work on the same `DatabaseService` joins that
transaction instead of opening its own — see
[Transactions](https://setu-ts.dev/docs/database-transactions/#transactions).

## The repository surface

<!-- version:history -->

### Portable data guarantees (M119e, 0.11.0)

| Operation / condition                                                                                                                                                                                                                                                                                                                                 | Guarantee                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unknown payload field on Drizzle, Prisma or D1 `create` / `update` / `updateWhere`, a name in `select`, `orderBy`, `where` or `filter` that is no column on Drizzle or D1, a `select` or `orderBy` name in no stored row on Memory (once the entity holds a row), or, on Prisma, a `select` name that is no column of a model that shows its `fields` | `UnknownPayloadFieldError` (400); no field or value in the HTTP detail                                                                                                                                                                                                                                                                                                                                       |
| Unknown payload field on Memory, MongoDB, DynamoDB, Cosmos DB or Bigtable                                                                                                                                                                                                                                                                             | Stored and returned; restrict fields with the route's body schema. Bigtable refuses a column named like a member of every object, such as `toString`, with `UnknownPayloadFieldError` (400)                                                                                                                                                                                                                  |
| SQL field type, length or range refusal through repositories                                                                                                                                                                                                                                                                                          | `InvalidFieldValueError` (400), including malformed UUID keys; fixed detail, scrubbed cause                                                                                                                                                                                                                                                                                                                  |
| Prisma validation other than unknown arguments, or known-request `P2000`/`P2007`/`P2020`                                                                                                                                                                                                                                                              | `InvalidFieldValueError` (400), including malformed UUID keys and conditional writes                                                                                                                                                                                                                                                                                                                         |
| D1 STRICT-table field type refusal                                                                                                                                                                                                                                                                                                                    | `InvalidFieldValueError` (400)                                                                                                                                                                                                                                                                                                                                                                               |
| DynamoDB, Cosmos DB or Bigtable key of the wrong type                                                                                                                                                                                                                                                                                                 | `InvalidFieldValueError` (400)                                                                                                                                                                                                                                                                                                                                                                               |
| Tenant column on Drizzle, Prisma and D1                                                                                                                                                                                                                                                                                                               | On Drizzle, resolve the property first, otherwise a unique SQL column name; unresolved or ambiguous mappings throw `TenantColumnUnresolvedError` (500) before statement I/O. On D1 and Prisma the configured name is used as it is, and a call that names a column the table lacks throws it; a call by key finds no row; on D1 a `create` in a unit of work fails at commit with `UnknownPayloadFieldError` |
| Explicit Drizzle `entities.<Entity>.primaryKey` missing from a registered table                                                                                                                                                                                                                                                                       | `MissingKeyColumnError` at connect; an id-less query-only table without an override remains valid until repository creation                                                                                                                                                                                                                                                                                  |
| Scoped keyset cursors (all eight adapters)                                                                                                                                                                                                                                                                                                            | Bound to entity, key columns and sort; a fingerprint is a correctness check, and tenant predicates still authorize access                                                                                                                                                                                                                                                                                    |

`UnknownPayloadFieldError` is defined in `@setu-ts/common` and re-exported by this package as the
same class. Prisma conditional-write validation uses the same 400 split as ordinary writes,
replacing its previous 501. Prisma refusal causes are new errors with the original name and a fixed
message naming only the name and code; the original query and payload are discarded.

### Drizzle pool setup

The application owns the pool and should report its idle-client errors. The pool and the driver
imports go in a module of their own that `setu.config.ts` imports, because `setu check` cannot read
a `setu.config.ts` that imports `pg` or `drizzle-orm`: it warns (`setu.W001`), and fails under
`--strict`:

```typescript
// src/database.ts
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { describeError } from '@setu-ts/common';
import { createDrizzleDatabase } from '@setu-ts/database-plugin';

// A full pool answers 503 after this wait, instead of waiting for a connection forever.
export const pool = new Pool({
  connectionString: process.env['DATABASE_URL']!,
  connectionTimeoutMillis: 5000,
});
pool.on('error', (error: Error) => console.warn('Database pool error', describeError(error)));
const database = drizzle(pool);
export const drizzleInstance = createDrizzleDatabase(database, (db, work) => db.transaction(work));
```

```typescript
// setu.config.ts
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { drizzleInstance } from './src/database.ts';

const plugin = DatabasePlugin({
  type: 'drizzle',
  options: {
    drizzleInstance,
    drizzleTables: { User: users }, // your Drizzle table objects
  },
});
```

When the pool has no `'error'` listener, the framework attaches one after connect, reporting through
the optional logger's `warn`. Without a logger it still attaches the listener. Existing app
listeners are preserved. The listener remains for the pool's lifetime; the app closes its pool.

Set `connectionTimeoutMillis` on every pool. A caller that waits for a connection of a full pool
otherwise waits forever; with the bound, the wait ends with `503` (`DatabaseUnavailableError`,
`reason: 'pool-saturated'`). A read through `db.getRepository()` inside `transaction()` needs such a
second connection, so read through the unit of work; see
[Only the unit of work reads and writes inside it](https://setu-ts.dev/docs/database-transactions/#only-the-unit-of-work-reads-and-writes-inside-it).

`IDatabaseService.getRepository<Entity, Id, Create>(name)` returns
`IRepository<Entity, Id, Create>`. `Id` defaults to `string` and `Create`, the data `create` takes,
to `Partial<Entity>`. This table describes the port and `BaseRepository`; see the backend
restrictions in [Database: backends](https://setu-ts.dev/docs/database-backends/) rather than
assuming every backend supports every query.

| Method                                                                  | Promise result / missing record / refusal                                                                                                                                     |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findById(id: Id)`                                                      | `Entity \| null`                                                                                                                                                              |
| `findAll(options?: FindOptions<Entity>)`                                | `Entity[]`; no matches gives `[]`; `limit: 0` gives `[]` without a query                                                                                                      |
| `findOne(options?: FindOptions<Entity>)`                                | `Entity \| null`; applies a limit of one and ignores a given `limit`                                                                                                          |
| `create(data: Create)`                                                  | Persisted `Entity`, including generated fields                                                                                                                                |
| `update(id: Id, data: Partial<Entity>)`                                 | The row the adapter's update returned (see [Transactions](https://setu-ts.dev/docs/database-transactions/#transaction-isolation) for Prisma on MySQL); missing record rejects |
| `delete(id: Id)`                                                        | `boolean`; `false` when missing                                                                                                                                               |
| `updateWhere?(id: Id, where: WritePrecondition, data: Partial<Entity>)` | `Entity \| null`; `null` when missing or predicate mismatches                                                                                                                 |
| `deleteWhere?(id: Id, where: WritePrecondition)`                        | `boolean`; `false` when missing or predicate mismatches                                                                                                                       |
| `exists(id: Id)`                                                        | `boolean`; `false` when missing                                                                                                                                               |
| `count(options?: CountOptions<Entity>)`                                 | `number`; zero when no matches                                                                                                                                                |
| `findPage(options: PageOptions<Entity>)`                                | `Page<Entity>`; `UnsupportedQueryFeatureError` for a custom source without `findPage` (every shipped adapter has it)                                                          |

A refused option rejects the promise the method returns, on every adapter. Catch it with `await` or
`.catch()`.

The interface's `@since` annotations record introduction history:

<!-- version:history -->

| First release | Methods                                                                |
| ------------- | ---------------------------------------------------------------------- |
| 0.1.0         | `findById`, `findAll`, `create`, `update`, `delete`, `exists`, `count` |
| 0.2.0         | `findOne`, `findPage`                                                  |
| 0.9.0         | `updateWhere`, `deleteWhere`                                           |

Conditional methods are optional on the port. `BaseRepository` exposes them but rejects with
`UnsupportedQueryFeatureError` before I/O if the data source lacks them or the precondition/update
is invalid. `WritePrecondition` is `Readonly<Record<string, string | number>>`: a non-empty equality
map conjoined with the primary key. See the backend limits for
[Cosmos](https://setu-ts.dev/docs/database-backends/#what-this-adapter-deliberately-cannot-do) and
[Bigtable](https://setu-ts.dev/docs/database-backends/#what-this-adapter-deliberately-cannot-do-1).
Precondition field names must be non-empty and may not start with `$`, contain a dot, or equal
`__proto__`; values must be strings or finite numbers.

`FindOptions<Entity>` fields:

| Field     | Type                                                   | Meaning                                                                                                                                                                       |
| --------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `where`   | `WhereOf<Entity>`                                      | Equality conditions on the entity's fields                                                                                                                                    |
| `filter`  | `FilterExpression`                                     | Portable expression conjoined with `where`                                                                                                                                    |
| `orderBy` | `{ readonly [K in FieldOf<Entity>]?: OrderDirection }` | Field directions (`'asc'` / `'desc'`); without it, `findAll` has no guaranteed order (`findPage` sorts by the key columns ascending; Bigtable and DynamoDB differ, see below) |
| `limit`   | `number`                                               | Maximum results                                                                                                                                                               |
| `offset`  | `number`                                               | Results to skip                                                                                                                                                               |
| `select`  | `readonly FieldOf<Entity>[]`                           | Projected fields                                                                                                                                                              |
| `cursor`  | `string`                                               | Continuation position for `findPage`                                                                                                                                          |

`where` takes plain values: `null`, text, finite numbers, bigints, booleans and class instances such
as `Date`. On D1, which has no date type, pass a time as the text or number it is stored as. Write a
comparison as a `filter`. `undefined`, an array, a plain object, a `Map`, a `Set`, a promise, `NaN`,
an infinite number and an invalid `Date` are refused with `InvalidQueryError` (400) before any query
runs. There is no portable equality on a whole array or JSON object: filter on a field inside it, or
use a native query. A record-key member that is one of these, but `undefined`, is refused the same
way. The key itself is text, a finite number or a record of key columns; a boolean, a bigint,
`null`, `undefined`, an array, a `Date`, bytes, a `Map`, a `Set` and a promise are refused. To find
a `NaN` or an infinite number a PostgreSQL column stores, write the value in a native query, as in
`score = 'NaN'`; Prisma finds no row when it is a number parameter. `null` matches the rows whose
field is null on every backend, but a Prisma field that is required, or of type `Json?`, refuses it
with `InvalidFieldValueError` (400); Drizzle emits `IS NULL`. An instance with a field that begins
with `$` is refused too, and Prisma takes only a `Date`, bytes, a decimal and an instance whose
`toJSON()` returns text, a finite number or a boolean, and refuses text that is not well-formed
Unicode. In a `filter`, Prisma also takes a `prisma.<model>.fields` reference with `gt`, `gte`, `lt`
and `lte`, and `Prisma.DbNull`, `Prisma.JsonNull` and `Prisma.AnyNull` with `eq` and `in` on a path
inside a JSON field. DynamoDB takes as instances only a `Date` with a declared encoding and a
`Uint8Array`. DynamoDB, D1, Cosmos DB and Bigtable take no bigint. A Prisma `Int` field refuses a
number that is not whole with `InvalidFieldValueError` (400), but drops the fraction in the data of
a write. A Prisma `Decimal` field takes at most 1,000 digits on either side of the point, and no `_`
after it; a `Date` for Prisma has a year from 0000 to 9999, and the lists in the data of one Prisma
write hold at most 10,000 members together, not counting what is inside a JSON value; one field
nests at most 1,000 objects and lists; the data names the columns of the model, and a relation is
refused with `UnknownPayloadFieldError` (400); a time that would not be read back is refused, see
[What a refused query returns to the client](https://setu-ts.dev/docs/database-errors-health/#what-a-refused-query-returns-to-the-client).
A field name in `where`, `orderBy`, `select`, a `filter` or a record key may not be empty, begin
with `$` or be a reserved name such as `__proto__`; in a `filter` path, the names after the first
may begin with `$`. Drizzle on PostgreSQL, CockroachDB and MySQL, Prisma and D1 also refuse a
condition with too many values; see
[What a refused query returns to the client](https://setu-ts.dev/docs/database-errors-health/#what-a-refused-query-returns-to-the-client).

`where`, `orderBy`, `select` and a write condition name at most 1,000 fields each. `filter` accepts
the operators `eq`, `contains`, `gt`, `gte`, `lt`, `lte` and `in`, grouped with `and` and `or`,
nests up to 50 levels, the comparison included, and holds up to 1,000 comparisons and groups inside
the outermost one (on Prisma each value of an `in` on a path inside a JSON field counts as one more,
and so does each whole number below -2,147,483,648 or above 2,147,483,647 in an `in` on an `Int` or
`Float` field), and its paths hold at most 10,000 names together below their fields; `contains`
takes text and `in` an array of plain values. `orderBy` takes `'asc'` or `'desc'`, and `select`
takes field names; on Prisma they are the columns of the model, and another name, such as a relation
or a computed field, is refused with `UnknownPayloadFieldError` (400), unless the client's models
show no `fields`. With such a client, check the names in `select` yourself. On Drizzle and D1, a
name in `select`, `orderBy`, `where` or `filter` that is no column of the table is refused with the
same error. Any other operator, group, value or direction is refused with `InvalidQueryError`. The
compiler checks the field names of `where`, `orderBy` and `select` against the entity type; it does
not check the names inside a `filter`. A field whose type is an object, an array or includes
`undefined` compiles in `where` and is refused at run time.

`limit` is a whole number. `0` returns no rows, and `findPage` needs `1` or more. `-1` means no
limit. Anything else is refused with `InvalidQueryError`. `findOne` ignores it.

Pass the entity type: `getRepository<User>('User')` returns
`IRepository<User, string, Partial<User>>`, and a misspelled field in `where`, `orderBy` or `select`
does not compile. With no type argument, and for `Record<string, unknown>` or `unknown`, every field
name compiles. Give a third type argument for the data `create` takes:
`getRepository<User, string, UserDraft>('User')` makes `create` take a `UserDraft`, and `update`
keeps `Partial<User>`. `WhereOf<Entity>` and `FieldOf<Entity>` are the types `where`, `orderBy` and
`select` accept.

`PageOptions<Entity>` is an alias of `FindOptions<Entity>`. `findPage` refuses a cursor with a
non-zero offset with `PageNormalizationError`; `findAll` is the offset/limit path and does not
consume a cursor. See the
[Cosmos](https://setu-ts.dev/docs/database-backends/#what-this-adapter-deliberately-cannot-do) and
[Bigtable](https://setu-ts.dev/docs/database-backends/#what-this-adapter-deliberately-cannot-do-1)
backend tables for query refusals.

| Other shape            | Fields                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------- |
| `CountOptions<Entity>` | Optional `where: WhereOf<Entity>` and `filter: FilterExpression`, under the same rules |
| `Page<Entity>`         | `rows: Entity[]`, `nextCursor: string \| null` (`null` ends traversal)                 |

Use the same query on each page:

```typescript
import type { IRepository } from '@setu-ts/database-plugin';

interface Invoice { id: string; status: string; }
export async function readInvoices(invoices: IRepository<Invoice>): Promise<Invoice[]> {
  const rows: Invoice[] = [];
  let cursor: string | null = null;
  do {
    const page = await invoices.findPage({
      limit: 100,
      orderBy: { id: 'asc' },
      ...(cursor === null ? {} : { cursor }),
    });
    rows.push(...page.rows);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return rows;
}
```

Without `orderBy` the resolved sort is the entity's key columns, ascending — on the memory adapter
the framework fills a missing key with `crypto.randomUUID()`, which is not creation order; to walk
in creation order, order by a field you set at creation, as in `orderBy: { createdAt: 'asc' }`.
Bigtable instead reads row-key order, and DynamoDB a `Query`'s sort-key order (a `Scan` has no
order). A walk also passes through null sort values and through times finer than a millisecond;
[Cursor paging](https://setu-ts.dev/docs/database-backends/#cursor-paging) lists where each database
places nulls and the cursors Prisma refuses.

Check for the optional conditional method, then distinguish a mismatch from a successful write:

```typescript
import type { IRepository } from '@setu-ts/database-plugin';

interface Invoice { id: string; status: string; }
export async function payInvoice(invoices: IRepository<Invoice>, id: string): Promise<boolean> {
  if (!invoices.updateWhere) throw new Error('Conditional writes are required');
  const updated = await invoices.updateWhere(id, { status: 'pending' }, { status: 'paid' });
  return updated !== null;
}
```

## Options

| Option       | Type                                                                                                 | Default     | Description                                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`       | `'memory' \| 'prisma' \| 'drizzle' \| 'mongodb' \| 'dynamodb' \| 'cosmos' \| 'bigtable' \| 'custom'` | `'memory'`  | Backend adapter.                                                                                                                                              |
| `name`       | `string`                                                                                             | `'default'` | Named connection for multi-database use.                                                                                                                      |
| `options`    | per-arm (see `type`)                                                                                 | —           | Adapter-specific configuration.                                                                                                                               |
| `readiness`  | `DatabaseReadinessOptions`                                                                           | —           | Opt-in expected migration names and ledger entity; see [Migrations and readiness](https://setu-ts.dev/docs/database-errors-health/#migrations-and-readiness). |
| `encryption` | `DatabaseEncryptionOptions`                                                                          | —           | Field-level encryption for named fields; see [Field-level encryption](https://setu-ts.dev/docs/database-stores/#field-level-encryption).                      |
| `stamps`     | `WriteStampOptions`                                                                                  | —           | Opt-in write stamps for the listed entities; see [Write stamps](https://setu-ts.dev/docs/database-transactions/#write-stamps).                                |

A `name` other than `'default'` registers under `database.<name>` (e.g. `database.primary`). Note
the **dot**, not a colon — `createCapabilityToken` rejects colons.

Each arm narrows `options`: `type: 'prisma'` requires `prismaClient`, `type: 'drizzle'` requires
both `drizzleInstance` and `drizzleTables`, `type: 'mongodb'` requires either `url` or `client`,
`type: 'dynamodb'` requires either `region` or `client`; `type: 'cosmos'` requires `database` plus
either an `endpoint`/`key` pair or a `client`; `type: 'bigtable'` requires `instance` plus either a
`projectId` or a `client`; and `type: 'custom'` requires `adapter`. Those are required **by the
union**, so omitting one is a compile error rather than a startup throw. Three arms carry their own
option bag rather than the shared `DatabaseAdapterOptions`: the `'mongodb'` arm its
`MongoAdapterOptions` — see
[the MongoDB backend](https://setu-ts.dev/docs/database-backends/#the-mongodb-backend) — the
`'cosmos'` arm its `CosmosAdapterOptions`, see
[the Azure Cosmos DB backend](https://setu-ts.dev/docs/database-backends/#the-azure-cosmos-db-backend),
the `'dynamodb'` arm its `DynamoAdapterOptions`, see [the DynamoDB backend](#the-dynamodb-backend),
and the `'bigtable'` arm its `BigtableAdapterOptions` — see
[the Cloud Bigtable backend](https://setu-ts.dev/docs/database-backends/#the-cloud-bigtable-backend).

| `options` field      | Type                      | Default | Read by                                                                                                                                                              |
| -------------------- | ------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `logQueries`         | `boolean`                 | `false` | The database **service**, so it applies to every adapter including `'custom'` — logs entity, operation and monotonic duration.                                       |
| `prismaClient`       | `unknown`                 | —       | Prisma. Required.                                                                                                                                                    |
| `provider`           | `PrismaSqlProvider`       | derived | Prisma. Names the connector when it cannot be detected; see `contains` below.                                                                                        |
| `drizzleInstance`    | `DrizzleDatabaseIdentity` | —       | Drizzle. Required; created by `createDrizzleDatabase()`.                                                                                                             |
| `drizzleTables`      | `Record<string, unknown>` | —       | Drizzle. Required; entity name → real table definition.                                                                                                              |
| `transactionTimeout` | `number` (ms)             | `30000` | Prisma only. Raises Prisma's ~5 s interactive-transaction default, which is too short for a full Unit of Work. Unread by Memory and Drizzle.                         |
| `url`                | `string`                  | —       | **Deprecated and unread by Prisma** — a v7 client carries its own connection configuration; see below. The `'mongodb'` arm reads it as the driver connection string. |

Schema migrations use the scripts `setu add database --type drizzle|prisma` adds; data migrations
use `setu g migration` and `src/migrations/run.ts`. The schema files remain application-owned. The
scripts are written to `package.json` on Node and Bun; on Deno the command prints them instead, to
add as `deno.json` tasks yourself; a Cloudflare Workers project gets neither scripts nor a schema
config (D1 migrates with `wrangler d1 migrations`). Drizzle's `--dialect` is `postgresql` (the
default) or `sqlite`; the CLI does not scaffold MySQL yet, though the adapter serves it (see
[Drizzle on MySQL](#drizzle-on-mysql)).

### Prisma 7 setup

Generate and construct the client in the application, then pass it as `options.prismaClient`: a
framework package cannot locate an application-selected generated-client output path. Three
prerequisites are easy to miss, and none of them is this package's to supply:

1. **A driver adapter is required.** Prisma 7 removed the Rust query engine, so `new PrismaClient()`
   with no argument does not compile — install the adapter for your connector (`@prisma/adapter-pg`,
   `@prisma/adapter-mariadb`, `@prisma/adapter-better-sqlite3`, …) and pass it as `adapter`. On Bun,
   SQLite takes `@prisma/adapter-libsql`: Bun does not support the native driver `better-sqlite3`
   needs (Prisma's SQLite quickstart).
2. **`schema.prisma` may no longer carry `url`.** Prisma 7 answers
   `P1012: The datasource property 'url' is no longer supported in schema files`; the connection
   string moves to a `prisma.config.ts`.
3. **A non-`public` PostgreSQL schema must be named on the adapter.** `?schema=…` in the URL is read
   by Prisma Migrate only, so the driver adapter needs
   `new PrismaPg({ connectionString }, { schema })`. Without it every query resolves against
   `public` and fails with `The table 'public.<Model>' does not exist`.

Create the client with `queryPlanCacheMaxSize: 100`. The option exists from Prisma 7.8; versions 7.4
to 7.7 always keep up to 1,000 query plans in memory for single queries and as many for joined ones,
which is also the default. Prisma keeps one plan for each form of a query. Some values are part of
that form, such as `limit`, `offset`, an enum value, a value compared inside a JSON field (except
with `contains`), the names in a JSON path and a whole number below -2,147,483,648 or above
2,147,483,647 on an `Int` or `Float` field. In the data of a write, so is text, a number or a
boolean that is the whole value of a JSON field. The option limits how many plans of each kind are
kept. The plugin logs one warning for each Prisma connection at start when the client is created
without the option or with more than 100; `0` turns the cache off. An application with more than 100
different queries in regular use pays a little time to compile them again.

For Drizzle, wrap a configured Promise-aware driver and explicit transaction bridge with
`createDrizzleDatabase()` and pass that opaque configuration beside a table registry. Every field
supplied to repository `where`, `orderBy`, or `select` must be a real column on that table. Its
`create`, `update`, and `delete` operations return the row as the database stored it: through
`RETURNING` where the driver offers it, and otherwise (MySQL) by reading the row back, see
[Drizzle on MySQL](#drizzle-on-mysql):

```typescript
const drizzleDatabase = createDrizzleDatabase(db, (database, work) => database.transaction(work));

DatabasePlugin({
  type: 'drizzle',
  options: {
    drizzleInstance: drizzleDatabase,
    drizzleTables: { User: users },
  },
});
```

A Drizzle table whose key column is not a column of the table is refused when the repository is
created — `getRepository` (and the Unit of Work's data source) — naming the table and the missing
column, instead of surfacing lazily inside `findById`, `update` or `delete`. A `create`, `update` or
`updateWhere` payload that names a field that is not a column of the table is likewise refused by
name before any I/O, instead of being dropped by Drizzle and surfacing as the driver's raw
`Failed query`. That refusal is `UnknownPayloadFieldError`, answered `400 Bad Request` with the
fixed detail `The request names a field this resource does not have.` — a body passed straight to
`repo.update(id, body)` carries the client's fields, so an extra one is the caller's error. The
message names the entity and the field for the log; the served detail names neither.

### Drizzle on MySQL

A MySQL Drizzle instance (`drizzle-orm/mysql2`) writes through the repository like any other. Give
it a pool and the explicit transaction bridge, and set `dialect: 'mysql'`:

```typescript
import { createPool } from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { int, mysqlTable, varchar } from 'drizzle-orm/mysql-core';
import { createDrizzleDatabase, DatabasePlugin } from '@setu-ts/database-plugin';

const accounts = mysqlTable('accounts', {
  id: varchar('id', { length: 191 }).primaryKey(),
  email: varchar('email', { length: 191 }).notNull(),
  version: int('version').notNull(),
});
// Keep mysql2's default flags: FOUND_ROWS makes affectedRows count matched rows.
const pool = createPool({ uri: process.env['DATABASE_URL']!, connectionLimit: 10 });

export const database = DatabasePlugin({
  type: 'drizzle',
  options: {
    drizzleInstance: createDrizzleDatabase(drizzle(pool), (db, work) => db.transaction(work)),
    drizzleTables: { Account: accounts },
    dialect: 'mysql',
  },
});
```

**MySQL 8.4's default sign-in.** Accounts use `caching_sha2_password` by default. The first sign-in
after a server restart needs an encrypted connection or the server's RSA public key, and since
mysql2 3.26.0 a plain TCP connection refuses to fetch that key. With the example as written, an app
that is already running then answers `500` until its connections can sign in again, and a fresh
start fails with `UnsupportedSqlModeError`, whose `cause.cause.code` is mysql2's
`PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Give `createPool` one of these: `ssl` with your server's CA (the
usual choice in production), `serverPublicKey` with the key you trust, or
`allowPublicKeyRetrieval: true` on a network you trust, since anyone on the path could substitute
their own key and recover the password.

A value is compared in the type of its column: a number, bigint or boolean is sent as text to a text
column, and a number column refuses a `Date` and text that is not a number (a whole number for an
integer column) with `InvalidFieldValueError` (400). A `timestamp` or `datetime` column takes a
`Date`, or text when it is declared with `mode: 'string'`. Without that mode, Drizzle refuses any
other value with a `TypeError`, a masked 500.

MySQL has no `RETURNING`, so a write builder without `returning()` takes the affected-row path:

- `update` runs `UPDATE … WHERE key`, then reads the row back by key; it rejects as not found only
  when the read-back finds no row. `updateWhere` runs `UPDATE … WHERE key AND predicate`: an
  affected count of 0 is the miss (`null`), otherwise the row is read back. `delete` and
  `deleteWhere` answer `affectedRows > 0`.
- `create` takes the key from the payload when it holds every key column. Otherwise it reads it from
  `$returningId()`, which needs exactly one missing key column, declared `.primaryKey()` on the
  column and `.autoincrement()` or `.$defaultFn(…)`. Any other shape is refused before anything is
  sent, with `UnsupportedQueryFeatureError('create')`: the database fills the key and the driver
  cannot report it.
- The write and its read-back run in one Drizzle `transaction()` on one connection (directly on the
  transaction inside a unit of work), so the row read back is the one this write produced. The
  read-back of `update` and `updateWhere` is `SELECT … FOR UPDATE`: it returns the newest committed
  values of a row this transaction already holds locked, also when the update changes nothing. A
  `create` reads its own row back without a lock.
- The count is read from mysql2's `[ResultSetHeader, FieldPacket[]]` result, or a bare
  `{ affectedRows }`. A driver reporting anything else is refused by name with
  `UnsupportedQueryFeatureError('write')`, never guessed.

**`FOUND_ROWS`.** mysql2 sets `FOUND_ROWS` by default, so `affectedRows` counts the rows the `WHERE`
matched. A pool created with `flags: ['-FOUND_ROWS']` counts only rows whose values changed: an
`updateWhere` whose data equals the stored values then reads as a miss. The adapter cannot see the
pool's flags, so keep the default.

**`dialect: 'mysql'`** also selects two MySQL forms. A `contains` filter is `LIKE … ESCAPE '!'` with
`!`, `%` and `_` in the value escaped by `!`, and a backslash in the value sent as `char(92)` rather
than inside a string. A `findAll` with an `offset` and no `limit` carries
`LIMIT 18446744073709551615`, MySQL's documented "to the end" value, because MySQL has no `OFFSET`
outside `LIMIT`. The adapter detects MySQL from the instance's class name; pass `dialect` when that
cannot name it, or a `contains` keeps the backslash form and an `offset` with no `limit` sends
invalid MySQL.

<!-- version:history -->

**`NO_BACKSLASH_ESCAPES` is refused on mysql2.** Drizzle on mysql2 does not support it for bound
values: mysql2 before 3.25.0 writes each bound string into the query text, escaping `'` as `\'`, and
under that mode the quote ends the literal, so a value that contains a quote can change the
statement (GHSA-f763-mv98-7rv9). The application supplies mysql2, so the refusal holds on every
version. Since 0.14.0 the adapter refuses it. `connect()` reads `@@SESSION.sql_mode`, on the primary
and on every replica of a `withReplicas()` instance, and throws `UnsupportedSqlModeError` when any
of them reports the mode. It also throws `UnsupportedSqlModeError` when a read fails or gets no
answer within a fixed 2000 ms (the readiness probe's default bound; `requestTimeoutMs` does not
change it), with the driver error or the expiry as its `cause`. So `connect()` now fails when MySQL
is unreachable or stalls. A result with no `sql_mode`, or a `withReplicas()` wrapper whose members
cannot all be read, is refused the same way, with no `cause`: a configuration fault a retry does not
fix. Every such unread case sets the error's `unreadReason`; a session that reported the mode does
not. A `withReplicas()` wrapper is recognised by its `$primary`/`$replicas` shape, nested wrappers
are walked, and every mysql2 member is checked, even behind a primary on another driver.

On a mysql2 pool the adapter also strips `NO_BACKSLASH_ESCAPES` from the session mode of every
connection the pool opens later, then refuses. Each new connection first reads its mode, then sets
its session `sql_mode` without the flag. The strip is there because mysql2 has already formatted the
statement the pool opened the connection for. Reading the mode and closing the connection would be
too late for that statement, while the server runs the strip before it. If a new connection reported
the flag, every later adapter call throws `UnsupportedSqlModeError` and the adapter logs one `warn`.

Three cases are not covered:

- A session the application itself switches with `SET SESSION` after the check. mysql2 reports the
  server's flag on no `SELECT` result, so a per-statement check would cost a round trip per
  statement.
- Connections the pool opened before `connect()`, beyond the one `connect()` reads.
- The mysql-proxy driver. Its callback decides how a statement reaches the server, and the adapter
  holds no connection to read the mode from.

Turn `NO_BACKSLASH_ESCAPES` off for the application's sessions (the global `sql_mode`,
`init_connect`, the application's own `SET SESSION`). mysql2 3.25.0 and later
(sidorares/node-mysql2#4684) escape bound values for the mode the server reports, but this refusal
does not read the mysql2 version.

**mysql-proxy.** Drizzle's `drizzle-orm/mysql-proxy` driver refuses `transaction()`, so on it the
write and its read-back run unwrapped. The outcome is still decided by the write's count, but the
read-back sees committed data, which a later writer may already have changed. The adapter logs one
`warn` per adapter at `connect()` saying so. A `create` that needs `$returningId()` is refused
there, since an empty result could not be rolled back.

### Prisma on MySQL

Prisma serves MySQL through Prisma's `@prisma/adapter-mariadb` driver adapter, passed as `adapter`;
its pool argument is a mariadb `PoolConfig`. Keep the driver's `foundRows` default on, so a
conditional write's affected-row count reads matched rows (see
[Optimistic locking](https://setu-ts.dev/docs/database-transactions/#optimistic-locking)).

### Nested JSON path filters

A `filter` whose `field` is a path array (`['profile', 'city']`) addresses inside a JSON column, and
no two SQL dialects spell that extraction alike — PostgreSQL uses `#>>`, MySQL
`JSON_UNQUOTE(JSON_EXTRACT(…))`, SQLite `json_extract`. The adapter reads the dialect off the
Drizzle instance, which works for every dialect Drizzle ships; pass `dialect` explicitly when
detection cannot name it, and a path filter is otherwise **refused by name** rather than emitted in
a guessed syntax:

```typescript
DatabasePlugin({
  type: 'drizzle',
  options: { drizzleInstance: drizzleDatabase, drizzleTables, dialect: 'postgresql' },
});
```

Two behaviours are worth knowing: `in` compares the extracted text with one `IN`; and extraction
normalises to text, casting back to numeric for an ordered comparison against a number, so `age > 9`
matches `30` rather than comparing `'30' > '9'` as text.

The registry accepts **any** table, including one with a composite primary key. The `id` column is a
repository precondition rather than a registry one — `IRepository.findById`/`update`/`delete` are
single-key by contract — so `getRepository('TenantFlag')` on an `id`-less table is refused by name
while the typed query builder reaches the whole schema. Registering a join or per-tenant table so a
native join can name it therefore no longer locks every other table out.

Promise-aware SQLite Proxy/libsql-shaped Drizzle instances are accepted even when they do not expose
`execute()`. Repositories, transactions, and typed builders remain available; only
`IDatabaseService.query()` rejects, with guidance to use the typed builder instead. That refusal is
a contract requirement rather than an unfinished feature: those drivers do expose `all()`, but on a
raw statement the proxy protocol answers with **positional** rows (`[['a', 1]]`) because Drizzle has
no field map for a statement it did not build, while `query<T>(): Promise<T[]>` promises row objects
— as Prisma and D1 both return.

`IDatabaseService.query(sql, params)` binds every parameter, never interpolating it. The statement
carries the connector's own placeholders (`$1…` on PostgreSQL, `?` on MySQL and SQLite) and is
emitted verbatim for an ascending-placeholder statement. A placeholder count that disagrees with the
parameter list, a gap in the `$N` sequence, or both styles in one statement is refused before the
statement reaches the driver — a mis-bound parameter is silent, so guessing is not an option.

On PostgreSQL, `?`, `?|` and `?&` are also **jsonb key-containment operators**, and no scanner can
tell one from a placeholder. Such a statement is refused here (its token count disagrees with the
parameter list) or fails at the database as a syntax error — never mis-bound. Write it with `$N`
placeholders, which are unambiguous on that connector.

Synchronous callback drivers such as `better-sqlite3`, Bun SQLite, Expo SQLite, and OP SQLite are
not supported by this adapter. Their transaction callbacks return before awaited Unit-of-Work work
can run, so accepting them would falsely report atomicity. `createDrizzleDatabase()` rejects their
published transaction types at compile time; passing an unwrapped instance is rejected during
startup. Unknown Promise-adopting and thenable wrappers are not inferred safe; without an explicit
source-owned bridge they are rejected before native transaction work or application work begins.

### Typed Drizzle queries

Use the same opaque configuration supplied in plugin options. `getDrizzleDatabase()` infers and
returns the full configured type. `getDrizzleTransaction()` derives Drizzle's native callback
transaction type from it, preserving schema and selected-row inference while excluding outer-only
operations such as SQLite Proxy's `batch()`. Repository work and native joins therefore share one
rollback boundary without falsely exposing the complete outer database:

```typescript
import { eq } from 'drizzle-orm';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import {
  createDrizzleDatabase,
  getDrizzleDatabase,
  getDrizzleTransaction,
} from '@setu-ts/database-plugin';

const users = pgTable('users', { id: text('id'), teamId: integer('team_id') });
const teams = pgTable('teams', { id: integer('id'), name: text('name') });

const drizzleDatabase = createDrizzleDatabase(drizzleDb, (database, work) =>
  database.transaction(work),
);
const outer = getDrizzleDatabase(db, drizzleDatabase);
const allUsers = await outer.select().from(users);

await db.transaction(async (uow) => {
  await uow.getRepository<User>('User').create(newUser);

  const tx = getDrizzleTransaction(uow, drizzleDatabase);
  const joined = await tx
    .select({ userId: users.id, teamName: teams.name })
    .from(users)
    .innerJoin(teams, eq(users.teamId, teams.id));
});
```

Always supply the same opaque object configured on that plugin instance. Package-private storage
correlates the inferred type, database identity, and transaction bridge, so mutation, cloning, or a
freely selected generic cannot claim another database's transaction surface. Use
`getDrizzleDatabase()` when an outer-only operation is needed; `getDrizzleTransaction()`
intentionally exposes only Drizzle's transaction-safe callback surface. Memory, Prisma, and custom
services throw an error naming their configured adapter. Objects not created by this plugin throw an
invalid-scope error.

### The DynamoDB backend

`DynamoAdapter` is a key-value backend over the native AWS SDK v3 client
(`@aws-sdk/client-dynamodb`):

```typescript
import { DatabasePlugin } from '@setu-ts/database-plugin';

export const database = DatabasePlugin({
  type: 'dynamodb',
  options: {
    region: 'us-east-1',
    // `endpoint` addresses the local emulator in development and tests; absent
    // in production, where the SDK's own endpoint resolution applies.
    entities: { Order: { partitionKey: 'tenantId', sortKey: 'orderId' } },
  },
});
```

`DynamoAdapterOptions` is a **union of two arms**: one requires `region` (with an optional
`endpoint` — the emulator address — and `credentials`), the other requires `client`, an
already-constructed client behind the structural `IDynamoClient` facade. Supplying neither is a
compile error rather than a `connect()` throw; when `client` is present the lazy
`import('@aws-sdk/client-dynamodb')` never runs. The adapter owns marshalling and deliberately does
not use `lib-dynamodb`'s `DocumentClient`: DynamoDB has no date type, so the encoding of a `Date`
comparison is the mapping's decision, and a DynamoDB `N` is an arbitrary-precision decimal that
`Number()` degrades.

`entities` maps each entity to its table and key
(`{ table?, partitionKey, sortKey?, indexes?, dateAttributes? }`); an unmapped entity uses its own
name as the table and `'id'` as the partition key. A scalar key is accepted only for a
partition-only entity — against a sort-keyed entity it is refused by name, because a `GetItem`
carrying only the partition key is a server-side `ValidationException`. A composite-key record is
projected down to exactly the resolved key columns, and a record missing a column, or carrying an
empty-string value, is refused by name. The key map itself is order-insensitive — the opposite of a
Mongo compound `_id` subdocument.

Both single-row writes are conditional, because the unguarded forms violate the `IDataSource`
contracts silently: `create` carries `attribute_not_exists(<partitionKey>)` (an unguarded `PutItem`
on an existing key silently overwrites the item and drops every attribute absent from the new one),
`update` carries `attribute_exists(<partitionKey>)` with `ReturnValues: 'ALL_NEW'` (an unguarded
`UpdateItem` on a missing key upserts a ghost item), and `delete` reads `ReturnValues: 'ALL_OLD'`
for its boolean — no read-before-delete round trip.

The access path is resolved from the caller's query: an equality on the entity's partition key (or
on a configured index's partition key, selecting that GSI) is a `Query`; everything else is a
`Scan`, because a `Query` without a partition-key equality is a server-side `ValidationException`.
Every predicate not folded into the key condition becomes a `FilterExpression`, and every attribute
name is aliased through a generated placeholder, so a reserved word like `status` cannot reach the
server raw. A non-empty `select` is pushed down as a `ProjectionExpression` (repeated and empty
field names are dropped first, because DynamoDB refuses a projection naming one path twice and
refuses an empty attribute name outright); push-down is safe for cursor paging, since
`LastEvaluatedKey` is computed independently of the projection. `orderBy` is served only when it
names exactly the resolved access path's sort key (as `ScanIndexForward`); a non-key or multi-field
`orderBy`, and a non-zero `offset`, are refused by name with `UnsupportedQueryFeatureError` — the
SDK accepts and silently discards both, so forwarding one would return confidently wrong rows.

Pagination is the server's own continuation token carried inside the portable cursor codec:
`nextCursor` is non-`null` exactly when the response carried a `LastEvaluatedKey`, never derived
from `rows.length`, because `Limit` is applied before `FilterExpression` and a filtered page can
return fewer rows than the limit, or zero, and still not be the last. A bounded fill loop
(`maxPageFetches`, default `10`) keeps fetching while a page is short and a token remains; at the
bound it returns what it has with a non-`null` cursor. The option must be a positive integer,
validated at construction: `Infinity` would silently remove the very bound it imposes and `NaN`
would collapse the loop to a single server page — neither raises on its own. `count()` loops to
exhaustion for the same reason. A `Date` comparison must be declared per attribute
(`dateAttributes: { createdAt: 'iso' | 'epochMs' }`) or it is refused by name naming the option.
Transactions buffer writes and flush them as one `TransactWriteItems` at commit — refused by name
past 100 items, or on two operations for one item key — and reads inside a transaction see committed
state, not the buffer (documented rather than emulated). Plain writes inside a unit of work pre-read
the current item; see
[DynamoDB buffered pre-reads](https://setu-ts.dev/docs/database-backends/#dynamodb-buffered-pre-reads).
`IDynamoClient` and `DynamoSdkModule` are the exported injection seam; the internal expression
builder, marshaller and access-path resolver are not exported.

## Guides

The topics below each have a page of their own on the website.

- [Database: transactions and concurrency](https://setu-ts.dev/docs/database-transactions/) —
  isolation levels, optimistic locking, nested transactions, data-change hooks and write stamps
- [Database: backends](https://setu-ts.dev/docs/database-backends/) — the MongoDB, Cosmos DB and
  Bigtable arms, filtering, the memory adapter and DynamoDB pre-reads
- [Database: errors, bounds and health](https://setu-ts.dev/docs/database-errors-health/) — what a
  driver condition or a refused query returns, bounding a call, health and readiness, migrations
- [Database: stores for other plugins](https://setu-ts.dev/docs/database-stores/) — tenant data and
  registry, outbox, inbox, notification and RBAC stores, and field-level encryption

## Exports

| Export                                    | Kind      |
| ----------------------------------------- | --------- |
| `createDatabaseAgentRunStore`             | function  |
| `createDatabaseGrantSource`               | function  |
| `createDatabaseIdempotencyStore`          | function  |
| `createDatabaseInboxStore`                | function  |
| `createDatabaseNotificationStore`         | function  |
| `createDatabaseOutboxStore`               | function  |
| `createDatabaseRoleSource`                | function  |
| `createDatabaseTenantDataStore`           | function  |
| `createDatabaseTenantRegistry`            | function  |
| `createDrizzleDatabase`                   | function  |
| `createDrizzleDataSource`                 | function  |
| `createInjectedBigtableLoader`            | function  |
| `createInjectedDynamoLoader`              | function  |
| `createLazyBigtableLoader`                | function  |
| `createLazyDynamoLoader`                  | function  |
| `createMigrationLedger`                   | function  |
| `createPrismaDataSource`                  | function  |
| `DatabasePlugin`                          | function  |
| `decodeCursor`                            | function  |
| `deleteVersioned`                         | function  |
| `encodeCursor`                            | function  |
| `getDrizzleDatabase`                      | function  |
| `getDrizzleTransaction`                   | function  |
| `keysetPredicate`                         | function  |
| `updateVersioned`                         | function  |
| `withIsolationSupport`                    | function  |
| `BaseRepository`                          | class     |
| `BigtableAdapter`                         | class     |
| `BigtableTransactionScopeError`           | class     |
| `CheckConstraintViolationError`           | class     |
| `CosmosAdapter`                           | class     |
| `CosmosConcurrentModificationError`       | class     |
| `CosmosTransactionScopeError`             | class     |
| `DatabaseAgentRunStore`                   | class     |
| `DatabaseService`                         | class     |
| `DatabaseTenantDataStore`                 | class     |
| `DatabaseTimeoutError`                    | class     |
| `DatabaseUnavailableError`                | class     |
| `DrizzleAdapter`                          | class     |
| `DrizzleRepository`                       | class     |
| `DynamoAdapter`                           | class     |
| `EncryptedFieldQueryError`                | class     |
| `FieldDecryptionError`                    | class     |
| `FieldEncryptionConfigError`              | class     |
| `ForeignKeyViolationError`                | class     |
| `InboxStoreUnavailableError`              | class     |
| `InvalidQueryError`                       | class     |
| `MemoryAdapter`                           | class     |
| `MigrationLedgerError`                    | class     |
| `MissingKeyColumnError`                   | class     |
| `MongoAdapter`                            | class     |
| `MongoTransactionUnavailableError`        | class     |
| `NestedTransactionOptionsError`           | class     |
| `NotificationStoreUnavailableError`       | class     |
| `NotNullViolationError`                   | class     |
| `OutboxStoreUnavailableError`             | class     |
| `OuterWriteInTransactionError`            | class     |
| `PrismaAdapter`                           | class     |
| `PrismaRepository`                        | class     |
| `SerializationConflictError`              | class     |
| `TenantColumnUnresolvedError`             | class     |
| `TenantIdRefusedError`                    | class     |
| `TenantSchemaConflictError`               | class     |
| `TenantStoreStrategyUnsupportedError`     | class     |
| `TransactionalStoreUnavailableError`      | class     |
| `TransactionRollbackOnlyError`            | class     |
| `UnitOfWork`                              | class     |
| `UnknownPayloadFieldError`                | class     |
| `UnsupportedFilterOperatorError`          | class     |
| `UnsupportedIsolationLevelError`          | class     |
| `UnsupportedMigrationError`               | class     |
| `UnsupportedQueryFeatureError`            | class     |
| `UnsupportedRawQueryError`                | class     |
| `UnsupportedRelationModeError`            | class     |
| `UnsupportedSqlModeError`                 | class     |
| `VersionConflictError`                    | class     |
| `MIGRATION_LEDGER_ENTITY`                 | const     |
| `BigtableAdapterOptionsBase`              | interface |
| `BigtableCell`                            | interface |
| `BigtableClientConfiguration`             | interface |
| `BigtableClientLoader`                    | interface |
| `BigtableDatabaseOptions`                 | interface |
| `BigtableEntityMapping`                   | interface |
| `BigtableReadOptions`                     | interface |
| `BigtableReadRow`                         | interface |
| `BigtableRowBoundary`                     | interface |
| `BigtableRowKeyMapping`                   | interface |
| `BigtableRowRange`                        | interface |
| `BigtableValueRange`                      | interface |
| `CosmosAccessCondition`                   | interface |
| `CosmosAdapterOptionsBase`                | interface |
| `CosmosBatchDeleteOperation`              | interface |
| `CosmosBatchInsertOperation`              | interface |
| `CosmosBatchPatchOperation`               | interface |
| `CosmosBatchReplaceOperation`             | interface |
| `CosmosBatchResponse`                     | interface |
| `CosmosContainerDefinition`               | interface |
| `CosmosDatabaseOptions`                   | interface |
| `CosmosEntityMapping`                     | interface |
| `CosmosFeedResponse`                      | interface |
| `CosmosItemResponse`                      | interface |
| `CosmosPatchOperation`                    | interface |
| `CosmosQueryParameter`                    | interface |
| `CosmosQuerySpec`                         | interface |
| `CosmosRequestOptions`                    | interface |
| `CountOptions`                            | interface |
| `CursorPayload`                           | interface |
| `CustomDatabaseOptions`                   | interface |
| `DatabaseAdapterOptions`                  | interface |
| `DatabaseAgentRunStoreOptions`            | interface |
| `DatabaseConnectionOptions`               | interface |
| `DatabaseEncryptionOptions`               | interface |
| `DatabaseGrantSourceOptions`              | interface |
| `DatabaseIdempotencyStoreOptions`         | interface |
| `DatabaseInboxStoreOptions`               | interface |
| `DatabaseNotificationStoreOptions`        | interface |
| `DatabaseOutboxStoreOptions`              | interface |
| `DatabasePoolCapacity`                    | interface |
| `DatabaseReadinessOptions`                | interface |
| `DatabaseRoleSourceOptions`               | interface |
| `DatabaseTenantDataStoreOptions`          | interface |
| `DatabaseTenantRegistryOptions`           | interface |
| `DrizzleAdapterOptions`                   | interface |
| `DrizzleCompositeKeyOptions`              | interface |
| `DrizzleDatabase`                         | interface |
| `DrizzleDatabaseIdentity`                 | interface |
| `DrizzleDatabaseOptions`                  | interface |
| `DynamoAdapterOptionsBase`                | interface |
| `DynamoAttributeValue`                    | interface |
| `DynamoClientConfiguration`               | interface |
| `DynamoClientLoader`                      | interface |
| `DynamoConditionExpression`               | interface |
| `DynamoDatabaseOptions`                   | interface |
| `DynamoDeleteItemCommandInput`            | interface |
| `DynamoDeleteItemCommandOutput`           | interface |
| `DynamoEntityMapping`                     | interface |
| `DynamoExpressionAttributes`              | interface |
| `DynamoGetItemCommandInput`               | interface |
| `DynamoGetItemCommandOutput`              | interface |
| `DynamoIndexMapping`                      | interface |
| `DynamoPutItemCommandInput`               | interface |
| `DynamoPutItemCommandOutput`              | interface |
| `DynamoQueryCommandInput`                 | interface |
| `DynamoReadCommandInput`                  | interface |
| `DynamoReadCommandOutput`                 | interface |
| `DynamoSdkClient`                         | interface |
| `DynamoSdkCommand`                        | interface |
| `DynamoSdkModule`                         | interface |
| `DynamoTransactDelete`                    | interface |
| `DynamoTransactPut`                       | interface |
| `DynamoTransactUpdate`                    | interface |
| `DynamoTransactWriteItem`                 | interface |
| `DynamoTransactWriteItemsCommandInput`    | interface |
| `DynamoUpdateItemCommandInput`            | interface |
| `DynamoUpdateItemCommandOutput`           | interface |
| `EncryptedEntityOptions`                  | interface |
| `EncryptedFieldOptions`                   | interface |
| `FindOptions`                             | interface |
| `GrantFields`                             | interface |
| `IAdapterTransaction`                     | interface |
| `IBigtableClient`                         | interface |
| `IBigtableInstance`                       | interface |
| `IBigtableRow`                            | interface |
| `IBigtableTable`                          | interface |
| `ICosmosClient`                           | interface |
| `ICosmosContainer`                        | interface |
| `ICosmosDatabase`                         | interface |
| `ICosmosItem`                             | interface |
| `ICosmosItems`                            | interface |
| `ICosmosQueryIterator`                    | interface |
| `IDatabaseAdapter`                        | interface |
| `IDatabaseService`                        | interface |
| `IDataSource`                             | interface |
| `IDynamoClient`                           | interface |
| `IMigrationLedger`                        | interface |
| `IMongoClient`                            | interface |
| `IMongoCollection`                        | interface |
| `IMongoCollectionFindOneAndUpdateOptions` | interface |
| `IMongoCursor`                            | interface |
| `IMongoDatabase`                          | interface |
| `IMongoObjectId`                          | interface |
| `IMongoObjectIdCtor`                      | interface |
| `IMongoSession`                           | interface |
| `IRepository`                             | interface |
| `IUnitOfWork`                             | interface |
| `MemoryDatabaseOptions`                   | interface |
| `MigrationLedgerOptions`                  | interface |
| `MongoAdapterOptionsBase`                 | interface |
| `MongoDatabaseOptions`                    | interface |
| `MongoEntityMapping`                      | interface |
| `MongoOptions`                            | interface |
| `NormalizedQuery`                         | interface |
| `Page`                                    | interface |
| `PageResult`                              | interface |
| `PrismaAdapterOptions`                    | interface |
| `PrismaCompositeKeyOptions`               | interface |
| `PrismaDatabaseOptions`                   | interface |
| `RoleFields`                              | interface |
| `TransactionOptions`                      | interface |
| `VersionedDeletable`                      | interface |
| `VersionedWritable`                       | interface |
| `VersionedWriteOptions`                   | interface |
| `WriteStampOptions`                       | interface |
| `BigtableAdapterOptions`                  | type      |
| `BigtableFilter`                          | type      |
| `BigtableMutation`                        | type      |
| `BigtableRowData`                         | type      |
| `BigtableValueEncoding`                   | type      |
| `BuiltInDatabaseOptions`                  | type      |
| `CosmosAdapterOptions`                    | type      |
| `CosmosBatchOperation`                    | type      |
| `CosmosPartitionKeyValue`                 | type      |
| `CursorValue`                             | type      |
| `DatabaseAdapterType`                     | type      |
| `DatabasePluginOptions`                   | type      |
| `DataSource`                              | type      |
| `DrizzleTransaction`                      | type      |
| `DrizzleTransactionBridge`                | type      |
| `DynamoAdapterOptions`                    | type      |
| `DynamoAttributeMap`                      | type      |
| `DynamoCommandConstructor`                | type      |
| `DynamoDateEncoding`                      | type      |
| `DynamoScanCommandInput`                  | type      |
| `DynamoTransactWriteItemsCommandOutput`   | type      |
| `EncryptedFieldOperation`                 | type      |
| `EntityKey`                               | type      |
| `FieldDecryptionFailure`                  | type      |
| `FieldOf`                                 | type      |
| `FilterComparison`                        | type      |
| `FilterExpression`                        | type      |
| `FilterOperator`                          | type      |
| `MongoAdapterOptions`                     | type      |
| `MongoWriteOptions`                       | type      |
| `OrderDirection`                          | type      |
| `PageOptions`                             | type      |
| `PrismaSqlProvider`                       | type      |
| `SqlJsonDialect`                          | type      |
| `TransactionIsolationLevel`               | type      |
| `WhereOf`                                 | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#databaseplugin-setu-tsdatabase-plugin).
