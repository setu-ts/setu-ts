# CLI: Scaffolding projects

`setu new` creates a project: a template (none, `rest`, `microservice` or `full-stack`), a style
(functional or class-based), a runtime target, and the broker and queue it starts on. At an
interactive terminal it asks for each choice a flag leaves out.

## Scaffolding a project

```bash
setu new my-app                                # minimal: the runtime plugin alone
setu new my-app --template rest                # a REST composition
setu new my-app --runtime deno                 # node | deno | bun | cloudflare-workers (see below)
setu new my-app --template class-based         # decorators and a DI container
setu new my-app --dry-run                      # print the plan, write nothing
setu new my-app --template rest --dotenv config/local.env
```

`--dotenv <path>` selects the generated configuration file for `new` and `generate app`. Node owns
the former flag; if it reaches the CLI under another launcher, the CLI refuses it and points to
`--dotenv`.

On Deno, Node, and Bun, config-backed templates emit a gitignored `.env` and tracked `.env.example`,
and load the selected path through `ConfigPlugin({ envFilePath })`; `--dotenv` takes another
relative path. Cloudflare Workers use request bindings and therefore emit no dotenv file or
filesystem configuration; `--dotenv` is refused there. Values needed while constructing a plugin
must come from this pre-construction environment source; `ConfigPlugin` cannot retroactively
configure a plugin already built.

### Start from an example

```bash
setu new my-app --example rest-api
cd my-app && npm install
npm run smoke                                  # the example's own proof; exits when done
npm start                                      # serves until stopped
setu new my-app --example rest-api --dry-run
```

`accounts` needs `npm run setup` once before `npm start`, to create its sealed credentials file and
keys; its smoke seals its own and needs no setup.

This downloads the example from GitHub at `v<CLI version>`, rewrites workspace dependencies to the
CLI's framework range, and writes a standalone Node project. All downloads finish before writing; a
failed download leaves the target untouched and names a template alternative. Dry-run lists the
manifest's output paths without fetching anything. Existing file collisions are refused through the
same writer used by template scaffolds.

<!-- version:history -->

Choose `minimal`, `rest-api`, `mcp-tools` (from 0.12.0), `semantic-search` (from 0.12.0),
`durable-agent` (from 0.12.0), `data-retention` (from 0.14.0), `webhooks` (from 0.14.0), `teams`
(from 0.14.0), `teams-class-based` (from 0.14.0), `rest-api-decorators` (from 0.14.0),
`cqrs-decorators` (from 0.14.0), `accounts` (from 0.14.0), `background-jobs` (from 0.14.0),
`accounts-decorators` (from 0.14.0), `background-jobs-decorators` (from 0.14.0),
`mcp-tools-decorators` (from 0.14.0), `webhooks-decorators` (from 0.14.0),
`microservices-decorators` (from 0.14.0), `database`, `di-decorators`, `cqrs`, `multi-tenant`,
`static-site`, `worker-pool`, `graphql-demo`, `grpc`, `microservices` or `realtime`. Unknown names
list those choices; excluded names explain the repository dependency and an alternative.
`full-stack` uses `--template full-stack`; `compiled-binary`, `cloudflare`, `realtime-clients`,
`realtime-clients-decorators`, `plugin-development` and `ai-chat` need repository scripts or source.

Examples keep their own composition: `--template`, `--workspace`, `--style`, `--broker`, `--queue`,
`--redis-client`, `--devtool`, `--devtool-port`, `--logger`, `--dotenv`, `--transport`,
`--transport-url`, `--broker-url`, `--rpc`, `--port`, `--depends-on` and `--di` are refused with
`--example`. `--runtime node` is accepted; other runtimes are refused. `--dir`, `--agents` and
`--dry-run` remain available. See [Examples](./examples.md) for the learning path and prerequisites.

### Templates

