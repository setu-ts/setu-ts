# @setu-ts/decorator-plugin — controllers and injection

**Add it:** `setu add decorator`; register `DecoratorPlugin({ controllers })` in `setu.config.ts`.
Provides `CAPABILITIES.METADATA_STORE`.

## Inject config

```ts
import { CAPABILITIES, type IConfig } from "@setu-ts/common";
import { Controller, DecoratorPlugin, Get, Inject, Param, Params } from "@setu-ts/decorator-plugin";

@Controller("/orders")
@Inject(CAPABILITIES.CONFIG)
class OrdersController {
  constructor(private readonly config: IConfig) {}

  @Get("/:id")
  @Params(Param("id"))
  find(id: string) {
    return { id, currency: this.config.get("CURRENCY") };
  }
}

app.register(DecoratorPlugin({ controllers: [OrdersController] }));
```

Provide `CAPABILITIES.CONFIG`.

## Behaviour

- `@RouteName` on one binding; `@GrpcService` classes in `ingress` with `@GrpcMethod()`; one
  `@OnMessage(name)` per event, bare fallback.
- `@Retryable()` uses the default policy unless given overrides; no caller signal.
- `@Params(...)` supplies one source per method argument; constructor injection uses class-level
  `@Inject(...)`; singletons take scoped services via `@Params(Service(token))`.
- Plain returns serialize as JSON; `Ctx()` supplies the response writer, overriding shaping.
- `enforceSchemas` and `enforceRoles` default true: missing validation warns; no authz plugin yields
  501 on protected routes.
- Register `McpPlugin({})` from @setu-ts/mcp-plugin for `@McpTool` discovery. Declare security or
  `@Public()`.
- `Gateway` guards vet handshakes. Gateway class-level HTTP auth: listed, with routes+guards; never
  gRPC. Class-level `UseGuards`/`UseMiddleware`: listed, routed queue/scheduler/event/messaging/CQRS
  classes or gateways with routes+guards, never gRPC; inherited ones name the declaring class.

## Other options

- `Body`, `Query`, `Header`, `Cookie`, `CurrentUser`, `Ctx`: `Params` argument sources.
- `services` lists injectable classes; `modules` expands `Module` definitions; `ingress` lists
  non-HTTP handlers (HTTP + non-HTTP classes need both lists).
- `UseGuards`, `UseInterceptors`, `UseFilters`, `UseMiddleware` add route middleware: functions,
  `IMiddleware` classes or capability tokens; `UseMiddleware` takes optional
  `{ position: 'after-idempotency' }`. `HttpCode`, `ResponseHeader`, `Redirect` shape responses.
- `Transactional`/`Cacheable`/`CacheEvict`/`Retryable` work on plugin-built instances; other calls
  reject with `DecoratedMethodUnboundError`.
- `autoDiscover` scans `controllersPath`; `policies` register before controllers.
