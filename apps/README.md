# Setu-TS examples

Each directory is a member of the pnpm workspace (`pnpm-workspace.yaml` lists `apps/*`) with a
private `package.json`: `@setu-ts/*` as `workspace:^` dependencies, `smoke` scripts that run through
`tsx`, and a generated `tsconfig.json` extending `../../tsconfig.apps.json`. `tsx` applies that
config's `paths`, so framework imports run HEAD source. Most `start` scripts run through `tsx` too;
`ai-chat`, `durable-agent`, `full-stack`, `mcp-tools` and `semantic-search` keep the scaffold's
`build` and a `start` that runs the built `dist/main.js`, with `start:dev` running source through
`tsx`. Their `build` bundles against the framework packages' compiled output, so a fresh clone runs
`pnpm exec tsc -b` once first. The full-stack `smoke` builds its frontend first. Run an example's
`smoke` script to verify the claim below. Examples use the structure the CLI writes for their
artifacts: `setu.config.ts`, `main.ts`, and CLI-owned module, plugin or CQRS barrels where those
seams are used. Module compositions call `registerModules(app.router, app.services)`; class-based
ones also pass `MODULES` to DecoratorPlugin, and custom plugins register through
`GENERATED_PLUGINS`, except where a plugin takes options and the example's composition registers it
by hand. `setu sync` regenerates those files and `setu check` checks their wiring. No example adds
an empty barrel for an unused artifact family.

