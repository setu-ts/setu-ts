# Milestone 143t — Identity, Tenancy and Shared Caches (`@setu-ts/auth-plugin`, `multi-tenancy-plugin`, `cache-plugin`, `database-plugin`, `audit-plugin`)

> **Status:** Planning. Branch: `feat/m143t-identity-tenancy-caches`, cut from `origin/develop` at
> `4640db099`. `develop` and `main` are protected — all work (implementation + fixes) stays on this
> one branch until it merges via a single merge request. Lane: Identity (the only letter in it).
> Ships in `0.14.0`. Security-audited (§10). The maintainer approved all nine design decisions in §3
> (D1–D9, each the recommended option, with a framework comparison) on 2026-12-04, including D8, the
> JSDoc-only out-of-lane edit to two `common` contracts.

**Dependencies on other lanes, stated first.**

- **No signature change to an existing `common` contract.** Two `common` JSDoc blocks describe
  behaviour this letter changes and must be corrected in the same merge request:
  `IMultiTenancyService.prefixCacheKey` (`packages/common/src/services/tenancy.ts:154-164`, "joined
  by the separator") and `ICacheStore.set` (`packages/common/src/services/cache.ts:28-36`, which
  defines no TTL edge cases). `common` belongs to the Pipeline lane (M143s). The edit is JSDoc only,
  no type changes, and is asked of the maintainer as an out-of-lane edit (decision D8), the way
  M143h's D-1 was.
- **Halves owned elsewhere, reported and not edited:** V13-311's `decorator-plugin` half
  (`injection.ts:86,129`, `ICacheService` in examples) is listed in M143s; the Workers KV half of
  V13-294 (`cloudflare-plugin` `KvCacheStore`, Background lane, M143v) is in §0.2.
- `messaging-plugin`'s test fixture `tenant-behaviour.test.ts:72` implements `prefixCacheKey` as a
  stub; it does not call the real service and is not changed.

## 0. Objective & scope

A refreshed token carries the user's current roles, and a disabled user cannot refresh; a rotated
refresh-token family has an absolute end. A tenant cache key cannot be forged by another tenant's
id. `cacheMiddleware` never replays a response to a request whose method is not `GET` or `HEAD`.
`uow.commit()` and `uow.rollback()` inside `transaction()` fail before reaching the adapter, and the
`UnitOfWork` documentation matches the code. Every `cache-plugin` store treats a non-positive TTL as
"already expired" and a fractional TTL to the millisecond, and the memory store keeps a copy, not
the caller's object. The database audit query treats an empty-string filter as a filter. Two rate
limiters sharing a store count separately unless they share a policy name and window. The
`findPage`, `getRepository` link and `AuthPlugin` capability documentation matches the code.

- **In scope:** V13-280 (High), V13-284 (High), V13-285 (High), V13-288, V13-294, V13-295, V13-297,
  V13-298, V13-311 (`database-plugin` half), V13-316. The design security review (§10) and the
  committed-tree security audit before merge.
- **NOT this milestone:** a "revoke every refresh token of a user" store method (§9); the
  `decorator-plugin` half of V13-311 (M143s); the `KvCacheStore` non-finite TTL half (M143v, §0.2);
  the `0.14.0` published re-run that closes the rows (milestone-wide, after the release).

### 0.1 Measured on this branch (2026-12-04, source at `4640db099`)

The gap-hunt probes (`smoke/gap-hunt-2026-12-04/probes/`, git-excluded) were re-run with `node`
against this branch's `tsc -b` output. Output kept in the session notes folder
(`m143t-evidence/probes-before-4640db099.txt`). Each becomes a failing-first test in §6.

