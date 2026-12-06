# Milestone 143s — Process Lifecycle and the Request Pipeline (`@setu-ts/kernel`, `runtime`, `common`, `testing`, `decorator-plugin`, `view-plugin`, `validation-plugin`, starters)

> **Status:** Planning. Branch: `feat/m143s-pipeline-lane`, cut from `origin/develop` at
> `646e18dc1`. `develop` and `main` are protected — all work (implementation + fixes) stays on this
> one branch until it merges via a single merge request. Lane: Pipeline (the only letter in it).
> Ships in `0.14.0`. Security-audited (§10): the kernel and runtime cross trust boundaries. The
> maintainer approved all fourteen design decisions in §3 (D1–D14), each the recommended option, on
> 2026-12-05, after a comparison table per decision (frameworks from primary sources, developer
> impact, cost); D5 replaces ROADMAP's "`IPluginContext.options` holds the factory's options" with
> its removal, and the ROADMAP outcome is corrected in this merge request. Plan review round 1
> (2026-12-05) raised four further choices, approved by the maintainer as recommended the same day
> with comparison tables: A1 (D4 visibility), B1 (D3 force-close), C1 (D10 `validateAsync`), D1 (D9
> container `has`).

**Dependencies on other lanes, stated first.**

- **`common` belongs to this lane** (taken over from the finished Core and Web lanes, 2026-12-04),
  so the existing-contract changes in §4 are made here, in this merge request.
- **D5 (V13-309) edits test fixtures outside the lane.** Removing `IPluginContext.options` makes 38
  object literals in the tests of 15 packages fail to type-check (measured with `pnpm run check` on
  this branch: `auth-plugin`, `cache-plugin`, `config-plugin`, `cqrs-plugin`, `database-plugin`,
  `decorator-plugin`, `di-plugin`, `events-plugin`, `health-plugin`, `http-security-plugin`,
  `kernel`, `logger-plugin`, `messaging-plugin`, `sse-plugin`, `validation-plugin`). Each fix
  deletes one `options: {},` line from a hand-built context. The `events-plugin` and `sse-plugin`
  lines belong to M143u (Protocols lane, running), so those two edits are made after M143u merges
  and `develop` is merged into this branch. The out-of-lane edit is asked of the maintainer with D5.
- **Security re-audit F4 (maintainer 2026-12-06, approved out-of-lane edit):** three documentation
  passages outside this lane repeated the claim that `maxBodyBytes` bounds every reader:
  `storage-plugin/src/interfaces/index.ts:391-397`, `storage-plugin/README.md:156-159` (Integrations
  lane, finished) and `runtime/src/adapters/workers/cf-http-adapter.ts:209` (Workers lane,
  finished). They are corrected in this merge request, text only.
