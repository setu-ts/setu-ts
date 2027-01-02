# Database: stores for other plugins

The stores `@setu-ts/database-plugin` provides to other plugins — tenancy, the transactional outbox,
the consumer inbox, notifications and scoped RBAC — and field-level encryption. The
[package README](../packages/database-plugin/README.md) covers installation and the repository
surface.

## Field-level encryption

`encryption` stores named fields as ciphertext on every adapter and reads them back decrypted. It
sits below the repository, so repositories, units of work, `updateVersioned`, conditional writes and
the tenant data-store bridge all go through it unchanged. `logQueries` records the entity, the
operation and its duration, never a value, so it logs nothing encryption would hide.

Entity names are matched through the adapter's key (`IDatabaseAdapter.entityKey`): every name whose
key equals the entry's is covered by the entry, and two entries with one key refuse start with
`FieldEncryptionConfigError` before the adapter connects. Drizzle keys a table object by its
declared schema and name, so two objects for one SQLite or MySQL table that differ only in letter
case get two keys and only the listed one is encrypted: declare each table once. On an adapter with
`fieldKey`, such as D1, a name that reaches an encrypted, blind-index or tenant column in another
spelling is refused with `UnknownPayloadFieldError` (400). A configured `tenantColumn` or
`blindIndex.column` that the table lacks is refused with `FieldEncryptionConfigError`: on Drizzle
and Prisma when the repository is built, on D1 at its first call. On Drizzle, name the property, not
the SQL column; on Prisma, the model's field. A keyring and one encrypted entity:

```typescript
import { createFieldKeyring } from '@setu-ts/common';
import { DatabasePlugin } from '@setu-ts/database-plugin';

declare const runtimeSubtle: SubtleCrypto;
declare const key: string;
declare const blindIndexKey: string;

export const database = DatabasePlugin({
  type: 'memory',
  encryption: {
    keyring: createFieldKeyring(runtimeSubtle, {
      current: 'v1',
      keys: { v1: key },
      blindIndex: blindIndexKey,
    }),
    entities: {
      identityDocuments: {
        tenantColumn: 'tenantId',
        fields: {
          documentNumber: {
            blindIndex: { column: 'documentNumberIndex', normalize: (v) => String(v).toUpperCase() },
          },
          fullName: true,
          dateOfBirth: true,
        },
      },
    },
  },
});
```

Leave out `keyring` and the plugin takes it from `CAPABILITIES.FIELD_KEYRING`, which
`SecretsPlugin({ fieldKeys })` provides; start fails by name when nothing does.

**What is stored.** `sfe1:<keyId>:<iv>:<ciphertext>`, AES-256-GCM with a random 12-byte IV over the
value's JSON. A read returns `JSON.parse` of it, so a `Date` reads back as its ISO string. An update
uses `null` to clear an encrypted field and its blind index. An `undefined` update leaves the field
alone on MongoDB and memory. On create, the encryption layer passes `undefined` through to the
adapter. Memory keeps the value. MongoDB normally serializes it as `null` or omits it when the
driver uses `ignoreUndefined`. Each encrypted field column and blind-index column must be a text
type.

**What a value is bound to.** The entity, the field, the key id and, with `tenantColumn`, the
tenant. A value copied into another field, entity or tenant fails to decrypt
(`FieldDecryptionError`, reason `tampered`). One such row fails a whole list; the error's message
and `key` name the row by its primary key, for the log, and the response stays a masked 500. A value
is not bound to its row, because an auto-generated id is unknown when the row is created: a value
copied between two rows of the same field and tenant still decrypts. A write that changes the tenant
column of an encrypted row is refused, even with every field written again; to move a row, delete it
and create it again under the new tenant.

**Finding rows.** A field with `blindIndex` answers equality: a `where` entry, a filter `eq` or
`in`, and a write precondition become an equality on its column, an HMAC of the normalized value.
Rows with equal values share an index value, which is what the index reveals. The default
`normalize` accepts a string, a finite number, a boolean or a valid `Date`, refuses anything else
with `FieldEncryptionConfigError`, and indexes a value by its text, so `1` and `'1'`, `true` and
`'true'`, and a `Date` and its ISO string find each other; give the field its own `normalize` to
keep them apart.

