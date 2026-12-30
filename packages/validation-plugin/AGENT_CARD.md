# @setu-ts/validation-plugin — validate and read parsed requests

**Add it:** `setu add validation` adds the plugin and `zod`. Register `ValidationPlugin()` for
`CAPABILITIES.VALIDATION` and `CAPABILITIES.RESPONSE_SCHEMA`. REST defaults to RFC 9457.

## Validate a JSON body

```ts
import { z } from "zod";
import type { IRouterApi } from "@setu-ts/common";
import { validateBody } from "@setu-ts/validation-plugin";

export function registerUserRoutes(router: IRouterApi): void {
  const body = validateBody(z.object({ name: z.string().min(1) }));
  router.post("/users", {
    middleware: [body],
    handler: (ctx) => ctx.response.status(201).json(body.value(ctx)),
  });
}
```

## Coerce query strings into typed values

```ts
import { z } from "zod";
import type { IRouterApi } from "@setu-ts/common";
import { validateQuery } from "@setu-ts/validation-plugin";

export function registerSearchRoutes(router: IRouterApi): void {
  const query = validateQuery(z.object({ page: z.coerce.number().int().min(1).default(1) }));
  router.get("/search", {
    middleware: [query],
    handler: (ctx) => ctx.response.json(query.value(ctx)),
  });
}
```

## Behaviour the types do not show

- Parseable response schemas shape JSON. Stripping requires top-level object support; nested
  schemas, unions and transforms keep their own rules.
- Helpers use the service's error format and unknown-property policy.
- `body.value(ctx)` reads parsed output. It throws TypeError if validation failed or another
  validator overwrote the target.
- Invalid input returns 400 before the handler. A missing or unsupported body media type returns
  415, except that an optional body schema accepts a request without a body.
- An array field in a query or form gets a list, also for one value, unless wrapped in
  `z.preprocess`. `validateHeaders` matches names in any case.
- Errors carry `field`, `message`, `code` and `location`. `maxErrors` defaults to 100.
- Async Zod rules run on routes; the synchronous `validate` throws TypeError for one.
- `errorFormat` defaults to `"default"`; `"rfc9457"` serves `application/problem+json`.
- `whitelist` uses the schema strip method; `forbidNonWhitelisted` uses its strict method and takes
  precedence. Schemas without them are unchanged.

## Other options

- `validateBody(schema, { forms: true })` also accepts URL-encoded and multipart forms.
- From `@setu-ts/validation-plugin/zod`, use `formFile` for files and `formJson` for JSON parts.
- Other targets: `validateParams`, `validateHeaders`, `validateCookies`.
- `errorFormat` also accepts `"nestjs"` or a custom formatter; `ValidatedOutput` names inferred
  output.
