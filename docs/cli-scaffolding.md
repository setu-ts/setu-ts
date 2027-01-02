# CLI: Scaffolding projects

`setu new` creates a project from a template, a style, a runtime target, and the broker and queue it
starts on. At a terminal it asks for each choice a flag leaves out.

## Quick reference

| Task                                | Command                                                             |
| ----------------------------------- | ------------------------------------------------------------------- |
| Create a minimal project            | `setu new my-app`                                                   |
| Create a REST API                   | `setu new my-app --template rest`                                   |
| Use decorators and DI               | `setu new my-app --template rest --style class-based`               |
| Target Deno, Bun or Workers         | `setu new my-app --runtime deno`                                    |
| Start from an example               | `setu new my-app --example rest-api`                                |
| Start on Redis for messaging/queues | `setu new svc --template microservice --broker redis --queue redis` |
| Create a full-stack React app       | `setu new my-app --template full-stack`                             |
| Preview without writing             | `setu new my-app --dry-run`                                         |
| Enable the local devtool            | `setu new my-app --devtool`                                         |

## Create a project

```bash
setu new my-app                                # minimal: the runtime plugin alone
setu new my-app --template rest                # a REST composition
setu new my-app --runtime deno                 # node | deno | bun | cloudflare-workers (see below)
setu new my-app --template class-based         # decorators and a DI container
setu new my-app --dry-run                      # print the plan, write nothing
setu new my-app --template rest --dotenv config/local.env
```

- Every project exports `createApp()` from `setu.config.ts`. `main.ts` starts the server from it,
  and the CLI reads plugin commands from it, so the plugin list has one home.
- Config-backed templates on Node, Deno and Bun write a gitignored `.env` and a tracked
  `.env.example`. `--dotenv` picks another relative path. Workers writes no dotenv file.
- On Node the start scripts also load `.env.local` when it exists, and its values win. Use it for
  what differs on your machine; Git and the image leave it out. A project made with `--dotenv` loads
  only the file you named.
- The test scripts never load `.env`. On Bun they load `.env.test` and `.env.test.local`. On Node
  and Deno they load `.env.test` once `setu` has written it: in a template with a signing secret,
  with the Pub/Sub or Service Bus emulator, or with `setu add auth`, `session`, `database` or
  `messaging` for one of those emulators. Until then, set a value your tests need in the shell, as
  in CI. `ConfigPlugin` still reads the files in its `envFilePath` during tests; a value from
  `.env.test` or the shell wins over them.
- A template with a signing secret also writes `.env.test`. Commit it: it holds a separate
  `test-only-` value that only tests load, so a fresh clone's tests run.
- For Pub/Sub and Service Bus, `.env.test` also names the local emulator, so tests use it and not
  the real service. In a workspace where a member gains messaging later, or the broker changes, set
  the address in that member's `.env` and `.env.test` yourself. Also add
  `--env-file-if-exists=.env.test` on Node or `--env-file=.env.test` on Deno to its test scripts,
  and `!/.env.test` to its `.gitignore`.
- Socket targets get `test/app.test.ts`, which starts the real app, checks `/health` (`/` on the
  minimal host) and stops it.
- Every target gets a `README.md` and a `.gitignore`, and takes the framework from npm.

## Start from an example

```bash
setu new my-app --example rest-api
cd my-app && npm install
npm run smoke                                  # the example's own proof; exits when done
npm start                                      # serves until stopped
setu new my-app --example rest-api --dry-run
```

The printed steps name the setup an example needs first. `accounts` needs `npm run setup` once
before `npm start`, to create its sealed credentials file and keys; its smoke seals its own and
needs no setup. `teams` and `webhooks` need `cp .env.example .env`. `durable-agent` and
`semantic-search` also need a model server to serve requests; their READMEs name it. The same goes
for their class-based and decorator versions. The `cqrs` and `microservices` examples run a demo and
exit.

<!-- version:history -->

