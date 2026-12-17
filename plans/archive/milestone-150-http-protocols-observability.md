# Milestone 150 — HTTP, Protocols and Observability

> **Status:** Plan decided (maintainer, 2026-12-14): D1–D16 as recommended (option A), D17 option B
> (move to OpenTelemetry JS 3.x inside M150), D18 option C (one branch, built in the order §3.18
> gives). Implementers (maintainer, 2026-12-14): DeepSeek free builds pieces 1, 3 and 7 in one
> opencode session; SubQ Savant 1.4 free builds pieces 2, 4, 5, 6 and 8 in a second; when one of
> them runs out, GLM 5.3 Flash resumes that session, then the local model. Branch:
> `feat/m150-http-protocols-observability`, cut from `origin/develop` at `d275c068d`. `develop` and
> `main` are protected; all work and fixes stay on this branch until it merges as one merge request.

## 0. Objective & scope

M150 closes the HTTP, protocol and observability gaps the 2026-12-04 plugin gap hunt registered
(rows HT-6, HT-2, HT-7, HT-8, WS-1, WS-2, GR-1, GR-3, RS-1, MT-2, MT-4, TR-2), plus the ergonomic
rows the maintainer forwarded on 2026-12-10. The twelve ROADMAP rows:

1. Response-schema enforcement.
2. Named routes and URL generation.
3. Content negotiation by `Accept`.
4. Header and media-type API versioning.
5. Per-event gateway routing.
6. Acknowledgements over a socket, on the server and in the SDK client.
7. gRPC client interceptors.
8. gRPC decorators.
9. A retry policy with jitter, a delay cap and a predicate.
10. OTLP metrics export.
11. Exemplars.
12. SQL driver instrumentation through OpenTelemetry's packages, a parent-based sampler and baggage.

- **In scope:** the twelve rows and the forwarded decorator rows, each in the form §3 decides.
  Packages: `common` (additive), `kernel`, `validation-plugin`, `decorator-plugin`,
  `openapi-plugin`, `auth-plugin` (signed named routes), `session-plugin`, `static-plugin` and
  `graphql-plugin` (D4's call sites), `websocket-plugin`, `sdk`, `grpc-plugin`, `resilience-plugin`,
  `metrics-plugin`, `telemetry-plugin`, and `cli` for the telemetry arm's instrumentation peers, its
  preload hook list (D14) and the Node floor (D17). The OpenTelemetry JS 3.x move (D17) also reaches
  the test dependencies of `logger-plugin`, `messaging-plugin` and `queue-plugin`,
  `@setu-ts/create`, and the `apps/ai-chat` example. `validation-plugin`, `auth-plugin`, `sdk`,
  `cli` and `create` are beyond the ROADMAP package list; D1, D3, D7, D10, D14 and D17 say why each
  is reached.
- **NOT this milestone:** route-level response compression and a GraphQL code-first builder
  (ROADMAP); `@Timed`/`@Observed` and HATEOAS (maintainer, 2026-12-10: auto-instrumentation covers
  the first, the second is skipped); a socket-level RPC protocol beyond one request and one reply
  (D7); `Deprecation`/`Sunset` headers per API version (§9).

### 0.1 Scope rules recorded from the maintainer (2026-12-07 and 2026-12-10)

1. Every row is screened with three questions, answered in §0.2: (Q1) does the edge, hosting
   platform or orchestrator already own this job; (Q2) do existing industry tools or libraries
   already do it; (Q3) what do other frameworks do, with primary sources. A row that fails Q1 or Q2
   becomes a recipe, a library wiring or "not in scope", and goes to the maintainer with a
   comparison table before it is built.
2. **Row 12, SQL driver instrumentation: CHANGED** (2026-12-07). Wire OpenTelemetry's existing
   instrumentation packages for `pg`, `mysql2` and others, the way M24b wired `http`/`ioredis`;
   build no instrumentation of our own. The parent-based sampler and baggage stay.
3. **Decorator rows forwarded for M150** (2026-12-10). Each calls the same one implementation as its
   function or service form (CLAUDE.md one-capability rule) and carries its own table in §3.19:
   - rows 5–6: a per-event gateway handler `@OnMessage('event')` whose return value is the ack (D6,
     D7);
   - row 4: header and media-type readers for the existing `@Version` (D5);
   - row 9: `@Retryable({ … })` over `resilience.wrap` (D11);
   - row 2 with M147: signed links to named routes (D3);
   - row 8: gRPC decorators (D9);
   - skipped: `@Timed`/`@Observed` and HATEOAS.
4. Cuts recorded for sibling milestones that M150 must not reopen: IP allow/deny lists (M147),
   tenant provisioning (M148, a migration-tool recipe).
5. Dependencies: M143k merged as !28 and M151 as !30. M150 builds on what they shipped (§1): M143k's
   realtime client queue, M151's decorator binding (`requireBinding`, `InstanceBinding.capability`,
   `assertDecoratedCapabilities`), M143s's `ctx.route`, and M147's `ISignedValues.signUrl`.

### 0.2 Screening (Q1, Q2, Q3) per row

Primary sources are listed in §10; the full surveys with quotes are kept outside the repository
(side-session notes, `m150-survey-http.md`, `m150-survey-realtime-grpc.md`,
`m150-survey-retry-observability.md`).

| Row                    | Q1 platform owns it?                                                                                                                      | Q2 library already does it?                                                                                               | Q3 frameworks                                                                                             | Result                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1 Response schema      | No: only AWS REST mapping templates reshape bodies, and AWS steers apps to proxy integrations                                             | The schema library strips (Zod `object` drops unknown keys); nothing applies it to a response                             | FastAPI `response_model` filters and validates; Fastify filters; NestJS opt-in serializer; Laravel        | Build, using the validation service's own parse (D1)             |
| 2 Named routes         | No                                                                                                                                        | `path-to-regexp` `compile` builds paths over its own grammar; Hono has no route names                                     | Laravel `route()`, ASP.NET `LinkGenerator`, Spring `MvcUriComponentsBuilder`, Rails; NestJS, Fastify none | Build in the kernel over its own parsed patterns (D2)            |
| 2+M147 Signed routes   | No                                                                                                                                        | No                                                                                                                        | Laravel `URL::temporarySignedRoute` and the `signed` middleware                                           | Build as a thin join of D2 and `signUrl` (D3)                    |
| 3 Content negotiation  | No; the CDN must vary on `Accept` (Cloudflare ignores `Vary` by default)                                                                  | Yes: `negotiator`, `@hapi/accept`, Hono `accepts()`; the repo has four hand-rolled `Accept` checks                        | Spring `produces` (406), ASP.NET formatters (406 opt-in), Laravel `prefers`, `@fastify/accepts`           | Build one dependency-free parser in `common` (D4)                |
| 4 Versioning           | Partly: Kong, Envoy and Gateway API route a header to separate deployments; several versions in one app and the 400 stay in the framework | No                                                                                                                        | NestJS HEADER/MEDIA_TYPE, Spring 7 `ApiVersionConfigurer`, Asp.Versioning readers, Fastify `constraints`  | Build in the kernel router (D5)                                  |
| 5 Per-event routing    | Only on AWS API Gateway WebSocket APIs (`$request.body.action`), not for the app's own socket                                             | Socket.IO, SignalR and Phoenix own their envelopes; no plain-`ws` event router found (not verified)                       | NestJS `@SubscribeMessage` over `{ event, data }`, SignalR hub methods, Phoenix `handle_in`               | Build (D6)                                                       |
| 6 Acknowledgements     | No                                                                                                                                        | Correlation by id is what Socket.IO, SignalR, Phoenix and JSON-RPC do, each inside its own protocol                       | SignalR `invoke`, Phoenix `push().receive`, Socket.IO `emitWithAck`; NestJS `WsAdapter` has none          | Build (D7)                                                       |
| 7 gRPC interceptors    | Partly: Envoy retries and times out; metadata and auth stay in the app                                                                    | Yes: connect-es transports take `interceptors`                                                                            | ASP.NET `Intercept`, Spring `@GlobalClientInterceptor`, grpc-js interceptors                              | Library wiring: pass through to connect-es (D8)                  |
| 8 gRPC decorators      | No                                                                                                                                        | connect-es `router.service(def, impl)` binds; decorators are the ergonomic layer                                          | NestJS `@GrpcMethod`; Spring binds `BindableService` beans                                                | Build over `IGrpcService.addService` (D9)                        |
| 9 Retry policy         | Partly: Envoy and Istio retry HTTP between services; nothing covers an in-process database or broker call                                 | Yes: `cockatiel`, `p-retry`; but the plugin already owns retry and `common` already has `fullJitterDelay`                 | Spring 7 `@Retryable`, Polly `ShouldHandle`/`UseJitter`/`MaxDelay`, AWS SDK full jitter                   | Extend the existing retry; reuse `fullJitterDelay` (D10, D11)    |
| 10 OTLP metrics        | Partly: the OpenTelemetry Collector's Prometheus receiver can scrape `/metrics` and forward OTLP (not verified in this survey)            | Yes: `@opentelemetry/sdk-metrics` + `exporter-metrics-otlp-http`                                                          | Spring Boot `micrometer-registry-otlp`, .NET `AddOtlpExporter`, Quarkus                                   | Library wiring through a `MetricProducer`, plus the recipe (D12) |
| 11 Exemplars           | Prometheus stores them only behind `--enable-feature=exemplar-storage` (experimental)                                                     | `@prometheus-io/client` emits OpenMetrics exemplars; OpenTelemetry JS cannot export them today                            | Spring Boot (sampled traces only); OpenMetrics spec                                                       | Build on the existing renderer, opt-in (D13)                     |
| 12 SQL instrumentation | No                                                                                                                                        | Yes: `@opentelemetry/instrumentation-pg`, `-mysql2`, `-mongodb`, `@prisma/instrumentation`; Drizzle's own tracer is inert | Spring Boot and .NET wire the instrumentation libraries                                                   | Library wiring, as the maintainer decided (D14)                  |
| 12 Sampler             | No                                                                                                                                        | Yes: `ParentBasedSampler` in the OpenTelemetry SDK the plugin already loads                                               | OpenTelemetry spec default `parentbased_always_on`; Spring Boot parent-based ratio                        | Library wiring (D15)                                             |
| 12 Baggage             | No                                                                                                                                        | Yes: `W3CBaggagePropagator` (`@opentelemetry/core`), `@opentelemetry/baggage-span-processor`                              | Spring Boot `management.tracing.baggage.*`                                                                | Library wiring for the format; the trust rules are ours (D16)    |

## 1. Contracts verified from SOURCE (not names)

All at `origin/develop` `d275c068d`. Paths are under `packages/`.

