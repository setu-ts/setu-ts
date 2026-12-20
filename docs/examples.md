# Examples

The [`apps/`](../apps/) directory holds the runnable example applications. Each example teaches one
concept, and its `smoke.ts` proves it. Follow the learning path below, then use the deep dives to
connect each file to the behavior it implements.

## Before you start

To start a project from an example without cloning the repository:

```bash
npm create @setu-ts my-app -- --example rest-api
cd my-app && npm install
npm run smoke   # the example's own proof; exits when done
npm start       # serves until stopped
```

<!-- version:history -->

`--example` creates a standalone Node project, fetching the example from the GitHub release tag
matching the CLI version. GitHub must be reachable when scaffolding; `--dry-run` only lists paths
and fetches nothing. Offered examples are `minimal`, `rest-api`, `mcp-tools` (from 0.12.0),
`semantic-search` (from 0.12.0), `durable-agent` (from 0.12.0), `data-retention` (from 0.14.0),
`webhooks` (from 0.14.0), `teams` (from 0.14.0), `teams-class-based` (from 0.14.0), `database`,
`di-decorators`, `cqrs`, `multi-tenant`, `static-site`, `worker-pool`, `graphql-demo`, `grpc`,
`microservices` and `realtime`. The Redis-backed smoke checks can exit `77` when Redis is
unavailable. For `full-stack`, use `--template full-stack`; the other excluded examples, including
`ai-chat`, need repository scripts or source. See
[the CLI guide](./cli-scaffolding.md#start-from-an-example) for the flag restrictions.

An example is a teaching project, not a production starting point. Some carry fixed demonstration
values: `rest-api` signs and verifies its tokens with the fixed `DEMO_JWT_SECRET` in
`src/auth/demo-token.ts`, so anyone could forge a token for a copy deployed unchanged. Replace such
values with configuration (for example a secret read through `ConfigPlugin`) before deploying.

Install Node 24, then clone and prepare the repository:

```bash
git clone https://github.com/setu-ts/setu-ts.git
cd setu-ts
corepack enable
pnpm install
```

The repository pins pnpm through `packageManager`. These examples run from repository source;
outside the repository, use the `--example` command above or a `--template` scaffold.

## Running an example

```bash
pnpm --dir apps/minimal run start 3400  # pick an app and a port
pnpm --dir apps/minimal run smoke       # run its proof
```

Every app is a private pnpm workspace member. Its `package.json` uses `workspace:^` dependencies and
its generated `tsconfig.json` maps framework imports to repository source. `smoke` and `start:dev`
run with `tsx`, so an example exercises the current code. `ai-chat`, `durable-agent`, `full-stack`,
`mcp-tools` and `semantic-search` keep the scaffold's `build` and a `start` that runs the built
`dist/main.js`; `build` bundles against the framework packages' compiled output, so compile them
once from the repository root with `pnpm exec tsc -b` in a fresh clone. The other apps' `start`
scripts run with `tsx`.

Most apps listen on port `3000` unless you pass a port, but three do not: `graphql-demo` defaults to
`4000`, `grpc` to `5000`, and `static-site` to `8000`. Three apps' `start` scripts do not serve:
`cqrs` and `microservices` print a result and exit, and `cloudflare`'s prints how to run the Worker
with Wrangler.

## How every example is laid out

Examples use the same artifact paths and CLI-managed registration barrels as `setu new` and
`setu generate`, keeping only the plugins and artifacts their lesson needs. They do not copy a
template's unused seams. A new project starts flat; the first `setu g module` moves the scaffold's
untouched greeting into `src/modules/<feature>/`. Changed flat controllers or services require
`--adopt-controllers` instead.

```text
apps/<name>/
  setu.config.ts                      createApp(): composition without starting
  main.ts                             startup and shutdown, or a run-and-exit demonstration
  src/modules/index.ts                managed registerModules(router, services?)
  src/modules/<feature>/index.ts      managed register<Feature>Module(router, services?)
  src/modules/<feature>/              controllers, services and schemas used by the feature
  src/plugins/index.ts                managed GENERATED_PLUGINS, when custom plugins exist
  src/cqrs/index.ts                   managed COMMAND_HANDLERS and QUERY_HANDLERS, when used
  smoke.ts                            the example's behavioral proof
```

`setu.config.ts` calls `registerModules(app.router, app.services)` and spreads `GENERATED_PLUGINS`
into its plugin list where those artifacts exist. Class-based modules also have
`<feature>.module.ts` declarations, and their managed activation barrel exports `MODULES`, passed as
`DecoratorPlugin({ modules: [...MODULES] })` in addition to calling `registerModules`. The module's
declaration owns its providers; additional services use their own `<name>.service.ts` filenames.

Generate artifacts with the CLI and regenerate its owned files with `setu sync`; their managed
headers are part of the shape. `setu check` checks the wiring. These examples have no custom
middleware, event-handler, health-indicator or metric artifacts, so they do not add empty barrels
for those families. Using HealthPlugin or a plugin-provided indicator alone does not create a source
artifact.

`grpc-workspace` is the one exception to the empty-barrels rule: it is a replica of what
`setu new --workspace` and `setu generate app --rpc grpc` write, empty barrels included, and
`test/grpc-workspace-example.test.ts` regenerates that scaffold and fails when the two drift.

The smallest examples (`minimal`, `static-site`, `compiled-binary`) register their single route
directly in the factory, as the scaffold does for its root route. GraphQL resolvers and gRPC
services have no dedicated schematic: their existing files stay inside standard modules with
CLI-owned indexes, while GraphqlPlugin and GrpcPlugin still own transport registration
(`grpc-workspace`'s billing, which has no module, adds its service from a generated plugin). The
CLI-owned registrars in those two modules have no HTTP controllers to register. Worker-pool task
modules stay in `src/tasks/`; `setu g job` generates queue/scheduler jobs, a different artifact. The
`microservices` layout is a deliberate exception: two services have separate factories under
`src/service-a/` and `src/service-b/`.

`setu.config.ts` composes and does not start, so `main.ts` and `smoke.ts` run the same application.
The smoke check starts it with no port and drives it with `app.inject()`, so most proofs need no
socket. This is `minimal`'s factory and smoke check, joined into one listing:

```typescript
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

// setu.config.ts — builds the application and does not start it.
export function createApp(): IKernelApplication {
  const app = createApplication({ plugins: [RuntimePlugin()] });
  app.router.get('/', (ctx) => ctx.response.json({ hello: 'world' }));
  return app;
}

// smoke.ts — starts it with no port, so nothing binds a socket.
describe('minimal example', () => {
  let app: IKernelApplication;

  before(async () => {
    app = createApp();
    await app.start();
  });

  after(async () => {
    await app.stop();
  });

  it('answers GET / with a greeting', async () => {
    const response = await app.inject({ method: 'GET', url: '/' });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { hello: 'world' });
  });
});
```

`main.ts` adds the port and the `SIGTERM` handling that lets `app.stop()` run on shutdown; see
[`apps/minimal/main.ts`](../apps/minimal/main.ts) and
[Getting Started — Stopping Cleanly](./getting-started.md#stopping-cleanly).

A few examples differ, and say why: `cloudflare` adds the Worker entry `worker.ts`,
`compiled-binary` adds the CommonJS entry `sea.ts` its executable is built from, `realtime-clients`
adds a client driver that runs on several runtimes and a `worker.ts` that hosts it on workerd, and
`microservices` composes two services, so it has one factory per service under `src/service-a/` and
`src/service-b/`. `full-stack` follows the current `setu new --template full-stack` layout: kernel
modules under `src/modules/`, pages under `app/routes/`, and session glue under `app/server/`. It
reads its port from `PORT`, as that template does.

## A learning path

| Step | Example                                          | Concept                                                     | Needs                                    |
| ---- | ------------------------------------------------ | ----------------------------------------------------------- | ---------------------------------------- |
| 1    | [minimal](../apps/minimal)                       | Compose a kernel, runtime and one route                     | —                                        |
| 2    | [rest-api](../apps/rest-api)                     | Build an authenticated, validated API described by OpenAPI  | —                                        |
| 3    | [database](../apps/database)                     | Use repositories and verify transaction rollback            | —                                        |
| 4    | [di-decorators](../apps/di-decorators)           | Inject decorated services and compare request lifetimes     | —                                        |
| 5    | [cqrs](../apps/cqrs)                             | Write through a command bus and read through a query bus    | —                                        |
| 6    | [multi-tenant](../apps/multi-tenant)             | Isolate request data by tenant                              | —                                        |
| 7    | [plugin-development](../apps/plugin-development) | Register and resolve a custom plugin capability             | —                                        |
| 8    | [graphql-demo](../apps/graphql-demo)             | Compose a schema-first GraphQL API                          | —                                        |
| 9    | [grpc](../apps/grpc)                             | Serve descriptor-backed RPC and HTTP on one port            | —                                        |
| 10   | [static-site](../apps/static-site)               | Serve static files with caching, ETags and byte ranges      | —                                        |
| 11   | [worker-pool](../apps/worker-pool)               | Offload CPU work and share worker buffers                   | —                                        |
| 12   | [full-stack](../apps/full-stack)                 | Pass framework services into SSR loaders and form actions   | Node 24 and pnpm                         |
| 13   | [realtime](../apps/realtime)                     | Deliver SSE messages across replicas                        | Redis                                    |
| 14   | [microservices](../apps/microservices)           | Discover an HTTP service, then call it through a broker     | Redis for the second half                |
| 15   | [grpc-workspace](../apps/grpc-workspace)         | Call a sibling workspace member over gRPC through discovery | —                                        |
| 16   | [realtime-clients](../apps/realtime-clients)     | Resume authenticated SSE and keep WebSockets alive          | Node, Bun and Wrangler (a devDependency) |
| 17   | [cloudflare](../apps/cloudflare)                 | Wire KV, scheduled work and queue messaging on workerd      | Wrangler                                 |
| 18   | [compiled-binary](../apps/compiled-binary)       | Package a health application as a Node single executable    | —                                        |

## Example deep dives

### minimal

**Concept.** Compose an application from the kernel and runtime, then register a handler on its
router. The factory returns the unstarted app, so a server entry and an injected smoke check can
reuse the same composition.

The kernel and the runtime plugin, and one route. Nothing else is registered, so there is no
`/health` here; the [rest-api](#rest-api) example has one.

```bash
pnpm --dir apps/minimal run start 3400
curl localhost:3400/            # {"hello":"world"}
```

**Read, in order:**

- [`setu.config.ts`](../apps/minimal/setu.config.ts) — createApp registers RuntimePlugin and the
  greeting route, then returns without starting the application.

---

### rest-api

**Concept.** Combine authentication, body validation and response metadata on a todo route. The same
validated input drives the write, and an authenticated read checks the stored result; OpenAPI
describes the operations alongside them.

A todo API composed with `createRestApp` from `@setu-ts/rest-starter`, with the starter's `auth`
option turned on and its always-on OpenAPI configured with a bearer scheme. Both routes carry
`requireAuth()`, so an unauthenticated write answers `401` in RFC 9457 Problem Details form. The
starter also brings health, metrics, security headers and the error handler.

```bash
pnpm --dir apps/rest-api run start 3400
curl localhost:3400/health                                    # 200
curl -X POST localhost:3400/todos -H 'content-type: application/json' -d '{"title":"x"}'          # 401 Problem Details
pnpm --dir apps/rest-api run token                            # a five-minute token for Authorize
# Swagger UI at http://localhost:3400/docs, the document at /openapi.json
```

The write route validates its body with `validateBody(...)`, which also documents it for OpenAPI
(see [Pipelines (Validation)](./migration-nestjs.md#pipelines-validation)), and a todo that does not
exist answers a Problem Details `404`. The smoke check issues a token through `issueDemoToken` and
reads the written todo back.

**Read, in order:**

- [`src/modules/index.ts`](../apps/rest-api/src/modules/index.ts) and
  [`todos/index.ts`](../apps/rest-api/src/modules/todos/index.ts) — CLI-owned activation barrels
  forward the router and service registry to the feature controller.

- [`src/modules/todos/`](../apps/rest-api/src/modules/todos/) — registerTodosRoutes puts requireAuth
  before the bound createBody validator and reads that validator's value when creating a todo.
- [`setu.config.ts`](../apps/rest-api/setu.config.ts) — createApp turns on the REST starter's auth,
  configures its OpenAPI document and registers the feature routes.
- [`smoke.ts`](../apps/rest-api/smoke.ts) — issueDemoToken supplies the bearer credential; the
  write/read assertion compares the returned todo, and the document checks enumerate the todo paths.

---

### di-decorators

**Concept.** Declare a controller's dependencies with decorators and compare service lifetimes
within a request. Constructor injection supplies the greeting service, while parameter injection and
the request scope resolve the same scoped instance during one request.

A `@Controller` class whose constructor receives an `@Injectable` service through
`@Inject(GREETING_SERVICE)`, with `DiPlugin` providing the container; each feature is a `@Module`. A
second controller shows the per-request scope: `GET /lifetimes` resolves a scoped service through
`@Params(Service(...))` and `container.forRequest(ctx)`, and two requests receive different
instances: call it twice and compare `scopedId`, which differs on every request.

```bash
pnpm --dir apps/di-decorators run start 3400
curl localhost:3400/greetings   # {"greeting":"Hello, decorators!"}
curl localhost:3400/lifetimes   # {"singletonShared":true,"scopeRetainsInstance":true,"scopedId":"<uuid>"}
curl localhost:3400/lifetimes   # same flags, a different scopedId
```

**Read, in order:**

- [`src/modules/index.ts`](../apps/di-decorators/src/modules/index.ts) — the CLI-owned MODULES array
  and registerModules registrar; setu.config.ts consumes both.
- [`greeting/index.ts`](../apps/di-decorators/src/modules/greeting/index.ts) and
  [`lifetimes/index.ts`](../apps/di-decorators/src/modules/lifetimes/index.ts) — managed module
  indexes re-export declarations and register any function controllers.
- [`singleton-report.service.ts`](../apps/di-decorators/src/modules/lifetimes/singleton-report.service.ts)
  and
  [`scoped-report.service.ts`](../apps/di-decorators/src/modules/lifetimes/scoped-report.service.ts)
  — independently named service artifacts listed by LifetimesModule.

- [`src/modules/greeting/`](../apps/di-decorators/src/modules/greeting/) — GreetingController
  injects GREETING_SERVICE by constructor position; GreetingService registers that token with
  Injectable and formats the greeting.
- [`src/modules/lifetimes/`](../apps/di-decorators/src/modules/lifetimes/) —
  LifetimesController.report compares parameter-injected instances with container.forRequest(ctx);
  ScopedReportService gets its id from the runtime, making the request's instance visible in the
  response.

See also [Decorators — Scoped Injection](./decorators.md#scoped-injection).

---

### database

**Concept.** Keep data access behind a repository resolved from the database capability. Writes,
updates and transaction rollback can then be checked by reading the data back, rather than trusting
a successful write response.

`DatabasePlugin` on the in-memory adapter, behind a `notes` repository: create, read, update, and a
transaction that is rolled back.

```bash
pnpm --dir apps/database run start 3400
curl -X POST localhost:3400/notes -H 'content-type: application/json' -d '{"id":"1","text":"hello"}'   # 201
curl localhost:3400/notes/1                                       # {"id":"1","text":"hello"}
curl -X PATCH localhost:3400/notes/1 -H 'content-type: application/json' -d '{"text":"updated"}'
```

The memory adapter is for development and tests; the same repository code runs against PostgreSQL
through Drizzle or Prisma, or MongoDB and the other adapters. See
[`@setu-ts/database-plugin`](./plugins.md#setu-tsdatabase-plugin).

**Read, in order:**

- [`src/modules/index.ts`](../apps/database/src/modules/index.ts) and
  [`notes/index.ts`](../apps/database/src/modules/notes/index.ts) — CLI-owned activation barrels
  forward the router and service registry to the feature controller.

- [`src/modules/notes/`](../apps/database/src/modules/notes/) — notesRepository resolves the notes
  repository from the database service; registerNotesRoutes uses it for create, findById and update.
- [`smoke.ts`](../apps/database/smoke.ts) — The database.transaction callback throws after creating
  a note; the count afterward must equal the count before, alongside write/read and update/read
  checks.

---

### cqrs

**Concept.** Separate a mutation's command handler from the query that reads its result. Both
handlers share one feature store; the command handler's factory resolves the runtime clock, while
the query handler reads the same application-owned store.

`CqrsPlugin` with one command handler and one query handler. `pnpm --dir apps/cqrs run start` sends
a command, reads the result through the query bus, prints it and exits; it is not a server. The
command handler is built by a factory that resolves the runtime capability, which is why the printed
note carries a timestamp.

```bash
pnpm --dir apps/cqrs run start
# [ 'CQRS keeps commands and queries separate. @ 1791396240491' ]
```

**Read, in order:**

- [`setu.config.ts`](../apps/cqrs/setu.config.ts) — creates an application-owned note store,
  consumes COMMAND_HANDLERS and QUERY_HANDLERS in CqrsPlugin, and calls registerModules.
- [`src/cqrs/index.ts`](../apps/cqrs/src/cqrs/index.ts) — the CLI-owned handler barrel. CQRS
  handlers are app-wide; the CLI rejects `--module` for these schematics.
- [`add-note.command-handler.ts`](../apps/cqrs/src/cqrs/add-note.command-handler.ts) — its factory
  resolves the store and runtime clock; the handler stamps each write with runtime.now().
- [`read-notes.query-handler.ts`](../apps/cqrs/src/cqrs/read-notes.query-handler.ts) — its factory
  resolves the same store; the handler returns a copy without changing it.
- [`src/modules/index.ts`](../apps/cqrs/src/modules/index.ts) and
  [`notes/index.ts`](../apps/cqrs/src/modules/notes/index.ts) — standard managed module indexes;
  this run-and-exit example has no HTTP controller.
- [`notes.service.ts`](../apps/cqrs/src/modules/notes/notes.service.ts) — the store token and
  factory, creating independent state for each application.
- [`notes.client.ts`](../apps/cqrs/src/modules/notes/notes.client.ts) — addNote and readNotes send
  through the separate buses; main.ts and smoke.ts share these helpers.

---

### mcp-tools

<!-- version:history -->

Available from **0.12.0**, the [MCP tools example](../apps/mcp-tools) follows the generated REST
module layout and exposes four explicitly marked routes through `POST /mcp`. Read-only tokens see
only `list_items` and `read_item`; writers also see `create_item` and `archive_item`. The
official-client smoke proves scope filtering, schemas, create/read, idempotent retries, validation,
Bearer challenges, rate limits, socket Origin checks and a per-principal archive quota. Identical
archive retries replay before the quota, and a missing item refunds its reservation.

```bash
pnpm --dir apps/mcp-tools run check
pnpm --dir apps/mcp-tools run smoke
pnpm --dir apps/mcp-tools test
pnpm --dir apps/mcp-tools run test:e2e
```

<!-- version:history -->

From the 0.12.0 release, `setu new demo --example mcp-tools` downloads the matching CLI release's
files from GitHub. Before release, the packed-package CLI e2e is the proof; after publication,
repeat the command against the published CLI. Readers who cannot reach GitHub can build the same
application from the [complete website guide](./mcp.md), which includes every source file. Use a
shared idempotency store and quota store across replicas. The demo JWT secret and unbounded
in-memory item storage are for local learning only.

**Read, in order:**

- [`setu.config.ts`](../apps/mcp-tools/setu.config.ts) — compose auth, idempotency and MCP without
  changing the generated factory signature.
- [`items.schemas.ts`](../apps/mcp-tools/src/modules/items/items.schemas.ts) — branded
  body/query/path inputs and object responses.
- [`items.service.ts`](../apps/mcp-tools/src/modules/items/items.service.ts) — storage isolated to
  one application.
- [`items.quota.ts`](../apps/mcp-tools/src/modules/items/items.quota.ts) — reserve, refund refusals
  and settle successes.
- [`items.controller.ts`](../apps/mcp-tools/src/modules/items/items.controller.ts) — scopes, rate
  limits and tool markers, with replay before quota.
- [`token.ts`](../apps/mcp-tools/token.ts) — issue a short-lived operator credential without
  application logging.
- [`smoke.ts`](../apps/mcp-tools/smoke.ts) — the official client in-process and over a socket.

### ai-chat

The [AI chat example](../apps/ai-chat) follows the [AI guide](./ai.md): the SDK owns tool loops,
structured output, UI streams and model fallback; Setu owns request identity, cancellation, quotas
and outbox/inbox usage delivery. Run `pnpm --dir apps/ai-chat run smoke` for its Node-only proofs,
including an in-process OTLP receiver and a content-capture positive control. A real endpoint is
optional through `AI_COMPAT_BASE_URL`. With a model configured,
`pnpm --dir apps/ai-chat run start:dev` (or `build` then `start`) serves a minimal chat page at
`/ui` that keeps the conversation, renders the streamed answer as it arrives, counts tokens per turn
and per session, shows how much of the context window the last request filled, and stops the model
call with **Stop**.

### semantic-search

**Concept.** The [semantic search example](../apps/semantic-search) queues an upload, indexes it in
the background, and searches the result by meaning inside the caller's tenant. The route returns
`202` before any embedding work runs; the job resolves the tenant again, because a queued job
outlives the request.

`POST /documents` validates `{ id, text, tag? }` and queues `ingest-document` with the tenant the
request resolved. The job drops the write if that tenant no longer exists, splits the text into
800-character chunks, embeds them with the AI SDK, and calls `replaceSource` with the submission's
version, so re-ingesting a shorter document leaves exactly its new chunks and a late retry of an
older submission is dropped instead of replacing a newer one. `GET /documents/search?q=&tag=&limit=`
embeds the query and returns the closest chunks; `limit` is 1–20 and defaults to 5. Both routes read
the scope from `x-tenant-id`, so a request without one answers `400` and an unknown tenant `404`.

The store is process memory by default. Set `PGVECTOR_URL` to run the same code on PostgreSQL with
pgvector 0.8+; set `EMBED_BASE_URL`, `EMBED_MODEL`, `EMBED_DIMENSIONS` and, when the server needs
one, `EMBED_API_KEY` for an OpenAI-compatible embedding server. The defaults target llama.cpp on
port 8081 with Qwen3-Embedding-0.6B at 1024 dimensions.

```bash
pnpm --dir apps/semantic-search run smoke
EMBED_BASE_URL=http://localhost:8081/v1 pnpm --dir apps/semantic-search run smoke   # adds the live-model case
```

**Read, in order:**

- [`setu.config.ts`](../apps/semantic-search/setu.config.ts) — declares the `documents` collection
  with `tag` filterable, composes multi-tenancy and the vector store, and queues the ingest job.
- [`documents.controller.ts`](../apps/semantic-search/src/modules/documents/documents.controller.ts)
  — queues ingest and searches the caller's scope.
- [`documents.service.ts`](../apps/semantic-search/src/modules/documents/documents.service.ts) —
  chunking, `embedMany`, `replaceSource` and the query filter.
- [`ingest-document.job.ts`](../apps/semantic-search/src/jobs/ingest-document.job.ts) — re-checks
  the tenant before it writes anything.
- [`smoke.ts`](../apps/semantic-search/smoke.ts) — a deterministic mock model proves background
  indexing, tenant isolation, replacement, a refused filter and a dimension mismatch; `PGVECTOR_URL`
  and a reachable embedding server add the backend and live-model cases.

See [Retrieval (vector search)](./retrieval.md) for the plugin, its adapters and its limits.

### durable-agent

**Concept.** The [durable agent example](../apps/durable-agent) runs a support agent whose run
outlives the request and the process. The agent looks an order up and asks a person to approve a
refund before it issues one; reloading the page or restarting the server leaves the run where it
was, and the refund is written exactly once.

`POST /runs` starts a run and answers `202` at once; the run executes detached.
`GET /runs/:id/stream` replays the stored AI SDK UI message stream and follows the live run,
resuming after `Last-Event-ID` on a reconnect. When the agent wants to call `issueRefund`, the run
parks and the stream ends without `finish`. `POST /runs/:id/approvals/:approvalId` decides, once;
the run continues on whichever process takes it. Each tool call runs inside tier C idempotency,
writing through the unit of work the run supplies, so a resumed run replays the recorded result
instead of calling the tool again.

The page at `/ui` keeps the run id in the URL. With `DATABASE_URL` set (after `db:setup`), stop the
server while the refund waits, start it again and approve from the new process. The identity is a
demonstration header, `x-demo-user`: customers (`priya`, `tomas`, `amara`) own one order each and
can only ask about their own, and only `lead` approves a refund (`canDecide`), so nobody approves
their own. Each refund's key is its number on the order, so two racing refunds cannot overspend it.

```bash
pnpm --dir apps/durable-agent run smoke
AGENT_RUNS_PG_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm --dir apps/durable-agent run smoke   # adds the restart case
```

**Read, in order:**

- [`support.agent.ts`](../apps/durable-agent/src/modules/support/support.agent.ts) — the definition:
  the model per step, the two tools, `toolsContext` handing each tool the unit of work, and the
  approval policy.
- [`support.controller.ts`](../apps/durable-agent/src/modules/support/support.controller.ts) — the
  routes over `IAgentRunService`.
- [`setu.config.ts`](../apps/durable-agent/setu.config.ts) — the database, `IdempotencyPlugin` and
  `AgentRunsPlugin` added to the generated composition.
- [`public/run.js`](../apps/durable-agent/public/run.js) — reading the stream, reconnecting with
  `Last-Event-ID`, and handling `reset-step` and `data-setu-replay`.
- [`smoke.ts`](../apps/durable-agent/smoke.ts) — approved and denied refunds, and a parked run
  finished by a new application on the same PostgreSQL database.

See [Durable agent runs](./durable-runs.md) for the plugin and its guarantees.

### data-retention

**Concept.** The [data retention example](../apps/data-retention) deletes identity verifications
older than the retention period, with the documents they were decided on, every night at 03:00
Berlin time. The job is a `@Cron` method with `timeZone: 'Europe/Berlin'`, so it follows Berlin's
clock through both daylight-saving changes. It pages expired records by keyset cursor with a per-run
cap, claims each record in a serializable transaction so a legal hold placed mid-run always wins or
is refused, deletes the record's files before the record so a re-run after a crash finishes the
work, and writes one audit entry per run, a run an error stopped included, with counts and the
cutoff and no personal data. A hold change and its own audit entry commit in one serializable
transaction, so neither exists without the other; on PostgreSQL a concurrent change that loses
answers 409, and on the memory database changes take turns within one process. Its routes are public
so the example runs as written; its README says what to put in front of them before real data, and
walks through locking across replicas, tenants, telling other services through the outbox, and what
backups still hold.

```bash
pnpm --dir apps/data-retention run smoke
```

**Read, in order:**

- [`verifications.service.ts`](../apps/data-retention/src/modules/verifications/verifications.service.ts)
  — a record lists the storage paths of its files, written files first.
- [`verifications.retention.ts`](../apps/data-retention/src/modules/verifications/verifications.retention.ts)
  — the `RETENTION_*` configuration section and the purge.
- [`verifications.job.ts`](../apps/data-retention/src/modules/verifications/verifications.job.ts) —
  the nightly job in Berlin's time zone.
- [`setu.config.ts`](../apps/data-retention/setu.config.ts) — the memory database and storage, the
  audit plugin's database storage, and the scheduler and decorator plugins.
- [`verifications.test.ts`](../apps/data-retention/src/modules/verifications/verifications.test.ts)
  — the purge and the hold path on a fixed clock, including a crash between the file and record
  deletes and a hold that races the purge.
- [`postgres.test.ts`](../apps/data-retention/test/postgres.test.ts) — the hold path and the purge's
  claim on PostgreSQL, run when `OUTBOX_POSTGRES_URL` is set.
- [`smoke.ts`](../apps/data-retention/smoke.ts) — create, hold and purge over HTTP.

### webhooks

**Concept.** The [webhooks example](../apps/webhooks) sends and receives Standard Webhooks with
existing plugins only. An order change commits with its integration event through the transactional
outbox; an inbox subscription fans the committed event out to one delivery per enabled endpoint of
the tenant, each with its own queue job; the delivery job signs with the endpoint's secrets — every
secret it still honours during a rotation window — and POSTs through the guarded fetch. Only `2xx`
delivers, a `410` disables the endpoint, a guard refusal is permanent, and a failed attempt re-adds
the job with the endpoint's `Retry-After` or the backoff schedule: the job returns normally in every
case, because the queue has no per-job retry delay. The same app receives too — `POST /receiver`
verifies the signature over the exact bytes it read, de-duplicates on `webhook-id`, and answers
`204`. The smoke run delivers over the app's own trusted origin, has the guarded fetch refuse the
same server's untrusted `localhost` spelling, rotates a secret inside its window, and redelivers to
meet the receiver's de-duplication.

```bash
pnpm --dir apps/webhooks run smoke
```

**Read, in order:**

- [`deliveries.service.ts`](../apps/webhooks/src/modules/deliveries/deliveries.service.ts) — the
  delivery job: signing with every active secret, the guarded fetch, the outcome branches, the retry
  re-add, the fan-out, redelivery and the retention sweep.
- [`deliveries.wiring.ts`](../apps/webhooks/src/modules/deliveries/deliveries.wiring.ts) — the
  plugin wiring: the inbox subscription, the queue processor and the hourly scheduler job.
- [`guarded-fetch.plugin.ts`](../apps/webhooks/src/plugins/guarded-fetch.plugin.ts) — the ONE
  guarded fetch, built at startup; refuses to start on a runtime without the factory.
- [`receiver.service.ts`](../apps/webhooks/src/modules/receiver/receiver.service.ts) — verification
  over the exact bytes and `webhook-id` de-duplication.
- [`endpoints.service.ts`](../apps/webhooks/src/modules/endpoints/endpoints.service.ts) —
  registration, rotation and the encrypted secrets.
- [`orders.service.ts`](../apps/webhooks/src/modules/orders/orders.service.ts) — the business write
  and its integration event through the outbox.
- [`setu.config.ts`](../apps/webhooks/setu.config.ts) — the composition and the `WEBHOOKS_*`
  configuration section.
- [`smoke.ts`](../apps/webhooks/smoke.ts) — delivered, refused, rotation and de-duplication over
  HTTP.

See [Webhooks](./webhooks.md) for both directions in the format, and
[Outbound requests](./outbound-requests.md) for the guard.

### teams

**Concept.** The [teams example](../apps/teams) is team management as application code: members,
invitations, custom roles and an audit trail over scoped RBAC, with no framework feature behind
them. The workspace is the request tenant; membership is a `RoleGrant` row the scoped RBAC grant
source reads, so a role change takes effect on the next request. An invitation token is signed bound
to the invitation's `id:status`, so accepting or revoking it makes the mailed link stop verifying;
only the invited address can accept; and the escalation check refuses anyone handing out a role
whose permissions they do not hold — on invites, role changes, removals and custom-role edits alike.
Owner rules ride on top: only an owner grants `owner`, the last owner cannot leave or be demoted,
and every write to a grant, an invitation or a custom-role row runs through a workspace-`version`
fence that re-reads what the decision rests on and answers `409` to the loser of a race. Every rule
is a file under `src/` (`modules/`, `shared/access/`, `audit/`) the developer owns, and the README
maps each rule to its function.

```bash
pnpm --dir apps/teams run smoke
```

**Read, in order:**

- [`escalation.ts`](../apps/teams/src/shared/access/escalation.ts) — the escalation check
  (`assertCanGrant`) and the owner role check (`assertOwner`), on invite, role change, removal and
  custom-role create/edit.
- [`invitations.service.ts`](../apps/teams/src/modules/invitations/invitations.service.ts) — the
  single-use token binding, the invited-email check, and the fence-guarded acceptance.
- [`workspace.ts`](../apps/teams/src/shared/access/workspace.ts) — the owner fence: the version read
  on entry, every decisive fact re-read at commit, and why it is not a conditional update. Two
  writes sit outside it: the bootstrap, and the compensating revoke after a failed sign/mail.
- [`members.service.ts`](../apps/teams/src/modules/members/members.service.ts) — role change,
  removal, leave; the last-owner rule and the revocation of invitations the member sent.
- [`roles.service.ts`](../apps/teams/src/modules/roles/roles.service.ts) — custom roles: the name
  grammar, catalogue permissions only, deletion refused while assigned or invited.
- [`catalogue.ts`](../apps/teams/src/modules/catalogue.ts) — the one role catalogue both the plugin
  and the escalation check read.
- [`setu.config.ts`](../apps/teams/setu.config.ts) — the composition: the header tenant, the
  database-backed scoped sources, the mail and audit plugins.
- [`smoke.ts`](../apps/teams/smoke.ts) — bootstrap, invite, join through the mailed link, and the
  escalation and last-owner refusals over HTTP.

See [Team management](./team-management.md) for the recipe and every rule, and
[Scoped Roles](./authorization.md#scoped-roles) for the guards and grant sources it stands on.

### teams-class-based

**Concept.** The [teams-class-based example](../apps/teams-class-based) is the class-based twin of
[`teams`](#teams): the same routes, the same rules and the same behaviour, written with `DiPlugin()`
and `DecoratorPlugin({ modules })` — services are `@Injectable` classes, and the route guards become
`@ScopedPermissions([...])` and `@ScopedRoles(['owner'])` beside `@UseGuards(requireAuth())`. Its
`test/` is copied verbatim from the functional app, so one suite proves both: if the twins ever
diverge, the suite names the rule. Its README carries the same rules-to-file table as the functional
app's.

```bash
pnpm --dir apps/teams-class-based run smoke
```

**Read, in order:**

- [`members.controller.ts`](../apps/teams-class-based/src/modules/members/members.controller.ts) —
  the decorated form of the same guarded routes.
- [`escalation.ts`](../apps/teams-class-based/src/shared/access/escalation.ts) — the escalation and
  owner checks as an `@Injectable` service.
- [`workspace.ts`](../apps/teams-class-based/src/shared/access/workspace.ts) — the same owner fence,
  injected as `OwnerFenceService` (outside it: the bootstrap, and the compensating revoke after a
  failed sign/mail).

### multi-tenant

**Concept.** Resolve a repository for the current request's tenant instead of selecting a global
store. The header resolver requires a tenant, and both note routes obtain their repository through
that request context.

`MultiTenancyPlugin` resolving the tenant from the `x-tenant-id` header, with `required: true` and
`tenants: ['acme', 'globex']`. Notes are stored per tenant, a request with no tenant is refused, and
a request naming a tenant outside the list is refused before any handler runs.

```bash
pnpm --dir apps/multi-tenant run start 3400
curl -X POST localhost:3400/notes -H 'x-tenant-id: acme' -H 'content-type: application/json' -d '{"text":"a"}'   # 201
curl localhost:3400/notes -H 'x-tenant-id: acme'                          # [ the note ]
curl localhost:3400/notes -H 'x-tenant-id: globex'                        # []
curl localhost:3400/notes -H 'x-tenant-id: initech'                       # 404 Unknown Tenant
curl localhost:3400/notes                                                 # 400 Tenant Required
```

**Read, in order:**

- [`src/modules/index.ts`](../apps/multi-tenant/src/modules/index.ts) and
  [`notes/index.ts`](../apps/multi-tenant/src/modules/notes/index.ts) — CLI-owned activation barrels
  forward the router and service registry to the feature controller.

- [`setu.config.ts`](../apps/multi-tenant/setu.config.ts) — the `tenants` list; any other id answers
  `404 Unknown Tenant`.
- [`src/modules/notes/`](../apps/multi-tenant/src/modules/notes/) — tenantNotes passes ctx to the
  multi-tenancy service's getRepository; registerNotesRoutes calls it for both create and findAll,
  so each request uses its tenant's notes.

---

### plugin-development

**Concept.** Provide a capability and consume it through the request's service registry. A custom
plugin can register its own service and route together without making the handler depend on the
service implementation.

A complete custom plugin: it registers a service under its own capability token and adds a route
that resolves the service from the request context.

```bash
pnpm --dir apps/plugin-development run start 3400
curl localhost:3400/greet/ada   # {"message":"Hello, ada!"}
pnpm --dir apps/plugin-development run test                  # the plugin's own tests
```

**Read, in order:**

- [`src/plugins/index.ts`](../apps/plugin-development/src/plugins/index.ts) — the generated plugin
  barrel; setu.config.ts spreads GENERATED_PLUGINS beside RuntimePlugin.

- [`src/plugins/greeting.plugin.ts`](../apps/plugin-development/src/plugins/greeting.plugin.ts) —
  GreetingPlugin declares GREETING in provides, registers an IGreetingService under it, and resolves
  that same token inside the greeting handler.

See [Custom Plugins](./custom-plugins.md).

---

### microservices

**Concept.** Compare two ways of calling another service: resolve its HTTP URL through discovery, or
send a request over a broker. Both paths use the same greeting contract; Redis enables the second
path without changing the HTTP call.

Two applications in one process. Service A finds service B through `ServiceDiscoveryPlugin` and
calls it over HTTP. With `REDIS_URL` set, B also registers a responder on a Redis Streams broker and
A calls it with `broker.request(...)`. `pnpm --dir apps/microservices run start` runs both calls,
prints the answers and exits.

```bash
pnpm --dir apps/microservices run start 3300 3301
# Hello, service-a!
# Set REDIS_URL to demonstrate brokered request/reply between services.
REDIS_URL=redis://127.0.0.1:6379 pnpm --dir apps/microservices run start 3300 3301   # both calls succeed
```

The two arguments are service A's and service B's ports (defaults `3000` and `3001`).

**Read, in order:**

- [`src/greeting.contract.ts`](../apps/microservices/src/greeting.contract.ts) — SERVICE_B names
  discovery, GREETING_TOPIC names broker requests, and greetingFor builds their shared reply shape.
- [`src/service-a/`](../apps/microservices/src/service-a/) — greetOverHttp resolves /hello through
  discovery; greetOverBroker sends a GreetingRequest through the messaging capability instead.
- [`src/service-b/`](../apps/microservices/src/service-b/) — createServiceB registers /hello and
  optional messaging; respondToGreetings registers a responder on the shared topic and answers with
  greetingFor.

For the same call over gRPC between two members of a CLI workspace, see
[grpc-workspace](#grpc-workspace).

---

### grpc-workspace

**Concept.** Call a sibling service over gRPC in a Setu workspace. Two members, generated by the
CLI, share one `.proto` contract from a workspace library: `billing` serves
`billing.v1.BillingService`, and `orders` finds billing through its generated discovery map and
calls it with a Connect client. Only billing is generated with `--rpc grpc`, so only billing serves
gRPC, beside its HTTP routes; orders is an ordinary HTTP member, because calling a gRPC member needs
only a client.

The example is the scaffold plus the gRPC feature. It was generated with:

```bash
setu new grpc-workspace --workspace --runtime node --port 3410
cd grpc-workspace
setu generate library contracts
setu generate app billing --template microservice --rpc grpc
setu generate app orders --template microservice --depends-on billing
setu generate plugin billing --dir apps/billing
cd apps/orders
setu generate controller orders
setu generate service orders
setu generate schema orders
```

Each member has a single feature, so both stay flat, as any service does until its first
`setu generate module`: billing serves `Quote` from the plugin `setu generate plugin` wrote, and
orders has a controller, a service and a schema. Billing is generated first so that orders can
record it with `--depends-on`: the root `dev` script then starts orders only after billing answers
`/ready`, and Compose adds a `depends_on` that waits for billing to be healthy when it has health
probes (started, otherwise). Billing listens on 3410 and orders on 3411, the ports the workspace
manifest and each member's `src/discovery/services.ts` record. The contract lives in
`libs/contracts`, whose `proto:gen` script runs buf through `npx`; its output under `src/gen/` is
committed, so nothing else needs buf.

```bash
pnpm --dir apps/grpc-workspace run smoke      # starts both members, makes the cross-member calls
pnpm --dir apps/grpc-workspace run start      # the generated dev script: billing, then orders
curl -X POST localhost:3411/orders -H 'content-type: application/json' \
  -d '{"items":[{"sku":"widget","quantity":2},{"sku":"gadget","quantity":1}]}'   # totalCents 3497
```

An unknown SKU, or a quantity below one, answers `400`. With billing stopped, `POST /orders` answers
`503`: the plugin's client reports a refused connection, and a billing no instance of which is
known, as `Unavailable`, and orders maps that and `DeadlineExceeded` to "billing is unavailable".

**Read, in order:**

- [`libs/contracts/proto/billing/v1/billing.proto`](../apps/grpc-workspace/libs/contracts/proto/billing/v1/billing.proto)
  and [`libs/contracts/src/index.ts`](../apps/grpc-workspace/libs/contracts/src/index.ts) — the
  shared contract and the generated `BillingService` both members import.
- [`apps/billing/src/plugins/billing.plugin.ts`](../apps/grpc-workspace/apps/billing/src/plugins/billing.plugin.ts)
  — the `Quote` implementation and the generated plugin that adds it through
  `IGrpcService.addService`. It depends on the gRPC capability, which the CLI-owned
  `transportPlugins()` (from `src/transport/index.ts`) provides, and the plugins barrel registers
  it, so billing's `setu.config.ts` is unchanged.
- [`apps/orders/src/clients/billing.client.ts`](../apps/grpc-workspace/apps/orders/src/clients/billing.client.ts)
  and
  [`apps/orders/src/services/orders.service.ts`](../apps/grpc-workspace/apps/orders/src/services/orders.service.ts)
  — billing's client from `grpcClient(services, BillingService, 'billing')`, which the
  `GrpcPlugin({ serve: false, clients })` in orders' generated `src/transport/index.ts` provides,
  and the error mapping.
- [`apps/orders/src/controllers/orders.controller.ts`](../apps/grpc-workspace/apps/orders/src/controllers/orders.controller.ts)
  — the flat function controller: `POST /orders` validates the line items and creates the order.
- [`smoke.ts`](../apps/grpc-workspace/smoke.ts) — starts billing and orders as separate processes
  and checks the totals, the `400` paths and the `503` after billing stops.

The example's [README](../apps/grpc-workspace/README.md) lists every file that differs from the
generated workspace, and why.

---

### realtime

**Concept.** Fan out a named SSE channel across replicas through a Redis backplane. The route opens
a channel connection or publishes to it, while the smoke check uses separate server processes so
shared in-process state cannot satisfy the cross-replica delivery assertion.

Server-Sent Events over `SsePlugin`, fanned out across replicas by `RealtimeBackplanePlugin` with
the `'redis'` transport. `POST /publish` sends to the `news` channel and every replica's
`GET /events` clients receive it. The smoke check starts two replicas as **separate processes**: two
replicas in one process would share the backplane's in-process transport and prove nothing.

```bash
pnpm --dir apps/realtime run start 3400   # REDIS_URL defaults to redis://127.0.0.1:6379
curl -N localhost:3400/events                                    # in one terminal
curl -X POST localhost:3400/publish -H 'content-type: application/json' -d '{"message":"hi"}'        # 204, in another
```

WebSocket rooms are shown in [realtime-clients](#realtime-clients) and in the
[`@setu-ts/websocket-plugin` README](https://github.com/setu-ts/setu-ts/blob/main/packages/websocket-plugin/README.md).

**Read, in order:**

- [`src/modules/index.ts`](../apps/realtime/src/modules/index.ts) and
  [`news/index.ts`](../apps/realtime/src/modules/news/index.ts) — CLI-owned activation barrels
  forward the router and service registry to the feature controller.

- [`src/modules/news/`](../apps/realtime/src/modules/news/) — registerNewsRoutes adds each /events
  connection to NEWS_CHANNEL and publishes POST /publish messages to that same channel.
- [`smoke.ts`](../apps/realtime/smoke.ts) — startReplica launches each server separately; the
  assertion subscribes on replica B and posts on replica A before waiting for the message.

---

### realtime-clients

**Concept.** Use the SDK's SSE and WebSocket clients against a live server. Reconnection must carry
the last event id and authentication; a read-only WebSocket must survive the server's idle timeout
through keep-alive traffic.

A server with SSE and WebSocket routes, driven by the `@setu-ts/sdk` realtime clients from Node
(with and without type stripping), Bun and workerd: SSE reconnection resumes from the last event id,
authenticated streams send their credentials, and a WebSocket stays alive across the server's
keep-alive. Its smoke check needs Bun installed and runs Wrangler through `npx`, from the example's
own pinned devDependency; a missing one fails the check rather than skipping it. It builds
`@setu-ts/common` first. The SDK imports the `breaker-window`, `retry-delay` and `trace-headers`
subpaths. They resolve to common's compiled output under plain Node, Bun and workerd.

```bash
pnpm --dir apps/realtime-clients run start 3400
curl -N localhost:3400/events -H 'authorization: Bearer smoke-token'   # score events, then heartbeats
curl localhost:3400/events                                            # 401 without the demo token
```

**Read, in order:**

- [`src/modules/index.ts`](../apps/realtime-clients/src/modules/index.ts) and
  [`events/index.ts`](../apps/realtime-clients/src/modules/events/index.ts) — managed module
  activation with the router and service registry.
- [`src/plugins/index.ts`](../apps/realtime-clients/src/plugins/index.ts) — GENERATED_PLUGINS
  registers IdleSocketPlugin, whose dependency waits for WebSocketPlugin.

- [`setu.config.ts`](../apps/realtime-clients/setu.config.ts) — createApp composes SSE and WebSocket
  plugins with short heartbeat and idle timings, plus the idle-socket plugin used by the driver.
- [`driver.ts`](../apps/realtime-clients/driver.ts) — checkSseClient sends the bearer header and
  compares resumedWith to the first event id; checkIdleSocket waits longer than the idle timeout
  before closing intentionally.
- [`run-driver.ts`](../apps/realtime-clients/run-driver.ts) — the Node and Bun command-line entry,
  kept apart from driver.ts so the Worker that imports the driver never runs it.
- [`smoke.ts`](../apps/realtime-clients/smoke.ts) — exerciseRealtimeClients runs against a real
  server from the current Node process, type-stripped Node, Bun and a workerd client host.

---

### graphql-demo

**Concept.** Define an API with a schema and resolvers, then configure its transports at composition
time. The books feature keeps resolver state per application; the composition enables subscriptions,
persisted queries and batching alongside ordinary queries.

`GraphqlPlugin` with a schema-first definition (`typeDefs` plus resolvers), subscriptions over both
WebSocket and SSE, automatic persisted queries backed by `CachePlugin`, request batching, and
GraphiQL.

```bash
pnpm --dir apps/graphql-demo run start          # port 4000
curl -X POST localhost:4000/graphql -H 'content-type: application/json' -d '{"query":"{ hello }"}'   # {"data":{"hello":"world"}}
# GraphiQL at http://localhost:4000/graphql in a browser
```

`pnpm --dir apps/graphql-demo run interop` boots its own copy of the app and drives it with the
reference `graphql-ws` client and Apollo's persisted-query link. It is a manual check to run when
changing the GraphQL transports, not part of `check:apps`.

**Read, in order:**

- [`src/modules/index.ts`](../apps/graphql-demo/src/modules/index.ts) and
  [`books/index.ts`](../apps/graphql-demo/src/modules/books/index.ts) — standard CLI-owned module
  activation; GraphqlPlugin registers the transport directly in setu.config.ts.

- [`setu.config.ts`](../apps/graphql-demo/setu.config.ts) — createApp supplies typeDefs and a fresh
  createResolvers result to GraphqlPlugin, with WebSocket/SSE subscriptions, a persisted-query cache
  and batching.
- [`src/modules/books/`](../apps/graphql-demo/src/modules/books/) — typeDefs declares queries, a
  mutation and subscriptions; createResolvers owns the books list and notifies bookAdded listeners
  when addBook writes.

---

### grpc

**Concept.** Register a descriptor-backed RPC service beside ordinary HTTP routes. The smoke check
calls the Connect client and the health URL on the same application port, showing where RPC fits
into the server rather than replacing it.

`GrpcPlugin` serving a Connect RPC from an embedded service descriptor on the same port as an
ordinary `GET /health` route. Connect and gRPC-Web clients can call it. Native gRPC needs HTTP/2
trailers, which the example's default HTTP/1.1 listener cannot send; with
`RuntimePlugin({ http2: true })` on Node or Bun, `grpcurl` and other native clients reach the same
port.

```bash
pnpm --dir apps/grpc run start                  # port 5000
curl localhost:5000/health                       # {"status":"ok"}
curl -X POST localhost:5000/example.EchoService/Echo -H 'content-type: application/json' -d '{"message":"hi"}'   # {"response":"echo: hi"}
```

**Read, in order:**

- [`src/modules/index.ts`](../apps/grpc/src/modules/index.ts) and
  [`echo/index.ts`](../apps/grpc/src/modules/echo/index.ts) — standard CLI-owned module activation;
  GrpcPlugin registers the transport directly in setu.config.ts.

- [`src/modules/echo/`](../apps/grpc/src/modules/echo/) — echoServiceRegistration couples the
  revived ECHO_SERVICE descriptor to echo and ping implementations; the descriptor is embedded, so
  this example does not require a generation step.
- [`smoke.ts`](../apps/grpc/smoke.ts) — createEchoClient sends an RPC to baseUrl, then fetch reads
  /health using that same baseUrl.

Next: [grpc-workspace](#grpc-workspace) calls one service from another over gRPC, in a workspace the
CLI generates.

---

### cloudflare

**Concept.** Adapt application capabilities to platform invocations instead of a socket listener.
The Worker shares a started application between fetch and queue deliveries, writes scheduled results
to KV, and uses a Durable Object for reply inboxes.

A Worker using `CloudflarePlugin`: a KV namespace, a cron trigger whose `scheduled` handler writes
to KV, and messaging over a Cloudflare queue (a publish in one `fetch` is received by a subscriber
in a separate `queue` invocation), with replies through a Durable Object. Its smoke check bundles
the Worker and runs it on **real workerd** through `wrangler dev`, and checks that `detectRuntime()`
answers `'cloudflare-workers'` there.

```bash
pnpm --dir apps/cloudflare run smoke            # needs `wrangler` on PATH
```

**Read, in order:**

- [`setu.config.ts`](../apps/cloudflare/setu.config.ts) — registers this application's WORKER_ENV,
  spreads GENERATED_PLUGINS and calls registerModules(app.router, app.services).
- [`src/plugins/index.ts`](../apps/cloudflare/src/plugins/index.ts) — the CLI-owned barrel registers
  CloudflareRuntimePlugin and MessagingSubscriptionsPlugin. The zero-argument runtime plugin reads
  WORKER_ENV at startup, keeping environments isolated between applications.
- [`src/modules/index.ts`](../apps/cloudflare/src/modules/index.ts) — the managed audit, diagnostics
  and values module indexes activate their controllers.

- [`worker.ts`](../apps/cloudflare/worker.ts) — createWorkerHandler shares one startup promise,
  clears failed starts for retry, and supplies the same app to fetch and queue; scheduled writes its
  run count to KV.
- [`wrangler.toml`](../apps/cloudflare/wrangler.toml) — The configuration declares EXAMPLE_KV, the
  MESSAGES producer and consumer, the cron expression, and the `REPLY_INBOX` Durable Object binding
  — the messaging request/reply inbox class (`ReplyInboxObject`) with its migration.

---

### compiled-binary

**Concept.** Keep application composition independent of the executable entry. The same small health
application can be built into a Node single executable, while a CommonJS-compatible entry owns
startup and graceful shutdown.

The same small application compiled into a standalone executable.

```bash
pnpm --dir apps/compiled-binary run build:sea     # writes ./.tmp/compiled-binary/server
./.tmp/compiled-binary/server 3400               # then, in another terminal:
curl localhost:3400/health        # {"status":"ok"}
```

**Read, in order:**

- [`setu.config.ts`](../apps/compiled-binary/setu.config.ts) — createApp registers the runtime and
  /health without starting, keeping the application reusable by the executable.
- [`sea.ts`](../apps/compiled-binary/sea.ts) — main wraps startup in an async function rather than
  top-level await and installs signal handlers that stop the app before exiting.

---

### full-stack

**Concept.** Pages read request-bound kernel modules with `getService(context, TOKEN)`. The products
module reads the database capability and serves both the SSR page and `/api/products`. Session and
CSRF values reach loaders and actions through application context keys.

A React Router 8 framework-mode application composed with `createFullStackAppFromConfig` from
`@setu-ts/full-stack-starter`. Its smoke check verifies an empty API catalogue before seeding,
writes rows through the database capability, and checks the sorted API response and page HTML. It
also completes a `<Form>` login whose CSRF token round-trips through the session plugin.

```bash
pnpm --dir apps/full-stack run start:dev        # Vite in middleware mode, on PORT or 3000
pnpm --dir apps/full-stack run build            # then `start` runs the built dist/main.js
```

`build` runs the React Router / Vite build, the type-check and `setu build`; `start` refuses until
it has run. The layout, theme and UI components are the full-stack scaffold's own.

**Read, in order:**

- [`setu.config.ts`](../apps/full-stack/setu.config.ts) — createApp enables SSR, session and the
  memory database, then calls registerModules(app.router, app.services). populateLoadContext sets
  only the request id, the session and the CSRF token.
- [`src/modules/index.ts`](../apps/full-stack/src/modules/index.ts) and
  [`products/index.ts`](../apps/full-stack/src/modules/products/index.ts) — registerModules
  registers the products requestService factory and its API route before startup.
- [`products.types.ts`](../apps/full-stack/src/modules/products/products.types.ts) and
  [`products.token.ts`](../apps/full-stack/src/modules/products/products.token.ts) — the Product
  interface and typed PRODUCTS token, the only kernel module a page imports by value.
- [`products.service.ts`](../apps/full-stack/src/modules/products/products.service.ts) — reads
  products through CAPABILITIES.DATABASE, logs through CAPABILITIES.LOGGER and sorts by name.
- [`products.controller.ts`](../apps/full-stack/src/modules/products/products.controller.ts) — GET
  /api/products resolves the same service through resolveRequestService(ctx, PRODUCTS).
- [`products.seed.ts`](../apps/full-stack/src/modules/products/products.seed.ts) — PRODUCTS_ENTITY
  and startup seeding, called by main.ts, dev.ts and smoke.ts after the database connects.
- [`app/server/context-keys.server.ts`](../apps/full-stack/app/server/context-keys.server.ts) and
  [`session.server.ts`](../apps/full-stack/app/server/session.server.ts) — stable request id,
  session, CSRF and signed-in-user keys and their stateless accessors.
- [`app/server/require-user.server.ts`](../apps/full-stack/app/server/require-user.server.ts) — the
  route middleware that sends a signed-out visitor to `/login` and sets the signed-in user.
- [`app/routes/_app/products._index.tsx`](../apps/full-stack/app/routes/_app/products._index.tsx) —
  the loader calls getService(context, PRODUCTS).list() and returns products and total. The page
  formats prices; kernel imports are types or the token only.
- [`smoke.ts`](../apps/full-stack/smoke.ts) — checks database readback through the API, that a
  signed-out request for the page is sent to `/login`, and the page after signing in; the login
  carries the session cookie and rendered CSRF token into a form post.

---

### worker-pool

**Concept.** Move CPU-bound work into task modules while the main event loop keeps running. The
smoke check contrasts timer progress during a spin, fair sharing between task modules and a shared
buffer whose writes remain visible to the caller.

CPU-bound task modules sharing one worker slot. The smoke check proves main-thread timers keep
running during a spin, that a second task module is not starved behind a queue of the first, that
worker writes to a `SharedArrayBuffer` are visible to the caller, and that `/health` reports the
budget.

```bash
pnpm --dir apps/worker-pool run start 3400      # loopback-only, http://127.0.0.1:3400/health
pnpm --dir apps/worker-pool run smoke
```

**Read, in order:**

- [`setu.config.ts`](../apps/worker-pool/setu.config.ts) — composes the pool and its health
  reporting; worker task URLs are separate from the CLI's queue/scheduler job schematic.

- [`src/tasks/`](../apps/worker-pool/src/tasks/) — defineWorkerTask registers a spin that
  deliberately busy-waits; the fill task writes through a Uint8Array view and returns its length,
  exposing the difference between shared and copied buffers.
- [`smoke.ts`](../apps/worker-pool/smoke.ts) — The describe block asserts a timer ticks during the
  spin, a fill finishes before the spin queue drains, and the shared buffer is inspected in the
  caller after the worker returns.

---

### static-site

**Concept.** Compose static delivery with an application route, then inspect HTTP file semantics.
The example serves a public directory with an SPA fallback; its smoke checks distinguish missing
scripts from browser pages and exercise cache validation and partial downloads.

`StaticPlugin` serving `./public` at the root with an SPA fallback, beside a `GET /health` route.
The smoke check requests the cases that once failed: a `HEAD` that must not open a body, a hashed
asset that keeps its `immutable` policy when the brotli copy is served, conditional requests, and a
resumed download through `Range` and `If-Range`.

```bash
pnpm --dir apps/static-site run start 3400      # the port; defaults to 8000
curl -I localhost:3400/index.html
```

The default port `8000` is also DynamoDB Local's default, so pass another port when that is running.

**Read, in order:**

- [`setu.config.ts`](../apps/static-site/setu.config.ts) — createApp mounts StaticPlugin at / with
  index.html as fallback and adds a concrete /health route.
- [`smoke.ts`](../apps/static-site/smoke.ts) — The get helper drives checks that compare HEAD length
  and body, revalidate to 304, resume with Range/If-Range, and retain the immutable policy on a
  brotli sidecar.

## Smoke checks

A smoke check is a `node:test` file: each `it` asserts one behaviour with `node:assert/strict`, so a
failure reports every check that failed and the values it compared. A check whose external
prerequisite is missing (Redis, Wrangler) prints why and exits with code `77`, which `check:apps`
records as a skip rather than a pass. The skip applies only when every check that could run passed;
a real failure still exits non-zero.

## Running every example

```bash
pnpm run check:apps                                   # from the repository root
REDIS_URL=redis://127.0.0.1:6379 pnpm run check:apps  # include the Redis-backed checks
```

It type-checks each app, runs its `smoke` task and, where one is declared, its `test` task. In CI a
skip fails the job unless the app is in the `ALLOW_SKIP` list; see
[`apps/README.md`](../apps/README.md).

## Contributing an example

1. Create it under `apps/<name>/` with a private `package.json` declaring `start`, `smoke` and
   `check` scripts and a `tsconfig.json` extending `../../tsconfig.apps.json`, laid out as
   [above](#how-every-example-is-laid-out). A workspace example keeps its members under
   `apps/<name>/apps/*` and its libraries under `apps/<name>/libs/*`, lists both in
   `pnpm-workspace.yaml`, and extends `tsconfig.apps.json` from each member's depth.
2. Make `smoke.ts` assert the behaviour the example exists for, not only that it started.
3. Add it to [`apps/README.md`](../apps/README.md) and to this guide.
4. Run `pnpm run check:apps`, and `pnpm run test:tooling test/apps-layout.test.ts`. The second
   scaffolds projects with this tree's CLI and checks every example against them: the composition
   file and factory, the entry's shutdown handling, the smoke check's test runner, how feature
   folders are named, and how the module index imports and wires them. Where an example cannot
   follow a rule, add it to that test's exceptions with the reason; an exception that stops being
   needed fails the test.

## Next Steps

- [Getting Started](./getting-started.md) - Set up your first application
- [Plugin Architecture](./plugin-architecture.md) - Deep dive into plugins
- [Runtime Deployment](./runtime-deployment.md) - Deploy to production
- [Docker and Kubernetes](./deployment.md) - Containerize and orchestrate an example