On a tenant-scoped entity the lookup needs an equality on `tenantColumn` in the same query, as the
tenant bridge always adds. The column is filled on every write that names its field and never
returned in a row. A blind-indexed value must be well-formed Unicode text: a string holding a lone
surrogate is refused with `FieldEncryptionConfigError` on a write and on a lookup, because it would
index the same as its U+FFFD form.

**What is refused** with `EncryptedFieldQueryError`, instead of silently matching nothing:

- a range, `contains`, or a path into an encrypted field;
- equality on a field without a blind index;
- sorting on an encrypted field or a blind-index column;
- writing, selecting or querying a blind-index column directly;
- an `EntityKey` that names an encrypted field;
- a blind-index lookup on a tenant-scoped entity without its tenant, or a create there that writes a
  non-null encrypted field without it;
- a tenant id that is neither a string nor a number, or is not well-formed Unicode text;
- a write whose data has a dotted key into an encrypted field or a blind-index column (write the
  whole field);
- an `update` or `updateWhere` that changes the tenant column of an existing row;
- an `updateWhere` whose condition names one tenant and whose data names another;
- an `update` whose row changed tenant, or was removed, between the tenant read and the write; read
  it again and retry. The write is conditional on the tenant it read, except with Prisma without
  foreign-key relation mode, which cannot make it conditional, and inside a Cosmos or Bigtable unit
  of work, where a conditional write must be the row's only write; those get the plain write.

An encrypted key column is refused with `FieldEncryptionConfigError` when the entity's first
repository is built: every built-in adapter reports its key columns. Cosmos counts its partition-key
fields among them only when the mapping declares `partitionKey`; one it reads from the container is
not known when the repository is built, so declare it to have an encrypted partition-key field
refused. A `'custom'` adapter whose data source does not report them (the D1 adapter included)
declares `keyFields`, and without them the entity is refused there too.

**Keys and rotation.** Add a key id and point `current` at it; old values keep decrypting under
their own id, and a value moves to the current key whenever its field is written. Rewriting every
row is the application's job (read each row through the repository and update it). With 96-bit
random IVs, NIST SP 800-38D bounds one key to about 2^32 encryptions, so rotate well before that.
The blind-index key has no rotation path: changing it makes every equality lookup miss until each
row is rewritten.

**Existing plaintext.** `plaintextReads: 'allow'` returns a stored value without the `sfe1:` prefix
as it is, so a table can be migrated by reading and rewriting each row. It is for that migration
only: while it is on, anyone who can write to the database can plant a plaintext value that reads
back as genuine. Remove it once the rows are rewritten.

**What is not encrypted.** `db.query()`, the typed Drizzle query seam, a Prisma or Drizzle client
used directly, and the outbox, inbox, idempotency and agent-run stores, unless their entities are
listed.

## Tenant data-store bridge

