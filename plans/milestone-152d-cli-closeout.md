# Milestone 152d — CLI (`@setu-ts/cli`)

> **Status:** In plan review (§10); no code is written before it is clean. Branch: `feat/152d-cli`.
> `develop` and `main` are protected — all work (implementation + fixes) stays on this one branch
> until it merges via a single PR.

## 0. Objective & scope

Close the 46 CLI rows of the `0.14.0` smoke run. Each `add` and `new` answer ends in wiring that
works or in a refusal, every ordinary name generates a project that builds and starts, `sync` and
`adopt` lose no file, and the workspace commands work on what the CLI itself wrote.

- **In scope:** the 46 rows of ROADMAP "Milestone 152d", grouped by shared cause in §3; the
  `--dir`-less `AGENTS.md` hint (D6), which has no row and waits for the maintainer.
- **NOT this milestone:** the Drizzle range itself and account-mail sender (M152a), the notification
  sender and the `SubscriptionDefinition` type parameter (M152b), the telemetry hook shape and the
  peer range of V14-78 (M152c). This branch consumes each after it merges.

**Row check against `develop` at `03d3e4a57`.** 33 rows were reproduced by running the CLI. Twelve
were confirmed by reading the source or the generated files: V14-22, V14-34, V14-79, V14-84, V14-90,
V14-100, V14-118, V14-143, V14-146, V14-149, V13-16 and V13-270. V14-137 has not been reproduced
yet: its first case stayed under 100 columns. Each of these thirteen gets a failing test, or a
missing-text check for documentation, before its fix.

### 0.1 Every row: cause, fix, failing test

Paths are under `packages/cli/src` unless they start with `website/` or `test/`.

