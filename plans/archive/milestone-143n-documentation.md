# Milestone 143n — Documentation (`docs/`, package READMEs and agent cards, `PUBLIC_API.md`, generated text in `@setu-ts/cli`)

> **Status:** Planning. Branch: `feat/m143n-documentation`. `develop` and `main` are protected — all
> work (implementation + fixes) stays on this one branch until it merges via a single merge request
> into `develop`.

## 0. Objective & scope

The Docs lane's only letter of the `v0.13.0` smoke closeout (ROADMAP "Milestone 143n"), batched last
so the text describes the code as the code lanes left it. After this letter every one of the 30
documentation rows matches the code on `develop`: the upgrade guide has the entries a reader must
act on, README and agent-card claims that were false are corrected, and the missing rows and
sections exist. Every value below was checked against `develop` at `e54d1ebd7` (after M150, !37);
where a row was filed against published `0.13.0` and a later letter changed the code, the text
follows the code.

- **In scope:** V13-28, V13-29, V13-106, V13-123, V13-124, V13-183, V13-1, V13-3, V13-19, V13-31,
  V13-35, V13-105, V13-126, V13-128, V13-134, V13-138, V13-160, V13-178, V13-184, V13-191, V13-221,
  V13-226, V13-227, V13-229, V13-250, V13-253, V13-269, V12-14, V13-129, V13-130. Text in
  `docs/*.md`, package `README.md` and `AGENT_CARD.md` files, `PUBLIC_API.md`, JSDoc and comments,
  and the text the CLI generates or prints (`g event-handler` comment, `--help`), plus the
  class-based `g ws-route` template if D2 is approved as recommended.
- **NOT this milestone:** propagating a request id, tenant or identity between services in code
  (V13-226 documents what crosses today; a propagation feature would be its own milestone); the
  residual `'database-plugin'` feature name in four 501 refusals (§9, a code follow-up); the fence
  gate compiling at `es2024` while the scaffold targets `ES2022` (§9, a tooling follow-up); M151's
  guarded fetch and webhooks (`feat/m151-guarded-fetch-webhooks`, no row here depends on it).

### 0.1 Per-row state on `develop` (verified)

| Row     | State                                                                                                                                                                                                                                          |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V13-28  | Open. `packages/agent-runs-plugin/README.md:67-68` and `docs/durable-runs.md:71-72` say image parts carry `data`.                                                                                                                              |
| V13-29  | Mostly fixed by f09a81556 (the recipe no longer uses `Promise.withResolvers`, `ai-fallback` or `@ai-sdk/otel`). Open: the install lines at `docs/durable-runs.md:15` and `docs/ai.md:15` omit packages the fences import.                      |
| V13-106 | Open. `packages/messaging-plugin/README.md:1154-1199` (rollout) and `:1885-1975` (inbox) never say a dual-subscribed consumer applies each event twice.                                                                                        |
| V13-123 | Open. `docs/upgrading.md` `## 0.13.0` has neither the `confineScopedTokens` default nor the `sub` refusal.                                                                                                                                     |
| V13-124 | Open. The three fixes shipped in **0.12.0** (CHANGELOG `[0.12.0]` M131a line; `handleError` in 7ff3802e9), so the entries go in `## 0.12.0`, not `## 0.13.0` as filed.                                                                         |
| V13-183 | Open. Card `:57`, README `FindOptions` table `:166-176`, `PUBLIC_API.md:3017-3019` never state the order without `orderBy`.                                                                                                                    |
| V13-1   | Open in `## 0.13.0`. Also open: the Unreleased refusal of a task reference whose target file does not exist (CHANGELOG Unreleased M143k line) has no upgrade entry.                                                                            |
| V13-3   | Open. `packages/worker-pool-plugin/README.md:54-56` contradicts `:431-441`.                                                                                                                                                                    |
| V13-19  | Open. `packages/cli/src/schematics/event-handler.ts:53` and `:88`.                                                                                                                                                                             |
| V13-31  | Open. No DDL in any document.                                                                                                                                                                                                                  |
| V13-35  | Open. `packages/cli/README.md:408`, `docs/cli.md:63`.                                                                                                                                                                                          |
| V13-105 | Open. Discovery README `:118-135`, `:188`, `:196-197`, options table `:254`.                                                                                                                                                                   |
| V13-126 | Half overtaken: the `idempotencyKey` half is replaced by the Unreleased `idempotencyHeader` entry (`docs/upgrading.md:291-311`). Open: the guard-widening half, in the `## 0.13.0` `deriveErrorResponses` entry (`:1984-1996`).                |
| V13-128 | Open. `## 0.12.0` "Deno tooling commands carry `--no-lock`" (`docs/upgrading.md:2081-2088`). The 64.5/34.0 MB figures predate Unreleased's `@setu-ts/cli` pin in `deno.json` and are not quoted.                                               |
| V13-134 | Open. Table at `packages/database-plugin/README.md:2049-2057`.                                                                                                                                                                                 |
| V13-138 | Half fixed: README `:339-344` covers DynamoDB, Cosmos and Bigtable. Open: MongoDB and SQL at repeatable-read/serializable; `:286` unqualified.                                                                                                 |
| V13-160 | Open. `packages/cli/README.md:807-808` versus class mode in `ws-route.ts:26-46`.                                                                                                                                                               |
| V13-178 | Open. `packages/cli/README.md:939-943`; `--help` at `packages/cli/src/cli.ts:231`.                                                                                                                                                             |
| V13-184 | Open. `packages/testing/AGENT_CARD.md:44`; README never shows `headers.get`.                                                                                                                                                                   |
| V13-191 | Open, with a premise conflict (§2 C1, D1).                                                                                                                                                                                                     |
| V13-221 | Open. `packages/cloudflare-plugin/README.md:946`.                                                                                                                                                                                              |
| V13-226 | Open. `packages/common/src/http.ts:430`; no guide text.                                                                                                                                                                                        |
| V13-227 | Open. `packages/sdk/AGENT_CARD.md:14`.                                                                                                                                                                                                         |
| V13-229 | Half fixed: the `sqs` options table exists (`packages/queue-plugin/README.md:660-669`). Open: "queues must exist" is unstated, and the install line is `deno add`.                                                                             |
| V13-250 | Partly fixed: the bound adapter's 501 names it (`base-repository.ts:138,168`) and "Drizzle on MySQL" exists (`:1144-1243`). Open: "Four adapters ship" (`:17`), no DynamoDB section (`:1072-1074` links to GitHub `main`), no Prisma-on-MySQL. |
| V13-253 | Open. README `:225`, `:246`, `:139`.                                                                                                                                                                                                           |
| V13-269 | Half fixed: lateness covers `messaging` (`:174-177`). Open: readiness `:259-262` and the card `:47`.                                                                                                                                           |
| V12-14  | Half fixed: the `database`/`mail` shapes are right (`from-config.ts:137-148`). Open: `envFilePath: ['.env.local', '.env']` without `envFileOptional`, here and in the full-stack card `:30-38`.                                                |
| V13-129 | The two options are gone (d1c1c10a7). Open residual: `PUBLIC_API.md:232-237` `ApplicationOptions` lists `onError`, `onRequest`, `onResponse`, which do not exist.                                                                              |
| V13-130 | Open. `## 0.13.0` "`formFile` needs the `zod` peer" (`docs/upgrading.md:1958-1963`).                                                                                                                                                           |

