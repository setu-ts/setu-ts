# CLI Guide

The `setu` CLI scaffolds projects and generates code that is already wired into a registration site.
This page gets you started and lists every command and option; each topic has a page of its own.

[`PUBLIC_API.md`](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#cli-setu-tscli) is the
authoritative reference for flags, options and exit codes.

## Install

```bash
npx @setu-ts/cli new my-app
npm install --global @setu-ts/cli
```

`npm create @setu-ts my-app` is the same as `setu new my-app`. The CLI is one Node program, whatever
runtime it scaffolds for: it requires Node 22.15.0 or newer and supports
`^22.23.4 || ^24.22.1 || >=26.12.1`.

## Quick start

```bash
npm install --global @setu-ts/cli
setu new my-app --template rest
cd my-app && npm install && npm run start:dev
setu generate module orders
setu add database --type drizzle
setu check
```

`setu new` asks for anything a flag leaves out when it runs at a terminal. `setu generate` writes
wired code, `setu add` installs and registers a package, and `setu check` confirms nothing is left
unregistered.

## Commands

| Command                                                                                       | What it does                                                                             | Page                                              |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `setu new <name>`                                                                             | Scaffold a project, or a monorepo root with `--workspace`                                | [Scaffolding projects](./cli-scaffolding.md)      |
| `setu generate <schematic> <name>` (`setu g`)                                                 | Generate wired code: controllers, services, jobs, modules and more                       | [Generating code and modules](./cli-generate.md)  |
| `setu add <package>`                                                                          | Install a Setu-TS package and register it                                                | [Adding packages](./cli-add.md)                   |
| `setu generate app <name>`, `setu adopt`, `setu workspace …`                                  | Add members, convert a project, build and deploy every member                            | [Workspaces](./cli-workspaces.md)                 |
| `setu check`, `setu sync`                                                                     | Find unregistered code; rewrite CLI-owned files                                          | [Wiring check](./cli-check.md)                    |
| `setu build`, `setu client`, `setu types`, `setu credentials init` and `set`, `setu commands` | Production bundle, typed API client, route names, encrypted credentials, plugin commands | [Builds, clients and credentials](./cli-build.md) |
| `setu agents`                                                                                 | Write or check the project's `AGENTS.md` brief                                           | [Agent briefs](./cli-agents.md)                   |
| `setu devtool enable`                                                                         | Enable the local diagnostics connector                                                   | [Scaffolding projects](./cli-scaffolding.md)      |

## Options

<!-- version:history -->

| Option                  | Used by                                        | What it does                                                                                               |
| ----------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--dry-run`             | every command that writes                      | Print `would create`, `would update` or `unchanged` per file and write nothing                             |
| `--dir <path>`          | every project command                          | Work in this directory instead of the current one (a relative path is resolved against it)                 |
| `--yes`, `-y`           | `new`, `add`, `generate`                       | Take every default and ask nothing                                                                         |
| `--template <name>`     | `new`                                          | Pick a composition: none, `rest`, `microservice`, `full-stack` ([templates](./cli-scaffolding.md))         |
| `--runtime <target>`    | `new`, `generate`                              | `node` (default), `deno`, `bun` or `cloudflare-workers`; `generate` reads it from the project when omitted |
| `--example <app>`       | `new`                                          | Download an example as a standalone Node project ([examples](./cli-scaffolding.md#start-from-an-example))  |
| `--dotenv <path>`       | `new`, `generate app`                          | Choose the dotenv file path                                                                                |
| `--broker <name>`       | `new`, `add messaging`                         | Pick the message broker ([brokers](./cli-scaffolding.md#choose-a-message-broker-and-job-queue))            |
| `--queue <name>`        | `new`, `add queue`                             | Pick the job queue backend: `memory`, `redis`, `rabbitmq`                                                  |
| `--redis-client <name>` | `new`, `add`                                   | `ioredis` (default) or `node-redis` for every Redis arm                                                    |
| `--logger <name>`       | `new`, `generate app`                          | `console` or `pino`; since 0.11.0                                                                          |
| `--depends-on <name>`   | `generate app`                                 | A member this one waits for in `dev` and Compose; repeatable                                               |
| `--module <name>`       | `generate`, `add view`                         | Place the file in this feature module ([modules](./cli-generate.md#place-a-file-in-a-module---module))     |
| `--page`                | `generate module`                              | Full-stack: write a page with a loader, action and form instead of `/api` routes                           |
| `--api`                 | `generate module --page`                       | Also write the `/api/<name>` controller                                                                    |
| `--fields name:type…`   | `g module`, `g job`, `g event-handler`         | Name the record's fields; since 0.14.0 ([fields](./cli-generate.md#generate-a-module))                     |
| `--adopt-controllers`   | `generate module`                              | First module only: move the flat controllers and services into it                                          |
| `--config <path>`       | plugin commands, `client`, `types`, `commands` | Load the app from this file instead of `./setu.config.ts`                                                  |
| `--help`, `-h`          | every command                                  | Print usage                                                                                                |
| `--version`, `-v`       | every command                                  | Print the version                                                                                          |

A command refuses an option it does not take with exit `2`, writes nothing, and suggests the nearest
known name (`--templat` suggests `--template`). Use `--option=<value>` when a value begins with `-`.
The rules for each flag are on its command's page and under [Details](#details).

## Exit codes

| Code  | Meaning                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------- |
| `0`   | Success, including `--help` and `--version`                                                             |
| `1`   | The project refuses the change, or a step failed: a file exists, a write failed, the app failed to load |
| `2`   | The command line is wrong, whatever the project: an unknown command, option, value or name              |
| `130` | Interrupted by Ctrl+C (SIGINT); built-in writes are rolled back                                         |
| `143` | Interrupted by SIGTERM; rolled back as for `130`                                                        |
| `129` | Interrupted by SIGHUP; rolled back as for `130`                                                         |

A command whose output is closed early, as in `setu adopt | head -1`, still finishes with its usual
code. Two cases differ: a question that cannot be shown ends the run with `129`, and
`workspace build` and `workspace deploy` fail when a tool they start cannot write.

## Not yet supported

- **A general `--starter` flag.** `full-stack` composes through `@setu-ts/full-stack-starter`, but
  the other templates emit inline wiring and there is no flag to pick a starter for them.
- **Flags for plugin commands.** Handlers receive positionals only; use `--` to forward flags.
- **Prompting inside `setu generate`.** A generate runs inside scripts and editor hooks; only
  `setu new` and `setu add` ask questions.

## Next Steps

- [Getting Started](./getting-started.md) — the framework itself
- [Decorators Guide](./decorators.md) — what the decorated schematics emit
- [Plugin Catalog](./plugins.md) — every plugin a template can register
- [Runtime Deployment](./runtime-deployment.md) — shipping what you scaffolded

## Details

### Node version

Below Node 22.15.0, the CLI refuses to start with exit `1` and names the supported range
`^22.23.4 || ^24.22.1 || >=26.12.1`. On a Node host at or above Node 22.15.0 but outside that range,
it prints one warning to stderr and continues. Bun and Deno hosts skip both checks.

### Options in full

- `--dry-run` classifies each file from the bytes the real run would write. A plan with a collision,
  or a target behind a link, prints only its refusal lines and exits `1`.
- `--example` fetches the example at the CLI's release tag; a dry run fetches nothing. It refuses
  template, workspace and composition overrides.
- `--template` left out yields the functional minimal plugin set.
- `--dotenv` applies to ConfigPlugin-backed templates off Workers. Node owns the former dotenv flag;
  a launcher that passes it through gets a refusal pointing to `--dotenv <path>`.
- `--broker` takes `memory`, `redis`, `rabbitmq`, `nats`, `kafka`, `pubsub` or `service-bus`.
  `--broker` and `--queue` rewrite the template's wiring, add the connection variable to the dotenv
  pair and write `docker/compose.yaml` starting the backend. Both are refused where they would do
  nothing: on Cloudflare Workers and on templates that register no messaging or queue.
- `--redis-client node-redis` makes the project depend on `redis` and wires each plugin through a
  generated `src/node-redis.ts`. A workspace records it as `redisClient`; members and `generate app`
  follow the workspace and refuse the flag. Refused without a Redis arm and on Workers.
- `--logger` defaults to `pino` on Node, Deno and Bun and to `console` on Cloudflare Workers, and
  adds `pino` at `10.x` only when chosen. Workers, minimal hosts and workspace roots refuse `pino`
  by name.
- `--yes` is accepted by `generate`, `generate custom`, `generate app` and `generate library`, which
  never prompt. It is a no-op when no prompter is present.
- `--depends-on` makes root `dev` wait for each prerequisite's `/ready` endpoint, and Compose wait
  for it to be healthy where it has health probes (started, otherwise).
- `--module` is required for a `controller`, `route`, `service` or `sse` once the project has
  modules, and refused while it has none. It also applies to `schema`.
- `--page` applies to a functional full-stack project. `--api` without `--page` is refused.
- `--fields` replaces the schema's default field (`name` for `g module`, `id` for `g job` and
  `g event-handler`). Types are `string`, `number` or `boolean`, `?` marks a field optional, and
  names follow a strict lowerCamelCase grammar.
- `--adopt-controllers` rewrites imports and keeps URLs.

### How options are checked

- Option checks are subcommand-aware for `generate app`, `generate library`, `workspace ports`,
  `workspace broker`, `workspace rpc`, `workspace build` and `workspace deploy`. A suggestion is
  offered when a known name is within a small edit distance (`--base-port` suggests `--port`).
- Some flags stay recognized only to give a specific refusal: `--di`, `--depends-on`, `--rpc` and
  the removed `--transport` flags on `new`, and the broker flags and `--runtime` on `generate app`.
- Plugin-registered commands accept only `--dir` and `--config`: a handler receives positionals
  only.
- A valued built-in option without a value exits `2` before writing, and so does a value on an
  option that takes none (`--dry-run=true`).
- Exit `2` also covers a missing argument, an unknown `--runtime`, an unknown package, a duplicate,
  an unknown value of a fixed-set flag, a `--dialect` the `--type` does not take, a malformed
  `--module` name, a name that cannot form an identifier (empty after normalization, or
  digit-leading such as `2fa`), and a workspace member name ending `-pods` or longer than 58
  characters.
- Exit `1` covers what the project refuses — its runtime, template or layout — a gated schematic's
  plugin being absent, a handler that threw, and every project-state refusal of `setu add`.

### The target of `setu new`

`new` accepts an absent target or an empty directory, including a directory containing only `.git`.
It refuses a file anywhere in the target path and reports the entry count for a non-empty target. It
locks the folder while it writes, so two runs cannot fill the same one, and a run that fails removes
the folders it created. Dry runs print `WOULD REFUSE` for these cases and write nothing.

### The write lock

Every command that changes a project's files holds `.setu-ts/write.lock/` while it runs, using the
workspace root for members: `new`, `add`, `generate`, `sync`, `adopt`, `agents`, `client`, `types`,
`credentials init` and `set`, `devtool enable`, and `workspace broker`, `rpc` and `ports`. Dry runs
and `--check` skip the lock, and `setu build`, which writes only `dist/`, takes none. A second
writer exits `1` and names the lock path; it never removes or replaces an existing lock. If a killed
command leaves a lock behind, confirm no Setu command is running before deleting the named
directory.

### Interrupts and rollback

- SIGINT (Ctrl+C, exit 130), SIGTERM (exit 143), SIGHUP (exit 129) and caught errors roll back the
  files the run wrote. Incomplete recovery is reported.
- A terminal that closes, at a question or during a write, is a SIGHUP.
- A second signal ends the run at once with the first signal's status, except a repeated SIGHUP,
  which a closing terminal can send more than once. A repeat of the same signal within 100 ms counts
  as one. Inside a file transaction — a real `setu adopt` from its first move on, the module switch
  in `g module --adopt-controllers`, and the `writeFiles` writes and restores — a second signal
  waits so the rollback completes; waiting on project code there (the formatter) is cut short by the
  first signal.
- `build`, `check`, `--help` and `--version` have nothing to roll back (the next `build` rewrites
  `dist/`): a signal ends them at once with the same codes.
- SIGKILL (`kill -9`) and power loss end the command without rollback and can leave files behind,
  which the next run's overwrite refusal or `setu check` names.
- When `setu adopt` refuses to run after a killed one, follow
  [the recovery steps](./cli-workspaces.md#after-a-killed-setu-adopt) before you restore anything
  from Git.
- A plugin command interrupted before it boots does not run. During a handler, the CLI stops
  awaiting it and runs the application's shutdown hooks before exiting; handlers release their
  resources through those hooks, and their external side effects are not rolled back. An
  interruption during application startup is acted on once startup settles.
