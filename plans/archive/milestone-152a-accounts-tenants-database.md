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
  V13-183, V13-253; and the account-mail sender that V14-12 needs. Two findings of this milestone's
  own reviews were added on 2026-12-25 with the maintainer's approval ("Fix all four"): §3.18, a
  tenant write inside a D1 or memory transaction, and §3.19, error texts that promise too much.
- **NOT this milestone:** the mail event source's options (M152b, reusing §3.6's names); the
  scaffold's Drizzle version and `setu add mail`'s sender (M152d); the `exceptions` log line
  (M152c); Drizzle 1.0 and Prisma 8 support (no milestone yet).

## 1. Contracts verified from SOURCE (not names)

| Reference                        | Source (file:line)                                                                                                              | Verified surface / fact                                                                                                                                                                                                                            |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IAccountFlows`                  | `packages/common/src/services/account-flows.ts:60`                                                                              | Four methods; none takes a tenant or a request                                                                                                                                                                                                     |
| `AccountDirectory`               | `packages/auth-plugin/src/interfaces/index.ts:516`                                                                              | `findByEmail(email)`, `findById(id)`, `setPasswordHash(id, hash, condition)`, `markEmailVerified(id, email)`; none takes a tenant                                                                                                                  |
| `AccountMailOptions`             | `packages/auth-plugin/src/interfaces/index.ts:572`                                                                              | `template` and `subject` only                                                                                                                                                                                                                      |
| `SessionStamp`                   | `packages/auth-plugin/src/interfaces/index.ts:911`                                                                              | `(principal) => string \| null \| Promise`; the flows call it with `{ id }` only (`accounts/account-flows.ts`, `#stamp`)                                                                                                                           |
| Reset and verification binding   | `packages/auth-plugin/src/accounts/account-flows.ts`                                                                            | `[email, passwordHash]` and `[email]`; the token value is `{ sub }`                                                                                                                                                                                |
| Tenant binding of a signed URL   | `packages/auth-plugin/src/signing/signed-values.ts:463-479`                                                                     | Precedent: an explicit tenant is bound, `null` when absent, and one never verifies as the other                                                                                                                                                    |
| `CAPABILITIES.MULTI_TENANCY`     | `packages/common/src/tokens.ts:206`                                                                                             | `'multi-tenancy'`, registered by `multi-tenancy-plugin`                                                                                                                                                                                            |
| `MailMessage.from`               | `packages/common/src/services/mail.ts:29`                                                                                       | Optional `string`; omitted uses the provider default                                                                                                                                                                                               |
| `RefreshTokenStore`              | `packages/auth-plugin/src/stores/refresh-token-store.ts`                                                                        | `save`, `get(jti)`, `revoke`, `rotate(jti, successor)`, `revokeFamily(jti)`; the memory `revokeFamily` iterates every record                                                                                                                       |
| Access-token minting             | `packages/auth-plugin/src/services/refresh-token-service.ts:232`                                                                | Custom claims are signed under one nested `claims` member                                                                                                                                                                                          |
| `JwtService.sign`                | `packages/auth-plugin/src/services/jwt-service.ts:117`                                                                          | Adds `exp` only when `expiresIn` is given                                                                                                                                                                                                          |
| `JwtStrategy.buildClaims`        | `packages/auth-plugin/src/strategies/jwt-strategy.ts:148`                                                                       | Copies each non-standard top-level member into `principal.claims`; `act`, `scope` and `scp` are copied too                                                                                                                                         |
| `AuthEventSource`                | `packages/auth-plugin/src/events/auth-events.ts`                                                                                | One chain for all listeners; a timed-out listener is skipped for every event until its call settles                                                                                                                                                |
| `AuthenticationEvent`            | `packages/common/src/services/auth-events.ts:151`                                                                               | Carries no time, so a late delivery is audited with the delivery's time                                                                                                                                                                            |
| Audit subscription               | `packages/audit-plugin/src/recording/auto-record.ts`                                                                            | An ordinary `subscribe` listener opened at `onInit`                                                                                                                                                                                                |
| Column isolation writes          | `packages/database-plugin/src/tenancy/database-tenant-data-store.ts`                                                            | `update`, `delete`, `updateWhere`, `deleteWhere` rely on SQL `=`; reads re-check with `===`                                                                                                                                                        |
| `ITenantDataStore.update`        | `packages/common/src/services/tenancy.ts:277`                                                                                   | Answers `null` for an unknown id                                                                                                                                                                                                                   |
| `TenantDatabases`                | `packages/database-plugin/src/tenancy/tenant-databases.ts`                                                                      | Closes the least recently used idle service as soon as `maxOpen` is passed, or a waiter needs its slot; no minimum time, no signal                                                                                                                 |
| `IDataAccess.update`             | `packages/common/src/services/database.ts:249`                                                                                  | `@throws {Error}` when no row has the key                                                                                                                                                                                                          |
| `EntityNotFoundError`            | `packages/database-plugin/src/errors.ts:987`                                                                                    | 404 hint; its message names no id; raised by the versioned writes only                                                                                                                                                                             |
| `DuplicateKeyError`              | `packages/common/src/index.ts:55`                                                                                               | Precedent for a database error in `common`, because D1 in `cloudflare-plugin` raises it too                                                                                                                                                        |
| D1 `update`                      | `packages/cloudflare-plugin/src/database/d1-data-source.ts:326`, `:506`                                                         | Plain `Error` naming the id                                                                                                                                                                                                                        |
| `DatabaseTimeoutError`           | `packages/database-plugin/src/errors.ts:837`                                                                                    | 504, `reason: 'bound' \| 'connection-lost'`                                                                                                                                                                                                        |
| Classifier                       | `packages/database-plugin/src/errors/classify.ts:439`, `:698`, `:769`                                                           | MariaDB value codes `1366,1292,1525`; MongoDB codes `11000` and `10107`; Mongo error names in `classifyFallback`                                                                                                                                   |
| Drizzle read-back                | `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts:974`                                                          | A plain `SELECT` in the write's transaction                                                                                                                                                                                                        |
| `FieldDecryptionError`           | `packages/database-plugin/src/encryption/errors.ts:108`                                                                         | Names entity, field and reason; no row                                                                                                                                                                                                             |
| `createSecretsFieldKeyring`      | `packages/secrets-plugin/src/services/field-keyring.ts`                                                                         | Loads every key on first use                                                                                                                                                                                                                       |
| Pool refusal message             | `packages/database-plugin/src/services/database-service.ts:289`                                                                 | One sentence for saturation and unreachability; `errorHandler` logs a 5xx at `error`                                                                                                                                                               |
| Drizzle ranges                   | `scripts/node-dependency-ranges.ts:94`                                                                                          | `'drizzle-orm': '0.45.2'` feeds `database-plugin`'s and `vector-store-plugin`'s peer and dev ranges                                                                                                                                                |
| Exact comparison, five databases | probes, 2026-12-25                                                                                                              | §3.7's fragments accept the stored id and refuse case, accent and trailing-space variants on MySQL 8.4 (utf8mb4, `latin1`, `char`, `enum`), PostgreSQL 16 (`text`, `citext`, nondeterministic collation), SQLite (`NOCASE`, `RTRIM`) and MongoDB 7 |
| MongoDB collated collection      | probe on `he-mongo`, 2026-12-25                                                                                                 | A strength-2 collection matches `ACME` for `acme`; the `simple` collation fixes that but turns the `_id` lookup into a collection scan; the regular expression keeps the index                                                                     |
| Per-tenant pool under load       | probe on PostgreSQL 16, 2026-12-25                                                                                              | The figures in §3.12                                                                                                                                                                                                                               |
| `Prisma P2025`                   | `prisma-adapter.ts:1168`, `:1191`; Prisma error reference                                                                       | Raised for a missing row and for a missing related record                                                                                                                                                                                          |
| `drizzle-orm` exact pins         | `package.json:76`, `packages/{database,vector-store,idempotency}-plugin`, `apps/{data-retention,durable-agent,semantic-search}` | All `0.45.2`                                                                                                                                                                                                                                       |
| Drizzle's dialect signal         | `drizzle-adapter.ts:402-407`, `query/json-path.ts:79`                                                                           | From the `dialect` option or the dialect class name; `undefined` in a minified bundle that sets neither; `sql` is optional on `DrizzleOperators`                                                                                                   |
| Reason and problem type          | `errors.ts:837-870`, `common/src/errors/problem-types.ts`, `docs/problem-types.md`                                              | Each `DatabaseTimeoutError` reason selects its own type and served detail                                                                                                                                                                          |
| Manifest generator               | `scripts/node-manifests.ts:138`, `:349`, `:361`                                                                                 | An `optional-peer` override needs a scanned import and copies one range to peer and dev; tools become dev dependencies only                                                                                                                        |
| Real MySQL 8.4, REPEATABLE READ  | probe on `he-mysql`, 2026-12-25                                                                                                 | After another session's commit, a same-values `UPDATE` reports 1 row; a plain read-back returns the old row, `SELECT … FOR UPDATE` the new one                                                                                                     |
| Real MySQL 8.4, collations       | probe on `he-mysql`, 2026-12-25                                                                                                 | `DELETE … WHERE tenant_id = 'ACME'` removes `acme`'s row; `utf8mb4_bin` still treats `'a '` and `'a'` as equal, `utf8mb4_0900_bin` does not                                                                                                        |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                       | Resolution (picked side)                                                                                                     | Doc deliverable (same PR)                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | ROADMAP's 152a entry lists 19 rows; V14-176 and V14-177 were registered later                                                                                                  | 21 rows: 4 High, 6 Medium, 7 Low, 4 older                                                                                    | `ROADMAP.md` entry, counts and tracking row (done in `3e11735bc`)                                                                                                                    |
| C2  | `docs/auth-tokens.md` gives `accessToken.expiresIn` the default "jwt default"; `JwtService` has none                                                                           | The code gains a default; the table names it                                                                                 | `docs/auth-tokens.md`, `PUBLIC_API.md`                                                                                                                                               |
| C3  | `docs/auth-limits-events.md` says a flood cannot push a sign-in out; a busy listener loses it                                                                                  | The promise stands; the code is changed to keep it                                                                           | `docs/auth-limits-events.md`                                                                                                                                                         |
| C4  | The database README says a MySQL `update` returns "the row this write produced"; under REPEATABLE READ it may not                                                              | The sentence stands on Drizzle after §3.11; Prisma's exception is written down                                               | README, `docs/database-transactions.md`                                                                                                                                              |
| C5  | The database README's "ORM compatibility" calls the Drizzle range pending and Prisma's support range unformalized                                                              | State the tested Drizzle range; name Prisma 7 as the only supported major, and keep "no formal support range" for its minors | Both plugin READMEs, `PUBLIC_API.md` (also "Boundary-Type Compatibility"), `docs/retrieval.md`                                                                                       |
| C6  | V14-5 asks for the mysql2 release name; #648 already names 3.25.0 in the README and the refusal message                                                                        | Nothing left to change                                                                                                       | None; the row is answered with the lines                                                                                                                                             |
| C7  | `IDataSource.updateWhere`/`deleteWhere` say that deferred-write transaction sources omit them; DynamoDB, Cosmos DB and Bigtable have them, and after §3.18 so do D1 and memory | The JSDoc says what such a source must do: check at the call, and again at the commit                                        | `database.ts` JSDoc, `PUBLIC_API.md`, `docs/database-transactions.md`, `docs/database-stores.md`, `packages/multi-tenancy-plugin/README.md`, the comment and README of `apps/teams*` |

