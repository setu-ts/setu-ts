# Milestone 152d — CLI (`@setu-ts/cli`)

> **Status:** In plan review (§10); no code is written before it is clean. Branch: `feat/152d-cli`.
> `develop` and `main` are protected — all work (implementation + fixes) stays on this one branch
> until it merges via a single PR.

## 0. Objective & scope

Close 47 CLI rows: 46 of the `0.14.0` smoke run, and V14-178 from the review of `0.14.1`. Each `add`
and `new` answer ends in wiring that works or in a refusal, every ordinary name generates a project
that builds and starts, `sync` and `adopt` lose no file, and the workspace commands work on what the
CLI itself wrote.

- **In scope:** the 47 rows of ROADMAP "Milestone 152d", grouped by shared cause in §3.
- **NOT this milestone:** the Drizzle range, `src/templates/client-dependencies.ts:53` included, and
  the account-mail sender (M152a; new tests read the range from `CLIENT_RANGES`), the notification
  sender and the `SubscriptionDefinition` type parameter (M152b), the telemetry hook shape and the
  peer range of V14-78 (M152c). This branch consumes each after it merges.

**Row check against `develop` at `03d3e4a57`.** 34 rows were reproduced by running the CLI. Twelve
were confirmed by reading the source or the generated files: V14-22, V14-34, V14-79, V14-84, V14-90,
V14-100, V14-118, V14-143, V14-146, V14-149, V13-16 and V13-270. V14-137 was reproduced during the
plan review. Each of the twelve gets a failing test, or a missing-text check for documentation,
before its fix.

### 0.1 Every row: cause, fix, failing test

Paths are under `packages/cli/src` unless they start with `website/` or `test/`.

| Row     | Cause on `develop`                                                                                                                                                                           | Fix   | Test that fails without it                                                                                                                             |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| V14-134 | `schematics/module-full-stack.ts:521-528`, `schematics/module-files.ts:163,234`, `seams/modules.ts` (`request`): fixed identifiers and imports beside names derived from the argument        | §3.1  | `module-name-collisions.test.ts`; boot case `form --page`                                                                                              |
| V14-138 | `workspace/compose.ts:793-808` marks every file managed, so `commands/adopt.ts:754` skips them; `adopt.ts:572` records `DEFAULT_BROKER`                                                      | §3.2  | `adopt-compose.test.ts`: hand-written `docker/*` bytes survive, `k8s/*` refuses, each broker and queue pair                                            |
| V14-12  | `commands/add.ts:3057` renders `MailPlugin` with no `defaults.from`, for every provider                                                                                                      | §3.11 | `add-guidance.test.ts`; boot case sends one mail through a local SMTP sink                                                                             |
| V14-2   | `templates/project-files.ts:1842` pins `~4.153.0`, whose miniflare has `ws` 8.21.0                                                                                                           | §3.15 | `wrangler-pin.test.ts`; `workers-install-e2e.test.ts` runs `npm audit`                                                                                 |
| V14-119 | `commands/add.ts:3110` renders the messaging backplane with no topic                                                                                                                         | §3.15 | `starter-arm-wiring.test.ts`; guarded NATS delivery case                                                                                               |
| V14-120 | `commands/add.ts:5588` prints the offline-test note for SMTP only                                                                                                                            | §3.12 | `add-guidance.test.ts`                                                                                                                                 |
| V14-121 | `utils/plugin-wirings.ts:18-76` lists neither plugin; `exceptions` is a middleware with no writer                                                                                            | §3.15 | `plugin-wirings.test.ts`, `add-guidance.test.ts`; boot case reads the security headers                                                                 |
| V14-122 | `commands/add.ts:1477` prints a place that does not type-check                                                                                                                               | §3.9  | `starter-arm-wiring.test.ts`; boot case                                                                                                                |
| V14-128 | `terminal-keys.ts:170`: `setRawMode(false)` on a closed terminal emits an unhandled `error`, and the next write (`terminal-keys.ts:235`) fails the same way                                  | §3.17 | `prompt-picker.test.ts` with a failing `setRawMode` and a failing write; `terminal-close-e2e.test.ts`                                                  |
| V14-129 | A value on a boolean flag stays a string that no `=== true` reader matches                                                                                                                   | §3.5  | `cli.test.ts` over every boolean flag of every command                                                                                                 |
| V14-130 | The default arm of `add database` never reads `drizzle.config.ts` or `prisma.config.ts`                                                                                                      | §3.15 | `add-database-default.test.ts`                                                                                                                         |
| V14-100 | The secret is written to the ignored dotenv file only; `templates/project-files.ts:2606,2629`                                                                                                | §3.3  | `env-test-file.test.ts`; boot case without `.env`                                                                                                      |
| V14-135 | `utils/name-conflicts.ts:134` checks plugin claims for `health-indicator` only, and no table holds plugin names                                                                              | §3.16 | `name-conflicts.test.ts`                                                                                                                               |
| V14-136 | `utils/prettier-format.ts:216` leaves Deno TypeScript as rendered                                                                                                                            | §3.8  | `deno-format.test.ts`; Deno boot case runs `deno fmt --check`                                                                                          |
| V14-79  | `diagnostics/managed-files.ts:307` (flat barrel) and `diagnostics/barrel-hold.ts:180` (module barrel): a file the seam does not admit is no reason to hold; `g controller` drops it too      | §3.4  | `sync-legacy-layout.test.ts`                                                                                                                           |
| V14-90  | `sync` writes an aggregate import for an unmarked index it leaves alone                                                                                                                      | §3.4  | `sync-legacy-layout.test.ts` type-checks a 0.10.0 layout                                                                                               |
| V14-139 | `workspace/member-host.ts:110` registers discovery only for a gRPC target; `workspace/rewire.ts:980` then requires it                                                                        | §3.18 | `workspace/member-host.test.ts`, `app-command.test.ts`; `workspace rpc` in `workspace-e2e.test.ts`                                                     |
| V14-140 | `workspace/adopt.ts:53` lacks the entries                                                                                                                                                    | §3.2  | `adopt-command.test.ts`; adopted boot case requests `/favicon.svg`                                                                                     |
| V14-141 | `workspace/runtime-profile.ts:446` reads only the lockfile                                                                                                                                   | §3.2  | `adopt-command.test.ts`: a Bun project with no lockfile                                                                                                |
| V14-142 | `adopt` prints the transport lines but not the discovery line; `check` is silent                                                                                                             | §3.7  | `adopt-command.test.ts`, `check-member-wiring.test.ts`                                                                                                 |
| V14-145 | `commands/sync.ts:191-205` renders members without `reconcileMembers`                                                                                                                        | §3.18 | `sync-command.test.ts`: nothing written, exit 1                                                                                                        |
| V14-146 | Only `add`, `generate`, `sync`, `credentials` call `runWithProjectLock`; `adopt`, `agents` and `client` lack it too                                                                          | §3.17 | `project-lock.test.ts` over every writing command                                                                                                      |
| V14-123 | `commands/add.ts:5466`; `templates/project-files.ts:2183` names a missing file                                                                                                               | §3.15 | `generated-guidance.test.ts`                                                                                                                           |
| V14-132 | `commands/new-interactive.ts:112-118` checks an answer against earlier flags only after it is given                                                                                          | §3.17 | `new-interactive.test.ts`: every flag pair, every default                                                                                              |
| V14-103 | `utils/render-call.ts:181` has no conditional node                                                                                                                                           | §3.8  | `deno-format.test.ts`; Deno boot case with `--devtool --broker service-bus`                                                                            |
| V14-147 | `commands/new.ts:1101-1118` and `examples/new.ts:176`: nothing claims the folder between check and write                                                                                     | §3.17 | `new-command.test.ts`, `examples.test.ts`: two runs, one exits 1                                                                                       |
| V14-148 | `commands/workspace.ts:431-433` prints the `ports` usage                                                                                                                                     | §3.18 | `workspace-command.test.ts`                                                                                                                            |
| V14-149 | `utils/file-writer.ts` rethrows a write error that carries no path; `commands/new.ts:1150` and its siblings print it                                                                         | §3.17 | `filesystem-errors.test.ts` over every writing command                                                                                                 |
| V14-151 | `commands/add.ts:4408-4413` swallows the read error                                                                                                                                          | §3.15 | `filesystem-errors.test.ts`; the case in `add.test.ts` that pinned exit 0                                                                              |
| V14-152 | `cli.ts:24` loads esbuild, which calls `process.cwd()`, and `main.ts:174` calls it outside any `try`                                                                                         | §3.17 | `bin-e2e.test.ts`: a deleted directory                                                                                                                 |
| V14-116 | `commands/add.ts:391`: no Workers restriction for `static-plugin`                                                                                                                            | §3.15 | `add-guidance.test.ts`                                                                                                                                 |
| V14-34  | `commands/add.ts:1704`, `templates/telemetry-preload.ts` return the first driver                                                                                                             | §3.15 | `add-telemetry-database.test.ts`                                                                                                                       |
| V14-137 | `commands/generate.ts:883-885,1007-1012` writes a moved controller and its rewritten importers unformatted                                                                                   | §3.8  | `generate-module-placement.test.ts` with an import that passes 100 columns                                                                             |
| V14-101 | `diagnostics/diagnose.ts:360` reports a listing-only family                                                                                                                                  | §3.14 | `check-command.test.ts`                                                                                                                                |
| V14-150 | `diagnostics/config-ast.ts:732` recognises a re-export, not a delegating call                                                                                                                | §3.16 | `check-command.test.ts`                                                                                                                                |
| V14-84  | `dev.ts` forwards only `/__vite/*`, and development sets no `assetsDir`                                                                                                                      | §3.16 | `scaffold-runs-cases.ts` requests `/favicon.svg` through `dev.ts`                                                                                      |
| V14-118 | No document states the rule                                                                                                                                                                  | §3.13 | `agents/render-brief.test.ts`; fence gate                                                                                                              |
| V14-22  | `website/scripts/llms.mjs` reads `docs/*.md` only                                                                                                                                            | §3.19 | `website/test/llms-txt.test.ts`                                                                                                                        |
| V14-143 | `workspace/rewire.ts:707` needs `(` right after the method name                                                                                                                              | §3.18 | `workspace-command.test.ts`: the nine topics of the finding                                                                                            |
| V14-144 | The dry run does not check destinations inside `apps/<name>`                                                                                                                                 | §3.2  | `adopt-command.test.ts`                                                                                                                                |
| V12-125 | `setu.W008` is a warning, and the generated `check` script does not pass `--strict`; the hint omits `--dir` in `add`, `sync` and `devtool`                                                   | §3.6  | `commands/agents.test.ts`: each command leaves `agents --check` green, a hand-edited section unchanged; boot case runs `add` and then `check --strict` |
| V13-16  | `workspace/compose.ts:665` fixes `timeout: 3s`                                                                                                                                               | §3.18 | `workspace-manifest.test.ts`, `workspace-docs.test.ts`                                                                                                 |
| V12-82  | `commands/add-database.ts:378` falls back to an empty string                                                                                                                                 | §3.15 | `add-database-default.test.ts` runs drizzle-kit                                                                                                        |
| V13-176 | `commands/add.ts:3148-3161` still prints complete calls                                                                                                                                      | §3.15 | `add-guidance.test.ts`; boot case without W006                                                                                                         |
| V13-270 | No subscription or responder schematic                                                                                                                                                       | §3.10 | `ingress-schematics.test.ts`, `messaging-seam.test.ts`; boot case                                                                                      |
| V13-153 | `commands/adopt.ts:1166` prints and `check` stays silent                                                                                                                                     | §3.7  | `check-member-wiring.test.ts`                                                                                                                          |
| V14-178 | `schematics/module-files.ts:28` writes `.optional()` and the response extends the create body, so a `null` from the store is refused after the write; full-stack `parsePatch` ignores `null` | §3.22 | `integration/module-optional-fields.test.ts`; boot cases with an optional field                                                                        |

