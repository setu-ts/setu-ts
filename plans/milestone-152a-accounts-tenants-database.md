# Milestone 152a — Accounts, Tenants and Database

> **Status:** Planning; under plan review, no code before it is clean. Branch:
> `feat/152a-accounts-tenants-database`, targeting `develop`. All work (code and fixes) stays on
> this one branch until it merges via a single PR.

## 0. Objective & scope

Close the 21 rows of the `0.14.0` smoke programme that sit in accounts, tenants and the database (4
High, 6 Medium, 7 Low, 4 carried over from V13). After it, a password reset, a verification and an
access token belong to one tenant and end on time; replaying an old refresh token costs nothing
noticeable; a sign-in flood cannot push a successful sign-in out of the audit; a tenant cannot write
another tenant's row whatever the column's collation; and a missing key, a refused value and an
unmet write concern each have a named answer.

- **In scope:** V14-11, V14-66, V14-67, V14-168 (High); V14-13, V14-52, V14-69, V14-77, V14-169,
  V14-176 (Medium); V14-5, V14-14, V14-44, V14-47, V14-91, V14-110, V14-177 (Low); V13-50, V13-134,
  V13-183, V13-253; and the account-mail sender that V14-12 needs.
- **NOT this milestone:** the mail event source's options (M152b, reusing §3.6's names); the
  scaffold's Drizzle version and `setu add mail`'s sender (M152d); the `exceptions` log line
  (M152c); Drizzle 1.0 and Prisma 8 support (no milestone yet).

## 1. Contracts verified from SOURCE (not names)