| Row     | Cause on `develop`                                                                                                                                    | Fix         | Test that fails without it                                                                              |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------- |
| V14-134 | `schematics/module-full-stack.ts:521-528`, `schematics/module-files.ts:163,234`: fixed identifiers and imports beside names derived from the argument | §3.1        | `module-name-collisions.test.ts`; boot case `form --page`                                               |
| V14-138 | `workspace/compose.ts:802` marks the file managed, so `commands/adopt.ts:754` skips it; `adopt.ts:572` records `DEFAULT_BROKER`                       | §3.2        | `adopt-compose.test.ts`: hand-written bytes survive, output names the file                              |
| V14-12  | `commands/add.ts:3057` renders `MailPlugin` with no `defaults.from`                                                                                   | §3.11       | `add-guidance.test.ts`; boot case sends one mail through a local SMTP sink                              |
| V14-2   | `templates/project-files.ts:1842` pins `~4.153.0`, whose miniflare has `ws` 8.21.0                                                                    | §3.15       | `wrangler-pin.test.ts`; `workers-install-e2e.test.ts` runs `npm audit`                                  |
| V14-119 | `commands/add.ts:3110` renders the messaging backplane with no topic                                                                                  | §3.15       | `starter-arm-wiring.test.ts`; guarded NATS delivery case                                                |
| V14-120 | `commands/add.ts:5588` prints the offline-test note for SMTP only                                                                                     | §3.12       | `add-guidance.test.ts`                                                                                  |
| V14-121 | `utils/plugin-wirings.ts:18-76` lists none of the three packages                                                                                      | §3.15       | `plugin-wirings.test.ts`, `add-guidance.test.ts`; boot case reads the security headers                  |
| V14-122 | `commands/add.ts:1477` prints a place that does not type-check                                                                                        | §3.9        | `starter-arm-wiring.test.ts`; boot case                                                                 |
| V14-128 | `terminal-keys.ts:170`: `setRawMode(false)` on a closed terminal emits an unhandled `error`                                                           | §3.17       | `prompt-picker.test.ts` with an input whose `setRawMode` fails; a pty case in `sigint-scaffold.test.ts` |
| V14-129 | `args.ts`: `--key=value` always stores a string                                                                                                       | §3.5        | `args.test.ts`, `flags.test.ts`                                                                         |
| V14-130 | The default arm of `add database` never reads `drizzle.config.ts` or `prisma.config.ts`                                                               | §3.15       | `add-database-default.test.ts`                                                                          |
| V14-100 | The secret is written to the ignored dotenv file only; `templates/project-files.ts:2606,2629`                                                         | §3.3        | `env-test-file.test.ts`; boot case without `.env`                                                       |
| V14-135 | `utils/name-conflicts.ts:134` checks plugin claims for `health-indicator` only                                                                        | §3.16       | `name-conflicts.test.ts`                                                                                |
| V14-136 | `utils/prettier-format.ts:216` leaves Deno TypeScript as rendered                                                                                     | §3.8        | `deno-format.test.ts`; Deno boot case runs `deno fmt --check`                                           |
| V14-79  | `diagnostics/barrel-hold.ts:180`: a file the seam does not admit is no reason to hold                                                                 | §3.4        | `sync-legacy-layout.test.ts`                                                                            |
| V14-90  | `sync` writes an aggregate import for an unmarked index it leaves alone                                                                               | §3.4        | `sync-legacy-layout.test.ts` type-checks a 0.10.0 layout                                                |
| V14-139 | `commands/app.ts` registers discovery only for a gRPC target; `workspace/rewire.ts:980` then requires it                                              | §3.18       | `app-command.test.ts`, then `workspace rpc` in `workspace-e2e.test.ts`                                  |
| V14-140 | `workspace/adopt.ts:53` lacks the entries                                                                                                             | §3.2        | `adopt-command.test.ts`; adopted boot case requests `/favicon.svg`                                      |
| V14-141 | `workspace/runtime-profile.ts:446` reads only the lockfile                                                                                            | §3.2        | `adopt-command.test.ts`: a Bun project with no lockfile                                                 |
| V14-142 | `adopt` prints the transport lines but not the discovery line; `check` is silent                                                                      | §3.7        | `adopt-command.test.ts`, `check-member-wiring.test.ts`                                                  |
| V14-145 | `commands/sync.ts:191-205` renders members without `reconcileMembers`                                                                                 | §3.18       | `sync-command.test.ts`: nothing written, exit 1                                                         |
| V14-146 | Only `add`, `generate`, `sync`, `credentials` call `runWithProjectLock`                                                                               | §3.17       | `project-lock.test.ts` over every writing command                                                       |
| V14-123 | `commands/add.ts:5466`; `templates/project-files.ts:2183` names a missing file                                                                        | §3.15       | `generated-guidance.test.ts`                                                                            |
| V14-132 | `commands/new-interactive.ts:112-118` checks an answer against earlier flags only after it is given                                                   | §3.17       | `new-interactive.test.ts`: every flag pair, every default                                               |
| V14-103 | `utils/render-call.ts:181` has no conditional node                                                                                                    | §3.8        | `deno-format.test.ts`; Deno boot case with `--devtool --broker service-bus`                             |
| V14-147 | `commands/new.ts:1101-1118`: nothing claims the folder between check and write                                                                        | §3.17       | `new-command.test.ts`: two runs, one exits 1                                                            |
| V14-148 | `commands/workspace.ts:431-433` prints the `ports` usage                                                                                              | §3.18       | `workspace-command.test.ts`                                                                             |
| V14-149 | `commands/new.ts:1150`, `generate.ts:1165` and their siblings print the message without the path                                                      | §3.17       | `filesystem-errors.test.ts` over every writing command                                                  |
| V14-151 | `commands/add.ts:4408-4413` swallows the read error                                                                                                   | §3.15       | `filesystem-errors.test.ts`                                                                             |
| V14-152 | `cli.ts:24` loads esbuild through `commands/build.ts`, which calls `process.cwd()`                                                                    | §3.17       | `bin-e2e.test.ts`: a deleted directory                                                                  |
| V14-116 | `commands/add.ts:391`: no Workers restriction for `static-plugin`                                                                                     | §3.15       | `add-guidance.test.ts`                                                                                  |
| V14-34  | `commands/add.ts:1704`, `templates/telemetry-preload.ts` return the first driver                                                                      | §3.15       | `add-telemetry-database.test.ts`                                                                        |
| V14-137 | `commands/generate.ts:883-885,1007-1012` writes a moved controller unformatted                                                                        | §3.8        | `generate-module-placement.test.ts` with an import that passes 100 columns                              |
| V14-101 | `diagnostics/diagnose.ts:360` reports a listing-only family                                                                                           | §3.14       | `check-command.test.ts`                                                                                 |
| V14-150 | `diagnostics/config-ast.ts:732` recognises a re-export, not a delegating call                                                                         | §3.16       | `check-command.test.ts`                                                                                 |
| V14-84  | `dev.ts` forwards only `/__vite/*`, and development sets no `assetsDir`                                                                               | §3.16       | `full-stack-dev-ports-e2e.test.ts` requests `/favicon.svg`                                              |
| V14-118 | No document states the rule                                                                                                                           | §3.13       | `agents/render-brief.test.ts`; fence gate                                                               |
| V14-22  | `website/scripts/llms.mjs` reads `docs/*.md` only                                                                                                     | §3.19       | `test/website-llms.test.ts`                                                                             |
| V14-143 | `workspace/rewire.ts:707` needs `(` right after the method name                                                                                       | §3.18       | `workspace-command.test.ts`: the nine topics of the finding                                             |
| V14-144 | The dry run does not check destinations inside `apps/<name>`                                                                                          | §3.2        | `adopt-command.test.ts`                                                                                 |
| V12-125 | `add` alone prints a hint; W008 is a warning                                                                                                          | §3.6 (held) | `agents/staleness.test.ts`                                                                              |
| V13-16  | `workspace/compose.ts:665` fixes `timeout: 3s`                                                                                                        | §3.18       | `workspace-manifest.test.ts`                                                                            |
| V12-82  | `commands/add-database.ts:378` falls back to an empty string                                                                                          | §3.15       | `add-database-default.test.ts` runs drizzle-kit                                                         |
| V13-176 | `commands/add.ts:3148-3161` still prints complete calls                                                                                               | §3.15       | `add-guidance.test.ts`; boot case without W006                                                          |
| V13-270 | No subscription or responder schematic                                                                                                                | §3.10       | `ingress-schematics.test.ts`, `messaging-seam.test.ts`; boot case                                       |
| V13-153 | `commands/adopt.ts:1166` prints and `check` stays silent                                                                                              | §3.7        | `check-member-wiring.test.ts`                                                                           |

