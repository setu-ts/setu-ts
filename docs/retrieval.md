# Retrieval (vector search)

`@setu-ts/vector-store-plugin` stores embeddings and returns the closest ones inside a tenant. Two
rules separate it from a generic vector library:

- **The tenant scope is a required argument.** Every data method takes it second, so a call cannot
  be written without one. Each adapter maps it to its strongest native boundary.
- **A filter is refused, never ignored.** Only declared metadata fields may be filtered, with a
  small operator set. A clause the backend cannot honour throws instead of matching everything.

<!-- version:history -->

The store takes vectors. It does not embed text: embed chunks and queries with the AI SDK and pass
the vectors in. This guide covers the plugin, the three adapters it ships, the Cloudflare Workers
adapter in `@setu-ts/cloudflare-plugin`, and how the `semantic-search` example puts them together.
All of it is available from **0.12.0**.

## Install and compose

```bash
npm install @setu-ts/vector-store-plugin
# Deno: deno add npm:@setu-ts/vector-store-plugin
```

`setu add vector-store --dimensions <n>` installs the package and registers the memory store with
one `documents` collection of your embedding model's vector length. Without `--dimensions` it prints
the registration instead, because only you know that length. With `--adapter qdrant` or `pgvector`
it also writes `src/vector-store.ts`, which builds the client, plus the connection variable and a
Compose service.