| Reference                       | Source (file:line)                                                                                                                                                                                                                         | Verified surface / fact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RouteSchema.response`          | `common/src/http.ts:577, 587`                                                                                                                                                                                                              | `Readonly<Record<number, unknown>>`; each value a bare schema or `RouteResponseDocumentation` (`:1471`: `schema`, `description`, `headers`, `content`).                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Nothing enforces it             | grep `kernel/src` for `.schema`: empty; `kernel/src/context/response.ts:140`                                                                                                                                                               | `json(body)` is a plain `JSON.stringify(body)`. No serializer hook. Readers of `schema.response`: `openapi-generator.ts:1328, 1779` and `mcp-plugin/src/compile/compile-tools.ts:89` only.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RouteDefinition`               | `common/src/http.ts:1180`                                                                                                                                                                                                                  | `handler`, `middleware?`, `middlewareGroups?`, `schema?`. No `name`, no `version`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M97b response shaping           | `decorator-plugin/src/decorators/response-status.ts:49`; `plugin/decorator-plugin.ts:628, 667-720`                                                                                                                                         | Status, `location` and headers only; `createHandler` sends `ctx.response.json(result)` or a view. No body shaping exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `IValidationService`            | `common/src/services/validation.ts:68, 83, 97, 108`                                                                                                                                                                                        | `validate<T>(schema, data): Result<T, readonly ValidationIssue[]>`, `validateAsync?`, `middleware(...)`. Schemas duck-typed as `{ safeParse }` (`validation-plugin/src/services/schema-parse.ts:15`).                                                                                                                                                                                                                                                                                                                                                                                                                |
| Strip policy                    | `validation-plugin/src/services/validation-service.ts:135, 165`; options `plugin/validation-plugin.ts:40, 51`                                                                                                                              | `SchemaPolicy { whitelist?, forbidNonWhitelisted? }` and `applySchemaPolicy` (Zod `.strip()`/`.strict()`), applied to request schemas only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `IRouterApi`                    | `common/src/plugin.ts:57, 82, 91, ~154, ~163`                                                                                                                                                                                              | Verbs `get(path, route)`, `group(prefix, configure)`, `listRoutes(): readonly RouteInfo[]`. No names, no URL builder anywhere in `packages/*/src`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Kernel router                   | `kernel/src/router/router.ts:332-390, 425-452, 522-626`                                                                                                                                                                                    | Hono `TrieRouter` stubs; `#entryMap` key `${method} ${path}`; duplicate → `RouteRegistrationError('duplicate')`; one winner per match. Two routes with one method and path cannot coexist today.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `RouteRegistrationError`        | `common/src/errors/route-registration.ts:11, 13`                                                                                                                                                                                           | `reason: 'regex-parameter' \| 'unsupported-pattern' \| 'duplicate'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ctx.route`                     | `common/src/http.ts:444`; set `kernel/src/application/application.ts:1836`                                                                                                                                                                 | Matched template including group prefix (M143s).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Kernel reads capabilities       | `kernel/src/application/application.ts:438-442, 723-758`                                                                                                                                                                                   | The kernel resolves `RUNTIME`, `TELEMETRY` and `LOGGER` itself; precedent for it resolving a provider token at start (D1).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ISignedValues.signUrl`         | `common/src/services/signed-values.ts:47-70, 121, 159`; impl `auth-plugin/src/signing/signed-values.ts:290`                                                                                                                                | `signUrl(target: string, { expiresIn, origin?, tenant?, method? }): Promise<string>`; target is an origin-relative path. `requireSignedUrl` at `auth-plugin/src/guards/signed-url-guard.ts:48`.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `IResponse`                     | `common/src/http.ts:221-429`                                                                                                                                                                                                               | `status`, `header`, `appendHeader`, `setHeaders`, `json`, `text`, `html`, `send`, `redirect`, `stream`, `snapshot`, `slot?`, `defer?`. No negotiation.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Hand-rolled `Accept` checks     | `auth-plugin/src/guards/index.ts:121`; `session-plugin/src/services/cache-marking.ts:105`; `graphql-plugin/src/http/media-type.ts:23`; `static-plugin/src/handler/static-handler.ts:160`                                                   | Four substring checks, none q-aware, none shared. q-aware parsers exist only for `Accept-Encoding` (`common/src/static/precompressed.ts:67`) and `Accept-Language` (`localization-plugin/src/format/negotiate.ts:75`).                                                                                                                                                                                                                                                                                                                                                                                               |
| `@Version`                      | `decorator-plugin/src/decorators/controller.ts:49`; applied `plugin/decorator-plugin.ts:1615`                                                                                                                                              | Stores `version`; used only as a path prefix `joinPaths(version, basePath, routePath)`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| OpenAPI documents               | `openapi-plugin/src/generators/documents.ts:26`; `openapi-generator.ts:427`                                                                                                                                                                | `OpenApiDocumentDefinition { prefixes, endpoint?, version?, … }`: documents split by path prefix; no version dimension.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `IWebSocketService`             | `common/src/services/websocket.ts:164, 327-356, 364-396, 424-494`                                                                                                                                                                          | `route(path, handlers, options?)`; `WebSocketHandlers` = one each of `onOpen`/`onMessage(conn, data: string \| Uint8Array)`/`onClose`/`onError`; `IWebSocketConnection.send(string \| Uint8Array)`. No envelope, no events, no ack.                                                                                                                                                                                                                                                                                                                                                                                  |
| Frame path                      | `websocket-plugin/src/services/websocket-service.ts:994-1057, 1014, 1018, 1039-1041`                                                                                                                                                       | Raw frames to `onMessage`; heartbeat echo dropped first (M143u); behaviours wrap `onMessage` with `{ kind: 'websocket', name: routePath, payload: frame }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `@Gateway`/`@OnMessage`         | `decorator-plugin/src/decorators/ingress.ts:219-240`; `plugin/ingress-registration.ts:185-210, 657-700`                                                                                                                                    | `@OnMessage()` takes no argument; V13-306's fix refuses a second `@OnMessage` on one gateway at boot. Registration calls `websocket.route(path, handlers, options)` — the function form's call.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| SDK realtime client             | `sdk/src/realtime/realtime-client.ts:21, 57-60, 111-141, 203-240`; contracts `websocket-contracts.ts:33, 42, 55, 61-87, 100-106`                                                                                                           | `createRealtimeClient` connects at once; `send(message)` (non-strings JSON-encoded), `close`; `onMessage({ data })`, `onBinary`; reconnect with `maxAttempts`/`delayMs`/`maxDelayMs`. No `on(event)`, no request, no correlation.                                                                                                                                                                                                                                                                                                                                                                                    |
| graphql-ws envelope             | `graphql-plugin/src/transports/ws/ws-protocol.ts:14-30, 33, 43, 85`                                                                                                                                                                        | `{ type, id?, payload? }`, close codes 4400–4429. Not reused (a different protocol).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `IGrpcService`                  | `common/src/services/grpc.ts:46, 148, 188, 197, 346`                                                                                                                                                                                       | `addService(definition, implementation?)`; `GrpcClientOptions { basePath, protocol, httpVersion, timeoutMs }`; no client interceptors. Server `GrpcPluginOptions.interceptors?: readonly unknown[]` (`grpc-plugin/src/interfaces/index.ts:65`).                                                                                                                                                                                                                                                                                                                                                                      |
| gRPC client build               | `grpc-plugin/src/client/grpc-client.ts:279, 332, 345, 365-417, 632-646, 691-707`                                                                                                                                                           | connect-es `createClient` over a delegating transport; real transports from `@connectrpc/connect-node`; `transportOptions` carry no `interceptors`; cache key at `:332` omits them; `traceparent` set on call headers, deliberately not an interceptor.                                                                                                                                                                                                                                                                                                                                                              |
| No gRPC decorators              | grep `decorator-plugin/src` for `grpc`: empty                                                                                                                                                                                              | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `RetryPolicy`                   | `common/src/services/resilience.ts:89, 177-183, 218-222, 256, 275`                                                                                                                                                                         | `{ limit, delay, backoff: 'fixed' \| 'exponential' }`; `wrap(fn, { retry?: boolean \| RetryPolicy, … })`. No jitter, cap or predicate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Retry engine                    | `resilience-plugin/src/patterns/retry.ts:16, 27-36, 48-53, 102-127`; copy `services/resilience-service.ts:36-44`                                                                                                                           | Retries every rejection except an aborted signal; `delay * 2 ** (attempt - 1)` clamped only to the timer limit; `validatedRetryCopy` copies the three fields only.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SDK retry                       | `sdk/src/retry/retry-strategy.ts:35-51, 65, 93, 163-191`; `sdk/src/http/contracts.ts:23-29`                                                                                                                                                | `ClientRetryPolicy = RetryPolicy & { maxRetryAfterMs? }`; its own classifier (`SAFE_METHODS`, `isRetryableStatus` 408/425/429/5xx) and the same backoff formula.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `fullJitterDelay`               | `common/src/reconnect/reconnect-supervisor.ts:99`; exported `common/src/index.ts:969`                                                                                                                                                      | `floor(random * (min(maxMs, initialMs * 2 ** attempt) + 1))`. The only jitter-plus-cap math in the repo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| HTTP status of an error         | `exceptions/src/errors/http-error.ts:85` (`statusCode`); `common/src/errors/status-hint.ts:89, 175`                                                                                                                                        | `HttpError.statusCode`; `httpStatusHintOf(error)` reads the common brand. Both are what a status classifier can read without importing `exceptions`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| M151 decorator binding          | `decorator-plugin/src/decorators/transactional.ts:104-131`; `caching.ts:206-238`; `metadata/method-binding.ts:94-106, 162-210, 337, 350`; `plugin/decorator-plugin.ts:960-1048`                                                            | The replacement method resolves the token on the instance binding and calls the service's own method; `assertDecoratedCapabilities` refuses a missing provider at start. The template for `@Retryable`.                                                                                                                                                                                                                                                                                                                                                                                                              |
| `IMetricsService`               | `common/src/services/metrics.ts:54, 76-193`                                                                                                                                                                                                | `counter`/`gauge`/`histogram`/`summary`/`get`; no observation takes trace context.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Metrics exposition              | `metrics-plugin/src/plugin/metrics-plugin.ts:40, 86-90`; `renderers/prometheus-renderer.ts:155-266`; `services/metrics-service.ts:253, 357`; `interfaces/index.ts:41`                                                                      | `text/plain; version=0.0.4` only; `MetricValue { value, sum?, buckets?, quantiles?, labels? }`. No OpenMetrics, no exemplars, no push, no `@opentelemetry` dependency.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Telemetry options and sampler   | `telemetry-plugin/src/interfaces/index.ts:44, 51-56, 125-183, 243-277`; `tracing/tracer.ts:113-114, 255-284`                                                                                                                               | `SamplingConfig { type: 'traceidratio'; ratio? }` → bare `TraceIdRatioBasedSampler`, else `AlwaysOnSampler`; `BasicTracerProvider` from `sdk-trace-base`.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Instrumentation registry        | `telemetry-plugin/src/instrumentation/instrumentation-registry.ts:97, 122, 168-224, 281`; loaders `database-instrumentation.ts:49, 81-85`                                                                                                  | Guarded literal `await import` per kind; `setTracerProvider` then `enable()`; platform gate `isInstrumentationSupported`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Propagation                     | `common/src/trace-context.ts:46, 70, 95-99`; `telemetry-plugin/src/tracing/tracer.ts:418-424`                                                                                                                                              | `traceparent` and raw `tracestate` only; `injectContext` writes `traceparent`. No baggage anywhere.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| CLI telemetry arm               | `cli/src/templates/client-dependencies.ts:21-45`; `cli/src/commands/add.ts:345-354, 1654-1689`; `cli/src/templates/telemetry-preload.ts:25-61`                                                                                             | Peers `api`, `sdk-trace-base ^2.9.0`, `resources`, `context-async-hooks`; Node adds `exporter-trace-otlp-http ^0.220.0`, `instrumentation ^0.220.0` and the Redis instrumentation; the preload's `include` is `TELEMETRY_HOOK_MODULES`.                                                                                                                                                                                                                                                                                                                                                                              |
| OpenTelemetry consumers         | `telemetry-plugin/package.json:43-53` (peers); `logger-plugin`, `messaging-plugin`, `queue-plugin` `package.json` and `deno.json` (test dependencies); `apps/ai-chat/package.json:31-40`; `cli/src/templates/client-dependencies.ts:21-45` | All on the 2.x / 0.220 line. `apps/ai-chat` also depends on `@ai-sdk/otel` 1.0.159, which pins `@opentelemetry/api` 1.9.1 as a regular dependency.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| OpenTelemetry line (npm, today) | `npm view`, 2026-12-14; [changelog 3.0.0](https://github.com/open-telemetry/opentelemetry-js/blob/main/CHANGELOG.md)                                                                                                                       | 3.0.0 removed `sdk-trace-base` (its classes move to `@opentelemetry/sdk-trace` 3.1.2), removed `AsyncHooksContextManager` (the plugin uses `AsyncLocalStorageContextManager`, `telemetry-plugin/src/tracing/context-manager.ts:48-51`), and needs Node `>=22.15.0` and `@opentelemetry/api ^1.10.0`. 3.x-line versions: `sdk-metrics` 3.1.2, `exporter-trace-otlp-http`/`exporter-metrics-otlp-http`/`instrumentation`/`instrumentation-http` 0.302.0, `instrumentation-undici` 0.36.1, `-ioredis` 0.74.1, `-redis` 0.74.1, `-amqplib` 0.73.1, `-kafkajs` 0.35.1, `-pg` 0.79.1, `-mysql2` 0.72.1, `-mongodb` 0.79.1. |
| CLI Node floor                  | `cli/src/utils/node-version.ts:16`; tests `cli/test/unit/node-version.test.ts`, `cli/test/e2e/node-floor-bin.test.ts`, `create/test/unit/bin.test.ts`                                                                                      | `HARD_FLOOR_NODE = '22.9.0'`; supported range `^22.23.4 \|\| ^24.22.1 \|\| >=26.12.1` already lies above 22.15.0. Prose copies: `PUBLIC_API.md:13139, 13206`, `docs/cli.md:74`, `docs/plugins.md:1438`, `packages/cli/README.md:34, 583-584`, `packages/create/README.md:9`.                                                                                                                                                                                                                                                                                                                                         |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                      | Resolution (picked side)                                                                   | Doc deliverable (same PR)                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| C1  | `RouteSchema.response` JSDoc (`common/src/http.ts:586`) says only "Response schemas keyed by status code"; readers may take it as enforced, and the gap hunt shows it is not. | D1 makes it enforced; the JSDoc states what is enforced (JSON bodies only) and how.        | `common` JSDoc, `PUBLIC_API.md` `RouteSchema`, validation and kernel READMEs. |
| C2  | `@Version` JSDoc (`controller.ts:36-48`) defines a version as a path prefix only.                                                                                             | D5: the prefix is the `uri` strategy, the default; header and media-type strategies added. | Decorator JSDoc, `PUBLIC_API.md`, decorator-plugin README.                    |
| C3  | `refuseMultipleGatewayHandlers`' message (`ingress-registration.ts:185-210`) says "a gateway takes one handler per event. Dispatch inside one handler instead."               | D6 allows one handler per named event; the refusal remains for two handlers of one event.  | The error text, its test, the decorator-plugin README.                        |
| C4  | ROADMAP row 12 reads "SQL driver instrumentation" with no record of the maintainer's 2026-12-07 change.                                                                       | Record it.                                                                                 | `ROADMAP.md` M150 section, the branch's first edit.                           |
| C5  | `SamplingConfig.type` JSDoc says "Currently only `'traceidratio'` is supported" and implies the ratio applies to every span.                                                  | D15: the ratio applies to root spans; a remote parent's decision is kept.                  | Telemetry JSDoc, `PUBLIC_API.md`, telemetry README.                           |

## 3. Design decisions

The maintainer decided on 2026-12-14: option A for D1–D16, option B for D17 and option C for D18.
The comparison tables put to the maintainer are in §3.19.

### 3.1 D1 — Response-schema enforcement

- **Decision:** a declared response schema shapes the JSON body. At registration, for a route whose
  `schema.response` declares a schema for a status, the kernel records it; at start it resolves a
  new `CAPABILITIES.RESPONSE_SCHEMA` provider (`IResponseSchemaService`, `common`), registered by
  `validation-plugin`. `ctx.response.json(body)` on such a route calls `shape(schema, body)`: the
  validation service parses the body with the strip policy forced, and the parsed value is
  serialized. The seam: `#dispatchRoute` (`kernel/src/application/application.ts:1817`), after
  `handle.setRoute`, installs the matched entry's precomputed shaper on the response through the
  internal `RequestContextHandle` (a new internal setter, not exported); `json()` stays synchronous
  and calls the shaper with the status set at that moment, using the service's synchronous
  `validate` (`common/src/services/validation.ts:83`). A body that fails its schema — or a schema
  that throws, such as one with an async refinement — is not sent: `json()` throws a new
  `ResponseSchemaError` (`common`, carrying the route, the status and the issues' paths and
  messages, never the body), which reaches the existing `#finishFailure` path
  (`application.ts:2126`): a masked `500` Problem Details and an `error` log line. A status with no
  declared schema, and `text`/`html`/`send`/`stream` bodies, pass unchanged. A route that declares a
  response schema with no provider registered refuses at start (the declaration now promises
  enforcement). Decorated handlers are covered because they send through `ctx.response.json`.
- **Review corrections (2026-12-14):**
  - Only the route's own response goes through the shaper. `respondWithError`
    (`common/src/errors/error-responder.ts:245-270`) and every kernel failure path write through an
    unshaped path (the shaper is cleared before failure handling), so a Problem Details body, a
    validation 400 or the masked 500 is never shaped and a shaping failure cannot recur inside
    `#finishFailure`.
  - The error has two paths, both tested: without `errorHandler`, `#finishFailure`; with it (every
    starter, `rest-starter/src/app.ts:29`), the middleware, which shows an error's message when
    `maskInternalErrors: false`. So `ResponseSchemaError.message` names only the route and status;
    the issue paths ride on a property the log line reads, never in the message.
  - R1 (maintainer, 2026-12-14: A): at start the kernel unwraps each declared value (a
    `RouteResponseDocumentation` wrapper, `common/src/http.ts:1471`, gives its `schema`) and asks
    `compile`. A value that can parse (`safeParse`) is enforced. A plain JSON Schema
    (`withJsonSchema`, `common/src/openapi/json-schema-brand.ts:34`) or a documentation-only
    declaration passes unchanged and is named once in one `warn` line at start (route, status).
    Start refuses only when at least one value can parse and no `RESPONSE_SCHEMA` provider is
    registered; apps that only document responses (openapi or mcp without `ValidationPlugin`) start
    as today.
  - R2 (maintainer, 2026-12-14: A): the strip is forced at the top level; a nested object keeps its
    own declared policy. A default nested `z.object` strips (tested, with an array of objects); an
    explicitly loose nested object (`looseObject`, `passthrough`) passes extra fields, and the
    README says so.
  - `IResponseSchemaService` has two methods: `compile(schema): CompiledResponseSchema | undefined`
    (called once per route and status at start; `undefined` for a value it cannot enforce) and
    `CompiledResponseSchema.shape(body): Result<unknown, readonly ValidationIssue[]>`, so `.strip()`
    is applied once, never per response. Token string `'response-schema'`, with its entry in
    `common/src/capability-services.ts`.
  - The issues are logged by the kernel's existing unhandled-error log line (it reads the error's
    issues property); `validation-plugin` logs nothing.
