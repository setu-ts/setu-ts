# CLI: Builds, clients and credentials

`setu build` bundles a Node service for production, `setu client` generates a typed client from the
app's OpenAPI document, and `setu credentials init` creates an encrypted credentials file. Plugins
can add commands of their own.

## Production build (`setu build`)

`setu build [--dir <path>] [--dry-run]` checks CLI wiring, then bundles a Node service into
`dist/main.js` with source maps that carry no source text. It also emits
`dist/src/migrations/run.js` when the source runner exists. A workspace root refuses with exit 2:
use `setu build --dir apps/orders`. Bun and Deno run source natively; Workers uses Wrangler. The
command never boots the application.

`SETU_SOURCE_MAPS` chooses the server maps for every `setu build` — every template — and the
generated full-stack `vite.config.ts` applies the same rule: unset — the default — or empty writes
maps that name files and lines but hold no source text, and `off` writes none; any other value is a
usage error naming the variable and the one accepted value. With `off`, `setu build` also removes
the maps an earlier build left in `dist/` and `build/server/`; React Router empties `build/` itself
before every build, and with `off` the Vite build writes none.

Worker-pool tasks use a literal `new URL('./src/tasks/hash.task.ts', import.meta.url)`. `setu build`
emits `dist/src/tasks/hash.task.js` and rewrites the URL relative to each containing bundle,
including the migration runner. A literal reference whose target file does not exist is refused with
the file and line, and a non-literal reference naming `.task.ts` in the call is refused the same
way; a path held in a variable is not detected (it builds without the task), so keep the literal in
the call. `--dry-run` lists task outputs. Keep the `.task.ts` source suffix in development.

Generated Node `build` runs `tsc --noEmit && setu build`; full-stack prefixes `react-router build`.
`npm start` defaults `NODE_ENV` to `production` (keeping a preset value), checks that `dist/main.js`
exists and runs `node … dist/main.js`; it does not build, and exits 1 with
`dist/main.js is missing; run the build script first` when the build has not run. `start:dev` runs
`tsx watch main.ts`, or `tsx dev.ts` for full-stack. `start:debug` runs
`node --inspect --import tsx main.ts` (full-stack uses `dev.ts`). The CLI command itself does not
run TypeScript: use the project's build script for type-checking.

`build` type-checks DI tokens; graph validation happens at boot, so run `npm test` before building
an image.

Workspace libraries are inlined; npm packages, including optional peers and libraries' own
dependencies, remain external. Runtime imports declared only in the importing project's or library's
devDependencies (a package also listed under peerDependencies included, since `npm ci --omit=dev`
omits it) fail with the package and importing file named: move them to dependencies. `--dry-run`
checks wiring and prints entries, output paths and externals without bundling or writing. The bundle
is checked before `dist/` is replaced, so a refused build, or one whose bundle fails, keeps the
previous output; a failure while writing the new files (a full disk, for example) can leave `dist/`
incomplete, and rebuilding restores it. A symlinked dist directory is refused, and every CLI command
refuses a manifest that is itself a symbolic link instead of reading through it; that refusal relies
on `O_NOFOLLOW`, so on Windows (which has none) a linked manifest is followed, as the CLI's writer
has always been. Build failures exit 1; unsupported scope/runtime exits 2. See
[deployment](./deployment.md) and [upgrading](./upgrading.md) for images and scripts.

Native bun build and deno compile are optional custom packaging choices.

