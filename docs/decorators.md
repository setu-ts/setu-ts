# Decorators Guide

The Setu-TS framework provides optional decorator support for a decorator-based development
experience. Decorators are **optional** - all capabilities can be accessed programmatically.

## Overview

Decorators in Setu-TS are **metadata-only**. They do not automatically register routes or services.
The `DecoratorPlugin` reads the metadata and translates it into framework capabilities.

### Key Differences from a Decorator-First Framework

- **No reflection metadata**: Setu-TS does not use `reflect-metadata`. You must provide explicit
  injection tokens.
- **No emitted design metadata**: Constructor parameter types are not automatically available. Use
  `@Inject(Token)` for disambiguation.
- **Plugin-required**: the metadata decorators are inert without `DecoratorPlugin` registration; the
  four data decorators (`@Transactional`, `@Cacheable`, `@CacheEvict`, `@Retryable`) are not — on an
  instance the plugin never built or bound they reject with `DecoratedMethodUnboundError`.
- **No framework-shaped guard or interceptor contract**: Setu-TS has no
  `ExecutionContext`/`CanActivate`/`NestInterceptor` interfaces. Guards, interceptors and route
  middleware are bare [`MiddlewareFunction`](../packages/common/src/http.ts)s — or `IMiddleware`
  classes or capability tokens — attached with `@UseGuards` / `@UseInterceptors` / `@UseMiddleware`
  (or registered programmatically via `app.middleware.add`). Prose below explains the differences;
  the copyable Setu-TS blocks never import those names.

## Inheritance

List a subclass to use its base decorators. Base guards run before subclass guards, and a refusal
stops the chain. Middleware, interceptors, filters and ingress behaviors also run base first.

The nearest controller path, version, role and permission declarations win field by field. Roles and
permissions on a method, inherited or not, win over those on a class. Tags are combined without
duplicates. On a method, a new HTTP verb declaration replaces the inherited bindings. An undecorated
override keeps the route and runs the subclass method. A new primary ingress declaration replaces
the inherited primary bindings for that method. Schema fields, OpenAPI fields and response headers
can be overridden individually, responses by status. `@Redirect` and `@HttpCode` replace each other.

Service scope and policy abilities are inherited. A subclass with no constructor parameters can
inherit its base's injection list and optional indices, unless a class in between has required
constructor parameters of its own. Give such a subclass its own `@Inject` list; without one, its
arguments are `undefined`. A subclass whose own constructor takes no arguments declares `@Inject()`
to leave out the inherited list. Service tokens and `@Module` declarations stay with the declaring
class. Discovery requires `@Controller` on the class itself.

## Setup

### Install Dependencies

```bash
npm install @setu-ts/decorator-plugin @setu-ts/di-plugin
```

### Enable Decorators

Nothing to enable. Setu-TS uses **TC39 standard decorators**, which Deno, Bun and every current
bundler parse with no `compilerOptions` entry at all — so a project's `deno.json` needs no decorator
setting, and adding one asserts a setting nothing in the project reads. Declaring a compiler option
does not disturb Deno's other defaults (measured on Deno 2.9.6), so the rest of an existing
`compilerOptions` block can stay exactly as it is.

The one exception is Node, where V8 has not shipped decorators: run the project through a transform
(`setu new --runtime node` emits `tsx`, which handles them) rather than through `node`'s built-in
type stripping. See [Runtime & Deployment](runtime-deployment.md).

> The legacy `experimentalDecorators` option is **not** used and must not be set. It is deprecated
> in Deno, and the surface it enabled — parameter decorators — has no place in the standard proposal
> at all.

### Register Plugins

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DiPlugin } from '@setu-ts/di-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';

const app = createApplication();

app.register(RuntimePlugin());
app.register(DiPlugin()); // Optional: adds a container, so `scope` is honored
app.register(DecoratorPlugin()); // Required for decorator processing
```

The container falls back to the kernel's service registry for a token it has no provider for, so a
class can inject a framework capability such as `CAPABILITIES.CACHE` or `CAPABILITIES.LOGGER`, which
live in the registry rather than the container. `DiPlugin({ autoRegister: false })` turns the
fallback off.

<!-- version:history -->

On `0.8.0` and earlier the default was `false`, so pass `autoRegister: true` there.

Register `DecoratorPlugin` to activate metadata decorators and bind decorated instances. The four
data decorators (`@Transactional`, `@Cacheable`, `@CacheEvict`, and `@Retryable`) reject with
`DecoratedMethodUnboundError` on an instance the plugin never built or bound.

With `DiPlugin` registered first, the container constructs injectable services and honors their
scope. Without a container, services are constructed once and registered in the kernel's
`ServiceRegistry`. Scoped services, policies, and module factories require the container.

`setu new app --template rest --style class-based` scaffolds both together, which is the only
combination the CLI writes: the default templates install neither plugin, and the independent `--di`
flag has been removed. `--style` is its own axis on the styleable templates (`rest` and
`microservice`), and `--template class-based` is a byte-identical alias of
`--template rest --style class-based`. An older project may hold `DecoratorPlugin` alone, and it
keeps working — that is the container-less path described above. See the
[CLI Guide](./cli-scaffolding.md#pick-a-style).

## Non-HTTP ingress

The same explicit class list can register queue processors, scheduled jobs, domain-event and broker
subscriptions, WebSocket gateways, and CQRS handlers. Put those classes in `ingress`; registration
happens during `onInit`, after the corresponding provider plugin has registered its capability. A
declared handler with no provider fails startup with the class, method, and missing plugin named.

```typescript
import type {
  CqrsCommand,
  CqrsQuery,
  IDomainEvent,
  IJob,
  IWebSocketConnection,
} from '@setu-ts/common';
import {
  CommandHandler,
  Cron,
  Delay,
  Every,
  Gateway,
  OnEvent,
  OnMessage,
  Processor,
  QueryHandler,
  Subscribe,
} from '@setu-ts/decorator-plugin';