## 1. Contracts verified from SOURCE (not names)

| Reference                                 | Source (file:line)                                            | Verified surface / fact                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `parseArgs`                               | `packages/cli/src/args.ts`                                    | `--key=value` always stores a string; every boolean reader tests `=== true`                                            |
| `planBarrel`                              | `packages/cli/src/diagnostics/barrel-hold.ts:180`             | A module's own index is rewritten unless a path under it is unreadable; a file the seam does not admit is not a reason |
| `formatForTarget`                         | `packages/cli/src/utils/prettier-format.ts:216`               | Deno output is formatted for YAML only                                                                                 |
| `ADOPTED_ENTRIES`                         | `packages/cli/src/workspace/adopt.ts:53`                      | 19 entries; no `docker`, `public`, `Dockerfile`, tool configs                                                          |
| Adopt's config rule                       | `packages/cli/src/commands/adopt.ts:1166`                     | Prints missing transport lines, writes no source (M143d OD1 B, maintainer decision 2026-11-27)                         |
| `reportAgentsHint`                        | `packages/cli/src/utils/agents-hint.ts`                       | Takes a `--dir` suffix; `add`, `sync` and `devtool` pass none                                                          |
| Stale brief finding                       | `packages/cli/src/diagnostics/ids.ts`                         | `setu.W008`, a warning by the M143k D7 maintainer decision                                                             |
| `requestService`, `resolveRequestService` | `packages/cli/src/schematics/module-full-stack.ts:383`        | A full-stack module registers its request-bound service under an exported token                                        |
| `SubscriptionDefinition`                  | `packages/messaging-plugin/src/interfaces/index.ts:413`       | `topic`, `handler`, `options`; no type parameter                                                                       |
| `MessagingCommonOptions.subscriptions`    | `packages/messaging-plugin/src/interfaces/index.ts:274`       | Declarative subscriptions exist; there is no declarative responder option                                              |
| `@Subscribe`, `@Respond`                  | `packages/decorator-plugin/src/decorators/ingress.ts:203,243` | Both exist for class-based projects                                                                                    |
| `WorkspaceHealthcheckSettings`            | `packages/cli/src/workspace/manifest.ts:179`                  | `interval`, `retries`, `startPeriod`; no `timeout`                                                                     |
| Bun test dotenv                           | `packages/cli/src/templates/project-files.ts:1712`            | `bun test` already layers `.env.test` over `.env`                                                                      |
| Node and Deno dotenv order                | probed: Node 24.22.1, Deno 2.9.6                              | A later env-file flag wins over an earlier one; the shell wins over both; Deno warns on a missing file                 |
| Wrangler `4.172.1`                        | npm registry, `npm audit`                                     | miniflare with `ws` 8.23.1, Node `>=22.12.0`, no advisory                                                              |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                            | Resolution (picked side)                     | Doc deliverable (same PR)                |
| --- | ----------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------- |
| C1  | `docs/cli-check.md:258` promises the `deno fmt` layout; `generate` does not give it | Docs right                                   | Code (D9)                                |
| C2  | `docs/cli.md` promises rollback and exit 129 on a closed terminal                   | Docs right                                   | Code (§3.17)                             |
| C3  | `docs/cli-workspaces.md:143` promises one NATS warning per string literal           | Docs right                                   | Code (§3.18)                             |
| C4  | `docs/upgrading.md` ends an upgrade with `setu sync`, which breaks a 0.10.0 project | Code changes, and the step names the refusal | `docs/upgrading.md`                      |
| C5  | `docs/cli-check.md:171-182` omits the delegating-config shape                       | Document it                                  | `docs/cli-check.md`                      |
| C6  | The 0.14.0 CHANGELOG line says an adopted member reads its transport module         | False; a released line is not rewritten      | The 0.15.0 line states what `adopt` does |

