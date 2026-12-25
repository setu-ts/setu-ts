# Milestone 152d — CLI (`@setu-ts/cli`)

> **Status:** Planning; the decisions marked **D1–D14** in §3 wait for the maintainer's answer, and
> no code that depends on one is written before it. Branch: `feat/152d-cli`. `develop` and `main`
> are protected — all work (implementation + fixes) stays on this one branch until it merges via a
> single PR.

## 0. Objective & scope

Close the 46 CLI rows of the `0.14.0` smoke run. Each `add` and `new` answer ends in wiring that
works or in a refusal, every ordinary name generates a project that builds and starts, `sync` and
`adopt` lose no file, and the workspace commands work on what the CLI itself wrote.

- **In scope:** the 46 rows of ROADMAP "Milestone 152d", grouped by shared cause in §3; the
  `--dir`-less `AGENTS.md` hint (D6), which has no row.
- **NOT this milestone:** the Drizzle range itself and account-mail sender (M152a), the notification
  sender and the `SubscriptionDefinition` type parameter (M152b), the telemetry hook shape and the
  peer range of V14-78 (M152c). This branch consumes each after it merges.

**Row check against `develop` at `03d3e4a57`.** 33 rows were reproduced by running the CLI. Twelve
were confirmed by reading the source or the generated files: V14-22, V14-34, V14-79, V14-84, V14-90,
V14-100, V14-118, V14-143, V14-146, V14-149, V13-16 and V13-270. V14-137 has not been reproduced
yet: its first case stayed under 100 columns. Each of these thirteen gets a failing test, or a
missing-text check for documentation, before its fix.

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

- **Decision:** scaffolds and `add auth`/`add session` write a committed `.env.test` with a random,
  test-only value for each secret; the test scripts load it after `.env`. Start scripts never load
  it, `.dockerignore` keeps it out of images, and `.gitignore` admits it by name. On Workers the
  generated test harness passes the value as a binding.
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

### 3.6 V12-125 and the hint without `--dir` — a stale agent brief (D6)

- **Decision:** `add`, `generate`, `sync` and `devtool` rewrite the marked section of an existing
  `AGENTS.md` themselves, after their own files and under the same lock. No hint is printed, so
  there is no command left to misprint. W008 stays a warning for the remaining cause, a CLI upgrade.
- **Why:** the section belongs to the CLI, and the command that made it stale can fix it.
- **Test home:** `agents-refresh.test.ts`, `check-command.test.ts`.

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

- **Decision:** `setu g subscription <name>` and `setu g responder <name>`. Class-based projects get
  `@Subscribe` and `@Respond` classes in the ingress barrel; functional ones get a typed factory and
  a managed barrel passed to `MessagingPlugin`. The topic is `app.<name>.v1`. M152b supplies the
  type parameter and a declarative `responders` option first.
- **Why:** a payload type without a cast, and wiring that `setu check` can verify.
- **Test home:** `messaging-schematics.test.ts`, a scaffold-and-boot case.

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

- **Decision:** a terminal that is gone counts as a cancelled prompt: rollback, lock released,
  exit 129. `new` offers only answers its flags allow. `workspace broker`, `workspace rpc` and
  `devtool` take the project lock. `new` claims the target folder with an exclusive create. Every
  write error names its path. A deleted working directory prints one sentence and exits 1, with
  esbuild loaded only by the commands that bundle.
- **Why:** each is documented behaviour the code misses.
- **Test home:** `terminal-keys.test.ts`, `new-interactive.test.ts`, `project-lock.test.ts`,
  `new-concurrent.test.ts`, `write-errors.test.ts`, `deleted-cwd-e2e.test.ts`.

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