class BackgroundWork {
  @Processor('email')
  process(_job: IJob): void {}

  @Cron('0 2 * * *')
  nightly(): void {}

  @Every(60_000)
  poll(): void {}

  @Delay(5_000)
  warmUp(): void {}

  @OnEvent('user.created')
  created(_event: IDomainEvent): void {}

  @Subscribe('user.created')
  replicated(_message: unknown): void {}

  @CommandHandler('create-user')
  command(_command: CqrsCommand): void {}

  @QueryHandler('find-user')
  query(_query: CqrsQuery): void {}
}

@Gateway('/ws/updates')
class UpdatesGateway {
  @OnMessage
  message(_connection: IWebSocketConnection, _data: string | Uint8Array): void {}
}
```

`@Gateway('/ws', { guards: [guard] })` is what authorizes a WebSocket handshake. `@Roles`,
`@Permissions`, `@RequirePolicy`, the scoped variants and `@Public` on a gateway's WebSocket handler
methods always fail startup. For class-level HTTP authorization on a gateway, list either the
gateway class or the declaring class in `controllers` with HTTP routes and configure handshake
guards on the gateway. A gRPC class refuses HTTP authorization decorators. Class-level `@UseGuards`
and `@UseMiddleware` are refused on a gateway class — the declaration would guard the HTTP routes
only, never the handshake, so put the same decorator on each HTTP route method instead and guard the
upgrade with `@Gateway(path, { guards })` — and on a gRPC class. On a class listed in `controllers`
with HTTP routes whose ingress is queue, scheduler, event, messaging or CQRS they are accepted. A
listed class with no HTTP routes is refused too: the declaration would guard nothing. For an
inherited declaration, list either the ingress class or the declaring class in `controllers` with
HTTP routes. An accepted class-level declaration guards the HTTP routes only; the handshake is
guarded by `@Gateway(path, { guards })`.

Register the provider plugins that a class uses (`QueuePlugin`, `SchedulerPlugin`, `EventsPlugin`,
`MessagingPlugin`, `WebSocketPlugin`, or `CqrsPlugin`) alongside the decorator plugin:
`DecoratorPlugin({ ingress: [BackgroundWork, UpdatesGateway] })`. `@UseIngressBehaviors(...)` wraps
queue, scheduler, `@Subscribe`/`@SubscribeBatch`, and WebSocket handlers; `@UseIngressBehaviors` on
a `@Respond` or `@Subscription` method refuses `start()`, and `@UsePipelineBehaviors(...)` wraps
only command and query handlers. The decorators are deliberately separate because the two public
behavior contracts take different contexts. Domain events receive no ingress-behavior wrapper. A
`@UseIngressBehaviors(...)` entry may also be a behaviour FACTORY — a `RegistryFactory` producing an
`IIngressBehavior`, such as `idempotentIngress({ topics })` from the idempotency plugin — resolved
once per method at registration against the service registry; a factory that throws refuses
`start()` naming the class and method. A factory whose result has no `handle` method also refuses
`start()`, with a `TypeError`. An object without a `handle` method is refused when the decorator is
called.

## Controllers

### Basic Controller

```typescript
import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Param,
  Params,
  Post,
  Query,
} from '@setu-ts/decorator-plugin';

@Injectable({ token: 'user-service' })
export class UserService {
  findAll() {
    return [{ id: '1', name: 'Alice' }];
  }

  findById(id: string) {
    return { id, name: `user-${id}` };
  }

  create(dto: { name: string }) {
    return { id: '2', ...dto };
  }
}

@Controller('/users')
@Inject('user-service')
export class UserController {
  constructor(private readonly userService: UserService) {}

  @Get()
  findAll() {
    return this.userService.findAll();
  }

  @Get('/:id')
  @Params(Param('id'))
  findOne(id: string) {
    return this.userService.findById(id);
  }

