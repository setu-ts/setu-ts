# Database: backends

What each non-SQL backend of `@setu-ts/database-plugin` needs and refuses, how filters and
single-row lookups behave, and what the memory adapter guarantees. The
[package README](../packages/database-plugin/README.md) covers installation, the options table and
the SQL arms.

## The MongoDB backend

`type: 'mongodb'` serves the `database` capability from a document store, over the native
[`mongodb`](https://www.npmjs.com/package/mongodb) driver (`mongodb`). It implements all six
`IDataSource` methods and translates all six `NormalizedQuery` members natively — `where` and
`filter` become a match document, `orderBy`/`offset`/`limit`/`select` become
`sort`/`skip`/`limit`/`projection`. Nothing is filtered, sorted or paginated in JavaScript.

```typescript
import { DatabasePlugin } from '@setu-ts/database-plugin';

app.register(
  DatabasePlugin({
    type: 'mongodb',
    options: {
      url: 'mongodb://127.0.0.1:27017/app',
      collections: { User: { collection: 'users', primaryKey: 'user_id' } },
    },
  }),
);
```

| `options` field | Type                                 | Default            | Read by                                                                                                             |
| --------------- | ------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `url`           | `string`                             | —                  | The lazy client path. Required unless `client` is supplied; also supplies `database` when that option is absent.    |
| `client`        | `IMongoClient`                       | —                  | `connect()`. An already-constructed client; when present the lazy `import('mongodb')` never runs.                   |
| `objectIdCtor`  | `IMongoObjectIdCtor`                 | from the lazy load | The `_id` conversion. Supply it alongside an injected `client` whose collections use `ObjectId` keys.               |
| `database`      | `string`                             | from `url`         | The collection resolver. When neither this nor `url` yields a name, `connect()` fails at startup naming the option. |
| `collections`   | `Record<string, MongoEntityMapping>` | `{}`               | Per-entity `{ collection?, primaryKey?, idType? }`. An unmapped entity uses its own name and `'id'`.                |

**Identity.** `_id` is mapped to the configured primary key on read and back to `_id` on write. An
`ObjectId` is rendered as its 24-hex string so a row stays `JSON.stringify`-able; a JSON scalar
(`string`, `number`, `boolean`, `null`) keeps its own type, so the value `create()` returns is the
value `findById()` accepts.

Under the default `idType: 'auto'` a 24-hex **string** id is converted to an `ObjectId`, because
`findOne({ _id: '<24-hex>' })` misses an `ObjectId` key; anything else — including a numeric primary
key — is passed to the driver verbatim. `'objectId'` forces the conversion and refuses a value it
cannot convert by name; `'raw'` forbids it, which is the setting for a collection whose `_id` values
genuinely are 24-hex strings (no runtime test can tell that case from an `ObjectId` one).

**`contains`.** Compiles to an escaped `$regex`. This is the inverse of the SQL case: `%` and `_`
are ordinary data in Mongo, while `.` and `*` are wildcards, so the value is regex-escaped and a
search for `3.5` does not match `315`. The match is **case-sensitive** and cannot be made otherwise
through this operator: MongoDB does not apply a collection's collation to `$regex`, so even a
case-insensitive collation leaves `contains` case-sensitive.

**`rawQuery` is refused by name** with `UnsupportedRawQueryError` — MongoDB has no SQL, so
`IDatabaseService.query()` is unavailable on this arm and an application reaches the injected client
directly for native commands (`aggregate`, `runCommand`), exactly as it does for a Prisma raw query.

**Transactions** use a driver session. They require a replica set, and the refusal is late — never
at `connect()` — so a standalone `mongod` remains a valid deployment for an application that never
opens one. On the real driver it surfaces at the first operation inside the transaction, not at
`beginTransaction()`: `startTransaction()` resolves, and that operation rejects with a
retryable-writes `MongoServerError` whose `originalError` carries the server's `code: 20` and
`codeName: 'IllegalOperation'` — a first read can surface the server error directly (measured on
`mongodb@7.10.0`). `MongoTransactionUnavailableError` wraps only a `startTransaction()` that itself
throws, which the real driver does not.

## The Azure Cosmos DB backend

`type: 'cosmos'` serves the `database` capability from Azure Cosmos DB's **NoSQL (SQL) API**, over
[`@azure/cosmos`](https://www.npmjs.com/package/@azure/cosmos) (`@azure/cosmos`). Every
`NormalizedQuery` member is translated natively — `where`/`filter` become a bound SQL predicate,
`orderBy` an `ORDER BY`, `offset`/`limit` an `OFFSET … LIMIT`, and `select` a projection list.
Nothing is filtered, sorted or paginated in JavaScript.

Cosmos DB's **MongoDB API** is a different wire protocol and is served by the `'mongodb'` arm
pointed at a Cosmos connection string, not by this one. That route is documented rather than tested,
and the reason is a **version floor rather than a dead image**: the emulator's MongoDB endpoint
(`AZURE_COSMOS_EMULATOR_ENABLE_MONGODB_ENDPOINT`) tops out at API version **4.0**, which reports
wire version 7, while the `mongodb` driver this package pins requires wire version 9 (MongoDB 4.4).

Measured: the endpoint completes a handshake and then refuses with
`reports maximum wire version 7, but this version of the Node.js Driver requires at least 9 (MongoDB 4.4)`.
A live Azure Cosmos for MongoDB account offers server versions above that floor, so the route is
**unverified against a live account** rather than known to fail.

```typescript
import { DatabasePlugin } from '@setu-ts/database-plugin';

app.register(
  DatabasePlugin({
    type: 'cosmos',
    options: {
      endpoint: 'https://my-account.documents.azure.com:443/',
      key: cosmosKey,
      database: 'app',
      containers: { Order: { container: 'orders', partitionKey: 'tenantId' } },
    },
  }),
);
```

| `options` field    | Type                                  | Default | Read by                                                                                                                                                                         |
| ------------------ | ------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `endpoint`         | `string`                              | —       | The lazy client path. Required unless `client` is supplied.                                                                                                                     |
| `key`              | `string`                              | —       | The lazy client path. Required unless `client` is supplied.                                                                                                                     |
| `client`           | `ICosmosClient`                       | —       | `connect()`. When present the lazy `import('@azure/cosmos')` never runs — the route for an Entra ID (managed identity) client.                                                  |
| `database`         | `string`                              | —       | **Required on both arms.** A Cosmos endpoint encodes no database name, so unlike a MongoDB URI there is nothing to fall back to.                                                |
| `containers`       | `Record<string, CosmosEntityMapping>` | `{}`    | Per-entity `{ container?, primaryKey?, partitionKey? }`. An unmapped entity uses its own name and `'id'`.                                                                       |
| `requestTimeoutMs` | `number` (ms)                         | `15000` | Every call, the commit's batch and the readiness probe; `0` disables it on calls (the probe keeps 2000 ms). See [Bounding a call](./database-errors-health.md#bounding-a-call). |
| `clientOptions`    | `Record<string, unknown>`             | —       | The lazy client path: spread into `new CosmosClient(…)` first; `endpoint` and `key` win. Unread with `client`.                                                                  |
| `logQueries`       | `boolean`                             | `false` | The database service, exactly as for every other arm.                                                                                                                           |

**Containers must already exist.** The adapter creates no database and no container: throughput,
partition-key and indexing choices belong to the application's provisioning. A missing container is
refused by name at first use, naming the database and the container.

**The partition key is discovered, not guessed.** A point read carrying the wrong partition key
answers **404 rather than an error**, so a mistyped path would make every read of a healthy
container report "not found" for the life of the process. The adapter therefore reads the container
definition once per container and uses the paths it declares. A `partitionKey` in the mapping is
still honoured — and **validated** against the definition, refused by name when the two disagree.

**Identity.** A Cosmos document is addressed by the pair (partition key, `id`), which is why
`findById` behaves in three ways:

- a composite `EntityKey` record carrying both the primary key and the partition key is a **point
  read**;
- a scalar key is also a point read when the container partitions by the primary-key field itself;
- otherwise the partition key is unknown, so the row is found by a cross-partition query. That costs
  more request units than a point read, and an `id` is unique only WITHIN a partition, so a lookup
  matching two documents is refused by name rather than answered with one of them.

A primary key must be a **string**: the service refuses a non-string `id` outright
(`InvalidFieldValueError`, 400), and converting one silently would return a key of a different type
than the caller supplied. A partition-key value of any other JSON scalar type is passed through
untouched.

**`update`** merges the payload server-side with a `patch` while it fits within one request, and
falls back to a read-merge-`replace` guarded by the document's `_etag` beyond that — a concurrent
writer is then reported as `CosmosConcurrentModificationError` rather than silently overwritten. The
primary key never travels in the payload, and a payload that would CHANGE a partition-key value is
refused by name, because such a replace answers 404 rather than moving the item.

**`contains`** compiles to `CONTAINS`, a literal substring match in which `%` and `_` carry no
special meaning, so nothing is escaped — the inverse of the SQL case. The match is
**case-sensitive**.

**Pagination** uses the framework's portable keyset cursor rather than a Cosmos continuation token.
That is this adapter's design choice, and it is what the tested backend supports: measured against
the emulator, an `ORDER BY` query returns no continuation token even when `maxItemCount` is supplied
as a query option — the option is ignored and the whole result set arrives in one page.

The claim is scoped to what was measured rather than asserted of every Cosmos deployment, and a page
without a stable sort is not a page in any case. On a real account a multi-property `ORDER BY` needs
a composite index, and keyset paging always adds the key column as its tiebreaker — so define a
composite index over `(sort field, id)` for every container you page.

**`rawQuery` is refused by name** with `UnsupportedRawQueryError`. Cosmos has a SQL dialect, but
every query is scoped to one container and `query(sql, params)` names none; an application reaches
the injected client directly (`container.items.query`).

**Transactions are a deferred batch.** Cosmos has no interactive transaction, so
`beginTransaction()` buffers every write and flushes the buffer as one transactional batch at
commit, and `rollback()` discards it without sending anything. That batch is atomic within **one
container and one partition-key value**, and caps at 100 operations; a write that leaves those
bounds is refused with `CosmosTransactionScopeError` at the write itself, naming what it crossed.
Reads inside a transaction observe committed state only.

A buffered `update` is a **patch**, not a whole-document replace, exactly as the non-transactional
path is: it writes only the fields the payload names, so it neither clobbers a concurrent writer's
other fields nor discards an earlier update of the same row — two patches of one row compose. Only
an update too wide for a single patch request falls back to a replace assembled from the committed
read, and that replace carries the whole document, so it cannot compose: buffering one for a row the
same transaction has ALREADY written is refused with `CosmosTransactionScopeError` rather than
silently discarding the earlier write. Merge the two updates, or use two transactions.

`rollback()` is **idempotent**, unlike `commit()`. That asymmetry is deliberate: the framework rolls
back inside the same `catch` that sees a failed commit, so a refusal there would replace the batch's
own diagnostic — its status and per-operation codes, the only thing naming the operation that failed
— with a complaint about rollback, on every throttled or rejected batch.

### What this adapter deliberately cannot do

Two of these are **platform** limits — what Cosmos itself refuses — and three are **contract**
limits, which the portable data-access contract does not express. The distinction decides who could
close them:

| Not available                       | Why                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-container joins               | **Impossible on Cosmos.** A query addresses exactly one container; a second source in the `FROM` or a `JOIN` against another container is rejected with a 400 (measured, both spellings). Cosmos's `JOIN` unwinds an array **inside one item**, which the portable contract has no member for — reach the injected client for it.   |
| Grouping / aggregation              | **Absent from the portable contract**, not from Cosmos. `NormalizedQuery` carries `where`/`filter`/`orderBy`/`limit`/`offset`/`select`/`cursor`, and `count` is its only aggregate; the dialect itself supports `GROUP BY` (measured). Closing this is a `common` widening every adapter would have to answer, not a Cosmos change. |
| Continuation tokens                 | **Not returned by Cosmos** for any query carrying `ORDER BY` (measured, cross-partition and single-partition alike), which is why paging is the portable keyset cursor.                                                                                                                                                             |
| `rawQuery` / `query()`              | Refused by name: a Cosmos query is scoped to one container, and the signature names none.                                                                                                                                                                                                                                           |
| RUs, consistency, TTL, index policy | Outside the portable contract by design — no two candidate backends spell any of them alike. Configure them on the container, or reach the injected client.                                                                                                                                                                         |

### Running the guarded Cosmos suite

`test/integration/real-cosmos-adapter.test.ts` is guarded on `COSMOS_ENDPOINT` and skipped without
it. Against the local emulator:

```bash
docker run -d --name cosmos -p 127.0.0.1:8082:8082 \
  -e PORT=8082 -e PROTOCOL=http \
  mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview
# wait for "PostgreSQL=OK, Gateway=OK" in `docker logs cosmos` (~25 s cold)

COSMOS_ENDPOINT=http://127.0.0.1:8082/ deno test -A \
  packages/database-plugin/test/integration/real-cosmos-adapter.test.ts
```

`COSMOS_KEY` defaults to the emulator's well-known key; set it for a real account. The suite is
**not** run by CI — the image is 2.5 GB, which is the same reason the Pub/Sub and Service Bus
emulator suites are local-only.

## The Cloud Bigtable backend

`type: 'bigtable'` serves the `database` capability from Google Cloud Bigtable, over
[`@google-cloud/bigtable`](https://www.npmjs.com/package/@google-cloud/bigtable)
(`@google-cloud/bigtable`).

**Bigtable inverts the DynamoDB problem.** Its row key is a single lexicographically-sorted string,
so `findById` fits it natively with no key object at all. What it lacks instead is everything
_around_ the key: there is **no secondary index of any kind**, so a predicate on a non-key column is
a scan, and `orderBy` is row-key order or nothing.

```typescript
import { DatabasePlugin } from '@setu-ts/database-plugin';

app.register(
  DatabasePlugin({
    type: 'bigtable',
    options: {
      projectId: 'my-project',
      instance: 'app-instance',
      tables: {
        Order: {
          table: 'orders',
          rowKey: { fields: ['tenantId', 'orderId'], separator: '#' },
          columnFamily: 'o',
          columns: { total: 'metrics:amount' },
        },
      },
    },
  }),
);
```

| `options` field    | Type                                    | Default           | Read by                                                                                                                                                         |
| ------------------ | --------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectId`        | `string`                                | —                 | The lazy client path. Required unless `client` is supplied.                                                                                                     |
| `instance`         | `string`                                | —                 | **Required on both arms.** A table is addressed as `project/instance/table`, and neither a client nor a project encodes it.                                     |
| `apiEndpoint`      | `string`                                | —                 | The lazy client path. The emulator address; an endpoint alone reaches `cbtemulator` with no credentials.                                                        |
| `client`           | `IBigtableClient`                       | —                 | `connect()`. When present the lazy `import('@google-cloud/bigtable')` never runs.                                                                               |
| `tables`           | `Record<string, BigtableEntityMapping>` | `{}`              | Per-entity `{ table?, rowKey?, columnFamily?, columns?, valueEncoding? }`. An unmapped entity uses its own name, `['id']` and `cf`.                             |
| `maxPageFetches`   | `number`                                | `10`              | `findPage`'s fill loop, bounding the re-fetch when a client-side filter empties a raw batch.                                                                    |
| `requestTimeoutMs` | `number` (ms)                           | `15000`           | Every read and conditional write, and the readiness probe; `0` disables the bound on calls. See [Bounding a call](./database-errors-health.md#bounding-a-call). |
| `clientOptions`    | `Record<string, unknown>`               | —                 | The lazy client path: spread into `new Bigtable(…)` first; `projectId` and `apiEndpoint` win. Unread with `client`.                                             |
| `readinessEntity`  | `string`                                | first of `tables` | The table the readiness probe reads. See [Health reporting](./database-errors-health.md#health-reporting).                                                      |
| `logQueries`       | `boolean`                               | `false`           | The database service, exactly as for every other arm.                                                                                                           |

**Tables must already exist.** The adapter creates no instance and no table: column families,
garbage-collection policies and split points belong to the application's provisioning. A missing
table is reported by the service as `5 NOT_FOUND` quoting the full resource path. `connect()` makes
no admin call — an `instance.getTables()` probe is a table-ADMIN call a data-plane service account
commonly cannot make, so probing would refuse a working configuration. Configuration mistakes are
caught at construction instead, by name.

<!-- version:history -->

**The emulator's first call does not wait on a credentials lookup (since 0.14.0).** Without a
universe domain the SDK looks one up from Google credentials on its first call, which on a host
outside Google Cloud cost about 3 s. Against an emulator — `BIGTABLE_EMULATOR_HOST` set, or an
endpoint with no `sslCreds` in `clientOptions` — the lazy arm passes
`universeDomain: 'googleapis.com'`, unless a universe is configured in `clientOptions`
(`universeDomain` or `universe_domain`, passed unchanged) or in `GOOGLE_CLOUD_UNIVERSE_DOMAIN`. The
plugin reads both environment variables through the runtime; an adapter built directly, outside the
plugin, decides from its options alone. `connect()` sends no request: a store that is down at boot
is reported by `/ready`, not by a failed start.

<!-- version:history -->

**Client-side metrics are off on an emulator (since 0.14.0).** `@google-cloud/bigtable` 6 exports
client-side metrics unless `metricsEnabled: false`, and its exporter needs Google credentials: on a
host without them it throws `Could not load the default credentials` every 60 s, outside any
request, and ends the process. The lazy arm therefore passes `metricsEnabled: false` whenever an
endpoint is set — `apiEndpoint`, `clientOptions.apiEndpoint`, or `BIGTABLE_EMULATOR_HOST` in the
environment, which the plugin reads at registration — unless `clientOptions` sets `metricsEnabled`
itself. That includes a real private endpoint set through `apiEndpoint`: pass
`clientOptions: { metricsEnabled: true }` to keep metrics there. An adapter constructed directly,
outside the plugin, decides from `apiEndpoint` and `clientOptions` alone. Without an endpoint,
Google's default stays.

**With `@setu-ts/telemetry-plugin`.** `@google-cloud/bigtable` 6 depends on
`@opentelemetry/resources` 1. The telemetry and metrics plugins install beside it, except that npm
can refuse to add or upgrade one in a project that already has Bigtable: run
`npm install @opentelemetry/api@~1.10.0` first. Exporting needs a later version, so an application
that exports lists `@opentelemetry/resources@^3.1.2` and the plugin's other OpenTelemetry peers in
its own `package.json`; for the telemetry plugin `setu new --template microservice` and `setu add`
write them.

**The row key is composed from logical fields.** `rowKey: { fields, separator?, prefix? }` maps the
repository's `EntityKey` onto the single string Bigtable addresses a row by. A single-field key
accepts a scalar; a multi-field key requires a record naming every field, and refuses a scalar — a
scalar cannot say which field it is. A field value **containing the separator is refused**, because
two different logical keys would otherwise compose to one row key: a write would silently overwrite
an unrelated row and a read would return it.

**A key field's type is not part of the row key.** A numeric field renders as its decimal text, so
`1` and `'1'` are one physical row: creating one refuses the other as existing, and `findById('1')`
answers the row stored under `1` — whose `id` cell still decodes as the number. Tagging the key
would make it unreadable in `cbt` and break every table this adapter did not write, so the mapping
does not; choose one type per key field. If lexicographic order matters for a numeric field,
zero-pad it, exactly as you would writing row keys by hand.

Key fields are written as ordinary cells AND recovered from the row key on read, with the **cells
winning**. All three parts matter: a Bigtable row cannot exist with zero cells, so writing the key
guarantees the row exists; the row key is bytes and records no type, so overlaying it over a cell
would turn a numeric key field into a string; and a table written outside this framework has no key
cells at all, which is what the parse-back is for.

**Values are tagged by default.** `valueEncoding: 'tagged'` writes `<tag>:<payload>`, so a number,
boolean, `null`, `Date` or object round-trips as itself. A cell carrying no recognised tag decodes
as its raw string — the interop path, without which this adapter could not read a table it did not
write. `valueEncoding: 'raw'` writes `String(value)` and reads every cell as a string, which removes
the residual ambiguity for an application whose table is entirely foreign.

**`orderBy` is the row key or nothing.** An empty sort is honoured, and so is one naming exactly the
mapped key fields, in order, all ascending — that IS the scan order. Everything else is refused by
name: a non-key field has no index to sort by, and **descending is refused deliberately** rather
than shipped on `reversed: true`, because the emulator this adapter is tested against **silently
ignores** that option (measured: it answered ascending, with no error), so a descending path could
not be verified. A non-zero `offset` is refused too — Bigtable has no row offset, and discarding
scanned rows would read and bill them.

**Three things reach the server, and nothing else.** The row set (an `eq` on every key field is an
exact key; an `eq` pinning a leading prefix is a prefix range; a pinned prefix plus an `in` on the
final field is an explicit key list), byte-exact value equality for each conjunctive non-key `eq`,
and the column projection.

Everything else — `contains`, the ordered comparisons, `in` on a non-key field, any disjunction — is
evaluated by the same `matchesFilter` the memory adapter uses as the portable reference, so the six
backends cannot drift about what a `FilterExpression` means. The invariant is that **a push-down may
only ever match a superset** of what the client-side evaluator keeps; every fallback widens rather
than narrows.

Two details of that push-down are correctness requirements rather than tuning. A value test is an
exact BYTE RANGE and never the SDK's string form, which is a **regex** — measured,
`{ value: 'a.*b' }` matched both `a.*b` and `axxb`. And it is wrapped in a `condition` filter rather
than chained directly, because a bare chain STRIPS every non-matching cell, so the row would come
back carrying only the cell that matched. An ordered comparison on a key field is **not** pushed
down either: the composed key is a string, so a numeric key field does not sort numerically inside
it — zero-pad a numeric key field if you need its lexicographic order to match.

<!-- version:history -->

**Every read asks for the latest cell only (since 0.14.0).** An update writes a new cell version,
and a read without a cell limit returns every stored version, so a row's read cost grew with its
update count. Each data read (`findById`, `findAll`, `count`, `findPage`) begins its filter with a
one-cell-per-column limit, so reads stay flat as a row is updated. Stored versions still grow until
the column family's garbage-collection rule removes them: give the family a max-versions-1 rule.

**Pagination is a start-key cursor** over the framework's portable keyset codec, which is exactly
what Bigtable's continuation mechanism is. `nextCursor` is non-`null` if and only if the page is
non-terminal, never derived from `rows.length`: a client-side filter can empty a whole raw batch, so
a page bounded by `maxPageFetches` returns zero rows AND a cursor, minted from the last row scanned.

**`rawQuery` is refused by name** with `UnsupportedRawQueryError`. Bigtable has no query language
behind `query(sql, params)` — its data plane is ReadRows, MutateRow and CheckAndMutateRow — so
`IDatabaseService.query()` is unavailable on this arm and an application reaches the injected client
directly.

**Column names.** A write that names a column like a member every object has, such as `toString`, is
refused with `UnknownPayloadFieldError` (400), because the client library cannot read it back. Map
the field to another column with `columns`.

**Transactions are one row.** Bigtable's only atomicity unit is the single row: a multi-row batch is
atomic per entry and not as a whole. So `beginTransaction()` buffers writes, refuses a second row
key **at the write that crosses the bound** with `BigtableTransactionScopeError`, and commits the
buffer as ONE CheckAndMutateRow whose mutation list applies atomically and in order — a buffered
delete followed by writes replaces the row wholesale. `rollback()` discards and sends nothing, and
is idempotent. Reads inside a transaction observe committed state only.

`create` and `update` are **conditional** writes, not blind ones: Bigtable's `insert` is an upsert,
so `create` would otherwise overwrite an existing row and `update` would fabricate an absent one.
The CheckAndMutateRow match flag is what makes both refusals real, and it holds inside a transaction
too — a buffered `create` whose row turns out to exist is refused at commit.

### What this adapter deliberately cannot do

| Not available                    | Why                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any non-key sort or index        | **Absent from Bigtable.** There are no secondary indexes; the row key is the only ordering. Design the row key for the access pattern, as the platform intends.                                                     |
| Descending scans                 | Refused rather than shipped: the emulator this adapter is tested against silently ignores `reversed: true`, so the path could not be verified. Re-openable by a milestone that can test a live instance.            |
| `offset`                         | **Absent from Bigtable.** Emulating one would read and bill the skipped rows; `findPage` is the route.                                                                                                              |
| `rawQuery` / `query()`           | Refused by name: Bigtable's data plane is ReadRows/MutateRow/CheckAndMutateRow, and GoogleSQL `executeQuery` has no portable member in this contract.                                                               |
| Cell versioning and GC policies  | **Outside the portable contract by design** — no other backend has a counterpart, so exposing it would invent a concept for one adapter. Configure GC on the column family; reach the injected client for versions. |
| Multi-row transactions           | **Absent from Bigtable.** A batch is atomic per entry, not as a whole; a second row key is refused by name rather than promised.                                                                                    |
| Grouping / aggregation and joins | **Absent from the portable contract**, exactly as for Cosmos and DynamoDB. `count` is its only aggregate.                                                                                                           |

### Running the guarded Bigtable suite

`test/integration/real-bigtable-adapter.test.ts` is guarded on `BIGTABLE_EMULATOR_ENDPOINT` and
skipped without it. Against the local emulator:

```bash
docker run -d --name he-bigtable -p 127.0.0.1:8086:8086 \
  gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators \
  gcloud beta emulators bigtable start --host-port=0.0.0.0:8086

BIGTABLE_EMULATOR_ENDPOINT=127.0.0.1:8086 deno test -A \
  packages/database-plugin/test/integration/real-bigtable-adapter.test.ts
```

The emulator implements **no instance admin API** — `instance.create()` answers `12 UNIMPLEMENTED` —
so instances are implicit and the suite creates tables directly. Unlike the Cosmos one, this suite
**is** run by CI: the image is 1.75 GB against the Cosmos emulator's 2.48 GB, and every push-down
above is only correct if the service agrees.

## Filtering and single-row lookup

`findAll`, `findOne`, and `count` accept an equality `where` map and an optional portable `filter`
expression. The two are conjoined, so existing `where`-only calls are unchanged. Every built-in
adapter — Memory, Prisma, Drizzle, and cloudflare-plugin's D1 — translates the same operators: `eq`,
`contains`, `gt`, `gte`, `lt`, `lte`, and `in`, composed with `and` / `or`.

`where` takes plain values: `null`, text, finite numbers, bigints, booleans and class instances such
as `Date`. SQLite has no date type, so on D1 pass a time as the text or number it is stored as,
unless the table's `types` declares the column `'date'`. `where`, `orderBy`, `select` and a write
condition name at most 1,000 fields each. Write a comparison as a `filter`, which nests up to 50
levels, holds up to 1,000 comparisons and groups, and up to 10,000 names in its paths together,
below their fields. `undefined`, an array, a plain object, a `Map`, a `Set`, a promise, `NaN`, an
infinite number and an invalid `Date` are refused with `InvalidQueryError` (400) before any query
runs. There is no portable equality on a whole array or JSON object: filter on a field inside it, or
use a native query. A record-key member that is one of these, but `undefined`, is refused the same
way. The key itself is text, a finite number or a record of key columns; a boolean, a bigint,
`null`, `undefined`, an array, a `Date`, bytes, a `Map`, a `Set` and a promise are refused. To find
a `NaN` or an infinite number a PostgreSQL column stores, write the value in a native query, as in
`score = 'NaN'`; Prisma finds no row when it is a number parameter. `null` matches the rows whose
field is null on every adapter; a Prisma field that is required, or of type `Json?`, refuses it with
`InvalidFieldValueError` (400). An instance with a field that begins with `$` is refused too, and
Prisma takes only a `Date`, bytes, a decimal and an instance whose `toJSON()` returns text, a finite
number or a boolean, and refuses text that is not well-formed Unicode. In a `filter`, Prisma also
takes a `prisma.<model>.fields` reference with `gt`, `gte`, `lt` and `lte`, and `Prisma.DbNull`,
`Prisma.JsonNull` and `Prisma.AnyNull` with `eq` and `in` on a path inside a JSON field. DynamoDB
takes as instances only a `Date` with a declared encoding and a `Uint8Array`. DynamoDB, D1, Cosmos
DB and Bigtable take no bigint. A Prisma `Int` field refuses a number that is not whole with
`InvalidFieldValueError` (400), but drops the fraction in the data of a write. A Prisma `Decimal`
field takes at most 1,000 digits on either side of the point, and no `_` after it; a `Date` for
Prisma has a year from 0000 to 9999, and the lists in the data of one Prisma write hold at most
10,000 members together, not counting what is inside a JSON value; one field nests at most 1,000
objects and lists; the data names the columns of the model, and a relation is refused with
`UnknownPayloadFieldError` (400); a time that would not be read back is refused, see
[What a refused query returns to the client](./database-errors-health.md#what-a-refused-query-returns-to-the-client).
A field name in `where`, `orderBy`, `select`, a `filter` or a record key may not be empty, begin
with `$` or be a reserved name such as `__proto__`; in a `filter` path, the names after the first
may begin with `$`. Drizzle on PostgreSQL, CockroachDB and MySQL, Prisma and D1 also refuse a
condition with too many values; see
[What a refused query returns to the client](./database-errors-health.md#what-a-refused-query-returns-to-the-client).

Pass the entity type to `getRepository`. The compiler then refuses a field of `where`, `orderBy` or
`select` that the entity does not have; it does not check the names inside a `filter`.

```typescript
interface User {
  id: string;
  email: string;
  name: string;
  age: number;
  active: boolean;
}

const repo = db.getRepository<User>('User');

const user = await repo.findOne({
  filter: { type: 'comparison', field: 'email', operator: 'eq', value: 'ada@example.com' },
});

const recent = await repo.findAll({
  where: { active: true },
  filter: {
    type: 'or',
    filters: [
      { type: 'comparison', field: 'name', operator: 'contains', value: 'Ada' },
      { type: 'comparison', field: 'age', operator: 'gte', value: 18 },
    ],
  },
  orderBy: { age: 'desc' },
});
```

`findOne` returns the first matching row or `null`; it is `findAll` with `limit: 1`, so it shares
one evaluation path with every adapter. An `in` with an empty list matches nothing, and a list
containing `null` matches rows whose column is null (SQL `IN` never matches `NULL` on its own, so
the adapters emit an explicit null branch).

**`contains` is a substring match, and its case sensitivity belongs to the database.** The Memory
adapter, D1 and Mongo match case-sensitively — Mongo compiles to `$regex`, which MongoDB does not
apply collation to, so a case-insensitive collection collation does not change it. A `LIKE`-based
backend follows the column's collation, which is case-sensitive on PostgreSQL and case-insensitive
on SQLite and most MySQL collations.

**`%` and `_` in the searched value are data, never wildcards — and on the Prisma adapter the
connector decides how that is achieved.** Memory (`includes`), Drizzle (`LIKE … ESCAPE '\'`, and
`LIKE … ESCAPE '!'` on MySQL, see
[Drizzle on MySQL](../packages/database-plugin/README.md#drizzle-on-mysql)) and D1 (`instr`) honour
it unconditionally. Prisma emits a bare `LIKE` with no `ESCAPE` clause, so the effective escape
character is the connector's own default:

| Prisma connector                                               | `contains` behaviour                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgresql` / `postgres`, `mysql`, `sqlserver`, `cockroachdb` | Value escaped and matched literally — their `LIKE` defaults its escape character to backslash.                                                                                                                                                         |
| `mongodb`                                                      | Value passed through unchanged — `contains` compiles to a `$regex` match, where `%` and `_` are already literal.                                                                                                                                       |
| `sqlite`                                                       | **Refused** with `UnsupportedFilterOperatorError` — Prisma emits no `ESCAPE` clause and SQLite defines no default escape character, so a literal match is not expressible through Prisma's filter API. Use a raw query, or the Memory/Drizzle adapter. |

When the connector cannot be determined the same error is thrown naming the `provider` option; pass
`provider` (e.g. `provider: 'postgresql'`) in the adapter options to name it explicitly.

## Cursor paging

`findPage` walks a sort with a cursor. The sort is the `orderBy` fields followed by the key columns,
and a walk passes through null sort values and through times finer than a millisecond. A sort field
holds text, numbers, times or true/false values; a key column holds no true/false value. A
true/false column stored as a number must hold only 0, 1 or null. Each database places nulls in its
own order, and a walk follows that order:

| Database                    | Ascending                         | Descending                       |
| --------------------------- | --------------------------------- | -------------------------------- |
| PostgreSQL                  | Nulls last                        | Nulls first                      |
| MySQL, SQLite, D1           | Nulls first                       | Nulls last                       |
| CockroachDB through Prisma  | Nulls first                       | Nulls last                       |
| CockroachDB through Drizzle | Nulls last                        | Nulls first                      |
| MongoDB                     | Null and a missing field first    | Null and a missing field last    |
| Cosmos DB                   | A missing field, then null, first | Null, then a missing field, last |
| Memory adapter              | Null and a missing field last     | Null and a missing field last    |

In a field that holds both, the memory adapter sorts numbers before text, and text first in `desc`.
Class instances follow text: those that convert to a number first, then those that convert to text.
Bytes follow them and sort by their bytes, in `desc` before them. Plain objects and lists have no
order of their own: they follow bytes, in `desc` come before them, and keep the order of the next
sort field or of the store.

On PostgreSQL and CockroachDB the Drizzle adapter writes the null order into the statement. Through
Prisma, CockroachDB uses its own default: leave its `null_ordered_last` setting off to page by a
nullable field.

A cursor holds the last row's sort values, so a very long text makes it too long for a URL. Limit
the length of fields people can sort by, or send the cursor in a request body.

DynamoDB and Bigtable page in key order only. DynamoDB serves `orderBy` only when it names the
access path's sort key, and Bigtable only when it names the mapped key fields, all ascending. Any
other sort is refused with `UnsupportedQueryFeatureError`.

Prisma reads a time to the millisecond. When a cursor row's sort time is stored finer than that, the
cursor also records the key of the row after it. While other rows share the cursor row's
millisecond, the next page is read with Prisma's own cursor and must return those two rows side by
side. When the cursor row, or the row after it, moved in the sort, stopped matching or was deleted,
or a row was inserted between them, the page is refused with `InvalidCursorError` (400): start again
from the first page. Two rows that both move and stay side by side are not detected.

On Prisma, paging by a nullable field needs the `provider` option when the connector cannot be read
from the client; without it the page is refused with `UnsupportedQueryFeatureError` (`501`). A
primary-key time finer than a millisecond is refused with the same error: use a millisecond column
or another key. A Prisma cursor from an earlier version is refused once with `InvalidCursorError`.

A cursor is refused with `InvalidCursorError` (400) when it was made under another sort, when its
values do not fit the entity's key, or when a value cannot be compared on its column: D1 refuses a
`Date` and a boolean. Restart the walk from the first page. A walk cannot sort by a stored value the
row does not carry, such as Cosmos DB's `_ts` or an `_id` mapped to another key name; sort by a
field the row carries, which is the mapped key for `_id` and your own timestamp field for `_ts`.
Through Drizzle, a column read as a `Date` cannot be paged by when it holds a MySQL zero date, or
when PostgreSQL's `DateStyle` is not ISO.

## The Memory adapter's guarantees

`MemoryAdapter` is the default because it needs no driver, not because it is a stand-in for one. It
is **never given a schema**, so what it can and cannot enforce follows from that, and the difference
matters most to the people it is aimed at: develop against the default, deploy against Prisma or
Drizzle, and an unenforced rule becomes a 500 in production.

| Behaviour                           | Memory                                        | Prisma / Drizzle                         |
| ----------------------------------- | --------------------------------------------- | ---------------------------------------- |
| Unknown `select` / `orderBy` column | **Refused by name**                           | Refused by name                          |
| Unknown `where` / `filter` field    | Matches nothing                               | Refused                                  |
| Duplicate primary key               | **Refused** (a caller-supplied key)           | Refused                                  |
| Changing a primary key by `update`  | **Refused** (`PrimaryKeyChangeError`, `400`)  | Refused (`PrimaryKeyChangeError`, `400`) |
| Unique constraint                   | Not enforced — a duplicate value is accepted  | Enforced                                 |
| Column types                        | Not enforced — a string into an Int is stored | Enforced                                 |
| Foreign keys, checks, defaults      | Not enforced                                  | Enforced                                 |

This refusal is now portable. On **every** adapter — Memory, Drizzle, Prisma, MongoDB, DynamoDB,
Cosmos DB, Cloud Bigtable and the D1 adapter in `@setu-ts/cloudflare-plugin` — an `update` or
`updateWhere` payload that carries a key column whose value is not `undefined` and differs from the
addressed key's value is refused with `PrimaryKeyChangeError` (`400`), before any I/O. An equal
value is accepted; it is compared as a string for `string`, `number`, `bigint` and `ObjectId`-like
values, and by time for `Date` values.

That is why `update('5', { id: 5 })` is accepted — a route parameter is a string, a JSON body
carries a number — while `'05'` against `5` is refused. The check covers scalar key columns, and a
relation is no field of a repository on Prisma. Write the fields you mean rather than forwarding a
body.

The first two rows are things this adapter can decide, and it does. The primary key is the one
constraint it knows, and every lookup by id addresses the first match, so a `create` whose
caller-supplied key is already stored is refused instead of leaving a second, unaddressable row.

For `select`/`orderBy`: a `select` or `orderBy` field that **no stored row carries** is refused with
`UnknownPayloadFieldError` (400), as Drizzle refuses a name that is no column. The message names the
field and the error's `cause` lists up to 20 of the observed columns; the response shows neither.
Two consequences of measuring rather than declaring are worth knowing: a field carried by at least
one row counts as known (so a sparse optional column works), and an entity holding no rows at all
refuses no unknown field, because there is nothing to observe and nothing to return.

The field names of `where` and `filter` are deliberately **not** checked. Without a schema this
adapter cannot tell an unknown column from one that is absent on every row, and returning no rows is
a defensible answer to the second — whereas ordering by a column no row has returns rows in an
arbitrary order and projecting one silently changes the response shape. The values of `where` are
checked here as on every adapter: `undefined`, `NaN`, an infinite number, an invalid `Date`, an
array, a plain object, a `Map`, a `Set`, a promise and an instance with a field that begins with `$`
are refused with `InvalidQueryError` (`400`), and so is a `limit` other than `-1` or a whole number
from `0` up.

Uniqueness and types are outside what any schema-less store can do. **Use the Memory adapter for
development and tests, and run integration tests against the backend you deploy on.**

### Development: preserve caught causes

When an adapter replaces a caught error with a more actionable framework error, it forwards the
original value through native `ErrorOptions` (`new Error(message, { cause })`). The replacement
explains the failed framework operation; the cause preserves the driver diagnostic for logs. A catch
that intentionally drops a cause must carry a `drops-cause: <reason>` marker and be justified in its
test.

## DynamoDB buffered pre-reads

Inside a unit of work, plain `update` and `delete` read the current item before buffering the write.
Both send `ConsistentRead: true`, as the conditional pre-reads already do. A strongly consistent
read costs one read capacity unit per 4 KB, rounded up; see the
[DynamoDB read-capacity rules](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/read-write-operations.html).
Outside a unit of work these operations send their UpdateItem (conditional on the item existing) or
their unconditional DeleteItem directly; they send no preliminary GetItem.