## 1. Contracts verified from SOURCE (not names)

| Reference                      | Source (file:line)                                                                      | Verified surface / fact                                                                                                                                                                                          |
| ------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Flag values                    | `packages/cli/src/cli.ts:314`, `packages/cli/src/flags.ts`                              | `--key=value` stores a string; the dispatcher already refuses a missing value through `VALUE_FLAGS`; `check --no-silence`, `check --json` and `add --signed-values` refuse any value, by documentation and tests |
| `devtool` readers              | `packages/cli/src/commands/new.ts:232,565,1176`, `packages/cli/src/commands/app.ts:675` | Test `!== undefined`, so a stored `false` would switch the devtool on                                                                                                                                            |
| `planBarrel`                   | `packages/cli/src/diagnostics/barrel-hold.ts:180`                                       | Decides `src/modules/**` barrels only; throws for any other path                                                                                                                                                 |
| `heldSeamBarrels`              | `packages/cli/src/diagnostics/managed-files.ts:307`                                     | Decides the flat barrels, `src/controllers/index.ts` included; holds only for unreadable paths                                                                                                                   |
| `ADOPTED_ENTRIES`              | `packages/cli/src/workspace/adopt.ts:53`                                                | 19 entries; `ADOPTED_DIRECTORIES` drives pruning                                                                                                                                                                 |
| `findExisting`                 | `packages/cli/src/utils/file-writer.ts:473`                                             | A file marked `managed` is never reported as existing                                                                                                                                                            |
| Workspace Compose name         | `packages/cli/src/workspace/compose.ts:767`, `packages/cli/src/templates/broker.ts:373` | Both files name the project after the directory, so a moved file and the workspace file share one Compose project                                                                                                |
| Adopt's config rule            | `packages/cli/src/commands/adopt.ts:1166`                                               | Prints missing transport lines, writes no source (M143d OD1 B, maintainer decision 2026-11-27)                                                                                                                   |
| Root managed files             | `packages/cli/src/commands/sync.ts:192`                                                 | Rendered from the manifest alone, so a line added to the root `.dockerignore` is replaced                                                                                                                        |
| `withProjectLock`              | `packages/cli/src/utils/project-lock.ts:88`                                             | Exclusive `mkdir` of `.setu-ts/write.lock`, creates the parents, records pid and command, names a dead owner; not re-entrant                                                                                     |
| `run-command.ts`               | `packages/cli/src/utils/run-command.ts:109`                                             | `ENOENT` from a missing working directory reads as "not found on PATH"                                                                                                                                           |
| `deno fmt -`                   | probed: Deno 2.9.6                                                                      | Options come from `deno.json` in or above the working directory, else Deno's defaults; `--no-config` with explicit options works; exit 1 with empty output on a syntax error                                     |
| Broker subscribe and respond   | `packages/common/src/services/messaging.ts:765`                                         | Both take a topic, a typed handler and `SubscribeOptions`, and return `Promise<ISubscription>`                                                                                                                   |
| `@Subscribe`, `@Respond`       | `packages/decorator-plugin/src/plugin/ingress-registration.ts:1614`                     | Registered in `onInit`; never unsubscribed, because the broker's own `onClose` disconnects                                                                                                                       |
| `CloudflarePlugin`             | `packages/cloudflare-plugin/src/messaging/workers-broker.ts`                            | Provides messaging without a `subscriptions` option                                                                                                                                                              |
| Public files                   | `packages/react-router-plugin/src/plugin/react-router-plugin.ts:173`; probed            | `assetsDir: './public/assets'` serves `public/` for GET and HEAD before the page route; a link leaving `public/` and an encoded `..` are not served                                                              |
| `exceptions`                   | `packages/exceptions/src/index.ts`                                                      | Exports the `errorHandler` middleware, no plugin                                                                                                                                                                 |
| Mail sender                    | `packages/mail-plugin/src/services/mail-service.ts:360`                                 | Every provider refuses a message with neither `from` nor a default                                                                                                                                               |
| Vector dimension               | `packages/vector-store-plugin/src/services/record-validation.ts:65`                     | A wrong length throws `VectorDimensionError`                                                                                                                                                                     |
| `WorkspaceHealthcheckSettings` | `packages/cli/src/workspace/manifest.ts:179`                                            | `interval`, `retries`, `startPeriod`; no `timeout`                                                                                                                                                               |
| Stale brief finding            | `packages/cli/src/diagnostics/ids.ts`                                                   | `setu.W008`, a warning by the M143k D7 maintainer decision; `docs/cli-agents.md:170` says no other command rewrites the brief                                                                                    |
| Test dotenv order              | probed: Node 24.22.1, Deno 2.9.6, Bun 1.4.5                                             | A later env-file flag wins, the shell wins over both; Bun loads `.env.test` over `.env` when `NODE_ENV` is `test`, in `bun test` and in `bun run`                                                                |
| drizzle-kit config             | probed: 0.31.11                                                                         | A getter for `dbCredentials.url` is read by `migrate`, `push` and `studio`, not by `generate` or `check`                                                                                                         |
| Global names in types          | probed: TypeScript                                                                      | `globalThis.Promise<T>` and `globalThis.Partial<T>` resolve inside a file that declares its own `Promise` or `Partial`                                                                                           |
| Wrangler `4.172.1`             | npm registry, `npm audit`                                                               | miniflare with `ws` 8.23.1, Node `>=22.12.0`, no advisory; its harness takes `secrets`, which override `.dev.vars`                                                                                               |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                  | Resolution (picked side)                     | Doc deliverable (same PR)                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| C1  | `docs/cli-check.md:327` promises the `deno fmt` layout and says a Deno configuration is never loaded                                      | The layout is right; the second half changes | `docs/cli-check.md`                                                                        |
| C2  | `docs/cli.md` promises rollback and exit 129 on a closed terminal                                                                         | Docs right                                   | Code (§3.17)                                                                               |
| C3  | `docs/cli-workspaces.md:266` promises one NATS warning per string literal                                                                 | Docs right                                   | Code (§3.18)                                                                               |
| C4  | `docs/upgrading.md` ends an upgrade with `setu sync`, which breaks a 0.10.0 project, and its line 3147 says `.routes.ts` files stay wired | Code changes, and both steps are corrected   | `docs/upgrading.md`                                                                        |
| C5  | `docs/cli-check.md:251-265` omits the delegating-config shapes                                                                            | Document them                                | `docs/cli-check.md`                                                                        |
| C6  | The 0.14.0 CHANGELOG line says an adopted member reads its transport module                                                               | False; a released line is not rewritten      | The 0.15.0 line states what `adopt` does                                                   |
| C7  | `docs/cli.md:170` lists the commands that take the project lock                                                                           | The list grows                               | `docs/cli.md`                                                                              |
| C8  | `docs/cli-add.md:170,193,254` and the zero-config list, tied to `PUBLIC_API.md` by `zero-config-docs.test.ts`                             | Follow §3.15                                 | `docs/cli-add.md`, `PUBLIC_API.md`                                                         |
| C9  | `docs/cli-check.md:82,271`, `docs/upgrading.md:2306` and the `setu-check` skill describe W005 for a functional service                    | Follow §3.14                                 | Those files                                                                                |
| C10 | `docs/upgrading.md:994` names `~4.153.0` as the Wrangler pin                                                                              | A new upgrade step; the released step stays  | `docs/upgrading.md`                                                                        |
| C11 | ROADMAP "Milestone 152d" lists `full-stack-starter`                                                                                       | No row needs a change there                  | `ROADMAP.md`                                                                               |
| C12 | `docs/cli-agents.md`, "When the CLI reminds you", and `PUBLIC_API.md:14083` say no other command rewrites the brief                       | D6 reverses it                               | `docs/cli-agents.md` (the whole section), `PUBLIC_API.md`, one step in `docs/upgrading.md` |

## 3. Design decisions

Each row's failing test is in §0.1; §6 maps every source file to its test file.

### 3.1 V14-134 — names that collide with a template's own identifiers (D1)

- **Decision:** the name derived from the argument and every export stay as they are, because other
  files import them. The template's own side gives way, per case:
  - an import the generated file makes takes a local alias (`Form as RouterForm`, and in a module
    index the module's own `requestService as requestModuleService`, so `registersService` in
    `utils/module-switch.ts` still finds its call);
  - a constant the file declares for itself (`createBody`, `updateBody`, `listQuery`, `params`)
    takes the suffix `Schema`, only when it collides;
  - a global the file uses is written as `globalThis.<Name>` when the module declares that name;
  - a page that imports a type and a token of one spelling (`x`, `v2`) aliases the type.
- **Guard:** `utils/template-identifiers.ts` compares each file's imported and top-level declared
  names over the `@babel/parser` tree and stops before the first write on a duplicate. Parsing alone
  is no guard: Babel accepts an import beside a `const` of the same name. It finds duplicates only;
  a shadowed global (`partial`, `promise`) is caught by the compiler sweep below.
- **Files:** also `seams/modules.ts`, whose index `sync` re-renders and `check` compares.
- **Why:** `form`, `card`, `query` and `request` are ordinary nouns.
- **Test home:** the sweep takes its nouns from every identifier in the output of all styles and
  runs the TypeScript compiler on the result; `sync` then `check` is clean for a module named
  `request`.

### 3.2 V14-138, V14-140, V14-141, V14-144 — what `adopt` moves and records (D2)