| Reference                       | Source (file:line)                                                      | Verified surface / fact                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `IAccountFlows`                 | `packages/common/src/services/account-flows.ts:60`                      | Four methods; none takes a tenant or a request                                                                                                 |
| `AccountDirectory`              | `packages/auth-plugin/src/interfaces/index.ts:516`                      | `findByEmail(email)`, `findById(id)`, `setPasswordHash(id, hash, condition)`, `markEmailVerified(id, email)`; none takes a tenant              |
| `AccountMailOptions`            | `packages/auth-plugin/src/interfaces/index.ts:572`                      | `template` and `subject` only                                                                                                                  |
| `SessionStamp`                  | `packages/auth-plugin/src/interfaces/index.ts:911`                      | `(principal) => string \| null \| Promise`; the flows call it with `{ id }` only (`accounts/account-flows.ts`, `#stamp`)                       |
| Reset and verification binding  | `packages/auth-plugin/src/accounts/account-flows.ts`                    | `[email, passwordHash]` and `[email]`; the token value is `{ sub }`                                                                            |
| Tenant binding of a signed URL  | `packages/auth-plugin/src/signing/signed-values.ts:463-479`             | Precedent: an explicit tenant is bound, `null` when absent, and one never verifies as the other                                                |
| `CAPABILITIES.MULTI_TENANCY`    | `packages/common/src/tokens.ts:206`                                     | `'multi-tenancy'`, registered by `multi-tenancy-plugin`                                                                                        |
| `MailMessage.from`              | `packages/common/src/services/mail.ts:29`                               | Optional `string`; omitted uses the provider default                                                                                           |
| `RefreshTokenStore`             | `packages/auth-plugin/src/stores/refresh-token-store.ts`                | `save`, `get(jti)`, `revoke`, `rotate(jti, successor)`, `revokeFamily(jti)`; the memory `revokeFamily` iterates every record                   |
| Access-token minting            | `packages/auth-plugin/src/services/refresh-token-service.ts:232`        | Custom claims are signed under one nested `claims` member                                                                                      |
| `JwtService.sign`               | `packages/auth-plugin/src/services/jwt-service.ts:117`                  | Adds `exp` only when `expiresIn` is given                                                                                                      |
| `JwtStrategy.buildClaims`       | `packages/auth-plugin/src/strategies/jwt-strategy.ts:148`               | Copies each non-standard top-level member into `principal.claims`; `act`, `scope` and `scp` are copied too                                     |
| `AuthEventSource`               | `packages/auth-plugin/src/events/auth-events.ts`                        | One chain for all listeners; a timed-out listener is skipped for every event until its call settles                                            |
| `AuthenticationEvent`           | `packages/common/src/services/auth-events.ts:151`                       | Carries no time, so a late delivery is audited with the delivery's time                                                                        |
| Audit subscription              | `packages/audit-plugin/src/recording/auto-record.ts`                    | An ordinary `subscribe` listener opened at `onInit`                                                                                            |
| Column isolation writes         | `packages/database-plugin/src/tenancy/database-tenant-data-store.ts`    | `update`, `delete`, `updateWhere`, `deleteWhere` rely on SQL `=`; reads re-check with `===`                                                    |
| `ITenantDataStore.update`       | `packages/common/src/services/tenancy.ts:277`                           | Answers `null` for an unknown id                                                                                                               |
| `TenantDatabases`               | `packages/database-plugin/src/tenancy/tenant-databases.ts`              | Closes the least recently used idle service as soon as `maxOpen` is passed, or a waiter needs its slot; no minimum time, no signal             |
| `IDataAccess.update`            | `packages/common/src/services/database.ts:249`                          | `@throws {Error}` when no row has the key                                                                                                      |
| `EntityNotFoundError`           | `packages/database-plugin/src/errors.ts:987`                            | 404 hint; its message names no id; raised by the versioned writes only                                                                         |
| `DuplicateKeyError`             | `packages/common/src/index.ts:55`                                       | Precedent for a database error in `common`, because D1 in `cloudflare-plugin` raises it too                                                    |
| D1 `update`                     | `packages/cloudflare-plugin/src/database/d1-data-source.ts:326`, `:506` | Plain `Error` naming the id                                                                                                                    |
| `DatabaseTimeoutError`          | `packages/database-plugin/src/errors.ts:837`                            | 504, `reason: 'bound' \| 'connection-lost'`                                                                                                    |
| Classifier                      | `packages/database-plugin/src/errors/classify.ts:439`, `:698`, `:769`   | MariaDB value codes `1366,1292,1525`; MongoDB codes `11000` and `10107`; Mongo error names in `classifyFallback`                               |
| Drizzle read-back               | `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts:974`  | A plain `SELECT` in the write's transaction                                                                                                    |
| `FieldDecryptionError`          | `packages/database-plugin/src/encryption/errors.ts:108`                 | Names entity, field and reason; no row                                                                                                         |
| `createSecretsFieldKeyring`     | `packages/secrets-plugin/src/services/field-keyring.ts`                 | Loads every key on first use                                                                                                                   |
| Pool refusal message            | `packages/database-plugin/src/services/database-service.ts:289`         | One sentence for saturation and unreachability; `errorHandler` logs a 5xx at `error`                                                           |
| Drizzle ranges                  | `scripts/node-dependency-ranges.ts:94`                                  | `'drizzle-orm': '0.45.2'` feeds `database-plugin`'s and `vector-store-plugin`'s peer and dev ranges                                            |
| Real MySQL 8.4, REPEATABLE READ | probe on `he-mysql`, 2026-12-25                                         | After another session's commit, a same-values `UPDATE` reports 1 row; a plain read-back returns the old row, `SELECT … FOR UPDATE` the new one |
| Real MySQL 8.4, collations      | probe on `he-mysql`, 2026-12-25                                         | `DELETE … WHERE tenant_id = 'ACME'` removes `acme`'s row; `utf8mb4_bin` still treats `'a '` and `'a'` as equal, `utf8mb4_0900_bin` does not    |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                          | Resolution (picked side)                                                       | Doc deliverable (same PR)                                 |
| --- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------- |
| C1  | ROADMAP's 152a entry lists 19 rows; V14-176 and V14-177 were registered later                                     | 21 rows: 4 High, 6 Medium, 7 Low, 4 older                                      | `ROADMAP.md` entry, counts and tracking row               |
| C2  | `docs/auth-tokens.md` gives `accessToken.expiresIn` the default "jwt default"; `JwtService` has none              | The code gains a default; the table names it                                   | `docs/auth-tokens.md`, `PUBLIC_API.md`                    |
| C3  | `docs/auth-limits-events.md` says a flood cannot push a sign-in out; a busy listener loses it                     | The promise stands; the code is changed to keep it                             | `docs/auth-limits-events.md`                              |
| C4  | The database README says a MySQL `update` returns "the row this write produced"; under REPEATABLE READ it may not | The sentence stands on Drizzle after §3.11; Prisma's exception is written down | README, `docs/database-transactions.md`                   |
| C5  | The database README's "ORM compatibility" calls the Drizzle range pending and Prisma's support range unformalized | State the tested ranges                                                        | Both plugin READMEs, `PUBLIC_API.md`, `docs/retrieval.md` |
| C6  | V14-5 asks for the mysql2 release name; #648 already names 3.25.0 in the README and the refusal message           | Nothing left to change                                                         | None; the row is answered with the lines                  |

