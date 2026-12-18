# @setu-ts/decorator-plugin — class controllers and injection

**Add it:** `setu add decorator`; register `DecoratorPlugin({ controllers })` in `setu.config.ts`.

## Inject configuration

```ts
import { CAPABILITIES, type IConfig } from "@setu-ts/common";
import { Controller, DecoratorPlugin, Get, Inject, Param, Params } from "@setu-ts/decorator-plugin";

@Controller("/orders")
@Inject(CAPABILITIES.CONFIG)
export class OrdersController {
  constructor(private readonly config: IConfig) {}

  @Get("/:id")
  @Params(Param("id"))
  find(id: string) {
    return { id, currency: this.config.get("CURRENCY", { default: "INR" }) };
  }
}

app.register(DecoratorPlugin({ controllers: [OrdersController] }));
```

Provide `CAPABILITIES.CONFIG`.

## Behaviour

- Use `@RouteName` on one binding. Register `@GrpcService` classes in `ingress`, RPCs with
  `@GrpcMethod()`; one `@OnMessage(name)` per event, bare `@OnMessage` as fallback.
- `@Retryable()` uses the default policy unless given overrides. It supplies no caller signal.
- `@Params(...)` supplies one source per method argument; constructor injection uses class-level
  `@Inject(...)`. Singleton controllers take scoped services via `@Params(Service(token))`.
- Plain returns serialize as JSON; `Ctx()` supplies the response writer, overriding shaping.
- `enforceSchemas` defaults true; missing request validation warns.
- `enforceRoles` defaults true; missing authorization yields 501 on protected routes.
- Register `McpPlugin({})` from @setu-ts/mcp-plugin to discover `@McpTool` methods; names default to
  operationId then method, descriptions to the operation's description. Declare security or
  `@Public()`.
- `Gateway` guards vet handshakes; HTTP auth decorators fail on gateway methods.

## Other options

- `Body`, `Query`, `Header`, `Cookie`, `CurrentUser`, `Ctx` are `Params` argument sources.
- `services` lists injectable classes; `modules` expands `Module` definitions; `ingress` lists
  classes with non-HTTP handlers (HTTP + non-HTTP classes need both lists).
- `HttpCode`, `ResponseHeader` and `Redirect` shape responses; `UseGuards`, `UseInterceptors`,
  `UseFilters` and `UseMiddleware` add route middleware — functions, `IMiddleware` classes or
  capability tokens; `UseMiddleware` takes an optional `{ position: 'after-idempotency' }`.
- `Transactional`/`Cacheable`/`CacheEvict`/`Retryable` work on plugin-built instances; other calls
  reject with `DecoratedMethodUnboundError`.
- `autoDiscover` scans `controllersPath`; `policies` registers policy classes before controllers.
