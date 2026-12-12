# Milestone 143f — `generate` Output That Is Wrong or Unwired (`@setu-ts/cli`)

> **Status:** Planning. Branch: `feat/m143f-generate-output`. `develop` and `main` are protected —
> all work (implementation + fixes) stays on this one branch until it merges via a single merge
> request. Design decisions D1–D9 (§3.A) were approved by the maintainer on 2026-12-09, all as
> recommended (option A: "All recommended"). No piece is implemented until the maintainer names its
> implementer; pieces 2 and 3 (`add.ts`, `project-files.ts`) also wait for M147 to merge.

## 0. Objective & scope

After any `setu generate`, the generated code compiles, is registered, and does what the command
said. The three regressions from the `0.13.0` row re-run (V13-14, V13-17, V13-18) go first. A
generated full-stack `/api` route is behind the template's sign-in, the test helper names say what
they do, a repeated or interrupted run leaves no duplicate and no unregistered file, a mistyped name
gets a suggestion, and `--dry-run` reports what a real run writes. CLI lane, 15 rows, ships in
`0.14.0`.

- **In scope:** V13-14, V12-65, V12-70, V13-147, V13-186, V13-17, V13-18, V13-156, V13-159, V13-165,
  V13-185, V13-187, V13-188, V13-225, V12-85, all in `packages/cli`, `docs/cli.md`, `docs/pages.md`,
  `packages/cli/README.md`, `CHANGELOG.md` and `docs/upgrading.md`.
- **NOT this milestone:**
  - Hardening the CLI's source reading against crafted project files (Babel-AST import reading, a
    time budget per esbuild/Babel call): the follow-up milestone the maintainer chose on 2026-12-08,
    still to be opened on a `docs/` branch. This milestone reuses the existing caps (§3.B.8).
  - A sign-in guard for the rest, microservice and class-based templates: they ship no sign-in, so
    there is nothing to put a generated route behind. Their module service comment already says the
    routes are public (`module-files.ts:61-68`). D1 covers the full-stack template only.
  - Prompts, devtool, briefs, `setu client` and `setu build` friction (M143k), and the template
    halves of other lanes' rows (M143j).
  - Route naming on `g controller` (the third part of V13-185): see D6.
  - `V12-85`'s application half (the cast of queue data without validation) is in
    `PRODUCT-DEFECTS.md`, not this register.

## 1. Contracts verified from SOURCE (not names)

Line numbers at `develop` `c8249208d`. Paths under `packages/cli/src/` unless stated.

