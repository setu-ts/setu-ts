# Milestone 154 — Generated projects and project pages (`@setu-ts/cli`)

> **Status:** Planning; decisions D1–D6 wait for the maintainer. Branch:
> `feat/m154-generated-projects`. `main` is protected. Base: `b0642e6b2`. Building starts after
> `fix/public-names-and-exports` has merged, and after the maintainer names who implements each
> piece.

## 0. Objective & scope

A new project should reach a working database, real sign-in and complete pages without the developer
writing wiring that is the same in every project. What a user is, who may do what, and every table
of the application stay with the application.

Every gap in the ROADMAP was checked against a project generated from this commit
(`setu new shop --template full-stack`, `add database --type drizzle`, `add auth`,
`g module projects --page --fields …`, and a `rest` project):

| ROADMAP item                               | What is there today                                                                                                                       | What is left                                            | Whose job                                                               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------- |
| Detail, edit, delete pages                 | The service already has `get`, `update`, `delete`; only the list page is written                                                          | Two pages, and a list of every field                    | Shared: the framework writes the pages, the application decides who may |
| "Does deleting belong in every service?"   | Every generated service already has `delete`, and `/api` has `DELETE`                                                                     | Nothing; dropped                                        | —                                                                       |
| Ready-made sign-in                         | `auth` arm is wired; the form accepts any password; a guide page lists six files to change by hand                                        | Those edits, a user table and a first user              | Shared: the check and session are the framework's, the user is not      |
| "Is sign-in part of the template?"         | The full-stack template has no database, so it has nowhere to keep a user                                                                 | Nothing; it has to be a command                         | —                                                                       |
| Database files                             | Written: `drizzle.config.ts`, Compose, dotenv files, scripts, test address and its guard                                                  | Client, registration, closing the pool, an empty schema | Framework for the wiring, application for the tables                    |
| Tests leave rows                           | Most generated tests delete their record. Three do not: the page e2e test, the REST e2e test and the REST "clears an optional field" test | Those three                                             | Framework for tests it writes, application for its own                  |
| Check: table missing from `drizzleTables`  | The application starts; the first `getRepository` names the entity and the option                                                         | Nothing for new projects (§3.2); see D5                 | Application: leaving a table out can be deliberate                      |
| Check: repository name that does not exist | The same error, at the first call                                                                                                         | A finding before the code runs                          | Framework: such a call always fails                                     |
| Known-issues page                          | README points at the CHANGELOG, where only three early sections have one                                                                  | The page                                                | Project                                                                 |
| Coding-agent benchmark                     | A private exercise (X112) has the method, hidden tests and controls                                                                       | A public, repeatable version                            | Project, outside this repository                                        |

- **In scope:** `packages/cli`; two additive changes in `packages/database-plugin` (§3.1); guide
  pages; the known-issues page.
- **NOT this milestone:** Prisma client files; registration, password reset and roles; moving a
  module's sample `Map` to a repository; the benchmark's repository (§3.8); everything in M153.

### Proposed split and order

| Part     | Contents                                                             | Needs                           | Branch and gate                                         |
| -------- | -------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------- |
| **154a** | Database files, module pages, test clean-up, the check, known issues | the names branch merged         | this branch, one PR; screenshots before the page commit |
| **154b** | Sign-in                                                              | 154a (client, table map, pages) | `feat/m154b-sign-in`, one PR; **security audit**        |
| **154c** | Benchmark                                                            | a published release with 154a–b | its own repository; no framework PR                     |

Inside 154a the order is: database files, check, pages with the test clean-up, known-issues page.
The database work (`add.ts`, `add-database.ts`) and the page work (`module-full-stack.ts`) touch
different files, so they can be built at the same time. Two PRs, not four, because each push runs
the full CI matrix. Sign-in is separate because it alone crosses a trust boundary.

## 1. Contracts verified from SOURCE (not names)

