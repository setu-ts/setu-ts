# Milestone 148 — Transactions, Audit, Caching and Tenancy (`@setu-ts/database-plugin`, `audit-plugin`, `cache-plugin`, `multi-tenancy-plugin`, additive `common`)

> **Status:** Decisions approved, implementation held. Branch: `feat/m148-data-services`. `develop`
> and `main` are protected; all work (implementation and fixes) stays on this one branch until it
> merges through a single merge request. **The maintainer approved D1–D11 on 2026-12-09 ("All
> recommended"): A for D1–D8, D10 and D11, and B for D9.** No piece starts until the maintainer
> names its implementer, and the authentication-events piece also waits for M147 to merge.

## 0. Objective & scope

The 2026-12-04 plugin gap hunt found seven data-layer gaps (register rows DB-4, AD-1, AD-3, CA-4,
CA-6, MT-1 and MT-4; DB-3 and AU-5 feed AD-1). This milestone makes a nested `transaction()` join
its caller instead of committing on its own, records data changes and sign-in events in the audit
trail without application code, makes audit entries verifiable, adds stale-while-revalidate to the
cache and lets an application plug in a two-level cache library through a custom store arm, and
delivers schema and database tenant isolation. The boundary: the framework owns what runs inside a
request and inside its own stores; creating schemas and databases, rotating keys, and anchoring
audit evidence outside the database stay with the application and its tools.

- **In scope:** ambient nested transactions (§3.1–§3.3); a data-change hook seam in
  `database-plugin` (§3.4); authentication events (§3.5); automatic audit (§3.6); verifiable audit
  entries (§3.7); stale-while-revalidate (§3.8); the custom cache store arm with a BentoCache recipe
  (§3.9); schema isolation on PostgreSQL (§3.10); database-per-tenant isolation (§3.11); the
  provisioning recipe (§3.12); the ROADMAP edit for deliverable 7 and the package list (§2, C1 and
  C2); the design security review (§10) and the committed-tree security audit before merge.
- **NOT this milestone:** savepoints (§9); relations, eager loading, a portable `FOR UPDATE` and
  programmatic migration (recorded decisions in M69, M90g and the database README); any provisioning
  API (maintainer decision 2026-12-07, §3.12); `@Transactional` and `@Cacheable` decorators
  (gap-hunt rows DB-4's decorator half and CA-7, no milestone yet); cache tags (gap hunt, no
  milestone yet); audit anchoring to an external log (§9).

### 0.1 Screening — the three questions, per deliverable (maintainer rule 2026-12-07)

Q1: does the edge, hosting platform or orchestrator own this job? Q2: does an existing tool or
library already do it? Q3: what do other frameworks do? The survey with every URL is in §11.

| #   | Deliverable                   | Q1 (edge/platform owns it?)                                                           | Q2 (tool/library does it?)                                                                                            | Q3 (frameworks)                                                                                    | Outcome                                                           |
| --- | ----------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1   | Nested transactions           | No: in-process transaction scope                                                      | ORMs nest only with an explicit `tx` object (Drizzle `tx.transaction`, Knex); none sees a second `transaction()` call | Spring `REQUIRED` joins; Django `atomic` and Laravel use savepoints; Rails joins by default        | **Build** (§3.1–§3.3)                                             |
| 2   | Automatic audit               | No                                                                                    | Libraries are ORM-bound (laravel-auditing, paper_trail, django-auditlog, Envers); none fits `IRepository`             | Laravel observers, Rails callbacks, Django signals, EF Core interceptors, Spring auth audit events | **Build** the seams (§3.4, §3.5) and the recorder (§3.6)          |
| 3   | Tamper-evident audit          | Partly: managed logs (CloudTrail digests, Azure SQL ledger) cover their own data only | immudb, Trillian are separate services; no in-process library for an app's audit rows                                 | No framework ships it                                                                              | **Build** a keyed MAC (§3.7); external anchoring is a recipe (§9) |
| 4   | Stale-while-revalidate        | Partly: RFC 5861 at the CDN, for HTTP responses only, not `getOrSet` values           | Whole-cache libraries (BentoCache grace, FusionCache fail-safe); none plugs into one method of an existing cache      | Laravel `Cache::flexible`, Rails `race_condition_ttl`, Symfony early expiration                    | **Build** on `getOrSet` (§3.8)                                    |
| 5   | Two-level cache               | No                                                                                    | **Yes:** BentoCache (L1 + L2 + bus), cache-manager multi-store, FusionCache (.NET) backplane                          | Rails and Laravel offer per-request memo only; .NET HybridCache                                    | **Fails Q2: library wiring** (D9 = B, approved 2026-12-09; §3.9)  |
| 6   | Schema and database isolation | No: the request-to-connection binding is in-process                                   | django-tenants, stancl/tenancy, apartment are framework-bound; Hibernate's connection provider is the closest model   | django-tenants `search_path`; Hibernate SCHEMA and DATABASE; stancl/tenancy database per tenant    | **Build** (§3.10, §3.11)                                          |
| 7   | Tenant provisioning           | **Yes:** database administration, like migrations (M90g)                              | **Yes:** migration tools (Drizzle Kit, Prisma Migrate, Flyway, Atlas) create schemas                                  | django-tenants and stancl/tenancy create them; Hibernate and EF Core leave it to the app           | **Recipe only** (maintainer decision 2026-12-07, §3.12)           |

## 1. Contracts verified from SOURCE (not names)

Read on this branch at `c8249208d` (`origin/develop`, 2026-12-09).

| Reference                                 | Source (file:line)                                                                                            | Verified surface / fact                                                                                                                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DatabaseService.transaction`             | `packages/database-plugin/src/services/database-service.ts:379-431`                                           | Every call runs `this._adapter.beginTransaction(options)`; no check for an enclosing transaction. Commit on return, rollback on throw. This is DB-4.                                                                             |
| `IDatabaseService`                        | `packages/database-plugin/src/interfaces/index.ts:212-266`                                                    | `getRepository`, `transaction(work, options)`, `query`, `migrate`, `isHealthy`. Declared in `database-plugin`, NOT in `common`; `common` has no database-service contract.                                                       |
| `IUnitOfWork`                             | `packages/database-plugin/src/interfaces/index.ts:193`                                                        | `getRepository` only (M143t removed `commit`/`rollback`).                                                                                                                                                                        |
| `UnitOfWork`                              | `packages/database-plugin/src/unitOfWork/unit-of-work.ts:28-60`                                               | Holds one `ITransaction` and a repository factory; never finalizes.                                                                                                                                                              |
| Drizzle `beginTransaction`                | `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts:598-663`                                    | Two-deferred bridge over `db.transaction(cb)`; `createDataSource` builds sources over the `tx` instance; `rawQuery` (`:666`) runs on the outer `_db`, not on `tx`.                                                               |
| Prisma `beginTransaction`                 | `packages/database-plugin/src/adapters/prisma/prisma-adapter.ts:462-520`                                      | Same bridge over the interactive `$transaction`.                                                                                                                                                                                 |
| `BaseRepository` writes                   | `packages/database-plugin/src/services/database-service.ts:275` (`InternalRepo`), `:572` (`wrapDataSource`)   | Every repository write goes through `wrapDataSource`; the wrapper already intercepts each data-source member (classification, logging, field encryption). The hook seam (§3.4) is a layer in this wrapper.                       |
| `ITransaction`                            | `packages/common/src/services/database.ts:21-29`                                                              | `commit()`, `rollback()`.                                                                                                                                                                                                        |
| `IOutboxWriteScope`                       | `packages/common/src/services/outbox.ts:184-190`                                                              | `getRepository(entity)` whose `create` writes inside the caller's transaction. `AuditLogOptions.scope` takes it (`common/src/services/audit.ts`).                                                                                |
| `IRuntimeServices`                        | `packages/common/src/runtime.ts:338-560`                                                                      | `uuid()` `:357`, `subtle` `:366`, `now()` `:373`, `hrtime()` `:380`, optional `waitUntil` `:559`. **No async-context member**; no package outside `telemetry-plugin` (which lazy-loads OTel's manager) uses `AsyncLocalStorage`. |
| Runtime adapters                          | `packages/runtime/src/adapters/{node,bun}/*-runtime.ts`                                                       | Already import `node:` builtins statically (Node, Deno, Bun accept them); the Workers template sets `compatibility_flags = ["nodejs_compat"]` (`packages/cli/src/templates/project-files.ts:2568`).                              |
| `IAuditLogger`, `AuditEntry`              | `packages/common/src/services/audit.ts`                                                                       | `log(entry, { scope? })`; entry: `action`, `resource`, `resourceId?`, `userId?`, `result`, `before?`, `after?`, `metadata?`. Write-only.                                                                                         |
| `StoredAuditEntry`, `IAuditStorage`       | `packages/audit-plugin/src/interfaces/index.ts`                                                               | Entry adds `id`, `timestamp`; storage: `append`, `appendIn?(scope, entry)`, `query`, `isReady`, `isHealthy?`, `close`.                                                                                                           |
| `AuditService.log`                        | `packages/audit-plugin/src/services/audit-service.ts`                                                         | Stamps `runtime.uuid()` and `runtime.now()`, redacts `before`/`after`/`metadata`, deep-freezes, then `appendIn` (scope) or `append`.                                                                                             |
| Audit row mapping                         | `packages/audit-plugin/src/storage/audit-record.ts:95` (`toAuditRow`), `:132` (`fromAuditRow`)                | The database and file stores serialize through these two; a new field must be added to both.                                                                                                                                     |
| `IAuthSessionService`                     | `packages/common/src/services/auth-session.ts:96-172`                                                         | `signIn`, `current`, `pending`, `signOut`. **No event or listener surface anywhere in `auth-plugin/src`** (grep for listener/emit found only `rbac-service.ts`'s observer).                                                      |
| `ICacheStore`                             | `packages/common/src/services/cache.ts`                                                                       | `get`, `set(key, value, ttlSeconds?)`, `delete`, `has`, `clear`. `getOrSet` is NOT on the contract.                                                                                                                              |
| `CacheService.getOrSet`                   | `packages/cache-plugin/src/services/cache-service.ts:100`                                                     | `getOrSet(key, factory, ttlSeconds?)`, coalesced per process by `cacheCoalescer.run(owner, key, work)` (`coalescer.ts:58`).                                                                                                      |
| Cache store arms                          | `packages/cache-plugin/src/interfaces/index.ts`, `plugin/cache-plugin.ts:224-233`                             | `CacheStoreType = 'memory' \| 'redis' \| 'noop'`; `IRedisClient` has `get/set/del/exists/ping/scan/quit/connect?`, **no publish/subscribe**.                                                                                     |
| `fromNodeRedis`                           | `packages/common/src/redis/node-redis-adapter.ts:34-39, 92, 289-299, 449`                                     | Exposes `subscribe`/`unsubscribe`/`publish`; its JSDoc requires "a separate wrapped duplicate for pub/sub".                                                                                                                      |
| `IRealtimeBackplane`, `RealtimeFrameKind` | `packages/common/src/services/realtime.ts:29, 133-166`                                                        | `'ws-room' \| 'sse-channel'` only; a cache frame would widen a published union.                                                                                                                                                  |
| `ITenantIsolationStrategy`                | `packages/common/src/services/tenancy.ts:343-346`                                                             | `column` (`getTenantColumn`), `schema` (`resolveSchema(id)`), `database` (`resolveDatabase(id)`).                                                                                                                                |
| `ITenantDataStore`                        | `packages/common/src/services/tenancy.ts`                                                                     | `withUnitOfWork?`, `useIsolation?`, CRUD by `tenantId`, `updateWhere?`, `deleteWhere?`, `close?`.                                                                                                                                |
| `DatabaseTenantDataStore.useIsolation`    | `packages/database-plugin/src/tenancy/database-tenant-data-store.ts:234-251`                                  | Accepts `column`; throws `TenantStoreStrategyUnsupportedError` for `schema` and `database`. This is MT-1.                                                                                                                        |
| `createDatabaseTenantDataStore`           | `packages/database-plugin/src/tenancy/database-tenant-data-store.ts:506-511`                                  | A `RegistryFactory` taking no options; reads `CAPABILITIES.DATABASE`.                                                                                                                                                            |
| Plugin strategy binding                   | `packages/multi-tenancy-plugin/src/plugin/multi-tenancy-plugin.ts:304-345`                                    | Warns when a non-column strategy has no store; calls `store.useIsolation(strategy)` in `onInit`.                                                                                                                                 |
| `SchemaPerTenant`, `DatabasePerTenant`    | `packages/multi-tenancy-plugin/src/strategies/{schema,database}-strategy.ts`                                  | `resolveSchema(id)` returns `${prefix}${id}` with no identifier validation.                                                                                                                                                      |
| Capability typing                         | `packages/common/src/capability-services.ts:91, 121`, `packages/database-plugin/src/interfaces/index.ts:1626` | `cache: ICacheStore`, `audit: IAuditLogger`; `database` is augmented by `database-plugin`.                                                                                                                                       |
| Token grammar                             | `packages/common/src/tokens.ts` (`createCapabilityToken`)                                                     | Lowercase kebab-case with dot namespacing; colons illegal. `data-changes` and `auth-events` pass.                                                                                                                                |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                     | Resolution (picked side)                                                             | Doc deliverable (same PR)                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| C1  | ROADMAP M148 "What ships" item 7 promises tenant provisioning; the maintainer decided on 2026-12-07 that provisioning is database administration.            | The maintainer's decision. No provisioning API; a migration-tool recipe.             | ROADMAP M148 item 7, The problem, and Deliverables rewritten (this commit).              |
| C2  | ROADMAP M148 lists four packages plus `common`; deliverable 2 needs authentication events (`auth-plugin`), and §3.1 needs an async-context seam (`runtime`). | Add `auth-plugin` and `runtime` to the package list (D1 and D5 approved 2026-12-09). | ROADMAP M148 package line (done with the approval commit).                               |
| C3  | `multi-tenancy-plugin` README (lines 139–162) says schema and database isolation "require a store you inject".                                               | The code side wins once §3.10–§3.11 ship.                                            | README isolation section rewritten; PUBLIC_API.md `createDatabaseTenantDataStore` entry. |
| C4  | `database-plugin` README documents `transaction()` as always opening a transaction.                                                                          | §3.2's join rule.                                                                    | README transactions section; PUBLIC_API.md `IDatabaseService.transaction`.               |

## 3. Design decisions

Each decision below is the option the maintainer approved on 2026-12-09 from the matching comparison
table (D1–D11, in the plan report): the recommended A for every decision except D9, where the
approved option is B, a library wiring, because the deliverable fails screening question 2 (§0.1).

### 3.1 The ambient transaction comes from an async-context seam on `IRuntimeServices` (D1)

- **Decision:** `common` adds an optional
  `IRuntimeServices.createAsyncContext?<T>(): IAsyncContext<T>` with `run(value, fn)` and `get()`.
  `packages/runtime` implements it with `AsyncLocalStorage` from `node:async_hooks` on Node, Deno,
  Bun and Workers (`nodejs_compat`). `DatabaseService` creates one context at construction and runs
  `work` inside it, holding the open transaction. When the runtime lacks the member, `transaction()`
  behaves as today and `DatabasePlugin` logs one `warn` at `register` naming the missing seam. **D12
  (approved 2026-12-09, option A):** the Workers adapter imports `node:async_hooks` statically like
  the other three; the runtime README states that a Worker on a compatibility date before 2026-08-04
  needs the `nodejs_compat` flag (on by default from that date).
- **Why:** nesting can only be detected from an ambient scope; a static `node:async_hooks` import
  inside `database-plugin` breaks the rule that runtime APIs live behind `IRuntimeServices`
  (AI_GUIDELINES §2). Spring and Django use thread-locals; Node libraries (nestjs-cls,
  typeorm-transactional) use `AsyncLocalStorage`.
- **Test home:** `runtime/test/unit/async-context.test.ts` (each runtime adapter);
  `database-plugin/test/unit/nested-transaction.test.ts`; `test:deno-lane` proof.

### 3.2 A nested `transaction()` joins the caller's transaction; an inner failure makes the whole transaction roll back (D2)

- **Decision:** inside an ambient transaction of the SAME `DatabaseService`, `transaction(work)`
  calls `work` with the outer unit of work and does not commit. If the inner `work` throws, the
  outer transaction is marked rollback-only and the error propagates; if the outer `work` catches it
  and returns, the outer commit is refused with `TransactionRollbackOnlyError` (a 500 class, not
  retry-safe) after rolling back. An inner `options.isolation` different from the outer's throws
  `NestedTransactionOptionsError` before running `work`. A transaction of a DIFFERENT
  `DatabaseService` (a per-tenant service, §3.11) is not joined. After the outer transaction ends,
  the context no longer carries it, so work scheduled from inside and run later opens its own.
- **Why:** join plus rollback-only is Spring's `REQUIRED` and Rails' default, and works on all seven
  built-in adapters plus D1 because it never touches the driver. Savepoints are per-dialect and are
  not offered by the MongoDB, DynamoDB, Cosmos or Bigtable transaction models (§9).
- **Test home:** `nested-transaction.test.ts` (memory adapter, every branch);
  `nested-transaction-postgres.test.ts` (guarded, real PostgreSQL through Drizzle and Prisma: the
  outer rollback leaves no inner row; the single-connection Drizzle case completes instead of
  waiting).

### 3.3 `getRepository()` outside the unit of work keeps its outer scope (D3)

- **Decision:** inside a transaction, `db.getRepository()` still returns the outer-scope repository,
  as today; the README states that only `uow.getRepository()` (or a nested `transaction()`) writes
  inside the transaction.
- **Why:** making the outer repository join silently changes the behaviour of every existing call
  site that deliberately writes outside (outbox relays, audit on failure).
- **Test home:** `nested-transaction.test.ts` ("outer repository inside a transaction writes outside
  it").

### 3.4 Data-change hooks: a `common` source under `CAPABILITIES.DATA_CHANGES`, run inside the write's transaction (D4)

- **Decision:** `common` adds `DataChangeEvent` (`entity`,
  `operation: 'create' | 'update' | 'delete'`, `id`, `before?`, `after?`,
  `scope: IOutboxWriteScope`) and `IDataChangeSource` with
  `subscribe(options: { entities: readonly string[]; before?: boolean }, listener): () => void`,
  registered by `DatabasePlugin` under a new `CAPABILITIES.DATA_CHANGES = 'data-changes'`. The
  `wrapDataSource` layer calls the listeners for a subscribed entity after the data-source write
  returns, inside the same transaction; a listener rejection rolls the write back. A subscribed
  entity's write made OUTSIDE a transaction is run in its own transaction so the listener's write is
  atomic with it. `before` is read in that transaction (one extra read) only when a subscriber asked
  for it. Writes through `query()` or the typed Drizzle seam are not seen (README). The
  `create`/`update`/`delete`, `updateWhere`/`deleteWhere` and `updateVersioned`/`deleteVersioned`
  paths all emit. On `create`, `id` is the created row's `id` field when that is a string or number
  and is otherwise absent (a composite key is read from `after`). A listener's writes through
  `event.scope` do not emit, and a write that changed nothing (a missing row, a failed precondition)
  does not emit. On memory and D1 the transaction-scoped source has no conditional writes, so an
  outside-transaction `updateWhere`/`deleteWhere` (and `updateVersioned`/`deleteVersioned`) on a
  watched entity is refused by name, as it already is inside a transaction there (README). On an
  entity with field encryption, every encrypted field present in `before` or `after` is replaced by
  the fixed string `'[encrypted]'` (D13, maintainer decision 2026-12-09), so automatic audit never
  stores its plaintext; the write's own return value is unchanged.
- **Why:** audit-plugin may not import database-plugin (AI_GUIDELINES §2.2), so the seam must be a
  `common` contract; running inside the transaction is what makes "no change without its audit row"
  hold (Laravel observers and Django signals run inside the save, EF Core interceptors inside
  `SaveChanges`).
- **Test home:** `data-change-hooks.test.ts` (every write path, rollback on listener rejection,
  outside-transaction wrap, `before` read only on request, unsubscribed entity untouched, encrypted
  fields masked on every write path, the caller's value unmasked).

### 3.5 Authentication events: `auth-plugin` registers an `IAuthEventSource` under `CAPABILITIES.AUTH_EVENTS` (D5)

- **Decision:** `common` adds `AuthenticationEvent`
  (`type: 'signed-in' | 'sign-in-failed' | 'signed-out'`, `method`
  (`'password' | 'oauth' | 'saml' | 'passkey' | 'mfa'`), `userId?`, `tenantId?`, `reason?` for
  failures from a closed set) and `IAuthEventSource.subscribe(listener)`. `auth-plugin` registers it
  under `CAPABILITIES.AUTH_EVENTS = 'auth-events'` and emits from every sign-in completion, refusal
  and `signOut`. A failed attempt never carries the submitted identifier or secret. Listeners run
  after the response is decided; a listener rejection is logged at `warn`, never changes the sign-in
  outcome. This piece starts only after M147 merges (it edits `auth-plugin` too).
- **Why:** Spring Security publishes
  `AuthenticationSuccessEvent`/`AbstractAuthenticationFailureEvent`, Laravel
  `Login`/`Failed`/`Logout`, Django `user_logged_in`/`user_login_failed`; the framework owns the
  sign-in routes, so the application cannot add this itself.
- **Test home:** `auth-plugin/test/unit/auth-events.test.ts` (each method's success and failure, no
  identifier in a failure, a throwing listener changes nothing).

### 3.6 Automatic audit is opt-in per entity and per event family (D6)

- **Decision:**
  `AuditPlugin({ record: { dataChanges: { entities: [...], before?: boolean }, authentication?: true } })`.
  In `onInit` the plugin subscribes to `CAPABILITIES.DATA_CHANGES` and `CAPABILITIES.AUTH_EVENTS`
  when configured, and refuses to start (named error) when a configured family's capability is
  absent. A data change becomes
  `{ action: 'create' | 'update' | 'delete', resource: entity, resourceId: id, before, after, result: 'success' }`,
  written with `scope` so it commits with the change; a storage without `appendIn` makes `onInit`
  refuse data-change recording. The audit table is excluded even when listed. Redaction applies as
  for `log()`.
- **Why:** recording everything by default fills the trail with tables nobody audits and copies
  every column into it.
- **Test home:** `audit-plugin/test/integration/auto-record.test.ts` (memory database end to end,
  read back through `query`); `auto-record-postgres.test.ts` (guarded: a rolled-back change leaves
  no audit row).

### 3.7 Audit entries carry a keyed MAC that `verifyAuditEntries` checks (D7)

- **Decision:** `AuditPlugin({ integrity: { keys: { [keyId]: secret }, current: keyId } })`. Each
  stored entry gains `integrity: { keyId, mac }`, the HMAC-SHA-256 (via `runtime.subtle`) of a
  canonical JSON of every other field (sorted keys, `id` and `timestamp` included). Exported
  `verifyAuditEntries(entries, keys)` returns
  `{ valid, failures: [{ id, reason: 'mac-mismatch' | 'unknown-key' | 'missing' }] }`. Keys shorter
  than 32 bytes are refused at startup. The README says the MAC detects an edited or forged entry by
  anyone without the key, and detects neither the deletion of an entry nor the truncation of the
  trail.
- **Why:** an unkeyed hash chain is recomputable by whoever can edit the rows; a per-writer chain
  turns every rolled-back transactional append into a false gap and needs one chain per instance.
  CloudTrail signs its digests for the same reason.
- **Test home:** `audit-plugin/test/unit/integrity.test.ts` (edit any field, swap two entries' MACs,
  unknown key, rotation keeps old entries valid); the ROADMAP gate "an audit chain that fails
  verification after an edit" is met by an edited database row failing in
  `auto-record-postgres.test.ts`.

### 3.8 Stale-while-revalidate on `getOrSet` (D8)

- **Decision:** `getOrSet(key, factory, ttlSeconds | { ttlSeconds, staleSeconds })`. With
  `staleSeconds`, the value is stored as an envelope `{ $setuSwr: 1, v, f }` where `f` is the
  wall-clock fresh-until (`runtime.now()`; wall clock because instances share the store), with a
  store TTL of `ttlSeconds + staleSeconds`. A fresh hit returns `v`; a stale hit returns `v` and
  starts one background refresh through the existing coalescer (handed to `runtime.waitUntil` when
  present); a refresh failure keeps the stale value and is logged at `warn` once per key and
  failure. `get()` unwraps an envelope. `CacheService` receives the runtime from the plugin.
- **Why:** Laravel `Cache::flexible` has the same fresh/stale windows; the existing coalescer
  already gives single-flight per process.
- **Test home:** `cache-plugin/test/unit/swr.test.ts` (fake clock: fresh, stale, expired, failed
  refresh, `get` unwrap, number-form unchanged).

### 3.9 Two-level cache through a custom store arm and a tested BentoCache recipe (D9 = B)

- **Decision:** `CacheStoreType` gains `'custom'`, and `CacheStoreOptions.store` takes an
  application-built `ICacheStore` (required for `'custom'`, refused with every other arm). The
  plugin wraps it in the internal `CacheStore` port: `connect`/`disconnect` do nothing (the
  application owns the instance and its connections), `isReady()` is `true` once wrapped, and
  `isHealthy` is forwarded when the instance has one, else the `cache` indicator reports
  `reachable: 'unknown'`. The wrapped store runs under `CacheService`, so the prefix, tenant keys,
  `cacheMiddleware`, diagnostics and `getOrSet` (with §3.8's stale window) apply unchanged. The
  README gains a BentoCache recipe: a memory tier plus a Redis tier plus its Redis bus, adapted to
  `ICacheStore` in about 15 lines (a miss mapped to `null`, seconds to BentoCache's TTL). No
  two-level code is built in the plugin, and `bentocache` is a test-only `devDependency`, never a
  runtime or peer dependency.
- **Why:** the deliverable fails screening question 2: BentoCache already does a memory tier, a
  Redis tier and invalidation-only pub/sub between instances
  (https://bentocache.dev/docs/multi-tier). Wiring it keeps the plugin's own surface while owning no
  consistency code.
- **Test home:** `custom-store.test.ts` (fakes: forwarding, `null` misses, option refusals, health
  forwarded and `unknown`, prefix and `getOrSet` through the wrapper); `bentocache-recipe.test.ts`
  (guarded REAL `bentocache` import, against the local Redis: two `CachePlugin` instances over two
  BentoCache instances, a `set` through one is read by the other, and a `delete` through one evicts
  the other's memory copy). The recipe's adapter in the test is the README fence, compiled by the
  fence gate. BentoCache's exact method signatures are confirmed at implementation (not verified).

### 3.10 Schema isolation on PostgreSQL through `SET LOCAL search_path` (D10)

- **Decision:** `createDatabaseTenantDataStore()` accepts the `schema` strategy when the database is
  Drizzle on PostgreSQL. Each tenant operation runs in a transaction whose first statement is
  `SET LOCAL search_path TO "<schema>"`, issued on the transaction's own connection (a new
  transaction-scoped raw statement on the adapter transaction). The schema name must match
  `^[a-z_][a-z0-9_]{0,62}$` and is quoted; `SchemaPerTenant` validates the tenant id it receives the
  same way. Inside a caller's unit of work the transaction is bound to the first tenant's schema; a
  second tenant in the same transaction throws `TenantSchemaConflictError`. Tables must be defined
  without a schema (`pgTable`); tables shared by all tenants must be schema-qualified. Other
  adapters keep the startup refusal, now naming the supported pair.
- **Why:** `SET LOCAL` ends with the transaction, so a pooled connection never carries a tenant's
  path to the next request, the leak django-tenants and Hibernate document. Prisma's schemas are
  fixed in its schema file, so Prisma uses §3.11 with one client per tenant schema.
- **Test home:** `tenant-schema-postgres.test.ts` (guarded: two schemas, each tenant reads only its
  own rows; a pooled connection used after a tenant operation sees the default path; a crafted id is
  refused); `tenant-schema.test.ts` (fakes: statement order, quoting, conflict error).

### 3.11 Database isolation through an application-supplied per-tenant database factory (D11)

- **Decision:**
  `createDatabaseTenantDataStore({ databases: (tenant) => DatabasePluginOptions, maxOpen?: number })`.
  The `database` strategy (and Prisma's schema case) resolves a per-tenant `IDatabaseService` built
  from the options the application returns for that tenant, connected on first use, kept in a
  least-recently-used set of at most `maxOpen` (default 16), disconnected on eviction and on
  shutdown (`close`). The framework never builds a connection string. A connect failure is the usual
  classified 503. Implementation rules set when piece 5 was briefed: eviction closes only idle
  services (one with an unreleased operation stays open until released); a tenant's options carrying
  `fieldEncryption` are refused, since per-tenant keyrings are out of scope; per-tenant services
  carry no data-change hooks; `withUnitOfWork` is refused in this mode, because a unit of work spans
  one database.
- **Why:** stancl/tenancy and Hibernate DATABASE keep one connection per tenant database and let the
  application name it; bounding open services caps connections.
- **Test home:** `tenant-database.test.ts` (memory adapters per tenant: isolation, LRU eviction
  disconnects, concurrent first use connects once, close); `tenant-database-postgres.test.ts`
  (guarded, two databases on the local PostgreSQL).

### 3.12 Tenant provisioning is a recipe (maintainer decision 2026-12-07)

- **Decision:** no provisioning API. The `multi-tenancy-plugin` README gains a recipe: create the
  schema or database and run the migrations with the project's migration tool (Drizzle Kit, Prisma
  Migrate) before adding the tenant to the registry, which is what makes it resolvable.
- **Why:** creating schemas and databases is database administration, like migrations (M90g).
- **Test home:** the README fences compile under the docs fence gate; the recipe's order is
  exercised by `tenant-schema-postgres.test.ts`'s setup.

### 3.13 Review decisions D14–D18 (maintainer decision 2026-12-09, all as recommended)

- **D14 — `onClose` on the tenant data store.** `DatabaseTenantDataStoreOptions` gains an optional
  `onClose(tenantId, options)`, called after a tenant's service has closed (eviction, `close()`, and
  a build `close()` waited for) with the exact options `databases(tenantId)` returned for that
  build; a rejection is logged as a warning, like a close failure. The application ends the pool it
  built there, which is what makes `maxOpen` bound connections on Drizzle. Test home:
  `tenant-database.test.ts`.
- **D15 — the schema-name grammar is checked only where the name enters SQL.** `SchemaPerTenant`
  returns to concatenation without checks; the database tenant store's check stays the one gate, and
  the upgrade step for the strategy refusal is dropped. Test home: `schema-strategy` tests (ids such
  as `acme-corp` and UUIDs resolve; the memory store isolates them) and `tenant-schema.test.ts`.
- **D16 — automatic audit covers per-tenant databases and named connections.** (a) The tenant data
  store passes the application's data-change hook registry to every per-tenant service it builds, so
  their writes emit through the same subscriptions inside the tenant's own transaction. (b)
  `record.dataChanges.connection?: string` subscribes to `data-changes.<name>`; a missing source
  refuses with `AuditRecordingUnavailableError`. (c) Schema- and database-per-tenant write the audit
  row inside the tenant's schema or database, so the audit table must exist there (or be
  schema-qualified); README text plus a live PostgreSQL test. Test homes: `tenant-database.test.ts`,
  `auto-record.test.ts`, `auto-record-postgres.test.ts`.
- **D17 — `bigint` and binary values are normalized in `AuditService.log`.** After redaction and
  before freezing and signing, a `bigint` in `before`, `after` or `metadata` becomes its decimal
  string and an `ArrayBuffer` or view becomes a base64 string, for both `log()` and automatic
  recording. Test home: `audit-service` unit tests and `integrity.test.ts` (signed round trip).
- **D18 — a refresh writes only over the stale entry it replaces.** The SWR envelope gains a write
  id; after the factory, the refresh re-reads the key and writes only when the same stale envelope
  is still there. The plain miss path stays last-writer-wins (README). Test home: `swr.test.ts`
  (delete, set and clear during the factory).

- **D19 — a watched entity's outer write inside an open transaction is refused (maintainer decision
  2026-12-09, option A).** When a write through a `db.getRepository()` repository targets a watched
  entity while the same service has a joinable transaction in the async context, it throws
  `OuterWriteInTransactionError` (naming the entity and pointing to `uow.getRepository()`) before
  any transaction opens, instead of opening a second transaction that can wait on the first forever.
  Unwatched entities keep D3's behaviour. Test home: `data-change-hooks.test.ts` and
  `nested-transaction.test.ts`.

Security audit of 2ebf764e7 (findings F1–F6) — maintainer decisions 2026-12-09, all option A:

- **D20 — the database arm refuses an unsafe tenant id (F1).** `TenantDatabases` refuses a tenant id
  that does not match `^[A-Za-z0-9_-]{1,128}$` with a `TypeError` naming the grammar (never echoing
  the id) before `databases(tenantId)` runs, as the schema arm checks its names. The multi-tenancy
  README recipe resolves tenants through a `tenants` registry and encodes the id with
  `encodeURIComponent`. Test home: `tenant-database.test.ts`, with a negative control.
- **D21 — a background refresh never joins the caller's transaction (F3).** `common` adds
  `CAPABILITIES.TRANSACTION_SCOPE` (`'transaction-scope'`) serving `ITransactionScope`, whose
  `outside(fn)` runs `fn` with every live `DatabaseService`'s ambient transaction cleared
  (`IAsyncContext.run(undefined, …)` per context) and leaves every other async context — tenant,
  request — in place. `database-plugin` keeps a module-level registry of live services' contexts
  (added on construction when `createAsyncContext` exists, removed by `close()`), so named and
  per-tenant services are covered; the default instance claims the bare token and a named instance
  `transaction-scope.<name>`, the same object. The cache plugin resolves the bare token at call time
  and runs the SWR refresh through `outside`; without it the refresh runs as today. Test homes:
  `nested-transaction.test.ts` (outside clears every service's join, keeps other contexts) and
  `swr.test.ts` (a failing refresh inside a transaction leaves the caller's commit intact).
- **D22 — a `getOrSet` loader never joins the caller's transaction (F2).** The `getOrSet` factory
  (miss path, plain and SWR) also runs through `outside` when the token is registered. Test home:
  `swr.test.ts` / `cache-service.test.ts` (a loader inside a rolled-back transaction caches only
  committed data).
- **D23 — a plain value carrying the envelope marker is escaped (F4).** `set()` and the plain
  `getOrSet` store a value that `isSwrEnvelope` would match inside a never-stale envelope, so a read
  returns the value unchanged; every other value is stored as today. Test home: `swr.test.ts`, with
  a negative control.
- **D24 — the audit MAC is bound to a trail by its key (F5).** Docs only: the README states that the
  MAC signs the entry alone, so each trail needs its own key bytes; an entry copied to a trail
  verified with other bytes reports `mac-mismatch` (or `unknown-key` for another key id).
- **D25 — a corrupt stamp is reported, never thrown (F6).** `DatabaseAuditStorage` reads an
  unparseable `integrity` column as a stamp that `verifyAuditEntries` reports `mac-mismatch`, and
  the rest of the trail is read and verified; the column's text is never echoed. Test home:
  `audit-record.test.ts` / `integrity.test.ts`, with a negative control.

Review of 65b5df238 (H1, M1, L1, L2) — maintainer decisions 2026-12-10, all option A:

- **D26 — defer instead of detaching (H1; supersedes D21's `outside()` and D22's mechanism).**
  `outside()` cleared every ambient context, so a loader opened a second transaction the caller's
  open one could wait on forever — the hazard D19 refuses. `ITransactionScope` becomes
  `onSettled(callback: (committed: boolean) => void): boolean`: it registers `callback` on every
  transaction open (not `done`) in the calling async context across the live services, invokes it
  once after all of them have ended, with `committed` true only when every one committed, and
  returns `false` (registering nothing) when none is open. A throwing callback is logged at `warn`
  and never reaches the transaction's caller. `outside()`, `runOutsideTransaction` and the nested
  `run` chain are removed, which also removes L1's recursion. In the cache, inside an open
  transaction: `getOrSet` runs its loader JOINED (no second transaction), does NOT share that loader
  with other callers' concurrent misses (no coalescing — an uncommitted read must never reach
  another request), returns the value, and writes it only from the `onSettled` callback when
  `committed` is true (a rollback drops it). An SWR stale hit inside a transaction returns the stale
  value and starts its refresh from the `onSettled` callback, after the transaction ends, whatever
  its outcome. Outside a transaction, or without the scope, behaviour is today's. Test homes:
  `transaction-scope.test.ts` and `transaction-scope-cache.test.ts` (the serializable hang probe
  completes; commit writes, rollback drops; no cross-request sharing; refresh after settle), each
  with a negative control.
- **D27 — the cache names the scope token (M1).** `CachePlugin({ transactionScope })` takes a
  capability-token string, default the bare `CAPABILITIES.TRANSACTION_SCOPE`, checked with
  `createCapabilityToken` (a `TypeError` when `CachePlugin(...)` is called); an application with
  only named database instances passes `'transaction-scope.<name>'`. Test home:
  `transaction-scope-cache.test.ts`.
- **D28 — a refused tenant id is a 404 (L2).** `TenantDatabases` throws an exported
  `TenantIdRefusedError` carrying an `HttpStatusHint` of 404 (the registry's unknown-tenant answer)
  instead of a `TypeError`; the message names the grammar and never the id. Test home:
  `tenant-database.test.ts`.

Review of 4027e588c (M2, L3, L4) — maintainer decisions 2026-12-10, all option A. The same round
fixes M1, L1 and L2 as conformance to D26: `getOrSet` registers its settle callback ONCE, before the
loader runs, and writes only when that callback reports a commit (a transaction that ends while the
loader runs, committed or not, is decided by the callback, never by a second check); no probe
listener; the after-commit write is handed to `waitUntil` and its failure logged at the cache's
`warn`.

- **D29 — cache mutations inside a transaction cancel queued writes (M2).** Inside an open
  transaction, `delete` and `clear` run immediately, cancel every queued after-commit write for that
  key (`clear`: all keys) and queue a second delete (`clear`: a second clear) for after the
  transaction settles, whatever its outcome; `set` runs immediately and cancels queued writes for
  its key. Queued work runs serially in the order it was queued. The cancel set is cache-wide (a
  queued write carries no transaction identity), which only ever drops a cache write. Test home:
  `transaction-scope-cache.test.ts` (get, update, delete, commit leaves the committed value or an
  empty key; an outside reader re-caching between the delete and the commit is cleared), with a
  negative control.
- **D30 — an explicit scope token is a dependency (L3).** When `CachePlugin({ transactionScope })`
  is set, that token is added to the plugin's `dependencies`, so startup fails with the kernel's
  missing-dependency error when nothing provides it; the default bare token stays optional. Test
  home: `transaction-scope-cache.test.ts`.
- **D31 — the default schema strategy refuses an unusable id (L4).** `SchemaPerTenant.resolveSchema`
  throws an exported `TenantSchemaNameRefusedError` (multi-tenancy-plugin, `HttpStatusHint` 404, the
  message names the grammar `^[a-z_][a-z0-9_]{0,62}$` and never the id) when the derived name would
  fail it; the constructor refuses a prefix that cannot start a valid name with a `TypeError`. The
  data store's `TypeError` stays as the guard for an application's own strategy. Test home:
  `packages/multi-tenancy-plugin/test/unit/schema-strategy.test.ts`.

Review of 1f07c5f78 (M1, M2) — maintainer decisions 2026-12-10, both option A. The same round fixes
L1 and L2 as conformance: every queued after-commit entry (write, follow-up delete, follow-up clear)
is handed to `waitUntil` when it is queued, and a follow-up delete (`clear`: all keys) also cancels
joined writes still pending at the moment it runs.

- **D32 — `ITransactionScope.isOpen()` (M1).** `isOpen(): boolean` reports, registering nothing,
  whether any live service has an open (not `done`) transaction in the calling async context.
  `getOrSet` asks it before reading: open takes the joined path, otherwise today's coalesced path —
  one store read per miss in both cases. Test home: `transaction-scope-cache.test.ts` (store reads
  counted per miss, inside and outside a transaction) and `transaction-scope.test.ts`.
- **D33 — the memory store refuses too (M2).** `MemoryTenantDataStore` keeps partitioning the schema
  arm by `resolveSchema`, so it refuses the ids `SchemaPerTenant` refuses, as the database arm does.
  Shipped as docs: a `docs/upgrading.md` step (ids that do not form a lowercase schema name now get
  404; conform or supply `{ kind: 'schema', resolveSchema }`), a multi-tenancy agent-card line and
  the way out in `CHANGELOG.md`. Test home: `memory-tenant-store.test.ts` (a refused id throws
  `TenantSchemaNameRefusedError`).

Security re-audit of fd2df4e3c (G1) — maintainer decision 2026-12-10, option A:

- **D34 — named-only databases are documented, not detected (G1).** With only named database
  instances and no `CachePlugin({ transactionScope })`, the cache cannot see their transactions, so
  a loader inside one can cache data that later rolls back. The cache README, `PUBLIC_API.md` (cache
  options) and, where it fits, the cache agent card state this consequence and its remedy
  (`transactionScope: 'transaction-scope.<name>'`). No startup warning: the database plugin cannot
  read the cache's options, so one would also fire for correctly configured applications.

CodeRabbit CLI run on bda008c9d — maintainer decisions 2026-12-10, every option the recommended one:

- **D35 — a rejected data-change delivery marks the transaction rollback-only (cr-ec980bf0).** A
  listener rejection that the caller catches inside `db.transaction(...)` no longer lets the write
  commit: `emitChange` marks the enclosing transaction's state rollback-only before rethrowing, so
  commit throws `TransactionRollbackOnlyError`, as D2 does for nested failures. D4's "a listener
  rejection rolls the write back" then holds whether or not the work catches it.
- **D36 — tenant pools still closing count against `maxOpen` (cr-60518998).** An evicted entry stays
  counted until its `onClose` settles; at capacity `acquire` waits for a close to finish before it
  builds. When every open entry is leased it still builds past `maxOpen`, as documented. The
  documented ceiling (`maxOpen` × the arm's pool size, plus leased overshoot) then holds under
  churn.
- **D37 — cache ordering assumes a store that completes calls in issue order (cr-bbaa35b6).** A
  deferred write already running is not cancelled by a later `set`/`delete`/`clear`; with the memory
  and Redis stores the later call wins. The custom-store docs and `PUBLIC_API.md` state the
  assumption. No wait is added to explicit mutations.
- **D38 — guarded Postgres suites own the `POSTGRES_URL` test database (cr-2bb04b45, declined).**
  Fixture tables in `public` are dropped and recreated, as three develop suites already do.

Review of the CodeRabbit fix round (1d465673a) — maintainer decision 2026-12-10, option A:

- **D39 — `maxOpen` is a ceiling with a bounded wait.** Services still being built count against
  `maxOpen`, alongside open and closing ones. At capacity, `acquire` waits for a close up to
  `DatabaseTenantDataStoreOptions.acquireTimeoutMs` (default 30 000; a positive integer, refused
  otherwise at construction), then refuses with `DatabaseUnavailableError`
  (`reason: 'pool-saturated'`, 503) — no new error class. When every open service is leased it still
  builds past `maxOpen` (documented). After the wait, `acquire` re-checks the open services as well
  as the builds in flight, so one tenant never gets two services. A stuck `onClose` then costs other
  tenants a 503 after the timeout instead of a request that never settles.

Review of the D5 rounds (8cd3617b4) — maintainer decision 2026-12-11, option A:

- **D40 — authentication-event delivery is bounded.** Deliveries keep emission order, but each
  listener call is raced against a fixed 5000 ms limit (`DELIVERY_DRAIN_MS`); on expiry a fixed
  timeout warn is logged and the chain moves on, so one hung listener can no longer stop every later
  event. At most 1000 deliveries of a class wait — failed sign-ins are one class, everything else
  the other (audit A1, approved 2026-12-11), so a failure flood cannot push a sign-in or sign-out
  out of the backlog (it is still delivered after the failures already queued, so a stop — or, on
  Workers, the 30 s `waitUntil` limit — during a flood can abandon it; one emission order kept by
  decision 2026-12-11; an account holder can still fill the sign-in and sign-out class alone,
  documented with rate-limiting the sign-in and logout routes — audit A2, accepted 2026-12-11); an
  event past its class's cap is dropped with one fixed warn per class per run of drops (the run ends
  when that class has drained to empty). A stop drain that gives up logs one warn. No public option.
  The drain also runs in `onShutdown`, after the kernel's request drain, so an event emitted by a
  request in flight at stop is still delivered before `onClose` closes storage.

Review of the D40 round (8fb64eea2) — maintainer decision 2026-12-11, option A:

- **D41 — a listener whose call timed out is skipped until that call settles.** The 5000 ms limit
  ends the wait, not the call. While a listener's timed-out call is still pending, later events skip
  that listener (one fixed warn per skipped run, naming no event); once the call settles the
  listener receives events again. The busy mark is cleared only when the call settles, never on
  unsubscribe, so a listener that leaves and comes back is still skipped. So one listener never has
  two calls running, its events still arrive in emission order, and a listener that never settles
  holds at most one abandoned call.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. Every `common` addition is a new type or an optional member;
`getOrSet`'s third parameter widens.

| Exported symbol                                        | Kind                   | Consumer / real code path that READS it                                                                       |
| ------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `IAsyncContext`, `IRuntimeServices.createAsyncContext` | type, optional member  | `DatabaseService` constructor (§3.1)                                                                          |
| `DataChangeEvent`, `IDataChangeSource`                 | types (`common`)       | `AuditPlugin.onInit` subscribes; applications may subscribe                                                   |
| `CAPABILITIES.DATA_CHANGES`                            | token (`common`)       | `DatabasePlugin.register` registers; `AuditPlugin.onInit` resolves                                            |
| `AuthenticationEvent`, `IAuthEventSource`              | types (`common`)       | `AuditPlugin.onInit` subscribes                                                                               |
| `CAPABILITIES.AUTH_EVENTS`                             | token (`common`)       | `AuthPlugin.register` registers; `AuditPlugin.onInit` resolves                                                |
| `TransactionRollbackOnlyError`                         | class (database)       | thrown by `DatabaseService.transaction`; mapped by the error classifier                                       |
| `NestedTransactionOptionsError`                        | class (database)       | thrown by `DatabaseService.transaction`                                                                       |
| `TenantSchemaConflictError`                            | class (database)       | thrown by the tenant store (§3.10)                                                                            |
| `OuterWriteInTransactionError`                         | class (database)       | thrown by `wrapDataSource`'s outer write path (§3.13 D19)                                                     |
| `ITransactionScope`, `CAPABILITIES.TRANSACTION_SCOPE`  | type, token (`common`) | `DatabasePlugin.register` registers; the cache's `getOrSet` and SWR refresh call `onSettled` (§3.13 D21, D26) |
| `TenantIdRefusedError`                                 | class (database)       | thrown by `TenantDatabases` for an id outside the grammar (§3.13 D20, D28)                                    |
| `TenantSchemaNameRefusedError`                         | class (multi-tenancy)  | thrown by `SchemaPerTenant.resolveSchema` for an id that makes an invalid schema name (§3.13 D31)             |
| `verifyAuditEntries`, `AuditVerification`              | function, type (audit) | operator scripts; `auto-record-postgres.test.ts`                                                              |
| `AuditRecordingUnavailableError`                       | class (audit)          | thrown by `AuditPlugin`'s `onInit` when `record.dataChanges` cannot be served                                 |
| `AuditIntegrityOptions`, `AuditRecordOptions`          | types (audit)          | `AuditPluginOptions.integrity`, `.record`                                                                     |
| `GetOrSetOptions`                                      | type (cache)           | `CacheService.getOrSet`                                                                                       |
| `CacheStoreType` `'custom'`                            | type member (cache)    | `createStore` (`cache-plugin.ts`) selects the wrapper                                                         |
| `DatabaseTenantDataStoreOptions`                       | type (database)        | `createDatabaseTenantDataStore(options)`                                                                      |

### 4.1 Options — every option names its consumer

| Option                                     | Consumer                          | Behavior (per implementation)                                                |
| ------------------------------------------ | --------------------------------- | ---------------------------------------------------------------------------- |
| `AuditPluginOptions.record.dataChanges`    | `AuditPlugin.onInit`              | Subscribes the listed entities; refused without `appendIn` or `DATA_CHANGES` |
| `AuditPluginOptions.record.authentication` | `AuditPlugin.onInit`              | Subscribes to `AUTH_EVENTS`; refused when absent                             |
| `AuditPluginOptions.integrity`             | `AuditService.log`                | Adds `integrity` to every entry; all four storages persist it                |
| `GetOrSetOptions.staleSeconds`             | `CacheService.getOrSet`           | Envelope plus background refresh; same on every store                        |
| `CacheStoreOptions.store`                  | `createStore` (`cache-plugin.ts`) | Required for `'custom'`; refused with the memory, Redis and noop arms        |
| `DatabaseTenantDataStoreOptions.databases` | tenant store (§3.11)              | Required for the `database` strategy and for Prisma's `schema` case          |
| `DatabaseTenantDataStoreOptions.maxOpen`   | tenant store (§3.11)              | LRU bound; integer ≥ 1, refused otherwise                                    |

## 5. Implementation files

| File                                                                                                                 | Purpose                                                     |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `packages/common/src/runtime.ts`                                                                                     | `IAsyncContext`, optional `createAsyncContext`              |
| `packages/common/src/services/data-changes.ts` (new)                                                                 | `DataChangeEvent`, `IDataChangeSource`                      |
| `packages/common/src/services/auth-events.ts` (new)                                                                  | `AuthenticationEvent`, `IAuthEventSource`                   |
| `packages/common/src/tokens.ts`, `capability-services.ts`, `index.ts`                                                | the two tokens, their service types, barrel                 |
| `packages/runtime/src/services/async-context.ts` (new)                                                               | `AsyncLocalStorage` implementation, wired into each adapter |
| `packages/database-plugin/src/services/database-service.ts`                                                          | ambient join, rollback-only, hook layer in `wrapDataSource` |
| `packages/database-plugin/src/services/data-change-hooks.ts` (new)                                                   | subscription registry, emit, outside-transaction wrap       |
| `packages/database-plugin/src/errors.ts`                                                                             | the three new errors and their classification               |
| `packages/database-plugin/src/tenancy/database-tenant-data-store.ts`                                                 | schema and database arms                                    |
| `packages/database-plugin/src/tenancy/tenant-databases.ts` (new)                                                     | per-tenant service LRU                                      |
| `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts`                                                   | transaction-scoped raw statement for `SET LOCAL`            |
| `packages/database-plugin/src/plugin/database-plugin.ts`, `src/index.ts`                                             | registers `DATA_CHANGES`; exports                           |
| `packages/auth-plugin/src/events/auth-events.ts` (new) and the sign-in paths                                         | emit; register `AUTH_EVENTS`                                |
| `packages/audit-plugin/src/services/audit-service.ts`                                                                | MAC stamping                                                |
| `packages/audit-plugin/src/integrity/integrity.ts` (new)                                                             | canonical JSON, HMAC, `verifyAuditEntries`                  |
| `packages/audit-plugin/src/recording/auto-record.ts` (new)                                                           | subscriptions to the two sources                            |
| `packages/audit-plugin/src/storage/audit-record.ts`, `plugin/audit-plugin.ts`, `interfaces/index.ts`, `src/index.ts` | `integrity` column, options, exports                        |
| `packages/cache-plugin/src/services/cache-service.ts`                                                                | SWR                                                         |
| `packages/cache-plugin/src/stores/custom-store.ts` (new)                                                             | wraps an application `ICacheStore` in the internal port     |
| `packages/cache-plugin/src/plugin/cache-plugin.ts`, `interfaces/index.ts`, `src/index.ts`                            | options, arms, exports                                      |
| `packages/multi-tenancy-plugin/src/strategies/schema-strategy.ts`, `database-strategy.ts`                            | identifier validation                                       |
| READMEs, agent cards, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md`, ROADMAP                                  | docs                                                        |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                              | src covered                                   | Key assertions (and the signature each call type-checks against)                                                        |
| ---------------------------------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `runtime/test/unit/async-context.test.ts`                              | `async-context.ts`                            | `run(v, fn)` exposes `v` to awaited continuations and not to a sibling; `get()` outside is `undefined`                  |
| `database-plugin/test/unit/nested-transaction.test.ts`                 | `database-service.ts`                         | inner joins; inner throw marks rollback-only; caught inner error refuses commit; isolation mismatch; no seam → as today |
| `database-plugin/test/integration/nested-transaction-postgres.test.ts` | Drizzle and Prisma paths                      | guarded real PostgreSQL: outer rollback leaves no inner row; single-connection Drizzle completes                        |
| `database-plugin/test/unit/data-change-hooks.test.ts`                  | `data-change-hooks.ts`, `database-service.ts` | every write path emits once; listener rejection rolls back; outside-tx wrap; `before` only on request                   |
| `database-plugin/test/unit/tenant-schema.test.ts`                      | tenant store schema arm, drizzle raw-in-tx    | `SET LOCAL` first, quoted; invalid name refused; second tenant in one uow refused; non-Drizzle refused                  |
| `database-plugin/test/integration/tenant-schema-postgres.test.ts`      | same                                          | guarded: two schemas isolated; pooled connection after a tenant op has the default `search_path`                        |
| `database-plugin/test/unit/tenant-database.test.ts`                    | `tenant-databases.ts`                         | LRU eviction disconnects; concurrent first use connects once; `close` disconnects all; `maxOpen` validation             |
| `database-plugin/test/integration/tenant-database-postgres.test.ts`    | same                                          | guarded: two databases isolated                                                                                         |
| `auth-plugin/test/unit/auth-events.test.ts`                            | `events/auth-events.ts`, sign-in paths        | each method's success and failure; no identifier on failure; listener rejection logged, outcome unchanged               |
| `audit-plugin/test/unit/integrity.test.ts`                             | `integrity/integrity.ts`, `audit-service.ts`  | edit, swap, unknown key, rotation, short key refused; canonical JSON stable under key order                             |
| `audit-plugin/test/integration/auto-record.test.ts`                    | `recording/auto-record.ts`, `audit-plugin.ts` | memory database: change → audit row read back; audit table excluded; refusals for missing capability or `appendIn`      |
| `audit-plugin/test/integration/auto-record-postgres.test.ts`           | same, database storage                        | guarded: rolled-back change leaves no audit row; an edited row fails `verifyAuditEntries`                               |
| `cache-plugin/test/unit/swr.test.ts`                                   | `cache-service.ts`                            | fresh, stale, expired, refresh failure, `get` unwrap, number form unchanged, `waitUntil` handed the refresh             |
| `cache-plugin/test/unit/custom-store.test.ts`                          | `custom-store.ts`, `cache-plugin.ts`          | forwarding; miss is `null`; `store` refused off `'custom'` and required on it; health forwarded or `unknown`; prefix    |
| `cache-plugin/test/integration/bentocache-recipe.test.ts`              | `custom-store.ts` (real path)                 | guarded real `bentocache` import and local Redis: two instances, a `set` is read across, a `delete` evicts the peer     |
| `multi-tenancy-plugin/test/unit/strategies.test.ts`                    | `schema-strategy.ts`, `database-strategy.ts`  | crafted ids (quote, dot, 64 bytes, uppercase) refused                                                                   |

Guarded tests use the local `he-*` containers and the full-backend environment block.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m148-data-services
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage packages/common packages/runtime packages/database-plugin packages/audit-plugin packages/cache-plugin packages/multi-tenancy-plugin packages/auth-plugin
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify <version>   # cache-plugin's package.json gains the bentocache devDependency
pnpm run ci:local --include compat --include node-build   # merge gate, through setu-suite-queue
```

Implementers end with `setu-handback-gate --no-suites`; the reviewing session runs the full
`setu-handback-gate`, which includes `tsc -b` per member.

## 8. Risks & mitigations

- An async context lost across a callback the driver schedules outside the awaited chain → the join
  test runs through real Drizzle and Prisma drivers, not only the memory adapter.
- A data-change listener that writes to a subscribed entity recurses → the hook layer does not emit
  for writes made through the `scope` it handed to a listener.
- `SET LOCAL` issued on the pool instead of the transaction connection would leak a tenant's path →
  the guarded test reads `current_setting('search_path')` on the next pooled query.
- PgBouncer in transaction mode (apartment's documented leak) → `SET LOCAL` is issued inside the
  transaction, which transaction pooling keeps on one server connection; the README names the mode.
- Per-tenant pools exhaust the database's connection limit → `maxOpen` bounds services; the README
  states the product with the per-tenant pool size.
- A BentoCache release changes its API → the guarded real-import test fails first; the recipe names
  the version it was tested with.
- M147 also edits `auth-plugin` → the authentication-events piece starts after M147 merges.

## 9. Out of scope

- Savepoints (an inner rollback that keeps the outer transaction): per-dialect, unavailable on four
  adapters; Drizzle users have `tx.transaction()` through the typed query seam. No milestone.
- Anchoring audit evidence outside the database (an append-only bucket or external ledger) to catch
  deletion: a README recipe only.
- Tenant provisioning and per-tenant migration commands (§3.12).
- `@Transactional`, `@Cacheable` decorators and cache tags (gap hunt; no milestone yet).

## 10. Design security review

The committed-tree security audit runs before merge, following
`.roo/skills/security-audit/SKILL.md`, in a fresh context handed only this plan, the branch, the
commit and the reports.

**Assets.** Each tenant's rows (schema and database isolation); the atomicity of a transaction and
of a change with its audit row; the integrity of the audit trail; the audit key; cache entries
across instances; sign-in privacy (the identifiers a failed attempt submitted).

**Attackers and faults.** A tenant id chosen by a request (`"; DROP SCHEMA`, a dot, a 64-byte name,
uppercase); a pooled connection reused after a tenant operation; a caller transaction touching two
tenants; a database operator editing, forging, swapping or deleting audit rows without the key; code
that catches an inner transaction's error and returns; a listener that throws; a failed sign-in for
a non-existent account.

**Obligations (each becomes an audit probe with a positive control).**

| #   | Obligation                                                                                                                              | Probe                                                                                     |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| O1  | A schema name reaching SQL matches the identifier grammar and is quoted; anything else is refused before SQL.                           | crafted ids against `SchemaPerTenant` and the store; statement log shows no unquoted name |
| O2  | `search_path` never outlives the tenant's transaction on a pooled connection.                                                           | real PostgreSQL: next pooled query's `current_setting('search_path')`                     |
| O3  | One transaction never serves two tenants' schemas.                                                                                      | second tenant in one unit of work throws                                                  |
| O4  | A per-tenant database service is never handed to another tenant, including under concurrent first use.                                  | concurrent first use for two tenants; each reads only its own rows                        |
| O5  | An inner transaction never commits on its own; a caught inner failure never commits the outer.                                          | real PostgreSQL row counts after each path                                                |
| O6  | A data change and its audit row commit or roll back together.                                                                           | listener or storage failure leaves neither row                                            |
| O7  | Any edit to a stored audit entry, or a forged entry, fails verification without the key; the key is never written to a log or an entry. | edit each field; grep logs and rows for key bytes                                         |
| O8  | A failed sign-in event carries no submitted identifier or secret.                                                                       | every failure path's event payload                                                        |
| O9  | A custom store sees only prefixed keys, so tenant cache keys keep their tenant segment through it.                                      | tenant-prefixed `set` through a recording custom store                                    |

**Negative controls.** Remove the identifier check, swap `SET LOCAL` for `SET`, drop the
rollback-only mark, drop the MAC field from canonical JSON, and send the identifier in a failure
event: each must make its probe fail, then be restored.

## 11. Framework survey (primary sources, fetched 2026-12-09)

Full notes: `m148-framework-survey.md` in the session notes folder. "(not verified)" marks a claim
whose page could not be fetched.

1. **Nesting.** Spring `REQUIRED` joins, inner failure marks rollback-only, outer commit throws
   `UnexpectedRollbackException`
   (https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/tx-propagation.html).
   Django `atomic` nests as savepoints
   (https://docs.djangoproject.com/en/5.2/topics/db/transactions/). Laravel uses savepoint
   `trans<level>`
   (https://raw.githubusercontent.com/laravel/framework/12.x/src/Illuminate/Database/Concerns/ManagesTransactions.php).
   Rails joins by default, `requires_new: true` for a savepoint
   (https://api.rubyonrails.org/classes/ActiveRecord/ConnectionAdapters/DatabaseStatements.html).
   Prisma: a nested `db.transaction` does not nest, it is a separate transaction
   (https://prisma.io/docs/orm/prisma-client/queries/transactions?view=full). Drizzle and Knex nest
   only through the explicit `tx` (https://orm.drizzle.team/docs/transactions,
   https://knexjs.org/guide/transactions.html). MongoDB: one transaction per session
   (https://www.mongodb.com/docs/manual/core/transactions/). DynamoDB `TransactWriteItems` is one
   call
   (https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).
2. **Hooks and auth events.** Laravel model events (https://laravel.com/docs/12.x/eloquent), Rails
   callbacks run inside the transaction
   (https://guides.rubyonrails.org/active_record_callbacks.html), Django signals
   (https://docs.djangoproject.com/en/5.2/ref/signals/), EF Core interceptors
   (https://learn.microsoft.com/en-us/ef/core/logging-events-diagnostics/interceptors); bulk writes
   bypass hooks in all three ORMs. laravel-auditing
   (https://laravel-auditing.com/guide/audit-migration), paper_trail
   (https://raw.githubusercontent.com/paper-trail-gem/paper_trail/master/README.md), django-auditlog
   (https://django-auditlog.readthedocs.io/en/latest/usage.html). Spring Security events
   (https://docs.spring.io/spring-security/reference/servlet/authentication/events.html), Laravel
   auth events (https://laravel.com/docs/12.x/authentication), Django `user_login_failed` without
   credentials (https://docs.djangoproject.com/en/5.2/ref/contrib/auth/).
3. **Tamper evidence.** No framework or audit library ships it. CloudTrail signs digests chained to
   the previous digest
   (https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-log-file-validation-intro.html);
   pgaudit has none (https://github.com/pgaudit/pgaudit/blob/main/README.md); RFC 9162 needs a known
   tree head to catch truncation (https://www.rfc-editor.org/rfc/rfc9162.html); SQL ledger stores
   digests outside the database
   (https://learn.microsoft.com/en-us/sql/relational-databases/security/ledger/ledger-overview).
4. **SWR.** Laravel `Cache::flexible` (https://laravel.com/docs/12.x/cache), RFC 5861
   (https://www.rfc-editor.org/rfc/rfc5861.html), Rails `race_condition_ttl`
   (https://api.rubyonrails.org/classes/ActiveSupport/Cache/Store.html), Symfony early expiration
   (https://symfony.com/doc/current/components/cache.html), BentoCache grace
   (https://bentocache.dev/docs/grace-periods).
5. **Two tiers.** BentoCache bus sends invalidations only (https://bentocache.dev/docs/multi-tier);
   FusionCache backplane
   (https://github.com/ZiggyCreatures/FusionCache/blob/main/docs/Backplane.md); .NET HybridCache
   does not invalidate other servers' memory
   (https://learn.microsoft.com/en-us/aspnet/core/performance/caching/hybrid); Rails `LocalCache` is
   per request (https://api.rubyonrails.org/classes/ActiveSupport/Cache/Strategy/LocalCache.html);
   cacheable broadcasts over pub/sub
   (https://raw.githubusercontent.com/jaredwray/cacheable/main/packages/cacheable/README.md).
6. **Tenancy.** Hibernate SCHEMA and DATABASE
   (https://raw.githubusercontent.com/hibernate/hibernate-orm/6.6/documentation/src/main/asciidoc/userguide/chapters/multitenancy/MultiTenancy.adoc);
   EF Core (https://learn.microsoft.com/en-us/ef/core/miscellaneous/multitenancy); django-tenants
   `search_path`
   (https://raw.githubusercontent.com/django-tenants/django-tenants/master/README.rst); apartment's
   PgBouncer warning (https://raw.githubusercontent.com/rails-on-services/apartment/main/README.md);
   stancl/tenancy (https://tenancyforlaravel.com/docs/v3/event-system); Prisma multi-schema is
   static (https://www.prisma.io/docs/orm/prisma-schema/data-model/multi-schema); PostgreSQL
   `SET LOCAL` ends with the transaction (https://www.postgresql.org/docs/current/sql-set.html).