| Template       | Plugins it registers                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| _(none)_       | `RuntimePlugin` only                                                                                                     |
| `rest`         | Runtime, Config, Logger, Validation, HttpSecurity, Health, Metrics, OpenAPI + the `errorHandler()` middleware            |
| `microservice` | The REST set + Messaging, Queue, Resilience, Telemetry, CQRS, Events, ServiceDiscovery                                   |
| `class-based`  | The REST set + `DecoratorPlugin` and `DiPlugin`, with decorated HTTP and non-HTTP ingress seams plus an injected service |
| `full-stack`   | Composed through `@setu-ts/full-stack-starter`, plus a React Router 8 framework-mode app skeleton                        |

The class-based set adds an `@Injectable` service and a `@Controller` with a class-position
`@Inject` list; the full-stack set is the full plugin set through `createFullStackAppFromConfig`.

`exceptions` ships middleware rather than a plugin, which is why `rest` registers eight plugins and
adds `errorHandler()` to the pipeline separately. `class-based` was previously called `nest`; the
old name is refused with a message naming the new one.

Every scaffolded project — templated or not — exports `createApp()` from `setu.config.ts`. `main.ts`
imports it to start the server and the CLI imports it to discover plugin-contributed commands, so
the plugin list has exactly one home. The factory does not start the app: importing a module that
binds a socket would make command discovery bind one too.

Socket targets also receive `test/app.test.ts`, using the target runtime's test harness and
`createTestApplication()` from `test/support/app.ts`. It starts the real composition, checks
`/health` (`/` on the minimal host), and stops it. The factory returns `IKernelApplication`, or its
promise on a starter. Workers requires the platform environment: its `test/app.test.ts` boots the
real Worker on workerd through wrangler (`test/support/server.ts`), and its `test` task runs
`tsx --test`. Use `setu add testing` on an existing project to pin `@setu-ts/testing` in Deno's
import map or npm's `devDependencies`.

Because the factory returns the application, it works directly with
`createTestApp({ app: await createApp() })`.

### The full-stack template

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

The frontend build runs on npm whatever runtime the server uses. Deno and Workers targets get a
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

The full-stack request context includes the request id; SSR fault logs carry that id and a
URL-masked stack. Node and Bun entries print `Listening on http://localhost:<port>/` after startup;
Deno prints its runtime banner. A taken Vite port exits 1 with `VITE_PORT` guidance (workspace
members name `setu.workspace.json`). A non-memory full-stack queue scaffold includes its queue
package and processor barrel, so `setu g job` works immediately.

### Style is its own axis: decorators and DI are one choice, and functional is the default

Decorators are optional and dependency injection is optional — and they are one axis with two
complete positions rather than a spectrum. That axis is `--style`, and it is separate from the
`--template` that supplies the plugin set. The default is **functional**: no `DecoratorPlugin`, no
`DiPlugin`, `ctx`-first handlers, plain exported functions for services. `--style class-based` is
the opt-in, and it always brings both plugins together. `--template class-based` remains a
byte-identical **alias** of `--template rest --style class-based`: scaffolding it logs one line
naming the canonical spelling, and the output is identical.

| You want    | Scaffold with                                      | You get                                                                                                                      |
| ----------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Neither     | `setu new app`                                     | The runtime plugin alone. `g route`, `g controller`, `g middleware`, `g plugin`, `g service`, `g module` and `g job` work.   |
| Functional  | `setu new app --template rest`                     | The REST plugin set. `g module` writes a plain service and a registered route with `GET` and `POST` handlers.                |
| Class-based | `setu new app --template rest --style class-based` | `DecoratorPlugin` + `DiPlugin`, decorated controllers and ingress classes, `@Injectable` services, and class module barrels. |

`--style` is accepted by `setu new` and `setu generate app`, on the styleable templates `rest` and
`microservice`. It is refused with no template to apply to, with an unknown value, and with
`full-stack`, which is functional-only and has no seam for decorated classes to register through.

