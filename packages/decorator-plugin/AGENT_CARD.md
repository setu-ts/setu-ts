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

- `@RouteName` names one binding; `@Version` versions; `@MaxBodyBytes(bytes)` sets a route's body
  limit. List `@GrpcService` classes with `@GrpcMethod` in ingress. Use one `@OnMessage(event)` per
  event and a bare fallback.
- `@Transactional`, `@Cacheable`, `@CacheEvict`, `@Retryable` need plugin-built instances; others
  reject with `DecoratedMethodUnboundError`.
- `@Params(...)` takes one source per method argument, class-level `@Inject(...)` one token per
  required constructor argument; singletons take scoped services via `@Params(Service(token))`.
- Plain returns serialize as JSON; send bytes, streams or a status through `Ctx()`'s `ctx.response`.
  A returned `Response` or `Uint8Array` is a 500.
- `enforceSchemas` and `enforceRoles` default true: missing validation warns; without an authz
  plugin protected routes answer 501 (401 anonymous).
- `McpPlugin({})` from @setu-ts/mcp-plugin discovers `@McpTool`; declare security or `@Public()`.
- `Gateway` guards vet handshakes. Class-level `UseGuards`/`UseMiddleware` are for `controllers`
  with HTTP routes, not gateway/gRPC.

## Other options

- `Params` sources: `Body`, `CurrentUser`, `Ctx`, and `Query`, `Header`, `Cookie` (may be
  `undefined`).
- Lists: `controllers` (HTTP), `services`, `modules` (`Module`), `ingress` (non-HTTP); a class with
  both goes in both. `autoDiscover` scans `controllersPath`.
- `@Processor(job)` handles jobs; `@OnJobEvent` observes them.
- `@Subscribe(topic)` consumes (`queue` or fan-out); `@Respond(topic)` replies, without ingress
  behaviors; `@SubscribeBatch(topic, { maxSize, maxWaitMs })` takes batches; `@Subscription()`
  returns a definition or factory.
- `UseGuards`, `UseInterceptors`, `UseFilters`, `UseMiddleware` (optional
  `{ position: 'after-idempotency' }`): functions, `IMiddleware` classes or capability tokens.
  `HttpCode`, `ResponseHeader`, `Redirect` shape responses.