- **Why:** FastAPI's behaviour — filter and validate, 500 on mismatch — closes the leak the row
  names; the schema library already strips, so the framework only applies it.
- **Test home:** `kernel/test/unit/response-shaping.test.ts` (including an error body on a route
  with a declared 4xx and 500 schema, and both error paths),
  `validation-plugin/test/integration/response-schema.test.ts`, the gate probe (§7).

### 3.2 D2 — Named routes and URL generation

- **Decision:** `RouteDefinition.name?: string`; the kernel refuses a duplicate name at registration
  (`RouteRegistrationError` reason `'duplicate-name'`, naming both owners). The kernel builds URLs
  from its own parsed pattern: `urlFor(name, params?, query?)` returns an origin-relative path; a
  missing or extra parameter throws `TypeError`; values are encoded with `encodeURIComponent` per
  segment; a wildcard takes a `/`-separated value encoded per segment. Reachable as
  `IRouterApi.urlFor` (plugins) and as `IRouteUrls` under a new `CAPABILITIES.ROUTE_URLS` the kernel
  registers (handlers and services). Decorators: `@RouteName('users.show')` on a method registers
  its route with that name.
- **Review corrections (2026-12-14):**
  - Every pattern form the router accepts (`router.ts:208-230`) builds: an optional final `:name?`
    is omitted when its parameter is absent; `*` takes the parameter key `'*'`; a final `prefix*`
    takes `'*'` and appends it after the prefix. Each form is a row in the round-trip table.
  - A parameter value, or a wildcard segment, of `.` or `..` throws `TypeError` (`signUrl`
    normalizes dot segments, `signed-values.ts:122-160`, so such a value would build or sign another
    route's path). An empty value for a required parameter throws too.
  - Token string `'route-urls'`, with its entry in `common/src/capability-services.ts`.
- **Why:** the kernel already owns the parsed pattern; a second grammar (`path-to-regexp`) could
  disagree with the router.
- **Test home:** `kernel/test/unit/route-urls.test.ts`,
  `decorator-plugin/test/unit/route-name.test.ts`.

### 3.3 D3 — Signed links to named routes

- **Decision:** `ISignedValues.signRoute(name, params, options: SignUrlOptions & { query? })` builds
  the path with `IRouteUrls.urlFor` and returns `signUrl(path, options)` — one signing
  implementation. `auth-plugin` declares `ROUTE_URLS` as consumed; an unknown name throws the
  `urlFor` error. A required method added to `ISignedValues` is breaking for implementors and ships
  in `0.14.0`.
- **Review corrections (2026-12-14):**
  - `signRoute` binds the link to the named route's own method: `options.method` defaults to it, and
    a different method throws `TypeError` (`SignUrlOptions.method` defaults to `GET`,
    `signed-values.ts:61-69`, which would bind a POST route's link to GET). This piece adds
    `signRoute` to `ISignedValues` in `common`, so piece 2 touches `common`.
- **Why:** Laravel's `temporarySignedRoute` pairing, without a second signer.
- **Test home:** `auth-plugin/test/unit/sign-route.test.ts` (a link signed by name passes
  `requireSignedUrl`; a tampered parameter fails).

### 3.4 D4 — Content negotiation

- **Decision:** one dependency-free parser in `common`: `negotiateMediaType(accept, offered)`
  (q-values, specificity `type/sub` > `type/*` > `*/*`, `q=0` refusals, the first offered type wins
  a tie), and `respondByAccept(ctx, handlers, { onUnacceptable?: 'first' | 'refuse' })`, which sets
  `Vary: Accept`, picks a handler and runs it. Default `'first'` (the first offered type, as
  ASP.NET, Hono and Laravel do); `'refuse'` answers `406` Problem Details listing the offered types.
  The hand-rolled checks move onto the parser where behaviour is equal (auth and session navigation,
  the static SPA fallback); graphql keeps its spec rule but reads the parsed list. No decorator
  (none forwarded).
- **Review corrections (2026-12-14):**
  - `graphql-plugin` already has a module-local `negotiateMediaType`
    (`graphql-plugin/src/http/media-type.ts:23`); it is renamed `negotiateGraphqlMediaType` and
    calls the `common` parser, so the two names never meet.
  - The parser has a second entry point for checks that need an explicit type:
    `acceptsMediaType(accept, type, { explicit: true })` is true only when `type` is named, not
    matched by `*/*` (the auth navigation rule, `auth-plugin/src/guards/index.ts:110-130`, and
    session cache-marking keep their behaviour and their tests unchanged).
- **Why:** the repository already has four disagreeing `Accept` checks; one helper in `common` is
  the AI_GUIDELINES §2.1 exception's own case.
- **Test home:** `common/test/unit/media-type-negotiation.test.ts` (table-driven); the four call
  sites' existing tests pass unchanged.

### 3.5 D5 — Header and media-type API versioning

- **Decision:** `RouteDefinition.version?: string`, and an application option `versioning` taking
  one of three strategies: `{ strategy: 'uri' }` (the default), `{ strategy: 'header', header }` and
  `{ strategy: 'media-type', parameter }`, each with an optional `defaultVersion`. `'uri'` prefixes
  the path as `@Version` does today. Under `'header'` and `'media-type'`, routes with one method and
  path may differ by version: the kernel keys them `${method} ${path} ${version}`. `Router.match`
  takes no request today (`router.ts:522`), so `#dispatchRoute` resolves the request's version from
  the configured header or `Accept` parameter and passes it as a third argument; among the Hono
  candidates, an entry with the requested version beats a version-neutral one at equal rank, and an
  entry for another version is dropped. The kernel sets `Vary` on the header it read, and answers
  `400` Problem Details listing the supported versions when the version is missing (with no default)
  or unsupported. A route without a version is version-neutral. `@Version('2')` sets
  `RouteDefinition.version` and the kernel applies the strategy — one implementation for both forms.
  OpenAPI documents gain an `apiVersion` filter.
- **Review corrections (2026-12-14):**
  - `Router.match` gains a third result kind, `{ versionMismatch: true, versions }`, returned when
    the path matched one or more versioned routes and none fits the request's version; it becomes
    the `400`. The single-candidate fast path applies the same filter. The missing-version `400`
    fires only when every matching candidate is versioned and no default applies, so a
    version-neutral route (`/health`) answers without a version.
  - R5 (maintainer, 2026-12-14: A): a version id is compared literally. Under `'uri'` any `@Version`
    value works as today (`'v1'` → `/v1`, `'api/v1'` → `/api/v1`). Under `'header'` and
    `'media-type'` an id must be one token matching `[A-Za-z0-9._-]+`; anything else refuses at
    registration with `RouteRegistrationError` reason `'invalid-version'`. The header value `v1`
    matches the id `'v1'`.
  - R6 (maintainer, 2026-12-14: A): an OpenAPI document without an `apiVersion` filter refuses at
    start when it would hold two versions of one method and path (the generator keys
    `paths[path][method]`, `openapi-generator.ts:1036-1050`); the error names the operation and
    tells the app to declare one named document per version.
- **Why:** NestJS and Spring 7 resolve the version inside route selection; resolving it after
  routing would need a dispatcher handler per path.
- **Test home:** `kernel/test/unit/versioned-routes.test.ts`,
  `decorator-plugin/test/unit/version-strategies.test.ts`,
  `openapi-plugin/test/unit/version-documents.test.ts`.

### 3.6 D6 — Per-event gateway routing

- **Decision:** `WebSocketHandlers.events?: Readonly<Record<string, WebSocketEventHandler>>`. With
  `events` set, a text frame that parses as `{ event: string, data?: unknown, id?: string }` goes to
  the handler for `event`; a binary frame, a non-envelope or an unknown event goes to `onMessage`,
  or is dropped with one `debug` log when there is no `onMessage`. `@OnMessage('event')` adds an
  entry; bare `@OnMessage` stays the fallback. Two handlers for one event refuse at boot (C3).
  Ingress behaviours see `name: '<path>#<event>'` and `payload: data`. Server pushes use
  `sendEvent(conn, event, data)` from `common`, so the frame shape lives in one place.
- **Review corrections (2026-12-14):**
  - The event table is copied into a `Map` at registration; a frame's `event` is looked up with
    `Map.get`, so `toString`, `constructor` and `__proto__` are unknown events, never inherited
    functions (tested).
  - `@OnMessage` is a bare decorator today (`decorator-plugin/src/decorators/ingress.ts:236`), and
    the CLI schematic writes it bare (`cli/src/schematics/ws-route.ts:31`). R3 (maintainer,
    2026-12-14: A): both forms are accepted. Bare `@OnMessage` is the fallback;
    `@OnMessage('event')` registers one event; the decorator tells them apart by its arguments (a
    called form's first argument is a string). Generated code is unchanged; a test covers both forms
    on one gateway.
  - **Piece 3 review (maintainer, 2026-12-15: decision 5, A):** a frame with a valid `id` that no
    handler takes (an unknown event and no `onMessage`) is answered
    `{ id, error: { status: 404, title: 'Not Found' } }` instead of being dropped, so a client
    request fails at once rather than at its timeout; a frame without an `id` is still dropped with
    one `debug` log. The acknowledgement writers are internal to `websocket-plugin`, so no
    application can send an unmasked error reply.
  - `sendEvent` and the envelope live in `common/src/realtime-events.ts`, tested by
    `common/test/unit/realtime-events.test.ts`.
- **Why:** NestJS `WsAdapter`'s `{ event, data }` is the shape agents and clients already know.
- **Test home:** `websocket-plugin/test/integration/gateway-events.test.ts` (real socket),
  `decorator-plugin/test/unit/gateway-events.test.ts`.

### 3.7 D7 — Acknowledgements

- **Decision:** an envelope with an `id` (1–64 printable ASCII characters) asks for a reply; without
  one it is fire-and-forget (the JSON-RPC rule). The handler's resolved value is sent as
  `{ id, data }`; a throw as `{ id, error: { status, title } }`, with `HttpError` and status-hint
  errors answered by their status and anything else masked as `500` (the GraphQL masking rule). The
  SDK client gains `emit(event, data)`, `request(event, data, { timeoutMs? })` (default `10000`;
  rejects with `RealtimeAckTimeoutError`; a disconnect rejects pending requests with
  `RealtimeDisconnectedError`) and `on(event, handler)`; ids are generated per client. The server
  keeps no ack state.
- **Why:** SignalR and Phoenix correlate by id with a client-side timeout; Phoenix's 10 s default is
  the documented one.
- **Test home:** `websocket-plugin/test/integration/gateway-acks.test.ts`,
  `sdk/test/unit/realtime-requests.test.ts`, the gate's real-socket probe.

### 3.8 D8 — gRPC client interceptors

- **Decision:** `GrpcClientOptions.interceptors?: readonly unknown[]` (typed in `grpc-plugin` as
  connect-es `Interceptor[]`, as the server option already is) and a plugin-wide
  `clientInterceptors` applied before per-client ones, both passed to the connect-node transport.
  The client cache key includes interceptor identity. `traceparent` stays on call headers, set
  before interceptors run, so they see it.
- **Review corrections (2026-12-14):**
  - connect-node transports are cached per origin and shared by every client of that origin
    (`grpc-plugin/src/client/grpc-client.ts:615-647`), so interceptors cannot ride on the shared
    transport. Each client builds its own transport with its interceptors and passes the origin's
    existing `Http2SessionManager` as `sessionManager` (connect-node 2.3.0
    `node-transport-options.d.ts:25`), so clients keep one HTTP/2 session per origin and never see
    each other's interceptors. Tested with two clients with different interceptors to one origin.
- **Why:** connect-es already implements interceptors; this is wiring.
- **Test home:** `grpc-plugin/test/unit/client-interceptors.test.ts` plus one real-transport test.

### 3.9 D9 — gRPC decorators

- **Decision:** `@GrpcService(definition)` on a class and `@GrpcMethod(name?)` on its methods
  (default: the method's own name, the connect-es local name). Registration calls
  `grpc.addService(definition, implementation)` — the function form's call. A `@GrpcMethod` naming a
  method the definition lacks refuses at boot; unimplemented methods answer `unimplemented` (the
  connect-es default). Streaming handlers pass through as async generators.
- **Why:** NestJS's `@GrpcMethod` shape over the binding connect-es already does.
- **Test home:** `decorator-plugin/test/integration/grpc-decorators.test.ts`.

### 3.10 D10 — Retry policy: jitter, cap, predicate

- **Decision:** `RetryPolicy` gains `jitter?: 'none' | 'full'` (default `'full'` for exponential,
  `'none'` for fixed), `maxDelay?: number` (ms) and `retryOn?: (error: unknown) => boolean`. Default
  `retryOn`: retry everything except an aborted call and an error whose status (`statusCode`, or the
  `common` status hint) is 4xx other than 408, 425 and 429. The delay comes from one `common`
  helper, `retryDelayFor(policy, attempt, random?)`, built on `fullJitterDelay`; resilience and the
  SDK client both call it. The SDK's `ClientRetryPolicy` omits `retryOn` (it classifies by method
  and status) and honours `jitter` and `maxDelay`. Range checks join `validateRetryPolicy`.
- **Review corrections (2026-12-14):**
  - The default `retryOn` reads a numeric `statusCode`, a numeric `status` (the SDK's
    `HttpClientError`, `sdk/src/errors.ts:25`) and the common status hint; a table row per source.
  - `fullJitterDelay` gains an optional `random = Math.random` parameter (additive).
    `retryDelayFor(policy, attempt, random?)` takes the one-based attempt of `computeBackoffMs`
    (`retry.ts:48`) and passes `attempt - 1`. `backoff: 'fixed'` with `jitter: 'full'` draws from
    `[0, delay]` without growth. An unset `maxDelay` caps at `2 ** 31 - 1` ms (the timer limit).
  - `retryDelayFor` ships from a dependency-free subpath, `@setu-ts/common/retry-delay`, as
    `@setu-ts/common/breaker-window` does, because the SDK imports only such subpaths for its
    browser bundle (`sdk/src/trace/trace-context-interceptor.ts:4-6`). The SDK guard
    `sdk/test/unit/type-only-common.test.ts` (`ALLOWED_VALUE_SPECIFIER`, `:17`) widens to the two
    subpaths, and its module-graph check proves `retry-delay` has no runtime imports; the lane
    config (`test/deno-lane/lane.config.json`) and `scripts/node-manifests.ts` gain the subpath as
    they carry `breaker-window`.
  - The SDK's `validateRetryPolicy` (`sdk/src/retry-strategy.ts:45-51`) refuses an exponential
    policy whose uncapped delay overflows; with `maxDelay` set the refusal no longer applies.
- **Why:** retrying a 4xx is the hazard the gap hunt named; AWS, Envoy and cockatiel jitter by
  default.
- **Test home:** `resilience-plugin/test/unit/retry-policy.test.ts`,
  `common/test/unit/retry-delay.test.ts`, `sdk/test/unit/retry-strategy.test.ts`.

### 3.11 D11 — `@Retryable`

- **Decision:** `@Retryable(policy: Partial<RetryPolicy>)`, with `RetryPolicy`'s own names (`limit`,
  `delay`, `backoff`, `jitter`, `maxDelay`, `retryOn`), merged over the plugin's `defaultRetry`. The
  replacement resolves `CAPABILITIES.RESILIENCE` on the binding and calls
  `resilience.wrap(() => original.apply(this, args), { retry })()` — the service's own call. Only
  `Promise`-returning methods type-check; `assertDecoratedCapabilities` refuses a missing provider.
- **Review corrections (2026-12-14):**
  - The merge seam: `WrapOptions.retry` widens to `boolean | Partial<RetryPolicy>`
    (`common/src/services/resilience.ts:222`), and `ResilienceService#resolveRetry`
    (`resilience-plugin/src/services/resilience-service.ts:156`) merges a partial over the plugin's
    `defaultRetry`. `@Retryable` passes its partial through `wrap`, so both entry points merge in
    one place; the test drives both under a non-default `defaultRetry`.
- **Why:** one vocabulary for one policy; the forwarded row's Spring names (`maxRetries`) would be a
  second name for `limit`.
- **Test home:** `decorator-plugin/test/unit/retryable.test.ts` (both entry points under a
  non-default policy).

### 3.12 D12 — OTLP metrics export

- **Decision:** `MetricsPlugin({ export: { otlp: { endpoint, headers?, intervalMs? } } })`. An
  internal `MetricProducer` reads the existing registry's snapshot and hands it to
  `PeriodicExportingMetricReader` with `OTLPMetricExporter` (`@opentelemetry/sdk-metrics ^3.1.2` and
  `@opentelemetry/exporter-metrics-otlp-http ^0.302.0`, lazy optional peers, guarded literal
  imports, on the 3.x line D17 moves to). One registry, two exits; the Prometheus route is
  unchanged. The producer seam is the experimental `metricProducers` option, isolated in one
  internal file with a test that fails if the option's shape changes. The README also gives the
  Collector-scrape recipe.
- **Review corrections (2026-12-14):**
  - `MetricReader.collect()` throws unless a `MeterProvider` binds it (sdk-metrics 3.1.2
    `export/MetricReader.mjs:53`), so the plugin builds
    `new MeterProvider({ resource, readers: [reader] })`; the resource carries `service.name` from
    the export option's `serviceName`, defaulting to the telemetry plugin's own default
    (`'hono-app'`, the kernel has no application name; corrected 2026-12-16) so one app's traces and
    metrics join; the provider shuts down in the plugin's `onShutdown` (final export, bounded by the
    reader's export timeout).
- **Why:** scrape-less deployments (Workers, short jobs) need push; the SDK does the protocol.
- **Test home:** `metrics-plugin/test/unit/otlp-producer.test.ts`, a guarded real-import test, and a
  local OTLP receiver test reading the exported points back.

### 3.13 D13 — Exemplars

- **Decision:** opt-in `MetricsPlugin({ exemplars: true })`. Counter and histogram observations read
  `ITelemetryService.activeSpanContext()` and keep the latest sampled trace and span id per series
  (per bucket for histograms). `/metrics` serves OpenMetrics (`application/openmetrics-text`,
  version 1.0.0, `# EOF`, exemplars on `_total` and `_bucket`) when `Accept` prefers it — through
  D4's parser — and the 0.0.4 text otherwise, unchanged. Not exported over OTLP (OpenTelemetry JS
  cannot today; §9).
- **Review corrections (2026-12-14):**
  - OpenMetrics names: a counter registered as `x_total` (`http-collector.ts:50-51`) is rendered as
    family `x` (`# TYPE x counter`) with the sample `x_total`; the 0.0.4 text keeps today's names. A
    renderer test pins both.
  - An exemplar is kept only when the active span is sampled (`traceFlags & 1`).
  - The metrics plugin (priority 100) resolves `CAPABILITIES.TELEMETRY` lazily on the first
    observation after start, and records no exemplar when it is absent.
- **Why:** the renderer is ours and small; switching registries to get exemplars would be a rewrite.
- **Test home:** `metrics-plugin/test/unit/openmetrics-renderer.test.ts`,
  `metrics-plugin/test/integration/exemplars.test.ts`.

### 3.14 D14 — SQL driver instrumentation

- **Decision:** new `InstrumentationKind` members `'pg'`, `'mysql2'` and `'mongodb'`, loaded like
  the M24b kinds (guarded literal imports, `setTracerProvider` then `enable()`, the
  `true | { instrumentation?, config? }` shape), on the 3.x line D17 moves to
  (`instrumentation-pg ^0.79.1`, `-mysql2 ^0.72.1`, `-mongodb ^0.79.1`, each on
  `@opentelemetry/instrumentation ^0.302.0`). Library defaults are kept; `enhancedDatabaseReporting`
  is documented as recording parameter values. Node only, through the existing platform gate; Bun
  and Deno are documented as uncovered. CLI: `setu add telemetry` installs the instrumentation for
  the project's database arm and adds the driver to `TELEMETRY_HOOK_MODULES`.
- **Review corrections (2026-12-14):**
  - Prisma v7 on MySQL runs over `mariadb` through `@prisma/adapter-mariadb`
    (`cli/src/commands/add.ts:3158`), and OpenTelemetry publishes no mariadb instrumentation (npm
    404, 2026-12-14). That arm stays uninstrumented and the README says so; nothing of ours is built
    (maintainer, 2026-12-07).
  - `TELEMETRY_HOOK_MODULES` is a constant in a fixed preload (`telemetry-preload.ts:31-61`); it
    becomes `telemetryHookModules(arm)`, and the `pg` arm hooks `pg` and `pg-pool`.
  - R9 (maintainer, 2026-12-14: A): where a library can mask the statement, the plugin turns masking
    on by default (mysql2's `maskStatement`; mongodb's value-masking serializer), each name checked
    in the installed package's `.d.ts` at implementation and the check recorded in the piece's
    report; an app's `config` overrides it. The pg instrumentation has no masking option, so the
    README tells apps to pass values as parameters. A test runs a query with an inlined literal per
    kind and asserts what the span records.
  - The ranges join `scripts/node-dependency-ranges.ts` (D17).
- **Why:** the maintainer's 2026-12-07 decision; these three cover the `pg`, `mysql2` and `mongodb`
  drivers the database-plugin arms load; Prisma on MySQL is the documented gap.
- **Test home:** `telemetry-plugin/test/unit/database-instrumentation.test.ts`, a guarded
  real-import test per kind against the backend containers, `cli` tests for the arm.

### 3.15 D15 — Parent-based sampler

- **Decision:** the plugin's sampler is always `ParentBasedSampler({ root })`, with `root` the ratio
  or always-on sampler it builds today. `sampling.parentBased: false` restores the bare sampler.
- **Why:** the OpenTelemetry spec default; a ratio that ignores the parent splits traces across
  services.
- **Test home:** `telemetry-plugin/test/unit/sampler.test.ts`.

### 3.16 D16 — Baggage

- **Decision:** off by default. `TelemetryPlugin({ baggage: { keys, copyToSpans? } })`, where `keys`
  is a string list or a predicate: inbound `baggage` is accepted only for allowed keys; outbound,
  every site that writes `traceparent` also writes the allowed `baggage` (R7 below); `copyToSpans`
  adds allowed entries as span attributes through the redaction seam. Formatting is `common`'s own
  (R8). `TelemetryContext` gains `baggage?`. `traceHeaders` and the baggage codec ship from a
  dependency-free subpath, `@setu-ts/common/trace-headers`, so the SDK may import them (D10's rule).
- **Review corrections (2026-12-14):**
  - No call site uses `injectContext`: each builds `traceparent` itself from a `SpanContext`
    (`grpc-client.ts:705`, `traced-broker.ts:66,176`, `outbox-service.ts:220`, `traced-queue.ts:95`,
    `sns-publisher.ts:246`, `workers-broker.ts:354`,
    `sdk/src/trace/trace-context-interceptor.ts:35`).
  - R7 (maintainer, 2026-12-14: A): baggage is kept on the request (inbound, after the allowlist)
    and on the active telemetry context; one `common` helper, `traceHeaders(spanContext, baggage?)`,
    returns `traceparent` (and `tracestate`) plus `baggage`, and every site above calls it instead
    of building `traceparent` itself, filtering through the allowlist. The SDK's interceptor uses
    the same helper through its dependency-free subpath rule (D10). Each site gets a test.
  - R8 (maintainer, 2026-12-14: A): `common` parses and serializes `baggage` itself, beside
    `trace-context.ts`, with the W3C limits (64 members, 8192 bytes, percent-encoded values); no
    `W3CBaggagePropagator` and no new peer.
- **Why:** baggage crosses trust boundaries and may carry personal data (W3C Baggage, security
  section); an allowlist keeps the default closed.
- **Test home:** `telemetry-plugin/test/unit/baggage.test.ts`,
  `common/test/unit/trace-context.test.ts`.

### 3.17 D17 — OpenTelemetry JS 3.x (maintainer: option B)

- **Decision:** M150 moves every OpenTelemetry consumer to the 3.x line before the observability
  rows build on it:
  - `telemetry-plugin` optional peers: `@opentelemetry/api ^1.10.0`,
    `@opentelemetry/sdk-trace ^3.1.2` (replacing `sdk-trace-base`), `resources ^3.1.2`,
    `context-async-hooks ^3.1.2`, `exporter-trace-otlp-http ^0.302.0`,
    `instrumentation-http ^0.302.0`, `-undici ^0.36.1`, `-ioredis ^0.74.1`, `-redis ^0.74.1`,
    `-amqplib ^0.73.1`, `-kafkajs ^0.35.1`; `@opentelemetry/api` is `~1.10.0`, because every 3.x
    package peers `>=1.10.0 <1.11.0` (`TELEMETRY_PEERS`' `~1.9.0`, `client-dependencies.ts:23`,
    moves with it). The guarded literal imports (`tracing/tracer.ts`,
    `exporters/console-exporter.ts`; `services/span-processor-factory.ts` imports nothing) load
    `@opentelemetry/sdk-trace`, and the missing-peer errors name it.
  - 3.x renames `BasicTracerProvider` to `TracerProvider` (sdk-trace 3.1.2 `dist/index.d.mts`).
    `OtelSdkModule` (`tracing/tracer.ts:96`), its use at `:276`,
    `diagnostics/diagnostic-span-processor.ts`, and the tests that construct it (`tracer.test.ts`,
    `register-global.test.ts`, `tracer-active-span.test.ts`, `otlp-real-import.test.ts`, the
    messaging and queue `trace-continuity-real.test.ts`, cli `telemetry-preload-real.test.ts`) move
    to the new name; `OtelSdkModule` gains `ParentBasedSampler` (D15). The upgrade step names the
    rename. `AsyncHooksContextManager` is not used, so its removal changes nothing.
  - Package manifests are generated by `scripts/node-manifests.ts` from
    `scripts/node-dependency-ranges.ts:46-56`, so the ranges change THERE (with D12's and D14's new
    packages), the manifests are regenerated, and `test/deno-lane/deno.json:21-35`,
    `test/deno-lane/lane.config.json:86-100`, `docs/plugins.md:113` and
    `packages/cli/test/fixtures/redis-develop-outputs.json` follow.
  - Workers: the 3.x packages dropped the `browser` field and their node platform imports `util`
    (`core/dist/platform/node/environment.mjs:2`), while `TELEMETRY_PEERS` installs on
    `cloudflare-workers` (`add.ts:345-354`). A Workers bundle check (wrangler dry-run build of a
    telemetry-arm Workers scaffold under `nodejs_compat`) joins §7.
  - The same ranges in the test dependencies and `deno.json` maps of `logger-plugin`,
    `messaging-plugin` and `queue-plugin`, and in `apps/ai-chat`.
  - `cli`: `TELEMETRY_PEERS` and the arm's ranges move to the same versions; `HARD_FLOOR_NODE` rises
    from `22.9.0` to `22.15.0` for the CLI and `@setu-ts/create`. Generated projects carry no floor
    or `engines` field, so they gain none; they run under the CLI's supported range, which already
    lies above 22.15.0. The refusal tests move: `cli/test/unit/node-version.test.ts`,
    `cli/test/unit/bin.test.ts:40`, `cli/test/e2e/node-floor-bin.test.ts` (its accepted `22.12.0` at
    `:49` becomes refused), `create/test/unit/bin.test.ts`; the existing
    `docs/upgrading.md:1057-1061` section is amended, not duplicated.
  - Docs: every prose copy of the floor (§1), the telemetry README and agent card, `PUBLIC_API.md`,
    a CHANGELOG entry and a `docs/upgrading.md` step for the peer rename and the floor.
- **Why:** the maintainer chose to build the new rows on the current line rather than on a
  deprecated one.
- **Test home:** the existing telemetry real-import tests (re-run on the new line),
  `cli/test/unit/node-version.test.ts`, `cli/test/e2e/node-floor-bin.test.ts`,
  `create/test/unit/bin.test.ts`, `check:apps` for `apps/ai-chat`, the Deno lane, and the publish
  gates with `release:verify`.

### 3.18 D18 — One branch, built in order (maintainer: option C)

- **Decision:** one branch and one merge request. The pieces are built in this order, each reviewed
  before the next starts; the implementer is named per piece:
  1. **HTTP core** — D1, D2, D4 (the `common` parser), D5: `common`, `kernel`, `validation-plugin`.
  2. **HTTP surfaces** — D3, `@RouteName`, `@Version` strategies, the OpenAPI `apiVersion` filter,
     the four `Accept` call sites: `common` (`signRoute`), `decorator-plugin`, `openapi-plugin`,
     `auth-plugin`, `session-plugin`, `static-plugin`, `graphql-plugin`.
  3. **Realtime** — D6, D7: `common`, `websocket-plugin`, `decorator-plugin`, `sdk`, and `cli` if R3
     changes the schematic.
  4. **gRPC** — D8, D9: `common`, `grpc-plugin`, `decorator-plugin`.
  5. **Retry** — D10, D11: `common`, `resilience-plugin`, `sdk`, `decorator-plugin`.
  6. **OpenTelemetry JS 3.x** — D17: `telemetry-plugin`, the three plugins' test dependencies,
     `cli`, `create`, `apps/ai-chat`.
  7. **Observability** — D12–D16: `metrics-plugin`, `telemetry-plugin`, `common`, `cli` (D14's arm),
     and the outbound baggage sites R7 settles (`sdk`, `grpc-plugin`, `messaging-plugin`,
     `queue-plugin`, `cloudflare-plugin`).
  8. **Docs round** — READMEs, agent cards, `PUBLIC_API.md`, CHANGELOG, upgrade steps, and the
     wording findings collected from review rounds 1–7.
- **Why:** the maintainer chose one branch; the order puts each shared piece before its readers (the
  `common` parser in 1 before exemplars in 7, the 3.x line in 6 before the rows that use it).
- **Test home:** not applicable.

### 3.19 Comparison tables

#### D1 — Response-schema enforcement

**Decision:** how a declared response schema shapes what is sent. **Context:** nothing reads
`schema.response` at send time (`kernel/src/context/response.ts:140`); a handler returning an entity
sends every field.

| Option              | What it does                                                                                                                             | What frameworks do                                                                                                                | Developer impact and way out                                                                                     | Cost and effect                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **A (recommended)** | Enforced whenever declared: strip and validate JSON bodies through the validation service; a mismatch is a masked 500 and an `error` log | [FastAPI](https://fastapi.tiangolo.com/tutorial/response-model/) filters and validates; a failure is a 500                        | Every route with a declared schema; a wrong declaration now fails. Way out: fix or loosen the schema, or drop it | M. Closes the leak; one parse per JSON response on declared routes |
| B                   | Strip only, never validate                                                                                                               | [Fastify](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/) serializes with the schema and never validates | A body missing a declared field goes out silently                                                                | M. Closes the leak, hides contract drift                           |
| C                   | Opt-in per route (`enforce: true`) or a decorator                                                                                        | [NestJS](https://docs.nestjs.com/techniques/serialization) opt-in `ClassSerializerInterceptor`                                    | Nothing changes until opted in; agents must know to opt in                                                       | S. The leak stays the default                                      |

**Why A:** a declared schema that does not hold is a documentation lie, and the row is a data leak.

#### D2 — Named routes and URL generation

**Decision:** where names live and how URLs are built. **Context:** `RouteDefinition` has no name
(`common/src/http.ts:1180`) and no URL builder exists in `packages/*/src`.

| Option              | What it does                                                                                          | What frameworks do                                                                                                                                                                                                                                                           | Developer impact and way out                                     | Cost and effect                           |
| ------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------- |
| **A (recommended)** | `name` on the definition; the kernel builds from its parsed pattern; `ROUTE_URLS` token; `@RouteName` | [Laravel](https://laravel.com/docs/12.x/urls) `route()`; [ASP.NET](https://learn.microsoft.com/en-us/aspnet/core/fundamentals/routing) `LinkGenerator` refuses duplicate names; [Spring](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-uri-building.html) | Opt-in per route. Way out: keep string paths                     | M. Links survive path changes             |
| B                   | Use `path-to-regexp` `compile` over the stored pattern                                                | [path-to-regexp](https://github.com/pillarjs/path-to-regexp) `compile`                                                                                                                                                                                                       | Same API; a second grammar may disagree with Hono's on wildcards | S plus a dependency; two pattern grammars |
| C                   | Not in scope                                                                                          | [NestJS](https://github.com/nestjs/nest/issues/10060) and [Fastify](https://fastify.dev/docs/latest/Reference/Routes/) have none                                                                                                                                             | Apps keep hand-built paths                                       | None. D3 loses its base                   |

**Why A:** the kernel already parses every pattern, so one grammar both builds and matches.

#### D3 — Signed links to named routes (forwarded row)

**Decision:** how M147's signed URLs meet row 2. **Context:** `signUrl` takes a literal path
(`common/src/services/signed-values.ts:159`).

| Option              | What it does                                                                           | What frameworks do                                                        | Developer impact and way out                                                        | Cost and effect                            |
| ------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------ |
| **A (recommended)** | `signRoute(name, params, options)` on `ISignedValues`, calling `urlFor` then `signUrl` | [Laravel](https://laravel.com/docs/12.x/urls) `URL::temporarySignedRoute` | One call. Implementors of `ISignedValues` add a method (0.14.0). Way out: `signUrl` | S. One signer, one builder                 |
| B                   | No API; a README recipe `signUrl(urls.urlFor(...), …)`                                 | no analogue found                                                         | Two calls; no break                                                                 | XS. The forwarded ergonomic row is not met |

**Why A:** it is the forwarded row, and it adds no second signing path.

#### D4 — Content negotiation

**Decision:** how a handler answers by `Accept`. **Context:** four unshared substring checks
(`auth-plugin/src/guards/index.ts:121`, `session-plugin/src/services/cache-marking.ts:105`,
`graphql-plugin/src/http/media-type.ts:23`, `static-plugin/src/handler/static-handler.ts:160`).

| Option              | What it does                                                                                                      | What frameworks do                                                                                                                                                                                                                                                                              | Developer impact and way out                                                      | Cost and effect                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------ |
| **A (recommended)** | `common` parser plus `respondByAccept`, `Vary: Accept`, first-offered fallback, `406` opt-in; four sites migrated | [ASP.NET](https://learn.microsoft.com/en-us/aspnet/core/web-api/advanced/formatting) falls back, 406 opt-in; [Hono](https://hono.dev/docs/helpers/accepts) returns a default; [Spring](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-requestmapping.html) 406 | Opt-in per handler. Way out: keep `ctx.response.json`                             | M. One parser; the four checks agree             |
| B                   | Depend on `negotiator`                                                                                            | [negotiator](https://github.com/jshttp/negotiator), [@fastify/accepts](https://github.com/fastify/fastify-accepts)                                                                                                                                                                              | Same API; `common` stays dependency-free only if the dependency lives in `kernel` | S plus a CommonJS dependency in the request path |
| C                   | 406 by default                                                                                                    | Spring                                                                                                                                                                                                                                                                                          | Odd clients get 406 where they got JSON before                                    | Same as A; stricter default                      |

**Why A:** the repository's own four checks show the need for one implementation, and the fallback
is the common default.

#### D5 — Header and media-type versioning (forwarded `@Version` row)

**Decision:** where the version is resolved. **Context:** the router keys routes by method and path
only (`kernel/src/router/router.ts:357`); `@Version` is a path prefix (`decorator-plugin.ts:1615`).

| Option              | What it does                                                                                                                           | What frameworks do                                                                                                                                                                                                                                                                                                                                     | Developer impact and way out                                                        | Cost and effect                               |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | --------------------------------------------- |
| **A (recommended)** | Kernel `versioning` strategy (`uri` default, `header`, `media-type`); version in the route key; 400 for missing or unsupported; `Vary` | [NestJS](https://docs.nestjs.com/techniques/versioning) HEADER/MEDIA_TYPE; [Spring 7](https://docs.spring.io/spring-framework/reference/web/webmvc-versioning.html) resolves in mapping, 400; [Asp.Versioning](https://dotnet.github.io/aspnet-api-versioning/) readers; [Fastify](https://fastify.dev/docs/latest/Reference/Routes/) constraints, 404 | `uri` users see no change. Way out: stay on `uri`, or route versions at the gateway | M. Several versions in one app, one mechanism |
| B                   | A per-path dispatcher picks a handler after routing                                                                                    | no analogue found                                                                                                                                                                                                                                                                                                                                      | Every versioned path needs a registered dispatcher; OpenAPI cannot see the variants | S. Leaks into every app                       |
| C                   | Not in scope: route versions to separate deployments at the gateway                                                                    | [Kong](https://developer.konghq.com/gateway/entities/route/), [Envoy](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/route/v3/route_components.proto), [Gateway API](https://gateway-api.sigs.k8s.io/guides/http-routing/)                                                                                                                  | One deployment per version                                                          | None. The forwarded row is not met            |

**Why A:** resolving inside route selection is what every surveyed framework does, and it keeps
OpenAPI able to document each version.

#### D6 — Per-event gateway routing (forwarded `@OnMessage('event')` row)

**Decision:** the envelope and dispatch rule. **Context:** one `onMessage` per route
(`common/src/services/websocket.ts:341`); V13-306's fix refuses a second `@OnMessage`.

| Option              | What it does                                                                             | What frameworks do                                                                                                                                                                                                      | Developer impact and way out                                             | Cost and effect                      |
| ------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------ |
| **A (recommended)** | `events` map over `{ event, data, id? }`; `onMessage` as fallback; `@OnMessage('event')` | [NestJS WsAdapter](https://docs.nestjs.com/websockets/adapter) `{ event, data }`; [AWS API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/websocket-api-develop-routes.html) `$default` fallback | Opt-in per gateway; raw `onMessage` unchanged. Way out: keep one handler | M. Matches the shape clients know    |
| B                   | A configurable selector (`(frame) => event`) instead of a fixed envelope                 | [NestJS](https://docs.nestjs.com/websockets/adapter) `setMessageParser`; the AWS route selection expression                                                                                                             | Flexible; the SDK client cannot know the shape                           | M. D7 needs a fixed shape anyway     |
| C                   | `{ type, id, payload }`, the graphql-ws shape                                            | [graphql-ws](https://github.com/enisdenjo/graphql-ws/blob/master/PROTOCOL.md)                                                                                                                                           | A second meaning of `type` beside graphql-ws's on the same server        | M. Confusable with graphql-ws frames |

**Why A:** the widest-known plain-WebSocket envelope, with the fallback AWS uses.

#### D7 — Acknowledgements (forwarded "return value is the ack" row)

**Decision:** how a reply is correlated and timed out. **Context:** no ack exists on the server or
in `sdk/src/realtime/realtime-client.ts`.

| Option              | What it does                                                                                                            | What frameworks do                                                                                                                                                                                                                                      | Developer impact and way out                                    | Cost and effect                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------- |
| **A (recommended)** | Optional client `id`; return value → `{ id, data }`, throw → `{ id, error }`; SDK `request` with a 10 s default timeout | [SignalR](https://github.com/dotnet/aspnetcore/blob/main/src/SignalR/docs/specs/HubProtocol.md) `invocationId`; [Phoenix](https://phoenix.hexdocs.pm/js/) `push(...).receive`, 10 s; [JSON-RPC](https://www.jsonrpc.org/specification) no id → no reply | Fire-and-forget unchanged. Way out: omit the id                 | M. Stateless server; one client timeout |
| B                   | Same, no default timeout                                                                                                | [Socket.IO](https://socket.io/docs/v4/client-options/) acks never time out unless a timeout is set                                                                                                                                                      | A lost reply hangs a promise forever                            | Same cost; hang risk                    |
| C                   | An `@Ack()` callback parameter instead of the return value                                                              | [NestJS](https://docs.nestjs.com/websockets/gateways) `@Ack()` (11.1.7)                                                                                                                                                                                 | Two ways to reply; the forwarded row asked for the return value | M. A second entry point                 |

**Why A:** it is the forwarded row, with the bounded timeout SignalR and Phoenix ship.

#### D8 — gRPC client interceptors

**Decision:** how interceptors reach a client. **Context:** `transportOptions` carry none
(`grpc-plugin/src/client/grpc-client.ts:632-640`) while connect-node accepts them.

| Option              | What it does                                                                                   | What frameworks do                                                                                                                                                                                                                                      | Developer impact and way out             | Cost and effect        |
| ------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------- |
| **A (recommended)** | Pass connect-es interceptors through, plugin-wide then per client; the cache key includes them | [connect-es](https://connectrpc.com/docs/web/interceptors/) `interceptors`; [ASP.NET](https://learn.microsoft.com/en-us/aspnet/core/grpc/interceptors); [Spring gRPC](https://docs.spring.io/spring-grpc/reference/client.html) global then per channel | Opt-in. Way out: none needed             | S. Wiring only         |
| B                   | A Setu-shaped interceptor type adapted to connect-es                                           | no analogue found                                                                                                                                                                                                                                       | A second interceptor vocabulary to learn | M. Wraps a working API |

**Why A:** the library already implements the feature.

#### D9 — gRPC decorators (forwarded row 8)

**Decision:** the decorator shape. **Context:** none exist;
`IGrpcService.addService(definition, implementation)` (`common/src/services/grpc.ts:197`).

| Option              | What it does                                                           | What frameworks do                                                                                     | Developer impact and way out                           | Cost and effect            |
| ------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | -------------------------- |
| **A (recommended)** | `@GrpcService(def)` + `@GrpcMethod(name?)`, registered by `addService` | [NestJS](https://docs.nestjs.com/microservices/grpc) `@GrpcMethod(service?, method?)`                  | Opt-in. Way out: the function form                     | S–M. One registration call |
| B                   | Class decorator only; every method of the class is a handler           | [Spring gRPC](https://docs.spring.io/spring-grpc/reference/server.html) binds a `BindableService` bean | Helper methods on the class become accidental handlers | S. Silent exposure risk    |

**Why A:** explicit per-method marking, with a refusal for a misspelt method.

#### D10 — Retry policy

**Decision:** default jitter and which errors retry. **Context:** every rejection retries and the
delay is unjittered and uncapped (`resilience-plugin/src/patterns/retry.ts:48-53, 102-127`).

| Option              | What it does                                                                                                                             | What frameworks do                                                                                                                                                                                                                                    | Developer impact and way out                                                                | Cost and effect                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **A (recommended)** | Full jitter by default on exponential; `maxDelay`; `retryOn` defaulting to "not a caller 4xx"; one shared delay helper the SDK also uses | [AWS SDK](https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html) full jitter, classified errors; [Envoy](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/router_filter) jittered, listed conditions | Existing policies now jitter and skip 4xx. Way out: `jitter: 'none'`, `retryOn: () => true` | S–M. Removes the 4xx hazard and synchronized retries |
| B                   | Add the three fields, keep defaults (no jitter, retry everything)                                                                        | [Spring 7](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/resilience/annotation/Retryable.html) and [Polly](https://www.pollydocs.org/strategies/retry.html) retry everything, no jitter by default             | No behaviour change                                                                         | S. The hazard stays the default                      |
| C                   | Replace the engine with `cockatiel`                                                                                                      | [cockatiel](https://github.com/connor4312/cockatiel) decorrelated jitter, predicates                                                                                                                                                                  | Same API outside; a new dependency                                                          | M. Two retry engines (the SDK keeps its own)         |

**Why A:** the gap hunt names the 4xx retry as the hazard, and the safe defaults are what platform
clients ship.

#### D11 — `@Retryable` (forwarded row 9)

**Decision:** the decorator's option names. **Context:** the forwarded row lists Spring's names
(`maxRetries`); `RetryPolicy` says `limit` (`common/src/services/resilience.ts:179`).

| Option              | What it does                                                                           | What frameworks do                                                                                                                   | Developer impact and way out                                       | Cost and effect                |
| ------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------ |
| **A (recommended)** | `@Retryable(Partial<RetryPolicy>)` with the policy's own names, over `resilience.wrap` | [Spring 7](https://docs.spring.io/spring-framework/reference/core/resilience.html) `@Retryable` uses its framework's own field names | Same names in code and decorator. Way out: call `wrap` directly    | S. One vocabulary              |
| B                   | Spring names (`maxRetries`, `retryOn`) mapped onto `RetryPolicy`                       | Spring 7                                                                                                                             | `maxRetries` = `limit - 1`: an off-by-one between two entry points | S. Two names, one easy mistake |

**Why A:** one policy should have one set of names.

#### D12 — OTLP metrics export

**Decision:** whether and how metrics are pushed. **Context:** the plugin only renders a scrape
(`metrics-plugin/src/plugin/metrics-plugin.ts:86-90`) and has no OpenTelemetry dependency.

| Option              | What it does                                                                                                    | What frameworks do                                                                                                                                                                                                                                                                                                 | Developer impact and way out                                   | Cost and effect                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | -------------------------------------------------------------- |
| **A (recommended)** | A `MetricProducer` over our registry into the OpenTelemetry reader and OTLP exporter; plus the Collector recipe | [Spring Boot](https://docs.spring.io/spring-boot/reference/actuator/metrics.html) OTLP registry; [.NET](https://github.com/open-telemetry/opentelemetry-dotnet/blob/main/src/OpenTelemetry.Exporter.OpenTelemetryProtocol/README.md) `AddOtlpExporter`; [Quarkus](https://quarkus.io/guides/opentelemetry-metrics) | Opt-in; two optional peers. Way out: scrape with a Collector   | M. Push for scrape-less hosts; leans on an experimental option |
| B                   | Recipe only: a Collector scrapes `/metrics` and forwards OTLP                                                   | The Collector's Prometheus receiver (not verified in this survey)                                                                                                                                                                                                                                                  | Needs a Collector and a reachable `/metrics`; no Workers story | XS. The row is met only where scraping works                   |
| C                   | Re-record every instrument into OpenTelemetry meters                                                            | no analogue found                                                                                                                                                                                                                                                                                                  | Two registries that can drift                                  | M–L. Duplicate state                                           |

**Why A:** library wiring that also serves hosts nothing can scrape; the B recipe ships in the
README under every option.

#### D13 — Exemplars

**Decision:** whether and where exemplars ship. **Context:** no exemplar field exists
(`metrics-plugin/src/interfaces/index.ts:41`); OpenTelemetry JS cannot export them.

| Option              | What it does                                                                  | What frameworks do                                                                                                                                                                                                                                               | Developer impact and way out                               | Cost and effect                     |
| ------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------- |
| **A (recommended)** | Opt-in; OpenMetrics exposition by `Accept`, exemplars on counters and buckets | [OpenMetrics](https://prometheus.io/docs/specs/om/open_metrics_spec/); [@prometheus-io/client](https://github.com/prometheus/client_js) `enableExemplars`; [Spring Boot](https://docs.spring.io/spring-boot/reference/actuator/metrics.html) sampled traces only | Prometheus needs `exemplar-storage`. Way out: leave it off | M. Metrics link to traces on scrape |
| B                   | Defer until OpenTelemetry JS exports exemplars                                | [Prometheus](https://prometheus.io/docs/prometheus/latest/feature_flags/) marks exemplar storage experimental                                                                                                                                                    | The row is not met                                         | None                                |

**Why A:** the renderer is ours, so the format change is small and self-contained.

#### D14 — SQL driver instrumentation (maintainer decision 2026-12-07)

**Decision:** which instrumentation packages to wire. **Context:** no database instrumentation
exists (`telemetry-plugin/src/interfaces/index.ts:44`).

| Option              | What it does                                                         | What frameworks do                                                                                                                                                      | Developer impact and way out                                         | Cost and effect                                                    |
| ------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **A (recommended)** | `pg`, `mysql2`, `mongodb` kinds plus CLI arm peers and preload hooks | [OpenTelemetry contrib](https://github.com/open-telemetry/opentelemetry-js-contrib/tree/main/packages) packages; Drizzle's own tracer is inert, so the driver is traced | Opt-in per kind. Way out: pass an instance through `instrumentation` | S–M. Every database-plugin driver covered                          |
| B                   | A plus `@prisma/instrumentation`                                     | [Prisma](https://www.prisma.io/docs/orm/prisma-client/observability-and-logging/opentelemetry-tracing) ships its own                                                    | ORM-level spans too                                                  | +S. It pins `@opentelemetry/instrumentation ^0.207`, an older line |
| C                   | A generic `instrumentations: unknown[]` escape hatch only            | no analogue found                                                                                                                                                       | Every app wires its own                                              | XS. No CLI help                                                    |

**Why A:** it covers the drivers the framework's own arms load, on the line the plugin already uses.

#### D15 — Parent-based sampler

**Decision:** the default sampler shape. **Context:** a bare ratio sampler
(`telemetry-plugin/src/tracing/tracer.ts:255-260`).

| Option              | What it does                                         | What frameworks do                                                                                                                                                                                                         | Developer impact and way out                                 | Cost and effect  |
| ------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ---------------- |
| **A (recommended)** | Always wrap in `ParentBasedSampler`; an opt-out flag | [OpenTelemetry spec](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/) default `parentbased_always_on`; [Spring Boot](https://docs.spring.io/spring-boot/reference/actuator/tracing.html) | Child spans follow the caller. Way out: `parentBased: false` | XS. Whole traces |
| B                   | A new type, old type unchanged                       | The OpenTelemetry environment names                                                                                                                                                                                        | The split-trace default stays                                | XS. Opt-in fix   |

**Why A:** it is the spec default, and a split trace is never what a user wants.

#### D16 — Baggage

**Decision:** the default and the trust rule. **Context:** no baggage anywhere
(`common/src/trace-context.ts:46-99`).

| Option              | What it does                                                                 | What frameworks do                                                                                                                                                               | Developer impact and way out                       | Cost and effect        |
| ------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------- |
| **A (recommended)** | Off by default; a key allowlist in and out; optional copy to span attributes | [W3C Baggage](https://www.w3.org/TR/baggage/) warns of sensitive data; [Spring Boot](https://docs.spring.io/spring-boot/reference/actuator/tracing.html) remote-fields allowlist | Opt-in. Way out: leave it off                      | S–M. Closed by default |
| B                   | Propagate all baggage, as OpenTelemetry's default propagators do             | [OpenTelemetry spec](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/) `tracecontext,baggage`                                                   | A client can inject entries every service forwards | S. Open trust boundary |

**Why A:** the framework fails closed at a trust boundary.

#### D17 — OpenTelemetry release line

**Decision:** which OpenTelemetry JS line M150 builds on. **Context:** peers on 2.x/0.220
(`telemetry-plugin/package.json:43-53`); 3.x is current and needs Node `>=22.15.0`.

| Option              | What it does                                              | What frameworks do | Developer impact and way out                                 | Cost and effect                              |
| ------------------- | --------------------------------------------------------- | ------------------ | ------------------------------------------------------------ | -------------------------------------------- |
| **A (recommended)** | Stay on 2.x/0.220; the 3.x migration is its own milestone | no analogue found  | None now. Way out: the follow-up                             | S. Deprecated `sdk-trace-base` stays a while |
| B                   | Migrate to 3.x inside M150                                | no analogue found  | Raises generated projects' Node floor from 22.9.0 to 22.15.0 | M–L. Two large changes in one review         |

**Why A:** a Node floor change deserves its own decision and smoke run.

**Maintainer's answer (2026-12-14):** B. §3.17 records the design.

#### D18 — Split into letters

**Decision:** one branch or parallel letters. **Context:** twelve rows over twelve packages; the
large M143 closeout ran as lettered lanes.

| Option              | What it does                                                                 | What frameworks do | Developer impact and way out         | Cost and effect                              |
| ------------------- | ---------------------------------------------------------------------------- | ------------------ | ------------------------------------ | -------------------------------------------- |
| **A (recommended)** | Five letters, M150a–e, in parallel lanes                                     | no analogue found  | Five smaller reviews; barrel rebases | Five plans and gate runs; fastest wall clock |
| B                   | Three letters: HTTP (a), protocols (b+c), resilience and observability (d+e) | no analogue found  | Fewer lanes, larger reviews          | Three gate runs                              |
| C                   | One branch, built in order                                                   | no analogue found  | One very large merge request         | One gate run; slowest; hardest review        |

**Why A:** the letters touch disjoint source files, so lanes finish independently.

**Maintainer's answer (2026-12-14):** C. §3.18 records the build order.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** `ISignedValues` gains a required `signRoute` (D3), `IRouterApi` gains
`urlFor` (D2), and `RouteRegistrationError.reason` widens (D2); behaviour changes for declared
response schemas (D1), retry defaults (D10) and the sampler (D15); the telemetry peers move to the
OpenTelemetry JS 3.x line (`sdk-trace-base` becomes `sdk-trace`) and the Node floor for the CLI and
generated projects rises to 22.15.0 (D17); ships in minor 0.14.0.

| Exported symbol                                                                            | Kind                     | Consumer / real code path that READS it                                                                                                                               |
| ------------------------------------------------------------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CAPABILITIES.RESPONSE_SCHEMA`, `IResponseSchemaService`                                   | token, interface         | Kernel `json()` on declared routes; registered by `validation-plugin`                                                                                                 |
| `RouteDefinition.name`, `RouteDefinition.version`                                          | fields                   | Kernel router (registration key, `urlFor`, version match)                                                                                                             |
| `IRouterApi.urlFor`, `CAPABILITIES.ROUTE_URLS`, `IRouteUrls`                               | method, token, interface | Plugins; handlers; `auth-plugin` `signRoute`                                                                                                                          |
| `ApplicationOptions.versioning`, `VersioningStrategy`                                      | option, type             | Kernel router version resolution                                                                                                                                      |
| `ISignedValues.signRoute`                                                                  | method                   | Applications; implemented in `auth-plugin`                                                                                                                            |
| `negotiateMediaType`, `respondByAccept`                                                    | functions (`common`)     | Handlers; auth, session, static, graphql call sites; metrics `/metrics`                                                                                               |
| `@RouteName`                                                                               | decorator                | `decorator-plugin` route registration                                                                                                                                 |
| `WebSocketHandlers.events`, `WebSocketEventHandler`, `sendEvent`                           | field, type, function    | `websocket-plugin` frame dispatch; gateway registration                                                                                                               |
| `NO_ACKNOWLEDGEMENT`                                                                       | constant                 | `decorator-plugin` hands it to `websocket-plugin` when a behaviour answers; an app handler returns it to send no reply                                                |
| `IRouterApi.prefixesVersionsInPaths()`                                                     | method                   | `decorator-plugin` asks the kernel router whether a version is part of the path (uri strategy) when it labels a route in a refusal, so the label matches `listRoutes` |
| `@OnMessage` / `@OnMessage(event)`                                                         | decorator (changed)      | Gateway registration builds `events`                                                                                                                                  |
| SDK `emit`, `request`, `on`, `RealtimeAckTimeoutError`, `RealtimeDisconnectedError`        | methods, errors          | Applications using `createRealtimeClient`                                                                                                                             |
| `GrpcClientOptions.interceptors`, `clientInterceptors`                                     | options                  | connect-node transport construction                                                                                                                                   |
| `@GrpcService`, `@GrpcMethod`                                                              | decorators               | Registration through `IGrpcService.addService`                                                                                                                        |
| `RetryPolicy.jitter`, `.maxDelay`, `.retryOn`, `retryDelayFor`                             | fields, function         | Resilience retry engine; SDK retry strategy                                                                                                                           |
| `@Retryable`                                                                               | decorator                | `resilience.wrap`                                                                                                                                                     |
| `MetricsPluginOptions.export`, `.exemplars`                                                | options                  | OTLP producer; OpenMetrics renderer                                                                                                                                   |
| `InstrumentationKind` members `'pg'`, `'mysql2'`, `'mongodb'`                              | union members            | Instrumentation registry loaders                                                                                                                                      |
| `SamplingConfig.parentBased`, `TelemetryPluginOptions.baggage`, `TelemetryContext.baggage` | options, field           | Tracer construction; propagation                                                                                                                                      |

### 4.1 Options — every option names its consumer

| Option                                       | Consumer                                                 | Behavior (per implementation)                              |
| -------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------- |
| `versioning` strategy, header, parameter     | kernel router                                            | `uri` prefixes; `header`/`media-type` resolve before match |
| `versioning.defaultVersion`                  | kernel router                                            | Used when the request carries no version                   |
| `respondByAccept` `onUnacceptable`           | `respondByAccept`                                        | `first` falls back; `refuse` answers 406                   |
| `request` `timeoutMs`                        | SDK realtime client                                      | Default 10000; rejects `RealtimeAckTimeoutError`           |
| `clientInterceptors`, `interceptors`         | gRPC client transport                                    | Plugin-wide first, then per client                         |
| `jitter`, `maxDelay`, `retryOn`              | resilience retry; SDK (not `retryOn`)                    | `retryDelayFor`; the default classifier                    |
| `export.otlp` endpoint, headers, interval    | metrics OTLP reader                                      | Periodic push                                              |
| `exemplars`                                  | metrics observations and renderer                        | Latest sampled exemplar per series or bucket               |
| `sampling.parentBased`                       | tracer                                                   | `false` → bare root sampler                                |
| `baggage.keys`, `baggage.copyToSpans`        | propagation, span start                                  | Allowlist in and out; attributes through redaction         |
| `instrumentations.pg`, `.mysql2`, `.mongodb` | instrumentation registry (`interfaces/index.ts:263-277`) | Guarded import, `setTracerProvider`, `enable()`; Node only |
| `export.otlp.serviceName`                    | metrics `MeterProvider` resource                         | `service.name`; defaults to `'hono-app'`, as traces do     |

## 5. Implementation files

Indicative; each piece's brief (§3.18) fixes its exact list.

| File                                                                                                                                                                                                                                                              | Purpose                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `src/index.ts` of every touched package                                                                                                                                                                                                                           | barrel exports                           |
| `common/src/http.ts`, `common/src/plugin.ts`, `common/src/tokens.ts`                                                                                                                                                                                              | route name and version, `urlFor`, tokens |
| `common/src/services/response-schema.ts`                                                                                                                                                                                                                          | `IResponseSchemaService`                 |
| `common/src/http/media-type-negotiation.ts`                                                                                                                                                                                                                       | D4 parser and `respondByAccept`          |
| `common/src/services/websocket.ts`, `common/src/realtime-events.ts`                                                                                                                                                                                               | `events`, envelope, `sendEvent`          |
| `common/src/services/resilience.ts`, `common/src/retry-delay.ts`                                                                                                                                                                                                  | policy fields, `retryDelayFor`           |
| `common/src/trace-context.ts`, `common/src/services/telemetry.ts`                                                                                                                                                                                                 | baggage                                  |
| `kernel/src/router/router.ts`, `kernel/src/router/route-urls.ts`, `kernel/src/router/versioning.ts`, `kernel/src/context/response.ts`                                                                                                                             | D1, D2, D5                               |
| `validation-plugin/src/services/response-schema-service.ts`                                                                                                                                                                                                       | D1 provider                              |
| `decorator-plugin/src/decorators/{http,controller,ingress,grpc,retryable}.ts`, `plugin/ingress-registration.ts`                                                                                                                                                   | decorators                               |
| `openapi-plugin/src/generators/documents.ts`                                                                                                                                                                                                                      | `apiVersion` filter                      |
| `auth-plugin/src/signing/signed-values.ts`                                                                                                                                                                                                                        | `signRoute`                              |
| `websocket-plugin/src/services/websocket-service.ts`, `websocket-plugin/src/events/event-dispatch.ts`                                                                                                                                                             | D6, D7                                   |
| `sdk/src/realtime/realtime-client.ts`, `sdk/src/realtime/realtime-requests.ts`, `sdk/src/retry/retry-strategy.ts`                                                                                                                                                 | D7, D10                                  |
| `grpc-plugin/src/client/grpc-client.ts`                                                                                                                                                                                                                           | D8                                       |
| `resilience-plugin/src/patterns/retry.ts`, `resilience-plugin/src/services/resilience-service.ts`                                                                                                                                                                 | D10                                      |
| `metrics-plugin/src/export/otlp-producer.ts`, `renderers/openmetrics-renderer.ts`, `services/exemplar-store.ts`                                                                                                                                                   | D12, D13                                 |
| `telemetry-plugin/src/instrumentation/database-instrumentation.ts`, `tracing/tracer.ts`, `tracing/baggage.ts`                                                                                                                                                     | D14–D16                                  |
| `telemetry-plugin/package.json`, `deno.json`, `src/tracing/tracer.ts`, `src/exporters/console-exporter.ts`, `src/services/span-processor-factory.ts`; `logger-plugin`, `messaging-plugin`, `queue-plugin` `package.json`/`deno.json`; `apps/ai-chat/package.json` | D17 3.x line                             |
| `cli/src/utils/node-version.ts` and its prose copies (§1)                                                                                                                                                                                                         | D17 Node floor                           |
| `cli/src/templates/client-dependencies.ts`, `cli/src/templates/telemetry-preload.ts`, `cli/src/commands/add.ts`                                                                                                                                                   | D14 CLI arm                              |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                                                                                                                                              | src covered                         | Key assertions (and the signature each call type-checks against)                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kernel/test/unit/response-shaping.test.ts`                                                                                                                                                                                                            | `context/response.ts`               | Undeclared field absent; mismatch → masked 500; undeclared status passes; no provider → start refusal                                                    |
| `validation-plugin/test/integration/response-schema.test.ts`                                                                                                                                                                                           | `response-schema-service.ts`        | Strip forced even for loose schemas; issues logged                                                                                                       |
| `kernel/test/unit/route-urls.test.ts`                                                                                                                                                                                                                  | `router/route-urls.ts`, `router.ts` | `urlFor(name, params, query)` encoding, wildcard, missing and extra params, duplicate-name refusal                                                       |
| `kernel/test/unit/versioned-routes.test.ts`                                                                                                                                                                                                            | `router/versioning.ts`              | Header and media-type resolution, neutral routes, default version, 400 body, `Vary`                                                                      |
| `decorator-plugin/test/unit/{route-name,version-strategies,retryable}.test.ts`                                                                                                                                                                         | decorators                          | Decorator and function forms give identical routes and behaviour under a non-default configuration                                                       |
| `openapi-plugin/test/unit/version-documents.test.ts`                                                                                                                                                                                                   | `documents.ts`                      | One document per `apiVersion`                                                                                                                            |
| `auth-plugin/test/unit/sign-route.test.ts`                                                                                                                                                                                                             | `signed-values.ts`                  | Signed by name passes `requireSignedUrl`; a tampered parameter gets 403                                                                                  |
| `common/test/unit/media-type-negotiation.test.ts`                                                                                                                                                                                                      | `media-type-negotiation.ts`         | Table: q-values, specificity, `q=0`, ties, `Vary`, the 406 body field by field                                                                           |
| `websocket-plugin/test/integration/gateway-{events,acks}.test.ts`                                                                                                                                                                                      | `event-dispatch.ts`, the service    | Real socket: routing, fallback, ack `{ id, data }`, masked error, no reply without an id                                                                 |
| `decorator-plugin/test/unit/gateway-events.test.ts`                                                                                                                                                                                                    | `ingress-registration.ts`           | `@OnMessage('a')` with `@OnMessage('b')` allowed; two `'a'` handlers refused                                                                             |
| `sdk/test/unit/realtime-requests.test.ts`                                                                                                                                                                                                              | `realtime-requests.ts`              | Correlation, timeout, disconnect rejection, `on`                                                                                                         |
| `grpc-plugin/test/unit/client-interceptors.test.ts`                                                                                                                                                                                                    | `grpc-client.ts`                    | Order, cache key, `traceparent` visible to interceptors                                                                                                  |
| `decorator-plugin/test/integration/grpc-decorators.test.ts`                                                                                                                                                                                            | `decorators/grpc.ts`                | Served over a real transport; an unknown method refused                                                                                                  |
| `resilience-plugin/test/unit/retry-policy.test.ts`, `common/test/unit/retry-delay.test.ts`, `sdk/test/unit/retry-strategy.test.ts`                                                                                                                     | the retry files                     | Jitter bounds with an injected random, the cap, the default classifier as a table, range refusals                                                        |
| `metrics-plugin/test/unit/{otlp-producer,openmetrics-renderer}.test.ts`, `metrics-plugin/test/integration/exemplars.test.ts`                                                                                                                           | the metrics files                   | Points read back from a local OTLP receiver; OpenMetrics text with exemplars                                                                             |
| `telemetry-plugin/test/unit/{database-instrumentation,sampler,baggage}.test.ts`, plus guarded real-import tests                                                                                                                                        | the telemetry files                 | Each kind loads and emits a span against its container; the parent decision kept; allowlist both ways                                                    |
| Telemetry real-import tests (`instrumentation-real-import`, `otlp-real-import`, `diagnostic-span-processor-real-import`, `missing-peers`), `cli/test/unit/node-version.test.ts`, `cli/test/e2e/node-floor-bin.test.ts`, `create/test/unit/bin.test.ts` | D17 files                           | Every lazy import loads its 3.x package; the missing-peer error names `@opentelemetry/sdk-trace`; the floor refusal at 22.14.x and acceptance at 22.15.0 |
| `cli/test/unit/add-telemetry-database.test.ts`                                                                                                                                                                                                         | the CLI arm files                   | Peers and hook modules per database arm; dry-run parity                                                                                                  |

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m150-http-protocols-observability, never develop or main
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage <members touched>      # never the CLI member unsharded
pnpm run ci:local --shard cli             # pieces 6 and 7 (Node floor, telemetry arm)
pnpm run check:apps                       # piece 6 (apps/ai-chat on the 3.x line)
node scripts/node-manifests.ts --check    # piece 6: manifests match node-dependency-ranges.ts
# piece 6: a Workers telemetry-arm scaffold builds with `wrangler deploy --dry-run` under nodejs_compat
# pieces 6-7: guarded real-backend tests run with the full-backend env (pg, mysql, mongo containers),
#             and their skip counts are read from the log: a skipped guarded test is not a pass
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify <version>         # package.json changes in pieces 6 and 7
```

The ROADMAP gate probe: a real server answering a route whose declared schema omits `passwordHash`
with a handler body that carries it, read back on the wire without the field; gateway routing and an
ack over a real socket through the SDK client.

## 8. Risks & mitigations

- **Response enforcement costs a parse per JSON response on declared routes** → measured on the
  request-path benchmark (M87 harness) before merge; schemas resolved at registration.
- **`metricProducers` is experimental in OpenTelemetry JS** → one internal file, a shape test, and
  the Collector recipe as the documented fallback.
- **Retry defaults change behaviour for existing policies** → a CHANGELOG entry and an upgrade step
  naming the escape hatches.
- **Hook-based database instrumentation is silent on Bun and Deno** → the platform gate already
  skips unsupported kinds; the README and agent card say so.
- **Version keys add a dimension to the router** → only when a non-`uri` strategy is configured;
  `uri` keeps today's key.
- **One large merge request** (D18 option C) → each piece is reviewed and its fixes land before the
  next starts; CodeRabbit runs on the whole diff with `--dir` splits.
- **`apps/ai-chat` loads two `@opentelemetry/api` copies after the move** (`@ai-sdk/otel` pins
  1.9.1; the plugin registers through 1.10.0). The API's version check should accept an older minor
  caller against a newer global (not verified) → `check:apps` and a span-joining assertion in the
  example's test prove it.
- **The 3.x packages ship a new dual CJS/ESM build with an `exports` map** → the Deno lane and the
  telemetry real-import tests run on the new line; Bun is covered by the existing real-import tests.
- **The Node floor rises for every generated project** → the supported range already starts above
  22.15.0, so only the refusal text and its tests change; a CHANGELOG entry and an upgrade step say
  so.

## 9. Out of scope

- Route-level response compression and a GraphQL code-first builder (ROADMAP).
- `@Timed`/`@Observed` and HATEOAS (maintainer, 2026-12-10).
- Exemplars over OTLP (OpenTelemetry JS does not export them).
- `Deprecation`/`Sunset` headers per API version (RFC 9745, RFC 8594), a follow-up row if wanted.
- Streams or several replies to one socket request (D7).
- `@prisma/instrumentation` (brought in only if D14 option B is chosen).

## 10. Framework sources (primary)

- HTTP: [FastAPI response model](https://fastapi.tiangolo.com/tutorial/response-model/),
  [Fastify validation and serialization](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/),
  [NestJS serialization](https://docs.nestjs.com/techniques/serialization),
  [Laravel URLs](https://laravel.com/docs/12.x/urls),
  [ASP.NET routing](https://learn.microsoft.com/en-us/aspnet/core/fundamentals/routing),
  [Spring URI building](https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-uri-building.html),
  [NestJS issue 10060](https://github.com/nestjs/nest/issues/10060),
  [Hono accepts](https://hono.dev/docs/helpers/accepts),
  [ASP.NET formatting](https://learn.microsoft.com/en-us/aspnet/core/web-api/advanced/formatting),
  [negotiator](https://github.com/jshttp/negotiator),
  [Cloudflare cache-control](https://developers.cloudflare.com/cache/concepts/cache-control/),
  [NestJS versioning](https://docs.nestjs.com/techniques/versioning),
  [Spring API versioning](https://docs.spring.io/spring-framework/reference/web/webmvc-versioning.html),
  [ApiVersionConfigurer](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/web/servlet/config/annotation/ApiVersionConfigurer.html),
  [Asp.Versioning](https://dotnet.github.io/aspnet-api-versioning/),
  [Fastify routes](https://fastify.dev/docs/latest/Reference/Routes/),
  [RFC 9745](https://www.rfc-editor.org/rfc/rfc9745.html),
  [RFC 8594](https://www.rfc-editor.org/rfc/rfc8594.html),
  [AWS mapping templates](https://docs.aws.amazon.com/apigateway/latest/developerguide/models-mappings.html),
  [Zod objects](https://zod.dev/api?id=objects).
- Realtime and gRPC: [NestJS gateways](https://docs.nestjs.com/websockets/gateways),
  [NestJS WS adapter](https://docs.nestjs.com/websockets/adapter),
  [AWS WebSocket routes](https://docs.aws.amazon.com/apigateway/latest/developerguide/websocket-api-develop-routes.html),
  [SignalR hub protocol](https://github.com/dotnet/aspnetcore/blob/main/src/SignalR/docs/specs/HubProtocol.md),
  [SignalR JS client](https://learn.microsoft.com/en-us/aspnet/core/signalr/javascript-client),
  [Phoenix JS](https://phoenix.hexdocs.pm/js/),
  [Socket.IO client options](https://socket.io/docs/v4/client-options/),
  [JSON-RPC 2.0](https://www.jsonrpc.org/specification),
  [graphql-ws protocol](https://github.com/enisdenjo/graphql-ws/blob/master/PROTOCOL.md),
  [connect-es interceptors](https://connectrpc.com/docs/web/interceptors/),
  [ASP.NET gRPC interceptors](https://learn.microsoft.com/en-us/aspnet/core/grpc/interceptors),
  [Spring gRPC client](https://docs.spring.io/spring-grpc/reference/client.html),
  [Spring gRPC server](https://docs.spring.io/spring-grpc/reference/server.html),
  [NestJS gRPC](https://docs.nestjs.com/microservices/grpc).
- Retry and observability:
  [Spring resilience](https://docs.spring.io/spring-framework/reference/core/resilience.html),
  [Spring `@Retryable`](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/resilience/annotation/Retryable.html),
  [Polly retry](https://www.pollydocs.org/strategies/retry.html),
  [AWS SDK retry behavior](https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html),
  [Envoy router filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/router_filter),
  [Istio VirtualService](https://istio.io/latest/docs/reference/config/networking/virtual-service/),
  [cockatiel](https://github.com/connor4312/cockatiel),
  [p-retry](https://github.com/sindresorhus/p-retry),
  [OpenTelemetry JS changelog](https://github.com/open-telemetry/opentelemetry-js/blob/main/CHANGELOG.md),
  [OpenTelemetry ESM support](https://github.com/open-telemetry/opentelemetry-js/blob/main/doc/esm-support.md),
  [OpenMetrics](https://prometheus.io/docs/specs/om/open_metrics_spec/),
  [Prometheus feature flags](https://prometheus.io/docs/prometheus/latest/feature_flags/),
  [Prometheus client_js](https://github.com/prometheus/client_js),
  [Spring Boot metrics](https://docs.spring.io/spring-boot/reference/actuator/metrics.html),
  [Spring Boot tracing](https://docs.spring.io/spring-boot/reference/actuator/tracing.html),
  [OpenTelemetry SDK environment](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/),
  [W3C Baggage](https://www.w3.org/TR/baggage/),
  [baggage-span-processor](https://github.com/open-telemetry/opentelemetry-js-contrib/tree/main/packages/baggage-span-processor),
  [Deno OpenTelemetry](https://docs.deno.com/runtime/fundamentals/open_telemetry/),
  [Prisma tracing](https://www.prisma.io/docs/orm/prisma-client/observability-and-logging/opentelemetry-tracing).

## 11. Design security review

The branch crosses trust boundaries in pieces 1–3 (response bodies, signed links, the 406 and 400
surfaces, untrusted socket frames and replies) and piece 7 (inbound baggage, SQL text in spans), so
it takes a committed-tree security audit before merge, in a fresh context (CLAUDE.md
"Verification"). Obligations to probe:

1. D1: no declared-route JSON body leaves with an undeclared field, on `inject()` and on the wire;
   the 500 never echoes the body or the issues.
2. D3: a link signed by name verifies only for its method, tenant and parameters.
3. D4 and D5: the 406 and 400 bodies list only offered types and supported versions, never request
   input.
4. D6 and D7: an oversized or malformed envelope, a non-string `event`, and an `id` outside 1–64
   printable characters are dropped or refused without a crash; error replies are masked; a handler
   throw cannot leak a stack.
5. D16: inbound baggage outside the allowlist is never forwarded or recorded; span copies go through
   redaction.
6. D14: `enhancedDatabaseReporting` stays off unless set, and the README says it records parameter
   values; the statement attribute follows R9's decision, probed with a query carrying an inlined
   literal.
7. D2 and D3: `.`/`..` parameter values and wildcard segments are refused, so no name builds or
   signs another route's path.
8. D6: frames whose `event` is `toString`, `constructor` or `__proto__` reach no handler.
9. D8: two clients with different interceptors to one origin never run each other's interceptors.
10. D1: a body on a route whose nested schema is loose is handled as R2 decides, probed with a
    nested and an array case.