## 3. Design decisions

**How they were taken.** Thirteen of these had alternatives, each put to the maintainer in a
comparison table: V14-11 (§3.1), V14-12's sender (§3.2), V14-66 (§3.4), V14-67 (§3.5), V14-14 and
V14-69 (§3.6), V14-168 (§3.7), V14-169 (§3.8), V14-77 (§3.10), V14-52 (§3.12), V14-44 (§3.13),
V14-47 (§3.14), V13-50 (§3.15) and V14-177 (§3.16). For each: recommended option taken 2026-12-25
under the user's delegation, as relayed by the coordinating session; the maintainer still reviews
them, so each is built in its own commit. V14-176 was decided by the maintainer directly on
2026-12-24.

### 3.1 Account flows belong to a tenant (V14-11)

- **Decision:** Every `IAccountFlows` method takes a last, optional `{ tenant?: string | null }`.
  The service hands the directory's four methods and the `link` callback a scope
  `{ tenant: string | null }`, and adds a non-null tenant to the token's binding, so a token issued
  for one tenant never redeems for another or for none. A call without a tenant keeps today's
  binding. When `CAPABILITIES.MULTI_TENANCY` is registered, a call that omits `tenant` is refused
  with `AccountFlowConfigurationError` before any lookup; `tenant: null` states that accounts are
  shared by all tenants. `AccountRecord` gains optional `claims`, handed with the id to the session
  stamp, so a stamp reader can find a per-tenant user. A malformed tenant is a `RangeError` when
  issuing and `invalid` when redeeming.
- **Why:** The directory cannot scope a lookup it is not told the tenant of. The explicit tenant
  follows `signUrl({ tenant })`, and it works in a job, where there is no request.
- **Test home:** `account-flows-tenant.test.ts`, `account-flows-kernel.test.ts`.

### 3.2 A sender on account mail (V14-12's piece)

- **Decision:** `AccountMailOptions.from?: string`, passed to `send` and `sendTemplate` when set and
  absent from the message otherwise. An empty or non-string value is refused at construction.
- **Why:** It is `MailMessage.from`'s own type; the mailer validates the address.
- **Test home:** `account-mail.test.ts`, `account-flows-config.test.ts`.

### 3.3 Custom claims at the top level (V14-13)

- **Decision:** `RefreshTokenService` signs the principal's custom claims as top-level members. The
  names the service or `JwtService` owns (`sub`, `roles`, `permissions`, `act`, `scope`, `scp`,
  `type`, `jti`, `iat`, `exp`, `nbf`, `aud`, `iss`) are dropped from the custom claims first, so a
  claim can never become a role, a scope, an actor or a lifetime.
- **Why:** `JwtStrategy` and `jwt.tenantClaim` read top-level members.
- **Test home:** `refresh-token-service.test.ts`, `tenant-binding.test.ts`.

### 3.4 Refresh families: an index, and a Redis store (V14-66)

- **Decision:** `MemoryRefreshTokenStore` keeps a family index, updated on write, expiry and sweep,
  so `revokeFamily` touches one family. A family already revoked answers without walking it again.
  `auth-plugin` also ships `RedisRefreshTokenStore`: each family is one Redis hash changed by one
  Lua script, and a `jti` maps to its family through a second key read first, so no script spans two
  slots. A Redis fault throws `RefreshTokenStoreUnavailableError` (503).
- **Why:** The index removes the stall. The shared store is what a second instance needs, and its
  atomic `rotate` is the part an application is most likely to get wrong.
- **Test home:** `memory-refresh-token-store.test.ts`, `redis-refresh-token-store.test.ts`,
  `redis-refresh-token-store.real.test.ts`.

### 3.5 Access tokens end (V14-67)