| File                                                                                                | Purpose                   |
| --------------------------------------------------------------------------------------------------- | ------------------------- |
| `src/args.ts`, `src/flags.ts`                                                                       | §3.5                      |
| `src/cli.ts`, `src/terminal-keys.ts`, `src/new-interactive.ts`, `src/commands/new.ts`               | §3.17                     |
| `src/schematics/module-files.ts`, `module-full-stack.ts`, `src/utils/template-identifiers.ts` (new) | §3.1                      |
| `src/schematics/subscription.ts`, `responder.ts`, `src/seams/messaging.ts` (new)                    | §3.10                     |
| `src/commands/adopt.ts`, `src/workspace/adopt.ts`                                                   | §3.2, §3.7                |
| `src/templates/env-test-file.ts` (new), `src/templates/project-files.ts`                            | §3.3, §3.15               |
| `src/diagnostics/barrel-hold.ts`, `ids.ts`, `render.ts`, `src/commands/sync.ts`                     | §3.4, §3.7, §3.14, §3.18  |
| `src/agents/refresh.ts` (new); `src/utils/agents-hint.ts` removed                                   | §3.6                      |
| `src/utils/prettier-format.ts`, `src/utils/deno-format.ts` (new)                                    | §3.8                      |
| `src/commands/add.ts`, `add-database.ts`, `src/utils/plugin-wirings.ts`, `telemetry-preload.ts`     | §3.9, §3.11, §3.12, §3.15 |
| `src/utils/name-conflicts.ts`, `plugin-claims.ts`                                                   | §3.16                     |
| `src/workspace/rewire.ts`, `compose.ts`, `manifest.ts`, `src/commands/workspace.ts`, `app.ts`       | §3.18                     |
| `website/scripts/llms.mjs`                                                                          | §3.19                     |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                              | src covered                                                              | Key assertions (and the signature each call type-checks against)              |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `test/unit/args.test.ts`, `boolean-flag-values.test.ts`                                                                                | `args.ts`, `flags.ts`                                                    | `=true`, `=false`, `=maybe` on every boolean flag; a dry run writes nothing   |
| `test/unit/module-name-collisions.test.ts`                                                                                             | `module-files.ts`, `module-full-stack.ts`, `template-identifiers.ts`     | Every identifier of the output, used as a module name, parses and type-checks |
| `test/unit/messaging-schematics.test.ts`                                                                                               | `subscription.ts`, `responder.ts`, `seams/messaging.ts`                  | Output and barrel in both styles                                              |
| `test/unit/adopt.test.ts`, `adopt-compose.test.ts`, `adopt-next-steps.test.ts`                                                         | `commands/adopt.ts`, `workspace/adopt.ts`                                | Hand-written Compose bytes survive; dry run equals the real run               |
| `test/unit/env-test-file.test.ts`                                                                                                      | `env-test-file.ts`, `project-files.ts`                                   | `.env.test` value, script order, ignore files, per runtime                    |
| `test/unit/barrel-hold.test.ts`, `sync-legacy-layout.test.ts`, `sync-workspace.test.ts`                                                | `barrel-hold.ts`, `sync.ts`                                              | Held barrels keep their bytes; exit 1                                         |
| `test/unit/check-command.test.ts`, `check-member-wiring.test.ts`, `check-delegating-config.test.ts`                                    | `ids.ts`, `render.ts`                                                    | Finding ids and severities                                                    |
| `test/unit/agents-refresh.test.ts`                                                                                                     | `agents/refresh.ts`                                                      | Only the marked section changes; no `AGENTS.md`, no write                     |
| `test/unit/prettier-format.test.ts`, `deno-format.test.ts`                                                                             | `prettier-format.ts`, `deno-format.ts`                                   | Injected runner: success, refusal, missing binary; one real `deno` run        |
| `test/unit/add-*.test.ts`, `telemetry-preload.test.ts`                                                                                 | `add.ts`, `add-database.ts`, `plugin-wirings.ts`, `telemetry-preload.ts` | Each §3.15 call written once and unchanged by a second run                    |
| `test/unit/name-conflicts.test.ts`                                                                                                     | `name-conflicts.ts`, `plugin-claims.ts`                                  | Every installed plugin name refused for `g plugin`                            |
| `test/unit/rewire.test.ts`, `workspace-command.test.ts`, `manifest.test.ts`                                                            | `rewire.ts`, `compose.ts`, `manifest.ts`, `workspace.ts`, `app.ts`       | §3.18                                                                         |
| `test/unit/terminal-keys.test.ts`, `new-interactive.test.ts`, `project-lock.test.ts`, `new-concurrent.test.ts`, `write-errors.test.ts` | `terminal-keys.ts`, `new-interactive.ts`, `new.ts`                       | §3.17                                                                         |
| `test/e2e/deleted-cwd-e2e.test.ts`                                                                                                     | `cli.ts`                                                                 | One sentence, exit 1                                                          |
| `test/e2e/scaffold-runs-cases.ts`                                                                                                      | generated output                                                         | The cases named in §3                                                         |
| `test/website-llms.test.ts`                                                                                                            | `website/scripts/llms.mjs`                                               | Every example page listed                                                     |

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
- `deno fmt` runs a program → fixed arguments, no shell, content on stdin, one process per file.
- The Drizzle range (`src/templates/client-dependencies.ts:53`), the type parameter and the preload
  shape come from other branches → `develop` is merged in once, after they land.

## 9. Out of scope

- Moving a renamed legacy file for the developer (§3.4 names the rename; the application owns it).
- Closing the smoke rows: that needs a re-run on the published packages.