- **Decision:** at adoption no existing file is the workspace's own, so none is replaced.
  - `docker/` moves whole to `apps/<name>/docker/`, because the Compose file mounts its siblings.
    These move too: `Dockerfile`, `.dockerignore`, `.env.test`, `main.dev.ts`, `public/`,
    `drizzle.config.ts`, `drizzle/`, `prisma.config.ts`, `prisma/`, `components.json`,
    `.setu-ts/check.json` and the recorded credentials file.
  - Any other existing file at a path the workspace writes (`k8s/*`) is a collision: `adopt` refuses
    before the first move and names it, through the refusal it already has. The credentials file is
    `config/credentials.json`, or the `credentialsFile.path` literal in `setu.config.ts` when the
    option is written once and the nearest call around it is of a `@setu-ts` import; anything else
    is printed as a step. `ADOPTED_DIRECTORIES` gains `docker`, `public`, `drizzle`, `prisma` and
    the credentials folder, not `.setu-ts`, which holds the write lock.
  - The new entries follow `setu.config.ts` in the list. While the configuration is at the root a
    re-run finds every fact there too; once it has moved, a re-run takes today's path.
  - An unedited generated `main.dev.ts` is rendered again for the member with an allocated
    `devtoolPort`, as `generate app --devtool` does. An edited one moves unchanged: the literal port
    it binds is recorded when it is free, else no port, and the lines to change are printed.
  - `adopt` lists the top-level entries it leaves at the root, so a missed one is visible.
    `AGENTS.md` stays there, and the output names `setu agents`.
- **Compose name:** the moved file keeps its name, and with it its containers and volumes. When that
  name equals the workspace's, the manifest records `<name>-workspace` instead. A member whose
  folder name equals the workspace's gets `<workspace>-<member>` in any Compose file `add` creates
  there later, so the clash cannot come back.
- **`.dockerignore`:** Docker reads only the root file, which `sync` renders. The lines the project
  added are recorded as `deploy.dockerignore` in the member's manifest entry and rendered under
  `apps/<name>/`.
  - A line, trimmed of spaces and `\r`, is the project's unless it is blank, a comment, `.` in any
    spelling (Docker ignores it, but not once it has the member's prefix), a line some released
    `renderDockerignore` wrote (`!**/.env.example` included), or a dotenv file recorded in
    `envFilePaths`. Lines `add` appended, such as the SQLite file, are the project's.
  - A leading `/` is removed when recording, as `utils/env-planning.ts` reads it, and the line
    passes the validator the manifest reader uses.
  - A `libs/` folder of the project's own stays at the root: npm resolves it there as shared
    packages, and every member's image copies it. So each rule that can match inside it is also
    recorded, relative to `libs/`, in the manifest's top-level `libsDockerignore` and rendered as
    `libs/<rule>` (audit finding F1, option A). `workspace/libs-ignore.ts` rewrites a rule by
    Docker's matching: a first segment that is a pattern, `**` at any depth, and a leading `**`
    before plain text, which means "ends with". A leading `**` before plain text means "ends with"
    only at the start of a rule, so `**.key` is rendered as `**/*.key` after `apps/<name>/` or
    `libs/`. Both rewrites were compared with `docker build` on 67 chosen and about 2,200 random
    rules. A rule that leaves nothing in the folder is kept, with a note, because a library added
    later would be left out too. A rule whose rewrite the manifest reader would refuse, or a rule
    with a wildcard, a set or a backslash whose syntax changes meaning under a prefix (`^` outside a
    set; an empty set or one with a slash, a backslash or a class; a backslash before a slash, a
    star, or a letter or digit other than `d`, `s`, `w`; a `|`, `{` or `}`), refuses the adoption
    before the first move. So does a rule over 4,096 characters, more than 64 KiB of rules for
    `libs/` in all, and a linked `libs/` when the project has rules of its own. A project whose own
    file leaves `.env.example` out keeps it out.
  - A negated line of the project's own refuses the whole adoption before the first move and names
    the line: rendered at the root it could copy a secret into an image, and left out it would empty
    the image of a project that lists what to keep.
- **Broker:** the manifest records the broker the one `MessagingPlugin` call, or the starter's
  `messaging` and `queue` options, names in a literal, mapped back through the broker table
  (`redis-streams` is `redis`), with `redisClient` when the project uses node-redis. A conditional,
  a second call or no literal records `memory`, and the output says so. A printed transport line is
  left out, with the reason, when it would move that capability to another backend: a queue on a
  different backend, or a real broker recorded as `memory`. A literal URL is recorded as `brokerUrl`
  where the broker has one, the options the printed line would drop are named, and the printed
  import lists only the printed symbols. For Service Bus the output names both topic files.
  - Only an address that is a scheme, host, port and path, or a list of those, is recorded (F2,
    option A). Anything else may be a credential, so the run names the variable to set and does not
    print the address. An allowed shape is stated rather than a list of credential names.
- **Credentials file:** one configured under a `.git`, `.setu-ts` or `node_modules` folder, at any
  depth and in any letter case, or that is itself a folder, is not added to the files that move, so
  it stays unless a folder around it moves, with a printed step (F3, option A).
- **Runtime:** `detectProjectRuntime` keeps its order; the start-script check is its last step
  before Node.
- **Dry run:** it checks every destination inside `apps/<name>`.
- **Why:** the project keeps its services, volumes and image exclusions.

### 3.3 V14-100 — a fresh clone's test secret (D3)

- **Decision:** a scaffold that declares a secret, `add auth`, `add session` and `--signed-values`
  write a committed `.env.test` with a value per secret, `test-only-` plus a random part, so a
  copied one is recognisable. Node and Deno test scripts name the file after `.env`; Bun loads it by
  itself. The Workers `test/support/server.ts` parses it with `node:util`'s `parseEnv`, from a path
  resolved against `import.meta.url`, tolerates its absence, and passes it as the harness's
  `secrets`.
- **Rules:**
  - `--dotenv` refuses a path whose last segment is `.env.test` in any letter case, at the flag's
    callers (`new.ts`, `app.ts`) and not in `readEnvFilePath`, which also reads configurations. When
    a configuration already names such a file, `add` writes no test file and says why.
  - The file is the CLI's when it carries the CLI's header. Such a file gains the variables it
    lacks; an existing assignment is never changed. Any other `.env.test` is never changed or
    un-ignored: the variable and the step are printed.
  - A file being created gets every signing secret the project's dotenv example names
    (`SESSION_SECRET`, `JWT_SECRET`, `SIGNING_SECRET`), so `add auth` on an earlier full-stack
    project covers its session too.
  - The anchored line `!/.env.test` goes into the project's own `.gitignore`: unanchored, it would
    also un-ignore `config/.env.test`. `utils/env-planning.ts` learns that it cannot match `.env`.
    Only the run that creates the file writes the line; a later `add` never puts a removed one back.
    `adopt` writes it into the member's `.gitignore` only when the root's still has it, the file
    carries the header and no configuration names the file. Otherwise the moved file stays ignored,
    and one the configuration names keeps today's `/<name>` line.
  - `SIGNING_SECRET` differs from `JWT_SECRET` inside the file too.
  - `SETU_CREDENTIALS_KEY` is never written there: it opens a committed file.
  - No write goes through a linked `.env.test`; the writer's existing refusal covers it.
    `workspace deploy` refuses a value that starts with `test-only-`.
  - The value line carries `gitleaks:allow`, that scanner's documented marker.
- **Existing projects:** `test/support/server.ts` is CLI-managed, so the next generator run brings
  the read; `add auth` and `add session` rewrite it when it equals a known rendering. They add the
  script flag only to a generated test script and print it otherwise. A second `add` run adds only
  the missing test parts. The upgrade guide has the step for a project that runs no `add`. A Deno
  project without a dotenv file gets the file and the flag too.
- **Out of reach:** Bun with `NODE_ENV=test`, and `wrangler dev --env test`, load the file outside
  the test scripts. `start` sets `production`, so it does not.
- **Why:** a clone's tests pass, and a production start without a real secret still refuses.

### 3.4 V14-79, V14-90 — `sync` never drops or invents a registration (D4)

- **Decision:** two hold reasons, each with its own id, remedy and test.
  - `setu.E021`: a barrel registers a file with the retired suffix `.routes.ts` that still exists.
    It applies to the module barrels (`planBarrel`) and the flat ones (`heldSeamBarrels`), in both
    styles. Remedy: rename the file to `.controller.ts`; when that file exists too, move its routes
    there.
  - `setu.E022`: in a class-based project, `<m>.module.ts` exists while the unmarked
    `src/modules/<m>/index.ts` lacks the registrar the aggregate imports. It is found whether or not
    the aggregate already imports it. Remedy: delete that index and run `setu sync`; code that
    imported its re-exports imports the files instead. A functional helper folder is not affected.
- **Effect:** `sync` leaves a held barrel alone, writes the others, exits 1 and prints the remedy.
  `g module`, `g controller`, `g route`, `g sse` and `add view` refuse before they write anything,
  exit 1 and print it: exiting 1 after a write would make the re-run stop at existing files. The
  switch a first `g module` makes (`utils/module-switch.ts`) removes the flat barrel, so it refuses
  before its first move when that barrel meets the E021 condition.
- **Unchanged:** a hold for an unreadable path still writes the artifact, leaves the barrel alone
  and exits 0, as `module-barrel-hold.test.ts` pins. E003, E009 and W005 are not reported for a file
  E021 or E022 names.
- **Why:** a silent 404 is worse than a refused sync.

### 3.5 V14-129 — `--flag=true` on a boolean flag (D5)

- **Decision:** a value on a boolean flag is a usage error, exit 2:
  `Option --dry-run takes no value; write the flag alone.` The dispatcher checks it beside the
  missing-value check, after the unknown-option check, so a misspelt flag keeps its suggestion. The
  separate refusals in `check` and `add` are deleted. `--dry-run=` with nothing after it stays
  `true`.
- **Why:** three flags already work this way, and `--devtool=false` can never switch the devtool on.

### 3.6 V12-125 — a stale agent brief (D6)

- **Decision:** option A, confirmed by the user on 2026-12-25; it is built last and in a commit of
  its own.
- **What runs it:** `add` (`add view` and `add grpc` included), `generate`, `generate app`,
  `generate library`, `sync`, `devtool enable`, `workspace broker`, `workspace rpc` and
  `workspace ports --reallocate`. They rewrite the marked section of an `AGENTS.md` that already has
  one; in a workspace, the root's and the members'.
- **Creating a file:** only `generate app` does, for the new member, when the root's file has the
  section: the root's section points at it. Nothing adds a section to a file without one.
- **Only a section it made stale:** the command compares each section through `collectBriefStates`
  before its first write.
  - `current`: rewritten when the command changes its text.
  - `stamped` (only the version differs): rewritten only when more than the stamp changes, so an
    upgrade does not touch every member's file.
  - `stale`: a hand edit, a manifest edited by hand, or an older CLI's text. It is left alone and
    gets the reminder wherever the command prints it today: not on a dry run, nor for a `sync` that
    wrote nothing.
  - A file that is missing or has no section is skipped before the comparison, without a reminder.
- **One write:** the sections are rendered from the planned files through `plannedFileSystem` and
  join the command's own `writeFiles` call after formatting. One rollback covers both, each package
  of a batch refreshes its own change, no formatter touches text outside the markers, and
  `--dry-run` lists what the real run writes.
- **Shared with `agents`:** planning and rendering only. State and refusals are decided per file,
  and no missing-card line is printed.
- **Refusals:** malformed markers, a linked or read-only file, a member that cannot be read, or a
  workspace another user owns leave that file alone, keep the command's own exit code and print the
  reminder with the reason, where a reminder is printed. A dry run asks the real file system for
  ownership and writability, which the planned view does not carry.
- **Visible:** the usual `updated <path>` line. A command that changes nothing in a current section
  prints nothing about it.
- **The reminder** that remains names `--dir` whenever the command had one, `add`, `sync` and
  `devtool` included. W008 stays a warning (M143k D7).
- **Docs:** C12, with the rule above and the way to undo it (`git restore AGENTS.md`).
- **Why:** the command that made the section stale can fix it, and says so in the same output.

### 3.7 V13-153, V14-142 — an adopted member's configuration (D7)

- **Decision:** `adopt` still edits no `setu.config.ts` (M143d OD1 B). It also prints the discovery
  line as a replacement of the template's static-map call, since a second registration throws at
  start; a full-stack member gets the `serviceDiscovery` option, in place of its own
  `ServiceDiscoveryPlugin` call when that registers the empty map; and a plugin-list project without
  such a call gets no discovery line.
- **Check:** `setu.W009` warns in a workspace member while its configuration imports nothing from
  the transport module, or still registers the template's literal static map. A member with its own
  provider, and every freshly generated member, gets no warning, and neither does a configuration
  the reader cannot classify (undecidable, re-exported or delegated `createApp`), whether or not
  W001 is printed, or one that calls no application or starter factory, such as the fixture of
  `check-command.test.ts:83`. The upgrade guide has a step for members older than the transport
  module, which `check --strict` now fails.
- **Limit:** `workspace broker` and `workspace rpc` keep refusing until the lines are pasted.
- **Why:** the gap stays visible after the terminal scrolls away.

### 3.8 V14-136, V14-103, V14-137 — formatted output (D8)

- **Decision:** on a Deno project each planned `ts`, `tsx`, `json` and `md` file goes through
  `deno fmt --ext <ext> -`.
  - With a `deno.json` or `deno.jsonc` on disk in the project or its workspace, it runs there.
  - Without one (`new`), it runs in the nearest existing folder with `--no-config` and the options
    the scaffold's own `deno.json` declares. A parent `.editorconfig` still applies, as it does to
    the project's own `deno fmt --check`, so the two agree.
  - A missing `deno`, a non-zero exit or a 30 s limit keeps the file as rendered and prints one
    line. The working directory is checked first, so it cannot read as a missing `deno`. Ctrl-C ends
    it.
  - `main.dev.ts` is left out: `devtool enable` recognises it byte for byte.
- **Wiring:** `formatForTarget` receives the command runner and the interrupt signal from the
  command's dependencies, in every caller (`new`, `add`, `add view`, `sync`, `adopt`, `generate`,
  `library`, `workspace`, `client`). Without a runner, as in a unit test with a fake file system,
  the file keeps its layout and nothing is printed.