`createDatabaseTenantDataStore` is the one shipped `ITenantDataStore` over `IDatabaseService`. Pass
it to the multi-tenancy plugin's `dataStore` option and tenant-scoped repositories read and write
through this backend:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createDatabaseTenantDataStore, DatabasePlugin } from '@setu-ts/database-plugin';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin({ type: 'memory' }),
    MultiTenancyPlugin({
      resolver: 'header',
      database: 'column-per-tenant',
      dataStore: createDatabaseTenantDataStore(),
    }),
  ],
});
await app.start({ port: 3000 });
```

The factory is resolved in `onInit`, so `DatabasePlugin` may be registered before OR after the
tenancy plugin — every `register()` phase completes before any `onInit`.

The bridge serves all three isolation strategies. The **`'column-per-tenant'`** arm conjoins the
tenant column to every read and stamps it on every write (the column is spread LAST, so a caller's
filter cannot override it, and stripped from every `update` payload, so no write can move a row
between tenants). The tenant column comes from that strategy — `'tenant_id'` by default,
`database: new ColumnPerTenant('org_id')` for another — so there is one place to name it. Lookups by
key go through the repository's own `findById`, so an entity whose primary key is not `id` (a
MongoDB `primaryKey: 'user_id'`, a composite key) is addressed the way its adapter is configured;
the tenant column is then checked on the row that comes back. A tenant column that a Drizzle, Prisma
or D1 table lacks throws `TenantColumnUnresolvedError`, a masked `500`, before any statement; the
log names the column, and its spelling in the table when only the capitals differ. D1 reads the
column names with a `PRAGMA` on a table's first call, and again after a miss, so an added column
needs no restart. Restart after you rename or drop the tenant column.

On Prisma a relation in the data of a write, such as `items: { create: … }`, is refused with
`UnknownPayloadFieldError` (400) in every arm. In this arm the tenant column in other capitals on D1
is refused the same way. Write each related record through the store, in one transaction with
`withUnitOfWork`; the database arm refuses a unit of work, so use the tenant's own database service
there. A foreign key is an ordinary value to the store: check that the row it names is the tenant's
before you write it.

`update` and `delete` guard the tenant column in the write itself through `updateWhere` /
`deleteWhere`, which every built-in data source offers, inside a unit of work too. The write
compares the stored tenant exactly, also on a column whose collation ignores case or trailing
spaces, so `Acme` never changes a row of `acme`. On Prisma, D1 and a custom adapter, which cannot
ask the database for an exact comparison, the store reads the row and compares the tenant first. Two
limits follow there: a row that moves between two tenants the column calls equal, right after that
read and before the write is checked, can still be written; and a read replica that lags answers a
new row as unknown.

Store tenant ids unchanged, and give the column a case-sensitive collation without padding where the
database has one. A column encoder, an `ObjectId` mapping or a blind index's `normalize` that turns
two ids into one stored value makes them one tenant. The store refuses a tenant id that holds an
unpaired surrogate with `TenantIdRefusedError` (`404`): a database driver would store another
character in its place, and so another tenant.

Inside a unit of work on D1, the memory adapter, DynamoDB, Cosmos DB or Bigtable the write waits for
the commit, which checks the tenant again. If the row is another tenant's by then, the commit throws
`SerializationConflictError` (`409`) and nothing of the unit of work is saved. The same holds for a
single write of an entity with data-change listeners.

A custom data source without those two members is different: the store reads the row's tenant and
then writes by key alone. If the row is deleted in between and another tenant's row takes its key,
that row can be changed or deleted, and the call can still report success. Use keys that are never
issued twice, such as UUIDs: SQLite and D1 reuse the key of a deleted last row unless the column is
`AUTOINCREMENT`.

The **schema and database arms** are served by the same factory through
`DatabaseTenantDataStoreOptions` —
`createDatabaseTenantDataStore({ databases, maxOpen, minOpenMs, acquireTimeoutMs, onClose })` — and
a unit of work that touches a second tenant's schema throws `TenantSchemaConflictError`. The
database arm refuses a tenant id that is not a string matching `^[A-Za-z0-9_-]{1,128}$` with the
exported `TenantIdRefusedError` — answered `404 Not Found`, the same status the registry answers
`Unknown Tenant` with by default — naming the grammar and never echoing the id, before
`databases(tenantId)` runs, as the schema arm checks its names.

`onClose(tenantId, options)` runs after a tenant's database service has closed — or after a build
that failed once `databases(tenantId)` returned its options, the build error rethrown after the
callback — with the options `databases(tenantId)` returned for it, so the application ends the pool
it built — without it, a closed Drizzle service keeps its connections. `maxOpen` is not a connection
bound: when every open service is leased and nothing is closing or building, the pool builds past
it. When more than `maxOpen` tenants are active together, the pool closes one tenant's service to
serve the next, and each switch opens a new database connection. `minOpenMs` (default 100) keeps a
service open at least that long, so the reconnects stay within what the database and the host can
take and requests wait a little instead. Raise `maxOpen` when the log says the pool closed more than
`maxOpen` services within a minute. Both arms, their refusals and their budgets are documented in
the
[multi-tenancy-plugin README](https://github.com/setu-ts/setu-ts/tree/main/packages/multi-tenancy-plugin#isolation-strategies).

The bridge also implements the optional `updateWhere` / `deleteWhere` of `ITenantDataStore`, so a
tenant repository supports conditional writes and `updateVersioned`. Your `where` and the tenant
column become one precondition; a `where` naming the tenant column, in its configured spelling, is
refused; and there is no ownership-read fallback — a data source without conditional writes answers
`conditional-write` instead. `DatabaseTenantDataStore` is also exported for an application that
holds its own `IDatabaseService` and constructs the store directly; its optional second constructor
argument names the column for a store used outside the multi-tenancy plugin.

## Tenant registry

`createDatabaseTenantRegistry` answers the multi-tenancy plugin's `tenants` option from rows, so an
unknown or suspended tenant is refused before any handler runs:

```typescript
import { createDatabaseTenantRegistry, DatabasePlugin } from '@setu-ts/database-plugin';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';

