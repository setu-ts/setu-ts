# How It Fits Together

Most first-week questions about Setu-TS come down to three: **when** does a plugin's work happen,
**where** does a service live once it is registered, and **which** test helper replaces it. This
page answers all three in one place. The details live in the guides it links to; this is the map.

## Table of Contents

- [When Things Run](#when-things-run)
- [Why a Lookup Misses](#why-a-lookup-misses)
- [Stopping](#stopping)
- [Where a Service Lives](#where-a-service-lives)
- [Replacing a Service in a Test](#replacing-a-service-in-a-test)
- [What Crosses a Call Between Services](#what-crosses-a-call-between-services)
- [Next Steps](#next-steps)

## When Things Run

`createApplication({ plugins })` only records the plugin list. Nothing registers until you call
`await app.start()`, which runs these steps in order:

1. **Order the plugins.** The runtime provider (`RuntimePlugin`) always goes first, because every
   plugin implicitly depends on it. After that, a plugin listed in another's `dependencies` or
   `optionalDependencies` goes before it. Plugins with no edge between them go by `priority` (lower
   first, default `PLUGIN_PRIORITY.NORMAL` = 500), then by the order you listed them.
2. **Register.** Each plugin's `register(ctx)` runs in that order, followed by any `onRegister`
   hooks it added. This is where plugins put services into the registry, add routes and add
   middleware.
3. **Validate environment variables** that plugins declared they require.
4. **Run `onInit` hooks.** Every plugin has registered by now, so any capability in the application
   can be resolved.
5. **Compile the middleware pipeline**, once, in priority order.
6. **Run `onBootstrap` hooks.**
7. **Seal the registry.** From here on, registering a capability on the application registry throws.
8. **Start serving.** `app.fetch` and `app.inject()` work from this point. If you passed a `port`,
   the HTTP server binds it last.

The useful consequence: **inside `register()`, you can only see capabilities from plugins ordered
before yours.** If your plugin needs one while it registers, say so with `dependencies`:

```typescript
import { CAPABILITIES, type IConfig, type IPlugin } from '@setu-ts/common';

/** Reads configuration while it registers, so it declares the dependency. */
export function GreetingPlugin(): IPlugin {
  return {
    name: 'greeting',
    version: '1.0.0',
    dependencies: [CAPABILITIES.CONFIG],
    provides: ['greeting'],
    register(ctx) {
      const config = ctx.services.get<IConfig>(CAPABILITIES.CONFIG);
      const text = config.get<string>('GREETING') ?? 'Hello';
      ctx.services.register('greeting', { text });
    },
  };
}
```

A dependency means "this must exist, or startup fails". If the capability is optional, use
`optionalDependencies` (it still orders the provider first when it is present) and check with
`ctx.services.has(...)`. If you only need the capability later, read it in an `onInit` hook or in a
request handler. Then no ordering edge is needed at all:

```typescript
import { CAPABILITIES, type ILogger, type IPlugin } from '@setu-ts/common';

export function AuditTrailPlugin(): IPlugin {
  return {
    name: 'audit-trail',
    version: '1.0.0',
    register(ctx) {
      ctx.lifecycle.onInit(() => {
        // Every plugin has registered by now, whatever its order.
        if (ctx.services.has(CAPABILITIES.LOGGER)) {
          ctx.services.get<ILogger>(CAPABILITIES.LOGGER).info('audit trail ready');
        }
      });
    },
  };
}
```

Priorities matter mostly for middleware and for unrelated plugins. The bands and the middleware
priority table are in [Plugin Architecture](./plugin-architecture.md#plugin-priority).

## Why a Lookup Misses

`ctx.services.get(token)` throws when nothing is registered under the token. The message names which
of these four cases you are in:

| Where the lookup ran                               | What the error tells you                                                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| On `app.services` before `await app.start()`       | The application has not started. Plugins register during `start()`. Move the lookup after `start()`, into a handler, or into a lifecycle hook.                 |
| In a plugin's `register()`, provider ordered later | Which plugin provides it, and which dependency to add so it registers first.                                                                                   |
| In the runtime provider's own `register()`         | The runtime provider always registers first, so a dependency would be a cycle. Use a lifecycle hook such as `onInit` instead.                                  |
| After startup, nothing provides it                 | Register a plugin that provides it, or check the token's spelling. The same message appears during `register()` when no plugin in the application provides it. |

A related error comes from **registering** too late. After step 7 the application registry is
sealed. A plugin may still register in `register()`, `onInit` or `onBootstrap`, but a registration
from anything that runs later, such as a timer or a request, throws
`Cannot register capability … after runBootstrap() has completed`. Inside a request, `ctx.services`
is a per-request child registry: you can register request-scoped values on it, and it can still read
everything the application registered.

## Stopping

`await app.stop()` runs the shutdown hooks in this order:

1. **`onStopping`** hooks, last-registered first, while the application is still serving. This is
   the moment to deregister from service discovery, so no new traffic arrives.
2. New requests get `503` from here on, and in-flight requests drain, up to `drainTimeoutMs` (10
   seconds by default).
3. The server close starts and is in progress while the next hooks run. An answer still being sent
   gets what is left of `drainTimeoutMs`. New connections are refused at once; on Node, once those
   answers are sent. On Node and Bun, connections still open 1000 ms after that are ended (Node also
   destroys HTTP/2 sessions and terminates WebSocket clients); if the Node or Bun server has still
   not closed 1000 ms after that, `stop()` resolves anyway and a warning is reported. Deno waits up
   to 1000 ms for its server and does not end connections.
4. **`onShutdown`** hooks, last-registered first, while the close is in progress.
5. **`onClose`** hooks, last-registered first.
6. `stop()` waits for the server to finish closing.

Each stopping, shutdown or close hook may take up to `hookTimeoutMs` (30 seconds by default); then
the kernel logs the plugin and the phase and goes on. Every hook runs even when one rejects or runs
out of time; `stop()` rejects with one failure as itself, several failures inside one phase as a
single `AggregateError` (`One or more stopping hooks failed.` / `One or more shutdown hooks failed.`
/ `One or more close hooks failed.`), and more than one failed step as an
`AggregateError('One or more shutdown steps failed.')`.

A failed or cancelled `start()` runs the same three phases with the hooks registered so far, so work
that already started finishes before its resources close. `start()` still rejects with its own
error.

- Release connections (database, broker, Redis) in `onClose`.
- Register a hook inside `onBootstrap` when it must only run once the start got that far.

## Where a Service Lives

There are two places a service can live, and which one depends on how it was registered:

| How it was registered                                    | Where it lives           | How to reach it                                 |
| -------------------------------------------------------- | ------------------------ | ----------------------------------------------- |
| `ctx.services.register(token, service)` in a plugin      | The **service registry** | `ctx.services.get(token)`                       |
| `@Injectable` class, **no** `DiPlugin` in the app        | The service registry     | `ctx.services.get(token)` or `@Inject(token)`   |
| `@Injectable` class, `DiPlugin` registered               | The **DI container**     | `@Inject(token)` in another `@Injectable` class |
| `container.register(...)` on `CAPABILITIES.DI_CONTAINER` | The DI container         | `@Inject(token)`, or `container.resolve(token)` |

Every first-party plugin registers its capabilities in the **service registry**: the logger, the
config, the database and so on. The DI container only comes into play with `DiPlugin`, and two rules
connect the two:

- **The container can read the registry.** `DiPlugin` defaults to `autoRegister: true`. When it is
  asked for a token it has no provider for, it falls back to the service registry and caches the
  result as a singleton. That is why an `@Injectable` class can `@Inject(CAPABILITIES.CONFIG)` even
  though config lives in the registry.
- **The registry cannot read the container.** With `DiPlugin` registered, `DecoratorPlugin` puts
  `@Injectable` classes in the container only. So `ctx.services.get('user-service')` throws there,
  even though the same call works in a project without `DiPlugin`. `@Inject` works in both, which is
  why the generated code uses it.

```typescript
import { CAPABILITIES, type IConfig } from '@setu-ts/common';
import { Inject, Injectable } from '@setu-ts/decorator-plugin';

// CAPABILITIES.CONFIG lives in the registry; the container falls back to it.
@Injectable({ token: 'greeting-service' })
@Inject(CAPABILITIES.CONFIG)
export class GreetingService {
  constructor(private readonly config: IConfig) {}

  greet(): string {
    return this.config.get<string>('GREETING') ?? 'Hello';
  }
}
```

Without `DiPlugin`, `DecoratorPlugin` builds each `@Injectable` class while it registers (at
`PLUGIN_PRIORITY.LOW`, after most plugins), so the tokens it injects must already be in the registry
by then. Scopes and the container itself are covered in
[Decorators](./decorators.md#dependency-injection).

## Replacing a Service in a Test

Build the test application from the same `createApp()` your server uses, then swap out what you
need. Use the helper that matches where the service lives:

| What you are replacing                          | Use                                                                           |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| A capability in the service registry            | `overrideCapability(token, double)`                                           |
| An `@Injectable` class or other container entry | `overrideProvider(token, { useValue })` (or `useFactory` / `useClass`)        |
| A plugin whose startup must not run at all      | `without: ['plugin-name']`, plus a `createMockPlugin` that provides the token |

```typescript
import { describe, it } from '@std/testing/bdd';
import { expect } from '@std/expect';
import { CAPABILITIES } from '@setu-ts/common';
import { createTestApp, overrideCapability, overrideProvider } from '@setu-ts/testing';
import { createApp } from '../setu.config.ts';

describe('orders', () => {
  it('sends a confirmation without a real mail server', async () => {
    const sent: unknown[] = [];
    const app = await createTestApp({
      app: createApp(),
      overrides: [
        // Mail lives in the service registry.
        overrideCapability(CAPABILITIES.MAIL, {
          send: (message: unknown) => {
            sent.push(message);
            return Promise.resolve();
          },
        }),
        // An @Injectable class lives in the container when DiPlugin is present.
        overrideProvider('pricing-service', { useValue: { price: () => 0 } }),
      ],
    });
    try {
      const response = await app.inject({ method: 'POST', url: '/orders', body: { sku: 'a' } });
      expect(response.statusCode).toBe(201);
      expect(sent.length).toBe(1);
    } finally {
      await app.stop();
    }
  });
});
```

Both helpers fail `start()` with a message if the token is mistyped, so a test cannot silently run
against the real service. What they cannot do is undo the real plugin's own startup work: by the
time the double replaces the service, the real plugin's `register()` has run, and a database adapter
has already connected. To keep that from happening, remove the plugin with `without` and provide the
token yourself. [Programmatic API](./programmatic-api.md#testing-utilities) has the full
`createTestApp` options.

## What Crosses a Call Between Services

Nothing propagates itself except trace context, and even that only through the paths built for it.
What an outbound call carries:

| What                 | How it crosses                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trace context        | Through `createTraceContextInterceptor` on an `@setu-ts/sdk` client; automatically on `grpcClient` when telemetry is registered with an exporter (it adds `traceparent`/`baggage`); on broker messages every first-party messaging broker sends `traceparent` and reads it on delivery when telemetry is registered, and the outbox row and traced queue publishers carry it too. |
| Credentials          | Only through the SDK's auth interceptors (`createBearerAuthInterceptor`, `createApiKeyAuthInterceptor`). Nothing reads a credential from the incoming request to spend it outbound.                                                                                                                                                                                               |
| Request id           | Nowhere. `ctx.id` is a fresh id per request, sent back to the caller as `X-Request-Id`; no package reads an inbound one. Use the trace id to follow a call through several services.                                                                                                                                                                                              |
| Tenant and principal | Only when the application copies them. No middleware, interceptor or broker publisher forwards `ctx.request.tenant` or `ctx.request.user`.                                                                                                                                                                                                                                        |

To find one request again, start from what you have:

- **The `X-Request-Id` of a client:** search it as `requestId` in the logs, and as
  `metadata.requestId` in the audit trail.
- **A trace:** search its id as `trace_id` in the logs. The request lines have both ids.

So a caller chain needs two explicit choices: attach `createTraceContextInterceptor` so the next
service's spans join the trace, and copy the tenant (and the principal, if the next service needs
one) with an interceptor of your own:

```typescript
import {
  CAPABILITIES,
  type IRequestContext,
  type IServiceRegistry,
  type ITelemetryService,
} from '@setu-ts/common';
import {
  createClient,
  createTraceContextInterceptor,
  type ClientRequestInterceptor,
} from '@setu-ts/sdk';

/** The tenant header this application's edge resolves; nothing propagates it for you. */
const TENANT_HEADER = 'x-tenant-id';

/** Copies the server-resolved tenant onto the outbound call. */
function tenantInterceptor(ctx: IRequestContext): ClientRequestInterceptor {
  return (outbound) => {
    const tenant = ctx.request.tenant?.id;
    if (tenant !== undefined && !outbound.headers.has(TENANT_HEADER)) {
      outbound.headers.set(TENANT_HEADER, tenant);
    }
  };
}

/** Trace context crosses only through the interceptor; the tenant only because this copies it. */
export function billingClient(services: IServiceRegistry, ctx: IRequestContext) {
  const telemetry = services.has(CAPABILITIES.TELEMETRY)
    ? services.get(CAPABILITIES.TELEMETRY)
    : undefined;
  return createClient({
    baseUrl: 'https://billing.internal',
    requestInterceptors: [
      ...(telemetry === undefined ? [] : [createTraceContextInterceptor(telemetry)]),
      tenantInterceptor(ctx),
    ],
  });
}
```

Omit the trace interceptor and the next service starts a new trace; omit the tenant interceptor and
the next service resolves no tenant. That is the contract today: propagation of these values in code
is application work, not framework behaviour.

## Next Steps

- [Plugin Architecture](./plugin-architecture.md): the plugin contract, dependencies and priorities
- [Custom Plugins](./custom-plugins.md): writing and testing your own plugin
- [Decorators](./decorators.md): controllers, `@Injectable` and scoped injection
- [Programmatic API](./programmatic-api.md): the router, middleware and lifecycle hooks