| Reference                                 | Source (file:line)                                                                     | Verified surface / fact                                                                                                            |
| ----------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Page path and route id                    | `packages/cli/src/schematics/module-full-stack.ts:56`, `:61`                           | `app/routes/_app/<name>._index.tsx`, `routes/_app/<name>._index`                                                                   |
| Generated service                         | `packages/cli/src/schematics/module-full-stack.ts:254-400`                             | `parse`, `parsePatch`, `list`, `get`, `create`, `update`, `delete`, over a process-local `Map`                                     |
| Generated `DELETE /api/<name>/:id`        | `packages/cli/src/schematics/module-full-stack.ts:493`                                 | Any signed-in session may delete                                                                                                   |
| Refusal to overwrite a page               | `packages/cli/src/commands/generate.ts:871-884`                                        | `--page` refuses when `/<name>` exists                                                                                             |
| `setu add database` tool files            | `packages/cli/src/commands/add-database.ts:466`, `:619`                                | Writes the config and names `src/database/schema.ts`; nothing writes that file                                                     |
| Printed Drizzle registration              | `packages/cli/src/commands/add.ts:3817`, `:3927`, `:4147`                              | Only the memory arm is written; the Drizzle arm and the client advice are printed                                                  |
| A client in its own module                | `packages/cli/src/templates/vector-store-module.ts:185-195`                            | Precedent: a factory under `src/` reads the address and passes `onClose: () => db.$client.end()`                                   |
| Drizzle adapter, tables                   | `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts:521-525`             | `connect()` refuses an absent **and** an empty map; no test or doc names that message                                              |
| Drizzle adapter, unknown entity           | `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts:1048-1051`           | Throws, naming the entity and `options.drizzleTables`                                                                              |
| Drizzle adapter, disconnect               | `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts:612-619`             | Drops its references; never ends the pool                                                                                          |
| Option carrying                           | `packages/database-plugin/src/plugin/database-plugin.ts:690-712`                       | An option not named in `carry(…)` is lost at the plugin boundary                                                                   |
| Close order                               | `packages/kernel/src/lifecycle/lifecycle-manager.ts:261-275`, `database-plugin.ts:596` | Close hooks run last-registered first; the plugin closes its service in `onClose`                                                  |
| `onClose` options elsewhere               | `packages/vector-store-plugin/src/adapters/qdrant/qdrant-store.ts:99`, `:367`          | Same name and meaning: called once after the adapter closes                                                                        |
| Nested transactions                       | `docs/database-transactions.md:198-216`, `:324`                                        | Only the unit of work or a nested `transaction()` joins; a plain `getRepository()` does not                                        |
| `PasswordHasher`                          | `packages/auth-plugin/src/services/password-hasher.ts:269`, `:313`                     | `hash(secret)`; `verify(stored \| null \| undefined, secret)` does the same work with no stored hash; needs runtime services       |
| Password-only sign-in                     | `docs/auth-sign-in.md:279-347`                                                         | `auth: { signIn: { providers: [] } }` is enough for `IAuthSessionService.signIn` and `signOut`                                     |
| Files a real sign-in changes              | `docs/auth-sign-in.md:268-277`                                                         | Config, login page, `require-user`, home page, `require-signed-in`, test sign-in; `logout.tsx` clears the session itself           |
| `rateLimitMiddleware`                     | `docs/auth-limits-events.md:174-204`                                                   | From `@setu-ts/auth-plugin`: `policyName`, `windowMs`, `max`, optional `store`, `keyGenerator`                                     |
| `--strict`                                | `packages/cli/src/diagnostics/render.ts:533`                                           | Every finding becomes an error; there is no level below a warning                                                                  |
| Generated `check` script                  | `packages/cli/src/templates/project-files.ts:1941`, `:2115`                            | Runs `setu check` without `--strict`                                                                                               |
| Earlier new warnings                      | `docs/upgrading.md:1479`, `:1965`, `:2233`                                             | `W009`–`W012` were on at once, each with an upgrade step                                                                           |
| Source reader for checks                  | `packages/cli/src/diagnostics/project-sources.ts:52`                                   | Reads `src/` with limits and reports `complete: false` when it could not read everything                                           |
| Drizzle itself (0.45, probed 2027-01-01)  | `drizzle-orm`, `drizzle-kit` 0.31.11                                                   | `is(value, Table)` is true for tables only, not enums, relations or views; `generate` on an empty schema exits 0 and writes no SQL |
| Prisma itself (7.10.1, probed 2027-01-01) | `prisma`                                                                               | `generate` on a schema without models exits 0, but the client is generated code a fresh clone lacks until `db:generate` has run    |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                               | Resolution (picked side)                                          | Doc deliverable (same PR)                        |
| --- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------ |
| C1  | ROADMAP lists two check findings; the generated table map makes one of them impossible in new projects | One finding (D5)                                                  | ROADMAP section 154                              |
| C2  | README says the CHANGELOG holds each release's known limitations; only three early sections do         | The new page holds them                                           | README, lines 42 and 424                         |
| C3  | The database README tells the application to close its pool, and shows no place to do it               | `onClose` (§3.1)                                                  | `packages/database-plugin/README.md`, agent card |
| C4  | The sign-in guide describes six hand edits for the full-stack template and leaves out `logout.tsx`     | The command first, the hand edits below it, with the seventh file | `docs/auth-sign-in.md` (154b)                    |