Choose `minimal`, `rest-api`, `mcp-tools` (from 0.12.0), `semantic-search` (from 0.12.0),
`durable-agent` (from 0.12.0), `data-retention` (from 0.14.0), `webhooks` (from 0.14.0), `teams`
(from 0.14.0), `teams-class-based` (from 0.14.0), `rest-api-decorators` (from 0.14.0),
`cqrs-decorators` (from 0.14.0), `accounts` (from 0.14.0), `background-jobs` (from 0.14.0),
`accounts-decorators` (from 0.14.0), `background-jobs-decorators` (from 0.14.0),
`mcp-tools-decorators` (from 0.14.0), `webhooks-decorators` (from 0.14.0),
`microservices-decorators` (from 0.14.0), `database`, `di-decorators`, `cqrs`, `multi-tenant`,
`static-site`, `worker-pool`, `graphql-demo`, `grpc`, `microservices` or `realtime`. See
[Examples](./examples.md) for the learning path and prerequisites.

An example keeps its own composition, so the template, style, broker and runtime flags are refused
with `--example`. `--dir`, `--agents` and `--dry-run` still apply.

## Pick a template

| Template       | Plugins it registers                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| _(none)_       | `RuntimePlugin` only                                                                                                     |
| `rest`         | Runtime, Config, Logger, Validation, HttpSecurity, Health, Metrics, OpenAPI + the `errorHandler()` middleware            |
| `microservice` | The REST set + Messaging, Queue, Resilience, Telemetry, CQRS, Events, ServiceDiscovery                                   |
| `class-based`  | The REST set + `DecoratorPlugin` and `DiPlugin`, with decorated HTTP and non-HTTP ingress seams plus an injected service |
| `full-stack`   | Composed through `@setu-ts/full-stack-starter`, plus a React Router 8 framework-mode app skeleton                        |

`--template class-based` is an alias of `--template rest --style class-based`.

## Pick a style

| You want    | Scaffold with                                      | You get                                                                                                                      |
| ----------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Neither     | `setu new app`                                     | The runtime plugin alone. `g route`, `g controller`, `g middleware`, `g plugin`, `g service`, `g module` and `g job` work.   |
| Functional  | `setu new app --template rest`                     | The REST plugin set. `g module` writes a plain service and a registered route with `GET` and `POST` handlers.                |
| Class-based | `setu new app --template rest --style class-based` | `DecoratorPlugin` + `DiPlugin`, decorated controllers and ingress classes, `@Injectable` services, and class module barrels. |

- Functional is the default. `--style class-based` always brings both decorators and the DI
  container; there is no decorator-only or container-only project.
- `--style` applies to `rest` and `microservice`, on `setu new` and `setu generate app`. Full-stack
  is functional only.
- The choice persists: `setu generate` reads the project's manifest and writes the matching style.

## Pick a runtime

| `--runtime`          | Entry                         | Manifests                                                                         | Start command          |
| -------------------- | ----------------------------- | --------------------------------------------------------------------------------- | ---------------------- |
| `node` (default)     | `main.ts` → `app.start()`     | `package.json` + `tsconfig.json` + ESLint + Prettier + `.npmrc`                   | `npm start` (compiled) |
| `deno`               | `main.ts` → `app.start()`     | `deno.json`                                                                       | `deno task start`      |
| `bun`                | `main.ts` → `app.start()`     | `package.json` + `tsconfig.json` + ESLint + Prettier + `bunfig.toml`              | `bun run start`        |
| `cloudflare-workers` | `src/index.ts` `fetch` export | `package.json` + `tsconfig.json` + ESLint + Prettier + `wrangler.toml` + `.npmrc` | `npm run dev`          |

- `--runtime` picks the packaging, not the code: `setu.config.ts` and `src/` hold the same
  statements on Node, Deno and Bun alike. `main.ts` differs in how it starts and stops the process.
- On Deno, run `deno install` before a `setu` command that loads the project; the CLI reads the
  project's packages from `node_modules` (`"nodeModulesDir": "auto"`).