- **Developer files:** a moved controller, a rewritten importer and `setu.config.ts` are formatted,
  on every runtime, only when the original already matched its formatter. `add`'s two paths that
  format each edited configuration change with it.
- **Limit:** without `deno` on `PATH`, V14-103's file keeps its layout and the printed line says so.
- **Why:** the project's own formatter is the only one that always agrees with its check.

### 3.9 V14-122 — idempotency on full-stack (D9)

- **Decision:** `add idempotency` writes `app.register(IdempotencyPlugin(...))` after the factory.
  The arguments are the plugin-list form, reading `process.env`; the node-redis client brings its
  helper import and file; the agent-runs store combines as today; Workers keeps its note.
- **Re-runs:** the readers behind the bare-call upgrade, the option merge and "already passes these
  options" recognise the async full-stack factory too, normalised as `withRegistration` does it,
  while `factoryScope` stays as it is because the devtool relies on its refusal, so
  `add idempotency` and then `--store redis` works as on REST. The text "do not put it after the
  factory" is deleted.
- **Why:** it is the form that works today and needs no new starter dependency.

### 3.10 V13-270 — generators for a subscription and a responder (D10)

- **Decision:** `setu g subscription <name>` and `setu g responder <name>`, topic `app.<name>.v1`.
  Both are app-wide like `g job` and refuse `--module`.
- **Queue:** `<service>.<name>` for a subscription and `<service>.<name>.rpc` for a responder. The
  service is the workspace member's name, else the `package.json` or `deno.json` name without its
  scope, else the project folder's name (a standalone Deno project has no package name). Replicas of
  one service share the work, and the two kinds never share a queue, which RabbitMQ would let
  compete and NATS would refuse at start. Two services each receive every event, except on Workers,
  where a Cloudflare queue has one consumer; the generated text says that only for the other
  brokers.
- **Legal on every broker:** one helper builds the queue name. A character outside letters, digits,
  `.`, `-` and `_` becomes `-`. A service part that starts with something other than a letter, or
  with `goog`, or is `amq`, gets the prefix `svc-` (Pub/Sub, RabbitMQ). A name over 50 characters is
  shortened, the service part first (Service Bus). A short hash of the full name is added whenever a
  character was replaced or the name was shortened, so two services never become one.
  `g subscription dead` is refused with the reason: RabbitMQ reserves queue names that end in
  `.dead`.
- **Class-based:** an ingress class with `@Subscribe` or `@Respond` in the existing ingress barrel.
  It never gets the functional barrel, or each message would arrive twice.
- **Functional:** `src/messaging/<name>.subscription.ts` exports the payload type and
  `register<Name>Subscription(broker, services)`; `<name>.responder.ts` exports the request and
  reply types and `register<Name>Responder(broker, services)`. They call `broker.subscribe<Payload>`
  and `broker.respond<Request, Reply>`; `services` is the registry, as other generated factories
  receive it.
- **Barrel:** the managed `src/messaging/index.ts` exports `messageHandlers()`, a plugin named
  `message-handlers` that provides nothing, depends on `CAPABILITIES.MESSAGING` and calls each
  function in `onInit`, where the decorated form registers. The broker's own `onClose` ends them.
  `g plugin message-handlers` is refused (§3.16).
- **Ownership:** the CLI had no messaging generator before, so a project may hold its own
  `src/messaging/index.ts`. The barrel is the CLI's only while it is absent or starts with its
  marker line (`ownedMarker`, as for module indexes). Otherwise `sync` leaves it alone, `check`
  neither compares it nor calls it unwired, and both generators refuse before writing and name the
  file, in their own words rather than the test-support text `generate.ts` prints for other markers.
- **Gate:** the project has messaging when `messaging-plugin` is installed, when it is full-stack,
  whose starter always registers it, or when its `CloudflarePlugin` call has a `messaging` option.
  On Workers the installed package alone does not count, because `add messaging` registers nothing
  there, and a configuration that cannot be read is refused as unreadable. The seam's condition
  becomes a function of the installed packages and the read configuration, and is false in a
  class-based project, so `setu check` reports an unwired barrel in every shape below. The agent
  brief's schematic and seam lists use the same condition, and leave out `src/messaging/` when the
  barrel is not the CLI's.

| Project shape                                                                  | Accepted                               | Written                                                                          | Printed                                           |
| ------------------------------------------------------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------- |
| Microservice, generated by this release, workspace member and Workers included | yes                                    | File and barrel; the template already has `messageHandlers()` in its plugin list | —                                                 |
| Any other plugin-list configuration with `messaging-plugin`                    | yes                                    | File and barrel                                                                  | The import and `messageHandlers(),` for the list  |
| Full-stack                                                                     | yes                                    | File and barrel                                                                  | The import and `app.register(messageHandlers());` |
| Any other Workers project with `messaging` on `CloudflarePlugin`               | yes; a responder needs `messaging.rpc` | File and barrel                                                                  | The import and the plugin-list line               |
| Class-based                                                                    | yes                                    | The ingress class                                                                | —                                                 |
| No messaging                                                                   | no                                     | —                                                                                | `setu add messaging`                              |

- **Workers responder:** without `messaging.rpc` the broker refuses to register one and the
  application would not start, so the command refuses and names the option.
- **Broker options stay untouched**, so `new --broker`, `workspace broker` and the member's
  transport module keep rewriting `MessagingPlugin` as today.
- **Service Bus**, emulator or Azure, creates no subscriptions, so the output names the topic
  (`app.<name>.v1`, or `rr.req.app.<name>.v1` for a responder) and the subscription, the queue name,
  to create. On Pub/Sub it names the topic, because that broker creates only the subscription. The
  transport note and the README text that name only `messaging-consumers` change too.
- **M152b:** its type parameter on `SubscriptionDefinition` serves declarative `subscriptions`; this
  generator does not use that type, so neither branch waits for the other.
- **Test home:** both kinds with one name type-check and carry different queues; two members on one
  topic each receive the message; one `check` case per row of the table.
- **Why:** one form for every shape, a payload type without a cast, and wiring `check` can verify.

### 3.11 V14-12 — the mail sender (D11)

- **Decision:** all four arms (`log`, `smtp`, `sendgrid`, `ses`), written or printed, carry
  `defaults: { from }` read from `MAIL_FROM`, falling back to `no-reply@example.com`. `MAIL_FROM`
  joins the dotenv file and its example, for SES as well; on Workers it is printed as a var. The
  output says to replace it before production.
- **Re-runs:** the exact log call this CLI writes, the exact log arm on full-stack, and the bare
  `MailPlugin()` of an earlier release, count as the CLI's own, so `add mail --provider smtp` still
  upgrades them. Any other call without a sender is left alone and the line is printed.
- **Tests offline:** every printed override carries a sender too, because it replaces the one above.
- **Why:** account mail, and a notification that names no `from`, have no other sender.

### 3.12 V14-120 — SES and the project's tests (D12)

- **Decision:** when the SES call is written, `add mail` prints the credentials it needs and the
  `test/support/app.ts` override that keeps tests offline, as the SMTP arm does. Full-stack has that
  file and gets the same override. Workers tests boot the real Worker, so none is printed there.
- **Why:** `test/support/app.ts` belongs to the application, and setu never overwrites it.