The choice **persists**. `setu generate` reads the target project's manifest, so a project holding
`@setu-ts/decorator-plugin` gets class output and one without it gets functional output — a later
generate cannot silently emit the other style. `g controller`, for example, writes a decorated
`@Controller` class in a class-based project and a `register…Routes(router)` function in a
functional one; both land in `src/controllers/`, and neither needs a plugin the project lacks.

**The independent `--di` flag was removed.** It is refused with a message pointing at
`--style class-based` (with `--template rest` or `microservice`); there is no longer a
decorator-only or container-only composition, because those are the incoherent middle of the axis. A
project scaffolded with the old flag keeps working — generation reads the packages it actually has.

One consequence worth knowing before you reach for it: `DecoratorPlugin.registerService` registers a
provider on the container when one is present and never touches the kernel registry, so
`services.get('<name>-service')` resolves a decorated service **only in a project without
`DiPlugin`**. In a `class-based` project, resolve through the container instead. See
[Decorators — Injectable Classes](./decorators.md#injectable-classes).

### Runtime targets

| `--runtime`          | Entry                         | Manifests                                                              | Start command          |
| -------------------- | ----------------------------- | ---------------------------------------------------------------------- | ---------------------- |
| `node` (default)     | `main.ts` → `app.start()`     | `package.json` + `tsconfig.json` + ESLint + Prettier                   | `npm start` (compiled) |
| `deno`               | `main.ts` → `app.start()`     | `deno.json`                                                            | `deno task start`      |
| `bun`                | `main.ts` → `app.start()`     | `package.json` + `tsconfig.json` + ESLint + Prettier                   | `bun run start`        |
| `cloudflare-workers` | `src/index.ts` `fetch` export | `package.json` + `tsconfig.json` + ESLint + Prettier + `wrangler.toml` | `npm run dev`          |

Every target takes the framework from npm: `package.json` names `@setu-ts/*` at `^<version>`, and
`deno.json` maps each to `npm:@setu-ts/<name>@^<version>`. A Deno project sets
`"nodeModulesDir": "auto"`, so run `deno install` before a command that loads the project from
`setu` — the CLI reads the project's packages from that `node_modules`, and refuses with that
command named when it is missing. An npm-target project is formatted with Prettier and linted with
ESLint, and carries `check`, `lint`, `format` and `format:check` scripts.

**`--runtime` picks the packaging, not the code.** The generated `setu.config.ts` holds the same
statements on `deno`, `node` and `bun`. It is byte-identical between `node` and `bun`, which format
it with Prettier. On `deno` it keeps the line breaks the CLI renders, which differ wherever Prettier
would rewrap them, as in the full-stack template and some `--broker` arms. Every environment read in
it and in `src/` is written in the same Node form on all three. `main.ts` and `src/` are
byte-identical between `node` and `bun`; the `deno` form carries the same statements in `deno fmt`'s
line breaks, and its `main.ts` prints no `Listening on http://localhost:<port>/` line, because Deno
prints its runtime banner. `main.ts` reaches no `Deno` or `process` API, only
`createRuntimeServices()`, and `RuntimePlugin` detects the platform when the app starts. Past those
line breaks and that one log line, only the manifest and the start command differ, so moving a
project between those three is a manifest change:

- **Node → Bun:** keep `package.json`, set its scripts to `NODE_ENV=production bun run main.ts` and
  `bun test`, and replace the `tsx` and `@types/node` dev dependencies with `@types/bun`. A
  `full-stack` project builds the frontend before production, keeps
  `start: NODE_ENV=production bun run main.ts`, prefixes tests with `react-router build && ` and
  uses `start:dev: bun run dev.ts`. Bun workspaces need the hoisted linker setting described in the
  upgrade guide.
- **Node or Bun → Deno:** _replace_ `package.json`, `tsconfig.json`, the ESLint and Prettier files
  and the npm lockfile with the `deno.json` that `setu new --runtime deno` emits. A `deno.json`
  added beside a kept `package.json` still serves, but `setu generate` checks `package.json` first,
  so it keeps reading the project as Node and emits the Node `node:test` harness rather than the
  Deno one.
- **`full-stack` → Deno is the exception.** Its Deno form keeps a `package.json`, because the Vite
  build reads it, so do not delete it: add the `deno.json` a Deno full-stack scaffold emits, then
  remove the `start` and `test` scripts, the `@setu-ts/*` dependencies, and the `tsx` and
  `@types/node` dev dependencies from `package.json`, keeping `build`. Removing `start` is what
  makes `setu generate` read the project as a Deno one.
- **Deno → Node or Bun:** the reverse — remove `deno.json` and add the manifests the matching target
  emits.

`setu generate` reads the target from those manifests on every run, so after a move it emits for the
new runtime without a `--runtime` flag. There is no switching command; the manifest is edited by
hand. `cloudflare-workers` is the exception: its entry is a `fetch` export rather than `main.ts`,
and its `setu.config.ts` passes the Worker's bindings to `RuntimePlugin({ env })`. Moving to or from
Workers rewrites those two files. Your routes, middleware and plugins under `src/` stay the same.

**Node start checks for a build first.** The generated `start` script checks for `dist/main.js`
before launching Node. If it is absent, it exits 1 with
`dist/main.js is missing; run the build script first`. Run the generated `build` script, then start
again. The check is in `start`, not a `prestart` hook (package managers do not all run those hooks).
Bun and Deno starts are unchanged. The devtool entry also catches creation/start failures, prints
`setu devtool: startup failed: ... The application did not start, and the connector is not running.`,
and exits 1. Devtool usage names `setu devtool enable`.

**Node development runs TypeScript through `tsx`; production runs the bundle.** Node's built-in
support (`--experimental-strip-types`) erases types without transforming code, so it cannot run a
decorator — V8 has not shipped them, so even a TC39 standard decorator is a bare `SyntaxError` — or
the constructor parameter property `setu generate module` emits
(`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`). A generated Node project therefore declares `tsx` in
`devDependencies` and develops with `tsx watch main.ts`, which transforms both. Its `tsconfig.json`
needs no decorator option. Bun compiles TypeScript outright and Deno never invokes a runner, so Deno
carries no such dependency; Workers declares `tsx` to run its `node:test` tests.

**The Workers target carries an npm manifest.** `wrangler` bundles `src/index.ts` with esbuild,
which reads no Deno import map, so the project emits `package.json` (the `@setu-ts/*` dependencies,
`wrangler` pinned) and `npm install && npm run dev` works as printed. `package.json` is what
`setu generate` reads for plugin gating.

`--template microservice --runtime cloudflare-workers` is supported. The template swaps
`messaging-plugin` and `queue-plugin` — both need a socket — for `@setu-ts/cloudflare-plugin`, and
emits the `queue` module handlers the platform invokes (`createMessagingHandler`,
`createQueueHandler`). Its queues are named after the project (`<name>-messages`, `<name>-jobs`,
`<name>-jobs-dlq`), so the name is capped at 54 characters to fit Cloudflare's 63. See
[Runtime Deployment — Cloudflare Workers](./runtime-deployment.md#cloudflare-workers-deployment).

On that target `CloudflarePlugin` serves both capabilities from Cloudflare Queues and a Durable
Object. The swap also contributes the reply-inbox class and the `wrangler.toml` stanzas both need.
Service discovery is not part of it: the wiring selects the `'static'` arm, which contacts no
backend.

### Choosing a message broker and job queue

A standalone project can select its own message broker and job queue at scaffold time instead of
getting the in-memory defaults and hand-editing `setu.config.ts`. The accepted values are derived
from the same broker registry a workspace's `--broker` reads, so the two can never drift:

```bash
setu new svc --template microservice --broker redis --queue redis
cd svc
docker compose -f docker/compose.yaml up -d   # start the broker the flags named
npm install && npm run start:dev
```

`--broker` accepts every arm with messaging wiring plus `memory`: `memory`, `redis`, `rabbitmq`,
`nats`, `kafka`, `pubsub`, `service-bus`. `--queue` accepts the smaller set the queue actually
supports: `memory`, `redis`, `rabbitmq` (`sqs` has no arm a scaffold can configure). The selected
arm rewrites the template's `MessagingPlugin`/`QueuePlugin` wiring to read its connection from the
environment with a local default as fallback; the variable is added to the gitignored `.env` with
that default and to the tracked `.env.example` empty. The project also gets `docker/compose.yaml`
starting the broker it named — the messaging plugin connects during registration and does not retry,
so nothing else would make the first boot succeed.

Full-stack projects accept both flags: the factory receives `messaging:` / `queue:` options and
reads the connection through `config.get`, including the project's dotenv file. Broker clients are
installed as runtime dependencies (Deno import-map entries). Workers still refuses both flags, as do
templates registering no messaging at all (`rest`, no template) — use `--template microservice` (add
`--style class-based` for decorators). `memory` is accepted everywhere the flags are and rewrites
nothing, because stating the default is not a mistake.

Existing standalone projects can use `setu add messaging --broker redis` or
`setu add queue --queue redis`, and the other Redis-backed plugins take a flag named after their own
option: `setu add cache --store redis`, `setu add idempotency --store redis`,
`setu add scheduler --lock redis` and `setu add realtime-backplane --backplane redis`. Each wires
the plugin's Redis arm on `REDIS_URL` through the project's Redis client (below). These flags apply
only to their named package; Workers and workspace members refuse them. Members instead read the
workspace transport. `add` records the selected client in the manifest (run the install command it
prints), writes an absent inline call or generated full-stack option, gives the bare zero-argument
call it wrote earlier (`CachePlugin()`) the chosen options, and prints the exact configuration when
the call already has arguments or cannot safely be edited. When `add` writes or rewrites the call,
it then says that the app and its generated tests connect to the backend at startup, prints the
`docker compose` command that starts it and the `createTestApp` override — shown inside
`test/support/app.ts`, the one place every generated test that boots the application in process
(`npm test`) builds it (a full-stack module's own test drives its service and boots nothing, and a
Workers project has no such file); the `*.e2e.test.ts` files boot `test/support/server.ts` and still
reach the backend — that keeps tests offline, and gives a standalone README without a "Local
transport services" section the one `setu new --broker` writes, before `## Run`. When it only prints
the configuration, it still writes the dotenv rows and creates an absent `docker/compose.yaml`, and
prints a Compose block only when the file exists without the service. An absent
`docker/compose.yaml` is created for a standalone selection; an existing one is preserved. The
connection variable is appended to the project's dotenv file (with its local default) and to that
file's `.example` (empty) — the rows `setu new --broker` writes — only where the file exists and
does not already assign it; a file the project does not have is named, not created. The file is the
`envFilePath` that `setu.config.ts` declares (the last entry of an array, which ConfigPlugin
overrides with the earlier ones). When the configuration declares none, or names it in a form the
CLI cannot read (a variable, a template literal), nothing is written and the command says where to
set the variable instead. Without a selection the full-stack starter uses memory. Changing an
existing value is a manual edit.

#### Choosing the Redis client

Redis arms use ioredis by default. `--redis-client node-redis` (on `setu new` with `--broker redis`,
`--queue redis` or `--workspace --broker redis`, and on `setu add` with a Redis selection) scaffolds
[node-redis](https://www.npmjs.com/package/redis) instead: the project depends on `redis` rather
than `ioredis`, and a generated `src/node-redis.ts` exports `nodeRedisClient(url)`, which passes
`fromNodeRedis` from `@setu-ts/common` a factory that imports `redis` and calls
`createClient({ url })` on the first connect, so the telemetry plugin's `redis` instrumentation is
in place before node-redis loads. Each Redis-backed plugin gets its own client, because each closes
its client at shutdown; the realtime backplane gets two. `setu.config.ts` imports the helper rather
than `redis` itself, so `setu check` and later `setu add` runs keep reading the configuration.

```bash
setu new svc --template microservice --broker redis --queue redis --redis-client node-redis
setu new acme --workspace --broker redis --redis-client node-redis
```

A standalone project keeps one Redis client. `setu add` reads it from what the project already uses:
a configuration importing the generated `nodeRedisClient` helper is on node-redis, a project
depending on `ioredis` is on ioredis. A project with neither has not chosen yet, so its first Redis
`setu add` takes `--redis-client` (ioredis when omitted). A `--redis-client` that disagrees with a
client already in use is refused (exit 1, naming both), so a project never ends up with two Redis
drivers.

```bash
setu add cache --store redis
setu add scheduler --lock redis
setu add realtime-backplane --backplane redis
```

A workspace records the choice as `redisClient: 'node-redis'` in its manifest (no key means
ioredis), and `generate app` and `setu add` in its members follow it; they refuse their own
`--redis-client`, as they refuse `--broker`, and an unknown stored value is refused by name. The
flag is also refused without a Redis arm and on Cloudflare Workers. The interactive `setu new` asks
for the client after a Redis broker or queue is chosen.

`setu add react-router` refuses a project without a full-stack factory or existing
ReactRouterPlugin: create one with `setu new <name> --template full-stack`, or in a workspace with
`setu generate app <name> --template full-stack`.

## Interactive scaffolding

At an interactive terminal, `setu new` asks for the choices it already accepts as flags — runtime,
template and style on a standalone project, runtime and broker on a workspace — and asks for the
project name first when the name argument is omitted, re-asking an invalid one. A question whose
answers narrow to a single one is never asked: the value is applied. The style question is asked
only for the styleable templates (`rest` and `microservice`), and the `class-based` alias is omitted
from the template choices because two names for one project would tell a user nothing. Broker and
queue are asked only when the answers already given can take them, which is the same test the flags
apply: a template registering no messaging (the minimal default, `rest`) and Cloudflare Workers skip
them; full-stack offers both. A host with logging also asks for its logger; on Cloudflare Workers
the single console answer is applied without a question. It never invents a question whose answer no
flag can express, and `--dry-run` stays exact because prompting only rewrites the flag record before
the ordinary pipeline runs.

The logger question reads `Logger?`, with the runtime's default first. `runCli`'s dependency bundle
takes prompting as an optional `ask` member that no programmatic caller passes.

Each question is a list: ↑ and ↓ (or `j` and `k`) move the highlight and wrap, a number jumps to
that option, Enter chooses it, and Escape or Ctrl+C cancels. The default is highlighted first. The
highlighted option is drawn in a cyan-to-violet gradient on a 24-bit colour terminal, in bold cyan
on a 16- or 256-colour one, and plain under `NO_COLOR`; a chosen answer collapses to one line. A
terminal that cannot read single keys, or one with `TERM=dumb`, gets a typed answer instead: the
option's value, or Enter for the default. `setu add` asks its backend questions the same way.

It fails closed in three layers, so scripts, CI and editors are never blocked: programmatic callers
pass no prompter at all; the installed executable supplies one only when stdin is a terminal and
`CI` is unset, empty, or `0`/`false` in any letter case, so the documented defaults apply only
without a terminal or with `CI` set; and end of input (Ctrl+D), an interrupt or a stream error reads
as `null`, which cancels with `Cancelled; nothing was written.` and exit `130` rather than taking
the defaults. `--yes` (or `-y`) is the explicit escape hatch: it takes every default of `new` and
`add` and asks nothing.

## Devtool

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
