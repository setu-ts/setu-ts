# @setu-ts/telemetry-plugin

OpenTelemetry distributed tracing. Registers an `ITelemetryService` under `CAPABILITIES.TELEMETRY`
(`'telemetry'`) and a request-span middleware at priority 30.

Without an `exporter` or `tracerProviderFactory` the plugin runs in noop mode. With a built-in
exporter, install the optional peers for the features you enable. The SDK loads at registration.

`registerGlobal: true` opts into the process-global OTel provider; it defaults to false. Only the
first app's provider can be global. A refused second registration warns once: library spans from the
second app still use the first app's exporter and `service.name`, and are dropped after that first
app stops. Only the second app's own Setu spans use its private provider. Shutdown does not
unregister the global provider. Use one global provider per process.

Install peers within the ranges declared by this package's `peerDependencies`, where this package is
installed — usually the root in an npm/Yarn/Bun workspace. A peer nested only under a member cannot
be loaded by a root-hoisted plugin. `setu add telemetry` records `@opentelemetry/api`,
`@opentelemetry/sdk-trace`, `@opentelemetry/resources` and `@opentelemetry/context-async-hooks` on
every runtime; the microservice template lists these four peers too. It also records
`@opentelemetry/exporter-trace-otlp-http` everywhere but Cloudflare Workers; on Node it records
`@opentelemetry/instrumentation` and, when the project has a Redis client, its instrumentation
(`@opentelemetry/instrumentation-ioredis` or `@opentelemetry/instrumentation-redis`), and when it
has a `pg`, `mysql2` or `mongodb` driver, that driver's instrumentation. See
[Optional peers in a workspace](https://setu-ts.dev/docs/plugins/#optional-peers-in-a-workspace).

The optional peers also accept the older versions that other libraries bring, so the plugin installs
beside `@google-cloud/bigtable` 6 and `@sentry/node` 10. Exporting needs 2.x or later: with
`@opentelemetry/resources` 1.x loaded, `app.start()` rejects and names `^3.1.2`. An application that
exports beside Bigtable therefore lists `@opentelemetry/resources@^3.1.2` itself; the CLI writes it.
When npm refuses to add or upgrade this plugin in a project that already has one of the two
libraries, run `npm install @opentelemetry/api@~1.10.0` first.

## Installation

| Feature                                                                       | Optional peer packages loaded                                                 |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Any exporter                                                                  | `@opentelemetry/sdk-trace`, `@opentelemetry/resources`, `@opentelemetry/api`  |
| OpenTelemetry provider from `tracerProviderFactory`                           | `@opentelemetry/api`                                                          |
| `exporter: 'console'`                                                         | The common peers above; the console exporter is in `@opentelemetry/sdk-trace` |
| `exporter: 'otlp'`                                                            | Common peers plus `@opentelemetry/exporter-trace-otlp-http`                   |
| `contextPropagation: true` with a built-in or supplied OpenTelemetry provider | `@opentelemetry/context-async-hooks`                                          |
| `instrumentations.http`                                                       | `@opentelemetry/instrumentation-http`                                         |
| `instrumentations.fetch`                                                      | `@opentelemetry/instrumentation-undici`                                       |
| `instrumentations.ioredis`                                                    | `@opentelemetry/instrumentation-ioredis`                                      |
| `instrumentations.redis`                                                      | `@opentelemetry/instrumentation-redis` (`^0.74.1`)                            |
| `instrumentations.amqplib`                                                    | `@opentelemetry/instrumentation-amqplib`                                      |
| `instrumentations.kafkajs`                                                    | `@opentelemetry/instrumentation-kafkajs`                                      |
| `instrumentations.pg`                                                         | `@opentelemetry/instrumentation-pg`                                           |
| `instrumentations.mysql2`                                                     | `@opentelemetry/instrumentation-mysql2`                                       |
| `instrumentations.mongodb`                                                    | `@opentelemetry/instrumentation-mongodb`                                      |

A common OTLP setup with nested spans:

```bash
npm install @setu-ts/telemetry-plugin @opentelemetry/sdk-trace @opentelemetry/resources @opentelemetry/api @opentelemetry/exporter-trace-otlp-http @opentelemetry/context-async-hooks
```

A missing common SDK peer makes `app.start()` reject with `OptionalDependencyUnavailableError`
naming the package; it does not switch to noop. For example, without the SDK on Node:
`Optional dependency '@opentelemetry/sdk-trace' could not be loaded by '@setu-ts/telemetry-plugin'. Install it where '@setu-ts/telemetry-plugin' is installed, in the version range that package declares for it — in an npm, Yarn or Bun workspace that is usually the workspace root, not the member — or choose an option that does not need it on this runtime.`
A missing instrumentation package is instead a logged no-op, as described below; a missing context
manager leaves spans unnested, as described under Propagation.

```typescript
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';
import { CAPABILITIES, type ITelemetryService } from '@setu-ts/common';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    TelemetryPlugin({
      serviceName: 'orders-api',
      exporter: 'otlp',
      endpoint: 'http://localhost:4318/v1/traces',
      spanProcessor: 'batch',
      instrumentations: { http: true, ioredis: true },
    }),
  ],
});
await app.start({ port: 3000 });
```

## Options

| Option                  | Type                                                       | Default                                                                                          | Description                                                                                                                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serviceName`           | `string`                                                   | `OTEL_SERVICE_NAME`, else `service.name` in `OTEL_RESOURCE_ATTRIBUTES`, else `'unknown_service'` | The `service.name` of the spans. `@setu-ts/metrics-plugin` uses the same name for its OTLP export. `''` means no name.                                                                                                                                |
| `serviceVersion`        | `string`                                                   | —                                                                                                | The `service.version` of the spans. Sent only when you set it here or in `OTEL_RESOURCE_ATTRIBUTES`.                                                                                                                                                  |
| `exporter`              | `SpanExporterKind`                                         | —                                                                                                | Without this option or a factory, the plugin uses noop mode.                                                                                                                                                                                          |
| `endpoint`              | `string`                                                   | —                                                                                                | Required when the plugin builds the OTLP exporter.                                                                                                                                                                                                    |
| `headers`               | `Record<string, string>`                                   | —                                                                                                | Sent with OTLP requests.                                                                                                                                                                                                                              |
| `sampling`              | `SamplingConfig`                                           | —                                                                                                | Sampling configuration. `sampling.type` names the sampler; `sampling.ratio` is from `0` to `1`.                                                                                                                                                       |
| `spanProcessor`         | `'simple' \| 'batch'`                                      | `'batch'`; `'simple'` with the `console` exporter                                                | `'batch'` sends spans together. `'simple'` sends each at once: use it in tests that read spans right after a request.                                                                                                                                 |
| `batch`                 | `BatchSpanProcessorConfig`                                 | the SDK's                                                                                        | Limits of the batch processor; see [Batch limits](#batch-limits).                                                                                                                                                                                     |
| `middleware`            | `boolean`                                                  | `true`                                                                                           | Register the request-span middleware.                                                                                                                                                                                                                 |
| `instrumentations`      | `InstrumentationsConfig`                                   | none                                                                                             | Per-instrumentation auto-instrumentation; see below.                                                                                                                                                                                                  |
| `contextPropagation`    | `boolean`                                                  | `true`                                                                                           | Activate real spans for nested work.                                                                                                                                                                                                                  |
| `tracerProviderFactory` | `() => Promise<TracerHost \| OtelTracerProvider>`          | —                                                                                                | Supplies an OpenTelemetry provider or a ready-made host.                                                                                                                                                                                              |
| `contextManagerFactory` | `() => Promise<{ enable(): unknown; disable(): unknown }>` | —                                                                                                | Injectable async-local context manager loader: a **factory** returning a promise, not a manager instance. Its return type is structural on purpose, so the factory can resolve to an OTel context manager without importing a type from this package. |
| `redaction`             | `RedactionPolicy \| IRedactionService`                     | —                                                                                                | Policy applied to retained query parameters and required for baggage attributes when `copyToSpans` is enabled.                                                                                                                                        |
| `queryParameters`       | `'omit' \| 'redact'`                                       | `'omit'`                                                                                         | Whether request spans carry `url.query`; see [Request URL handling](#request-url-handling). `'redact'` without a `redaction` policy warns and leaves it out.                                                                                          |
| `excludePaths`          | `readonly PathPattern[]`                                   | `[]`                                                                                             | Requests that get no span, such as `['/live', '/ready', '/metrics']`. A string is an exact path, a `RegExp` is tested against it. A database call of such a request can still start a trace of its own.                                               |
| `diagnostics`           | `TraceDiagnosticsOptions`                                  | —                                                                                                | Opt-in minimized completed-span observations; see [Trace diagnostics](#trace-diagnostics).                                                                                                                                                            |

## Batch limits

`batch` sets the limits of the batch processor. Each is a positive integer.

| Field                  | Default                               | Meaning                                                               |
| ---------------------- | ------------------------------------- | --------------------------------------------------------------------- |
| `maxQueueSize`         | 2048                                  | Spans held at most. A span that ends while the queue is full is lost. |
| `maxExportBatchSize`   | the smaller of 512 and `maxQueueSize` | Spans in one export, at most `maxQueueSize`.                          |
| `scheduledDelayMillis` | 5000                                  | How long a span waits for its batch to fill.                          |
| `exportTimeoutMillis`  | 30000                                 | How long one export may take.                                         |

Raise `maxQueueSize` to keep more spans through a short collector outage. The queue may hold at most
29 batches: a flush sends all of them at once, and the OTLP exporter drops what is past 30. A larger
queue is refused when the plugin is created, naming the batch size it needs. The option is also
refused with `spanProcessor: 'simple'`, the `console` exporter and `tracerProviderFactory`.

## Your own OpenTelemetry provider

Return the provider from `tracerProviderFactory`. The plugin uses the resolved service name and
`serviceVersion` as the tracer's scope. The provider supplies its resource, including the resource
service name and version. It also supplies sampling, the exporter and the span processors. The
plugin does not apply `exporter`, `endpoint`, `headers`, `sampling` or `spanProcessor`. It refuses
`batch` with a factory. It skips mysql2 span name and error shortening, Workers request-end flushing
and trace diagnostics collection.

**Address masking:** The plugin does not mask user names or passwords in spans created by
instrumentation libraries with your provider. For framework spans it still masks addresses in
attributes and exceptions. Span names are passed through.

```typescript
import { ConsoleSpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { TelemetryPlugin } from '@setu-ts/telemetry-plugin';

const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() })],
});