### 3.13 V14-118 — one module calling another (D13)

- **Decision:** the brief (`src/agents/render.ts`) and `docs/cli-generate.md` state one rule per
  style: call the other module through its service, never its store. Full-stack:
  `resolveRequestService(ctx, TOKEN)` inside the service factory. Class-based:
  `@Inject('<name>-service')`. REST functional: import the function the other module's
  `<name>.service.ts` exports, because that style registers no token. Two modules must not resolve
  each other in their factories; the shared part moves to a third.
- **Why:** the other module keeps its rules, and its request scope where it has one.

### 3.14 V14-101 — W005 for a hand-written service (D14)

- **Decision:** a service file that does not export the generated symbol gets no finding, because
  the functional services barrel registers nothing. A project that silenced W005 for such a file now
  gets W004 for the unused entry; the upgrade guide says to delete it.
- **Why:** the warning describes no defect.

### 3.15 What `add` writes (V14-119, V14-121, V14-130, V13-176, V14-116, V14-34, V14-123, V14-151, V12-82, V14-2)

| Package         | Call written                                                                                                                 | Not written when                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `http-security` | `HttpSecurityPlugin({ requestSize: { maxBodySize: 1_048_576 } })`, as the templates                                          | Registered already; a starter has it                               |
| `config`        | `ConfigPlugin({ envFilePath: '.env', envFileOptional: true })`; `ConfigPlugin()` on Workers                                  | As above                                                           |
| `exceptions`    | `app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' })`, by its own writer (below) | `errorHandler` is referenced; a starter adds it                    |
| `session`       | `SessionPlugin()`; full-stack has it                                                                                         | No usable `SESSION_SECRET`, the gate `auth` uses, Workers included |
| `di`            | `DiPlugin()`; `di: {}` on full-stack                                                                                         | Registered already                                                 |
| `feature-flags` | `FeatureFlagsPlugin({ provider: 'memory' })`; `featureFlags: { provider: 'memory' }` on full-stack                           | Registered already                                                 |

- **`exceptions` writer:** §3.9's needs the full-stack factory, which never needs this line. This
  one inserts before the single `registerGeneratedRoutes(` or `registerModules(` statement of a
  recognised `createApp` and adds the import; any other shape gets the line printed.
- **`config` on Deno:** a denied read of `.env` looks like a missing file, and the minimal
  template's start tasks have no `--allow-read`. `add config` adds the flag to `start`, `start:dev`,
  `start:debug` and, in a devtool project, `dev`, where each equals a generated one, else prints it.
  The secret gate for `auth` and `session` also requires that `start` can read the file through
  `--allow-read`, `-A` or an env-file flag that names it; a project without a `start` task keeps
  today's behaviour.
- **`check`:** W006 covers none of the three. Applications use `corsMiddleware`, `loadConfig` and
  the error classes without the plugin, as those packages document.
- **Memory vector store (D15):** `add vector-store --dimensions <n>` writes the memory call with
  that length. Without the option the call stays printed, because the length belongs to the
  application's embedding model (M135 §3.13), and the output and `add --help` name the option. It is
  refused with another adapter inside `addOne`, so the question then offers only `memory`. On
  Workers the option is refused: that store is lost between requests.
- **Backplane:** `topic: 'app.realtime'` for the messaging arm. An existing call without a topic is
  named only when the broker is NATS.
- **`add database`:** without `--type`, a `drizzle.config.ts` or `prisma.config.ts`, or
  `drizzle-kit`, `prisma` or `@prisma/client` in the manifest, selects that arm and is listed first
  at the question. `drizzle-orm` alone selects nothing: pgvector installs it.
  - The arm is resolved once in `runAddCommand`, after the questions and before any reader, so the
    dialect check, the Compose backings, the install line and a batch all see it.
  - Both tools present and no `--type`: exit 1, naming the traces found and saying to remove one,
    because `otherSchemaToolRefusal` refuses each choice. "Both" uses that function's own traces, so
    `@prisma/client` beside Drizzle's tool selects Drizzle. An explicit `--type memory` wins.
  - On Workers the D1 guidance stays.
  - A kept dialect the CLI does not scaffold (`mysql`) keeps its documented exit 1 with nothing
    written; the message now carries the hand registration.
- **`add static` on Workers** refuses and names Workers assets, in `docs/cli-add.md` and the brief
  too.
- **Telemetry preload:** covers every declared driver and Drizzle's PostgreSQL driver. Every text an
  earlier release wrote, with no driver or one, stays recognised as the CLI's own.
- **Broker guidance** names every variable `brokerEnvVariables` lists, Pub/Sub's emulator host and
  Service Bus's administration string included. The README names a file only when it exists.
- **An unreadable `setu.config.ts`** stops `add` before any write, for several packages too. A
  missing one continues. The later unread branch in `add.ts` is deleted, and the test that pinned
  exit 0 changes.
- **`drizzle.config.ts`** reads the URL in a getter under `dbCredentials` that throws an error
  naming `DATABASE_URL`, so `generate` and `check` still run without it and the dialect stays
  readable.
- **Wrangler** moves to `~4.172.1` in every place that pins it (§5), and
  `WORKERS_COMPATIBILITY_DATE` moves to the date its workerd bundles, `2026-12-07` (D16). The
  accepted advisory `GHSA-37g9-w4hg-h9qr` leaves the allow list, and the comments that explain the
  old pin change. The five `cloudflare-plugin` fixtures move to the same date, so its Durable
  Object, queue and realtime suites prove it. `enable_request_signal` leaves the scaffolds and the
  fixtures: it is the default from 2026-11-17, and Wrangler warns when a later date and the flag are
  both set (found while building; the plan first kept it). `@cloudflare/workers-types` is unchanged.
- **Why:** the existing rule, "write every complete call", applied to the packages it missed.

### 3.16 What `generate` and `check` accept (V14-135, V14-150, V14-84)

- **`g plugin`** refuses a name that an installed package, or a starter's own plugin, already uses
  as a plugin name or a provided capability; `runtime` always counts. A second table in
  `utils/plugin-claims.ts` holds them, `message-handlers` included. A name or capability that
  depends on an option or a starter arm counts whether or not it is set, since adding the arm later
  would stop the application; the refusal says so. `test/plugin-claims-gate.test.ts` reads each
  plugin's source, resolving its name constant and `CAPABILITIES` members, to keep the table
  complete.
- **W001** also covers a `createApp` that is an alias of an import
  (`export const createApp = build`, `export default build`) or a function whose returned value is
  the result of calling one, with `await` or not. An import from `@setu-ts/*` never counts:
  `return createRestApp({…})` and `return createApplication({…})` are ordinary configurations. The
  default-export form gets its own text, because plugin commands load only an export named
  `createApp`. When that function also registers plugins, the findings that rest on something being
  absent (E006, W006) are left out and the ones about what is there stay.
- **`dev.ts`** passes `assetsDir: './public/assets'` to the React Router plugin, whose existing
  public-file stage then serves `public/`. `apps/full-stack/dev.ts` and `docs/react-router-dev.md`
  change with it, and so does the parameter type of the generated `createApp`, which gains
  `'assetsDir'`: without it the project fails its own type-check. The upgrade guide shows both
  edits. Every earlier rendering, 0.14's included, stays recognised. `adopt` replaces an unedited
  `dev.ts` but edits no configuration, so it writes the `assetsDir` line only when the file it
  replaces had it, and otherwise prints the two edits.
- **Why:** each matches a rule the CLI already applies next door.

### 3.17 Interrupted, concurrent and broken surroundings (V14-128, V14-132, V14-146, V14-147, V14-149, V14-152)

- **Closed terminal:** an `error` from the prompt's input or output, thrown or emitted, aborts the
  run with the reason `SIGHUP`, through a callback beside `onInterrupt`. The command rolls back,
  releases its lock and exits 129, at list questions and at the typed one (`terminal-line.ts`). The
  end of a terminal's input counts the same way, because a closed terminal reaches a typed question
  as that and not as an error; Ctrl-D arrives there as a key and stays 130. The abort acts once: a
  second event would make `runMain` exit before the lock is released. A pipe that ends keeps today's
  behaviour.
- **`new` questions:** each question's choices are filtered through the refusals in `new.ts`, in a
  form that prints nothing. When the usual default is refused, the first allowed choice is the
  default. A flag that leaves no choice is refused before the first question.
- **Lock:** `adopt`, `agents`, `client`, `devtool enable`, `workspace broker`, `workspace rpc` and
  `workspace ports` take the project lock and, with `new` and `new --example`, receive
  `isProcessAlive`. A dry run, `--check` and `--help` take no lock and write nothing. `broker`,
  `rpc` and `agents` take it in their wrapper, because `add grpc` and `new --agents` call the shared
  body while they hold it.
- **`new` and `new --example`** hold `withProjectLock` on the target, whether or not it existed:
  refuse a non-empty folder, take the lock, check again that only `.git` and the lock are there,
  then write. A held lock is named before the "not empty" refusal, with the lock's own text for a
  dead owner. The run removes the lock, an empty `.setu-ts/`, and on failure the folders it created.
  A dry run creates nothing. `--agents` writes inside the claim.
- **Write errors:** the batch writer attaches the target path when the error has none, and one
  helper in `utils/filesystem-errors.ts` prints it at every site.
- **Deleted working directory:** `bin.ts` checks it before it loads the commands, prints one
  sentence and exits 1. The check sits beside `nodeFloorRefusal`, and `packages/create/src/bin.ts`,
  which loads the same modules, uses it too. Deno refuses such a folder itself.
- **Why:** each is documented behaviour the code misses.

### 3.18 Workspace commands (V14-139, V14-143, V14-145, V14-148, V13-16)

- **`generate app --depends-on`** always registers discovery, through an input of its own to
  `withDiscoveryMap` in `workspace/member-host.ts`; the gRPC targets feed the transport module and
  stay separate. A workspace from an earlier release keeps today's refusal and its printed lines.
- **NATS warning:** the reader skips a balanced type-argument list, nested generics and function
  types included, before the `(`.
- **`sync`** reconciles members before the per-member pass, so a missing member stops the whole run,
  dry run included, with nothing written. `sync` inside one member is unaffected.
- **A wrong operation** prints every operation and keeps the `ports` usage line.
- **`deploy.healthcheck.timeout`** joins the manifest, default `3s`, with its siblings' spelling.
- **Why:** the commands must work on a workspace the CLI just wrote.

### 3.19 V14-22 — `llms.txt`

- **Decision:** `website/scripts/llms.mjs` lists the example walkthrough pages in their own section,
  placed after the guides, with each README's first heading and first paragraph, since those pages
  declare no description. HTML comments are skipped, lines joined and links made absolute with
  `absoluteSiteUrl`. `llms-full.txt` stays as it is.
