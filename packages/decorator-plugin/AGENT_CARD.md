# @setu-ts/decorator-plugin — class controllers and injection

**Add it:** `setu add decorator`; register `DecoratorPlugin({ controllers })` in `setu.config.ts`.
Provides `CAPABILITIES.METADATA_STORE` (`IMetadataStore`).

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

- Decorators capture metadata; registered classes activate their routes.
- Standard decorators: `@Params(...)` goes on the method, one source per argument; constructor
  injection is class-level `@Inject(...)`; a controller is a singleton, so it takes `'scoped'`
  services as `@Params(Service(token))`.
- Plain returns serialize as JSON; `Ctx()` supplies the response writer, overriding shaping.
- `enforceSchemas` defaults to `true`; without a validation service, schemas are descriptive and the
  plugin warns.
- `enforceRoles` defaults to `true`; role/permission routes fail `501` without an authorization
  provider.
- `@McpTool(meta?)` enables @setu-ts/mcp-plugin discovery; register `McpPlugin({})`. Name falls back
  to operationId, then method; description to the operation's. Tools need a security brand or
  `schema.security`; `@Public()` declares public intent.
- `Gateway(path, { guards })` supplies handshake options. HTTP auth decorators (`Roles`, `Public`…)
  fail startup on gateway handlers and at class level unless the class serves HTTP routes and the
  gateway has guards.

## Other options

- `Body`, `Query`, `Header`, `Cookie`, `CurrentUser`, `Ctx` are `Params` argument sources.
- `services` lists injectable classes; `modules` expands `Module` definitions; `ingress` lists
  classes with non-HTTP handlers (HTTP + non-HTTP classes need both lists).
- `HttpCode`, `ResponseHeader` and `Redirect` shape responses; `UseGuards`, `UseInterceptors` and
  `UseFilters` add route middleware.
- `Transactional`/`Cacheable`/`CacheEvict` work on plugin-built instances; other calls reject with
  `DecoratedMethodUnboundError`.
- `autoDiscover` scans `controllersPath`; `policies` registers policy classes before controllers.