## 1. Contracts verified from SOURCE (not names)

| Reference                                        | Source (file:line)                                                                                                                                                                                                                                         | Verified surface / fact                                                                                                                                                                                                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI SDK image part                                | `ai` provider-utils `dist/index.d.ts:203-217`; `packages/agent-runs-plugin/src/loop/messages.ts:12-38`                                                                                                                                                     | `ImagePart.image: DataContent \| URL \| …`; `FilePart.data`. The run input filter strips tool parts only and never checks image shape.                                                                                                                                                       |
| Durable-runs recipe imports                      | `docs/durable-runs.md:85-140`; `test/fixtures/snippets/fence-engine.ts:893-910`                                                                                                                                                                            | Imports `@ai-sdk/openai-compatible`, `ai`, agent-runs, auth, common, database, messaging plugins; the gate writes the ai.md "Budget middleware" and "Usage delivery" fences as `chat.budget.ts`/`usage.ts`.                                                                                  |
| Integration envelope id and inbox key            | `packages/messaging-plugin/src/integration/envelope.ts:99,104-109`; `src/inbox/inbox-key.ts:62`                                                                                                                                                            | Each publish mints `runtime.uuid()`; the envelope carries `aggregateId`/`aggregateVersion`/`correlationId`; the inbox key is `[consumer, topic, envelopeId]`.                                                                                                                                |
| `confineScopedTokens` and `sub`                  | `packages/auth-plugin/src/plugin/auth-plugin.ts:115-120`; `src/strategies/jwt-strategy.ts:90-93`                                                                                                                                                           | Defaults to `true`; non-boolean throws `AuthPluginConfigurationError`; JWT without a non-empty string `sub` authenticates nothing.                                                                                                                                                           |
| Generated boot catch, dotenv flag, `handleError` | `packages/cli/src/templates/project-files.ts:735-752,1680-1690,1792-1794`; `src/templates/full-stack-app-files.ts:242-262`                                                                                                                                 | `Startup failed: ${describeError(error)}` and exit 1; Node `--env-file-if-exists=.env`, Bun `--env-file` for a non-`.env` name, Deno `--env-file` when declared; `handleError` skips aborted and 404 requests and logs `SSR request failed`.                                                 |
| Keyset sort                                      | `packages/common/src/services/cursor.ts:160-171`; adapters `memory-adapter.ts:1017`, `prisma-adapter.ts:894`, `drizzle-adapter.ts:1258`, `mongo-data-source.ts:441`, `cosmos-data-source.ts:687-694`, `d1-data-source.ts:153`; `dynamo-access-path.ts:154` | Missing key columns are appended ascending, so no `orderBy` means primary key ascending; Bigtable is row-key order; DynamoDB Query is sort-key order and Scan has no order; memory ids are `crypto.randomUUID()` (`memory-adapter.ts:620,846`).                                              |
| `setu build` task references                     | `packages/cli/src/build/task-entries.ts:190-233`                                                                                                                                                                                                           | Only `new URL('./….task.ts', import.meta.url)`; other forms naming `.task.ts` are refused with `<file>:<line>: worker task references must use …`; a path held in a variable is not caught.                                                                                                  |
| Event-handler default error handler              | `packages/events-plugin/src/plugin/events-plugin.ts:121-135`; `packages/cli/src/templates/minimal.ts:62`                                                                                                                                                   | Logs only when a logger exists, else a silent no-op; the minimal template registers no logger.                                                                                                                                                                                               |
| Agent-run entities                               | `packages/common/src/services/agent-runs.ts:16-110`; `packages/agent-runs-plugin/src/store/database-agent-run-store.ts:43-46,206,225,366-444`; `apps/durable-agent/schema.sql`                                                                             | Four entities and their fields; `leaseVersion` on every child row; sweep orders; exact PostgreSQL DDL in the example.                                                                                                                                                                        |
| Full-stack OpenAPI exclusions                    | `packages/starters/full-stack-starter/src/app.ts:35-61`                                                                                                                                                                                                    | `react-router-plugin` is always in `excludeOwners`, and `/__vite/*` in `exclude`.                                                                                                                                                                                                            |
| Discovery cache                                  | `packages/service-discovery-plugin/src/services/service-discovery-service.ts:214-229`; `src/options.ts:299,347`; `src/plugin/service-discovery-plugin.ts:127`                                                                                              | A warm read returns the cache and refreshes in the background once older than `cacheTtlMs` (30 000); `drainDelayMs` defaults to 0 and runs at `onStopping`.                                                                                                                                  |
| Error guards in generated clients                | `packages/sdk/src/codegen/openapi-codegen.ts:1557-1576`; `packages/openapi-plugin/src/generators/error-responses.ts:185-206`                                                                                                                               | The guard matches every declared non-2xx status; `deriveErrorResponses` (default `true`) adds 400/409/422/429 (and 401, 403, 415 where the route's middleware implies them).                                                                                                                 |
| mysql2 pool                                      | `node_modules/.pnpm/mysql2@3.24.4…/typings/mysql/lib/Pool.d.ts:18,33,39`                                                                                                                                                                                   | `waitForConnections`, `queueLimit`, `idleTimeout`; no acquire-wait timeout. `connectTimeout` is per new connection.                                                                                                                                                                          |
| Lost versioned write in a transaction            | `packages/database-plugin/src/errors/classify.ts:632-646`; README `:339-344`                                                                                                                                                                               | `40001`/`40P01`, Prisma `P2034`, mysql2 `ER_LOCK_DEADLOCK`, MongoDB `TransientTransactionError` map to `SerializationConflictError` (409); buffered stores raise it at commit.                                                                                                               |
| Class-based `ws-route`                           | `packages/cli/src/schematics/ws-route.ts:26-46,80-87`; `packages/decorator-plugin/src/plugin/decorator-plugin.ts:555-571`                                                                                                                                  | Class mode stores the room name only. A decorated class resolves `@Inject` tokens from the registry when no container exists, so a gateway can take `IWebSocketService` through `@Inject(CAPABILITIES.WEBSOCKET)`.                                                                           |
| Interactive end of input and `--yes`             | `packages/cli/src/prompt.ts:131-135,321`; `src/commands/new.ts:881,1006-1008`; `src/commands/add.ts:3538`; `src/cli.ts:231`                                                                                                                                | `null` (EOF, interrupt, stream error) cancels, exit 130; defaults apply only without a prompter (not a TTY, or `CI`); `--yes` covers `new` and `add`.                                                                                                                                        |
| `inject()` result                                | `packages/kernel/src/application/application.ts:201,233,240-256`                                                                                                                                                                                           | Response `headers: Headers`; request `body` accepts string, bytes, `Blob`, `URLSearchParams` or an object; there is no `payload`.                                                                                                                                                            |
| Form CSRF `exclude` policy                       | `packages/session-plugin/README.md:396-427`                                                                                                                                                                                                                | `exclude` is "only for a separately-mounted non-browser protocol surface"; a header-authenticated API needs no exclusion.                                                                                                                                                                    |
| D1 type refusal                                  | `packages/cloudflare-plugin/src/database/d1-data-source.ts:253,270`                                                                                                                                                                                        | Maps only the STRICT-table message; an ordinary table stores the value.                                                                                                                                                                                                                      |
| Request id and outbound propagation              | `packages/kernel/src/context/request-context.ts:137-141`; `packages/sdk/src/trace/trace-context-interceptor.ts:32-57`; `src/auth/auth-interceptor.ts:28-52`; `packages/grpc-plugin/src/client/grpc-client.ts:923-960`                                      | `ctx.id` is always `runtime.uuid()`; no package reads inbound `x-request-id`; the SDK sends trace headers only with `createTraceContextInterceptor` and credentials only through its auth interceptors; `grpcClient` adds `traceparent`/`baggage` from telemetry; nothing propagates tenant. |
| SDK relative paths                               | `packages/sdk/src/http/http-client.ts:228-230`                                                                                                                                                                                                             | A leading slash throws "must be relative (no leading slash)".                                                                                                                                                                                                                                |
| SQS queues                                       | `packages/queue-plugin/src/adapters/sqs-queue.ts:182-205,569-571`                                                                                                                                                                                          | Queues are given by URL; no `CreateQueue` anywhere in `src/`; the probe reports a missing queue as down.                                                                                                                                                                                     |
| Messaging readiness                              | `packages/messaging-plugin/src/plugin/messaging-plugin.ts:681-694`; `packages/health-plugin/src/plugin/health-plugin.ts:158,255`                                                                                                                           | The messaging indicator goes `down` when the broker is not ready, so `/ready` answers 503; `HealthPlugin({ readiness: { exclude: ['messaging'] } })` opts out.                                                                                                                               |
| Adapter list                                     | `packages/database-plugin/src/interfaces/index.ts:286-287`                                                                                                                                                                                                 | Seven built-in arms plus `custom`; D1 ships in `cloudflare-plugin`.                                                                                                                                                                                                                          |
| Prisma `update()`                                | `packages/database-plugin/src/adapters/prisma-adapter.ts:202-220,1151-1172`                                                                                                                                                                                | Isolation maps to Prisma levels; `update()` is a bare delegate call.                                                                                                                                                                                                                         |
| `ApplicationOptions`                             | `packages/kernel/src/application/application.ts:162-186`                                                                                                                                                                                                   | `plugins`, `diagnostics`, `versioning` only.                                                                                                                                                                                                                                                 |
| `createFullStackAppFromConfig` example           | `packages/starters/full-stack-starter/src/from-config.ts:137-148`; `packages/config-plugin/src/services/env-loader.ts:93-104`                                                                                                                              | A missing file in `envFilePath` throws unless `envFileOptional: true`.                                                                                                                                                                                                                       |
| Zod peer                                         | `packages/validation-plugin/package.json:46-53`                                                                                                                                                                                                            | `peerDependencies.zod: ^4.6.6`, optional.                                                                                                                                                                                                                                                    |
| Fence gates                                      | `test/fixtures/snippets/fence-engine.ts:83-104,749-830`; `test/package-readme-fence-compiler.test.ts`; `test/agent-card-gate.test.ts`                                                                                                                      | Guides in `GUIDES`, every package README and every agent card compile their TS fences, with pinned counts per README and card; `docs/upgrading.md` and `PUBLIC_API.md` are not compiled.                                                                                                     |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                            | Resolution (picked side)                                                      | Doc deliverable (same PR)                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| C1  | V13-191 asks to document `csrf.exclude` for a non-browser API; the session README says `exclude` is only for a separately-mounted protocol surface. | D1 option A (maintainer, 2026-12-17).                                         | Session card, generated full-stack README, session README as D1 decides. |
| C2  | Database README `:17` "Four adapters ship" against `:96` "all eight adapters" and the card's list.                                                  | The source: seven built-in arms plus `custom`, and D1 in `cloudflare-plugin`. | README `:17` rewritten.                                                  |
| C3  | Worker-pool README `:54-56` ("your application's build concern") against `:431-441` (`setu build` bundles each task).                               | The CLI's behaviour (`task-entries.ts`).                                      | README `:54-56` rewritten.                                               |
| C4  | CLI README `:939-943` (end of input takes defaults) against `docs/cli.md:392-396` and `prompt.ts:131-135` (it cancels).                             | The code: it cancels with 130.                                                | CLI README paragraph rewritten; `docs/cli.md` made explicit.             |
| C5  | `PUBLIC_API.md` `ApplicationOptions` against the kernel source.                                                                                     | The source.                                                                   | `PUBLIC_API.md:232-237`.                                                 |
| C6  | Backplane README readiness (`:259-262`) and card `:47` ("Outages keep health up") against the messaging indicator on the `messaging` transport.     | The code: on `messaging`, `/ready` is 503 for the outage.                     | Backplane README and card.                                               |

## 3. Design decisions

Each row's fix is text whose content the code fixes; the decisions below state the text, the place
and the gate that checks it. D1 and D2 were decided by the maintainer on 2026-12-17 (option A each).

### 3.1 Upgrade guide entries (V13-123, V13-124, V13-1, V13-126, V13-128, V13-130)

- **Decision:** each entry goes in the section of the release that shipped the change, as
  `docs/releasing.md` requires, at most 120 words of prose each (`check-docs.ts:652`):
  - `## 0.13.0`: "Scoped tokens are confined by default" (`confineScopedTokens: false` restores
    0.12; link `packages/auth-plugin/README.md#scoped-tokens-are-confined`) and "A JWT without `sub`
    authenticates nothing" (V13-123); "`setu build` refuses a computed task reference" (V13-1); the
    existing `deriveErrorResponses` entry gains one sentence that regenerated `is<Op>Error` guards
    match the added statuses, so code branching on them checks `e.status` (V13-126); the existing
    "`formFile` needs the `zod` peer" entry gains the `ERESOLVE` and its two ways out — upgrade Zod
    to `^4.6.6`, or `--legacy-peer-deps` in a project that never imports
    `@setu-ts/validation-plugin/zod` (V13-130).
  - `## 0.12.0`: one entry per generated-file fix a project created earlier copies by hand — the
    `main.ts` boot catch, the start-script dotenv flag per runtime, and the full-stack `handleError`
    (V13-124); the existing `--no-lock` entry gains "then delete `deno.lock` and run `deno install`
    so entries for packages no longer imported leave the lock" (V13-128), without size figures.
  - `## Unreleased`: "`setu build` refuses a task reference whose file does not exist" (V13-1's
    Unreleased half).
- **Why:** the guide's own rule (`docs/upgrading.md:7-8`) and V13-124's evidence that all three
  fixes shipped in 0.12.0.
- **Test home:** `pnpm run check:docs` (length and anchors). The V13-128 sentence is backed by a
  probe recorded in the MR: a scratch Deno project adds and removes an import and shows the lock
  keeping the entry until regenerated; if the probe shows Deno prunes it, the sentence is dropped
  and the MR says why.

### 3.2 Database rows (V13-183, V13-134, V13-138, V13-250, V13-253)

- **Decision:**
  - V13-183: the `FindOptions` table's `orderBy` row states "default: the entity's key, ascending";
    a sentence after the paging example says a generated UUID key is not creation order, with an
    example ordering by a `createdAt` field set at creation; the card's paging line says the same;
    `PUBLIC_API.md:3017-3019` gains the no-`orderBy` sentence; Bigtable and DynamoDB exceptions are
    named.
  - V13-134: "Bounding a call" gains rows for Drizzle on mysql2 (pool has no acquire-wait timeout;
    bound with `queueLimit` and a per-call `AbortSignal`/`timeout` the application owns — the exact
    mysql2 names from `Pool.d.ts`), the Prisma mariadb adapter (its `acquireTimeout`, error 45028 →
    503, already at `:1861`), and libsql (names read from the installed `@libsql/client` typings at
    implementation time, or the row says it has none).
  - V13-138: `:286` gains "outside a transaction"; a sentence after `:339-344` says that inside
    `db.transaction` on MongoDB and on SQL at `repeatable-read` or `serializable` a lost race raises
    `SerializationConflictError` (409, safe to retry the whole transaction), so a retry loop catches
    both.
  - V13-250: `:17` lists the seven arms plus `custom` and points at `cloudflare-plugin` for D1; a
    `### DynamoDB` section with setup, key shape and access paths moves the material from
    `PUBLIC_API.md:3101` into the README and replaces the GitHub link; a short "Prisma on MySQL"
    paragraph names the mariadb adapter; `:2020`'s branded-feature list gains `conditional-write`.
  - V13-253: the isolation table's Prisma-on-MySQL cell and `:225` say MySQL `repeatable-read` does
    not refuse a lost update (use `serializable` or `updateVersioned`); `:139` says `update()`
    returns the row the adapter's update returned.
- **Why:** each sentence is the code's behaviour (§1).
- **Test home:** the database README fence compiler (count pinned at 25, raised by each new fence);
  `check:docs`.

### 3.3 Agent-runs and AI rows (V13-28, V13-29, V13-31)

- **Decision:** V13-28 — README `:67-68` and `docs/durable-runs.md:71-72` say an image part carries
  its value in `image`, a file part in `data`, both JSON values. V13-29 — the install lines at
  `docs/durable-runs.md:15` and `docs/ai.md:15` list every package the fences import
  (`@ai-sdk/openai-compatible`, `@setu-ts/auth-plugin`, `@setu-ts/messaging-plugin`, `zod`,
  `@opentelemetry/api` where imported). V13-31 — a "Tables" section in the agent-runs README with
  the PostgreSQL DDL of `apps/durable-agent/schema.sql` and a one-line note per column, plus the
  sweep indexes.
- **Why:** §1; the example schema is the one exact schema and is exercised by its app.
- **Test home:** `docs/durable-runs.md` and `docs/ai.md` are in `GUIDES`; the DDL is an `sql` fence
  (not compiled), checked by a test that the README's column list equals the `schema.sql` columns
  (`test/` tooling, iterates the four tables).

### 3.4 Messaging, discovery, backplane, queue and worker-pool rows (V13-106, V13-105, V13-269, V13-229, V13-3)

- **Decision:**
  - V13-106: the rollout policy says a consumer subscribed to both versions applies each event twice
    (each publish mints its own envelope id, and the inbox key includes the topic), and to
    de-duplicate by a business key or by `aggregateId` + `aggregateVersion`, or subscribe a consumer
    to one version only; the inbox section repeats it in one sentence.
  - V13-105: the call composition gains `discovery.watch(name)` with a sentence that, without it, a
    change reaches callers no sooner than the first call after `cacheTtlMs`; the self-registration
    example's `drainDelayMs` becomes `35_000` with a sentence that the drain must cover callers'
    `cacheTtlMs` plus one refresh; the options table gains `drainDelayMs` (default 0).
  - V13-269: readiness paragraph and card split by transport: `redis` keeps the current text; on
    `messaging` the messaging indicator takes `/ready` to 503 for the outage and until its 5 s probe
    cache refreshes, with the `readiness.exclude` opt-out.
  - V13-229: the SQS section says the adapter never creates queues (create them, and any dead-letter
    queues, first) and names the probe's missing-queue report; the install line becomes
    `npm install @setu-ts/queue-plugin`, as in the README's npm-first siblings.
  - V13-3: `:54-56` says a project built with `setu build` and run with the generated scripts needs
    nothing more, and only an application outside the CLI supplies its own loader or build.
- **Why:** §1.
- **Test home:** package README fence compiler (counts updated where a fence is added); agent-card
  gate.

### 3.5 Testing, SDK, cloudflare, common rows (V13-184, V13-227, V13-221, V13-226)

- **Decision:**
  - V13-184: the testing card says `inject()` takes the request body as `body` and resolves
    `headers` as a web `Headers` (read with `res.headers.get('x-cache')`); the README's example
    shows `headers.get`.
  - V13-227: the SDK card's first example uses `path: 'users'`.
  - V13-221: the D1 section says an ordinary table stores a wrong-typed value (SQLite type
    affinity), and that a `STRICT` table is what turns it into `InvalidFieldValueError` (400).
  - V13-226: `packages/common/src/http.ts:430` becomes "Unique request ID, a fresh UUID per request;
    an inbound `x-request-id` is not read"; `PUBLIC_API.md`'s copy matches; a new section in
    `docs/how-it-fits-together.md`, "What crosses a call between services", states that trace
    context crosses through `createTraceContextInterceptor` on the SDK, automatically on
    `grpcClient` with telemetry, and on broker messages; credentials cross only through the SDK auth
    interceptors; the request id, tenant and identity cross only when the application copies them,
    with a compiled example interceptor copying the tenant header.
- **Why:** §1.
- **Test home:** `docs/how-it-fits-together.md` is in `GUIDES` (the interceptor fence compiles);
  agent-card gate; README fence compiler.

### 3.6 CLI rows (V13-19, V13-35, V13-178, V13-160)

- **Decision:**
  - V13-19: both comments in `event-handler.ts` say a throwing handler "is logged when a logger is
    registered, otherwise dropped silently, and the event is not redelivered".
  - V13-35: the two sentences say page and asset routes are left out of the document
    (`react-router-plugin` owner and `/__vite/*`), and `exclude` adds more.
  - V13-178: the CLI README says end of input cancels with exit 130 and defaults apply only without
    a terminal or with `CI` set; `docs/cli.md` says the same; `--help` says `--yes` takes every
    `new` and `add` default.
  - V13-160: per D2.
- **Why:** §1.
- **Test home:** the existing schematic and help-text unit tests that assert these strings are
  updated in the same commit (located by grepping the old text); the CLI README fence compiler.

### 3.7 Starter and `PUBLIC_API.md` rows (V12-14, V13-129)

- **Decision:** the `createFullStackAppFromConfig` JSDoc and the full-stack card add
  `envFileOptional: true`, and the JSDoc's `/health` route is renamed `/status` so it cannot meet
  `HealthPlugin`'s path; `PUBLIC_API.md:232-237` lists `plugins`, `diagnostics` and `versioning`.
- **Why:** §1.
- **Test home:** the full-stack card's fences compile in the agent-card gate; `check:docs`.

### 3.8 D1 — CSRF guidance for software with no browser session (V13-191) — maintainer decision

- **Decision:** (maintainer, 2026-12-17: option A) name both routes in the card and the generated
  README: a header-credential arm (Bearer or `X-API-Key`), which skips form CSRF with no exclusion,
  and `csrf.exclude` only for a route no browser session ever reaches (a separately mounted machine
  surface or an unauthenticated machine endpoint), never a form route.
- **Why:** both are correct today; the docs name only one and builders found the other in `.d.ts`.
- **Test home:** generated README text asserted in the CLI template test; session card gate.

### 3.9 D2 — the class-based `g ws-route` gateway (V13-160) — maintainer decision

- **Decision:** (maintainer, 2026-12-17: option A) make the class-based template do what the README
  says: a class-level `@Inject(CAPABILITIES.WEBSOCKET)` constructor argument,
  `room(room).add(connection)` in `@OnOpen` and `broadcast(data, { except: connection })` in
  `@OnMessage`, matching the functional template.
- **Why:** the README's claim then holds for both modes, and the generated gateway is a working
  room, as Phoenix's generated channel is.
- **Test home:** `packages/cli/test/unit/schematics/ws-route.test.ts` asserts the class output; a
  new case in `packages/cli/test/e2e/scaffold-runs-features-e2e.test.ts` scaffolds the class-based
  template, runs `g ws-route`, boots it and has one of two clients receive the other's frame (no
  scaffold-runs case generates a ws-route today, so the injection is otherwise unproven).