## 3. Design decisions

Each decision states the recommended choice. The ones marked **(D1)** to **(D6)** are with the
maintainer; a different answer changes the section before building starts.

### 3.1 Database files from `setu add database --type drizzle` (D3)

- **Decision:** on Node, Bun and Deno the command also writes two files and the registration:
  - `src/database/schema.ts`: a comment that says how to export a table, and `export {};`. No table.
  - `src/database/client.ts`: `databaseOptions()`, a factory that reads `DATABASE_URL` when called
    (importing the file opens nothing), builds the pool with `connectionTimeoutMillis: 5000` and an
    `'error'` listener, and returns `{ drizzleInstance, drizzleTables, onClose }`. SQLite uses
    `@libsql/client`, as the command already does.
  - The registration in `setu.config.ts`:
    `database: { type: 'drizzle', options: databaseOptions() }` in a starter,
    `DatabasePlugin({ … })` elsewhere, through the code that already writes arms.
  - `pg` or `@libsql/client` moves from "install it yourself" to the project's dependencies.
- **When it writes:** only when neither file exists, the configuration registers no database and the
  command can edit it. Otherwise the output is what it is today. Workers keep their D1 text.
- **Two additive changes in `database-plugin`:**
  - `onClose` on the Drizzle options, called once after the adapter has disconnected, also when
    startup fails after `connect()`. A plugin written for the application cannot do this in the
    right order: close hooks run last-registered first, so its pool would end before the database
    plugin has closed.
  - An empty `drizzleTables` is accepted; an absent one is still refused. Without this, a project
    could not start until its first table exists. Asking for a repository still fails by name.
- **Why:** this is the same code in every project, and the order of closing is easy to get wrong.
  The tables are the application's, so none is invented.
- **Drizzle only.** A Prisma client is generated code, so a registration that imports it fails to
  type-check in a fresh clone. Prisma keeps its printed advice.
- **Test home:** `add-database-files.test.ts`, `drizzle-on-close.test.ts`, the scaffold boot gate.

### 3.2 The table map cannot miss a table

- **Decision:** `client.ts` imports the schema as a namespace and builds `drizzleTables` from every
  export for which `is(value, Table)` holds. An entity's name is its export's name.
- **Why:** adding a table is one edit in one file. Passing the namespace itself would fail, because
  an exported enum is a function and `connect()` refuses it.
- **Test home:** `add-database-files.test.ts` runs the rendered expression on a table, an enum, a
  relation and a view.

### 3.3 Module pages (D1)

- **Decision:** `setu g module <name> --page` writes three route files instead of one:
  - `<name>._index.tsx`: the form as today, and a table with every field; the first links to the
    record.
  - `<name>.$id._index.tsx`: every field, a link to the edit page and a delete form. Its action does
    nothing but delete.
  - `<name>.$id.edit.tsx`: the create form's inputs filled in. Its action does nothing but update.
- A missing record answers 404. Every action uses the CSRF field, `requireUser`, `pageAction` and a
  303 redirect, as the create action does, and works without JavaScript. The delete button asks for
  confirmation when JavaScript runs.
- **Who may delete:** any signed-in user, as the generated `DELETE /api` route already allows. One
  action per page means `pagePolicies` can restrict it by route id alone, and a comment on the
  action names that key. To leave deleting out, remove the form and the action.
- The collision check also covers the two new paths. A module that already has its page is refused,
  as today, so no existing project changes.
- Optional fields: an empty input clears the field, and an unticked checkbox saves `false`. The edit
  action therefore sends every field to `parsePatch`.
- **Gate:** screenshots of the three pages, light and dark, go to the maintainer before the commit.
- **Test home:** `module-pages.test.ts`, `full-stack-modules-e2e.test.ts`.

### 3.4 Generated tests remove what they create (D4)

- **Decision:** the three tests in §0 that leave a record delete it in their `finally` block: the
  page test through the delete form, the REST tests through `DELETE`. Nothing empties tables and no
  new script is added.
- A test that is killed can leave a row. It is in the test database, which the existing guard keeps
  apart from the development one, and generated names carry a random id.