| Reference                             | Source (file:line)                                                                                              | Verified surface / fact                                                                                                                                                                  |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module service `update` (V13-14)      | `schematics/module-files.ts:92-99`                                                                              | With validation: `{ ...current, name: body.name ?? current.name, id }`; without: `{ ...current, ...body, id }`. A field added to `Create<P>Body` is dropped by PATCH.                    |
| Module schemas                        | `schematics/module-files.ts:19-39`                                                                              | `Create<P>Body = z.object({ name })`, `Update<P>Body = Create<P>Body.partial()`, `<P>Response = Create<P>Body.extend({ id })`.                                                           |
| Zod `exactOptional`                   | `node_modules/.pnpm/zod@4.6.7/node_modules/zod/v4/classic/schemas.d.ts:45,654`                                  | Zod 4.6.7 (the version `g module` asks for, `zod@^4.6.6`, `generate.ts:925`) has `.exactOptional()` and `z.exactOptional()`; `.partial()` yields `?: T \| undefined`.                    |
| `g schema` (V12-65)                   | `schematics/schema.ts:9-27`                                                                                     | Already emits `z.strictObject({})` (first half closed). With `--module m` it writes `src/modules/<m>/<name>.schemas.ts`, beside the module's own `<m>.schemas.ts` (`module-files.ts:8`). |
| Module test (V12-70)                  | `schematics/test-harness.ts:211-235`                                                                            | Non-Workers module test boots `createTestApp({ app: await createApp() })` directly; nothing lets `add` reach it later.                                                                   |
| App test                              | `templates/project-files.ts:2346-2381`                                                                          | `test/app.test.ts` boots the same call. Workers projects use `startTestServer()` instead.                                                                                                |
| `add` offline-test guidance           | `commands/add.ts:4534-4549, 4589-4596`                                                                          | Prints `createTestApp({ app: await createApp(), without: ['<pkg>'], overrides: [<Factory>()] })` "to keep generated tests offline", for brokers and SMTP mail; edits no test file.       |
| `createTestApp` options               | `packages/testing/src/test-app.ts:171-186`                                                                      | Replaces plugins only when given `without`/`overrides`.                                                                                                                                  |
| Signal wiring (V13-147)               | `main.ts:31, 85`                                                                                                | `MainRuntime.onSignal` is typed for `'SIGINT'` only; only SIGINT aborts the run's `AbortController`.                                                                                     |
| `IRuntimeServices.onSignal`           | `packages/common/src/runtime.ts:41, 496`                                                                        | `RuntimeSignal = 'SIGTERM' \| 'SIGINT' \| 'SIGHUP'`; the Node runtime already delivers all three.                                                                                        |
| Interrupt exit                        | `constants.ts:38`; `utils/interruption.ts:54-62`                                                                | `EXIT_INTERRUPTED = 130`; `InterruptedError` → "Interrupted; the files this run wrote were removed."                                                                                     |
| README rollback claim                 | `packages/cli/README.md:180-182`                                                                                | "Rollback covers SIGINT (Ctrl+C) and caught errors only. SIGTERM, SIGKILL … end the command without rollback."                                                                           |
| Module switch transaction             | `commands/generate.ts:1032-1072`                                                                                | `applyModuleSwitch` runs moves, removes and writes in one `withFileTransaction` keyed on `deps.interrupt`: an abort restores every move.                                                 |
| Full-stack API controller (V13-186)   | `schematics/module-full-stack.ts:162-208, 611-620`                                                              | Written without `--page`, and with `--page --api`. Comment: "Not behind sign-in". Routes take no `middleware`.                                                                           |
| Template sign-in                      | `templates/full-stack-app-files.ts:392-436`                                                                     | `requireUser` (React Router middleware) passes when `session.get<string>('userEmail')` is non-empty; else `redirect('/login')`. Pages only.                                              |
| Template README claim                 | `templates/full-stack-app-files.ts:952-954`                                                                     | "The generated `/api` routes are not behind sign-in".                                                                                                                                    |
| `getSession`                          | `packages/session-plugin/src/services/get-session.ts`; `index.ts:45`                                            | `getSession(ctx: IRequestContext): ISession`, exported.                                                                                                                                  |
| `unauthorized`                        | `packages/exceptions/src/index.ts:40`                                                                           | Exported factory beside `badRequest`/`notFound`.                                                                                                                                         |
| Route middleware                      | `packages/common/src/plugin.ts:146-154`                                                                         | `group(prefix, configure)` takes no middleware (a third argument throws); each route definition carries `middleware`.                                                                    |
| Session helpers (V13-188)             | `schematics/module-full-stack.ts:282-336, 522-552`                                                              | `signedSession()` returns an anonymous visit's cookie and CSRF token; `signedInSession()` signs in through `test/support/sign-in.ts`. The API test uses `signedSession`.                 |
| `g job` hint (V13-17, V12-85)         | `commands/generate.ts:901-902`                                                                                  | `if (schematicName === 'job' && !installed.has('queue-plugin')) log('Install the queue: … add queue')`, no runtime check.                                                                |
| Workers refusal path                  | `commands/generate.ts:472-510`                                                                                  | `RUNTIME_RESTRICTIONS` is consulted only when `requiredPlugin` is set, i.e. class-based or a starter queue arm.                                                                          |
| Standalone job (V12-85)               | `schematics/job.ts:98-161`                                                                                      | Without queue-plugin, exports `<S>_JOB`, `<P>JobData`, `run<P>Job` only.                                                                                                                 |
| Jobs seam                             | `seams/jobs.ts:17-19, 44-53`; `utils/artifact-scanner.ts:300-318`                                               | The barrel imports `create<P>JobProcessor` from each `src/jobs/*.job.ts`; a file without it is `skipped` → `setu.E001` once queue-plugin is installed.                                   |
| Module service JSDoc (V13-18)         | `schematics/service.ts:73-79`; `commands/generate.ts:697-717, 948-950`                                          | The file always says "Registered in <m>.module.ts's providers"; the edit runs after the schematic and, when the array is not a plain literal, only logs `declarationAdvice`.             |
| `@Module` editor                      | `utils/module-declaration.ts:89-140`                                                                            | `withModuleDeclarationEntry` → `edited` / `present` / `unreadable`.                                                                                                                      |
| Finding ids                           | `diagnostics/ids.ts:6-30`                                                                                       | E001–E019, W001–W007 taken.                                                                                                                                                              |
| Dry-run reporter (V13-156)            | `utils/file-writer.ts:607-630`                                                                                  | `reportDryRunPlan` prints `would create`/`would update`/`unchanged` for non-colliding files, then `WOULD REFUSE` for collisions — so a refused run still lists writes.                   |
| `add` dry run                         | `commands/add.ts:4994-4997`                                                                                     | `would update <path>` for every edit, created files included, then returns before the guidance.                                                                                          |
| `dryRunLine`                          | `workspace/compose.ts:132-147`; callers `commands/workspace.ts:356, 530`, `adopt.ts:445`, `devtool.ts:793`      | Compares nothing but `createOnly` existence; a byte-identical managed file prints `would write`/`would update`.                                                                          |
| `g app` dry run                       | `commands/app.ts:1011-1014`                                                                                     | `reportDryRunPlan(deps, files)` on UNFORMATTED files, while the real run writes `formatForTarget(files)` (`:1024-1027`).                                                                 |
| Migration name (V13-159)              | `schematics/migration.ts:86-89`; `utils/migration-scanner.ts:49`                                                | `${stamp(now)}-${kebab}`; existing names come from `readMigrationNames`; no same-suffix check.                                                                                           |
| Suggestion (V13-165)                  | `flags.ts:496-549`                                                                                              | `suggestFlag(input, candidates)`: Levenshtein ≤ 2 over the token and its `-` segments. Used only for flags.                                                                              |
| Unknown command / schematic / package | `commands/plugin-commands.ts:289, 311`; `commands/generate.ts:372`; `commands/add.ts:3235, 3470`                | Each prints the refusal with no suggestion.                                                                                                                                              |
| `g app` runtime refusal (V13-225)     | `commands/app.ts:580-596`                                                                                       | Suggests `new <name> --workspace --runtime <flag>`; `new` refuses a Workers workspace (`commands/new.ts:157-169`).                                                                       |
| Tracker ids in output (V13-187)       | `templates/full-stack.ts:123`; `templates/full-stack-build-files.ts:400`; `schematics/module-full-stack.ts:288` | Emitted comments carry `M120`, `X85-2, X85-3`, `X91-2`. Source comments elsewhere carry ids that are not emitted.                                                                        |
| Read caps                             | M143e §3.22; `utils/import-specifiers.ts`                                                                       | `setu.config.ts` 64 KiB, other project files 1 MiB, esbuild behind the Babel pre-parse guard.                                                                                            |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                              | Resolution (picked side)                                  | Doc deliverable (same PR)                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `CHANGELOG.md` (0.13.0) says `generate job` on Workers gives the refusal's reason; true only for full-stack (V13-17).                                                                 | Code follows the changelog (§3.B.1).                      | None: the behaviour now matches; the 0.14.0 entry names the fix.                                                                          |
| C2  | `packages/cli/README.md:180-182` says SIGTERM is not rolled back, and that an interrupted `generate` is listed by the next run's overwrite refusal; V13-147 found a re-run exiting 0. | Code changes (D5); README rewritten to the new behaviour. | `packages/cli/README.md` rollback paragraph and exit-code table (`:525-529`).                                                             |
| C3  | `docs/cli.md:465-466` and the template README (`full-stack-app-files.ts:952-954`) say generated `/api` routes need their own authentication.                                          | D1 (decided A): they are behind sign-in.                  | `docs/cli.md` full-stack module section, `docs/pages.md` test-helper section, the template README text, `packages/cli/README.md:640-650`. |

## 3. Design decisions

Two kinds. §3.A holds the nine decisions put to the maintainer (D1–D9, all approved as A on
2026-12-09), each with its comparison table in the closing appendix. §3.B holds repairs with one
honest shape, stated with their test.

### 3.A Decisions approved by the maintainer (2026-12-09, all A; tables in the appendix)

#### 3.A.1 D1 — full-stack `/api` routes behind sign-in (V13-186)

- **Decision (decided 2026-12-09: A):** every full-stack `/api/<name>` route `g module` writes (no
  `--page`, and `--page --api`) carries `middleware: [requireSignedIn]`. `requireSignedIn` is a
  kernel route middleware in a create-only, app-owned `src/shared/require-signed-in.ts` that
  `g module` writes once: it passes when `getSession(ctx).get<string>('userEmail')` is non-empty and
  otherwise throws `unauthorized('Sign in first.')` (Problem Details 401 through the template's
  `errorHandler`). Its comment says it mirrors `requireUser` and is where a bearer check goes once
  an auth arm exists. The controller comment, template README text and docs drop "not behind
  sign-in".