export const telemetry = TelemetryPlugin({
  serviceName: 'orders-api',
  tracerProviderFactory: () => Promise.resolve(provider),
});
```

The plugin shuts the provider down at stop. If other code shares it, return an object whose
`getTracer` and `forceFlush` forward to the provider and whose `shutdown` does nothing.

Leave `registerGlobal` off when your application registers the global provider itself, or when that
object forwards to `trace` from the OpenTelemetry API: it would then call itself without end.

## When the collector is down

Requests are answered as usual, and the spans of a failed export are lost. With the built-in OTLP
exporter (not with `tracerProviderFactory`) the plugin logs one `warn` at the first failure, with
the collector's origin and the error's class and code, and one `info` once an export succeeds and
none has failed for 60 seconds. "Too many exports run at once" is reported apart: the exporter drops
everything past 30 at a time, so keep `spanProcessor: 'batch'`, or raise `maxExportBatchSize`.

Stopping the application sends what is left, and waits up to 10 seconds for a collector that does
not answer. Set `OTEL_EXPORTER_OTLP_TIMEOUT` (milliseconds) to shorten that.

## Cloudflare Workers

A Worker may stop once its response is sent. Pass `waitUntil` to `RuntimePlugin`, and with the
built-in exporter the plugin keeps the invocation alive until its spans are out:

```ts
import { waitUntil } from 'cloudflare:workers';
import { RuntimePlugin } from '@setu-ts/runtime';

