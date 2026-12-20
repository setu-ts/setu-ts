# REST API example, decorator style

The class-based twin of the [`rest-api` example](../../docs/examples.md#rest-api): an in-memory todo
API on the REST starter, with the same routes and the same `smoke.ts` assertions. What changes is
how the routes are declared — decorators on a controller class instead of `router.group` /
`routes.post` calls.

## What it shows

- `@Controller('/todos')` on `TodosController`, with `@UseGuards(requireAuth())` guarding every
  route.
- `@Post('/')`, `@Get('/export')` and `@Get('/:id')` as the HTTP bindings, `@ValidateBody` for the
  create body, and `@ApiResponse({ status, schema })` once per documented status.
- `@RouteName('todos.show')` names the read route, so the create handler builds its `Location`
  header from the `ROUTE_URLS` capability's `urlFor` instead of a `name:` route option.
- `@Params(Body<…>(), Ctx())` binds the handler arguments: `Ctx()` is what lets the create handler
  answer `201` with `Location` itself, and what `respondByAccept` needs to negotiate
  `GET /todos/export` over `Accept`.
- The class-based module layout: `todos.module.ts` holds `@Module({ controllers, providers })`,
  `src/modules/index.ts` exports `MODULES`, and `setu.config.ts` passes them to
  `createRestApp({ decorators: { modules: [...MODULES] } })`.

## Running it

```bash
pnpm --dir apps/rest-api-decorators run smoke
pnpm --dir apps/rest-api-decorators run start   # port 3000; pass another as `run start 4000`
pnpm --dir apps/rest-api-decorators run token   # a five-minute demo token for Swagger UI
```

The smoke check is the original's, unchanged: it writes a todo, reads it back, checks the `Location`
header against `urlFor('todos.show', { id })`, sees the undeclared `revision` field stripped from
the body, exports CSV, watches an `image/png` `Accept` refuse with 406, and verifies the OpenAPI
document declares the `bearerAuth` scheme with a document-level security requirement and a
string-typed `id` path parameter.

Open http://localhost:3000/docs after `pnpm --dir apps/rest-api-decorators run start`, click
**Authorize**, and paste the token `run token` prints.

Read the [example deep dive](../../docs/examples.md#rest-api) for the concept and the functional
version's walkthrough.

## Response schemas

The REST starter registers `ValidationPlugin`. `@ApiResponse` both documents a status and, for a Zod
schema, declares the response body the shaper checks: the JSON arms are shaped to the declared
fields (which is why the store's internal `revision` never reaches a body), while the CSV arm maps
them itself. The `ProblemDetails` declarations describe the 401 and 404 responses in OpenAPI; the
starter's framework error writer produces those bodies and bypasses response shaping.