- **Why:** AI_GUIDELINES §13.4 (secure defaults); Phoenix 1.8 and Rails 8 both put scaffolded routes
  behind the generated sign-in; every X113 builder left the open route in place.
- **Test home:** `test/unit/schematics/module-full-stack.test.ts` (rendered middleware and file);
  `test/e2e/full-stack-modules-e2e.test.ts` (anonymous `GET`/`POST /api/<name>` → 401 Problem
  Details, signed-in → 201/200, through a booted scaffold).

#### 3.A.2 D2 — test helper names (V13-188)

- **Decision (decided 2026-12-09: A):** `signedSession()` is renamed `anonymousSession()`;
  `signedInSession()` keeps its name. The API test (now guarded by D1) uses `signedInSession()`, and
  `anonymousSession()` drives the refusal cases. `test/support/session.ts` is CLI-regenerated, so no
  project keeps the old name (no existing users).
- **Why:** the name says what the helper returns; Devise `sign_in`, Rails 8 `sign_in_as`, Laravel
  `actingAs` and Phoenix `log_in_user` all name sign-in, and no surveyed framework ships an
  anonymous helper, so the anonymous one must say so.
- **Test home:** `module-full-stack.test.ts`; the full-stack scaffold e2e.

#### 3.A.3 D3 — generated tests stay offline after a networked backend (V12-70)