| Row     | Probe                                           | Measured                                                                                                    |
| ------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| V13-280 | `security/s-1-refresh-stale-principal.mjs`      | role removed: refresh mints `roles=["admin"]`, `/admin` 200; user disabled: refresh still 200               |
| V13-284 | `data/d-d1-tenant-cache-key.mjs`                | `prefixCacheKey('a:b','c') === prefixCacheKey('a','b:c')`; tenant `a:b` reads tenant `a`'s value            |
| V13-285 | `data/d-d4-cache-post.mjs`                      | `POST item=B` gets `X-Cache: HIT` and `item=A`'s body; handler ran once                                     |
| V13-288 | `data/d-d2-uow-commit.mjs`                      | `uow.commit()` → adapter `[commit, commit, rollback]`, throws, row persisted; `uow.rollback()` never called |
| V13-294 | `data/d-d3-ttl-edges.mjs`                       | ttl 0/−1: Redis `SET` with no expiry, memory `null`; ttl 1.5: Redis `EX 1.5`                                |
| V13-295 | `data/d-d5-memory-aliasing.mjs`                 | memory `get` returns the stored object itself; caller mutations visible                                     |
| V13-297 | `identity-ops/i-d2-audit-empty-filter.mjs`      | `query({userId:''})`: database 3 rows (`where` undefined), memory 0 rows                                    |
| V13-298 | `identity-ops/i-d3-rate-limit-shared-store.mjs` | shared store: `/search` 429 after three uploads; fourth upload inside the hour 200                          |
| V13-311 | `data/d-d6-docs.mjs`                            | memory `findPage` returns rows and a cursor, against a JSDoc that says every adapter refuses                |
| V13-316 | `identity-ops/i-d4-authplugin-provides.mjs`     | JSDoc names 4 capabilities; `provides` holds up to 6                                                        |

### 0.2 Needs outside the Identity lane (reported, not edited here)

- **V13-294, Workers KV half (M143v, `cloudflare-plugin`).** `KvCacheStore.set`
  (`kv-cache-store.ts:96-107`) already treats ttl ≤ 0 as expired (logical `expiresAt = now`) and
  honours a fractional TTL logically, so D4 needs no KV change for those cases. A `NaN` or infinite
  TTL reaches `physicalTtlSeconds` (`kv-envelope.ts:126-128`) as `NaN`/`Infinity`; the refusal D4
  adds to the `cache-plugin` stores is reported to M143v for the KV store.

## 1. Contracts verified from SOURCE (not names)