- **Decision:** `RefreshTokenOptions.accessToken.expiresIn` defaults to `'15m'`. The service always
  signs an `exp`, and `accessTokenRevocationStore` no longer needs the option set by hand.
- **Why:** A refresh token exists so that the access token can be short.
- **Test home:** `refresh-token-service.test.ts`.

### 3.6 Authentication events: a queue per listener (V14-14, V14-69)

- **Decision:** Each listener has its own bounded queue and one call in flight. Sign-ins and
  sign-outs are delivered before queued failures; each class keeps its own order. A listener still
  running past its limit is reported once and only its own queue waits; nothing is skipped. An event
  is dropped only when that listener's queue for its class is full, and one `warn` marks each run of
  drops. `signIn.events` sets `maxPending` (default 1000 per listener and class),
  `listenerTimeoutMs` (default 5000) and `drainTimeoutMs` (default 5000).
  `AuthenticationEvent.occurredAt` (epoch ms) carries the time of the outcome, and the audit records
  it in the entry's metadata.
- **Why:** The audit must not wait behind an application listener, and a failure any anonymous
  client can produce must never cost a real sign-in.
- **Test home:** `auth-events.test.ts`, `audit-plugin.test.ts`.

### 3.7 Column isolation checks the owner before a write (V14-168)

- **Decision:** `update`, `delete`, `updateWhere` and `deleteWhere` read the row and compare its
  tenant with `===` before they write; a mismatch answers as an unknown id. The write keeps its SQL
  tenant predicate, so a row that changes owner in between is still refused, except between two
  tenants whose ids the column calls equal. The docs ask for a binary, no-pad collation there.
- **Why:** It holds on every adapter and collation, including Prisma, which cannot express a binary
  comparison in a filter.
- **Test home:** `database-tenant-data-store.test.ts`, `store-conformance-mysql.test.ts`.

### 3.8 An unmet write concern or an interrupted write (V14-169)

- **Decision:** `MongoWriteConcernError` (by name) and MongoDB code `11601` classify as `timeout`:
  `DatabaseTimeoutError`, reason `bound`, 504.
- **Why:** Both can leave the write stored, which is what this error already tells the caller.
- **Test home:** `classify-driver-error.test.ts`, `real-mongo-adapter.test.ts`.

### 3.9 MySQL 1265 through Prisma (V14-110)

- **Decision:** Add `1265` to `MARIADB_VALUE_REFUSAL_CODES`: a repository call answers 400
  `invalid-field-value`.
- **Why:** Drizzle on MySQL already answers 400 for the same code.
- **Test home:** `classify-driver-error.test.ts`, `real-prisma-mysql.test.ts`.

### 3.10 `update()` on a missing key (V14-77)

- **Decision:** Every adapter, D1 included, throws `EntityNotFoundError` (404). The class moves to
  `@setu-ts/common` beside `DuplicateKeyError`, and `database-plugin` stops exporting it. Its
  message names the entity, never the id. The tenant store's schema and database arms turn it into
  `null`, as the column arm and `ITenantDataStore` already say.
- **Why:** The same condition already answers 404 through `updateVersioned`.
- **Test home:** `conditional-write-conformance.test.ts` (one table over the adapters),
  `d1-database.test.ts`, `tenant-database.test.ts`.

### 3.11 Drizzle reads a MySQL write back with a lock (V14-91)

- **Decision:** On a dialect without `RETURNING`, the read-back inside the transaction is
  `SELECT … FOR UPDATE`. The mysql-proxy driver, which has no transaction, keeps the plain read.
- **Why:** A locking read returns the latest row, which this transaction already holds locked.
- **Test home:** `drizzle-adapter-coverage.test.ts`, `real-drizzle-mysql.test.ts`.

### 3.12 Per-tenant databases stay open for a minimum time (V14-52)

- **Decision:** A new option `minOpenMs` (default 1000) keeps a service open at least that long
  after it was built before it may be closed for another tenant; a waiting `acquire` waits for it,
  still bounded by `acquireTimeoutMs`. When more than `maxOpen` services were closed to make room
  within one minute, one `warn` for that minute names `maxOpen` and the count. `maxOpen` stays 16.
- **Why:** It bounds rebuilds to `maxOpen` per `minOpenMs`, and the warning tells the operator the
  one fix, a larger `maxOpen`.