export const runtime = RuntimePlugin({ waitUntil });
```

- The end of each request or queue delivery flushes the batch. With `spanProcessor: 'simple'`, every
  span is an export of its own.
- Work that is still running when the request's span ends has its spans sent with the next flush.
- Each request flushes on its own, so more than 30 requests ending at once in one isolate can meet
  the exporter's limit.

## Auto-instrumentation

On Node, enable database drivers with `instrumentations.pg`, `instrumentations.mysql2` or
`instrumentations.mongodb` and install the corresponding OpenTelemetry instrumentation peer. Load
the instrumentation before the driver. The mysql2 default masks quoted strings and numeric literals,
including hex, binary and exponent forms, and masks SQL comments. From an executable comment or
optimizer hint (`/*!`, `/*M!`, `/*+`), or an unclosed quote or backtick, it masks the rest of the
statement, and so does the first non-ASCII character, because the connection's character set decides
how the server reads it. A number is masked even when letters follow it. The built-in tracer
provider reduces mysql2 span names to the leading SQL verb or `mysql`. With masking enabled, it also
truncates span error messages at their first quote. With `tracerProviderFactory`, the custom
provider is responsible for span names and error status messages. Set `maskStatementHook` to replace
the masker, or `maskStatement: false` to record statements unmasked. With the `NO_BACKSLASH_ESCAPES`
or `ANSI_QUOTES` SQL mode, supply a `maskStatementHook`: the default treats backslash as an escape
and a double quote as a string. MongoDB instrumentation masks command values by default. With pg,
put values in query parameters. Prisma on MySQL uses the mariadb driver, which these options do not
instrument.

`instrumentations` takes a per-key object (`http`, `fetch`, `ioredis`, `redis`, `amqplib`,
`kafkajs`, `pg`, `mysql2`, `mongodb`), each an `InstrumentationSwitch`: `true`, `false` or an
`InstrumentationConfig` — not a bare `string[]`. It is **Node-gated**: on an unsupported runtime, or
when the `@opentelemetry/instrumentation-*` package is absent, the instrumentation is a documented
**no-op, never a throw**, so one codebase deploys everywhere.

`redis` traces node-redis (`redis` v5 and v6), including a client wrapped in `fromNodeRedis` from
`@setu-ts/common`: a `SET` sent through the adapter is recorded as a `redis-SET` span with
`db.system.name` `redis`. Enable `ioredis`, `redis` or both to match the clients the application
uses. node-redis 6 can also report OpenTelemetry metrics itself (`OpenTelemetry.init`); spans need
this arm. The instrumentation patches node-redis as Node loads it, and this plugin registers it when
the application starts, so `redis` must not be loaded before then: build the client through a
factory, `fromNodeRedis(async () => (await import('redis')).createClient({ url }))`, as a
`--redis-client node-redis` scaffold does. A `redis` imported at module load records no spans.

### ESM applications: the preload

An ES-module application on Node must register OpenTelemetry's loader hook **before** the
application loads, or the drivers the plugins import lazily (`ioredis`, `redis`, `amqplib`,
`kafkajs`) are loaded unpatched and record no spans. Measured on Node 24: with the hook registered
by a preload, a lazily imported `ioredis` is instrumented; without it, it is not. The plugin cannot
do this itself — by the time it registers, the loader is already running — so the preload is a file
the process runs first:

```js
// instrumentation.mjs
import { register } from 'node:module';
import { isMainThread } from 'node:worker_threads';

// Worker threads inherit this preload, and nothing is instrumented in them.
if (isMainThread) {
  try {
    // Throws when the package is not installed, before the hook thread starts.
    const hook = import.meta.resolve('@opentelemetry/instrumentation/hook.mjs');
    register(hook);
  } catch {
    // No instrumentation package: start without the hook.
  }
}
```

Keep the `isMainThread` check when the application uses `@setu-ts/worker-pool-plugin`. Pool workers
start with the process's own `--import` flags. Without the check, each worker start on Node 24 took
57 ms instead of 23 ms and left about 1 KB of heap behind.

Run it with `node --import ./instrumentation.mjs`, ahead of every other flag that loads code (the
`tsx` runner takes it after its `watch` subcommand: `tsx watch --import ./instrumentation.mjs`), and
install `@opentelemetry/instrumentation` in the application, so the hook resolves from the project
root under any package manager. Without that package no hook is registered and the application
starts with nothing wrapped.

A Node project from `setu new` or `setu generate app` already has this file (one generated before
0.15.0 lacks the `isMainThread` check: run `setu add telemetry` again when the project has a `pg`,
`mysql2` or `mongodb` driver, otherwise add it by hand), runs it from its `start`, `start:dev` and
`start:debug` scripts, and copies it into the production image, whose `CMD` passes the same flag.
`setu add telemetry` installs `@opentelemetry/instrumentation`, the OTLP exporter, the
instrumentation for the Redis client the project uses, and the `pg`, `mysql2` or `mongodb`
instrumentation for its database driver, and prints the `instrumentations` keys that enable them.
Deno and Bun need no preload: OpenTelemetry's auto-instrumentation does not run there.

Each enabled instrumentation gets the plugin instance’s provider. Set `registerGlobal: true` to also
register the provider with the OpenTelemetry API.

Outcomes are reported through the plugin's logger (`ctx.logger`, read at call time): an enabled
instrumentation logs at `debug`, a failure logs at `warn` with `kind` and `reason`. A failure
remains a no-op rather than a throw — but it is no longer silent. The plugin declares the logger
capability as an **optional dependency**, so the kernel registers a plugin-provided logger (e.g.
`LoggerPlugin`) before it and the standard configuration reports every outcome; an app without a
logger plugin still boots, with nothing emitted.

## Propagation

The request-span middleware reads and writes the W3C `traceparent` header, so traces join across
services without extra configuration. An answer made from a thrown error carries the header too. The
span of a streamed answer ends with its body, or when the application stops, and is an error when
the body broke through no fault of the client.

For outbound calls made with `@setu-ts/sdk`, add its `createTraceContextInterceptor(telemetry)` to
the client's request interceptors. It reads this plugin's active span and carries the same trace to
the receiving service.

Span **nesting** is a separate mechanism with its own preconditions. In real OTel mode the plugin
registers an async-local context manager and `withSpan` runs its callback with the span active, so
nested work — including messaging publishes — becomes a child span. That applies only when all three
hold: the plugin is in real OTel mode (not noop or fallback), `contextPropagation` is not `false`,
and a context manager is active. Registration is reported through the logger and never throws.

Two outcomes count as active, and only one counts as failure:

- **Registered.** The plugin installed its own async-local manager. Nesting works.
- **Adopted.** `setGlobalContextManager` reported that the host already owns a manager, so the
  plugin keeps the host's. Nesting still works — the existing manager carries the context — which is
  why this is reported as active rather than as a failure.
- **Failed.** The optional `@opentelemetry/context-async-hooks` package could not be loaded, or the
  registration call itself threw. Only here are spans still recorded but arriving as unrelated
  siblings rather than a tree.

Pass an explicit `parentContext` where the relationship must hold regardless.

Pass `root: true` to start a span with NO parent — ignoring both `parentContext` and the active
span. Work that runs on behalf of something other than the surrounding request needs it: the
messaging outbox relays a row that carries no valid stored `traceparent` under a root span, so a
sweep dispatched from inside a request does not attribute that row to the request. The plugin
carries the option to OpenTelemetry's own `SpanOptions.root`; an `ITelemetryService` implementation
that ignores it starts the span under the active span.

<!-- version:history -->

`SpanOptions.links` (since 0.14.0) attaches linked contexts to a span instead of parenting to one of
them — for a span that summarizes many causally independent inputs. The real implementation converts
each context exactly as it converts `parentContext` and passes them to the tracer's `startSpan`,
skipping an invalid one; the no-op service ignores links. The messaging plugin's traced broker uses
it: a batch delivery opens ONE consumer span with no parent and passes a link to each message's
propagated context, so the batch relates to each message's trace without being a child of any. That
batch span also carries `messaging.batch.message_count`, the number of messages in the batch. The
OpenTelemetry SDK keeps at most `linkCountLimit` links per span (128 by default; set
`OTEL_SPAN_LINK_COUNT_LIMIT` or the tracer provider's `spanLimits`): each link past the limit drops
the OLDEST one, counted as a dropped link. A batch larger than that limit (`maxSize` allows up
to 1000) is linked to its LAST 128 messages only.

## Request URL handling

A request span has the address in parts: `url.scheme`, `server.address`, `server.port` and
`url.path`. It has no query unless you set `queryParameters: 'redact'` together with `redaction`;
then `url.query` carries the parameter names with the policy applied to each value (`query.<name>`).
Without a policy the plugin warns at registration and leaves the query out.

With the built-in exporters, a user name and password inside an address are masked in every span,
also in a recorded error.

## Server span names

A server span starts as the bare method — `GET` — and is renamed `{method} {route template}`
(`GET /users/:id`) once the kernel matches a route; `http.route` carries the template, never the raw
path. The `{method}` part is the request method only when it is one of the known methods — GET,
HEAD, POST, PUT, PATCH, DELETE, OPTIONS, CONNECT, TRACE, compared case-sensitively — and `HTTP`
otherwise. A request answered before route dispatch — a 404, or a later global middleware responding
— keeps the bare-method name and gets no `http.route`, the OpenTelemetry HTTP semantic-conventions
fallback. The rename runs on the throw path too, before the span ends, and a span whose
implementation has no `updateName` (the optional `ISpan` member) keeps its start name. The
`http.request.method` attribute follows the same rule: an unknown method is recorded as `_OTHER`,
and its raw value, cut to its first 64 characters, as `http.request.method_original`.

## Server span status

A server span is marked `error` from status 500 up. A 4xx leaves the status unset, because the
server did its job, and anything below 400 is `ok`. A thrown error counts by the status it is served
with, which `http.response.status_code` records too; only one served as 5xx is recorded as an
exception on the span.

## Multiple backends

The plugin exports to **one** endpoint. To fan a single trace stream out to several vendors, point
it at an OpenTelemetry Collector — see
[the telemetry fan-out guide](https://setu-ts.dev/docs/telemetry-collector-fanout/).

## Trace diagnostics

`TelemetryPlugin({ diagnostics })` opts into minimized completed-span observations for the local
diagnostics connector. With the built-in OTel provider, an internal span processor is appended AFTER
the exporter processor in the same provider constructor — the exporter path is unchanged, the
processor never exports and never throws into OTel — and every finished SAMPLED span whose exact raw
name appears in `operations` is reduced to its approved alias, W3C-validated identifiers,
relationships, kind, outcome, duration and age before anything is retained. Attributes, events,
resource labels, tracestate, baggage, exceptions and the raw span name never reach collector state.
`operations` matches each span's FINAL name: a matched server span carries its
`{method} {route template}` rename, a request answered before dispatch the bare method — so list
both forms, not raw paths. A sampler that reads the name at span start sees the bare method. The
plugin always registers an `ITraceDiagnosticsSource` under `CAPABILITIES.TRACE_DIAGNOSTICS`: without
the option it answers `disabled`; with the option under a custom `tracerProviderFactory` or without
an exporter it answers `unsupported` with the fixed coverage reason. Sampling, context activation
and export behavior are unchanged. See
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#telemetry-setu-tstelemetry-plugin)
and `docs/diagnostics-protocol.md`.

## Parent-based sampling and baggage

The built-in sampler applies `sampling.ratio` to roots. A child follows its parent's sampled
decision, including a remote parent's decision. Set `sampling.parentBased: false` to restore the
bare sampler. A public-facing service should strip or regenerate an inbound `traceparent` at its
edge proxy: the ratio sampler decides by trace id, so a caller who chooses the trace id can force
sampling either way.

Baggage is opt-in. Set `baggage: { keys: ['region'] }` to accept and propagate that key, or supply a
key predicate. With `copyToSpans: true`, the plugin adds accepted entries to request spans after
applying the configured `redaction` policy. Without a policy it warns once at registration and
continues propagating baggage without adding span attributes. Outbound instrumentation can read
accepted entries through `ITelemetryService.activeBaggage` when the provider supports it.

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `telemetryMiddleware`         | function  |
| `TelemetryPlugin`             | function  |
| `NoopTelemetryService`        | class     |
| `TELEMETRY_BAGGAGE_STATE_KEY` | const     |
| `TELEMETRY_SPAN_KEY`          | const     |
| `BaggageConfig`               | interface |
| `BatchSpanProcessorConfig`    | interface |
| `InstrumentationConfig`       | interface |
| `InstrumentationsConfig`      | interface |
| `ISpan`                       | interface |
| `ITelemetryService`           | interface |
| `OtelTracerProvider`          | interface |
| `SamplingConfig`              | interface |
| `SpanOptions`                 | interface |
| `TelemetryContext`            | interface |
| `TelemetryPluginOptions`      | interface |
| `TraceDiagnosticsOptions`     | interface |
| `TracerHost`                  | interface |
| `InstrumentationKind`         | type      |
| `InstrumentationSwitch`       | type      |
| `SpanAttributeValue`          | type      |
| `SpanExporterKind`            | type      |
| `SpanKind`                    | type      |
| `SpanProcessorKind`           | type      |
| `SpanStatus`                  | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#telemetry-setu-tstelemetry-plugin).