## 3. Design decisions

### 3.1 V14-134 — names that collide with a template's own identifiers (D1)

- **Decision:** the templates cannot collide. Each generated file keeps its fixed identifiers in one
  list; where a derived name equals one of them, or a global that file uses, the file binds the
  derived name under a local alias (`Form as FormRecord`). A record type that equals a global is
  declared as `<Name>Record`. REST route constants (`createBody`, `updateBody`, `listQuery`,
  `params`) are chosen the same way. After rendering, every file is parsed with `@babel/parser`; a
  duplicate binding stops the command before the first write.
- **Why:** `form`, `card`, `query` and `request` are ordinary nouns.
- **Test home:** `module-name-collisions.test.ts` derives its nouns from every identifier in the
  generated output of all four styles; a scaffold-and-boot case builds `form --page`.

### 3.2 V14-138, V14-140, V14-141, V14-144 — what `adopt` moves and records (D2)

- **Decision:** `docker/compose.yaml` moves with the project to `apps/<name>/docker/compose.yaml`,
  byte for byte, which is the file `setu add` already uses in a member. The CLI-written entries it
  left behind move too: `Dockerfile`, `.dockerignore`, `public/`, `drizzle.config.ts`,
  `prisma.config.ts`, `components.json`, `.setu-ts/check.json`, `config/credentials.json`. Every
  file replaced at the root is printed. The recorded broker is the one the configuration names in a
  literal; otherwise `memory`, and the output says so. The runtime comes from the start-script
  detector. The dry run checks every destination.
- **Why:** nothing the developer wrote is replaced, and the project keeps its services and volumes.
- **Test home:** `adopt-compose.test.ts`, `adopt.test.ts`, a scaffold-and-boot adopt case.

### 3.3 V14-100 — a fresh clone's test secret (D3)

- **Decision:** a scaffold that declares a secret, `add auth`, `add session` and `--signed-values`
  write a committed `.env.test` holding a random, test-only value per secret. The Node and Deno test
  scripts name it after `.env`, so it wins; Bun already loads it. The shell still beats both, so CI
  can override it. On Workers the generated `test/support/server.ts` parses the file with
  `node:util`'s `parseEnv` and passes it as the harness's `secrets`, which override `.dev.vars`. No
  start script names the file, `.dockerignore` already excludes `.env.*`, and `.gitignore` gains
  `!.env.test`. `adopt` moves it with the project.
- **Existing projects:** `add auth` and `add session` add the script flag only to a test script that
  still has the generated form; otherwise they print the flag. An app-owned `test/support/server.ts`
  is never edited; the upgrade guide shows the line.
- **Why:** the application still refuses to start without a real secret, and a clone's tests pass.
- **Test home:** `env-test-file.test.ts`; a scaffold-and-boot case deletes `.env` and runs the
  tests.

### 3.4 V14-79, V14-90 — `sync` never drops or invents a registration (D4)

- **Decision:** `planBarrel` gains two hold reasons: a module index that registers a file which
  still exists but which the seam does not admit, and an unmarked module index without the registrar
  the aggregate would import. `sync` writes nothing to a held barrel, exits 1, and names the file
  and the rename that fixes it. `setu check` reports both as errors, and E003's advice stops naming
  `sync` for them.
- **Why:** a silent 404 is worse than a refused sync.
- **Test home:** `barrel-hold.test.ts`, `sync-legacy-layout.test.ts`.

### 3.5 V14-129 — `--flag=true` on a boolean flag (D5)

- **Decision:** `parseArgs` turns `=true` and `=false` on a boolean flag into the boolean. Any other
  value is a usage error, exit 2, naming the flag.