Compose the plugin after the multi-tenancy plugin. Collections are validated when the plugin is
created, and the adapter creates or verifies them during registration, so a bad backend fails
startup rather than the first request.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { MemoryVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';

export const app = createApplication({
  plugins: [
    RuntimePlugin(),
    MultiTenancyPlugin({ resolver: 'header', tenants: ['acme', 'globex'] }),
    VectorStorePlugin({
      adapter: new MemoryVectorStore(),
      collections: [
        { name: 'documents', dimensions: 1024, filterable: { tag: 'string', year: 'number' } },
      ],
    }),
  ],
});
```

The routes that use the store go in a plugin registered after it; [Search](#search) shows the
complete application.

## Declare collections

| Property      | Rule                                                                      |
| ------------- | ------------------------------------------------------------------------- |
| `name`        | `^[a-z][a-z0-9_]{0,39}$`, unique per application                          |
| `dimensions`  | Integer 1–4,096; an adapter may support fewer and refuses at registration |
| `filterable?` | At most 10 fields, each declared `'string'`, `'number'` or `'boolean'`    |
| `stored?`     | At most 20 fields that a match returns and a filter cannot use            |

A field name matches `^[a-z][a-z0-9_]{0,63}$` and may not be `scope`, `id`, `source_id` or
`content`, which the adapters use internally. A record's metadata holds only declared fields. Put a
field you filter on in `filterable`, with text of at most 64 bytes. Put what a result only shows,
such as a title or a link, in `stored`, with text of at most 2,048 bytes. An undeclared collection
in a call throws `VectorCollectionUnknownError` before any backend I/O.

Dimensions must match the embedding model exactly. A model that returns another length is a
configuration error, and the first write fails rather than storing incomparable vectors.

## Write, replace and delete

`upsert(collection, scope, records)` inserts or replaces by `(scope, id)`. One call takes at most
500 records and may not name the same id twice.

`replaceSource(collection, scope, sourceId, records)` is the re-ingestion primitive. It writes the
source's new records, then deletes that source's other records in the same scope. Every record must
carry the same `sourceId`. Re-running an ingestion with the same chunk ids leaves one copy, and a
document that shrank leaves no stale chunk behind. A record id already used by another source in the
scope is reassigned to this source; it never leaves the tenant.

One call replaces the WHOLE source and takes at most 5,000 records, so write a document in one call:
a second call for the same source deletes every record the first one wrote. On pgvector the call is
one transaction. Qdrant has no transactions, so a failed call can leave part of it written; retry
the whole call.

Pass `{ version }` as a fifth argument when submissions of one source can be processed out of order,
as queue retries can be. The version is a non-negative safe integer that grows with each newer
submission, such as the time the submission was accepted. The write is refused with
`VectorVersionConflictError` (409) when the source's stored records carry a higher version, so a
late retry of an older submission cannot replace a newer one; an equal version is written again, so
a retry of the same submission succeeds. A write without a version leaves the source unversioned,
and a source with no records keeps no version. memory, pgvector and Qdrant (1.16 or later) honour
versions; an adapter that does not declare `versionedReplace` refuses a versioned call with
`VectorOperationUnsupportedError`.

`delete(collection, scope, ids)` takes at most 1,000 ids. `deleteScope(collection, scope)` removes
every record of one tenant in the collection, for offboarding.

## Search

`query(collection, scope, { vector, topK, filter?, minScore? })` returns at most `topK` matches,
ordered by cosine similarity descending and then by record id ascending, compared by UTF-16 code
unit on every adapter. The tie-break orders the returned set: a tie that straddles the `topK` cut
may keep either record. `score` is in `[-1, 1]`; `minScore` drops lower matches on the same scale.
An adapter may return fewer than `topK`, including under a selective filter.

A tenant's route takes its scope from `scopeFor`, which reads the tenant resolved by the
multi-tenancy middleware. This application registers its routes plugin after `VectorStorePlugin` and
validates each body, so a vector of the wrong length is a `400` before the store sees it. The
vectors come from the embedding model; the `semantic-search` example embeds text with the AI SDK.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IPluginContext, IVectorStore } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { MultiTenancyPlugin } from '@setu-ts/multi-tenancy-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { validateBody, ValidationPlugin } from '@setu-ts/validation-plugin';
import { MemoryVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';
import { z } from 'zod';

// Every vector has the collection's declared length, from the same embedding model.
const Embedding = z.array(z.number()).length(1024);
const Tag = z.string().min(1).max(64);
const upsertBody = validateBody(z.object({ id: z.string().min(1).max(256), vector: Embedding, tag: Tag }));
const searchBody = validateBody(z.object({ vector: Embedding, tag: Tag }));

export function documentsPlugin(): IPlugin {
  return {
    name: 'documents-routes',
    version: '1.0.0',
    dependencies: [CAPABILITIES.VECTOR_STORE],
    register(ctx: IPluginContext): void {
      const store = ctx.services.get<IVectorStore>(CAPABILITIES.VECTOR_STORE);
      ctx.router.post('/documents', {
        middleware: [upsertBody],
        handler: async (c) => {
          const body = upsertBody.value(c);
          await store.upsert('documents', store.scopeFor(c), [
            { id: body.id, vector: body.vector, metadata: { tag: body.tag } },
          ]);
          return c.response.status(204).send();
        },
      });
      ctx.router.post('/documents/search', {
        middleware: [searchBody],
        handler: async (c) => {
          const { vector, tag } = searchBody.value(c);
          const matches = await store.query('documents', store.scopeFor(c), {
            vector,
            topK: 5,
            filter: { field: 'tag', op: 'eq', value: tag },
          });
          return c.response.json(matches);
        },
      });
    },
  };
}

export const app = createApplication({
  plugins: [
    RuntimePlugin(),
    ValidationPlugin(),
    MultiTenancyPlugin({ resolver: 'header', tenants: ['acme', 'globex'] }),
    VectorStorePlugin({
      adapter: new MemoryVectorStore(),
      collections: [{ name: 'documents', dimensions: 1024, filterable: { tag: 'string' } }],
    }),
    documentsPlugin(),
  ],
});
```

A request with no tenant answers 400 (`VectorScopeRequiredError`) before the adapter is called.

The `header` resolver selects the tenant the caller names; it does not authenticate the caller, so
any client can send `x-tenant-id: globex` and read or overwrite that tenant's records. Use it for
local development and for trusted internal callers only. In production, resolve the tenant from the
signed-in principal, as
[the multi-tenancy plugin shows](../packages/multi-tenancy-plugin/README.md#tenant-from-the-signed-in-principal),
or authenticate the request and check that the principal belongs to the tenant before `scopeFor`.

## Tenancy

`tenancy: 'required'` is the default: `scopeFor` returns `ctx.request.tenant.id` and throws when the
request has none. `tenancy: { fixed: 'shared' }` returns that scope for every request, tenant or not
— the mode for a store opened without multi-tenancy. It is not a way to mix tenants in one scope.

A scope is a non-empty, well-formed string of at most 64 UTF-8 bytes; anything else throws
`VectorScopeInvalidError`. Each adapter maps it to a native boundary:

| Adapter   | Boundary                                                                |
| --------- | ----------------------------------------------------------------------- |
| memory    | a map keyed by scope, then record id                                    |
| pgvector  | a `scope` column in the table's primary key, and in every statement     |
| Qdrant    | a `scope` keyword payload index marked `is_tenant`, and a `must` filter |
| Vectorize | the namespace                                                           |

A queue job runs outside a request, so it resolves its own scope. Validate the tenant id with
`IMultiTenancyService.lookupTenant` and pass `found.value.id` to the store. A job whose tenant was
removed after the request was queued should write nothing. The
[`semantic-search` example](https://github.com/setu-ts/setu-ts/blob/main/apps/semantic-search/README.md)
shows the whole path: route, queue job, re-check, chunk, embed, `replaceSource`.

## Filters

A filter is a comparison on one declared field, or an `and` of filters:

```typescript
import type { VectorFilter } from '@setu-ts/common';

export const filter = {
  and: [
    { field: 'tag', op: 'eq', value: 'release' },
    { field: 'year', op: 'gte', value: 2024 },
  ],
} satisfies VectorFilter;
```

| Rule                     | Refused when                                                              |
| ------------------------ | ------------------------------------------------------------------------- |
| Declared field           | the field is not in the collection's `filterable` map                     |
| `eq`                     | the value is not the field's declared type                                |
| `in`                     | the field is `boolean`, the list is empty, or it has more than 100 values |
| `gt`, `gte`, `lt`, `lte` | the field is not `number`, or the value is not a finite number            |
| Strings                  | longer than 64 UTF-8 bytes (Vectorize indexes only the first 64)          |
| Nesting                  | `and` deeper than 4, or more than 32 clauses in the whole filter          |

There is no `or`, substring match, negation or path. Three of the four backends cannot honour them,
and an operator that cannot be translated would otherwise have to be dropped. Every refusal throws
`VectorFilterError` naming the clause, and the service checks before any adapter is called. A record
without the field never matches a comparison on it.

## Limits

| Limit                            | Value             |
| -------------------------------- | ----------------- |
| Dimensions per collection        | 4,096             |
| Filterable fields per collection | 10                |
| Matches per query (`topK`)       | 50                |
| Records per `upsert`             | 500               |
| Records per `replaceSource`      | 5,000             |
| Ids per `delete`                 | 1,000             |
| Scope                            | 64 UTF-8 bytes    |
| Record or source id              | 256 UTF-8 bytes   |
| Record `content`                 | 8,192 UTF-8 bytes |
| String metadata or filter value  | 64 UTF-8 bytes    |
| Values in one `in` clause        | 100               |
| `and` nesting depth              | 4                 |
| Clauses in one filter            | 32                |

The service enforces every limit before the adapter sees the call, and each value is the tightest of
the four backends so a request behaves the same everywhere. A vector must have exactly the
collection's length, finite components within the float32 range (the precision pgvector, Qdrant and
Vectorize store) and a non-zero norm after float32 rounding (`VectorDimensionError`). A `topK`
outside 1–50, a `minScore` outside `[-1, 1]`, an over-size batch and an over-size id, content or
metadata value throw `VectorRecordError`.

## Adapters

The memory adapter is the default for development, tests and small corpora; it is exact brute-force
cosine search and loses everything on restart. The other three take a client the application owns.

### pgvector

`PgVectorStore` needs PostgreSQL with the pgvector extension, version 0.8 or later, and the
application's raw Drizzle database — `drizzle(pool)` from `drizzle-orm/node-postgres` or
`drizzle(client)` from `drizzle-orm/postgres-js`, not the opaque handle given to `DatabasePlugin`.
`drizzle-orm@^0.45.2` is an optional peer, loaded lazily.

```typescript
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { PgVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';

// Bounds: a hung database answers 503/504 instead of holding the request.
const pool = new Pool({
  connectionString: 'postgres://postgres:postgres@localhost:5432/postgres',
  connectionTimeoutMillis: 5_000,
  query_timeout: 15_000,
});

export const plugin = VectorStorePlugin({
  adapter: new PgVectorStore({
    db: drizzle(pool),
    onClose: () => pool.end(),
  }),
  collections: [{ name: 'documents', dimensions: 1024, filterable: { tag: 'string' } }],
});
```

Each collection is one table named `vs_<name>`, with a `scope` column in its primary key and an HNSW
cosine index. `ensure: 'create'` (default) creates missing objects; `ensure: 'verify'` only checks
them and refuses a missing table, for applications whose migrations own the DDL. Both modes check
the extension version and the column's dimensions.

Queries run in a transaction with `hnsw.ef_search` raised to at least 40 and
`hnsw.iterative_scan = strict_order`, so filtered searches keep recall and results stay in distance
order. `replaceSource` runs in one transaction and serialises concurrent replacements of the same
source with an advisory lock; a version is read and checked under that lock, from the
`source_version bigint` column (`ensure: 'create'` adds it to an existing table, and
`ensure: 'verify'` refuses a table without it).

All tenants share one HNSW index per collection, and the scope is applied while the index is
scanned. The iterative scan stops after `hnsw.max_scan_tuples` index tuples (20,000 by default), so
a tenant that owns a small share of a large table can get fewer than `topK` matches. Raise the limit
for the application's role (`ALTER ROLE app SET hnsw.max_scan_tuples = 100000`), or give large
tenants their own collection.

Exclude the adapter's tables from `drizzle-kit push`, or it may offer to drop them:

```typescript
export default {
  schema: './src/database/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  tablesFilter: ['!vs_*'],
};
```

### Qdrant

`QdrantVectorStore` takes the application's official client and never imports it. The client is
checked structurally at construction for `collectionExists`, `getCollection`, `createCollection`,
`createPayloadIndex`, `upsert`, `query`, `delete`, `count` and `versionInfo`. Build it with a
`timeout` in milliseconds (`new QdrantClient({ url, timeout: 15_000 })`); without one a hung server
holds the request.

```typescript
import { QdrantVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';
import type { QdrantClientLike } from '@setu-ts/vector-store-plugin';

declare const client: QdrantClientLike;

export const plugin = VectorStorePlugin({
  adapter: new QdrantVectorStore({ client }),
  collections: [{ name: 'documents', dimensions: 1024, filterable: { tag: 'string' } }],
});
```

Each collection is a Qdrant collection `vs_<name>` with `distance: 'Cosine'`. The adapter creates
the `scope` payload index marked `is_tenant`, a `source_id` index, and one payload index per
declared field. An existing collection is verified by size and distance. Point ids are derived from
`vectorRecordKey(subtle, scope, id)`, and the original id is stored in the payload.

`replaceSource` upserts the new points and then deletes the source's stale ones. The two calls are
not atomic, so two unversioned replacements of the same source must not run concurrently; serialise
them per source, or pass a version. A versioned write needs Qdrant 1.16 or later (checked once): a
conditional upsert keeps a newer version's points, and concurrent writes settle on the highest
version, though a reader can briefly see chunks of both.

### Cloudflare Vectorize

`VectorizeVectorStore` ships in `@setu-ts/cloudflare-plugin`. It takes the current `Vectorize`
binding, not the deprecated beta `VectorizeIndex`, through a facade checked at construction.

```typescript
import { VectorizeVectorStore } from '@setu-ts/cloudflare-plugin';
import type { VectorizeIndexLike } from '@setu-ts/cloudflare-plugin';
import { VectorStorePlugin } from '@setu-ts/vector-store-plugin';

declare const index: VectorizeIndexLike;

export const plugin = VectorStorePlugin({
  adapter: new VectorizeVectorStore({ index }),
  collections: [{ name: 'documents', dimensions: 768, filterable: { tag: 'string' } }],
});
```

Create the index with cosine distance and a metadata index for every declared field before the first
write:

```bash
npx wrangler vectorize create documents --dimensions=768 --metric=cosine
npx wrangler vectorize create-metadata-index documents --property-name=tag --type=string
```

The binding reports dimensions but not the metric, so registration can check only the dimensions. A
filter on a field without a metadata index is not refused by the binding; the query may return
nothing. Writes are applied asynchronously, so a read may not see a write yet. Vectorize stores at
most 10 KiB of metadata per vector, and the record's content travels in it, so a record whose
metadata, content included, exceeds 10 KiB as JSON throws `VectorRecordError` before any record of
the write is sent.

One adapter serves one index, so it serves one collection: declaring a second collection on the same
`VectorizeVectorStore` fails registration with `VectorOperationUnsupportedError`, because record ids
are unique per index and the two would overwrite each other.

Vectorize cannot delete by namespace or by filter, so `replaceSource` and `deleteScope` throw
`VectorOperationUnsupportedError`. Upsert deterministic ids and delete stale ids yourself, or give
each tenant group its own index: one index holds 50,000 namespaces on Workers Paid (1,000 on Free).

### Capability matrix

| Operation       | memory | pgvector | Qdrant | Vectorize |
| --------------- | ------ | -------- | ------ | --------- |
| `upsert`        | yes    | yes      | yes    | yes       |
| `query`         | yes    | yes      | yes    | yes       |
| `delete`        | yes    | yes      | yes    | yes       |
| `replaceSource` | yes    | yes      | yes    | refused   |
| `deleteScope`   | yes    | yes      | yes    | refused   |

pgvector indexes at most 2,000 dimensions and Vectorize at most 1,536; a larger declaration fails
registration with `VectorOperationUnsupportedError`. A mismatch in an existing collection fails with
`VectorCollectionMismatchError`. Neither is recoverable at request time.

## Embeddings

The store has no embedder port and calls no provider. Embed with the AI SDK and pass the vectors in;
keep one model per collection, because vectors from two models are not comparable even at equal
dimensions.

```typescript
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { embedMany } from 'ai';
import type { IVectorStore, VectorRecord } from '@setu-ts/common';

declare const store: IVectorStore;

const provider = createOpenAICompatible({
  name: 'embeddings',
  baseURL: 'http://localhost:8081/v1',
});
const model = provider.embeddingModel('qwen3-embedding-0.6b');
const chunks = ['first chunk', 'second chunk'];
const { embeddings } = await embedMany({ model, values: chunks });
const records: VectorRecord[] = chunks.map((content, index) => ({
  id: `doc#${index}`,
  vector: embeddings[index]!,
  sourceId: 'doc',
  content,
}));