- **Test home:** `tenant-database.test.ts`, `tenant-database-postgres.test.ts`.

### 3.13 Field keys are checked at start (V14-44)

- **Decision:** `SecretsPlugin({ fieldKeys })` loads the keyring during `register`; a missing or
  short key fails `start()` with an error naming the key id and the secret name, never the value.
- **Why:** `SIGNING_SECRET`, `JWT_SECRET` and a dead secrets provider already fail at start.
- **Test home:** `field-keys.test.ts`, `field-keys-database.test.ts`.

### 3.14 A decryption failure names its row (V14-47)

- **Decision:** `FieldDecryptionError` gains `key`, the row's primary-key values, and its message
  includes them. The served 500 stays masked.
- **Why:** One bad row fails a whole list, and the log is the only place that can say which.
- **Test home:** `field-encryption.test.ts`, `field-encryption-postgres.test.ts`.

### 3.15 A saturated pool says so (V13-50)

- **Decision:** `DatabaseUnavailableError`'s message states the condition: that every pooled
  connection stayed busy past the pool's own limit, or that the database could not be reached. The
  log keeps one `error` line for each refused request.
- **Why:** The two readings then agree; each line is a request that failed.
- **Test home:** `database-service-coverage.test.ts`, `pool-saturation-health.test.ts`.

### 3.16 Drizzle and Prisma ranges (V14-176, V14-177)

- **Decision:** The Drizzle peer and dev range becomes `^0.45.2` in `database-plugin` and
  `vector-store-plugin` (decided by the maintainer), tested at 0.45.2 and the newest 0.45. No Prisma
  peer is declared. The README's setup names `prisma@7` and `@prisma/client@7` and says Prisma 8 is
  not supported.
- **Why:** A caret range installs without `ERESOLVE`. The plugin never imports Prisma, and
  `@prisma/client@latest` is still 7, so a peer on it would not catch the mistake V14-177 describes,
  a `prisma` CLI of major 8.
- **Test home:** the Drizzle suites at both ends; an npm install probe.

### 3.17 Documentation rows (V14-5, V13-134, V13-183, V13-253)

- **Decision:** V14-5 is already answered by #648 (C6). "Bounding a call" gains measured mysql2 and
  SQLite rows. The agent card states that `findPage` without `orderBy` returns key order.
  `docs/database-transactions.md` says Prisma on MySQL can return the pre-write row from `update()`.
- **Why:** Each is a statement a reader needs and cannot find today.
- **Test home:** docs-claims pass; the measured rows cite a probe.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** ships in minor 0.15.0. `AccountDirectory`'s methods and `link`
receive an extra argument (an implementation that ignores it still compiles); `EntityNotFoundError`
is imported from `@setu-ts/common`; custom claims move to the top level of access tokens; access
tokens expire after 15 minutes by default; with multi-tenancy registered, an account-flow call must
state its tenant; `SecretsPlugin({ fieldKeys })` can fail `start()`.

| Exported symbol                     | Kind          | Consumer / real code path that READS it                                    |
| ----------------------------------- | ------------- | -------------------------------------------------------------------------- |
| `AccountFlowCallOptions` (common)   | type          | `IAccountFlows`'s four methods; the `accounts` example routes              |
| `AccountScope` (auth-plugin)        | type          | `AccountDirectory` and `link`; the example directories                     |
| `AuthEventOptions` (auth-plugin)    | type          | `SignInOptions.events`, read by `AuthEventSource`                          |
| `RedisRefreshTokenStore`            | class         | `RefreshTokenOptions.store`                                                |
| `IRefreshTokenRedisClient`          | type          | `RedisRefreshTokenStore`'s constructor; `fromNodeRedis` clients satisfy it |
| `RefreshTokenStoreUnavailableError` | class         | Thrown by the Redis store; `errorHandler` reads its 503 hint               |
| `EntityNotFoundError` (common)      | class (moved) | Thrown by every adapter's `update`, D1 and the versioned writes            |

### 4.1 Options — every option names its consumer