- **Why:** emptying tables between tests would delete the rows of other test files, which Node runs
  at the same time in separate processes. A transaction per test does not reach a server the test
  calls over HTTP, and a plain `getRepository()` does not join it.
- **Docs:** `docs/cli-generate.md` gets a short paragraph on both facts for an application's own
  tests.
- **Test home:** `generated-tests-clean-up.test.ts`; the real PostgreSQL suite counts rows before
  and after.

### 3.5 Ready-made sign-in (D2, part 154b)

- **Decision:** `setu add auth --sign-in`, a new option, never the default. It needs the functional
  full-stack template and the files of §3.1, and names the missing command otherwise. It writes:
  - `src/database/user-table.ts` with `id`, a unique `email`, `passwordHash` and `createdAt`, and
    one `export * from './user-table.ts';` line at the end of `schema.ts`.
  - `src/modules/account/` with the request-bound service of the guide. It looks the user up through
    the database capability, calls `PasswordHasher.verify` also when there is no such user, renews
    an old hash, and signs in with `{ id, claims: { email } }`.
  - `src/modules/account/add-user.ts` and a `user:add` script: one email as an argument, the
    password from a hidden prompt or standard input, never from an argument.
  - `auth: { signIn: { providers: [] } }` and a `pagePolicies` entry that limits the login action
    per client address (20 in 15 minutes, both numbers visible in `setu.config.ts`).
  - The seven files of C4, each only when it still holds what the CLI wrote.
- **All or nothing:** when one of the seven was edited, the command writes nothing, names the files
  and links the guide.
- **Left to the application, and said so in the output:** registration, password rules, password
  reset, roles, extra user fields, and a limit per email, which can lock an owner out.
- Emails are trimmed and lower-cased in one shared function, used for both writing and looking up.
- **Test home:** `add-auth-sign-in.test.ts`, `full-stack-sign-in-e2e.test.ts`.

### 3.6 `setu.W013`: a repository name that does not exist (D5)

- **Decision:** one new finding, a warning. `setu check` reports `getRepository('<name>')` when the
  name is a plain string and the complete table map is known and lacks it. It names the file, the
  line and the known names, and suggests the closest.
- **The map is known** when `setu.config.ts` has exactly one database registration, of type Drizzle,
  whose tables are an object literal without spreads, or the generated `databaseOptions()` over a
  schema whose exports are all declared in files the check can read.
- **Everything else is silent:** a name held in a variable, a second database, another backend, a
  schema it cannot read completely, test files, and any project whose sources were not all read.
- **Under `--strict`** it fails, like every other warning. Such a call always throws on Drizzle, so
  the finding is a real fault and not a matter of taste. The generated `check` script does not use
  `--strict`. An upgrade step says what to do, and `.setu-ts/check.json` can silence it.
- **The second finding is left out:** generated projects cannot miss a table (§3.2), and in a
  hand-written map a missing table can be deliberate, for example when it is read only through
  Drizzle itself. A wrong name is reported from the side that fails.
- **Test home:** `unknown-repository.test.ts`, with the reported and the silent shapes as one table;
  `finding-ids.test.ts`.

### 3.7 Known-issues page

- **Decision:** `docs/known-issues.md`, also on the website and linked from the README. It has one
  section for the current release. Each entry says what happens, who is affected and the way out.
- An entry belongs there when the defect is confirmed in the published release and not fixed in it.
  Missing functions stay in the roadmap. Security problems are never listed before their fix is
  released; the page links `SECURITY.md`.
- The release session updates it: a step in `docs/releasing.md`, and a check in `release:verify`
  that the page names the version being released.
- **Test home:** `test/unit/verify-release.test.ts`.

### 3.8 Coding-agent benchmark (D6, part 154c)

- **Decision:** its own public repository, which installs the published packages. This repository
  only links to the results.
- **Method:** the one X112 used. Each run is a headless agent session in a fresh project outside any
  repository, with a fixed task text and no access to the tests. Before counting a result, the tests
  must fail on the untouched project and pass on a known solution.
- **Comparison:** the same project with and without its `AGENTS.md`. No other framework is measured.
- **First set:** the five X112 features as one task, two models, both conditions, five runs each: 20
  runs.
- **Cost, from X112's recorded runs:** $0.24 to $0.32 for a Haiku 5.5 run and $0.66 for a Sonnet 5.5
  run, in about 3 to 6 minutes. Twenty runs come to about $10 and one to two hours one after
  another. Newer models or larger tasks change that, so each set gets a spending limit first.