- **Why:** one central place fixes every command, and no spelling is ignored.
- **Test home:** `args.test.ts`, `boolean-flag-values.test.ts` over every command's boolean flags.

### 3.6 V12-125 and the hint without `--dir` — a stale agent brief (D6, held for the maintainer)

- **Decision:** proposed, not taken: the hint's `--dir` has no register row, and the recommended
  option covers both, so both wait for the maintainer. Proposal: `add`, `generate`, `sync` and
  `devtool` rewrite the marked section of an existing `AGENTS.md` after their own files, under the
  same lock, and print no hint. W008 stays a warning (M143k D7) for a CLI upgrade.
- **Why:** the command that made the section stale can fix it.
- **Test home:** `agents/staleness.test.ts`, `check-command.test.ts`.

### 3.7 V13-153, V14-142 — an adopted member's configuration (D7)

- **Decision:** `adopt` still edits no `setu.config.ts` (M143d OD1 B). It also prints the discovery
  line, and `setu check` in a workspace member warns, under a new id, while the transport or
  discovery module is not read, printing the same lines.
- **Why:** the gap stays visible after the terminal scrolls away.
- **Test home:** `adopt-next-steps.test.ts`, `check-member-wiring.test.ts`.

### 3.8 V14-136, V14-103, V14-137 — formatted output (D8)

- **Decision:** on a Deno project the planned TypeScript, JSON and Markdown files go through
  `deno fmt --ext <ext> -` in the project directory. When `deno` cannot be started, the files are
  written as rendered and one line says to run `deno fmt`. A moved controller goes through the same
  formatter as a generated file on every runtime.
- **Why:** the project's own formatter is the only one that always agrees with its check.
- **Test home:** `prettier-format.test.ts`, `deno-format.test.ts` (injected runner and the real
  `deno`), a scaffold-and-boot Deno case.

### 3.9 V14-122 — idempotency on full-stack (D9)

- **Decision:** `add idempotency` writes `app.register(IdempotencyPlugin(...))` after the factory,
  reading `REDIS_URL` from the environment the same way the other generated reads do.
- **Why:** it is the form that works today and needs no new starter dependency.
- **Test home:** `add-idempotency-full-stack.test.ts`, a scaffold-and-boot case.

### 3.10 V13-270 — generators for a subscription and a responder (D10)

- **Decision:** `setu g subscription <name>` and `setu g responder <name>`, both gated on
  `messaging-plugin`, with topic `app.<name>.v1`.
  - Class-based: an ingress class with `@Subscribe` or `@Respond` in the existing ingress barrel.
  - Functional subscription: `src/messaging/<name>.subscription.ts` exports a typed
    `SubscriptionDefinition<Payload>`; the managed barrel `src/messaging/index.ts` exports
    `SUBSCRIPTIONS` for `MessagingPlugin({ subscriptions })`. It needs M152b's type parameter.
  - Functional responder: `src/messaging/<name>.responder.ts` exports the topic and handler; the
    same barrel exports `messagingResponders()`, a plugin that depends on the messaging capability,
    calls `broker.respond<Request, Reply>` in `onBootstrap` and unsubscribes in `onStopping`. It
    uses today's API, so M152b needs no further option.
  - The microservice template passes both; an older configuration gets the printed lines, and
    `check` reports the barrel as unwired like every other seam.
- **Why:** a payload type without a cast, and wiring that `setu check` can verify.
- **Test home:** `ingress-schematics.test.ts`, `messaging-seam.test.ts` (new), a scaffold-and-boot
  case that publishes to one and requests from the other.

### 3.11 V14-12 — the mail sender (D11)

- **Decision:** `add mail` with `smtp` or `ses` writes `defaults: { from }` read from `MAIL_FROM`,
  falling back to `no-reply@example.com`, and adds `MAIL_FROM` to the dotenv file and its example.
- **Why:** account and notification mail have no other sender.
- **Test home:** `add-mail.test.ts`.

### 3.12 V14-120 — SES and the project's tests (D12)

- **Decision:** `add mail --provider ses` prints the credentials it needs and the
  `test/support/app.ts` override that keeps tests offline, as the SMTP arm does.
- **Why:** `test/support/app.ts` belongs to the application, and setu never overwrites it.
- **Test home:** `add-mail.test.ts`.

### 3.13 V14-118 — one module calling another (D13)