| Reference                                  | Source (file:line)                                                          | Verified surface / fact                                                                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RefreshTokenService`                      | `packages/auth-plugin/src/services/refresh-token-service.ts:73-284`         | `issue`, `refresh`, `revoke`; `refresh()` mints from `record.principal` (:227), successor `expiresAt = now + refreshTokenExpiresIn` (:133), no absolute cap    |
| `RefreshTokenOptions`                      | `refresh-token-service.ts:34-55`                                            | `jwt`, `store`, `runtime`, `accessToken?`, `refreshTokenExpiresIn?`, `accessTokenRevocationStore?`; no principal re-read                                       |
| `RefreshTokenRecord` / `RefreshTokenStore` | `packages/auth-plugin/src/stores/refresh-token-store.ts:13-86`              | record holds `principal` snapshot, `expiresAt`, `familyId?`; store has `save/get/revoke/rotate/revokeFamily`, no per-user index                                |
| `RefreshPrincipal`                         | `packages/auth-plugin/src/interfaces/index.ts:715-717`                      | `(stored: IPrincipal) => IPrincipal \| null \| Promise<…>`; `null` makes the request anonymous (`signIn.refreshPrincipal`, :918-925) — the shape D1 reuses     |
| `IMultiTenancyService.prefixCacheKey`      | `packages/common/src/services/tenancy.ts:154-164`                           | `(tenantId, key) => string`; JSDoc: "joined by the separator"                                                                                                  |
| `MultiTenancyService.prefixCacheKey`       | `packages/multi-tenancy-plugin/src/services/multi-tenancy-service.ts:125`   | `` `${tenantId}${this.separator}${key}` ``                                                                                                                     |
| tenant middleware prefix stamp             | `packages/multi-tenancy-plugin/src/middleware/tenant-middleware.ts:223-227` | the only shipped caller: `prefixCacheKey(resolved.id, '')` → `ctx.state`, read by `getTenantCachePrefix` (:49)                                                 |
| `tenantSegment`                            | `packages/cache-plugin/src/utils/cache-key.ts:41-47`                        | `t:<len>:<id>\|` — the length-prefix precedent D2 follows                                                                                                      |
| `cacheMiddleware`                          | `packages/cache-plugin/src/middleware/cache-middleware.ts:78-151`           | no method check; key `method:url` (`cache-key.ts:23-25`)                                                                                                       |
| `ICacheStore.set`                          | `packages/common/src/services/cache.ts:28-36`                               | `ttlSeconds` "omit for the store default"; no edge cases defined                                                                                               |
| `MemoryStore.set`                          | `packages/cache-plugin/src/stores/memory-store.ts:107-117`                  | `expiresAt = clock() + ttl*1000`; stores `value` by reference; `get` returns it (:101-104)                                                                     |
| `RedisStore.set`                           | `packages/cache-plugin/src/stores/redis-store.ts:321-335`                   | `EX ttl` when `ttl > 0`, otherwise no expiry                                                                                                                   |
| `IRedisClient.set`                         | `packages/cache-plugin/src/interfaces/index.ts:112`                         | `(key, value, ttlMode?: 'EX', ttlSeconds?)`; ioredis and the `fromNodeRedis` adapter (`common/src/redis/node-redis-adapter.ts:324`) pass any arguments through |
| `CacheService`                             | `packages/cache-plugin/src/services/cache-service.ts:59-79`                 | applies `defaultTtl` when `set()` omits it; no validation                                                                                                      |
| `DatabaseService.transaction`              | `packages/database-plugin/src/services/database-service.ts:378-428`         | builds `UnitOfWork`, then calls `txn.commit()` / `txn.rollback()` directly on the adapter handle                                                               |
| `UnitOfWork`                               | `packages/database-plugin/src/unitOfWork/unit-of-work.ts:23-89`             | public `commit()`/`rollback()` call the adapter; JSDoc says the service calls `rollback()`; constructed only by `database-service.ts:402`                      |
| `IUnitOfWork`                              | `packages/database-plugin/src/interfaces/index.ts:193-204`                  | `getRepository` only — `commit`/`rollback` are not on the interface                                                                                            |
| `DatabaseAuditStorage.query`               | `packages/audit-plugin/src/storage/database-audit.ts:58-64`                 | truthiness checks (`if (criteria?.userId)`) drop `''`                                                                                                          |
| `AuditQuery`                               | `packages/audit-plugin/src/interfaces/index.ts:53-70`                       | each field "matches entries whose … equals this value exactly"                                                                                                 |
| `rateLimitMiddleware`                      | `packages/auth-plugin/src/middleware/rate-limit-middleware.ts:170-212`      | key `keyGenerator(ctx)` (:211); `policyName` default `'default'` (:170); `windowMs` passed to `store.increment`                                                |
| `RateLimitStore`                           | `packages/auth-plugin/src/stores/rate-limit-store.ts:21-29`                 | `increment(key, windowMs)`, `reset(key)`                                                                                                                       |
| `BaseRepository.findPage` JSDoc            | `packages/database-plugin/src/repositories/base-repository.ts:185-200`      | says the data source lacks `findPage` "which is true for" shipped adapters; the probe shows memory implements it                                               |
| `RepositoryOverrides` link                 | `packages/database-plugin/src/interfaces/index.ts:929-931`                  | `{@linkcode IRepository.getRepository}` — `IRepository` has no such member                                                                                     |
| `AuthPlugin` JSDoc / `provides`            | `packages/auth-plugin/src/plugin/auth-plugin.ts:77-83`, `:727`              | JSDoc lists JWT, AUTH, AUTHORIZATION, AUTHORIZATION_POLICIES; `provides` adds `authorization-diagnostics` always and `auth-session` with `signIn`              |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                    | Resolution (picked side)                 | Doc deliverable (same PR)                                                                          |
| --- | ------------------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| C1  | `UnitOfWork.rollback` JSDoc says the service calls it; the service calls the adapter        | Code (the service owns finalization, D5) | `unit-of-work.ts` JSDoc; `database-plugin` README transaction section                              |
| C2  | `AuditQuery` says exact match; the database backend ignores `''`                            | `AuditQuery` (D6)                        | none beyond the code fix                                                                           |
| C3  | `findPage` JSDoc says shipped adapters refuse; they implement it                            | Code                                     | `base-repository.ts` JSDoc                                                                         |
| C4  | `AuthPlugin` JSDoc names four capabilities; up to six are provided                          | Code                                     | `auth-plugin.ts` JSDoc; README and agent card capability lists checked                             |
| C5  | `prefixCacheKey` JSDoc and PUBLIC_API example (`'acme:users:list'`) describe the plain join | The length-prefixed format (D2)          | `common` `tenancy.ts` JSDoc (D8), PUBLIC_API example, `multi-tenancy-plugin` README and AGENT_CARD |

## 3. Design decisions

### 3.1 Refresh re-reads the principal, and a family has an absolute end (V13-280, D1)

- **Decision:** `RefreshTokenOptions` gains a REQUIRED `resolvePrincipal: RefreshPrincipal` (the
  existing exported type) and an optional `refreshTokenFamilyMaxAge?: string` (default `'30d'`).
  `refresh()` calls `resolvePrincipal(record.principal)` after the record checks and before minting.
  A returned principal is minted, and stored as the successor's snapshot. `null` refuses: the whole
  family and its paired access tokens are revoked (as on replay) and `refresh()` returns `null`. A
  returned principal whose `id` differs from the stored one is refused the same way. A throw
  propagates unchanged and revokes nothing (a lookup fault must not sign everyone out). Each record
  carries `familyExpiresAt` (set at `issue()`, copied on rotation); a successor's `expiresAt` and
  its JWT lifetime are `min(now + refreshTokenExpiresIn, familyExpiresAt)`, and a family past
  `familyExpiresAt` is refused like an expired token. An application that wants the old snapshot
  behaviour passes `resolvePrincipal: (stored) => stored`, written out so the choice is visible.
- **Why:** the snapshot is the defect; the shape and `null` semantics already exist for
  `signIn.refreshPrincipal`, so one rule covers sessions and refresh tokens. The family cap bounds
  how long any single sign-in can be extended even with a permissive resolver.
- **Test home:** `refresh-token-resolve-principal.test.ts` (role change, `null`, id mismatch, throw,
  family cap, JWT `exp` capped); `refresh-rate-limit-integration.test.ts` through a kernel app.

### 3.2 Tenant cache keys are length-prefixed (V13-284, D2, D8)

- **Decision:** `prefixCacheKey(tenantId, key)` returns
  `` `${tenantId.length}${separator}${tenantId}${separator}${key}` `` (`4:acme:users:list` with the
  default separator). The middleware's `ctx.state` prefix is `prefixCacheKey(id, '')`, so
  `getTenantCachePrefix` returns `4:acme:` and a caller's `prefix + key` stays unambiguous.
- **Why:** the boundary becomes decidable for any id and any separator, matching `cache-plugin`'s
  `tenantSegment`. Existing entries become unreachable once (a cold cache), which is safe.
- **Test home:** `multi-tenancy-service.test.ts` (the forgery pair differs for `:`, `::`, `/`);
  `multi-tenancy-kernel.test.ts` (tenant `a:b` cannot read tenant `a`'s value through the stamp).

### 3.3 `cacheMiddleware` caches `GET` and `HEAD` only (V13-285, D3)

- **Decision:** a request whose method is neither `GET` nor `HEAD` passes straight to `next()`: no
  lookup, no store, no coalescing and no `X-Cache` header. No new option.
- **Why:** the key cannot see a request body, so any other method can replay one caller's response
  to another; RFC 9111 makes only those two methods cacheable by default.
- **Test home:** `cache-integration.test.ts`, through a kernel app (POST, PUT, PATCH, DELETE each
  run the handler twice and store nothing; HEAD and GET still HIT).

### 3.4 TTL edge cases are defined once and honoured by every `cache-plugin` store (V13-294, D4)

- **Decision:** `ttlSeconds ≤ 0` means already expired: `set` stores nothing and removes any
  existing entry (memory deletes; Redis `DEL`). A fractional TTL is honoured to the millisecond:
  memory as today, Redis with `PX <ceil(ttl × 1000)>` (`IRedisClient.set`'s mode widens to
  `'EX' | 'PX'`). `NaN` or `±Infinity` throws a `RangeError` from `set` before any store call, and
  the same check refuses a `CacheService`/`CachePlugin` default TTL at construction. One internal
  helper (`src/utils/ttl.ts`) classifies a TTL; both stores and `CacheService` use it.
  `ICacheStore.set`'s JSDoc states the rule (D8).
- **Why:** memory and Workers KV already treat ≤ 0 as expired, so this is the smallest change that
  makes all stores agree; Redis rejects a non-integer `EX`.
- **Test home:** `memory-store.test.ts`, `redis-store.test.ts` (recording fake: `PX 1500`, `DEL` on
  0), `cache-service.test.ts` (default-TTL refusal), one table test driving both stores over
  `[0, -1, 1.5, NaN, Infinity]`.

### 3.5 `MemoryStore` stores a JSON copy (V13-295, D7)

- **Decision:** `MemoryStore.set` stores `JSON.stringify(value)` and `get` returns `JSON.parse` of
  it, the same round trip the Redis store and Workers KV make, so a value reads back the same on
  every store (a `Date` reads back as a string everywhere). A value `JSON.stringify` cannot encode
  (`undefined`, a function, a `BigInt`, a cycle) throws a `TypeError` from `set`, as it does on
  Redis.
- **Why:** an application tested on the memory store must see the production store's semantics.
- **Test home:** `memory-store.test.ts` (input and output mutation invisible; `Date` round trip
  matches the Redis fake).

### 3.6 `uow.commit()` / `uow.rollback()` inside `transaction()` are refused (V13-288, D5)

- **Decision:** `UnitOfWork` loses its public `commit()` and `rollback()` (they are not on
  `IUnitOfWork`, and the service is their only constructor caller). `DatabaseService.transaction`
  stays the only place that finalizes. A JavaScript caller that still calls `uow.commit()` gets
  `TypeError: uow.commit is not a function` inside `work`, so the service rolls back and nothing is
  committed. The JSDoc and README say: return to commit, throw to roll back.
- **Why:** two owners of one transaction is the defect; TypeScript users get a compile error.
  Prerelease removals ship with a CHANGELOG entry and migration text (AI_GUIDELINES §9).
- **Test home:** `unit-of-work.test.ts` (no `commit`/`rollback` members);
  `database-service-transactions.test.ts` (a `work` that calls a removed member rolls back, adapter
  sees `[rollback]`, row absent).

### 3.7 The database audit query keeps an empty-string filter (V13-297, D6)

- **Decision:** each equality filter is applied when the field is `!== undefined`, so `''` becomes
  `WHERE user_id = ''`. No option.
- **Why:** `AuditQuery` already says exact match; memory and file storage already do this.
- **Test home:** `database-audit.test.ts`; a conformance table over memory, file and database
  storage for `''` on every equality field.

### 3.8 Rate-limit keys carry the policy name and window (V13-298, D9)

- **Decision:** the store key becomes
  `` `p:${policyName.length}:${policyName}|w:${windowMs}|${keyGenerator(ctx)}` ``, around a custom
  `keyGenerator` too. Two limiters with the same `policyName` and `windowMs` share a budget on
  purpose; the README says so.
- **Why:** limiters with different names or windows can no longer move each other's counters, with
  no construction-time registry that would misfire across test apps sharing a store.
- **Test home:** `rate-limit-middleware.test.ts` (the probe's two limiters on one store count
  separately; same name and window share); `redis-rate-limit-prefix.test.ts` (Redis key shape).

### 3.9 Documentation rows (V13-311 database half, V13-316)

- **Decision:** correct `base-repository.ts` `findPage` JSDoc, replace the
  `IRepository.getRepository` link with `IDatabaseService.getRepository`, and list all six
  `AuthPlugin` capabilities with the condition for each. The capability list becomes a test table
  asserting `provides` for each option combination.
- **Test home:** `auth-plugin-options.test.ts` (provides table); `pnpm run check:docs` for the link.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** `RefreshTokenOptions.resolvePrincipal` is required; `UnitOfWork`
loses `commit()`/`rollback()`; `prefixCacheKey`, `cacheMiddleware` and rate-limit key formats change
(stored entries and counters start cold once). Ships in minor `0.14.0`.

| Exported symbol                                                                                                | Kind      | Consumer / real code path that READS it        |
| -------------------------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------- |
| `RefreshTokenOptions` (changed)                                                                                | interface | `RefreshTokenService` constructor              |
| `RefreshTokenRecord.familyExpiresAt` (new, required field; a record without a finite value refuses to refresh) | field     | `RefreshTokenService.refresh` and `createPair` |
| `IRedisClient.set` (mode widened)                                                                              | interface | `RedisStore.set` (`PX`)                        |
| `UnitOfWork` (members removed)                                                                                 | class     | `DatabaseService.transaction`                  |

No new export.

### 4.1 Options — every option names its consumer

| Option                                            | Consumer                      | Behavior (per implementation)                                  |
| ------------------------------------------------- | ----------------------------- | -------------------------------------------------------------- |
| `RefreshTokenOptions.resolvePrincipal` (required) | `RefreshTokenService.refresh` | §3.1; constructor `TypeError` when not a function              |
| `RefreshTokenOptions.refreshTokenFamilyMaxAge`    | `issue()` and `refresh()`     | parsed by `parseDuration` at construction; caps family and JWT |

## 5. Implementation files

| File                                                                       | Purpose                           |
| -------------------------------------------------------------------------- | --------------------------------- |
| `packages/auth-plugin/src/services/refresh-token-service.ts`               | §3.1                              |
| `packages/auth-plugin/src/stores/refresh-token-store.ts`                   | `familyExpiresAt` field and JSDoc |
| `packages/auth-plugin/src/middleware/rate-limit-middleware.ts`             | §3.8                              |
| `packages/auth-plugin/src/plugin/auth-plugin.ts`                           | §3.9 JSDoc                        |
| `packages/multi-tenancy-plugin/src/services/multi-tenancy-service.ts`      | §3.2                              |
| `packages/cache-plugin/src/middleware/cache-middleware.ts`                 | §3.3                              |
| `packages/cache-plugin/src/utils/ttl.ts` (new, internal)                   | §3.4 TTL classification           |
| `packages/cache-plugin/src/stores/memory-store.ts`                         | §3.4, §3.5                        |
| `packages/cache-plugin/src/stores/redis-store.ts`                          | §3.4                              |
| `packages/cache-plugin/src/services/cache-service.ts`                      | §3.4 default-TTL check            |
| `packages/cache-plugin/src/interfaces/index.ts`                            | `IRedisClient.set` mode           |
| `packages/database-plugin/src/unitOfWork/unit-of-work.ts`                  | §3.6                              |
| `packages/database-plugin/src/repositories/base-repository.ts`             | §3.9 JSDoc                        |
| `packages/database-plugin/src/interfaces/index.ts`                         | §3.9 link                         |
| `packages/audit-plugin/src/storage/database-audit.ts`                      | §3.7                              |
| `packages/common/src/services/tenancy.ts`, `cache.ts`                      | JSDoc only (D8)                   |
| READMEs, AGENT_CARDs, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md` | the doc deliverables of §2 and §4 |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                            | src covered                               | Key assertions                                                                        |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- |
| `auth-plugin/test/unit/refresh-token-resolve-principal.test.ts`                                                      | `refresh-token-service.ts`                | §3.1 cases; fails on `4640db099` (stale roles minted)                                 |
| `auth-plugin/test/unit/memory-refresh-token-store.test.ts`                                                           | `refresh-token-store.ts`                  | `familyExpiresAt` survives rotation                                                   |
| `auth-plugin/test/integration/refresh-rate-limit-integration.test.ts`                                                | both, through a kernel app                | role removed → refreshed token 403 on `/admin`; disabled → refresh `null`, access 401 |
| `auth-plugin/test/unit/rate-limit-middleware.test.ts`, `redis-rate-limit-prefix.test.ts`                             | `rate-limit-middleware.ts`                | §3.8                                                                                  |
| `auth-plugin/test/unit/auth-plugin-options.test.ts`                                                                  | `auth-plugin.ts`                          | provides table                                                                        |
| `multi-tenancy-plugin/test/unit/multi-tenancy-service.test.ts`, `test/integration/multi-tenancy-kernel.test.ts`      | `multi-tenancy-service.ts`                | §3.2                                                                                  |
| `cache-plugin/test/integration/cache-integration.test.ts`                                                            | `cache-middleware.ts`                     | §3.3                                                                                  |
| `cache-plugin/test/unit/cache-ttl-and-copy.test.ts` (new; `classifyTtl`, both stores, `CacheService`, `CachePlugin`) | `ttl.ts`, both stores, `cache-service.ts` | §3.4, §3.5                                                                            |
| `database-plugin/test/unit/unit-of-work.test.ts`, `database-service-transactions.test.ts`                            | `unit-of-work.ts`, `database-service.ts`  | §3.6                                                                                  |
| `audit-plugin/test/unit/audit-query-conformance.test.ts`                                                             | `database-audit.ts`                       | §3.7 and the three-backend table                                                      |