The [examples guide](../docs/examples.md#how-every-example-is-laid-out) explains the layouts:
single-route examples need no modules; GraphQL and gRPC keep their transport-specific files inside
modules with generated indexes; worker-pool tasks have no CLI schematic; `microservices`
deliberately keeps two factories under `src/service-a/` and `src/service-b/`. The layout gate in
`test/apps-layout.test.ts` compares the examples with projects generated from this checkout.

M37 kept the examples out of the Deno workspace so an application-only npm dependency could never
reach a published package's graph. They are members of the pnpm workspace because a published
package's dependency graph is defined by its own `package.json`, which no app touches, and the root
lockfile is not published. M37's reason was a resolution property of the Deno workspace that pnpm
does not have.

| Example                                                        | What its smoke check proves                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`minimal`](./minimal)                                         | Kernel + runtime serve one `200` route.                                                                                                                                                                                                                                                                                |
| [`rest-api`](./rest-api)                                       | Authenticated CRUD reads a written todo back; `Location` uses a named route, `Accept` negotiation serves JSON or CSV and refuses the rest with 406, a declared response schema strips an undeclared field, and OpenAPI describes it.                                                                                   |
| [`rest-api-decorators`](./rest-api-decorators)                 | The rest-api smoke, unchanged, against the class-based twin: `@Controller`, `@UseGuards`, `@ValidateBody`, `@RouteName`.                                                                                                                                                                                               |
| [`accounts`](./accounts)                                       | Password sign-in with remember-me, mailed reset and verify links, signed file links, a refresh family a reset revokes, suppressed mail with lifecycle events, and a verified audit trail.                                                                                                                              |
| [`worker-pool`](./worker-pool)                                 | CPU work leaves timers running; modules share one worker fairly; SAB writes are visible; a transferred buffer arrives detached.                                                                                                                                                                                        |
| [`background-jobs`](./background-jobs)                         | A streamed upload becomes a prioritised, timeout- and rate-limited queue job with progress and a result; its completion fans out into a digest batch, a delayed reminder and an inbox notification.                                                                                                                    |
| [`cqrs`](./cqrs)                                               | A command mutation is observable through a separate query bus.                                                                                                                                                                                                                                                         |
| [`cqrs-decorators`](./cqrs-decorators)                         | The cqrs smoke, unchanged, against the class-based twin: `@CommandHandler`, `@QueryHandler`.                                                                                                                                                                                                                           |
| [`multi-tenant`](./multi-tenant)                               | A write under one tenant is invisible to another, and each tenant reads its own database through `DatabasePerTenant`.                                                                                                                                                                                                  |
| [`mcp-tools`](./mcp-tools)                                     | MCP scopes, schemas, idempotent retries, validation, rate limits, Origin checks and archive quotas.                                                                                                                                                                                                                    |
| [`semantic-search`](./semantic-search)                         | Background indexing, tenant-scoped search, re-ingest replacement and refused filters.                                                                                                                                                                                                                                  |
| [`durable-agent`](./durable-agent)                             | An agent run that survives reloads and restarts, a refund approval, and a refund written once.                                                                                                                                                                                                                         |
| [`data-retention`](./data-retention)                           | A nightly purge in Berlin's time zone: expired records deleted with their files, held records kept.                                                                                                                                                                                                                    |
| [`webhooks`](./webhooks)                                       | Standard Webhooks end to end: delivered over a trusted origin, refused for an untrusted one, rotation verifies, redelivery de-duplicates.                                                                                                                                                                              |
| [`ai-chat`](./ai-chat)                                         | AI SDK streams, trusted tools, quotas, usage delivery, fallback and OTLP content controls.                                                                                                                                                                                                                             |
| [`microservices`](./microservices)                             | Service A discovers and calls B, plus brokered request/reply.                                                                                                                                                                                                                                                          |
| [`di-decorators`](./di-decorators)                             | A decorated route uses `@Inject`; scopes distinguish lifetimes; `@Cacheable` with a stale window, `@CacheEvict` and `@Transactional` run over a custom cache store and the memory database.                                                                                                                            |
| [`database`](./database)                                       | Repository writes read back, updates persist, and transactions roll back — even a nested failure the outer work caught; a before-hook refuses a locked note, write stamps hold, and the audit trail verifies.                                                                                                          |
| [`plugin-development`](./plugin-development)                   | A custom plugin registers and resolves a capability from a route.                                                                                                                                                                                                                                                      |
| [`compiled-binary`](./compiled-binary)                         | A Node single executable serves `/health`.                                                                                                                                                                                                                                                                             |
| [`graphql-demo`](./graphql-demo)                               | The adopted GraphQL example answers a basic operation.                                                                                                                                                                                                                                                                 |
| [`grpc`](./grpc)                                               | A descriptor-backed Connect RPC and HTTP route share one application, the service declared with `@GrpcService`/`@GrpcMethod`.                                                                                                                                                                                          |
| [`grpc-workspace`](./grpc-workspace)                           | Two workspace members as separate processes: orders quotes through billing over gRPC, with 400 and 503 paths. The members' `test` task proves the telemetry: region baggage crosses and `secret` does not, billing gets a sampled `traceparent`, and `/metrics` carries a `trace_id` exemplar only for sampled traces. |
| [`cloudflare`](./cloudflare)                                   | Worker bindings wire KV and cron (requires Wrangler).                                                                                                                                                                                                                                                                  |
| [`realtime`](./realtime)                                       | A publish on A reaches B's SSE client through Redis (requires Redis).                                                                                                                                                                                                                                                  |
| [`realtime-clients`](./realtime-clients)                       | SDK SSE resume/auth and WebSocket keep-alive on a real server; a `chat.send` event is acknowledged and the SDK's `request` resolves with its reply.                                                                                                                                                                    |
| [`realtime-clients-decorators`](./realtime-clients-decorators) | The realtime-clients smoke, unchanged, against the class-based twin: `@Gateway`, `@OnMessage`, `@OnOpen`.                                                                                                                                                                                                              |
| [`full-stack`](./full-stack)                                   | A request-bound kernel module serves database rows to an SSR page and API.                                                                                                                                                                                                                                             |
| [`static-site`](./static-site)                                 | Static file serving with caching, ETags, and range requests.                                                                                                                                                                                                                                                           |

See the [examples guide](../docs/examples.md) for learning paths and more details.

The root `pnpm run check:apps` gate type-checks every app and runs each smoke script. When a smoke
script exits with code 77, the gate records it as a skip and prints a warning. In CI, the gate reads
the `ALLOW_SKIP` environment variable (a comma-separated list of application names) and treats a
skip for any app **not** listed there as a failure — so a newly added example whose backend CI does
not provide must be added to `ALLOW_SKIP` or it fails the gate. Locally, `ALLOW_SKIP` is unset by
default, so every skip remains a warning and the gate does not block.

`full-stack` is the one example that builds something before it can prove anything: its `smoke`
script runs the real React Router / Vite frontend build first, and costs a few seconds, so the
example is deliberately **not** in `ALLOW_SKIP`, and `test/apps-gate.test.ts` asserts that it never
becomes so.

`realtime-clients` drives the SDK from Node, Bun, and workerd. CI provisions Node and Bun; the
example is deliberately absent from `ALLOW_SKIP`.