### 3.10 The CLI guide split into pages (maintainer request, 2026-12-17)

- **Decision:** (maintainer, 2026-12-17: option A, implemented by Claude inline, after pieces A and
  B are reviewed) `docs/cli.md` becomes a short overview — install, a quick start of about ten
  lines, and a command table linking to the topic pages — and the rest moves, text kept, into flat
  topic pages beside it (`docs/cli-*.md`: scaffolding, generating code, workspaces, checks and
  builds, agent briefs, and a reference holding flags, the finding table and exit codes). Each page
  leads with the common commands; refusal rules and edge cases move to a closing "Details" section
  of the same page. The website's "On this page" list opens by default. **As built:** eight pages —
  the overview (install, quick start, command table, options, exit codes, not yet supported, and
  interrupts and rollback under Details), `cli-scaffolding`, `cli-generate`, `cli-add` (the
  `setu add` text, which sat inside the agent-briefs section), `cli-workspaces`, `cli-check` (the
  finding table stays beside the check it documents, under `### Findings`), `cli-build` and
  `cli-agents`. The README's own sections move in verbatim where the guide lacked them, and two
  stale README lines are corrected on the way (`setu add` prompts too; the CLI generates no root
  module, but an application may pass one). The contents list opens on wide screens only: on a phone
  it is an overlay. `packages/cli/README.md` keeps install, a quick start and the command table, and
  links to the website pages for the rest.
