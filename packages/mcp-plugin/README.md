# @setu-ts/mcp-plugin

Expose explicitly declared HTTP routes as Model Context Protocol tools at one stateless endpoint.
Every call re-enters the kernel pipeline with a fresh context: authentication, tenant resolution,
guards, validation, rate limiting, idempotency and audit run as for an HTTP caller. The plugin
provides no capability token and exposes no routes automatically.

## Installation

```bash
npm install @setu-ts/mcp-plugin @modelcontextprotocol/server@^2.4.0
# Deno: deno add npm:@setu-ts/mcp-plugin npm:@modelcontextprotocol/server@^2.4.0
```

The walkthrough below also uses the kernel, runtime, auth, idempotency and validation packages and
Zod v4:

```bash
npm install @setu-ts/kernel @setu-ts/runtime @setu-ts/auth-plugin @setu-ts/idempotency-plugin @setu-ts/validation-plugin zod
```

The SDK is an optional peer, loaded at bootstrap. A missing SDK fails startup with
`OptionalDependencyUnavailableError` naming `@setu-ts/mcp-plugin`. Input/output schema conversion
supports Zod `>=4.6.6 <5` through its public `toJSONSchema` API (tested with 4.6.6); Zod v3 is
refused. Install `zod` v4 for the walkthrough.

## Usage

This application keeps items in memory. Register your application's authentication configuration and
use its Bearer token when connecting an MCP client to `http://localhost:3000/mcp`.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, requireAuth, rateLimitMiddleware } from '@setu-ts/auth-plugin';
import { IdempotencyPlugin, idempotent } from '@setu-ts/idempotency-plugin';
import { ValidationPlugin, validateBody } from '@setu-ts/validation-plugin';
import { McpPlugin, mcpTool } from '@setu-ts/mcp-plugin';
import { z } from 'zod';

const item = z.object({ id: z.string(), name: z.string() });
const body = validateBody(item);
const items = new Map<string, { id: string; name: string }>();
const app = createApplication({
  plugins: [
    RuntimePlugin(),
    AuthPlugin({ jwt: {} }), // reads JWT_SECRET (32+ random bytes) from secrets, config or env
    ValidationPlugin({ errorFormat: 'rfc9457' }),
    IdempotencyPlugin(),
    McpPlugin({}),
  ],
});
app.router.get('/items/:id', {
  middleware: [requireAuth(), rateLimitMiddleware({ windowMs: 60_000, max: 60 }),
    mcpTool({ name: 'read_item', description: 'Read an item' })],
  schema: { response: { 200: item } },
  handler: (ctx) => {
    const found = items.get(ctx.params.id!);
    return found === undefined
      ? ctx.response.status(404).json({ error: 'Not Found' })
      : ctx.response.json(found);
  },
});
app.router.post('/items', {
  middleware: [requireAuth(), rateLimitMiddleware({ windowMs: 60_000, max: 20 }), body, idempotent(),
    mcpTool({ name: 'create_item', description: 'Create an item' })],
  schema: { response: { 200: item } },
  handler: (ctx) => {
    const value = body.value(ctx);
    items.set(value.id, value);
    return ctx.response.json(value);
  },
});
await app.start({ port: 3000 });
```

Call `create_item` with `{ "id": "one", "name": "Ada" }`, then `read_item` with `{ "id": "one" }`.
Both operations return structured content conforming to the route's object response schema and a
text block containing the JSON. The integration suite exercises the same client/route path without
opening a socket.

MCP servers **must rate-limit tool invocations**. The plugin uses the application's limiters; the
per-route middleware above counts that tool alone. A global limiter counts inner tool calls and the
outer MCP request, so one tool invocation consumes both budgets.

## Declaring tools

Place `mcpTool(meta?)` in the route's middleware. Its optional metadata is
`{ name?, description?, title?, repeatable?: true, readOnly?, destructive? }`. The name defaults to
`schema.operationId`; description defaults to `schema.description`, then `schema.summary`. Names are
never derived from paths.

For class controllers, decorator-plugin supplies method-only `@McpTool(meta?)`. Its name defaults to
`@ApiOperation`'s `operationId`, then the method name. Description uses the same schema fallbacks.
Constructor injection and route guards run normally on each tool call.

As an alternative to markers, declare exact method/path bindings in the plugin options:

```typescript
import { McpPlugin } from '@setu-ts/mcp-plugin';