const plugins = [
  MultiTenancyPlugin({
    resolver: 'subdomain',
    required: true,
    tenants: createDatabaseTenantRegistry({ idField: 'slug', activeField: 'active' }),
  }),
  DatabasePlugin({ type: 'memory' }),
];
```

| Option        | Default    | Meaning                                                         |
| ------------- | ---------- | --------------------------------------------------------------- |
| `entity`      | `'Tenant'` | Entity holding one row per tenant                               |
| `idField`     | `'id'`     | Matched against the requested id; its value is the canonical id |
| `nameField`   | `'name'`   | Copied to the tenant's `name` when a string                     |
| `activeField` | —          | A falsy value refuses the tenant (suspended, data kept)         |
| `toMetadata`  | —          | `(row) => metadata`; omitted → no `metadata`                    |

Each lookup is `findOne({ where: { [idField]: id } })`. Only `id`, `name` and the `toMetadata`
result reach `ctx.request.tenant` — an API key column on the tenant table does not. A row whose
`idField` is not a non-empty string is a registry fault (`503`). The factory resolves the database
at `onInit`, so `DatabasePlugin` may come after the tenancy plugin. Misses are not cached, so put a
rate limit in front of a public resolver.

## Transactional outbox store

`createDatabaseOutboxStore` is the shipped `IOutboxStore` (the port in `@setu-ts/common`) over
`IDatabaseService`. Pass it to the messaging plugin's `outbox.store` option: the outbox writes each
integration event as a row in the SAME transaction as the business change, through your own unit of
work, and a relay publishes the rows afterwards.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { createDatabaseOutboxStore, DatabasePlugin } from '@setu-ts/database-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    // The relay is a scheduled job: without a scheduler (or `relay: { schedule:
    // false }` and your own trigger) `start()` rejects OutboxRelayUnscheduledError.
    SchedulerPlugin(),
    DatabasePlugin({ type: 'memory' }),
    MessagingPlugin({ outbox: { store: createDatabaseOutboxStore() } }),
  ],
});
await app.start();
```

The write, the relay, its promise and the per-backend provisioning are documented in the
[messaging outbox guide](./messaging-reliability.md#transactional-outbox).

The factory resolves `CAPABILITIES.DATABASE` in `onInit`, so the two plugins may be registered in
either order. Options: `entity` (default `'Outbox'`) and `database`, which selects a named
connection (`DatabasePlugin({ name })` → `database.<name>`). That connection must be the database
your unit of work belongs to: a row written through another database's unit of work is never relayed
by this store.

**The discriminator.** Every row carries `kind: 'setu-outbox'`; every read requires it, and a lookup
by id treats a row of another `kind` as missing. An outbox sharing an entity with business data (a
Cosmos container is queried as a whole) never reads, counts, transitions or deletes a business
document that happens to carry `status: 'pending'` or `'sent'`.

**Transitions are conditional.** `claim` compares `kind`, `pending` and the read `claimVersion`,
increments the version once and writes the lease. `markSent` and `markFailure` require the held
version; `deleteNow` uses the same predicate through `deleteWhere`. A version miss on a pending row
answers `claim-lost` and writes nothing. `markFailure` clears the lease; `markInvalid` requires only
`kind` and `pending`, writes `failed`/`invalid-row`, clears the lease and preserves attempts.
`releaseFailed` reads the failed rows in pages of 100 and releases each with the transition
`release` uses.

`release('retry')` requires `failed`, resets attempts, the lease and `lastError`, and keeps the
version — so a row poisoned for an exhausted `claimVersion` (`MAX_SAFE_INTEGER`, stored by a normal
claim of a row at `MAX_SAFE_INTEGER - 1`, which takes 2^53 − 1 claims of one row or an edit) is
poisoned again by the next sweep; `release('discard')` or editing the row are the only ways out. A
miss is re-read for classification; unexplained misses retry at most three rounds. Sources without
native conditional support are refused; there is no fallback. Absent optional columns are written as
`NULL` and read back as absent. `sentBy` is an operator diagnostic only.

**Startup check.** `verify()`, run by the outbox before it schedules the relay or accepts a write,
runs the relay's first query, a transactional read, and two conditional capability probes on the
fixed non-UUID id `setu-outbox-claim-probe` with `{ kind, status: 'pending', claimVersion: -1 }`: an
`updateWhere` writing `{ claimVersion: 0 }` and a `deleteWhere` (needed because `retainSentMs: 0`
deletes a sent row conditionally after publishing it). No row can carry version `-1`, so neither
probe writes, even to a row appended under the probe id. `verify()` rejects with
`OutboxStoreUnavailableError` (`reason`, `entity`, the adapter error as `cause`) when any step
fails:

| Backend               | Verdict                                                                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| memory                | supported (single process)                                                                                                                           |
| Prisma                | supported; the table must exist                                                                                                                      |
| Drizzle               | supported; `drizzleTables` must register the outbox table                                                                                            |
| D1                    | supported; the table must exist                                                                                                                      |
| MongoDB               | supported on a replica set; a standalone server is refused (`reason: 'mongodb-replica-set'`)                                                         |
| DynamoDB              | supported with a GSI `{ partitionKey: 'status', sortKey: 'position' }`, projection `ALL`; refused without it (`'dynamodb-index'`)                    |
| Cosmos                | supported when the outbox entity maps to the business container and its partition-key path is a column the row carries (`tenantId` or `orderingKey`) |
| No conditional writes | refused (`'conditional-writes-unsupported'`): `updateWhere` or `deleteWhere` is absent, or either rejects `conditional-write`                        |
| Bigtable              | refused (`'bigtable'`): no secondary index, so the relay query cannot run — use a change-data-capture relay                                          |

Any other refusal — a missing or unreadable table — is `reason: 'entity-unavailable'`. On the memory
adapter and MongoDB a missing entity cannot be detected (both create lazily), so that check passes
there by construction. No portable migration exists (`migrate()` always rejects): create the table
yourself. The old SQL schema lacks the claim fields and is refused at startup as
`entity-unavailable`. A claim reads a version in `[0, Number.MAX_SAFE_INTEGER - 1]` and stores one
more, so the stored value reaches `Number.MAX_SAFE_INTEGER`, which is exhausted; PostgreSQL uses
`bigint`, SQLite/D1 use 64-bit `INTEGER`, and JSON backends store the number. For PostgreSQL:

```sql
CREATE TABLE setu_outbox (
  id            text    PRIMARY KEY,
  kind          text    NOT NULL,
  topic         text    NOT NULL,
  envelope      text    NOT NULL,
  options       text    NOT NULL,
  ordering_key  text,
  tenant_id     text,
  traceparent   text,
  baggage       text,
  position      text    NOT NULL,
  created_at    bigint  NOT NULL,
  status        text    NOT NULL,
  attempts      integer NOT NULL,
  available_at  bigint  NOT NULL,
  claim_version bigint  NOT NULL,
  lease_until   bigint  NOT NULL,
  last_error    text,
  settled_at    bigint,
  sent_by       text
);
CREATE INDEX setu_outbox_relay ON setu_outbox (kind, status, position);
CREATE INDEX setu_outbox_purge ON setu_outbox (kind, status, settled_at);
```

For MySQL, on Prisma or Drizzle (`BIGINT` holds the 64-bit version; add the two indexes above as
well):

```sql
CREATE TABLE `setu_outbox` (
  `id` VARCHAR(191) PRIMARY KEY,
  `kind` VARCHAR(191) NOT NULL,
  `topic` VARCHAR(191) NOT NULL,
  `envelope` LONGTEXT NOT NULL,
  `options` LONGTEXT NOT NULL,
  `ordering_key` VARCHAR(191),
  `tenant_id` VARCHAR(191),
  `traceparent` VARCHAR(191),
  `baggage` TEXT,
  `position` VARCHAR(191) NOT NULL,
  `created_at` BIGINT NOT NULL,
  `status` VARCHAR(191) NOT NULL,
  `attempts` INT NOT NULL,
  `available_at` BIGINT NOT NULL,
  `claim_version` BIGINT NOT NULL,
  `lease_until` BIGINT NOT NULL,
  `last_error` LONGTEXT,
  `settled_at` BIGINT,
  `sent_by` VARCHAR(191)
);
```

Map it with `drizzleTables: { Outbox: pgTable('setu_outbox', { … }) }` (JS keys `orderingKey`,
`tenantId`, `createdAt`, `availableAt`, `claimVersion`, `leaseUntil`, `lastError`, `settledAt`,
`sentBy` over the snake_case columns; `claim_version` and `lease_until` must be 64-bit; the `bigint`
columns in `{ mode: 'number' }`), or `mysqlTable` with the same keys on MySQL.

## Consumer inbox store

`createDatabaseInboxStore` is the shipped `IInboxStore` (the port in `@setu-ts/common`) over
`IDatabaseService`. Pass it to the messaging plugin's `inbox.store` option: an
`onIntegrationEvent(..., { inbox: { consumer } })` subscription then records each event it applied
as a marker in the SAME transaction as the handler's writes, and hands the handler that
transaction's unit of work.

The delivery path, its promise, the failure and parking policy and the per-backend notes are
documented in the [messaging inbox guide](./messaging-reliability.md#consumer-inbox).

The factory resolves `CAPABILITIES.DATABASE` (or `database.<name>` with `database`) in `onInit`.
Options: `entity` (default `'Inbox'`) and `database`. The handlers must write to that database: the
marker is created in its transaction, so a handler writing elsewhere gets no once-only guarantee.

**The marker's insert is the authority.** `run` opens one transaction, creates the marker in it
first, then runs the handler; any rejection rolls both back. Every row carries `kind: 'setu-inbox'`
and every read requires it. The failure count compares `kind` and the read `attempts` value in the
write, retrying at most five rounds; `release` requires `kind` and `status: 'parked'`. Without
conditional support, or for a non-safe-integer stored count, the two-call fallback can lose an
increment under concurrent failures.

**Startup check.** `verify()` refuses Cosmos DB and Bigtable by adapter arm or class
(`'cosmos-unsupported'`, `'bigtable-unsupported'`), runs retention's first query, and runs a
transaction that writes two probe rows and always rolls back — which is what refuses a standalone
MongoDB (`'mongodb-standalone'`) and an adapter bounded to one row per transaction
(`'transaction-scope'`). Anything else is `'entity-unavailable'`. Nothing the probe writes survives.
Create the table yourself; for PostgreSQL:

```sql
CREATE TABLE setu_inbox (
  id          text    PRIMARY KEY,
  kind        text    NOT NULL,
  consumer    text    NOT NULL,
  topic       text    NOT NULL,
  envelope_id text,
  status      text    NOT NULL,
  attempts    integer NOT NULL,
  updated_at  bigint  NOT NULL,
  last_error  text,
  envelope    text
);
CREATE INDEX setu_inbox_status ON setu_inbox (kind, status, updated_at);
```

For MySQL, with the same index:

```sql
CREATE TABLE `setu_inbox` (
  `id` VARCHAR(191) PRIMARY KEY,
  `kind` VARCHAR(191) NOT NULL,
  `consumer` VARCHAR(191) NOT NULL,
  `topic` VARCHAR(191) NOT NULL,
  `envelope_id` VARCHAR(191),
  `status` VARCHAR(191) NOT NULL,
  `attempts` INT NOT NULL,
  `updated_at` BIGINT NOT NULL,
  `last_error` LONGTEXT,
  `envelope` LONGTEXT
);
```

Map it with `drizzleTables: { Inbox: pgTable('setu_inbox', { … }) }` (JS keys `envelopeId`,
`updatedAt`, `lastError` over the snake_case columns; `updated_at` in `{ mode: 'number' }`).

## Outbox entity schema

For SQL-backed outboxes, include a nullable text `baggage` field on the registered entity and the
corresponding database column. Apply both changes before upgrading a running outbox. See
[the outbox migration](https://github.com/setu-ts/setu-ts/blob/main/docs/upgrading.md#add-baggage-to-the-transactional-outbox-baggage).

## Notification store

`createDatabaseNotificationStore` is the shipped `INotificationStore` (the port in
`@setu-ts/common`) over `IDatabaseService`. Pass it to the notification plugin's
`{ provider: 'store', store }` channel: the store channel inserts each notification as a row, and
the inbox the plugin registers lists, counts, marks and deletes them through it.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createDatabaseNotificationStore, DatabasePlugin } from '@setu-ts/database-plugin';
import { NotificationPlugin } from '@setu-ts/notification-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DatabasePlugin({ type: 'memory' }),
    NotificationPlugin({
      channels: { inbox: { provider: 'store', store: createDatabaseNotificationStore() } },
    }),
  ],
});
await app.start();
```