- **Publishing:** every counted run, failures included, with the model, versions, date and cost.
  Runs that fail for reasons outside the agent are repeated and listed.
- **Test home:** none here; the repository carries its own controls.

### 3.9 Decided without asking

- Only Node, Bun and Deno full-stack projects get sign-in first; Workers has no Drizzle arm.
- The create form stays on the list page, so the generated create test and its route id keep
  working.
- No paging or search on the list: `list()` returns everything today, and limits are the
  application's.
- The sample `products` page of the template does not change.
- `--page` gets no switch for fewer pages; a page is removed by deleting its file.
- No Prisma variant of §3.5; it follows when §3.1 covers Prisma.
- The agent brief and the package cards name the new commands and files.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. `onClose` is a new optional option.

**Breaking for applications:** none. Only new output changes. A project whose CI runs
`setu check --strict` and holds a call that already fails at run time will see `setu.W013`; that
gets an upgrade step.

| Exported symbol                      | Kind | Consumer / real code path that READS it                         |
| ------------------------------------ | ---- | --------------------------------------------------------------- |
| None new (an option on a known type) | —    | `packages/cli` and `database-plugin` barrels keep their symbols |

### 4.1 Options — every option names its consumer

| Option                             | Consumer                                             | Behavior (per implementation)                                                                                                                             |
| ---------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DatabasePlugin` Drizzle `onClose` | `DrizzleAdapter.disconnect()`; generated `client.ts` | Called once after disconnect; a rejection is reported like any close failure; a non-function is refused with `TypeError`. A type error on every other arm |
| `setu add auth --sign-in`          | `commands/add.ts` → `commands/add-sign-in.ts`        | §3.5; a usage error with any package other than `auth`                                                                                                    |

## 5. Implementation files

| File                                                                                                              | Purpose                                                      |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `packages/database-plugin/src/interfaces/index.ts`                                                                | `onClose`; `drizzleTables` may be empty                      |
| `packages/database-plugin/src/adapters/drizzle/drizzle-adapter.ts`                                                | Both behaviours of §3.1                                      |
| `packages/database-plugin/src/plugin/database-plugin.ts`                                                          | Carries `onClose`                                            |
| `packages/cli/src/templates/database-module.ts` (new)                                                             | Renders `schema.ts` and `client.ts`                          |
| `packages/cli/src/commands/add-database.ts`, `add.ts`                                                             | When to write them; the registration; dependencies; output   |
| `packages/cli/src/schematics/module-record-pages.ts` (new)                                                        | The detail and edit pages                                    |
| `packages/cli/src/schematics/module-full-stack.ts`                                                                | The list table, shared inputs, the page test                 |
| `packages/cli/src/schematics/test-harness.ts`                                                                     | Clean-up in the REST tests                                   |
| `packages/cli/src/commands/generate.ts`                                                                           | Collision check for three paths; `pagePolicies` hints        |
| `packages/cli/src/diagnostics/drizzle-tables.ts` (new)                                                            | Reads the table names, or answers "not known"                |
| `packages/cli/src/diagnostics/unknown-repository.ts` (new)                                                        | `setu.W013`                                                  |
| `packages/cli/src/diagnostics/ids.ts`, `diagnose.ts`, `render.ts`                                                 | Registers and words the finding                              |
| `packages/cli/skills/setu-check/SKILL.md`, `findings.json`                                                        | Its repair section and catalog entry                         |
| `packages/cli/src/commands/add-sign-in.ts` (new, 154b)                                                            | §3.5: requirements, the untouched-files test, the edits      |
| `packages/cli/src/templates/sign-in-files.ts` (new, 154b)                                                         | The table, account module, `add-user.ts` and the seven files |
| `scripts/verify-release.ts`                                                                                       | The known-issues version check                               |
| `docs/known-issues.md` (new), `website/src/lib/docs-nav.ts`, README                                               | §3.7                                                         |
| `docs/cli-add.md`, `cli-generate.md`, `cli-check.md`, `pages.md`, `PUBLIC_API.md`, `CHANGELOG.md`, `upgrading.md` | The changed output and the new option                        |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                              | src covered                                                              | Key assertions (and the signature each call type-checks against)                                                                                               |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/database-plugin/test/unit/drizzle-on-close.test.ts`          | `drizzle-adapter.ts`, `database-plugin.ts`, interfaces                   | Through a kernel app: `onClose` runs once, after disconnect, also after a failed start; a non-function is refused; an empty map starts, an absent one does not |
| `packages/database-plugin/test/integration/drizzle-pool-close.test.ts` | the same, real PostgreSQL (`POSTGRES_URL`-guarded)                       | After `app.stop()` the pool has ended                                                                                                                          |
| `packages/cli/test/unit/commands/add-database-files.test.ts`           | `database-module.ts`, `add-database.ts`, `add.ts`                        | Written for each runtime and dialect; nothing written when a file, a registration or an unreadable config exists; dry run matches the run; §3.2                |
| `packages/cli/test/unit/module-pages.test.ts`                          | `module-record-pages.ts`, `module-full-stack.ts`                         | Each field type and optional fields; the three route ids; collisions on each path                                                                              |
| `packages/cli/test/unit/generated-tests-clean-up.test.ts`              | `test-harness.ts`, `module-full-stack.ts`                                | Every rendered test that creates a record deletes it in `finally`                                                                                              |
| `packages/cli/test/e2e/full-stack-modules-e2e.test.ts` (extended)      | generated pages, `generate.ts`                                           | Create, read, edit, clear a field, untick, delete, 404; 403 without the token; redirect to `/login` when signed out                                            |
| `packages/cli/test/e2e/scaffold-runs-features-e2e.test.ts` (extended)  | generated database files                                                 | Install, format, lint, type-check and boot with an empty schema; `setu check --strict` is clean; then a table is added and a row written and read back         |
| `packages/cli/test/unit/unknown-repository.test.ts`                    | `drizzle-tables.ts`, `unknown-repository.ts`, `render.ts`, `diagnose.ts` | One table of reported shapes and one of silent shapes; the exit code with and without `--strict`                                                               |
| `packages/cli/test/unit/finding-ids.test.ts` (extended)                | `ids.ts`                                                                 | `setu.W013` and its repair section                                                                                                                             |
| `packages/cli/test/unit/commands/add-auth-sign-in.test.ts` (154b)      | `add-sign-in.ts`, `sign-in-files.ts`                                     | Refusals write nothing; each edited file is named; dry run matches                                                                                             |
| `packages/cli/test/e2e/full-stack-sign-in-e2e.test.ts` (154b)          | generated sign-in                                                        | `user:add`, then sign in; a wrong password and an unknown email get one answer; the session id changes; the limit answers 429; sign-out                        |
| `test/unit/verify-release.test.ts` (extended)                          | `scripts/verify-release.ts`                                              | A known-issues page naming another version is refused                                                                                                          |

