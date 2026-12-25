# Milestone 152c — HTTP, Observability and Clients (14 packages)

> **Status:** Planned; in plan review. Branch: `feat/152c-http-observability-clients`. All work
> stays on this one branch until it merges via a single PR. Ships in `0.15.0`. Security-audited
> before it merges. The design decisions D1–D12 are the recommended options of §10, taken 2026-12-25
> under the user's delegation, as relayed by the coordinating session; the user reviews them
> afterwards. Each lands in its own commit, so one can be changed alone.

## 0. Objective & scope

Close the 26 smoke rows ROADMAP gives this letter, two of them High. Each was re-checked against
`develop` at `03d3e4a57` and each still stands.

- **In scope:** `runtime`, `kernel`, `metrics-plugin`, `telemetry-plugin`, `openapi-plugin`, `sdk`,
  `decorator-plugin`, `websocket-plugin`, `grpc-plugin`, `worker-pool-plugin`, `static-plugin`,
  `testing` (the request double of §3.11), the `common` files those own, and the website's
  problem-type pages.
- **NOT this milestone:** `packages/cli` (M152d writes the preload of §3.2), any `auth-plugin` code
  (M152a; its README gets one new section from here, agreed with that session), realtime on Workers
  (M152b).

## 1. Contracts verified from SOURCE (not names)

| Reference                    | Source (file:line)                                                                 | Verified surface / fact                                                                                                    |
| ---------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| OpenTelemetry peer ranges    | `scripts/node-dependency-ranges.ts:47-64`                                          | `api ~1.10.0`, `resources`, `sdk-metrics` `^3.1.2`; both plugins' manifests carry them as optional peers                   |
| `IRuntimeServices.waitUntil` | `packages/common/src/runtime.ts:726`                                               | optional `(promise) => void`; present on Workers when `RuntimePlugin` was given one                                        |
| HTTP metrics collector       | `packages/metrics-plugin/src/collectors/http-collector.ts:181,196`                 | observes the duration after `next()`, outside the request span                                                             |
| Exemplar store               | `packages/metrics-plugin/src/services/exemplar-store.ts:10`                        | reads `activeSpanContext()` at each observation                                                                            |
| Request span                 | `packages/telemetry-plugin/src/middleware/telemetry-middleware.ts:155`             | stored in `ctx.state` under `TELEMETRY_SPAN_KEY`, a constant of the plugin                                                 |
| Span status                  | `packages/telemetry-plugin/src/middleware/telemetry-middleware.ts:212`             | `>= 400` is set to error, everything else to ok                                                                            |
| Span processor factory       | `packages/telemetry-plugin/src/services/span-processor-factory.ts`                 | passes `{ exporter }` only                                                                                                 |
| Version strategy             | `packages/kernel/src/router/versioning.ts:28-54`                                   | `uri`, `header` with a name, `media-type` with a parameter; exported by the kernel, unknown to plugins                     |
| `RouteInfo`                  | `packages/common/src/plugin.ts:58`                                                 | `method`, `path`, `owner?`, `definition`; nothing on how a version is selected                                             |
| Per-version document         | `packages/openapi-plugin/src/generators/documents.ts:296`                          | filters routes by `apiVersion`; writes nothing about the selector                                                          |
| Definition delivery          | `packages/openapi-plugin/src/transformers/zod-to-openapi.ts` `#adaptDocument`      | looks for `#` in the root only, and rewrites `#/$defs/` references only                                                    |
| `binaryField`                | `packages/openapi-plugin/src/generators/openapi-generator.ts:156,2127`             | takes the description, drops other annotations                                                                             |
| `@CacheEvict`                | `packages/decorator-plugin/src/decorators/caching.ts:341`                          | awaits `delete` or `clear` after the method and lets a failure reject the call                                             |
| Follow-up delete             | `packages/cache-plugin/src/services/cache-service.ts:712-722`                      | a failed after-commit delete is a `warn`, never thrown                                                                     |
| Gateway errors               | `packages/websocket-plugin/src/services/websocket-service.ts:890`                  | returns when the route has no `onError`; decorated gateways never set one                                                  |
| gRPC handler errors          | `packages/grpc-plugin/src/transports/connect-router-builder.ts` `reportAndRethrow` | always `error`, always the full stack                                                                                      |
| HTTP level rule              | `packages/exceptions/src/middleware/error-handler.ts:376`                          | below 500 is `warn`, else `error`                                                                                          |
| gRPC resend                  | `packages/grpc-plugin/src/client/grpc-client.ts:298`                               | one resend of a unary call, only for a `RefusedStream`                                                                     |
| Drain                        | `packages/kernel/src/application/application.ts:1252,1507,3317`                    | calls `adapter.beginDrain`, optional at `packages/common/src/runtime.ts:805`; only Node has it                             |
| Upgrade router               | `packages/common/src/runtime.ts:829`                                               | `setUpgradeRouter?(router)`; the plugin calls it from `register` (`websocket-plugin.ts:127`), before `listen`              |
| Bun message ceiling          | `packages/runtime/src/adapters/bun/bun-ws-upgrader.ts:99`                          | constant 16 MiB from `shared/websocket-ceiling.ts:14`                                                                      |
| Body cap                     | `packages/runtime/src/adapters/shared/fetch-mapping.ts:49,336`                     | `RequestBodyTooLargeError` (413) from buffered reads; `raw.body` has no cap                                                |
| Refused request on Node      | `packages/runtime/src/adapters/node/refused-request.ts:17-54`                      | 400 with a body, and one log record                                                                                        |
| `respondWithError`           | `packages/common/src/errors/error-responder.ts:245`                                | writes the configured error format; used by the kernel's 404                                                               |
| Preload in pool workers      | probe, Node 24.22.1, 400 workers                                                   | 52.9 ms and 1.63 KB heap a worker today; 22.0 ms and 0.48 KB with a main-thread check; 21.4 ms and 0.17 KB with no preload |
| npm resolution               | probe, ten installs, npm of Node 24.22.1                                           | today's ranges fail beside Bigtable 6; the widened ranges of §3.1 install, alone, together, and with the full 3.x set      |
| Recursive schemas            | probe, 108 documents (6 shapes, 9 uses, id and no id)                              | today 24 keep `"$ref": "#"`; with §3.8 none does, no component refers to itself, and no extra copy of a schema is left     |
| Bun `maxPayloadLength`       | probe, Bun 1.4.5                                                                   | honours up to `2^32 - 1`; `0` closes every message                                                                         |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                           | Resolution (picked side)                                   | Doc deliverable (same PR)                                |
| --- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | -------------------------------------------------------- |
| C1  | `metrics-plugin` JSDoc says its default name keeps metrics and traces joined; the default matches no exporting app | the code changes (§3.9)                                    | `metrics-plugin` JSDoc and README, `PUBLIC_API.md`       |
| C2  | The worker-pool README says to size `maxWorkers` by the number of modules; each pool defaults to the CPU count     | the code is right; give each pool a `size` that sums to it | `packages/worker-pool-plugin/README.md`                  |
| C3  | `docs/problem-types.md` says a type URI need not resolve                                                           | pages are added (§3.13), the sentence is replaced          | `docs/problem-types.md`, `packages/exceptions/README.md` |
| C4  | `@CacheEvict` JSDoc says an eviction failure propagates                                                            | changes with §3.3                                          | JSDoc, `decorator-plugin` README, `PUBLIC_API.md`        |