## 3. Design decisions

**How they were taken.** Fifteen of these had alternatives, each put to the maintainer in a
comparison table: V14-11 (§3.1), V14-12's sender (§3.2), V14-66 (§3.4), V14-67 (§3.5), V14-14 and
V14-69 (§3.6), V14-168 (§3.7), V14-169 (§3.8), V14-77 (§3.10), V14-52 (§3.12), V14-44 (§3.13),
V14-47 (§3.14), V13-50 (§3.15), V14-177 and the floor test (§3.16). The plan review raised four more
tables (a directory that ignores the tenant, the family inside the token id, `amr`, the default
queue size) and changed three (V14-168, V14-169, V14-52). For each: recommended option taken
2026-12-25 under the maintainer's delegation, and confirmed by the maintainer the same day. Each is
built in its own commit. V14-176 was decided by the maintainer directly on 2026-12-24.

### 3.1 Account flows belong to a tenant (V14-11)

- **Decision:** Every `IAccountFlows` method takes a last, optional `{ tenant?: string | null }`.
  - The service hands the directory's four methods and the `link` callback a scope
    `{ tenant: string | null }`, and adds a non-null tenant to the token's binding. A token issued
    for one tenant never redeems for another or for none. A call without a tenant keeps today's
    binding.
  - When `CAPABILITIES.MULTI_TENANCY` is registered, a call whose `tenant` is absent **or
    `undefined`** is refused with `AccountFlowConfigurationError` before any lookup, alike for every
    address. `tenant: null` states that accounts are shared by all tenants. The docs warn against
    `tenant: resolved?.id ?? null`, which turns a failed resolution into "shared".
  - An empty string, a non-string or a string that is not well-formed text is malformed: a
    `RangeError` when issuing, `invalid` when redeeming.
  - `AccountRecord` gains `tenant?: string | null`. With a non-null scope the service compares it
    with `===`: a record without the field is an `AccountFlowConfigurationError`, a different value
    is "no account". On the detached reset path, which cannot throw to the caller, the missing field
    logs its own fixed line, distinct from the refused-link line.
  - `AccountRecord` gains optional `claims`, handed with the id to the session stamp, so a stamp
    reader can find a per-tenant user. The service copies `claims` and `tenant` when it takes its
    snapshot, and re-reads the account through `findById(id, scope)` before the second stamp read;
    an account gone by then answers `invalid`.
  - A record naming a tenant when the call passed none is the same configuration error, so a failed
    resolution turned into `null` cannot reach a tenant's account.
  - `resetPassword` and `verifyEmail` load the record before they check the signature. There, both
    configuration errors answer `invalid` and log the fixed line, so the answer never says whether
    an id exists.
- **Why:** The directory cannot scope a lookup it is not told the tenant of, and an existing
  directory that ignores the new argument still compiles, so the service must check the answer.
- **Test home:** `account-flows-tenant.test.ts` (includes a directory that ignores the scope and one
  that folds case), `account-flows-kernel.test.ts`.

### 3.2 A sender on account mail (V14-12's piece)

- **Decision:** `AccountMailOptions.from?: string`, passed to `send` and `sendTemplate` when set and
  absent from the message otherwise. An empty or non-string value is refused at construction. The
  docs say that a provider without a default sender needs it, and that the send still fails when
  neither names one.
- **Why:** It is `MailMessage.from`'s own type. The mailer checks only that it is a string; the
  provider or mail server judges the address.
- **Test home:** `account-mail.test.ts`, `account-flows-config.test.ts`.

### 3.3 Custom claims at the top level (V14-13)

- **Decision:** `RefreshTokenService` signs the principal's custom claims as top-level members. The
  names the service or `JwtService` owns (`sub`, `roles`, `permissions`, `act`, `scope`, `scp`,
  `type`, `jti`, `iat`, `exp`, `nbf`, `aud`, `iss`) are dropped from the custom claims first, so a
  claim can never become a role, a scope, an actor or a lifetime. The docs list them and say they
  are dropped without an error. `amr` is not reserved: it is carried like any other claim, so
  `requireMfa()` accepts the factor the application recorded on the principal. The docs say that a
  `resolvePrincipal` which rebuilds the principal must copy `amr`, or step-up routes refuse the
  token after the first refresh.
- **Why:** `JwtStrategy`, `jwt.tenantClaim` and `requireMfa()` read top-level members.
- **Test home:** `refresh-token-service.test.ts`, `refresh-token-resolve-principal.test.ts` (its
  nested-claims assertion changes), `tenant-binding.test.ts`.

### 3.4 Refresh families: an index, and a Redis store (V14-66)

- **Token id:** the service mints a refresh `jti` as `<familyId>.<random>`, both parts random UUIDs.
  One helper reads the family as the text before the first `.`, or the whole id for a token issued
  before this change.
- **`RedisRefreshTokenStore({ client, namespace, runtime })`:** one hash per family, holding the
  `current` and `previous` record as JSON, their ids, the current expiry and a `revoked` flag. Its
  size never grows with refreshes, and every operation is one Lua script on that one key. Lua never
  decodes the JSON, because `cjson` turns `[]` into `{}`.
  - `get`: no key is `null`, and the refresh is refused. An id the hash does not hold, in a family
    it does, is a consumed token, which is replay: the answer is the current record with the
    presented `jti` and `revoked: true`.
  - `revoke(jti)`: sets the family flag when the id is current; any other id is already consumed,
    and nothing changes.
  - `rotate`: only while the id is current, unrevoked and unexpired; current becomes previous. An
    expired current id answers `null`, from `get` too, as the contract says. Any other refusal in an
    existing family carries a non-null revoked record, so the service revokes the family. When the
    presented id is `previous` and `current` already has this successor's id, the answer is success:
    a Redis client resent a command whose reply was lost.
  - `revokeFamily`: sets the flag and returns the current and previous records, so their access
    tokens can be revoked. That is enough: an older ancestor's access token was revoked when it was
    rotated, and `refresh` throws before handing out the successor if that revocation failed. A
    retry returns both again. An expired current id answers an empty list, as the memory store does
    today.
  - `save`: refuses a second id in an existing family, and an id whose family does not match the
    record. Nothing un-revokes a family.
  - The key lives until the later of the current expiry and both records' access-token expiry, set
    as a relative time; expiry itself is compared with `runtime.now()`.
  - Every client rejection is `RefreshTokenStoreUnavailableError` (503) with fixed text. As with
    `RedisQuotaStore`, the application's client bounds its own commands. The principal must survive
    JSON (an `undefined` optional member is fine); `save` and `rotate` refuse one that does not,
    before anything is consumed.
