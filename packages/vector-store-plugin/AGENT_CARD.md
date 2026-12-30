# @setu-ts/vector-store-plugin — tenant-scoped vector retrieval

**Add it:** `setu add vector-store --dimensions <n>` registers the memory store; without it the
registration is printed. `--adapter qdrant|pgvector` also writes `src/vector-store.ts` and a Compose
service. `VectorStorePlugin` provides `CAPABILITIES.VECTOR_STORE` (`IVectorStore`).

## Register

```ts
import { MemoryVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';

export const vectorStore = VectorStorePlugin({
  adapter: new MemoryVectorStore(),
  collections: [{ name: 'documents', dimensions: 1024, filterable: { tag: 'string' } }],
});
```

An adapter may be a factory `(runtime) => adapter | Promise<adapter>`. Collections are validated at
construction and created or verified at registration, so a bad backend fails startup.

## Behavior

- The scope is a required second argument of every data method, never a filter key.
  `IVectorStore.scopeFor` returns the request's tenant id, or a `{ fixed }` scope. A tenant-less
  request refuses with `VectorScopeRequiredError`.
- Methods: `upsert`, `replaceSource`, `query`, `delete`, `deleteScope`. `replaceSource` writes the
  source's new records, then deletes its stale ones in the same scope, so a re-run leaves one copy.
  Pass `{ version }` for out-of-order retries: an older one is refused with
  `VectorVersionConflictError` (409); an equal one is rewritten. Vectorize refuses versions.
- Cosine similarity only, in `[-1, 1]`, ordered by score descending, then id ascending. `topK` is
  1–50 and an adapter may return fewer.
- Filters use `eq`, `in`, `gt`, `gte`, `lt`, `lte` and `and` over declared `filterable` fields.
  Ranges need a `number` field; string values are at most 64 UTF-8 bytes; `in` takes 1–100 values;
  `and` nests at most 4 deep, 32 clauses total. No `or`, substring match or negation; anything else
  throws `VectorFilterError`.
- `stored` declares 20 more fields (2,048-byte text) returned with a match, never filtered on.
- Limits: 4,096 dimensions, 10 filterable fields, 500 records per `upsert`, 5,000 per
  `replaceSource` (the whole source), 1,000 ids per delete, 64-byte scope, 256-byte ids, 8 KiB
  content.
- Adapters: `MemoryVectorStore`, `PgVectorStore` (exact up to `exactSearchLimit` records),
  `QdrantVectorStore`; `VectorizeVectorStore` (`@setu-ts/cloudflare-plugin`) refuses `replaceSource`
  and `deleteScope`.
- It does not embed text: pass vectors in, one model per collection.
- Registers a `vector-store` readiness indicator over the adapter's optional health probe; opt out
  with `HealthPlugin({ readiness: { exclude: ['vector-store'] } })`.

README: adapters, errors, capabilities.
