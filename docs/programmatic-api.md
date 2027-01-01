# Programmatic API Reference

This document provides a comprehensive reference for the Setu-TS programmatic API. For
decorator-based usage, see [Decorators Guide](./decorators.md).

## Application

### `createApplication(options?)`

Creates a new application instance.

```typescript
import { createApplication } from '@setu-ts/kernel';

const app = createApplication();
```

**Options:** Plugins can be passed inline at creation time (equivalent to calling `register()`
immediately after):

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

const app = createApplication({
  plugins: [RuntimePlugin()],
});
```

Or registered individually:

```typescript
const app = createApplication();
app.register(RuntimePlugin());
```

### Application Methods

#### `register(plugin)`

Register a plugin with the application. Plugins register before `start()`; registering one after the
application has started throws. A plugin without a `register` function is refused with a
`TypeError`, here and in `createApplication({ plugins })`.

```typescript
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '@setu-ts/logger-plugin';

app.register(RuntimePlugin());
app.register(LoggerPlugin({ level: 'info' }));
```

#### `router.get(path, handler)`

Register a GET route handler through the router.

Routes support static segments, `:name` parameters, `*` segments and a final `prefix*`. A final
`:name?` is allowed unless it directly follows `*`. Use `/files/*` in place of `/files/*/:name?`.

A path without a route for the request's method answers 404, not 405. `*` adds nothing to
`ctx.params`; read the rest of the path from `ctx.request.url`.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
app.router.get('/users', async (ctx) => {
  const usersRepo = ctx.services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository('users');
  const users = await usersRepo.findAll();
  return ctx.response.json(users);
});
```

#### `router.post(path, handler)`, `router.put(path, handler)`, `router.patch(path, handler)`, `router.delete(path, handler)`

Register route handlers for other HTTP methods.

```typescript
app.router.post('/users', async (ctx) => {
  // Capabilities are registered during start(), so resolve them inside the handler.
  const usersRepo = ctx.services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository<{ id: string; name: string }>('users');
  const user = await usersRepo.create({ name: 'alice' });
  return ctx.response.status(201).json(user);
});
```

#### `middleware.add(middleware, options?)`

Add global middleware to the pipeline. `start()` compiles the pipeline, so add middleware before it;
adding one afterwards throws. By default every answer carries `x-request-id`
(`requestIdHeader: false` turns it off), so an application adds a header only when it wants one the
kernel does not send:

```typescript
import { CAPABILITIES, type IRuntimeServices, type MiddlewareFunction } from '@setu-ts/common';

const duration: MiddlewareFunction = async (ctx, next) => {
  const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  await next();
  // ctx.startTime is a monotonic runtime.hrtime() reading; subtract it from
  // another monotonic reading, never from a wall-clock epoch.
  ctx.response.header('x-duration', String(runtime.hrtime() - ctx.startTime));
};

app.middleware.add(duration);
```

#### `start(options?)`

Start the application and optionally listen on a port.

```typescript
await app.start({ port: 3000, hostname: '0.0.0.0' });
```

**Options:**

