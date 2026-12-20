# mcp-tools-decorators

The class-based twin of the [`mcp-tools` example](../../docs/examples.md#mcp-tools): the same
scoped MCP tools over the items routes, written with the decorator style. The smoke is the
original's — `smoke.ts` is byte-identical — so every assertion runs unchanged against the
decorated app: exact scope visibility, response/query/path schemas, create/read, idempotent
retries, validation, hidden/unknown calls, rate refusals, Origin rejection and archive quota
accounting.

What the decorators express:

- `src/modules/items/items.controller.ts` — the five items routes: a `@Controller('/items')` with
  `@Get`/`@Post`/`@Patch` methods carrying `@UseGuards(requireScopes(...))`, `@ValidateQuery`/
  `@ValidateParams`/`@ValidateBody`, `@Idempotent()`, `@McpTool({ name, description })` and
  `@ApiResponse` per status, in place of the functional route's middleware arrays and
  `schema: { response }` objects; the create route's 201 goes through `Ctx()`, with `@HttpCode(201)`
  branding the handler's success status the MCP plugin reads for its output schema.
- `src/modules/items/items.tokens.ts` — `TOOL_RATE_LIMIT` and `ARCHIVE_QUOTA`: a decorator
  argument is built once when the class is defined and would be shared by every application in one
  process, so the per-application rate limiter and archive quota are service values each
  application registers under its own token, resolved once per application at `onInit`.
- `src/modules/items/items.quota.ts` — `archiveQuota()` copied unchanged from the original, beside
  the new `toolRateLimit()` factory: one middleware per application keeping one limiter per tool,
  branded so the OpenAPI document still lists the 429.
- `src/modules/items/items.module.ts` — `@Module({ controllers: [ItemsController] })`, listed in
  `MODULES` and registered through `DecoratorPlugin({ modules })` in `setu.config.ts`; the
  controller's items store is a field, so each application owns its own.

Run from the repository root after installing dependencies:

```bash
pnpm --dir apps/mcp-tools-decorators run check
pnpm --dir apps/mcp-tools-decorators run smoke
pnpm --dir apps/mcp-tools-decorators run test       # the unit tests
pnpm --dir apps/mcp-tools-decorators run test:e2e   # the end-to-end tests
```

Read the [example deep dive](../../docs/examples.md#mcp-tools) for the concept and source
walkthrough; this folder shows the same application in the class-based style.