  @Post()
  @Params(Body())
  create(dto: { name: string }) {
    return this.userService.create(dto);
  }
}
```

Register the controller and service with the `DecoratorPlugin` so the metadata is translated into
routes and DI registrations:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DiPlugin } from '@setu-ts/di-plugin';
import {
  Body,
  Controller,
  DecoratorPlugin,
  Get,
  Inject,
  Injectable,
  Param,
  Params,
  Post,
} from '@setu-ts/decorator-plugin';

@Injectable({ token: 'user-service' })
class UserService {
  findById(id: string) {
    return { id, name: `user-${id}` };
  }
}

@Controller('/users')
@Inject('user-service')
class UserController {
  constructor(private readonly userService: UserService) {}

  @Get('/:id')
  @Params(Param('id'))
  findOne(id: string) {
    return this.userService.findById(id);
  }

  @Post()
  @Params(Body())
  create(dto: { name: string }) {
    return { id: '2', ...dto };
  }
}

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DiPlugin(),
    DecoratorPlugin({
      controllers: [UserController],
      services: [UserService],
    }),
  ],
});

await app.start({ port: 3000 });
```

### HTTP Method Decorators

| Decorator         | Method  | Path          |
| ----------------- | ------- | ------------- |
| `@Get(path?)`     | GET     | Optional path |
| `@Post(path?)`    | POST    | Optional path |
| `@Put(path?)`     | PUT     | Optional path |
| `@Patch(path?)`   | PATCH   | Optional path |
| `@Delete(path?)`  | DELETE  | Optional path |
| `@Head(path?)`    | HEAD    | Optional path |
| `@Options(path?)` | OPTIONS | Optional path |

Each method decorator accepts an optional path relative to the controller's base path and defaults
to `''`. Multiple HTTP decorators on the same method register one route per verb.

### Controller Options

`@Controller(path)` sets the base path. `@Version('v1')` declares an API version. With the default
URI strategy the controller below serves `GET /v1/api/users`. With the header or media-type strategy
it serves `GET /api/users` and uses the configured header or Accept parameter to select a version.
Add `@RouteName('users.list')` to a method with one HTTP binding to build links through
`app.router.urlFor('users.list')`.

```typescript
import { Controller, Get, Version } from '@setu-ts/decorator-plugin';

@Controller('/api/users')
@Version('v1')
export class UserController {
  @Get()
  list() {
    return [];
  }
}
```

### Named gateway events, gRPC and retries

A gateway can have one bare `@OnMessage` fallback and one `@OnMessage('event')` handler per event
name. A named handler's return value becomes an acknowledgement when the text frame includes a valid
request id. See
[the WebSocket guide](../packages/websocket-plugin/README.md#named-events-and-acknowledgements).

Register `@GrpcService(definition)` classes in `DecoratorPlugin`'s `ingress` array alongside
`GrpcPlugin`. Use `@GrpcMethod()` to expose a method. Apply HTTP auth decorators only to individual
HTTP methods when one class serves both protocols.

An async method with `@Retryable()` uses the resilience provider's default retry policy. Supply a
partial policy to override fields. Use the provider's `wrap` method for a caller signal and forward
the attempt signal into the I/O.

## Dependency Injection

### Injectable Classes

`@Injectable` and `@Inject` are the decorator-plugin's DI decorators (the `@setu-ts/di-plugin`
package ships the container, not decorators). `@Injectable` marks a class for registration with an
optional scope and token; `@Inject` declares a constructor-parameter token.

```typescript
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import { CAPABILITIES, type ICacheStore } from '@setu-ts/common';

interface UserRepository {
  findAll(table: string): Promise<readonly { id: string; name: string }[]>;
}

@Injectable({ token: 'user-service' })
@Inject('user-repository', CAPABILITIES.CACHE)
export class UserService {
  constructor(
    private readonly repo: UserRepository,
    private readonly cache: ICacheStore,
  ) {}

  async findAll() {
    // Check cache first
    const cached = await this.cache.get<readonly { id: string; name: string }[]>('users:all');
    if (cached !== null) return cached;

    const users = await this.repo.findAll('users');
    await this.cache.set('users:all', users, 60);
    return users;
  }
}
```

**Where the instance lives depends on whether a container is present.** `DecoratorPlugin` registers
a provider on the container when `DiPlugin` is registered, and it never touches the kernel registry
in that case — so `ctx.services.get('user-service')` resolves an `@Injectable` class **only in a
project without `DiPlugin`**. With a container, reach it by injecting it
(`@Inject('user-service')`), which is the path that works under both compositions.

To give a token the type of its service, make it with `serviceToken` from `@setu-ts/common`:
`export const GREETER = serviceToken<Greeter>('acme.greeter');`. Pass it to `@Injectable({ token })`
and `@Inject(GREETER)`. Where `ctx.services.get(GREETER)` finds the service, the result is a
`Greeter` without a type argument.

### Constructor Injection

`@Inject(...)` sits on the **class** and takes one token per constructor argument, in argument order
— the Nth entry binds the Nth parameter. There is no parameter-level form: the TC39 proposal has no
parameter position, so a decorator cannot be attached to an argument at all.

Name every required constructor argument up to the first default or rest parameter. Setu-TS refuses
an incomplete list at startup. Use string tokens with either composition. To inject a token from
`createToken()`, register `DiPlugin` before `DecoratorPlugin`; `Optional(token)` accepts either
token form.