The factory resolves `CAPABILITIES.DATABASE` (or `database.<name>` with `database`) in `onInit`, so
the two plugins may be registered in either order. If the database is missing, startup rejects with
an error whose cause is `NotificationStoreUnavailableError`. Options: `entity` (default
`'Notification'`) and `database`. `list` pages newest first (`createdAt`, then `id`, descending)
with `limit` 1–100 (default 20); its cursor is opaque base64url carrying an unkeyed SHA-256 digest
of the recipient and the last row's `createdAt` and `id`. The digest does not reveal the recipient,
but whoever holds the cursor can test a guessed recipient against it. A cursor is refused with
`RangeError` for any other recipient, and when malformed. Cursors are not portable between stores.

**The recipient is the application's.** Every call is scoped by `recipient`: an id belonging to
another recipient is ignored, never read, changed or deleted, and a recipient that is not a
non-empty string, or that holds an unpaired surrogate, is refused with `TypeError` before any query.
Take the recipient from the authenticated principal — never from request input — and include the
tenant id in it in a multi-tenant app.

**Retention is the app's.** The store never deletes or expires a row on its own; remove
notifications that have outlived their use with `delete`, or your own sweep over the entity.

Create the table yourself; for PostgreSQL:

```sql
CREATE TABLE setu_notification (
  id         text PRIMARY KEY,
  recipient  text NOT NULL,
  subject    text,
  body       text NOT NULL,
  data       text,
  created_at text NOT NULL,
  read_at    text
);
CREATE INDEX setu_notification_recipient ON setu_notification (recipient, created_at DESC, id DESC);
```