- The Node `start` script runs the build in `dist/`. Run the generated `build` script first; without
  it, `start` exits 1 with `dist/main.js is missing; run the build script first`.
- Node development runs TypeScript through `tsx` (`tsx watch main.ts`), because Node's own type
  stripping cannot run decorators or the parameter properties `setu generate module` writes.

### Move a project to another runtime

There is no switching command. `setu generate` reads the target from the manifests on every run, so
after you edit them it writes for the new runtime.

- **Node → Bun:** keep `package.json`, set its scripts to `NODE_ENV=production bun run main.ts` and
  `bun test`, and replace the `tsx` and `@types/node` dev dependencies with `@types/bun`. A
  `full-stack` project builds the frontend before production, keeps
  `start: NODE_ENV=production bun run main.ts`, prefixes tests with `react-router build && ` and
  uses `start:dev: bun --watch run dev.ts`. Bun workspaces need the hoisted linker setting described
  in the upgrade guide.
- **Node or Bun → Deno:** _replace_ `package.json`, `tsconfig.json`, the ESLint and Prettier files
  and the npm lockfile with the `deno.json` that `setu new --runtime deno` emits. If you keep
  `package.json` beside it, `setu generate` keeps reading the project as Node.
- **`full-stack` → Deno is the exception.** Its Deno form keeps a `package.json`, because the Vite
  build reads it, so do not delete it: add the `deno.json` a Deno full-stack scaffold emits, then
  remove the `start` and `test` scripts, the `@setu-ts/*` dependencies, and the `tsx` and
  `@types/node` dev dependencies from `package.json`, keeping `build`. Removing `start` is what
  makes `setu generate` read the project as a Deno one.
- **Deno → Node or Bun:** the reverse — remove `deno.json` and add the manifests the matching target
  emits.
- **To or from Workers:** the entry (`src/index.ts`) and `setu.config.ts` change, because Workers
  passes its bindings and `waitUntil` to `RuntimePlugin({ env, waitUntil })`. Your routes,
  middleware and plugins under `src/` stay the same.

## Choose a message broker and job queue

```bash
setu new svc --template microservice --broker redis --queue redis
cd svc
docker compose -f docker/compose.yaml up -d   # start the broker the flags named
npm install && npm run start:dev
```

| Flag       | Values                                                                  |
| ---------- | ----------------------------------------------------------------------- |
| `--broker` | `memory`, `redis`, `rabbitmq`, `nats`, `kafka`, `pubsub`, `service-bus` |
| `--queue`  | `memory`, `redis`, `rabbitmq`                                           |

- The template's wiring reads the connection from an environment variable, added to `.env` with a
  local default and to `.env.example` empty.
- `docker/compose.yaml` starts the broker you named. Start it before the first boot: the messaging
  plugin connects during registration and does not retry.
- `microservice` and `full-stack` take both flags. Templates without messaging (`rest`, none) and
  Workers refuse them.
- On an existing project, use `setu add messaging --broker redis`, `setu add queue --queue redis`,
  `setu add cache --store redis`, `setu add idempotency --store redis`,
  `setu add scheduler --lock redis` or `setu add realtime-backplane --backplane redis`.

### Choose the Redis client

