# @setu-ts/rest-starter

Opinionated plugin composition for building REST APIs with Setu-TS.

Provides a pre-configured set of plugins for building production-ready REST applications, including
configuration, logging, validation, security, health checks, metrics, OpenAPI documentation,
decorators, database support, and authentication.

## Installation

```bash
npm install @setu-ts/rest-starter swagger-ui-dist
# Deno: deno add npm:@setu-ts/rest-starter npm:swagger-ui-dist
```

`swagger-ui-dist` serves the API documentation page. Leave it out when you set `openapi: false` or
choose the CDN assets described under [Options](#options).

## Usage

The starter exports a single factory function `createRestApp` that returns a fully wired application
with error handling already configured:

```typescript
import { createRestApp } from '@setu-ts/rest-starter';

const app = createRestApp();

app.router.get('/hello', (ctx) => ctx.response.text('Hello world'));

await app.start({ port: 3000 });
```

### With Options

You can customize plugin configuration through the optional `options` parameter:

```typescript
import { createRestApp } from '@setu-ts/rest-starter';
import type { RestStarterOptions } from '@setu-ts/rest-starter';

// Read from wherever the host supplies secrets: `Deno.env.get(...)` on Deno,
// `process.env...` on Node/Bun, or the `env` argument on Cloudflare Workers.
declare const jwtSecret: string;
declare const sessionSecret: string;

const options: RestStarterOptions = {
  config: {/* config plugin options */},
  logger: {/* logger plugin options */},
  validation: {/* validation plugin options */},
  httpSecurity: {/* http-security plugin options */},
  health: {/* health plugin options */},
  metrics: {/* metrics plugin options */},
  openapi: {/* openapi plugin options */},
  serviceDiscovery: { provider: 'static', services: {/* service endpoint map */} },
  decorators: {/* decorator plugin options */},
  database: { type: 'memory' },
  // Pick any passive strategy; AuthPlugin installs its middleware globally.
  auth: { jwt: { secret: jwtSecret } },
  session: { secret: sessionSecret },
  di: {/* di plugin options */},
  realtime: {
    websocket: {/* websocket plugin options */},
    sse: {/* sse plugin options */},
    backplane: {/* realtime-backplane plugin options */},
  },
};

const app = createRestApp(options);
```

`serviceDiscovery` is optional. When supplied it registers one `ServiceDiscoveryPlugin`; because the
microservice and full-stack option types extend `RestStarterOptions`, the same arm composes through
those starters without a second registration path.

When `auth.jwt` or a non-empty `auth.issuers` is the only request credential and uses
`Authorization: Bearer`, the starter declares the JWT scheme `bearerAuth` and derives security from
route guards. The default applies when `auth.session`, `auth.signIn`, `auth.apiKey`, and non-empty
`auth.strategies` are absent, and neither `openapi` nor any named document supplies
`securitySchemes`, `security`, or `deriveSecurity`. A separate session plugin can still store
session data.

### Advanced Plugin Composition

For scenarios requiring custom plugin ordering or selective inclusion, use the `buildRestPlugins`
builder function together with `createApplication` from the kernel:

```typescript
import { buildRestPlugins } from '@setu-ts/rest-starter';
import { createApplication } from '@setu-ts/kernel';

const app = createApplication({
  plugins: buildRestPlugins({
    database: { type: 'memory' }, // provide options object; omit to exclude
    auth: {
      jwt: {}, // JWT_SECRET from secrets, config or env
      rbac: { roles: {} },
    },
  }),
});
```

## Options

Swagger UI is self-hosted by default. Install `swagger-ui-dist` (`^5`) in the consuming application;
Deno also needs filesystem read permission. All starter families forward `openapi`:
`createRestApp({ openapi: { swagger: { assets: 'cdn' } } })` selects pinned CDN assets. On Workers,
which has no filesystem to self-host from, the starter selects them itself when no Swagger asset
mode is chosen; an explicit choice, such as `assets: { baseUrl: '/assets' }`, is kept. Omitting the
package while self-hosting fails startup with `OptionalDependencyUnavailableError`.
`createRestApp()`'s OpenAPI document gives generated error responses an RFC 9457 body
(`errorSchema: 'rfc9457'`), matching its validation and error-handler format. `buildRestPlugins()`
installs no error handler, so it sets no `errorSchema`; when you install
`errorHandler({ format: 'rfc9457' })` yourself, pass
`buildRestPlugins(options, { errorHandlerInstalled: true })` to promise the same `ProblemDetails`
body. When `validation.errorFormat` names another format, such as `'nestjs'`, the starter sets no
`errorSchema`, so the document names no body the validator does not send; pass
`openapi: { errorSchema: 'rfc9457' }` to set it anyway.

`RestStarterOptions` is one optional field per plugin. Every field is optional and `createRestApp()`
with no arguments is valid. A name that is not an option, such as `databse`, stops the start.

Nine fields configure a plugin the starter **always** registers — omitting one takes that plugin's
defaults, except `runtime` and `httpSecurity`, which carry the body bound below, and `openapi`,
whose error-body and bearer sign-in defaults are described above:

| Option         | Type                        |
| -------------- | --------------------------- |
| `runtime`      | `RuntimeOptions`            |
| `config`       | `ConfigPluginOptions`       |
| `logger`       | `LoggerPluginOptions`       |
| `validation`   | `ValidationPluginOptions`   |
| `httpSecurity` | `HttpSecurityPluginOptions` |
| `health`       | `HealthPluginOptions`       |
| `metrics`      | `MetricsPluginOptions`      |
| `openapi`      | `OpenApiPluginOptions`      |
| `decorators`   | `DecoratorPluginOptions`    |

`false` for `health`, `metrics` or `openapi` leaves that plugin and its routes out.

<!-- version:history -->

**The request body is bounded at 1 MiB by default** (since 0.13.0). `runtime` is spread over
`{ maxBodyBytes: 1_048_576 }`, which bounds the framework's body readers — chunked bodies included —
and answers `413` past it (`ctx.request.raw.body`, the undisturbed `Request` stream, is not bounded
by it); the same value becomes `httpSecurity.requestSize.maxBodySize` unless you set
`requestSize.maxBodySize` (or `enabled: false`) yourself, so a declared oversize body is refused
before anything is read. A client- or bidi-streaming gRPC call is streamed rather than buffered, so
`GrpcPlugin({ readMaxBytes })` bounds it per message instead (a `Content-Length` it declares is
still checked). Raise it for uploads:

```typescript
createRestApp({ runtime: { maxBodyBytes: 10 * 1024 * 1024 } });
```

One route can take more by streaming: `ctx.request.bodyStream({ maxBytes })` replaces the bound for
that read. A larger **declared** body is still refused by `httpSecurity.requestSize`, so raise that
too.

The microservice and full-stack starters inherit this arm and default.

The remaining seven are **gated arms** — supplying one registers a plugin that is otherwise absent,
so the default composition never bundles something unusable:

| Option             | Type                            | Registers when supplied                                                                    |
| ------------------ | ------------------------------- | ------------------------------------------------------------------------------------------ |
| `database`         | `DatabasePluginOptions`         | `DatabasePlugin`                                                                           |
| `auth`             | `AuthPluginOptions`             | `AuthPlugin`; needs one passive strategy and registers authentication middleware globally. |
| `session`          | `SessionPluginOptions`          | `SessionPlugin`                                                                            |
| `di`               | `DiPluginOptions`               | `DiPlugin`, which changes how every decorated service is constructed                       |
| `graphql`          | `GraphqlPluginOptions`          | `GraphqlPlugin`                                                                            |
| `serviceDiscovery` | `ServiceDiscoveryPluginOptions` | `ServiceDiscoveryPlugin`                                                                   |
| `realtime`         | `RealtimeArm`                   | WebSocket, SSE, and backplane — one per sub-arm                                            |

## Included Plugins

| Plugin             | Description                            |
| ------------------ | -------------------------------------- |
| RuntimePlugin      | Core runtime integration               |
| ConfigPlugin       | Configuration management               |
| LoggerPlugin       | Structured logging                     |
| ValidationPlugin   | Request/response validation            |
| HttpSecurityPlugin | HTTP security headers                  |
| HealthPlugin       | Health check endpoints                 |
| MetricsPlugin      | Application metrics collection         |
| OpenApiPlugin      | OpenAPI/Swagger documentation          |
| DecoratorPlugin    | Decorator-based route registration     |
| DatabasePlugin     | Optional — database access layer       |
| AuthPlugin         | Optional — authentication middleware   |
| DiPlugin           | Optional — DI container                |
| GraphqlPlugin      | Optional — GraphQL endpoint            |
| ServiceDiscovery   | Optional — service resolution          |
| WebSocketPlugin    | Optional — WebSocket messaging         |
| SsePlugin          | Optional — Server-Sent Events          |
| RealtimeBackplane  | Optional — cross-replica fan-out       |
| SessionPlugin      | Optional — cookie sessions + form CSRF |

Gated plugins (`database`, `auth`, `session`, `di`, `graphql`, `serviceDiscovery`, and each
`realtime` sub-arm) are only included when explicitly provided in options.

### The `session` arm

Adds `SessionPlugin`: cookie-backed sessions under `CAPABILITIES.SESSION`, and — with `csrf` — the
synchronizer-token form-CSRF middleware at priority 325, which is the check a
progressive-enhancement `<Form>` post can satisfy (the stateless Origin/Referer check in
`httpSecurity` structurally cannot). Running both together is intended.

```typescript
const app = createRestApp({
  session: { secret: Deno.env.get('SESSION_SECRET')!, csrf: {} },
});
```

It is gated rather than always-on because the secret cannot be defaulted: `SessionPlugin` throws
during `register()` without an adequate one, so an always-on arm would stop every application from
booting until it supplied one. A token-authenticated API needs no cookie at all.

### The `realtime` arm

One option groups the three plugins that make a connection-oriented application work. Each sub-arm's
presence adds exactly its plugin; `realtime: {}` adds nothing and is not an error.

```typescript
const app = createRestApp({
  realtime: {
    sse: {},
    websocket: {},
    // Without a backplane, rooms and channels reach only clients connected to
    // THIS replica, and both plugins log a scaling notice.
    backplane: { transport: 'redis', url: 'redis://localhost:6379', topic: 'shop.realtime' },
  },
});
```

The backplane registers at `PLUGIN_PRIORITY.HIGH`, so it precedes both consumers regardless of
option order. `backplane: {}` selects the in-process `'memory'` transport.

`{ transport: 'messaging' }` carries frames over whatever broker is registered under
`CAPABILITIES.MESSAGING`. The REST tier registers no broker, so that combination throws at `start()`
naming `MessagingPlugin` — use the microservice starter, which always registers one, or register
`MessagingPlugin` yourself before starting.

On Node and Bun a WebSocket upgrade needs a real listening server, so under `app.inject()` the
plugin registers with `available: false`. The same application code is correct on Deno and Workers.

### The `di` arm

Supplying `di` registers `DiPlugin`, and that **changes how every decorated service in the
application is constructed**: `DecoratorPlugin` branches on the presence of a container, so each
`@Injectable` class becomes a container provider honoring its `scope`. Omitted (the default), those
classes are constructed directly and registered in the kernel's `ServiceRegistry`.

A token the container does not hold falls back to the kernel registry, because `DiPlugin`'s
`autoRegister` defaults to `true`. That is what lets `@Inject(CAPABILITIES.LOGGER)`, or any other
framework capability, reach a decorated class. `di: { autoRegister: false }` turns the fallback off.

<!-- version:history -->

On `0.8.0` and earlier the default was `false`, so write `di: { autoRegister: true }` there.

That is why it is an arm rather than always-on — a starter app that never asks for it composes
exactly as it did before the option existed.

## Decorator and DI at a Glance

| Concern               | Setu-TS                                                         |
| --------------------- | --------------------------------------------------------------- |
| Modules               | A plugin — `IPlugin` with `provides: [CAPABILITIES.X]`          |
| Service registration  | `decorators: { services: [UserService] }`, or `app.register(…)` |
| Injectable service    | `@Injectable({ token, scope })`                                 |
| Constructor injection | `@Inject(token, …)` on the class, one entry per argument        |
| Controller            | `@Controller('/users')`                                         |
| Route handlers        | `@Get()` / `@Post()`                                            |
| Parameter sources     | `@Params(Body(), Query())` — sources, listed in argument order  |
| Guards                | `@UseGuards(fn)`, or an `auth-plugin` guard factory             |
| Validation            | `@ValidateBody(schema)` (Zod)                                   |
| Interceptors          | `@UseInterceptors(fn)`                                          |
| Exception filters     | `@UseFilters(fn)`, or `errorHandler()` middleware               |
| Cross-plugin access   | `ctx.services.get(CAPABILITIES.X)` — no plugin imports another  |
| DI                    | The optional `di` arm                                           |

**The one difference that will bite you: constructor injection needs an explicit token.**

```typescript
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import { CAPABILITIES, type ILogger } from '@setu-ts/common';

@Injectable({ token: 'user-service' })
@Inject(CAPABILITIES.LOGGER)
class UserService {
  constructor(private logger: ILogger) {}
}
```

`constructor(private db: DatabaseService)` cannot work here. Inferring the token from the
parameter's type would need parameter type information, and TC39 standard decorators carry none on
any runtime, so `@Inject` names the token. This is permanent, not a gap waiting to be filled.

Two consequences follow from the list being positional:

- The Nth entry binds the Nth constructor argument, so reordering the constructor without reordering
  the tokens misinjects every argument — they are one declaration and move together.
- A list shorter than the constructor leaves the trailing arguments `undefined`; a positional list
  cannot have gaps. Method parameters are separate, and bind with `@Params(...)`.

### Workers Portability

All plugins bundled by default in this starter are compatible with Cloudflare Workers (edge
runtime). The default REST starter is fully Workers-portable — every plugin uses only standard Web
APIs (`fetch`, `Request`, `Response`) and has no filesystem or network-socket dependencies. You can
deploy an app built with `rest-starter` directly to Workers via
`export default { fetch: app.fetch }`.

The gated arms vary. `di`, `realtime.websocket`, `realtime.sse`, and a `'memory'` backplane are all
Workers-portable. A `'redis'` backplane is not — it needs a raw socket. A `'messaging'` backplane is
portable only if the broker under `CAPABILITIES.MESSAGING` is.

### Multi-instance Restriction + Escape Hatch

The four multi-instance plugins (**cache**, **database**, **queue**, **messaging**) accept an
`options.name` parameter that creates a derived capability token. The starter registers **one
instance per arm on the bare token** (e.g., `CAPABILITIES.CACHE`). Setting `name` through a starter
arm moves the plugin off the bare token, which will break any code that resolves the capability
(including health checks and documentation examples).

The starter does **not** support setting `name` through its option arms. If you need a second
instance (e.g., a session cache distinct from the default), register it manually after the starter
returns:

```typescript
import { createRestApp } from '@setu-ts/rest-starter';
import { CachePlugin } from '@setu-ts/cache-plugin';

const app = createRestApp();
app.register(CachePlugin({ name: 'session' }));
```

This escape hatch works because `createRestApp` returns an un-started `IKernelApplication` that
accepts additional registrations.

## See Also

- [npm](https://www.npmjs.com/package/@setu-ts/rest-starter)
- [PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#starter-exports-and-option-arms)

## Exports

| Export               | Kind      |
| -------------------- | --------- |
| `buildRestPlugins`   | function  |
| `createRestApp`      | function  |
| `RealtimeArm`        | interface |
| `RestStarterOptions` | interface |
| `StarterComposition` | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.
