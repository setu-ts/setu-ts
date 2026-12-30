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
- Helpers use the service's error format and unknown-property policy via `ctx.services`.
- `body.value(ctx)` reads parsed output with transforms and defaults. It throws TypeError if
  validation did not succeed or another validator overwrote the target.
- Invalid input returns 400 before the handler. By default, missing or unsupported body media types
  return 415; malformed JSON returns 400.
- A query or form field declared as an array gets a list, also for one value; `z.preprocess` around
  the array hides it. `validateHeaders` matches names in any case.
- A body schema that is `.optional()` or has a default accepts a request without a body.
- Errors carry `field`, `message`, `code` and `location`. An answer lists 100; set `maxErrors`.
- Async Zod rules run on routes (the middleware calls `validateAsync`); the service's synchronous
  check throws TypeError for one.
- `errorFormat` defaults to `"default"`; `"rfc9457"` serves `application/problem+json`.
- `whitelist` uses the schema strip method; `forbidNonWhitelisted` uses its strict method and takes
  precedence. Schemas without the respective methods are unchanged.

## Other options

- `validateBody(schema, { forms: true })` also accepts URL-encoded and multipart forms.
- From `@setu-ts/validation-plugin/zod`, use `formFile` for files and `formJson` for JSON parts.
- Other targets: `validateParams`, `validateHeaders`, `validateCookies`.
- `errorFormat` also accepts `"nestjs"` or a custom formatter; `ValidatedOutput` names inferred
  output. A custom formatter may return a promise.
