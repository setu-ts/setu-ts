# @setu-ts/openapi-plugin — API documentation and Swagger UI

**Add it:** `setu add openapi` registers `OpenApiPlugin()` in recognized configs, with bearer
options for JWT-only sign-in; REST already has it. Provides `CAPABILITIES.OPENAPI`
(`IOpenApiService`).

## Serve a spec with bearer-auth documentation

```ts
import { OpenApiPlugin } from "@setu-ts/openapi-plugin";

app.register(OpenApiPlugin({
  title: "Orders API",
  version: "1.0.0",
  securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
  security: [{ bearerAuth: [] }],
  swagger: { assets: "cdn" },
}));
```

## Document an explicitly public route

```ts
import type { IRouterApi } from "@setu-ts/common";

export function registerStatusRoutes(router: IRouterApi): void {
  router.get("/status", {
    schema: { summary: "Service status", tags: ["Status"], security: [] },
    handler: (ctx) => ctx.response.json({ ok: true }),
  });
}
```

## Behaviour the types do not show

- `documents[name]` requires prefixes (segment-boundary strings or regex). Endpoint defaults to
  `/openapi/<name>.json`. Set apiVersion to select a version over its neutral sibling. Header and
  media-type versioning are written into each operation. Read via
  `IOpenApiService.getDocument(name)`.
- Duplicate `tags` names or a `license` with both `identifier` and `url` refuse startup.
  `schema.excludeFromDocument` hides an operation; the route is still served.

- Defaults are /docs and /openapi.json.
- `swagger` defaults to `true` with self-hosted assets: this needs `swagger-ui-dist` and a runtime
  filesystem. Missing assets fail registration. CDN mode needs no filesystem.
- `specEndpoint: false` needs a named document. `swagger.primary` chooses its initial spec.
  `persistAuthorization` keeps credentials across reloads.
- `security` describes requirements; it does not enforce authentication. Route `security: []`
  overrides the document default. A required scheme absent from `securitySchemes` refuses startup.
- Middleware brands derive request schemas, response status and common error responses by default.
- `excludeOwners` defaults to the health and metrics plugins; `exclude` matches fully resolved route
  patterns, including group prefixes.

## Other options

- `swagger: false` disables the UI; `swagger.assets` also accepts a custom `baseUrl` object.
- `errorSchema: 'rfc9457'` adds a Problem Details body to error responses, and documents a declared
  error schema under both JSON media types.
- `deriveSecurity: { scheme, headerParameter? }` derives requirements from branded guards; declare
  the scheme.
- Duplicate declared operation IDs throw `OperationIdError`. Upload routes document multipart. Use
  security schemes to describe Authorization.