- **Decision:** the brief and `docs/` state one rule per style: call the other module through its
  service, never its store. Full-stack: `resolveRequestService(ctx, TOKEN)` inside the service
  factory. Class-based: `@Inject('<name>-service')`. REST functional: import the function the other
  module's `<name>.service.ts` exports, because that style registers no token.
- **Why:** the other module keeps its rules, and its request scope where it has one.
- **Test home:** `render-brief.test.ts`; the example is compiled by the fence gate.

### 3.14 V14-101 — W005 for a hand-written service (D14)

- **Decision:** a service file that does not export the generated symbol gets no finding, because
  the functional services barrel registers nothing.
- **Why:** the warning describes no defect.
- **Test home:** `check-command.test.ts`.

### 3.15 What `add` writes (V14-119, V14-121, V14-130, V13-176, V14-116, V14-34, V14-123, V14-151, V12-82, V14-2)

- **Decision:** the messaging backplane is written with `topic: 'app.realtime'`. `http-security`,
  `config`, `exceptions`, `session`, `di`, `feature-flags` and the memory vector store are written
  whenever the call is complete; an application-owned value keeps the printed form. `add database`
  on a project with a Drizzle or Prisma setup selects that arm, and never writes the memory one over
  it. `add static` on Workers refuses and names Workers assets. The telemetry preload covers every
  declared driver. Pub/Sub output names `PUBSUB_EMULATOR_HOST`, and the README names a file only
  when it exists. An unreadable `setu.config.ts` stops `add` with its cause. `drizzle.config.ts`
  throws an error naming `DATABASE_URL` when it is empty. Wrangler moves to `~4.172.1`.
- **Why:** the existing rule, "write every complete call", applied to the packages it missed.
- **Test home:** `add-complete-registrations.test.ts`, `add-database.test.ts`,
  `add-static-workers.test.ts`, `telemetry-preload.test.ts`, `workers-install-e2e.test.ts`.

### 3.16 What `generate` and `check` accept (V14-135, V14-150, V14-84)

- **Decision:** `g plugin` refuses a name an installed plugin already provides, from the same claims
  table as `g health-indicator`. A configuration that delegates to a factory in another module gets
  W001, as a re-export does. The full-stack development entry serves `public/`.
- **Why:** each matches a rule the CLI already applies next door.
- **Test home:** `name-conflicts.test.ts`, `check-delegating-config.test.ts`, a scaffold-and-boot
  case requesting `/favicon.svg` in development.

### 3.17 Interrupted, concurrent and broken surroundings (V14-128, V14-132, V14-146, V14-147, V14-149, V14-152)

- **Decision:**
  - A failure to restore the terminal, thrown or emitted, counts as a cancelled prompt: the command
    rolls back, releases its lock and exits 129.
  - `new` filters each question's choices through the refusals the command itself runs with the
    flags given so far. A flag no remaining choice allows is refused before the first question.
  - `workspace broker`, `workspace rpc`, `workspace ports`, `devtool enable` and `devtool disable`
    take the project lock, except in a dry run.
  - `new` creates the target folder with a non-recursive `mkdir`; when the folder exists already, it
    takes an exclusively created claim inside it. The loser exits 1 and names the other run. The
    claim is removed on success, failure and interruption.
  - Every write error is named through one helper in `utils/filesystem-errors.ts`.
  - A deleted working directory prints one sentence and exits 1; `build` and `client` load esbuild
    on first use.
- **Why:** each is documented behaviour the code misses.
- **Test home:** as listed per row in §0.1.

### 3.18 Workspace commands (V14-139, V14-143, V14-145, V14-148, V13-16)

- **Decision:** `generate app --depends-on` always registers discovery. The NATS pattern accepts
  type arguments. `sync` reconciles members before it plans, so a missing member stops it before any
  write. A wrong operation prints every operation. `deploy.healthcheck.timeout` joins the manifest,
  default `3s`, with the Compose spelling its siblings use.
- **Why:** the commands must work on a workspace the CLI just wrote.
- **Test home:** `rewire.test.ts`, `sync-workspace.test.ts`, `workspace-command.test.ts`,
  `manifest.test.ts`.

### 3.19 V14-22 — `llms.txt`

- **Decision:** `website/scripts/llms.mjs` lists the example walkthrough pages in their own section.
- **Why:** the brief's Rule 0 sends agents to that file.
- **Test home:** `test/website-llms.test.ts`.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. Behaviour changes for CLI users ship in minor 0.15.0.

| Exported symbol | Kind | Consumer / real code path that READS it                               |
| --------------- | ---- | --------------------------------------------------------------------- |
| None (checked)  | —    | `packages/cli/src/index.ts` gains no export; the changes are internal |

