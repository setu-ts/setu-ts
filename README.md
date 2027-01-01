# Setu-TS

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/setu-ts-logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/setu-ts-logo-light.png">
  <img alt="Setu-TS" src="assets/setu-ts-logo-light.png" width="420">
</picture>

**Plugin-first enterprise backend framework built on Hono.**

Enterprise architecture without the weight. Runtime freedom without the chaos.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-supported-green.svg)](https://nodejs.org/)
[![Deno](https://img.shields.io/badge/Deno-supported-green.svg)](https://deno.land/)
[![Bun](https://img.shields.io/badge/Bun-supported-green.svg)](https://bun.sh/)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-supported-green.svg)](https://workers.cloudflare.com/)

</div>

---

> [!IMPORTANT] **Status: `v0.14.1` publishes 55 packages to npm under `@setu-ts`.** Versions
> published before the move to npm remain on JSR, and each new release is mirrored there as well.
>
> <!-- version:history -->
>
> The kernel, the runtime layer, 41 plugins, the three starters, the test utilities, the client SDK,
> and the `setu` CLI are implemented, tested, and documented.
>
> <!-- version:history -->
>
> **Every release from `v0.2.0` on is a normal release rather than a prerelease.** The registry
> points `latest` at the current one, so a bare install resolves, where every `alpha` version had to
> be pinned by hand.
>
> The label changed; the stability promise did not. This is pre-1.0 software — under semver `0.x`
> the public API is not frozen, and a minor can still include an unavoidable breaking change. See
> [Versioning](#versioning) for what each bump commits us to, and
> [docs/known-issues.md](docs/known-issues.md) for what is confirmed and open in the current
> release.

---

## Why This Exists

Building enterprise backends today forces a difficult choice. A minimal, runtime-portable router is
extremely fast but intentionally bare — no DI, no modules, no enterprise patterns. A
decorator-and-DI-first framework brings rich enterprise features but couples the application to
Node.js, requires reflection, and carries a steep learning curve. A lightweight, plugin-oriented
server is fast but lacks enterprise abstractions like repository patterns, CQRS, and multi-tenancy.

Every existing solution forces a compromise: **power vs. portability, features vs. simplicity,
opinion vs. flexibility.**

**Setu-TS resolves this compromise.** It combines:

- ⚡ **Hono's performance** — One of the fastest TypeScript routers available.
- 🌍 **Runtime independence** — Write once, run on Node.js, Deno, Bun, and Cloudflare Workers.
- 🧩 **Plugin-first architecture** — Every capability is a plugin. Start minimal, add what you need,
  replace what you do not like.
- 🏢 **Enterprise capabilities** — Authentication, RBAC, CQRS, domain and integration events,
  multi-tenancy, audit logging, secrets management, and more.
- 🤖 **Direction for coding agents** — Built for applications written with AI coding agents: the CLI
  wires what it installs, a read-only gate checks the wiring, and every project carries a brief of
  verified facts for the agent to read.

Without becoming heavyweight. Without forcing opinions. Without locking you in.

---

## Core Principles

| Principle               | What It Means                                                                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plugin-first**        | Every capability — logging, database, auth, validation — is a plugin. The kernel ships with zero features.                                                                             |
| **Runtime independent** | No package except the runtime plugin uses runtime-specific APIs. Business logic never touches `process.env` or `fs`.                                                                   |
| **Optional DI**         | Dependency injection is a plugin, not a requirement. Use it if you want it; skip it if you do not.                                                                                     |
| **Optional decorators** | Decorators are a plugin, not a requirement. Every feature has a complete programmatic API.                                                                                             |
| **Explicit APIs**       | No magic. No hidden globals. No reflection required. Everything is explicit and inspectable.                                                                                           |
| **Type safety**         | Strict TypeScript throughout. No `any` in public APIs. Full type inference for services, config, and routes.                                                                           |
| **Tree-shakeable**      | Every package uses ES modules and subpath exports. You ship only what you use.                                                                                                         |
| **Production ready**    | Built for scale: graceful shutdown, distributed locking, circuit breakers, audit trails, and observability.                                                                            |
| **Enterprise focused**  | Patterns that large organizations need: multi-tenancy, feature flags, secrets management, CQRS, domain events.                                                                         |
| **Built for agents**    | The framework does work a coding agent would otherwise guess at: commands that wire what they install, a gate that verifies the result, and verified facts shipped with every package. |

---

## Built for Coding Agents

Setu-TS is designed for applications that are built with AI coding agents. An agent has no training
data for a new framework, so it guesses from the frameworks it knows. Setu-TS replaces the guess
with something the agent can read, run and verify.

| What the agent gets             | How                                                                                                                                                                                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A brief of verified facts       | `setu agents` writes `AGENTS.md` from the project's real state: its installed packages, code style, runtime and scripts. `setu agents --check` fails a CI job when the brief is missing or out of date.                                               |
| A card with every package       | Every published library package ships an `AGENT_CARD.md` in its npm tarball: how to add the package, what it provides, and examples that compile.                                                                                                     |
| Commands instead of hand-wiring | `setu add` installs a package at the CLI's own version, so a project's framework packages stay on one version, and registers it. `setu generate` writes code that is already registered. Where the CLI cannot safely edit, it prints the exact lines. |
| A gate that checks the result   | `setu check` reads the project without starting it and reports anything that is not wired, each finding under a stable id. Every generated project runs it from its `check` script.                                                                   |
| A preview and a clear outcome   | Commands that write, such as `new`, `add` and `generate`, accept `--dry-run`, and every command exits with a documented code: success, runtime error, usage error or cancelled.                                                                       |
| Operations as commands          | A workspace's shared broker, a member's RPC style, image builds and Kubernetes deployment are CLI commands, not files the agent has to write.                                                                                                         |

The same design serves people: what an agent can verify, a reviewer can verify too.

Setu-TS also has plugins for applications that are themselves agents: routes exposed as MCP tools,
durable agent runs, vector search and usage quotas. Those are features of your application. This
section is about how the application gets built.

---

## Features

> **Status legend:** ✅ Implemented — shipped, tested, and documented · 📋 Designed — specified in
> the roadmap, not yet built · 🚧 Planned — future design work.

Every ✅ row is a package in this repository with 90%+ test coverage on branch, function, and line.

### Core

| Feature             | Status | Package              | Description                                           |
| ------------------- | ------ | -------------------- | ----------------------------------------------------- |
| Plugin system       | ✅     | `kernel`             | Capability-token-based plugin architecture            |
| Middleware pipeline | ✅     | `kernel`             | Ordered middleware with priority bands                |
| Routing             | ✅     | `kernel`             | Hono `TrieRouter` under the framework's own pipeline  |
| Runtime abstraction | ✅     | `runtime`            | Node.js, Deno, Bun, Cloudflare Workers with detection |
| Streaming responses | ✅     | `kernel` + `runtime` | `IResponse.stream()` with request `AbortSignal`       |
| Exceptions          | ✅     | `exceptions`         | Error hierarchy, RFC 9457 Problem Details, handler    |
| Testing             | ✅     | `testing`            | Test app factory, mock plugins, request injection     |

### Request path

| Feature        | Status | Package                | Description                                                                      |
| -------------- | ------ | ---------------------- | -------------------------------------------------------------------------------- |
| Logging        | ✅     | `logger-plugin`        | Console, pino, noop; request/response middleware                                 |
| Configuration  | ✅     | `config-plugin`        | Env loading, variable expansion, schema validation                               |
| Validation     | ✅     | `validation-plugin`    | Zod-based, with RFC 9457 / compatibility / default error shapes                  |
| HTTP security  | ✅     | `http-security-plugin` | CORS, security headers, CSRF, request size, IP rules                             |
| Authentication | ✅     | `auth-plugin`          | JWT (HS256/RS256 via Web Crypto), API keys, local, refresh tokens, rate limiting |
| Authorization  | ✅     | `auth-plugin`          | RBAC with transitive role hierarchy and permission guards                        |
| GraphQL        | ✅     | `graphql-plugin`       | Schema-first and code-first, GraphQL-over-HTTP, depth limit, GraphiQL            |

### Data

| Feature       | Status | Package                | Description                                                                                           |
| ------------- | ------ | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| Database      | ✅     | `database-plugin`      | Memory, Prisma, Drizzle, MongoDB, DynamoDB, Cosmos DB, Bigtable — repository pattern and Unit of Work |
| Caching       | ✅     | `cache-plugin`         | Memory (LRU), Redis, noop; transparent response caching                                               |
| Storage       | ✅     | `storage-plugin`       | S3, B2, GCS, Azure Blob, local, memory; upload middleware                                             |
| Multi-tenancy | ✅     | `multi-tenancy-plugin` | Subdomain/header/path/JWT resolution; column isolation, schema/database strategies for a custom store |

### Messaging and background work

| Feature     | Status | Package              | Description                                                                                         |
| ----------- | ------ | -------------------- | --------------------------------------------------------------------------------------------------- |
| Events      | ✅     | `events-plugin`      | In-process domain event bus                                                                         |
| CQRS        | ✅     | `cqrs-plugin`        | Command and query buses with pipeline behaviors                                                     |
| Messaging   | ✅     | `messaging-plugin`   | Memory, Redis Streams, RabbitMQ, NATS, Kafka, GCP Pub/Sub, Azure Service Bus, custom; request-reply |
| Queue       | ✅     | `queue-plugin`       | Background jobs over memory, Redis, RabbitMQ, SQS; SNS fan-out; retries, cron                       |
| Scheduler   | ✅     | `scheduler-plugin`   | Cron, interval, delayed jobs with distributed locking                                               |
| Worker pool | ✅     | `worker-pool-plugin` | CPU-bound work on real worker threads, off the event loop                                           |

### Service-to-service

| Feature           | Status | Package                    | Description                                                               |
| ----------------- | ------ | -------------------------- | ------------------------------------------------------------------------- |
| Service discovery | ✅     | `service-discovery-plugin` | Static, Consul, Kubernetes, DNS-SRV; balancing, watch, ejection           |
| gRPC              | ✅     | `grpc-plugin`              | Co-serve gRPC, Connect, and gRPC-Web on one port, and call other services |
| Cloudflare        | ✅     | `cloudflare-plugin`        | Worker bindings; KV cache, R2 storage, D1, Queues, messaging, KV sessions |
| Static files      | ✅     | `static-plugin`            | ETag, Range, precompressed sidecars, SPA fallback, streaming              |

### Real-time and rendering

| Feature               | Status | Package                     | Description                                                                        |
| --------------------- | ------ | --------------------------- | ---------------------------------------------------------------------------------- |
| Server-Sent Events    | ✅     | `sse-plugin`                | One-way streaming, named channels, heartbeat, `Last-Event-ID`                      |
| WebSocket             | ✅     | `websocket-plugin`          | Full-duplex on all four runtimes; rooms, heartbeat, limits                         |
| Cross-replica fan-out | ✅     | `realtime-backplane-plugin` | Rooms and channels reach clients on other replicas                                 |
| React SSR             | ✅     | `react-router-plugin`       | React Router v8 framework mode with file-based routing                             |
| Server-rendered views | ✅     | `view-plugin`               | `@Render` + `renderView` over hono-jsx / hono-html engines                         |
| Localization          | ✅     | `localization-plugin`       | Message catalogues, request locale resolution, a formatter shared with the browser |

### Operations

| Feature       | Status | Package              | Description                                                                                     |
| ------------- | ------ | -------------------- | ----------------------------------------------------------------------------------------------- |
| Health checks | ✅     | `health-plugin`      | `/health`, `/live`, `/ready` with pluggable indicators                                          |
| Metrics       | ✅     | `metrics-plugin`     | Prometheus counters, gauges, histograms, summaries                                              |
| Telemetry     | ✅     | `telemetry-plugin`   | OpenTelemetry tracing, W3C propagation, auto-instrumentation                                    |
| OpenAPI       | ✅     | `openapi-plugin`     | OpenAPI 3.1 from routes, Zod transform, Swagger UI                                              |
| Audit logging | ✅     | `audit-plugin`       | Immutable trail over memory, log, database, file, or your own store                             |
| Resilience    | ✅     | `resilience-plugin`  | Circuit breaker, retry, timeout, bulkhead                                                       |
| Idempotency   | ✅     | `idempotency-plugin` | Answers a repeat of completed work from its record or skips it (memory, Redis, Durable Objects) |
| Secrets       | ✅     | `secrets-plugin`     | Env, AWS KMS, GCP Secret Manager, Azure Key Vault, Vault                                        |

### Delivery and ergonomics

| Feature              | Status | Package                | Description                                                     |
| -------------------- | ------ | ---------------------- | --------------------------------------------------------------- |
| Mail                 | ✅     | `mail-plugin`          | Log, SMTP, SES, SendGrid with a template engine                 |
| Notifications        | ✅     | `notification-plugin`  | Email, SMS, push, Slack over one HTTP seam                      |
| Feature flags        | ✅     | `feature-flags-plugin` | Percentage rollout, user targeting, pluggable providers         |
| Dependency injection | ✅     | `di-plugin`            | **Optional.** Singleton/scoped/transient, constructor injection |
| Decorators           | ✅     | `decorator-plugin`     | **Optional.** Decorator-based, no `reflect-metadata`            |

### Tooling

| Feature         | Status | Package                                                      | Description                                                                                                        |
| --------------- | ------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| CLI             | ✅     | `cli`                                                        | `setu` — project scaffolding and plugin-aware code generation                                                      |
| Agent briefs    | ✅     | `cli`                                                        | `setu agents` — an `AGENTS.md` brief generated from the project, beside an agent card in every library package     |
| Wiring gate     | ✅     | `cli`                                                        | `setu check` — a read-only check that everything generated or added is registered                                  |
| Client SDK      | ✅     | `sdk`                                                        | HTTP client with retry, circuit breaker, OpenAPI codegen                                                           |
| Test utilities  | ✅     | `testing`                                                    | `createTestApp`, mock plugins/registry, fixtures, stream reads                                                     |
| Starter bundles | ✅     | `rest-starter`, `microservice-starter`, `full-stack-starter` | `createRestApp`, `createMicroserviceApp`, `createFullStackApp` — pre-wired plugin sets with per-plugin option arms |

---

## Installation

```bash
# Node (pnpm add / yarn add work the same way)
npm install @setu-ts/kernel@^0.14.1 @setu-ts/runtime@^0.14.1

# Bun
bun add @setu-ts/kernel@^0.14.1 @setu-ts/runtime@^0.14.1

# Deno
deno add npm:@setu-ts/kernel@^0.14.1 npm:@setu-ts/runtime@^0.14.1
```

**The `@^0.14.1` is recommended, not required.** npm points `latest` at the current release, so a
bare `npm install @setu-ts/kernel` resolves without a version. Pin anyway if you would rather meet
the next breaking release as a deliberate upgrade than as a surprise — see
[Versioning](#versioning). Releases before the move to npm are on JSR only; see the
[upgrading guide](docs/upgrading.md) to move an existing project to npm. New releases are mirrored
to JSR as well — see [Installation](docs/getting-started.md#also-on-jsr).

<!-- version:history -->

Every release up to `v0.1.0-alpha.10` was a prerelease, which JSR never tags as `latest`, so a bare
install failed outright on those.

If you install within 24 hours of a release, Deno's supply-chain policy also refuses versions
younger than a day. Pass `--min-dep-age 0` to override it, or wait it out.

### The CLI

```bash
npx @setu-ts/cli new my-app --template rest      # or: npm create @setu-ts my-app -- --template rest
cd my-app && npm install && npm start
```

`setu` is a Node program on npm; `npm install --global @setu-ts/cli` puts it on your `PATH`. Node is
the default target — `--runtime deno`, `bun` or `cloudflare-workers` scaffolds the others, each
installing the framework from npm with its own package manager.

<!-- version:history -->

All 55 workspace members ship as one release train: the core (`common`, `kernel`, `runtime`,
`exceptions`, `testing`), every plugin in the tables above, the three starters, the `sdk`, the `cli`
and `create` — on npm from `v0.9.0`, which publishes `localization-plugin`, `idempotency-plugin` and
`create` for the first time. Earlier releases were published on JSR.

Every plugin is a separate package — add only what you use. Heavy dependencies (Prisma, ioredis,
nodemailer, the OpenTelemetry SDK, …) are never hard dependencies: each is injected through plugin
options or imported lazily, so an application pays only for the capabilities it configures.

---

## Versioning

Setu-TS is pre-1.0. After `0.15.0`, a **minor** (`0.15` → `0.16`) carries a breaking change only
when a fix or a community request needs one, and a **patch** carries fixes and additions only. The
full policy, including the 1.0 freeze, is [docs/versioning.md](docs/versioning.md).

## Quick Example

A small application — the kernel, a runtime, and a logger. Add the logger to the two packages
installed above (`npm install @setu-ts/logger-plugin@^0.14.1`), save this as `main.ts`:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '@setu-ts/logger-plugin';

const app = createApplication({
  plugins: [RuntimePlugin(), LoggerPlugin({ level: 'info' })],
});

app.router.get('/', (ctx) => {
  return ctx.response.json({ message: 'Hello, World!' });
});

await app.start({ port: 3000 });
```

and run it with `deno run --allow-net --allow-env main.ts` (`--allow-env` because the runtime plugin
reads the process environment).

No decorators. No DI. No modules. Just a router, a runtime, and a logger.

Add capabilities as you need them:

```typescript
import { createRuntimeServices } from '@setu-ts/runtime';
import { ConfigPlugin, loadConfig } from '@setu-ts/config-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { AuthPlugin } from '@setu-ts/auth-plugin';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';

// Plugin options are built before any plugin registers, so a value a plugin
// needs at construction comes from configuration loaded first. The same
// snapshot is then registered, so handlers read exactly these values.
const config = await loadConfig(createRuntimeServices(), { validationSchema: AppConfigSchema });

app.register(ConfigPlugin({ instance: config }));
app.register(ValidationPlugin());
// A Prisma v7 client is generated into an application-owned output path and
// needs a driver adapter, so the application constructs it and injects it.
app.register(DatabasePlugin({ type: 'prisma', options: { prismaClient } }));
// Secrets come from configuration, never process.env (runtime independence).
app.register(AuthPlugin({ jwt: { secret: config.getOrThrow<string>('JWT_SECRET') } }));
app.register(OpenApiPlugin({ title: 'My API', version: '1.0.0' }));
```

---

## Why Plugin-First?

Traditional frameworks grow forever. Every feature is baked into the core, and the core becomes a
monolith.

```mermaid
graph LR
    subgraph Traditional Framework
        TC[Core] --> TF1[Auth]
        TC --> TF2[Database]
        TC --> TF3[Validation]
        TC --> TF4[Logging]
        TC --> TF5[...everything]
        TC --> TF6[Forever growing]
    end
```

Plugin-first frameworks stay small. The kernel only orchestrates plugins. Capabilities are
composable and replaceable.

```mermaid
graph TB
    subgraph Plugin-First Framework
        K[Small Kernel] --> PR[Plugin Registry]
        PR --> P1[Logger Plugin]
        PR --> P2[Database Plugin]
        PR --> P3[Auth Plugin]
        PR --> P4[Validation Plugin]
        PR --> P5[Your Custom Plugin]
        PR --> P6[Any Plugin]
    end
```

| Traditional                         | Plugin-First                              |
| ----------------------------------- | ----------------------------------------- |
| Core grows with every feature       | Kernel stays small and stable             |
| All features are bundled            | Include only what you use                 |
| Swapping a feature requires forking | Replace any plugin via capability tokens  |
| Heavy startup cost                  | Lazy initialization, pay for what you use |
| Hard to test in isolation           | Each plugin is independently testable     |

---

## Repository Structure

<!-- version:history -->

A pnpm workspace. Every package is published independently to npm; releases before `v0.9.0` were
published to JSR, and new releases are mirrored there as well.

<!-- version:history -->

```
setu-ts/
├── packages/              # 55 workspace members, on npm (and mirrored to JSR)
│   ├── common/            # Shared contracts, capability tokens (no dependencies)
│   ├── kernel/            # Plugin kernel, middleware pipeline, router
│   ├── runtime/           # Runtime services and HTTP adapters (Node, Deno, Bun, Workers)
│   ├── exceptions/        # Exception factories and error-handler middleware
│   ├── testing/           # Test utilities
│   ├── *-plugin/          # Capability plugins
│   ├── cli/               # CLI tool — `setu`, project scaffolding and code generation
│   ├── sdk/               # Client SDK — HTTP client, interceptors, resilience, OpenAPI codegen
│   └── starters/          # Plugin bundles — REST, microservice, full-stack starters
├── scripts/               # Coverage, plan linting, npm release tooling
├── docs/                  # Operator guides (releasing, telemetry fan-out, …)
├── docker/                # Docker and OpenTelemetry Collector configurations
├── k8s/                   # Helm chart and the manifests it renders
├── plans/                 # One plan per milestone, archived on completion
├── apps/                  # Runnable example applications, one concept each (docs/examples.md)
├── ARCHITECTURE.md        # Technical architecture guide
├── PUBLIC_API.md          # Public API contract
├── AI_GUIDELINES.md       # Engineering guidelines
├── CHANGELOG.md           # Release notes
└── README.md              # This file
```

**Dependency rule:** no plugin imports another plugin. Plugins communicate only through capability
tokens resolved from the service registry (`ctx.services.get<T>(CAPABILITIES.X)`), so any plugin can
be replaced without touching the others.

---

## Documentation

| Document                                         | Audience                | Purpose                                                                  |
| ------------------------------------------------ | ----------------------- | ------------------------------------------------------------------------ |
| [**docs/README.md**](docs/README.md)             | All users               | Documentation hub — navigation and guide index                           |
| [**ARCHITECTURE.md**](ARCHITECTURE.md)           | Framework contributors  | How the framework works internally and why it was designed this way      |
| [**PUBLIC_API.md**](PUBLIC_API.md)               | Application developers  | How to use the framework — complete examples for every plugin            |
| [**AI_GUIDELINES.md**](AI_GUIDELINES.md)         | All contributors        | Permanent engineering rules — TypeScript, testing, security, performance |
| **ROADMAP.md** (`develop` only)                  | Implementation tracking | Milestone-by-milestone implementation roadmap with package details       |
| [**CHANGELOG.md**](CHANGELOG.md)                 | Everyone                | What each release contains                                               |
| [**docs/known-issues.md**](docs/known-issues.md) | Everyone                | What is confirmed and open in the current release, and the way out       |
| [**docs/releasing.md**](docs/releasing.md)       | Maintainers             | npm release runbook — setup, trust, and the per-release sequence         |

Each package also carries its own README with options, semantics, and a worked example.

**Start here:**

- New to the framework? Read the [Getting Started guide](docs/getting-started.md), follow
  [Build your first app](docs/tutorial.md), or see **PUBLIC_API.md** for usage examples.
- Need help, want to share beta feedback, or have an idea? Visit
  [GitHub Discussions](https://github.com/setu-ts/setu-ts/discussions).
- Found a reproducible problem?
  [Open a bug report](https://github.com/setu-ts/setu-ts/issues/new?template=bug-report.yml).
- Want to contribute? Read [CONTRIBUTING.md](CONTRIBUTING.md).
- Want to understand the plan? Read **ROADMAP.md** on the `develop` branch.

---

## Contributing

Anyone can open an issue or start a discussion. Share bugs, feedback, ideas, and proposed patches
there. Only repository collaborators can open pull requests. A maintainer makes accepted changes on
a repository branch. See [CONTRIBUTING.md](CONTRIBUTING.md) for where to post.

Please report security concerns privately through [SECURITY.md](SECURITY.md), and follow the
[Code of Conduct](CODE_OF_CONDUCT.md) in every project space.

---

## Long-Term Vision

The goal is straightforward:

**Become the most practical enterprise backend framework for TypeScript.**

Practical means:

- **Runtime freedom** — Applications written today on Node.js should run on Deno or Bun tomorrow
  without code changes. Node, Deno, Bun, and Cloudflare Workers are all supported today. Deno
  applications can be shipped as standalone binaries via `deno compile`.
- **Enterprise scale** — The framework should support large-scale production systems with
  multi-tenancy, distributed tracing, audit trails, and resilience patterns.
- **Plugin ecosystem** — The framework should foster an ecosystem where the community can build and
  share plugins. Any capability should be replaceable by a community plugin.
- **Gradual adoption** — Developers should be able to start with just a router and add capabilities
  incrementally. No steep learning curve. No all-or-nothing commitment.
- **Maintainability over cleverness** — The codebase should be readable, testable, and maintainable
  for years. No magic. No hidden globals. No clever tricks that sacrifice clarity.
- **Built with agents** — A coding agent should be able to build, change and verify a Setu-TS
  application from the framework's own commands, briefs and checks, without guessing.

This is a framework designed to be adopted incrementally, extended safely, and trusted in
production.

---

## License

[MIT](LICENSE) © Setu-TS Contributors

---

<div align="center">

**[Documentation Hub](docs/README.md)** · **[Architecture](ARCHITECTURE.md)** ·
**[Public API](PUBLIC_API.md)** · **[Guidelines](AI_GUIDELINES.md)**

</div>
