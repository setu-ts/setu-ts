# @setu-ts/decorator-plugin

Optional decorators as syntactic sugar over the kernel's programmatic API.

Decorators capture metadata in a plain `MetadataStore` — **no `reflect-metadata`, no reflection
polyfill**. Decorator factories check the types of their arguments when the class is defined.
`DecoratorPlugin` reads that store at registration time and registers routes, services, and
middleware with the kernel. The metadata decorators are inert unless the plugin is registered; the
four data decorators (`@Transactional`, `@Cacheable`, `@CacheEvict` and `@Retryable`) are not — on
an instance the plugin never built or bound they reject with `DecoratedMethodUnboundError` before
the method body runs.

The store itself is registered under `CAPABILITIES.METADATA_STORE` (`'metadata-store'`).

## Schema compatibility

`@ValidateBody`, `@ValidateQuery`, and `@ValidateParams` preserve application-created schemas and
hand them to the validation/OpenAPI boundaries; this package does not inspect Zod internals. The
supported Zod range is therefore the shared validation contract: `>=4.6.6 <5`.
`pnpm run check:compat` exercises Zod 4 through the validation and OpenAPI owners.

## Installation

```bash
npm install @setu-ts/decorator-plugin
# Deno: deno add npm:@setu-ts/decorator-plugin
```

```typescript
import { Controller, DecoratorPlugin, Get } from '@setu-ts/decorator-plugin';
```

Install one version of the package. The application refuses to start when it can tell that a class
decorator came from another installed copy than `DecoratorPlugin`, and the message names the class.
With `autoDiscover`, a file that exports such a class is skipped with a warning.

## Usage

```typescript
import {
  Body,
  Controller,
  DecoratorPlugin,
  Get,
  Param,
  Params,
  Post,
} from '@setu-ts/decorator-plugin';

@Controller('/users')
class UsersController {
  @Get('/:id')
  @Params(Param('id'))
  findOne(id: string) {
    return { id };
  }

  @Post('/')
  @Params(Body())
  create(body: unknown) {
    return body;
  }
}

app.register(DecoratorPlugin({ controllers: [UsersController] }));
```

## Constructor injection

List constructor dependencies in argument order with `@Inject(...)`. Name each required argument up
to the first default or rest parameter. Use string tokens with either composition. Register
`DiPlugin` before `DecoratorPlugin` to use tokens from `createToken()` or scope `'scoped'`.
`Optional(token)` also accepts typed tokens.

The default token is the class name. If two listed classes supply the same token, give one a
distinct `@Injectable({ token })`. An existing provider can supply the token for one listed class.
Without a container, list services before their dependents. Break dependency cycles in either
composition.

## Route middleware

`@UseMiddleware(...)` attaches middleware to a controller or route, in the band between interceptors
and filters. The plugin composes a decorated route as guards, declarative authorization,
interceptors, middleware, filters (class-level before method-level within each band), validation,
idempotency, then the handler. Entries are middleware functions, `IMiddleware` classes (constructed
per request), or capability tokens. An optional LAST argument `{ position: 'after-idempotency' }`
moves those entries after the idempotency middleware — and on a route without `@Idempotent`, to the
same point (after validation, before the handler) — so a middleware that must not run on a REPLAYED
request (a per-key quota, say) sits behind the replay check. A refusal the band answers is recorded
and replayed for that idempotency key — unless it answers below 200, 408, 425, 429 or 5xx, or
throws, all of which release the key so a later attempt with the same key runs afresh. A thrown
error answered with 504 is recorded instead. A quota middleware should answer 429.

```typescript
import type { MiddlewareFunction } from '@setu-ts/common';
import {
  Controller,
  DecoratorPlugin,
  Idempotent,
  Post,
  UseMiddleware,
} from '@setu-ts/decorator-plugin';
import { IdempotencyPlugin } from '@setu-ts/idempotency-plugin';

let remaining = 10;
const chargeQuota: MiddlewareFunction = (_ctx, next) => {
  remaining -= 1;
  return next();
};

@Controller('/tools')
class ToolController {
  @Post('/run')
  @Idempotent()
  @UseMiddleware(chargeQuota, { position: 'after-idempotency' })
  run() {
    return { ok: true };
  }
}

app.register(IdempotencyPlugin());
app.register(DecoratorPlugin({ controllers: [ToolController] }));
```