export const mcp = McpPlugin({
  tools: [
    { name: 'read_item', description: 'Read an item', route: { method: 'GET', path: '/items/:id' } },
  ],
});
```

A route must have declared security intent: a security-branded guard (including `publicRoute()`) or
defined `schema.security`. Decorator `@Public()` supplies `security: []`. Applications using global
authentication declare `schema.security` on each tool route. This declaration does not replace
enforcing guards.

Startup refuses missing names/descriptions, invalid or duplicate names, two markers on one route, a
route both marked and listed, HEAD/OPTIONS markers, missing security intent, and a combined tool set
that is empty. Both sources pass through the same schema, binding and retry checks.

## Configuration

| Option           | Default                                  | Behavior                                                                                                    |
| ---------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `tools`          | `[]`                                     | Optional declarations merged with route markers; together they must yield at least one tool                 |
| `path`           | `/mcp`                                   | POST endpoint; GET and DELETE answer 405 with `Allow: POST`. Must not end with `/` (refused at startup)     |
| `serverInfo`     | `{ name: 'setu-mcp', version: VERSION }` | MCP server identity                                                                                         |
| `instructions`   | absent                                   | Server instructions                                                                                         |
| `allowedOrigins` | `[]`                                     | Allowed HTTP(S) origins, including same-origin browser UIs, without a trailing slash or path                |
| `legacy`         | `'stateless'`                            | Serves 2025 clients; `'reject'` accepts only the modern protocol                                            |
| `maxResultBytes` | `1048576`                                | Maximum bytes read from an inner response (at most 64 MiB); excess cancels the stream                       |
| `timeoutMs`      | `30000`                                  | Per-call deadline in ms (safe integer 1–600000); aborts the inner request and returns `The tool timed out.` |

The deadline releases the tool result even when a route ignores its signal. On deadline or client
abort, the response reader is cancelled. A hung inner route remains in the kernel's in-flight count
until it settles or the shutdown drain cap, just like a hung HTTP request. A client abort still
returns `The tool failed.`; the first abort wins.

A declaration contains `name`, `description`, optional `title`, `route: { method, path }` and
optional `repeatable: true`, `readOnly` and `destructive`. Methods are GET, POST, PUT, PATCH and
DELETE. Names are unique, case-sensitive, 1–64 ASCII letters, digits, underscores, dots or hyphens.
A declaration cannot bind to the MCP endpoint. POST/PATCH requires the idempotency brand,
`repeatable: true` or `readOnly: true`; POST/PUT/PATCH requires a body validation brand. An
idempotency-branded tool must also carry an authenticating security brand; startup refuses anonymous
idempotency scopes. An anonymous side-effecting tool uses `repeatable: true` without an idempotency
brand and receives no derived key. An app without `IApplication.dispatch` refuses startup.

Tell the model what a tool does to your data. These are hints for the client; your route still
enforces everything:

- `readOnly: true`: a POST tool that only reads, such as a search. A GET tool is read-only already,
  unless you set `readOnly: false` or `destructive: true`.
- `destructive: true`: a tool that deletes data or cannot be undone. `false` says it only adds.

Both true is refused at startup. `idempotentHint` is derived from the method and the route.

## Schemas and arguments

The flat input object merges path parameters, branded query properties and branded body properties.
The last validation brand for a target wins. Path parameters are required, except a final optional
`:name?`, which is optional unless the route's params schema requires it; an omitted one drops its
segment. A name in two sources, a non-object body/query schema, a non-scalar query property (arrays
of scalars are allowed), or `$defs` in more than one of params, query and body refuses startup. The
advertised schema is always closed (`additionalProperties: false`), whatever the body schema allows,
because an argument with no source has nowhere to go. An unknown or unusable argument is answered
with an error that names the argument, never its value, and the route does not run. Query arrays use
repeated keys. Paths are encoded as single segments; empty, `.` and `..` values are refused.
Validation still runs on the route, and validation refusals become `isError` results.

Declare **exactly one** success status with a Zod object schema to give the tool an `outputSchema`.
A route that declares two (`200` and `204`, say) or another kind of schema gets none.

A tool with an `outputSchema` must answer with that result. When the route succeeds with something
else, such as an empty `204`, the model is told that the call succeeded and must not be repeated,
and one warning per tool names the route to correct.

JSON without an output schema and text responses become text blocks; redirects and unsupported media
types are errors, and 5xx/thrown errors never reveal their body or message. Only caller-visible 4xx
Problem Details/default errors carry titles, details and field lines.

## The OpenAPI document

<!-- version:history -->

The route documents what it serves (0.14.0). `POST /mcp` is documented with a JSON-RPC 2.0 request
body — `jsonrpc: '2.0'`, `method`, an optional `id` (a string or an integer) and an optional
`params` object, or a batch of 1 to 100 of them — and the responses `200` (content
`application/json` and `text/event-stream`), `202` (a notification, which carries no response body),
`400` (a JSON-RPC error: a parse error, an invalid message, an already-initialized session, an empty
batch, a batch over 100 messages, or a batch carrying a 2026-07-28 request), `401` (the request is
not authenticated, or its Bearer token is invalid), `403` (the request origin is not allowed, or the
caller lacks the privileges the tool requires), `406` (the `Accept` header lacks either
`application/json` or `text/event-stream`), `413` (the body exceeds the size limit), `415` (the
`Content-Type` is not `application/json`), `500` (an internal server error) and `503` (the token
cannot be checked now). A JSON-RPC batch is a legacy-era form: one of 1 to 100 messages, none of
them a 2026-07-28 request (one whose `params._meta` carries
`io.modelcontextprotocol/protocolVersion`), is passed to the SDK. `GET` and `DELETE` on the MCP path
answer `405` with `Allow: POST` and are left out of the document: per the 2026-07-28 revision, a
server that supports only that revision SHOULD answer them with `405`, so they are not operations a
client can call.

## Identity, visibility and retries

Credentials and tenant headers are forwarded to the inner request, and authentication and tenancy
run again. No verified principal, tenant or state map is copied. The socket peer and abort signal
are preserved. MCP, outer body and client idempotency headers are stripped; `Origin` is preserved
for inner CSRF checks after the outer Origin check. Every present Origin must be explicitly listed
in `allowedOrigins`, including same-origin browser UIs. The request's Host-derived origin supplies
no trust. A missing Origin is accepted for non-browser clients.

Beside the session plugin's form CSRF (the full-stack template turns it on), the plugin marks `POST`
on its own path as exempt, through `CSRF_EXEMPT_STATE_KEY` at priority 320. So an anonymous call
reaches the route, and a guarded tool answers `401` with
`WWW-Authenticate: Bearer resource_metadata="…"`, which an MCP client needs to start discovery,
instead of a CSRF `403`. The `Origin` check above is what protects that path from a cross-site
browser, and the exempted request commits no session. Inner tool requests have their own paths and
are verified by form CSRF as usual.

Dispatch pins the tool's registered pattern: a path argument cannot select a static sibling or
re-enter the MCP endpoint.

Tool output is untrusted model input; prompt-injection defence belongs to the agent host.

A request without a token sees the public tools. A request with a Bearer token that is expired or
invalid is answered `401`, also for a list, so the client knows to get a new token. When the token
cannot be checked because its store is down, the answer is `503`. A request that another credential,
such as a session cookie, signs in keeps that user. Keep the endpoint inside `AuthPlugin`'s global
check: with `middleware: false`, or with the endpoint in `exclude`, guarded tools stay unavailable.

Lists vary only by authentication and required OAuth scopes and have explicit private, zero-TTL
cache hints. That filtering reads the route's branded guards (`requireAuth()`, `requireScopes()` and
the other auth-plugin and decorator guards): a route that declares security only through
`schema.security` passes the startup intent check but carries no brand, so its tool stays listed for
every caller and its own enforcement decides the call. Roles, permissions and policy checks remain
on the route; such a tool can be visible and still refuse a call. A hidden single call is answered
401/403 by the outer request's existing Bearer challenge middleware; an unknown name is the SDK's
JSON-RPC -32602. Legacy batches cannot dispatch hidden tools because only visible tools are
registered on their per-request server.

For branded routes the key is `mcp-` plus base64url SHA-256 of canonical JSON
`[toolName, arguments]`. The idempotency plugin scopes the record by principal and tenant. Two
intentional identical calls within its TTL replay too. A replayed answer says so to the model: "This
is the stored answer of an earlier identical call. Nothing ran this time.", with
`_meta: { 'setu-ts.dev/replayed': true }`. Include a changing argument such as a client reference
when a separate operation is intended. The derived key is sent in the header the route reads its key
from (`Idempotency-Key`, or the header named in `idempotent({ key: { header } })`); a route whose
key comes from a body field or a function refuses startup, because MCP cannot supply it. The replay
guarantee is only as durable as the idempotency store: the default in-memory store is per process,
so a retry that reaches another replica, or arrives after a restart, can run the handler again, and
a call whose record could not be completed can run again once its lease expires. Use a shared store
(see the idempotency plugin's README) for multi-replica deployments, and keep handlers safe to
repeat where those windows matter. Forwarding credentials means JWT verification runs again on the
inner call; issuer key sets remain cached. This trades additional verification work for the same
HTTP controls.

<!-- version:history -->

Node integration tests and one native Deno proof exercise list and call. The workerd condition has a
bundle-resolution proof; a live Workers run is a follow-on. Bun compatibility is unproven until the
0.12.0 artifacts are published and the compat row runs.

## Exports

| Export                        | Kind      |
| ----------------------------- | --------- |
| `McpPlugin`                   | function  |
| `mcpTool`                     | function  |
| `McpPluginConfigurationError` | class     |
| `VERSION`                     | const     |
| `McpPluginOptions`            | interface |
| `McpToolDeclaration`          | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

See
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#mcpplugin-setu-tsmcp-plugin).