### 4.1 Options — every option names its consumer

| Option                       | Consumer               | Behavior (per implementation)                                                       |
| ---------------------------- | ---------------------- | ----------------------------------------------------------------------------------- |
| `deploy.healthcheck.timeout` | `workspace/compose.ts` | The member's Compose healthcheck timeout; `3s` when absent; validated as a duration |

## 5. Implementation files

| File                                                                                                                                                               | Purpose                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- |
| `src/args.ts`, `src/flags.ts`                                                                                                                                      | §3.5                            |
| `src/cli.ts`, `src/terminal-keys.ts`, `src/commands/new-interactive.ts`, `src/commands/new.ts`, `src/commands/devtool.ts`, `src/utils/filesystem-errors.ts`        | §3.17                           |
| `src/utils/template-identifiers.ts` (new), `src/schematics/module-files.ts`, `src/schematics/module-full-stack.ts`                                                 | §3.1                            |
| `src/schematics/subscription.ts`, `src/schematics/responder.ts`, `src/seams/messaging.ts` (new), `src/schematics/registry.ts`, `src/templates/microservice.ts`     | §3.10                           |
| `src/commands/adopt.ts`, `src/workspace/adopt.ts`, `src/workspace/runtime-profile.ts`                                                                              | §3.2, §3.7                      |
| `src/templates/env-test-file.ts` (new), `src/templates/project-files.ts`, `src/templates/full-stack-build-files.ts`                                                | §3.3, §3.15, §3.16              |
| `src/diagnostics/barrel-hold.ts`, `diagnose.ts`, `ids.ts`, `render.ts`, `config-ast.ts`, `src/commands/sync.ts`                                                    | §3.4, §3.7, §3.14, §3.16, §3.18 |
| `src/utils/deno-format.ts` (new), `src/utils/prettier-format.ts`, `src/commands/generate.ts`                                                                       | §3.8                            |
| `src/commands/add.ts`, `src/commands/add-database.ts`, `src/utils/plugin-wirings.ts`, `src/templates/telemetry-preload.ts`, `src/templates/client-dependencies.ts` | §3.9, §3.11, §3.12, §3.15       |
| `src/utils/name-conflicts.ts`, `src/utils/plugin-claims.ts`                                                                                                        | §3.16                           |
| `src/workspace/rewire.ts`, `compose.ts`, `manifest.ts`, `src/commands/workspace.ts`, `src/commands/app.ts`                                                         | §3.18                           |
| `src/agents/render-brief.ts`, `docs/`                                                                                                                              | §3.13                           |
| `website/scripts/llms.mjs`                                                                                                                                         | §3.19                           |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

New test files are marked; the others exist and gain cases.