Each listed class that supplies a token needs a distinct one. The default token is the class name.
Set a token with `@Injectable({ token })` to resolve a collision. Without a container, list a
service before any service that injects it. Break cycles in either composition.

```typescript
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import { CAPABILITIES, type ICacheStore } from '@setu-ts/common';

@Injectable()
@Inject(CAPABILITIES.CACHE)
export class UserRepository {
  constructor(private readonly cache: ICacheStore) {}
}
```

Because the list is positional, reordering the constructor without reordering the tokens misinjects
every argument — the list and the signature are one declaration and move together.

### Optional Dependencies

`Optional(token)` wraps an entry **inside** the `@Inject(...)` list, in the position of the argument
it describes: when the token has no provider, that argument receives `undefined` instead of failing
construction. A token is still required.

```typescript
import { Inject, Injectable, Optional } from '@setu-ts/decorator-plugin';
import { CAPABILITIES, type ICacheStore } from '@setu-ts/common';

@Injectable()
@Inject(Optional(CAPABILITIES.CACHE))
export class MyService {
  constructor(private readonly cache?: ICacheStore) {}
}
```

### Scoped Injection

`@Injectable` accepts a `scope` option using the `ServiceScope` string literal union
(`'singleton' | 'scoped' | 'transient'`) from `@setu-ts/common`. There is no `Scope` enum.

```typescript
import { Injectable } from '@setu-ts/decorator-plugin';

@Injectable({ scope: 'scoped' })
export class PerScopeService {}
```

**Scopes:**

- `'singleton'` (default): one instance for the application lifetime
- `'scoped'`: one instance per scope — each request gets its own scope from
  `container.forRequest(ctx)`, created on first use and disposed when the request finishes
- `'transient'`: a new instance per resolution

**Lifetimes are checked at boot.** The container validates its whole graph when the application
starts: a `'singleton'` that reaches a `'scoped'` service — directly or through `'transient'`
services — fails the boot with `ContainerValidationError`, instead of silently keeping the first
scope's instance for the life of the application. Resolving a `'scoped'` service outside a scope
throws `ScopeRequiredError`.

A handler written without decorators reaches the request's scope through the container:

```typescript
import { CAPABILITIES, type IContainer } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';

const app = createApplication();

app.router.get('/reports', (ctx) => {
  const scope = ctx.services.get<IContainer>(CAPABILITIES.DI_CONTAINER).forRequest(ctx);
  const reports = scope.resolve<{ readonly rows: string[] }>('per-scope');
  return ctx.response.json({ rows: reports.rows.length });
});
```

**A decorated controller takes scoped services as handler parameters.** `registerController` builds
a controller **once**, during route registration, before any request exists, so it is a singleton
and its constructor cannot take a `'scoped'` service — the boot refuses that graph, and the error
names the fix. Declare the service as a handler parameter with `Service(token)`, which resolves it
from the request's scope on every call:

```typescript
import { Controller, Get, Injectable, Params, Service } from '@setu-ts/decorator-plugin';

@Injectable({ scope: 'scoped', token: 'per-scope' })
export class ScopedReportService {
  readonly rows: string[] = [];
}

@Controller('/reports')
export class ReportController {
  // NOT `constructor(private readonly reports: ScopedReportService)` — a
  // controller is a singleton, and boot validation refuses that dependency.
  @Get()
  @Params(Service<ScopedReportService>('per-scope'))
  today(reports: ScopedReportService) {
    return { rows: reports.rows.length };
  }
}
```

