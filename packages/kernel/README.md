# @setu-ts/kernel

Plugin kernel for the Setu-TS framework: plugin registry, service registry, middleware pipeline,
router, and application lifecycle.

This package is the framework's orchestration layer. It resolves plugin dependencies, builds the
middleware pipeline and router, validates environment variables, and dispatches requests through the
pipeline to route handlers. It owns no runtime-specific behavior — every runtime operation goes
through `IRuntimeServices` provided by the runtime plugin.

## Installation

```bash
# npm (pnpm add / yarn add / bun add work the same way)
npm install @setu-ts/kernel

# Deno
deno add npm:@setu-ts/kernel
```

## What's Inside

| Area              | Exports                                                                                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Application       | `createApplication()`, `ApplicationOptions`, `IKernelApplication`, `InjectRequest`, `InjectResponse`, `StartCancelledError`, `app.diagnostics` reader (opt-in) |
| Plugin resolution | `resolvePluginOrder()` (internal), dependency topological sort, cycle detection                                                                                |
| Service registry  | `ServiceRegistry` (internal), single/multi/lazy-factory registrations, request-scoped children                                                                 |
| Middleware        | `MiddlewarePipeline` (internal), priority-ordered execution, short-circuit, double-next guard                                                                  |
| Router            | `Router` (internal), 7 verbs, route groups, static-over-param matching preference                                                                              |
| Lifecycle         | `LifecycleManager` (internal), init/bootstrap, stopping/shutdown/close (each LIFO), request/response/error                                                     |

Only the eight public exports listed above are part of the public API; all concrete classes are
internal.

<!-- version:history -->

## Stopping, crashes and HEAD (since 0.14.0)

- `app.start({ port, drainTimeoutMs })` sets how long `stop()` waits for in-flight requests (default
  10 000 ms). A streamed gRPC, Connect or gRPC-Web reply, and a streamed body whose request
  registered `ctx.defer` cleanups, hold the drain until they end; other streams (SSE) do not. An
  answer still being sent gets the time that is left.
- `app.start({ hookTimeoutMs })` sets the limit for each stopping, shutdown or close hook (default
  30 000 ms, use 0 to wait without a limit). A timeout logs the plugin and phase, runs the remaining
  hooks, and rejects `stop()` after cleanup.
- With a logger registered, `stop()` logs `Server stopping`, `Shutdown drain finished` (with
  `remaining` and `timedOut`) and `Server stopped`. An application that never listened logs only the
  last one, unless its drain timed out. On Node,
  `Shutdown limit reached before every answer was sent` (`warn`) says that an answer was cut off. An
  uncaught exception or unhandled rejection while the application runs logs one `fatal` line,
  `Process failed`, and the process still ends as it would have.
- `stop()` during `start()` cancels the start: `ctx.signal` aborts, `start()` rejects with
  `StartCancelledError`, the stopping, shutdown and close hooks run and no later startup step runs
  (a `listen()` already pending is closed when it resolves); once startup has passed its last step,
  a `stop()` waits for `start()` to resolve and stops normally.
- Every `GET` route answers `HEAD`, with an explicit `HEAD` route preferred at equal rank;
  `inject()`, `dispatch()` and `app.fetch()` hand back a `HEAD` answer with no body.
- A request that called `ctx.defer` and whose signal aborts before its response is logged as
  `Request aborted before completion` at once; its `ctx.defer` cleanups wait for the handler to
  settle (a streamed body's run when the signal aborts, once the body's `cancel()` settles, with no
  time limit — a `cancel()` that never settles keeps the request's resources; a source that does
  work of its own, in `pull` or a pump it started, must make `cancel()` wait for it; a source with
  no `cancel()` gets no wait, so a limit released through `defer` does not cover work in its `pull`;
  with a logger registered, a wait still pending after 30 s logs one `warn` line,
  `Request cleanup still waiting for the response stream to stop; its resources are still held`; on
  Cloudflare Workers, cleanup after the response, whether the body ends, is cancelled or its request
  aborts, is kept alive through `runtime.waitUntil` when `RuntimePlugin({ waitUntil })` set it, and
  the platform cuts it at 30 s), so a handler that never settles keeps what it holds; a failed
  response stream is logged once as `Response stream failed`, or as
  `Response stream ended: the client left` at `info` when it failed because the client left (left
  out when the server sees the client leave before the failure).