await store.replaceSource('documents', 'acme', 'doc', records);
```

Budget embedding spend with the application's own policy; the [AI guide](./ai.md) covers weighted
quotas for those calls.

## Rebuild a collection for a new model

Vectors from different models are not comparable, so do not re-embed a live collection in place:

1. Declare a new collection with the new model's dimensions and the same filterable fields.
2. Write to both collections while the new one backfills.
3. Read from the new one when the backfill is complete.
4. Remove the old collection's declaration, then drop its table, Qdrant collection or Vectorize
   index with the backend's own tools.

The store has no rename, copy or drop, so the application owns this sequence.

## Test the store

Use `MemoryVectorStore` in tests: it is the reference the real adapters are compared against and
needs no service. Write the same id under two scopes and assert each query sees only its own record;
assert that an undeclared filter field throws `VectorFilterError` before the adapter is called. The
`semantic-search` example's `smoke.ts` does both through the real routes, plus re-ingestion, a
refused filter and a dimension mismatch.

For a real backend, pass `PGVECTOR_URL` or `QDRANT_URL` to the adapter's factory in the test or in
CI. The store's own suite runs the same conformance table against memory, a Vectorize fake, and real
pgvector and Qdrant when those URLs are set.

## Operational notes

- Bound every backend call: the adapters set no timeouts of their own. node-postgres
  `connectionTimeoutMillis` and `query_timeout` answer `503` before a statement is sent and `504`
  after; `QdrantClient`'s `timeout` answers `504`.
- The pgvector adapter gives the pool an `'error'` listener at startup, so a dropped connection is
  reported through the application's logger instead of exiting the process.
- A failed registration fails startup. That includes an unreachable backend, a missing extension, a
  dimension mismatch and a refused declaration.
- After startup, the plugin's `vector-store` health indicator joins `/ready`: a backend that stops
  answering takes the replica out of rotation. Its probe is cached for 5 seconds and bounded at 2;
  see the plugin README's Readiness section, which also shows how to exclude it.
- The pgvector and Qdrant adapters classify transport failures: an unreachable backend answers 503,
  an unanswered request answers 504, and the served detail carries no connection string.
- Concurrent writes to one source are the application's concern. `replaceSource` serialises them on
  pgvector and not on Qdrant, which uses two calls. Pass a `version` when they can arrive out of
  order: memory, pgvector and Qdrant then refuse an older one.
- A filter on a Vectorize field written before its metadata index existed may match nothing. Create
  the indexes before the first write.
