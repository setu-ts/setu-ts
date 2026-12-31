# @setu-ts/microservice-starter

Opinionated plugin composition for building microservices with Setu-TS.

Extends the REST starter bundle with additional capabilities essential for distributed systems:
messaging, queue processing, resilience patterns, and telemetry. Ideal for service-oriented
architectures requiring async communication, circuit breakers, and observability.

## Installation

```bash
npm install @setu-ts/microservice-starter swagger-ui-dist
# Deno: deno add npm:@setu-ts/microservice-starter npm:swagger-ui-dist
```

`swagger-ui-dist` serves the API documentation page. Leave it out when you set `openapi: false` or
choose the CDN assets described below.

## Usage

The starter exports `createMicroserviceApp` — a fully wired application combining REST plugins plus
microservice-specific features:

```typescript
import { createMicroserviceApp } from '@setu-ts/microservice-starter';

const app = createMicroserviceApp();

app.router.get('/hello', (ctx) => ctx.response.text('Hello world'));

await app.start({ port: 3000 });
```

### With Options

Customize all plugin configurations through the optional options parameter:

```typescript
import { createMicroserviceApp } from '@setu-ts/microservice-starter';
import type { MicroserviceStarterOptions } from '@setu-ts/microservice-starter';

const options: MicroserviceStarterOptions = {
  // REST base plugins (see rest-starter)
  config: {/* ... */},
  logger: {/* ... */},

  // Microservice additions
  messaging: {/* messaging plugin options */},
  queue: {/* queue plugin options */},
  resilience: {/* resilience plugin options */},
  telemetry: {/* telemetry plugin options */},
};

const app = createMicroserviceApp(options);
```

### Advanced Plugin Composition

Use `buildMicroservicePlugins` together with `createApplication` from the kernel to construct a
custom plugin array with full control over ordering and configuration:

```typescript
import { buildMicroservicePlugins } from '@setu-ts/microservice-starter';
import { createApplication } from '@setu-ts/kernel';

const app = createApplication({
  plugins: buildMicroservicePlugins({
    messaging: {}, // provide options object; omit to use default
    queue: {/* custom config */},
    // telemetry omitted to use the default (no-op exporter)
  }),
});
```

When `auth.jwt` or a non-empty `auth.issuers` is the only request credential and uses
`Authorization: Bearer`, the starter declares the JWT scheme `bearerAuth` and derives security from
route guards. The default applies when `auth.session`, `auth.signIn`, `auth.apiKey`, and non-empty
`auth.strategies` are absent, and neither `openapi` nor any named document supplies
`securitySchemes`, `security`, or `deriveSecurity`. A separate session plugin can still store
session data.

## Options

`MicroserviceStarterOptions` **extends** `RestStarterOptions`, so every REST option above applies
here unchanged. That includes the `runtime` arm and its 1 MiB default request-body bound. Four
fields are added, one per plugin this tier registers on top:

| Option       | Type                      | Omitted →                      |
| ------------ | ------------------------- | ------------------------------ |
| `messaging`  | `MessagingPluginOptions`  | in-memory broker default       |
| `queue`      | `QueuePluginOptions`      | memory adapter default         |
| `resilience` | `ResiliencePluginOptions` | plugin defaults                |
| `telemetry`  | `TelemetryPluginOptions`  | no-op — no exporter configured |

Unlike the REST tier's gated arms, these four plugins are always registered; the options only
configure them. That is what makes `createMicroserviceApp()` with no arguments a working service
rather than an inert one.

`false` for `health`, `metrics` or `openapi` leaves that plugin and its routes out. A name that is
not an option is refused at the start.

## Included Plugins

| Category         | Plugin             | Description               |
| ---------------- | ------------------ | ------------------------- |
| **REST Base**    | RuntimePlugin      | Core runtime integration  |
|                  | ConfigPlugin       | Configuration management  |
|                  | LoggerPlugin       | Structured logging        |
|                  | ValidationPlugin   | Request validation        |
|                  | HttpSecurityPlugin | Security headers          |
|                  | HealthPlugin       | Health check endpoints    |
|                  | MetricsPlugin      | Metrics collection        |
|                  | OpenApiPlugin      | OpenAPI documentation     |
|                  | DecoratorPlugin    | Decorator-based routing   |
|                  | DatabasePlugin     | Optional database access  |
|                  | AuthPlugin         | Optional authentication   |
| **Microservice** | MessagingPlugin    | Async message bus support |
|                  | QueuePlugin        | Background job queueing   |
|                  | ResiliencePlugin   | Circuit breaker & retries |
|                  | TelemetryPlugin    | Tracing & observability   |