- **Why:** the brief's Rule 0 sends agents to that file.

### 3.20 Three approved extras

Found while building, no register row; the user approved all three on 2026-12-25 ("Fix all seven",
then "Yes, include it" for Drizzle).

- **Prisma's install line** names `@prisma/client@7 @prisma/adapter-pg@7`, from `prismaSpec` in
  `commands/add-database.ts`, which reads the major the scripts pin (`CLIENT_RANGES.prisma`). The
  "App-owned clients" line and the `--dialect` refusals use it too.
- **Schema tools on Deno** (Drizzle, and the rest of Prisma's): nothing installs a tool there, so
  the printed `drizzle-kit generate` and `prisma generate` were "command not found", and no config
  file was written, without which neither tool migrates. `denoCommand` prints a `deno run` line at
  the pinned release line, and the config is now written on Deno as on Node and Bun. The Drizzle one
  is a plain object there, because `drizzle-kit` is no dependency of the project.
- **Which database:** Deno's `process.loadEnvFile` replaces variables that are already set, so the
  Deno config parses the dotenv files itself and fills only what is unset. The shell's
  `DATABASE_URL` wins there as it does on Node and Bun.
- **Kept configs and formatting:** the write grant names the `out` folder a kept config sets, and
  stays open when the folder cannot be read or holds a character other than an ASCII letter, a digit
  or `_./-`. A folder that is known, relative and inside the project joins `fmt.exclude`. Node and
  Bun put the default `drizzle/` in `.prettierignore`, as before.
- **Left as it is:** drizzle-kit loads `./.env` itself before it reads the config, on every runtime,
  so with several dotenv files that one wins; `docs/cli-add.md` says so.
- **Permissions**, measured with prompts off: drizzle-kit needs
  `--allow-env --allow-read --allow-sys`, plus `--allow-write=drizzle` to generate and `--allow-net`
  (PostgreSQL) or `--allow-ffi` (SQLite) to migrate. Prisma downloads and starts a native engine, so
  it needs `--allow-run`, which contains nothing: its lines keep `-A`.
- **Output that closes early:** `nodeProcess` in `main.ts` listens for errors on stdout and stderr.
  It drops `EPIPE`, and `EIO` on a stream that is a terminal, because a closed window reports that
  one and the cancelled run must still end with 129. Any other error is thrown. When stdin is a
  terminal, stdout stays with `watchTerminal`, which as before drops every error and ends a question
  with 129. `npm create @setu-ts` shares the host, so it gains the same.
- **Left as it is:** `docker`, `kind` and `kubectl` write to the closed output themselves, so
  `workspace build` and `workspace deploy` can still fail; `docs/cli.md` says so.
- **Tests:** `test/e2e/deno-schema-tools-e2e.test.ts` runs the printed commands with the real tools;
  `closed-output-e2e.test.ts`, `terminal-close-e2e.test.ts`, `process-boundary.test.ts`,
  `add-database-default.test.ts`.

### 3.21 The workspace dev runner after a failure (added late)

Older code, found by CodeRabbit on this branch; the user approved fixing it here on 2026-12-25 ("A
for both"). It is no register row. Measured on the rendered `scripts/dev` with small services:

| Case                                                                 | Node and Bun today                   | Deno today    |
| -------------------------------------------------------------------- | ------------------------------------ | ------------- |
| A service exits 7 while a draining dependency still answers `/ready` | the dependent starts; exit 7         | stops, exit 7 |
| The awaited service exits 7 before it listens                        | waits 30 s, blames readiness; exit 1 | stops, exit 7 |
| A service exits 7; a sibling then dies of the runner's own `SIGTERM` | exit 1: the sibling's end replaces 7 | stops, exit 7 |

- **Decision:** the Node and Bun runner keeps one `failed` flag. The first non-zero exit sets it,
  records the exit code and calls `shutdown()`; later exits change nothing. `start()` returns when
  the flag is set, first of all and after each wait. `waitForReady` leaves its loop, and checks once
  more before it throws, because a service can fail during the last pause. No other `await` stands
  between those checks and `spawn`, so a third check before it adds nothing.
- **Limit:** the runner sees only a command that exits. A generated Node member runs `tsx watch`,
  which outlives a crash and restarts on an edit (measured), as `bun --watch` does after an uncaught
  error; there the runner waits as before, and names the service that crashed when a dependent waits
  for it. It does see full-stack members, a member running its devtool entry, custom commands, a
  killed command, and `process.exit` under Bun.
- **Exit code:** the first failed service's own code. A service ended by a signal has none, so the
  runner exits 1, as today.
- **Unchanged:** the dependency order, the 30-second limit and its message when nothing failed,
  Ctrl-C and `SIGTERM`, and a service that exits 0. The runner ends once the stopped services have
  ended. During a readiness wait the thrown timeout used to cut that short; now a service that
  ignores `SIGTERM` holds the runner until Ctrl-C, as it always did after startup.
- **A command that cannot start**, as when a member's folder is missing, has no exit event. Its
  `error` event takes the same path, with code 1; without a listener it ended the runner and left
  the started members running. On Deno `spawn` throws, which already stopped them.
- **Deno:** its handler already calls `Deno.exit` at once; a test proves it.
- **Closed terminal:** `SIGHUP` stops the services too and exits 129. Each has its own process group
  on Node and Bun, so the terminal's signal does not reach them (second audit, G6). A run under
  `nohup` therefore ends with the terminal as well.
- **Existing workspaces** keep their file, because no command rewrites it. The upgrade guide says to
  copy the new one from a fresh workspace of the same runtime, when members have `start:dev` (0.11).
- **Tests** in `test/e2e/dev-runner-e2e.test.ts`, on Node, Bun where installed, and Deno: the three
  cases above, Ctrl-C during a wait, a service that cannot start and one a signal ended. Services
  signal each other through files and none asserts a duration, so a slow machine cannot fail them.
  The drain in the first case ends by a time limit: a machine too slow for one probe in it could
  miss the old bug, never report a false one. The generated copy in `apps/grpc-workspace` and
  `test/fixtures/redis-develop-outputs.json` follow.

### 3.22 V14-178 — optional fields and `null` (D17, D18, added late)

- **Response (D17):** an optional `--fields` field is `.nullish()`. A store may leave an unset field
  out, as the in-memory service does, or answer `null`, as SQL does; both are 200. `.nullable()`
  alone would refuse the first, `.optional()` the second, each after the row is saved.
- **Request (D18):** the same schema serves create and update, so both accept `null`. In a PATCH it
  clears the field; a missing key leaves it alone. Required fields still refuse `null`.
- **Full-stack:** the types become `string | null`, and `parse` and `parsePatch` pass `null` on. A
  form cannot send `null`: an emptied input arrives as `''`. (`form.get()` answers `null` for an
  input the form does not have; the guide says how an edit action leaves that field alone.)
  `parsePatch` therefore reads a blank optional value as `null` too, while `parse` still leaves it
  out. The generated page only creates.
- **Payload interfaces** of `g job` and `g event-handler` keep `note?: string`: the caller builds
  them and nothing reads them back from a store.
- **Generated tests:** a module with an optional field gets one more case, which clears it with
  `null` and keeps it on a PATCH without it. It accepts a missing key too, so it still passes once
  the in-memory store is replaced.
- **The generated service's comment** about replacing the store needs no change: with the schema
  fixed, a repository row fits the record type.
- **Tests:** both module styles run on the real kernel over the generated store and over a
  `node:sqlite` table. The client boot case sends and reads a `null` through a generated client.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. Behaviour changes for CLI users ship in minor 0.15.0.

| Exported symbol | Kind | Consumer / real code path that READS it                               |
| --------------- | ---- | --------------------------------------------------------------------- |
| None (checked)  | —    | `packages/cli/src/index.ts` gains no export; the changes are internal |

### 4.1 Options — every option names its consumer

| Option                              | Consumer               | Behavior (per implementation)                                                                                                                                                                |
| ----------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy.healthcheck.timeout`        | `workspace/compose.ts` | The member's Compose healthcheck timeout; `3s` when absent; validated as a duration                                                                                                          |
| `deploy.dockerignore`               | `workspace/compose.ts` | Member-relative lines rendered into the root `.dockerignore` under `apps/<name>/`; a negation, `..`, a rule that names the member itself, an absolute path or a control character is refused |
| `libsDockerignore`                  | `workspace/compose.ts` | Lines relative to `libs/` rendered into the root `.dockerignore`; the same refusals as `deploy.dockerignore`                                                                                 |
| `add vector-store --dimensions <n>` | `commands/add.ts`      | A positive integer; writes the memory call; refused with another adapter and on Workers                                                                                                      |

New finding ids: `setu.E021`, `setu.E022`, `setu.W009`.

## 5. Implementation files

| File                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Purpose                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `src/cli.ts`, `src/flags.ts`, `src/commands/check.ts`, `src/commands/add.ts`, `src/constants.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | §3.5, §3.15 (`dimensions` in `VALUE_FLAGS`) |
| `src/bin.ts`, `src/main.ts`, `src/prompt.ts`, `src/terminal-keys.ts`, `src/terminal-line.ts`, `src/commands/new-interactive.ts`, `src/commands/new.ts`, `src/examples/new.ts`, `src/utils/new-target.ts`, `src/commands/devtool.ts`, `src/commands/agents.ts`, `src/commands/client.ts`, `src/utils/file-writer.ts`, `src/utils/filesystem-errors.ts`, `packages/create/src/bin.ts`                                                                                                                                                                                                                                                        | §3.17                                       |
| `src/utils/template-identifiers.ts` (new), `src/schematics/module-files.ts`, `src/schematics/module-full-stack.ts`, `src/seams/modules.ts`, `src/utils/fields.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | §3.1                                        |
| `src/schematics/subscription.ts` (new), `src/schematics/responder.ts` (new), `src/seams/messaging.ts` (new), `src/schematics/registry.ts`, `src/seams/registry.ts`, `src/templates/seam.ts`, `src/templates/microservice.ts`, `src/seams/seam-spec.ts`, `src/diagnostics/wiring.ts`, `src/diagnostics/diagnose.ts`, `src/diagnostics/render.ts`, `src/commands/generate.ts`, `src/diagnostics/managed-files.ts`, `src/diagnostics/config-ast.ts`, `src/commands/sync.ts`, `src/workspace/transport.ts`, `src/templates/project-files.ts`, `src/templates/style.ts`, `src/devtool/sources.ts`, `src/commands/add.ts`, `src/agents/facts.ts` | §3.10                                       |
| `src/commands/adopt.ts`, `src/workspace/adopt.ts`, `src/workspace/adopt-config.ts`, `src/workspace/libs-ignore.ts` (new), `src/workspace/runtime-profile.ts`, `src/workspace/compose.ts`, `src/workspace/manifest.ts`                                                                                                                                                                                                                                                                                                                                                                                                                      | §3.2                                        |
| `src/workspace/rewire.ts`, `src/diagnostics/wiring.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | §3.7, §3.18                                 |
| `src/workspace/dev-runner.ts`, `apps/grpc-workspace/scripts/dev.mjs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | §3.21                                       |
| `src/templates/env-test-file.ts` (new), `src/templates/env-file.ts`, `src/utils/env-planning.ts`, `src/templates/project-files.ts`, `src/templates/full-stack-build-files.ts`, `src/workspace/secrets.ts`, `src/schematics/test-harness.ts`, `src/commands/check.ts`                                                                                                                                                                                                                                                                                                                                                                       | §3.3, §3.15, §3.16                          |
| `src/diagnostics/barrel-hold.ts`, `src/diagnostics/managed-files.ts`, `src/diagnostics/diagnose.ts`, `src/diagnostics/ids.ts`, `src/diagnostics/render.ts`, `src/diagnostics/config-ast.ts`, `src/commands/sync.ts`, `src/utils/module-switch.ts`                                                                                                                                                                                                                                                                                                                                                                                          | §3.4, §3.7, §3.14, §3.16, §3.18             |
| `src/utils/deno-format.ts` (new), `src/utils/prettier-format.ts`, `src/commands/generate.ts`, `src/commands/library.ts`, `src/commands/workspace-ops.ts`, `src/client/generate.ts`, and the callers `new.ts`, `add.ts`, `sync.ts`, `adopt.ts`, `workspace.ts`                                                                                                                                                                                                                                                                                                                                                                              | §3.4, §3.8                                  |
| `src/commands/add.ts`, `src/commands/add-database.ts`, `src/utils/plugin-wirings.ts`, `src/templates/telemetry-preload.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | §3.9, §3.11, §3.12, §3.15                   |
| `src/utils/name-conflicts.ts`, `src/utils/plugin-claims.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | §3.16                                       |
| `src/workspace/member-host.ts`, `src/commands/workspace.ts`, `src/commands/app.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | §3.17, §3.18                                |
| `src/agents/render.ts`, `src/agents/not-installed.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | §3.13, §3.15                                |
| `src/agents/refresh.ts` (replaces `src/utils/agents-hint.ts`), `src/commands/agents.ts`, and the callers `add.ts`, `generate.ts`, `app.ts`, `library.ts`, `sync.ts`, `devtool.ts`, `workspace.ts`; `docs/cli-agents.md`, `PUBLIC_API.md`                                                                                                                                                                                                                                                                                                                                                                                                   | §3.6                                        |
| `skills/setu-check/SKILL.md`, `skills/setu-check/findings.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | The new ids, W005                           |
| `website/scripts/llms.mjs`, `apps/full-stack/dev.ts`, `apps/full-stack/setu.config.ts`, `src/templates/full-stack.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | §3.19, §3.16                                |
| Wrangler pin: `packages/cloudflare-plugin/package.json`, `packages/cloudflare-plugin/deno.json`, `apps/realtime-clients/package.json`, `apps/realtime-clients-decorators/package.json`, `apps/cloudflare/wrangler.toml`, `scripts/node-dependency-ranges.ts`, `pnpm-lock.yaml`, `test/deno-lane/deno.lock`, the five `packages/cloudflare-plugin/test/e2e/fixtures/**/wrangler.toml`, `pnpm-workspace.yaml`                                                                                                                                                                                                                                | §3.15                                       |
| `docs/cli.md`, `docs/cli-add.md`, `docs/cli-check.md`, `docs/cli-generate.md`, `docs/cli-workspaces.md`, `docs/deployment.md`, `docs/react-router-dev.md`, `docs/upgrading.md`, `PUBLIC_API.md`, `CHANGELOG.md`, `ROADMAP.md`, `CLAUDE.md`, `packages/cli/README.md`                                                                                                                                                                                                                                                                                                                                                                       | Per section and §2                          |

`cloudflare-plugin` also belongs to M152a and M152b; this branch changes only its Wrangler pin.

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

New test files are marked; the others exist and gain cases.

| Test file                                                                                                                                                                                                                                            | src covered                                                                                                                                                                                                          | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.test.ts`, `flags.test.ts`, `args.test.ts`, `check-command.test.ts`                                                                                                                                                                              | `cli.ts`, `flags.ts`, `check.ts`, `constants.ts`                                                                                                                                                                     | A value on every boolean flag of every command exits 2 and writes nothing; a misspelt flag keeps its suggestion                                                                                                                                                                                                                                                                                                       |
| `test/integration/module-optional-fields.test.ts` (new), `fields.test.ts`                                                                                                                                                                            | `utils/fields.ts`, `module-files.ts`, `module-full-stack.ts`, `test-harness.ts`: V14-178                                                                                                                             |
| `module-name-collisions.test.ts` (new)                                                                                                                                                                                                               | `template-identifiers.ts`, `module-files.ts`, `module-full-stack.ts`, `seams/modules.ts`                                                                                                                             | Every identifier of the output, used as a module name, type-checks with the compiler; a planted duplicate is refused; a module named `body-schema` gets no suffix                                                                                                                                                                                                                                                     |
| `ingress-schematics.test.ts`, `messaging-seam.test.ts` (new), `workspace/transport.test.ts`, `seams/seam-registry.test.ts`, `seam-wiring.test.ts`, `agents/gather-facts.test.ts`                                                                     | `subscription.ts`, `responder.ts`, `seams/messaging.ts`, both `registry.ts`, `seam.ts`, `microservice.ts`, `seam-spec.ts`, `workspace/transport.ts`, `templates/style.ts`, `devtool/sources.ts`, `agents/facts.ts`   | Each row of the §3.10 table; one delivery per message in both styles; both kinds with one name; two services on one topic; `--module` refused; a Workers responder without `messaging.rpc` refused; the queue name against every broker's rules, a standalone Deno project included; a hand-written `src/messaging/index.ts` keeps its bytes under `sync`, `check` and both generators                                |
| `adopt-command.test.ts`, `adopt-compose.test.ts` (new)                                                                                                                                                                                               | `commands/adopt.ts`, `workspace/adopt.ts`, `runtime-profile.ts`                                                                                                                                                      | Hand-written `docker/*` bytes survive, `k8s/*` refuses, the names differ, each broker and queue pair, the dry run equals the real run; a killed run re-run from each point of the list; an edited and an unedited `main.dev.ts`; full-stack brokers; `add mail` after adopting; a 0.14 full-stack project type-checks after adopting                                                                                  |
| `workspace/libs-ignore.test.ts` (new)                                                                                                                                                                                                                | `libs-ignore.ts`                                                                                                                                                                                                     | Every kind of rule, with the results `docker build` gave                                                                                                                                                                                                                                                                                                                                                              |
| `workspace/compose.test.ts`, `workspace-manifest.test.ts`                                                                                                                                                                                            | `compose.ts`, `manifest.ts`                                                                                                                                                                                          | `deploy.dockerignore` rendered and refused; the timeout; a leading slash, generated lines of earlier releases, an allow-list file                                                                                                                                                                                                                                                                                     |
| `env-test-file.test.ts` (new), `security-defaults.test.ts`, `workspace/secrets.test.ts`                                                                                                                                                              | `env-test-file.ts`, `env-file.ts`, `env-planning.ts`, `project-files.ts`, `full-stack-build-files.ts`, `secrets.ts`, `test-harness.ts`                                                                               | Every rule of §3.3, per runtime; `new` then `add auth`, `add auth` then `add session`, and a nested file that stays ignored                                                                                                                                                                                                                                                                                           |
| `module-barrel-hold.test.ts`, `sync-legacy-layout.test.ts` (new), `sync-command.test.ts`, `generate-module-switch.test.ts`                                                                                                                           | `barrel-hold.ts`, `managed-files.ts`, `sync.ts`, `generate.ts`, `module-switch.ts`                                                                                                                                   | Flat and module barrels in both styles keep their bytes; exit 1; the remedy; today's rewrite cases stay; a held generator writes nothing; the hold cases for unreadable paths stay                                                                                                                                                                                                                                    |
| `check-command.test.ts`, `check-member-wiring.test.ts` (new), `finding-ids.test.ts`, `test/finding-catalog.test.ts`, `check-wiring.test.ts`                                                                                                          | `diagnose.ts`, `ids.ts`, `render.ts`, `config-ast.ts`, `wiring.ts`, the skill                                                                                                                                        | Each id fires and stays silent; no W009 on any fresh member or a Consul member; every delegating shape; `return createRestApp({…})` keeps its E006 errors; an unreadable configuration gets no W009                                                                                                                                                                                                                   |
| `deno-format.test.ts` (new), `utils/prettier-format.test.ts`, `generate-module-placement.test.ts`, `library-command.test.ts`, `client-command.test.ts`                                                                                               | `deno-format.ts`, `prettier-format.ts`, `generate.ts` and every caller in §5                                                                                                                                         | Success, exit 1, time limit, missing binary, missing folder, interrupt; one guarded run of the real `deno`; an unformatted developer file keeps its bytes; without a runner nothing is printed; a parent `.editorconfig`                                                                                                                                                                                              |
| `add.test.ts`, `add-guidance.test.ts`, `add-backend-guidance.test.ts`, `add-choice-prompts.test.ts`, `starter-arm-wiring.test.ts`, `plugin-wirings.test.ts`, `zero-config-docs.test.ts`, `add-redis-arms.test.ts`, `starter-wiring-output.test.ts`   | `add.ts`, `plugin-wirings.ts`, `not-installed.ts`                                                                                                                                                                    | Each §3.15 call per template and runtime, written once, unchanged by a second run; the pinned printed forms updated; the log arm upgraded to SMTP on both shapes; idempotency re-runs; `add config` then `add auth` on minimal Deno, booted through `deno task start`; `corsMiddleware` and `loadConfig` alone get no W006; the same with `--devtool`: `dev` gains the flag and `devtool enable` then changes nothing |
| `add-database.test.ts`, `add-database-default.test.ts` (new), `add-database-tools.test.ts`, `add-backend-guidance.test.ts`                                                                                                                           | `add-database.ts`                                                                                                                                                                                                    | The selection rules; `generate` and `check` run without the variable, `migrate` names it; pgvector selects nothing; both tools exit 1; a batch; `--dialect` without `--type`; the `mysql` refusal                                                                                                                                                                                                                     |
| `add-telemetry-database.test.ts`, `telemetry-preload.test.ts`                                                                                                                                                                                        | `telemetry-preload.ts`                                                                                                                                                                                               | Two drivers; every earlier text recognised                                                                                                                                                                                                                                                                                                                                                                            |
| `utils/name-conflicts.test.ts`, `test/plugin-claims-gate.test.ts`                                                                                                                                                                                    | `name-conflicts.ts`, `plugin-claims.ts`                                                                                                                                                                              | `health`, `logger`, `runtime` and a starter's plugins refused; the table is complete                                                                                                                                                                                                                                                                                                                                  |
| `workspace-command.test.ts`, `app-command.test.ts`, `workspace/member-host.test.ts`, `workspace-docs.test.ts`                                                                                                                                        | `rewire.ts`, `workspace.ts`, `app.ts`, `member-host.ts`                                                                                                                                                              | §3.18, the healthcheck keys in the docs                                                                                                                                                                                                                                                                                                                                                                               |
| `test/e2e/dev-runner-e2e.test.ts`, `workspace/dev-runner.test.ts`, `node-redis-cli.test.ts`                                                                                                                                                          | `workspace/dev-runner.ts`                                                                                                                                                                                            | §3.21: no start after a failure, no false blame, the first exit code, Ctrl-C                                                                                                                                                                                                                                                                                                                                          |
| `prompt-picker.test.ts`, `new-interactive.test.ts`, `new-command.test.ts`, `examples.test.ts`, `project-lock.test.ts`, `filesystem-errors.test.ts`, `terminal-line.test.ts`, `process-boundary.test.ts`                                              | `prompt.ts`, `terminal-keys.ts`, `terminal-line.ts`, `main.ts`, `new-interactive.ts`, `new.ts`, `examples/new.ts`, `new-target.ts`, `devtool.ts`, `agents.ts`, `client.ts`, `file-writer.ts`, `filesystem-errors.ts` | §3.17, a rejected output write included; `new --agents` completes; `--check` works beside a held lock and on a read-only folder; a second abort is ignored                                                                                                                                                                                                                                                            |
| `bin-e2e.test.ts`, `terminal-close-e2e.test.ts` (new)                                                                                                                                                                                                | `bin.ts`, `packages/create/src/bin.ts`                                                                                                                                                                               | A deleted directory; a real pty closed at a list question and at a typed one, opened with `script(1)` and skipped where it is absent; the same with setu not the session leader, so no signal arrives                                                                                                                                                                                                                 |
| `agents/render-brief.test.ts`, `agents/staleness.test.ts`, `generated-guidance.test.ts`                                                                                                                                                              | `agents/render.ts`, `project-files.ts`                                                                                                                                                                               | The §3.13 rule per style                                                                                                                                                                                                                                                                                                                                                                                              |
| `commands/agents.test.ts`, `commands/agents-ownership.test.ts`                                                                                                                                                                                       | `agents-hint.ts`, `commands/agents.ts`, every command of §3.6                                                                                                                                                        | Each command leaves `agents --check` green, `generate app` in a workspace, `add grpc` in a member and a batch that stops part-way included; stale, stamped, malformed, linked and read-only sections; a failed write restores both; the dry run lists the file and writes nothing; bytes outside the markers stay; the pinned reminder cases stay                                                                     |
| `test/e2e/scaffold-runs-cases.ts`                                                                                                                                                                                                                    | generated output                                                                                                                                                                                                     | The boot cases named in §0.1; `/favicon.svg` through `dev.ts`                                                                                                                                                                                                                                                                                                                                                         |
| `website/test/llms-txt.test.ts`                                                                                                                                                                                                                      | `website/scripts/llms.mjs`                                                                                                                                                                                           | Every example page listed; no entry holds a comment or a relative link                                                                                                                                                                                                                                                                                                                                                |
| `packages/cloudflare-plugin/test/unit/wrangler-pin.test.ts`, `templates/project-files.test.ts`, `workers-install-e2e.test.ts`, the cloudflare-plugin e2e suites, `templates/style-baseline.test.ts`, `new-command.test.ts`, `scaffold-runs-cases.ts` | the pin and the date                                                                                                                                                                                                 | One pin everywhere; the date equals the bundled workerd's; no advisory                                                                                                                                                                                                                                                                                                                                                |

**No boot case**, because the row changes no generated output: V14-128, V14-129, V14-132, V14-145,
V14-146, V14-147, V14-149 and V13-16. Their tests run the real command.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/152d-cli
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
setu-suite-queue pnpm run ci:local --shard cli
setu-suite-queue pnpm run ci:local --shard packages
setu-suite-queue pnpm run ci:local --shard tooling
setu-suite-queue pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify <version>   # a package.json changes
```

A security audit runs in a fresh context on the exact commit to merge, over every boundary in §10.

## 8. Risks & mitigations

- `.env.test` reused as a real secret → its values say `test-only-`, `workspace deploy` refuses
  them, `start` never loads the file, and it never enters an image.
- An adopted project's Compose file and the workspace's publish the same port → `adopt` prints the
  overlap.
- `deno fmt` runs a program → fixed arguments, no shell, content on stdin, a time limit.
- An older CLI ignores `deploy.dockerignore` and `libsDockerignore`, and would render the root file
  without those lines → the upgrade guide says to run every member's workspace commands with 0.15.
- The compatibility date changes the behaviour of new Workers → the Workers boot and install tests
  run on it, and an existing `wrangler.toml` is not touched.
- The preload shape (M152c) and the account-mail sender (M152a) come from other branches → `develop`
  is merged in once, after they land.

## 9. Out of scope

- Moving a renamed legacy file for the developer (§3.4 names the step; the application owns it).
- `sync` and `g job` replace a hand-written `src/jobs/index.ts`, and other flat barrels, because
  those seams have no ownership marker. Found while planning; reported as a follow-up.
- `add database` in an existing workspace member does not list its SQLite file for images, because a
  member has no `.dockerignore`. Found while planning; reported as a follow-up.
- A fresh clone that uses `config/credentials.json`: its tests need the key, which stays out of Git.
- Closing the smoke rows: that needs a re-run on the published packages.

## 10. Design security review and plan review

**What crosses a trust boundary:** §3.3 commits a secret; §3.8 starts a program; §3.2, §3.4 and
§3.17 decide which files are moved, replaced or kept; §3.16 serves files in development.

| Risk                                                                                                     | Control                                                                                                                         | Probe for the audit                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The committed test secret signs production tokens                                                        | A separate random value with a `test-only-` prefix; `start` never loads it; excluded from images; `workspace deploy` refuses it | Start production with only `.env.test` present: it must refuse. Bun with `NODE_ENV` unset, `production` and `test`. Build the image: the file is absent                                                                                                                 |
| `.env.test` becomes the production file                                                                  | `--dotenv .env.test` refused in any letter case; an existing configuration naming it stops the write                            | `new --dotenv .ENV.test`; `add auth` with `envFilePath: '.env.test'`                                                                                                                                                                                                    |
| An ignored `.env.test` with real values is exposed                                                       | Un-ignored only by the run that creates it; `adopt` carries over an existing line and adds none; the line is anchored           | A project with its own file: `git check-ignore` before and after `add` and `adopt`; the same for `config/.env.test`; a file with the header whose un-ignore line was removed, through `add` and `adopt`; a 0.14 project made with `--dotenv .env.test`, through `adopt` |
| The credentials key is committed                                                                         | Excluded by name from the test file                                                                                             | `credentials init` in a project with `.env.test`                                                                                                                                                                                                                        |
| Two projects share a test secret                                                                         | A random value per project                                                                                                      | Two scaffolds differ; `SIGNING_SECRET` differs from `JWT_SECRET`                                                                                                                                                                                                        |
| Image exclusions are lost by `adopt`                                                                     | `deploy.dockerignore`, negations refused                                                                                        | A key file listed in `.dockerignore`: absent from the workspace image; a `!` line refused                                                                                                                                                                               |
| A project's own `libs/` keeps no exclusion, a password in an address is copied, Git's settings are moved | `libsDockerignore`; only a plain address is recorded; the configured path is never followed into three folders                  | Compare the images' `libs/` with `docker build`; an address with a user, a password, a query; `.GIT/config`                                                                                                                                                             |
| `deno fmt` runs project code, a planted binary or a foreign configuration                                | Arguments fixed, no shell, content on stdin, `--no-config` for `new`, a time limit                                              | Shell characters in a name; a `deno.json` above the project; a hanging `deno`; a `deno` in the project folder                                                                                                                                                           |
| Two `new` runs mix one folder, or a dead claim blocks it                                                 | The project lock on every run, then a second check                                                                              | Two simultaneous runs, `--example` included; a leftover lock of a dead process                                                                                                                                                                                          |
| A move, claim or write follows a link out of the project                                                 | Existing containment checks run on every new entry                                                                              | A linked `docker/`, `public/`, `config/`, `.env.test` and `.setu-ts/`, dangling links included                                                                                                                                                                          |
| Development serves a file outside `public/`                                                              | The plugin's contained resolver                                                                                                 | Encoded `..`, a dotfile, a link leaving `public/`                                                                                                                                                                                                                       |
| A command rewrites text the developer wrote in `AGENTS.md`                                               | Only a section that was current before the command, only between its markers                                                    | Hand edits inside and outside the markers, a section that was already stale, malformed markers, a linked file                                                                                                                                                           |

**Plan review.** Fifteen reviews by fresh read-only agents, none of which saw the author's
conclusions.

| Round | Plan at                          | Reviewers and areas                                                            | Result                                                                                          |
| ----- | -------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| 1     | `37864d9a4`                      | Five: the secret, `add`, robustness and workspaces, adopt and sync, generators | 17 High, 35 Medium, 25 Low; all accepted                                                        |
| 2     | `915fd199f`                      | Four: adopt and sync, generators, `add`, the secret with the whole plan        | 8 High, 26 Medium, 26 Low; one Low refuted (the CLI's Node floor is 22.15.0)                    |
| 3     | `4515c5168`, §3.6 at `73964f0d5` | Four, on the changed parts only                                                | 1 High, 8 Medium, 19 Low; all accepted                                                          |
| 4     | `909be1f4a`                      | One, on what round 3 changed                                                   | No High, no Medium, 7 Low; all folded in                                                        |
| 5     | §3.21, before it was built       | One                                                                            | No High, 2 Medium, 3 Low; all accepted: the `tsx watch` limit, the upgrade step, the last check |

**Decisions.** The maintainer delegated them on 2026-12-24 ("Take the recommended ones from the
comparison table"). D1–D16 are each the recommended option, confirmed by the user on 2026-12-25. D6
comes first in the report, because it reverses a documented rule. The review changed the
recommendation of D5 and the shape of D2, D4 and D10, and added D15 and D16. D17 and D18 (V14-178)
are the recommended options too; the user chose them on 2026-12-26. On the same day the user chose
option A for the three Low findings of the first security audit (§3.2).
