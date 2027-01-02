# CLI: Adding packages (`setu add`)

`setu add` installs a Setu-TS package and wires it into the project: it records the package, writes
the registration into `setu.config.ts` when it can build a complete call, and adds any local service
the backend needs.

## Quick reference

| Task                                | Command                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------- |
| Add a package                       | `setu add validation`                                                        |
| Add several at once                 | `setu add mail database --provider smtp --type drizzle --dialect postgresql` |
| Pick a backend                      | `setu add cache --store redis`                                               |
| Add the ready-made password sign-in | `setu add auth --sign-in`                                                    |
| Preview without writing             | `setu add database --type prisma --dry-run`                                  |
| Add server-rendered, styled views   | `setu add view`                                                              |
| Add the view engine only            | `setu add view --plugin-only`                                                |

## Add a package

```bash
setu add validation
setu add messaging --broker redis
```

- The package is installed as a dependency of the project, and its registration goes into
  `setu.config.ts`.
- When the CLI cannot build a complete call (application-owned options, a secret it cannot read), it
  prints the registration with its imports for you to paste.
- The install command it prints matches your package manager; a Deno project gets `deno add`.
- Several packages in one call are checked first and installed in order. If one fails, the output
  lists what was added and what was not attempted.

## Choose a backend

| Package            | Flag          | Values                                                                     | Default                             |
| ------------------ | ------------- | -------------------------------------------------------------------------- | ----------------------------------- |
| mail               | `--provider`  | `log`, `smtp`, `ses`, `sendgrid`                                           | `log`                               |
| audit              | `--storage`   | `log`, `memory`, `file`                                                    | `log`                               |
| storage            | `--provider`  | `memory`, `local`, `s3`, `b2`, `gcs`, `azure`                              | `memory`                            |
| database           | `--type`      | `memory`, `drizzle`, `prisma`, `mongodb`, `dynamodb`, `cosmos`, `bigtable` | `memory`, or the schema tool in use |
| database (Drizzle) | `--dialect`   | `postgresql`, `sqlite`                                                     | `postgresql`                        |
| vector-store       | `--adapter`   | `memory`, `pgvector`, `qdrant`                                             | `memory`                            |
| messaging          | `--broker`    | see [Scaffolding](./cli-scaffolding.md)                                    | `memory`                            |
| queue              | `--queue`     | see [Scaffolding](./cli-scaffolding.md)                                    | `memory`                            |
| cache, idempotency | `--store`     | `memory`, `redis`                                                          | `memory`                            |
| scheduler          | `--lock`      | `memory`, `redis`                                                          | `memory`                            |
| realtime-backplane | `--backplane` | `memory`, `redis`, `messaging`                                             | `memory`                            |

When `mail` and `storage` are added together, `--provider` goes to the package that has that value.
The other keeps its default, and a terminal asks only about `mail`.

At a terminal, `setu add` asks for any of these you leave out, and it only offers answers that would
succeed. `--yes`, or a run outside a terminal, takes the defaults.

## What you get