OpenApiPlugin self-hosts Swagger UI by default, so install `swagger-ui-dist` (`^5`) in the consuming
application, or pass `openapi: { swagger: { assets: 'cdn' } }`. Without either, startup fails with
`OptionalDependencyUnavailableError`.

`createMicroserviceApp()`'s OpenAPI document references the `ProblemDetails` schema for error
responses, as `createRestApp()`'s does, while `validation.errorFormat` is a Problem Details format
(`'rfc9457'`, the default, its alias `'rfc7807'`, or the `rfc9457Formatter` reference).
`buildMicroservicePlugins()` installs no error handler and promises no body; pass
`buildMicroservicePlugins(options, { errorHandlerInstalled: true })` when you install
`errorHandler({ format: 'rfc9457' })` yourself.

The inherited `auth` arm accepts any `AuthPluginOptions` with at least one passive strategy (`jwt`,
`apiKey`, `session`, or `strategies`). When present, `AuthPlugin` installs authentication middleware
globally at priority 300 unless `auth.middleware` disables or moves it.

All four microservice plugins are always registered; their options configure them and cannot remove
them (`null` means the plugin's defaults). To build without one, compose your own list from
`buildRestPlugins()`.

### Workers Portability

This starter is for Node.js, Deno and Bun, not for Cloudflare Workers: **MessagingPlugin** and
**QueuePlugin** connect to their brokers over raw network sockets. For Workers, use the CLI's
microservice template (`setu new <name> --template microservice --runtime cloudflare-workers`). It
does not use this starter, and `CloudflarePlugin` handles messaging and queues there.

### Multi-instance Restriction + Escape Hatch

The four multi-instance plugins (**cache**, **database**, **queue**, **messaging**) accept an
`options.name` parameter that creates a derived capability token. The starter registers **one
instance per arm on the bare token** (e.g., `CAPABILITIES.CACHE`, `CAPABILITIES.MESSAGING`). Setting
`name` through a starter arm moves the plugin off the bare token, which will break any code that
resolves the capability (including health checks and documentation examples).

The starter does **not** support setting `name` through its option arms. If you need a second
instance (e.g., a session cache distinct from the default, or a separate queue for dead-letter
processing), register it manually after the starter returns:

```typescript
import { createMicroserviceApp } from '@setu-ts/microservice-starter';
import { CachePlugin } from '@setu-ts/cache-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';

const app = createMicroserviceApp();
app.register(CachePlugin({ name: 'session' }));
app.register(QueuePlugin({ name: 'dead-letter' }));
```

This escape hatch works because `createMicroserviceApp` returns an un-started `IKernelApplication`
that accepts additional registrations.

## Realtime and DI arms

`createMicroserviceApp` inherits the `realtime` and `di` arms from the REST starter — the option
type extends `RestStarterOptions`, so every sub-arm behaves identically and nothing new is
registered by default.

```typescript
const app = createMicroserviceApp({
  di: {},
  realtime: { sse: {}, websocket: {}, backplane: { transport: 'messaging', topic: 'shop.realtime' } },
});
```

`{ transport: 'messaging' }` works on this tier without extra wiring: `MessagingPlugin` is always
registered, so the backplane finds a broker under `CAPABILITIES.MESSAGING`. On the REST tier that
combination throws at `start()`.

See
[rest-starter](https://github.com/setu-ts/setu-ts/blob/main/packages/starters/rest-starter/README.md)
for the full description of each arm.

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

## See Also

- [npm](https://www.npmjs.com/package/@setu-ts/microservice-starter)
- [PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#starter-exports-and-option-arms)
- [rest-starter](https://github.com/setu-ts/setu-ts/blob/main/packages/starters/rest-starter/README.md)

## Exports

| Export                       | Kind      |
| ---------------------------- | --------- |
| `buildMicroservicePlugins`   | function  |
| `createMicroserviceApp`      | function  |
| `MicroserviceStarterOptions` | interface |
| `RealtimeArm`                | interface |
| `StarterComposition`         | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.