## 3. Design decisions

### 3.1 D1 — OpenTelemetry peers beside Bigtable (V14-78)

- **Decision:** Widen the peers. `metrics-plugin`: `resources` and `sdk-metrics` to
  `^1.30.0 || ^3.1.2`. `telemetry-plugin`: `resources` the same, `api` to `>=1.9.0 <1.11.0`. An
  export that loads a 1.x SDK is refused with an error naming the package and the 3.x range.
- **Why:** npm checks an optional peer against whatever it hoisted, even when nothing uses it. M152d
  changes nothing in `add database`.
- **Test home:** `test/node-dependency-ranges.test.ts`, `otlp-producer.test.ts`,
  `missing-peers.test.ts`; plus a real `npm install` recorded in the PR.

### 3.2 D2 — The telemetry preload and pool workers (V14-87)

- **Decision:** The generated preload registers its loader hook only on the main thread, and only
  when `@opentelemetry/instrumentation` resolves. Pool workers keep inheriting `execArgv`. M152d
  writes the template; this letter adds the worker measurement and the README text.
- **Why:** No instrumentation is ever enabled inside a pool worker, so the hook there is pure cost.
- **Test home:** `packages/runtime/test/e2e/worker-host-real.test.ts` (a worker started under the
  guarded preload registers no hook).

### 3.3 D3 — A committed write whose eviction fails (V14-54)

- **Decision:** `@CacheEvict` returns the method's result and logs the failure once at `warn` with
  the class, method and error. A declaration fault (a bad key) still rejects.
- **Why:** The write is stored; a 503 makes the client repeat it. The after-commit delete already
  behaves this way.
- **Test home:** `packages/decorator-plugin/test/integration/caching.test.ts`.

### 3.4 D4 — Spans on Workers (V14-114)

- **Decision:** When `ctx.runtime.waitUntil` exists, each `export()` promise is handed to it, and
  with the batch processor the end of a request span also hands over a `forceFlush()`.
- **Why:** It is the platform's own way to outlive a response, and it adds no latency.
- **Test home:** `packages/telemetry-plugin/test/unit/worker-flush.test.ts`; a `workerd` run with a
  collector stand-in, `packages/telemetry-plugin/test/integration/worker-flush-real.test.ts`.

### 3.5 D5 — How a per-version client selects its version (V14-7)

- **Decision:** `RouteInfo` gains `versionSelector`, filled by the kernel for a versioned route.
  Under `header`, a per-version document declares that header as required with one allowed value,
  and the generated client sends it with no argument. Under `media-type`, response media types are
  written `application/json;<parameter>=<version>` and the client sends that `Accept`.
- **Why:** The selector is in the document, so every generator sees it, not only ours. OpenAPI
  ignores a parameter named `Accept`, hence the media type.
- **Test home:** `version-documents.test.ts`, the sdk codegen tests, and one end-to-end test that
  calls both versions through generated clients.

### 3.6 D6 — gRPC log levels (V14-28)

- **Decision:** Codes whose HTTP mapping is below 500 (`Canceled`, `InvalidArgument`, `NotFound`,
  `AlreadyExists`, `PermissionDenied`, `Unauthenticated`, `ResourceExhausted`, `FailedPrecondition`,
  `Aborted`, `OutOfRange`) log at `warn` with code and message, no stack. The other codes and a
  thrown non-gRPC error log at `error` with the stack. The Node adapter's "Response trailers failed"
  follows the same split.