`data` is stored as the JSON string it was written from and `created_at`/`read_at` as ISO-8601 text,
so the row is the same shape on every backend; absent optional columns are written as `NULL` and
read back as absent. Map it with
`drizzleTables: { Notification: pgTable('setu_notification', { … }) }` (JS keys `createdAt`,
`readAt` over the snake_case columns).

`markRead` and `markAllRead` read candidates, then write `readAt` for each unread row. They use a
conditional update scoped to the recipient when supported, with a plain update as the fallback. Two
concurrent calls can both count the same row, and the later write wins. `markAllRead` reads up to
100 rows per pass and selects only `id` and `readAt`.

### Tier-C idempotency store

`createDatabaseIdempotencyStore()` uses the default entity name `Idempotency`. Create the PostgreSQL
table before using the store:

```sql
CREATE TABLE setu_idempotency (
  id          text   PRIMARY KEY,
  kind        text   NOT NULL,
  role        text   NOT NULL,
  fingerprint text   NOT NULL,
  created_at  bigint NOT NULL,
  expires_at  bigint NOT NULL,
  result      text
);
CREATE INDEX setu_idempotency_expiry ON setu_idempotency (kind, role, expires_at);
```

For SQLite (including D1), use:

```sql
CREATE TABLE setu_idempotency (
  id          TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL,
  role        TEXT    NOT NULL,
  fingerprint TEXT    NOT NULL,
  createdAt   INTEGER NOT NULL,
  expiresAt   INTEGER NOT NULL,
  result      TEXT
);
CREATE INDEX setu_idempotency_expiry ON setu_idempotency (kind, role, expiresAt);
```