- **`MemoryRefreshTokenStore`:** a map by id plus one entry per family holding the flag, the current
  and previous ids and a member count. `revokeFamily` sets the flag and reads only that entry; `get`
  answers revoked when the family is. One private method deletes a record and updates its family's
  count, and every delete path uses it: `get`, `rotate`, `revokeFamily` and the sweep, through a new
  optional delete callback on the shared `sweep-expired.ts`. The rate-limit and quota stores pass
  none and are unchanged. The memory store keeps accepting several live ids in one family with ids
  of any shape; refusing them is the Redis store's rule only. So its family entry holds every id
  that has not expired or been rotated, revoked ones included, besides the previous one;
  `revokeFamily` returns them and always the record it was called with.
- **Contract:** the JSDoc of `RefreshTokenStore.revokeFamily` says which records must be returned.
  The docs state the two failure cases: a Redis failover may lose the last writes (a lost revocation
  reopens the family until its next replay; after a lost rotation the client's new token counts as
  replay, the family is revoked and the newest access token lives to its own end), and a refresh
  whose HTTP answer was lost ends in a family revocation when the client sends the old token again.
- **Why:** One key per family cannot be half evicted, and constant size removes the stall. The
  atomic `rotate` is the part an application is most likely to get wrong.
- **Test home:** `memory-refresh-token-store.test.ts`, `redis-refresh-token-store.test.ts`,
  `redis-refresh-token-store.real.test.ts`, one contract table over both stores;
  `refresh-token-service.test.ts`.

### 3.5 Access tokens end (V14-67)

- **Decision:** `RefreshTokenOptions.accessToken.expiresIn` defaults to `'15m'` and is always parsed
  at construction, so an empty string throws instead of signing a token with no `exp`.
  `accessTokenRevocationStore` no longer needs the option set by hand. `docs/upgrading.md` says that
  tokens already minted without an `exp` stay valid until the JWT secret is rotated.
- **Why:** A refresh token exists so that the access token can be short.
- **Test home:** `refresh-token-service.test.ts`.

### 3.6 Authentication events: a queue per listener (V14-14, V14-69)

- **Decision:** Each listener function has its own bounded queue and one call in flight; the same
  function subscribed twice shares both.
  - Sign-ins and sign-outs are delivered before queued failures, but after ten in a row one queued
    failure goes next, so an account signing in repeatedly cannot hide failed sign-ins. Each class
    keeps its own order.
  - A listener still running past its limit is reported and only its own queue waits; nothing is
    skipped. One that never settles stops only its own queue, except as said for Workers below. An
    event emitted before a listener unsubscribed is still delivered to it.
  - An event is dropped only when that listener's queue for its class is full, or when it expires on
    Workers as said below. Drop and slow-listener warnings each repeat at most once a minute while
    the condition lasts, with the count.
  - `signIn.events` sets `maxPending` (default 10,000 per listener and class), `listenerTimeoutMs`
    (default 5000) and `drainTimeoutMs` (default 5000).
  - `emit()` stamps `AuthenticationEvent.occurredAt` (epoch ms, required, from `runtime.now()`). The
    audit entry's `timestamp` stays the time of recording, which `from`/`to` queries use;
    `occurredAt` is in its metadata, and the docs say so. Messaging's `occurredAt` is an ISO string;
    the JSDoc states the difference.
  - Each emission hands one promise to `runtime.waitUntil`. It settles when every listener has had
    the event, or 25 s after `emit()`, because Workers ends such work about 30 s after the response.
  - The queue only decides whose turn it is. The call itself starts from a continuation registered
    in that event's own `emit()`, so on Workers it runs in the request that `waitUntil` keeps open.
  - Only where the runtime has `waitUntil`, an event older than those 25 s is gone with its request.
    Each emission and each finished call first discards such events from the queue and counts them
    as dropped, by their own time and not by a timer of their request; one whose call was running
    gives up its turn, and a call frees a turn only while it still holds it. A waiting event also
    arms one timer in its own `emit()` for the earliest expiry among the running call and the events
    still waiting for that listener, and runs the same step then. If the event still waits, that
    callback arms the timer again by the same rule; it is cleared when the event gets its turn or is
    dropped. So a live event is not lost behind a dead call. Expired means 25 s or more. That is the
    only case where two calls of one listener can overlap.
  - Workers without `waitUntil` passed to `RuntimePlugin` can lose a call with its request and stop
    that listener's queue; the docs say to pass it, as the generated entry does.
  - `drain()` runs at `onStopping` and again at `onShutdown`, each within `drainTimeoutMs`. What the
    last one leaves is discarded with one `warn` giving the count, because the audit's storage is
    closing.
  - The source's runtime argument becomes required; it is internal, and the plugin always passes it.
- **Why:** The audit must not wait behind an application listener, and a failure any anonymous
  client can produce must never cost a real sign-in.
- **Test home:** `auth-events.test.ts` (new: the second event's call starts from its own
  continuation; several expired events ahead of a live sign-in do not delay it; one hung call, one
  waiting event and no further emission; a first call that finishes, a second that hangs and a third
  event delivered; the same with a sign-in served between two hung failures; a late finish starts
  nothing; changed: the cases that assert the shared chain, skipping, the old bound, one warning per
  run or a missing runtime), `audit-plugin/test/integration/auto-record-auth.test.ts`; the smoke
  loss measurement is repeated.

### 3.7 Column isolation writes compare the tenant exactly (V14-168)

- **Decision:** The tenant condition of `update`, `delete`, `updateWhere` and `deleteWhere` compares
  the stored value exactly. A mismatch answers as an unknown id. Every other condition, and every
  other caller of the conditional writes, behaves as today.
- **`ExactText`:** the store passes the tenant as an instance of an internal class,
  `new ExactText(tenantId)`, instead of a string. It is not exported, so neither a caller nor a JSON
  body can make one. Because it is the value itself, a spread, a redirect to another source or a
  unit of work carries it unchanged.
- **Fails closed:** `checkWritePrecondition` in `common` already refuses a value that is not a
  string or a number, and stays as it is. One internal helper unwraps `ExactText` before that check
  and wraps it again after; only the repository, the encryption wrapper, Drizzle and MongoDB use it.
  Any other code that meets the value refuses the write by name.
- **Who gets it:** the store asks the object it writes through. `DatabaseService` and each unit of
  work it creates are recorded in a private `WeakMap` with their adapter and service. A subclass
  that overrides `getRepository` counts as not recorded.
  - **Drizzle with a known dialect and `sql`, and MongoDB:** `ExactText`.
  - **Memory, DynamoDB, Cosmos DB, Bigtable:** the plain string, which they already compare exactly;
    the conformance table proves it.
  - **Prisma, D1, a custom adapter, a proxied service, another service's or a hand-written unit of
    work, an application's own `IDatabaseService`:** the store reads the row, compares with `===`,
    and then sends the same conditional write with the plain string.
- **Drizzle:** the value is bound with the column's own encoder, as a plain equality, which keeps
  index use. When the encoded value is a string or an SQL expression, whatever the column type, a
  fragment around the same encoded value is added: PostgreSQL `col::text COLLATE "C" = ($n)::text`;
  MySQL `CAST(CONVERT(col USING utf8mb4) AS BINARY) = CAST(CONVERT(? USING utf8mb4) AS BINARY)`;
  SQLite `col COLLATE BINARY = ?`. A number, a bigint or bytes need none, nor does a MySQL column
  whose `getSQLType()` starts, in any case, with `binary`, `varbinary` or a `blob` type, where plain
  equality is already exact and `CONVERT` would give `NULL`. Any other encoded value refuses the
  write by name.
- **MongoDB:** a value that is still a string after the id mapping becomes
  `{ $eq: v, $regex: '\A<escaped v>\z' }`, because a collection may have a case-insensitive default
  collation and a regular expression ignores it. For a part of a compound `_id`, the expression goes
  on `_id.<field>` beside the whole-key equality. The escape writes NUL as `\x00`. An id whose
  escaped form exceeds the server's pattern limit is refused by name.
- **Encryption:** the wrapper unwraps the value to compare it with the row's tenant and passes it on
  wrapped. When the tenant column is itself encrypted with a blind index, which is accepted today,
  the index is computed from the unwrapped id and passed on as a new `ExactText`.
- **Prisma** is unchanged. Its filter cannot name a collation, and a transaction around the read
  would fail on drivers that have none.
- **Why:** Where the database can compare exactly, check and write are one statement: no extra read
  that a replica could answer late or that would decrypt the row, and no window between them. Each
  fragment was run against its real database (§1). Making every text condition exact was rejected:
  it changes other stores, and `DatabaseNotificationStore.markAllRead` would then loop on a column
  that ignores case.
- **Documented:**
  - Where the store reads first, a row that changes owner between two ids the column calls equal,
    after the read, can still be written. A read replica that lags answers "unknown" for a new row.
  - The tenant column must store ids unchanged: an encoder, an `ObjectId` mapping or a blind index's
    `normalize` that folds two ids into one makes them one tenant.
  - A case-sensitive collation without padding is recommended for the column.
- **Test home:** `tenant-precondition.test.ts`, `store-conformance-mysql.test.ts`,
  `tenant-precondition-postgres.test.ts`, `real-mongo-adapter.test.ts`,
  `real-prisma-adapter.test.ts`, `field-encryption.test.ts`.

### 3.8 An unmet write concern or an interrupted write (V14-169)