- `port?: number` - Port to listen on
- `hostname?: string` - Address to bind to (default: the runtime's own, which is every interface)

#### `stop()`

Stop the application gracefully.

```typescript
await app.stop();
```

#### `fetch(request)`

Handle a web-standard Request. Used for testing and Workers deployments.

```typescript
const response = await app.fetch(new Request('http://localhost:3000/health'));
```

#### `inject(request)`

Inject a request without a network socket (testing only).

```typescript
import { createApplication } from '@setu-ts/kernel';
import { inject } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';

const app = createApplication({ plugins: [RuntimePlugin()] });
app.router.get('/health', (ctx) => ctx.response.json({ status: 'up' }));
await app.start();

const response = await inject(app, {
  method: 'GET',
  url: '/health',
});
if (response.statusCode !== 200 || response.json<{ status: string }>().status !== 'up') {
  throw new Error('health injection failed');
}
await app.stop();
```

## Router

`ctx.params` is typed from the path you register, group prefixes included, inside the `group`
callback or a registrar typed `IRouterApi<'/orders/:id'>`. A misspelled parameter does not compile,
and `:name?` may be `undefined`. Annotate the handler's argument as `IRequestContext` to read any
key.

```typescript
app.router.group('/orders/:id', (orders) => {
  orders.get('/items/:item', (ctx) => ctx.response.json([ctx.params.id, ctx.params.item]));
});
```

Set a unique `name` on a route definition to build its path with `app.router.urlFor`. Run
[`setu types`](./cli-build.md#route-names-setu-types) to have names and parameters checked. Set
`version` separately from the path. The default URI strategy places the version after any route
group prefix. The header and media-type strategies select a version from the request at the
registered path. See the
[kernel routing guide](../packages/kernel/README.md#named-routes-api-versioning-and-json-responses).

### Route Handler Context

Route handlers receive a context object with the following properties:

```typescript
// The actual IRequestContext interface (from @setu-ts/common) — see the real
// declaration in packages/common/src/http.ts for the authoritative contract.
// Key members:
//   request: IRequest           (see IRequest below)
//   response: IResponse         (fluent terminal methods, no ResponseOptions bag)
//   services: IServiceRegistry  (typed capability resolution)
//   params: typed from the route's literal path; otherwise Readonly<Record<string, string>>
//   state: Map<string, unknown>
//   signal: AbortSignal         (aborts when the client disconnects)
```

### Response Methods

```typescript
// JSON response
ctx.response.json(data);

// Text response
ctx.response.text('Hello');

// Redirect
ctx.response.redirect('/other');

// Streaming response
ctx.response.stream(readableStream);
```

### Response Methods (fluent API)

`IResponse` methods return `HandlerResult` (terminal) or `IResponse` (fluent). There is no separate
`ResponseOptions` bag — each method carries its own parameters:

```typescript
// Fluent setters (chainable)
ctx.response.status(200);
ctx.response.header('X-Custom', 'value');

// Terminal methods (return HandlerResult)
ctx.response.json({ key: 'value' });
ctx.response.text('Hello');
ctx.response.redirect('/other', 302);
ctx.response.stream(readableStream);

// Read the final snapshot after the handler completes
const snapshot = ctx.response.snapshot();
```

## Service Registry

### `register<T>(token, service, options?)`

Register a service.

```typescript
ctx.services.register<IMyService>('my-service', new MyService());
```

### `get<T>(token)`

Resolve a service.

```typescript
const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
```

### `has(token)`

Check if a service is registered.

```typescript
if (ctx.services.has(CAPABILITIES.CACHE)) {
  const cache = ctx.services.get<ICacheStore>(CAPABILITIES.CACHE);
}
```

### `getAll<T>(token)`

Get all providers for a multi-provider capability.

```typescript
const validators = ctx.services.getAll<IValidator>('validator');
```

## Middleware

### Creating Middleware

```typescript
const myMiddleware: MiddlewareFunction = async (ctx, next) => {
  console.log('Before');
  await next();
  console.log('After');
};
```

### Middleware Priority

```typescript
app.middleware.add(myMiddleware, { priority: 25 });
```

Default priority is 500. Lower numbers run first.

### Hono middleware

Do not pass Hono middleware to a Setu-TS route: it expects Hono's own context, so the request
answers `500`. Use the Setu-TS equivalent:

| Instead of Hono's               | Use                                                                    |
| ------------------------------- | ---------------------------------------------------------------------- |
| `cors`, `csrf`, `secureHeaders` | `HttpSecurityPlugin` from `@setu-ts/http-security-plugin`              |
| `bodyLimit`                     | `requestSizeMiddleware` from the same package                          |
| `bearerAuth`, `jwt`             | `AuthPlugin` and `requireAuth` from `@setu-ts/auth-plugin`             |
| `cache`                         | `cacheMiddleware` from `@setu-ts/cache-plugin`                         |
| `logger`                        | `LoggerPlugin({ requestLogging: true })` from `@setu-ts/logger-plugin` |

To keep an existing Hono app, run `npm install hono@5` and mount the whole app on a route. Its own
middleware then works inside it. Coming from Hono 4, read
[Hono's migration guide](https://github.com/honojs/hono/blob/main/docs/MIGRATION.md) first.

```typescript
import type { IRequestContext, IRouterApi } from '@setu-ts/common';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

const legacy = new Hono().basePath('/legacy');
legacy.get('/hello', (c) => c.json({ hello: 'world' }));
// Setu-TS answers every error that is not Hono's own.
legacy.onError((error) => {
  if (error instanceof HTTPException) return error.getResponse();
  throw error;
});

async function runLegacy(ctx: IRequestContext) {
  const { method, url, headers } = ctx.request;
  const init: RequestInit & { duplex?: 'half' } = { method, headers, signal: ctx.signal };
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = ctx.request.bodyStream!();
    init.duplex = 'half';
  }
  const response = await legacy.fetch(new Request(url, init));
  ctx.response.status(response.status);
  response.headers.forEach((value, name) => ctx.response.appendHeader(name, value));
  return response.body ? ctx.response.stream(response.body) : ctx.response.send();
}

export function registerLegacy(router: IRouterApi): void {
  for (const path of ['/legacy', '/legacy/*']) {
    router.get(path, runLegacy);
    router.post(path, runLegacy);
    router.put(path, runLegacy);
    router.patch(path, runLegacy);
    router.delete(path, runLegacy);
    router.options(path, runLegacy);
  }
}
```

On Cloudflare Workers, an app that reads `c.env` needs the bindings as the second argument:
`legacy.fetch(new Request(url, init), env)`, with `import { env } from 'cloudflare:workers'`.

Call `registerLegacy(app.router)` before `app.start()`. Setu-TS middleware runs first, and the
server's body limit applies. Turn CORS on in only one place, Hono or `HttpSecurityPlugin`: with
both, browsers refuse the response. Test it with `app.fetch()`, because `app.inject()` cannot read a
streamed response.

## Lifecycle Hooks

### `onRegister(handler)`

Called during plugin registration.

```typescript
ctx.lifecycle.onRegister(() => {
  console.log('Registering...');
});
```

### `onInit(handler)`

Called after all plugins have registered.

```typescript
ctx.lifecycle.onInit(() => {
  console.log('Initializing...');
});
```

### `onBootstrap(handler)`

Called when the application is ready to accept requests.

```typescript
ctx.lifecycle.onBootstrap(() => {
  console.log('Ready!');
});
```

### `onRequest(handler)`, `onResponse(handler)`, `onError(handler)`

Per-request lifecycle hooks.

```typescript
ctx.lifecycle.onRequest((ctx) => {
  console.log('Request started:', ctx.request.url);
});

ctx.lifecycle.onResponse((ctx) => {
  console.log('Response sent:', ctx.response.snapshot().status);
});

ctx.lifecycle.onError((error, ctx) => {
  console.error('Error:', error);
});
```

### `onStopping(handler)`, `onShutdown(handler)`, `onClose(handler)`

Shutdown lifecycle hooks. The kernel owns the guard, drain, and socket close. The actual shutdown
order is: **stopping hooks while requests are still accepted → new requests refused with `503` and
in-flight requests draining, up to `drainTimeoutMs` → the server close starts (new connections
refused; on Node, once the answers still being sent are out) → shutdown hooks (LIFO) and close hooks
(LIFO), while the close is in progress → `stop()` waits for the server to finish closing**. An
answer still being sent gets what is left of `drainTimeoutMs`. Each hook may take up to
`hookTimeoutMs` (30 seconds by default). A hook that rejects or runs out of time is reported only
after the remaining shutdown phases finish. Refused requests carry the reserved
`x-setu-unprocessed: shutdown` marker, independent of the error responder's status, before any
request lifecycle hook, middleware or handler ran. An application setting that header makes the same
not-processed claim and a client that honours the marker may send that request again.

These hooks also run after a failed or cancelled start, in the same order. Register a hook inside
`onBootstrap` when it must only run once the start got that far.

```typescript
ctx.lifecycle.onStopping(() => {
  // Tell an external load balancer or service registry to stop sending traffic.
});

ctx.lifecycle.onShutdown(() => {
  // Flush buffers and finish work after the kernel drains; new requests are refused and the
  // server's close is in progress.
});

ctx.lifecycle.onClose(() => {
  // Release resources
});
```

## Request/Response

### IRequest (exact contract from `@setu-ts/common`)

Transcribed exactly from the `IRequest` interface in `@setu-ts/common`; mutable middleware-owned
fields deliberately remain mutable.

```typescript
interface IRequest {
  readonly method: HttpMethod; // 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'
  readonly url: string;
  readonly path: string;
  readonly headers: Headers;
  readonly ip?: string;
  user?: IPrincipal; // populated by auth middleware
  tenant?: ITenant; // populated by multi-tenancy middleware
  locale?: string; // populated by the localization middleware; replaceLocale() to override
  signal?: AbortSignal; // fires on client disconnect
  readonly raw?: Request; // The undisturbed web-standard Request, preserved for WebSocket upgrade and gRPC dispatch after the middleware pipeline.
  readonly responseTrailers?: boolean; // set by the adapter: true only where the response can carry HTTP trailers (HTTP/2 on Node)
  readonly routeMaxBodyBytes?: number | undefined; // the matched route's own maxBodyBytes (0.15.0)

  // Body readers (consume the body exactly once)
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
  bytes(): Promise<Uint8Array>;
  bodyStream?(options?: { readonly maxBytes?: number }): ReadableStream<Uint8Array>; // optional (0.15.0): bounded stream; an unread body can be taken once
  formData?(): Promise<FormBody>; // optional: both form encodings, shared parseFormBody
}
```

**Note:** `IRequest` has no `query` field (query parsing happens in the router), no `body` field
(body is read through the dedicated methods above), and no `bodyUsed` property. `formData` is
OPTIONAL on the `signal`/`raw` precedent. Nothing falls back automatically: the framework's own form
consumers (the upload middleware and the CSRF verifier) call
`parseFormBody(await request.bytes(), request.headers.get('content-type'))` from `@setu-ts/common`
themselves when a request omits the accessor, and application code reading a form from a custom
`IRequest` does the same. Either route throws the `415`-branded `UnsupportedFormEncodingError` for a
non-form content-type; what the accessor adds over the fallback is memoization, so two middleware
reading one body trigger a single parse.

### IRequestContext

```typescript
interface IRequestContext<Params = Readonly<Record<string, string>>> {
  readonly id: string;
  readonly logger?: ILogger; // its lines carry the request's id
  readonly request: IRequest;
  readonly response: IResponse;
  readonly services: IServiceRegistry;
  readonly params: Params;
  // The last value of each name; undefined for a name the request does not have.
  readonly query: Readonly<Record<string, string | undefined>>;
  queries?(name: string): readonly string[]; // every value sent under one name
  readonly state: Map<string, unknown>;
  readonly startTime: number;
  readonly signal: AbortSignal;
  readonly raw?: Request; // the undisturbed web Request, when the adapter supplies one
}
```

### IResponse

```typescript
interface IResponse {
  status(code: number): IResponse;
  header(name: string, value: string): IResponse;
  appendHeader(name: string, value: string): IResponse;
  json<T>(body: T): HandlerResult;
  text(body: string): HandlerResult;
  html(body: string): HandlerResult;
  send(body?: Uint8Array): HandlerResult;
  redirect(url: string, status?: number): HandlerResult;
  stream(body: ReadableStream<Uint8Array>): HandlerResult;
  snapshot(): ResponseSnapshot;
}
```

## Health Checks

### `register(name, check)`

Register a health check.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
ctx.health.register('database', async () => {
  return { status: 'up', data: { timestamp: runtime.now() } };
});
```

## Metrics

### Obtaining the Metrics Service

Resolve `IMetricsService` through the capability token:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { ICounter, IMetricsService } from '@setu-ts/common';

const metrics = ctx.services.get<IMetricsService>(CAPABILITIES.METRICS);
```

### Creating a Custom Counter

Use `counter()` to get or create an `ICounter`, then call `inc()` with labels:

```typescript
const counter = metrics.counter('my_requests_total', {
  help: 'Total requests handled by my service',
  labels: ['method', 'path'],
});

// Increment the counter explicitly in your middleware or handler
counter.inc(1, { method: 'GET', path: '/users' });
```

**Note:** A custom contributed counter is NOT automatically observed by any built-in HTTP collector.
The built-in HTTP collectors track their own metrics (`http_requests_total`,
`http_request_duration_seconds`, etc.). To record a custom counter you must call `inc()` (or
`observe()`) explicitly.

## OpenAPI Contributions

### `addSchema(name, schema)`

Contribute an OpenAPI schema: a Zod schema, or JSON Schema wrapped in `withJsonSchema`.

```typescript
import { withJsonSchema } from '@setu-ts/common';

ctx.openapi.addSchema(
  'User',
  withJsonSchema({
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
    },
  }),
);
```

## CLI Contributions

### `register(name, handler)`

Register a CLI command.

```typescript
ctx.cli.register('my-plugin:greet', async (args) => {
  console.log('Command executed with args:', args);
});
```

## Decorator Contributions

### `register(name, handler)`

Register a decorator handler.

```typescript
ctx.decorators.register('MyDecorator', async (metadata, target) => {
  // Handle decorator application
});
```

## Runtime Services

### IRuntimeServices

```typescript
type RuntimeSignal = 'SIGTERM' | 'SIGINT' | 'SIGHUP';
type FatalErrorOrigin = 'uncaughtException' | 'unhandledRejection';

interface IRuntimeServices {
  reportError?(record: Readonly<Record<string, unknown>>): void;
  platform(): RuntimePlatform;
  version(): string;
  hostname(): string;
  uuid(): string;
  randomBytes(length: number): Uint8Array;
  readonly subtle: SubtleCrypto;
  now(): number;
  hrtime(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  unrefTimer?(handle: TimerHandle): void;
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
  readonly env: Readonly<Record<string, string | undefined>>;
  exit(code?: number): never;
  readonly fs?: IFileSystem;
  readonly workers?: IWorkerHost;
  readonly dns?: IDnsResolver;
  createDnsResolver?(options: DnsResolverOptions): IDnsResolver;
  createGuardedFetch?(options?: GuardedFetchOptions): GuardedFetch;
  onSignal?(signal: RuntimeSignal, handler: () => void): void;
  onFatalError?(handler: (error: unknown, origin: FatalErrorOrigin) => void): () => void;
  waitUntil?(promise: Promise<unknown>): void;
  createAsyncContext?<T>(): IAsyncContext<T>;
}

interface IAsyncContext<T> {
  run<R>(value: T, fn: () => R): R;
  get(): T | undefined;
}

interface DnsResolverOptions {
  readonly servers: readonly string[];
  readonly timeoutMs: number;
}

type GuardedFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface GuardedFetchOptions {
  readonly trustedOrigins?: readonly string[];
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly maxRequestBytes?: number;
  readonly resolver?: IDnsResolver;
}
```

`reportError` is the optional last-resort error sink: one JSON line to stderr, or the platform log
channel on Workers. Serialization and write failures never escape. The kernel uses it for unhandled
errors and `errorHandler` for handled 5xx, only when no logger is registered; handled 4xx stays
silent without a logger. Without a logger `RuntimePlugin`'s HTTP adapters report there too, for
example a request refused before routing, and `GraphqlPlugin` its masked internal errors and failed
subscriptions. `AuditPlugin` with `storage: 'log'` reports a lost sign-in record there.

`onSignal` registers a graceful-shutdown handler, so application code never needs a runtime's own
signal API. It is **optional in two directions**, and both matter: Cloudflare Workers omits it
because an isolate is evicted rather than signalled, and the Deno adapter omits it **on Windows**,
where registering for `SIGTERM` throws. Call it as `runtime.onSignal?.(...)` — a present key means
"this runtime can register one", never "this platform raises signals". `RuntimeSignal` is
`'SIGTERM' | 'SIGINT' | 'SIGHUP'`; `SIGHUP` is what a closed terminal or a lost session sends. On
Deno, `runtime.exit()` after a `SIGHUP` ends the process with that signal (129 in a shell, whatever
code you pass), so that `deno run --watch` ends too. A `SIGHUP` listener you add on `Deno` yourself
keeps the plain exit code. Before Deno 2.9, ending with the signal needs `--allow-run`; without it,
your code is used.

`onFatalError` observes an uncaught exception or an unhandled rejection that is about to end the
process, and returns a function that removes the handler. It never keeps the process alive: the
runtime still exits as it would have and prints its own report. The kernel subscribes while an
application runs and writes one `fatal` line, `Process failed`, through the registered logger. It is
absent on Cloudflare Workers.

<!-- version:history -->

`createDnsResolver` (since 0.14.0) returns a new resolver that asks the given IP-literal name
servers and bounds each whole lookup by a positive `timeoutMs` (zero leaves only the runtime's own
timeout); invalid options throw `RangeError`. Node, Bun and Deno provide it; it is absent on
Cloudflare Workers.

<!-- version:history -->

`createGuardedFetch` (since 0.14.0) returns a `GuardedFetch` — a `fetch`-compatible function for
URLs a user or tenant supplied — that refuses internal addresses at the moment the socket picks its
address, refuses IP-literal targets before connecting, refuses redirects, and bounds every call in
time, request size and response size. Node, Bun and Deno provide it; Cloudflare Workers omit it —
their platform refuses private, loopback and link-local targets itself. See
[Outbound requests to user-supplied URLs](./outbound-requests.md) for the full contract.

<!-- version:history -->

`createAsyncContext` (since 0.14.0) returns a new async context: `run(value, fn)` makes `value` what
`get()` returns inside `fn` and everything it awaits or schedules. Every runtime adapter provides it
through `AsyncLocalStorage`; the database plugin uses it to join nested transactions.

### Runtime Platform

```typescript
type RuntimePlatform = 'deno' | 'node' | 'bun' | 'cloudflare-workers';
```

Every value has a runtime implementation — there is no `'unknown'` arm. Use
[`detectRuntime()`](../packages/runtime/src/detector/runtime-detector.ts) to resolve the current
platform, or pass `RuntimePlugin({ platform })` to force one.

## Testing Utilities

### `createTestApp(options?)`

Create a test application.

```typescript
import { createTestApp } from '@setu-ts/testing';

const app = await createTestApp({
  plugins: [RuntimePlugin()],
});
```

### `inject(app, request)`

Inject a request.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { inject } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';

const app = createApplication({ plugins: [RuntimePlugin()] });
app.router.post('/test', async (ctx) => {
  return ctx.response.status(201).json(await ctx.request.json<{ foo: string }>());
});
await app.start();

const response = await inject(app, {
  method: 'POST',
  url: '/test',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ foo: 'bar' }),
});
if (response.statusCode !== 201 || response.json<{ foo: string }>().foo !== 'bar') {
  throw new Error('request injection failed');
}
await app.stop();
```

### `createMockPlugin(options)`

Create a mock plugin.

```typescript
import { createMockPlugin } from '@setu-ts/testing';

const mockPlugin = createMockPlugin({
  name: 'my-service',
  service: mockMyService,
});
```

## Streaming

### Streaming Responses

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

app.router.get('/stream', (ctx) => {
  // RuntimePlugin registers the runtime during start(), so resolve it per request.
  const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      runtime.setTimeout(resolve, ms);
    });
  const stream = new ReadableStream({
    async start(controller) {
      for (let i = 0; i < 10; i++) {
        controller.enqueue(new TextEncoder().encode(`Line ${i}\n`));
        await delay(100);
      }
      controller.close();
    },
  });

  return ctx.response.stream(stream);
});
```

### Client Disconnect Handling

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';

app.router.get('/long-running', (ctx) => {
  const runtime = ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME);
  const delay = (ms: number) =>
    new Promise<void>((resolve) => {
      runtime.setTimeout(resolve, ms);
    });
  const stream = new ReadableStream({
    async start(controller) {
      try {
        // ctx.signal aborts when the client disconnects.
        while (!ctx.signal.aborted) {
          controller.enqueue(new TextEncoder().encode('data\n'));
          await delay(1000);
        }
      } catch {
        // The client left between the check and the write.
      }
      // No close(): the loop ends only after a disconnect, which has already
      // cancelled the stream, and closing a cancelled stream throws.
    },
  });

  return ctx.response.stream(stream);
});
```

## Next Steps

- [Decorators Guide](./decorators.md) - Optional decorator API
- [Plugin Architecture](./plugin-architecture.md) - Deep dive into plugins
- [Examples](./examples.md) - Runnable examples