Redis arms use ioredis by default. `--redis-client node-redis` uses
[node-redis](https://www.npmjs.com/package/redis) instead, through a generated `src/node-redis.ts`.

```bash
setu new svc --template microservice --broker redis --queue redis --redis-client node-redis
setu new acme --workspace --broker redis --redis-client node-redis
```

A project keeps one Redis client. Later `setu add` runs follow the client the project already uses,
and refuse a `--redis-client` that disagrees.

```bash
setu add cache --store redis
setu add scheduler --lock redis
setu add realtime-backplane --backplane redis
```

## The full-stack template

- Business logic lives in kernel modules under `src/modules/<name>/` (`src/modules/products/` is the
  example); pages live in `app/` (`routes/`, `components/`, client-safe `lib/`, server-only
  `server/`).
- A loader reaches a module's service with `getService(context, TOKEN)`.
- The `/api/<name>` routes `setu g module` writes are behind sign-in, through
  `src/shared/require-signed-in.ts`. The example's own `/api/products` routes are open until you add
  that middleware.
- `app/server/require-user.server.ts` shows React Router route middleware: it redirects a visitor
  who is not signed in to `/login`. `setu generate middleware` writes kernel middleware instead,
  which runs for every request. The generated `README.md` compares the two.
- Tailwind runs through Vite, with copied shadcn Button and Card, a sticky header and sidebar with
  the window scrolling, and a light/dark/system toggle. Run `npx shadcn add <component>` to add more
  components.
- The frontend build runs on npm whatever runtime the server uses.

`setu add react-router` refuses a project without a full-stack factory or existing
ReactRouterPlugin: create one with `setu new <name> --template full-stack`, or in a workspace with
`setu generate app <name> --template full-stack`.

## Answer the prompts

At a terminal, `setu new` asks for what the flags leave out — runtime, template and style on a
project, runtime and broker on a workspace — and for the project name when it is omitted. Pick with
↑ and ↓ (or `j` and `k`) or a number, then Enter; Escape or Ctrl+C cancels and writes nothing.
`--yes` (or `-y`) takes every default and asks nothing. `setu add` asks its backend questions the
same way.

## Enable the devtool

The devtool connects a local diagnostics client to a Deno or Node project, through the
[local diagnostics connector](https://github.com/setu-ts/setu-ts/blob/main/packages/diagnostics-plugin/README.md).

```bash
setu new my-app --devtool               # Node by default; connector probes from 4919
setu new acme --workspace && cd acme
setu generate app orders --devtool      # member; the devtool port is allocated
setu devtool enable billing             # a member that already exists
setu devtool enable                     # a standalone project that already exists
# Use --runtime deno when creating a Deno project or workspace.
```

- It adds a `main.dev.ts` development entry that production never imports, and a `dev` script (Node)
  or task (Deno) that runs it.
- After a Node manifest changes, run `npm install`; the CLI prints this step and never runs it.
- The devtool launcher starts the entry with `npm run dev` or `deno task dev`. Without the devtool
  launcher, use `start:dev` as usual.

## Details

### Configuration and the dotenv file

- `--dotenv <path>` applies to `new` and `generate app`. Node owns the former flag; if it reaches
  the CLI under another launcher, the CLI refuses it and points to `--dotenv`.
- Config-backed templates load the file through `ConfigPlugin({ envFilePath })`. Workers use request
  bindings, so `--dotenv` is refused there.
- Values needed while constructing a plugin must come from the environment that exists before
  construction; `ConfigPlugin` cannot configure a plugin already built.

### Examples

- The example is downloaded from GitHub at `v<CLI version>`, its workspace dependencies rewritten to
  the CLI's framework range, as a standalone Node project. All downloads finish before writing, so a
  failed download leaves the target untouched and names a template alternative. A dry run lists the
  output paths without fetching. Existing files are refused as in a template scaffold.
- Unknown names list the choices; excluded names explain the repository dependency and an
  alternative. `full-stack` uses `--template full-stack`; `compiled-binary`, `cloudflare`,
  `realtime-clients`, `realtime-clients-decorators`, `plugin-development` and `ai-chat` need
  repository scripts or source.
- Refused with `--example`: `--template`, `--workspace`, `--style`, `--broker`, `--queue`,
  `--redis-client`, `--devtool`, `--devtool-port`, `--logger`, `--dotenv`, `--transport`,
  `--transport-url`, `--broker-url`, `--rpc`, `--port`, `--depends-on` and `--di`. `--runtime node`
  is accepted; other runtimes are refused.

### The generated app and tests

- The `createApp()` factory does not start the app, so importing it to discover commands binds no
  socket. It returns `IKernelApplication`, or its promise on a starter, so it works directly with
  `createTestApp({ app: await createApp() })`.
- `test/app.test.ts` uses the target runtime's test harness and `createTestApplication()` from
  `test/support/app.ts`. Workers boots the real Worker on workerd through wrangler
  (`test/support/server.ts`), and its `test` task runs `tsx --test`.
- `setu add testing` pins `@setu-ts/testing` in Deno's import map or npm's `devDependencies` on an
  existing project.
- `rest` registers eight plugins and adds `errorHandler()` separately, because `exceptions` ships
  middleware rather than a plugin. The class-based set adds an `@Injectable` service and a
  `@Controller` with a class-position `@Inject` list.
- `class-based` was previously called `nest`; the old name is refused with a message naming the new
  one.

### Style

- `--template class-based` logs one line naming the canonical spelling; its output is identical to
  `--template rest --style class-based`.
- `--style` is refused with no template to apply to, with an unknown value, and with `full-stack`.
- `g controller` writes a decorated `@Controller` class in a class-based project and a
  `register…Routes(router)` function in a functional one; both land in `src/controllers/`.
- The independent `--di` flag was removed. It is refused with a message pointing at
  `--style class-based`. A project scaffolded with it keeps working, because generation reads the
  packages the project has.
- `DecoratorPlugin.registerService` registers a provider on the container when one is present and
  never touches the kernel registry, so `services.get('<name>-service')` resolves a decorated
  service only in a project without `DiPlugin`. In a `class-based` project, resolve through the
  container. See [Decorators — Injectable Classes](./decorators.md#injectable-classes).

### Runtimes

- `package.json` names `@setu-ts/*` at `^<version>`, and `deno.json` maps each to
  `npm:@setu-ts/<name>@^<version>`. A Node or Workers project writes an `.npmrc` and a Bun project a
  `bunfig.toml`, each holding the one-day dependency-age cooldown that a Deno project keeps in
  `deno.json`; no target writes a JSR registry mapping. A Deno project missing `node_modules` is
  refused with the install command named.
- An npm-target project is formatted with Prettier and linted with ESLint, and carries `check`,
  `lint`, `format` and `format:check` scripts.
- `setu.config.ts` is byte-identical between `node` and `bun`. On `deno` it keeps the line breaks
  the CLI renders, which differ where Prettier would rewrap them. Environment reads are written in
  the same Node form on all three.
- `src/` is byte-identical between `node` and `bun`. Deno's form uses `deno fmt` line breaks, and
  its `main.ts` prints no `Listening on http://localhost:<port>/` line, because Deno prints its
  runtime banner. `main.ts` uses `createRuntimeServices()` instead of `Deno` or `process`, except
  that the Node one waits for `process.stdout` in `flushOutput` before it exits.
- The `dist/main.js` check is in `start`, not a `prestart` hook, because package managers do not all
  run those hooks. Bun and Deno starts are unchanged.
- Deno needs no runner and carries no `tsx`. Bun compiles TypeScript itself. Workers declares `tsx`
  to run its `node:test` tests.
- The Workers target carries an npm manifest because `wrangler` bundles `src/index.ts` with esbuild,
  which reads no Deno import map. `package.json` (with `wrangler` pinned) is what `setu generate`
  reads for plugin gating.
- `--template microservice --runtime cloudflare-workers` swaps `messaging-plugin` and `queue-plugin`
  for `@setu-ts/cloudflare-plugin`, served from Cloudflare Queues and a Durable Object, and emits
  the `queue` handlers the platform invokes (`createMessagingHandler`, `createQueueHandler`). Its
  queues are named after the project (`<name>-messages`, `<name>-jobs`, `<name>-jobs-dlq`), so the
  name is capped at 54 characters to fit Cloudflare's 63. Service discovery uses the `'static'` arm.
  See
  [Runtime Deployment — Cloudflare Workers](./runtime-deployment.md#cloudflare-workers-deployment).

### The full-stack template

- It composes through a starter because its plugin set is twenty-two plugins. It also writes the
  `flatRoutes` `_app`/`_auth` layout groups, the `~/*` and `~kernel/*` aliases, the `.server.ts`
  convention and the Vite build files.
- An anonymous GET to a generated `/api/<name>` route, or an unsafe request from a session that has
  not signed in (even with its CSRF token), answers a Problem Details 401.
- It writes no session, CSRF, SSE, KV or service-logger helpers under `lib/`: those capabilities are
  reached through the service registry the SSR plugin attaches to every request.
- `createApp()` is `async` and writes no hello-world route, because an exact `/` handler would
  shadow the application's own index route.
- A kernel middleware generated into a project with `react-router-plugin` points at the route-level
  alternative in its JSDoc.
- Deno and Workers targets get a standalone `package.json` for Vite and React Router; Node and Bun
  get those dev dependencies merged into their manifest.
- The request context carries the request id, and SSR fault logs carry it with a URL-masked stack.
  Node and Bun entries print `Listening on http://localhost:<port>/` after startup.
- `dev.ts` listens on `127.0.0.1`; set `DEV_HOST` to change it. It answers 403 to a host name that
  `server.allowedHosts` does not permit.
- A taken Vite port exits 1 with `VITE_PORT` guidance (workspace members name
  `setu.workspace.json`).
- A non-memory queue scaffold includes its queue package and processor barrel, so `setu g job` works
  at once.

### Brokers and queues

- The accepted values come from the same broker registry a workspace's `--broker` reads. `sqs` has
  no arm a scaffold can configure.
- Full-stack projects receive `messaging:` / `queue:` factory options and read the connection
  through `config.get`, including the project's dotenv file. Broker clients are installed as runtime
  dependencies (Deno import-map entries). Without a selection, the full-stack starter uses memory.
- `memory` is accepted everywhere the flags are and rewrites nothing.
- The `setu add` backend flags apply only to their named package. Workers and workspace members
  refuse them; members read the workspace transport.
- `add` records the client in the manifest (run the install command it prints), writes an absent
  call or full-stack option, gives a bare `CachePlugin()` it wrote earlier the chosen options, and
  prints the configuration when the call already has arguments or cannot safely be edited.
- When `add` writes the call, it says the app and its generated tests connect at startup, prints the
  `docker compose` command and the `createTestApp` override for `test/support/app.ts` that keeps
  tests offline, and adds the README's "Local transport services" section before `## Run` when it is
  missing. The `*.e2e.test.ts` files boot `test/support/server.ts` and still reach the backend.
- An absent `docker/compose.yaml` is created; an existing one is kept, and a Compose block is
  printed when it lacks the service.
- The connection variable is appended to the dotenv file (with its local default) and its `.example`
  (empty) only where the file exists and does not already assign it. The file is the `envFilePath`
  `setu.config.ts` declares (the last entry of an array). When none is declared, or the CLI cannot
  read it (a computed value such as `'.env.' + name`, or an imported one), nothing is written and
  the command says where to set it. Changing an existing value is a manual edit: an empty or
  commented-out line is left as it is, and the run names the variable.

### The Redis client

- `--redis-client node-redis` applies on `setu new` with `--broker redis`, `--queue redis` or
  `--workspace --broker redis`, and on `setu add` with a Redis selection.
- The project depends on `redis` rather than `ioredis`. `src/node-redis.ts` exports
  `nodeRedisClient(url)`, which passes `fromNodeRedis` from `@setu-ts/common` a factory that calls
  `createClient({ url })` on first connect, so the telemetry plugin's `redis` instrumentation loads
  first. Each Redis-backed plugin gets its own client; the realtime backplane gets two, and a Redis
  Streams broker opens one more connection per subscription, responder and reply inbox.
- `setu.config.ts` imports the helper rather than `redis`, so `setu check` and later `setu add` runs
  keep reading it.
- A project importing `nodeRedisClient` is on node-redis; one depending on `ioredis` is on ioredis;
  a project with neither takes `--redis-client` on its first Redis `setu add` (ioredis when
  omitted). A disagreeing `--redis-client` is refused with exit 1, naming both.
- A workspace records `redisClient: 'node-redis'` (no key means ioredis); `generate app` and
  `setu add` in its members follow it and refuse their own `--redis-client`. An unknown stored value
  is refused by name. The flag is also refused without a Redis arm and on Workers.

### Prompts

- A question with a single possible answer is not asked; the value is applied. Style is asked only
  for `rest` and `microservice`, and the `class-based` alias is not offered.
- Broker and queue are asked only when the answers so far can take them. A host with logging is
  asked `Logger?`, with the runtime's default first; Workers applies `console` without a question.
- `--dry-run` stays exact, because prompting only fills in flags before the ordinary run.
- A terminal that cannot read single keys, or `TERM=dumb`, gets a typed answer: the option's value,
  or Enter for the default.
- The CLI prompts only when stdin is a terminal and `CI` is unset, empty, or `0`/`false` in any
  letter case. Programmatic callers of `runCli` are never prompted. End of input (Ctrl+D), an
  interrupt or a stream error cancels with `Cancelled; nothing was written.` and exit `130`, rather
  than taking the defaults.

### The devtool

- Node adds a non-watching `dev` script (`tsx` with the telemetry preload and the project's dotenv
  flag, then `main.dev.ts`) and pins `@setu-ts/diagnostics-plugin` in `devDependencies`. Deno adds
  `dev` and widens `check`.
- The entry reads `SETU_DEVTOOL_SESSION_ID` and `SETU_DEVTOOL_SESSION_KEY` and refuses to start when
  either is absent or malformed. It never generates, writes or prints a pair. Older CLI-owned
  entries are upgraded when enabled again or reallocated.
- In a workspace the devtool launcher also names `SETU_DEVTOOL_MEMBER`. `scripts/dev.mjs` (Node) or
  `scripts/dev.ts` (Deno) forwards all three only to that member and blanks them for every sibling.
  On Node it runs the member's `dev` script and `start:dev` for the others. Deno's root `dev` task
  grants environment access to exactly those names. All three names are published CLI surface.
- A workspace member records a `devtoolPort` in `setu.workspace.json`, allocated from
  `devtoolBasePort` (recorded on first enable, default `basePort + 1000`, capped at 65535) without
  colliding with any application port; `setu workspace ports --reallocate` moves both together. A
  standalone project probes 4919 through 5019 on first enable and keeps that port later.
  `--devtool-port` chooses it explicitly. An edited entry refuses a reallocation before writing.
- `setu devtool enable` merges the member's own manifest and keeps unrelated keys, developer-owned
  Deno tasks and import pins. Running it twice is a no-op. On Node it never writes the root
  workspace `package.json`.
- It refuses mixed framework pins (all must match this CLI version), a missing `tsx` devDependency,
  a `dev` script it will not keep, diagnostics in production dependencies, a stale `scripts/dev.mjs`
  or `scripts/dev.ts` without the handoff (delete it and re-run), Bun and Workers, starter-composed
  templates, and known legacy factories. Each refusal names its remedy.
- When the CLI cannot read `envFilePath`, a `dev` script of `setu`'s shape whose
  `--env-file-if-exists` values pass the literal-path rule is kept as written. Otherwise the refusal
  names the `package.json`, the configuration and the line to write (with a `{file}` placeholder).
- A legacy factory must widen its signature and pass the composition through to `createApplication`:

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

- Keep the existing plugins in the array. The entry checks plugin registration and kernel
  diagnostics after startup, and stops the app with exit 1 if the factory discarded the composition.
- A devtool startup failure prints
  `setu devtool: startup failed: ... The application did not start, and the connector is not running.`
  and exits 1.
- Production images exclude the entry and remove the development connector pin before installing.
  See the
  [deployment recipe](./deployment.md#the-deno-image-is-the-members-only-dependency-source-at-runtime)
  for the complete build sequence and JSONC support.
