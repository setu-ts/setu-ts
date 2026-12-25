# Milestone 152c — HTTP, Observability and Clients (14 packages)

> **Status:** Planning; §3 decisions D1–D12 wait for the maintainer. Branch:
> `feat/152c-http-observability-clients`. All work stays on this one branch until it merges via a
> single PR. Ships in `0.15.0`. Security-audited before it merges.

## 0. Objective & scope

Close the 26 smoke rows ROADMAP gives this letter, two of them High. Each was re-checked against
`develop` at `03d3e4a57` and each still stands.

- **In scope:** `runtime`, `kernel`, `metrics-plugin`, `telemetry-plugin`, `openapi-plugin`, `sdk`,
  `decorator-plugin`, `websocket-plugin`, `grpc-plugin`, `worker-pool-plugin`, `static-plugin`,
  `testing` (the request double of §3.11), the `common` files those own, and the website's
  problem-type pages.
- **NOT this milestone:** `packages/cli` (M152d writes the preload of §3.2), the `auth-plugin`
  README (M152a, text agreed in §3.10), realtime on Workers (M152b).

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
| Upgrade router               | `packages/common/src/runtime.ts:829`                                               | `setUpgradeRouter?(router)`; called while plugins register, before `listen`                                                |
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

- **Decision:** One shared check runs in the Deno and Bun adapters before the request is mapped, for
  plain requests and upgrades. A `Host` that is not a valid host with an optional port answers the
  same 400 as Node, with one log record. An empty `Host` answers 400 on all three; Node's plain path
  changes to match. `Bun.serve` also gets an `error` callback.
- **Why:** The header decides the URL every later check reads. RFC 9112 lets a client send an empty
  value only for a target with no authority, which an HTTP URL always has.
- **Test home:** `packages/runtime/test/integration/host-rule.test.ts`, one table over raw sockets
  on Node, Deno and Bun, plain and upgrade.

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
  an `apiKey`-in-header scheme also lists that header as an optional parameter. The default stays
  the Authorize button. The auth README says how to use Swagger with an API key.
- **Why:** The scheme is the right default; the field is what the row's user asked for.
- **Test home:** `derived-error-responses.test.ts` sibling `derive-security-header.test.ts`.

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

- **V14-24:** a failing gateway handler with no `onError` is logged by the WebSocket service, `warn`
  below 500 and `error` otherwise. A route that sets `onError` keeps today's behaviour. Test:
  `gateway-events.test.ts`.
- **V14-32:** the span's state key moves to `common`; the collector reads the request span from
  `ctx.state` and passes its context to the exemplar store. Test: `exemplars.test.ts`.
- **V14-36:** a server span is marked error from 500 up and left unset below. A thrown 4xx is not
  marked. Test: `telemetry-middleware.test.ts`, `telemetry-service.test.ts`.
- **V14-38:** the trace and metric exporters are wrapped: one `warn` when exports start to fail, one
  `info` when they recover. Test: `export-reporting.test.ts` in both plugins.
- **V14-46:** a static miss and a refusal answer through `respondWithError`. Test:
  `static-handler.test.ts`.
- **V14-51:** `batch` takes `maxQueueSize`, `maxExportBatchSize`, `scheduledDelayMillis` and
  `exportTimeoutMillis`. Test: `span-processor-factory.test.ts`.
- **V14-64:** a unary call whose connection was never made (`connect` and `getaddrinfo` failures) is
  resent once, like a refused stream. Test: `grpc-client.test.ts`, `grpc-client-e2e.test.ts`.
- **V14-71:** a response declaration with no schema is not listed in the start warning. Test:
  `response-schemas.test.ts`.
- **V14-75:** from drain start, HTTP/1.1 responses on the three adapters carry `Connection: close`;
  HTTP/2 keeps its GOAWAY. Test: `drain-unprocessed-marker-node.test.ts`, Bun and Deno integration.
- **V14-88:** documentation, C2. Checked by the docs-claims pass.
- **V14-175:** a copied `formFile()` keeps every annotation but its id. Test: `form-fields.test.ts`.
- **V13-61:** an enum child or a described optional child of an id root stays inline when that root
  is its only user. Test: `component-naming.test.ts`.
- **V14-23:** a website page for each problem `type` the framework writes: the eleven database
  slugs, `validation`, `not-acceptable`, `unsupported-api-version`, and the numeric status pages.
  Test: `website/test/link-gate.test.ts`, iterating the exported lists.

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

| Option                                                                              | Consumer                | Behavior (per implementation)                                  |
| ----------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------- |
| `maxQueueSize`, `maxExportBatchSize`, `scheduledDelayMillis`, `exportTimeoutMillis` | span processor factory  | passed to the batch processor; refused with `simple`           |
| `deriveSecurity.headerParameter`                                                    | document generator      | adds the header; ignored for a scheme that is not a header key |
| `bodyStream({ maxBytes })`                                                          | runtime request mapping | the bound of that stream; Node, Deno, Bun, Workers, `inject`   |

## 5. Implementation files

| File                                                               | Purpose                                |
| ------------------------------------------------------------------ | -------------------------------------- |
| `runtime/src/adapters/shared/host-header.ts` (new)                 | the one `Host` check                   |
| `runtime/src/adapters/{node,deno,bun}/*-http-adapter.ts`           | `Host`, drain, message limit           |
| `runtime/src/adapters/shared/fetch-mapping.ts`                     | `bodyStream`                           |
| `kernel/src/router/router.ts`, `application/response-schemas.ts`   | version selector, start warning        |
| `telemetry-plugin/src/exporters/reporting-exporter.ts` (new)       | failure reporting and `waitUntil`      |
| `telemetry-plugin/src/{middleware,services,tracing}/*`             | status, batch options, service name    |
| `metrics-plugin/src/export/{otlp-producer,push-report}.ts`         | service name, SDK refusal, reporting   |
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

Trust boundaries touched: the `Host` header (§3.7), request bodies (§3.11), WebSocket frames
(§3.12), and data leaving the process (§3.4, §3.9, V14-38). Obligations for the audit:

- no `Host` value changes a request's path, on any runtime, plain or upgrade;
- a stream past its bound yields no further bytes to the application;
- the default 1 MiB frame limit holds on Bun before the message is buffered;
- no log line added here carries a header value, a key, a request body or an exporter credential.

## 8. Risks & mitigations

- Bun and Deno may write their own `Connection` header → the drain test reads raw bytes on both.
- A sibling letter edits `common` too → `develop` is merged in once, before the last review.
- `workerd` tests need a download in CI → the unit test proves the hand-over; the real run is
  guarded.

## 9. Out of scope

- The smoke register: no row closes until it is re-run on published `0.15.0` packages.
- Telemetry from inside pool workers: no row asks for it.
- A second Swagger login form for API keys beyond §3.10.