`@Idempotent()` needs an authenticated principal (`ctx.request.user`), so put the application's
authentication middleware before it (see
[Placement](https://github.com/setu-ts/setu-ts/blob/main/packages/idempotency-plugin/README.md#placement));
a route with no authentication answers `401` until it sets `@Idempotent({ principal: 'optional' })`,
and then read step 4 of
[The HTTP check order](https://github.com/setu-ts/setu-ts/blob/main/packages/idempotency-plugin/README.md#the-http-check-order)
first — anonymous callers share one scope. With `required: false`, a request without a key reaches
the handler with no principal check, so guard the route itself; `@Idempotent()` is not an access
check.

`@UseGuards`, `@UseInterceptors`, `@UseFilters` and `@UseMiddleware` also accept a capability token
— the branded string `createCapabilityToken` (or `serviceToken`) returns. A token is resolved ONCE
PER APPLICATION at `onInit`, after every plugin has registered: the route's middleware slot calls
the resolved function, so no request ever sees an unresolved one, and each application resolves its
own registered value even when two share one controller class. A token nobody registered, one whose
provider requires a request scope or cannot be resolved, one whose value is not a function, or one
whose value is a class refuses the start with a `TypeError` naming the token, the class and the
method. When a container provider cannot be resolved because one of its dependencies is wired in
another plugin's `onInit`, wire that dependency in the supplying plugin's `register()` instead. The
class check is structural — the value's own `prototype` is non-writable AND its source text starts
with `class`, so a frozen plain function is accepted — and it misses a bound class (which has no own
`prototype`), a Proxy-wrapped class and built-ins such as `Map` (their source prints as native
code); a constructor that slips through fails per request because it cannot be called without `new`,
rather than at the start.

```typescript
import { createCapabilityToken } from '@setu-ts/common';
import type { MiddlewareFunction } from '@setu-ts/common';
import {
  Controller,
  DecoratorPlugin,
  Get,
  UseMiddleware,
} from '@setu-ts/decorator-plugin';

const RATE_LIMIT = createCapabilityToken('acme.rate-limiter');

const rateLimiter: MiddlewareFunction = (_ctx, next) => next();

@Controller('/search')
class SearchController {
  @Get('/')
  @UseMiddleware(RATE_LIMIT)
  search() {
    return { hits: [] };
  }
}

app.services.register(RATE_LIMIT, rateLimiter);
app.register(DecoratorPlugin({ controllers: [SearchController] }));
```

## MCP tools

`@McpTool(meta?)` marks one route method for MCP discovery. It accepts common's
`RouteMcpToolMetadata`: `name?`, `description?`, `title?`, `repeatable?: true`, `readOnly?`,
`destructive?`. The name defaults to `@ApiOperation`'s `operationId`, then the method name.
Description defaults to the operation description, then summary. It has no class-level form.

```typescript
import { requireScopes } from '@setu-ts/auth-plugin';
import { ApiOperation, Controller, DecoratorPlugin, Get, McpTool, UseGuards } from '@setu-ts/decorator-plugin';
import { McpPlugin } from '@setu-ts/mcp-plugin';

@Controller('/orders')
class OrdersController {
  @Get('/')
  @ApiOperation({ operationId: 'list_orders', summary: 'List orders' })
  @McpTool()
  @UseGuards(requireScopes('orders:read'))
  list() { return { orders: [] }; }
}

export const controllers = DecoratorPlugin({ controllers: [OrdersController] });
export const mcp = McpPlugin({});
```

Register both plugins in your application. The decorator stores metadata and appends a branded
pass-through; it imports nothing from mcp-plugin. That plugin discovers the brand at bootstrap and
re-enters the controller route for each call, preserving DI, guards and validation. Names must be
unique and match `^[A-Za-z0-9_.-]{1,64}$`; description is required. Startup refuses a tool route
without a security brand or defined `schema.security`. Use guards for protected routes, or
`@Public()` to declare an intentionally public route.

## Non-HTTP ingress

The same explicit class list registers queue processors, scheduled jobs, domain-event and broker
subscriptions, WebSocket gateways, and CQRS handlers. Put those classes in `ingress`; registration
happens during `onInit`, after the corresponding provider plugin has registered its capability. A
declared handler with no provider fails startup with the class, method, and missing plugin named.

`controllers` and `ingress` are independent lists: a class listed in only one has the OTHER half of
its composition ignored, and `register()` warns naming the ignored family and the option that would
register it. Listing a class in both is the correct composition — both families register. A
controller contributed by a `@Module` or by `autoDiscover` counts as registered for this check;
`@Module` has no ingress list, so a module controller with ingress decorators still needs `ingress`.

```typescript
import { Cron, DecoratorPlugin, Delay, Processor } from '@setu-ts/decorator-plugin';
import type { IJob } from '@setu-ts/common';

class BackgroundWork {
  @Processor('email')
  process(_job: IJob): void {}

  // 03:00 Berlin time; see the scheduler plugin's Time zones section.
  @Cron('0 3 * * *', { timeZone: 'Europe/Berlin' })
  purge(): void {}

  // Once, five seconds after startup.
  @Delay(5_000)
  warmCaches(): void {}
}

app.register(DecoratorPlugin({ ingress: [BackgroundWork] }));
```

Register the provider plugins a class uses (`QueuePlugin`, `SchedulerPlugin`, `EventsPlugin`,
`MessagingPlugin`, `WebSocketPlugin`, or `CqrsPlugin`) alongside the decorator plugin.

`@UseIngressBehaviors(...)` accepts behaviour VALUES or behaviour FACTORIES: an entry may be an
`IIngressBehavior`, or a `RegistryFactory` producing one — for example
`idempotentIngress({ topics: ['orders'] })` from `@setu-ts/idempotency-plugin`, whose behaviour
needs the resolved idempotency service. A factory is resolved ONCE per method at registration,
against the service registry; a factory that throws refuses `start()` naming the class and method,
with the original error as `cause`. A factory whose result has no `handle` method refuses `start()`
with a `TypeError` naming the class, the method and the entry. An object without a `handle` method
is refused with a `TypeError` when `@UseIngressBehaviors(...)` or `@UsePipelineBehaviors(...)` is
called. `@UsePipelineBehaviors` takes no factories, so it also refuses a function without one.

```typescript
import { DecoratorPlugin, Subscribe, UseIngressBehaviors } from '@setu-ts/decorator-plugin';
import { IdempotencyPlugin, idempotentIngress } from '@setu-ts/idempotency-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

class Orders {
  @Subscribe('orders')
  @UseIngressBehaviors(idempotentIngress({ topics: ['orders'] }))
  onOrder(_message: unknown): void {}
}

app.register(MessagingPlugin());
app.register(IdempotencyPlugin());
app.register(DecoratorPlugin({ ingress: [Orders] }));
```

The startup pre-pass runs over EVERY registered class BEFORE any class subscribes, and refuses
there: blank topics, the batch bounds, `fanOut` together with `queue` on subscriptions (a responder
is exempt: `broker.respond` warns and honours the `queue`), a broker without `subscribeBatch`, a
missing provider plugin for every ingress kind (`QueuePlugin`, `SchedulerPlugin`, `EventsPlugin`,
`CqrsPlugin`, `WebSocketPlugin`, `GrpcPlugin`, and `MessagingPlugin` for the messaging decorators),
conflicting job-event options, the metadata-only refusals (duplicate primaries, HTTP guards on
non-HTTP ingress, the gateway refusals, the behaviour-kind fit, the job-event bindings, orphan
handlers), and behaviour factory failures. Anything a provider's own registration call refuses (for
example a gRPC service's declaration errors, scheduler values, queue options or a duplicate gateway
path) and anything the class's construction or a `@Subscription` method refuses fires only when that
class registers, after earlier classes may already be live. A failed `start()` then runs the
provider plugins' stopping, shutdown and close hooks, and the first-party providers release what
earlier classes registered. One caveat the consumer contract states: a queue-less subscription's
consumer id is unique per process, so idempotency records survive a restart only when the
subscription declares a `queue`.

`@Gateway(path, options)` accepts WebSocket route options, including handshake guards, protocols and
heartbeat participation. Use `@Gateway('/ws', { guards: [guard] })` to authorize an upgrade. HTTP
`@Roles`, `@Permissions`, `@RequirePolicy`, `@ScopedRoles`, `@ScopedPermissions` and `@Public` on
WebSocket handler methods fail registration. `@UseGuards` and `@UseMiddleware` (both bands) are
refused on non-HTTP ingress: a method-level declaration always. A class-level declaration is
accepted on a class listed in `controllers` with HTTP routes whose ingress is queue, scheduler,
event, messaging or CQRS; a gateway class is refused — the declaration would guard the HTTP routes
only, never the handshake, so put the same decorator on each HTTP route method instead and guard the
upgrade with `@Gateway(path, { guards })` — and a gRPC class is refused. A listed class with no HTTP
routes is refused too: the declaration would guard nothing. For an inherited declaration, list
either the ingress class or the declaring class in `controllers` with HTTP routes. For class-level
HTTP authorization on a gateway, list either the gateway class or the declaring class in
`controllers` with HTTP routes and configure handshake guards on the gateway. The declaration guards
the HTTP routes only, never the handshake. The WebSocket handler methods are always checked.

### Job event handlers

`@OnJobEvent('completed' | 'failed' | 'progress', jobName?)` goes on methods of a class whose other
methods carry `@Processor`. The plugin turns each one into the matching `ProcessOptions` callback —
`onCompleted(job, result)`, `onFailed(job, error)`, `onProgress(job, progress)` — and passes it
through the same `queue.process(name, fn, options)` call, so `queue.process`,
`QueuePlugin({ processors })` and the decorator all reach one implementation. `'failed'` keeps its
meaning: the final attempt only, before the job is dead-lettered.

```typescript
import { DecoratorPlugin, OnJobEvent, Processor } from '@setu-ts/decorator-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import type { IJob, JobProgress } from '@setu-ts/common';

class ReportJobs {
  @Processor('report')
  async run(_job: IJob<{ url: string }>): Promise<number> {
    return 200;
  }

  @OnJobEvent('completed', 'report')
  onDone(_job: IJob<unknown>, _result: unknown): void {}

  @OnJobEvent('progress', 'report')
  onProgress(_job: IJob<unknown>, _progress: JobProgress): void {}
}

app.register(QueuePlugin());
app.register(DecoratorPlugin({ ingress: [ReportJobs] }));
```

`jobName` may be omitted only when the class has exactly one `@Processor`. A class without a
`@Processor`, a handler for a name no processor registers, an ambiguous unnamed handler, two
handlers for one event and name, or a handler whose `@Processor` options already set the callback
for the same event all fail startup with an `Error` naming the class and method. TypeScript rejects
`@OnJobEvent` on a class at compile time; from untyped JavaScript, a class-level use fails startup
the same way.

### Request-reply responders

`@Respond(topic, options?)` registers the method as the responder for a request topic — the brokered
request-reply arm. At `onInit` it calls `broker.respond(topic, handler, options)`; the method's
return value (or the value its promise resolves to) is the reply the requesting caller receives, and
a throw reaches the caller as the broker's remote-handler failure. No ingress behaviours run on a
responder — `PipelinedBroker.respond` is deliberately unwrapped — so `@UseIngressBehaviors` on a
`@Respond` method refuses `start()` with an `Error` naming the class and method.

```typescript
import { DecoratorPlugin, Respond } from '@setu-ts/decorator-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

class Pricing {
  @Respond('pricing.quote', { queue: 'pricing-workers' })
  quote(request: { readonly sku: string }): { readonly cents: number } {
    return { cents: request.sku === 'tea' ? 4250 : 999 };
  }
}

// A caller, from any service that resolves CAPABILITIES.MESSAGING:
// const reply = await broker.request<{ readonly sku: string }, { readonly cents: number }>(
//   'pricing.quote',
//   { sku: 'tea' },
// );

app.register(MessagingPlugin());
app.register(DecoratorPlugin({ ingress: [Pricing] }));
```

### Batch consumers

`@SubscribeBatch(topic, options?)` delivers messages in batches: the method receives
`readonly BatchMessage<T>[]` — at least one and at most `options.maxSize` messages, in delivery
order. Resolving acknowledges the batch; throwing fails every message through the broker's own retry
path. Like every messaging ingress declaration it is checked in the startup pre-pass over EVERY
registered class BEFORE any subscription of any class goes live — the committed
`parseBatchSubscribeOptions` bounds, a blank topic, `fanOut` together with `queue`, and the presence
of `subscribeBatch` on the configured broker (its absence refuses with
`BatchConsumptionUnsupportedError`). `@UseIngressBehaviors` runs around the handler with an envelope
whose `kind` is `'messaging-batch'`, whose `payload` is the delivered array and whose `consumer` is
the subscription's identity — the `queue` when given, otherwise a per-subscription id unique to this
process, so idempotency records survive a restart only when the subscription declares a `queue`;
behaviours must branch on `kind` themselves.

```typescript
import { DecoratorPlugin, SubscribeBatch } from '@setu-ts/decorator-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';

const seen: string[] = [];

class Ingest {
  @SubscribeBatch('ingest.events', { maxSize: 100, maxWaitMs: 1000 })
  handle(messages: readonly { readonly message: { readonly id: string } }[]): void {
    for (const delivered of messages) {
      seen.push(delivered.message.id);
    }
  }
}

app.register(MessagingPlugin());
app.register(DecoratorPlugin({ ingress: [Ingest] }));
```

### Produced subscriptions

`@Subscription()` goes on a method that takes no arguments and returns a subscription definition
(`{ topic, handler, options? }`) or a factory `(services: IServiceRegistry) => definition` — for
example the value of `onIntegrationEvent(...)`, whose inbox form binds the inbox store out of the
registry. At `onInit` the plugin calls the method once, calls a factory return with the service
registry, and passes the result to `broker.subscribe(topic, handler, options)`. The handler is
called on the definition, so an instance of a class can be the definition. The refusals that name
the class and method: a return that is neither — a blank topic, a non-function handler, `undefined`,
or `options` that is not shaped exactly like `SubscribeOptions` (`fanOut` is `true` or absent,
`queue` a string or absent, and no other key — an unknown key is named in the refusal) — is a
`TypeError`; `fanOut: true` together with `queue` is a `RangeError` carrying the same wording and
error class `@Subscribe` refuses in the pre-pass; a throw from the method, and a factory that throws
or whose promise rejects, are `Error`s carrying the original as `cause`.

```typescript
import { DecoratorPlugin, Subscription } from '@setu-ts/decorator-plugin';
import {
  defineIntegrationEvent,
  MessagingPlugin,
  onIntegrationEvent,
} from '@setu-ts/messaging-plugin';

const orderPlaced = defineIntegrationEvent<{ readonly orderId: string }>({
  type: 'orders.placed',
  version: 1,
  topic: 'orders.placed.v1',
  parse: (value) => value as { readonly orderId: string },
});

const handled: string[] = [];

class Consumers {
  @Subscription()
  orders() {
    return onIntegrationEvent(orderPlaced, async (payload) => {
      handled.push(payload.orderId);
    });
  }
}

app.register(MessagingPlugin());
app.register(DecoratorPlugin({ ingress: [Consumers] }));
```

## Validation is enforced

`@ValidateBody(schema)` (and `@ValidateQuery` / `@ValidateParams`) do not merely describe a route
for OpenAPI. When a `CAPABILITIES.VALIDATION` provider is registered — `ValidationPlugin`, or any
replacement — and `enforceSchemas` is not `false`, the capability's middleware is appended after
guards, authorization checks, interceptors, middleware and filters, and before idempotency and the
handler, so an invalid request is answered `400` before the handler runs while guard `401`/`403`
precedence is preserved. `@Body()`, `@Query()` and `@Param()` then hand the handler the VALIDATED
value — transforms, defaults and coercions included — falling back to the raw source when no
validated value exists. Without a validation provider the schemas stay description-only and the
plugin logs one warning per affected route naming `ValidationPlugin`.

```typescript
import {
  Body,
  Controller,
  DecoratorPlugin,
  Params,
  Post,
  ValidateBody,
} from '@setu-ts/decorator-plugin';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { z } from 'zod';

const CreateUser = z.object({ email: z.string().email(), age: z.number().int().default(18) });

@Controller('/users')
class UsersController {
  @Post('/')
  @ValidateBody(CreateUser)
  @Params(Body())
  create(body: { email: string; age: number }) {
    return body; // the TRANSFORMED value: `age` defaulted to 18 by the schema
  }
}

app.register(ValidationPlugin());
app.register(DecoratorPlugin({ controllers: [UsersController] }));
```

## Rendered views

`@Render(Component)` marks a route as rendered: the handler returns the component's PROPS bag and
the framework answers with the component rendered to HTML (`text/html; charset=utf-8`), never JSON.
The view is named by reference — a function the application already has — and the decorator
type-checks that return against the component's props, so a wrong props bag is a compile error
naming the mismatch.

```tsx
import { Controller, Get, Render } from '@setu-ts/decorator-plugin';

// JSX escapes every interpolation, as does hono's `html` tag. A plain
// `(props) => \`<li>${user}</li>\`` template would NOT: escaping belongs to the
// rendering runtime, and a plain string component is returned unchanged.
const UserList = (props: { readonly users: readonly string[] }) => (
  <ul>
    {props.users.map((user) => (
      <li>{user}</li>
    ))}
  </ul>
);

@Controller('/pages')
class PagesController {
  @Render(UserList)
  @Get('/users')
  users() {
    return { users: ['ada', 'grace'] }; // the props bag — the framework answers HTML
  }
}
```

Whether a view engine exists is checked once at `register()`, by resolving it when the first
`@Render` route registers, so an engine that cannot be built from the root container (a
request-scoped provider, a throwing constructor) fails the start with its own error; one waiting for
a later plugin's dependency is built once the DI container closes, still during startup. That is why
the token joins this plugin's `optionalDependencies` (a real ordering edge, not priority luck). A
rendered route with no provider FAILS at `register()`, naming the controller, the handler and both
remedies (register `ViewPlugin`, or any other `CAPABILITIES.VIEW` provider); the check is per route,
so an application with no `@Render` route needs no view plugin. The engine itself is resolved on
every request through `resolveViewEngine` (`@setu-ts/common`), the same lookup `renderView` uses. A
FIXED status or header alongside a rendered body is declared with `@HttpCode` / `@ResponseHeader`
(see below), and a computed one goes through `@Params(Ctx())`; the return value IS the props bag, so
it cannot also carry a status, which is why `@Render` grows no `status` argument of its own.
Rendering itself — engines, escaping, the `Suspense` refusal — lives in `@setu-ts/view-plugin`; this
package imports no rendering runtime.

## Response shaping

A decorated handler returning a plain value is answered with `ctx.response.json(result)`. One that
returns nothing answers an empty body, unless the route declares a schema for a successful response.
Left undecorated that is the DEFAULT — `200`, JSON, no headers — and the three decorators below
change it, each writing to the response builder before the handler runs. `@HttpCode(status)`,
`@ResponseHeader(name, value)` (repeatable, for distinct names) and `@Redirect(url, status?)` let a
route state something FIXED about its response in its declaration, instead of accepting a request
context purely to say it.

For bytes or a stream, take the context with `@Params(Ctx())`. Return `ctx.response.send(bytes)`
with a `Uint8Array` or `ctx.response.stream(body)` with a `ReadableStream<Uint8Array>`. Returning a
web `Response`, `ArrayBuffer`, array-buffer view, `Blob`, or `ReadableStream` directly logs
`UnsupportedReturnValueError` and answers `500`, including on a rendered route.

```typescript
import {
  Controller,
  Get,
  HttpCode,
  Post,
  Redirect,
  ResponseHeader,
} from '@setu-ts/decorator-plugin';

@Controller('/orders')
class OrderController {
  @HttpCode(201)
  @Post('/')
  create() {
    return { id: 'o-1' };
  }

  @ResponseHeader('Cache-Control', 'no-store')
  @Get('/latest')
  latest() {
    return { sku: 'a-1' };
  }

  @Redirect('/orders', 301)
  @Get('/v1')
  legacy() {
    return { moved: true };
  }
}
```

`@Params(Ctx())` is neither replaced nor deprecated by these: it stays the way to compute a status
or header PER REQUEST, and the only way to write a multi-valued header
(`ctx.response.appendHeader`).

Three rules. **A returned `HandlerResult` wins** — the declared shaping is written to the response
builder BEFORE the handler runs, so `ctx.response.status(202).json(...)` answers `202` even under
`@HttpCode(201)`, and the same ordering is why `@Render` composes with a declared status.
**`@Redirect` does not skip the handler** — a decorator cannot decline to call the method, so the
body still runs and a plain return is still serialised alongside `Location`. **Every argument is
checked when the class is defined or at `register()`, never per request**: `@HttpCode` takes an
integer in `[200, 599]`, `@Redirect` one in `[300, 399]` plus a non-blank target with no control
character (any other target is sent percent-encoded, so `@Redirect('/中')` sends `/%E4%B8%AD`), a
header pair must be one the runtime accepts, a name may not be declared twice, and one handler may
not carry both `@HttpCode` and `@Redirect`. Each refusal names the controller, the method and the
value — the alternative is a `RangeError` thrown inside the HTTP adapter after the pipeline has
finished, or a `TypeError` while headers are written, answering `500` on every request.

`@HttpCode(204)` serves a bodiless response, which is what a `DELETE` handler wants.

<!-- version:history -->

`@setu-ts/openapi-plugin` derives an operation's success status from `@HttpCode`/`@Redirect` (on by
default, `deriveResponseStatus`), so a `201` route is documented under `201` rather than the assumed
`200`. `@ResponseHeader` is deliberately not derived: an OpenAPI response-header entry needs a
schema and a description the declaration does not carry. Document a header with
`@ApiResponse({ status, headers: { Location: { description, required } } })` instead (since 0.13.0).
`@ApiResponse` also takes a `content` map, keyed by media type, that declares the response's own
media types — for example `application/pdf` for a download route — in the generated document (since
0.14.0); each value is a `RouteMediaTypeDocumentation` (a `schema`). `@Roles`, `@Permissions`,
`@RequirePolicy`, `@ScopedRoles` and `@ScopedPermissions` carry the `forbids` security brand, so the
generated document lists their `401` and `403`.

## Data decorators

`@Transactional(options?)`, `@Cacheable(options)` and `@CacheEvict(options)` declare that a method
runs as one transaction's work, reads its result through the cache, or evicts after success. Each is
a call into one existing service method — `transaction()`, `getOrSet()`, `delete()`, `clear()` — so
every rule of those services applies unchanged, and each requires a plugin-bound instance: on an
instance `DecoratorPlugin` never built or bound the call REJECTS with `DecoratedMethodUnboundError`
before the method body runs, so a decorated method never silently runs without its transaction or
its cache read-through.

`@Cacheable` runs the method without storing its result if the cache read cannot reach its store.
Set `whenUnavailable: 'refuse'` on the cache plugin to propagate the read error.

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import {
  Cacheable,
  CacheEvict,
  DecoratorPlugin,
  Inject,
  Injectable,
  Transactional,
} from '@setu-ts/decorator-plugin';

interface Report {
  readonly id: string;
}

@Injectable()
@Inject(CAPABILITIES.DATABASE)
class ReportService {
  constructor(readonly db: IDatabaseService) {}

  @Cacheable({ key: (id: string) => `report:${id}`, ttlSeconds: 60 })
  async read(id: string): Promise<Report | null> {
    return this.db.getRepository<Report>('Report').findById(id);
  }

  @Transactional()
  async save(report: Report): Promise<Report> {
    return this.db.transaction((uow) => uow.getRepository<Report>('Report').create(report));
  }

  @CacheEvict({ key: (id: string) => `report:${id}` })
  async refresh(id: string): Promise<Report | null> {
    return this.read(id);
  }
}

app.register(DecoratorPlugin({ services: [ReportService] }));
```

**Binding.** The four data decorators work only on an instance the plugin built or bound: classes
listed in `services`, `controllers`, `ingress` or `policies`, a `@Module` factory's product, or an
instance the application itself registered under a listed class's token. For singleton overrides,
binding uses the instance's runtime class, including a subclass that adds decorated methods.

For classes in `services` or `controllers` without intercepted methods, the plugin retries a
pre-registered provider that failed to resolve during register. It retries during bootstrap, after
`onInit` in registry mode and after the container closes in DI mode. If the retry fails, a
controller fails startup and a service stays unbound. Policies must resolve during register and
ingress classes during their `onInit` hook. Register the plugin that provides their dependencies so
it runs before `DecoratorPlugin` (a priority number below `PLUGIN_PRIORITY.LOW`, or equal to it and
registered earlier), or list a class dependency in `services`; a capability token or factory
dependency has only the first way.

For a listed class without intercepted methods, a decorated subclass resolved directly through a
request-scoped or transient override token is unbound. Resolve through the class token to get a
bound instance. For a request-scoped override, resolve within the request scope and declare the
listed class with `@Injectable({ scope: 'scoped' })`. DI rejects a singleton class alias that
depends on a scoped provider as a captive dependency. A call on an unbound instance rejects with
`DecoratedMethodUnboundError`. This includes an override of a `@Module` factory's token supplied
outside the plugin. For such an override, list the decorated class itself or resolve it through its
class token.

A class in `services` with intercepted methods and a lazy registry factory can bind in
`DecoratorPlugin`'s `onInit` once its dependency is available. A controller with intercepted methods
and a registry factory must resolve during register. An earlier plugin calling an unbound service in
its own `onInit` gets `DecoratedMethodUnboundError`. Call it from `onBootstrap` or register
`DecoratorPlugin` before the calling plugin.

**Start refusals.** After every plugin has registered, `DecoratorPlugin` checks the database, cache
and resilience capabilities that decorated methods use. The start fails with an error named
`DecoratorCapabilityError` (the class is not exported) if a provider is missing, lacks a required
method, or requires a request scope. Register a singleton or a service registry provider for the
capability. The error identifies the class, method and token. If a DI provider cannot resolve in
`onInit`, the plugin retries the member check during `onBootstrap` after the container closes.

A pre-registered request-scoped token for a listed class with intercepted methods fails startup with
an error named `DecoratorScopedOverrideError`. Remove that override and let `DecoratorPlugin`
register the class, declared with `@Injectable({ scope: 'scoped' })`; each instance resolved in a
scope is then bound.

Startup also refuses repeated applications of the same interceptor decorator to one method,
`@CacheEvict` with both or neither of `key` and `allEntries`, and a `key` that is not a function.
Different interceptor decorators compose. Inherited decorations are checked too, and the error
identifies the declaring class (`Sub.m (declared on Base)`).

**`@Cacheable` results.** A method whose resolved type admits `undefined` is refused at COMPILE time
— that includes `Promise<void>`, `Promise<any>`, `Promise<unknown>` and any union with `undefined`;
give the method a concrete return type, because the cache stores have no JSON form for `undefined`.
A `null` result is a miss, with or without `staleSeconds`, so the method runs again; so is one whose
JSON form is `null`, such as `NaN`, on the memory and Redis stores and any custom store that
serializes to JSON. A custom store that keeps values as given caches it unless `staleSeconds` is
set. The key is never derived — the application's `key` function builds it from the method's own
arguments — and the cache service's keys carry no tenant segment, so a tenant-scoped method puts the
tenant in its key. A hit returns the stored value without running the method body, so the key must
include every identity the result depends on, and a per-caller check belongs before the cached call
or in a route guard, never inside the cached method.

**When an eviction fails.** The method's work is done, so `@CacheEvict` returns its result and logs
one `warn` with the class, the method and the error's name and code, never the key. An old entry may
be served until it expires. Under an outer `@Transactional` a failed eviction does not roll the
write back, and the cache tries the delete again once the transaction ends. To fail the call
instead, call the cache's `delete()` in the method, or `clear()` for `allEntries`. A `key` function
that throws or returns no key still rejects.

**Caching `key` parameters.** The `key` of `@Cacheable` and `@CacheEvict` must declare exactly the
decorated method's parameters, in order, including ones it does not use. Leaving out a required
parameter fails to compile with TS1241 (`Unable to resolve signature of method decorator…`), whose
message does not mention `key`. Leaving out an optional, defaulted or rest parameter compiles, and
calls that differ only in it then share one cache entry. Declare the unused parameter too — an
underscore prefix marks it intentional:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { CacheEvict, Inject, Injectable } from '@setu-ts/decorator-plugin';

interface Report {
  readonly id: string;
}

@Injectable()
@Inject(CAPABILITIES.DATABASE)
class ReportService {
  constructor(readonly db: IDatabaseService) {}

  @CacheEvict({ key: (id: string, _next: Report) => `report:${id}` })
  async replace(id: string, next: Report): Promise<Report | null> {
    return this.db.getRepository<Report>('Report').update(id, next);
  }
}
```

## Inheritance

List a subclass to register its effective decorators. Class and method pipeline entries run base
first. Class tags are combined without duplicates. The nearest declaration of each path, version,
role or permission field wins; roles and permissions on a method, inherited or not, win over those
on a class.

An undecorated override keeps the base route and runs the override. Declare an HTTP verb to replace
that method's bindings, or declare a primary ingress decorator to replace its ingress bindings.
Method tags are combined too, `@ApiResponse` declarations merge by status, and `@Redirect` and
`@HttpCode` replace each other. Ingress behaviors and gateway handshake guards run base first. Data
decorators wrap the method that declares them, and an override can call a wrapped base method
through `super`.

A subclass with no constructor parameters can inherit the nearest `@Inject` list with its optional
indices, unless a class in between has required constructor parameters of its own. Give such a
subclass its own `@Inject` list; without one, its arguments are `undefined`. When its own
constructor takes no arguments, declare `@Inject()` to leave out the inherited list. A
`createDecorator` handler is called for the class that declares the decorator, not again for a
subclass. Service tokens and `@Module` declarations belong to the declaring class. Auto-discovery
finds classes with their own `@Controller`.

## What it exports

<!-- version:history -->

- **Routing** — `@Controller`, `@Version`,
  `@Get`/`@Post`/`@Put`/`@Patch`/`@Delete`/`@Head`/`@Options`
- **Parameters** — `@Params(...)`, taking the sources `Body`, `Query`, `Param`, `Header`, `Cookie`,
  `CurrentUser`, `Ctx`, `Service` (a DI service from the request's scope), `Custom`
- **Modules** — `@Module({ controllers, providers, imports })`; `providers` takes classes and
  factory entries (`{ provide, useFactory, inject?, scope? }`, since 0.13.0) for a value no class
  constructs — a gRPC client from `grpcClientProvider()`, say. Entries register before classes, so a
  class `@Inject`s one by its (string) token. With `DiPlugin` the entry is a container provider;
  without it the factory runs once against the service registry, with string tokens only
- **Non-HTTP ingress** — `@Processor`, `@Cron`, `@Every`, `@Delay`, `@OnEvent`, `@Subscribe`,
  `@Respond`, `@SubscribeBatch`, `@Subscription`, `@CommandHandler`, `@QueryHandler`, `@Gateway` (+
  `@OnOpen`/`@OnMessage`/`@OnClose`)
- **Injection** — `@Injectable`, `@Inject`, `@Optional`
- **Security** — `@Roles`, `@Permissions` (enforced — see below), `@Public` (unrestricted OpenAPI
  marking)
- **Authorization policies** — `@Policy`, `@Ability`, `@RequirePolicy` (see Authorization policies
  below)
- **Pipeline** — `@UseGuards`, `@UseInterceptors`, `@UseFilters`, `@UseMiddleware` (see Route
  middleware; all four also accept capability tokens)
- **Validation** — `@ValidateBody`, `@ValidateQuery`, `@ValidateParams`
- **Idempotency** — `@Idempotent(options?)`, appended LAST in a route's middleware (after guards,
  declarative authorization and validation) except for `@UseMiddleware` entries declared with
  `position: 'after-idempotency'`, which follow it, so a refused or invalid request consumes no key;
  it requires a `CAPABILITIES.IDEMPOTENCY` provider — see `@setu-ts/idempotency-plugin`
- **Views** — `@Render(Component)` (renders through a `CAPABILITIES.VIEW` provider — see
  `@setu-ts/view-plugin`)
- **Response shaping** — `@HttpCode`, `@ResponseHeader`, `@Redirect`
- **Data decorators** — `@Transactional`, `@Cacheable`, `@CacheEvict` (see Data decorators)
- **OpenAPI** — `@ApiTags`, `@ApiOperation`, `@ApiResponse` (`@ApiOperation` forwards `operationId`,
  `summary`, `description`, `deprecated` and `excludeFromDocument` into the route schema; OpenAPI
  uses a declared id verbatim and derives one from method and path when it is absent. `@ApiTags`
  also works on a method — its tags follow the controller's `@ApiTags` and are added to that route —
  and `@ApiOperation({ tags })` adds tags after the controller's; class tags come first and
  duplicates are listed once.)
- **Extension** — `createDecorator`, `Custom`, `registerParameterResolver`
- **Discovery** — `discoverControllers`

`@ApiOperation({ deprecated: true })` marks only the OpenAPI operation deprecated; generated SDK
interface members carry `@deprecated`, while generated factory methods say "Deprecated operation."
without the tag. It does not change serving behavior or add deprecation response headers.
`@ApiOperation({ excludeFromDocument: true })` hides only that operation from the document. It stays
served, listed in `router.listRoutes()` and discoverable as an MCP tool when marked; the flag is not
access control. False and omitted flags have no effect. Either flag works as the method's only
OpenAPI metadata.

## Options

| Option            | Type            | Default | Description                                                                                                                                                                                        |
| ----------------- | --------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `controllers`     | `Constructor[]` | `[]`    | Controller classes to register explicitly.                                                                                                                                                         |
| `ingress`         | `Constructor[]` | `[]`    | Classes carrying non-HTTP ingress decorators (`@Processor`, `@Cron`, `@OnEvent`, …); registered during `onInit`. Independent of `controllers` — see Non-HTTP ingress.                              |
| `services`        | `Constructor[]` | `[]`    | Service classes to register explicitly.                                                                                                                                                            |
| `modules`         | `Constructor[]` | `[]`    | Root `@Module` classes to flatten depth-first; imported module providers register before controllers.                                                                                              |
| `autoDiscover`    | `boolean`       | `false` | Scan `controllersPath` for decorated classes; a controller needs its own `@Controller`.                                                                                                            |
| `controllersPath` | `string`        | —       | Glob path used when `autoDiscover` is `true`.                                                                                                                                                      |
| `enforceSchemas`  | `boolean`       | `true`  | Append the validation capability's middleware for each present `@ValidateXxx` target. `false` keeps schemas description-only (OpenAPI) and silences the missing-provider warning.                  |
| `enforceRoles`    | `boolean`       | `true`  | Append enforcing authorization middleware for each route carrying `@Roles`/`@Permissions`. `false` keeps the metadata description-only and silences the missing-provider warning.                  |
| `policies`        | `Constructor[]` | `[]`    | `@Policy` classes to construct (with constructor injection) and register with AuthPlugin's policy service before any controller. Refused without a `CAPABILITIES.AUTHORIZATION_POLICIES` provider. |

Discovery failures are logged as warnings and never crash the application.

## Node and Bun: the `Symbol.metadata` carrier

Node 24 and Bun 1.4 do not define `Symbol.metadata`, which TC39 decorators store their metadata
under. Importing `@setu-ts/decorator-plugin` installs it once, write-if-absent:
`Symbol.metadata ??= Symbol.for('Symbol.metadata')`. This is a deliberate global mutation at module
load; on Deno, which defines the symbol, it does nothing. Import the package before any module that
defines a decorated class — an `import { Controller } from '@setu-ts/decorator-plugin'` in that
module already guarantees it. A class evaluated first, or a bundle that dropped the import as
side-effect-free, fails at definition with `DecoratorMetadataUnavailableError`, whose message names
both remedies.

## Security

`@Roles` and `@Permissions` are **enforced by default**: each decorated route's chain gets
middleware that resolves `CAPABILITIES.AUTHORIZATION` per request and answers `401` without a
principal and `403` when the check fails — the same statuses and bodies the equivalent
`@UseGuards(requireRole(...))` spelling produces. A route carrying both decorators requires any of
the roles AND any of the permissions; method-level declarations override class-level ones.

Without an authorization provider, a restricted route answers `401` to anonymous callers and `501`
to authenticated callers. The plugin warns once per affected route. Register a provider under
`CAPABILITIES.AUTHORIZATION` or set `enforceRoles: false`.

`@Public` contributes `security: []` to the OpenAPI document only when the route has no enforced
`@Roles`/`@Permissions` restriction. It does **not** exempt a route from a guard or from that
enforcement; a restricted route keeps its derived OpenAPI security requirement.

## Authorization policies

`@Policy(name)` marks a class as an authorization policy and `@Ability()` marks each ability method;
a method named `before` is the policy's `before` hook. List the class in `policies`, and require an
ability on a route with `@RequirePolicy(policy, ability, target?)` — the target is a value or an
extractor called per request:

```typescript
import type { IPrincipal } from '@setu-ts/common';
import {
  Ability,
  Controller,
  DecoratorPlugin,
  Patch,
  Policy,
  RequirePolicy,
} from '@setu-ts/decorator-plugin';

interface Post {
  readonly id: string;
  readonly authorId: string;
}

@Policy('post')
class PostPolicy {
  @Ability()
  update(principal: IPrincipal, post: Post | undefined): boolean {
    return post?.authorId === principal.id;
  }
}

@Controller('/posts')
class PostController {
  @Patch('/:id')
  @RequirePolicy(PostPolicy, 'update', (ctx) => ({ id: ctx.params.id ?? '', authorId: 'ann' }))
  update(): { readonly saved: boolean } {
    return { saved: true };
  }
}

export const decorators = DecoratorPlugin({
  policies: [PostPolicy],
  controllers: [PostController],
});
```

The policy service comes from `AuthPlugin` (`@setu-ts/auth-plugin`), which must be registered:
`register()` fails, naming the route, when it is missing or when a `@RequirePolicy` names a policy
or ability that is not registered. `@RequirePolicy` also accepts a `definePolicy` definition, may be
repeated (every one must allow, top to bottom), and runs after guards and `@Roles`/`@Permissions`
but before validation — so an extractor reading the body sees the unvalidated body. Refusals are
`401` (anonymous) and `403` (signed in), the same bodies as AuthPlugin's `requirePolicy` guard;
`enforceRoles` does not affect `@RequirePolicy`. See
[Authorization](https://github.com/setu-ts/setu-ts/blob/main/docs/authorization.md).

## Scoped roles

`@ScopedRoles(roles, scope?)` (any-of) and `@ScopedPermissions(permissions, scope?)` (all-of)
require a catalogue role or permission **in the request's scope** — the class form of AuthPlugin's
`requireScopedRole` / `requireScopedPermission`. The scope defaults to the resolved request tenant;
pass a `ScopeSource` from `@setu-ts/common` to read it elsewhere:

```typescript
import { scopeFromParam } from '@setu-ts/common';
import {
  Controller,
  DecoratorPlugin,
  Get,
  Post,
  ScopedPermissions,
  ScopedRoles,
} from '@setu-ts/decorator-plugin';

@Controller('/invoices')
@ScopedRoles(['viewer'])
class InvoiceController {
  @Get('/')
  list(): string[] {
    return [];
  }

  // A method decorator overrides the class default.
  @Post('/:id/approve')
  @ScopedPermissions(['invoices:approve'])
  approve(): { readonly approved: boolean } {
    return { approved: true };
  }

  @Get('/orgs/:orgId')
  @ScopedRoles(['org-admin'], scopeFromParam('orgId', 'organisation'))
  forOrg(): string[] {
    return [];
  }
}

export const decorators = DecoratorPlugin({ controllers: [InvoiceController] });
```

They need `AuthPlugin({ rbac, scopedRbac })`: `register()` fails, naming the route, when no policy
service is registered or a name is outside the catalogue (a role a tenant defines at runtime is
checked through the permissions it bundles). They run after `@Roles`/`@Permissions` and
`@RequirePolicy`, answer `401`/`403` with the same bodies as the guards, and are not governed by
`enforceRoles`. See
[Scoped Roles](https://github.com/setu-ts/setu-ts/blob/main/docs/authorization.md#scoped-roles).

## Named routes, gateway events, gRPC and retries

Use `@RouteName('users.show')` on a method with one HTTP binding. `@Version('v1')` declares a
version and the kernel chooses whether it goes into the URI, a header or an Accept parameter.

Use `@MaxBodyBytes(20 * 1024 * 1024)` on a method that takes a larger body than the application
allows, such as an upload. It takes the place of the application's limits for that route. Anybody
who can reach the route can send that much before sign-in is checked, so keep it small.

Use bare `@OnMessage` for a gateway's fallback and `@OnMessage('chat.send')` for a named text event.
Startup requires one handler per name and at most one fallback. A named handler's return value is
the acknowledgement when the sender gave an id. With named handlers configured, a malformed id drops
the frame. Binary frames go to the fallback when present.

Register a class decorated with `@GrpcService(definition)` in the plugin's `ingress` array. Mark
methods with `@GrpcMethod()` or supply the descriptor's local method name. gRPC methods and their
service class refuse HTTP auth decorators. If the class also serves HTTP, put those decorators on
the HTTP methods.

`@Retryable()` uses the resilience provider's default retry policy. `@Retryable({ limit: 3 })`
overrides a field of that policy. Include `limit` and `delayMs` when there is no default and supply
a registered resilience provider. The decorator supplies no caller cancellation signal. A pending
retry sleep can outlive app shutdown, up to the scheduled delay. Subsequent attempts remain bounded
by the policy limit. For cancellable work use `IResilienceService.wrap` with an abort-aware
operation and a caller signal.

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `Ability`                     | function  |
| `ApiOperation`                | function  |
| `ApiResponse`                 | function  |
| `ApiTags`                     | function  |
| `Body`                        | function  |
| `Cacheable`                   | function  |
| `CacheEvict`                  | function  |
| `clearParameterResolvers`     | function  |
| `CommandHandler`              | function  |
| `Controller`                  | function  |
| `Cookie`                      | function  |
| `createDecorator`             | function  |
| `Cron`                        | function  |
| `Ctx`                         | function  |
| `CurrentUser`                 | function  |
| `Custom`                      | function  |
| `DecoratorPlugin`             | function  |
| `Delay`                       | function  |
| `discoverControllers`         | function  |
| `Every`                       | function  |
| `Gateway`                     | function  |
| `getParameterResolver`        | function  |
| `GrpcMethod`                  | function  |
| `GrpcService`                 | function  |
| `Header`                      | function  |
| `HttpCode`                    | function  |
| `Idempotent`                  | function  |
| `Inject`                      | function  |
| `Injectable`                  | function  |
| `MaxBodyBytes`                | function  |
| `McpTool`                     | function  |
| `Module`                      | function  |
| `OnEvent`                     | function  |
| `OnJobEvent`                  | function  |
| `OnMessage`                   | function  |
| `Optional`                    | function  |
| `Param`                       | function  |
| `Params`                      | function  |
| `parseCookies`                | function  |
| `Permissions`                 | function  |
| `Policy`                      | function  |
| `Processor`                   | function  |
| `Public`                      | function  |
| `Query`                       | function  |
| `QueryHandler`                | function  |
| `Redirect`                    | function  |
| `registerParameterResolver`   | function  |
| `Render`                      | function  |
| `RequirePolicy`               | function  |
| `resolveParameter`            | function  |
| `resolveParameters`           | function  |
| `Respond`                     | function  |
| `ResponseHeader`              | function  |
| `Retryable`                   | function  |
| `Roles`                       | function  |
| `RouteName`                   | function  |
| `ScopedPermissions`           | function  |
| `ScopedRoles`                 | function  |
| `Service`                     | function  |
| `Subscribe`                   | function  |
| `SubscribeBatch`              | function  |
| `Subscription`                | function  |
| `Transactional`               | function  |
| `UseFilters`                  | function  |
| `UseGuards`                   | function  |
| `UseIngressBehaviors`         | function  |
| `UseInterceptors`             | function  |
| `UseMiddleware`               | function  |
| `UsePipelineBehaviors`        | function  |
| `ValidateBody`                | function  |
| `ValidateParams`              | function  |
| `ValidateQuery`               | function  |
| `Version`                     | function  |
| `DecoratedMethodUnboundError` | class     |
| `MetadataStore`               | class     |
| `Delete`                      | const     |
| `Get`                         | const     |
| `Head`                        | const     |
| `metadataStore`               | const     |
| `OnClose`                     | const     |
| `OnOpen`                      | const     |
| `Options`                     | const     |
| `Patch`                       | const     |
| `Post`                        | const     |
| `Put`                         | const     |
| `AbilityOptions`              | interface |
| `ApiOperationConfig`          | interface |
| `ApiResponseConfig`           | interface |
| `CacheableOptions`            | interface |
| `CacheEvictAllEntriesOptions` | interface |
| `CacheEvictByKeyOptions`      | interface |
| `DecoratorPluginOptions`      | interface |
| `DiscoveryOptions`            | interface |
| `DiscoveryResult`             | interface |
| `InjectableOptions`           | interface |
| `ModuleOptions`               | interface |
| `OptionalToken`               | interface |
| `ParameterMetadata`           | interface |
| `ParamSource`                 | interface |
| `TransactionalOptions`        | interface |
| `UseMiddlewareOptions`        | interface |
| `CacheableMethodDecorator`    | type      |
| `CacheEvictMethodDecorator`   | type      |
| `CacheEvictOptions`           | type      |
| `CustomParameterResolver`     | type      |
| `HttpMethodDecorator`         | type      |
| `InjectToken`                 | type      |
| `InterceptingMethodDecorator` | type      |
| `MiddlewareLike`              | type      |
| `ModuleImporter`              | type      |
| `OnJobEventType`              | type      |
| `ParameterType`               | type      |
| `PolicyClassAbility`          | type      |
| `PolicyClassTarget`           | type      |
| `RenderDecorator`             | type      |
| `SetuClassDecorator`          | type      |
| `SetuClassOrMethodDecorator`  | type      |
| `SetuMethodDecorator`         | type      |
| `SourceValues`                | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#api-reference-setu-tsdecorator-plugin).
