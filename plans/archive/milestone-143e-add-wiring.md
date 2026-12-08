# Milestone 143e — `add` Wiring That Is Incomplete (`@setu-ts/cli`)

> **Status:** Planning. Branch: `feat/m143e-add-wiring`. `develop` and `main` are protected — all
> work (implementation + fixes) stays on this one branch until it merges via a single merge request.

## 0. Objective & scope

After any `setu add`, the project passes its own tests and `setu check`, and the plugin is
registered against the backend that was asked for, with its environment keys, peers and companion
files. Where the CLI cannot write a registration it says exactly what is left to do. Several
packages in one call are all wired. This holds on the Workers and full-stack scaffolds too. CLI
lane, 23 rows, ships in `0.14.0`.

- **In scope:** V13-15, V13-37, V12-75, V13-149, V13-150, V13-151, V13-152, V13-155, V13-207, V13-6,
  V13-21, V13-30, V13-44, V12-82, V13-167, V13-170, V13-171, V13-172, V13-176, V13-182, V13-222,
  V13-254, V13-270 (CLI half), all in `packages/cli` and `docs/cli.md`.
- **NOT this milestone:**
  - A typed `SubscriptionDefinition` / `defineSubscription<T>()` helper (V13-270's type half) lives
    in `packages/messaging-plugin` (Messaging lane). The `g subscription` / `g responder` generators
    wait for it (§3.6) and are proposed as a follow-up after it lands.
  - Changing `WebSocketPlugin`'s own defaults (Workers lane, `websocket-plugin`); §3.4 writes the
    bounds from the CLI.
  - Scaffolding MySQL in `add database` (§3.14) and the database-plugin README sentence "the CLI
    does not scaffold MySQL yet" (Data lane) stay as they are.
  - Generating Durable Object classes, entry re-exports or `wrangler.toml` stanzas from `add`
    (§3.7).
  - `generate` defects (M143f), including V13-17's `g job` hint on Workers.

## 1. Contracts verified from SOURCE (not names)

Line numbers at `develop` `f8b207487`. `add.ts` is `packages/cli/src/commands/add.ts`.

| Reference                     | Source (file:line)                                                                                                                                                                              | Verified surface / fact                                                                                                                                                                                                                                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wiring decision point         | `add.ts:2761-2781`                                                                                                                                                                              | Mail with a non-`log` backend never edits the config (`:2763`); starter configs go to `withStarterWiring` (`:1353`); others to `withPluginWiring` (`:1143`) → `withRegistration` (`:1208`)                                                                                                                               |
| `withRegistration` gate       | `add.ts:1208-1302`; `utils/plugin-wirings.ts:17-68`                                                                                                                                             | Builds a call only for `ZERO_CONFIG_WIRINGS`, or static/cloudflare with explicit `args` (`:1215-1220`); returns `undefined` for a starter-composed config (`:1271-1277`); refuses on any existing reference (`:1286-1302`); adds the provider and local seam imports (`:1261`, `:1296-1299`) but no other package symbol |
| Printed registrations         | `add.ts:434-475`, `:1840-1885`, `:654-821`                                                                                                                                                      | `registrationLine` / `backendRegistration` → `printWiringNote`; `registrationImports` (`:833`) knows the extra symbols                                                                                                                                                                                                   |
| Non-bare rewrite              | `add.ts:544-560`                                                                                                                                                                                | `withBareCallArguments` rewrites only a zero-argument, sole-use call of a `ZERO_CONFIG_WIRINGS` symbol (`:545`)                                                                                                                                                                                                          |
| Queue seam print              | `add.ts:2733-2743`, `:784-792`                                                                                                                                                                  | Seam merges processors with transport args, but the printed fallback uses `transportArgs`, not `seam.args`                                                                                                                                                                                                               |
| Starter wiring                | `add.ts:1354-1418`; `commands/starter-options.ts:222-255`, `:314-360`; `templates/seam.ts:42-67`; `utils/starter-arms.ts:31-59`                                                                 | Key = `shape?.arm ?? messaging` (`:1374`); `STARTER_SEAMS` covers events/cqrs/queue only; `withStarterOption` refuses an existing parent key (`:240-244`); `withStarterArmEntry` is typed to events/cqrs/queue/messaging (`:316`)                                                                                        |
| Workers refusals              | `add.ts:336-381`, `:2406-2421`; `generate.ts:483-488`                                                                                                                                           | `RUNTIME_RESTRICTIONS` map: cloudflare, queue, scheduler, cache, storage; scheduler reason names no replacement                                                                                                                                                                                                          |
| W006                          | `diagnostics/wiring.ts:157-230`, `:173`; `diagnostics/config-ast.ts:502-519`                                                                                                                    | Workers exemption only for cache and storage; `ast.workers` from the `waitUntil` parameter                                                                                                                                                                                                                               |
| Workers scaffold messaging    | `templates/microservice.ts:122-200`                                                                                                                                                             | Workers microservice drops messaging-plugin and registers `CloudflarePlugin({ messaging, queue })`                                                                                                                                                                                                                       |
| Cloudflare DO arms            | `packages/cloudflare-plugin/src/plugin/cloudflare-plugin.ts:101-116`, `:273-292`; `src/index.ts:108-114`; README `:331-370`, `:418-481`, `:856-897`                                             | Backplane via `durableObject: { binding, topic }`; idempotency via `DurableObjectIdempotencyStore` + `IdempotencyObjectCore`; D1 via `DatabasePlugin({ type: 'custom', adapter: new D1Adapter(env.DB) })`                                                                                                                |
| Database arm                  | `commands/add-database.ts:6-121`; `add.ts:2130-2135`, `:2344-2355`, `:3217-3302`, `:3709-3753`                                                                                                  | Scripts added only when missing; configs create-only; `DATABASE_URL ?? ''`; `.env.example` gets `''`; app clients printed only; RETURNING-based MySQL refusal                                                                                                                                                            |
| pgvector Compose              | `templates/vector-store-module.ts:57-79`                                                                                                                                                        | Service `pgvector`, image `pgvector/pgvector:0.8.1-pg16`, binds `${POSTGRES_PORT:-5432}`, `PGVECTOR_URL` at `pgvector:5432/app`                                                                                                                                                                                          |
| `planComposeService`          | `add.ts:1784-1834` (README helper `:1752-1772`)                                                                                                                                                 | Creates the Compose file or prints the missing block; adds the README "Local transport services" section                                                                                                                                                                                                                 |
| Database-plugin MySQL         | `packages/database-plugin/src/interfaces/index.ts:64-65` (the `PrismaSqlProvider` union); README `:233`, `:289-292`, `:988-989`, `:1012-1066`                                                   | Prisma MySQL through `@prisma/adapter-mariadb`; Drizzle MySQL through `mysql2`; "the CLI does not scaffold MySQL yet"                                                                                                                                                                                                    |
| WebSocket options             | `packages/websocket-plugin/src/interfaces/index.ts:39-103`                                                                                                                                      | `maxConnections` (0 = unlimited), `heartbeatMs` (0 = off), `idleTimeoutMs` (needs `heartbeatMs > 0`), `maxMessageBytes` (1 MiB)                                                                                                                                                                                          |
| agent-runs refusal            | `packages/agent-runs-plugin/src/plugin/agent-runs-plugin.ts:110-113`; `idempotency-plugin/src/interfaces/index.ts:110-144`; `database-plugin/src/idempotency/database-idempotency-store.ts:311` | Refuses unless `transactional` is set; prescribes `transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }`                                                                                                                                                                               |
| Realtime backplane transports | `packages/realtime-backplane-plugin/src/interfaces/index.ts:198-209`; `transports/backplane-factory.ts:47-50`                                                                                   | `transport: 'messaging'` exists; refuses without a messaging plugin                                                                                                                                                                                                                                                      |
| `TelemetryPlugin`             | `packages/telemetry-plugin/src/plugin/telemetry-plugin.ts:187`; `templates/microservice.ts:40`                                                                                                  | `TelemetryPlugin(options = {})`; microservice template registers it bare                                                                                                                                                                                                                                                 |
| Env reads                     | `workspace/runtime-profile.ts:153-170`; `packages/cli/README.md:69-71`; `docs/cli.md:202-207`                                                                                                   | `Deno.env.get` on Deno, `process.env` elsewhere; docs promise byte-identical `setu.config.ts`                                                                                                                                                                                                                            |
| Exit codes                    | `docs/cli.md:1488-1495`; `src/constants.ts:33-36`; `packages/cli/README.md:286` (in the `workspace deploy` paragraph)                                                                           | `1` refusal or failed tool, `2` usage error                                                                                                                                                                                                                                                                              |
| Install command               | `add.ts:3795-3812`; `workspace/runtime-profile.ts:331`, `:376`                                                                                                                                  | Runtime-only (`npm install` / `bun add` / `deno add`); no package-manager detection anywhere in the CLI                                                                                                                                                                                                                  |
| Deno layout                   | `utils/prettier-format.ts:216-245`; `utils/render-call.ts:278`; `devtool/sources.ts:1234-1353`; `templates/root-settings.ts:60-76`; `templates/npm-tooling.ts:53`                               | Prettier for npm only; `renderPluginCall` hand-matches `deno fmt`; devtool splices unrendered; `src/gen/` excluded on npm only                                                                                                                                                                                           |
| Doc links                     | `utils/repository-links.ts:4-36`; `add.ts:750`, `:755`, `:3281`; `generate.ts:899`                                                                                                              | `repositoryFileUrl` (GitHub tag) vs `siteUrl` (setu-ts.dev)                                                                                                                                                                                                                                                              |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                          | Resolution (picked side)                                   | Doc deliverable (same PR)                                             |
| --- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------- |
| C1  | `docs/cli.md:1166-1168` says only mail's default call is inserted; the rows ask for every complete call (§3.1)    | §3.1: complete calls are written                           | `docs/cli.md` add section and `plugin-wirings.ts:41-48` comment       |
| C2  | `docs/cli.md:1205-1206`, `add.ts:1891-1894`, `:2353` cite RETURNING for MySQL; database-plugin serves MySQL       | §3.14: the refusal says the Prisma arm is PostgreSQL only  | `docs/cli.md` database rows                                           |
| C3  | `docs/cli.md:1180` says zero-config providers are inserted on Workers like elsewhere                              | §3.7: stateful providers are refused or printed on Workers | `docs/cli.md` Workers paragraph and W006 row (`:1279`)                |
| C4  | `README.md:69-71` / `docs/cli.md:202-207` promise byte-identical config across runtimes; arms emit `Deno.env.get` | §3.18: one `process.env` read on every runtime             | none (the promise stands)                                             |
| C5  | `README.md:286` "1 for a refusal" vs refusals that exit 2                                                         | §3.19: project-state refusals exit 1                       | `docs/cli.md:1488-1495` names the refusal class                       |
| C6  | `docs/getting-started.md:7` says Deno 2.x; §3.18's `process.env` type-checks only from Deno 2.8                   | §3.18: the floor is Deno 2.8 (review R2)                   | `docs/getting-started.md` and `packages/cli/README.md` state Deno 2.8 |

## 3. Design decisions

### 3.1 Complete registrations are written, not printed (V13-182, V13-176, V13-37, V13-270)

- **Decision:** `withRegistration` takes explicit `args` and `extraImports` for every provider whose
  call the CLI can build in full: `DatabasePlugin({ type: 'memory' })`,
  `AuthPlugin({ jwt: {}, rbac: { roles: {} } })`, `MailPlugin({ provider, options })` for smtp and
  ses, and a bare `TelemetryPlugin()`. An existing bare call written by an earlier `add` is upgraded
  through `withBareCallArguments`; an existing call with arguments is kept and the full call
  printed. `add vector-store` with the memory adapter keeps printing, because its collections and
  dimensions are the application's (M135 §3.13), and the print says it is the one remaining step.
  - **Full-stack:** `withRegistration` returns `undefined` for a starter-composed config
    (`add.ts:1271-1277`), so on full-stack the same literals are written as starter arms through
    `withStarterOption(source, arm, literal)` (`mail`, `database`, `auth`);
    `withFactoryRegistration` takes the §3.1, §3.4 and §3.5 args instead of none
    (`add.ts:2770-2772`). The X89-3 password sign-in recipe (`add.ts:753-764`) stays printed.
  - **Precedence with §3.20:** `withBareCallArguments` handles `ZERO_CONFIG_WIRINGS` symbols only
    (`add.ts:545-546`), so the bare-call upgrade applies to `MailPlugin()` alone; any other existing
    call, bare or not, is reported under §3.20.
  - **SendGrid stays printed:** the run writes `SENDGRID_API_KEY=` empty and
    `SendGridProvider.connect()` rejects an empty key at registration
    (`mail-plugin/src/providers/sendgrid-provider.ts:119-123`), so a written call would stop the
    app; the registration is printed with the key step, and the `MAIL_ENV` comment
    (`add.ts:1709-1715`) says it refuses at startup (review R1).
  - **Boot preconditions:** `AuthPlugin` is written only when the same run wrote `JWT_SECRET` to a
    dotenv file the project loads (`planAddEnvVariable`, `add.ts:3719-3727`); otherwise it is
    printed with the secret step. On Workers the database, idempotency and messaging arms follow
    §3.7 and §3.8, and `--provider smtp` is printed, not written, because nodemailer needs sockets
    (`mail-plugin/src/interfaces/index.ts:30-31`). The `--provider ses` arm is printed there too:
    its reachability probe cannot answer without AWS credentials, so a written SES registration
    leaves the `mail` health indicator down and `/health` answers 503 under `wrangler dev` instead
    of the 200 the Workers e2e asserts.
- **Why:** every tool surveyed writes the registration and prints only when the edit fails.
- **Test home:** `add.test.ts`, `add-backend-guidance.test.ts`, `add-telemetry.test.ts`,
  `check-wiring.test.ts` (no W006 after each arm).

### 3.2 Mail's README claims follow the registration (V13-37)

- **Decision:** the Mailpit README lead and its `/health` sentence are written only when the
  `MailPlugin` call (or the full-stack `mail:` arm) was written in the same run; otherwise the
  README gets nothing and the printed step says what to register.
- **Why:** the broker path already gates its README on `configWired` (`add.ts:3099-3106`).
- **Test home:** `add-backend-guidance.test.ts` README assertions.

### 3.3 A transport is merged into an existing plain object literal (V13-15)

- **Decision:** a new `withCallArgumentEntries` adds missing `adapter`/`url` properties when the
  call's single argument is a plain object literal; a spread, a non-literal or a conflicting key
  keeps the call and prints the merged literal (`seam.args`), never `transportArgs` alone.
- **Why:** the README promises processors and `--queue` merge in any add order, and the starter path
  already merges property by property.
- **Test home:** `add-redis-arms.test.ts` (microservice fixture, both add orders, conflict case).

### 3.4 `add websocket` writes connection bounds (V12-75)

- **Decision:** the CLI writes
  `WebSocketPlugin({ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 })`, and the
  same literal into the full-stack `realtime.websocket` arm, and prints that the idle timeout closes
  a client that does not answer the `ping` message (the SDK client does,
  `sdk/src/realtime/realtime-client.ts:98-100`).
- **Why:** heartbeats are a default elsewhere and nothing caps connections by default; the plugin
  defaults belong to the Workers lane.
- **Test home:** `add.test.ts`, `starter-arm-wiring.test.ts`.

### 3.5 `add idempotency` writes the transactional form beside agent-runs (V13-30)

- **Decision:** when `agent-runs-plugin` is installed (there is no `add agent-runs` arm),
  `add idempotency` writes
  `IdempotencyPlugin({ transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } } })`
  with its database-plugin import, and refuses (exit 1) when database-plugin is not installed,
  naming `setu add database`. Without agent-runs the bare call stays.
- **Why:** it is the exact form the agent-runs refusal prescribes.
- **Test home:** `add.test.ts`.

### 3.6 Messaging shapes (V13-270, CLI half)

- **Decision:** `--backplane messaging` writes `RealtimeBackplanePlugin({ transport: 'messaging' })`
  and refuses (exit 1) when messaging-plugin is neither installed nor in the request.
  `--broker custom` installs messaging-plugin, registers nothing and prints the custom-arm
  registration with its docs link. Both values are handled in `add` before `readArmFlag`, so the
  shared broker table (`templates/broker.ts:533-573`, `workspace/transport.ts`) and `setu new` do
  not accept them. The subscription and responder generators wait for the typed helper in
  messaging-plugin (§0).
- **Why:** the custom broker instance is application code; a generator before the typed helper would
  emit payload casts.
- **Test home:** `add-redis-arms.test.ts`, `broker-flags.test.ts`.

### 3.7 Stateful providers on Workers (V13-149, V13-207)

- **Decision:** `realtime-backplane-plugin` joins `RUNTIME_RESTRICTIONS` with a reason naming the
  `CloudflarePlugin` Durable Object arm. `add idempotency` and `add messaging` on Workers install
  the package, insert nothing, and print the Durable Object store recipe and the `CloudflarePlugin`
  messaging arm. W006 exempts `messaging-plugin` on Workers only when the `CloudflarePlugin` call
  carries a `messaging` arm; queue and realtime-backplane are refused there, so need no exemption.
- **Why:** the CLI already refuses cache, storage and queue on Workers for the same reason, and the
  messaging package's helpers stay usable there.
- **Test home:** `add.test.ts` (Workers harness), `check-wiring.test.ts`,
  `workers-bundle-e2e.test.ts`.

### 3.8 Database on Workers (V13-222)

- **Decision:** on Workers the memory arm prints the D1 registration (adapter, import, the commented
  `wrangler.toml` block, `wrangler d1 migrations`), and every other `--type` is refused (exit 1) as
  `--adapter pgvector` is. The scheduler refusal names `WorkersCron`, a `scheduled` export and
  `[triggers] crons`; `g migration` on Workers is refused (exit 1) naming
  `wrangler d1 migrations create` and `apply` (review R5); `add worker-pool` keeps its insert and
  prints that `run()` rejects on Workers (its README's "same codebase deploys everywhere").
- **Why:** the D1 binding is commented out until the developer declares it.
- **Test home:** `add.test.ts`, `add-backend-guidance.test.ts`, `generate-command.test.ts`.

### 3.9 A second ORM is refused (V13-152)

- **Decision:** before planning edits, `add database` detects the other tool (its config file, its
  devDependency pin or a `db:*` script starting with its binary) and refuses with exit 1, naming
  what it found and what to remove. Re-running the same type stays silent.
- **Why:** a mixed toolchain cannot run, and the CLI does not migrate application data.
- **Test home:** `add.test.ts`.

### 3.10 A local PostgreSQL service (V13-21)

- **Decision:** the database arm (drizzle-postgresql, prisma) calls `planComposeService` with a
  `postgres` service (plain PostgreSQL image, `POSTGRES_PORT`, default 5432) that `DATABASE_URL`
  points at. The pgvector arm keeps its own `pgvector` service, moved to `PGVECTOR_PORT` (default
  5433), so the vector tables never appear as migration drift in the application database (review
  R3). Readers of the pgvector port to update: `VECTOR_STORE_COMPOSE.pgvector`
  (`vector-store-module.ts:57-79`), `add-backend-guidance.test.ts:291`,
  `workspace/local-service-ports.test.ts:22`, `docs/cli.md:1176-1181`.
- **Why:** each arm works alone, and two containers cost little locally.
- **Test home:** `add-backend-guidance.test.ts`, `generated-guidance.test.ts`,
  `local-service-ports.test.ts`.

### 3.11 An empty `DATABASE_URL` is a named error (V12-82)

- **Decision:** `drizzle.config.ts` and `prisma.config.ts` read the variable once and throw
  `DATABASE_URL is not set: copy .env.example to .env and set it` when it is unset or empty. This
  applies to every command, `generate` included; `docs/cli.md` says a job that runs `db:generate`
  sets the variable (review R4).
- **Why:** Prisma's own `env()` fails with a named error; an unnamed `url: ''` is the defect.
- **Test home:** `add.test.ts` (the real `defineConfig` type-check stays),
  `generated-guidance.test.ts`.

### 3.12 `@types/pg` is pinned beside drizzle-kit (V13-44)

- **Decision:** `withDatabaseScripts` pins `@types/pg` as a devDependency for drizzle-postgresql and
  prisma on Node and Bun, from a new `CLIENT_RANGES` entry `'@types/pg': '^8.23.1'` (the range the
  example apps pin).
- **Why:** Drizzle's install line pairs `pg` with `@types/pg`.
- **Test home:** `add.test.ts` install-command describe.

### 3.13 Documentation links go to setu-ts.dev (V13-6)

- **Decision:** every CLI output link uses `siteUrl` with the site's path, `packages/<name>/#anchor`
  (starters included, `website/src/lib/docs-links.ts:67-72`); `repositoryFileUrl` is removed
  (`add.ts:750`, `:3281`, `generate.ts:899`).
- **Why:** readers without GitHub access cannot open GitHub links, and every surveyed CLI links its
  docs site.
- **Test home:** `repository-links.test.ts`, `add-backend-guidance.test.ts`.

### 3.14 The Prisma MySQL refusal is accurate (V13-254)

- **Decision:** `--dialect` with prisma refuses (exit 2, a flag error) with "the Prisma arm
  scaffolds PostgreSQL only; register `@prisma/adapter-mariadb` by hand (database-plugin README,
  MySQL)", and `--type drizzle --dialect mysql` refuses with "the CLI does not scaffold MySQL yet;
  see the database-plugin README, Drizzle on MySQL". `--type prisma --dialect postgresql` is
  accepted. The RETURNING wording is removed from all three places (`add.ts:1886-1894`,
  `:2346-2356`, `docs/cli.md:1205-1206`).
- **Why:** the row is the wrong reason, not the missing arm; MySQL scaffolding is a feature.
- **Test home:** `add.test.ts`, `add-choice-prompts.test.ts`.

### 3.15 Several packages are one batch (V13-151)

- **Decision:** `addRequests` plans the Compose file once from every selected spec, and
  `withStarterWiring` merges a dotted arm into an existing parent through `withStarterArmEntry` (key
  type widened to every nested starter arm).
- **Why:** batched tools apply all integrations in one edit.
- **Test home:** `starter-options.test.ts`, `add.test.ts`, `full-stack-wiring-e2e.test.ts`.

### 3.16 Deno output stays hand-matched to `deno fmt` (V13-155)

- **Decision:** the devtool splice (`devtool/sources.ts:1350`) and the vector-store factory route
  through `renderPluginCall`; `withTransportModuleImport` (`add.ts:1550`) sorts its named imports; a
  gRPC member's `src/gen/` joins the Deno fmt and lint excludes in the workspace root's settings
  (`workspace/root-files.ts:223`, since a member's `deno.json` carries none); and
  `broker-scaffold-e2e` runs `deno fmt --check` after each add arm.
- **Why:** it is the existing policy, already checked against a real `deno fmt`.
- **Test home:** `devtool-sources.test.ts`, `render-call.test.ts`, `broker-scaffold-e2e.test.ts`.

### 3.17 The package manager is detected (V13-167)

- **Decision:** a `detectPackageManager` helper reads the `packageManager` field, then lockfiles
  (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `package-lock.json`), member then
  workspace root, and falls back to npm. It drives the install commands `add` prints
  (`add.ts:3795-3812`). Commands written into generated files (`profile.install`, paired with
  `profile.lockfile` for images) stay as they are.
- **Why:** the lockfile order is Angular CLI's `PACKAGE_MANAGER_PRECEDENCE`
  (`packages/angular/cli/src/package-managers/package-manager-descriptor.ts`: pnpm, yarn, bun, then
  the npm-family locks), and the climb's bound is Angular CLI's `discover`
  (`packages/angular/cli/src/package-managers/discovery.ts`): it stops after the first folder
  holding a `.git` entry — the repository root — because a lockfile above it belongs to another
  project. As built, each folder on the climb answers in turn: its `packageManager` field, then its
  lockfiles in that order, then its workspace markers (`pnpm-workspace.yaml`, `.yarnrc.yml`), the
  first answering folder winning — a member's own choice outranks the root's — and a `.git` file (a
  linked worktree) ends the climb as a directory does.
- **Test home:** new `package-manager.test.ts`, `add.test.ts`.

### 3.18 One environment read on every runtime (V13-170)

- **Decision:** every env read in generated `setu.config.ts` and `src/` is the Node form on Node,
  Bun and Deno: `process.env.X || fallback` (an empty value stays unset, M140b), the Node
  conditional spread (no `!`), and `process.env.X` for `envGet`
  (`workspace/runtime-profile.ts:153-226`). The dev runners' `Deno.env` reads
  (`devtool/dev-entry.ts:110-112`, `workspace/dev-runner.ts:62-64`) sit outside that promise and
  stay.
- **Why:** Deno 2.8+ type-checks `process` without `@types/node`, so the promise holds with no
  helper module.
- **Test home:** `add-redis-arms.test.ts`, `template-e2e.test.ts` byte-identity, `scaffold-runs-e2e`
  Deno boot.

### 3.19 Project-state refusals exit 1 (V13-171)

- **Decision:** exit 2 for argument and flag errors; exit 1 when the project refuses the package
  (runtime, template, layout). One table-driven test iterates every refusal as data.
- **Why:** `docs/cli.md:1488-1495` already names 1 for a runtime refusal and 2 for usage.
- **Test home:** `add.test.ts` refusal table.

### 3.20 A different backend on re-run is reported (V13-172)

- **Decision:** the "already installed" branch compares the existing call's arguments with the
  selected arm for every package with an arm, and prints what was preserved and the exact call to
  set; it exits 0 and writes nothing. A bare `MailPlugin()` is the one call §3.1 upgrades instead.
- **Why:** it is what messaging already does, and the call may hold the developer's own edits.
- **Test home:** `add-redis-arms.test.ts`.

### 3.21 Full-stack transport arms are written (V13-150, no option)

- **Decision:** `withStarterWiring` takes the key from `starter.arms.get(bare)` when `transportArgs`
  is set and writes the arm through `withStarterOption` or `withStarterArmEntry`; when it cannot, it
  prints `<arm>: <transportArgs>`.
- **Why:** `docs/cli.md:291-298` already promises the write.
- **Test home:** `starter-wiring-output.test.ts`, `full-stack-options-typecheck.test.ts`.

### 3.22 Design security review — written after implementation (maintainer decision 2026-12-08)

This section was added after the code was written. The plan named no audit. The maintainer then
approved a committed-tree audit, because §3.1 writes and measures a signing secret. The audit on
`8371cbbac` found no design review, and the maintainer chose to record one here (F-1, option A). The
obligations below are the ones that audit probed. They are written down now so the re-audit checks
the code against a stated review rather than against its own assumptions.

- **Flow.** `setu add` reads files in the project directory: `setu.config.ts`, `drizzle.config.ts`,
  `.env`/`.dev.vars`, `package.json`, `deno.json`. It then writes the registration, dotenv pairs,
  Compose services and companion files, under the project write lock.
- **Assets.**
  - The generated `JWT_SECRET` and any existing one.
  - `DATABASE_URL` and the other dotenv values.
  - The developer's terminal and CI log, which show the CLI's output.
  - The developer's machine time.
- **Attacker.** The author of a project directory the developer cloned and runs `setu add` in. That
  author controls every file the CLI reads, but cannot run code until the developer starts the app.
- **Obligations the audit probes:**
  - **Secrets.** A generated secret is 256-bit from `crypto.getRandomValues`, written to a new 0600
    dotenv file, and never printed, dry run included. `.env.example` gets an empty value.
  - **AuthPlugin gate.** `AuthPlugin` is written only when a usable secret (at least 32 bytes,
    measured as the app's runtime parses it) is in the dotenv file the app reads. A short,
    commented, repeated, unparsable or runtime-ambiguous value writes no `AuthPlugin`. The message
    names the line, never the value.
  - **Refusals write nothing.** Every refusal (second schema tool, an unreadable or unscaffolded
    kept dialect, Workers stateful providers, idempotency without a database,
    `--backplane messaging` without a broker) exits before any project write and releases the lock.
    The lock's parent `.setu-ts/` folder may be left behind, empty.
  - **Output.** Every name read from a project file reaches output through `escapeName`. A control
    character, line feed included, cannot forge a line.
  - **Bounded work.** A read through `readExistingText` (directly, or through `readProjectText` or
    `readJsonManifest`) stops at 1 MiB. A read through `fs.readFile` takes the file whole. That
    covers the seven direct `readFile` calls in `add.ts`, `setu.config.ts` among them, which the
    config parser then holds to its own 16 MiB budget. It also covers reads in the helpers `add`
    calls, such as `readWorkspaceManifest` for `setu.workspace.json` and the project diagnosis. This
    milestone bounds none of those reads. Every regex this milestone adds is linear. The three older
    import scans over `setu.config.ts` the audit found quadratic (F-4: the transport-module import
    and the view registrar's bindings) now read the file through `lexImportSpecifiers`, and an
    import binding interpolated into a call pattern is regex-escaped, so a `$`-named alias is
    matched (maintainer decision 2026-12-08, fixed on this branch). What bounds the time is a size
    cap, not the shape of each scan (maintainer decision 2026-12-08, audit F-5 to F-7). `setu add`
    refuses a `setu.config.ts` over 64 KiB before any write, the import lexer and
    `hasNonImportBinding` refuse a config over 64 KiB and any other project file over 1 MiB, and the
    first `setu g module` refuses such a config when it reads the config because it names a moved
    file, `controllers` or `services`. esbuild's compiled page output, up to about 9 times its
    source, is lexed at 16 MiB; a glob call whose options load a module is unreadable. Within those
    caps the lexer and `hasNonImportBinding` read each token a bounded number of times: forward
    scans read precomputed next-token tables, the lexer resumes after a glob call or import
    declaration it has read, and `hasNonImportBinding` reads bracket, mention and declarator tables
    filled in one pass. Every adversarial shape the audits found finishes within about 140 ms at 1
    MiB (measured 2026-12-08), and Prettier formats a 64 KiB comment-heavy config in under a second.
    esbuild copies the whole source line into every warning and error, so the three esbuild calls
    that read project source (`setu check`'s page scan, the import cross-check, workspace rewiring)
    first refuse a file Babel cannot parse and silence esbuild's 43 warning IDs (maintainer
    decisions 2026-12-08, 1A and A). Known limit: crafted source can still cost gigabytes or minutes
    through esbuild errors (which have no ID), output inflation inside esbuild (constant-folded
    enums), and Babel's backtracking on ambiguous TypeScript such as `a<a<…`, and `setu build` is
    not guarded (decision); project source is trusted, as in esbuild, Vite and `tsc`. A follow-up
    milestone reads imports from the Babel AST under a time budget.
  - **Hostile records.** A key the project controls is looked up with `Object.hasOwn` (a kept
    dialect, a dependency field). The one `in` lookup on a parsed dependency map (`add.ts:1365`)
    tests a package name the CLI chose, never a key taken from the project. `packageManager` is
    matched against an allow-list.
  - **Local services.** The backing services `setu add` writes (PostgreSQL, pgvector, Qdrant,
    Mailpit and the brokers) bind to `127.0.0.1`. A workspace member's own app port is published on
    every interface, as the workspace Compose file already did before this milestone. An empty
    `DATABASE_URL` is a named error, never a silent default.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. Exit codes and generated output change for the CLI, listed in
the CHANGELOG as BREAKING for scripts (ships in minor 0.14.0).

| Exported symbol | Kind | Consumer / real code path that READS it           |
| --------------- | ---- | ------------------------------------------------- |
| None (checked)  | —    | `packages/cli/src/index.ts` exports are unchanged |

### 4.1 Options — every option names its consumer

| Option                  | Consumer             | Behavior (per implementation)               |
| ----------------------- | -------------------- | ------------------------------------------- |
| `--backplane messaging` | `readArmFlag` → §3.6 | Writes the messaging transport or refuses   |
| `--broker custom`       | `listBrokers` → §3.6 | Installs, registers nothing, prints the arm |

## 5. Implementation files

| File                                                                                          | Purpose                                                                                       |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/index.ts`                                                                                | unchanged                                                                                     |
| `src/commands/add.ts`                                                                         | §3.1–3.10, 3.13–3.15, 3.19–3.21                                                               |
| `src/commands/add-database.ts`                                                                | §3.9, 3.11, 3.12                                                                              |
| `src/commands/starter-options.ts`                                                             | §3.15, 3.21                                                                                   |
| `src/commands/generate.ts`                                                                    | §3.8 migration note, §3.13 link                                                               |
| `src/utils/plugin-wirings.ts`                                                                 | §3.1                                                                                          |
| `src/utils/package-manager.ts` (new)                                                          | §3.17                                                                                         |
| `src/utils/repository-links.ts`                                                               | §3.13                                                                                         |
| `src/workspace/runtime-profile.ts`                                                            | §3.17, §3.18                                                                                  |
| `src/templates/vector-store-module.ts`                                                        | §3.10, §3.16                                                                                  |
| `src/templates/broker.ts`                                                                     | §3.6                                                                                          |
| `src/devtool/sources.ts`                                                                      | §3.16                                                                                         |
| `src/templates/root-settings.ts`                                                              | §3.16                                                                                         |
| `src/templates/client-dependencies.ts`                                                        | §3.12                                                                                         |
| `src/workspace/root-files.ts`                                                                 | §3.16                                                                                         |
| `src/workspace/transport.ts`                                                                  | §3.6 (only if the broker list changes)                                                        |
| `src/diagnostics/wiring.ts`                                                                   | §3.7                                                                                          |
| `docs/cli.md`, `packages/cli/README.md`, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md` | C1–C5, the zero-config list `zero-config-docs.test.ts` compares, and the user-visible changes |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                | src covered                                             | Key assertions                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `test/unit/commands/add.test.ts`                                         | `add.ts`, `add-database.ts`                             | written calls, refusals table with exit codes, second ORM, idempotency, Workers |
| `test/unit/commands/add-backend-guidance.test.ts`                        | `add.ts`                                                | mail README gating, Compose `postgres`, D1 print, site links                    |
| `test/unit/add-redis-arms.test.ts`                                       | `add.ts`, `broker.ts`                                   | V13-15 merge, V13-172 report, env reads                                         |
| `test/unit/add-telemetry.test.ts`                                        | `add.ts`                                                | bare `TelemetryPlugin()` written                                                |
| `test/unit/commands/starter-options.test.ts`                             | `starter-options.ts`                                    | dotted arm merge, transport arms                                                |
| `test/unit/check-wiring.test.ts`                                         | `diagnostics/wiring.ts`                                 | no W006 after each arm; Workers exemptions                                      |
| `test/unit/utils/package-manager.test.ts`                                | `package-manager.ts`                                    | field, each lockfile, member vs root, npm fallback                              |
| `test/unit/utils/repository-links.test.ts`                               | `repository-links.ts`                                   | site URLs only                                                                  |
| `test/unit/devtool-sources.test.ts`                                      | `devtool/sources.ts`                                    | rendered call layout                                                            |
| `test/unit/generate-command.test.ts`                                     | `generate.ts`                                           | Workers migration note                                                          |
| `test/unit/plugin-wirings.test.ts`, `test/unit/zero-config-docs.test.ts` | `plugin-wirings.ts`                                     | provider lists; docs lists match                                                |
| `test/unit/workspace/runtime-profile.test.ts`                            | `runtime-profile.ts`                                    | one Node-form env read per runtime                                              |
| `test/unit/root-settings.test.ts`                                        | `templates/root-settings.ts`, `workspace/root-files.ts` | `src/gen/` in the Deno excludes                                                 |
| `test/unit/workspace/local-service-ports.test.ts`                        | `templates/vector-store-module.ts`                      | shared PostgreSQL service and port                                              |
| `test/unit/broker-flags.test.ts`                                         | `templates/broker.ts`                                   | `setu new` still refuses `messaging` and `custom`                               |
| `test/unit/templates/client-dependencies.test.ts`                        | `templates/client-dependencies.ts`                      | `@types/pg` range                                                               |
| `test/e2e/broker-scaffold-e2e.test.ts`                                   | generated Deno output                                   | `deno fmt --check` after each add arm                                           |
| `test/e2e/full-stack-wiring-e2e.test.ts`                                 | full-stack add                                          | `add sse websocket` both wired; boot                                            |
| `test/e2e/workers-bundle-e2e.test.ts`                                    | Workers add                                             | build and boot after add                                                        |
| `test/e2e/scaffold-runs-e2e.test.ts`                                     | every template                                          | after each add: tests and `setu check` pass                                     |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143e-add-wiring
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run ci:local --shard cli   # never unsharded
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify 0.13.0
```

## 8. Risks & mitigations

- `add.ts` is shared by every remaining CLI letter (M143f, k, j) → land M143e before M143f starts.
- Writing auth with empty roles could fail at boot → `scaffold-runs-e2e` boots each template after
  `add auth`.
- A Deno floor below 2.8 would not type `process.env` → the Deno scaffold check in
  `scaffold-runs-e2e` type-checks the written config.

## 9. Out of scope

- Typed subscriptions and the `g subscription` / `g responder` generators (Messaging lane first).
- MySQL scaffolding in `add database` (feature; database-plugin already serves it).
- Durable Object and D1 binding generation from `add`.