[`apps/di-decorators`](https://github.com/setu-ts/setu-ts/tree/main/apps/di-decorators) serves a
`/lifetimes` route that demonstrates the difference between the three lifetimes across two requests.

## Request Data Access

### Body

```typescript
import { Body, Controller, Params, Post, ValidateBody } from '@setu-ts/decorator-plugin';

interface CreateUserDto {
  name: string;
}

@Controller('/users')
export class UserController {
  @Post()
  @Params(Body())
  async create(dto: CreateUserDto) {
    // dto is the parsed JSON body; validated when a schema is attached
    // with @ValidateBody and the ValidationPlugin is registered.
    return dto;
  }
}
```

### Query Parameters

`Query('name')` resolves to `string | undefined` by default. Use a default value or handle a missing
value in the method. For validated values, declare the expected output type such as
`Query<number>('page')`.

```typescript
import { Controller, Get, Params, Query } from '@setu-ts/decorator-plugin';

@Controller('/users')
export class UserController {
  @Get()
  @Params(Query('page'), Query('limit'))
  async findAll(page: string = '1', limit: string = '10') {
    return { page: parseInt(page), limit: parseInt(limit) };
  }
}
```

### Path Parameters

Use the name of a parameter in the matched path. A name missing from the path resolves to
`undefined`.

```typescript
import { Controller, Get, Param, Params } from '@setu-ts/decorator-plugin';

@Controller('/users')
export class UserController {
  @Get('/:id')
  @Params(Param('id'))
  async findOne(id: string) {
    return { id };
  }
}
```

### Headers

```typescript
import { Controller, Get, Header, Params } from '@setu-ts/decorator-plugin';

@Controller('/users')
export class UserController {
  @Get()
  @Params(Header('Authorization'))
  async list(auth: string | undefined) {
    // "Bearer <token>" or "Basic <credentials>"; undefined when the header is absent.
    return { hasAuth: auth !== undefined };
  }
}
```

### Cookies

```typescript
import { Controller, Cookie, Get, Params } from '@setu-ts/decorator-plugin';

@Controller('/users')
export class UserController {
  @Get()
  @Params(Cookie('session'))
  async list(session: string | undefined) {
    return { signedIn: session !== undefined };
  }
}
```

### The Authenticated Principal

`CurrentUser()` binds `ctx.request.user` (populated by authentication middleware). To read the full
request context, declare `Ctx()` — it resolves the live `IRequestContext`, so a handler can compute
a status code, add a header, or stream. (For a status or header that is FIXED for the route, prefer
the declarative form in [Response Shaping](#response-shaping).) For anything else, register a
resolver and bind it with `Custom()` (see [Custom Decorators](#custom-decorators)).

```typescript
import { Controller, CurrentUser, Get, Params } from '@setu-ts/decorator-plugin';
import type { IPrincipal } from '@setu-ts/common';

@Controller('/me')
export class MeController {
  @Get()
  @Params(CurrentUser())
  async info(user: IPrincipal) {
    return { user };
  }
}
```

## Response Shaping

A decorated handler that returns a plain value is answered with `ctx.response.json(result)`. One
that returns nothing answers an empty body, unless it has already answered through `ctx.response` or
the route declares a schema for a successful response. Left undecorated that is the DEFAULT — `200`,
JSON, no headers — and the three method decorators below change it, each writing to the response
builder before the handler runs. So a handler can state something fixed about its response in its
declaration, without accepting a request context it has no other use for.

For bytes or a stream, take the context with `@Params(Ctx())`. Return `ctx.response.send(bytes)`
with a `Uint8Array` or `ctx.response.stream(body)` with a `ReadableStream<Uint8Array>`. Returning a
web `Response`, `ArrayBuffer`, array-buffer view, `Blob`, `ReadableStream`, or a Node stream
directly logs `UnsupportedReturnValueError` and answers `500`, including on a rendered route.

| Decorator                      | What it sets                                     |
| ------------------------------ | ------------------------------------------------ |
| `@HttpCode(status)`            | The success status for a plain return            |
| `@ResponseHeader(name, value)` | One response header (repeatable, distinct names) |
| `@Redirect(url, status?)`      | The status and `Location`; `302` by default      |

```typescript
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Params,
  Post,
  Redirect,
  ResponseHeader,
} from '@setu-ts/decorator-plugin';

@Controller('/orders')
export class OrderController {
  @Post()
  @HttpCode(201)
  @Params(Body())
  create(order: { sku: string }) {
    return { id: 'o-1', sku: order.sku };
  }

  @Get('/latest')
  @ResponseHeader('Cache-Control', 'no-store')
  @ResponseHeader('X-Report-Version', '3')
  latest() {
    return { sku: 'a-1' };
  }

  @Get('/v1')
  @Redirect('/orders', 301)
  legacy() {
    return { moved: true };
  }
}
```

**Which to reach for.** Use these three when the value is fixed for the route. Use `Ctx()` when it
is computed per request — a status that depends on whether a record already existed, a header
carrying a per-request value, or a multi-valued header such as `Set-Cookie`, which needs
`ctx.response.appendHeader(...)`. `Ctx()` is not deprecated by these and is not replaced by them.

Three rules are worth knowing before you use them.

**A returned `HandlerResult` wins.** The declared shaping is written to the response builder
_before_ the handler method runs, so a handler that returns `ctx.response.status(202).json(...)`
answers `202` even under `@HttpCode(201)` — the explicit runtime value is the more specific
statement. The same ordering is why `@Render` composes: the rendered HTML is written onto a builder
that already carries the status.

**`@Redirect` does not skip the handler.** A decorator cannot decline to call the method, so the
handler still runs and a plain return is still serialised alongside the `Location` header. That is
the point of the declarative form: the handler's work is the side effect. A handler that wants to
decide per request should call `ctx.response.redirect(url)` itself through `Ctx()`, which terminates
the response. `@ResponseHeader('Location')` on an override of an inherited `@Redirect` is refused,
because the inherited redirect still writes `Location`; declare `@HttpCode` and the header together
on the override instead.

**Every argument is checked at startup, never per request.** `@HttpCode` takes an integer in
`[200, 599]`; `@Redirect` takes one in `[300, 399]` and a non-blank target with no control character
(any other target is sent percent-encoded, so `@Redirect('/中')` sends `/%E4%B8%AD`); a header name
and value must be ones the runtime accepts; the same header name may not be declared twice; and one
handler may not carry both `@HttpCode` and `@Redirect`, because both set the status. Each refusal
names the controller, the method and the offending value. The alternative is worse than a startup
failure: an out-of-range status throws inside the HTTP adapter _after_ the middleware pipeline has
finished, where no error handler can answer it, and an invalid header pair throws while the response
headers are written, so every request to that route would answer `500`.

`@HttpCode(204)` (and `205`, and `304`) serves a bodiless response — the runtime drops a body
written at a null-body status — which is exactly what a `DELETE` handler wants.

**The document learns the status too.** `@setu-ts/openapi-plugin` derives an operation's success
status from what the handler declared, so a `@HttpCode(201)` route is documented under `201` and its
generated client types the success body under the right key. That derivation is on by default and is
described under `deriveResponseStatus` in [`PUBLIC_API.md`](../PUBLIC_API.md). `@ResponseHeader` is
deliberately _not_ derived: an OpenAPI response-header entry needs a schema and a description the
declaration does not carry.

## Validation

`@ValidateBody`, `@ValidateQuery`, and `@ValidateParams` attach a Zod-compatible schema to a route.
With the `ValidationPlugin` registered, `DecoratorPlugin` enforces it: an invalid request is
answered `400` before the handler runs, and `@Params(Body())` / `@Params(Query())` then receive the
**parsed** value, with the schema's defaults and coercions applied. Without a validation provider
the schema is not enforced, and `register()` logs a warning naming each such route.
`DecoratorPlugin({ enforceSchemas: false })` turns enforcement off deliberately.

```typescript
import {
  Body,
  Controller,
  Get,
  Params,
  Post,
  Query,
  ValidateBody,
  ValidateQuery,
} from '@setu-ts/decorator-plugin';

import { z } from 'zod';

// The schema must be a Zod-compatible VALUE. A plain description object such as
// `{ name: { type: 'string' } }` is not one, and every request to the route
// would answer 500.
const createUserSchema = z.object({
  name: z.string(),
  email: z.string().email(),
});

const listQuerySchema = z.object({
  page: z.coerce.number().default(1),
  limit: z.coerce.number().default(10),
});

@Controller('/users')
export class UserController {
  @Post()
  @ValidateBody(createUserSchema)
  @Params(Body())
  async create(dto: z.infer<typeof createUserSchema>) {
    // dto is already validated
    return dto;
  }

  @Get()
  @ValidateQuery(listQuerySchema)
  @Params(Query<z.infer<typeof listQuerySchema>>())
  async list(query: z.infer<typeof listQuerySchema>) {
    // GET /users?page=3 → { page: 3, limit: 10 }: the parsed query, defaults
    // and coerced numbers included.
    return query;
  }
}
```

For programmatic (non-decorator) validation, the `@setu-ts/validation-plugin` package exports
`validateBody` and `validateQuery` middleware helpers used directly in route middleware arrays.

## Guards

Setu-TS has no `CanActivate` interface or `ExecutionContext`. Guards are bare `MiddlewareFunction`s
(or `IMiddleware` classes or capability tokens, resolved once per application at `onInit`) attached
with `@UseGuards`, which may short-circuit by responding without calling `next()`. The general
middleware band — the same entries, plus the optional `position: 'after-idempotency'` argument — is
`@UseMiddleware`, documented in the package README.

```typescript
import { Controller, Get, UseGuards } from '@setu-ts/decorator-plugin';
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';

const authGuard: MiddlewareFunction = async (ctx, next) => {
  const authHeader = ctx.request.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return ctx.response.status(401).json({ error: 'Unauthorized' });
  }
  await next();
};

@Controller('/users')
export class UserController {
  @Get('/protected')
  @UseGuards(authGuard)
  async protected() {
    return { message: 'This is protected' };
  }
}
```

### Authorization Metadata

`@Roles`, `@Permissions`, and `@Public` attach authorization metadata to a route, and
`DecoratorPlugin` **enforces** `@Roles` and `@Permissions`. A restricted route answers `401` to an
unauthenticated request and `403` to a principal without the role or permission, before the handler
runs. Without an authorization provider, it answers `401` to anonymous callers and `501` to
authenticated callers. The plugin warns once per affected route when no provider is registered.
Several roles on one route mean any of them. With several permission names, `@Permissions` requires
any one and `@ScopedPermissions` requires all of them. A route with both roles and permissions
requires both checks to pass. `@Public` marks a route public for the OpenAPI document.
`DecoratorPlugin({ enforceRoles: false })` restores metadata-only behaviour.

```typescript
import { Controller, Get, Permissions, Public, Roles } from '@setu-ts/decorator-plugin';

@Controller('/admin')
export class AdminController {
  @Get('/public')
  @Public()
  async publicInfo() {
    return { info: 'public' };
  }

  @Get('/users')
  @Roles('admin')
  async listUsers() {
    return [];
  }

  @Get('/reports')
  @Permissions('reports:read')
  async reports() {
    return [];
  }
}
```

## Interceptors

Setu-TS has no `NestInterceptor` interface. Interceptors are bare `MiddlewareFunction`s (or
`IMiddleware` classes or capability tokens, resolved once per application at `onInit`) attached with
`@UseInterceptors` that wrap the handler invocation via `next()`. The general middleware band —
`@UseMiddleware`, documented in the package README — takes the same entries.

```typescript
import { Controller, Get, UseInterceptors } from '@setu-ts/decorator-plugin';
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';

const transformInterceptor: MiddlewareFunction = async (ctx, next) => {
  await next();
  const snapshot = ctx.response.snapshot();
  if (!snapshot.streaming && snapshot.body !== null) {
    const data = typeof snapshot.body === 'string' ? JSON.parse(snapshot.body) : snapshot.body;
    return ctx.response.json({ success: true, data });
  }
};

@Controller('/users')
export class UserController {
  @Get()
  @UseInterceptors(transformInterceptor)
  async list() {
    return [{ id: '1', name: 'Alice' }];
  }
}
```

## Error Handling

Setu-TS does not ship a framework-shaped `ExceptionFilter`/`ArgumentsHost` contract. Errors are
handled by a single global error-handler middleware from `@setu-ts/exceptions`, registered as the
outermost middleware so it wraps the whole pipeline. The `@UseFilters(...)` decorator attaches
per-route filter middleware (bare `MiddlewareFunction`s, `IMiddleware` classes or capability tokens)
that run after guards, authorization checks, interceptors and middleware, and before validation,
idempotency, the `@UseMiddleware` `position: 'after-idempotency'` band and the handler, but the
canonical, source-valid surface for global error handling is `errorHandler()`:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler } from '@setu-ts/exceptions';

const app = createApplication();
app.register(RuntimePlugin());

// Register the error handler as the outermost middleware (lowest priority
// number) so it catches errors thrown by any downstream middleware or route
// handler, formats them, and sends the response.
app.middleware.add(errorHandler({ format: 'rfc9457', logErrors: true }), {
  priority: 0,
  name: 'error-handler',
});
```

For per-route error handling, attach a filter middleware with `@UseFilters`:

```typescript
import { Controller, Get, UseFilters } from '@setu-ts/decorator-plugin';
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';

const routeErrorHandler: MiddlewareFunction = async (ctx, next) => {
  try {
    await next();
  } catch (_error) {
    return ctx.response.status(500).json({ error: 'route failure' });
  }
};

@Controller('/risky')
export class RiskyController {
  @Get()
  @UseFilters(routeErrorHandler)
  async risky() {
    // Errors thrown here are caught by routeErrorHandler.
    return { ok: true };
  }
}
```

## Custom Decorators

### Parameter Source

`Custom(name, metadata?)` declares a parameter resolved at request time by a resolver registered
under the same `name` via `registerParameterResolver`. Declare it inside `@Params(...)` like any
built-in source. There is no `ExecutionContext`/`switchToHttp` surface — the resolver receives the
`IRequestContext` directly:

```typescript
import {
  Controller,
  Custom,
  Get,
  Params,
  registerParameterResolver,
} from '@setu-ts/decorator-plugin';
import type { IRequestContext } from '@setu-ts/common';

// Register the resolver that reads the tenant id from the request context.
// The registered name must match the source's name.
registerParameterResolver('tenant-id', (ctx: IRequestContext) => ctx.request.tenant?.id);

// A named helper keeps call sites readable and gives the value a type.
export const TenantId = () => Custom<string | undefined>('tenant-id');

@Controller('/items')
export class ItemController {
  @Get()
  @Params(TenantId())
  async list(tenantId: string | undefined) {
    return { tenantId };
  }
}
```

### Method/Class Decorator

`createDecorator(name, metadata)` stores class/method metadata replayed at registration time against
handlers registered under `CAPABILITIES.DECORATOR_HANDLER`. A handler is called for the class that
declares the decorator, not again for a subclass.

```typescript
import { Controller, createDecorator, Get } from '@setu-ts/decorator-plugin';

interface LoggingOptions {
  level: 'info' | 'debug';
}

export const Log = (options?: LoggingOptions) =>
  createDecorator('app:log', { level: options?.level ?? 'info' });

@Controller('/items')
export class ItemController {
  @Log({ level: 'debug' })
  @Get()
  async list() {
    return [];
  }
}
```

## Metadata Store

The `MetadataStore` is a plain `Map`-backed store keyed by class reference. Decorators write to the
shared `metadataStore` singleton at class-definition time; the `DecoratorPlugin` registers that
instance under `CAPABILITIES.METADATA_STORE` so `ctx.metadata` resolves to it. It exposes readonly
`controllers`, `services`, and `routes` maps plus lookup and mutation methods — there is no
`set`/`get` key-value API.

```typescript
import { metadataStore } from '@setu-ts/decorator-plugin';

// The shared singleton the decorators write to. A `new MetadataStore()` is a
// separate, empty store.
for (const [target, routes] of metadataStore.routes) {
  console.log(target.name, routes.length, 'route(s)');
}
```

## Discovery

Discover controllers that declare `@Controller` with `discoverControllers`, which scans a directory
and imports its files:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DiPlugin } from '@setu-ts/di-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    DiPlugin(),
    DecoratorPlugin({
      autoDiscover: true,
      controllersPath: './src',
    }),
  ],
});

await app.start({ port: 3000 });
```

Discovery scans recursively from that root (skipping dot-directories and `node_modules`), so `./src`
also reaches the `@Controller` classes inside `src/modules/<name>/` — pointing it at
`./src/controllers` alone would miss every module controller.

## Limitations

### No `reflect-metadata`

Setu-TS does not emit design metadata. You must provide explicit tokens:

```typescript
import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import { CAPABILITIES, type ICacheStore } from '@setu-ts/common';

// ❌ This won't work - type information is not available
@Injectable()
class UserRepository {
  constructor(private readonly cache: ICacheStore) {}
}

// ✅ Provide explicit token
@Injectable()
@Inject(CAPABILITIES.CACHE)
class UserRepositoryOk {
  constructor(private readonly cache: ICacheStore) {}
}
```

### No Automatic Registration

Decorators only add metadata. You must:

1. Register `DecoratorPlugin` — required; nothing reads the metadata without it
2. Register controllers and services with the plugin, or use `autoDiscover: true`

`DiPlugin` is **not** on that list: injection works without a container, which resolves from the
kernel's `ServiceRegistry` instead. Register it when you want a scoped or transient lifecycle.

### No Method Overloading

TypeScript has no runtime overloads, so one method is one handler. Two verb decorators on one method
register the same handler for both verbs; when the verbs need different behaviour, use separate
methods. Paths are relative to the controller's base path:

```typescript
import { Controller, Get, Post } from '@setu-ts/decorator-plugin';

@Controller('/items')
export class ItemController {
  @Get() // GET /items
  async getItems() {
    return [];
  }

  @Post() // POST /items
  async createItem() {
    return { created: true };
  }
}
```

## Programmatic Equivalent

Every decorator has a programmatic equivalent:

| Decorator                       | Programmatic                                                |
| ------------------------------- | ----------------------------------------------------------- |
| `@Controller('/path')`          | `app.router.get('/path', handler)`                          |
| `@Injectable()`                 | `ctx.services.register('token', instance)`                  |
| `@Inject('token')`              | N/A (injection configuration)                               |
| `@UseGuards(Guard)`             | Middleware: `app.middleware.add(guardMiddleware)`           |
| `@UseInterceptors(Interceptor)` | Middleware: `app.middleware.add(interceptorMiddleware)`     |
| `@UseFilters(Filter)`           | Exception handler: `app.middleware.add(errorHandler)`       |
| `@UseMiddleware(Middleware)`    | Middleware: `app.router.get(path, { handler, middleware })` |

## Examples

### Complete REST Controller

```typescript
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Injectable,
  Param,
  Params,
  Post,
  Put,
  Query,
  Roles,
  UseGuards,
  ValidateBody,
} from '@setu-ts/decorator-plugin';
import type { IRequestContext, MiddlewareFunction } from '@setu-ts/common';
import { z } from 'zod';

const createUserSchema = z.object({
  name: z.string(),
  email: z.string().email(),
});

type CreateUserDto = z.infer<typeof createUserSchema>;

@Injectable({ token: 'user-service' })
export class UserService {
  findAll(_opts: { page: number }) {
    return [{ id: '1', name: 'Alice' }];
  }

  findById(id: string) {
    return { id, name: `user-${id}` };
  }

  create(dto: CreateUserDto) {
    return { id: '2', ...dto };
  }

  update(id: string, dto: CreateUserDto) {
    return { id, ...dto };
  }

  async delete(_id: string) {
    return { deleted: true };
  }
}

const authGuard: MiddlewareFunction = async (ctx: IRequestContext, next) => {
  const authHeader = ctx.request.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return ctx.response.status(401).json({ error: 'Unauthorized' });
  }
  await next();
};

// Register AuthPlugin with an `rbac` option to check the caller's role.
@Controller('/api/users')
@UseGuards(authGuard)
@Roles('admin')
@Inject('user-service')
export class UserController {
  constructor(private readonly userService: UserService) {}

  @Get()
  @Params(Query('page'))
  async findAll(page: string = '1') {
    return this.userService.findAll({ page: parseInt(page) });
  }

  @Get('/:id')
  @Params(Param('id'))
  async findOne(id: string) {
    return this.userService.findById(id);
  }

  @Post()
  @ValidateBody(createUserSchema)
  @Params(Body())
  async create(dto: CreateUserDto) {
    return this.userService.create(dto);
  }

  @Put('/:id')
  @Params(Param('id'), Body())
  async update(id: string, dto: CreateUserDto) {
    return this.userService.update(id, dto);
  }

  @Delete('/:id')
  @Params(Param('id'))
  async delete(id: string) {
    await this.userService.delete(id);
    return { deleted: true };
  }
}
```

## Next Steps

- [Programmatic API](./programmatic-api.md) - Complete API reference without decorators
- [Plugin Architecture](./plugin-architecture.md) - Understanding the underlying system