- **Why:** one 23,100-word page with 37 paragraphs over 120 words, opening on `setu client`, is the
  barrier; NestJS and Angular split their CLI documentation by task.
- **Test home:** `check:docs` (anchors and links into the new pages, rewritten in the same commit);
  `test/guide-fence-compiler.test.ts` and `GUIDES` list the new pages with their fence counts;
  `scripts/generate-finding-catalog.ts` and `test/finding-catalog.test.ts` read the finding table
  from its new page; every CLI unit test that reads `packages/cli/README.md` or `docs/cli.md`
  (`readme-table`, `workspace-docs`, `zero-config-docs`, `broker-flags` and the others found by
  grep) reads the page that now holds the text; `website` `DOCS_NAV` lists the pages and the website
  build passes.

### 3.11 Package READMEs and long guides (maintainer request, 2026-12-17)

- **Decision:** (maintainer, 2026-12-17: option B, everything on this branch, Claude inline, after
  pieces A and B are reviewed)
  - **Order.** The 28 package READMEs whose first `##` section is a feature added at the top (most
    by M150, 8ab458817) are reordered so each opens with what the package is, then install and a
    first example; each moved section goes to its topic. A `check:docs` rule refuses a README whose
    `##` sections place anything but an overview, "why", "when to use it" or a trust warning before
    the install section, with a test that fails on a misplaced section and passes on the fixed tree.
  - **Contents list.** `website/src/layouts/DocsLayout.astro` opens "On this page" by default.
  - **The three largest READMEs** (database 21k words, messaging 18k, auth 16.5k): each README keeps
    the overview, install, a first example, the options table and a section index; the topic
    material moves, text kept, to website guide pages `docs/<package>-<topic>.md` listed in
    `DOCS_NAV`, and the README links to them. Paragraphs over 120 words in the moved text are split
    where a sentence boundary allows, without changing what they say.
  - **`docs/deployment.md`** gets the same treatment as the CLI guide: a short path through "deploy
    a scaffolded project" first, and reference detail moved to closing "Details" sections.