| Test file                                                                                                                                                                           | src covered                                                                                        | Key assertions (and the signature each call type-checks against)                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `args.test.ts`, `flags.test.ts`                                                                                                                                                     | `args.ts`, `flags.ts`                                                                              | `=true`, `=false`, `=maybe` on every boolean flag; a dry run writes nothing           |
| `module-name-collisions.test.ts` (new)                                                                                                                                              | `template-identifiers.ts`, `module-files.ts`, `module-full-stack.ts`                               | Every identifier of the output, used as a module name, parses and type-checks         |
| `ingress-schematics.test.ts`, `messaging-seam.test.ts` (new)                                                                                                                        | `subscription.ts`, `responder.ts`, `seams/messaging.ts`, `registry.ts`, `microservice.ts`          | Output, barrel and the responder plugin's start and stop in both styles               |
| `adopt-command.test.ts`, `adopt-compose.test.ts` (new)                                                                                                                              | `commands/adopt.ts`, `workspace/adopt.ts`, `runtime-profile.ts`                                    | Hand-written Compose bytes survive; the dry run equals the real run                   |
| `env-test-file.test.ts` (new)                                                                                                                                                       | `env-test-file.ts`, `project-files.ts`, `full-stack-build-files.ts`                                | Value, script order and ignore files per runtime; no start script names the file      |
| `module-barrel-hold.test.ts`, `sync-legacy-layout.test.ts` (new), `sync-command.test.ts`                                                                                            | `barrel-hold.ts`, `diagnose.ts`, `sync.ts`                                                         | Held barrels keep their bytes; exit 1; the file is named                              |
| `check-command.test.ts`, `check-member-wiring.test.ts` (new), `finding-ids.test.ts`                                                                                                 | `diagnose.ts`, `ids.ts`, `render.ts`, `config-ast.ts`                                              | Ids, severities, the skills catalog                                                   |
| `deno-format.test.ts` (new), `utils/prettier-format.test.ts`                                                                                                                        | `deno-format.ts`, `prettier-format.ts`                                                             | Injected runner: success, refusal, missing binary; one guarded run of the real `deno` |
| `add-guidance.test.ts`, `starter-arm-wiring.test.ts`, `plugin-wirings.test.ts`, `add-database-default.test.ts` (new), `add-telemetry-database.test.ts`, `telemetry-preload.test.ts` | `add.ts`, `add-database.ts`, `plugin-wirings.ts`, `telemetry-preload.ts`, `client-dependencies.ts` | Each §3.15 call written once and unchanged by a second run                            |
| `utils/name-conflicts.test.ts`                                                                                                                                                      | `name-conflicts.ts`, `plugin-claims.ts`                                                            | Every installed plugin name and capability refused for `g plugin`                     |
| `workspace-command.test.ts`, `app-command.test.ts`, `workspace-manifest.test.ts`                                                                                                    | `rewire.ts`, `compose.ts`, `manifest.ts`, `workspace.ts`, `app.ts`                                 | §3.18                                                                                 |
| `prompt-picker.test.ts`, `new-interactive.test.ts`, `new-command.test.ts`, `project-lock.test.ts`, `filesystem-errors.test.ts`                                                      | `terminal-keys.ts`, `new-interactive.ts`, `new.ts`, `devtool.ts`, `filesystem-errors.ts`           | §3.17                                                                                 |
| `bin-e2e.test.ts`                                                                                                                                                                   | `cli.ts`                                                                                           | A deleted directory prints one sentence, exit 1                                       |
| `agents/render-brief.test.ts`                                                                                                                                                       | `render-brief.ts`                                                                                  | The §3.13 rule per style                                                              |
| `test/e2e/scaffold-runs-cases.ts`                                                                                                                                                   | generated output                                                                                   | The boot cases named in §0.1                                                          |
| `test/website-llms.test.ts` (new)                                                                                                                                                   | `website/scripts/llms.mjs`                                                                         | Every example page listed                                                             |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/152d-cli
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
setu-suite-queue pnpm run ci:local --shard cli
setu-suite-queue pnpm run ci:local --shard tooling
pnpm run release:publish --dry-run
```

A security audit runs in a fresh context on the exact commit to merge: §3.3 writes a signing secret
into a committed file.

## 8. Risks & mitigations

- `.env.test` reused as a real secret → its header says test-only, no start script loads it, and it
  never enters an image.
- An adopted project's Compose file and the workspace's publish the same port → `adopt` prints the
  overlap.
- `deno fmt` runs a program → fixed arguments, no shell, content on stdin.
- The Drizzle range (`src/templates/client-dependencies.ts:53`), the type parameter and the preload
  shape come from other branches → `develop` is merged in once, after they land.

## 9. Out of scope

- Moving a renamed legacy file for the developer (§3.4 names the rename; the application owns it).
- Closing the smoke rows: that needs a re-run on the published packages.

## 10. Design security review and plan review

**What crosses a trust boundary:** §3.3 commits a secret; §3.8 starts a program; §3.2, §3.4 and
§3.17 decide which files are moved, replaced or kept.

| Risk                                              | Control                                                                                                  | Probe for the audit                                                                                         |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| The committed test secret signs production tokens | Generated apart from the `.env` value, never equal to it; named by no start script; excluded from images | Boot production with only `.env.test` present: it must refuse to start. Build the image: the file is absent |
| Two projects share a test secret                  | `generateSecret()` per project                                                                           | Two scaffolds differ                                                                                        |
| A real secret ends up in `.env.test`              | `add` writes only values it generated in that run, never one it read                                     | A project with its own `JWT_SECRET`: the value is absent from `.env.test`                                   |
| `deno fmt` runs project code or a planted binary  | Arguments fixed, no shell, content on stdin; `deno` from `PATH` as in the project's own tasks            | A file name or content with shell characters is only formatted                                              |
| A move or claim follows a link out of the project | Existing containment checks run on every new entry                                                       | A linked `docker/`, `public/` and claim path are refused                                                    |

**Plan review.** Decisions D1–D5 and D7–D14 take the recommended option on 2026-12-25 under the
maintainer's delegation, once this review is clean. D6 waits for the maintainer. Review record:
pending.