- **Why:** It is the framework's HTTP rule.
- **Test home:** `handler-error-logging.test.ts`, a table over all sixteen codes.

### 3.7 D7 — One `Host` rule (V14-172, V14-173)

- **Decision:** One shared function, `isValidHost(value)`, in the three adapters, on served requests
  only and before the request is mapped. It accepts a value when the host that `URL` parses from it
  is the value itself, less a port: the rule Node's upgrade path already applies. Anything else
  answers Node's fixed 400 document with one `warn` record that quotes no header.

  | `Host`                                    | Today: Node plain / Node upgrade / Deno / Bun                | After, on all three                                         |
  | ----------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------- |
  | adds a path, query, userinfo or a space   | 400 / 400 / served, path changed for a path / 500            | 400                                                         |
  | empty                                     | listen hostname, 400 without one / 400 / listener name / 500 | 400                                                         |
  | sent twice                                | 400 / 400 / 400 / served as the first                        | 400                                                         |
  | bad, with an absolute-form target         | `Host` ignored / ignored / served / 500                      | 400                                                         |
  | absent on HTTP/1.1                        | 400 / `localhost` / listener name / 400                      | unchanged: Deno cannot tell it from HTTP/1.0                |
  | absent on HTTP/1.0                        | listen hostname, 400 without one / — / listener name / 500   | Bun answers 400: there is no URL to serve; others unchanged |
  | valid: name, IPv4, `[::1]:80`, upper case | served                                                       | served                                                      |

- **Why:** The header decides the URL every later check reads. RFC 9112 §3.2 requires a 400 for an
  invalid value, whatever the target's form, and allows an empty one only for a target with no
  authority. Bun gets no `error` callback: with the check in front, no request reaches its mapping
  without a URL.
- **Test home:** `packages/runtime/test/unit/host-header.test.ts` (the function, and Node's
  `upgradeUrl` using it) and `packages/runtime/test/integration/host-rule.test.ts`: the table above
  as data, over raw sockets on Node, Deno and Bun, plain and upgrade.

### 3.8 D8 — A schema that refers to itself (V14-174)

- **Decision:** The root's `#` is rewritten to the root component inside delivered definitions too,
  and a schema still being named answers a nested use with its own component name when its shape
  always becomes a component (object, array, record, tuple, union, intersection).
- **Why:** The rewrite alone is correct but leaves a second copy, `Cat2`, of the same schema.
- **Test home:** `packages/openapi-plugin/test/integration/recursive-schemas.test.ts`: the 108-row
  table asserts that every reference resolves, none is `#`, no component refers to itself, and the
  generated client compiles.

- **Comparison first:** before the first schema fix (this one, V14-175, V13-61), a seeded random
  comparison is built. It generates schemas, uses each as a response, a request body and a
  parameter, and compares the document of `develop` with the branch's. Every difference must be one
  a row asks for. It runs after each of the three fixes. The committed test keeps the generator and
  the rules that need no old output: references resolve, no `#`, no self-reference, annotations
  kept.

### 3.9 D9 — The service name on OTLP metrics (V14-35)

- **Decision:** The order is the option, the telemetry service's name, `OTEL_SERVICE_NAME`, then
  `unknown_service`. `ITelemetryService` gains an optional `serviceName`. Both plugins drop
  `hono-app`.
- **Why:** It is the OpenTelemetry fallback, and it joins both signals by default.
- **Test home:** `otlp-producer.test.ts`, `tracer.test.ts`, `metrics-integration.test.ts`.

### 3.10 D10 — An editable API-key header in Swagger (V13-63)

- **Decision:** `deriveSecurity` gains `headerParameter: true`. With it, each guarded operation of
  an `apiKey`-in-header scheme also lists that header as an optional string parameter, unless the
  route declares it itself. The option is refused at start for another scheme type, and for a scheme
  on `Authorization`, which OpenAPI ignores as a parameter. The default stays the Authorize button.
  A new self-contained section of the auth README says how to use Swagger with an API key.
- **Why:** The scheme is the right default; the field is what the row asks for. The header name is
  already in `securitySchemes`, so `auth-plugin` needs no code.
- **Test home:** `packages/openapi-plugin/test/unit/derive-security-header.test.ts`.

### 3.11 D11 — A bounded request stream (V13-320)

- **Decision:** `IRequest` gains an optional `bodyStream(options?: { maxBytes?: number })`. It
  returns the body as a stream that errors with `RequestBodyTooLargeError` past the bound, which is
  the server's `maxBodyBytes` unless the call names its own. `raw.body` stays as it is. The two
  background-jobs examples move to it.
- **Why:** An upload route needs streaming and a bound at once.
- **Test home:** `packages/runtime/test/unit/body-stream.test.ts` on Node, and the Deno and Bun
  integration tests.

### 3.12 D12 — The WebSocket limit on Bun (V13-41)

- **Decision:** `setUpgradeRouter` takes a second, optional `{ maxMessageBytes }`. The plugin passes
  its option; the Bun adapter gives it to `Bun.serve`, with `0` as `2^32 - 1`. Not passed, it stays
  16 MiB.
- **Why:** The limit must be known at `listen`, and the 1 MiB default then applies before Bun
  buffers a message.