- **Decision:** An error named `MongoWriteConcernError`, checked before any code or label it
  carries, and MongoDB code `11601` classify as `timeout`: `DatabaseTimeoutError` (504) with a new
  reason `unconfirmed`, its own log text ("The database did not confirm the call; the outcome is
  unknown."), its own fixed served detail ("The database did not confirm the call.") and its own
  problem type, `database-unconfirmed`, as each other reason has. The same two are mapped when
  `commit()` raises them; every other commit rule stays, and `docs/database-errors-health.md` says
  so where it now says the commit label "always passes through".
- **Why:** Both can leave the write stored, which a 504 already tells the caller. The name comes
  first because code `10107` inside a write-concern error would otherwise answer 503 "not applied".
- **Test home:** `classify-driver-error.test.ts`, `database-service-coverage.test.ts` (commit),
  `real-mongo-adapter.test.ts` (an unsatisfiable `w` on the real replica set, direct and at commit).

### 3.9 MySQL 1265 through Prisma (V14-110)

- **Decision:** Add `1265` to `MARIADB_VALUE_REFUSAL_CODES`: a repository call answers 400
  `invalid-field-value`.
- **Why:** Drizzle on MySQL already answers 400 for the same code.
- **Test home:** `classify-driver-error.test.ts`, `real-prisma-mysql.test.ts`.

### 3.10 `update()` on a missing key (V14-77)

- **Decision:** Every adapter, D1 included, throws `EntityNotFoundError` (404). The class moves to
  `@setu-ts/common` beside `DuplicateKeyError`, and `database-plugin` stops exporting it. Its
  message names the entity, never the id.
  - **Prisma:** `P2025` also means a missing related row in a nested write. The adapter re-reads the
    key after a `P2025`; when the row exists, Prisma's own error is rethrown.
  - **Tenant store, schema and database arms:** answer `null`, as the column arm and
    `ITenantDataStore` already say. The conversion happens inside the schema arm's transaction
    callback, so an ambient transaction it joined is not marked for rollback. It happens only when a
    second read of the key is `null` too, so an identical error from a data-change listener keeps
    its meaning.
  - **Column arm:** a row deleted between its fallback read and the plain update answers `null` the
    same way.
  - `DatabaseNotificationStore` keeps its existence check beside the new class test, because a
    custom adapter may still throw a plain `Error`.
- **Why:** The same condition already answers 404 through `updateVersioned`.
- **Test home:** `conditional-write-conformance.test.ts` (one table over the adapters),
  `d1-database.test.ts`, `tenant-database.test.ts`, `real-prisma-adapter.test.ts` (nested write).

### 3.11 Drizzle reads a MySQL write back with a lock (V14-91)

- **Decision:** On a dialect without `RETURNING`, the read-back of `update` and `updateWhere` inside
  the transaction is `SELECT … FOR UPDATE`. `create` keeps the plain read: its row is the
  transaction's own, and a locking read needs a privilege an insert-only account may lack. The
  mysql-proxy driver, which has no transaction, keeps the plain read.
- **Why:** A locking read returns the latest row, which this transaction already holds locked.
- **Test home:** `drizzle-adapter-coverage.test.ts`, `real-drizzle-mysql.test.ts`.

### 3.12 Per-tenant databases stay open for a minimum time (V14-52)

- **Decision:** A new option `minOpenMs` (default 100, integer 0–2147483647, `0` restores immediate
  closing) keeps a service open at least that long after it was built, by `runtime.hrtime()`, before
  it may be closed for another tenant. It is refused without `databases`. `maxOpen` stays 16.
  - **Victim:** always the least recently used idle service, as today. If it is too young, the pool
    waits for that one; it never closes a more recently used one instead.
  - **Queue:** acquires that need a slot wait in one group per tenant, in order of arrival, and a
    new tenant joins the end. One synchronous step serves it: while the first group may build (a
    free slot, or the documented overshoot), reserve the slot and wake the group, whose oldest live
    waiter starts the build, so `databases(tenantId)` runs in a request for that tenant (a reserved
    tenant counts as building, so a later acquire joins it, and a woken waiter that does not build
    gives the slot back and runs the step again; the step also reclaims a reservation past its
    waiter's deadline, for which the pool's one timer is set, on every step, to the earlier of that
    deadline and the victim's age, the group's other waiters keep their place, and a waiter that
    wakes late first checks that it still owns the reservation); then close or await as many victims
    as the remaining groups need, arming one timer for a too-young victim. The step runs after every
    new waiter, lease, release, settled close, settled or failed build, expired waiter and timer.
    The same step closes services over the bound after an overshoot.
  - **Deadline:** each `acquire` keeps its one `acquireTimeoutMs` for the wait. A group whose
    waiters have all expired leaves the queue; one whose build has started is served.
  - **`close()`** rejects every waiter at once and clears the timer.
  - A `minOpenMs` at or above `acquireTimeoutMs` is allowed; new tenants may then get the 503 that
    names both bounds.
  - When more than `maxOpen` services were closed to make room within one minute, one `warn` for
    that minute names `maxOpen` and the count, never a tenant. It is logged when the count passes
    `maxOpen`, not at the end of the minute.
  - **Two rules settled while building:** a slot whose owner expires passes straight to that
    tenant's next waiter, and the waiter's own deadline timer does the reclaim, so the pool's one
    timer is not needed for it. A close still running after 1 s no longer counts as a slot about to
    come free, so another idle service is closed instead; the pool's timer is set for that too.
    After one hang the pool runs one close at a time for waiting tenants until a close finishes.
    After two in a row it closes nothing for them, since that would only take other tenants'
    services away, and tries one again when the older one is 10 s old. Once more than half of
    `maxOpen` (rounded up) have hung in a row, or hung closes hold every slot, only finished closes
    resume it, and a warning says so, at most once a minute.
- **Why:** The client ran out of local ports for new connections. Measured on PostgreSQL 16 for 80 s
  at 1000 requests a second over 50 tenants: with no minimum, 677 rebuilds a second, failures from
  42 s and 22,502 failed requests; at 100 ms, 215 a second, none failed, p50 18 ms, p95 178 ms; at
  250 ms, 74 a second, none failed, p95 751 ms. At 50 ms none failed, but a minute of it uses about
  20,000 of 28,232 local ports. A simulation of the queue above, without a database, held rebuilds
  at 162 a second at 100 ms, with p95 193 ms.
- **Limits, documented:** the pool is for long-running processes, not Workers; the cure for a
  sustained rebuild rate is a larger `maxOpen`; the option keeps the database reachable until then,
  at the price of the added wait. A busy tenant can still lose its slot when every other service is
  in use or already closing. A build that fails frees its slot at once, so a tenant database that
  refuses connections is retried on each request.
- **Test home:** `tenant-database.test.ts` (quiet pool with a parked waiter, the last idle service
  leased while one waits, expired and failed first groups, an acquire between reservation and build,
  two slots at once, order of arrival, a hot tenant, overshoot ageing, `close()` with waiters, one
  warning a minute), `tenant-database-postgres.test.ts`; the 80 s run is repeated on the built code,
  uniform and with one hot tenant.

### 3.13 Field keys are checked at start (V14-44)

- **Decision:** `SecretsPlugin({ fieldKeys })` loads the keyring during `register`; a missing or
  short key fails `start()` with an error naming the key id (or "blind index" for that secret, which
  has none) and the secret name, never the value, and carrying the provider's error as `cause`. The
  `onClose` that disconnects the provider is registered before the load, so a failed start leaves
  nothing open. For Vault, AWS, GCP and Azure this is the first network call of `start()`: the
  provider's own `requestTimeoutMs` bounds it, and `requestTimeoutMs: 0` leaves it unbounded.
  `docs/upgrading.md` says both.
- **Why:** `SIGNING_SECRET` and `JWT_SECRET` already fail at start.
- **Test home:** `field-keys.test.ts` (two first-use cases change), `field-keys-database.test.ts`.

### 3.14 A decryption failure names its row (V14-47)

- **Decision:** `FieldDecryptionError` gains `key`, the row's primary-key values, and its message
  includes them. `decryptRow` adds the key, because `FieldCipher.decrypt` never sees the row. A
  projection that decrypts also selects the key columns and drops them again, as it does for the
  tenant column. In the message, numbers, bigints, dates and ObjectIds are first turned into text,
  since the helper of `errors/diagnostic-name.ts` prints any non-string as its type. Each value is
  then escaped and cut to a fixed length by that helper, which also learns to escape C1 controls,
  U+2028 and U+2029, so a stored key cannot forge a log line. The served 500 stays masked.
- **Why:** One bad row fails a whole list, and the log is the only place that can say which.
- **Test home:** `field-encryption.test.ts`, `field-encryption-postgres.test.ts`.

### 3.15 A saturated pool says so (V13-50)

- **Decision:** `DatabaseUnavailableError`'s message states the condition. For `pool-saturated`:
  "The database connection pool had no free connection; nothing was sent." For `unreachable`: "The
  database is temporarily unavailable or could not be reached." The second stays general because it
  also covers a server's connection limit, throttling, and MongoDB and mariadb pool waits. The log
  keeps one `error` line for each refused request.
- **Why:** The two readings then agree; each line is a request that failed.
- **Test home:** `database-service-coverage.test.ts`, `pool-saturation-health.test.ts`.

### 3.16 Drizzle and Prisma ranges (V14-176, V14-177)

- **Drizzle:** the peer and dev range becomes `^0.45.2` in `database-plugin`, `vector-store-plugin`
  and `idempotency-plugin` (decided by the maintainer). `scripts/node-dependency-ranges.ts` is the
  source; the `package.json` and `deno.json` files, the root dev range, `test/deno-lane/deno.json`,
  its lockfile and `pnpm-lock.yaml` follow it. The example applications that pin `0.45.2` exactly
  move to the range too, except `apps/semantic-search`, whose pin a CLI test asserts, so that the
  workspace resolves one copy per version.
- **The floor stays tested:** a dev dependency `drizzle-orm-floor` (an npm alias of
  `drizzle-orm@0.45.2`, also in `vector-store-plugin`) and a test alias run the Drizzle suites
  against 0.45.2 in `pnpm run check:compat`; the normal suites use the newest 0.45.
- **Prisma:** `prisma@^7` and `@prisma/client@^7` become optional peers of `database-plugin`, so an
  install beside Prisma 8, or 6 and older, stops with npm's `ERESOLVE`. No source file imports them,
  so `scripts/node-manifests.ts` gains an override kind that states a peer-only range; the floor
  below joins its tool list. The README's setup names version 7 for `prisma`, `@prisma/client` and
  the driver adapter, and says Prisma 8 is not supported.
- **Why:** A caret range installs without `ERESOLVE`, and a stated range is useful only while
  something checks it. The wrong package in V14-177 is the `prisma` CLI, so a peer on the client
  alone would not catch it.
- **One string outside this milestone's packages:**
  `packages/cli/src/templates/client-dependencies.ts:53` holds the Drizzle version a scaffold
  installs, and `client-dependencies.test.ts` compares it with this range. The coordinating session
  agreed on 2026-12-25 that this milestone changes that one string, in the same commit as the rest
  of V14-176. It is the only exception to "`packages/cli` belongs to M152d".
- **Test home:** the Drizzle suites at both ends; npm install probes with packed tarballs.

### 3.17 Documentation rows (V14-5, V13-134, V13-183, V13-253)

- **V14-5:** already answered by #648 (C6).
- **V13-134, "Bounding a call":** two rows are wrong and are corrected. mysql2: a repository call
  cannot set the per-query `timeout`, the pool has no default for it, it does not cover the wait for
  a connection, and `queueLimit` bounds the queue's length only. Prisma on MySQL: the mariadb
  adapter's `queryTimeout` makes connections fail on MySQL 8.4 (`ER_TIMEOUT_NOT_SUPPORTED`). SQLite
  rows are added for each driver. Each row gives driver, option, default, what it does not bound,
  and the answer the client gets. The section also answers the row's readiness question: what
  `/ready` reports while calls wait.
- **V13-183:** the agent card and README say that `findPage` without `orderBy` follows the key
  columns, which for generated ids is not creation order, and that DynamoDB and Bigtable follow
  their own key order; order by a field you set.
- **V13-253:** `docs/database-transactions.md` and the README say that Prisma on MySQL under
  REPEATABLE READ can return the pre-write row from `update()`. Measured on MySQL 8.4: only when the
  update writes the values another session just committed; with other values it returns the new row.
- **Why:** Each is a statement a reader needs and cannot find today.
- **Test home:** docs-claims pass; each measured cell cites its probe.

### 3.18 A tenant write inside a D1 or memory transaction (approved extra)

- **Defect:** the transaction sources of D1 and the memory adapter have no `updateWhere` or
  `deleteWhere`. The tenant store then reads the row's tenant and writes by key. When the row is
  deleted and its key taken by another tenant's row before the commit, that row is changed and the
  call reports success. A repository write on an entity with data-change listeners runs in such a
  transaction, so it has the same gap. Reproduced on Cloudflare's local D1 engine.
- **Decision:** both sources gain `updateWhere` and `deleteWhere`. The condition is checked at the
  call, where a miss gives `null` or `false` and buffers nothing, and again at the commit. When it
  no longer holds there, nothing of the transaction is saved and the commit throws
  `SerializationConflictError` (409), as DynamoDB, Cosmos DB and Bigtable do. The tenant store, the
  encryption wrapper, the versioned writes and the watched entities use the members when they exist,
  so their code does not change.
- **D1, at the call:** reads in a D1 transaction see committed rows only, and that stays. The
  condition is checked by one `SELECT` with the key and the condition, against the committed row. No
  match answers `null` or `false`. So a condition on a column that the same transaction has already
  changed is still compared with the committed value: write a row with one versioned write per unit
  of work.
- **D1, at the commit:** the `batch()` starts with one check per conditional write, before any of
  the transaction's own statements. It asks the question of the call again, of the stored rows:
  `SELECT CASE WHEN EXISTS (SELECT 1 FROM t WHERE <key> AND <condition>) THEN 1 ELSE json_extract('{}', 'setu:write-condition') END`.
  A batch is one transaction, so nothing of another request runs between a check and the writes. An
  `UPDATE` that matches nothing does not fail a batch, which is why the check must. The check
  compares `COLLATE BINARY` with the text the call read, so a tenant id that differs only in case is
  refused. It uses the caller's own value when the stored one is not text, because D1 returns
  integers above 2^53 rounded. The column is looked up in the row without regard to ASCII case.
- **D1, the write itself** also carries the condition in its `WHERE`. When the transaction already
  holds an earlier write, which is decided in the same synchronous turn that buffers this one, a
  second check goes right before it. It fails when the row exists and does not match:
  `… WHERE <key> AND (<condition>) IS NOT TRUE`. It catches the transaction's own earlier write, or
  a trigger, changing the condition; without it the write would be lost and reported as done. A row
  that is already gone passes, so a foreign key's `ON DELETE CASCADE`, or the same delete twice,
  does not fail the commit.
- **D1, the error:** measured on the local engine, a failed check answers
  `D1_ERROR: bad JSON path: 'setu:write-condition': SQLITE_ERROR` and rolls the batch back; a match
  never evaluates the other branch. The error carries Setu's own path, so an application's
  `malformed JSON`, or its own bad path, is not taken for it. D1 errors have no code, so the text is
  the only signal; it is Setu's, not the engine's.
- **D1, as today:** delete, create and update of one key in one transaction works; a row created in
  the transaction is unknown to `update` and `updateWhere` until the commit; an update of a row that
  the transaction itself deleted, or removed through a foreign key, reports success and leaves it
  deleted.
- **Memory:** the overlay evaluates the condition on the transaction's own view, which includes its
  writes. Each buffered update or delete keeps the condition fields for the commit. For every column
  a condition names, the commit expects the value the transaction first found there, also when the
  condition names the transaction's own write, as in versions 1 to 2 to 3. The stored row at the
  moment of the call is no guide, because another request may have changed it in between. `commit()`
  checks them against the stored rows before it writes anything, beside the duplicate-key check; a
  missing or different row refuses the whole commit and releases a serializable slot. A plain write
  after a conditional one keeps the condition. A row created in the transaction needs none.
- **Memory, what a commit writes:** today a buffered update replaces the whole stored row with the
  copy taken at the call, so it silently undoes another request's change of another column. It now
  writes only the columns the transaction set, as every database does.
- **Watched entities:** the write's own short transaction can lose the race at its commit. The
  caller then gets the 409, not `null`, as on DynamoDB, Cosmos DB and Bigtable. The outbox already
  meets that on all three, the inbox on DynamoDB: the claim stays unique and the delivery is tried
  again. A failure count that loses the race is not counted, so parking can come one delivery later.
  Documented.
- **The error's home:** `SerializationConflictError` moves to `common`, and `database-plugin`
  re-exports it, as `EntityNotFoundError` did (§3.10). `cloudflare-plugin` cannot import
  `database-plugin`, and one class keeps one `instanceof` for every adapter. `DatabaseService`
  passes an error that already has a status through unchanged.
- **What is left:** a custom data source without the two members, which keeps the read and then the
  write by key. A plain `update` or `delete` through `uow.getRepository()` has no condition and
  stays as it is. On a D1 column that ignores case, §3.7's limit stays between the store's read and
  the call; it no longer lasts until the commit.
- **Cost:** a conditional write in a D1 transaction adds one statement to the batch, or two when the
  transaction already holds a write; at the call it reads the row once, as `update` does today.
  Documented.
- **Rejected:** `json('no matching row')` as the failing call gives the text `malformed JSON`, which
  an application's own row can give too. `changes()` after the write depends on nothing else running
  on the connection between two statements. Comparing the whole stored row in memory would refuse a
  commit for an unrelated change. A check only right before each write answered 409 on every retry
  after a cascade, and a check that lets an absent row pass would let two transactions both consume
  a one-time row. Remembering the transaction's own D1 writes at the call needs a row identity and
  an equality that only SQLite has.
- **Test home:** `d1-conditional-write.test.ts`, `workerd-d1-transaction.test.ts` on the real local
  engine, `memory-conditional-transaction.test.ts`, `conditional-write-conformance.test.ts`,
  `data-change-hooks.test.ts`, `tenant-store-race.test.ts`.

### 3.19 Error texts say what failed, and no more (approved extra)

- **Defect:** four served sentences promise what the error cannot know. A database or a broker
  refuses one call; a write the request made before it may stay, and a bare connection reset can
  follow a write that was sent.
- **Decision:** the served `detail` names the failure only. Status, title, problem type and `reason`
  stay.

  | Error                                        | Before                                                                                         | After                                                 |
  | -------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
  | `SerializationConflictError`, both reasons   | "The write conflicted with a concurrent transaction and was rolled back. It is safe to retry." | "The write conflicted with a concurrent transaction." |
  | `DatabaseUnavailableError`, `unreachable`    | "The database is temporarily unavailable. The request was not applied."                        | "The database is temporarily unavailable."            |
  | `DatabaseUnavailableError`, `pool-saturated` | "The database connection pool is busy. The request was not applied."                           | "The database connection pool is busy."               |
  | `BackendUnavailableError`                    | "The request was not applied."                                                                 | "The backend is unavailable."                         |

- **Quotes:** every test, fixture and document that repeats a sentence changes with it, and JSDoc
  that promises the same for the whole request. What the library knows about one call, such as "the
  job was not sent", stays in developer documentation. `docs/problem-types.md` and the website page
  belong to M152c, which has already corrected them (`12be28b5e`).
- **Test home:** `error-status-hints.test.ts`, `refusal-status.test.ts`,
  `problem-type-status.test.ts`, `backend-fault.test.ts`, `rabbitmq-durability.test.ts`,
  `exceptions/test/integration/backend-fault-status.test.ts`.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** ships in minor 0.15.0. `AccountDirectory`'s methods and `link`
receive an extra argument (an implementation that ignores it still compiles); `EntityNotFoundError`
is imported from `@setu-ts/common`; custom claims move to the top level of access tokens; access
tokens expire after 15 minutes by default; with multi-tenancy registered, an account-flow call must
state its tenant; `SecretsPlugin({ fieldKeys })` can fail `start()`, after its first network call;
`update()` on a missing key answers 404, and `null` on the tenant store's schema and database arms;
authentication listeners run beside each other, a failure may arrive after a later sign-in, and
nothing is skipped; `AuthenticationEvent.occurredAt` is required; a tenant write no longer matches
an id that differs in case, accent or trailing spaces; mails sent before the upgrade are `invalid`
once a tenant is passed; an account record that already has a `tenant` field is refused when the
call passes no tenant, with or without multi-tenancy; a new tenant can wait up to `minOpenMs` for a
slot; `npm install` refuses Prisma 8, and 6 and older, beside the plugin; a write-concern error at
commit is a `DatabaseTimeoutError` with the driver's error, and its retry label, in `cause`; a
refresh token's id grows from 22 to 73 characters and contains a `.`, which a custom store's column
must hold; a conditional write in a D1 or memory transaction, and one on an entity with data-change
listeners there, runs instead of answering 501, and the commit can answer 409; four served `detail`
sentences change (§3.19).

| Exported symbol                       | Kind          | Consumer / real code path that READS it                                                   |
| ------------------------------------- | ------------- | ----------------------------------------------------------------------------------------- |
| `AccountFlowCallOptions` (common)     | type          | `IAccountFlows`'s four methods; the `accounts` example routes                             |
| `AccountScope` (auth-plugin)          | type          | `AccountDirectory` and `link`; the example directories                                    |
| `AuthEventOptions` (auth-plugin)      | type          | `SignInConfig.events`, read by `AuthEventSource`                                          |
| `RedisRefreshTokenStore`              | class         | `RefreshTokenOptions.store`                                                               |
| `IRefreshTokenRedisClient`            | type          | `RedisRefreshTokenStore`'s constructor; `fromNodeRedis` clients satisfy it                |
| `RefreshTokenStoreUnavailableError`   | class         | Thrown by the Redis store; `errorHandler` reads its 503 hint                              |
| `RedisRefreshTokenStoreOptions`       | type          | `RedisRefreshTokenStore`'s constructor                                                    |
| `EntityNotFoundError` (common)        | class (moved) | Thrown by every adapter's `update`, D1 and the versioned writes                           |
| `SerializationConflictError` (common) | class (moved) | Thrown by `DatabaseService`, the memory and D1 commits; `errorHandler` reads its 409 hint |

### 4.1 Options — every option names its consumer

| Option                            | Consumer                                  | Behavior (per implementation)                                                          |
| --------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------- |
| `{ tenant }` on account flows     | `AccountFlowsService`                     | Bound into the token and handed to the directory and `link`; `null` = shared accounts  |
| `AccountRecord.tenant`            | `AccountFlowsService`                     | Compared with `===` to a non-null scope                                                |
| `AccountRecord.claims`            | `AccountFlowsService.#stamp`              | Joined to `{ id }` for the session stamp                                               |
| `AccountMailOptions.from`         | `sendAccountMail`                         | The message's `from`                                                                   |
| `signIn.events.maxPending`        | `AuthEventSource`                         | Integer ≥ 1; bound per listener and class                                              |
| `signIn.events.listenerTimeoutMs` | `AuthEventSource`                         | 1–2147483647; when a running call is reported                                          |
| `signIn.events.drainTimeoutMs`    | `AuthEventSource.drain`                   | 1–2147483647; bound of each stop drain                                                 |
| `AuthenticationEvent.occurredAt`  | `subscribeToAuthenticationEvents`         | Recorded in the audit entry's metadata                                                 |
| `minOpenMs`                       | `TenantDatabases`                         | 0–2147483647, default 100; `0` restores immediate closing; refused without `databases` |
| `DatabaseTimeoutError.reason`     | `errorHandler`'s log; application code    | Gains `'unconfirmed'`, served as `database-unconfirmed` (§3.8)                         |
| `FieldDecryptionError.key`        | the error's own message; application logs | The key columns the wrapper resolved; required for encryption                          |

## 5. Implementation files

| File                                                                                                                                                                                                       | Purpose                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `packages/common/src/services/account-flows.ts`, `auth-events.ts`, `src/index.ts`                                                                                                                          | §3.1, §3.6 contracts                      |
| `packages/common/src/errors/entity-not-found.ts`                                                                                                                                                           | §3.10, moved class                        |
| `packages/auth-plugin/src/accounts/account-flows.ts`, `account-mail.ts`, `config.ts`                                                                                                                       | §3.1, §3.2                                |
| `packages/auth-plugin/src/interfaces/index.ts`, `src/index.ts`, `src/errors.ts`                                                                                                                            | Types, exports, the store's 503           |
| `packages/auth-plugin/src/services/refresh-token-service.ts`                                                                                                                                               | §3.3, §3.5                                |
| `packages/auth-plugin/src/stores/refresh-token-store.ts`, `stores/sweep-expired.ts`                                                                                                                        | §3.4 index                                |
| `packages/auth-plugin/src/services/refresh-family.ts`                                                                                                                                                      | §3.4, the id helper                       |
| `packages/auth-plugin/src/stores/redis-refresh-token-store.ts`                                                                                                                                             | §3.4 Redis store                          |
| `packages/auth-plugin/src/events/auth-events.ts`, `events/listener-queue.ts`                                                                                                                               | §3.6                                      |
| `packages/auth-plugin/src/plugin/auth-plugin.ts`, `sign-in/config.ts`                                                                                                                                      | Wiring and validation of `signIn.events`  |
| `packages/audit-plugin/src/recording/auto-record.ts`                                                                                                                                                       | `occurredAt`                              |
| `packages/database-plugin/src/tenancy/database-tenant-data-store.ts`, `tenant-databases.ts`                                                                                                                | §3.7, §3.10, §3.12                        |
| `packages/database-plugin/src/tenancy/exact-text.ts`; `adapters/drizzle/drizzle-adapter.ts`, `adapters/mongo/mongo-data-source.ts`, `encryption/encrypting-data-source.ts`, `services/database-service.ts` | §3.7, the class, the helper and its users |
| `packages/database-plugin/src/repositories/base-repository.ts`, `versioned-write.ts`, `src/interfaces/index.ts`                                                                                            | §3.7, §3.10                               |
| `packages/database-plugin/src/notifications/database-notification-store.ts`                                                                                                                                | §3.10, reads the missing-key error        |
| `packages/common/src/services/database.ts`, `services/tenancy.ts`                                                                                                                                          | §3.10, `@throws` text                     |
| `packages/common/src/errors/problem-types.ts`                                                                                                                                                              | §3.8, the new type                        |
| `packages/database-plugin/src/errors/classify.ts`, `src/errors.ts`, `src/index.ts`                                                                                                                         | §3.8, §3.9, §3.10                         |
| `packages/database-plugin/src/adapters/*/` data sources, `services/database-service.ts`                                                                                                                    | §3.10, §3.11, §3.15                       |
| `packages/database-plugin/src/encryption/errors.ts`, `encrypting-data-source.ts`                                                                                                                           | §3.14                                     |
| `packages/cloudflare-plugin/src/database/d1-data-source.ts`                                                                                                                                                | §3.10                                     |
| `packages/secrets-plugin/src/services/field-keyring.ts`, `plugin/secrets-plugin.ts`                                                                                                                        | §3.13                                     |
| `scripts/node-dependency-ranges.ts`, `scripts/node-manifests.ts`, `scripts/codemods/node-test-config.ts`, the generated manifests and lockfiles                                                            | §3.16                                     |
| `packages/common/src/errors/serialization-conflict.ts`, `errors/backend-fault.ts`                                                                                                                          | §3.18 moved class; §3.19                  |
| `packages/cloudflare-plugin/src/database/d1-sql.ts`, `d1-data-source.ts`, `d1-adapter.ts`                                                                                                                  | §3.18 guard, members, commit mapping      |
| `packages/database-plugin/src/adapters/memory/memory-adapter.ts`, `src/errors.ts`                                                                                                                          | §3.18 members and commit check; §3.19     |
| `apps/accounts*`, `docs/`, READMEs, agent cards, `PUBLIC_API.md`, `CHANGELOG.md`, `upgrading.md`                                                                                                           | Every row's documentation                 |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                             | src covered                                            | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth-plugin/test/integration/account-flows-tenant.test.ts`                                           | `accounts/account-flows.ts`, `config.ts`               | Same email in two tenants: a reset on `b` changes only `b`; an `a` token on `b`, and on none, is `invalid`; an omitted tenant beside multi-tenancy refuses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `auth-plugin/test/integration/account-flows-kernel.test.ts`                                           | the same, through a kernel app                         | Two tenants resolved from the request, real multi-tenancy plugin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `auth-plugin/test/unit/account-mail.test.ts`, `account-flows-config.test.ts`                          | `account-mail.ts`, `config.ts`                         | `from` present on both send paths, absent key otherwise, refused values                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `auth-plugin/test/unit/refresh-token-service.test.ts`                                                 | `refresh-token-service.ts`                             | `exp` present by default; claims top level on issue and refresh; each reserved name as a claim changes nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `auth-plugin/test/unit/memory-refresh-token-store.test.ts`                                            | `refresh-token-store.ts`                               | `revokeFamily` reads only its family's records (counted, not timed); the index is empty after expiry and sweep                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `auth-plugin/test/unit/redis-refresh-token-store.test.ts`, `integration/*.real.test.ts`               | `redis-refresh-token-store.ts`                         | One contract table over both stores; two racing rotations have one winner; a rotation after revocation stores nothing; ioredis and node-redis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `auth-plugin/test/unit/auth-events.test.ts`                                                           | `auth-events.ts`, `listener-queue.ts`                  | A hanging listener does not delay another, nor hold `waitUntil` past its bound; a sign-in during a failure flood, and a failure during a sign-in flood, reach a slow listener; drops, order, drain, options                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `auth-plugin/test/unit/refresh-family.test.ts`, `sweep-expired.test.ts`                               | `refresh-family.ts`, `sweep-expired.ts`                | Ids with and without a `.`; the callback runs for each deletion, and stores without one behave as before                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `auth-plugin/test/unit/refresh-token-resolve-principal.test.ts`, `integration/tenant-binding.test.ts` | `refresh-token-service.ts`                             | Claims and `amr` at the top level after a refresh; `jwt.tenantClaim` accepts a refreshed token                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `auth-plugin/test/unit/auth-plugin-options.test.ts`                                                   | `auth-plugin.ts`, `sign-in/config.ts`                  | Refused `signIn.events` values; the 503 hint of `errors.ts` is in the Redis store row                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `common/test/unit/auth-events.test.ts`                                                                | `services/auth-events.ts`                              | The events it builds carry `occurredAt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `audit-plugin/test/integration/auto-record-auth.test.ts`                                              | `auto-record.ts`                                       | `occurredAt` in the metadata; `timestamp` is the recording time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `database-plugin/test/unit/database-tenant-data-store.test.ts`                                        | `database-tenant-data-store.ts`                        | `null` for an unknown id in all three arms, inside an ambient transaction too, which still commits; a unit-of-work view                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `database-plugin/test/unit/tenant-precondition.test.ts`                                               | `exact-text.ts`, `database-tenant-data-store.ts`       | `ExactText` reaches the source through encryption, stamps, an audited entity, a decorated source and a unit of work; every source that does not know it refuses; each dialect's fragment, also on `citext`, a domain and `numeric`; an encoder returning bytes or SQL; a tenant column with a blind index; the store reads first for Prisma, a custom adapter, a proxied service, another service's unit of work, a subclass with its own `getRepository`, an unknown dialect and no `sql`, and refuses `ACME`; a plain text condition is unchanged                                                                                                                                                                                                                                                        |
| `database-plugin/test/integration/tenant-precondition-postgres.test.ts`                               | `drizzle-adapter.ts`                                   | `text`, `citext` and nondeterministic columns: four writes, case, accent and trailing-space variants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `database-plugin/test/integration/store-conformance-mysql.test.ts`                                    | the same, on MySQL 8.4                                 | `ACME` against `acme` on the default collation, Drizzle and Prisma; a `binary(16)` tenant column encoded with `UUID_TO_BIN` still updates and deletes its own rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `database-plugin/test/unit/tenant-database.test.ts`                                                   | `tenant-databases.ts`                                  | Builds stay within `maxOpen` per `minOpenMs` outside overshoot; the cases of §3.12; deadline still honoured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `database-plugin/test/unit/classify-driver-error.test.ts`                                             | `errors/classify.ts`                                   | 1265; `MongoWriteConcernError` alone, with `10107` and with the commit label; 11601                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `database-plugin/test/unit/conditional-write-conformance.test.ts`                                     | every adapter's data source                            | `update` on a missing key is `EntityNotFoundError`, with no id in the message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `cloudflare-plugin/test/unit/d1-database.test.ts`                                                     | `d1-data-source.ts`                                    | The same row, direct and in a transaction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `database-plugin/test/integration/real-drizzle-mysql.test.ts`                                         | `drizzle-adapter.ts`                                   | The REPEATABLE READ case of §1 returns the new row; `create` takes no lock                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `database-plugin/test/integration/field-encryption.test.ts`                                           | `encryption/*`                                         | A tampered row is named by a string, numeric and composite key, under a projection without the key; a key holding a newline stays on one line; the served body names nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `database-plugin/test/unit/database-service-coverage.test.ts`                                         | `database-service.ts`                                  | One message for each reason; the two §3.8 errors at commit, and every other commit rule unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `secrets-plugin/test/unit/field-keys.test.ts`                                                         | `field-keyring.ts`, `secrets-plugin.ts`                | Missing, short and present keys at `start()`; no value in the error                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `database-plugin/test/integration/real-mongo-adapter.test.ts`                                         | `mongo-data-source.ts`, `classify.ts`                  | A case-insensitive collection refuses `ACME`, by index; an unsatisfiable write concern, direct and at commit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `database-plugin/test/integration/real-prisma-adapter.test.ts`, `real-prisma-mysql.test.ts`           | `prisma-adapter.ts`                                    | Missing key 404; a nested write's missing relation keeps its error; 1265; `ACME` against `acme`, on a `citext` column too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `database-plugin/test/integration/tenant-database-postgres.test.ts`, `pool-saturation-health.test.ts` | `tenant-databases.ts`, `database-service.ts`           | Real reopen after ageing; the saturated message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `secrets-plugin/test/integration/field-keys-database.test.ts`                                         | the same, with the database plugin                     | A bad key stops `start()` and the provider is disconnected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `common/test/unit/problem-types.test.ts`, `database-plugin/test/fixtures/error-problems.ts`           | `problem-types.ts`, `errors.ts`                        | The twelfth type, its title and detail, field by field                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `test/unit/node-manifests.test.ts`                                                                    | `scripts/node-manifests.ts`                            | The peer-only override writes an optional peer and leaves the dev range alone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `cloudflare-plugin/test/unit/d1-conditional-write.test.ts`                                            | `d1-sql.ts`, `d1-data-source.ts`, `d1-adapter.ts`      | In a transaction: match, miss, scalar and composite keys. A row changed, deleted or re-created after the call and before the commit gives `SerializationConflictError`, and every row keeps its whole content, another entity's create included. These commit: two updates, update then delete, delete twice in sequence and in parallel, a cascade then a delete of the child, delete then create then update (the new row is updated). These do not: the same version twice, in sequence and in parallel, and a trigger that changes the condition. An integer above 2^53 given as text, and a condition named in another case than its column, commit. Update after a create is `null`. A refused write buffers no check. An application's own `malformed JSON` and own bad path pass through unchanged |
| `cloudflare-plugin/test/e2e/workerd-d1-transaction.test.ts`                                           | the same, on wrangler's local D1                       | The error text and the rollback on the real engine; the tenant store in a unit of work, and on an entity whose listener re-creates the row as tenant `b`'s, leaves `b`'s row whole; the same with a `NOCASE` tenant column; the served 409 body; a cascade commits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `database-plugin/test/unit/memory-conditional-transaction.test.ts`                                    | `memory-adapter.ts`                                    | The same races on the memory adapter; a plain write after a conditional one; versions 1 to 3 in one transaction; a full-row write before a conditional one, with the row consumed or re-created by another; another request's change of another column is kept; a refused commit frees a serializable slot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `database-plugin/test/unit/data-change-hooks.test.ts`, `tenant-store-race.test.ts`                    | `database-service.ts`, `database-tenant-data-store.ts` | A watched entity's conditional writes run and emit once; a row re-created inside the listener is refused; a custom source without the members still falls back                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `common/test/unit/serialization-conflict.test.ts`                                                     | `errors/serialization-conflict.ts`                     | 409 hint, both reasons and types, exact `detail`; the same class from both packages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `common/test/unit/entity-not-found.test.ts`                                                           | `errors/entity-not-found.ts`                           | 404 hint, name, entity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Each code row's test is run once against the unfixed source and must fail there. Tests that assert
today's text or behaviour change with the row: the missing-key texts in the Cosmos, MongoDB,
Drizzle, Prisma, memory and repository-contract suites, both barrel-export tests, and the cases §3.3
to §3.6 and §3.13 name. The guarded suites count only when they ran against their real backends.

## 7. Verification gates

```bash
git branch --show-current   # feat/152a-accounts-tenants-database
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage packages/common packages/auth-plugin packages/audit-plugin packages/database-plugin packages/secrets-plugin packages/cloudflare-plugin packages/vector-store-plugin packages/idempotency-plugin packages/multi-tenancy-plugin
pnpm run test:deno-lane     # never beside the tooling shard
pnpm run check:docs
pnpm run check:third-party
pnpm run check:apps
pnpm run check:compat
pnpm run check:versions
pnpm run check:node-build --require-all
node scripts/node-manifests.ts --check
pnpm run audit:ci
pnpm run ci:local --shard cli   # the scaffold's Drizzle string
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
`maxPending` per listener and class. A Redis family is one key of constant size. Successful service
rebuilds are at most `maxOpen` per `minOpenMs`, plus documented overshoot; a build that fails frees
its slot at once. A waiting `acquire` ends at `acquireTimeoutMs`. An access token lives 15 minutes
by default.

**Findings.**

| #   | Threat                                                                                                                                   | Resolution                                                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| S1  | A reset asked on tenant `b` changes the account in `a` with the same address                                                             | Directory receives the tenant (§3.1)                                                                                                       |
| S2  | A token issued on `a` is redeemed on `b`, or where no tenant is given                                                                    | Tenant in the binding; no fallback between bound and unbound (§3.1)                                                                        |
| S3  | The application forgets the tenant                                                                                                       | Refused while multi-tenancy is registered, alike for a known and an unknown address (§3.1)                                                 |
| S4  | A custom claim named `roles`, `scope`, `act` or `exp` raises privilege or lifetime                                                       | Reserved names removed before signing (§3.3)                                                                                               |
| S5  | A user replays one old token to occupy the event loop                                                                                    | Family index; a revoked family is not walked again (§3.4)                                                                                  |
| S6  | A rotation races a revocation in Redis and leaves a live descendant                                                                      | One script per family changes and checks the revoked marker (§3.4)                                                                         |
| S7  | Redis evicts part of a family and a revoked token becomes live                                                                           | Marker and records share one key; a missing key refuses (§3.4)                                                                             |
| S8  | Token material, principals or keys reach Redis key names, errors or logs                                                                 | Keys carry the namespace and random ids only; errors use fixed text (§3.4)                                                                 |
| S9  | A flood of failed sign-ins hides a real sign-in                                                                                          | Separate queues; successes first; drops are warned (§3.6)                                                                                  |
| S10 | One account fills the sign-in class by signing in repeatedly                                                                             | Accepted and documented, as today; its own rows name it                                                                                    |
| S11 | A tenant named `ACME` writes `acme`'s rows                                                                                               | Exact comparison inside the write, or a read and `===` before it (§3.7)                                                                    |
| S12 | The answer to a foreign row differs from the answer to an unknown one                                                                    | Both `null` or `false`, on all three arms (§3.7, §3.10)                                                                                    |
| S13 | A 404 or its log line repeats a caller-chosen id                                                                                         | The message names the entity only (§3.10)                                                                                                  |
| S14 | A decryption error exposes a stored value                                                                                                | Key columns and reason only; the served body stays masked (§3.14)                                                                          |
| S15 | A start-time key failure prints the secret                                                                                               | The error names the key id and secret name (§3.13)                                                                                         |
| S16 | A tenant drives constant opening and closing of databases                                                                                | Minimum open time and a warning (§3.12)                                                                                                    |
| S17 | A directory ignores the tenant it is handed, or looks it up without regard to case                                                       | The record names its tenant and is compared exactly (§3.1)                                                                                 |
| S18 | `amr` in the claims satisfies a step-up route without a second factor                                                                    | Only the application's own principal carries it; the docs say to record what was really done (§3.3)                                        |
| S19 | Revoking a family fails half way and an access token survives                                                                            | Flag first; a retry returns the same records; `refresh` hands out no successor after a failed revocation (§3.4)                            |
| S20 | A Redis failover loses a revocation                                                                                                      | Accepted and documented; the next replay revokes again (§3.4)                                                                              |
| S21 | A client names many tenant ids to fill the per-tenant pool                                                                               | The `tenants` registry refuses unknown ones before the pool; waits are bounded; the docs tie the option to a registry (§3.12)              |
| S22 | A stored key with a newline forges a log line, or puts personal data in the log                                                          | Escaped and cut (§3.14); the docs say that key values reach the log                                                                        |
| S23 | A caller forges the exact comparison, or a wrapper loses it                                                                              | An internal class carried as the value; code that does not know it refuses, and an unrecorded service or unit of work is read first (§3.7) |
| S24 | A tenant id closes the MongoDB regular expression early                                                                                  | Every metacharacter escaped, anchored with `\A` and `\z`, beside `$eq` (§3.7)                                                              |
| S25 | A signed-in user hides failed sign-ins behind a stream of their own sign-ins                                                             | One failure after ten successes (§3.6)                                                                                                     |
| S26 | A directory error answers differently for a known and an unknown id                                                                      | Redemption answers `invalid` and logs (§3.1)                                                                                               |
| S27 | A row deleted and re-created under the same key by another tenant before the commit is changed, on D1, in memory or for a watched entity | The condition is part of the buffered write and fails the whole commit (§3.18)                                                             |
| S28 | An application's own SQL error is served as a retryable conflict, or the guard's failure as a 500                                        | Setu's own path text in the error; both directions tested on the real engine (§3.18)                                                       |
| S29 | A served text tells a client that a repeat is safe when an earlier write stayed                                                          | The sentence names the failure only (§3.19)                                                                                                |

**Obligations for the implementation audit.** Drive S1–S29 on the committed tree, each with a
positive control. Use a real MySQL default collation for S11, with case, accent and trailing-space
variants, and the same on a collated MongoDB collection and a `citext` column; for S24 use ids
holding `.`, `\z`, `|`, a newline and NUL; repeat S11 with a custom adapter whose `=` ignores case,
with a decorated shipped adapter, and through Prisma on a `citext` column. Race rotation against
revocation on a real Redis (S6) and delete each key in turn (S7). Plant canaries in the token,
principal, stored value and secret, and prove them absent from responses, errors, logs and Redis key
names (S8, S13–S15). Compare the reset answer, and its timing, for a known and an unknown address
with and without a tenant (S3). Hold every slot from many tenant ids and show that an open tenant is
still served (S21). Remove each new control in turn and show that its probe fails.

## 9. Risks & mitigations

- The tenant refusal (§3.1) surprises an application whose accounts are shared by all tenants → the
  error names `tenant: null`, and `docs/upgrading.md` has the step.
- On Prisma, D1 and custom adapters each column-isolation write adds one key read → stated in the
  docs.
- `minOpenMs` trades latency for a reachable database → default chosen from a real run, `0` restores
  the old behaviour, and the warning names `maxOpen`.
- Loading field keys at start adds the provider's first network call to `start()` → its own
  `requestTimeoutMs` bounds it, and `docs/upgrading.md` says so.
- A D1 engine that words a bad JSON path differently → the match is on Setu's own path, not on the
  words around it; a text without it would surface as a failed commit (500) with nothing saved,
  never as a write.
- `CHANGELOG.md`, `PUBLIC_API.md` and the `common` barrel conflict with the sibling milestones →
  `develop` is merged in once, before the last review.

## 10. Out of scope

- A database-backed refresh store: no milestone; `RefreshTokenStore` stays the seam.
- Changing the level or volume of the 5xx log line: M152c owns `exceptions`.
- Drizzle 1.0 and Prisma 8.
- V13-63: M152c confirmed that `auth-plugin` needs no code. M152c adds the one README section on its
  own branch, beside the `openapi-plugin` option it documents.
- `DatabaseNotificationStore` finds a recipient with the database's own equality, so on a
  case-insensitive column two recipients that differ in case see each other's notifications. Found
  while checking §3.7; reported, not part of these rows.
- A token confined to an empty scope list loses the confinement when it is refreshed; reported.
- `PROTOCOL_SEQUENCE_TIMEOUT` from mysql2 has no class in the classifier; documented only.
- Prisma's `updateWhere` answers `null` for a nested write's missing related row, as today.
- Closing any smoke row: each is re-run on the published `0.15.0`.