- **Halves owned elsewhere that this letter ships:** V13-311's `decorator-plugin` half
  (`injection.ts:86,129`; the database half shipped in M143t, !12) and V13-313's `common` half
  (`services/grpc.ts:5`; the `cloudflare-plugin` half is M143v's).
- **Half of V13-289 owned elsewhere:** the telemetry half (span names and `http.route` read the
  template) is M143k's, in the CLI lane. This letter ships only the kernel half: the request context
  carries the matched route template (D6). The row closes when both halves have shipped.

## 0. Objective & scope

Every stopping, shutdown and close hook runs even when an earlier one fails, and `stop()` resolves
only once the server has closed. A handler that throws after starting a stream gets the same 500
in-process as over HTTP. A declared environment default is applied. `IPluginContext.options`, which
the kernel never filled, is removed. The request context names the matched route template. The
testing `inject(app, request)` keeps binary bodies and the abort signal. `renderView` and `@Render`
resolve the view engine the same way. An async validation rule fails as a validation error rather
than a 500. A second `@OnMessage` on one gateway is refused at boot. Method-level OpenAPI tags reach
the document. The microservice and full-stack starters document their Problem Details errors, and
the microservice starter's options match its README. Each documentation row states what the code
does.

- **In scope:** V13-281 (High), V13-289 (kernel half), V13-290, V13-291, V13-292, V13-293, V13-303,
  V13-304, V13-306, V13-309, V13-312, V13-315, V13-317, V13-318, V13-319, V13-320, V13-322, V13-324
  and V13-325 (both registered 2026-12-05 and added to this letter by the maintainer); the
  `decorator-plugin` half of V13-311 and the `common` half of V13-313. The ROADMAP edits adding
  V13-324 and V13-325 (17 → 19 rows, 291 → 293 milestone rows). The design security review (§10) and
  the committed-tree security audit before merge.
- **NOT this milestone:** the telemetry half of V13-289 (M143k); the `cloudflare-plugin` half of
  V13-313 (M143v); a bounded streaming read of the request body (V13-320 is documentation; a bounded
  stream is new capability, §9); the `0.14.0` published re-run that closes the rows (milestone-wide,
  after the release).

### 0.1 Measured on this branch (2026-12-05, source at `646e18dc1`)

The gap-hunt probes (`smoke/gap-hunt-2026-12-04/probes/`, git-excluded) and the V13-324 probe
(`smoke/v13-324/`) were re-run with `node` against this branch's `tsc -b` output; an in-process
variant of the V13-324 probe was added with a control route. Output and the runner are kept in the
session notes folder (`m143s-evidence/probes-before-646e18dc1.txt`, `m143s-evidence/run-probes.sh`).
Each becomes a failing-first test in §6.

| Row     | Probe                                                      | Measured                                                                                                                                           |
| ------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| V13-281 | `platform/pd1-shutdown-hook-rejects.mjs`                   | control: 3 shutdown + 3 close hooks ran; `b` rejects → ran `[c:shutdown, b:shutdown]` only                                                         |
| V13-289 | `identity-ops/o-d1-telemetry-route.mjs`                    | route `/users/:id`; span `GET /users/42`, `http.route=/users/42` (no template reachable)                                                           |
| V13-290 | `platform/pd2-node-close.mjs`                              | after `stop()`: `close` event not fired, held connection open (also at 6 s); bad handle throws sync                                                |
| V13-291 | `platform/pd3-env-default.mjs`                             | absent required var with `default: 42` → start succeeds, value `undefined` in `runtime.env`                                                        |
| V13-292 | `platform/pd6-starter-error-schema.mjs`                    | control `createRestApp` documents `ProblemDetails`; microservice and full-stack 400 = `Bad request` only                                           |
| V13-293 | `platform/pd7-testing-inject-binary.mjs`                   | control `app.fetch` 9 bytes identical; `inject` 19 bytes with U+FFFD; pre-aborted signal not seen                                                  |
| V13-303 | `http-async/h-d1-render-engine.mjs`                        | container-only engine: `@Render` 200, `renderView` 500; per-request override seen only by `renderView`                                             |
| V13-304 | `new/nd6-async-refine-route.mjs`                           | control sync refine 400/200; async refine 500 for failing and passing input                                                                        |
| V13-306 | `new/nd2-gateway-two-onmessage.mjs`                        | control one handler runs; `join` + `say` → only `say` ran, no boot error, no log line                                                              |
| V13-309 | `platform/pd4-ctx-options.mjs`                             | factory got `{greeting,retries}`; `ctx.options` = `{}`                                                                                             |
| V13-312 | `platform/pd5-hook-order.mjs`                              | `onStopping` / `onShutdown` run third, second, first                                                                                               |
| V13-313 | `platform/pd8-cloudflare-wrongshape.mjs`                   | (the `common` half is the `grpc.ts:5` text, read from source; the probe drives the Cloudflare half)                                                |
| V13-315 | `realtime/r-d5-grpc-claims-root.mjs`                       | root mount: `claims(unknown method)` false → kernel JSON 404; JSDoc says "inside the `basePath`"                                                   |
| V13-317 | `http-async/h-d2-pipeline-order.mjs`                       | guard > roles > interceptor > middleware > filter > validation > idempotency > handler                                                             |
| V13-318 | `http-async/h-d3-method-tags.mjs`                          | control functional route tags kept; method `@ApiTags` and `@ApiOperation({ tags })` → `["Users"]` only                                             |
| V13-319 | `new/nd1-group-middleware.mjs`                             | TS rejects a third argument; JavaScript: `group(…, {middleware:[guard]})` → 200 (guard ignored)                                                    |
| V13-320 | `new/nd3-raw-body-bound.mjs`                               | control `bytes()` over 1 MiB refused; `raw.body` streamed 8 MiB, 200                                                                               |
| V13-322 | `new/nd8-microservice-omit.mjs`                            | `false`, `null`, `{enabled:false}` remove nothing; `telemetry: null` → TypeError                                                                   |
| V13-324 | `v13-324/throw-after-open-fetch.mjs`, `…-http.mjs` (added) | control throw → 500 everywhere; stream then throw: `app.fetch` and `inject` reject, real HTTP 500                                                  |
| V13-325 | `v13-325/bun-close.mjs` (added; run with `bun`)            | control: new connection accepted before stop; after `stop()`: Bun's stop promise pending, half-sent connection open at 3 s; bad handle throws sync |

**V13-324 root cause (beyond the register's text).** `ResponseBuilder.json()`, `text()`, `html()`,
`send()` and `redirect()` replace `#body` but never clear `#streaming` or `#trailers`
(`packages/kernel/src/context/response.ts:137-185`, `:199-205`). After `stream()` then a thrown
error, `respondWithError` writes a buffered body (`.json()` without an `errorHandler`, `.send()`
with one), `streamingBody` (`:241-243`) still reports the string or bytes as a stream, and
`#settleRequest` (`application.ts:2208-2215`) hands it to `guardEmptyChunks`, which calls
`getReader()` on it (`stream-guard.ts:47`). The Node server path answers 500 only because the
adapter catches the rejected fetch.

**V13-281 reaches further than the register's text.** `runStopping` (`lifecycle-manager.ts:208-212`)
has the same loop: a rejecting `onStopping` hook skips every earlier-registered one (the phase is
captured as a whole by `#runShutdownSequence`, so the shutdown continues, but the skipped hooks
never run). A rejecting `adapter.close()` (`application.ts:1186-1190`) also skips every shutdown and
close hook. D1 covers all three.

### 0.2 Notes outside the stated rows

- **V13-323** (M143t's follow-up, !13) is not counted in ROADMAP's 291; the totals edit here adds
  V13-324 and V13-325 only.

## 1. Contracts verified from SOURCE (not names)

| Reference                                  | Source (file:line)                                                                          | Verified surface / fact                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LifecycleManager.runStopping/runShutdown` | `packages/kernel/src/lifecycle/lifecycle-manager.ts:208-219`                                | LIFO loops; `#runObserved` (`:284-312`) rethrows, so the first rejection ends the loop                                                                          |
| `LifecycleManager.runClose`                | `lifecycle-manager.ts:221-249`                                                              | runs every hook, collects errors; one → rethrown as itself, several → `AggregateError` — the pattern D1 reuses                                                  |
| `#runShutdownSequence`                     | `packages/kernel/src/application/application.ts:1151-1206`                                  | stopping (captured) → `#stopping = true` + drain → `await adapter.close()` → `runShutdown()` → `runClose()` → rethrow stopping error                            |
| failed-start cleanup                       | `application.ts:619-648`                                                                    | calls `runClose()` in a try/catch; unaffected by D1 except that all close hooks now run there too (they already do)                                             |
| `ResponseBuilder`                          | `packages/kernel/src/context/response.ts:83-310`                                            | `stream()` sets `#streaming`/`#trailers`; buffered terminals do not reset them; `streamingBody` reads `#streaming`                                              |
| `#settleRequest` / `#guardStream`          | `application.ts:2157-2296`, `:2298-2320`                                                    | every streamed body is re-wrapped through `guardEmptyChunks`                                                                                                    |
| `guardEmptyChunks`                         | `packages/kernel/src/context/stream-guard.ts:42-87`                                         | `body.getReader()` at `:47`; `@internal`                                                                                                                        |
| `respondWithError`                         | `packages/common/src/errors/error-responder.ts:245-269`                                     | responder → `respond()` (uses `.send(bytes)`); fallback → `.status()` + `.json()`                                                                               |
| `IResponse`                                | `packages/common/src/http.ts:215`                                                           | terminal methods; no JSDoc on what a second terminal call does to a stream                                                                                      |
| `IHttpAdapter.close` / `beginDrain`        | `packages/common/src/runtime.ts:598-620`                                                    | `close(handle): Promise<void>` "Stops the server gracefully"; `beginDrain?` called once as `stop()` begins draining                                             |
| `NodeHttpAdapter.close`                    | `packages/runtime/src/adapters/node/node-http-adapter.ts:936-947`                           | sync throw on bad handle; `server.close()` not awaited; returns `Promise.resolve()`                                                                             |
| `NodeServer`                               | `node-http-adapter.ts:202-225`                                                              | `close()`, `drain?()`, `closeIdleConnections?()`; HTTP/2 TLS wraps `close` to end sessions (`:313-320`)                                                         |
| `DenoHttpAdapter.close`                    | `packages/runtime/src/adapters/deno/deno-http-adapter.ts:460-484`                           | `shutdown()` raced against 1000 ms — the bound D3 matches                                                                                                       |
| `EnvVarSpec` / `IEnvironmentApi.validate`  | `packages/common/src/plugin.ts:165-198`                                                     | `default?: string \| number \| boolean`, JSDoc "Default applied when the variable is absent"; `validate` returns `void`                                         |
| `#validateEnvironment`                     | `application.ts:2998-3040`                                                                  | absent + `default` only skips the required check; nothing is written                                                                                            |
| `IRuntimeServices.env`                     | `packages/common/src/runtime.ts:420-429`                                                    | `Readonly<Record<string, string \| undefined>>`; JSDoc "Nothing in the framework mutates the environment at runtime"; Node/Bun pass `process.env` through       |
| runtime `env` objects                      | `node-runtime.ts:101`, `deno-runtime.ts:266`, `bun-runtime.ts:198`                          | Node/Bun: the host's env object; Deno: `Deno.env.toObject()` copy; all plain writable objects                                                                   |
| `IPluginContext.options`                   | `packages/common/src/plugin.ts:571-572`; kernel `application.ts:846`                        | documented "Options the application passed to this plugin's factory"; kernel sets `options: {}` once on the one context every plugin shares; `IPlugin` has none |
| `IRequestContext`                          | `packages/common/src/http.ts:361-456`                                                       | `id`, `request`, `response`, `services`, `params`, `query`, `state`, `startTime`, `signal`, `raw?`, `defer?`; no route                                          |
| router match                               | `packages/kernel/src/router/router.ts:75-76`; `application.ts:1787-1808`                    | `entry.pattern` is "the COMPLETE registered pattern, including any group prefix"; matched in `#dispatchRoute`, after global middleware; `handle.setParams`      |
| `composeRestPlugins`                       | `packages/starters/rest-starter/src/app.ts:176-232`                                         | `@internal`, not in `index.ts`; `errorHandlerInstalled` default `false`; only `createRestApp` (`:252`) passes `true`                                            |
| `buildRestPlugins`                         | `rest-starter/src/app.ts:39-41`                                                             | public; `composeRestPlugins(options, platformFor(options))` — always `false`                                                                                    |
| microservice / full-stack factories        | `microservice-starter/src/app.ts:20-35,57-65`; `full-stack-starter/app.ts:174-180`          | build through `buildRestPlugins` / `buildMicroservicePlugins`, then add `errorHandler({ format: 'rfc9457' })`                                                   |
| microservice tier arms                     | `microservice-starter/src/app.ts:27-31`; `options.ts`                                       | `MessagingPlugin(options.messaging)` etc. always; README `:91-93` "always registered", `:122-123` "can be … omitted"                                            |
| testing `inject`                           | `packages/testing/src/inject.ts:95-121,162-175`                                             | `Request` body read with `request.text()`; no signal carried                                                                                                    |
| kernel `InjectRequest` / `inject()`        | `application.ts:175-210`, `:1255-1330`                                                      | `ip`, `method`, `url`, `headers`, `body` (bytes carried verbatim); no `signal`; builds `raw` and `InjectedRequest`                                              |
| `IRequest.signal`                          | `packages/common/src/http.ts:99`                                                            | optional on the normalized request — the slot D8 fills from the injected signal                                                                                 |
| `renderView`                               | `packages/view-plugin/src/render/render-view.ts:48-66`                                      | per request: `ctx.services.has/get(CAPABILITIES.VIEW)`, else throws                                                                                             |
| `@Render` engine                           | `packages/decorator-plugin/src/plugin/decorator-plugin.ts:502-520`                          | once at `register()`: plugin-context registry, then `ctx.container?.resolve(VIEW)`                                                                              |
| `IContainer.resolve`                       | `packages/common/src/container.ts:237-261`                                                  | `resolve<T>(token)`; the container is registered under `CAPABILITIES.DI_CONTAINER` (kernel lazy getter, `application.ts:858`)                                   |
| `ValidationService.validate`               | `packages/validation-plugin/src/services/validation-service.ts:107-124`                     | sync `safeParse` through `safeParseSchema` (`:221`); the middleware calls it (`validation-middleware.ts:233`)                                                   |
| `IValidationService.validate`              | `packages/common/src/services/validation.ts:72-77`                                          | `validate<T>(schema, data): Result<T, readonly ValidationIssue[]>` — synchronous                                                                                |
| gateway assembly                           | `packages/decorator-plugin/src/plugin/ingress-registration.ts:440-489`                      | `handlers.onMessage = …` per entry: a later entry overwrites an earlier one                                                                                     |
| `ApiTags` / `ApiOperationConfig`           | `packages/decorator-plugin/src/decorators/openapi.ts:24-38,69-73`                           | `ApiTags` is a `SetuClassDecorator`; `ApiOperationConfig` has no `tags`; the method store merges tags (probe control)                                           |
| `IRouterApi.group`                         | `packages/common/src/plugin.ts:146-153`                                                     | `group(prefix, configure)`; JSDoc "and any group middleware"                                                                                                    |
| `ILifecycleApi`                            | `packages/common/src/plugin.ts:324-400`                                                     | per-hook JSDoc; module text claims registration order for every phase                                                                                           |
| `IGrpcService.claims`                      | `packages/common/src/services/grpc.ts:205-232`; module JSDoc `:1-12`                        | "inside the configured `basePath`"; module JSDoc says the deprecated `setRpcHandler` seam is consulted                                                          |
| `maxBodyBytes`                             | `packages/runtime/src/adapters/shared/adapter-options.ts:20-32`                             | "enforced where the body is actually read"; silent on `raw.body`                                                                                                |
| `UseFilters` JSDoc                         | `packages/decorator-plugin/src/decorators/pipeline.ts:1-12,68-71`; `docs/decorators.md:811` | "Filters run last"                                                                                                                                              |
| decorator injection examples               | `packages/decorator-plugin/src/decorators/injection.ts:86,129`                              | `ICacheService` — no such type; `CAPABILITIES.CACHE` is bound to `ICacheStore` (`common/src/services/cache.ts:19`)                                              |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                             | Resolution (picked side)                                                | Doc deliverable (same PR)                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| C1  | `IRuntimeServices.env` "Nothing in the framework mutates the environment" vs ROADMAP "a declared default is applied" | D4: the kernel writes declared defaults once, at startup                | `runtime.ts` JSDoc names the startup write; `EnvVarSpec.default` JSDoc; `docs/custom-plugins.md` |
| C2  | `ILifecycleApi` "registration order" vs the LIFO stopping/shutdown code and ARCHITECTURE.md §5                       | code (LIFO for `onStopping`/`onShutdown`, registration order otherwise) | `plugin.ts` JSDoc per hook; ARCHITECTURE.md "Lifecycle Hooks" table gains an order column        |
| C3  | `IPluginContext.options` JSDoc vs the kernel's `{}`                                                                  | D5: the member is removed                                               | `plugin.ts`, PUBLIC_API.md, `common` README, CHANGELOG migration text                            |
| C4  | `composeRestPlugins` JSDoc "only `createRestApp` installs it" vs the two other starters that do                      | code (all three install `errorHandler`); D7                             | `rest-starter/src/app.ts` JSDoc; starter READMEs                                                 |
| C5  | microservice README "can be … omitted" (`:122-123`) vs "always registered" (`:91-93`) and the code                   | always registered (D13)                                                 | microservice README; full-stack README if it repeats it                                          |
| C6  | `docs/plugins.md:339` "Async validators" vs the sync-only service                                                    | D10: async rules are honoured by the middleware                         | `validation-plugin` README; `IValidationService.validate` JSDoc says it is synchronous           |
| C7  | `IGrpcService.claims` JSDoc vs the root-mount rule in `grpc-service.ts`                                              | code (root mount claims registered procedures only — deliberate)        | `common/src/services/grpc.ts` JSDoc (`grpc-plugin` is not in this lane and is not edited)        |
| C8  | `UseFilters` / `docs/decorators.md:811` "Filters run last" vs the measured order                                     | code                                                                    | `pipeline.ts` JSDoc and module order list; `docs/decorators.md`                                  |

## 3. Design decisions

Each decision below is the recommended option of a comparison presented to the maintainer; the
alternatives are in each decision's table. Every behaviour a §6 test asserts has its home here.

### 3.1 Every lifecycle hook in a shutdown phase runs (V13-281, D1)

- **Decision:** `runStopping` and `runShutdown` run every hook in their LIFO order and collect
  failures exactly as `runClose` does (one failure rethrown as itself, several as an
  `AggregateError` naming the phase). `#runShutdownSequence` captures, in order, the stopping
  failure, the `adapter.close()` failure (D3), the shutdown failure and the close failure; every
  step runs whatever an earlier one did. After the close hooks, a single captured failure is
  rethrown as itself and several as one `AggregateError('One or more shutdown steps failed.')` whose
  `errors` keep that order. Diagnostics' per-hook `failed` records are unchanged.
- **Why:** `runClose`'s own JSDoc calls the abort-on-first-failure loop a defect; one plugin that
  cannot disconnect must not keep every other plugin from releasing its resources. Applying the rule
  to all three phases and to the socket close removes the remaining places it can happen.

| Option                                                     | Hooks that run                 | Caller learns of failures       | Cost                                         |
| ---------------------------------------------------------- | ------------------------------ | ------------------------------- | -------------------------------------------- |
| **A. All three phases and the socket close (recommended)** | every hook, every phase        | one error or one AggregateError | small; one shared helper                     |
| B. Shutdown phase only (the row's literal text)            | stopping still aborts its loop | yes                             | smallest; leaves the defect in `runStopping` |
| C. Run all, log failures, resolve `stop()`                 | every hook                     | no — logs only                  | hides a failed cleanup from a caller         |

Elsewhere: Node's `server.close` and Fastify's `onClose` chain both keep closing after a failure is
reported; the `runClose` precedent here is the same rule.

- **Audit follow-up (re-audit 3, maintainer decision 2026-12-06, option A):** every phase, close
  included, runs the hooks registered when it starts. The close phase used to walk the live list, so
  a close hook that kept registering close hooks never let `stop()` settle; a hook registered during
  a phase is now never run in it, the rule Node's `EventEmitter.emit` and DOM dispatch follow.
- **Test home:** `lifecycle-manager.test.ts` (each phase: middle hook rejects → all ran, error
  identity, two rejections → `AggregateError`); `shutdown-sequence.test.ts` through a kernel app
  (`onShutdown` rejects → every later shutdown hook and every close hook ran; adapter close rejects
  → hooks ran; stopping + close both reject → one `AggregateError` in that order).

### 3.2 A buffered terminal call replaces a stream (V13-324, D2)

- **Decision:** `json()`, `text()`, `html()`, `send()` and `redirect()` clear `#streaming` and
  `#trailers` and, when they replace a stream, cancel the replaced stream (the cancel's rejection is
  observed and ignored, as `stream()` already does for trailers). `IResponse` JSDoc states it: the
  last terminal call decides the body, and a stream it replaces is cancelled so its producer stops.
  `#settleRequest` needs no change: with the flag cleared it takes the buffered path. The testing
  package's `MockResponse` (`packages/testing/src/mock-context.ts:328-395`) has the same flag bug
  (`#streaming`, `#streamBody`, `#trailers` never cleared) and gets the same fix, so a unit test on
  a mock context agrees with the kernel. (`diagnostics-plugin`'s `ProtocolResponse` refuses
  `stream()` and is unaffected.)
- **Why:** the builder's own state is wrong, so every caller that writes after `stream()` (the error
  path, `errorHandler`, a handler that changes its mind) breaks the same way; fixing the builder
  fixes them all. Cancelling the stream releases what the handler opened (an SSE connection
  registers itself on open and is released on cancel).

| Option                                                                           | `app.fetch` / `inject` after stream-then-throw | Replaced producer       | Cost                             |
| -------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------- | -------------------------------- |
| **A. Builder clears stream state and cancels the replaced stream (recommended)** | 500, same as HTTP                              | cancelled, cleanups run | small                            |
| B. Builder clears stream state only                                              | 500                                            | left open until GC      | small                            |
| C. Kernel failure path special-cases a streaming builder                         | 500 on that path only                          | depends                 | `errorHandler` path still breaks |

- **Audit follow-up F5 (re-audit 3, maintainer decision 2026-12-06, option A):** `redirect()` stored
  its URL on the header fast path unchecked, so a request-supplied target with a non-ASCII or CR/LF
  character made Node's `writeHead` throw outside every handler and exit the process. The target is
  now percent-encoded by `encodeRedirectLocation` (common) — valid escapes and URL punctuation kept,
  everything else UTF-8 encoded, idempotent — the rule Express and Koa apply through encodeurl;
  `MockResponse.redirect` uses the same function. Throwing instead (option B) would still answer a
  non-ASCII target with a 500. Review follow-up (maintainer decision 2026-12-06, option A):
  `@Redirect` encodes its literal target once at registration with the same function, and refuses
  only a blank target or one with a control character. Second review follow-up (maintainer decision
  2026-12-06, option A): the encoder drops HTTP whitespace at either end before encoding, as
  `Headers` did in 0.13.0, so a padded target still redirects where it did, with the trim an index
  scan rather than a quadratic regex. Re-audit 5 F7 (maintainer decision 2026-12-06, option A): the
  anchored already-encoded pre-check overflowed V8's regex stack at about 8 Mi kept characters, so
  it was removed; the loop returns an encoded target unchanged. Re-audit 6 passed.
- **Test home:** `response.test.ts` (each buffered terminal after `stream()`: `snapshot()` buffered,
  trailers gone, replaced stream's `cancel` called once); `stream-then-throw.test.ts` through a
  kernel app: `app.fetch` and `inject` answer 500 with and without `errorHandler`, for a plain
  stream and an SSE-shaped stream whose `cancel` records the call.

### 3.3 `stop()` resolves once the server has closed (V13-290, V13-325, D3)

- **Decision:** `NodeHttpAdapter.close()` is `async` (a bad handle rejects) and resolves only when
  the server's `close` callback fires. It calls `server.close(cb)` and `closeIdleConnections()`,
  waits for the callback up to 1000 ms (the Deno adapter's bound), then calls
  `closeAllConnections()` on whatever is still open and waits for the callback, which then fires
  promptly. `NodeServer` gains `closeAllConnections?()`; the HTTP/2 listeners end their sessions in
  their wrapped `close` as today. In the kernel, `#runShutdownSequence` starts the close where it
  does now as `Promise.resolve().then(() => adapter.close(handle))` with its rejection captured at
  once (so a close that fails while the hooks run is never an unhandled rejection, and a synchronous
  throw cannot escape), runs the shutdown and close hooks, and awaits the close promise after them,
  so the hooks that end long-lived connections (SSE, WebSocket) run inside the 1000 ms window
  instead of being cut by it. `IHttpAdapter.close` JSDoc, worded to hold for every adapter: "Stops
  accepting new connections at once and returns a promise that settles when the adapter has finished
  closing; how long it waits for open connections, and whether it then ends them, is the adapter's
  own bound (Node and Bun end them after 1000 ms; Deno stops waiting after 1000 ms)."
  `BunHttpAdapter.close()` (V13-325) follows the same rule: `async` (a bad handle rejects), awaits
  `server.stop()` up to 1000 ms, then `server.stop(true)` (close active connections) and awaits
  that. **Measured in review round 2 (Bun 1.4.5):** Bun's graceful stop already closes idle
  keep-alive and already-answered connections; a request whose handler never settles keeps it
  pending, and the forced stop then ends it. The real-Bun test drives that shape in a Bun child
  process (`runtime-edges-bun-deno.test.ts`), since the package suite runs on Node. **Upgraded
  connections (B1):** `closeAllConnections()` does not destroy sockets upgraded to WebSocket or
  HTTP/2 (Node docs), so after the first bound the Node adapter also calls `session.destroy()` on
  every tracked HTTP/2 session and `terminate()` on every remaining WebSocket client of each `ws`
  server (`node-ws-upgrader.ts:474-477`). `NodeServer.close` is widened to `close(callback?)`; the
  cleartext HTTP/2 listener's `close(callback?)` (`node-http2-listener.ts:245-251`) calls back once
  its outer and both inner servers have closed. A last 1000 ms bound then resolves `close()`
  regardless and reports a warning through the adapter's error sink, so `stop()` always finishes.
  Tests hold a WebSocket and an h2c stream across `stop()`.
- **Why:** the row is that `stop()` returns while the server is still open and a held connection
  stays open indefinitely; a bounded force-close ends both. Awaiting after the hooks keeps today's
  graceful end of SSE and WebSocket connections.

| Option                                                      | `stop()` resolves        | Held connection     | Open SSE stream at stop                           | Cost                   |
| ----------------------------------------------------------- | ------------------------ | ------------------- | ------------------------------------------------- | ---------------------- |
| **A. Bounded close, awaited after the hooks (recommended)** | after the server closed  | ended after ≤ 1 s   | ended by its plugin's `onClose`                   | adapter + kernel order |
| B. Bounded close awaited where it is now, before the hooks  | after the server closed  | ended after ≤ 1 s   | reset by the force-close, 1 s added to every stop | adapter only           |
| C. Await `server.close` with no bound                       | never, while one is held | holds `stop()` open | holds `stop()` open                               | adapter only           |

Elsewhere: Node's `server.close(cb)` fires its callback only after every connection ends, which is
why a bound plus `closeAllConnections()` (Node ≥ 18.2) is the common shape.

- **Test home:** `node-http-adapter-close.test.ts` (real socket: half-sent request held → `close()`
  resolves within the bound and the socket is ended; idle keep-alive → resolves at once; bad handle
  → rejects, does not throw); `shutdown-sequence.test.ts` (the close promise is awaited after the
  close hooks; an `onClose` hook that ends a stream runs before the force-close).

### 3.4 A declared environment default is applied (V13-291, D4)

- **Decision:** during `#validateEnvironment` (after every plugin has registered, before `onInit`),
  a declared variable that is absent and has a `default` is written into `runtime.env` as
  `String(default)`, and the type check then runs on that value, so a default that does not match
  its declared `type` is a violation like a mistyped present value. A present value is never
  replaced. When the runtime's `env` object refuses the write (frozen), start fails with a violation
  naming the variable and the plugin. On Node and Bun this writes `process.env`; on Deno the
  snapshot object; on Workers the runtime's own fresh `vars` object (`cf-runtime.ts:59,84`), which
  lives only as long as that runtime. Tests that write `process.env` restore it in `afterEach`,
  because the Vitest worker shares it. **Visibility (A1):** the write happens after every plugin has
  registered, so code reading `runtime.env` from `onInit` on sees the default; `config.get` does
  not, because `ConfigPlugin.register()` snapshots the environment when it registers
  (`config-plugin/src/plugin/config-plugin.ts:80`, `services/env-loader.ts:105`) and ConfigPlugin is
  outside this lane. The `EnvVarSpec.default` JSDoc says exactly this. **Merge first (review round
  1, maintainer 2026-12-05, option A):** every plugin's specs are merged before anything is written:
  a variable is required when any spec requires it and none gives a default; two different defaults
  for one absent variable fail the start, naming both plugins and both values (equal defaults are
  fine); defaults are type-checked, and they are written only when there are no violations, so a
  failed start writes nothing.
- **Why:** ROADMAP's outcome for this letter is "a declared environment default is applied"; writing
  it into `runtime.env` once, after registration, gives one order-independent rule inside the lane.

| Option                                                               | `runtime.env[key]` | `config.get(key)`                         | Contract change                               |
| -------------------------------------------------------------------- | ------------------ | ----------------------------------------- | --------------------------------------------- |
| **A. Write the default into `runtime.env` at startup (recommended)** | the default        | not seen (snapshot taken at its register) | `runtime.env` JSDoc names the startup write   |
| B. Remove `EnvVarSpec.default`                                       | `undefined`        | `undefined`                               | breaking removal; migration `required: false` |
| C. JSDoc: default only skips the required check                      | `undefined`        | `undefined`                               | none; the field stays near-dead               |

Elsewhere: schema-based env loaders (envalid, a Zod `default()`) return parsed values with defaults
applied; this kernel has no returned value, so the environment is where they land.

- **Test home:** `environment-defaults.test.ts` (absent + default → written as string; present value
  kept; `type: 'number'` default `'x'` → violation; frozen env → named violation; required without
  default still refused).

### 3.5 `IPluginContext.options` is removed (V13-309, D5)

- **Decision:** remove `options` from `IPluginContext` and the kernel's `options: {}`. CHANGELOG
  migration: read options from the factory's closure (`MyPlugin(options)` already has them). Fixture
  lines removed in 15 packages' tests (see the dependency note at the top).
- **Why:** the kernel cannot see a factory's options (`IPlugin` carries none) and one context object
  is shared by every plugin, so the field can never be filled per plugin; AI_GUIDELINES §9 deletes
  an export with no reader during prerelease.

| Option                                                     | Truthful | Lanes touched                                   | Breaking for implementors         |
| ---------------------------------------------------------- | -------- | ----------------------------------------------- | --------------------------------- |
| **A. Remove the member (recommended)**                     | yes      | 15 packages' test fixtures (one line each)      | yes — hand-built contexts; 0.14.0 |
| B. JSDoc: "always an empty object"                         | yes      | none                                            | no; dead surface stays            |
| C. Add `IPlugin.options` and fill `ctx.options` per plugin | yes      | every plugin, to be honest for first-party ones | no; adds surface nobody needs     |

- **Test home:** `application.test.ts` asserts the kernel context has no `options` key; the type
  removal is checked by `pnpm run check`.

### 3.6 The request context names the matched route template (V13-289 kernel half, D6)

- **Decision:** `IRequestContext` gains `readonly route?: string`: the complete registered pattern
  of the matched HTTP route, group prefix included (`/users/:id`). The kernel sets it in
  `#dispatchRoute` (the only place routes are matched; the dispatch and fast paths both go through
  it) after the `DispatchedRequest.expectedRoute` 404 check (`application.ts:1794-1801`), before
  route middleware, through the context handle (as `setParams` does). It is `undefined` before
  routing (global middleware before `next()`), on a 404, and for requests claimed by gRPC or a
  WebSocket upgrade. A global middleware reads it after `await next()`.
- **Why:** telemetry needs a bounded, id-free route name; the kernel already holds `entry.pattern`.
  An optional member does not break existing `IRequestContext` implementations.

| Option                                                  | Reader               | Type-safe | Contract change                              |
| ------------------------------------------------------- | -------------------- | --------- | -------------------------------------------- |
| **A. Optional `ctx.route` (recommended)**               | `ctx.route`          | yes       | additive optional member                     |
| B. A `common` state key (`ROUTE_TEMPLATE_STATE_KEY`)    | `ctx.state.get(KEY)` | no        | additive constant                            |
| C. Method on the request (`ctx.request.routePattern()`) | per call             | yes       | adds to `IRequest`, which adapters implement |

Elsewhere: Express `req.route.path`, Fastify `request.routeOptions.url` and Hono `routePath(c)` all
expose the matched template on the request object.

- **Test home:** `route-template.test.ts` (param route, group prefix, 404 → undefined, read after
  `next()` in a global middleware, read in route middleware).

### 3.7 Every starter that installs `errorHandler` documents Problem Details (V13-292, D7)

- **Decision:** `buildRestPlugins(options, composition?)`,
  `buildMicroservicePlugins(options, composition?)` and
  `buildFullStackPlugins(options, composition?)` take an optional second argument
  `StarterComposition` (`{ readonly errorHandlerInstalled?: boolean }`, exported by `rest-starter`
  and re-exported by the other two), forwarded down to `composeRestPlugins`, through
  `composeFullStackPlugins` (`full-stack-starter/src/app.ts:112`) on the full-stack path.
  `createFullStackAppFromConfig` already calls `createFullStackApp` (`from-config.ts:179`) and needs
  no change of its own. `createMicroserviceApp` and `createFullStackApp` pass
  `{ errorHandlerInstalled: true }`, as `createRestApp` does. Default `false`, so a caller
  assembling its own list keeps today's document unless it says it installs the handler.
- **Why:** the starters already answer in Problem Details; the document must say so. The flag has to
  cross the package boundary, and `composeRestPlugins` is internal.

| Option                                                                     | Microservice/full-stack document | Public surface                                        |
| -------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------- |
| **A. Optional `composition` argument on the three builders (recommended)** | `ProblemDetails`                 | one option type, three signatures                     |
| B. Export `composeRestPlugins`                                             | `ProblemDetails`                 | exposes the platform parameter                        |
| C. Move `errorHandler` into the builders' plugin list                      | `ProblemDetails`                 | changes what `build*Plugins` returns for every caller |

- **Test home:** `starter-error-schema.test.ts` in each of the microservice and full-stack starters
  (400 documented with `application/problem+json` → `#/components/schemas/ProblemDetails`;
  `build*Plugins(options)` without the flag keeps the plain document).

### 3.8 The testing `inject` keeps bytes and the signal (V13-293, D8)

- **Decision:** `normalizeWebRequest` reads `new Uint8Array(await request.arrayBuffer())` (no
  content-type default for bytes; the `Request`'s own header is copied as today) and carries
  `request.signal`. The kernel `InjectRequest` gains `signal?: AbortSignal`, threaded into the `raw`
  `Request` and into `InjectedRequest` (`packages/kernel/src/application/inject-body.ts:144-189`,
  which gains a `signal` constructor parameter and member), so `ctx.signal` is that signal (an
  already aborted one included). A pre-aborted signal makes the context report the abort
  (`request-context.ts:246-268`), exactly as a real client that left; the test asserts that report.
- **Why:** `text()` decodes bytes as UTF-8, which is the corruption; the signal has no slot today.

| Option                                                         | Binary body | Signal | Public surface                        |
| -------------------------------------------------------------- | ----------- | ------ | ------------------------------------- |
| **A. Bytes in testing + `InjectRequest.signal` (recommended)** | identical   | seen   | one optional field on `InjectRequest` |
| B. Testing calls `app.fetch(request)` and adapts the response  | identical   | seen   | none; needs a registered HTTP adapter |
| C. Bytes only                                                  | identical   | lost   | none                                  |

- **Test home:** testing `inject.test.ts` (testing: 9 bytes incl. invalid UTF-8 arrive identical;
  pre-aborted signal → `ctx.signal.aborted`); kernel `inject-signal.test.ts` (`signal` reaches
  `ctx.signal` and `raw.signal`).

### 3.9 One view-engine lookup for `renderView` and `@Render` (V13-303, D9)

- **Decision:** `common` exports
  `resolveViewEngine(services: IServiceRegistry): IViewEngine | undefined` — the registry's
  `CAPABILITIES.VIEW`, else `CAPABILITIES.DI_CONTAINER`'s `resolve(CAPABILITIES.VIEW)` when that
  container's `has(CAPABILITIES.VIEW)` is true (`common/src/container.ts:271`), else `undefined`.
  **(D1)** A container that has the token but fails to construct the engine propagates its error,
  rather than being reported as a missing provider. `renderView` calls it with `ctx.services` per
  request; `@Render` calls it with the request's `ctx.services` per request, and keeps its
  register-time refusal (it calls the same helper with the plugin context's registry to decide). The
  local `resolveViewEngine(ctx: IPluginContext)` (`decorator-plugin.ts:502-520`) is deleted, and
  `RenderRoute.engine` (`:523-526`) is no longer resolved at registration. Both throw their existing
  messages when it returns `undefined`. **Boot check (review rounds 1–3):** the register-time
  refusal resolves the engine (does not only test presence) and does so only when a `@Render` route
  exists, so an application with no rendered route never builds it and an engine that cannot be
  built from the root container (request-scoped, throwing constructor) fails the start with its own
  error. A `ContainerValidationError` from a container that is still open (the engine's dependency
  registers in a later plugin) counts as present, and the engine is resolved once more in a nested
  `onBootstrap` hook after DiPlugin closes the container, so it still fails the start when it cannot
  be built. Test home: `render-boot-check.test.ts`.
- **Why:** both entry points then read one implementation from the same registry at the same time,
  which is what their JSDoc already promises; a per-request override reaches both, and so does a
  container-supplied engine.

| Option                                                                   | Container engine | Per-request override | Surface                |
| ------------------------------------------------------------------------ | ---------------- | -------------------- | ---------------------- |
| **A. Shared `resolveViewEngine` in `common`, per request (recommended)** | both             | both                 | one `common` helper    |
| B. `@Render` per request from `ctx.services` only; drop the container    | neither          | both                 | removes a working case |
| C. JSDoc states the difference                                           | `@Render` only   | `renderView` only    | none                   |

- **Test home:** `view-engine-resolve.test.ts` (common: registry, container, both, neither, throwing
  container); `both-entry-points.test.ts` extended with the container-only and per-request-override
  cases (identical bytes from both).

### 3.10 Async validation rules are honoured by the middleware (V13-304, D10)

- **Decision (C1):** `IValidationService` gains an optional
  `validateAsync?<T>(schema, data): Promise<Result<T, readonly ValidationIssue[]>>`. The validation
  middleware calls `service.validateAsync` when the service has it and `service.validate` otherwise,
  so a third-party service keeps working on the sync path. `ValidationService.validateAsync` parses
  with `safeParseAsync` when the schema exposes it, else `safeParse`; both methods share one
  internal issue mapper. Sync `validate()` given a schema with an async rule throws a `TypeError`
  naming `validateAsync` and the middleware, detected by the thrown error's constructor name
  `$ZodAsyncError` (`zod/v4/core/core.js:124`; it sets no `name`) and carrying it as `cause`; any
  other throw propagates unchanged. A rejected refinement is a 400 with the issues; an exception
  thrown inside a refinement propagates (opaque 500), as a thrown sync refinement does today.
  **Security audit F1 (maintainer 2026-12-06, option A, kept after the impact was corrected):** a
  synchronous parse of a schema with asynchronous rules starts them and leaves their promises
  unobserved, so a rejecting rule was an unhandled rejection that ends the process. The middleware
  therefore parses any schema that exposes `safeParseAsync` (every Zod schema) asynchronously itself
  when the service has no `validateAsync`; such a custom service's `validate` does not run for Zod
  schemas through `createValidationMiddleware`, which the JSDoc, PUBLIC_API, CHANGELOG and upgrade
  guide state, with `validateAsync` as the way to keep it.
- **Why:** the route path is already async, so async rules cost nothing there; the optional member
  breaks no implementor, and the sync method's limit is named.

| Option                                                                              | Async rule on a route | `validate()` with async schema | Contract change                    |
| ----------------------------------------------------------------------------------- | --------------------- | ------------------------------ | ---------------------------------- |
| **A. Middleware uses `safeParseAsync`; `validate()` names its limit (recommended)** | 400 / 200             | named `TypeError`              | JSDoc only                         |
| B. Add `validateAsync` to `IValidationService`                                      | 400 / 200             | unchanged                      | new member on a `common` interface |
| C. Docs drop "Async validators"                                                     | 500                   | library error                  | none                               |

Elsewhere: Zod itself requires `parseAsync`/`safeParseAsync` for async refinements and throws from
the synchronous parse.

- **Test home:** `async-rules.test.ts` (route: async refine failing → 400 with the issue, passing →
  200; throwing refine → 500; `validate()` with an async schema → the named `TypeError`; a
  `safeParse`-only schema still works).

### 3.11 One handler per gateway event (V13-306, D11)

- **Decision:** `registerIngresses` (`ingress-registration.ts:227`) refuses, at boot, a second
  `@OnOpen`, `@OnMessage` or `@OnClose` on one gateway class, with an `Error` naming the class, the
  decorator and both methods.
- **Why:** the WebSocket handler record holds one function per event; a silent overwrite drops a
  handler with no signal.

| Option                              | Two `@OnMessage`               | Cost   |
| ----------------------------------- | ------------------------------ | ------ |
| **A. Refuse at boot (recommended)** | start fails, both named        | small  |
| B. Log a warning, keep the last     | one handler silently dropped   | small  |
| C. Call both in order               | new semantics nobody asked for | medium |

- **Test home:** `gateway-handlers.test.ts` (two `@OnMessage` → start rejects with both method
  names; one of each event → registered).

### 3.12 Method-level OpenAPI tags (V13-318, D12)

- **Decision:** `ApiTags` becomes a class-or-method decorator (`SetuClassOrMethodDecorator`); on a
  method it merges into the method's OpenAPI metadata. `ApiOperationConfig` gains
  `readonly tags?: readonly string[]`, merged the same way. The document lists class tags, then
  method tags, without duplicates: the merge at `decorator-plugin.ts:676` (today a plain
  concatenation) de-duplicates, and `ApiOperation` merges its `tags` into any already on the method.
- **Why:** the store and the document already merge method tags (probe control); only the two
  decorators failed to write them, while the JSDoc says they merge.

| Option                                      | `@ApiTags` on a method | `@ApiOperation({ tags })` | Surface                     |
| ------------------------------------------- | ---------------------- | ------------------------- | --------------------------- |
| **A. Both write method tags (recommended)** | merged                 | merged                    | one widened type, one field |
| B. JSDoc: class tags only                   | refused by type        | refused by type           | none                        |

- **Test home:** `method-tags.test.ts` (both forms → `["Users","MethodTag"]`; duplicate tag once).

### 3.13 Microservice tier plugins are always registered (V13-322, D13)

- **Decision:** the four tier plugins stay always registered; `null` for any tier arm is treated as
  absent (plugin defaults), so it no longer throws; the starter normalises it
  (`options.telemetry ?? undefined` and the same for the other three,
  `microservice-starter/src/app.ts:28-31`), so `telemetry-plugin` and the others, outside this lane,
  are not touched. The README's "can be … omitted" sentence is replaced with what the code does, and
  the options' JSDoc says each arm configures, never removes.
- **Why:** a working service with no arguments is the starter's stated purpose (README `:91-93`);
  omission would be new capability in a fix letter.

| Option                                                    | `null`      | Omit a tier | Surface                              |
| --------------------------------------------------------- | ----------- | ----------- | ------------------------------------ |
| **A. Always registered; `null` = defaults (recommended)** | defaults    | no          | none                                 |
| B. `false` omits a tier                                   | defaults    | yes         | widened option types, new capability |
| C. `null` refused with a named error                      | named error | no          | none                                 |

- **Test home:** `microservice-tiers.test.ts` (`null` per arm → starts with the plugin registered).

### 3.14 `group()` takes no middleware, and says so (V13-319, D14)

- **Decision:** `IRouterApi.group` JSDoc: routes share the prefix only; route middleware is set per
  route (`RouteDefinition.middleware`). The kernel's `group` throws a `TypeError` when called with a
  third argument, naming per-route `middleware` as the way to share a guard.
- **Why:** a JavaScript caller passing a guard that is silently dropped serves an unguarded route.

| Option                                                        | JS caller passing a guard | Cost           |
| ------------------------------------------------------------- | ------------------------- | -------------- |
| **A. JSDoc plus a refusal of a third argument (recommended)** | start fails, named        | small          |
| B. JSDoc only                                                 | route unguarded, silently | none           |
| C. Implement group middleware                                 | guarded                   | new capability |

- **Test home:** `router.test.ts` (third argument → `TypeError`; two arguments unchanged).

### 3.15 Documentation rows (V13-312, V13-313 `common` half, V13-315, V13-317, V13-320, V13-311 `decorator-plugin` half)

- **Decision:** text only, each asserted where a test can read it:
  - V13-312: `ILifecycleApi` per-hook JSDoc states the order: `onStopping` and `onShutdown` LIFO,
    every other phase registration order; ARCHITECTURE.md's hook table gains an order column.
  - V13-313: the `grpc.ts` module JSDoc drops the `setRpcHandler` sentence and names
    `IGrpcService.claims` / `handleRequest` as the seam the kernel calls.
  - V13-315: `claims` JSDoc: under a `basePath`, every path inside it; at the root mount, only
    registered procedures, so an unknown root path keeps the kernel's 404.
  - V13-317: `UseFilters` and the module order list give the measured order (guards, roles and
    policies, interceptors, middleware, filters, then validation, idempotency and the MCP brand,
    then the handler), and `docs/decorators.md:811` matches.
  - V13-320: `IRequest.raw` / `IRequestContext.raw` and `maxBodyBytes` JSDoc (adapter options,
    RuntimePlugin README) state that `raw.body` is not bounded by `maxBodyBytes`; use `bytes()`,
    `text()`, `json()` or `form()` for a bounded read.
  - V13-311: `injection.ts` examples use `ICacheStore`.
- **Why:** each row is a claim the code contradicts; the code is right in each.
- **Test home:** `pipeline-order.test.ts` asserts the order the JSDoc states (the probe's table as
  data); `lifecycle-order.test.ts` asserts the per-phase order as data; the fence and docs gates
  (`check:docs`) cover the edited examples.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** `IPluginContext.options` is removed (D5): a hand-built plugin context
that sets `options` no longer type-checks. Ships in minor 0.14.0. Every other change is additive or
behavioural.

| Exported symbol                                                                      | Kind             | Consumer / real code path that READS it                                                                                                     |
| ------------------------------------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `IRequestContext.route` (common, new)                                                | interface member | kernel sets it in `#dispatchRoute`; M143k's telemetry middleware reads it (V13-289 half)                                                    |
| `resolveViewEngine` (common, new)                                                    | function         | `renderView` (view-plugin) and the `@Render` route (decorator-plugin), per request                                                          |
| `IPluginContext.options` (common, removed)                                           | interface member | none — removed (D5)                                                                                                                         |
| `InjectRequest.signal` (kernel, new)                                                 | interface member | `Application.inject` threads it into `raw` and `IRequest.signal`; testing `inject` sets it                                                  |
| `StarterComposition` (rest-starter, new; re-exported by microservice and full-stack) | type             | `buildRestPlugins` → `composeRestPlugins`; the microservice and full-stack factories pass it                                                |
| `buildRestPlugins` / `buildMicroservicePlugins` / `buildFullStackPlugins` (changed)  | function         | second optional argument read by `composeRestPlugins`                                                                                       |
| `ApiTags` (decorator-plugin, widened)                                                | decorator        | method form writes method OpenAPI metadata read by the openapi document builder                                                             |
| `ApiOperationConfig.tags` (decorator-plugin, new)                                    | option field     | `ApiOperation` writes it to the method metadata read by the document builder                                                                |
| `NodeServer.closeAllConnections` (runtime, internal type)                            | interface member | `NodeHttpAdapter.close` after the bound                                                                                                     |
| `IValidationService.validateAsync` (common, new optional member)                     | interface member | the validation middleware calls it when present; `ValidationService` implements it                                                          |
| `encodeRedirectLocation` (common, new)                                               | function         | the kernel's `ResponseBuilder.redirect`, the testing package's `MockResponse.redirect` and the decorator plugin's `validateResponseShaping` |

Unchanged signatures, changed behaviour (each in CHANGELOG and PUBLIC_API.md): `IResponse` buffered
terminals after `stream()` (D2); `IHttpAdapter.close` resolves once closed (D3);
`EnvVarSpec.default` applied (D4); `IRouterApi.group` refuses a third argument (D14);
`IValidationService.validate` names its async limit (D10, beside the new optional `validateAsync`);
`ILifecycleApi` shutdown phases run every hook (D1); `IResponse.redirect` percent-encodes its target
(D2, audit F5).

### 4.1 Options — every option names its consumer

| Option                                     | Consumer                                   | Behavior (per implementation)                                                        |
| ------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------ |
| `StarterComposition.errorHandlerInstalled` | `composeRestPlugins` → `openApiOptionsFor` | `true` and an `rfc9457` validation format → the document references `ProblemDetails` |
| `ApiOperationConfig.tags`                  | `ApiOperation` decorator                   | merged after class tags, deduplicated                                                |
| `InjectRequest.signal`                     | `Application.inject`                       | becomes `ctx.signal` and `ctx.request.raw.signal`                                    |
| `EnvVarSpec.default`                       | `#validateEnvironment`                     | written as a string when absent, then type-checked                                   |

## 5. Implementation files

| File                                                                                                                                                     | Purpose                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `packages/kernel/src/lifecycle/lifecycle-manager.ts`                                                                                                     | D1: shared run-all helper for stopping, shutdown and close                                         |
| `packages/kernel/src/application/application.ts`                                                                                                         | D1/D3 shutdown order and error collection; D4 env defaults; D5 context; D6 route; D8 inject signal |
| `packages/kernel/src/context/response.ts`                                                                                                                | D2 buffered terminals clear and cancel                                                             |
| `packages/kernel/src/context/request-context.ts`                                                                                                         | D6 route setter on the context handle, beside `setParams`                                          |
| `packages/kernel/src/router/router.ts`                                                                                                                   | D14 `group` refusal (`:482`, `:734`)                                                               |
| `packages/runtime/src/adapters/node/node-http-adapter.ts`                                                                                                | D3 bounded close                                                                                   |
| `packages/runtime/src/adapters/bun/bun-http-adapter.ts`                                                                                                  | D3 bounded close on Bun (V13-325)                                                                  |
| `packages/common/src/http.ts`                                                                                                                            | D6 `route`; D2 `IResponse` JSDoc; V13-320 `raw` JSDoc                                              |
| `packages/common/src/plugin.ts`                                                                                                                          | D5 removal; D4/D14/V13-312 JSDoc                                                                   |
| `packages/common/src/runtime.ts`                                                                                                                         | D3 `close` JSDoc; D4 `env` JSDoc                                                                   |
| `packages/common/src/services/view.ts` + `src/index.ts`                                                                                                  | D9 `resolveViewEngine` beside `IViewEngine`                                                        |
| `packages/common/src/services/grpc.ts`                                                                                                                   | V13-313 / V13-315 JSDoc                                                                            |
| `packages/common/src/services/validation.ts`                                                                                                             | D10 JSDoc                                                                                          |
| `packages/testing/src/inject.ts`                                                                                                                         | D8 bytes and signal                                                                                |
| `packages/testing/src/mock-context.ts`                                                                                                                   | D2 on `MockResponse`                                                                               |
| `packages/kernel/src/application/inject-body.ts`                                                                                                         | D8 `InjectedRequest` carries the signal                                                            |
| `packages/view-plugin/src/render/render-view.ts`                                                                                                         | D9                                                                                                 |
| `packages/decorator-plugin/src/plugin/decorator-plugin.ts`                                                                                               | D9 per-request lookup                                                                              |
| `packages/decorator-plugin/src/plugin/ingress-registration.ts`                                                                                           | D11                                                                                                |
| `packages/decorator-plugin/src/decorators/openapi.ts`                                                                                                    | D12 (with the de-duplicating merge at `decorator-plugin.ts:676`)                                   |
| `packages/decorator-plugin/src/decorators/pipeline.ts`, `injection.ts`                                                                                   | V13-317, V13-311 text                                                                              |
| `packages/validation-plugin/src/services/validation-service.ts`, `middleware/validation-middleware.ts`                                                   | D10                                                                                                |
| `packages/runtime/src/adapters/shared/adapter-options.ts`                                                                                                | V13-320 text                                                                                       |
| `packages/starters/rest-starter/src/app.ts`, `index.ts`                                                                                                  | D7                                                                                                 |
| `packages/starters/microservice-starter/src/app.ts`, `index.ts`, `options.ts`, README                                                                    | D7, D13                                                                                            |
| `packages/starters/full-stack-starter/src/app.ts`, `from-config.ts`, `index.ts`, README                                                                  | D7                                                                                                 |
| test fixtures in 15 packages (one line each)                                                                                                             | D5                                                                                                 |
| `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md`, `ARCHITECTURE.md`, `docs/decorators.md`, `docs/custom-plugins.md`, package READMEs and agent cards | every behaviour and surface change above                                                           |
| `ROADMAP.md`, `CLAUDE.md`                                                                                                                                | V13-324 and V13-325 rows (17 → 19), totals 291 → 293; status flip at the end                       |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                | src covered                                         | Key assertions (and the signature each call type-checks against)                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/kernel/test/unit/lifecycle-manager.test.ts` (extended)                                                         | `lifecycle-manager.ts`                              | D1 per phase; `runShutdown(): Promise<void>`                                                                                                                                                    |
| `packages/kernel/test/integration/shutdown-sequence.test.ts` (new)                                                       | `application.ts` shutdown path                      | D1 aggregation order; D3 close awaited after hooks; adapter fake whose `close` rejects                                                                                                          |
| `packages/kernel/test/unit/response.test.ts` (extended)                                                                  | `response.ts`                                       | D2 for all five buffered terminals                                                                                                                                                              |
| `packages/kernel/test/integration/stream-then-throw.test.ts` (new)                                                       | `application.ts` settle path                        | V13-324: `app.fetch` and `inject` 500, with and without a responder                                                                                                                             |
| `packages/kernel/test/integration/environment-defaults.test.ts` (new)                                                    | `application.ts` `#validateEnvironment`             | D4                                                                                                                                                                                              |
| `packages/kernel/test/integration/application.test.ts` (extended)                                                        | `application.ts` context                            | D5 no `options` key                                                                                                                                                                             |
| `packages/kernel/test/integration/route-template.test.ts` (new)                                                          | `application.ts`, context handle                    | D6                                                                                                                                                                                              |
| `packages/kernel/test/unit/inject-signal.test.ts` (new)                                                                  | `application.ts` `inject`, `inject-body.ts`         | D8 `inject({ …, signal })`                                                                                                                                                                      |
| `packages/kernel/test/unit/router.test.ts` (extended)                                                                    | router / `group`                                    | D14                                                                                                                                                                                             |
| `packages/kernel/test/integration/lifecycle-order.test.ts` (new)                                                         | lifecycle                                           | V13-312 order as data                                                                                                                                                                           |
| `packages/runtime/test/integration/node-http-adapter-close.test.ts` (new)                                                | `node-http-adapter.ts`                              | D3 real sockets; Deno lane unaffected (no Deno source change)                                                                                                                                   |
| `packages/runtime/test/unit/bun-http-adapter.test.ts` (extended)                                                         | `bun-http-adapter.ts`                               | V13-325 with a fake `Bun.serve` server whose `stop()` promise stays pending until `stop(true)`; bad handle rejects; plus a guarded real-Bun run of the probe shape                              |
| `packages/common/test/unit/view-engine-resolve.test.ts` (new)                                                            | `resolveViewEngine` in `services/view.ts`           | D9 four cases plus a throwing container                                                                                                                                                         |
| `packages/testing/test/unit/inject.test.ts` (extended)                                                                   | `inject.ts`                                         | D8                                                                                                                                                                                              |
| `packages/testing/test/unit/mock-context.test.ts` (extended)                                                             | `mock-context.ts`                                   | D2 on `MockResponse`: each buffered terminal after `stream()`                                                                                                                                   |
| `packages/view-plugin/test/unit/custom-engine.test.ts` (extended)                                                        | `render-view.ts`                                    | D9 container-only engine renders                                                                                                                                                                |
| `packages/decorator-plugin/test/integration/render-service-engine.test.ts`, `render-missing-provider.test.ts` (extended) | `decorator-plugin.ts`                               | D9: container-only engine and per-request override through `@Render`; refusal still at boot                                                                                                     |
| `packages/decorator-plugin/test/integration/render-boot-check.test.ts` (new)                                             | `decorator-plugin.ts`                               | D9 boot check: no `@Render` route builds nothing; a throwing or request-scoped engine fails the start; a late-dependency engine starts and renders, and fails the start when it cannot be built |
| `packages/view-plugin/test/integration/both-entry-points.test.ts` (extended)                                             | (asserts both entry points agree)                   | D9 identical bytes, override and container cases                                                                                                                                                |
| `packages/decorator-plugin/test/integration/gateway-handlers.test.ts` (new)                                              | `ingress-registration.ts`                           | D11                                                                                                                                                                                             |
| `packages/decorator-plugin/test/unit/method-tags.test.ts` (new)                                                          | `openapi.ts`                                        | D12                                                                                                                                                                                             |
| `packages/decorator-plugin/test/integration/pipeline-order.test.ts` (new)                                                | (asserts documented order)                          | V13-317 order as data                                                                                                                                                                           |
| `packages/validation-plugin/test/integration/async-rules.test.ts` (new)                                                  | `validation-service.ts`, `validation-middleware.ts` | D10                                                                                                                                                                                             |
| `packages/starters/microservice-starter/test/integration/starter-error-schema.test.ts` (new)                             | microservice `app.ts`                               | D7                                                                                                                                                                                              |
| `packages/starters/full-stack-starter/test/integration/starter-error-schema.test.ts` (new)                               | full-stack `app.ts`, `from-config.ts`               | D7                                                                                                                                                                                              |
| `packages/starters/rest-starter/test/unit/app.test.ts` (extended)                                                        | rest `app.ts`                                       | D7 flag default `false`                                                                                                                                                                         |
| `packages/starters/microservice-starter/test/unit/microservice-tiers.test.ts` (new)                                      | microservice `app.ts`                               | D13                                                                                                                                                                                             |

Every fix's test fails on `646e18dc1` and passes after it (shown per row in the hand-back). The
probes in §0.1 are re-run after the fixes and must flip.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143s-pipeline-lane
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage kernel runtime common testing decorator-plugin view-plugin validation-plugin openapi-plugin rest-starter microservice-starter full-stack-starter
pnpm run test:deno-lane     # runtime code changed
pnpm run ci:local --include compat --include node-build   # through setu-suite-queue, one at a time
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
pnpm run check:versions && pnpm run audit:ci && pnpm run check:browser
```

Every suite runs through `setu-suite-queue`, never two at once, and the CLI member is never run
unsharded. Then the code-review and docs-claims passes, the fresh-context security audit (§10), and
the CodeRabbit CLI until clean.

## 8. Risks & mitigations

- D3 changes when the kernel awaits the socket close → the 1000 ms bound is measured in the close
  test, and the existing drain and SSE/WebSocket shutdown suites are part of the targeted run.
- D2 cancels a stream a handler replaced → a producer whose `cancel` throws or hangs must not affect
  the buffered answer: the cancel is started and its rejection observed, never awaited.
- D4 writes `process.env` on Node and Bun → only absent, declared variables, once, at startup; a
  test asserts a present value is untouched.
- D5 edits test fixtures in two packages of a running lane → those two lines wait for M143u's merge.
- D10 changes the middleware's parse to async for schemas with `safeParseAsync` → the per-request
  cost is one awaited call on a path that already awaits; measured against the existing validation
  suite.
- Shared files (`CHANGELOG.md`, `PUBLIC_API.md`, `docs/upgrading.md`, ROADMAP Progress Tracking,
  CLAUDE.md status) → one entry for this letter; `develop` merged before the final gate run, both
  sides kept.

## 9. Out of scope

- The telemetry half of V13-289 — M143k (CLI lane).
- The `cloudflare-plugin` half of V13-313 — M143v.
- A bounded streaming request-body reader (V13-320 asks for documentation; a new reader is new
  capability) — not scheduled; M150 is the feature-gap milestone for the HTTP pipeline.
- Omitting a microservice tier plugin (D13 option B) — new capability, not scheduled.

## 10. Design security review

The committed-tree security audit runs before merge, following
`.roo/skills/security-audit/SKILL.md`, in a fresh context handed only this plan, the branch, the
commit and the reports. **Assets.** The error body a client receives (no internal detail); the
process's ability to stop and release resources; the guarantees a route's guards and validation
give; the environment the process starts with; the bounded read of a request body.

**Attackers and faults.** A client holding a half-sent request or idle keep-alive open across a
shutdown; a handler that fails after opening a stream; a plugin whose shutdown hook rejects; a
JavaScript caller passing middleware to `group()`; an async validation rule that rejects or throws;
a client streaming a large body through `raw.body`.

**Budgets.** D3 adds one bound: 1000 ms between `stop()` refusing new connections and ending the
remaining ones. No new per-request structure.

Obligations it probes, each with a positive control:

1. **Opaque failure after a stream.** A handler that streams then throws answers 500 with the
   framework's opaque body (no error message, no streamed bytes) on `app.fetch`, `inject` and real
   HTTP, with and without `errorHandler`; the replaced stream's producer is cancelled.
2. **Shutdown completes.** One rejecting hook in any phase leaves every other hook run; `stop()`
   resolves only after the server's `close` fired; a held connection is ended within the bound.
3. **No silently dropped guard.** `group()` with a third argument refuses; two `@OnMessage` refuse.
4. **Validation fails closed.** An async rule that rejects → 400; one that throws → opaque 500; the
   handler never runs with unvalidated input in both cases.
5. **Environment.** A default never replaces a present value; a default that fails its declared type
   fails the start; no value is logged.
6. **Route template carries no request data.** `ctx.route` is the registered pattern, never the
   requested path (ids, query) — a probe with an id and a query string.
7. **`raw.body` documentation.** Every surface that documents `maxBodyBytes` says `raw.body` is not
   bounded by it.
