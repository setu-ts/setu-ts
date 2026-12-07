# Setu-TS — AI Engineering Guidelines

> **This document is the permanent engineering handbook for the Setu-TS framework.** Every rule in
> this document is mandatory and applies to all future coding sessions. These rules exist to ensure
> the framework remains production-quality, maintainable, and trustworthy for thousands of
> developers.

---

## Table of Contents

1. [Core Principles](#1-core-principles)
2. [Architecture Rules](#2-architecture-rules)
3. [Plugin Rules](#3-plugin-rules)
4. [Runtime Independence Rules](#4-runtime-independence-rules)
5. [TypeScript Rules](#5-typescript-rules)
6. [Testing Rules](#6-testing-rules)
7. [Documentation Rules](#7-documentation-rules)
8. [Milestone Rules](#8-milestone-rules)
9. [Backward Compatibility Rules](#9-backward-compatibility-rules)
10. [Public API Rules](#10-public-api-rules)
11. [Code Quality Rules](#11-code-quality-rules)
12. [Dependency Rules](#12-dependency-rules)
13. [Security Rules](#13-security-rules)
14. [Performance Rules](#14-performance-rules)
15. [Git and Commit Rules](#15-git-and-commit-rules)
16. [Review and Approval Rules](#16-review-and-approval-rules)
17. [Violation Handling](#17-violation-handling)
18. [Appendix: Quick Reference](#appendix-quick-reference)

---

## 1. Core Principles

These principles are the foundation of every decision in this codebase.

### 1.1 SOLID

Every package, plugin, module, and class must adhere to SOLID principles:

- **Single Responsibility** — Each class or function has one reason to change.
- **Open/Closed** — Extend behavior through composition and plugins, not modification.
- **Liskov Substitution** — Any implementation of an interface must be substitutable.
- **Interface Segregation** — No consumer depends on methods it does not use.
- **Dependency Inversion** — Depend on interfaces from `@setu-ts/common`, never on concrete
  implementations.

### 1.2 Clean Architecture

Dependency direction must always point inward:

```
Framework Code → Application Code → Domain Code
     ↑                                      ↑
     └────── depends on interfaces only ─────┘
```

- Controllers depend on services.
- Services depend on repository interfaces or abstractions.
- Repositories depend on adapter interfaces.
- Framework code never depends on application code.
- Application code never depends on runtime-specific implementations.

### 1.3 Hexagonal Architecture

The framework follows hexagonal (ports and adapters) architecture:

- **Ports** — Interfaces defined in `@setu-ts/common`.
- **Adapters** — Implementations provided by plugins (e.g., `PrismaAdapter`, `RedisStore`).
- **Application Core** — Business logic depends only on ports, never on adapters.

### 1.4 Composition Over Inheritance

- Prefer composition over inheritance in all cases.
- Use factory functions instead of class hierarchies for exception types.
- Use plugin composition instead of module inheritance.
- Use capability tokens instead of abstract base classes for cross-plugin communication.

### 1.5 Adapters Over Implementations

- Every external dependency (database, cache, message broker, storage, mail) must have an adapter
  interface.
- Concrete implementations are provided by plugins, not hardcoded in core.
- Applications depend on adapter interfaces, never on concrete adapters.

### 1.6 Interfaces Over Concrete Types

- All public APIs must expose interfaces, not concrete classes.
- Concrete classes are internal implementation details.
- Service resolution uses capability tokens (strings), not class references.
- No public API returns or accepts a concrete class when an interface exists.

### 1.7 Built for Coding Agents

Setu-TS is purpose-built for applications written with AI coding agents (ARCHITECTURE.md §1, "Why It
Is Built for Coding Agents"). When working on the framework:

- **Judge a responsibility by what it gives an agent.** A command, a check or a shipped fact that
  replaces a guess belongs in the framework, even where a framework for hand-written code would
  leave it to the application. Do not propose removing one because other frameworks lack it.
- **Everything the framework says must be true.** An agent acts on CLI output, generated comments,
  README sections the CLI writes, agent cards, briefs and `setu check` results exactly as written. A
  false statement in any of them is a defect, and a test asserts the text against the behaviour
  (§7).
- **A CLI change keeps the result checkable.** A new or changed command keeps `--dry-run` accurate,
  uses the documented exit codes, and leaves a project that passes `setu check`.
- **A package's agent card changes with its API.** An option or export the card names must exist.

---

## 2. Architecture Rules

### 2.1 Package Boundaries

- Each package must have a single, well-defined responsibility.
- Packages communicate via their public API (`src/index.ts`) only.
- No package imports from another package's internal modules.
- Circular dependencies between packages are forbidden.
- The `@setu-ts/common` package contains only types, interfaces, constants (e.g., `CAPABILITIES`),
  and pure zero-dependency type utilities (e.g., `ok()`, `some()`) — no runtime behavior beyond
  those, and zero dependencies.
- The one exception is a dependency-free helper that two or more plugins need and none may import
  from another (`contentTypeFor`, `sendStaticFile`, `cspNonceOf`, `createFieldKeyring`): it lives in
  `common`, so every consumer reads one implementation. It still uses no runtime-specific API; a
  runtime facility arrives as a parameter (`createFieldKeyring(subtle, …)`).

### 2.2 Dependency Direction

```
common ← kernel ← all plugins
common ← all plugins
```

- `common` depends on nothing.
- `kernel` depends on `common` only.
- All plugins depend on `common` and optionally `kernel`.
- No plugin depends on another plugin at runtime.
- Plugins communicate via capability tokens resolved through the `ServiceRegistry`.

### 2.3 Layered Architecture

Every plugin must follow this internal structure:

```
plugin-package/
├── src/
│   ├── plugin.ts          # Plugin entry point (register function)
│   ├── services/          # Service implementations
│   ├── interfaces/        # Plugin-specific interfaces (public)
│   ├── adapters/          # External dependency adapters
│   ├── middleware/        # Middleware provided by this plugin
│   └── index.ts           # Public API barrel export
└── test/
    ├── unit/
    ├── integration/
    └── e2e/
```

### 2.4 No God Packages

- No package may contain more than one major capability.
- If a package grows beyond a single capability, split it.
- The `kernel` package contains only: plugin registry, service registry, middleware pipeline,
  router, and application lifecycle.

---

## 3. Plugin Rules

### 3.1 Everything Is a Plugin

- Every framework capability must be implemented as a plugin.
- The kernel ships with zero built-in features beyond plugin orchestration.
- Even DI, decorators, and logging are optional plugins.

### 3.2 Plugin Contract

Every plugin must implement the `IPlugin` interface from `@setu-ts/common`:

```typescript
interface IPlugin {
  name: string;
  version: string;
  dependencies?: string[];
  optionalDependencies?: string[];
  provides?: string[];
  consumes?: string[];
  priority?: number;
  register(ctx: IPluginContext): void | Promise<void>;
}
```

### 3.3 Plugin Independence

- A plugin must never import from another plugin's internal modules.
- A plugin accesses other plugins' capabilities only via `ctx.services.get(CAPABILITIES.X)`.
- A plugin must function correctly when optional dependencies are absent.
- A plugin must declare all required dependencies in `dependencies[]`.

### 3.4 Plugin Replaceability

- Any plugin must be replaceable by a custom implementation without modifying application code.
- Plugins register services with capability tokens, not with concrete types.
- A replacement plugin registers the same capability token with `override: true`.

### 3.5 Plugin Extension Points

Every plugin must expose extension points:

| Extension Point               | How                           |
| ----------------------------- | ----------------------------- |
| Custom service implementation | Override the capability token |
| Custom middleware             | `ctx.middleware.add()`        |
| Custom routes                 | `ctx.router`                  |
| Custom health checks          | `ctx.health.register()`       |
| Custom metrics                | `ctx.metrics.register()`      |
| Custom CLI commands           | `ctx.cli.register()`          |
| Custom OpenAPI contributions  | `ctx.openapi`                 |
| Custom lifecycle hooks        | `ctx.lifecycle`               |
| Custom decorators             | `ctx.decorators.register()`   |
| Custom environment validation | `ctx.environment.validate()`  |

### 3.6 Plugin Naming

- Plugin names must be lowercase kebab-case: `my-plugin`.
- Package names must be `@setu-ts/[name]-plugin` for capability plugins.
- The `name` field in the `Plugin` interface must match the package name without the scope.

### 3.7 Plugin Versioning

- Plugins follow semantic versioning.
- A plugin's `version` field must match the `version` in its member `package.json`.
- Breaking changes to a plugin's public API require a major version bump.

---

## 4. Runtime Independence Rules

### 4.1 No Runtime-Specific APIs in Core

- The `kernel` and `common` packages must never import from `node:`, `deno:`, or `bun:` modules.
- No use of `process`, `Deno`, `Bun`, or `globalThis` in core packages.
- All runtime-specific operations must go through `IRuntimeServices` from the `RuntimePlugin`.

### 4.2 Runtime Services Abstraction

All runtime-specific operations must be abstracted:

| Operation             | Forbidden                      | Required                |
| --------------------- | ------------------------------ | ----------------------- |
| UUID generation       | `crypto.randomUUID()` directly | `runtime.uuid()`        |
| Random bytes          | `crypto.randomBytes()`         | `runtime.randomBytes()` |
| Timers                | `setTimeout()` directly        | `runtime.setTimeout()`  |
| High-resolution time  | `process.hrtime()`             | `runtime.hrtime()`      |
| Environment variables | `process.env`                  | `runtime.env`           |
| File system           | `fs` module                    | `runtime.fs`            |
| Platform detection    | `process.platform`             | `runtime.platform()`    |

### 4.3 HTTP Adapter Abstraction

- No plugin may directly create an HTTP server.
- HTTP server creation is delegated to the `RuntimePlugin`'s HTTP adapter.
- Request and response objects are abstracted via `IRequest` and `IResponse` interfaces.

### 4.4 No RxJS or Node-Only Libraries

- Do not use RxJS, Node streams, or any Node.js-only library in core or plugins.
- Use native `Promise`, `AsyncIterable`, or `AsyncGenerator` for async operations.
- If a library is Node-only, wrap it in a runtime adapter.

### 4.5 Cross-Runtime Testing

- CI runs every package test suite on Node 24 with Vitest and per-file V8 coverage thresholds.
- Deno-only runtime and diagnostics-listener proofs run through the named Deno lane over the same
  converted test files. Deno remains a supported runtime.
- The root `test/` suite runs in the tooling Vitest member; repository scripts run on Node 24.
- Node and Bun published-artifact compatibility remains separately verified by `compat/` and the
  Node build boot. Bun package-suite execution is a recorded smoke.
- Runtime-specific tests retain explicit platform or environment guards; a skipped backend is
  unexercised.

---

## 5. TypeScript Rules

### 5.1 Strict Mode

- `strict: true` in the shared `tsconfig.base.json` `compilerOptions` (inherited by all workspace
  packages).
- `noImplicitAny: true`
- `strictNullChecks: true`
- `strictFunctionTypes: true`
- `strictBindCallApply: true`
- `strictPropertyInitialization: true`
- `noImplicitThis: true`
- `alwaysStrict: true`
- `noUnusedLocals: true`
- `noUnusedParameters: true`
- `noImplicitReturns: true`
- `noFallthroughCasesInSwitch: true`
- `forceConsistentCasingInFileNames: true`

### 5.2 No `any` Type

- The `any` type is forbidden in all code.
- Use `unknown` when the type is genuinely unknown, then narrow it.
- Use generics when the type is parameterized.
- Use `Record<string, unknown>` for dynamic objects.
- The only exception is interop with external libraries that require `any` — wrap them immediately.

### 5.3 No `unknown` Without Narrowing

- `unknown` must be narrowed before use.
- Never perform operations on `unknown` without type guards.
- Use Zod schemas to narrow `unknown` at boundaries.

### 5.4 Explicit Return Types

- All public functions and methods must have explicit return types.
- Inference is acceptable for internal helper functions.

### 5.5 No `enum` — Use Union Types

- Use string literal union types instead of TypeScript enums.
- Unions are tree-shakeable; enums are not.

```typescript
// ✅ Good
type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

// ❌ Bad
enum LogLevel {
  Fatal,
  Error,
  Warn,
  Info,
  Debug,
  Trace,
}
```

### 5.6 No `class` for Pure Data

- Use `interface` or `type` for pure data structures.
- Use `class` only when behavior (methods) is attached.

### 5.7 Generic Constraints

- All generics must have constraints where applicable.
- Use `extends object` for service-like types.
- Use `extends string | symbol` for tokens.

### 5.8 No `export default`

- Use named exports only.
- `export default` prevents tree-shaking and creates naming inconsistency.

### 5.9 Import Organization

- Imports ordered: external, framework, internal.
- Use `import type` for type-only imports.

---

## 6. Testing Rules

### 6.1 Every Milestone Must Include Tests

- No milestone is complete without tests.
- Tests are written before or alongside implementation, never after.
- A milestone with failing tests is not complete.

### 6.2 Test Coverage

- Every package must maintain 90%+ unit test coverage.
- Coverage is measured by lines, branches, and functions.
- Coverage is enforced in CI — builds fail below 90%.
- Public APIs must have 100% coverage.

### 6.3 Test Types

Every package must include:

| Test Type   | Purpose                                            | Location            |
| ----------- | -------------------------------------------------- | ------------------- |
| Unit        | Test individual functions and classes in isolation | `test/unit/`        |
| Integration | Test plugin registration and service resolution    | `test/integration/` |
| E2E         | Test full application scenarios                    | `test/e2e/`         |

### 6.4 Test Framework

- Package tests import `describe`, `it`, hooks, and `expect` from `vitest` and run through
  `pnpm test` on Node 24.
- Root tests import `vitest` and run in the `tooling` member through `pnpm run test:tooling`. The
  named Deno-only root proof stays in the Deno lane.
- Deno-only package tests keep Vitest-shaped imports; `pnpm run test:deno-lane` maps those imports
  to the small Deno BDD shim.
- Use `@setu-ts/testing` for test utilities.
- Use `app.inject()` for HTTP testing without a server.
- Use `createMockPlugin()` to PROVIDE a capability an application does not register, and
  `overrideCapability()` to REPLACE one it does. They are not interchangeable: `createMockPlugin`
  declares the token in `provides`, which the kernel refuses when a real plugin already declares it.
- Prefer `createTestApp({ app: createApp() })` over a hand-assembled `plugins` list wherever the
  behaviour under test depends on how the application is composed — the composition root is the one
  place the plugin list lives, and a second list drifts from it silently.
- Published-artifact Node/Bun compatibility is verified by the separate compat suite (in the merge
  gate for changes under `compat/`) and the Node build boot; it supplements the source-based package
  suites.

### 6.5 Test Naming

- Test files: `[name].test.ts` or `[name].spec.ts`.
- Test descriptions: `describe('ClassName', () => { it('should do something', ...) })`.
- Use behavior-focused descriptions, not implementation-focused.

### 6.6 Test Independence

- Each test must be independent and runnable in isolation.
- No test depends on the execution order of other tests.
- Each test sets up and tears down its own state.
- Use `beforeEach` and `afterEach` for setup and cleanup.

### 6.7 No Real External Dependencies in Tests

- Tests must not connect to real databases, Redis, message brokers, or external APIs.
- Use in-memory adapters (`MemoryAdapter`, `MemoryStore`, `InMemoryBroker`).
- Use `createMockPlugin()` for mocking plugin services.
- A test that needs a real backend is skipped unless that backend's own connection variable is set,
  for example `describe.skipIf(!process.env['REDIS_URL'])` (likewise `RABBITMQ_URL`, `NATS_URL`,
  `SQS_ENDPOINT_URL`, …); there is no global switch. (Test files are the one sanctioned exception to
  the `runtime.env` rule — they run under the Node-based test runner, not inside the framework.)

### 6.8 Snapshot Testing

- Use snapshot tests sparingly, only for stable output (e.g., OpenAPI spec generation).
- Snapshots must be reviewed in PRs.
- Do not use snapshots for testing logic.

### 6.9 Suite Partitioning — What Runs Alone

`pnpm test` runs each member in two ordered Vitest projects: shared-resource suites with file
parallelism disabled, followed by the remaining suites in parallel. `pnpm run test:tooling` applies
the same partition to root tests.
[`scripts/codemods/node-test-config.ts`](scripts/codemods/node-test-config.ts) configures the
`tooling` member; the classification lives in
[`scripts/test-partition-rules.ts`](scripts/test-partition-rules.ts) and is DERIVED on every run —
there is no list to maintain, and a new suite is classified the moment it is written.

A suite is isolated when any of these is true:

- it lives under `test/e2e/` or its name ends `-e2e.test.ts`;
- its source names a backend environment variable (`REDIS_URL`, `RABBITMQ_URL`, `S3_ENDPOINT_URL`,
  `MONGODB_URI`, …), which is how every guarded real-backend suite is gated;
- it spawns a subprocess (`Deno.Command`, `node:child_process`, `spawnProcess`, or `runProcess`);
- it binds a real socket (`unusedPort`, `Deno.listen`, `Deno.serve`, `.listen(`, `.start({ port`).

Two consequences to keep in mind when writing a test:

- **Over-isolation is free, under-isolation is not.** The signals are matched as plain substrings,
  so a mention in a comment isolates the file. That is deliberate: the cost is a little sequential
  time, whereas a suite that shares a resource with three others running concurrently produces an
  intermittent failure in whichever suite is least patient — and an intermittent pipeline teaches
  everyone to re-run red builds.
- **If a suite reaches a shared resource by a spelling none of those signals match, it will run in
  parallel.** Name the resource in the source (the env var is the natural way) or add the signal to
  `isolationReason`. `test/unit/test-partition.test.ts` asserts that no parallel-phase file carries
  any known signal — against its OWN marker list, deliberately, because a gate that reads the same
  constant it verifies cannot fail — but it cannot invent a signal nobody has written down.

This replaced a first attempt (PR #339, reverted) that hardcoded the isolated set into `deno.json`
four times over and keyed it on "is it e2e, or does it restart a container". That left 67 files in
the parallel phase, including the real-MinIO streaming suite that then failed on CI — so the rule is
"does it touch something shared", not "does it restart something".

---

## 7. Documentation Rules

### 7.1 Every Package Must Have Documentation

- Each package must have a `README.md` with:
  - Package purpose
  - Installation instructions
  - Usage examples
  - API reference (or link to generated docs)
  - Configuration options

### 7.2 JSDoc on Every Public API

- Every exported function, class, interface, and type must have JSDoc.
- JSDoc must include:
  - `@param` for each parameter
  - `@returns` for return values
  - `@throws` for thrown exceptions
  - `@example` for non-trivial APIs
  - `@since` for version tracking
  - `@deprecated` with migration path for deprecated APIs

````typescript
/**
 * Creates a new application instance with the specified plugins.
 *
 * @param options - Application configuration options
 * @returns A new Application instance
 * @throws {Error} If a required plugin dependency is missing
 * @example
 * ```typescript
 * const app = createApplication({
 *   plugins: [RuntimePlugin(), LoggerPlugin()],
 * });
 * await app.start({ port: 3000 });
 * ```
 * @since 1.0.0
 */
export function createApplication(options?: ApplicationOptions): Application { ... }
````

### 7.3 No Undocumented Public APIs

- If it is exported from `index.ts`, it must have JSDoc.
- If it is in the `PUBLIC_API.md`, it must have JSDoc.
- No exceptions.

### 7.4 Documentation Generation

- API reference is generated from JSDoc using TypeDoc through `pnpm run docs:api`. npm renders the
  package README; the website serves the generated API reference.
- Generated docs live in `docs/api/`.
- Documentation is rebuilt on every release.

### 7.5 Code Comments

- Comments explain why, not what.
- The code itself explains what.
- Use comments for non-obvious decisions, trade-offs, and constraints.
- Do not comment out code — delete it.

---

## 8. Milestone Rules

### 8.1 Every Milestone Must Compile

- A milestone is not complete until `pnpm run check` (type-checking the sources and tests selected
  by `tsconfig.check.json`) succeeds with zero errors.
- TypeScript errors are blocking.
- No `// @ts-ignore` or `// @ts-expect-error` without a justifiable reason documented in a comment.

### 8.2 Every Milestone Must Include Tests

- A milestone is not complete until all tests pass.
- Tests must cover the new functionality added in the milestone.
- Existing tests must continue to pass.

### 8.3 Every Milestone Must Leave the Repository in a Working State

- After completing a milestone, the repository must be fully functional.
- `pnpm run check` must succeed.
- `pnpm run test` must succeed.
- `pnpm run lint` must succeed.
- `pnpm run fmt:check` must succeed.
- All example applications must run.

### 8.4 One Package at a Time

- Build one package per milestone.
- Do not start a new package until the current one is complete.
- Complete means: compiles, tested, documented, and reviewed.

### 8.5 Complete Files, Not Snippets

- Never generate partial files or snippets.
- Every file must be complete and functional.
- No `// ... rest of code` placeholders.

### 8.6 Milestone Completion Checklist

Before marking a milestone as complete, verify:

- [ ] Package type-checks with `pnpm run check`
- [ ] All tests pass with `pnpm run test`
- [ ] Linting passes with `pnpm run lint`
- [ ] Formatting passes with `pnpm run fmt:check`
- [ ] Test coverage is 90%+
- [ ] All public APIs have JSDoc
- [ ] README.md is written
- [ ] No `any` types
- [ ] No runtime-specific APIs in core
- [ ] No circular dependencies
- [ ] Progress tracking table updated

---

## 9. Backward Compatibility Rules

> **Scope: these rules govern a package from `v1.0.0` onward.** They are the post-v1 contract with
> external consumers, and none of them applies while the project is in prerelease.
>
> **During prerelease (`0.x`, the `alpha`/`beta` line), a public export with no reader is DELETED,
> not deprecated.** Carrying dead surface behind an `@deprecated` tag buys backward compatibility
> nobody has asked for yet, and it costs a real reader — the tag reads as "still supported, for
> now", so the next milestone consumes it and the debt compounds. Remove the symbol, its barrel
> re-export, and its `PUBLIC_API.md` / package-README rows in the same change.
>
> What is **not** relaxed by prerelease is the bookkeeping, which is what makes deletion safe rather
> than silent: a removal is a breaking change and needs its `CHANGELOG.md` entry and a
> `docs/upgrading.md` step naming what a consumer does instead (§9.4's spirit), and the
> `PUBLIC_API.md` edit ships in the same PR (§10.5). Deleting an export and saying nothing is still
> a defect.
>
> Once a package reaches `v1.0.0`, §9.1–§9.4 below apply as written.

### 9.1 Never Break Backward Compatibility

- Once a public API is released, it must not break in a minor or patch release.
- Breaking changes require a major version bump.
- Breaking changes must be preceded by a deprecation period of at least one minor version.

### 9.2 Deprecation Process

**Post-v1 only** — see the scope note above. In prerelease, skip this process and delete the symbol.

1. Mark the API as `@deprecated` in JSDoc with a migration path.
2. Provide a replacement API in the same version.
3. Remove the deprecated API only in the next major version.

````typescript
/**
 * @deprecated Use `config.getOrThrow()` instead. Will be removed in v2.0.0.
 * @example
 * ```typescript
 * // Before
 * const value = config.getRequired('KEY');
 * // After
 * const value = config.getOrThrow('KEY');
 * ```
 */
export function getRequired<T>(key: string): T { ... }
````

### 9.3 Semantic Versioning

- **Major** — Breaking changes to public APIs.
- **Minor** — New features, backward compatible.
- **Patch** — Bug fixes, backward compatible.

### 9.4 No Silent Breaking Changes

- Never change the behavior of a public API without a version bump.
- Never change the signature of a public function without a version bump.
- Never remove a public export without a deprecation period (post-v1; in prerelease a removal needs
  a `CHANGELOG.md` entry and a `docs/upgrading.md` step instead of a deprecation period — see the
  scope note above).
- In every case, "silent" is the defect being named: the version bump and the deprecation period are
  post-v1 mechanisms for announcing a change, and prerelease replaces them with the CHANGELOG entry.
  It never removes the obligation to announce.

---

## 10. Public API Rules

### 10.1 Public API Definition

A public API is any export from a package's `src/index.ts` file.

### 10.2 Public API Requires Approval

- No public API may be added, modified, or removed without explicit approval.
- Approval is documented in the PR description.
- The `PUBLIC_API.md` document must be updated in the same PR.

### 10.3 Public API Stability

- Public APIs must be stable and well-defined.
- Public APIs must not expose internal implementation details.
- Public APIs must use interfaces, not concrete classes.
- Public APIs must have comprehensive JSDoc.

### 10.4 Public API Naming Conventions

| Type             | Convention                                   | Example                                |
| ---------------- | -------------------------------------------- | -------------------------------------- |
| Interface        | `IXxx`                                       | `ILogger`, `IConfig`                   |
| Service          | `XxxService`                                 | `DatabaseService`, `CacheService`      |
| Plugin           | `XxxPlugin`                                  | `LoggerPlugin`, `DatabasePlugin`       |
| Middleware       | `XxxMiddleware`                              | `AuthMiddleware`, `CorsMiddleware`     |
| Guard            | `requireXxx`                                 | `requireAuth`, `requireRole`           |
| Adapter          | `XxxAdapter`                                 | `PrismaAdapter`, `RedisStore`          |
| Options          | `XxxOptions`                                 | `LoggerOptions`, `DatabaseOptions`     |
| Factory          | `createXxx`                                  | `createApplication`, `createTestApp`   |
| Decorator        | `@Xxx`                                       | `@Controller`, `@Get`, `@Body`         |
| Capability token | `xxx` (lowercase kebab, from `CAPABILITIES`) | `logger`, `database`, `authentication` |

### 10.5 No Undocumented Exports

- Every export from `index.ts` must be in `PUBLIC_API.md`.
- Every export from `index.ts` must have JSDoc.
- No export is "temporary" or "internal" — if it is exported, it is public.

---

## 11. Code Quality Rules

### 11.1 No Duplicated Logic

- DRY (Don't Repeat Yourself) is enforced.
- If logic appears in two places, extract it to a shared utility.
- Shared utilities live in `@setu-ts/common` or the owning package.

### 11.2 No Magic Strings

- Use constants for all string literals that appear more than once.
- Capability tokens must use the `CAPABILITIES` constant from `@setu-ts/common`.
- HTTP header names, error codes, and event names must be constants.

### 11.3 No Circular Dependencies

- Circular dependencies between packages are forbidden.
- Circular dependencies within a package are forbidden.
- Use dependency inversion to break cycles.
- Circular dependencies are detected by tooling and fail the build.

### 11.4 No Hidden Globals

- No global variables.
- No global state.
- No singletons that are not managed by the DI container or service registry.
- All state is explicit and passed via context or service registry.

### 11.5 No Side Effects in Imports

- Importing a module must not execute side effects.
- No code at module top level that modifies global state.
- Registration happens in `register()` functions, not at import time.
- **Two named exceptions.** The first (maintainer-approved 2026-10-11, M111a):
  `packages/decorator-plugin/src/metadata/symbol-metadata.ts` installs `Symbol.metadata` at module
  top level, write-if-absent (`Symbol.metadata ??= Symbol.for('Symbol.metadata')`). Node and Bun do
  not define that spec-defined well-known symbol, and TypeScript's TC39 decorator emit creates
  decorator metadata only when it exists, so without the install a `tsc`-compiled decorated class
  crashes at definition. The module never overwrites an existing symbol (a no-op on Deno), every
  `src/decorators/*.ts` imports it first, and a missing carrier fails with the named
  `DecoratorMetadataUnavailableError`.
- The second (maintainer-approved 2026-10-12, M111d): the two executables, `packages/cli/src/bin.ts`
  (`setu`) and `packages/create/src/bin.ts` (`npm create @setu-ts`), run the CLI at module top
  level, because an npm `bin` is a module that runs on load. Each is reached only through its
  package's `bin` entry, is excluded from every `exports` subpath, is listed in its package's
  `sideEffects`, and sets `process.exitCode` rather than calling `process.exit`. All logic lives in
  `runMain`, which is importable without effect.
- No other module may use these exceptions; a new case needs its own maintainer decision.

### 11.6 No `console.log` in Production Code

- Use the `ILogger` interface for all logging.
- `console.log` is only acceptable in CLI commands and scripts.
- No `console.error` — use `logger.error()`.

### 11.7 Error Handling

- Never swallow errors.
- Never catch errors without handling or rethrowing.
- Use the framework's exception hierarchy for HTTP errors.
- Use `Result<T, E>` type for operations that can fail without throwing.
- All `catch` blocks must either handle the error, log it, or rethrow it.

### 11.8 No `any` Casts

- No `as any` casts.
- No `@ts-ignore` comments.
- `@ts-expect-error` is allowed only with a documented reason.

### 11.9 Immutability

- Prefer `const` over `let`.
- Never use `var`.
- Prefer immutable data structures.
- Use `readonly` for properties that should not change.
- Use `ReadonlyArray<T>` or `readonly T[]` for arrays that should not change.

### 11.10 Function Purity

- Prefer pure functions.
- Side effects must be documented.
- Functions that modify state must be named with verbs: `updateUser`, `deleteOrder`.

---

## 12. Dependency Rules

### 12.1 Minimal Dependencies

- Every dependency must be justified.
- No dependency is added without a clear use case.
- Prefer zero-dependency implementations for core packages.
- External dependencies are wrapped in adapters.

### 12.2 Optional Heavy Dependencies

- Heavy dependencies (Prisma, Pino, Redis, RabbitMQ clients) must never be hard dependencies of a
  plugin. Each one is declared as an OPTIONAL `peerDependency` (`peerDependenciesMeta`) in the
  package's generated `package.json` — never a regular dependency (M111a).
- Instead, adapters either:
  - accept a **client instance injected via plugin options** (preferred — e.g.,
    `DatabasePlugin({ type: 'prisma', options: { prismaClient } })`), or
  - **lazily load** the driver via a dynamic `import()` whose argument is the LITERAL bare package
    name (`import('ioredis')`), failing with a clear error if it is not installed. The import MUST
    be AWAITED inside the `try` block of a `try`/`catch` in the SAME function
    (`mod = await import('ioredis')`, M113d): esbuild — which bundles a Cloudflare Worker inside
    Wrangler — leaves only that shape as a runtime import and otherwise fails the application's
    build on the first unresolvable specifier, even when the driver is never loaded. An unawaited
    import (`const p = import('x')`, `return import('x')`, `Promise.all([import('x')])`) fails the
    build even inside the `try`. The `catch` throws `OptionalDependencyUnavailableError`
    (`@setu-ts/common`) with the original rejection as `cause`, or the package's own named load
    error carrying it. A `catch` or `finally` block, a `.catch()` chain, or a `try` of an ENCLOSING
    function does NOT satisfy the rule; the M113d source gate (`scripts/npm-specifier-audit.ts`,
    `unguarded`) refuses each shape.
- The framework never installs a database driver by default.
- Users install the driver for the adapter they choose.
- **Boundary-type compatibility.** When a public option accepts an application-created third-party
  value as `unknown` or an opaque value and framework code subsequently inspects it, the owning
  package must declare a tested support range in its README and `PUBLIC_API.md`. Prefer the third
  party's public API. A private member (including underscore-prefixed fields) is never a
  compatibility surface: remove the read when a public API exists; when no public API exists, the
  declared range is a hard compatibility claim and the compatibility matrix must test both declared
  endpoints. A9-1 is the required example: OpenAPI's old Zod path read private `_def.typeName`,
  while Zod v4's public `toJSONSchema()` was available. A structural facade the framework itself
  declares is not an opaque boundary type; it is validated at the call site instead.
- **Build-time app tooling is NOT a §12.2 dependency.** A frontend build tool (e.g. Vite for the
  React Router SSR plugin, M44) is never imported by a plugin and never appears in a published
  package's dependency graph. It lives in the consuming application's `devDependencies` and runs at
  build time on the Node/npm toolchain; the plugin consumes only the built artifacts (plus the
  runtime library via the lazy `import()` above). §12.2 governs drivers a plugin loads **at
  runtime** — a build tool is loaded at neither runtime nor plugin-import time. A plugin MUST NOT
  import a build tool; the frontend build is the application's responsibility, exactly as installing
  a database driver is.

### 12.3 No Dependency Cycles

- Package dependency graph must be a DAG (Directed Acyclic Graph).
- Cycles are detected by tooling and fail the build.

### 12.4 Version Pinning

- All dependencies are pinned with `^` (caret) for compatible versions.
- Lock files are committed to the repository.
- Dependency updates go through PR review.

### 12.5 Security Auditing

- `pnpm run audit` runs `pnpm audit --audit-level high` against the lockfile and must pass in CI
  with zero high or critical vulnerabilities.
- Dependencies are reviewed quarterly.
- Unused dependencies are removed.

---

## 13. Security Rules

### 13.1 Input Validation

- All external input must be validated using Zod schemas.
- No unvalidated input reaches business logic.
- Validation errors return standardized error responses.

### 13.2 Input Sanitization

- All user-provided strings must be sanitized before storage or display.
- HTML encoding, tag stripping, and length limits are applied.
- Sanitization rules are configurable per field.

### 13.3 No Secrets in Code

- No hardcoded secrets, API keys, or passwords.
- Secrets are loaded via `SecretsPlugin` or environment variables.
- Secrets are never logged.
- The logger redacts known secret fields.

### 13.4 Secure Defaults

- All security-related plugins must default to the most secure configuration.
- CORS defaults to no origins allowed.
- JWT defaults to strong algorithms.
- Rate limiting defaults to enabled.
- Security headers defaults to enabled.

### 13.5 No `eval` or `Function` Constructor

- `eval()` is forbidden.
- `new Function()` is forbidden.
- Dynamic code execution is forbidden.

### 13.6 No `child_process` in Core

- The `kernel` and `common` packages must never use `child_process`.
- CLI commands that need process execution must go through runtime adapters.

---

## 14. Performance Rules

### 14.1 No Blocking Operations

- No synchronous I/O in request handlers.
- No synchronous I/O in middleware.
- All I/O operations must be async.

### 14.2 Lazy Initialization

- Services must be initialized lazily when possible.
- Use `registerFactory()` for lazy service instantiation.
- Heavy services are only created when first requested.

### 14.3 Tree-Shakeable Packages

- Every package must be tree-shakeable.
- Use ES module exports only.
- No side effects at import time.
- Declare subpath exports in the generated member `package.json` for granular imports.
  `scripts/node-manifests.ts` emits the export map and `sideEffects` (normally `false`, with the
  explicitly approved initializer and executable exceptions in §11.5):

```json
{
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  }
}
```

### 14.4 Minimal Bundle Size

- Each package must be as small as possible.
- Heavy dependencies (database drivers, broker clients, cloud SDKs) are never bundled or eagerly
  imported — adapters load them via a dynamic `import()` of the LITERAL bare package name, awaited
  inside the `try` block of a same-function `try`/`catch` (§12.2, as amended by M113d; `npm:`/`jsr:`
  specifiers in `src` are refused by the M111a audit, and an unguarded bare import by the M113d
  audit), or accept a client instance injected through plugin options.
- Use feature detection to avoid bundling unused code.
- Bundle size is monitored in CI.

### 14.5 No Memory Leaks

- All event listeners must be cleaned up on shutdown.
- All timers must be cleared on shutdown.
- All database connections must be closed on shutdown.
- All message broker connections must be closed on shutdown.
- Graceful shutdown is mandatory.

---

## 15. Git and Commit Rules

### 15.1 Commit Message Format

```
<type>(<scope>): <subject>

<body>

<footer>
```

Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`, `perf`, `build`, `ci`

**A commit message must not exceed 100 words in total** (subject, body, and footer combined). The
message records WHAT changed and WHY, at the altitude of the commit — not the reasoning that
produced it. Detail that exceeds the limit belongs in the milestone plan, the PR description, or the
code's own comments, all of which have room for it and none of which a `git log` reader has to
scroll past.

Example:

```
feat(database-plugin): add transaction support

Implements Unit of Work pattern for transactional operations.
Supports nested transactions via savepoints.

Closes #123
```

### 15.2 Branch Naming

- Feature branches: `feat/[milestone]-[description]`
- Bug fix branches: `fix/[issue]-[description]` (a defect in merged `develop`)
- Hotfix branches: `hotfix/[issue]-[description]` (a defect in a published release; cut from `main`)
- Release branches: `release/[version]` (cut from `develop`, merged into `main`)

### 15.3 No Direct Commits to Main or Develop

- All changes go through merge requests on GitLab (`origin` = `gitlab.com/dkpaul911/setu-ts` since
  2026-12-02; the GitHub repository is read-only history, and "PR" in this document means a merge
  request). Merge requests target `develop`, the integration branch, except release and hotfix merge
  requests, which target `main`. Open one with the push itself:
  `git push -o merge_request.create -o merge_request.target=develop origin <branch>`
  (`merge_request.target=main` for a release or hotfix), and set its description with
  `glab mr update <N> -R dkpaul911/setu-ts --description …`. Reference a merge request as `!N`.
- A merge request into `develop` is squash-merged (CLAUDE.md, "Two long-lived branches", has the
  exact `glab mr merge` command, whose `--message` must keep GitLab's `See merge request` line): it
  lands as one squash commit, titled with the merge request title in conventional-commit form, plus
  the merge commit. A release or hotfix merge request into `main`, and every back-merge from `main`
  into `develop`, merges with a merge commit and is never squashed, because those carry the history
  `develop` and `main` share (maintainer decision 2026-12-03).
- `main` holds only the last release: it changes only through a release or hotfix PR, merged with a
  merge commit, and every merge into it is followed by a back-merge PR from `main` into `develop`.
- `plans/` and `ROADMAP.md` never reach `main`. A release branch removes them in its last commit,
  the merge gate refuses a merge request into `main` whose tree holds either, and the back-merge
  restores them on `develop` (`docs/releasing.md`, "Keep plans and the roadmap off `main`").
- No direct commits to `develop`, `main` or `master`.
- All merge requests require review and the merge gate (CLAUDE.md, "The merge gate, until GitLab CI
  exists") to pass.

### 15.4 Every New Task Starts in a New Worktree

**Applies to every AI agent working this repository — Claude Code, ChatGPT/Codex, Roo Code, and any
future one.** A new task — a milestone, a fix, a docs change, a release — starts on its own branch
in its own git worktree at `.claude/worktrees/<name>`, never in the main checkout. The main checkout
stays on `develop` and is never edited, so two tasks running at once cannot share a working tree,
and switching branches can never carry one task's uncommitted changes into another.

```bash
git fetch origin
git worktree add -b <branch> .claude/worktrees/<name> origin/develop   # origin/main for a hotfix
cd .claude/worktrees/<name>
```

`<name>` is the branch name without its type prefix (`feat/m4-logger-plugin` → `m4-logger-plugin`).
Resuming a task means working in the worktree that already holds its branch — `git worktree list`
shows it; if the branch exists but has no worktree, attach one with
`git worktree add .claude/worktrees/<name> <branch>`. One branch, one worktree: git refuses to check
the same branch out twice.

`.claude/` is gitignored, so a worktree there is invisible to `git status` in the main checkout and
to Prettier and ESLint. Never put one in `/tmp` or beside the repository. Remove it with
`git worktree remove .claude/worktrees/<name>` once its PR has merged.

### 15.5 Atomic Commits

- Each commit should represent a single logical change.
- Do not mix unrelated changes in a single commit.
- Do not split related changes across multiple commits.

---

## 16. Review and Approval Rules

### 16.1 Public API Changes Require Approval

- Any change to a package's `src/index.ts` exports requires explicit approval.
- The PR must update `PUBLIC_API.md` in the same change.
- The PR must include a rationale for the change.

### 16.2 Architecture Changes Require Approval

- Any change to the package dependency graph requires approval.
- Any change to the plugin contract requires approval.
- Any change to the `IPluginContext` interface requires approval.

### 16.3 New Dependencies Require Approval

- Adding a new dependency to any package requires approval.
- The PR must justify the dependency.
- The PR must verify the dependency does not introduce security vulnerabilities.

### 16.4 Never Rewrite Completed Milestones Unless Requested

- Once a milestone is complete and merged, do not rewrite it.
- Improvements go through the normal PR process.
- Refactoring must be justified and must not break backward compatibility.

### 16.5 Responding to Automated Review Comments

**Applies to every AI agent working this repository — Claude Code, ChatGPT/Codex, Roo Code, and any
future one.** On GitLab, CodeRabbit's findings arrive from its CLI before the push, not as merge
request comments, and each is answered in the branch's ledger (§16.7): fixed with its commit,
refuted or declined with the evidence, deferred with the owning milestone. Rules 2–4 and 6 below
apply to those answers unchanged. Rule 1 applies to any review comment a person or bot leaves on a
merge request line: answer it in its own thread in the GitLab web view. The GitHub history (up to PR
#622) used inline review comments for both.

1. **Reply to each comment individually, in its own thread**, not in one summary comment on the PR.
   A finding is anchored to a line; its resolution belongs on that line, where the next reader —
   human or bot — will look for it. A single bundled reply forces every reviewer to map N answers
   back onto N threads by hand, and it leaves each thread visibly unanswered.

   ```bash
   # GitHub history only (up to PR #622); on GitLab, reply in the thread in the web view:
   gh api repos/<owner>/<repo>/pulls/<pr>/comments/<comment-id>/replies -f body='…'
   ```

2. **Verify before you agree.** An automated finding is a hypothesis, not a fact. Reproduce it — a
   probe, a failing test, or a source trace — before changing anything, and say in the reply which
   you did. Several such findings have been half-right in this repo: correct about the defect and
   wrong about the mechanism.

3. **Say plainly when a finding is wrong**, in that thread, with the evidence. Do not silently
   ignore it and do not make a change you cannot justify just to clear a comment. A refuted finding
   is a useful record.

4. **Each reply states the outcome**: fixed (with the commit), refuted (with the evidence), or
   deferred (with the reason and the milestone that owns it).

5. **A summary comment is optional and additional** — never a substitute for the per-thread replies.
   Use one only to state the round's overall result and the gate evidence.

6. **A plan is corrected normally while it is open, and archived when its milestone ships.** A
   milestone plan under `plans/` belongs to a milestone under construction; a plan that misstates a
   contract will produce wrong code, so §16.5's verify-first rule applies to it like any file. The
   milestone's own PR moves the plan to `plans/archive/` when it flips the status, so a finding
   against a plan that PR archives is declined with that reason, and any half of it that lands on
   the implementation (a symbol the plan names that the barrel never exported, say) is fixed. Plans
   (archive included) and `ROADMAP.md` live on `develop` only; the release branch removes them, so
   they never reach `main`.

The same rules apply to a human reviewer's inline comments.

### 16.6 Code Review Checklist

Reviewers must verify:

- [ ] No `any` types
- [ ] No runtime-specific APIs in core
- [ ] No circular dependencies
- [ ] Tests pass and coverage is 90%+
- [ ] JSDoc on all public APIs
- [ ] No breaking changes (or major version bump)
- [ ] No security vulnerabilities
- [ ] No performance regressions
- [ ] `PUBLIC_API.md` updated if API changed
- [ ] README.md updated if needed

---

### 16.7 CodeRabbit Reviews Before the Push, Through Its CLI

**Applies to every AI agent working this repository — Claude Code, ChatGPT/Codex, Roo Code, and any
future one.** On GitLab, CodeRabbit never reviews a merge request: `.coderabbit.yaml` keeps
`auto_review.enabled: false`, and no review is requested on the merge request. CodeRabbit reviews
the branch locally, before each push, through its CLI, run from the workspace root:

```bash
coderabbit review --agent --committed --base-commit "$(git merge-base HEAD origin/develop)"
```

On the maintainer's machine the private review system wraps that command and keeps a ledger of the
findings and their answers:

```bash
bun ~/Projects/setu-review/skills/code-review/scripts/cr_cli.ts run --base origin/develop
bun ~/Projects/setu-review/skills/code-review/scripts/cr_cli.ts set <id> fixed --commit <sha>
bun ~/Projects/setu-review/skills/code-review/scripts/cr_cli.ts summary   # into the description
```

1. **Order.** The branch's own code-review and docs-claims passes (and the security audit, where the
   plan requires one, or the diff crosses a trust boundary) run first; then the CLI on the same
   committed head; then the fixes, as local commits; then the CLI again on the new head, unless an
   earlier run returned no findings (item 2).
2. **Stop condition.** Repeat until the run is clean (the wrapper prints "clean"): the last run
   raised nothing new, nothing is still open, and nothing marked fixed was raised again. The CLI
   gives no merge-risk rating, so this replaces "re-request while Merge Risk is above Minimal". A
   run that returns no findings at all, on the whole diff or on one `--dir` area, ends CodeRabbit on
   the branch (maintainer decision 2026-12-03): no later CLI run on it, for any commit or area;
   later commits, fix rounds and merges of `develop` get the code-review and docs-claims passes
   only, and that run is the branch's CodeRabbit record (the wrapper refuses a further `run`).
3. **Scope.** `feat/…`, `fix/…`, `hotfix/…`, `release/…` and `chore/…` branches. A `docs/…` branch
   gets no CodeRabbit review: the docs-claims pass is its review, and it is required on every docs
   branch and every fix range of one (maintainer decision 2026-12-03). A `main` → `develop`
   back-merge is excluded too (it carries already-reviewed commits).
4. **Limits.** 3 CLI reviews an hour and 100–300 files a review. Split a large diff with `--dir` per
   area (`--dir` takes the changes under one folder). Files at the repository root are reached by no
   `--dir` area, and `--dir .` is the whole diff again, so when the root files and the areas cannot
   all be covered within the limit, split the change into smaller branches. A clean area run ends
   CodeRabbit on the whole branch (item 2), so the areas after it get no CLI review: a change too
   large for one run is better split into smaller branches than into areas.
5. **The record.** The merge request description carries the findings table (`cr_cli.ts summary`, or
   the same table written by hand without the wrapper: each finding, its severity, where, and its
   outcome), so every finding and its outcome is visible on GitLab; on the maintainer's machine the
   review system also scores the branch from the ledger after it merges.

**Why the CLI.** GitHub flagged the `setu-ts` organisation on 2026-11-29 after 48 workflow runs in
one day, caused by pushing each small fix after a review. Reviewing before the push means one push
per review round, and CodeRabbit's review of a private GitLab project would need a paid plan.
Feedback on a merge request, from a person or a later review, starts a new round: fix it as local
commits, review the new head (our passes, then the CLI until clean, unless a run already returned no
findings), and push once.

## 17. Violation Handling

### 17.1 Violations Are Blocking

Any violation of these rules blocks the PR from merging. No exceptions.

### 17.2 Automated Enforcement

| Rule                                  | Enforcement tool                                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| No `any`                              | ESLint `@typescript-eslint/no-explicit-any`                                                                 |
| No `eval` or Function constructor     | ESLint `no-eval` and `no-restricted-syntax`                                                                 |
| No unused variables                   | ESLint `@typescript-eslint/no-unused-vars` and TypeScript `noUnusedLocals`                                  |
| Strict TypeScript                     | `tsconfig.base.json` and `pnpm run check`                                                                   |
| Test coverage 90%+                    | Vitest per-file V8 thresholds and the Deno runtime lane                                                     |
| No circular dependencies              | `node scripts/node-manifests.ts --check` refuses source-level workspace cycles; review intra-package cycles |
| No security vulnerabilities           | `pnpm run audit:ci` using pnpm audit                                                                        |
| Code formatting                       | Prettier; the SDK generated-client fixtures additionally use `deno fmt`                                     |
| Code style                            | ESLint with typescript-eslint                                                                               |
| Runtime-specific APIs outside runtime | Source review and forbidden-construct search; no dedicated ESLint boundary rule                             |
| JSDoc on exports                      | TypeDoc ratchet in `pnpm run check:docs`                                                                    |

### 17.3 Escalation

If a rule needs to be violated for a justifiable reason:

1. Document the reason in the PR description.
2. Document the mitigation plan.
3. Document the timeline for compliance.
4. Get explicit approval from a maintainer.
5. Add `// eslint-disable-next-line <rule> -- <reason>` with the reason documented.

### 17.4 Rule Updates

These rules may be updated through:

1. A PR that modifies this document.
2. Review and approval by maintainers.
3. The change must not retroactively break existing code without a migration path.

---

## Appendix: Quick Reference

### The 10 Commandments of Setu-TS

1. **Thou shalt not break backward compatibility.**
2. **Thou shalt not ship a milestone that does not compile.**
3. **Thou shalt not ship a milestone without tests.**
4. **Thou shalt not use `any`.**
5. **Thou shalt not depend on runtime-specific APIs in core.**
6. **Thou shalt prefer plugins over built-in features.**
7. **Thou shalt prefer composition over inheritance.**
8. **Thou shalt prefer adapters over implementations.**
9. **Thou shalt prefer interfaces over concrete types.**
10. **Thou shalt document every public API.**

### The 5 Optional Rules

1. **Decorators are optional.** The framework must work without them.
2. **Dependency Injection is optional.** The framework must work without it.
3. **Reflection is optional.** The framework must work without it.
4. **Everything has a programmatic API.** No feature requires decorators or reflection.
5. **Everything is replaceable.** Any plugin can be swapped without touching application code.

### The 5 Architecture Rules

1. **Controllers depend only on services.**
2. **Services depend only on repositories or abstractions.**
3. **Repositories depend only on adapters.**
4. **Framework code never depends on application code.**
5. **Application code never depends on runtime-specific implementations.**
