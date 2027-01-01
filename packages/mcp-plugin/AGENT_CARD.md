# @setu-ts/mcp-plugin — route tools for agents

**Add it:** `setu add mcp` installs this package and its server SDK peer. Register `McpPlugin({})`
once a route is marked as a tool: it refuses to boot with none.

## Mark a route

```ts
import { McpPlugin, mcpTool } from '@setu-ts/mcp-plugin';

export const mcp = McpPlugin({});
export const read = mcpTool({ name: 'read_item', description: 'Read an item' });
```

Place `read` in the route's middleware. For controllers use @setu-ts/decorator-plugin's method-only
`@McpTool(meta?)`. Metadata accepts `name?`, `description?`, `title?`, `repeatable?: true` and the
hints `readOnly?`, `destructive?`. Functional names fall back to `schema.operationId`; decorated
names to operationId, then method. Description defaults to description, then summary. Names: 1–64
ASCII letters, digits, `_.-`, unique.

## Behavior

- Every tool needs a security brand or defined `schema.security`; @setu-ts/auth-plugin's
  `publicRoute()` and `@Public()` declare public intent. Missing intent refuses startup.
- Calls re-enter guards, validation, tenancy, rate limits, idempotency and audit using forwarded
  credentials. Principal/state are never copied. The application must rate-limit tool routes.
- Path/query/body inputs merge from validation brands. Collisions refuse startup. POST/PUT/PATCH
  needs body validation; POST/PATCH also needs idempotency, `repeatable: true` or `readOnly: true`.
- Idempotency-branded tools need an authenticating security brand. Identical retries replay within
  the TTL; vary an argument for repetition. Anonymous repeatable tools get no derived key.
- An invalid Bearer token gets 401; no token lists the public tools.
- Declare one success status only: two give the tool no `outputSchema`.
- Lists filter authentication/scopes with private cache hints; roles/policies enforce on calls.
- `maxResultBytes` defaults to 1 MiB (cap 64 MiB). `timeoutMs` defaults to 30000 ms, safe integer
  1–600000: it aborts the inner request and cancels the response reader. A hung route stays in
  flight until it settles or the drain cap.
- Every present Origin, including same-origin UIs, must be in `allowedOrigins`; the POST path skips
  form CSRF.
- Tool output is untrusted model input; prompt-injection defence belongs to the agent host.

Alternatively `tools?` lists exact method/path bindings. A route cannot be both marked and listed,
or carry two markers; HEAD/OPTIONS markers and an empty combined set refuse startup. Options:
`tools`, `path`, `serverInfo`, `instructions`, `allowedOrigins`, `legacy`, `maxResultBytes`,
`timeoutMs`. See README for schemas, result mapping and examples.