- **As built:** the order rule (`findSectionsAboveInstallation` in `scripts/check-docs.ts`) also
  admits "features", "runtime support" and a compatibility or version-support section above
  Installation, which seven READMEs open with as orientation; it moved 21 sections in 20 READMEs.
  The three READMEs became nine pages: `database-transactions`, `database-backends`,
  `database-errors-health`, `database-stores`, `messaging-brokers`, `messaging-reliability`,
  `auth-sign-in`, `auth-tokens` and `auth-limits-events`; each README ends with a "Guides" list.
  Paragraph splits changed no text (compared whitespace-normalized before and after); tables and
  list items are left whole. `deployment.md` opens with the scaffolded project, then a workspace,
  shutdown, the reverse proxy, backup and Workers; this repository's own images, Compose stack,
  chart, discovery RBAC and the deployment gate move under a closing "Details" section, and
  "Deploying a project the CLI scaffolded" is renamed "Deploy a workspace".
- **Why:** the survey (side notes `m143n-docs-survey.md`): 28 READMEs open on an advanced feature,
  and three package pages are each as long as the CLI guide.
- **Test home:** the new `check:docs` rule and its test in `test/docs-gate.test.ts`;
  `package-readme-fence-compiler.test.ts` counts move with their fences, and the new guide pages
  join `GUIDES` with theirs; every script or test reading a moved section by path or heading follows
  it (grep each moved heading across `scripts/`, `test/` and `packages/*/test` first); `check:docs`
  links and anchors; the website build.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none.

