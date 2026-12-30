# @setu-ts/common — routes, context and service contracts

**Add it:** scaffolds install it; elsewhere `setu add common`. Import interfaces and `CAPABILITIES`
here.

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

In the route's `middleware` array:

```ts
import type { MiddlewareFunction } from "@setu-ts/common";

export const audit: MiddlewareFunction = async (ctx, next) => {
  ctx.state.set("audit", ctx.request.headers.get("x-audit"));
  await next();
  ctx.response.header("x-audit", "yes");
};
```

## Behaviour the types do not show

- Resolve capabilities in handlers through `ctx.services`; they exist from startup.
- Path and query values are strings; a missing query value is `undefined`. `ctx.request.json<T>()`
  parses JSON without validating it as `T`.
- `ctx.state` carries values between one request's middleware and handlers.
- Middleware continues with `await next()`, or returns a response to refuse. Code after `next()`
  runs as the chain unwinds.
- `ctx.route` holds the matched pattern, absent before matching or on a miss. Use `ctx.defer` for
  cleanup and `ctx.slot` for request resources when available.

## Other options

- Set `RouteDefinition.name` for `router.urlFor(name, params, query)`, and `version` apart from the
  path. `IRouteUrls` exposes URL generation; `setu types` types it through `AppRoutes`. `ctx.params`
  is typed from a literal path.
- `respondByAccept` and `negotiateMediaType` negotiate; `parseAcceptHeader` drops a range with a
  malformed q.
- Service contracts include `ICacheService` (getOrSet), `ITransactionRunner`, `IAuthEventSource`,
  `IDataChangeSource` and `INotificationInbox`.
- For user-supplied URLs use the optional `IRuntimeServices.createGuardedFetch`.
- A Zod response schema in `RouteDefinition.schema` is enforced: declare every 2xx status sent with
  `json()`. Without a response-schema provider the app refuses to start.
- `IPrincipal` may carry `scopes` (OAuth 2.0, not tenant grants) and `actor` (the outermost RFC 8693
  `act`); `RouteSecurityMetadata.scopes` holds a guard's required scopes.
