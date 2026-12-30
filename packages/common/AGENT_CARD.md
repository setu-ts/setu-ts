# @setu-ts/common — routes, context and service contracts

**Add it:** Scaffolds install this package. `setu add common` adds it elsewhere. Import interfaces
and `CAPABILITIES` here.

## Register a module route

```ts
import { CAPABILITIES } from "@setu-ts/common";
import type { IConfig, IRouterApi } from "@setu-ts/common";

export function registerGreetingRoutes(router: IRouterApi): void {
  router.get("/greeting/:id", {
    handler: (ctx) => {
      const config = ctx.services.get<IConfig>(CAPABILITIES.CONFIG);
      return ctx.response.json({
        id: ctx.params.id,
        query: ctx.query.q,
        greeting: config.get("GREETING", { default: "Hello" }),
      });
    },
  });
}
```

Needs ConfigPlugin.

## Add middleware around a route

List it in the route's `middleware` array:

```ts
import type { MiddlewareFunction } from "@setu-ts/common";

export const audit: MiddlewareFunction = async (ctx, next) => {
  ctx.state.set("audit", ctx.request.headers.get("x-audit"));
  await next();
  ctx.response.header("x-audit", "yes");
};
```

## Behaviour the types do not show

- Resolve capabilities in handlers through `ctx.services`. Application services become available at
  startup.
- Path and query values are strings; a missing query value is `undefined`. `ctx.request.json<T>()`
  parses JSON but its type argument does not validate the result.
- `ctx.state` belongs to one request and carries values between middleware and handlers.
- Middleware continues with `await next()`. Return a response to refuse. Code after next runs as the
  chain unwinds.
- `ctx.route` holds the matched pattern, absent before matching or on a miss. Use `ctx.defer` for
  cleanup and `ctx.slot` for request-local resources when available.

## Other options

- Set `RouteDefinition.name` for `router.urlFor(name, params, query)`. Set `version` separately from
  the route path. `IRouteUrls` exposes URL generation. `setu types` generates `AppRoutes`, which
  types them. `ctx.params` is typed from a literal path.
- `respondByAccept` and `negotiateMediaType` negotiate responses. `parseAcceptHeader` drops a range
  whose q is malformed.
- New service contracts include `ICacheService` (getOrSet), `ITransactionRunner`,
  `IAuthEventSource`, `IDataChangeSource` and `INotificationInbox`.
- Use optional `IRuntimeServices.createGuardedFetch` for user-supplied URLs.
- A Zod response schema in `RouteDefinition.schema` is enforced: declare every 2xx status sent with
  `json()`. Without a response-schema provider the app refuses to start.
- `IPrincipal` may also carry `scopes` (OAuth 2.0 scopes, not tenant grants) and `actor` (the
  outermost RFC 8693 `act`); `RouteSecurityMetadata.scopes` holds a guard's required scopes.
