# @setu-ts/cli

## Production builds

Run `npm run build` then `npm start` in a generated Node service.
`setu build [--dir <member>] [--dry-run]` checks wiring and bundles main.ts and an optional
migration runner into dist/ with source maps carrying no source text; `SETU_SOURCE_MAPS=off` turns
them off in every template's build, and the generated full-stack vite.config.ts reads the same
variable. Libraries are inlined; npm packages remain external. A runtime devDependency import fails
with the package and importing file named. Workspace roots refuse: select apps/<member>. Dry-run
prints the plan without writing. Use the build script to type-check before bundling.

Use start:dev for source development and start:debug for debugging. Full-stack uses dev.ts during
development and builds its frontend before production. DI graph validation runs at boot: run npm
test before building an image. Bun and Deno keep running source; Workers uses Wrangler. Native bun
build and deno compile are optional custom packaging choices.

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

The `setu` command-line tool: project scaffolding and plugin-aware code generation for the Setu-TS
framework.

## Installation

`setu` is a Node program requiring Node 22.15.0 or newer; its supported range is
`^22.23.4 || ^24.22.1 || >=26.12.1`. It is published to npm with a `bin`. Run it without an install,
install it globally, or start through `npm create`:

```bash
npx @setu-ts/cli new my-app
npm install --global @setu-ts/cli          # then: setu new my-app
npm create @setu-ts my-app                 # the same as setu new my-app
```

It loads a project's TypeScript — `setu.config.ts` for plugin commands, a custom schematic — through
`tsx`, resolving the project's own imports from its `node_modules`. A Deno project sets
`nodeModulesDir: "auto"` so `deno install` creates that directory; run it once before
`setu <plugin-command>`.

## Scaffolding a project