| Exported symbol | Kind | Consumer / real code path that READS it                     |
| --------------- | ---- | ----------------------------------------------------------- |
| None (checked)  | —    | No `src/index.ts` changes; the milestone changes text only. |

### 4.1 Options — every option names its consumer

| Option         | Consumer | Behavior (per implementation)                                 |
| -------------- | -------- | ------------------------------------------------------------- |
| None (checked) | —        | No option added or changed; documented options already exist. |

## 5. Implementation files

| File                                                                                                       | Purpose                                                           |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `docs/upgrading.md`                                                                                        | §3.1                                                              |
| `docs/durable-runs.md`, `docs/ai.md`                                                                       | V13-28, V13-29                                                    |
| `docs/how-it-fits-together.md`                                                                             | V13-226                                                           |
| `docs/cli.md`                                                                                              | V13-35, V13-178                                                   |
| `packages/database-plugin/README.md`, `AGENT_CARD.md`                                                      | §3.2                                                              |
| `packages/agent-runs-plugin/README.md`                                                                     | V13-28, V13-31                                                    |
| `packages/messaging-plugin/README.md`                                                                      | V13-106                                                           |
| `packages/service-discovery-plugin/README.md`                                                              | V13-105                                                           |
| `packages/realtime-backplane-plugin/README.md`, `AGENT_CARD.md`                                            | V13-269                                                           |
| `packages/queue-plugin/README.md`                                                                          | V13-229                                                           |
| `packages/worker-pool-plugin/README.md`                                                                    | V13-3                                                             |
| `packages/testing/AGENT_CARD.md`, `README.md`                                                              | V13-184                                                           |
| `packages/sdk/AGENT_CARD.md`                                                                               | V13-227                                                           |
| `packages/session-plugin/AGENT_CARD.md`, `README.md`; `packages/cli/src/templates/full-stack-app-files.ts` | V13-191 (D1)                                                      |
| `packages/cloudflare-plugin/README.md`                                                                     | V13-221                                                           |
| `packages/common/src/http.ts`                                                                              | V13-226 JSDoc                                                     |
| `packages/cli/README.md`, `src/cli.ts`, `src/schematics/event-handler.ts`, `src/schematics/ws-route.ts`    | V13-35, V13-178, V13-19, V13-160 (D2)                             |
| `packages/starters/full-stack-starter/src/from-config.ts`, `AGENT_CARD.md`                                 | V12-14                                                            |
| `PUBLIC_API.md`                                                                                            | V13-129, V13-183, V13-226                                         |
| `CHANGELOG.md`                                                                                             | Unreleased lines for the generated-text and template changes only |
| `test/package-readme-fence-compiler.test.ts`, `test/agent-card-gate.test.ts`                               | Pinned fence counts                                               |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                  | src covered                             | Key assertions (and the signature each call type-checks against)                                                            |
| ------------------------------------------------------------------------------------------ | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `packages/cli/test/unit/schematics/event-handler.test.ts`                                  | `src/schematics/event-handler.ts`       | The generated comment states the logger condition.                                                                          |
| `packages/cli/test/unit/schematics/ws-route.test.ts`                                       | `src/schematics/ws-route.ts`            | Class output injects `CAPABILITIES.WEBSOCKET`, joins the room in `@OnOpen`, broadcasts except the sender (D2).              |
| `packages/cli/test/e2e/scaffold-runs-features-e2e.test.ts` (new class-based ws-route case) | `src/schematics/ws-route.ts`            | A class-based project with `g ws-route` boots; two WebSocket clients join the room and one receives the other's frame (D2). |
| `packages/cli/test/unit/help.test.ts`                                                      | `src/cli.ts`                            | `--yes` help names `new` and `add`.                                                                                         |
| `packages/cli/test/unit/templates/full-stack-app-files.test.ts`                            | `src/templates/full-stack-app-files.ts` | "Calling the API" names the D1 routes.                                                                                      |
| `test/package-readme-fence-compiler.test.ts`                                               | every README fence                      | New fences compile; counts updated.                                                                                         |
| `test/agent-card-gate.test.ts`                                                             | every card fence                        | Card fences compile; counts updated.                                                                                        |
| `test/guide-fence-compiler.test.ts`                                                        | `GUIDES` fences                         | The V13-226 interceptor and the durable-runs/ai fences compile.                                                             |
| `test/agent-runs-ddl-columns.test.ts` (new, tooling)                                       | agent-runs README "Tables"              | The README's column list equals `apps/durable-agent/schema.sql` for all four tables.                                        |