<!-- version:history -->

## Reserved drain response (since 0.14.0)

<!-- version:history -->

The response header `x-setu-unprocessed: shutdown` (`UNPROCESSED_HEADER` and `UNPROCESSED_SHUTDOWN`,
since 0.14.0) is reserved for the kernel's pre-pipeline shutdown answer. No request lifecycle hook,
middleware or handler ran; an error responder may format the answer. Its meaning is independent of
status (503 by default), and covers the Setu server, not work done by a proxy. Compare the value
exactly; other values are reserved. The kernel does not remove the header from other responses. An
application that sets it claims the request was not processed, and a client that honours the marker
may send that request again.

The marker is present through `inject()`, `dispatch()` and `app.fetch()`, as well as on the wire.
Requests admitted before the drain retain their application response without a kernel marker.

<!-- version:history -->

## Kernel diagnostics (optional, since 0.8.0)

Pass `diagnostics` to `createApplication` to enable an optional, read-only view of application
composition and kernel execution, exposed as the pull-only `app.diagnostics` reader. An omitted
option allocates nothing — no collector, ring, or timer — and the property is absent.

```typescript
const app = createApplication({
  plugins: [RuntimePlugin()],
  // labels is the disclosure decision: a name appears ONLY when it exactly
  // matches an allowlist entry; everything else is projected as opaque ids.
  diagnostics: { labels: { plugins: ['catalog'], routes: ['/items'] } },
});
await app.start();

const snapshot = app.diagnostics!.snapshot(); // bounded composition view
let cursor = 0;
const poll = setInterval(() => {
  // Poll non-destructively: each read returns the events after `cursor`
  // (up to 128) and reports evicted records — and any discarded by a failed
  // start — as `lost`. Other readers polling
  // at their own cursors are unaffected — reads never consume.
  const batch = app.diagnostics!.read(cursor, 128);
  cursor = batch.next;
}, 1000);
```

A plugin node's `version` is the one exception to the allowlist: it is emitted whenever it passes a
bounded semver grammar, so enabling diagnostics discloses every registered plugin's version.