Standalone projects include Dockerfile and .dockerignore. Workspace images use the root context and
--build-arg MEMBER=orders. Node installs production dependencies in a separate runtime stage; Bun
uses --production and a hoisted-linker bunfig.toml so members resolve shared libraries. Deno runs a
declared build task before caching source. See the
[upgrade guide](https://github.com/setu-ts/setu-ts/blob/main/docs/upgrading.md) for existing
scripts, ignore files and images.

Projects using Swagger declare `swagger-ui-dist` through their template's npm dependencies,
including the Deno import map. Node, Bun and Deno self-host the three `/docs` assets (Deno start
tasks grant read access); Workers templates select pinned CDN assets. Full-stack projects pass that
choice through the starter's `openapi` option.

## Typed client: `setu client`

```bash
setu add sdk
npm install
npm run client
npm run client:check
setu client --input openapi.json
setu client --input https://api.example.com/openapi.json --output src/clientsdk/api.ts
```

`setu client` generates `src/clientsdk/api.ts` with the project's installed `@setu-ts/sdk`.
`setu add sdk` adds `client` and `client:check` scripts (tasks in a Deno project). Existing scripts
are preserved and noted. The runner is bare `setu` when the project has the CLI as a development
dependency, otherwise the runtime's CLI invocation. The generated `check` script is unchanged:
client drift checking is opt-in for CI.

Without `--input`, the command loads `setu.config.ts`, starts the app **without a port**, reads the
OpenAPI capability after init/bootstrap, and stops in a `finally`. Before it loads the
configuration, `setu` loads the project's dotenv files — the paths `envFilePath` declares, in order,
or `.env` when it declares none; none on Workers, whose `.dev.vars` Wrangler owns, and none on Deno
when the configuration declares no dotenv file — so a value kept in them reaches the boot, and a
variable already set in the shell wins over every file. On Bun it reads only those files, without
the `.env.local`/`.env.<NODE_ENV>` auto-loading or `${VAR}` expansion Bun's own start applies.
Startup hooks run, so a database connects or a scheduler may start jobs. A shutdown failure warns
without changing the outcome. OpenApiPlugin must be registered (already true for REST scaffolds);
absent capability gets guidance to `setu add openapi` or `--input`.

`--input` never loads the application. It accepts JSON files relative to the **CWD**, independent of
`--dir`, or HTTP(S) URLs fetched with `accept: application/json`, a 30-second timeout, and no
credentials or extra headers. Both are bounded at 16 MiB. The document must be an object with an
`openapi` string starting `3.` and an object `paths`. YAML and other URL schemes are refused. For a
protected document, save it to a file. For Workers bindings or live-service bootstrap needs, use
this path; it also captures the deployed routes when environment-dependent boot differs locally.

| Flag                  | Behavior                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| `--output <path>`     | Relative `.ts` path inside the project; default `src/clientsdk/api.ts`; links refused               |
| `--document <name>`   | Read one named document from the local application (cannot be used with `--input`)                  |
| `--input <file\|url>` | Read a saved or served JSON document without booting                                                |
| `--factory <name>`    | TypeScript identifier; default `createApi`                                                          |
| `--type-name <name>`  | TypeScript identifier for the client interface; default `Api`; change it for a component-name clash |
| `--dir <path>`        | Select one project or workspace member; roots refuse with member guidance                           |
| `--config <path>`     | Override the boot module; refused with `--input`                                                    |
| `--dry-run`           | Print the write plan without writing; refused with `--check`                                        |
| `--check`             | Compare generated bytes without writing; first differing line is reported                           |

To generate from a named document of a local application, configure the document in `OpenApiPlugin`
and use its `apiVersion` filter when several versions share a method and path.

The first line identifies a CLI-owned file:
``// Generated by `setu client`. Do not edit; run `setu client` to regenerate.`` An existing file
without it is refused, with no `--force`. The writer also refuses an existing file over 1 MiB. Node,
Bun and Workers outputs carry `/* eslint-disable */` and use the project's own Prettier and config
(the CLI's copy is a fallback only if Prettier is absent). Deno outputs carry
`// deno-fmt-ignore-file` and `// deno-lint-ignore-file` and are left unformatted. There is no tool
version or timestamp in the header.

Exit 0 means a successful write, dry-run, or current check. Exit 1 means a missing or stale client,
or a document/generation failure; the message distinguishes them and names `setu client` to
regenerate. Invalid usage exits 2; interruption exits 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP).
Full-stack page and asset routes are left out of the document (the `react-router-plugin` owner and
`/__vite/*`); OpenApiPlugin's `exclude` option adds more.

## Encrypted credentials (`setu credentials init`)

```bash
setu credentials init                                    # creates config/credentials.json
setu credentials init --file secrets/app.json --key-name APP_CREDENTIALS_KEY
setu credentials init --dir apps/api --dry-run
```

`setu credentials init` creates the encrypted credentials file
`SecretsPlugin({ provider: 'credentials-file' })` reads: one AES-256-GCM envelope over an empty
object, at `--file` (default `config/credentials.json`) inside the project `--dir` selects. The key
is 32 random bytes, base64url, generated in this process. It is written into the project's dotenv
file — the one `setu add auth` writes `JWT_SECRET` into: `.dev.vars` on Cloudflare Workers, the
configuration's `envFilePath` when it declares one, `.env` otherwise — a new file created owner-only
(0600), an existing one keeping its mode, with an empty `<key-name>=` row in the committed example
beside it (`.env.example`, `.dev.vars.example`, or `config/secrets.env.example` for
`envFilePath: 'config/secrets.env'`), the file listed in `.gitignore` and, when the project has one,
in `.dockerignore`. In a workspace member whose configuration names a custom dotenv file — one the
generated `.env`/`.env.*` rules do not cover — the path is recorded in `setu.workspace.json`, so the
managed root `.dockerignore` lists `apps/<member>/<path>`. For a project at or under `apps/<name>`,
a `setu.workspace.json` above it that cannot be read or is invalid is refused rather than treated as
a standalone project; a project elsewhere under that manifest keeps the standalone behaviour. The
run then prints no key: one line says where it went and reminds you to set it in your production
secret store too, followed by the `SecretsPlugin` registration line for the file (with `--dir` and a
relative `--file`, a line saying the path is relative to that directory, where the application must
start), which names `keyName` only for a non-default variable. A project that loads no dotenv file —
a Deno one whose configuration declares no `envFilePath` — keeps the printed key: the run prints it
once on its own line, only when it created the file, then names the variable to store it as —
`SETU_CREDENTIALS_KEY` unless `--key-name` says otherwise — and export it before starting the app.

A dotenv file that already assigns the variable, commented out included, is refused with exit 1
naming the file and the variable: this command writes a new key and never replaces one. An existing
target is refused with exit 1 and never overwritten; values are changed with the editing script in
the secrets-plugin README, which reads the key from your shell — after `setu credentials init` the
key is in the dotenv file, so load it from there first (`node --env-file=.env script.ts` on Node
22.18 or newer, which runs TypeScript directly; add `--experimental-strip-types` on 22.15 to 22.17;
`--env-file=.dev.vars` on Workers) — or, if its key is lost, its values cannot be recovered without
the key: delete the sealed file, remove the old key line (`SETU_CREDENTIALS_KEY`, or the
`--key-name` you chose) from the dotenv file (commenting it out is refused the same way), and run
`setu credentials init` again with the same `--file`, `--dir` and `--key-name`. `--file` must stay
inside the project, links are refused, and outside a project (no `package.json`, `deno.json` or
`deno.jsonc`) the command exits 1 and writes nothing. At a workspace root it exits 1 too: run it in
a member, or pass `--dir <member>`. `--dry-run` prints the write plan — the sealed file and, when
the project loads one, only the dotenv rows, ignore-file entries and workspace manifest or root
container-file updates the real run would change (a committed example that already assigns the
variable is not in it) — generates no key and writes nothing.

## Plugin-contributed commands

A plugin can register its own verb under `CAPABILITIES.CLI_COMMAND`. Discovery imports the project's
`createApp()` and starts it with **no port** — the kernel skips `listen` without one, but init and
bootstrap hooks do run, so a database plugin connects and teardown is unconditional. Before it
imports the configuration, `setu` loads the project's dotenv files — the paths `envFilePath`
declares, in order, or `.env` when it declares none; none on Workers, whose `.dev.vars` Wrangler
owns, and none on Deno when the configuration declares no dotenv file — so a value kept in them
reaches the command, and a variable already set in the shell wins over every file. On Bun only those
files load: the command does not read `.env.local`/`.env.<NODE_ENV>` or expand `${VAR}` as Bun's own
start does. A dotenv file the CLI's bounded regular-file reader cannot read as text — a symbolic
link, a file over 1 MiB, bytes that are not UTF-8 — is named once on stderr and not loaded, and the
command continues without it (`setu client` loads the same files under the same rule); so is a
declared path whose real location is outside the project, for example through a linked directory. A
filesystem failure, a permission error for one, still fails it:

```bash
setu commands          # list what this project's plugins provide
```

Built-in verbs match first and never boot the project. Two plugins claiming one command name is
refused rather than resolved by load order.

### Registering and running one

A plugin publishes commands with `ctx.cli.register(name, handler)`. `setu` finds them by loading
your `setu.config.ts` and starting the application with **no port**, so nothing binds a socket. It
always stops the application afterwards, including when a handler throws.

```bash
setu commands          # list what this application's plugins provide
setu db:migrate up 3   # positionals after the name reach the handler
```

```typescript
import type { IPlugin, IPluginContext } from '@setu-ts/common';

// Your migration runner, invoked with the first positional (or `latest`).
const migrate = (target: string): Promise<void> => Promise.resolve();

export const MigrationsPlugin: IPlugin = {
  name: 'migrations',
  version: '1.0.0',
  register(ctx: IPluginContext): void {
    ctx.cli?.register('db:migrate', async (args) => {
      await migrate(args[0] ?? 'latest');
    });
  },
};
```

Handlers receive positionals only. `setu` consumes its own flags, so pass a plugin command's flags
after `--`:

```bash
setu db:migrate -- --verbose --dry
```

Built-in verbs (`new`, `generate`, `commands`, `help`) match **first**, so a plugin cannot shadow
them — and those paths never import your project. Only an unmatched first positional boots it.

Two plugins registering the same name is refused rather than resolved by load order.

> **Running a plugin command starts your application**, which means every plugin's init and
> bootstrap hooks run — a database plugin will connect. That is inherent to reading commands the
> plugins register at startup.
