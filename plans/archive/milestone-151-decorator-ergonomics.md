# Milestone 151 — Decorator ergonomics (`@setu-ts/decorator-plugin`, `database-plugin`, `cache-plugin`, `testing`, additive `common`)

> **Status:** Complete; archived with the merge request. Branch: `feat/m151-decorator-ergonomics`.
> `develop` and `main` are protected; all work (implementation and fixes) stays on this one branch
> until it merges through a single merge request. No ROADMAP entry, by the maintainer's direction
> (2026-12-10: "No need to create a roadmap entry, just start after M148 is merged to develop").
> Every decision in §3 is the RECOMMENDED option and is held for the maintainer's approval (D1–D10);
> no piece starts until the plan is approved and the maintainer names its implementer. The fakes
> piece (§3.9) also waits for M149 to merge, because M149 adds required members to `IQueue` and
> `IJob`.

## 0. Objective & scope

M148 shipped nested transactions, data-change hooks and a cache with `getOrSet`; using them still
takes hand-written plumbing in every service method and every test. This milestone adds the
declarative layer on top: `@Transactional`, `@Cacheable` and `@CacheEvict` that call the same
`transaction()`, `getOrSet()`, `delete()` and `clear()` an application calls by hand; opt-in
`createdAt`/`updatedAt`/`createdBy`/`updatedBy` stamping at the repository write layer; and
recording fakes for mail, queue and notification in `@setu-ts/testing`. The boundary: decorators add
no behaviour of their own — each is a call into one existing service method — and the framework
never guesses a cache key or the current user.

- **In scope:** method interception for decorated classes (§3.1); `@Transactional` (§3.2);
  `@Cacheable` and `@CacheEvict` (§3.3, §3.4) on a `common` cache-service contract (§3.5); a start
  refusal when a decorator's provider is absent, plus a `setu check` hand-over (§3.6); write stamps
  (§3.7, §3.8); `fakeMailer`, `fakeQueue`, `fakeNotifier` (§3.9); the M148 follow-ups C2, F1 and F2
  (§3.11); the design security review (§10) and the committed-tree security audit before merge.
- **NOT this milestone:** ready-made password-reset and email-confirm routes (§3.10: application
  routes stay app-owned, as M147 decided; a generator is handed to the CLI lane); the `setu check`
  finding itself (the CLI lane owns `packages/cli`; hand-over in §3.6); `@CachePut`,
  `condition`/`unless`, cache tags and an expression language (§9); independent inner transactions
  and savepoints (§9, as M148 §9); fakes for storage, events and cache (§9).

### 0.1 Screening — the three questions, per deliverable (maintainer rule 2026-12-07)

Q1: does the edge, hosting platform or orchestrator own this job? Q2: does an existing tool or
library already do it? Q3: what do other frameworks do? Full survey with every URL:
`m151-framework-survey.md` in the session notes folder; the URLs relied on are in §11.