`snapshot()` and `read()` never resolve a lazy factory, invoke application code, or mutate state,
and everything they return is frozen. Timing is monotonic from runtime registration; records before
that carry `null` timings. Startup failure and final shutdown clear retained metadata — a reader
then sees only the coarse state, the failure code, and drop counters. Bounded by construction: 1,024
nodes / 4,096 edges / 256 KiB per snapshot, 1,024 events / 1,024 bytes per event, with
`droppedEvents` and `lost` reporting what did not fit. See
[`PUBLIC_API.md`](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#kernel-diagnostics-setu-tskernel--setu-tscommon)
for the full contract; `scripts/inspect-kernel.ts` in the repository is a runnable consumer.

## Usage

Create an application, register plugins, and start it:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

const app = createApplication({
  plugins: [RuntimePlugin()],
});

app.router.get('/health', (ctx) => ctx.response.json({ status: 'ok' }));

await app.start({ port: 3000 });
```

Test without a server using `inject()`:

```typescript
const res = await app.inject({ method: 'GET', url: 'http://localhost/health' });
console.log(res.statusCode, res.json());
```

## Options

`createApplication(options?)` takes these options:

| Option            | Type                       | Default  | Description                                                    |
| ----------------- | -------------------------- | -------- | -------------------------------------------------------------- |
| `plugins`         | `IPlugin[]`                | `[]`     | Plugins registered before `start()` is called.                 |
| `diagnostics`     | `KernelDiagnosticsOptions` | disabled | Opt-in kernel diagnostics; see the diagnostics section above.  |
| `requestIdHeader` | `boolean`                  | `true`   | Send the request's id as `X-Request-Id`, on error answers too. |

For plugin options needed before registration, see
[Configuration a plugin needs at construction](https://github.com/setu-ts/setu-ts/blob/main/packages/config-plugin/README.md#configuration-a-plugin-needs-at-construction).

Write log lines about a request with `ctx.logger`: they carry its id as `requestId`. It is
`undefined` without a logger plugin. The same id is in the request log and in audit entries, so a
client that sends you its `X-Request-Id` leads you to all of them.

Everything else is configured on the application itself: `app.register(plugin)` adds a plugin after
construction, `app.middleware.add()` installs global middleware, and `app.start({ port })` binds the
socket. `start()` with no `port` runs the full lifecycle without listening, which is what `inject()`
and the CLI's command discovery rely on.

## Rules

- No runtime-specific APIs — all timers, UUIDs, and clocks go through `IRuntimeServices`.
- `createApplication({ plugins })` and `app.register(plugin)` refuse a plugin without a `register`
  function with a `TypeError`.
- No `console.*` — the kernel writes no output of its own. It reports through the registered logger,
  or through `runtime.reportError` when none is registered (see the unhandled-error rule below).
- Listening requires both `CAPABILITIES.HTTP_ADAPTER` and a `port` option; otherwise `start()` skips
  server creation (so `inject()` and tests need no server).
- The kernel emits only bare 404/500 JSON; error formatting belongs to the exceptions package.
- An unhandled HTTP error is reported through the registered logger, or `runtime.reportError` when
  no logger is registered. That last-resort runtime sink receives the serialized error, request id,
  method, and path; the client still receives an opaque 500 response. An injected runtime may omit
  the sink.
- A runtime provider is mandatory — `start()` fails fast if no plugin provides
  `CAPABILITIES.RUNTIME`.
- A failed `start()` can be corrected and retried only when it failed before any plugin registered
  (plugin resolution). Once a plugin's `register()` has run, a second `start()` throws by name —
  create a new application instead.

See the repository's
[`PUBLIC_API.md`](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#createapplication-setu-tskernel)
for the full API contract and
[`ARCHITECTURE.md`](https://github.com/setu-ts/setu-ts/blob/main/ARCHITECTURE.md) for how this
package fits the plugin architecture.

## Named routes, API versioning and JSON responses

`ctx.params` is typed from the path you register. Give a route a unique `name` and call
`app.router.urlFor(name, params, query)` to build a link; run `setu types` to have names checked.
Plugins can also resolve the registered method through `CAPABILITIES.ROUTE_URLS` after startup.

The default URI strategy mounts a versioned route beneath its declared version. A route group's
prefix goes before the version. Set `versioning` to the `header` or `media-type` strategy to keep
the route path and select a version from the request. `app.router.listRoutes()` then names that
header or media-type parameter in `versionSelector`.

Register a response schema provider when any route declares a parseable JSON response schema. The
kernel compiles it at startup or when a route is registered after startup, then shapes JSON in
`json()` at the current status. When the route declares a 2xx status and has an enforced schema,
declare every 2xx status it serves with `json()`. A later `status()` change re-checks the original
body at an enforced status and rejects a missing 2xx declaration when required. If the handler,
middleware, or `onResponse` hook keeps a body that failed this re-check, that stage fails. A
replacement `json()` call checks the new body. Raw responses, streams, and framework error writers
bypass shaping. Branded JSON Schema and documentation metadata remain documentation.

## Exports

| Export                          | Kind      |
| ------------------------------- | --------- |
| `createApplication`             | function  |
| `StartCancelledError`           | class     |
| `ApplicationOptions`            | interface |
| `IKernelApplication`            | interface |
| `InjectRequest`                 | interface |
| `InjectResponse`                | interface |
| `KernelDiagnosticsLabelOptions` | interface |
| `KernelDiagnosticsOptions`      | interface |
| `VersioningStrategy`            | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.
