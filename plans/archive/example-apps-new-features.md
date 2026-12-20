# Example apps for the 0.14.0 features (`apps/*`)

> **Status:** Approved 2026-12-18; implementation not started. Branch:
> `feat/example-apps-new-features`. This work has no ROADMAP entry and no status entry in
> `CLAUDE.md`, by the maintainer's direction; no committed document outside this plan names it.

## 0. Objective & scope

No example under `apps/` uses a feature from M147 (account flows and signed tokens), M148
(transactions, audit, caching and tenancy), M149 (background work and app services), M150 (HTTP,
protocols and observability) or the decorator-ergonomics work merged as !30. On every PR,
`check:apps` type-checks and smoke-runs all 23 examples (all but `cloudflare` on PR #626), so the
examples work, but a reader who learns the framework from them never sees the 0.14.0 surface. This
work shows every one of those features in an example that the CI gate runs. It adds two new examples
where no existing app has the right plugins, and extends six existing examples where the feature
fits what the app already teaches.

- **In scope:**
  - The new examples `apps/accounts` and `apps/background-jobs`.
  - Additions to `apps/database`, `apps/di-decorators`, `apps/multi-tenant`, `apps/worker-pool`,
    `apps/rest-api`, `apps/realtime-clients`, `apps/grpc` and `apps/grpc-workspace`.
  - Every listing of the example set (§5.3), and the `docs/examples.md` walkthrough for each new or
    changed example.
  - Class-based twins of `rest-api`, `cqrs` and `realtime-clients` (§3.7), added 2026-12-19.
- **NOT this work:**
  - `apps/webhooks`, which the guarded-fetch milestone (branch `feat/m151-guarded-fetch-webhooks`)
    ships itself.
  - Features that need a real external service (§3.3). They stay proven by their package suites.
  - Any framework change. If an example finds a framework defect, it is registered and fixed on a
    `fix/` branch, never worked around in the example (memory: demos show no defect or workaround).

## 1. Contracts verified from SOURCE (not names)

Every surface an example will call, read in source on `origin/develop` at `ade6db932`.

| Reference                                     | Source (file:line)                                                                                                                                                                  | Verified surface / fact                                                                                                                                                                                                                                                     |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IAccountFlows`                               | `packages/common/src/services/account-flows.ts:60`; `AccountFlowsService` `packages/auth-plugin/src/accounts/account-flows.ts:82`                                                   | `requestPasswordReset(email)` resolves whether or not the account exists; `resetPassword` returns `reset`/`invalid`/`expired`; `sendEmailVerification`; `verifyEmail`. Tokens are stateless signed values bound to the email and current hash, so no token store is needed. |
| `AuthPlugin({ signedValues, accounts })`      | `packages/auth-plugin/src/interfaces/index.ts:474`, `AccountFlowsOptions` :609, `AccountDirectory` :516                                                                             | `accounts` requires `signedValues`. The app supplies `findByEmail`, `findById`, a conditional `setPasswordHash` and `markEmailVerified`. A reset requires a `sessionStamp`.                                                                                                 |
| `requireSignedUrl()` / `ISignedValues`        | `packages/auth-plugin/src/guards/signed-url-guard.ts:48`; `packages/common/src/services/signed-values.ts:132` (`signUrl` :170)                                                      | An altered, unsigned, expired or wrong-method link gets 403 `Invalid Signature` and the handler does not run (guard :68-74). The key is at least 32 bytes, read as `SIGNING_SECRET` from secrets, then config, then env.                                                    |
| Remember-me                                   | `packages/session-plugin/src/options.ts:162` (`rememberMaxAge`); `packages/common/src/services/auth-session.ts:52`                                                                  | `signIn(ctx, principal, { remember: true })` sets `Max-Age=<rememberMaxAge>` on `setu_session`; `false` sets no `Max-Age`.                                                                                                                                                  |
| `RefreshTokenService` stamp revocation        | `packages/auth-plugin/src/index.ts:122`, `MemoryRefreshTokenStore` :131                                                                                                             | After the `sessionStamp` changes, `refresh(old)` returns `null` and the family is revoked.                                                                                                                                                                                  |
| Credentials file                              | `packages/secrets-plugin/src/index.ts:33-38`; options `src/interfaces/index.ts:36`; JWT secret lookup `packages/auth-plugin/src/secret/jwt-secret.ts:7`                             | `SecretsPlugin({ provider: 'credentials-file', … })` decrypts at `register()` with `SETU_CREDENTIALS_KEY`. `sealCredentials` writes the file. `JWT_SECRET` and `SIGNING_SECRET` are read from secrets first.                                                                |
| Mail interceptors and events                  | `packages/common/src/services/mail.ts:54,118`; `packages/mail-plugin/src/interfaces/index.ts:303`                                                                                   | An interceptor returning `false` cancels the send. `CAPABILITIES.MAIL_EVENTS` emits `sending`/`sent`/`cancelled` with no body. The `log` provider keeps the last 1,000 messages.                                                                                            |
| Nested transactions                           | `packages/database-plugin/src/errors.ts:88`; `src/services/database-service.ts:403`                                                                                                 | An inner `transaction` that throws marks the outer rollback-only. The outer rejects with `TransactionRollbackOnlyError` even when its work caught the error. Works on the memory adapter.                                                                                   |
| Data-change hooks                             | `packages/common/src/services/data-changes.ts:74`; registered at `packages/database-plugin/src/plugin/database-plugin.ts:329`                                                       | `subscribe({ entities, before: true }, listener)` runs inside the write's transaction, and a rejection rolls the write back.                                                                                                                                                |
| Write stamps                                  | `packages/database-plugin/src/interfaces/index.ts:407`; `src/services/write-stamps.ts`                                                                                              | `stamps: { entities, actor?, value? }` sets `createdAt`/`updatedAt`, plus `createdBy`/`updatedBy` when `actor` is set, and overwrites caller-supplied values.                                                                                                               |
| Automatic audit and integrity                 | `packages/audit-plugin/src/interfaces/index.ts:134,199,213`; `verifyAuditEntries` `src/integrity/integrity.ts:214`                                                                  | `record.dataChanges` / `record.authentication` need `storage: 'database'` and an `IAuditDbClient`. `integrity` stamps an HMAC-SHA-256 `{ keyId, mac }`. Verification returns `{ valid, failures }` with `mac-mismatch`. It does not detect deleted entries (README :298).   |
| Stale-while-revalidate and custom store       | `packages/common/src/services/cache.ts:73-79`; `packages/cache-plugin/src/interfaces/index.ts:10`, `src/plugin/cache-plugin.ts:95-101`                                              | `getOrSet(key, load, { ttlSeconds, staleSeconds })` returns the stale value and refreshes once in the background. `store: 'custom'` takes an `ICacheStore`.                                                                                                                 |
| `@Transactional`, `@Cacheable`, `@CacheEvict` | `packages/decorator-plugin/src/decorators/transactional.ts:104`, `caching.ts:206,290`                                                                                               | These work only on instances `DecoratorPlugin` binds. A missing database or cache capability refuses the start with `DecoratorCapabilityError`.                                                                                                                             |
| Database-per-tenant store                     | `packages/database-plugin/src/tenancy/database-tenant-data-store.ts:926` (options :842); `DatabasePerTenant` `packages/multi-tenancy-plugin/src/strategies/database-strategy.ts:14` | Works on the memory arm. `maxOpen` (default 16) bounds open tenant databases with idle LRU eviction. Schema-per-tenant needs Drizzle on PostgreSQL.                                                                                                                         |
| Queue job controls                            | `packages/common/src/services/queue.ts:115-330`                                                                                                                                     | `job.signal`, `updateProgress`, per-job `timeoutMs` and `priority`, per-name `limiter`, `onCompleted`, `onProgress` and `getJob`, all on the memory backend.                                                                                                                |
| Delayed publish and batch consumption         | `packages/common/src/services/messaging.ts:186,246,557,724`                                                                                                                         | `publish(…, { delayMs })` on the memory broker. `subscribeBatch` is optional on `IMessageBroker`; batches are bounded by `maxSize` and `maxWaitMs` and settled together.                                                                                                    |
| Worker transfer lists                         | `packages/common/src/services/worker-pool.ts:50`; `transferable` `packages/runtime/src/worker/transferable.ts:97`                                                                   | `pool.run(task, input, { transfer: [buf] })` detaches `buf` in the caller.                                                                                                                                                                                                  |
| Notification inbox                            | `packages/common/src/services/notification.ts:53-156`; `MemoryNotificationStore` `packages/notification-plugin/src/stores/memory-notification-store.ts:107`                         | A `store` channel feeds `CAPABILITIES.NOTIFICATION_INBOX`: `list`, `markRead`, `countUnread`, scoped to the user.                                                                                                                                                           |
| Streamed uploads                              | `packages/common/src/services/storage.ts:174,190`; memory `putStream` `packages/storage-plugin/src/providers/memory-provider.ts:125`                                                | `putStream` works on memory and local. `getSignedUploadUrl` is refused on memory, local and R2.                                                                                                                                                                             |
| Response schemas                              | `packages/common/src/services/response-schema.ts:39`; kernel `packages/kernel/src/application/application.ts:1061`                                                                  | With `ValidationPlugin` registered, a declared `schema.response` strips undeclared top-level fields, and a mismatch is a masked 500. `rest-api` already declares them (`todos.controller.ts:27,40`).                                                                        |
| `Accept` negotiation                          | `packages/common/src/http/media-type-negotiation.ts:175,347`                                                                                                                        | `respondByAccept(ctx, handlers, { onUnacceptable: 'refuse' })` sends 406 Problem Details and `Vary: Accept`.                                                                                                                                                                |
| Named routes                                  | `packages/common/src/plugin.ts:170,225`; `packages/kernel/src/router/route-urls.ts`                                                                                                 | `urlFor(name, params)` builds a path for a named route.                                                                                                                                                                                                                     |
| Gateway events and acknowledgements           | `packages/common/src/services/websocket.ts:419`; `packages/sdk/src/realtime/realtime-requests.ts:128,171`                                                                           | A frame `{ event, data, id }` with an `id` gets `{ id, data }` or `{ id, error }`. The SDK has `emit` and `request`.                                                                                                                                                        |
| gRPC client interceptors and decorators       | `packages/grpc-plugin/src/interfaces/index.ts:65,76`; `packages/decorator-plugin/src/decorators/grpc.ts:52,94`                                                                      | `clients.<name>.interceptors` and `clientInterceptors` are connect-es interceptors. `@GrpcService` / `@GrpcMethod` declare a service on a decorated class.                                                                                                                  |
| Retry policy                                  | `packages/common/src/services/resilience.ts:192-211`; `retryDelayFor` `packages/common/src/services/retry-delay.ts:62`                                                              | Full jitter by default. 4xx errors are not retried except 408, 425 and 429. `maxDelay` and `retryOn` are available.                                                                                                                                                         |
| Exemplars, sampling, baggage                  | `packages/metrics-plugin/src/interfaces/index.ts:135-151`; `packages/telemetry-plugin/src/interfaces/index.ts:77,181-188`                                                           | `exemplars: true` adds `# {trace_id=…}` on the OpenMetrics format. `sampling.parentBased` is on by default. `baggage: { keys, copyToSpans }` passes only the listed keys.                                                                                                   |
| `check:apps`                                  | `scripts/check-apps.ts:71-140`; `.github/workflows/ci.yml:519-526`                                                                                                                  | Every `apps/*` directory needs `start` and `smoke`, is type-checked, smoke-run and, with a `test` script, tested. Exit 77 is a skip; CI allows only `cloudflare`.                                                                                                           |
| Scaffold layout rule                          | `test/apps-layout.test.ts:374` (`EXCEPTIONS`)                                                                                                                                       | Every example is compared with real `setu new` / `setu g module` output. An exception that stops being needed fails the test.                                                                                                                                               |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                                                                                                                                                        | Resolution (picked side)                                            | Doc deliverable (same PR)               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------- |
| C1  | The "Contributing an example" checklist (`docs/examples.md:1031-1045`) lists the app, the smoke, `apps/README.md` and the guide. The last two examples (M145 `b23d2423c`, M135 `7ee1a8b95`) also had to change the CLI catalog and manifest, `scripts/check-deploy.ts`, `website/test/repository.test.ts` and the fence counts. | The code is right: those gates refuse an example missing from them. | The checklist names every file in §5.3. |

## 3. Design decisions

### 3.1 Where each feature is shown

- **Decision:** extend the existing example whose subject the feature belongs to, and add two new
  examples where no existing app has the plugins (decision D1, option A).

| Feature                                                                               | Example                 | What the example does                                                                                                                                                                      |
| ------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Password sign-in, remember-me, password reset, email verification                     | `accounts` (new)        | REST routes for sign-up, sign-in with a remember box, forgot and reset, and verify, over an in-memory `AccountDirectory`.                                                                  |
| Signed route links                                                                    | `accounts`              | `POST /files/:id/link` (signed in) returns a 10-minute signed URL for `GET /files/:id`.                                                                                                    |
| Refresh families revoked by a stamp change                                            | `accounts`              | `POST /token` and `POST /token/refresh`; a password reset bumps the stamp.                                                                                                                 |
| Credentials file                                                                      | `accounts`              | `JWT_SECRET`, `SIGNING_SECRET` and `SESSION_SECRET` come from `config/credentials.json`, sealed by `npm run setup` and opened with `SETU_CREDENTIALS_KEY`.                                 |
| Mail interceptors and lifecycle events                                                | `accounts`              | A suppression-list interceptor cancels mail to a listed address; a `MAIL_EVENTS` listener logs `sending`/`sent`/`cancelled`.                                                               |
| Authentication-event audit with integrity                                             | `accounts`              | `record: { authentication: true }` with `integrity`; `GET /audit/verify` returns `verifyAuditEntries`.                                                                                     |
| Nested transaction (rollback-only join)                                               | `database`              | A route whose inner transaction fails and is caught still rolls back the whole write.                                                                                                      |
| Data-change hook                                                                      | `database`              | A `before: true` listener refuses a note marked `locked`, and the write rolls back.                                                                                                        |
| Write stamps                                                                          | `database`              | `stamps: { entities: ['notes'] }`.                                                                                                                                                         |
| Data-change audit with integrity                                                      | `database`              | `record.dataChanges` plus `GET /audit/verify`.                                                                                                                                             |
| `@Transactional`, `@Cacheable` with `staleSeconds`, `@CacheEvict`, custom cache store | `di-decorators`         | A decorated catalogue service over `DatabasePlugin({ type: 'memory' })` and `CachePlugin({ store: 'custom' })` with a counting Map store.                                                  |
| Database-per-tenant with a bounded pool                                               | `multi-tenant`          | `DatabasePerTenant` and `createDatabaseTenantDataStore({ databases: () => ({ type: 'memory' }) })` at the default `maxOpen` of 16.                                                         |
| Queue job controls                                                                    | `background-jobs` (new) | An import pipeline: a streamed upload, a prioritised job with a timeout and a limiter, progress, a result, and `GET /jobs/:id`.                                                            |
| Streamed upload                                                                       | `background-jobs`       | `POST /imports` streams the body into memory storage with `putStream`.                                                                                                                     |
| Delayed publish and batch consumption                                                 | `background-jobs`       | A finished import publishes `imports.completed`, plus a reminder with `delayMs`; a `subscribeBatch` consumer writes one digest per batch.                                                  |
| Notification inbox                                                                    | `background-jobs`       | A finished import notifies its owner through a `store` channel; `GET /inbox` and `POST /inbox/read`.                                                                                       |
| Worker transfer list                                                                  | `worker-pool`           | The existing `fill` task receives its buffer through `transfer`.                                                                                                                           |
| `Accept` negotiation, named routes, response-schema stripping                         | `rest-api`              | `GET /todos/export` answers JSON or CSV and refuses other types with 406; `POST /todos` sets `Location` with `urlFor`; the smoke shows an undeclared field is not sent.                    |
| Gateway events and acknowledgements                                                   | `realtime-clients`      | A `chat.send` event handler acknowledges each request; the SDK client's `request` resolves with the reply.                                                                                 |
| gRPC decorators                                                                       | `grpc`                  | The echo service is declared with `@GrpcService` / `@GrpcMethod`.                                                                                                                          |
| gRPC client interceptors, retry with jitter, sampling, baggage, exemplars             | `grpc-workspace`        | Orders' billing client adds an interceptor header and retries under the new policy; baggage `region` crosses members and `secret` does not; `/metrics` answers OpenMetrics with exemplars. |

- **Why:** this follows decision D1 (§3.6). Each feature sits beside the plugin it extends, so a
  reader finds it where they already look. The two new apps cover plugins no example registers
  (mail, notification, queue controls, account flows).
- **Test home:** each row's smoke assertion in §6.

### 3.2 Every example stays zero-dependency in CI

- **Decision:** every addition runs on memory, log and console backends, so `check:apps` needs no
  new CI service and no new `ALLOW_SKIP` entry. The credentials file is sealed by the smoke into a
  temporary directory with a generated key. The `accounts` app commits no credentials file:
  `npm run setup` (`scripts/setup.ts`) writes a new key to `.env` and seals freshly generated
  secrets into `config/credentials.json`, then `npm start` (maintainer, 2026-12-18). The audit
  integrity key is `AUDIT_INTEGRITY_KEY` in `.env`, because `AuditPlugin` takes its keys as a record
  and cannot read the secrets capability; that gap is fixed on its own `fix/` branch.
- **Why:** an example that skips in CI is not proved there (`check-apps.ts`, exit 77).
- **Test home:** §6 rows run under plain `check:apps`.

### 3.3 Features that need a real service are left out of the examples

- **Decision (D2, option A):** these are left out:
  - schema-per-tenant (Drizzle on PostgreSQL);
  - signed uploads (S3, GCS or Azure);
  - OTLP metric export (a Collector);
  - database spans (a real `pg`, `mysql2` or MongoDB).

  Each example README that is closest to one of them links to the package docs that prove it.

- **Why:** see D2. Their package suites already run them against real backends in CI.
- **Test home:** none; a README link is checked by `check:docs`.

### 3.4 The new examples are offered by `setu new --example`

- **Decision (D3, option A):** `accounts` and `background-jobs` go in `EXAMPLES`
  (`packages/cli/src/examples/catalog.ts:2`) and `EXAMPLE_MANIFEST`. Each gets a download test in
  `packages/cli/test/unit/examples.test.ts`, as `data-retention` did.
- **Why:** both run on Node with no repository script, which is `EXAMPLES`' stated condition
  (catalog.ts:1).
- **Test home:** `examples.test.ts`.

### 3.5 One branch, cut into disjoint pieces

- **Decision (D4, option A):** one `feat/example-apps-new-features` branch. Pieces are cut by
  example directory, so two implementers never edit the same files:
  - (1) `accounts`;
  - (2) `background-jobs`;
  - (3) `database` and `multi-tenant`;
  - (4) `di-decorators` and `worker-pool`;
  - (5) `rest-api`, `realtime-clients`, `grpc` and `grpc-workspace`;
  - (6) every shared listing in §5.3, done last by one piece.

  The implementer for each piece is named by the maintainer at the start, per `CLAUDE.local.md`.

- **Why:** see D4.
- **Test home:** §7.

### 3.6 Decision record

The maintainer approved D1–D4 as recommended on 2026-12-18 (D1 option A, D2 option A, D3 option A,
D4 option A), and directed that the work gets no ROADMAP entry and no mention in committed docs
beyond the examples themselves and their listings.

On 2026-12-19 the maintainer added class-based twins (D5, option A, §3.7) to this branch, not as a
milestone of their own, and chose option A again for the twins that hit decorator gaps: build the
three clean twins now and the other five after the gaps are fixed.

### 3.7 Class-based twins of the functional examples

- **Decision (D5, option A):** 23 of 26 examples are functional only. Twins are built for the
  examples whose code the decorator style reshapes; the rest would differ only by `@Controller`.
  Each twin is a new example `apps/<example>-decorators`. It passes its original's `smoke.ts`
  assertions unchanged, so each pair checks that the two styles agree. It uses the CLI's class-based
  layout (`packages/cli/src/schematics/module.ts:21-93`): `<m>.controller.ts`, `<m>.service.ts`,
  `<m>.module.ts` holding `@Module`, a re-exporting `index.ts`, `src/modules/ index.ts` exporting
  `MODULES`, and non-HTTP classes under `src/ingress/` exporting `INGRESS_HANDLERS`
  (`packages/cli/src/seams/ingress.ts:24-73`), registered through
  `DecoratorPlugin({ modules, ingress })` as in `apps/di-decorators/setu.config.ts:33`.
  - `rest-api-decorators`: `@Controller('/todos')` with `@UseGuards(requireAuth())`,
    `@ValidateBody`, `@ApiResponse` per status, `Ctx()` for `201` + `Location` and
    `respondByAccept`, and `@RouteName('todos.show')`
    (`packages/decorator-plugin/src/decorators/http.ts:119`) in place of `name:`. Registered through
    `createRestApp({ decorators })` (`packages/starters/rest-starter/src/options.ts:137`).
  - `cqrs-decorators`: `@CommandHandler(ADD_NOTE_COMMAND)` and `@QueryHandler(READ_NOTES_QUERY)`
    (`decorators/ingress.ts:307,319`) with `@Inject`, under a bare `CqrsPlugin()`.
  - `realtime-clients-decorators`: the chat socket as `@Gateway(CHAT_SOCKET_PATH)` with
    `@OnMessage('chat.send')` (`decorators/ingress.ts:219,264-289`; the return value is the
    acknowledgement and a throw the error reply, `plugin/ingress-registration.ts:940-967`), the idle
    socket as `@Gateway` with `@OnOpen`, and the SSE routes as `@Get` + `Ctx()`.
  - Each twin keeps the paths its smoke imports: `rest-api` `setu.config.ts` (`createApp()` with no
    arguments) and `src/auth/demo-token.ts`; `cqrs` `src/modules/notes/notes.client.ts`;
    `realtime-clients` `main.ts`, `driver.ts` and `src/contract.ts`.
- **The other five twins (maintainer, 2026-12-20, D6–D8 option A):** the decorator gaps were fixed
  in #630, so `microservices`, `mcp-tools`, `background-jobs`, `accounts` and `webhooks` gain twins
  on this branch, each sharing its original's smoke byte for byte except where D7 says otherwise.
  - `microservices-decorators`: service B's responder is `@Respond(GREETING_TOPIC)` in an ingress
    class, registered only when `REDIS_URL` is set (no broker, no messaging ingress).
  - `mcp-tools-decorators`: `@Controller('/items')` with `@UseGuards(requireScopes(...))`,
    `@ValidateBody`/`@ValidateQuery`/`@ValidateParams`, `@Idempotent()`, `@McpTool(...)`. **D6
    (A):** two capability tokens registered per application in `setu.config.ts` — `TOOL_RATE_LIMIT`,
    whose value keeps one limiter per `method + ctx.route` (so the limit stays per tool and reads
    `MCP_RATE_MAX` from that application's config), and `ARCHIVE_QUOTA`, used as
    `@UseMiddleware(ARCHIVE_QUOTA, { position: 'after-idempotency' })`. A closure built at class
    definition would be shared by every application in one process.
  - `background-jobs-decorators`: the import processor as `@Processor` with
    `@OnJobEvent('progress')` and `@OnJobEvent('completed')`; the digest worker as
    `@SubscribeBatch(IMPORT_COMPLETED_TOPIC, { maxSize: 5, maxWaitMs: 60_000 })` and `@Subscribe`
    for the reminder and progress topics; the routes as `@Controller`s.
  - `accounts-decorators`: the account routes as a `@Controller` with
    `@UseMiddleware(ACCOUNTS_RATE_LIMIT)` (a token resolved per application) and `@ValidateBody`.
  - `webhooks-decorators`: the fan-out as `@Subscription()` returning `webhookSubscription()`, the
    delivery job as `@Processor(WEBHOOK_DELIVERY_JOB)`, the sweep as `@Every`, the routes as
    `@Controller`s.
  - **D7 (A):** the `microservices-decorators` smoke differs from the original in its Redis case
    only: the responder is live from `start()` and stops with the application, so the smoke asserts
    the reply without calling `respondToGreetings()`. A shim returning a dummy subscription would be
    a workaround in an example.
  - **D8 (A):** `@Delay` and `@Retryable` are not shown: none of the five originals has a one-shot
    startup job or a retried call (webhooks deliberately never lets the queue retry), and a twin
    mirrors its original. Both stay documented in the decorator-plugin README.
- **Follow-ups the same fixes unblock (maintainer, 2026-12-20):** `apps/grpc-workspace` gains the
  client interceptor and retry items through `transportPlugins({ grpc: { ... } })`, and
  `apps/accounts` resolves its audit integrity key from the credentials file through the secrets
  capability instead of `AUDIT_INTEGRITY_KEY` in `.env`.
- **D9 (maintainer, 2026-12-20, option A):** the `grpc-workspace` interceptor ships now; the retry
  waits for a resilience seam. `wrap()` returns a callable that takes only a signal
  (`packages/common/src/services/resilience.ts:51`), so a call with per-request arguments cannot use
  one hoisted wrap. The seam is fixed on its own `fix/` branch first, and the example retries
  billing's `Quote` through it after that merges. It merged as #631 (`policy()`), and orders now
  runs `Quote` through a per-application `billingPolicy`.
- **`setu check` gate (maintainer, 2026-12-19, options A then B):** an agent starting from an
  example runs `setu check` first, and no gate ran it over `apps/`; review found the twins and four
  changed examples failing it while every gate passed. `test/apps-layout.test.ts` runs the CLI's
  `setu check` from source in every example with a `setu.config.ts`, requiring exit 0 with 0 errors
  and 0 warnings; examples with nothing to check, and examples that silence a finding, are each
  listed with a reason. `data-retention` and `webhooks`, which already failed on develop, are fixed
  here (maintainer, option B): a `verifications.module.ts` and the generated plugin barrel in
  `data-retention`; in `webhooks`, the plugin file renamed to its export and its hand registration
  (tests pass a fake `fetch`) kept with a path-scoped setu.E005 silence.
- **Why:** each new decorator appears where it reshapes the code, and the shared smoke proves
  parity.
- **Test home:** §6.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. Examples export nothing, and no package `src/index.ts` changes.

| Symbol                                           | Kind                                                   | Consumer                                                    |
| ------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------- |
| `EXAMPLES` entries `accounts`, `background-jobs` | catalog data in `packages/cli/src/examples/catalog.ts` | `setu new --example`, `website/src/lib/example-start.ts:29` |

### 4.1 Options — every option names its consumer

None (checked). No option is added to any package.

## 5. Implementation files

### 5.1 New examples

| File                                                                                          | Purpose                                                             |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `apps/accounts/{package.json,tsconfig.json,setu.config.ts,main.ts,smoke.ts,README.md}`        | The scaffold shape that `test/apps-layout.test.ts` checks.          |
| `apps/accounts/src/modules/accounts/*`                                                        | Directory, sign-up/sign-in/reset/verify controller, refresh routes. |
| `apps/accounts/src/modules/files/*`                                                           | Signed-link route and the guarded download.                         |
| `apps/accounts/src/mail/suppression.interceptor.ts`                                           | The mail interceptor and the events listener.                       |
| `apps/accounts/src/audit/*`                                                                   | `IAuditDbClient` over the memory database, and `/audit/verify`.     |
| `apps/accounts/scripts/setup.ts`                                                              | Creates the key and the sealed credentials file (§3.2).             |
| `apps/background-jobs/{package.json,tsconfig.json,setu.config.ts,main.ts,smoke.ts,README.md}` | The scaffold shape.                                                 |
| `apps/background-jobs/src/modules/imports/*`                                                  | Upload route, job processor, `GET /jobs/:id`.                       |
| `apps/background-jobs/src/modules/digest/*`                                                   | `subscribeBatch` consumer and delayed reminder.                     |
| `apps/background-jobs/src/modules/inbox/*`                                                    | Inbox routes.                                                       |

### 5.2 Changed examples

| Example            | Files                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `database`         | `setu.config.ts`, `src/modules/notes/*`, `src/audit/*` (new), `smoke.ts`, `README.md`                                            |
| `di-decorators`    | `setu.config.ts`, `src/modules/catalogue/*` (new), `src/cache/counting-store.ts` (new), `smoke.ts`, `README.md`                  |
| `multi-tenant`     | `setu.config.ts`, `src/modules/notes/notes.service.ts`, `smoke.ts`, `README.md`                                                  |
| `worker-pool`      | `src/tasks/fill.task.ts`, its caller, `smoke.ts`, `README.md`                                                                    |
| `rest-api`         | `src/modules/todos/*`, `smoke.ts`, `README.md`                                                                                   |
| `realtime-clients` | `src/plugins/*`, the client scripts, `smoke.ts`, `README.md`                                                                     |
| `grpc`             | `src/modules/echo/*`, `setu.config.ts`, `smoke.ts`, `README.md`                                                                  |
| `grpc-workspace`   | `apps/orders/src/transport/index.ts`, `apps/orders/setu.config.ts`, `apps/billing/setu.config.ts`, the member tests, `README.md` |

### 5.4 Class-based twins

| Example                       | Files                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `rest-api-decorators`         | the scaffold shape, `src/modules/todos/{todos.controller,todos.service,todos.module,index}.ts`, `src/auth/*`, `smoke.ts` |
| `cqrs-decorators`             | the scaffold shape, `src/ingress/*`, `src/modules/notes/*`, `smoke.ts`                                                   |
| `realtime-clients-decorators` | the scaffold shape, `src/ingress/*`, `src/modules/events/*`, `src/contract.ts`, `driver.ts`, `worker.ts`, `smoke.ts`     |

The listings in §5.3 gain the three twins too (rows, offered list, catalog, deploy classification,
counts, one CHANGELOG line).

### 5.3 Every listing of the example set

| File                                                                                                                      | Change                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `apps/README.md:7`, table `:31-53`                                                                                        | Two rows; changed rows' descriptions.                                                    |
| `docs/examples.md` (offered list `:22-26`, build list `:57`, learning path, `### <app>` sections, checklist `:1031-1045`) | Two new sections with a "Read, in order" list; updated sections; C1.                     |
| `docs/cli-scaffolding.md:47-50`                                                                                           | The offered list.                                                                        |
| `packages/cli/src/examples/catalog.ts`, `manifest.ts`, `test/unit/examples.test.ts`                                       | §3.4.                                                                                    |
| `scripts/check-deploy.ts:70+`                                                                                             | An `EXCLUDED_EXAMPLES` entry for each new app, with the reason the existing entries use. |
| `website/test/repository.test.ts:34`                                                                                      | `toHaveLength(23)` becomes 25.                                                           |
| `test/guide-fence-compiler.test.ts:168-170,391`                                                                           | Fence counts for new and changed sections.                                               |
| `CHANGELOG.md`                                                                                                            | One **cli** line for the two offered examples, naming the PR as `(#N)` and no milestone. |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

The per-file coverage bar applies to package `src/` files; this work changes only
`packages/cli/src/examples/{catalog,manifest}.ts`, both covered by `examples.test.ts`. Examples are
proved by their smoke, which `check:apps` runs. Every assertion goes through the app's HTTP surface
with `app.inject`, unless a row says otherwise.

| Test file                                   | Covers                      | Key assertions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/accounts/smoke.ts`                    | §3.1 `accounts` rows        | Sign-in with `remember: true` sets `Max-Age`, and without it sets none. Forgot returns 202 for known and unknown emails. The reset link taken from the `log` provider's messages resets once; a replay or a tampered token answers `invalid`; the old session is anonymous afterwards. Verify answers `verified`, then `already-verified`. The signed link returns 200; a changed query, an added parameter, no signature, `DELETE` and an expired link each return 403. A refresh before the reset returns 200, and after it 401. Mail to a suppressed address emits `cancelled`. `/audit/verify` returns `valid: true`, and after the smoke edits one stored row, `mac-mismatch`. The app starts from a credentials file the smoke seals, and refuses to start with a wrong key (`CredentialsFileError`). |
| `apps/background-jobs/smoke.ts`             | §3.1 `background-jobs` rows | A streamed upload reads back byte-identical. `GET /jobs/:id` moves through `waiting` → `active` with progress → `completed` with the result. Of two jobs queued while the worker is held, priority 9 completes first. A job over its `timeoutMs` ends `failed` with `JobTimeoutError`. Under the limiter, no more than `max` jobs start in a window. The digest handler is called once with a batch of 5. The delayed reminder is not delivered before `delayMs` and is delivered after it (with the runtime clock the memory broker uses). `GET /inbox` shows 1 unread, `POST /inbox/read` makes it 0, and another user's id is ignored.                                                                                                                                                                   |
| `apps/database/smoke.ts`                    | §3.1 `database` rows        | A nested failure that was caught still answers 500, and neither row exists. A `locked` note answers 500 and is not stored. `createdAt` is set on create, and an update changes `updatedAt` but not `createdAt`. `/audit/verify` is valid, then `mac-mismatch` after an edit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/di-decorators/smoke.ts`               | §3.1 `di-decorators` row    | A second GET does not reach the repository (store counter). After `@CacheEvict`, the next GET reloads. A read inside `staleSeconds` returns the old value at once and refreshes once. A `@Transactional` method that throws leaves no row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `apps/multi-tenant/smoke.ts`                | §3.1 `multi-tenant` row     | Each tenant reads only its own writes through `DatabasePerTenant`, each tenant on its own memory database. The smoke asserts no eviction: an eviction closes the tenant's database service (`database-tenant-data-store.ts:862`), and a memory database is rebuilt by the factory, so it would show an empty tenant, which reads as a defect. The README states what `maxOpen` bounds and that a deployment points `databases` at real databases.                                                                                                                                                                                                                                                                                                                                                           |
| `apps/worker-pool/smoke.ts`                 | transfer row                | After `run(…, { transfer: [buf] })`, `buf.byteLength === 0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/rest-api/smoke.ts`                    | §3.1 `rest-api` row         | `Accept: text/csv` gets CSV, `Accept: image/png` gets 406 Problem Details with `Vary: Accept`. `POST /todos` answers `Location` equal to `urlFor('todos.show', { id })`. A handler field not in the response schema is absent from the body.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/realtime-clients/smoke.ts`            | gateway row                 | `request('chat.send', …)` resolves with the handler's value, and an unknown event with an `id` gets a 404 error reply, on each runtime the smoke already runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `apps/grpc/smoke.ts`                        | decorator row               | The decorated echo service answers the same calls the functional one did.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/rest-api-decorators/smoke.ts`         | §3.7 twin                   | The `rest-api` smoke's assertions, unchanged, against the decorated app; `Location` comes from the `@RouteName` route.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `apps/cqrs-decorators/smoke.ts`             | §3.7 twin                   | The `cqrs` smoke's assertions, unchanged, through the decorated handlers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/realtime-clients-decorators/smoke.ts` | §3.7 twin                   | The `realtime-clients` smoke's assertions, unchanged, on each runtime it runs; `chat.send` is acknowledged by the `@OnMessage` handler.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `apps/grpc-workspace` member tests          | `grpc-workspace` row        | Billing sees the interceptor's header. A `NOT_FOUND` from billing is attempted once, and `UNAVAILABLE` is retried. Billing sees `region` baggage and not `secret`. An inbound `traceparent` flagged `-00` records no span. `/metrics` with the OpenMetrics `Accept` ends in `# EOF` and carries a `trace_id` exemplar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `packages/cli/test/unit/examples.test.ts`   | catalog, manifest           | Both new examples download with every manifest file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## 7. Verification gates

```bash
git branch --show-current   # feat/example-apps-new-features
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run check:apps          # all 25 examples; only cloudflare may skip
pnpm run check:docs
pnpm run test:tooling        # apps-layout, guide fences, local-ci plan
pnpm run ci:local --shard cli   # examples.test.ts and the merged CLI coverage
pnpm run release:publish --dry-run
```

The website build runs too (`docs/` and `website/` change). `release:verify` is not needed because
no `package.json` of a published package changes. The PR's merge gate is the one in `CLAUDE.md`.

## 8. Risks & mitigations

- An example exposes a framework defect → it is registered and fixed on a `fix/` branch before the
  example merges; the example never carries a workaround.
- Timing assertions (delay, limiter, stale window, job timeout) flake under shard load → use the
  runtime clock the plugin reads and generous bounds, as the package suites do.
- `grpc-workspace` and `realtime-clients` are the slowest examples → their additions go into the
  tests they already run, not into new processes.
- The `accounts` smoke prints reset links → it reads them from the `log` provider in-process and
  prints nothing.

## 8a. Design security review

Written after implementation, when the committed-tree audit of the CodeRabbit fix range found the
plan had none (2026-12-19). The examples are copied into real projects, so each trust boundary they
show is reviewed as if it shipped.

**Reviewed flows.** `accounts`: password sign-in (cookie session and `POST /token` pair), refresh,
forgot/reset password, email verification, signed file links, audit trail, and `scripts/setup.ts`
writing the sealed credentials file and `.env`. `rest-api` and `rest-api-decorators`: the CSV
export. `background-jobs`: upload, job status and the per-user inbox. `di-decorators`: catalogue
writes. Added 2026-12-20 for the later range (the re-audit found these unreviewed): the five later
class-based twins (`webhooks-decorators`, `accounts-decorators`, `mcp-tools-decorators`,
`background-jobs-decorators`, `microservices-decorators`), the accounts audit key moved into the
sealed credentials file, and the `grpc-workspace` caller interceptor.

**Assets.** Session and refresh credentials; the credentials key in `.env` and the audit key
(`AUDIT_SIGNING_KEY`) in the sealed credentials file, read through the secrets capability; the
sealed credentials file; each user's notifications; the people who open an exported CSV.

**Attackers.** A holder of a user's old password racing that user's reset; another local user on the
host reading `.env`; a second concurrent setup run; one signed-in user writing titles another user
exports; one inbox user presenting another's cursor; any client sending malformed JSON. For the
twins also: another tenant; a forged webhook sender; a tenant pointing an endpoint at an internal
address; a caller without the route's scope; a client sending its own caller header.

| Threat                                                                               | Resolution (a claim the audit checks)                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A sign-in whose hash check overlaps a reset issues a session that outlives the reset | The verifier reads hash and stamp in one synchronous step and binds the issued session or family to that stamp; the stamp is used once                                                                                                 |
| `.env` holding keys is readable by other users                                       | A new `.env` is written 0600 and an existing one is narrowed to 0600 before keys go in                                                                                                                                                 |
| A concurrent setup replaces a credentials file another run wrote                     | The file is created exclusively (`wx`); the losing run writes nothing                                                                                                                                                                  |
| A title runs as a spreadsheet formula in another user's export                       | Every title is quoted, and one starting `=`, `+`, `-`, `@`, tab or CR gets a leading `'`                                                                                                                                               |
| An inbox cursor reveals or pages another user's notifications                        | The store scopes every read by recipient; a foreign or malformed cursor answers 400 with fixed text                                                                                                                                    |
| A malformed body reaches a service and answers 500 or stores bad data                | `@ValidateBody` refuses it with 400 before the service runs                                                                                                                                                                            |
| A class-based twin drops or weakens a control its original has                       | Services, schemas, config, entities and shared modules are the original's unchanged; each guard, limiter, idempotency and signature check is a decorator or token on the same route, and the same probes give the same answers on both |
| A missing or short audit key starts the app with an unkeyed trail, or leaks the key  | The start is refused with a message that never echoes the value; setup writes the key only into the sealed file, and a leftover `SETU_CREDENTIALS_KEY` in `.env` with no sealed file is refused                                        |
| A request varied by id or method escapes the per-tool rate limit                     | The limiter is keyed by method and route template, with `HEAD` counted as `GET`, one map per application, so ids share one bucket and the map cannot grow                                                                              |
| A signed-out caller learns validation details of a guarded route                     | Guards run before parameter validation in both styles, so the answer is the guard's 401/403                                                                                                                                            |
| A reader authorizes on the caller header the interceptor sets                        | The interceptor and README state the header is self-asserted and never authentication; billing does not read it                                                                                                                        |

**Audit obligations.** Drive each row above through the public surface with a positive control and a
negative control (revert the resolution, watch the probe fail); show the reset race end to end on
both the cookie session and the refresh family; confirm no password or token reaches the logs.

## 9. Out of scope

- `apps/webhooks` and guarded fetch (the guarded-fetch milestone).
- Header and media-type API versioning. `createRestApp` has no `versioning` option (checked:
  `packages/starters/rest-starter/src` has no match); an example belongs with a starter option.
- Real password sign-in in `apps/full-stack` (`app/routes/_auth/login.tsx:36-47` still says to
  replace the check). The `accounts` example shows the API; the template's login is CLI-lane work.
- Schema-per-tenant, signed uploads, OTLP metric export and database spans (§3.3).