- **Decision (decided 2026-12-09: A):** every non-Workers generated test (`test/app.test.ts` and
  each `g module` test) builds its app through one app-owned, create-only `test/support/app.ts`
  exporting `createTestApplication()` (today's body: `createTestApp({ app: await createApp() })`).
  `new` and `g module` write it when absent. `add`'s existing offline guidance names that file as
  the one place to add `without`/`overrides`, so one edit covers every current and later generated
  test.
- **Why:** Rails `config/environments/test.rb` (`cache_store = :null_store`) and Laravel
  `phpunit.xml` (`CACHE_STORE=array`) keep test backends in one app-owned place; it needs no backend
  detection.
- **Test home:** `test/unit/schematics/test-harness.test.ts`; `test/unit/templates.test.ts` (app
  test import); `test/unit/commands/add-backend-guidance.test.ts` (guidance names the file);
  scaffold-runs gate case: `add cache --store redis` + edit of `test/support/app.ts` + `g module` →
  `npm test` passes with no Redis.

#### 3.A.4 D4 — one job file shape with or without queue-plugin (V12-85)

- **Decision (decided 2026-12-09: A):** the standalone job (`job.ts:98-161`) also exports
  `create<P>JobProcessor(services)`, typed structurally (no `@setu-ts/queue-plugin` import) so it
  compiles without the package; `run<P>Job` stays for the scheduler. After `setu add queue`, the
  jobs seam finds the factory and the barrel registers it, so the job is wired and `setu check`
  passes. The hint stays, now true.
- **Why:** Rails `g job` and Laravel `make:job` write a job that works once a backend exists; a
  refusal would lose the scheduler use.
- **Test home:** `test/unit/schematics/job.test.ts`; scaffold-runs case: rest `g job` → `add queue`
  → `setu check` exit 0 and the job processes.

#### 3.A.5 D5 — SIGTERM and SIGHUP roll back (V13-147)

- **Decision (decided 2026-12-09: A):** `runMain` registers SIGTERM and SIGHUP on the same
  `AbortController` as SIGINT (`MainRuntime.onSignal` widened to `RuntimeSignal`). Every command
  that rolls back on SIGINT now rolls back on all three. The exit code is 128 plus the signal
  number: `130` for SIGINT (unchanged), `143` for SIGTERM, `129` for SIGHUP. The README rollback
  paragraph is rewritten: SIGKILL and power loss still leave files, and `setu check` names an
  unregistered leftover (E003). Implementation starts with a probe that reproduces V13-147's re-run
  (kill `-9` mid `--adopt-controllers`, re-run) and records what it prints; if the re-run exits 0
  without naming the leftovers, the post-write findings must name them.
- **Why:** git's `sigchain` cleans up on SIGINT, SIGTERM and SIGHUP alike, then re-raises the signal
  so the caller sees death by that signal; POSIX reports that as a status above 128. One interrupt
  path keeps rollback tested once.
- **Test home:** `test/unit/main-node-runtime.test.ts` (three signals abort, exit code per signal);
  a SIGTERM case in `test/e2e/sigint-scaffold.test.ts` (real process,
  mid-`g module --adopt-controllers`, files restored, exit 143).

#### 3.A.6 D6 — `--fields` names the generated fields (V13-185)

- **Decision (decided 2026-12-09: A):** `g module`, `g job` and `g event-handler` take
  `--fields name:type[,name:type…]`, types `string`, `number`, `boolean`, a trailing `?` for
  optional. `g module` renders them into the schemas (or the full-stack `types`/`parse`), the
  service, the page form and list, and the tests' example payloads; `g job`/`g event-handler` render
  the payload interface. Without `--fields`, today's `name` / `id` default stays. Route naming on
  `g controller` is not part of this milestone.
- **Why:** Rails `g scaffold title:string` and Phoenix `phx.gen.html … title:string` both take
  attribute lists; the agent builds showed 30–47% of feature code was rewriting these placeholders.
- **Test home:** `test/unit/fields.test.ts` (parser: accepted grammar, refusals, identifier and
  reserved-word rules); the schematic tests per template; one scaffold-runs case per template with
  `--fields`.

#### 3.A.7 D7 — the module `update` applies every schema field (V13-14)

- **Decision (decided 2026-12-09: A):** the service writes
  `const record = Object.assign({}, current, body, { id })`, and `Update<P>Body` stays
  `Create<P>Body.partial()`. Probed 2026-12-09 with Zod 4.6.7 under `strict` and
  `exactOptionalPropertyTypes`: `{ ...current, ...body, id }` fails (`string | undefined` is not
  assignable to `string`). `Object.assign` returns the intersection type and compiles with no cast,
  and at runtime it applies a changed second field. JSON cannot carry `undefined`, and Zod's
  `partial` adds no absent key. A field added by hand to `Create<P>Body` reaches PATCH. Without
  validation the spread already applies.
- **Why:** Rails `update(post_params)`, Phoenix `cast` and NestJS `PartialType` all apply every
  permitted field present in the body; V12-99's dead fallback stays gone.
- **Test home:** `test/unit/schematics/module.test.ts`; feature-module e2e: add a field to the
  schema, PATCH it, read it back.

#### 3.A.8 D8 — `g schema --module` beside the module's own schemas file (V12-65)

- **Decision (decided 2026-12-09: A):** refuse, exit 1, writing nothing, when the schema's kebab
  name equals the module's or differs from it only by a plural ending (`s`, `es`, `y`↔`ies`), naming
  `<m>.schemas.ts` as where the module's shapes live and suggesting a distinct name. Any other name
  is written as today.
- **Why:** the defect is two names one letter apart; NestJS keeps DTOs in a `dto/` folder, but
  moving files would change the module layout `setu check` reads.
- **Test home:** `test/unit/schematics/schema.test.ts`; `generate-command.test.ts` (refusal, nothing
  written).

#### 3.A.9 D9 — `setu check` reports a module class missing from its `@Module` (V13-18)

- **Decision (decided 2026-12-09: A):** a new finding `setu.E020` (`module-declaration-missing`): in
  a class-based module, a `*.service.ts` exporting an `@Injectable` class or a `*.controller.ts`
  exporting a `@Controller` class that the module's `@Module({ providers | controllers })` does not
  reference. `g service`/`g controller --module` prints it through the existing post-write findings,
  so the false "Registered" line is replaced by a true one. The service JSDoc says "List it in
  <m>.module.ts's providers (setu generate adds it when that array is a plain list)".
- **Why:** M143g's rule: a wiring fix ships with the `setu check` finding that would have caught it.
- **Test home:** `test/unit/diagnostics-modules.test.ts`; `test/unit/finding-ids.test.ts`;
  `test/e2e/check-e2e.test.ts`.

### 3.B Repairs with one shape

#### 3.B.1 `g job` on Workers names the reason, not `add queue` (V13-17)

The hint at `generate.ts:901-902` consults `RUNTIME_RESTRICTIONS` like the refusal path: on a
runtime the restriction excludes, it prints the restriction's reason (the Cloudflare Queues route)
instead of `add queue`. **Test:** `generate-command.test.ts`, Workers rest and plain projects.

#### 3.B.2 `--dry-run` reports what the real run does (V13-156)

- One classifier, `classifyFiles` (`file-writer.ts`), decides every dry-run line from the bytes the
  real run would write: `would create`, `would update`, `unchanged`. `dryRunLine` becomes a call to
  it; `g app` classifies the formatted files, as its real run writes them.
- A plan with any collision prints only the refusal lines and exits 1, as the real run does: no
  `would create` line for a file a refused run never writes.
- `add --dry-run` classifies through the same function and then prints its guidance, each line
  prefixed as the real run prints it.
- **Test:** `file-writer.test.ts`; `generate-command.test.ts`; `add.test.ts`;
  `workspace-command.test.ts` (broker, `ports --reallocate` byte-identical → `unchanged`);
  `app-command.test.ts`.

#### 3.B.3 A second migration with the same name is refused (V13-159)

`g migration <name>` refuses, exit 1, writing nothing, when a migration whose name after the
timestamp equals `<kebab>` exists, naming that file (Rails: "Another migration is already named").
**Test:** `migration.test.ts`; `generate-command.test.ts`.

#### 3.B.4 Did-you-mean for commands, schematics and packages (V13-165)

`suggestFlag` is generalised to `suggestName` (same distance rule, same tie order) and called by the
three refusals in §1: an unknown command suggests the nearest built-in command, an unknown schematic
the nearest schematic, an unknown `add` package the nearest addable name. A plugin command is never
suggested (it would need the app booted). **Test:** `flags.test.ts`; `plugin-commands.test.ts`;
`generate-command.test.ts`; `add.test.ts`.

#### 3.B.5 Generated files carry no tracker ids (V13-187)

The three emitted comments are rewritten to give the reason. A gate test renders every template and
every schematic (the scaffold matrix the template-baseline fixture already enumerates) and fails on
any `M<nn>`, `X<n>-<n>` or `V<n>-<n>` token in emitted text. **Test:** new
`test/unit/no-tracker-ids.test.ts`.

#### 3.B.6 A refusal never recommends a refused command (V13-225)

The `g app --runtime` refusal suggests `new <name> --workspace --runtime <r>` only for a workspace
runtime; for `cloudflare-workers` it suggests the standalone
`new <name> --runtime cloudflare-workers` and says why. **Test:** `app-command.test.ts` runs the
suggested command through the dispatcher and asserts it is not refused.

#### 3.B.7 The module service JSDoc tells the truth (V13-18)

Covered by D9's wording; with D9 declined, the JSDoc and the post-write line still change to the
conditional wording. **Test:** `service.test.ts`; `generate-command.test.ts` (non-literal providers
→ no "Registered" claim anywhere).

#### 3.B.8 Bounded reads

Every new read (the `@Module` scan for E020, the migration list, `test/support/app.ts` presence)
goes through `readExistingText`/the existing scanners, inside the 1 MiB cap; no new esbuild call.

### 3.C Design security review

- **Flow.** `setu generate` reads project files (`setu.config.ts`, module files, `src/migrations/`,
  `package.json`) and command-line arguments, renders source files and writes them under the project
  write lock, in one transaction.
- **Assets.** The application's data behind generated routes (D1); the developer's source tree
  (rollback, D5); the developer's terminal (output); generated source that later runs (D6).
- **Attacker.** (1) An anonymous visitor to a deployed full-stack app built from generated modules.
  (2) The author of a cloned project directory, who controls every file the CLI reads. (3) A
  `--fields` value pasted from an untrusted source (an issue, a chat), which becomes source code.
- **Obligations the audit probes:**
  - **Generated routes.** Every full-stack `/api` route `g module` writes refuses an anonymous
    request with 401 before the handler runs, for `GET` as well as unsafe methods; a signed-in
    session passes. Positive control: the same route without the middleware answers 200/201
    anonymously.
  - **Code injection through `--fields`.** A field name is accepted only if it matches
    `^[a-z][A-Za-z0-9]*$`, is not a JavaScript reserved word or
    `__proto__`/`constructor`/`prototype`, is not `id`, and is unique; a type only from the fixed
    list. Anything else is refused, exit 2, before any file is planned, with the value echoed
    through `escapeName`. No field value is interpolated except by those rules.
  - **Rollback.** SIGTERM and SIGHUP during a write restore every file the run wrote or moved; a
    second signal during rollback does not interrupt the restore.
  - **Output.** Every project-derived name in a new message (E020, the migration refusal,
    suggestions) goes through `escapeName`; a suggestion is chosen from the CLI's own list, never
    echoed from input.
  - **Bounded work.** §3.B.8; the Levenshtein comparison is bounded by input length (inputs over 64
    characters get no suggestion).
- **Accepted risk: dry runs load the project's Prettier config.** A `--dry-run` of `generate`,
  `add`, `adopt` or `sync` formats its plan with the project's own `prettier.config.*`, as the real
  run does, so its create, update and unchanged lines match what the real run writes (V13-156).
  Loading that config runs project code, the same trust as running the real command. The maintainer
  accepted this on 2026-12-11 (audit F2); `docs/cli.md` says so beside `--dry-run`.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. The CLI's library exports do not change; the generated
`test/support/session.ts` helper is renamed (D2), which is generated output, listed in
`docs/upgrading.md`.

| Exported symbol | Kind | Consumer / real code path that READS it                                                                               |
| --------------- | ---- | --------------------------------------------------------------------------------------------------------------------- |
| None (checked)  | —    | `packages/cli/src/index.ts` gains and loses no export; `suggestName`, `parseFields` and E020 are internal to the CLI. |

### 4.1 Options — every option names its consumer

| Option                                            | Consumer                                                                                                                               | Behavior (per implementation)                                                                       |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `--fields` (D6; `module`, `job`, `event-handler`) | `parseFields` → `SchematicOptions.fields` → `module-files.ts`, `module-full-stack.ts`, `job.ts`, `event-handler.ts`, `test-harness.ts` | Rendered per template as in D6; refused on any other schematic (exit 2) through the flag inventory. |

## 5. Implementation files

| File                                                                                                              | Purpose                                                                                        |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/index.ts`                                                                                                    | Unchanged (no export change).                                                                  |
| `src/schematics/module-files.ts`                                                                                  | D7 update shape; D6 fields.                                                                    |
| `src/schematics/module-full-stack.ts`                                                                             | D1 middleware and guard file; D2 rename; D6 fields; tracker id (3.B.5).                        |
| `src/schematics/test-harness.ts`                                                                                  | D3 `test/support/app.ts` and imports; D6 example payloads.                                     |
| `src/schematics/schema.ts`                                                                                        | D8 near-collision check (input from `SchematicOptions.targetModule`).                          |
| `src/schematics/job.ts`, `src/schematics/event-handler.ts`                                                        | D4 processor factory; D6 payload fields.                                                       |
| `src/schematics/service.ts`                                                                                       | 3.B.7 / D9 wording.                                                                            |
| `src/schematics/migration.ts`                                                                                     | 3.B.3 refusal.                                                                                 |
| `src/schematics/registry.ts`                                                                                      | `fields` on `SchematicOptions`.                                                                |
| `src/utils/fields.ts` (new)                                                                                       | D6 parser and validation.                                                                      |
| `src/commands/generate.ts`                                                                                        | 3.B.1 hint; 3.B.4 schematic suggestion; D8/3.B.3 refusals; dry-run collision rule; `--fields`. |
| `src/commands/add.ts`                                                                                             | 3.B.2 dry run; 3.B.4 package suggestion; D3 guidance text.                                     |
| `src/commands/app.ts`                                                                                             | 3.B.6 refusal; 3.B.2 formatted dry run.                                                        |
| `src/commands/plugin-commands.ts`                                                                                 | 3.B.4 command suggestion.                                                                      |
| `src/commands/workspace.ts`, `src/commands/adopt.ts`, `src/commands/devtool.ts`                                   | 3.B.2 through the shared classifier.                                                           |
| `src/workspace/compose.ts`                                                                                        | `dryRunLine` on `classifyFiles`.                                                               |
| `src/utils/file-writer.ts`                                                                                        | 3.B.2 collision-only refusal output.                                                           |
| `src/flags.ts`                                                                                                    | `suggestName`; `--fields` in the generate inventory.                                           |
| `src/main.ts`                                                                                                     | D5 signals.                                                                                    |
| `src/diagnostics/ids.ts`, `src/diagnostics/modules.ts`, `src/diagnostics/render.ts`                               | D9 E020.                                                                                       |
| `src/templates/project-files.ts`                                                                                  | D3 app test import and `test/support/app.ts` at `new`.                                         |
| `src/templates/full-stack-app-files.ts`, `src/templates/full-stack.ts`, `src/templates/full-stack-build-files.ts` | D1 README text; 3.B.5 comments.                                                                |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                       | src covered                                            | Key assertions                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `test/unit/schematics/module.test.ts`                                                                           | `module-files.ts`                                      | D7 `Object.assign` update applies a hand-added field; D6 fields per style.                                                                |
| `test/unit/schematics/module-full-stack.test.ts`                                                                | `module-full-stack.ts`                                 | D1 middleware on every route, guard file create-only; D2 names; D6.                                                                       |
| `test/unit/schematics/test-harness.test.ts`                                                                     | `test-harness.ts`                                      | D3 import of `createTestApplication`; Workers unchanged.                                                                                  |
| `test/unit/schematics/schema.test.ts`                                                                           | `schema.ts`                                            | D8 refusal table (`order`/`orders`, `category`/`categories`, `box`/`boxes`) and a distinct name.                                          |
| `test/unit/schematics/job.test.ts`, `event-handler.test.ts`                                                     | `job.ts`, `event-handler.ts`                           | D4 factory present without queue-plugin and type-checks; D6 payload.                                                                      |
| `test/unit/schematics/service.test.ts`                                                                          | `service.ts`                                           | 3.B.7 wording.                                                                                                                            |
| `test/unit/schematics/migration.test.ts`                                                                        | `migration.ts`                                         | 3.B.3.                                                                                                                                    |
| `test/unit/schematics/registry.test.ts`                                                                         | `registry.ts`                                          | `fields` passes through.                                                                                                                  |
| `test/unit/fields.test.ts` (new)                                                                                | `utils/fields.ts`                                      | Grammar, every refusal class from §3.C, `escapeName` on echo.                                                                             |
| `test/unit/generate-command.test.ts`                                                                            | `generate.ts`                                          | 3.B.1, 3.B.3, 3.B.4, D8, dry-run collision output, `--fields` refused on other schematics.                                                |
| `test/unit/commands/add.test.ts`, `add-backend-guidance.test.ts`                                                | `add.ts`                                               | 3.B.2 classified lines plus guidance; 3.B.4; D3 text.                                                                                     |
| `test/unit/app-command.test.ts`                                                                                 | `app.ts`                                               | 3.B.6 suggested command accepted; formatted dry run.                                                                                      |
| `test/unit/plugin-commands.test.ts`                                                                             | `plugin-commands.ts`                                   | 3.B.4.                                                                                                                                    |
| `test/unit/workspace-command.test.ts`, `adopt-command.test.ts`, `devtool-planner.test.ts`, `reallocate.test.ts` | `workspace.ts`, `adopt.ts`, `devtool.ts`, `compose.ts` | `unchanged` for byte-identical files.                                                                                                     |
| `test/unit/file-writer.test.ts`                                                                                 | `file-writer.ts`                                       | Collision → refusals only.                                                                                                                |
| `test/unit/flags.test.ts`                                                                                       | `flags.ts`                                             | `suggestName` table, 64-char bound.                                                                                                       |
| `test/unit/main-node-runtime.test.ts`; `test/e2e/sigint-scaffold.test.ts`                                       | `main.ts`                                              | D5.                                                                                                                                       |
| `test/unit/diagnostics-modules.test.ts`, `finding-ids.test.ts`, `test/e2e/check-e2e.test.ts`                    | `diagnostics/*`                                        | D9.                                                                                                                                       |
| `test/unit/templates.test.ts`, `full-stack-template.test.ts`                                                    | `project-files.ts`, full-stack templates               | D3 at `new`; D1 README text.                                                                                                              |
| `test/unit/no-tracker-ids.test.ts` (new)                                                                        | all templates and schematics (output)                  | 3.B.5.                                                                                                                                    |
| `test/e2e/scaffold-runs-features-e2e.test.ts` (cases in `scaffold-runs-cases.ts`)                               | generated output booted                                | D1 401/200, D3 offline after `add cache --store redis`, D4 `g job` → `add queue` → check 0, D6 per template, D7 PATCH a hand-added field. |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143f-generate-output
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm run ci:local --shard cli          # never the CLI member unsharded; through setu-suite-queue
pnpm run test:deno-lane
pnpm run release:publish --dry-run
# merge gate (CLAUDE.md): ci:local --include compat --include node-build, audit:ci, check:browser,
# CodeRabbit CLI, code-review + docs-claims, and the committed-tree security audit (§3.C)
```

Implementers end with `setu-handback-gate --no-suites`; the reviewing session runs the full
`setu-handback-gate` and must see `HANDBACK OK` before review.

## 8. Risks & mitigations

- M147 (`feat/m147-account-flows`, unmerged) edits `commands/add.ts` and
  `templates/project-files.ts` → keep this milestone's edits there small (3.B.2, 3.B.4, D3), and
  merge `develop` once M147 lands, before the final gate.
- D6 widens every module renderer → land it as its own piece after D1–D5, D7 and the repairs, so a
  fields regression cannot hide a regression fix.
- Scaffold-runs cases cost minutes each → add them to the existing shards' case table, not a new
  shard; run only the touched shard in fix rounds.
- A crafted project file read by E020 → existing caps and scanners only (3.B.8).

## 9. Out of scope

- Route naming for `g controller` (part of V13-185): no surveyed generator names routes; held for a
  later CLI letter if the published re-run still shows the rewrite.
- A bearer-token arm in `requireSignedIn`: the comment points to `requireAuth` once an auth arm
  exists; wiring it is the auth arm's job (`setu add auth`).
- Journaled recovery after SIGKILL or power loss (D5 keeps E003 as the report).
- Source-reading hardening (Babel AST, time budget): the follow-up milestone named in §0.

## Appendix — decision tables (D1–D9)

Framework facts below come from two primary-source surveys run 2026-12-09. "(not verified)" marks a
claim the survey could not confirm from the source.

### D1 — full-stack `/api` routes and sign-in (V13-186)

**Decision:** whether a full-stack `/api/<name>` route that `g module` writes is behind the
template's sign-in. **Context:** `module-full-stack.ts:162-208` writes four routes with no
middleware and a "Not behind sign-in" comment; `requireUser` (`full-stack-app-files.ts:392-436`)
guards pages only. X113: every builder shipped the open route; X115's API-shaped app kept it open.

| Option                     | What it does                                                                                                                                                                                     | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Developer impact and way out                                                                                                                                                                                            | Cost and effect                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **A (decided 2026-12-09)** | Every generated full-stack `/api` route carries `middleware: [requireSignedIn]` from a create-only, app-owned `src/shared/require-signed-in.ts` (session `userEmail`, else 401 Problem Details). | Rails 8 `rails g authentication` puts `before_action :require_authentication` on `ApplicationController`, so scaffolded controllers are guarded unless they call `allow_unauthenticated_access` ([authentication.rb.tt](https://github.com/rails/rails/blob/main/railties/lib/rails/generators/rails/authentication/templates/app/controllers/concerns/authentication.rb.tt)); Phoenix 1.8 tells you to add generated LiveView routes inside the authenticated `live_session` and passes `current_scope` to the context ([phoenix.hexdocs.pm/scopes.html](https://phoenix.hexdocs.pm/scopes.html)). | Callers of a generated `/api` route without a session get 401. A route meant to be public drops the middleware entry; the guard file is the app's to edit, e.g. to accept a bearer principal once `setu add auth` runs. | Medium: one schematic, one guard file, tests use `signedInSession`, three docs. Closes V13-186 for both shapes. |
| B                          | Guard only `--page --api` routes (the ROADMAP outcome's minimum); a module without `--page` stays open.                                                                                          | Laravel `make:controller --resource` adds no auth; routes are grouped under `auth` by hand in `routes/web.php` ([laravel.com/docs/12.x/controllers](https://laravel.com/docs/12.x/controllers)).                                                                                                                                                                                                                                                                                                                                                                                                    | X115's API-shaped app stays open; two rules for one template. Way out: add the middleware by hand.                                                                                                                      | Small. Leaves half the row.                                                                                     |
| C                          | Keep open routes; strengthen the comment and docs.                                                                                                                                               | NestJS `nest g resource` writes no guard ([docs.nestjs.com/recipes/crud-generator](https://docs.nestjs.com/recipes/crud-generator)); AdonisJS attaches `middleware.auth()` in the routes file by hand ([docs.adonisjs.com/guides/basics/controllers](https://docs.adonisjs.com/guides/basics/controllers)).                                                                                                                                                                                                                                                                                         | Four of four builders already read the comment and left it.                                                                                                                                                             | None. Row stays open.                                                                                           |

**Why A:** the template already has a sign-in, so the secure default (§13.4) costs one middleware
line, as Rails 8 does.

### D2 — test helper names (V13-188)

**Decision:** what the generated test helper that returns an anonymous session is called.
**Context:** `module-full-stack.ts:293` names it `signedSession()` beside `signedInSession()`
(`:320`); two builders expected a signed-in session from the name.

| Option                     | What it does                                              | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Developer impact and way out                                                                                                                                                                               | Cost and effect            |
| -------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| **A (decided 2026-12-09)** | Rename to `anonymousSession()`; keep `signedInSession()`. | Sign-in helpers name sign-in: Devise `sign_in` ([wiki](<https://github.com/heartcombo/devise/wiki/How-To:-Test-controllers-with-Rails-(and-RSpec)>)), Rails 8 `sign_in_as` ([session_test_helper.rb.tt](https://github.com/rails/rails/blob/main/railties/lib/rails/generators/test_unit/authentication/templates/test/test_helpers/session_test_helper.rb.tt)), Laravel `actingAs`/`actingAsGuest` ([laravel.com/docs/12.x/http-tests](https://laravel.com/docs/12.x/http-tests)), Phoenix `log_in_user` ([conn_case.exs.eex](https://github.com/phoenixframework/phoenix/blob/main/priv/templates/phx.gen.auth/conn_case.exs.eex)). No anonymous-session-plus-CSRF helper found. | Generated tests that import `signedSession` break on regeneration; `session.ts` is CLI-regenerated and generated tests are rewritten in the same run. Hand-written tests rename the import (upgrade step). | Small.                     |
| B                          | Rename to `csrfSession()` (the finding's suggestion).     | Laravel and Django disable CSRF in tests instead ([docs.djangoproject.com testing tools](https://docs.djangoproject.com/en/5.2/topics/testing/tools/)); no analogue found.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Same break as A; the name says what it carries, not that nobody is signed in.                                                                                                                              | Small.                     |
| C                          | Keep the name; reword the JSDoc.                          | no analogue found                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | No break; the name still misleads an agent.                                                                                                                                                                | Tiny. Row stays half open. |

**Why A:** beside `signedInSession`, "anonymous" is the word that tells the two apart.

### D3 — offline generated tests after a networked backend (V12-70)

**Decision:** how a test generated after `setu add cache --store redis` (or a broker, or SMTP) stays
offline. **Context:** `test-harness.ts:211-235` and `project-files.ts:2346-2381` boot the real
config; `add.ts:4534-4596` prints a `without`/`overrides` call but edits no test, so later tests
need Redis.

| Option                     | What it does                                                                                                                                                                                      | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                               | Developer impact and way out                                                                                             | Cost and effect                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| **A (decided 2026-12-09)** | One app-owned, create-only `test/support/app.ts` (`createTestApplication()`) that every generated non-Workers test imports; `add`'s guidance names it as the one place for `without`/`overrides`. | Rails' generated `config/environments/test.rb` sets `cache_store = :null_store` ([test.rb.tt:27](https://github.com/rails/rails/blob/main/railties/lib/rails/generators/rails/app/templates/config/environments/test.rb.tt)); Laravel's `phpunit.xml` sets `CACHE_STORE=array`, `QUEUE_CONNECTION=sync` ([phpunit.xml](https://github.com/laravel/laravel/blob/12.x/phpunit.xml)). Both are one app-owned place. | One edit keeps every current and future generated test offline. The file is the app's; `setu check` does not compare it. | Medium: harness, app test, three guidance lines, a scaffold-runs case. |
| B                          | A CLI-owned `test/support/app.ts` regenerated by `add`/`sync` with overrides derived from the config's backends.                                                                                  | NestJS `overrideProvider` is per test, by hand ([docs.nestjs.com/fundamentals/testing](https://docs.nestjs.com/fundamentals/testing)); no generator derives it.                                                                                                                                                                                                                                                  | No hand edit; but backend detection must classify every arm of every plugin, and a hand edit is overwritten.             | Large; a new detector to keep in step with every `add` arm.            |
| C                          | `g module` prints the override hint when the config names a networked store.                                                                                                                      | no analogue found                                                                                                                                                                                                                                                                                                                                                                                                | Every module needs the same hand edit.                                                                                   | Small. Row stays half open.                                            |

**Why A:** the frameworks keep test backends in one app-owned place, and it needs no detection.

### D4 — `g job` without queue-plugin (V12-85)

**Decision:** what `g job` writes in a project without queue-plugin, so following its hint wires the
job. **Context:** `job.ts:98-161` writes `run<P>Job` only; after `add queue` the jobs seam
(`seams/jobs.ts:17-19`, `artifact-scanner.ts:300-318`) wants `create<P>JobProcessor` and reports
`setu.E001`.

| Option                     | What it does                                                                                                                                                   | What frameworks do                                                                                                                                                                                                                                                                                                                                           | Developer impact and way out                                                                                                                      | Cost and effect                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **A (decided 2026-12-09)** | The standalone file also exports a structurally typed `create<P>JobProcessor`; after `add queue` the barrel registers it. `run<P>Job` stays for the scheduler. | Rails `g job` writes a job that runs on the default in-process `:async` adapter with no backend installed ([railtie.rb](https://github.com/rails/rails/blob/main/activejob/lib/active_job/railtie.rb)); Laravel `make:job` writes a `ShouldQueue` class without checking the backend ([laravel.com/docs/12.x/queues](https://laravel.com/docs/12.x/queues)). | `g job` then `add queue` leaves a wired job and a passing `setu check`. A scheduler-only job keeps working; the unused factory costs a few lines. | Small: one template, one scaffold-runs case. |
| B                          | Refuse `g job` without queue-plugin: "run setu add queue first".                                                                                               | NestJS BullMQ has no processor generator and fails at runtime without Redis ([docs.nestjs.com/techniques/queues](https://docs.nestjs.com/techniques/queues)).                                                                                                                                                                                                | Loses the scheduler-only use; one more command first.                                                                                             | Small.                                       |
| C                          | `add queue` rewrites existing standalone jobs into processors.                                                                                                 | no analogue found                                                                                                                                                                                                                                                                                                                                            | Edits developer-owned files.                                                                                                                      | Medium; an editor for hand-changed files.    |

**Why A:** one file shape works before and after `add queue`, as Rails and Laravel jobs do.

### D5 — SIGTERM and SIGHUP (V13-147)

**Decision:** which signals roll a CLI write back, and what exit code each gives. **Context:**
`main.ts:31,85` aborts on SIGINT only; the README (`:180-182`) says SIGTERM leaves files; V13-147's
re-run after SIGTERM exited 0 with unregistered controllers.

| Option                     | What it does                                                                                      | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                | Developer impact and way out                                                                                                                                                       | Cost and effect                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **A (decided 2026-12-09)** | SIGINT, SIGTERM and SIGHUP abort one controller and roll back; exit 128 + signal (130, 143, 129). | git pushes one cleanup handler for SIGINT, SIGHUP, SIGTERM, SIGQUIT and SIGPIPE, removes its tempfiles and lockfiles, then re-raises the signal ([sigchain.c](https://github.com/git/git/blob/master/sigchain.c), [tempfile.c](https://github.com/git/git/blob/master/tempfile.c)); POSIX reports death by signal as a status above 128 ([XCU 2.8.2](https://pubs.opengroup.org/onlinepubs/9699919799/utilities/V3_chap02.html)). | CI and process managers that stop a run get a clean tree and a status that names the signal. Scripts that matched exit 130 only for any interrupt see 143/129 for the new signals. | Small: signal wiring, reason on the abort, README. |
| B                          | Same rollback; every interrupt exits 130.                                                         | no analogue found (git re-raises).                                                                                                                                                                                                                                                                                                                                                                                                | One code to match; the status no longer says which signal.                                                                                                                         | Small.                                             |
| C                          | Keep SIGINT only; document it.                                                                    | Thor rescues only `EPIPE` in the excerpt read (not verified as complete).                                                                                                                                                                                                                                                                                                                                                         | V13-147 stays.                                                                                                                                                                     | None.                                              |

**Why A:** git's shape, and SIGINT keeps its documented 130.

### D6 — `--fields` (V13-185)

**Decision:** whether generators take a field list, and which ones. **Context:**
`module-files.ts:19-39` and `module-full-stack.ts` hard-code `name`; `job.ts`/ `event-handler.ts`
hard-code `{ id }`; agent builders rewrote these in every build (30–47% of hand-written feature
code).

| Option                     | What it does                                                                                                                                     | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                   | Developer impact and way out                                                                                                                             | Cost and effect                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **A (decided 2026-12-09)** | `--fields name:type,…` (`string`, `number`, `boolean`, `?` optional) on `g module`, `g job` and `g event-handler`; default unchanged without it. | Rails `g scaffold post title:string body:text` ([generated_attribute.rb](https://github.com/rails/rails/blob/main/railties/lib/rails/generators/generated_attribute.rb), [guide](https://guides.rubyonrails.org/command_line.html)); Phoenix `phx.gen.html … name:string age:integer` ([phx.gen.schema](https://phoenix.hexdocs.pm/Mix.Tasks.Phx.Gen.Schema.html)). No job/event payload list found. | Agents generate the real shape once instead of rewriting it. A wrong type is refused before writing; anything outside the three types is edited by hand. | Large: every module renderer, a parser, per-template tests. Built last (§8). |
| B                          | `--fields` on `g module` only.                                                                                                                   | Same Rails and Phoenix sources; Laravel `make:model`, NestJS `g resource` and AdonisJS `make:model` take none ([laravel.com/docs/12.x/eloquent](https://laravel.com/docs/12.x/eloquent)).                                                                                                                                                                                                            | Job and event payloads stay `{ id }`.                                                                                                                    | Medium-large.                                                                |
| C                          | No option; keep defaults and close the row as declined.                                                                                          | NestJS, Laravel, AdonisJS.                                                                                                                                                                                                                                                                                                                                                                           | Placeholder rewriting continues.                                                                                                                         | None.                                                                        |

**Why A:** Rails and Phoenix show the module form works; the same parser makes the payload form
nearly free.

### D7 — the module `update` (V13-14)

**Decision:** how the generated `update` applies the request body. **Context:** `module-files.ts:96`
writes `name: body.name ?? current.name`, so a field added to `Create<P>Body` is ignored by PATCH;
`Create<P>Body.partial()` yields `?: T | undefined`, which a plain spread cannot assign under
`exactOptionalPropertyTypes`.

| Option                     | What it does                                                                                                                                                                  | What frameworks do                                                                                                                                                                                                                                                                                                                                                    | Developer impact and way out                                         | Cost and effect |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------- |
| **A (decided 2026-12-09)** | The service writes `Object.assign({}, current, body, { id })`, with `Update<P>Body = Create<P>Body.partial()` unchanged. Compiles under `exactOptionalPropertyTypes`, probed. | Rails scaffold `update(post_params)` applies every permitted attribute ([controller.rb.tt](https://github.com/rails/rails/blob/main/railties/lib/rails/generators/rails/scaffold_controller/templates/controller.rb.tt)); NestJS `UpdateDto extends PartialType(CreateDto)` ([docs.nestjs.com/techniques/validation](https://docs.nestjs.com/techniques/validation)). | A hand-added field reaches PATCH with no service edit.               | Small.          |
| B                          | One `field: body.field ?? current.field` line per field.                                                                                                                      | no analogue found                                                                                                                                                                                                                                                                                                                                                     | Every hand-added field needs a service edit; the regression's shape. | Small.          |
| C                          | Build `Update<P>Body` from `exactOptional` fields with a typed mapping helper (a cast), then spread.                                                                          | no analogue found                                                                                                                                                                                                                                                                                                                                                     | Works; a cast in generated code.                                     | Small.          |

**Why A:** it restores the 0.12.0 behaviour without the cast or the dead fallback V12-99 removed.

### D8 — `g schema --module` near the module's own schemas file (V12-65)

**Decision:** what `g schema order --module orders` does. **Context:** `schema.ts:9-27` writes
`order.schemas.ts` beside `orders.schemas.ts`.

| Option                     | What it does                                                                                                                           | What frameworks do                                                                                                                                                                                                                    | Developer impact and way out                                                          | Cost and effect    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------ |
| **A (decided 2026-12-09)** | Refuse, exit 1, when the name equals the module's or differs only by a plural ending; name the module's file; suggest a distinct name. | NestJS keeps DTOs in `dto/` ([crud-generator](https://docs.nestjs.com/recipes/crud-generator)); Laravel puts requests in `app/Http/Requests` ([validation](https://laravel.com/docs/12.x/validation)). No near-collision check found. | The shape is added to `orders.schemas.ts` by hand or generated under a distinct name. | Small.             |
| B                          | Write module schemas under `src/modules/<m>/schemas/`.                                                                                 | NestJS `dto/` folder.                                                                                                                                                                                                                 | A new folder the module scanner and `setu check` must learn.                          | Medium.            |
| C                          | Append the export to `<m>.schemas.ts`.                                                                                                 | no analogue found                                                                                                                                                                                                                     | The CLI edits a developer-owned file.                                                 | Medium; an editor. |

**Why A:** the defect is the near-identical name, and a refusal fixes it without new layout.

### D9 — `setu check` and a module class missing from `@Module` (V13-18)

**Decision:** whether `setu check` reports a class-based module's service or controller that its
`@Module` does not list. **Context:** `generate.ts:697-717` prints advice when `providers` is not a
plain list, while the file's JSDoc (`service.ts:76`) says it is registered; `setu check` is silent.

| Option                     | What it does                                                                                                                                    | What frameworks do                                                                                                        | Developer impact and way out                                                                                 | Cost and effect                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| **A (decided 2026-12-09)** | New `setu.E020`: an `@Injectable`/`@Controller` class in a module's `*.service.ts`/`*.controller.ts` the module's `@Module` does not reference. | NestJS fails at boot: "Nest can't resolve dependencies" (not verified for an unlisted controller); no static check found. | The V13-18 project fails `check` with the file and the array to add it to. Silencing works like any finding. | Medium: one diagnostic, ids, render, tests. |
| B                          | Only correct the JSDoc and the printed line.                                                                                                    | no analogue found                                                                                                         | The wiring gap is visible once, at generate time.                                                            | Small.                                      |

**Why A:** M143g's rule: a wiring fix ships with the `setu check` finding that catches it.