## 7. Verification gates

```bash
git branch --show-current   # feat/m154-generated-projects (154b: feat/m154b-sign-in), never main
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run check:docs
pnpm run release:publish --dry-run
# Suites only through the queue, and only what the change touches:
setu-suite-queue pnpm test:coverage packages/database-plugin   # per file, ≥90% branch/function/line
setu-suite-queue pnpm run ci:local --shard cli                 # one full CLI run per branch
setu-suite-queue pnpm run test:tooling:coverage                # scripts/verify-release.ts
```

154b also needs the security audit on its committed tree: account enumeration by answer and by time,
session fixation, CSRF on sign-in and sign-out, the limit behind a proxy, the password's path
through `user:add`, and the refusal to replace an edited file.

## 8. Risks & mitigations

- `fix/public-names-and-exports` renames options and edits CLI templates → build after it merges,
  and re-check §1 against the merged tree.
- A registered database makes `/ready` report unavailable until PostgreSQL runs → the command
  already prints how to start it; the boot gate checks that the application itself starts without
  it.
- `setu.W013` naming a correct call would mislead an agent → it speaks only when the whole map is
  known, and the silent shapes are test data.
- Adding a line to `schema.ts` changes an application file → one line at the end, shown by
  `--dry-run`, only on `--sign-in`.
- A generated sign-in is copied into products, and a later fix does not reach them → the hashing,
  session and limit stay in the packages; the generated part only calls them.

## 9. Out of scope

- Registration, password reset, email verification, roles and account pages: the application's; the
  framework's parts exist and the guides show them.
- Prisma client files and a Prisma sign-in: later, if asked for.
- A repository behind a generated module: the application's choice; the sample `Map` keeps its
  comment.
- Emptying tables or a transaction per test for an application's own tests.
- Shared stores for auth, and everything on queues, scheduler, cache and messaging: M153.