Each row's test is shown failing on `4640db099` before its fix lands (the evidence goes in the merge
request). The ten probes are re-run against the final branch as the after proof.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143t-identity-tenancy-caches
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage auth-plugin multi-tenancy-plugin cache-plugin database-plugin audit-plugin common
pnpm run test:deno-lane
pnpm run ci:local --include compat --include node-build   # through setu-suite-queue, one at a time
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
pnpm run check:versions && pnpm run audit:ci && pnpm run check:browser
```

Then the code-review and docs-claims passes, the fresh-context security audit (§10), and the
CodeRabbit CLI until clean.

## 8. Risks & mitigations

- **A required `resolvePrincipal` breaks every existing `RefreshTokenService` construction** → no
  CLI template or example constructs one (checked: only the auth-plugin README and its tests); the
  constructor's `TypeError` names the option and the snapshot opt-out; `docs/upgrading.md` entry.
- **Cold caches and rate-limit counters after the key-format changes** → documented in the
  CHANGELOG; a rate-limit counter restarting once is bounded by one window.
- **JSON copy in `MemoryStore` adds parse cost per hit** → the same cost Redis pays; measured on the
  cache-middleware hit path in the PR.
- **The `common` JSDoc edit crosses into the Pipeline lane** → JSDoc only, asked as D8; if declined,
  the plugin READMEs carry the rule and the `common` text is listed for M143s.

## 9. Out of scope

- **"Revoke every refresh token of a user."** It needs a per-user index on `RefreshTokenStore`, a
  breaking store-port change; `resolvePrincipal` returning `null` (for a user whose stamp or status
  changed) already ends every family at its next refresh. Proposed as a later milestone if wanted.
- The `decorator-plugin` half of V13-311 (M143s) and the KV half of V13-294 (M143v).
- Closing the rows: the `0.14.0` published re-run.

## 10. Design security review

The committed-tree security audit runs before merge, following
`.roo/skills/security-audit/SKILL.md`, in a fresh context handed only this plan, the branch, the
commit and the reports. **Assets.** A user's current authority (roles, permissions, enabled state)
and a token's issued confinement (OAuth scopes, delegation actor); each tenant's cache entries; one
caller's response body; a rate-limit budget; the atomicity of a database transaction; the
completeness of an audit query.

**Attackers and faults.** A demoted or disabled user holding a refresh token; a tenant choosing an
id that holds the separator; a second caller replaying a cached unsafe-method response; a limiter
whose traffic shares a store with another; a faulty resolver (another user's id, a getter, a slow or
throwing lookup); application code calling a removed `uow.commit()`.

**Budgets.** None added: no new per-request structure, so no entry or byte bound is introduced (the
memory cache stays bounded by `maxSize`).

Obligations it probes, each with a positive control:

1. **Refresh cannot outlive the user.** A removed role is absent from the next minted token; a
   `null` resolver revokes the family and its paired access tokens; a resolver throw revokes nothing
   and mints nothing; an id-swapping resolver is refused; no family lives past `familyExpiresAt`, in
   the record or the JWT `exp`.
2. **No tenant key collision.** For tenant ids drawn with every separator character, distinct
   `(tenantId, key)` pairs give distinct keys, through both `prefixCacheKey` and
   `getTenantCachePrefix() + key`.
3. **No cross-request replay.** No method other than `GET`/`HEAD` reads or writes the cache.
4. **Store semantics.** ttl ≤ 0 never leaves a readable entry on any store; memory cache values
   cannot be changed through a caller's reference.
5. **Finalization.** No path commits a transaction whose `work` threw or called a removed member.
6. **Abuse control.** Limiters with different policy names or windows on one store cannot exhaust or
   refill each other.