`packages/common/src/http.ts` and `from-config.ts` change JSDoc only; their coverage is unchanged
and re-read after the run.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143n-documentation
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run check:docs
pnpm run test:tooling
pnpm test:coverage packages/common packages/starters/full-stack-starter --no-tooling
pnpm run ci:local --shard cli   # CLI text and the ws-route template, never unsharded
pnpm run release:publish --dry-run
```

## 8. Risks & mitigations

- Splitting `docs/cli.md` breaks a script or test that reads it by path
  (`generate-finding-catalog.ts`, `toolchain-prose.ts`, `check-docs.ts`, the CLI README-reading unit
  tests) → grep both paths across `scripts/`, `test/` and `packages/cli/test` before moving text,
  and move each reader with its text.
- An implementer invents a third-party option name in prose (mysql2, libsql, Prisma mariadb) → every
  third-party name in the brief is supplied from the installed typings, and review greps each name
  written against `node_modules/.pnpm/<pkg>/**/*.d.ts`.
- A new fence changes a pinned count → counts updated in the same commit; the gate fails otherwise.
- A changed CLI string breaks an existing test that asserts the old text → grep the old text across
  `packages/cli/test` before editing.
- The upgrade-guide fences are not compiled → any code in an entry is copied from a compiled README
  fence or the generator source, and the docs-claims pass checks it.

## 9. Out of scope

- Propagating `x-request-id`, tenant or identity between services in code: a feature milestone if
  wanted; V13-226 documents today's behaviour.
- The `'database-plugin'` feature name in the 501s of `versioned-write.ts:15,180-183`,
  `base-repository.ts:218`, `database-tenant-data-store.ts:829-834` and
  `database-outbox-store.ts:458`: code, proposed as a follow-up `fix/` branch.
- Compiling guide fences at the scaffold's `ES2022` target rather than `es2024`: a tooling
  follow-up; the recipe itself no longer uses an ES2024 API.
- The `deno add` install line in the other 22 package READMEs: only the queue README's is a row; a
  sweep is a follow-up `docs/` branch.