- **Test home:** `bun-ws-upgrader.test.ts`; a 20 MiB message in `runtime-edges-bun-deno.test.ts`.

### 3.13 Fixes with one reasonable answer

Each entry gives the cause, the fix and the test that fails without it.

- **V14-24** — `websocket-service.ts:890` returns when the route has no `onError`, and a decorated
  gateway never sets one. The service logs such a failure with its own logger: `warn` when
  `fallbackErrorStatus(error)` is below 500, else `error`, naming the route and event, never the
  frame. A route with `onError` keeps today's behaviour. Test:
  `websocket-plugin/test/integration/gateway-events.test.ts` and a hand-registered route.
- **V14-32** — `http-collector.ts:181,196` observes after the telemetry middleware (priority 30,
  inside the collector's 20) has ended the span, so nothing is active. `TELEMETRY_SPAN_KEY` moves to
  `common`; the collector reads that span and passes its context, sampled flag included, to the
  observation. Test: `metrics-plugin/test/integration/exemplars.test.ts`.
- **V14-36** — `telemetry-middleware.ts:212` marks `>= 400`, and `telemetry-service.ts:225` marks
  every throw. A server span is marked error from 500 up and otherwise left unset. A thrown error
  uses the status it is served with (`responder.statusFor`, else `fallbackErrorStatus`), the
  collector's rule at `http-collector.ts:172`; that status is also recorded as `http.status_code`,
  which a throw leaves out today. A thrown 4xx records no exception. `withSpan` itself is unchanged
  for other callers. Test: `telemetry-middleware.test.ts`, thrown and answered, both sides of 500.
- **V14-38** — nothing reads the export result. The trace and metric exporters are wrapped: one
  `warn` when exports start to fail, naming the endpoint's origin only, and one `info` when they
  recover. Test: `telemetry-plugin/test/unit/reporting-exporter.test.ts`,
  `metrics-plugin/test/unit/otlp-producer.test.ts`.
- **V14-46** — five `status(404).send()` and one text 400 in `static-handler.ts:98-223`. All answer
  through `respondWithError`, as the kernel's own 404 does. Test: `static-handler.test.ts`.
- **V14-51** — `span-processor-factory.ts` passes the exporter only. `batch` takes `maxQueueSize`,
  `maxExportBatchSize`, `scheduledDelayMillis` and `exportTimeoutMillis`, each a positive integer,
  the batch no larger than the queue; refused with the `simple` processor. The README also lists
  `tracerProviderFactory`. Test: `span-processor-factory.test.ts` and a real-SDK run.
- **V14-64** — `grpc-client.ts:298` resends only a `RefusedStream`. A call whose connection was
  never made (a system error with `syscall` of `connect` or `getaddrinfo` in the cause chain)
  becomes one: the same single resend, unary only, within the call's deadline, and the instance
  still counts a failure. A connection lost after it was made is not resent. Test:
  `call-outcome.test.ts`, `grpc-client-e2e.test.ts` with a closed port and a second live instance.
- **V14-71** — `response-schemas.ts:149` lists a declaration that carries no schema. It is skipped;
  a declared schema that cannot be enforced is still listed. Test: `response-schemas.test.ts`, whose
  "warns for a documentation-only wrapper without a schema" is inverted.
- **V14-75** — `application.ts:1478` answers 503 on a kept-alive connection. The Deno and Bun
  adapters gain `beginDrain`; from then on their responses carry `Connection: close`. Node sets
  `shouldKeepAlive = false` on an HTTP/1.1 response; HTTP/2 keeps its GOAWAY. Probed: Bun 1.4.5
  closes the socket itself, Deno 2.9.6 sends the header and leaves closing to the client. Test:
  `drain-unprocessed-marker-node.test.ts` and `runtime-edges-bun-deno.test.ts`, reading raw bytes.
- **V14-88** — documentation, C2. The section gives the example of modules whose `size` values sum
  to `maxWorkers`. Checked by the docs-claims pass.
- **V14-175** — `openapi-generator.ts:2127` hands `binaryField` the description alone. The field's
  registry metadata is copied except the id: title, description, deprecated, examples and any
  extension. Test: `form-fields.test.ts`, one row per annotation.
- **V13-61** — in one conversion Zod visits children before their parent, so a second use of an id
  root counts its children again before the root is replaced; traced: `status`, `note` and `at`
  reach 2 with one real use. Counting is settled after each conversion, and a node below an already
  counted one is not counted. A child also used outside the root is still counted there. Test:
  `component-naming.test.ts`.
- **V14-23** — no page answers `https://setu-ts.dev/errors/<slug>`. A page for each type the
  framework writes: the eleven of `DATABASE_PROBLEM_TYPES`, `validation`, `not-acceptable`,
  `unsupported-api-version`, and one per numeric status the RFC 7807 format writes. Test:
  `website/test/link-gate.test.ts` collects the types from the package sources and fails for one
  with no page.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none; every new interface member is optional. Four behaviours change
for applications (D3, D6, D7, V14-36), and they ship in minor 0.15.0.

| Exported symbol                                       | Kind            | Consumer / real code path that READS it                    |
| ----------------------------------------------------- | --------------- | ---------------------------------------------------------- |
| `TELEMETRY_SPAN_KEY` (`common`, re-exported as today) | const           | telemetry middleware writes it, metrics collector reads it |
| `RouteInfo.versionSelector`                           | optional field  | kernel fills it, `openapi-plugin` document generator reads |
| `ITelemetryService.serviceName`                       | optional field  | metrics OTLP producer                                      |
| `IRequest.bodyStream`                                 | optional method | the upload routes of both background-jobs examples         |
| `IHttpAdapter.setUpgradeRouter` second parameter      | optional param  | `websocket-plugin` passes it, the Bun adapter reads it     |

### 4.1 Options — every option names its consumer

| Option                                                                              | Consumer                | Behavior (per implementation)                                         |
| ----------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------- |
| `maxQueueSize`, `maxExportBatchSize`, `scheduledDelayMillis`, `exportTimeoutMillis` | span processor factory  | passed to the batch processor; refused with `simple`                  |
| `deriveSecurity.headerParameter`                                                    | document generator      | adds the header; refused for any other scheme, and on `Authorization` |
| `bodyStream({ maxBytes })`                                                          | runtime request mapping | the bound of that stream; Node, Deno, Bun, Workers, `inject`          |

## 5. Implementation files

| File                                                               | Purpose                                |
| ------------------------------------------------------------------ | -------------------------------------- |
| `runtime/src/adapters/shared/host-header.ts` (new)                 | the one `Host` check                   |
| `runtime/src/adapters/{node,deno,bun}/*-http-adapter.ts`           | `Host`, drain, message limit           |
| `runtime/src/adapters/shared/fetch-mapping.ts`                     | `bodyStream`                           |
| `kernel/src/router/router.ts`, `application/response-schemas.ts`   | version selector, start warning        |
| `telemetry-plugin/src/exporters/reporting-exporter.ts` (new)       | failure reporting and `waitUntil`      |
| `telemetry-plugin/src/{middleware,services,tracing}/*`             | status, batch options, service name    |
| `metrics-plugin/src/export/{otlp-producer,push-report (new)}.ts`   | service name, SDK refusal, reporting   |
| `metrics-plugin/src/{collectors,services}/*`                       | exemplars from the request span        |
| `openapi-plugin/src/{transformers,generators}/*`                   | §3.5, §3.8, §3.10, V14-175, V13-61     |
| `sdk/src/codegen/openapi-codegen.ts`                               | fixed header value, versioned `Accept` |
| `decorator-plugin/src/decorators/caching.ts`                       | §3.3                                   |
| `websocket-plugin/src/services/websocket-service.ts`               | V14-24, §3.12                          |
| `grpc-plugin/src/transports/connect-router-builder.ts`, `client/*` | §3.6, V14-64                           |
| `static-plugin/src/handler/static-handler.ts`                      | V14-46                                 |
| `website/src/pages/errors/[type].astro` (new)                      | V14-23                                 |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

Each test is written first and seen to fail. §3 names the assertion of each.

| Test file                                                                 | src covered                          | Key assertions                                        |
| ------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------- |
| `runtime/test/unit/host-header.test.ts`, `integration/host-rule.test.ts`  | `host-header.ts`, three adapters     | one table, three runtimes, plain and upgrade          |
| `runtime/test/unit/body-stream.test.ts`                                   | `fetch-mapping.ts`                   | bound, own bound, cancel, empty body                  |
| `kernel` router, versioning and response-schema unit tests                | `router.ts`, `response-schemas.ts`   | selector per strategy; no warning without a schema    |
| `telemetry-plugin/test/unit/reporting-exporter.test.ts`                   | `reporting-exporter.ts`              | one line per change; each export held by `waitUntil`  |
| `telemetry-plugin` tracer, middleware, factory tests                      | `tracer.ts`, middleware, factory     | §3.9, V14-36, V14-51                                  |
| `metrics-plugin/test/unit/{otlp-producer,push-report}.test.ts`            | `otlp-producer.ts`, `push-report.ts` | name order, 1.x refusal, one line per change          |
| `metrics-plugin/test/integration/exemplars.test.ts`                       | collector, exemplar store            | a built-in HTTP metric carries the request's trace id |
| `openapi-plugin` recursive, random-schema, version, form and naming tests | transformer and generators           | §3.5, §3.8, §3.10                                     |
| `sdk` codegen tests                                                       | `openapi-codegen.ts`                 | fixed header sent; versioned `Accept` sent            |
| `decorator-plugin/test/integration/caching.test.ts`                       | `caching.ts`                         | the result returns, one `warn`                        |
| `websocket-plugin/test/integration/gateway-events.test.ts`                | `websocket-service.ts`               | logged once; silent when `onError` is set             |
| `grpc-plugin` logging and client tests                                    | builder, client                      | sixteen codes; one resend, streaming never resent     |
| `static-plugin/test/unit/static-handler.test.ts`                          | `static-handler.ts`                  | configured error body on each refusal                 |

## 7. Verification gates

```bash
git branch --show-current   # feat/152c-http-observability-clients
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
setu-suite-queue timeout 3000 pnpm run ci:local   # shards one after another; deno-lane never beside tooling
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.1                    # manifests change
```

`--shard deno-lane` on its own runs every shard, so it is paired with `static`.

Docs-claims checks the edge cases of each changed sentence (empty, zero, missing, each runtime), not
only its usual case.

Then code-review and docs-claims, CodeRabbit once the maintainer agrees, `develop` merged in once,
and the security audit in a fresh context on the commit to merge.

### Security review

Trust boundaries touched, and what the audit has to prove, each with a positive control:

| Boundary                      | Threat                                                  | Control                                                                                       | Obligation                                                                                                         |
| ----------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `Host` header (§3.7)          | a crafted value changes the path that guards read       | one check before mapping, plain and upgrade                                                   | no `Host` value changes `request.path` or the URL's authority on any runtime; the 400 reflects nothing             |
| Request body (§3.11)          | an unbounded or slow upload fills memory                | the stream counts bytes and errors at the bound                                               | no byte past the bound reaches the application; the source is cancelled; a missing or false length changes nothing |
| WebSocket frames (§3.12)      | a large message is buffered before the check            | the plugin's limit reaches `Bun.serve`                                                        | with the default, a message over 1 MiB is refused by Bun itself; only an explicit `0` lifts it                     |
| Telemetry leaving the process | headers, keys or URLs with credentials in new log lines | endpoint origin only; the error's class and code, not its text                                | no line added here holds a header, key, body, frame, exporter credential or URL userinfo                           |
| gRPC log level (§3.6)         | a real fault hidden as `warn`                           | only the ten caller codes are lowered                                                         | an unknown error, and a `ConnectError` with a server code, is still `error` with its stack                         |
| gRPC resend (V14-64)          | a call run twice                                        | only when no connection was made, unary, once                                                 | a reset after connecting is never resent                                                                           |
| Cache eviction (§3.3)         | stale data served after a permission change             | documented; the warning names the method; `cache.delete()` in the method still fails the call | the README says that a failed eviction leaves the old value until it expires                                       |
| Drain (V14-75)                | an application header removed or duplicated             | only `Connection` is set, during drain                                                        | no other header changes                                                                                            |
| API-key header (§3.10)        | a key written into the document                         | name only, never a value or an example                                                        | the document holds no key                                                                                          |

## 8. Risks & mitigations

- Deno leaves closing the socket to the client → the test asserts the header there and the close on
  Bun.
- The count of V13-61 could miss a child used inside and outside its root in one conversion → the
  random comparison generates that shape.
- A sibling letter edits `common` too → `develop` is merged in once, before the last review.
- `workerd` tests need a download in CI → the unit test proves the hand-over; the real run is
  guarded.

## 9. Out of scope

- The smoke register: no row closes until it is re-run on published `0.15.0` packages.
- Telemetry from inside pool workers: no row asks for it.
- A second Swagger login form for API keys beyond §3.10.

## 10. Decision record

The tables the decisions of §3 were taken from. Each: **recommended option taken 2026-12-25 under
the user's delegation**.

### The two High rows

**Decision D1 (V14-78):** how does a project with Bigtable install again? **Context:** Bigtable 6
brings OpenTelemetry 1.x. Our optional peers ask for 3.x
(`scripts/node-dependency-ranges.ts:47-64`), so npm refuses the install.

| Option              | What it does                                                                                                           | What frameworks do                                                                                                                                                                                     | Developer impact and way out                                                             | Cost and effect                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | -------------------------------------------- |
| **A (recommended)** | Accept 1.30+ or 3.x for `resources` and `sdk-metrics`, and API 1.9 or 1.10; refuse a loaded 1.x SDK with a named error | [Sentry](https://github.com/getsentry/sentry-javascript/blob/develop/packages/opentelemetry/package.json) and [@vercel/otel](https://www.npmjs.com/package/@vercel/otel) also accept API 1.9 and later | Nobody has to act; exporting still needs 3.x, and the error says so                      | Small; fixes both plugins with no CLI change |
| B                   | `setu add database` also installs the OpenTelemetry 3.x set                                                            | no analogue found                                                                                                                                                                                      | Every Bigtable project gets packages it may not use; adding Bigtable by hand still fails | Small, in M152d; fixes only the CLI path     |

**Why A:** it fixes the cause for every way of installing.

**Decision D2 (V14-87):** what does the telemetry preload do in pool workers? **Context:** pool
workers inherit `--import`, so each one registers a hook that nothing there uses. That costs 52.9 ms
per worker start, against 21.4 ms with no preload.

| Option              | What it does                                                                                               | What frameworks do                                                                                      | Developer impact and way out                                                               | Cost and effect                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| **A (recommended)** | The preload registers its hook only on the main thread, and only if the OpenTelemetry package is installed | [dd-trace](https://github.com/DataDog/dd-trace-js/blob/master/initialize.mjs) checks `isMainThread` too | Existing projects update one generated file; anyone who wants the hook in workers edits it | Small, template in M152d; 22.0 ms per start, and extra memory for 8 workers drops from 208 to 97 MB |
| B                   | The pool starts workers without the inherited Node flags                                                   | [Node](https://nodejs.org/api/worker_threads.html) inherits them by default                             | The app's own `--import` and other flags stop reaching workers                             | Small, in `runtime`; breaks a Node default                                                          |

**Why A:** it removes the cost without touching the app's own flags.

### Behaviour at run time

**Decision D3 (V14-54):** what does a saved write answer when its `@CacheEvict` fails? **Context:**
the write is stored, but the failed cache delete turns the call into a 503 (`caching.ts:341`). The
cache plugin's own delete after a commit only logs a warning.

| Option              | What it does                          | What frameworks do                                                                                                                                                                                                                                                                                   | Developer impact and way out                                                                         | Cost and effect                             |
| ------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **A (recommended)** | Return the result and log one warning | [Rails](https://github.com/rails/rails/blob/main/activesupport/lib/active_support/cache/redis_cache_store.rb) and [Symfony](https://github.com/symfony/symfony/blob/7.4/src/Symfony/Component/Cache/Traits/AbstractAdapterTrait.php) report it and return false                                      | Readers may see the old value until it expires; call `cache.delete()` in the method to get the error | Small; clients stop repeating a saved write |
| B                   | Keep failing the call                 | [Spring's default](https://github.com/spring-projects/spring-framework/blob/main/spring-context/src/main/java/org/springframework/cache/interceptor/SimpleCacheErrorHandler.java) rethrows; [Django](https://github.com/django/django/blob/main/django/core/cache/backends/redis.py) lets it through | The client sees a failure for a write that worked; catch it around the call                          | Documentation only; the row stays as it is  |

**Why A:** a 503 invites the client to repeat a write that already succeeded.

**Decision D4 (V14-114):** how does a span leave a Worker? **Context:** the Worker ends before the
export finishes. `waitUntil` is already available at `common/src/runtime.ts:726`.

| Option              | What it does                                                          | What frameworks do                                                                                                                                               | Developer impact and way out                                                       | Cost and effect                                                                                                             |
| ------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **A (recommended)** | Hand each export, and the batch flush after a request, to `waitUntil` | [Sentry for Cloudflare](https://github.com/getsentry/sentry-javascript/blob/develop/packages/cloudflare/src/wrapRequestHandlerWithInit.ts) does this per request | The app passes `waitUntil` to `RuntimePlugin`; without it, spans can still be lost | Medium; no added response time, within [Cloudflare's 30 s](https://developers.cloudflare.com/workers/runtime-apis/context/) |
| B                   | Wait for the export before answering                                  | no analogue found                                                                                                                                                | Every response waits for the collector; the way out is to turn telemetry off       | Small; a slow collector slows the app                                                                                       |

**Why A:** it's the platform's own way to finish work after a response.

**Decision D6 (V14-28):** which gRPC failures log at `error`? **Context:** every failure logs at
`error` with a stack, even `NotFound`. Our HTTP rule is `warn` below 500 (`error-handler.ts:376`).

| Option              | What it does                                                                                | What frameworks do                                                                                                                                                           | Developer impact and way out                                                 | Cost and effect              |
| ------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------- |
| **A (recommended)** | Codes that map below HTTP 500 log at `warn` with no stack; the rest log at `error` with one | [grpc-dotnet](https://github.com/grpc/grpc-dotnet/blob/master/src/Grpc.AspNetCore.Server/Internal/GrpcServerLog.cs) logs a status answer at information and a crash at error | Alerts on `error` stop firing for caller mistakes; alert on the code instead | Small; same rule as HTTP     |
| B                   | Log only unknown errors                                                                     | [NestJS](https://github.com/nestjs/nest/blob/master/packages/microservices/exceptions/base-rpc-exception-filter.ts) does this                                                | Refused calls leave no log line; the app logs them itself                    | Small; less to diagnose with |

**Why A:** one rule for both protocols.

**Decision D7 (V14-172, V14-173):** what do bad and empty `Host` headers answer? **Context:** on
Deno a crafted `Host` changes the request path; on Bun it answers 500. For an empty one, Node's
plain requests use the listen hostname, or answer 400 if there is none. Node upgrades answer 400,
Deno uses its listener's name and Bun answers 500.

| Option              | What it does                                                     | What frameworks do                                                                                                                                                                              | Developer impact and way out                                                                                                          | Cost and effect                                   |
| ------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **A (recommended)** | One shared check on all three adapters; bad or empty answers 400 | [nginx](https://github.com/nginx/nginx/blob/master/src/http/ngx_http_request.c) answers 400 to both                                                                                             | A client sending an empty `Host`, or a bad one beside an absolute-form target, now gets 400 from Node too; it must send the real name | Medium; one table tested on three runtimes        |
| B                   | Same check, but an empty `Host` uses the listen hostname         | [@hono/node-server](https://github.com/honojs/node-server/blob/main/src/url.ts) has such a fallback; [Go](https://github.com/golang/go/blob/master/src/net/http/server.go) accepts an empty one | No change on plain Node; the app may see a name the client never sent                                                                 | Medium; needs a rule for servers with no hostname |

**Why A:** [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112#section-3.2) allows an empty value only
when the address has no host, and an HTTP address always has one.

**Decision D9 (V14-35):** which service name do OTLP metrics carry? **Context:** with no name set,
metrics report the framework's old name, `hono-app` (`otlp-producer.ts:105`), even when telemetry
has a real one.

| Option              | What it does                                                                            | What frameworks do                                                                                                                                                                                                                                                            | Developer impact and way out                                            | Cost and effect                            |
| ------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------ |
| **A (recommended)** | Use the option, then telemetry's name, then `OTEL_SERVICE_NAME`, then `unknown_service` | [OpenTelemetry](https://github.com/open-telemetry/semantic-conventions/blob/main/docs/resource/service.md) requires an `unknown_service` fallback; [Spring Boot](https://docs.spring.io/spring-boot/reference/actuator/observability.html) shares one source for both signals | Dashboards filtering on `hono-app` change; set `serviceName` to keep it | Small; metrics and traces match by default |
| B                   | Require a name when exporting                                                           | no analogue found                                                                                                                                                                                                                                                             | An app with no name fails to start; set the option                      | Small; stricter than OpenTelemetry         |

**Why A:** both signals agree with no setup.

**Decision D12 (V13-41):** how does Bun learn the WebSocket message limit? **Context:** the Bun
adapter fixes 16 MiB (`bun-ws-upgrader.ts:99`), so a higher or unlimited `maxMessageBytes` has no
effect.

| Option              | What it does                                                                            | What frameworks do                                                                                                                                         | Developer impact and way out                                     | Cost and effect                                          |
| ------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------- |
| **A (recommended)** | The plugin passes its limit to the adapter before it listens; `0` becomes Bun's maximum | [Bun](https://bun.sh/docs/runtime/http/websockets) and [ws](https://github.com/websockets/ws/blob/master/doc/ws.md) both take the limit as a server option | Large messages work; no app change                               | Small; our 1 MiB default then applies before Bun buffers |
| B                   | Raise the fixed number to Bun's maximum                                                 | no analogue found                                                                                                                                          | Large messages work, but Bun buffers any size before we check it | Tiny; opens a memory risk                                |

**Why A:** the limit still protects memory.

### API documents and clients

**Decision D5 (V14-7):** how does a generated client reach its own API version? **Context:** each
per-version document filters routes but never says how to select that version (`documents.ts:296`).

| Option              | What it does                                                                                                                                               | What frameworks do                                                                                                                                                                                                | Developer impact and way out                                         | Cost and effect                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **A (recommended)** | Header versioning: a required header with one allowed value, sent by our client by itself. Media-type versioning: `application/json;v=2`, sent as `Accept` | [ASP.NET API Versioning](https://github.com/dotnet/aspnet-api-versioning/blob/main/src/AspNetCore/WebApi/src/Asp.Versioning.Mvc.ApiExplorer/ApiVersionParameterDescriptionContext.cs) describes both the same way | Regenerate clients; no new argument to pass                          | Medium, across `common`, `kernel`, `openapi-plugin` and `sdk`; other generators see it too |
| B                   | A private field in the document that only our client reads                                                                                                 | no analogue found                                                                                                                                                                                                 | Other generators still can't reach a version; set the header by hand | Smaller; helps only our client                                                             |

**Why A:** the document itself becomes correct.

**Decision D8 (V14-174):** how is a schema that refers to itself written? **Context:** the
self-reference `#` is rewritten only at the top level, so nested copies keep it and generated
clients don't compile.

| Option              | What it does                                          | What frameworks do                                                                                                | Developer impact and way out                                         | Cost and effect                     |
| ------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------- |
| **A (recommended)** | Rewrite it everywhere and reuse the schema's own name | [Pydantic](https://github.com/pydantic/pydantic/blob/main/pydantic/json_schema.py) points to one named definition | Affected clients are regenerated; one type, `Cat`                    | Medium; 0 of 108 broken in my trial |
| B                   | Only rewrite it                                       | no analogue found                                                                                                 | Also correct, but a twin type `Cat2` appears; an app can't remove it | Small; also 0 of 108 broken         |

**Why A:** one schema gives one type.

**Decision D10 (V13-63):** how can Swagger show an editable API-key header? **Context:** the header
name is already in the document's security scheme, so the Authorize button works, but there's no
field on each operation.

| Option              | What it does                                                                                      | What frameworks do                                                                                                                                                  | Developer impact and way out                                                                       | Cost and effect                                         |
| ------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **A (recommended)** | An opt-in, `deriveSecurity: { scheme, headerParameter: true }`, plus a section in the auth README | [Swashbuckle](https://github.com/domaindrivendev/Swashbuckle.AspNetCore/blob/master/docs/configure-and-customize-swaggergen.md) lets apps add this through a filter | Nothing changes unless switched on; refused for a scheme on `Authorization`, which OpenAPI ignores | Small; the README section ships here, agreed with M152a |
| B                   | Only document the Authorize button                                                                | [FastAPI](https://github.com/fastapi/fastapi/blob/master/fastapi/openapi/utils.py) keeps keys out of the parameters                                                 | No field per operation; declare the header on each route by hand                                   | Tiny; closes half the row                               |

**Why A:** it gives the field the row asks for and keeps the standard default.

**Decision D11 (V13-320):** how does a route stream a large upload safely? **Context:** buffered
reads stop at `maxBodyBytes`, but `raw.body` has no limit, so two of our examples each wrote their
own.

| Option              | What it does                                                                | What frameworks do                                                                                                                                            | Developer impact and way out                                                           | Cost and effect                                     |
| ------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------- |
| **A (recommended)** | Add `request.bodyStream({ maxBytes })`, which fails with 413 past the limit | [ASP.NET's Kestrel](https://github.com/dotnet/aspnetcore/blob/main/src/Servers/Kestrel/Core/src/Internal/Http/MessageBody.cs) limits the streamed read itself | New and optional; `raw.body` stays as it is                                            | Medium, on every runtime; both examples get simpler |
| B                   | Put the limit on `raw.body` itself                                          | Kestrel, as above                                                                                                                                             | Uploads that stream past the limit today break; raise the server limit for every route | Medium; `raw` is no longer the untouched request    |

**Why A:** a route can choose its own limit without breaking existing uploads.