| Option                            | Consumer                                  | Behavior (per implementation)                                                         |
| --------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------- |
| `{ tenant }` on account flows     | `AccountFlowsService`                     | Bound into the token and handed to the directory and `link`; `null` = shared accounts |
| `AccountRecord.claims`            | `AccountFlowsService.#stamp`              | Joined to `{ id }` for the session stamp                                              |
| `AccountMailOptions.from`         | `sendAccountMail`                         | The message's `from`                                                                  |
| `signIn.events.maxPending`        | `AuthEventSource`                         | Integer ≥ 1; bound per listener and class                                             |
| `signIn.events.listenerTimeoutMs` | `AuthEventSource`                         | 1–2147483647; when a running call is reported                                         |
| `signIn.events.drainTimeoutMs`    | `AuthEventSource.drain`                   | 1–2147483647; bound of each stop drain                                                |
| `AuthenticationEvent.occurredAt`  | `subscribeToAuthenticationEvents`         | Recorded in the audit entry's metadata                                                |
| `minOpenMs`                       | `TenantDatabases`                         | 0–2147483647; `0` restores immediate closing                                          |
| `FieldDecryptionError.key`        | the error's own message; application logs | Absent when the source names no key columns                                           |

## 5. Implementation files

| File                                                                                             | Purpose                                  |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| `packages/common/src/services/account-flows.ts`, `auth-events.ts`, `src/index.ts`                | §3.1, §3.6 contracts                     |
| `packages/common/src/errors/entity-not-found.ts`                                                 | §3.10, moved class                       |
| `packages/auth-plugin/src/accounts/account-flows.ts`, `account-mail.ts`, `config.ts`             | §3.1, §3.2                               |
| `packages/auth-plugin/src/interfaces/index.ts`, `src/index.ts`, `src/errors.ts`                  | Types, exports, the store's 503          |
| `packages/auth-plugin/src/services/refresh-token-service.ts`                                     | §3.3, §3.5                               |
| `packages/auth-plugin/src/stores/refresh-token-store.ts`                                         | §3.4 index                               |
| `packages/auth-plugin/src/stores/redis-refresh-token-store.ts`                                   | §3.4 Redis store                         |
| `packages/auth-plugin/src/events/auth-events.ts`, `events/listener-queue.ts`                     | §3.6                                     |
| `packages/auth-plugin/src/plugin/auth-plugin.ts`, `sign-in/config.ts`                            | Wiring and validation of `signIn.events` |
| `packages/audit-plugin/src/recording/auto-record.ts`                                             | `occurredAt`                             |
| `packages/database-plugin/src/tenancy/database-tenant-data-store.ts`, `tenant-databases.ts`      | §3.7, §3.10, §3.12                       |
| `packages/database-plugin/src/errors/classify.ts`, `src/errors.ts`, `src/index.ts`               | §3.8, §3.9, §3.10                        |
| `packages/database-plugin/src/adapters/*/` data sources, `services/database-service.ts`          | §3.10, §3.11, §3.15                      |
| `packages/database-plugin/src/encryption/errors.ts`, `encrypting-data-source.ts`                 | §3.14                                    |
| `packages/cloudflare-plugin/src/database/d1-data-source.ts`                                      | §3.10                                    |
| `packages/secrets-plugin/src/services/field-keyring.ts`, `plugin/secrets-plugin.ts`              | §3.13                                    |
| `scripts/node-dependency-ranges.ts`, the generated manifests                                     | §3.16                                    |
| `apps/accounts*`, `docs/`, READMEs, agent cards, `PUBLIC_API.md`, `CHANGELOG.md`, `upgrading.md` | Every row's documentation                |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                               | src covered                              | Key assertions (and the signature each call type-checks against)                                                                                           |
| --------------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth-plugin/test/unit/account-flows-tenant.test.ts`                                    | `accounts/account-flows.ts`, `config.ts` | Same email in two tenants: a reset on `b` changes only `b`; an `a` token on `b`, and on none, is `invalid`; an omitted tenant beside multi-tenancy refuses |
| `auth-plugin/test/integration/account-flows-kernel.test.ts`                             | the same, through a kernel app           | Two tenants resolved from the request, real multi-tenancy plugin                                                                                           |
| `auth-plugin/test/unit/account-mail.test.ts`, `account-flows-config.test.ts`            | `account-mail.ts`, `config.ts`           | `from` present on both send paths, absent key otherwise, refused values                                                                                    |
| `auth-plugin/test/unit/refresh-token-service.test.ts`                                   | `refresh-token-service.ts`               | `exp` present by default; claims top level on issue and refresh; each reserved name as a claim changes nothing                                             |
| `auth-plugin/test/unit/memory-refresh-token-store.test.ts`                              | `refresh-token-store.ts`                 | `revokeFamily` reads only its family's records (counted, not timed); the index is empty after expiry and sweep                                             |
| `auth-plugin/test/unit/redis-refresh-token-store.test.ts`, `integration/*.real.test.ts` | `redis-refresh-token-store.ts`           | One contract table over both stores; two racing rotations have one winner; a rotation after revocation stores nothing; ioredis and node-redis              |
| `auth-plugin/test/unit/auth-events.test.ts`                                             | `auth-events.ts`, `listener-queue.ts`    | A hanging listener does not delay another; a sign-in during a failure flood reaches a slow listener; drops, order, drain, options                          |
| `audit-plugin/test/unit/audit-plugin.test.ts`                                           | `auto-record.ts`                         | `occurredAt` recorded                                                                                                                                      |
| `database-plugin/test/unit/database-tenant-data-store.test.ts`                          | `database-tenant-data-store.ts`          | A source whose `=` ignores case: four writes refused, nothing written; `null` for an unknown id in all three arms                                          |
| `database-plugin/test/integration/store-conformance-mysql.test.ts`                      | the same, on MySQL 8.4                   | `ACME` against `acme` on the default collation, Drizzle and Prisma                                                                                         |
| `database-plugin/test/unit/tenant-database.test.ts`                                     | `tenant-databases.ts`                    | Builds stay within `maxOpen` per `minOpenMs`; one warning a minute; deadline still honoured                                                                |
| `database-plugin/test/unit/classify-driver-error.test.ts`                               | `errors/classify.ts`                     | 1265, `MongoWriteConcernError`, 11601                                                                                                                      |
| `database-plugin/test/unit/conditional-write-conformance.test.ts`                       | every adapter's data source              | `update` on a missing key is `EntityNotFoundError`, with no id in the message                                                                              |
| `cloudflare-plugin/test/unit/d1-database.test.ts`                                       | `d1-data-source.ts`                      | The same row, direct and in a transaction                                                                                                                  |
| `database-plugin/test/integration/real-drizzle-mysql.test.ts`                           | `drizzle-adapter.ts`                     | The REPEATABLE READ case of §1 returns the new row                                                                                                         |
| `database-plugin/test/integration/field-encryption.test.ts`                             | `encryption/*`                           | A tampered row is named, single and composite key; the served body names nothing                                                                           |
| `database-plugin/test/unit/database-service-coverage.test.ts`                           | `database-service.ts`                    | Two messages, one for each reason                                                                                                                          |
| `secrets-plugin/test/unit/field-keys.test.ts`                                           | `field-keyring.ts`, `secrets-plugin.ts`  | Missing, short and present keys at `start()`; no value in the error                                                                                        |
| `common/test/unit/entity-not-found.test.ts`                                             | `errors/entity-not-found.ts`             | 404 hint, name, entity                                                                                                                                     |

Each code row's test is run once against the unfixed source and must fail there.

## 7. Verification gates

```bash
git branch --show-current   # feat/152a-accounts-tenants-database
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage packages/common packages/auth-plugin packages/audit-plugin packages/database-plugin packages/secrets-plugin packages/cloudflare-plugin packages/vector-store-plugin
pnpm run test:deno-lane     # never beside the tooling shard
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.1   # a package.json changes
```

Then the code review and docs-claims passes, a CodeRabbit CLI run if the maintainer agrees to one,
and the security audit in a fresh context on the commit that will merge.

## 8. Design security review

**Reviewed flow.** (1) A tenant's host receives a reset or verification request; the application
passes the tenant to `IAccountFlows`; the directory looks the account up; a token bound to purpose,
address, password hash and tenant is mailed; its redemption on a host writes conditionally and ends
the sessions. (2) `RefreshTokenService` issues, rotates and revokes a family in memory or Redis and
mints access tokens with the principal's claims. (3) A sign-in outcome is emitted, queued per
listener and audited. (4) A tenant-scoped write reaches a shared table. (5) Field keys are read from
the secrets provider at start, and a failed decryption is reported.

**Assets.** Passwords and sessions of every tenant; the tenant boundary in tokens and in shared
tables; roles, scopes and the delegation actor in an access token; the completeness of the audit
trail; field keys and encrypted values; the availability of the process and of the database.

**Attackers.** An anonymous client; a signed-in user of one tenant, who also controls their own
tenant's name; the holder of a leaked or replayed refresh token; a slow or failing dependency
(Redis, MongoDB, a mail server, an audit sink); a reader of the logs.

**Budgets.** `revokeFamily` reads only the family's own records. Pending events are at most
`maxPending` per listener and class. Service rebuilds are at most `maxOpen` per `minOpenMs`, plus
documented overshoot. An access token lives 15 minutes by default.

**Findings.**

| #   | Threat                                                                             | Resolution                                                                                 |
| --- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| S1  | A reset asked on tenant `b` changes the account in `a` with the same address       | Directory receives the tenant (§3.1)                                                       |
| S2  | A token issued on `a` is redeemed on `b`, or where no tenant is given              | Tenant in the binding; no fallback between bound and unbound (§3.1)                        |
| S3  | The application forgets the tenant                                                 | Refused while multi-tenancy is registered, alike for a known and an unknown address (§3.1) |
| S4  | A custom claim named `roles`, `scope`, `act` or `exp` raises privilege or lifetime | Reserved names removed before signing (§3.3)                                               |
| S5  | A user replays one old token to occupy the event loop                              | Family index; a revoked family is not walked again (§3.4)                                  |
| S6  | A rotation races a revocation in Redis and leaves a live descendant                | One script per family changes and checks the revoked marker (§3.4)                         |
| S7  | Redis evicts part of a family and a revoked token becomes live                     | Marker and records share one key; a missing key refuses (§3.4)                             |
| S8  | Token material, principals or keys reach Redis key names, errors or logs           | Keys carry the namespace and random ids only; errors use fixed text (§3.4)                 |
| S9  | A flood of failed sign-ins hides a real sign-in                                    | Separate queues; successes first; drops are warned (§3.6)                                  |
| S10 | One account fills the sign-in class by signing in repeatedly                       | Accepted and documented, as today; its own rows name it                                    |
| S11 | A tenant named `ACME` writes `acme`'s rows                                         | Exact owner check before each write (§3.7)                                                 |
| S12 | The answer to a foreign row differs from the answer to an unknown one              | Both `null` or `false`, on all three arms (§3.7, §3.10)                                    |
| S13 | A 404 or its log line repeats a caller-chosen id                                   | The message names the entity only (§3.10)                                                  |
| S14 | A decryption error exposes a stored value                                          | Key columns and reason only; the served body stays masked (§3.14)                          |
| S15 | A start-time key failure prints the secret                                         | The error names the key id and secret name (§3.13)                                         |
| S16 | A tenant drives constant opening and closing of databases                          | Minimum open time and a warning (§3.12)                                                    |

**Obligations for the implementation audit.** Drive S1–S16 on the committed tree, each with a
positive control. Use a real MySQL default collation for S11, with case, accent and trailing-space
variants. Race rotation against revocation on a real Redis (S6) and delete each key in turn (S7).
Plant canaries in the token, principal, stored value and secret, and prove them absent from
responses, errors, logs and Redis key names (S8, S13–S15). Compare the reset answer, and its timing,
for a known and an unknown address with and without a tenant (S3). Remove each new control in turn
and show that its probe fails.

## 9. Risks & mitigations

- The tenant refusal (§3.1) surprises an application whose accounts are shared by all tenants → the
  error names `tenant: null`, and `docs/upgrading.md` has the step.
- The owner check costs one key lookup for each tenant write → stated in the docs; measured before
  the review.
- Loading field keys at start adds the provider's latency to `start()` → the provider already
  connects there, and its own bound applies.
- `CHANGELOG.md`, `PUBLIC_API.md` and the `common` barrel conflict with the sibling milestones →
  `develop` is merged in once, before the last review.

## 10. Out of scope

- A database-backed refresh store: no milestone; `RefreshTokenStore` stays the seam.
- Changing the level or volume of the 5xx log line: M152c owns `exceptions`.
- Drizzle 1.0 and Prisma 8.
- Closing any smoke row: each is re-run on the published `0.15.0`.
