# @setu-ts/decorator-plugin — controllers and injection

**Add it:** `setu add decorator`; register `DecoratorPlugin({ controllers })` in `setu.config.ts`.
Provides `CAPABILITIES.METADATA_STORE`.

## Inject config

Needs ConfigPlugin.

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

## Behaviour

- Use `@RouteName` on one binding and `@Version` for versioning. Register `@GrpcService` classes in
  ingress with `@GrpcMethod`. Use one `@OnMessage(event)` per event and a bare fallback.
- `@Transactional`, `@Cacheable`, `@CacheEvict`, `@Retryable` need plugin-built instances; other
  calls reject with `DecoratedMethodUnboundError`.
- `@Params(...)` supplies one source per method argument; constructor injection uses class-level
  `@Inject(...)`, one token per required argument; singletons take scoped services via
  `@Params(Service(token))`.
- Plain returns serialize as JSON; for bytes, streams or a status take `Ctx()` and answer through
  `ctx.response`. A returned `Response` or `Uint8Array` is a 500.
- `Query`, `Header` and `Cookie` values can be `undefined`.
- `enforceSchemas` and `enforceRoles` default true: missing validation warns; no authz plugin yields
  501 (401 anonymous) on protected routes.
- `McpPlugin({})` from @setu-ts/mcp-plugin discovers `@McpTool`; declare security or `@Public()`.
- `Gateway` guards vet handshakes. Class-level `UseGuards`/`UseMiddleware` need the class in
  `controllers` with HTTP routes; not gateway/gRPC.

## Other options

- `Body`, `Query`, `Header`, `Cookie`, `CurrentUser`, `Ctx`: `Params` argument sources.
- Lists: `controllers` (HTTP), `services` (injectable), `modules` (`Module` definitions), `ingress`
  (non-HTTP); a class with both goes in both. `autoDiscover` scans `controllersPath`.
- `@Processor(job)` handles jobs; `@OnJobEvent` observes progress, completion or failure.
- `@Subscribe(topic)` consumes (`queue` or fan-out); `@Respond(topic)` replies, no ingress
  behaviors; `@SubscribeBatch(topic, { maxSize, maxWaitMs })` takes batches; `@Subscription()`
  returns a definition or factory.
- `UseGuards`, `UseInterceptors`, `UseFilters`, `UseMiddleware` (optional
  `{ position: 'after-idempotency' }`): functions, `IMiddleware` classes or capability tokens.
  `HttpCode`, `ResponseHeader`, `Redirect` shape responses.
