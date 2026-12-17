# CLI: Adding packages (`setu add`)

`setu add` installs a Setu-TS package into the project and wires it: it records the package, writes
its registration into `setu.config.ts` where it can build a complete call, and adds the files the
backend needs. This page covers the common commands first; the rules for edge cases and refusals are
under [Details](#details).

## Adding a package

```bash
setu add validation
setu add mail database --provider smtp --type drizzle --dialect postgresql
setu add messaging --broker redis
setu add cache --store redis
setu add database --type prisma --dry-run
```

`setu add mail database --provider smtp --type drizzle --dialect postgresql` validates every name,
alias, runtime and applicable flag before writing, then adds packages in order. An I/O failure stops
at that package and lists the packages already added and those not attempted. There is one install
command and one brief reminder. A flag must apply to at least one listed package; `--dry-run`
previews each against the current disk.

The install command names the project's package manager, not just its runtime: the `packageManager`
field first, then the first lockfile present — pnpm, yarn, bun, npm in that order — then a workspace
marker (`pnpm-workspace.yaml` or `.yarnrc.yml`), checked in each folder from the project upward to
the first folder holding `.git`, the nearest folder that answers winning, with npm as the fallback
and Bun on a Bun runtime; a Deno project keeps the `deno add` and `deno install` commands. Commands
written into generated files — Dockerfiles and scripts — do not change.

## Choosing a backend

Backend choices are `--provider log|smtp|ses|sendgrid` for mail,
`--type memory|drizzle|prisma|mongodb|dynamodb|cosmos|bigtable` for database, and
`--adapter memory|pgvector|qdrant` for vector-store. `--dialect postgresql|sqlite` follows
`--type drizzle`. Transport backends are `--broker` for messaging, `--queue` for queue,
`--store memory|redis` for cache and idempotency, `--lock memory|redis` for scheduler and
`--backplane memory|redis|messaging` for realtime-backplane.

At a terminal, every one of these left out is asked, default first, and a flag two listed packages
share is asked once; `--dialect` is asked only after Drizzle is chosen. A workspace member and a
Workers project are not asked for a transport backend, because the command refuses one there. A
given flag that works with only one value has its value applied without a question:
`--dialect sqlite` applies `--type drizzle`, and `--redis-client` applies `redis` backends. `--yes`
or a non-terminal takes the defaults: `log` for mail, `postgresql` for the dialect and `memory` for
everything else.

Before asking, the command dry-runs every combination of the offered answers, asks nothing when none
would succeed, and offers each question only the answers some succeeding combination holds, so a
question is never followed by a refusal no answer could avoid. Past 32 combinations only the
defaults are dry-run: nothing is asked when they would be refused, and no question is narrowed.

## What it writes

Only plugin peers are recorded. App-owned clients such as `pg`, `@prisma/client` and
`@prisma/adapter-pg` appear in the install guidance. Backend configuration remains
application-owned, but `add` writes the complete call wherever it can build one:
`DatabasePlugin({ type: 'memory' })`, `AuthPlugin({ jwt: {}, rbac: { roles: {} } })` — only when the
dotenv file holds a single `JWT_SECRET` assignment of at least 32 bytes as both `@setu-ts/common`'s
and Node's dotenv parsers read it, with no `${` and, off Node, no `$` at all, since Bun and Deno
expand `$` their own way, in a file with no line ending in a bare carriage return; it is printed
with the reason otherwise — `MailPlugin` for the `smtp` and `ses` providers, and a bare
`TelemetryPlugin()`. Every printed registration names its imports.

The written `smtp` call reads `SMTP_HOST` and `SMTP_PORT`; `ses` passes `{}`, since the AWS SDK
reads `AWS_REGION` and credentials from its own default chain; `sendgrid` stays printed, reading
`SENDGRID_API_KEY`, which `add` writes to the dotenv file and its example (on Workers it writes
nothing, so supply the value as a Workers var or secret). `smtp` also gets a local Mailpit in
`docker/compose.yaml` (`SMTP_PORT=1025`, inbox at `http://localhost:8025`) and the `createTestApp`
override that keeps generated tests offline.

`setu add websocket` writes
`WebSocketPlugin({ maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 })`, and says
the idle timeout closes a client that does not answer the server's `ping`. Beside `AgentRunsPlugin`,
`setu add idempotency` writes the transactional option that plugin requires at startup —
`transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }` — merged
into the call beside the `store` the `--store` flag selects, with the
`createDatabaseIdempotencyStore` import it reads. `--backplane messaging` writes
`RealtimeBackplanePlugin({ transport: 'messaging' })`; `setu add messaging --broker custom` installs
the package, registers nothing, and prints the custom-arm registration with its docs link.

The `qdrant` and `pgvector` vector-store adapters get a CLI-written `src/vector-store.ts` that
builds the adapter on its application-owned client, so `setu.config.ts` keeps only framework and
relative imports and stays readable to `setu check`; `QDRANT_URL` or `PGVECTOR_URL` in the dotenv
pair (pgvector's own variable, so an application database on `DATABASE_URL` is left alone); a
Compose service — pgvector's on host port 5433 (`${PGVECTOR_PORT:-5433}`), leaving 5432 to the
`postgres` service `add database` writes; and the printed call
`VectorStorePlugin({ adapter: vectorStoreAdapter(), … })` with its imports. Mailpit, Qdrant,
pgvector and the `postgres` service also get the README's "Local transport services" section, as a
broker does.

`setu add view --plugin-only` installs and wires the view capability and compatible JSX settings
without examples, controllers, Tailwind or StaticPlugin. It cannot be combined with `--module`. This
is the default on full-stack, where React Router owns pages. On a modular project `--module <name>`
places the views controller in that module.

`setu add mcp` leaves `setu.config.ts` unchanged and prints `McpPlugin({})` with the note that the
app boots with it only once at least one route is marked with `mcpTool()` or `@McpTool()`, and that
each marked route also needs a security guard (`publicRoute()` or `requireAuth()`, or `@Public()`)
or `schema.security`. Zero-config plugins a full-stack starter does not own are registered above the
managed plugin loop; starter-provided plugins are configured through their starter option.

## Styled views (`setu add view`)

`setu add view` adds `hono`, hono JSX compiler options, Tailwind 4's CLI and neutral shadcn tokens,
view files, a function controller serving `/ui` (`src/controllers/views.controller.ts`, or
`src/modules/<module>/views.controller.ts` with `--module`, which a project with modules requires),
CSS build/watch scripts, and `StaticPlugin` serving `build/assets/app.css`. A `build` or `start:dev`
script it creates or prefixes runs CSS first (one that already called `css` is left as it was); run
`npm run css:watch`, `bun run css:watch` or `deno task css:watch` separately while editing. Existing
files, pins and settings are preserved and reported; an unfamiliar config receives manual
registration instructions. `--dry-run` lists all planned changes and writes nothing. Workers gets
dependencies, JSX and example view files only; CSS there belongs to Wrangler static assets. See
[the MVC guide](https://github.com/setu-ts/setu-ts/blob/main/docs/mvc.md#styling-server-rendered-views).

The full-stack template includes Tailwind through Vite, copied shadcn Button/Card, a fixed app shell
and a light/dark/system toggle. Run `npx shadcn add <component>` to add more components.

## Database schema tools

On Node and Bun, `add database --type drizzle` adds `db:generate` / `db:migrate`, drizzle-kit and a
create-only `drizzle.config.ts` (`--dialect postgresql|sqlite`, default postgresql). `--type prisma`
adds `db:generate`, `db:migrate`, `db:deploy`, Prisma 7 and `prisma.config.ts`. The PostgreSQL arms
add a `postgres` Compose service on host port 5432 (`${POSTGRES_PORT:-5432}`) that `DATABASE_URL`
points at, and pin `@types/pg` at `^8.23.1` beside the schema tool. Existing scripts and configs are
preserved. Create the schema at `src/database/schema.ts` or `prisma/schema.prisma` yourself; see the
[database setup](../packages/database-plugin/README.md#prisma-7-setup). Deno prints the commands;
Workers adds no schema scripts. Schema migrations are separate from `setu g migration` data
migrations in `src/migrations/run.ts`.

Both configs read `DATABASE_URL` from `.env` and leave the check to the tool: with no URL, the
commands that never connect run (`generate`, `validate` and `format` for Prisma; `generate` and
`check` for Drizzle), so a CI job that only generates need not set it, and the tool refuses a
command that connects (Prisma names the command, drizzle-kit the missing `url`; Prisma's
`generate --sql` connects).

## On Cloudflare Workers

On Cloudflare Workers, `setu add queue`, `scheduler`, `realtime-backplane`, `cache` and `storage`
are refused — each refusal names the Workers replacement: `CloudflarePlugin`'s queue export,
`WorkersCron` through a `scheduled` export and `[triggers] crons`, the Durable Object backplane arm,
the KV cache arm and the R2 storage arm. `setu add database` prints the D1 registration — the
adapter, its imports, the commented `[[d1_databases]]` block in `wrangler.toml` and
`wrangler d1 migrations` — and a socket `--type` is refused; `setu add idempotency` and
`setu add messaging` install the package and print what to register, the Durable Object idempotency
store and `CloudflarePlugin`'s messaging arm.

The `smtp`, `ses` and `sendgrid` mail arms print there too: `smtp` needs a socket the isolate cannot
hold open, `sendgrid` prints on every runtime because its empty `SENDGRID_API_KEY` stops the app at
registration, and `ses`'s reachability probe cannot answer without AWS credentials, so writing it
would report the application unhealthy on `/health`. `setu g migration` is refused there, naming
`wrangler d1 migrations create` and `apply`. The vector-store adapter is not asked on Workers, and
`--adapter qdrant` or `pgvector` is refused there in favour of `VectorizeVectorStore`.

In a generated minimal, `rest` or class-based Workers config, `setu add cloudflare` inserts
`CloudflarePlugin({ env })`, because `RuntimePlugin` already passes the platform's `waitUntil`. A
config scaffolded before that, whose factory names the parameter `_waitUntil` and never reads it,
gets `CloudflarePlugin({ env, ...(waitUntil ? { waitUntil } : {}) })` and the parameter renamed to
`waitUntil` in the same edit; any other config that does not already call `CloudflarePlugin` gets
the steps printed.

<!-- version:history -->

A config scaffolded before 0.10.0 has no such parameter and its entry does not pass one; the command
points at [the upgrade guide](./upgrading.md) for both edits.

## Details

### An existing registration

A transport's options merge into an existing call's object literal — the imports the merged text
reads go in with them — and a spread, a non-literal or a conflicting key keeps the call and prints
the merged literal; on a full-stack project the cache, scheduler and realtime-backplane transport
arms are written as the starter's own options. Several packages in one call are wired in one batch:
one Compose plan carries every selected backing service.

Re-running `setu add` with a different backend than the existing call already names leaves that call
unchanged and exits 0 — other files the new backend needs may still be written (a transport's
variables go only into a dotenv file `setu.config.ts` already loads; a missing one is named, not
created), and a database `--type` of the other schema tool is refused (exit 1) as below — printing
the call to set, or saying `setu.config.ts` already passes those options; a transport call that
names no backend takes the transport's options by the merge above, and any other call with the
application's own arguments is kept and the full call printed, except the transactional option
beside agent-runs, merged as below. The bare calls `add mail`, `add websocket` and — beside
agent-runs — `add idempotency` wrote earlier are the exception, upgraded to the call this run
writes.

### Refusals

`setu add` reads a `setu.config.ts` of at most 64 KiB (65,536 bytes). A larger one is refused before
any write, with exit 1 and a message naming the file and its size; move code out of it into a module
it imports. Each package of a `setu add a b` checks the config as it stands then, so if adding `a`
grows the config past the cap, `a` stays added and the command stops at `b` with exit 1. A
`setu g module` that switches a flat project to modules refuses such a config too, with exit 1,
before moving anything, when the config names `controllers`, `services` or a file it moves.

`--backplane messaging` is refused (exit 1) when no message broker is installed or in the same call.
`setu add decorator` refuses a functional project, because the installed plugin is what switches
`generate` and `setu check` to class-based rules; start a class-based `rest` or `microservice`
project with `--style class-based` (full-stack has no class-based variant).

A second schema tool is refused before any edit — exit 1, naming every trace found (its config file,
its package in any dependency field, a `db:` script or task whose command names its binary as a
whitespace-separated word, so `echo prisma` counts too) — while re-adding the tool the project
already uses exits 0, reporting the schema config and any kept script as left unchanged.
`--type prisma --dialect` with anything but `postgresql` is refused (exit 2): the Prisma arm
scaffolds PostgreSQL only, and another dialect is registered by hand per the database-plugin
README's Prisma 7 setup (the refusal names `@prisma/adapter-mariadb` for `mysql` and
`@prisma/adapter-better-sqlite3` (`@prisma/adapter-libsql` on Bun) for `sqlite`);
`--type drizzle --dialect mysql` is refused (exit 2): the CLI does not scaffold MySQL yet.

### Drizzle dialects and ignore files

A SQLite database file is added to `.gitignore` and `.dockerignore`, and Drizzle's `drizzle/` output
to `.prettierignore`. An existing `drizzle.config.ts` is left as it is, and `add` says so. A dialect
it can read, not the flag, decides the driver and the Compose service, and `add` names it when it
differs from the one chosen. When it cannot read the dialect, `add` exits 1 before writing anything
unless `--dialect postgresql` or `--dialect sqlite` names it, and then follows the flag. A kept
dialect it does not scaffold, such as `mysql`, exits 1 the same way, whatever the flag.

### A view in a module whose files cannot be read

With `--module <name>`, the command refuses a module whose recognition evidence is refused
(`setu.E013`), since its activation is unknown. While a path under the module cannot be read and the
rewrite would change the file — decided by the same structural comparison `setu sync` makes — the
module's `index.ts` is left unchanged (the rewrite would drop a registrar `setu sync` keeps) and one
`Held …` line names the barrel, the refused path and why, and says the new view is not active yet; a
rewrite that would change nothing structural writes nothing and prints no line, so a comment on the
index survives. The views controller itself is still written.