`setu new my-app --example rest-api` downloads a runnable example from the GitHub tag matching this
CLI's version and creates a standalone Node project. Run `cd my-app && npm install`, then
`npm run smoke` (the example's proof, which exits), then `npm start` (which serves until stopped).
`--dry-run` lists paths without fetching; downloads all finish before writing. Examples keep their
own composition and refuse composition flags such as `--template` and `--workspace`; only
`--runtime node` is accepted. See
[the example options](https://setu-ts.dev/docs/cli/#start-from-an-example) and
[walkthroughs](https://setu-ts.dev/docs/examples/). The template scaffolds below generate their own
project structure.

```bash
setu new my-app                                  # Node, minimal (runtime plugin only)
setu new my-app --runtime deno                   # node (default) | deno | bun | cloudflare-workers — see below
setu new my-app --template rest                  # rest | microservice | class-based | full-stack
setu new my-app --template rest --style class-based   # functional | class-based (rest, microservice)
setu new my-app --template rest --dotenv config/.env.local
```

`--runtime` chooses the manifest and the start command, not the code. The generated `setu.config.ts`
holds the same statements on `deno`, `node` and `bun`. It is byte-identical between `node` and
`bun`, which format it with Prettier. On `deno` it keeps the line breaks the CLI renders, which
differ wherever Prettier would rewrap them, as in the full-stack template and some `--broker` arms.
Every environment read in it and in `src/` takes the same `process.env.X` form on all three;
`main.ts` and `src/` are byte-identical between `node` and `bun`, while the `deno` form carries the
same statements in `deno fmt`'s line breaks and its `main.ts` prints no `Listening on …` line,
because Deno prints its runtime banner. `RuntimePlugin` detects the platform at startup, so a
project can move between those three by swapping its manifest. `cloudflare-workers` differs in its
entry and factory. See
[Runtime targets](https://github.com/setu-ts/setu-ts/blob/main/docs/cli.md#runtime-targets) for the
steps.

Every project gets a `setu.config.ts` exporting `createApp()` — the one place its plugin list lives.
`main.ts` imports it to start the server, and `setu` imports it to find plugin commands, so the two
cannot disagree. The factory does **not** start the application.

The factory returns `IKernelApplication` (or `Promise<IKernelApplication>` for a starter), so it
works directly with `createTestApp({ app: await createApp() })`. Every Deno, Node, and Bun scaffold
includes `test/app.test.ts`, which starts this composition without a socket, checks `/health` (`/`
on the minimal host), and stops it. Workers requires the platform environment: its
`test/app.test.ts` boots the real Worker on workerd through wrangler (`test/support/server.ts`), and
its `test` task runs `tsx --test`. For an existing project, `setu add testing` pins the testing
package in Deno's import map or npm's `devDependencies`.

On Deno, Node, and Bun, config-backed templates emit a gitignored `.env` and tracked `.env.example`,
and load the selected path through `ConfigPlugin({ envFilePath })`. Use `--dotenv <path>` to select
another relative path. Cloudflare Workers use request bindings and therefore emit no dotenv file or
filesystem configuration; `--dotenv` is refused there. Values needed while constructing a plugin
must come from this pre-construction environment source; `ConfigPlugin` cannot retroactively
configure a plugin already built.

| Template       | Plugin set                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _(none)_       | `RuntimePlugin` only.                                                                                                                                   |
| `rest`         | Runtime, Config, Logger, Validation, HttpSecurity, Health, Metrics, OpenApi + `errorHandler()`.                                                         |
| `microservice` | `rest` plus Messaging, Queue, Resilience, Telemetry.                                                                                                    |
| `class-based`  | Alias of `rest --style class-based`: `rest` plus decorators and DI, an `@Injectable` service, and a `@Controller` with a class-position `@Inject` list. |
| `full-stack`   | A React Router 8 SSR app: the full plugin set via `createFullStackAppFromConfig`, plus an `app/` skeleton.                                              |

`--style class-based` is accepted on `rest` and `microservice` and opts into decorators and
dependency injection together; `--template class-based` is the byte-identical alias of
`--template rest --style class-based`.

`--template microservice --runtime cloudflare-workers` is supported. The messaging and queue plugins
reach brokers over raw sockets, which Workers does not provide, so on that target they are swapped
for `CloudflarePlugin`, which serves both capabilities from Cloudflare Queues and a Durable Object.
The swap also contributes the `queue` module export the platform invokes, the reply-inbox class, and
the `wrangler.toml` stanzas both need. Service discovery is not part of it: the wiring selects the
`'static'` arm, which contacts no backend.

### `--template full-stack`

The only template that composes through a starter rather than inline wiring — its plugin set is
twenty-two, and a generated file a human is meant to edit should not open with twenty-two imports
they did not choose. Business logic lives in kernel modules under `src/modules/<name>/` (the
service, its token, and its `/api/<name>` routes or a page action; `src/modules/products/` is the
example), and pages live in `app/`: `routes/`, `components/`, client-safe `lib/` and server-only
`server/`. A loader reaches a module's service with `getService(context, TOKEN)`. The `/api/<name>`
routes `setu g module` writes are behind sign-in: it writes `src/shared/require-signed-in.ts` once
and lists it on each route, so an anonymous GET, or an unsafe request from a session that has not
signed in (even with its CSRF token), answers a Problem Details 401, and a signed-in session passes.
The example's own `/api/products` routes are open until you add that middleware to them. The
template also emits `flatRoutes` `_app`/`_auth` layout groups, the `~/*` and `~kernel/*` aliases and
the `.server.ts` convention, plus the Vite build files.

It deliberately emits **no** `lib/session.server.ts`, `lib/csrf.server.ts`, `lib/sse.server.ts`,
`lib/kv.server.ts` or `lib/service-logger.server.ts` — those are the session, SSE, secrets and
logger capabilities, reached through the service registry the SSR plugin attaches to every request.
The generated `createApp()` is `async`, and emits no hello-world route (an exact `/` handler
outranks the SSR catch-all under the M70g specificity rule, so it would shadow the application's own
index route).

It also shows the project's two middleware layers side by side, which a new reader otherwise has no
way to tell apart. `setu generate middleware` writes **kernel** middleware, which runs for every
request the application serves — health probes and API routes as well as SSR pages. React Router's
own route `middleware` export runs only for the SSR routes it is attached to and reads React
Router's context. The scaffold ships a worked example of the second:
`app/server/require-user.server.ts` redirects a visitor who is not signed in to `/login` and puts
the signed-in user on the context for the loader, and `/products` attaches it. The generated
`README.md` carries a table comparing the two, and a kernel middleware generated into a project that
installs `react-router-plugin` points at the route-level alternative in its own JSDoc.

The frontend build runs on npm even when the server runs on Deno. Deno and Workers targets get a
standalone `package.json` for Vite and React Router; Node and Bun get those dev dependencies merged
into the manifest they already have.

| Runtime              | Emits                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `node` (default)     | `package.json` (`@setu-ts/*` from npm), `tsconfig.json`, ESLint and Prettier config, `main.ts`                               |
| `bun`                | the same npm manifests as `node`, run with `bun`                                                                             |
| `deno`               | `deno.json` (`npm:@setu-ts/*` imports, `nodeModulesDir: "auto"`, `start` task), `main.ts`                                    |
| `cloudflare-workers` | `package.json`, `tsconfig.json`, ESLint and Prettier config, `wrangler.toml`, `src/index.ts` exporting `fetch` — no `listen` |

No target emits an `.npmrc` or a JSR registry mapping: every target takes the framework from npm.

Every target also gets a `README.md` and a `.gitignore`.

## Adopting an existing project

```bash
setu adopt --name orders --port 8101
```

Converts a generated single-service project into a workspace whose first member is that project. It
moves only the entries the CLI emits, so `.git`, CI configuration and the lockfile stay at the root;
records whether the project's dependencies declare health and metrics support; moves the configured
dotenv pair when its path is a single segment; and rewrites `main.ts` to bind the port the workspace
allocated it. A multi-segment `envFilePath` is left in place and the step to move it by hand is
printed.

Before either a dry run or a real run changes anything, `adopt` refuses a move/write overlap: a
planned write that would overwrite a file the conversion is about to move — it lists every collision
first. It exits 1, writing nothing, names the project's source file and its destination and says
`Move or rename the project's file, then run setu adopt again.`

Before the first move `adopt` also refuses a write target, manifest, runtime marker, config or
plugin manifest that it reads and cannot inspect, a malformed manifest, and move sources that are
not regular files; each names the file (`Failed to inspect existing files: <path> (<reason>)`) and
exits 1, where some of these exited 0 before. A planned write or move target, or a move source,
reached through any symbolic link inside the project is refused with its own message
(`<path> resolves to <real> through a symbolic link; Setu will not read or write through links inside a project. Replace the link with the files it points at, or remove it, then run this again.`);
that refusal already exited 1 before. Adopt moves files of any size: where the filesystem renames,
the journaled transaction undoes the move by renaming back — refusing and reporting it instead if
something now occupies the original path — and the bytes are never read: an unreadable file moves
too, because rename never reads it. Only a move across devices falls back to a copy, which needs a
readable file of at most 1 MiB, and a dry run cannot tell that a move crosses devices: it can print
`would move` for a file the real run then refuses and rolls back — keep such assets on the same
device as `apps/`.

On a Bun project, `adopt` writes the workspace's root `bunfig.toml`, replacing the one `setu new`
generated. It keeps one whose `[install]` table already has `linker = "hoisted"`, a finite positive
`minimumReleaseAge` and every `@setu-ts` package in `minimumReleaseAgeExcludes`, and otherwise
refuses before the first move, naming the first setting that is missing or wrong, or why the file
cannot be read as TOML.

Rollback covers SIGINT (Ctrl+C, exit 130), SIGTERM (exit 143), SIGHUP (exit 129) and caught errors:
each signal aborts the run of any command but those named below and removes the files it wrote. A
second signal ends the run at once with the first signal's status. Inside a file transaction — a
real `setu adopt` from its first move on, the module switch in `g module --adopt-controllers`, and
the `writeFiles` writes and restores — it does nothing so the rollback completes; waiting on project
code inside one (the formatter) is cut short by the first signal. A repeat of the same signal within
100 ms counts as one. If project code the run stopped waiting on (a hung Prettier config) keeps the
process alive after it reports, a second signal ends it. The dispatcher claims the interrupt for the
whole run of every command that reads it, so the rollback — and any cleanup a pending prompt or
plugin shutdown still owes — runs under that claim. Commands with nothing to roll back — `build`
(its `dist/` output is rewritten by the next run), `check`, `--help` and `--version` — never read
the interrupt: the signal ends them at once with the same codes. SIGKILL (`kill -9`) and power loss
end the command without rollback and can leave files behind, which the next run's overwrite refusal
or `setu check` names. Re-running `setu adopt` converges.

## Broker and RPC style

A workspace records its **broker** once — `setu new acme --workspace --broker redis` — because
members can only meet on a bus they share, and each member's **RPC style** on its own —
`setu generate app orders --rpc grpc` co-serves Connect/gRPC at the root beside HTTP. Both are
rendered into a CLI-owned `src/transport/index.ts` per member, which the member's `setu.config.ts`
calls, so either can change later without touching the config:

```bash
setu workspace broker nats          # every member, Dockerfile, Compose, k8s and the README section
setu workspace rpc orders http      # one member
```

<!-- version:history -->

A change writes only CLI-owned files and merges the packages it needs; it never removes one, and it
refuses — writing nothing — when a member's config does not call the module (the lines to add are
printed) or when source still uses what it removes (`--force` goes ahead). `--transport` from 0.11.0
is refused with a pointer to `--broker` and `--rpc`. See the
[CLI guide](https://setu-ts.dev/docs/cli/#broker-and-rpc-style).

## Workspace operations

<!-- version:history -->

Since 0.11.0, a workspace root builds, tests and deploys every member from one place. The commands
read `setu.workspace.json` when they run, so a member added later is included without editing
anything.

```bash
setu workspace build                  # one image per member: <member>:<short commit>
setu workspace deploy --dry-run       # every check, and the plan, with nothing changed
setu workspace deploy                 # build, ship, apply k8s/, wait for each rollout
```

<!-- version:history -->

A workspace created with 0.11.0 or later also has root `build` and `deploy` scripts (Deno: tasks)
and, on npm and Bun, a root `test` script. It is the package manager's own recursion —
`npm run test --workspaces --if-present` or `bun run --filter '*' test` — so `npm test` runs every
member and library that has tests and fails if any fails. A Deno root has no `test` task: Deno's
recursion includes the root, so such a task would call itself without end. Run
`deno task --recursive test` from the root instead. An older root keeps its scripts; run the
commands above, or add the entries yourself.

`build` runs `docker build -f docker/Dockerfile --build-arg MEMBER=<member>` from the root for each
member, always passing the optional `NPMRC` build secret. `--tag` replaces the default tag (the
short commit; `<commit>-dirty-<UTC time>` with uncommitted changes, so each deploy of new edits
rolls out; or `build-<UTC timestamp>` outside git). `--registry <prefix>` names the images
`<prefix>/<member>:<tag>`; `build` itself never pushes. `--build-arg KEY=VALUE` (repeatable) and
`--network <name>` are passed to every build — for a registry other than npm, pass
`--build-arg NPM_CONFIG_REGISTRY=<url>`, and keep its token in `NPMRC`, never in a build argument.

`deploy` decides everything before it changes anything:

<!-- version:history -->

- **Secrets.** A member's variables are the names its committed `.env.example` declares, less those
  the generated manifest already sets (sibling hosts, the transport URL). Their values go in
  `k8s/secrets/<member>/.env`, read with the same parser as the app's `.env`. Deploy refuses, naming
  every missing variable, and refuses a values file that git tracks. Each member with values gets a
  `<member>-env` Secret, applied with `kubectl apply --server-side --force-conflicts` from stdin
  (deploy owns that Secret, so it takes over keys an earlier hand-made one set) with base64 `data:`
  — a client-side apply would store every value in plaintext in an annotation. Generated Deployments
  read it through `envFrom`; explicit `env:` entries still win. A broker's connection defaults are
  in a generated `<member>-transport` ConfigMap listed before the Secret, so a Secret value
  overrides them. `generate app` and `setu add auth|session` append a random value for each newly
  generated secret name to `k8s/secrets/<member>/.env`, keeping existing entries. Deploy writes each
  Secret's `resourceVersion` into its member's pod-template annotation
  (`setu-ts.dev/secret-version`), so a changed Secret rolls the member out even when the tag and
  manifest are unchanged, and a deploy re-run after failing part-way still does. Afterwards deploy
  reads each member's pod template back from the cluster and, when it does not carry the Secret's
  current version (a `members.yaml` from before the annotation or an earlier deploy that failed
  part-way), sets it with `kubectl patch`, which rolls the member out. After the rollout deploy
  reads each Secret's `resourceVersion` and pod-template stamp once more, and exits 1 instead of
  reporting success when either is not what this run applied: a Secret another deploy rotated
  meanwhile (run the deploy again), or a template something in the cluster rewrites (an admission
  policy changing the annotation). That read needs the `get` verb on Secrets in the namespace,
  beside what applying them needs. Before building, dry runs included, deploy asks
  `kubectl auth can-i get` for each member Secret and refuses, naming the Secret, when the answer is
  no (or cannot be read), so nothing is built or applied. On Secrets, deploy uses `create` and
  `patch` on each member Secret (`<member>-env`, through server-side apply) and then `get` on it,
  and `get` alone on each `--pull-secret` name. Narrowing the `get` rules limits reads through the
  Secrets API only: an identity that can apply Deployments can still reach any Secret in the
  namespace through a pod. `--force-conflicts` takes over keys another writer set in `<member>-env`;
  keys only that writer owns are left in place, so remove them by hand (or delete the Secret once)
  when moving an existing Secret to deploy. Compose follows a symbolic link at `apps/<member>/.env`,
  so `setu check` refuses one. That is the only part of Compose it checks: a branch can also edit
  `docker/compose.yaml` to name any host file, so review a branch's `docker/` changes before running
  `docker compose up` on it. Values files, `.env.example` and `k8s/members.yaml` are read only as
  regular files of at most 1 MiB inside the workspace — never through a symbolic link — and a values
  file is refused when git cannot confirm it is uncommitted (a missing `git` included; outside a
  repository there is nothing to commit). kubectl's message for a failed Secret apply is never
  printed, because it can quote the values.
- **Where images go.** The context is `--context` or the current one. A `kind-<cluster>` context
  loads each image into that cluster; any other context needs `--registry`, and the images are
  pushed there.
- **What is applied.** The namespace (`--namespace`, default the workspace directory name), the
  Secrets, then `k8s/members.yaml` with `${NAMESPACE}`, `${WORKSPACE}` and each member's `image:`
  line filled in. Before building, deploy refuses a file that differs from the manifest's render
  after target formatting; Deno formatting-only quote changes are normalized, but a semantic edit is
  still refused. Root `setu sync` regenerates it. A missing generated image line, an unknown
  placeholder, or a `members.yaml` written before 0.11.0 without `envFrom` makes the file differ
  from the manifest's render, so deploy refuses it because it does not match the manifest's render;
  run `setu sync`.
- **Waiting.** `kubectl rollout status` per member, `--timeout` in kubectl's form (`300s`, `5m`;
  default `120s`). A rollout that does not finish names the member and the commands to inspect it.

Exit codes are the CLI's own: `2` when the command line is wrong whatever the project — a usage
error, including `deploy` on a non-kind context without `--registry` — and `1` when the project
refuses the package or flag, or a tool fails. A tool that is not installed is named.

## Wiring check

```bash
setu check              # exit 1 when a seam artifact, barrel or config is not wired; writes nothing
setu check --strict     # warnings fail too
setu check --no-silence # ignore .setu-ts/check.json
setu sync               # rewrite managed barrels; at a workspace root also regenerate workspace files
setu sync --dry-run     # print every managed file it would write
```

`setu check` reads the project and never loads or starts it. It reports an artifact its barrel does
not list (or a barrel listing one that is gone), a barrel `setu.config.ts` does not reference, an
artifact registered both by its barrel and by hand, an artifact or module the scan skips, a module
nothing activates, a class-based module's decorated service or controller its `@Module` declaration
does not list (`setu.E020`), a CLI-owned file that differs from what `setu sync` writes (listing the
statements), a plugin the starter already registers registered again by hand (`setu.E019`), an
installed plugin with no call, or whose call's result is discarded (`setu.W006`), and an `AGENTS.md`
brief whose `setu agents` section differs from what this CLI renders (`setu.W008`; a difference only
in the heading's version stamp passes). It parses `setu.config.ts` with `@babel/parser`. Each
finding has a stable id (`setu.E003`); errors exit `1`, warnings print and exit `0` unless
`--strict`. Silence an accepted finding in `.setu-ts/check.json`, by id or by id and path. The first
finding of each id in a run of `setu check`, `setu build` or `setu sync` prints `Docs:` and
`Repair:` pointers to that id's repair — the page at
[setu-ts.dev/packages/cli/check-repairs/](https://setu-ts.dev/packages/cli/check-repairs/) and the
installed `skills/setu-check/SKILL.md`. `setu check --json` prints every finding as one JSON
document on stdout, with both pointers on each finding, instead of the text report. From a workspace
root it checks every member. Generated projects carry `@setu-ts/cli` as a development dependency and
run `setu check` from their `check` script. See
[the CLI guide](https://github.com/setu-ts/setu-ts/blob/main/docs/cli.md#wiring-check-setu-check-and-setu-sync).

At a workspace root, `setu sync` also regenerates, from the manifest, every member's discovery and
transport modules, the Dockerfile, Compose stack, `.dockerignore`, `k8s/members.yaml` and
`k8s/README.md`. Node's `instrumentation.mjs` files are create-only. Member source and `main.dev.ts`
stay developer-owned. Run it after editing the manifest, including a member's `deploy.readiness` or
`deploy.liveness` probe settings; deploy refuses a `k8s/members.yaml` that no longer matches the
manifest's render.

## Typed API client

```bash
setu add sdk
npm install
npm run client          # generate src/clientsdk/api.ts
npm run client:check    # opt-in CI drift gate; never writes
setu client --input openapi.json
setu client --input https://api.example.com/openapi.json --output src/clientsdk/api.ts
```

`setu client` loads the project's own `@setu-ts/sdk`. Without `--input`, it starts the application
with no port, reads `IOpenApiService` after bootstrap, and always stops the app. Bootstrap hooks
still run: databases connect and schedulers may start jobs. OpenApiPlugin must be registered; the
REST template already includes it. `--input` reads JSON without loading the app, which also supports
Workers projects that need live bindings. A file path is relative to the CWD; HTTP(S) requests use
no credentials, time out after 30 seconds, and are capped at 16 MiB, as files are. YAML is not
accepted. Environment-dependent routes may differ from deployment; use the served document for that
exact API.

`--document <name>` generates from a named document of a local application. Configure the document
in `OpenApiPlugin` and use its `apiVersion` filter when several versions share a method and path. To
generate from saved or served JSON, use `--input` on its own.

`--factory <name>` defaults to `createApi`; `--type-name <name>` defaults to `Api` and resolves a
component-name clash. `--dir <path>` selects one project or workspace member; workspace roots
refuse. `--config <path>` overrides the boot module and cannot accompany `--input`. `--output` must
be a relative `.ts` path inside the project; links are refused. Only files starting with the
`setu client` marker can be replaced, and there is no force flag. Existing output over 1 MiB is
refused by the writer. `--dry-run` prints the plan and cannot accompany `--check`.

Node, Bun and Workers clients carry `/* eslint-disable */` and use the project's Prettier and
configuration (the CLI copy only if the project has none). Deno clients carry file-level format and
lint ignores. The marker contains no version or timestamp. `--check` compares the same formatted
output: exit 0 when current, 1 when missing, different, or generation fails (drift names the first
differing line); usage errors exit 2. `setu add sdk` adds `client` and `client:check` scripts (Deno
tasks) without changing existing scripts or adding the drift gate to `check`.

Full-stack page and asset routes are left out of the document — the `react-router-plugin` owner and
the `/__vite/*` dev proxy. OpenApiPlugin's `exclude` option adds more. See the
[CLI guide](https://setu-ts.dev/docs/cli/#typed-client-setu-client).

## Encrypted credentials

```bash
setu credentials init                # create config/credentials.json and write its key to .env
setu credentials init --dry-run      # print the write plan, write nothing
```

`setu credentials init` creates the encrypted credentials file
`SecretsPlugin({ provider: 'credentials-file' })` reads and writes its key into the project's dotenv
file — the one `setu add auth` writes `JWT_SECRET` into: `.dev.vars` on Workers, the configuration's
`envFilePath` when it declares one, `.env` otherwise — a new file created owner-only (0600), an
existing one keeping its mode — listed in `.gitignore` and, when the project has one, in
`.dockerignore`, with an empty `<key-name>=` row in the committed example beside it (`.env.example`,
or `.dev.vars.example` on Workers). In a workspace member whose configuration names a custom dotenv
file — one the generated `.env`/`.env.*` rules do not cover — the path is recorded in
`setu.workspace.json`, so the managed root `.dockerignore` lists `apps/<member>/<path>`. For a
project at or under `apps/<name>`, a `setu.workspace.json` above it that cannot be read or is
invalid is refused rather than treated as a standalone project; a project elsewhere under that
manifest keeps the standalone behaviour. The run prints no key then: one line says where it went and
reminds you to set it in your production secret store too, followed by the `SecretsPlugin`
registration line for it (with `--dir` and a relative `--file`, a line saying the path is relative
to that directory). A project that loads no dotenv file — a Deno one whose configuration declares no
`envFilePath` — keeps the printed key, once, only when this run created the file. Store it as
`SETU_CREDENTIALS_KEY` (or `--key-name <name>`) and export it before starting the app. A dotenv file
that already assigns the variable, commented out included, is refused with exit 1 naming the file
and the variable. An existing sealed file is refused with exit 1 and never overwritten — values are
edited with the script in the secrets-plugin README. If its key is lost, its values cannot be
recovered: delete the sealed file, remove the old key line (`SETU_CREDENTIALS_KEY`, or the
`--key-name` you chose) from the dotenv file (commenting it out is refused the same way), and run
`setu credentials init` again with the same `--file`, `--dir` and `--key-name`. `--file` and `--dir`
select the target inside a project; at a workspace root it is refused, so run it in a member or pass
`--dir <member>`.

## Agent briefs

```bash
setu agents              # write or refresh this project's AGENTS.md
setu agents --check      # report a missing or stale section and exit 1, writing nothing
setu agents --check --strict  # also exit 1 when an installed package's agent card is missing
setu agents --dry-run    # print what the real run would do
setu new my-app --agents # scaffold, then write the brief
```

`setu agents` writes a framework-owned section between `<!-- setu-agents:begin -->` and
`<!-- setu-agents:end -->` in `AGENTS.md`, regenerated from the project's installed packages, style,
runtime and scripts; everything outside the markers is never touched. In a workspace it writes the
root file and every member's `apps/<name>/AGENTS.md`, run from the root or from a member's own
directory. The brief points each installed package at its `AGENT_CARD.md`, which every published
library package ships in its npm tarball, so a normal install delivers it. `setu agents --check` is
the CI step; it deliberately answers without an install, and `--strict` (valid only with `--check`)
adds card presence so a run whose cards were not delivered fails. A brief whose bytes already match
is reported `unchanged` and is not rewritten; `--dry-run` prints `would create`, `would update` or
`unchanged`, and both modes refuse an unwritable target before writing anything. After a successful
`setu add`, `generate`, `generate app` or `generate library`, a `setu sync` that rewrote a barrel,
or a successful `setu devtool enable`, the CLI prints
``Run `npx @setu-ts/cli@<version> agents` to update AGENTS.md. Check freshness with `npx @setu-ts/cli@<version> agents --check`.``
through the project's pinned CLI invocation (for example `npx @setu-ts/cli@<version> agents`) when
the project already has a sectioned brief.

Writing a workspace on POSIX, from its root or a member, checks every target's directory chain up to
`/`: each directory must belong to the invoking user or root and must not be a symlink, the same
ownership rule as git's `safe.directory`. Permission bits are not checked, so a directory you own
but others can write is trusted. `--check` writes nothing and skips the check; `--dry-run` applies
it. A failure exits `1`, names the directory and reason, writes nothing, and names a remedy chosen
for the reason — replacing a link with the directory it points at, fixing a member path that is not
a directory, or running in a workspace you own — so it never falls back to standalone. This check is
skipped when ownership metadata or the invoking uid is unavailable (including Windows); it does not
protect against another process running as the same user. Missing directories pass ownership
validation only when their nearest existing ancestor and its chain pass; a missing member still
exits `1` with `<member>: not a project`, writing nothing. Standalone projects are unchecked.

The full behavior is in
[the CLI guide](https://github.com/setu-ts/setu-ts/blob/main/docs/cli.md#agent-briefs-setu-agents).

## Generating code

```bash
setu generate service user-profile
setu g service user-profile        # `g` is an alias, `n` aliases `new`
```

| Schematic          | Emits                                                                                                                                                                                                   | Requires                                                       |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `plugin`           | `src/plugins/<name>.plugin.ts`                                                                                                                                                                          | —                                                              |
| `module`           | `src/modules/<name>/` — `<name>.controller.ts`, service, CLI-owned `index.ts`, `<name>.module.ts` (class-based), schemas (with `validation-plugin`), tests                                              | —                                                              |
| `controller`       | `src/controllers/<name>.controller.ts`; with modules, `src/modules/<module>/<name>.controller.ts` (`--module` required)                                                                                 | — (functional or class-based)                                  |
| `service`          | `src/services/<name>.service.ts`; with modules, `src/modules/<module>/<name>.service.ts` (`--module` required)                                                                                          | —                                                              |
| `route`            | a function controller: `src/controllers/<name>.controller.ts`; with modules, `src/modules/<module>/<name>.controller.ts` (`--module` required)                                                          | —                                                              |
| `schema`           | `src/shared/schemas/<name>.schemas.ts`; `src/modules/<module>/<name>.schemas.ts` with `--module`                                                                                                        | `validation-plugin`                                            |
| `sse`              | `src/controllers/<name>.controller.ts`; with modules, `src/modules/<module>/<name>.controller.ts` (`--module` required); plus a React hook only when `react-router-plugin` and `sdk` are both installed | `sse-plugin`                                                   |
| `ws-route`         | `src/plugins/<name>.plugin.ts`; class-based: `src/ingress/<name>-ws-route.ingress.ts`                                                                                                                   | `websocket-plugin`                                             |
| `middleware`       | `src/middleware/<name>.middleware.ts`                                                                                                                                                                   | —                                                              |
| `job`              | `src/jobs/<name>.job.ts`; class-based: `src/ingress/<name>-job.ingress.ts`; functional + queue wires `QueuePlugin({ processors })`                                                                      | `queue-plugin` in class-based or queue-owning starter projects |
| `guard`            | `src/guards/<name>.guard.ts` — delegates to `requirePermission`                                                                                                                                         | `auth-plugin`                                                  |
| `policy`           | `src/policies/<name>.policy.ts` — a pass-through route or page middleware for `pagePolicies`                                                                                                            | —                                                              |
| `health-indicator` | `src/health/<name>.indicator.ts`                                                                                                                                                                        | `health-plugin`                                                |
| `metric`           | `src/metrics/<name>.metric.ts`                                                                                                                                                                          | `metrics-plugin`                                               |
| `command-handler`  | `src/cqrs/<name>.command-handler.ts`; class-based: `src/ingress/<name>-command-handler.ingress.ts`                                                                                                      | `cqrs-plugin`                                                  |
| `query-handler`    | `src/cqrs/<name>.query-handler.ts`; class-based: `src/ingress/<name>-query-handler.ingress.ts`                                                                                                          | `cqrs-plugin`                                                  |
| `event-handler`    | `src/events/<name>.event-handler.ts`; class-based: `src/ingress/<name>-event-handler.ingress.ts`                                                                                                        | `events-plugin`                                                |
| `migration`        | `src/migrations/<timestamp>-<name>.ts`                                                                                                                                                                  | `database-plugin`, `common`                                    |

The name's casing does not matter — `user-profile`, `UserProfile`, `userProfile`, and `user_profile`
all produce identical output.

A decorator barrel is a registration list. When `setu.config.ts` does not reference its export,
`setu generate` prints the exact line to add — inline `DecoratorPlugin({ <key>: [...<EXPORT>] })`,
or the `decorators: { <key>: [...<EXPORT>] }` arm of the starter that composes the application. A
mention in a comment or a string does not count as wired.

In a generated full-stack configuration, `setu add events`, `setu add cqrs` and `setu add queue`
install the package, create its managed barrel and wire that barrel into the starter's `events`,
`cqrs` or `queue` arm. The starter already registers those plugins. `setu add health` and
`setu add metrics` wire their generated barrels the same way
(`health: { indicators: [...HEALTH_INDICATORS] }`,
`metrics: { customMetrics: [...CUSTOM_METRICS] }`), and an opt-in arm that takes no settings is set
to `{}` (`setu add sse` writes `realtime: { sse: {} }`; likewise `websocket` and
`realtime-backplane`). For every other arm the note says which kind it is: "already registers this
plugin with its defaults" for an arm that is always on, or "registers this plugin only once its …
arm is set" for one, such as `auth`, that needs values only you can supply. An arm already present
is left as it is. Queue processors and a selected `--queue redis` backend are merged in either add
order. Existing properties, spreads, non-literal arms and unfamiliar callback shapes are preserved;
the CLI prints manual guidance when it cannot safely edit them. A job in a starter that owns the
queue requires `setu add queue` first; otherwise generation refuses before writing and explains that
the starter already runs the queue. Functional jobs outside a queue-owning starter remain ungated.

Generating a route, controller or module checks React Router's resolved page tree with the project's
installed `react-router routes --json`. A kernel group that would take precedence over an existing
page is refused, naming the page file. For example, `setu g route products` conflicts with the
scaffold's `/products` page. Run `setu g module orders` for `/api/orders`, followed by
`setu g route summary --module orders` for `/api/orders/summary` (use `--adopt-controllers` when
switching a project with flat controllers). If the local route-tree command is unavailable or takes
over 15 seconds, generation continues with a notice naming the paths to check by hand. This executes
the project's route configuration. `setu check` remains a file-reading wiring gate: it does not
execute React Router or detect a page added after a kernel route.

### Plugin awareness

`generate` reads the target project's `deno.json` `imports` (falling back to `package.json`
`dependencies` + `devDependencies`) to learn which `@setu-ts` packages are installed. It never
imports or boots your project. A schematic whose plugin is missing is refused, naming the package to
install, and `setu generate --help` lists only what is available here.

## Options

<!-- version:history -->

| Option                  | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dry-run`             | Prints `would create <path>`, `would update <path>` or `unchanged <path>` per planned file, classified from the bytes the real run would write, and writes absolutely nothing; a plan with a collision, or a target behind a link, prints only its refusal lines and exits `1`.                                                                                                                                                                                                                                                                                                                                                             |
| `--dir <path>`          | Operate on this directory instead of the working directory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--runtime <target>`    | On `new`, the entry shape and manifest (default `node`); on `generate`, passed to the schematic, detected from the project when omitted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `--example <app>`       | `new` only: download an offered example as a standalone Node project at the CLI release tag. Dry-run fetches nothing. Refuses template, workspace and composition overrides.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--template <name>`     | `new` only: choose a scaffold composition. Omitted yields the functional minimal plugin set.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--dotenv <path>`       | `new`, `generate app`: choose the emitted dotenv path for ConfigPlugin-backed non-Workers templates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--broker <name>`       | `new` and `add messaging`: the standalone project's message broker (`memory`, `redis`, `rabbitmq`, `nats`, `kafka`, `pubsub`, `service-bus`). Rewrites the template's `MessagingPlugin` wiring, adds the connection variable to the dotenv pair, and emits `docker/compose.yaml` starting the broker. Refused wherever it would be a silent no-op: Cloudflare Workers and templates registering no messaging. Full-stack receives starter options through config reads; `add` preserves existing options, creates only missing Compose files, and appends the connection variable to an existing dotenv pair only where it is not assigned. |
| `--queue <name>`        | `new` and `add queue`: the job queue backend (`memory`, `redis`, `rabbitmq`). Same overlay as `--broker`, for the queue wiring.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--redis-client <name>` | `new` and `add` with a Redis arm: `ioredis` (default) or `node-redis`. node-redis projects depend on `redis` and wire each plugin through a generated `src/node-redis.ts` (`nodeRedisClient(url)` over `fromNodeRedis`). A workspace records it as `redisClient`; members and `generate app` follow the workspace and refuse the flag. Refused without a Redis arm and on Workers.                                                                                                                                                                                                                                                          |
| `--logger <name>`       | `new`, `generate app`: `console` or `pino` for templates with logging. Defaults to `pino` on Node, Deno and Bun, `console` on Cloudflare Workers. Adds `pino` at `10.x` only when chosen (the same range in Deno's import map). Pino on Workers, minimal hosts and workspace roots refuse the flag by name. `--dry-run` reports the choice. Since 0.11.0.                                                                                                                                                                                                                                                                                   |
| `--yes`, `-y`           | `new` and `add`: take every default and ask nothing; `generate`, `generate custom`, `generate app` and `generate library` accept it and never prompt. A no-op when no prompter is present.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `--depends-on <name>`   | `generate app`: repeat for prerequisites; root `dev` waits for their `/ready` endpoints, and Compose waits for a prerequisite with health probes to be healthy (started, otherwise).                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--module <name>`       | `generate`: place a `controller`, `route`, `service`, `sse` or `schema` in the named feature module (required for the first four once the project has modules; refused while it has none); `add view`: place the views controller there. See [Controllers and modules](#controllers-and-modules).                                                                                                                                                                                                                                                                                                                                           |
| `--page`                | `generate module` in a functional full-stack project: write a guarded page with a loader, action and CSRF form instead of `/api/<name>` routes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--api`                 | `generate module` with `--page` only: also write the `/api/<name>` controller for callers outside the app. Refused without `--page`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--fields name:type…`   | `g module`, `g job`, `g event-handler`: name the record's fields instead of the schema's default — `name` for `g module`, `id` for `g job` and `g event-handler` — as `name:string`, `name:number` or `name:boolean` (`?` marks optional). Names follow a strict lowerCamelCase grammar — see [the CLI guide](https://github.com/setu-ts/setu-ts/blob/main/docs/cli.md). Since 0.14.0.                                                                                                                                                                                                                                                      |
| `--adopt-controllers`   | `generate module`, first module only: move the flat controllers and services into it, rewriting imports and keeping URLs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `--config <path>`       | Load the app from this module instead of `./setu.config.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `--help`, `-h`          | Prints usage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `--version`, `-v`       | Prints the version.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Every command refuses an option outside its own set — subcommand-aware for `generate app`,
`generate library`, `workspace ports`, `workspace broker`, `workspace rpc`, `workspace build` and
`workspace deploy` — with exit `2` and nothing written, suggesting the nearest known name when one
is within a small edit distance (`--templat` suggests `--template`; `--base-port` suggests
`--port`). A flag kept deliberately recognized for a named refusal (`--di`, `--depends-on`, `--rpc`
and the removed `--transport` flags on `new`, the broker flags and `--runtime` on `generate app`)
still reaches that specific message. Plugin-registered commands accept only `--dir` and `--config`:
a handler receives positionals only, so no plugin command can read any other flag.

A valued built-in option without a value exits `2` before writing. Use `--option=<value>` when the
value begins with `-`. Node owns the former dotenv flag; launchers that pass it through receive a
refusal pointing to `--dotenv <path>`.

`new` accepts an absent target or an empty directory, including a directory containing only `.git`.
It refuses a file anywhere in the target path and reports the entry count for a non-empty target.
Dry runs print `WOULD REFUSE` for these cases and write nothing.

Below Node 22.15.0, the CLI refuses to start with exit `1` and names the supported range
`^22.23.4 || ^24.22.1 || >=26.12.1`. On a Node host at or above Node 22.15.0 but outside that range,
it prints one warning to stderr and continues. Bun and Deno hosts skip both checks.

`add`, `generate` and `sync` hold `.setu-ts/write.lock/` while changing a project, using the
workspace root for members. Dry runs skip the lock. A second writer exits `1` and names the lock
path; it never removes or replaces an existing lock. If a killed command leaves a lock behind,
confirm no Setu command is running before deleting the named directory.

Exit codes: `0` success, `1` runtime error (plugin missing, file exists, write failed), `2` usage
error (unknown command or schematic, missing argument, unknown `--runtime`, an option the command
does not recognize, or a name that cannot form an identifier — empty after normalization, or
digit-leading such as `2fa`), and an interrupted or cancelled run with built-in writes rolled back
or plugin application shutdown attempted: `130` for SIGINT (Ctrl+C), `143` for SIGTERM and `129` for
SIGHUP. Incomplete recovery is reported; commands that write nothing to roll back (`build`, `check`,
`--help`, `--version`) exit at once with the same codes; plugin handlers' external side effects are
not rolled back. SIGKILL and power loss cannot roll back and may leave files the next run's
overwrite refusal or `setu check` names.

A relative `--dir` is resolved against the working directory.

## Devtool development

The devtool supports Deno and Node projects. `setu new --devtool`, `setu generate app --devtool` and
`setu devtool enable` opt a project into the
[local diagnostics connector](https://github.com/setu-ts/setu-ts/blob/main/packages/diagnostics-plugin/README.md).
They emit a runtime-neutral `main.dev.ts` development entry the production graph never imports. Node
adds the non-watching `dev` script (`tsx` with the telemetry preload and the project's dotenv flag,
then `main.dev.ts`) and pins `@setu-ts/diagnostics-plugin` in `devDependencies`; its existing
`check` script already covers the entry. Deno adds `dev` and widens `check`. A workspace member also
records a `devtoolPort` in `setu.workspace.json`, allocated without colliding with any member's
application port (`setu workspace ports --reallocate` moves both together).

```bash
setu new my-app --devtool               # Node by default; connector probes from 4919
setu new acme --workspace && cd acme
setu generate app orders --devtool      # member; the devtool port is allocated
setu devtool enable billing             # a member that already exists
setu devtool enable                     # a standalone project that already exists
# Use --runtime deno when creating a Deno project or workspace.
```

After a Node manifest changes, run `npm install`; the CLI prints this next step and never runs it.
The devtool launcher runs the development entry with `npm run dev` on Node or `deno task dev` on
Deno, supplying the session pair; run without it, use `start:dev` as usual. The entry reads
`SETU_DEVTOOL_SESSION_ID` and `SETU_DEVTOOL_SESSION_KEY` through the runtime services and refuses to
start when either is absent or malformed. It never generates, writes or prints a pair. Older
CLI-owned entries remain recognized and are upgraded when enabled again or reallocated.

In a workspace the launcher also names `SETU_DEVTOOL_MEMBER`. The generated `scripts/dev.mjs` (Node)
or `scripts/dev.ts` (Deno) forwards all three values only to that member and blanks them for every
sibling. On Node it selects the member's `dev` script and runs `start:dev` for the others; selected
children stay in the launcher's process group for shutdown. All three variable names are published
CLI surface. Deno's root `dev` task grants environment access to exactly those names.

`setu devtool enable` merges the member's own manifest and preserves unrelated keys. On Node it
never writes the root workspace `package.json`; it refuses mixed framework pins, a missing `tsx`
devDependency, a `dev` script it will not keep, or diagnostics in production dependencies. When the
configuration's `envFilePath` is not literal paths the flags cannot be recomputed: a `dev` script of
`setu`'s shape — preload included, every `--env-file-if-exists` value passing the rule a literal
declaration applies — is kept as written. With no script, or a kept script whose env-file value is
refused, the refusal names the `package.json`, the configuration and the line to write (with a
`{file}` placeholder); any other existing script is refused with the same line to write. On Deno it
preserves developer-owned tasks and import pins. Running it twice is a no-op. A stale
`scripts/dev.mjs` or `scripts/dev.ts` without the handoff is refused: delete it and re-run to get
the current runner. Bun and Workers, starter-composed templates, and known legacy factories are
refused with their remedies. A legacy factory must widen its signature and pass the composition
through to `createApplication` before enablement can proceed.

```typescript
import type { IPlugin } from '@setu-ts/common';
import type { IKernelApplication, KernelDiagnosticsOptions } from '@setu-ts/kernel';

export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
): IKernelApplication {
  return createApplication({
    plugins: [RuntimePlugin(), ...(devtool?.plugins ?? [])],
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),
  });
}
```

Keep the existing plugins in the array. The entry checks plugin registration and kernel diagnostics
after startup, stops the application and exits 1 if the factory discarded the composition. All
framework pins must match this CLI version before enabling; upgrade them together first. Workspace
connectors allocate from `devtoolBasePort` (recorded on first enable, default `basePort + 1000`,
capped at 65535). Standalone defaults probe 4919 through 5019 on first enablement; later enablement
retains the entry's recorded port, including while the connector runs. `--devtool-port` chooses
explicitly. `ports --reallocate` updates an untouched CLI entry along with the manifest; an edited
entry refuses the whole operation before writing. Production images exclude the entry and remove the
development connector pin before installing the remaining import map. See the
[deployment recipe](https://github.com/setu-ts/setu-ts/blob/main/docs/deployment.md#the-deno-image-is-the-members-only-dependency-source-at-runtime)
for the complete build sequence and JSONC support.

## Controllers and modules

Routes are declared in one kind of file: a **controller**, `<name>.controller.ts`. It takes one of
two shapes, read from its exports:

- a **class controller** exports a decorated `<Pascal>Controller` (class-based projects);
- a **function controller** exports `register<Pascal>Routes(router, services?)`, which can also
  register what a decorator cannot: a wildcard, a proxy, or a route table built in a loop.

`setu g controller` writes the project's default shape, and `setu g route` always writes a function
controller. There is no separate routes file.

A project keeps its controllers and services in **one place**:

- **Flat** (every new project): `src/controllers/` and `src/services/`, wired through their
  CLI-owned `index.ts` barrels. The `rest` template's greeting example lives there.
- **Modular**: `src/modules/<name>/`, one folder per feature. There is no `src/controllers/`,
  `src/services/` or root module; `setu.config.ts` registers `src/modules/index.ts` alone.

Subfolders are allowed in both (`src/controllers/admin/users.controller.ts`,
`src/modules/billing/controllers/invoices.controller.ts`). After moving a file, run `setu sync`: it
rewrites the barrels and module indexes from the files' locations and, in a class-based module,
re-points the declaration's imports. Two controllers with one base name would bind one symbol, so
they are refused (`setu.E016`).

**The first `setu g module <name>` switches the project to modules.** With only empty barrels in the
flat homes, it removes them and rewrites the registration lines of `setu.config.ts`. With
controllers or services there, it refuses and lists them; `--adopt-controllers` moves them into the
new module instead, keeping subfolders and URL paths, and rewrites every relative import into or out
of the moved files. The scaffold's own greeting example, if untouched, moves in without the flag;
once you edit it or add files beside it, the flag is needed. Every move and edit is planned first
and applied in one transaction: an import it cannot read exactly (a relative `require`, an
`import()` of a computed path) refuses the whole switch. A config the CLI cannot edit exactly is
left alone, with the lines to change printed. From then on `controller`, `route`, `service` and
`sse` require `--module <name>`, and `setu add view` does too; a flat project refuses `--module`.
`setu check` reports controllers or services left outside modules (`setu.E014`) and imports in
CLI-written files that no longer resolve (`setu.E015`).

In a full-stack project, which is modular from the start, `setu g module <name>` writes a
request-bound module instead: `<name>.token.ts`, a service factory taking the request context, and,
without `--page`, `/api/<name>` routes and tests that sign a session and send its CSRF token. Every
`/api/<name>` route is behind sign-in: the command writes `src/shared/require-signed-in.ts` once —
create-only, like the sign-in step — and lists `requireSignedIn` on each route, so an anonymous
request answers a Problem Details 401 before the handler runs. The generated e2e tests use
`signedInSession()` and `anonymousSession()` from `test/support/session.ts`. `--page` instead writes
a guarded page, `app/routes/_app/<name>._index.tsx`, with a loader, an action and a CSRF form, and
no `/api` controller; `--page --api` writes both. The action and the API share the service's `parse`
rule. Pages may import kernel code only as `import type`, from a `*.token.ts` module, or from a data
module under `src/shared/`, whose own imports the check follows (other `src/shared/` modules,
`.json` files under `src/shared/`, types, npm packages that are not Node builtins, and
`@setu-ts/localization-plugin/format`); `setu check` refuses other value imports (`setu.E017`),
except in React Router `.server` modules confirmed inside `app/`: both the path the page is reached
by and its real path must be server-only, so a file or directory symlink cannot move a page out of
the check. Confirmed `.server` modules are skipped entirely, so neither E017 nor an oversized-file
`setu.E018` is reported for them; a symlink leaving `app/` is still E018, as is an `app/` or
`src/shared/` that itself resolves outside the project, or when the real path of the project cannot
be resolved. Where the file system cannot resolve real paths, nothing is confirmed and `.server`
modules are scanned like any page. Every path a symlink gives a page directory is scanned, each
resolving its relative imports from where it sits, as Vite does under `resolve.preserveSymlinks`,
and each path's findings are reported (and silenced) separately; only a link back to one of its own
parent directories is skipped. A walk past 4,096 directories, every symlink path counted, reports
the rest as `setu.E018`. It reads only a page's own imports, not re-exports in files outside `app/`.
A page Babel or esbuild cannot parse is also `setu.E018`.

A module holds `<name>.controller.ts` (`GET /<name>`, `GET /<name>/:id`, `POST /<name>`,
`PATCH /<name>/:id`), `<name>.service.ts` (an in-memory `Map` the JSDoc says to replace with a
repository), `<name>.schemas.ts` (only when `validation-plugin` is installed), a CLI-owned
`index.ts` exporting `register<Pascal>Module(router, services?)`, and `<name>.test.ts` and
`<name>.e2e.test.ts` (a full-stack module on Workers gets only the e2e test). A class-based module
adds `<name>.module.ts`, its `@Module` declaration. The CLI-owned `src/modules/index.ts` exports
`registerModules(router, services?)`, which every modular config calls, and in class-based projects
also `MODULES` for `DecoratorPlugin({ modules })`.

`--module <name>` writes into an existing module. A module-scoped controller mounts at
`/api/<module>/<name>` on functional full-stack and `/<module>/<name>` elsewhere, including
class-based full-stack. SSE adds `/sse/` before the name. A static `/api/invoices/summary` outranks
`GET /api/invoices/:id`, so an `id` equal to `summary` is unreachable through `/:id`. The module's
`index.ts` registers its function controllers. In a class-based module, a generated class controller
or service is added to the `controllers` or `providers` array of `<module>.module.ts`, when that
array is a plain literal; otherwise the declaration is left alone and the line to add is printed. A
module-scoped service is registered under the token `<module>.<name>-service`. Every other schematic
is app-wide and refuses the flag.

`setu generate schema <name>` (requires `validation-plugin`) writes
`src/shared/schemas/<name>.schemas.ts` — or `src/modules/<module>/<name>.schemas.ts` with `--module`
— and never edits an existing file; a second run is the ordinary overwrite refusal.

`setu new` emits `test/support/server.ts` (CLI-owned; boots `createApp()` on a free loopback port —
on a Workers scaffold, the real Worker on workerd through wrangler) and `test/e2e/app.e2e.test.ts`
on every scaffold. `g module` adds `<name>.test.ts` (except a full-stack module on Workers) — a
full-stack module's test drives its service directly through `createTestContext()`, a Workers
module's boots the Worker through `startTestServer()`, and every other scaffold's goes through
`createTestApplication()` from `test/support/app.ts` (which boots the whole composition, so a plugin
that needs a live backend needs one in the test too; substitute it with the `overrides` or `without`
options inside `test/support/app.ts`) — and `<name>.e2e.test.ts` over real HTTP. The tasks split the
two: `test` runs every `*.test.ts` except `*.e2e.test.ts`; `test:e2e` runs only `*.e2e.test.ts` over
real HTTP.

The `rest` template's sample is `src/controllers/greeting.controller.ts` and
`src/services/greeting.service.ts`, exactly where `g controller` and `g service` write in a new
project.

## Realtime starting points

`setu generate sse <name>` writes an SSE controller under `src/controllers/`, or into a module with
`--module`, where it is served at `/api/<module>/sse/<name>` on functional full-stack and
`/<module>/sse/<name>` elsewhere, including class-based full-stack. When the project already has
both `@setu-ts/react-router-plugin` (and therefore React) and `@setu-ts/sdk`, it also writes an
application-local `src/hooks/use-<name>.ts` React hook that imports `createSseClient`. Add the SDK
with `setu add sdk` before generating the hook. React belongs to the consuming application, never a
published Setu package.

`setu generate ws-route <name>` writes a WebSocket plugin under `src/plugins/` — in a class-based
project, a `@Gateway` ingress class under `src/ingress/` that takes the websocket service through
`@Inject(CAPABILITIES.WEBSOCKET)`. Either shape registers an exact `/ws/<name>` route, joins the
requested room, and broadcasts to other members.

Generated HTTP artifacts register through `registerGeneratedRoutes(app.router, app.services)`;
regenerated barrels also accept older one-argument route registrars.

In a class-based project, `setu generate module users` writes a controller, an injectable service,
and `src/modules/users/users.module.ts`. That application-owned file declares its contents with
`@Module({ controllers, providers })`; the CLI-managed `src/modules/index.ts` exports `MODULES`,
which `setu.config.ts` passes as `DecoratorPlugin({ modules: [...MODULES] })`. A root module is also
supported when the application should own activation: pass one `@Module({ imports: [...] })` class
directly to `DecoratorPlugin`.

Projects generated before this release have no `<name>.module.ts`. The next generation reports each
such directory instead of silently dropping it from `MODULES`. Its regenerated barrel retains the
deprecated `MODULE_CONTROLLERS` and `MODULE_SERVICES` exports, so an existing config continues to
compile and register its modules while it migrates. Add the declaration (or delete and regenerate
that module), then change `setu.config.ts` to import `MODULES` and pass `modules: [...MODULES]` to
`DecoratorPlugin`; do not retain the deprecated arrays in the new config.

**Nothing is ever overwritten.** A generate that would clobber any existing file writes none of them
— every planned path is checked before the first write, so a multi-file schematic cannot leave a
half-written tree.

## Plugin commands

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

## Custom schematics

Drop a module in `.setu-ts/schematics/` and the CLI will load it with a real dynamic `import()`:

```typescript
// .setu-ts/schematics/readme.ts
import type { DerivedNames, GeneratedFile, SchematicOptions } from '@setu-ts/cli';

export function schematic(
  names: DerivedNames,
  options: SchematicOptions,
): readonly GeneratedFile[] {
  return [{ path: `docs/${names.kebab}.md`, contents: `# ${names.pascal}\n` }];
}
```

```bash
setu g custom readme order-item   # writes docs/order-item.md
```

`DerivedNames` carries `raw`, `kebab`, `camel`, `pascal`, and `screaming`. `SchematicOptions`
carries the target `runtime`, the detected `plugins` set, and `now()` — an injected clock, so
timestamped output stays deterministic. Schematics do no I/O; the CLI writes what they return, which
is what makes `--dry-run` exact.

## Programmatic use

```typescript
import { runCli } from '@setu-ts/cli';
import { createNodeRuntimeServices } from '@setu-ts/runtime';

const runtime = createNodeRuntimeServices();
const code = await runCli(['generate', 'service', 'billing'], {
  fs: runtime.fs!,
  cwd: process.cwd(),
  now: () => runtime.now(),
  log: console.log,
  error: console.error,
});
```

`runCli` returns an exit code and never exits the process. The dependency bundle has no default on
purpose: `src/main.ts` (`runMain` with `nodeProcess`) owns the process boundary, so every other path
stays testable.

## Interactive scaffolding

When run at an interactive terminal, `setu new` asks for the choices it already accepts as flags —
runtime and template on a standalone project, runtime and broker on a workspace — and asks for the
project name first when the name argument is omitted, re-asking an invalid one. A question whose
answers narrow to a single one is never asked: the value is applied. The broker and queue questions
follow only when the answers already given can actually take them: they are skipped for a template
registering no messaging (the minimal default, `rest`, `class-based`) and on Cloudflare Workers;
full-stack offers both, which are the same cases the flags themselves refuse. A host with logging
also asks `Logger?`, with the runtime's default first; on Workers the single console answer is
applied without a question. Every prompted value is expressible as a flag, so prompts are never a
second way to configure a project, and `--dry-run` stays exact.

Each question is a list: ↑/↓ (or `j`/`k`) moves the highlight, a number jumps to that option, Enter
chooses and Escape or Ctrl+C cancels. The highlight is a cyan-to-violet gradient on a 24-bit colour
terminal, bold cyan on a 16/256-colour one, and plain under `NO_COLOR`. A terminal that cannot read
single keys, or one with `TERM=dumb`, gets a typed answer instead. `setu add` asks its backend
questions the same way.

Non-interactive by construction in three layers: `runCli`'s dependency bundle takes prompting as an
OPTIONAL `ask` member no programmatic caller passes; the installed executable supplies it only when
stdin is a terminal and `CI` is unset, empty, or `0`/`false` in any letter case, so the documented
defaults apply only when there is no terminal or `CI` is set; and end of input (Ctrl+D), an
interrupt or a stream error reads as `null`, which cancels the run with
`Cancelled; nothing was written.` and exit `130` — never "take the defaults". `--yes` (or `-y`) is
the explicit escape hatch: it takes every default of `new` and `add` and asks nothing.

## Not yet supported

- **A general `--starter` flag.** `full-stack` composes through `@setu-ts/full-stack-starter`, but
  the other templates emit inline wiring and there is no flag to pick a starter for them.
- **Flags for plugin commands.** Handlers receive positionals only; use `--` to forward flags.
- **Prompting inside `setu generate`.** A generate runs inside scripts and editor hooks; only
  `setu new` asks questions.

## License

MIT

## Exports

### `@setu-ts/cli`

| Export             | Kind      |
| ------------------ | --------- |
| `deriveNames`      | function  |
| `detectPlugins`    | function  |
| `runCli`           | function  |
| `PROGRAM_NAME`     | const     |
| `CliDependencies`  | interface |
| `DerivedNames`     | interface |
| `GeneratedFile`    | interface |
| `PromptChoice`     | interface |
| `Prompter`         | interface |
| `SchematicOptions` | interface |
| `AppLoader`        | type      |
| `ModuleLoader`     | type      |
| `PromptSelection`  | type      |
| `Schematic`        | type      |
| `TemplateName`     | type      |

### `@setu-ts/cli/main`

| Export          | Kind      |
| --------------- | --------- |
| `emitInterrupt` | function  |
| `nodeProcess`   | function  |
| `nodeRuntime`   | function  |
| `runMain`       | function  |
| `MainProcess`   | interface |
| `MainRuntime`   | interface |

### `@setu-ts/cli/node-version`

| Export             | Kind     |
| ------------------ | -------- |
| `isNodeBelowFloor` | function |
| `isSupportedNode`  | function |
| `nodeFloorRefusal` | function |
| `HARD_FLOOR_NODE`  | const    |
| `SUPPORTED_NODE`   | const    |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#cli-setu-tscli).

## Development source policies and registration guidance

Opted-in Deno and Node scaffolds and `setu devtool enable` write the CLI-managed
`src/devtool/diagnostics.ts` approval module. `setu add` refreshes an existing module, using
artifact names and env-example keys rather than values. Source options activate only when the
factory receives its devtool argument; production keeps disabled defaults. Unknown source shapes
receive manual guidance, including the `DEVTOOL_SOURCES` import and the `sources` declaration those
lines read. The module is regenerated, so preserve application-specific policy outside that file.

Full-stack accepts `new --broker redis --queue redis`, and workspace full-stack members pass
`runtime: runtimeOptions()`, `messagingOptions(config)` and `queueOptions(config)` to the starter.
Standalone projects can use `setu add messaging --broker redis` or `setu add queue --queue redis`; a
member's `setu add messaging|queue` calls its transport module instead and refuses per-member flags.
The selected client is recorded in runtime dependencies or Deno imports (run the printed install
command). An absent generated full-stack option is inserted; missing queue transport properties can
merge with its processors. Existing values and unfamiliar configs receive the exact property to
configure manually. With no broker the starter uses memory. `add` appends the connection variable to
the project's existing dotenv file (local default) and its `.example` (empty) only where neither
assigns it — the file is the `envFilePath` in `setu.config.ts` (an array's last entry), and nothing
is guessed when that declaration is absent or not a literal path — preserves existing Compose files,
and creates broker Compose files only when the project has none. When `docker/compose.yaml` exists
without the selected broker's service, it prints the service block to add.

`setu add react-router` refuses projects without a full-stack factory or existing ReactRouterPlugin.
Use `setu new <name> --template full-stack` or `setu generate app <name> --template full-stack` in a
workspace to create the frontend and build setup.

Adding one of the 21 safe zero-configuration providers (validation, worker-pool, secrets, storage,
audit, mail, resilience, view, idempotency, cqrs, events, messaging, queue, scheduler, websocket,
cache, health, metrics, openapi, sse, realtime-backplane) wires its emitted plugin-list anchor in
either style. Full-stack inserts zero-config plugins the starter does not own above its generated
plugin loop. Starter-owned plugins name their option arm; configure that arm to avoid a duplicate
registration. In a functional project, `events`, `cqrs`, `health` and `metrics` are registered with
the generated-artifact barrel they consume, for example
`EventsPlugin({ handlers: EVENT_HANDLERS })`, and an empty barrel is created when absent, so a
handler a later `setu generate` writes is live. Class-based projects keep the bare call; their
handlers arrive through the ingress barrel. Manifest updates preserve existing key order. Deno
frontend projects update imports without adding unused framework dependencies to their frontend
package.json.

<!-- version:history -->

On a `cloudflare-workers` project, `setu add cloudflare` registers `CloudflarePlugin({ env })`: the
generated factory already passes the platform's `waitUntil` to `RuntimePlugin`. A configuration
whose factory names that parameter `_waitUntil` and never reads it gets the plugin with the sink —
`CloudflarePlugin({ env, ...(waitUntil ? { waitUntil } : {}) })` — and the same edit renames the
parameter, and its JSDoc tag, to `waitUntil`. A configuration the command cannot edit gets the steps
printed instead: one scaffolded before 0.10.0 has no such parameter and its entry does not pass one,
and the command points at
[docs/upgrading.md](https://github.com/setu-ts/setu-ts/blob/main/docs/upgrading.md) for both edits.

### Styled server-rendered views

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

`setu add` accepts several names and validates the complete request before writing. Backend flags
are `--provider` (mail), `--type` (database), `--adapter` (vector-store), and `--dialect` for
Drizzle. A terminal asks for each one left out, and for each left-out transport backend (`--broker`,
`--queue`, `--store`, `--lock`, `--backplane`) outside a workspace member or Workers project, and
for `--dialect` after Drizzle is chosen; a Workers project is not asked for the vector-store
adapter, since only `memory` applies there. `--yes` takes every default. Existing peer pins, scripts
and config files are preserved. Drizzle and Prisma add schema migration scripts and create-only
configs; schemas and client instances belong to the application. Deno prints schema commands and
Workers writes none. `view --plugin-only` installs only the capability and compatible JSX settings;
it is the full-stack default and refuses `--module`. `mcp` leaves `setu.config.ts` unchanged and
prints `McpPlugin({})` with the note that the app boots with it only once at least one route is
marked with `mcpTool()` or `@McpTool()`, and that each marked route also needs a security guard
(`publicRoute()` or `requireAuth()`, or `@Public()`) or `schema.security`.

`setu add auth` and `setu add session` write a random 64-hex `JWT_SECRET` or `SESSION_SECRET` into
the project's env file, append that file to `.gitignore` (printing a `git rm --cached` hint when it
was already there), and append a custom env path to an existing `.dockerignore`. For a project at or
under `apps/<name>`, a `setu.workspace.json` above it that cannot be read or is invalid refuses the
command (exit 1, nothing written) rather than treating it as a standalone project; a project
elsewhere under that manifest keeps the standalone behaviour.

`setu add auth --signed-values` plans `SIGNING_SECRET` through the same writer beside `JWT_SECRET`,
never equal to it. It is a plain flag: the help shows no value, and `--signed-values=yes` is refused
with exit 2 naming the flag. The written call gains `signedValues: {}` only when the env file holds
both secrets at the 32-byte floor — a value already holding a comma-separated rotation is measured
entry by entry, and a bad entry stops it by position, never by value — otherwise the call is exactly
the one this command has always written or printed, with one line naming the variable that stopped
it. Into a configured `AuthPlugin({ … })` call the option merges beside the developer's own keys,
and a re-run adds it once and never twice; a call that already sets `signedValues` is left as it is,
with nothing printed; a call the merge cannot reach — a bare call, or a call with a trailing `as` —
is told why, and the key to add: an existing call or a starter's readable `auth` arm is told to add
`signedValues: {}` inside it, never given a whole replacement value that would drop its other keys.
A direct `AuthPlugin` or `SessionPlugin` call beside a starter — a renamed import included — is the
registration, and the starter's arm is never named: a plain first `setu add auth` or
`setu add session` says so in one line, or that it could not be confirmed, and a plain re-run says
nothing about it; a run with `--signed-values` or `--remember` prints its own line on every run
instead. The CLI reads a registration only when it is written directly and inline: the starter's
`auth` arm, a `plugins: [ … ]` element, or an `app.register( … )` argument. A call reached through a
helper, a binding, a spread or a factory, or with a computed key, beside more than one registration,
or in a configuration that cannot be parsed, is not read: the configuration is left as it is, and
one line says `Could not confirm signedValues in setu.config.ts; check the AuthPlugin registration.`
A starter `auth` arm the CLI can read keeps the arm wording. Starter options or an arm the CLI
cannot read, with no `AuthPlugin` call written, keep the plain arm guidance, and a `--signed-values`
run also prints the could-not-confirm line, never an arm value carrying `signedValues`. With no
registration at all, every run — a re-run included — names the starter's `auth` arm or the call to
add, with `signedValues: {}` in it, the sign-in recipe's arm too. `accounts` is never generated:
every `setu add auth` prints the password-reset and email-verification recipe, because the directory
is the application's user table.

`setu add session --remember <seconds>` writes `SessionPlugin({ rememberMaxAge: <seconds> })` — a
positive whole number of seconds, refused with exit 2 otherwise and with exit 1 before any write
when it is shorter than the session's own `maxAge` (7200 unless the call or a starter's `session`
arm sets one), naming both numbers. A `maxAge` the CLI cannot read — an expression, a constant, or a
registration the direct-only rule above leaves unconfirmed — is not refused: the run prints "Could
not confirm maxAge", because SessionPlugin checks the pair at boot. A readable registration that
already calls `SessionPlugin` keeps its own `rememberMaxAge`: one at the requested lifetime gets no
line, a different value or one the CLI cannot read as a number is named and left, and the property
to add is named only when the key is absent. The same direct-only rule as for `--signed-values`
decides what is read: a registration behind a helper, a binding, a spread or a factory, beside more
than one registration, or in a configuration that cannot be parsed is not written to, and one line
says
`Could not confirm rememberMaxAge in setu.config.ts; check the SessionPlugin registration, and if it does not set rememberMaxAge, add: rememberMaxAge: <seconds>.`
A starter `session` arm the CLI can read is told, inside the arm, to add `rememberMaxAge: <seconds>`
(or that it is already set); an arm written as `undefined`, `null` or `false` counts as not set; one
it cannot read gets the could-not-confirm line. Every printed registration — on Workers, without a
configuration, or beside a starter arm — carries the lifetime too. The interactive prompt offers
both (`--signed-values` as yes/no, `--remember` as `unset` plus the presets of one, seven and thirty
days at or above a `maxAge` it can read, all three otherwise; with a `maxAge` above thirty days none
qualifies and the question is not asked, so pass `--remember`); `--yes` takes their defaults.

Worker tasks named `*.task.ts` referenced by a literal
`new URL('./src/tasks/hash.task.ts', import.meta.url)` are built by `setu build` and their URLs
relocated for each output, including migrations. A literal reference whose target file does not
exist is refused with the file and line, and a non-literal reference naming `.task.ts` in the call
is refused the same way; a path held in a variable is not detected (it builds without the task), so
keep the literal in the call. `--dry-run` lists task outputs.