| #   | Deliverable                     | Q1 (platform owns it?)                   | Q2 (library does it?)                                                                                                                                                                                           | Q3 (frameworks)                                                                                                                       | Outcome                                                                                 |
| --- | ------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1   | `@Transactional`                | No: an in-process call boundary          | `@nestjs-cls/transactional`, `typeorm-transactional` — each bound to its own ORM adapter and async context; neither sees `IDatabaseService`, which already owns the ambient join (M148)                         | Spring `@Transactional` (proxy, REQUIRED joins); ABP `[UnitOfWork]`; .NET `TransactionScope`; Laravel and Rails closure or block only | **Build** as a call into `transaction()` (§3.2)                                         |
| 2   | `@Cacheable` / `@CacheEvict`    | Partly: a CDN caches HTTP responses only | `@type-cacheable/core` decorates methods over its own client adapters, not over `CacheService` (prefix, SWR and M148's transaction rules would be lost)                                                         | Spring `@Cacheable`/`@CacheEvict`; .NET HybridCache `GetOrCreateAsync`/`RemoveAsync`; NestJS `CacheInterceptor` (HTTP GET only)       | **Build** as calls into `getOrSet`/`delete`/`clear` (§3.3–§3.5)                         |
| 3   | Write stamps                    | No                                       | **Partly:** Prisma `@updatedAt`, Drizzle `$onUpdate`, TypeORM, Eloquent, Rails and Django stamp timestamps on their own ORM; none stamps `createdBy`, none covers memory, MongoDB, DynamoDB, Cosmos or Bigtable | Spring Data `@CreatedBy`/`@LastModifiedBy` with `AuditorAware`; EF Core `ChangeTracker` events                                        | **Build** opt-in per entity (§3.7); docs say to leave out fields the ORM already stamps |
| 4   | Mail, queue, notification fakes | No                                       | No library fakes the framework's `IMailer`/`IQueue`/`INotifier`                                                                                                                                                 | Laravel `Mail::fake`/`Queue::fake`/`Notification::fake`; Rails test adapter; Django `mail.outbox`; NestJS `InMemoryMailTransport`     | **Build** (§3.9)                                                                        |
| 5   | Reset and confirm routes        | No                                       | **Partly:** better-auth serves them, bound to its own user store                                                                                                                                                | Split: ASP.NET `MapIdentityApi`, Fortify, Django serve them; Rails 8 generates them into the app; NestJS leaves them to the app       | **Not in scope**; generator hand-over (§3.10)                                           |
| 6   | Decorator without its plugin    | No                                       | No                                                                                                                                                                                                              | Spring: silently inert without `@EnableCaching`; NestJS: DI error at bootstrap                                                        | **Build** the start refusal; `setu check` half is a hand-over (§3.6)                    |

## 1. Contracts verified from SOURCE (not names)

Read on this branch at `7b9d51746` (`origin/develop`, 2026-12-11), and on
`feat/m149-background-work` at `2cbc40e8f` where marked.

| Reference                                  | Source (file:line)                                                                                                                                                                                                                                       | Verified surface / fact                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decorator helpers                          | `packages/decorator-plugin/src/metadata/context-bridge.ts:61, 120-152`                                                                                                                                                                                   | `SetuMethodDecorator` returns `void`; `methodDecorator` defers a metadata write. No decorator replaces a method today.                                                                                                                                                                                                                                                                                                                                        |
| Method metadata                            | `packages/decorator-plugin/src/metadata/metadata-store.ts:836`                                                                                                                                                                                           | `mutateMethod(target, handler, mutate)` writes per-method metadata. M149 piece 2 also edits this file (`@OnJobEvent`).                                                                                                                                                                                                                                                                                                                                        |
| Instance creation                          | `packages/decorator-plugin/src/plugin/decorator-plugin.ts:305-338` (`registerInContainer`), `:353-377` (`instantiate`), `:383-401` (`registerService`)                                                                                                   | DI: a `ClassProvider { useClass, inject }` under the token and the class; an already-registered token is aliased. Without DI: the registry instance, else `new target(...deps)`.                                                                                                                                                                                                                                                                              |
| Container providers                        | `packages/common/src/container.ts:91-144, 176-189`; `packages/di-plugin/src/container/compiler.ts:250-252`                                                                                                                                               | `ProviderOptions` has only `scope` and `dispose` (no post-construct hook). The compiler builds `useClass` and `useFactory` from the same resolved `inject` arguments.                                                                                                                                                                                                                                                                                         |
| Ingress wrapper                            | `packages/decorator-plugin/src/plugin/ingress-registration.ts:21-47`                                                                                                                                                                                     | `methodOf` binds an instance method; `requireCapability` looks in services, then the container, then throws. Edited by M149; M151 does not touch it.                                                                                                                                                                                                                                                                                                          |
| Decorator-plugin dependencies              | `packages/decorator-plugin/package.json`                                                                                                                                                                                                                 | `@setu-ts/common` only.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IDatabaseService.transaction`             | `packages/database-plugin/src/interfaces/index.ts:212, 237, 1625-1630`                                                                                                                                                                                   | `transaction<T>(work: (uow: IUnitOfWork) => Promise<T>, options?: TransactionOptions): Promise<T>`; declared in `database-plugin`, not `common`; augments `database: IDatabaseService`.                                                                                                                                                                                                                                                                       |
| `TransactionOptions`                       | `packages/common/src/services/database.ts:343-351`                                                                                                                                                                                                       | `{ readonly isolation?: TransactionIsolationLevel }`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| Nesting rules (M148 D2, D3, D19)           | `plans/archive/milestone-148-data-services.md` §3.2, §3.3, §3.13                                                                                                                                                                                         | A nested `transaction()` of the same service joins; an inner throw marks rollback-only; `db.getRepository()` writes OUTSIDE an open transaction; a watched entity's outer write inside one throws `OuterWriteInTransactionError`.                                                                                                                                                                                                                             |
| Named databases                            | `packages/database-plugin/src/plugin/database-plugin.ts:249-281`                                                                                                                                                                                         | `database.<name>`, `data-changes.<name>`, `transaction-scope.<name>` through `createCapabilityToken`.                                                                                                                                                                                                                                                                                                                                                         |
| Repository write path                      | `packages/database-plugin/src/services/database-service.ts:642, 744, 767, 1079, 1263, 1382, 1407`; `repositories/versioned-write.ts:95-108`                                                                                                              | Outer and unit-of-work repositories both go through `wrapDataSource`; its `create` (`:1382`), `update` (`:1407`) and `updateWhere` (`:1263`) members run before the outer-transaction redirect and `runWrite`; encryption wraps innermost (`:1082-1085`); `updateVersioned` calls `updateWhere`.                                                                                                                                                              |
| No write-default layer                     | `packages/database-plugin/src/services/data-change-hooks.ts:41-132`                                                                                                                                                                                      | Data-change listeners run AFTER the write and cannot change the row; nothing sets field values before a write today.                                                                                                                                                                                                                                                                                                                                          |
| Date values across adapters                | `adapters/dynamo/dynamo-marshal.ts:186`, `adapters/bigtable/bigtable-value.ts:58`, `adapters/cosmos/cosmos-query.ts:78`; `packages/cloudflare-plugin/src/database/d1-data-source.ts:57`, `d1-sql.ts:141-157`; `adapters/drizzle/drizzle-adapter.ts:1469` | DynamoDB, Bigtable and Cosmos encode a `Date`. D1 binds values raw (`bind(...params)`) and refuses `Date` in ordered filters; whether D1's `bind()` accepts a `Date` is not verified (believed not). Drizzle `:1469` refuses a `Date` in a nested-path filter only; top-level columns take driver values.                                                                                                                                                     |
| Clock                                      | `packages/common/src/runtime.ts:407`                                                                                                                                                                                                                     | `now(): number`, wall-clock epoch milliseconds.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Async context                              | `packages/common/src/runtime.ts:326, 607`                                                                                                                                                                                                                | `IRuntimeServices.createAsyncContext?<T>()` (M148). The kernel installs NO ambient request context; nothing exposes the current request outside the pipeline.                                                                                                                                                                                                                                                                                                 |
| `ICacheStore`                              | `packages/common/src/services/cache.ts:19-64`                                                                                                                                                                                                            | `get`, `set(key, value, ttlSeconds?)`, `delete(key): Promise<boolean>`, `has`, `clear(): Promise<void>`. No `getOrSet`.                                                                                                                                                                                                                                                                                                                                       |
| `cache` capability type and providers      | `packages/common/src/capability-services.ts:96`; `packages/cloudflare-plugin/src/plugin/cloudflare-plugin.ts:79-82, 182-188`; `stores/kv-cache-store.ts:82`                                                                                              | `cache: ICacheStore`; the cache plugin does not augment it. A SECOND provider exists: `CloudflarePlugin({ cache })` registers `KvCacheStore` (no `getOrSet`) under `cache` or `cache.<name>`. Registering a plain `ICacheStore` under `CAPABILITIES.CACHE` also appears in `test/fixtures/snippets/architecture-registry.ts`, cloudflare-plugin's `credential-rule-parity.test.ts`, and fences in `docs/custom-plugins.md` and `docs/plugin-architecture.md`. |
| `CacheService.getOrSet`                    | `packages/cache-plugin/src/services/cache-service.ts:214, 754`                                                                                                                                                                                           | `getOrSet<T>(key, factory: () => Promise<T>, ttlOrOptions?: number \| GetOrSetOptions): Promise<T>`; a stored `null` is a miss; inside an open transaction M148 D26/D32's joined path applies.                                                                                                                                                                                                                                                                |
| `GetOrSetOptions`                          | `packages/cache-plugin/src/interfaces/index.ts:66`; re-export `src/index.ts:61`                                                                                                                                                                          | `{ ttlSeconds?, staleSeconds? }`, declared in `cache-plugin`.                                                                                                                                                                                                                                                                                                                                                                                                 |
| Cache registration, `clear`, names         | `packages/cache-plugin/src/plugin/cache-plugin.ts:118-125, 179-187`; `stores/redis-store.ts:178-195`                                                                                                                                                     | `CAPABILITIES.CACHE` holds the `CacheService`; `CachePlugin({ name })` registers `cache.<name>`; `clear()` deletes the store's prefix only. `CacheService` keys carry no tenant segment (only `cacheMiddleware` adds one).                                                                                                                                                                                                                                    |
| Registry lookups                           | `packages/common/src/registry.ts:318-350`                                                                                                                                                                                                                | `get<T>` accepts a standard token or an unbound string token such as `database.<name>`.                                                                                                                                                                                                                                                                                                                                                                       |
| DI registration                            | `packages/di-plugin/src/container/container.ts:192-195`; `packages/decorator-plugin/src/plugin/decorator-plugin.ts:318-324`                                                                                                                              | `register` merges the token and class entries into one instance ONLY for `useClass`; a `useFactory` under both would build two instances. The existing alias form registers the class as `{ useFactory: (v) => v, inject: [token] }`.                                                                                                                                                                                                                         |
| Binding precedent                          | `packages/decorator-plugin/src/metadata/metadata-store.ts` (`metadataStore`), `metadata/pending.ts`                                                                                                                                                      | Module-level shared state already holds decorator metadata (§11.4 precedent); a dual-package install (two copies of the plugin) gives each copy its own table.                                                                                                                                                                                                                                                                                                |
| `@setu-ts/testing`                         | `packages/testing/src/override-capability.ts:95`; `test-app.ts:156-190`; `package.json`                                                                                                                                                                  | `overrideCapability(token, service): IPlugin` (HIGHEST priority, `override: true`, refuses a multi-provider or nothing-replaced token in `onInit`); `createTestApp({ app, overrides })`. Dependencies: `common`, `kernel`. No fakes exist.                                                                                                                                                                                                                    |
| `IMailer`, `INotifier`, `IQueue` (develop) | `packages/common/src/services/mail.ts:25, 54-94`; `notification.ts:14, 62-88`; `queue.ts:14-159`                                                                                                                                                         | `IMailer.send`, `sendTemplate`, `isHealthy?`; `INotifier.send`, `sendSettled?`; `IQueue.add`, `process`, `addRecurring`; `IJob` `id`, `name`, `data`, `attempts`, `headers?`.                                                                                                                                                                                                                                                                                 |
| Same, on M149 (`2cbc40e8f`)                | `feat/m149-background-work:packages/common/src/services/queue.ts:107, 118, 131, 321`                                                                                                                                                                     | Adds REQUIRED `IJob.signal`, `IJob.updateProgress`, `IQueue.getJob(name, id)`; `JobProcessor` returns `unknown`. `IMailer` and `INotifier` unchanged.                                                                                                                                                                                                                                                                                                         |
| Account flows (M147)                       | `packages/common/src/services/account-flows.ts:60-95`; `packages/auth-plugin/README.md:1419-1421`                                                                                                                                                        | `IAccountFlows` services only; "The application owns the routes and pages."                                                                                                                                                                                                                                                                                                                                                                                   |
| `setu check` findings                      | `packages/cli/src/diagnostics/ids.ts:3-29`; `diagnostics/wiring.ts:155-215`                                                                                                                                                                              | `setu.W006` `plugin-unregistered` is the closest analogue; no decorator-without-plugin finding exists.                                                                                                                                                                                                                                                                                                                                                        |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                                                                                      | Resolution (picked side)                                                                       | Doc deliverable (same PR)                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| C1  | `decorator-plugin`'s module JSDoc, README and `docs/decorators.md:17, 72` say decorators are inert unless `DecoratorPlugin` is registered; §3.1 makes the three new decorators fail closed when unbound.                                                                      | §3.1: the statement stays true for metadata decorators and is narrowed for the three new ones. | `decorator-plugin` README, module JSDoc, `docs/decorators.md`, `PUBLIC_API.md` decorator-plugin intro.       |
| C2  | The auth-event docs say a global `rateLimitMiddleware` keyed per client "bounds both floods"; it bounds the backlog only below the listener's sustained delivery rate, and per-client keys do not bound the total (M148 CodeRabbit cr-c047effc, deferred and handed to M151). | The finding. Keep the point that one shared `'anonymous'` key bounds all callers together.     | `packages/auth-plugin/README.md` (~2396), `PUBLIC_API.md` (~3852), `packages/audit-plugin/README.md` (~349). |
| C3  | `createDecorator`'s JSDoc example (`decorators/custom.ts:32`), `ARCHITECTURE.md:3175` and `PUBLIC_API.md:14799` define an example `Cacheable` that collides with the new export.                                                                                              | Rename the example's decorator in all three.                                                   | `custom.ts` JSDoc, `ARCHITECTURE.md`, `PUBLIC_API.md`.                                                       |

## 3. Design decisions

Each decision is the recommended option of its comparison table (D1–D10, in the plan report), held
for the maintainer's approval. The fresh plan review (`m151-plan-review-1.md`, 14 findings) is
folded in; its design questions are D2, D5 and D7's value form.

### 3.1 Interception: the decorator replaces the method; the plugin binds each instance it builds (D1)

- **Decision:** `@Transactional`, `@Cacheable` and `@CacheEvict` are TC39 method decorators that
  record their options with `mutateMethod` AND return a replacement method. The replacement looks up
  its instance in a module-level `WeakMap` binding table (`metadata/method-binding.ts`, internal)
  and calls the bound handler; decorators stacked on one method compose bottom-up, each wrapping the
  one below. `DecoratorPlugin` binds every instance it produces — through `instantiate()` for
  services, controllers, policies and ingress classes — to a resolver over its `ctx.services` and
  `ctx.container`; `instantiate()` binds whatever instance it returns, including one resolved from
  the container or taken from the registry. Under DI, a class carrying one of the three decorators
  is registered under its TOKEN with a `useFactory` provider that has the same `inject` list and
  scope and returns `bind(new target(...deps))`, and under its CLASS as the existing alias
  (`{ useFactory: (v) => v, inject: [token] }`, `decorator-plugin.ts:318-324`), because the
  container merges the two entries only for `useClass` (`container.ts:192-195`); both resolve to one
  bound instance. When the token is already registered (an `overrideProvider` in a test), the plugin
  registers only the alias, as today, and binds the instance the override produces if it is an
  instance of the class. Binding an instance already bound to another application throws an `Error`
  naming the class, never rebinds. A call on an instance the plugin never built (a `new` in
  application code, or no `DecoratorPlugin`) throws the exported `DecoratedMethodUnboundError`,
  naming the class, the method and both ways out (list the class in `DecoratorPlugin`
  `services`/`controllers`/`@Module`, or call `transaction()`/`getOrSet()` directly).
  Self-invocation (`this.other()`) is intercepted, unlike Spring's proxies. Capabilities are
  resolved on the first call through the binding and cached on it.
- **Why:** a binding per instance keeps two applications in one process (tests) apart, which a
  binding per class would not; failing closed avoids Spring's documented trap of a decorated method
  that silently runs without its transaction. The module-level table follows `metadataStore`'s
  precedent (§11.4); with two copies of the package installed, each copy binds only the classes
  decorated through it, the same dual-package rule as the metadata store.
- **Test home:** `decorator-plugin/test/unit/method-interception.test.ts` (bound via the registry
  and via a DI factory, token and class resolving to one instance; an `overrideProvider` instance;
  rebinding refused; two apps, two bindings; unbound throws naming class and method; stacking order;
  self-invocation intercepted; scope and disposal kept under DI).

### 3.2 `@Transactional({ database?, isolation? })` runs the method as `transaction()`'s work (D2)

- **Decision:** the replacement calls
  `services.get<ITransactionRunner>(token).transaction(() => original.apply(this, args), { isolation })`,
  where `token` is `CAPABILITIES.DATABASE`, or `database.<name>` when `database: '<name>'` is given.
  `ITransactionRunner` is a new `common` interface
  (`transaction<T>(work: () => Promise<T>, options?: TransactionOptions): Promise<T>`) that
  `IDatabaseService` extends. Every M148 rule applies because nothing new runs: a decorated call
  inside an open transaction of the same service joins it, a throw marks it rollback-only and
  propagates, a differing `isolation` throws `NestedTransactionOptionsError`. The method body writes
  inside the transaction through a nested `this.db.transaction((uow) => …)` (which joins) or by
  calling other methods that do; `db.getRepository()` keeps writing outside (M148 D3), and a watched
  entity's outer write is refused (M148 D19). Only methods returning a `Promise` can be decorated (a
  type error otherwise). No rollback rules and no propagation options: every throw rolls back, as
  `transaction()` does.
- **Why:** the decorator must be the same implementation as `transaction()` (CLAUDE.md
  one-capability rule); joining is already M148's ambient behaviour, so the decorator adds the
  boundary and nothing else.
- **Test home:** `decorator-plugin/test/integration/transactional.test.ts` (memory database: commit,
  throw rolls back, nested decorated call joins, named database, isolation mismatch; one test drives
  `@Transactional` and a hand-written `transaction()` on a named database with a non-default
  isolation and asserts the same rows and errors).

### 3.3 `@Cacheable({ key, ttlSeconds?, staleSeconds?, cache? })` is `getOrSet` with a key function (D3)

- **Decision:** `key` is required: `(...args) => string`, typed against the method's parameters. The
  replacement calls
  `cache.getOrSet(key(...args), () => original.apply(this, args), { ttlSeconds, staleSeconds })` on
  `CAPABILITIES.CACHE`, or `cache.<name>` when `cache: '<name>'` is given. Everything else is
  `getOrSet`'s: per-process coalescing, the SWR envelope, M148's transaction rules (a loader inside
  a transaction caches only after commit), and `null` results: `getOrSet` stores them and the next
  read is a miss, so the method runs again (the test asserts this per store, memory and Redis). A
  method whose resolved type admits `undefined` is refused at compile time. A throw propagates and
  caches nothing. A `key` that throws propagates; a non-string or empty result throws `TypeError`
  before the method runs. Async methods only (type-level). The README and agent card state that
  `CacheService` keys carry no tenant segment, so a tenant-scoped method puts the tenant in its key.
- **Why:** a derived key (Spring's `SimpleKeyGenerator`, `@type-cacheable`'s serialized arguments)
  collides silently on objects and can copy secrets into keys; .NET HybridCache's docs also have the
  caller build the key string.
- **Test home:** `decorator-plugin/test/integration/caching.test.ts` (hit, miss, TTL and stale
  options forwarded, named cache, `null` re-runs the method on memory and Redis, throw not cached,
  bad key refused; one test drives `@Cacheable` and a hand-written `getOrSet` on a named cache with
  `staleSeconds` and asserts identical store contents and loader calls).

### 3.4 `@CacheEvict({ key, cache? } | { allEntries: true, cache? })` evicts after a successful call (D4)

- **Decision:** after the method's promise resolves, the replacement calls
  `cache.delete(key(...args))` or, with `allEntries: true`, `cache.clear()` (the cache's prefix
  only), then returns the method's result. A throwing method evicts nothing (Spring's default
  `beforeInvocation=false`). An eviction failure propagates. Inside a transaction, M148 D29 applies
  (an immediate delete plus a follow-up delete after the transaction settles). Exactly one of `key`
  and `allEntries` is accepted; both or neither is refused at `register()` with the class and method
  named, as the existing decorators validate (§3.6's walk), never at import time.
- **Why:** Spring and `@type-cacheable` both evict only after success; evicting on failure would
  drop an entry the failed call never changed.
- **Test home:** `caching.test.ts` (evict after success; none on throw; `allEntries` clears one
  named cache and leaves another; eviction failure propagates; option validation; `@CacheEvict` and
  a hand-written `delete` driven against the same named cache).

### 3.5 `ICacheService` in `common`; the `cache` token keeps its type and the start checks for `getOrSet` (D5)

- **Decision:** `common` adds `ICacheService extends ICacheStore` with `getOrSet` and moves
  `GetOrSetOptions` into `common/src/services/cache.ts`; `cache-plugin` re-exports it and
  `CacheService` implements `ICacheService`. `CapabilityServices.cache` STAYS `ICacheStore`, so
  `CloudflarePlugin`'s `KvCacheStore` and every application or fixture registering a plain store
  keep compiling and working. The decorators resolve the token as `ICacheService`, and §3.6's start
  walk refuses a `@Cacheable` whose provider has no `getOrSet` function, naming the provider's token
  and the way out: on Workers, register
  `CachePlugin({ name, store: { type: 'custom', store: kv } })` over the KV store (M148's custom
  arm) and point `@Cacheable({ cache: name })` at it. `@CacheEvict` needs only `delete`/`clear`, so
  it works on `KvCacheStore` directly.
- **Why:** retyping the token would break `KvCacheStore` (`cloudflare-plugin.ts:182-188`), a fixture
  and two doc fences, and giving `KvCacheStore` its own `getOrSet` would be a second implementation
  of coalescing, SWR and M148's transaction rules; the start refusal keeps one implementation and
  fails closed.
- **Test home:** `cache-plugin/test/unit/cache-service.test.ts` (type-level assignment to
  `ICacheService`); `method-interception.test.ts` (a `@Cacheable` over a provider without `getOrSet`
  refuses the start; `@CacheEvict` over the same provider works).

### 3.6 A decorator whose provider is absent refuses the start; the static half is a CLI hand-over (D6)

- **Decision:** `DecoratorPlugin` adds `CAPABILITIES.DATABASE` and `CAPABILITIES.CACHE` to its
  `optionalDependencies` and, in `onInit` (after every plugin registered, so named tokens are seen),
  walks the bound classes' decorator metadata: a `@Transactional` whose token has no provider with a
  `transaction` function, or a `@Cacheable`/`@CacheEvict` whose token has no provider with
  `getOrSet`/`delete`/`clear`, throws an `Error` naming the class, method, token and plugin to
  register — the precedent `@Idempotent` and `@Render` set. A hand-over note asks the CLI lane for a
  `setu check` warning (a decorated method in a project that registers no matching plugin, beside
  `setu.W006`).
- **Why:** NestJS and nestjs-cls fail at bootstrap; Spring's silent no-op is the trap §3.1 already
  avoids; the static finding answers an agent before anything runs (AI_GUIDELINES §1.7), but
  `packages/cli` belongs to the CLI lane.
- **Test home:** `method-interception.test.ts` (each decorator without its provider, with a named
  provider missing, and with a provider lacking the method: the start is refused with the named
  message).

### 3.7 Write stamps: `DatabasePlugin({ stamps })`, applied in `wrapDataSource` before every write (D7)

- **Decision:** `DatabasePluginOptions.stamps?: WriteStampOptions` with
  `{ entities: readonly string[]; fields?: { createdAt?: string | false; updatedAt?: string | false; createdBy?: string | false; updatedBy?: string | false }; actor?: () => string | number | undefined; value?: 'date' | 'iso-string' | 'epoch-ms' }`.
  `createdAt` and `updatedAt` are on by default; `createdBy` and `updatedBy` only when `actor` is
  given (enabling a `*By` field without `actor` is refused at construction). A new internal
  `services/write-stamps.ts` layer runs in `wrapDataSource`'s `create`, `update` and `updateWhere`
  members at the point the write reaches `runWrite` — AFTER the watched-entity redirect
  (`database-service.ts:1387-1390`), so a redirected outer write is stamped once, on its scoped
  re-entry — and covers outer, unit-of-work, conditional and versioned writes. It copies the data.
  On `create` it sets every enabled field, OVERWRITING caller-supplied values. On `update` and
  `updateWhere` it sets `updatedAt`/`updatedBy` and removes caller-supplied creation attribution at
  the ENABLED fields' configured names only — a disabled `createdAt`/`createdBy` (or a `*By` with no
  `actor`) is not a stamp field, so its value passes through. `stamps` and `fields` must be plain
  objects, and `fields` accepts only `createdAt`, `updatedAt`, `createdBy` and `updatedBy`; any
  other name is refused at construction. A caller-supplied value for any enabled `*By` field is
  ALWAYS removed first, so when `actor()` returns `undefined` the field is left unset rather than
  forged. Time is read once per write from `runtime.now()` and written as `stamps.value`: `'date'`
  (default, a `Date`), `'iso-string'` or `'epoch-ms'`; D1, whose `bind()` takes primitives, needs
  one of the last two (the README says so; the D1 behaviour is confirmed against workerd at
  implementation, not verified now). `actor()` is called once per write. Stamped values reach the
  data-change hooks' `after`. Writes through `query()` and the typed Drizzle seam are not stamped
  (README, as for the hooks). Per-tenant services built from `databases(tenant)` stamp when the
  options returned carry `stamps`.
- **Why:** overwriting on create and dropping on update keeps a request body passed straight to
  `create`/`update` from forging attribution (Hibernate's `updatable=false`, Spring Data's auditing
  handler); one layer in `wrapDataSource` covers all seven adapters, where ORM features cover only
  their own.
- **Test home:** `database-plugin/test/unit/write-stamps.test.ts` (each write path; overwrite and
  strip; a forged `*By` removed when `actor()` returns `undefined`; each `value` form; a watched
  entity's outer write stamped once; unlisted entity untouched; a field renamed and one disabled;
  `*By` without `actor` refused; `undefined` actor; one clock read per write; a data-change event's
  `after` carries the stamps; the caller's object not mutated).

### 3.8 The current user comes from an application-supplied `actor` function (D8)

- **Decision:** the framework does not find the current user; `stamps.actor` is the application's
  (Spring Data's `AuditorAware`). The database README carries a tested recipe: a small application
  plugin creates a context with `ctx.runtime.createAsyncContext()` (M148's seam), registers a global
  middleware that runs `next()` inside it holding `ctx.request.user?.id`, and `actor` reads it.
- **Why:** the kernel has no ambient request context (§1), and adding one is a kernel contract
  change beyond stamping; a function keeps background jobs (no request) and system actors
  expressible.
- **Test home:** `write-stamps.test.ts` (an `actor` reading an async context set by a kernel
  middleware stamps the signed-in user; a write outside any request stamps nothing for `*By`); the
  recipe fence compiles under the docs fence gate.

### 3.9 Recording fakes: `fakeMailer()`, `fakeQueue()`, `fakeNotifier()` (D9)

- **Decision:** `@setu-ts/testing` exports three factories returning objects that implement the
  `common` interface and record every call, used through
  `overrideCapability(CAPABILITIES.MAIL, mail)` (likewise `QUEUE`, `NOTIFICATION`). Each has a
  read-only record (`sent` for mail and notifications, `added` for jobs),
  `assertSent(predicate?, times?)`, `assertNotSent(predicate)`, `assertNothingSent()` (queue:
  `assertAdded`, `assertNotAdded`, `assertNothingAdded`), and `clear()`. Assertions throw `Error`
  with the recorded entries summarised (no test-runner import). `fakeQueue` does NOT run jobs on
  `add`; `runAll()` runs each recorded job once through the processor registered with `process()`
  and records its outcome, which `getJob` reports (Rails' `perform_enqueued_jobs`).
  `fakeMailer.sendTemplate` records the template name and data without rendering. Built against
  M149's `common` after M149 merges.
- **Why:** Laravel's fakes record and do not run jobs; Rails runs them only on request, which keeps
  a test that asserts enqueueing from also running the job.
- **Test home:** `testing/test/unit/fakes.test.ts` (each assertion passing and failing with its
  message; `runAll` with a processor, a throwing processor, no processor) and
  `testing/test/integration/fakes-override.test.ts` (an app's real mail, queue and notification
  providers replaced through `overrideCapability`; a route's sends and jobs recorded).

### 3.10 Password-reset and email-confirm routes stay application-owned (D10)

- **Decision:** no routes ship. M147's README stance stands ("The application owns the routes and
  pages"). A hand-over note asks the CLI lane whether `setu add auth` (or `g module`) should
  generate the two routes and pages into the project over the existing `IAccountFlows`, as Rails 8's
  authentication generator does.
- **Why:** the pages, link URLs, rate limits and enumeration rules are the application's; the
  screening splits across frameworks (§0.1 row 5), and the generator form fits a scaffold-first CLI
  without fixing page shapes in a library.
- **Test home:** none in this milestone (no code); the hand-over note is the deliverable.

### 3.11 Carried M148 follow-ups (handed over by the M148 session at the maintainer's request)

- **Decision (F1):** `AuthPlugin` drains account flows in `onShutdown` as well as `onStopping`
  (`packages/auth-plugin/src/plugin/auth-plugin.ts:215`), as M148 did for authentication events
  (`:475-476`): the kernel runs `onStopping` before its request drain, so a flow a still-running
  request starts after `onStopping` was never awaited. `CHANGELOG.md` line under Fixed.
- **Decision (F2):** `scripts/generate-package-exports.ts` (`pnpm run docs:exports`) rewrites only
  the exports table's own span; today it also deletes the prose paragraph after the table
  (`packages/websocket-plugin/README.md`, seen in M148's gate).
- **Why:** both are defects in merged code with a known fix and no design choice; they ride on this
  branch so they reach `develop` without a separate review round.
- **Test home:** `auth-plugin/test/unit/account-flows-drain.test.ts` (a flow started by a request
  after `onStopping` ran, still pending at `onShutdown`, is awaited; fails without the fix);
  `test/unit/generate-package-exports.test.ts` (a README with prose right after the table keeps it;
  fails without the fix).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. `CapabilityServices.cache` keeps `ICacheStore` (§3.5);
`IDatabaseService` gains a supertype only. Behaviour change for applications: a `@Cacheable` over a
provider without `getOrSet` refuses the start (new decorator, no prior behaviour).

| Exported symbol                         | Kind              | Consumer / real code path that READS it                                                                                |
| --------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ITransactionRunner`                    | type (`common`)   | `@Transactional`'s replacement resolves the database token as it; `IDatabaseService` extends it                        |
| `ICacheService`, `GetOrSetOptions`      | types (`common`)  | `@Cacheable`/`@CacheEvict` replacements resolve the cache token as it; `CacheService implements` it; §3.6's start walk |
| `Transactional`, `TransactionalOptions` | decorator, type   | applications; `DecoratorPlugin` binds and checks it (§3.1, §3.6)                                                       |
| `Cacheable`, `CacheableOptions`         | decorator, type   | applications; `DecoratorPlugin` binds and checks it                                                                    |
| `CacheEvict`, `CacheEvictOptions`       | decorator, type   | applications; `DecoratorPlugin` binds and checks it                                                                    |
| `DecoratedMethodUnboundError`           | class (decorator) | thrown by every replacement method on an unbound instance                                                              |
| `WriteStampOptions`                     | type (database)   | `DatabasePluginOptions.stamps`, read by `write-stamps.ts`                                                              |
| `fakeMailer`, `FakeMailer`              | function, type    | application tests, with `overrideCapability(CAPABILITIES.MAIL, …)`                                                     |
| `fakeQueue`, `FakeQueue`                | function, type    | application tests, with `overrideCapability(CAPABILITIES.QUEUE, …)`                                                    |
| `fakeNotifier`, `FakeNotifier`          | function, type    | application tests, with `overrideCapability(CAPABILITIES.NOTIFICATION, …)`                                             |

### 4.1 Options — every option names its consumer

| Option                                              | Consumer                     | Behavior (per implementation)                                         |
| --------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------- |
| `TransactionalOptions.database`                     | `@Transactional` replacement | token `database.<name>` instead of `database`                         |
| `TransactionalOptions.isolation`                    | `@Transactional` replacement | passed to `transaction()`; a mismatch with an open join throws (M148) |
| `CacheableOptions.key`                              | `@Cacheable` replacement     | required; the `getOrSet` key                                          |
| `CacheableOptions.ttlSeconds`, `staleSeconds`       | `@Cacheable` replacement     | forwarded as `GetOrSetOptions`, the same on every store               |
| `CacheableOptions.cache`, `CacheEvictOptions.cache` | both replacements            | token `cache.<name>` instead of `cache`                               |
| `CacheEvictOptions.key`, `allEntries`               | `@CacheEvict` replacement    | `delete(key)` or `clear()`; exactly one                               |
| `WriteStampOptions.entities`                        | `write-stamps.ts`            | only listed entities are stamped                                      |
| `WriteStampOptions.fields`                          | `write-stamps.ts`            | rename or disable (`false`) each field                                |
| `WriteStampOptions.actor`                           | `write-stamps.ts`            | read once per write for `*By`; required when a `*By` field is on      |
| `WriteStampOptions.value`                           | `write-stamps.ts`            | the stamp's form: `Date` (default), ISO string or epoch milliseconds  |

## 5. Implementation files

Files M149 also edits are marked **(shared with M149)**; M151's change in each is additive lines,
and M149 merges first (agreed with the M149 session 2026-12-11).

| File                                                                                                                  | Purpose                                                                                       |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `packages/common/src/services/transaction-runner.ts` (new)                                                            | `ITransactionRunner`                                                                          |
| `packages/common/src/services/cache.ts`                                                                               | `ICacheService`, `GetOrSetOptions`                                                            |
| `packages/common/src/index.ts` **(shared with M149)**                                                                 | barrel lines                                                                                  |
| `packages/decorator-plugin/src/decorators/transactional.ts` (new)                                                     | `@Transactional`                                                                              |
| `packages/decorator-plugin/src/decorators/caching.ts` (new)                                                           | `@Cacheable`, `@CacheEvict`                                                                   |
| `packages/decorator-plugin/src/metadata/method-binding.ts` (new)                                                      | binding table, replacement builder, `DecoratedMethodUnboundError`                             |
| `packages/decorator-plugin/src/metadata/metadata-store.ts` **(shared with M149)**                                     | `MethodMeta` fields for the three decorators                                                  |
| `packages/decorator-plugin/src/plugin/decorator-plugin.ts`                                                            | bind in `instantiate`, factory provider in `registerInContainer`, `onInit` check              |
| `packages/decorator-plugin/src/index.ts` **(shared with M149)**                                                       | exports                                                                                       |
| `packages/decorator-plugin/package.json`                                                                              | `database-plugin`, `cache-plugin` as `devDependencies` (integration suites)                   |
| `packages/database-plugin/src/services/write-stamps.ts` (new)                                                         | the stamp layer                                                                               |
| `packages/database-plugin/src/services/database-service.ts`                                                           | calls the layer in `wrapDataSource`                                                           |
| `packages/database-plugin/src/interfaces/index.ts`, `plugin/database-plugin.ts`, `src/index.ts`                       | option, validation, `IDatabaseService extends ITransactionRunner`, export                     |
| `packages/cache-plugin/src/interfaces/index.ts`, `services/cache-service.ts`, `src/index.ts`                          | `GetOrSetOptions` re-exported from `common`; `implements ICacheService`                       |
| `packages/testing/src/fakes/{mailer,queue,notifier}.ts` (new), `src/index.ts`                                         | the three fakes                                                                               |
| `packages/testing/package.json`                                                                                       | `mail-plugin`, `queue-plugin`, `notification-plugin` as `devDependencies` (integration suite) |
| `packages/auth-plugin/src/plugin/auth-plugin.ts`                                                                      | F1: `onShutdown` drain                                                                        |
| `scripts/generate-package-exports.ts`                                                                                 | F2: rewrite only the table span                                                               |
| READMEs, agent cards, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/decorators.md` **(shared with M149)**, `ARCHITECTURE.md` | docs, C1–C3                                                                                   |

M151 edits neither `decorators/ingress.ts` nor `plugin/ingress-registration.ts` (M149), nor any file
in `cli`, `sdk`, `runtime`, or the queue, messaging, worker-pool, notification, storage and mail
plugins.

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                         | src covered                                                           | Key assertions (and the signature each call type-checks against)                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `decorator-plugin/test/unit/method-interception.test.ts`                                                                          | `method-binding.ts`, `decorator-plugin.ts`                            | registry and DI binding; two apps; unbound throws; stacking; self-invocation; scope kept; start refusals (§3.6)                    |
| `decorator-plugin/test/integration/transactional.test.ts`                                                                         | `transactional.ts`                                                    | commit, rollback, join, named database, isolation; parity with a hand-written `transaction()` under non-default options (§3.2)     |
| `decorator-plugin/test/integration/caching.test.ts`                                                                               | `caching.ts`                                                          | §3.3 and §3.4 cases; parity with hand-written `getOrSet`/`delete` on a named cache with `staleSeconds`                             |
| `decorator-plugin/test/integration/decorated-transaction-cache.test.ts`                                                           | `transactional.ts`, `caching.ts` with real database and cache plugins | `@Cacheable` inside `@Transactional`: a rollback caches nothing; `@CacheEvict` inside a commit leaves the key empty (M148 D26/D29) |
| `database-plugin/test/unit/write-stamps.test.ts`                                                                                  | `write-stamps.ts`, `database-service.ts`, `database-plugin.ts`        | §3.7 and §3.8 cases on the memory adapter                                                                                          |
| `database-plugin/test/integration/write-stamps-postgres.test.ts`                                                                  | the same, through Drizzle and Prisma                                  | guarded real PostgreSQL: stamped columns read back as timestamps; `updateWhere` and `updateVersioned` stamp                        |
| `cache-plugin/test/unit/cache-service.test.ts` (extended)                                                                         | `cache-service.ts`                                                    | `CacheService` assignable to `ICacheService`; the re-exported `GetOrSetOptions` is the `common` type                               |
| `testing/test/unit/fakes.test.ts`                                                                                                 | `fakes/*.ts`                                                          | every assertion passes and fails with its message; `runAll`; `getJob`; `clear`                                                     |
| `testing/test/integration/fakes-override.test.ts`                                                                                 | `fakes/*.ts` through `overrideCapability`                             | the real mail, queue and notification plugins replaced; a route's sends and jobs recorded                                          |
| `testing/test/unit/barrel.test.ts`, `decorator-plugin/test/unit/barrel.test.ts` (extended, or the package's existing export test) | `src/index.ts`                                                        | every new export present                                                                                                           |
| `auth-plugin/test/unit/account-flows-drain.test.ts`                                                                               | `auth-plugin.ts` (F1)                                                 | §3.11 F1                                                                                                                           |
| `test/unit/generate-package-exports.test.ts`                                                                                      | `scripts/generate-package-exports.ts` (F2)                            | §3.11 F2                                                                                                                           |

The `decorator-plugin` integration suites need `database-plugin` and `cache-plugin` as
`devDependencies` (test-only; the published package still depends on `common` alone).

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m151-decorator-ergonomics
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run check:docs
pnpm run test:tooling
pnpm test:coverage packages/common packages/decorator-plugin packages/database-plugin packages/cache-plugin packages/testing packages/auth-plugin
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify <version>   # decorator-plugin's and testing's package.json gain devDependencies
pnpm run ci:local --include compat --include node-build   # merge gate, through setu-suite-queue
```

Implementers end with `setu-handback-gate --no-suites`; the reviewing session runs the full
`setu-handback-gate`.

## 8. Risks & mitigations

- A DI `useFactory` provider behaves differently from `useClass` (disposal, scope, graph check) →
  `method-interception.test.ts` runs a scoped and a disposable decorated class through `DiPlugin`.
- The replacement changes `this` or loses a stacked decorator's metadata → a stacking test with
  `@Post`, `@Transactional` and `@Cacheable` on one controller method, through `inject`.
- A tenant-scoped `@Cacheable` key without the tenant leaks data across tenants → README warning,
  agent-card line, and audit obligation O2.
- Two writers of `metadata-store.ts` (M149 piece 2) → M151's edit is additive fields only; whichever
  merges second resolves the conflict on its own branch.
- `IQueue` changes again before M149 merges → the fakes piece starts only after M149 is on
  `develop`.

## 9. Out of scope

- `@CachePut`, `condition`/`unless`, `sync` and an expression language: a key function and
  `getOrSet`'s existing coalescing cover the asked-for cases; no milestone.
- Cache tags (gap hunt; no milestone).
- Independent inner transactions (`REQUIRES_NEW`) and savepoints, as M148 §9.
- Fakes for storage, events and cache, and a fake clock (gap-hunt testing rows; no milestone).
- Password-reset and email-confirm routes (§3.10; CLI hand-over).
- The `setu check` finding (§3.6; CLI hand-over).

## 10. Design security review

The committed-tree security audit runs before merge, following
`.roo/skills/security-audit/SKILL.md`, in a fresh context handed only this plan, the branch, the
commit and the reports.

**Assets.** The atomicity of a decorated call; cached values across tenants and callers; the
attribution columns (`createdBy`, `updatedBy`, `createdAt`).

**Attackers and faults.** A request body carrying `createdBy`, `createdAt` or `updatedBy`; a
decorated method called on an instance the plugin never built; a decorated method that throws; a
tenant-scoped method cached under a key without the tenant; a key function that throws.

**Obligations (each becomes an audit probe with a positive control).**

| #   | Obligation                                                                                                                                                                                            | Probe                                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| O1  | A caller-supplied `createdBy`/`createdAt` never reaches storage on a stamped entity's create or update; `updatedBy` is the actor's, and a forged `*By` is removed when `actor()` returns `undefined`. | `create`/`update`/`updateWhere`/`updateVersioned` with forged fields, with and without an actor; read back |
| O2  | `@Cacheable` never derives a key: two calls with different keys never share a value; the docs state the tenant rule.                                                                                  | two tenants, keys with and without the tenant segment                                                      |
| O3  | A decorated call that throws commits nothing and caches nothing, and `@CacheEvict` evicts nothing.                                                                                                    | a throwing method under each decorator                                                                     |
| O4  | An unbound decorated method never runs its body undecorated.                                                                                                                                          | a `new` instance's call throws before the body's side effect                                               |
| O5  | A decorated class bound in one application never uses another application's services.                                                                                                                 | two apps, two memory databases, one class                                                                  |

**Negative controls.** Remove the create overwrite, remove the update strip, make the unbound path
run the original method, and bind per class instead of per instance: each must make its probe fail,
then be restored.

## 11. Framework survey (primary sources, fetched 2026-12-11)

Full notes: `m151-framework-survey.md` in the session notes folder.

1. **Transactions.** Spring `@Transactional`
   (https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/annotations.html,
   https://docs.spring.io/spring-framework/reference/data-access/transaction/declarative/tx-propagation.html);
   `@nestjs-cls/transactional`
   (https://papooch.github.io/nestjs-cls/plugins/available-plugins/transactional);
   `typeorm-transactional`
   (https://raw.githubusercontent.com/Aliheym/typeorm-transactional/master/README.md); .NET
   `TransactionScope`
   (https://learn.microsoft.com/en-us/dotnet/framework/data/transactions/implementing-an-implicit-transaction-using-transaction-scope);
   ABP unit of work
   (https://abp.io/docs/latest/framework/architecture/domain-driven-design/unit-of-work).
2. **Caching.** Spring cache annotations
   (https://docs.spring.io/spring-framework/reference/integration/cache/annotations.html); NestJS
   caching
   (https://raw.githubusercontent.com/nestjs/docs.nestjs.com/master/content/data/caching.md); .NET
   HybridCache (https://learn.microsoft.com/en-us/aspnet/core/performance/caching/hybrid);
   `@type-cacheable/core`
   (https://raw.githubusercontent.com/joshuaslate/type-cacheable/main/README.md); Laravel cache
   (https://laravel.com/docs/12.x/cache).
3. **Stamping.** Spring Data auditing
   (https://docs.spring.io/spring-data/jpa/reference/auditing.html); Eloquent
   (https://laravel.com/docs/12.x/eloquent); Prisma schema reference
   (https://www.prisma.io/docs/orm/reference/prisma-schema-reference); Drizzle column types
   (https://orm.drizzle.team/docs/column-types/pg); Django fields
   (https://docs.djangoproject.com/en/5.2/ref/models/fields/); EF Core events
   (https://learn.microsoft.com/en-us/ef/core/logging-events-diagnostics/events).
4. **Fakes.** Laravel mail, queues, notifications (https://laravel.com/docs/12.x/mail,
   https://laravel.com/docs/12.x/queues, https://laravel.com/docs/12.x/notifications); Rails testing
   (https://guides.rubyonrails.org/testing.html); Django test tools
   (https://docs.djangoproject.com/en/5.2/topics/testing/tools/); NestJS mail
   (https://raw.githubusercontent.com/nestjs/docs.nestjs.com/master/content/application/mail.md).
5. **Reset routes.** ASP.NET `MapIdentityApi`
   (https://learn.microsoft.com/en-us/aspnet/core/security/authentication/identity-api-authorization);
   Fortify (https://laravel.com/docs/12.x/fortify); Django auth
   (https://docs.djangoproject.com/en/5.2/topics/auth/default/); Rails 8 generator
   (https://raw.githubusercontent.com/rails/rails/main/railties/lib/rails/generators/rails/authentication/authentication_generator.rb);
   NestJS authentication
   (https://raw.githubusercontent.com/nestjs/docs.nestjs.com/master/content/security/authentication.md);
   better-auth (https://www.better-auth.com/docs/authentication/email-password).