For MySQL (add an index on `(kind, role, expires_at)` for the purge query, as the other dialects
do):

```sql
CREATE TABLE `setu_idempotency` (
  `id` VARCHAR(191) PRIMARY KEY,
  `kind` VARCHAR(191) NOT NULL,
  `role` VARCHAR(191) NOT NULL,
  `fingerprint` VARCHAR(191) NOT NULL,
  `created_at` BIGINT NOT NULL,
  `expires_at` BIGINT NOT NULL,
  `result` LONGTEXT
);
```

The expiry index serves the purge query over `kind`, `role`, and expiry time. For Drizzle on
PostgreSQL, register the table under the default entity name:

```typescript
import { bigint, pgTable, text } from 'drizzle-orm/pg-core';

const tables = {
  drizzleTables: {
    Idempotency: pgTable('setu_idempotency', {
      id: text('id').primaryKey(),
      kind: text('kind').notNull(),
      role: text('role').notNull(),
      fingerprint: text('fingerprint').notNull(),
      createdAt: bigint('created_at', { mode: 'number' }).notNull(),
      expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
      result: text('result'),
    }),
  },
};
```

Pass `tables.drizzleTables` as the database plugin's `drizzleTables` option. The JavaScript keys
`createdAt` and `expiresAt` map to `created_at` and `expires_at`; `{ mode: 'number' }` keeps epoch
milliseconds numeric for the store.

## Scoped RBAC sources

`createDatabaseGrantSource({ entity })` and `createDatabaseRoleSource({ entity })` feed AuthPlugin's
`scopedRbac` option from the application's own database — one row per grant, and one row per (scope,
role, permission) for roles a tenant defines at runtime. Both return factories AuthPlugin resolves
at `onInit`, read the default database through the repository surface with portable filters (so
every adapter works), and refuse a non-identifier column name when called.

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';
import { createDatabaseGrantSource, createDatabaseRoleSource } from '@setu-ts/database-plugin';

export const auth = AuthPlugin({
  rbac: { roles: { approver: { permissions: ['invoices:approve'] } } },
  scopedRbac: {
    // Columns default to subject / role / scopeType / scopeId; both scope
    // columns null is a global grant.
    sources: [{ kind: 'custom', source: createDatabaseGrantSource({ entity: 'role_grants' }) }],
    // Columns default to scopeType / scopeId / role / permission.
    customRoles: createDatabaseRoleSource({ entity: 'tenant_roles' }),
  },
});
```

A check's question is one query: the subject's rows that are global or in one of the asked scopes.
More than `limit` matching rows (default 10 001 for grants, 100 000 for role rows) refuse the
question, so the check denies, rather than answering with an arbitrary subset.