| Command                                               | Writes                                                                                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `add http-security`                                   | `HttpSecurityPlugin({ requestSize: { maxBodySize: 1_048_576 } })`                                                                |
| `add config`                                          | `ConfigPlugin({ envFilePath: '.env', envFileOptional: true })`                                                                   |
| `add exceptions`                                      | the `errorHandler({ format: 'rfc9457' })` middleware, before the generated routes                                                |
| `add session`                                         | `SessionPlugin()` when the dotenv file holds a usable `SESSION_SECRET`, else printed                                             |
| `add di`, `add feature-flags`                         | `DiPlugin()`, `FeatureFlagsPlugin` with one example flag, switched off, that you replace                                         |
| `add database --type memory`                          | `DatabasePlugin({ type: 'memory' })`                                                                                             |
| `add database --type drizzle` or `prisma`             | `db:*` scripts, the schema tool's config, and a `postgres` Compose service on PostgreSQL (port 5432)                             |
| the same, with `drizzle`                              | also `src/database/schema.ts`, `src/database/client.ts` and the registration; not on Workers                                     |
| `add mail --provider smtp`                            | `MailPlugin` reading `SMTP_HOST`, `SMTP_PORT` and `MAIL_FROM`, plus a local Mailpit (inbox at `http://localhost:8025`)           |
| `add mail --provider ses`                             | `MailPlugin` with empty SES options and a `MAIL_FROM` sender; the AWS SDK reads region and credentials itself                    |
| `add mail --provider sendgrid`                        | `SENDGRID_API_KEY` in the dotenv file; the registration is printed, not written                                                  |
| `add agent-runs`                                      | `src/agent-runs.ts` with one example run, and `AgentRunsPlugin(agentRuns())` once `DatabasePlugin` is registered                 |
| `add audit`                                           | `AuditPlugin` writing each entry to the app's log; it needs `LoggerPlugin` (`setu add logger audit`)                             |
| `add audit --storage file`                            | `AuditPlugin` writing `./audit.log`, which Git and the image leave out; one machine only                                         |
| `add storage --provider local`                        | `StoragePlugin` keeping files in `./uploads`, which Git and the image leave out; one machine only                                |
| `add storage --provider s3` (or `b2`, `gcs`, `azure`) | the provider's client and its variables; the registration is printed, because it needs your bucket                               |
| `add validation`                                      | `ValidationPlugin` answering RFC 9457 problem details; a bare `ValidationPlugin()` you have is kept                              |
| `add openapi`                                         | `OpenApiPlugin` with the project's name as the title; a bare `OpenApiPlugin()` is kept                                           |
| `add messaging`                                       | `MessagingPlugin`, and in a functional project the registration of the handlers `g subscription` writes                          |
| `add auth`                                            | `AuthPlugin({ jwt: {}, rbac: { roles: {} } })` when the dotenv file holds a usable `JWT_SECRET`, else printed                    |
| `add auth --sign-in`                                  | the ready-made password sign-in of the full-stack template; see [below](#ready-made-sign-in-setu-add-auth---sign-in)             |
| `add websocket`                                       | `WebSocketPlugin({ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 })`                                         |
| `add telemetry`                                       | `TelemetryPlugin` without spans for `/live`, `/ready`, `/health` and `/metrics`; it records nothing until you pass an `exporter` |
| `add vector-store --dimensions <n>`                   | `VectorStorePlugin` with a `MemoryVectorStore` and one `documents` collection of that vector length                              |
| `add vector-store --adapter qdrant`                   | `src/vector-store.ts`, `QDRANT_URL` in the dotenv pair, and a Qdrant Compose service                                             |
| `add vector-store --adapter pgvector`                 | `src/vector-store.ts`, `PGVECTOR_URL` in the dotenv pair and `.env.test`, and a pgvector Compose service on port 5433            |
| `add messaging --broker custom`                       | the package only; the custom-arm registration is printed with its docs link                                                      |
| `add mcp`                                             | nothing in `setu.config.ts`; prints `McpPlugin({})` and what it needs before the app boots                                       |

Every Compose service it adds also gets a line in the README's "Local transport services" section.
An existing `docker/compose.yaml` gains only the service it lacks; one without a block-style
`services:` section is left alone and the service is printed.

## Auth and session secrets

```bash
setu add auth --signed-values
setu add session --remember 2592000
```

- `setu add auth` and `setu add session` write a random 64-hex `JWT_SECRET` or `SESSION_SECRET` into
  the env file and add that file to `.gitignore`.
- A `JWT_SECRET=` line you left empty, as a copied `.env.example` has it, is filled in. A value is
  never replaced.
- The README's "After cloning" section names the secrets a clone must set. On Workers its "Deploy"
  section gains `npx wrangler secret put JWT_SECRET`, which you run before the first deploy.
- Both also write `.env.test`, which holds a random `test-only-` value for the same variable. Commit
  it: only tests load it, so a fresh clone's tests run without your secrets, and
  `setu workspace deploy` refuses a `test-only-` value.
- `--signed-values` also writes a `SIGNING_SECRET` and adds `signedValues: {}` to the `AuthPlugin`
  call.
- `--remember <seconds>` writes `SessionPlugin({ rememberMaxAge: <seconds> })` for "remember me"
  sessions. It must be at least the session's own `maxAge` (7200 unless set).
- `setu add auth` prints the
  [password-reset and email-verification](https://setu-ts.dev/docs/auth-sign-in/#password-reset-and-email-verification)
  recipe; the CLI does not generate the account directory those two read.

## Ready-made sign-in (`setu add auth --sign-in`)

```bash
setu add auth --sign-in
```

It writes the password sign-in of the full-stack template: the users table, the account module, the
login and sign-out pages, the guards, the `auth` and `pagePolicies` wiring, and the
[`user:add` script](#create-the-first-user-useradd). What it writes, how to extend it and how to do
the same by hand: [In the full-stack template](./auth-sign-in.md#in-the-full-stack-template).

It needs:

- the functional full-stack template: `setu new <name> --template full-stack`, or
  `setu generate app <name> --template full-stack` for a workspace member
- the database files `setu add database --type drizzle` writes

It refuses, writing nothing, and names the file or the missing step, when:

- a workspace root runs it: pass `--dir <member directory>`
- the project targets Workers: it writes a Drizzle user table, and a Worker keeps its database in D1
- `src/database/client.ts` was edited, or it or `src/database/schema.ts` is missing
- `setu.config.ts` already registers auth, already has a policy for the login page, may get
  `pagePolicies` through a spread or a computed key, or has a shape the command cannot edit
- the project already has a `users` table, a file with Drizzle tables cannot be parsed, or not every
  TypeScript file under `src/` can be read: over 1 MiB, no access, a linked file or folder, more
  than 16 levels deep, or more than 2,000 files (this refusal names no file)
- `src/modules/account/` or `src/database/user-table.ts` already exists
- one of the pages and guards, or `src/modules/index.ts`, no longer holds what the CLI wrote: the
  run names them and links the by-hand guide
- the manifest cannot be edited, or already has a `user:add` entry that says something else

A run that finds its own work already in place says so, writes nothing and exits 0. `--dry-run`
lists the same files and writes none. Run the printed install command afterwards, then `db:generate`
and `db:migrate` for the users table.

### Create the first user (`user:add`)

The command adds a `user:add` script. Run it with the email; it asks for the password:

```bash
npm run user:add -- you@example.com
```

On Deno, run `deno task user:add you@example.com`. At a terminal it asks twice, without showing what
is typed. In a script, give it the password on standard input, from a file or a secret store:

```bash
npm run user:add -- you@example.com < password.txt
```

Do not type the password into the command line, not even for `echo`: the shell keeps it in its
history. The exit code is 0 when the user was added, 1 when not (one line says why), 2 for a wrong
command line and 130 when you cancel.

## Document bearer sign-in

In a project that registers its own plugins, `setu add auth` augments an existing `OpenApiPlugin`
call. If auth is already registered, `setu add openapi` adds the same options when it writes or
updates that call. The CLI declares `securitySchemes.bearerAuth` as an HTTP bearer scheme with JWT
format and sets `deriveSecurity: { scheme: 'bearerAuth' }`.

This requires a readable auth registration with `jwt` or a non-empty `issuers` list. The token must
use `Authorization: Bearer`, and there must be no auth `session`, `signIn`, `apiKey`, or non-empty
`strategies` option. The CLI leaves the security settings to you if you already set
`securitySchemes`, `security`, or `deriveSecurity` on the call or any named document. It prints the
options if the call cannot be safely edited or if it prints the auth registration. When a starter
builds the app, its own OpenAPI defaults apply.

For a project with a generated module or `test/support/app.ts`, `setu add auth` also links to
[signing in inside the tests](./tutorial.md#sign-in-inside-the-tests). Full-stack projects already
sign in within their generated API tests.

## Styled views (`setu add view`)

```bash
setu add view
setu add view --module orders
```

You get `hono` with JSX compiler settings, Tailwind 4 with neutral shadcn tokens, example views, a
controller serving `/ui`, CSS `build`/`watch` scripts and `StaticPlugin` serving
`build/assets/app.css`. Run `npm run css:watch` (or `bun run` / `deno task`) while you edit styles.

- `--module <name>` puts the views controller in that module. A project with modules requires it.
- `--plugin-only` installs the view engine and JSX settings only. It is the default on full-stack,
  where React Router owns the pages, and it cannot be combined with `--module`.
- Existing files, pins and settings are kept and reported.

See [the MVC guide](./mvc.md#styling-server-rendered-views) for styling.

## Database schema tools

```bash
setu add database --type drizzle --dialect sqlite
setu add database --type prisma
```

Drizzle adds `db:generate` and `db:migrate` with drizzle-kit, and `drizzle.config.ts`; Prisma adds
`db:generate`, `db:migrate` and `db:deploy` with Prisma 7, and `prisma.config.ts`.

On Node, Bun and Deno, `add database --type drizzle` also writes:

- `src/database/schema.ts`: export your tables here. A table's export name is the name
  `getRepository()` takes.
- `src/database/client.ts`: its `databaseOptions()` reads `DATABASE_URL`, opens the pool, passes
  every exported table, and ends the pool when the application stops.
- the registration in `setu.config.ts`, and the driver in the project's dependencies.

They are written together or not at all. None of the three is written, and the steps are printed,
when:

- one of the two files already exists
- a database is already registered in `setu.config.ts` or in a file under `src/`
- `setu.config.ts` cannot be edited, or a manifest cannot be read
- an import map points a `@setu-ts/` package somewhere else
- `drizzle.config.ts` names another schema file

On Workers the D1 registration is printed. With Prisma you write `prisma/schema.prisma` yourself:
see the [database setup](../packages/database-plugin/README.md#prisma-7-setup).

Some packages ask for a table by a fixed name:

- **Outbox and inbox:** export the table as `Outbox` or `Inbox`, or add it under that name to
  `drizzleTables` in `src/database/client.ts`.
- **Idempotency and notification stores:** the same, as `Idempotency` or `Notification`.
- **Agent runs:** add `...schema.AGENT_RUN_TABLES` to `drizzleTables` in the same file.

The tests get a database of their own, so they never write to the one you develop against. `add`
puts its address in `.env.test` (`app_test` on the same PostgreSQL server, `<member>_test` for a
workspace member, or the file `./test.db`) and adds `db:migrate:test`, which applies your migrations
to it. Run that before the first test run and after each new migration; it creates a missing
PostgreSQL database. It reads the address from `.env.test` alone. A test that starts the application
through the generated `test/support/server.ts` or `test/support/app.ts` stops with an error when
`DATABASE_URL` in the environment differs from the address in `.env.test`, when `.env.test` names
none, when that address refers to another variable, as `${DB_NAME}` does, or when a PostgreSQL
address has no database name: write it in full. `add` leaves an edited file alone and prints what to
add to it; one that takes longer than 5 seconds to parse stops the command before it writes. To test
against another database, such as one your CI starts, put its address in `.env.test`.

On Deno the commands are printed instead, ready to run or to add as `deno.json` tasks. Drizzle's
name the permissions they use; the write one covers the config's `out` folder when `setu` can read
it. Prisma's take `-A`, because Prisma downloads and starts a native engine. Workers gets no
commands and no config.

These are schema migrations. Data migrations come from `setu g migration` and live in
`src/migrations/run.ts`.

## On Cloudflare Workers

| Command                                         | On Workers                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| `add queue`                                     | refused: use `CloudflarePlugin`'s queue export                            |
| `add scheduler`                                 | refused: use `WorkersCron` through a `scheduled` export                   |
| `add http-security`                             | reads the visitor's address from `CF-Connecting-IP`                       |
| `add realtime-backplane`                        | refused: use the Durable Object backplane arm                             |
| `add cache`                                     | refused: use the KV cache arm                                             |
| `add storage`                                   | refused: use the R2 storage arm                                           |
| `add static`                                    | refused: serve files as static assets, from `[assets]` in `wrangler.toml` |
| `add database`                                  | prints the D1 registration and `wrangler d1 migrations`                   |
| `add idempotency`, `add messaging`              | installs, then prints the Durable Object store or the messaging arm       |
| `add mail --provider smtp`, `ses` or `sendgrid` | prints the registration instead of writing it                             |
| `add vector-store`                              | not asked; `qdrant` and `pgvector` are refused for `VectorizeVectorStore` |
| `add cloudflare`                                | inserts `CloudflarePlugin({ env })` in a generated config                 |

## Details

### Prompts and defaults

- At a terminal, each backend flag you leave out is asked, default first. A flag two listed packages
  share is asked once, and `--dialect` is asked only after Drizzle is chosen.
- A question offers only the answers that some successful run would accept. When one is left it is
  applied and named instead of asked. When no answer would succeed, nothing is asked and the refusal
  is printed.
- A workspace member and a Workers project are not asked for a transport backend, because the
  command refuses one there.
- A flag that works with only one value applies it: `--dialect sqlite` applies `--type drizzle`, and
  `--redis-client` applies `redis` backends.
- A flag must apply to at least one listed package. `--dry-run` previews each package against the
  current disk.
- The printed install command follows the project's package manager, read from `packageManager`, a
  lockfile or a workspace marker in the project or a folder above it (up to the one holding `.git`);
  npm otherwise, and Bun on a Bun runtime. Commands in generated Dockerfiles and scripts do not
  change.

### What is recorded and written

- The peers a backend needs are recorded, such as `drizzle-orm` for Drizzle and `mongodb` for
  MongoDB. The clients your own code creates are not; they are in the printed install command:
  `@prisma/client@7`, `@prisma/adapter-pg@7` and `pg` for Prisma, and the Qdrant client for
  `--adapter qdrant`. Drizzle's `pg` or `@libsql/client` is recorded when the command writes
  `src/database/client.ts`, and printed otherwise. Every printed registration names its imports.
- `AuthPlugin` is written only when the dotenv file holds one `JWT_SECRET` of at least 32 bytes with
  no `${` (and, off Node, no `$`). Otherwise the call is printed with the reason.
- `smtp`'s Mailpit runs in `docker/compose.yaml` with `SMTP_PORT=1025`, and `smtp` also gets the
  `createTestApp` override that keeps generated tests offline.
- Every mail registration carries a sender,
  `defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' }`. Set `MAIL_FROM` before
  production.
- `add mail --provider ses` names the credentials SES needs. Until it has them every send fails, and
  the mail health indicator reports it.
- `sendgrid` stays printed on every runtime, because an empty `SENDGRID_API_KEY` stops the app at
  registration. On Workers no dotenv entry is written: supply it as a Workers var or secret.
- `add websocket` says the idle timeout closes a connection that is gone; a connected browser
  answers the check by itself. On Workers the check is the text `ping`, and the client must send a
  message back, as `createRealtimeClient` does.
- Beside `AgentRunsPlugin` and `database-plugin`, `add idempotency` writes the transactional option
  that a run definition with `transactionalTools` needs, except on Workers —
  `transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }` — beside
  the `store` that `--store` selects. Create the table of its `Idempotency` entity before you start:
  [the schema](database-stores.md#tier-c-idempotency-store).
- `--backplane redis` and `messaging` write `topic: 'app.<project>.realtime'`, so two applications
  on one Redis or broker do not receive each other's messages. A workspace member uses the
  workspace's name, so members share one topic.
- `add agent-runs` writes a definition that starts, but whose runs fail until you choose its model.
  With Drizzle on PostgreSQL it also writes the four tables to `src/database/agent-run-tables.ts`
  and exports them from `src/database/schema.ts`; pass `AGENT_RUN_TABLES` in `drizzleTables`, or
  with the generated client module add `...schema.AGENT_RUN_TABLES` to `drizzleTables` in
  `src/database/client.ts`. On another database, see
  [the tables](../packages/agent-runs-plugin/README.md#tables).
- `add audit` writes `storage: 'log'`: entries go to the app's log, not to a table you can query.
  `memory` loses them at a restart. `--storage file` on Deno gives the start tasks
  `--allow-write=./audit.log`. `storage: 'database'` and a store of your own need code you write;
  see [the audit README](../packages/audit-plugin/README.md).
- `add storage --provider local` on Deno gives the start tasks `--allow-write=./uploads`; an edited
  task is named instead. A container needs a volume its user can write at `./uploads`, and on Deno
  the same flag in the Dockerfile's `CMD`; without them the app does not start there.
- The `qdrant` and `pgvector` adapters are built in `src/vector-store.ts`, so `setu.config.ts` keeps
  only framework and relative imports and stays readable to `setu check`. The printed call is
  `VectorStorePlugin({ adapter: vectorStoreAdapter(), … })`. pgvector's Compose port
  (`${PGVECTOR_PORT:-5433}`) leaves 5432 to the `postgres` service.
- `add mcp` notes that the app boots with `McpPlugin` only once a route is marked with `mcpTool()`
  or `@McpTool()`, and that each marked route needs a guard (`publicRoute()`, `requireAuth()` or
  `@Public()`) or `schema.security`.
- On full-stack, plugins the starter does not own are registered above the managed plugin loop;
  starter-provided plugins are configured through their starter option.

### Zero-configuration providers

- `add config` on Deno also grants `--allow-read` to the generated start tasks, because
  `ConfigPlugin` treats a file it may not read as missing. An edited task is named instead.
- `add telemetry` on Node lists each database driver the project declares (`pg`, `mysql2`,
  `mongodb`) in `instrumentation.mjs`, so its queries record spans once `TelemetryPlugin`'s
  `instrumentations` option names it. An edited `instrumentation.mjs` is left as it is, and the
  lines to add are printed.
- For generated projects in either style, `setu add` registers the 22 safe zero-configuration
  providers' defaults for validation, worker-pool, secrets, storage, audit, mail, resilience, view,
  idempotency, cqrs, events, messaging, queue, scheduler, websocket, cache, health, metrics,
  openapi, sse, realtime-backplane and logger above the emitted development-plugin anchor.
- In a functional project, `events`, `cqrs`, `health` and `metrics` are registered with the barrel
  they consume, for example `EventsPlugin({ handlers: EVENT_HANDLERS })`, and an empty barrel is
  created when absent, so a handler a later `setu generate` writes is live. Class-based projects
  keep the bare call; their handlers arrive through the ingress barrel.
- Other shapes get registration guidance. Starter compositions get their named option arm and a link
  to the starter README; configure that arm rather than registering the plugin twice.
- `setu add vector-store` prints a registration with one `documents` collection, because the vector
  length is your embedding model's. `--dimensions <n>` (1 to 4096) names it and has the memory store
  registered; it applies to no other adapter and not on Workers. See
  [Retrieval (vector search)](./retrieval.md).

### Secrets, `--signed-values` and `--remember`

- With `jwt: {}`, `JWT_SECRET` is resolved from a secrets provider, then configuration, then the
  environment, and a value shorter than 32 bytes is refused.
- On Deno, `AuthPlugin` and `SessionPlugin` are not written beside a `start` task the CLI generated
  without `--allow-read`: the call is printed with what to add. For a task of your own that names no
  read access, the call is written and the run asks you to check it.
- `add` allows `.env.test` in `.gitignore` with `!/.env.test`; a `.env.test` you wrote yourself is
  not changed, but the tests load it. One that `setu.config.ts` names is neither written nor
  changed, because the application would load its values: take it out of `setu.config.ts` and run
  `add` again. The tests load it this way:
  - On Node and Deno through a flag `add` puts into the generated `test` and `test:e2e` scripts (an
    edited script is named with the flag to add). A variable set in the shell wins over the file.
  - On Bun, the generated scripts already name `.env.test` and `.env.test.local`.
  - On Workers, `test/support/server.ts` passes the values of `.env.test` to the Worker under test,
    so a shell variable does not replace them.
- The generated line ends in `# gitleaks:allow`. Another secret scanner needs its own rule for the
  file.
- When the env file of a generated secret existed before the run, the run prints a `git rm --cached`
  hint, whether or not `.gitignore` already listed the file. `--dry-run` prints none, and neither
  does a file that a nested `.gitignore` brings back. A custom env path is appended to an existing
  `.dockerignore`. When a `.gitignore` in a folder on that path brings the file back (`!app.env`),
  the secret is not written: the run names that `.gitignore` and the variable to set. If the file
  already holds a usable secret, the run names the `.gitignore`, keeps that value and carries on,
  but adds no other secret to the file: `--signed-values` then needs a usable `SIGNING_SECRET`
  already there.
- A `setu.config.ts` that takes longer than 5 seconds to parse refuses every `setu add` (exit 1,
  nothing written), with `--dry-run` too. Several packages are all checked before the first is
  written; if a parse times out only after that, the run lists the ones already added.
- For a project at or under `apps/<name>`, a `setu.workspace.json` above it that cannot be read or
  is invalid refuses the command (exit 1, nothing written); a project elsewhere under that manifest
  keeps the standalone behaviour.
- `SIGNING_SECRET` is never equal to `JWT_SECRET` (a generated one is drawn again while it matches).
  `--signed-values` is a plain flag: `--signed-values=yes` is refused with exit 2.
- `signedValues: {}` is written only when the env file holds both secrets at the 32-byte floor. A
  comma-separated rotation is measured entry by entry, and a bad entry is named by position, never
  by value. Otherwise the call is written or printed as without the flag, with one line naming the
  variable that stopped it.
- Into a configured `AuthPlugin({ … })` call, `signedValues` merges beside your keys, once. A call
  that already sets it is left as it is, silently. A bare call, or one with a trailing `as`, is told
  the key to add. A starter's readable `auth` arm is told to add `signedValues: {}` inside it.
- `--remember` takes a positive whole number of seconds (exit 2 otherwise), and is refused with exit
  1 before any write when shorter than the session's `maxAge` (from the call or the starter's
  `session` arm), naming both numbers. A `maxAge` the CLI cannot read is not refused: the run prints
  "Could not confirm maxAge", because SessionPlugin checks the pair at boot.
- A `SessionPlugin` call that already sets `rememberMaxAge` keeps it; a different value is named and
  left. A starter `session` arm is told, inside the arm, to add `rememberMaxAge: <seconds>`; an arm
  written as `undefined`, `null` or `false` counts as not set. Every printed registration carries
  the lifetime.
- The CLI reads a registration only when it is written directly and inline: the starter's arm, an
  element of a `plugins: [ … ]` list, or the argument of `app.register( … )`. One reached through a
  helper, a binding, a spread or a factory, with a computed key, beside another registration, or in
  a config that cannot be parsed is left as it is, with one line:
  `Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.` or
  `Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: <seconds>.`
- A direct `AuthPlugin` or `SessionPlugin` call beside a starter is the registration. A plain first
  `setu add auth` or `setu add session` says so in one line (or that it could not be confirmed); a
  run with `--signed-values` or `--remember` prints its own line on every run. With no registration,
  every run names the starter's arm or the call to add, with the option in it.
- The interactive prompt offers `--signed-values` as yes/no and `--remember` as `unset` plus one,
  seven and thirty days at or above a readable `maxAge` (all three otherwise; with a `maxAge` above
  thirty days the question is not asked). `--yes` takes no and unset.

### Views

- The controller lands at `src/controllers/views.controller.ts`, or
  `src/modules/<module>/views.controller.ts` with `--module`.
- A `build` or `start:dev` script it creates or prefixes runs CSS first. An unfamiliar config gets
  manual registration steps. `--dry-run` lists every planned change.
- Workers gets dependencies, JSX and example view files only; CSS there belongs to Wrangler static
  assets.
- With `--module`, a module whose recognition is refused (`setu.E013`) is refused. If a file under
  the module cannot be read and the rewrite would change it, its `index.ts` is left unchanged and a
  `Held …` line says the new view is not active yet; the controller is still written.

### Database schema tools

- The PostgreSQL arms add a `postgres` Compose service on host port 5432 (`${POSTGRES_PORT:-5432}`)
  that `DATABASE_URL` points at, and pin `@types/pg` at `^8.23.1`. Existing scripts and configs are
  kept.
- Both configs read `DATABASE_URL` from the dotenv files `envFilePath` lists, or from `.env` when it
  lists none or the CLI cannot read it. Commands that never connect run without it (`generate`,
  `validate` and `format` for Prisma; `generate` and `check` for Drizzle), so a CI job that only
  generates need not set it.
- A SQLite database file is added to `.gitignore` and `.dockerignore`. So is one that `.env.test` or
  a dotenv file in `envFilePath` names in `DATABASE_URL` by a `file:` path inside the project,
  relative or absolute. When the CLI cannot read `envFilePath`, add that file yourself. With Prisma,
  add every SQLite file yourself.
- The run asks you to add the file when its path in the project has other characters than ASCII
  letters, digits and `_./-`, or when it cannot tell which file the address names, such as one with
  `${…}`.
- In a workspace member, those files are recorded under the member's `deploy.dockerignore` in
  `setu.workspace.json` and written to the root `.dockerignore`, the one its image build reads. Run
  `setu sync` at the workspace root after you add one there yourself.
- Drizzle's `drizzle/` output is added to `.prettierignore`. On Deno the config's `out` folder, or
  `drizzle/` when it names none, is added to `fmt.exclude` in `deno.json` instead. That needs an
  `out` that `setu` can read: a relative path inside the project, of ASCII letters, digits and
  `_./-`.
- On Node, the generated `drizzle.config.ts` reads the dotenv files in the application's order, so a
  `DATABASE_URL` in `.env.local` wins over the one in `.env`. A `DATABASE_URL` from the shell wins
  over both, unless it equals the one in `.env`; add `SETU_KEEP_DATABASE_URL=1` to keep it then too.
  On Bun and Deno `drizzle-kit` reads `.env` first by itself, and the value there wins.
- Without `--type`, a project that already has Drizzle or Prisma keeps it.
- The generated `drizzle.config.ts` stops a connecting command that runs without `DATABASE_URL` and
  names the variable.
- An existing `drizzle.config.ts` is kept, and its dialect, not the flag, decides the driver and the
  Compose service. When the dialect cannot be read, `add` exits 1 unless `--dialect` names it. A
  kept dialect it does not scaffold, such as `mysql`, exits 1.

### Running it again

- A transport's options merge into an existing call's object literal. A spread, a non-literal or a
  conflicting key keeps the call and prints the merged literal. On full-stack, the cache, scheduler
  and realtime-backplane transport arms are written as the starter's own options.
- A different backend than the existing call names leaves the call unchanged, exits 0 and prints the
  call to set. A transport's variables go only into a dotenv file `setu.config.ts` already loads; a
  missing one is named, not created.
- An audit registration keeps its storage until you pass `--storage`.
- The bare calls `add mail`, `add websocket` and (beside agent-runs) `add idempotency` wrote earlier
  are upgraded to the call this run writes.

### Refusals

| Situation                                                            | Exit | What to do                                                                      |
| -------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------- |
| `setu.config.ts` is over 64 KiB                                      | 1    | Move code out of it into a module it imports                                    |
| `--backplane messaging` with no broker installed or in the same call | 1    | Add `messaging` first, or in the same call                                      |
| `add decorator` on a functional project                              | 1    | Start a class-based `rest` or `microservice` project with `--style class-based` |
| `setu.config.ts` exists and cannot be read                           | 1    | Fix the file's permissions or type, then run it again                           |
| `add database` without `--type` in a project with both schema tools  | 1    | Name one with `--type`                                                          |
| A second schema tool                                                 | 1    | Keep the one you have; re-adding the same tool exits 0                          |
| `--type prisma --dialect` other than `postgresql`                    | 2    | Register by hand per the database-plugin README's Prisma 7 setup                |
| `--type drizzle --dialect mysql`                                     | 2    | Not scaffolded yet                                                              |
| A socket `--type` on Workers                                         | 1    | Use the printed D1 registration                                                 |

- The 64 KiB and second-schema-tool refusals come before any write. In `setu add a b`, a package
  that grows the config past 64 KiB stays added and the command stops at the next one. An I/O
  failure stops at that package and lists what was added and what was not attempted.
- `add decorator` refuses a functional project because the installed plugin is what switches
  `generate` and `setu check` to class-based rules. Full-stack has no class-based variant.
- The second-schema-tool refusal names every trace it found: a config file, a dependency, or a `db:`
  script.

### Optional peers in a workspace

<!-- version:history -->

- `setu add <plugin> --dir apps/<member>` in a listed Node or Bun Setu workspace records its
  optional peers in the member's `package.json` `dependencies` and, when the workspace root has a
  `package.json`, in the root's as well (since 0.11.0). Run the install command from the root, where
  hoisted framework packages resolve their peers.
- A peer already declared in `dependencies`, `optionalDependencies` or a non-optional
  `peerDependencies` is left as it is (a peer marked optional in `peerDependenciesMeta` installs
  nothing, so it is added to `dependencies` at its own spec). One declared only in `devDependencies`
  is moved to `dependencies` with its pin unchanged, because `npm install --omit=dev` would drop it.
- A peer the root's `overrides` pins (a string value, or an object's `"."` entry) is recorded at the
  override's own spec, because npm refuses a direct dependency whose spec differs from its override.
  A `$name` reference, or a conditional override (a key with a version selector such as `ioredis@5`,
  or several rules for one package), is left to you and printed.
- When a member already pins the peer at a different spec, the root entry is still written at the
  CLI's range, and a note names the member and its pin, since npm may install a second copy for it.
- Every edited path is printed. A root `package.json` that is JSONC or not valid JSON is refused by
  name, and a workspace with no root `package.json` gets the member entry only. Deno workspaces and
  standalone projects are unaffected. See
  [Optional peers in a workspace](./plugins.md#optional-peers-in-a-workspace).

### Workers specifics

- The mail arms print on Workers: `smtp` needs a socket the isolate cannot hold open, and `ses`'s
  reachability probe cannot answer without AWS credentials.
- `add database` prints the adapter, its imports and a commented `[[d1_databases]]` block for
  `wrangler.toml`. `setu g migration` is refused there, naming `wrangler d1 migrations create` and
  `apply`.
- A config whose factory names the parameter `_waitUntil` gets
  `CloudflarePlugin({ env, ...(waitUntil ? { waitUntil } : {}) })` and the parameter renamed to
  `waitUntil`. Any other config that does not already call `CloudflarePlugin` gets the steps
  printed.

<!-- version:history -->

- A config scaffolded before 0.10.0 has no `waitUntil` parameter; the command points at
  [the upgrade guide](./upgrading.md) for both edits.
