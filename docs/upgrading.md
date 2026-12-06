# Upgrading Setu-TS

The CHANGELOG answers "what changed in the framework"; this guide answers "what must I change in
**my** project". A release that demands reader action adds an entry here, version by version — that
is a release step, not a memory exercise.

Each heading names the release that **shipped** the change, so an upgrade spanning several releases
is the union of every section between the version you are on and the one you are moving to.

`## Unreleased` holds entries written as their milestone landed, which is where the knowledge is;
cutting a release renames that heading to the version and is a rename, not a recall.

## Unreleased

### Shutdown, plugin context, environment defaults, streamed errors and starters (`@setu-ts/kernel`, `@setu-ts/common`, `@setu-ts/runtime`, `@setu-ts/validation-plugin`, `@setu-ts/decorator-plugin`, starters)

- **`ctx.options` is gone.** The context carries no options of its own — read a plugin's options
  from the plugin factory (`MyPlugin(options)` closes over them and passes them to the `register`
  closure). Hand-built `IPluginContext` objects in tests must not carry `options` either — delete
  `options` from any hand-built `IPluginContext`; a cast such as `as unknown as IPluginContext`
  hides the stale property from the type check.
- **`stop()` waits for the server to close on Node and Bun.** Connections still open after 1000 ms
  are ended (Node also ends HTTP/2 sessions and WebSocket clients); shutdown and close hooks run
  while the close is in progress, and `stop()` waits for them as well as for the close; and a bad
  handle to `close()` rejects the promise rather than throwing. Every hook in the stopping, shutdown
  and close phases runs even when one rejects; a single failure rejects as itself, several failures
  inside ONE phase are one `AggregateError` with the message `One or more stopping hooks failed.`,
  `One or more shutdown hooks failed.` or `One or more close hooks failed.`, and failures in more
  than one step (stopping, the server close, shutdown, close) become one
  `AggregateError('One or more shutdown steps failed.')`, which may hold a phase's `AggregateError`
  as one of its `errors`. A caller that used to assume `stop()` resolves silently must handle the
  rejection.
- **Environment defaults are written into the environment.** An absent variable with a `default`
  gets it in `runtime.env` and, on Node and Bun, in `process.env`, before `onInit` hooks run — a
  default that fails its `type` now fails the start. `ctx.config.get()` does not see the default,
  because the ConfigPlugin reads the environment at registration. All plugins' specs are merged
  before anything is written; two different defaults for one absent variable fail the start naming
  both plugins; a start that fails environment validation writes nothing (defaults already written
  stay when a later step, such as an `onInit` hook, fails the start).
- **`router.group()` refuses a third argument** with a `TypeError` (the same for nested groups); set
  `middleware` on each route in the group to share a guard instead.
- **A `@Render` view engine that cannot be built fails the start.** When an application has a
  `@Render` route, `DecoratorPlugin` resolves the view engine at `register()`; a request-scoped
  engine, or one whose constructor throws, now fails the start with its own error instead of a 500
  on every rendered request. Register the engine as a singleton. An engine waiting on a later
  plugin's dependency is built once the DI container closes, still during startup.
- **A gateway takes one handler per event.** Declaring two `@OnOpen`, `@OnMessage` or `@OnClose`
  handlers on one gateway fails the start, naming the class, the count and every handler in
  declaration order — dispatch inside one handler instead.
- **A custom `IValidationService` may add `validateAsync`.** Without it, the validation middleware
  calls your `validate` only for schemas without `safeParseAsync`; a Zod schema is parsed
  asynchronously by the middleware itself, so behaviour your `validate` adds (a transform, logging)
  does not run for it on routes. Implement `validateAsync` to keep it: the middleware calls that
  first and it honours async rules. A `ValidationService` subclass that overrides `validate` must
  also override `validateAsync`: the inherited one is called instead, so the override would never
  run on routes. The first-party service has both, and its synchronous `validate()` now refuses a
  schema with an asynchronous rule with a `TypeError` naming `validateAsync`.
- **A streamed response that throws answers the same 500** from `app.fetch()` and `inject()` as over
  HTTP; a buffered call after `stream()` replaces and cancels the replaced stream, so its source is
  released promptly (`json` serializes first, so a body it cannot serialize throws and leaves the
  stream in place).
- **`redirect()` percent-encodes its target.** Spaces, CR/LF, non-ASCII text and a `%` that starts
  no escape reach the `Location` header as UTF-8 escapes, so `redirect('/中')` sends `/%E4%B8%AD`;
  whitespace at either end is still dropped, so `redirect(' /x ')` sends `/x`. An already-encoded
  URL is unchanged; code that encoded the target itself needs no change. `@Redirect` follows the
  same rule: a non-ASCII target that was refused at startup now boots and is sent encoded, and a
  target with a control character is still refused.
- **A close hook registered during the close phase no longer runs in it**, matching the stopping and
  shutdown phases. A plugin that registered cleanup from inside `onClose` calls it directly.
- **Microservice and full-stack starters' OpenAPI documents change.** `createMicroserviceApp`,
  `createFullStackApp` and `createFullStackAppFromConfig` install the RFC 9457 `errorHandler`, so
  error responses reference `ProblemDetails` in their documents — like `createRestApp` — while
  `validation.errorFormat` is a Problem Details format (`'rfc9457'`, the default, its alias
  `'rfc7807'`, or the `rfc9457Formatter` reference). A custom `build*Plugins()` composition passes
  `{ errorHandlerInstalled: true }` when it installs that handler.

### The LaunchDarkly evaluation context is a union (`@setu-ts/feature-flags-plugin`)

`LaunchDarklyContext` is now `LaunchDarklyUserContext | LaunchDarklyMultiContext`: with a
`tenantId`, the provider sends LaunchDarkly a multi-context (`{ kind: 'multi', user, tenant }`) so
an organisation is targeted through LaunchDarkly's own context kind `tenant` — target tenants in
LaunchDarkly with that kind. Code that reads `.key` on a `LaunchDarklyContext`, or checks
`.kind === 'user'`, must narrow first: callers of `toLaunchDarklyContext` and injected
`ILaunchDarklyClient` implementations that read context fields. A client that only forwards the
context keeps compiling. The caller attributes `key`, `kind`, `anonymous` and `_meta` are now
dropped from `FlagContext.attributes` (the user key, kind and anonymous flag always come from the
framework context), with one warning per name the first time the provider drops it; `name` remains
an ordinary attribute. A non-string/number/boolean attribute value is now dropped with a warning.

### `createFlagGuard` evaluates asynchronously and refuses statuses outside 400–599 (`@setu-ts/feature-flags-plugin`)

The guard awaits `isEnabledAsync` when the resolved service exposes it, so a flag whose synchronous
answer is a cold-context fallback no longer refuses the first request; a service with only
`isEnabled` still works. `statusCode` must be an integer from 400 to 599 — anything else throws a
`RangeError` when the guard is created, whether or not `fallback` is set. The refusal title now
names the status served: 401 `Unauthorized`, 403 `Forbidden`, 404 `Not Found`, 410 `Gone`, 451
`Unavailable For Legal Reasons`, 503 `Service Unavailable`, `Error` for any other status in the
range.

### Resilience refuses unusable timeouts and bulkhead limits (`@setu-ts/resilience-plugin`)

`wrap({ timeout })` must be a finite number above 0 and at most 2147483647 ms, and a bulkhead
policy's `maxConcurrent` a safe integer of at least 1 (or `Infinity`) and `maxQueue`, when set, a
safe integer of at least 0 (or `Infinity`) — anything else is a `RangeError` at `wrap()`, and at
`ResiliencePlugin` registration for `defaultBulkhead`. `Infinity` still means "no limit" for both
bounds. A configuration that previously booted with a timer that would fire at once, a bulkhead that
would hang its callers, or a limit `NaN` silently disabled, now fails loudly.

### `QueuePlugin` waits for running jobs when the application stops (`@setu-ts/queue-plugin`)

`app.stop()` no longer abandons running jobs: the queue stops intake and, in its own `onStopping`
hook while the application still serves, waits up to `drainTimeoutMs` — a new option, default 10000,
a whole number from 0 to 2147483647, `0` does not wait, anything else a `RangeError` from
`QueuePlugin(...)` — for the in-flight reserve tasks, recurring ticks and dispatched processors; an
idle SQS long poll is cancelled rather than waited out. The adapter disconnects at `onClose`, and
`add()` keeps working until then. Past the bound one `queue drain timed out` warning carries the
number of running processors and the bound; Redis, SQS and RabbitMQ redeliver those jobs, the memory
adapter loses them with the process. A plugin registered before the queue has its `onStopping` run
after the queue's wait (hooks run LIFO), so a service-discovery deregistration can be delayed by up
to the bound while the application keeps serving. Budget the drains together — queue
`drainTimeoutMs` (summed over every named `QueuePlugin`, which drain one after another) + kernel
`drainTimeoutMs` + hooks ≤ grace − pre-stop: with `QueuePlugin` on the generated manifests keep both
drains at their 10 000 ms defaults (10 + 10 + 5 = 25 s); the 20 000 ms kernel figure holds only
without `QueuePlugin`.

### A directly built `SecretsService` expires its read cache (`@setu-ts/secrets-plugin`)

A directly built `SecretsService` now defaults its clock to `performance.now()`, so
`cacheTtlSeconds` expires read-cache entries instead of caching them forever — the previous default
(a stub returning `0`) never expired, so a secret changed outside the process stayed cached for the
process's lifetime. Reads reach the provider again after each TTL. `SecretsPlugin` still passes the
runtime's monotonic clock when one is available, so plugin-built services behave as before.

### A session re-read for another user is anonymous (`@setu-ts/auth-plugin`)

- **`signIn.refreshPrincipal` must return the session's own user.** A returned principal whose `id`
  differs from the signed-in one now makes the request anonymous, as `null` does; before, the
  request was signed in as that other user. A re-read that changes the id on purpose should end the
  session (`IAuthSessionService.signOut`) and sign the new user in. Return the id in the type the
  session stored (`'1'` and `1` differ).
- **A class instance or ORM document returned by the re-read no longer brings its other own
  properties onto `ctx.request.user`** — only the principal fields are read from it. Return a plain
  object carrying the extra fields the request needs, or read them by `id` from your own store.

### Refresh re-reads the user, tenant cache keys, cache TTLs and the unit of work (`@setu-ts/auth-plugin`, `@setu-ts/multi-tenancy-plugin`, `@setu-ts/cache-plugin`, `@setu-ts/database-plugin`)

- **Pass `resolvePrincipal` to `RefreshTokenService`** — it is required now, and re-reads the user
  at every refresh. Return the user's current principal (`id` must match the stored one) or `null`
  to refuse; a `null` or a mismatched `id` revokes the whole token family, plus its paired access
  tokens when `accessTokenRevocationStore` is set. `(stored) => stored` keeps the old snapshot
  behaviour, though the family cap below still applies. A custom store must persist the new required
  `familyExpiresAt`; a refresh token stored before the upgrade has none, so its refresh is refused
  and that user signs in again. A rebuilt principal decides the minted roles, permissions and
  claims; `scopes` and `actor` always come from the stored principal. `refreshTokenFamilyMaxAge`
  (default `'30d'`) fixes one sign-in's absolute family lifetime; rotation never extends it.
- **Tenant cache keys change format.** `prefixCacheKey(tenantId, key)` now returns
  `<tenantId.length><separator><tenantId><separator><key>` (`'4:acme:users:list'` with the default
  separator). Existing tenant-prefixed entries are not found after upgrading — re-seed the cache;
  the first reads are cold.
- **Only `GET` and `HEAD` requests are cached.** Any other method runs the route untouched — no
  lookup, no store, no coalescing, no `X-Cache` header. An application that relied on the middleware
  for other methods must not keep that assumption; call the cache store itself if it needs the value
  cached.
- **Zero-or-less TTLs store nothing.** On the memory and Redis stores, `ttlSeconds` of zero or less
  removes the entry under the key (Redis used to store it with no expiry: omit the TTL to keep an
  entry until it is evicted); a fractional TTL is kept to the millisecond (Redis receives
  `PX <ms rounded up>`); `NaN` or an infinite TTL throws `RangeError` on those stores, as does a
  non-finite `defaultTtl` or `cacheMiddleware` `ttlSeconds` when it is built.
- **The memory store round-trips values through JSON.** A `Date` reads back as its ISO string;
  mutating a value after `set`, or a `get` result, no longer changes the cache; a value with no JSON
  form (`undefined`, a function, a `BigInt`, a cycle) makes `set` throw `TypeError`. Cache only
  JSON-shaped values, and re-hydrate a `Date` (or any class instance) after `get`.
- **The unit of work no longer has `commit()` or `rollback()`.**
  `IDatabaseService.transaction(work)` is the only way a transaction is finalized: it commits when
  `work` returns and rolls back when `work` throws. Remove the call; return to commit, throw to roll
  back.
- **Rate-limit counters restart once.** Counter keys changed to
  `p:<length of policyName>:<policyName>|w:<windowMs>|<keyGenerator(ctx)>` — limiters sharing one
  `store` count separately unless they have the same `policyName` AND the same `windowMs`. Existing
  counters do not carry over.

### The Workers KV cache follows the `ICacheStore.set` TTL rule (`@setu-ts/cloudflare-plugin`)

`KvCacheStore` now refuses a non-finite `defaultTtlSeconds` at construction — and so at plugin
registration — and a non-finite `ttlSeconds` on `set`, with
`RangeError('cache TTL must be a finite number of seconds or omitted, got <value>')` before any KV
call, and deletes the key, writing nothing, for a TTL of zero or less instead of writing an
already-expired envelope. Fractional TTLs keep their behaviour.

### Response media types, single-use components, `onWarning`, `documents` and the `Authorization` header (`@setu-ts/common`, `@setu-ts/openapi-plugin`)

- **A route response can name its media type:**
  `response: { 200: { content: { 'application/pdf': {} } } }` (the `content` map on
  `RouteResponseDocumentation`, each entry a `RouteMediaTypeDocumentation` — an entry with no
  `schema` is the OpenAPI 3.1 form for raw bytes). A `schema` and a `content` on the same response
  entry are refused at document build with `OpenApiDocumentOptionsError` naming the route and
  status. On the exported `OpenApiResponse` type, `.schema` on a media-type entry
  (`content['application/json'].schema`) is now optional (`OpenApiSchemaObject | undefined`),
  because a media type may be documented with no schema (raw bytes); a consumer that reads it
  without a null check no longer compiles under `strict` — the way out is a `?.` or a presence
  check.
- **Documents lose single-use components named `<Root><Property>`.** An anonymous definition
  referenced exactly once (or one that is a primitive, a nullable primitive or an enum) is now
  inlined; its content moves inline. A generated client that imported such a type name loses it; the
  way out is `.meta({ id })` on that child.
- **Documents drop components nothing references.** A `components.schemas` entry no operation
  reaches through a `$ref` (directly or through another emitted component) is no longer emitted —
  for example the body an upload route now inlines flat. A schema registered through `addSchema` is
  always kept. A generated client that imported such an unused type loses it; the way out is to
  register the schema with `addSchema`.
- **`onWarning`** (a `OpenApiGeneratorOptions` callback) is the plugin's warning channel: a
  hand-declared `Authorization`, `Accept` or `Content-Type` header parameter is dropped from the
  operation's parameters with one warning per route (OpenAPI 3.1 says such a parameter "SHALL be
  ignored", and Swagger UI draws it but never sends it), and a named document that matches no route
  warns once. `OpenApiPlugin` sets it to the registered logger's `warn` when none is given and a
  logger is registered; unset, a standalone generator's warnings are discarded. The way out for the
  dropped header is a security scheme.
- **`documents`** publishes part of the API as its own document, listed in the same Swagger UI:
  `OpenApiPluginOptions.documents` is a record of `OpenApiDocumentDefinition` (`prefixes` matched at
  a segment boundary, plus `endpoint`, `title`, `version`, `description`, `servers`,
  `securitySchemes`, `security`, `deriveSecurity` — unset fields inherit the plugin's). A name must
  match `^[a-z][a-z0-9-]*$` and not be `default`; a string prefix must not end with `/` or contain
  `*` (the springdoc `'/api/v1/**'` habit is refused at construction rather than matching nothing).
  Each is served at its own endpoint (default `/openapi/<name>.json`) and excluded from every
  document; `OpenApiService.getDocument(name)` returns one — it is a method on the class, not on the
  `IOpenApiService` interface a capability lookup returns. The Swagger UI lists the whole document
  first (primary) and each named one through `urls`; `SwaggerOptions` gains `primary` (a document
  name, refused at construction when unknown) and `persistAuthorization` (default `false`, passed
  through — it keeps the Authorize credentials in the browser's `localStorage`). An app that
  hand-wrote a picker page can delete it.
- **An operation that names an undeclared scheme is refused at build.** A security requirement on an
  emitted operation (a route's own `schema.security`, or one derived from its middleware) that names
  a scheme the document's `securitySchemes` do not declare now fails the start (the whole document
  and every named document are built at start-up) with `OpenApiDocumentOptionsError`, reason
  `document-security`, naming the document, the method and path, and the scheme. Such a document was
  invalid OpenAPI: Swagger UI showed a lock with no Authorize entry for it. A named document with
  its own `securitySchemes` is checked against those. The way out is to declare the scheme in that
  document's `securitySchemes`, or to name a declared one in the route's `schema.security`.
- **Upload routes are documented as multipart.** A route that uploads through
  `createUploadMiddleware` from `@setu-ts/storage-plugin` changes from `application/json` (or the
  form media types) to `multipart/form-data` only in the document: the generator reads the upload
  brand the middleware carries and documents its field as a binary file. A document patched by hand
  for this can drop the patch. An app that wants a JSON document for such a route sets
  `schema.excludeFromDocument` and contributes its own path through the document it builds
  (`getSpec()`), as it does today.

### `formJson` (`@setu-ts/validation-plugin`)

`formJson(schema)` from `@setu-ts/validation-plugin/zod` parses and documents a JSON part of a form:
a string part is parsed with `JSON.parse` and validated with `schema`, a non-string part (the same
route's `application/json` arm) is validated with `schema` directly, and a parse failure is one
`custom` issue on the field, `Expected a JSON value`. The handler receives the parsed object. The
part is documented as the inner object (not the wrapper's string input) and carries
`encoding: { [field]: { contentType: 'application/json' } }` on the multipart and urlencoded arms
(OpenAPI 3.1.1: `encoding` applies to both), or on the multipart arm only when the body has a file
field. A route that parses the string by hand keeps working.

### The Bearer challenge, `strategies`, `resourceHosts` and the grant-outage status (`@setu-ts/auth-plugin`)

- **A `401` to a request that carried the API-key header has no Bearer challenge, and
  `requireAuth({ strategies: ['api-key'] })` makes a route accept only API keys and send no Bearer
  challenge.** `RequireAuthOptions.strategies` is the names of the strategies whose principal the
  route accepts (built-in names: `jwt`, `issuers`, `api-key`, `session`, `auth-session`, or a
  caller-supplied strategy's `name`); unset means any, as today, and an empty list is refused when
  the guard is built. A principal authenticated by a strategy that is not listed is treated as
  unauthenticated (`401` `authentication-required`, beside the `credentials` check). A strategy name
  with a typo refuses every request on that route with `401`, which is loud. The recorded strategy
  applies only while `ctx.request.user` is the principal the plugin recorded: application middleware
  that replaces the principal leaves the stale name behind, and the swapped principal is refused
  with `401`; a custom `IAuthService` that lacks `authenticateWithSource` records no strategy, so
  every request on a `strategies` route is refused with `401`.
- **`resourceServer.resourceHosts`** serves the metadata and challenge for each tenant host, and
  accepts a token whose `aud` is that host's resource: when set, a request whose origin differs from
  `resource`'s and for which the predicate returns `true` is served the metadata document and a
  challenge whose `resource_metadata` points at the request's host (path unchanged), and a token
  whose `aud` is that substituted resource is accepted on that host's requests only. The predicate
  receives the request's `RequestOrigin`; a throw, or a result other than `true` (a Promise from an
  async lookup, any non-boolean), is treated as `false` and warned once, and a substituted URL that
  fails the `resource` URL check falls back to the fixed value, warned once per origin (the warned
  set evicts like the cache). The predicate runs before the per-origin cache on every challenge and
  metadata request for a non-base host, and on every bearer request to one when `issuers` is
  configured, so a host the application stops accepting is refused on its next request; the bounded
  LRU (1,000 entries) holds only the built document, never the predicate's answer.
- **A client sees `503` where it saw `403` during a grant-store outage.** When a scoped grant source
  times out, fails, or exceeds its grant limit, the scoped and policy guards answer `503`
  `Service Unavailable` (`Authorization grants could not be resolved.`) instead of `403`; access is
  never granted on any of them, and the reason is still reported at `error`.
  `requirePolicy('scoped-rbac', …)` answers `503` only when its target carries `context` (the
  request context the evaluator marks); a target that omits `context` answers `403`. The way out for
  an app that wants `403` is to catch in its grant source and return `[]`.

### Page policy intents, public-file `304`/`HEAD` (`@setu-ts/react-router-plugin`)

- **A page policy can name the action intents it guards:** `PagePolicy.intent` is one intent or a
  list of them; when set, the policy runs only on action requests whose body names one of them,
  fail-safe on a missing, garbled or unreadable field, and `on` must be `'action'` or unset (an
  `on: 'all'` policy with an `intent` list, or an empty `intent` list, refuses registration). An app
  with a hand-written intent check in its middleware keeps it.
- **React Router public files answer conditional requests:** a file whose stat carries an `mtime`
  now carries `ETag` and `Last-Modified` and answers `304` with those validators and no body when
  the request's `If-None-Match` or `If-Modified-Since` matches, so revalidations get `304`; a file
  with no `mtime` gets neither validator, and only `If-None-Match: *` is answered `304` for it. The
  shared helpers `computeETag`, `shouldReturn304` and `formatHttpDate` moved to `@setu-ts/common`
  (`common/src/static/conditional.ts`), and `@setu-ts/static-plugin` now uses them too. Both file
  servers honour `If-Modified-Since` only as an HTTP-date (RFC 9110 §5.6.7: IMF-fixdate, or the
  obsolete RFC 850 and asctime forms) and ignore any other value, an ISO 8601 date included, which
  they used to compare; a client that sent an ISO date gets `200` where it got `304`, and the way
  out is the HTTP-date the `Last-Modified` header carries.
- **`HEAD /robots.txt` answers the file's headers** (no body) instead of rendering the page: the
  catch-all registers `HEAD` with the public-file stage, and the kernel strips the body.

### `localization` and `REQUEST_LOCALIZER` (`@setu-ts/full-stack-starter`)

`createFullStackApp({ localization })` registers `LocalizationPlugin(options.localization)` (a gated
arm), and with it set the starter also registers the request-bound `REQUEST_LOCALIZER`
(`requestServiceToken<ILocalizer>('starter.request-localizer')`, whose factory is
`localizerFor(ctx)`), so a loader reads the request's localizer with
`getService(context, REQUEST_LOCALIZER)` and kernel code with
`resolveRequestService(ctx, REQUEST_LOCALIZER)`. An app that registers the plugin after the starter
keeps working; it must not also pass the option — a duplicate plugin name throws at startup.

### `@ApiResponse({ content })` (`@setu-ts/decorator-plugin`)

`ApiResponseConfig` gains `content?: Readonly<Record<string, RouteMediaTypeDocumentation>>`, the
response media types keyed by media type, emitted as the OpenAPI response's `content` object (for
example `application/pdf` for a download route).
`@ApiResponse({ status: 200, content: { 'application/pdf': {} } })` reaches
`schema.response[200].content`.

### The MCP route documents what it serves (`@setu-ts/mcp-plugin`)

The document stops listing `GET`/`DELETE /mcp`: both carry `schema: { excludeFromDocument: true }`
(MCP 2026-07-28 says a server that supports only that revision SHOULD answer them with `405`, so
they are not operations a client can call). `POST /mcp` is documented with a branded JSON-RPC 2.0
request body (`jsonrpc: '2.0'`, `method`, optional `id` (a string or an integer), optional `params`)
and responses `200` with `content` `application/json` and `text/event-stream`, `202` (a
notification), `400` (a JSON-RPC error, including an empty batch, a batch over 100 messages, or a
batch carrying a 2026-07-28 request), `401` (not authenticated), `403` (origin not allowed, or the
caller lacks the privileges the tool requires), `406` (the `Accept` header lacks either content
type), `413` (the body exceeds the size limit), `415` (the `Content-Type` is not `application/json`)
and `500` (an internal server error). A JSON-RPC batch is a legacy-era form: one of 1 to 100
messages, none of them a 2026-07-28 request, is passed to the SDK. The schemas are plain JSON Schema
objects branded with `withJsonSchema` from `@setu-ts/common`, which `ZodToOpenApi.transform` passes
through verbatim (a deep-frozen copy) before its Zod check.

### Security headers send Cross-Origin-Opener-Policy (`@setu-ts/http-security-plugin`)

`HttpSecurityPlugin()` and `securityHeadersMiddleware()` now send
`Cross-Origin-Opener-Policy: same-origin-allow-popups` by default. A page opened by another origin
no longer keeps a handle on it. A popup your application opens keeps `window.opener` while it shows
pages without a conflicting policy, but a popup sign-in or checkout that leaves for another origin
and returns to a callback page of yours loses it there: set
`Cross-Origin-Opener-Policy: unsafe-none` on that callback route's response
(`ctx.response.header('Cross-Origin-Opener-Policy', 'unsafe-none')`). A page that is opened by a
cross-origin site and must talk back to it through `window.opener` turns the header off:
`crossOriginOpenerPolicy: false` (inside `headers` for `HttpSecurityPlugin()`, at the top level for
`securityHeadersMiddleware()`).

### A nonce-based CSP for full-stack projects (`@setu-ts/cli`, `@setu-ts/react-router-plugin`)

A new full-stack project sends a nonce-based Content Security Policy. An existing project adopts it
in four edits:

1. In `setu.config.ts`, add
   `contentSecurityPolicy: { nonce: true, scriptSrc: "'self' 'strict-dynamic'", … }` to
   `httpSecurity.headers`, with `reportOnly` only under the Vite development server
   (`reportOnly: ssr !== undefined && 'mode' in ssr && ssr.mode === 'development'`). The
   `setu.config.ts` of a project generated with `setu new --template full-stack` holds the full
   policy to copy. In browsers that apply `form-action` to redirects (Chromium does), its
   `formAction: "'self'"` blocks the redirect to an OIDC provider's end-session endpoint: a project
   using `rpInitiatedLogout` adds that origin (and the `postLogoutRedirectUri` origin, when it is
   not its own and the provider redirects straight back) to `formAction`.
2. Add `app/lib/nonce.ts` exporting
   `export const NonceContext = createContext<string | undefined>(undefined);` (`createContext` from
   `react`).
3. In `app/entry.server.tsx`, take the fifth `loadContext` argument and read
   `const nonce = loadContext.get(cspNonceContext) ?? undefined;` (`cspNonceContext` from
   `@setu-ts/react-router-plugin`). Build `const nonceProps = nonce === undefined ? {} : { nonce };`
   and spread it on `<ServerRouter {...nonceProps} />` and into the `renderToReadableStream`
   options: `nonce={nonce}` does not type-check under `exactOptionalPropertyTypes`, which generated
   projects turn on. Wrap the `<ServerRouter>` in `<NonceContext value={nonce}>`, importing
   `NonceContext` from `~/lib/nonce.ts`.
4. In `app/root.tsx`, import `NonceContext` the same way, read `useContext(NonceContext)` and put it
   on the inline theme script as `nonce={nonce}`, with `suppressHydrationWarning` on the `<script>`.

Until all four are in, keep `reportOnly: true`: the browser console then names what the policy would
block.

### A CSP nonce on `setu add view` pages (`@setu-ts/cli`)

A new `setu add view` puts the request's CSP nonce on the layout's two inline scripts (the theme
script and the toggle). Running it again does not rewrite an existing view, so a project that ran it
before 0.14.0 and turns on a nonce-based CSP makes three edits; until then both scripts are blocked:
the page stays light whatever the visitor's system or stored theme, and the toggle does nothing.
(With `reportOnly: true` nothing is blocked; keep it until the edits are in.) Once they are in, the
page is sent `Cache-Control: private, no-store`, as any response that reads the nonce is:

1. In the views controller, pass the nonce to the page:
   `renderView(ctx, Home, { nonce: cspNonceOf(ctx) })` (`cspNonceOf` from `@setu-ts/common`).
2. In `src/views/home.tsx`, take `{ nonce }: { nonce?: string | undefined }` and pass it on:
   `<Layout title='Welcome' nonce={nonce}>`.
3. In `src/views/layout.tsx`, take `nonce?: string | undefined` in the props and put `nonce={nonce}`
   on both `<script>` elements.

### Static files stay inside `root` (`@setu-ts/static-plugin`)

A `.br`/`.gz` sidecar, an index file and the `fallback` file are served only when their real path is
inside `root`. A symlink that points outside now answers as missing: a sidecar is skipped and the
original served, an index or fallback answers 404. To keep serving such a file, copy it into `root`
or point `root` at a directory that contains the link's target; there is no option to turn the check
off. The check reads real paths through the file system's `realPath`; a custom file system without
it gets the lexical `..` check only.

`maxBufferBytes` must be a finite, non-negative number. A value read from an unset variable
(`Number(process.env.X)` is `NaN`) now throws a `RangeError` when the plugin starts on a runtime
with a file system, where it used to buffer every file whole: give the variable a value or leave the
option out (1 MiB).

A file whose stat has no `mtime` now gets no `ETag`, and only `If-None-Match: *` is answered `304`
for it (it used to get a weak `W/"size"` tag). The Node and Bun adapters always report `mtime`, and
Deno does where the platform has one; a custom `IFileSystem` gets validators back by returning
`mtime` from `stat`.

`If-Range` now follows RFC 9110 §13.1.5: a resumed download (`Range` with `If-Range`) gets a 206
only when `If-Range` is a strong tag equal to the current `ETag`. A date is never trusted: a file
rewritten within the same second, or a `.br`/`.gz` file written beside its source, keeps it.
Anything else gets the whole file. A client that resends the strong `ETag` it was given resumes as
before. A deployment with `etag: false` used to resume any `If-Range` request; it now sends the
whole file, so keep `etag` on where downloads must resume. A `HEAD` request with a `Range` now gets
the full file's headers (`200`) rather than a `206` (or a `416` for a range it cannot satisfy), as
RFC 9110 §14.2 defines Range for `GET` only.

`compressed: false` now also stops `.br`/`.gz` negotiation for a directory's index and the
`fallback`, which used to serve their sidecars anyway. Nothing to change unless you relied on that;
to serve them compressed, leave `compressed` on.

### Security header options are checked at startup (`@setu-ts/http-security-plugin`)

`HttpSecurityPlugin()` and `securityHeadersMiddleware()` now throw a `RangeError` when they are
constructed if a header option holds a control character other than TAB (a line break, NUL, DEL or
another C0 control) or a character above U+00FF, unless the headers are turned off with
`enabled: false`. Such a value used to pass and then fail every response with a 500. Remove the
character, and write every non-ASCII host in its punycode form (`bücher.example` is
`xn--bcher-kva.example`): a character above U+00FF is refused, and one between U+0080 and U+00FF is
accepted, but write it in punycode too.

### Upgrade `ws` to 8.23.0 or later (`@setu-ts/runtime`, `@setu-ts/cli`)

`@setu-ts/runtime`'s optional `ws` peer, the Node WebSocket server (websocket-plugin uses it on
Node), now requires `^8.23.0`: every `ws` 8.x below 8.23.0 has GHSA-37g9-w4hg-h9qr (memory
exhaustion through unbounded automatic pong replies). Raise `ws` in your `package.json` to `^8.23.0`
and reinstall; nothing else changes. Until you do, package managers differ: npm upgrades a `^8.x`
range to 8.23 on its own but refuses to install (ERESOLVE) when `ws` is pinned to an older exact
version; pnpm warns and keeps the old version; Bun keeps the old version without a warning. A
project `setu add websocket` wrote earlier keeps its `^8.18.0` range, so this edit is the fix there
too.

### Rename `SchedulerPlugin`'s `timezone` option to `timeZone` (`@setu-ts/scheduler-plugin`)

`SchedulerPlugin({ timezone })` is now `SchedulerPlugin({ timeZone })`, the spelling `Intl` and the
per-job option use. An options object that still has a `timezone` key throws
`SchedulerPlugin: the 'timezone' option was renamed to 'timeZone' in 0.14.0; pass timeZone instead`
when the plugin is created, whatever the key's value, so a forgotten rename cannot silently run your
jobs in UTC. Rename the key, or delete it if it was `'UTC'`, which is still the default (before
0.14.0 every other value was refused). Other zones are accepted now: `'Europe/Berlin'` runs every
cron job on Berlin's clock unless the job sets its own `timeZone`, and a name that is not an IANA
zone, an offset such as `'+01:00'`, or `null` is refused.

### Malformed WebSocket handshakes are refused on Deno and Workers (`@setu-ts/runtime`)

Deno and Workers now refuse a handshake that Node's `ws` refuses, before the connection opens. A
`Sec-WebSocket-Key` that is not 16 bytes of base64 gets 400. Deno answers a `Sec-WebSocket-Version`
other than 13 or 8 with 400, and Workers answers one other than 13 with 426. Before, Deno upgraded
both, and on Workers the route's `onOpen` and `onClose` ran before the platform refused them. On
Workers the check sees the headers the Worker receives: only requests from the edge are checked, a
Worker-to-Worker socket over a service binding or Durable Object stub opens as before, and in local
`wrangler dev` or behind a gateway Worker that rebuilds the handshake the original headers never
arrive. How the Cloudflare edge itself presents a client's handshake has not been verified. A client
that sends a real handshake, as every browser does, sees no change; a hand-written test or script
that sends `Upgrade: websocket` without a valid key and version now gets the refusal on Deno, and on
Workers for edge requests whose headers reach Setu as sent (not through `wrangler dev` or a gateway
Worker that rebuilds them).

### A missing R2 object is `StorageObjectNotFoundError` (`@setu-ts/cloudflare-plugin`)

`R2Storage.get` and `getStream` throw `StorageObjectNotFoundError` from `@setu-ts/common` for an
object that does not exist, and `CloudflareObjectNotFoundError` is removed. Replace
`instanceof CloudflareObjectNotFoundError` with `instanceof StorageObjectNotFoundError`; its `key`
is the path you passed (without the store's prefix). Code that matched the old `name` or message
(`R2 object '…' does not exist.`) matches `StorageObjectNotFoundError` and
`Storage object not found: <path>` now. A route that lets the error through now answers 404 rather
than a masked 500.

### Raise the Workers toolchain pins (`@setu-ts/cli`)

A Workers project generated before 0.14.0 pins `"wrangler": "~4.148.0"`, whose miniflare installs
undici and sharp versions with High advisories. Raise it to `"wrangler": "~4.153.0"` and
`"@cloudflare/workers-types"` to `"^5.20261023.1"` together, since wrangler declares a peer range on
the types, then reinstall. New projects get these pins.

### Pass `waitUntil` to `RuntimePlugin` on Workers (`@setu-ts/runtime`, `@setu-ts/cloudflare-plugin`)

```typescript
import { env, waitUntil } from 'cloudflare:workers';

createApplication({ plugins: [RuntimePlugin({ env, waitUntil }), CloudflarePlugin({ env })] });
```

`RuntimePlugin({ waitUntil })` keeps the kernel's asynchronous `ctx.defer` cleanups alive after a
client leaves (without it workerd may cut them off), and `CloudflarePlugin` uses the same function
when its own `waitUntil` is omitted. An existing `CloudflarePlugin({ waitUntil })` keeps working and
wins. Pass the module import, never one request's `ctx.waitUntil`.

### Workers queue consumers need a dead-letter target (`@setu-ts/cloudflare-plugin`)

`queue.process()` on a Workers queue now throws `CloudflareUnsupportedError` unless the queue arm
says where an exhausted job goes (a `deadLetterQueue` naming the queue's own binding fails
`app.start()`):

```typescript
CloudflarePlugin({
  env,
  waitUntil,
  queue: { binding: 'JOBS', maxRetries: 3, deadLetterQueue: 'JOBS_DLQ' }, // or deadLetterQueue: false
});
```

`deadLetterQueue` names a Queues producer binding (add a `[[queues.producers]]` stanza for it), or
`false` discards exhausted jobs with one warning each. `maxRetries` must equal the consumer's
`max_retries` in `wrangler.toml` (both default to 3), and be a whole number from 1 to 100: anything
else throws a `RangeError` at startup. `maxDelaySeconds` must be a number from 0 to 86400 (a
fraction is floored where it caps a retry); anything else, such as a larger value an earlier release
accepted, now throws a `RangeError` at startup, so remove the option or set it within range. A job's
attempt budget is now `min(maxAttempts, maxRetries)` (with a `maxAttempts` below 1 or not whole
counted as `max(1, floor(maxAttempts))`), one fewer than the platform's deliveries, so a failed
dead-letter send can be retried; a larger `maxAttempts` is capped with one warning per job name.
`onFailed` now runs once on the final attempt. Keeping a `dead_letter_queue` in `wrangler.toml` as
well is recommended. A Worker that only adds jobs needs nothing.

### The edge cache stores nothing per visitor (`@setu-ts/cloudflare-plugin`)

`cacheApiMiddleware` follows `cacheMiddleware`'s rule. A response with `Cache-Control: private` or
`no-store` is no longer stored, **including `private=Set-Cookie`**, which Cloudflare's own docs
suggest for caching a response that sets a cookie; the middleware logs one warning naming that
header. Drop `Set-Cookie` from cacheable responses instead. A request carrying `Authorization` or a
cookie is served only an entry that says `public` and does not vary on `Cookie` or `Authorization`;
set `credentialCookies` to the cookies that identify a visitor if an analytics cookie should not
make a request uncacheable. `ttlSeconds` now writes `max-age=N` without `public`, so return
`Cache-Control: public, …` yourself for a response a signed-in visitor may share.
`assessCacheability` reports the new `'private'` refusal and reports `'set-cookie'` whenever
`Set-Cookie` is present; an exhaustive `switch` over `CacheRefusal` needs the new member. Evict
after a write with `purgeCacheApi({ url, locales })`.

### WebSocket rooms on Workers need the Durable Object arm (`@setu-ts/websocket-plugin`)

On Cloudflare Workers, `ws.room()` and `ws.peek()` throw `WebSocketRoomsUnavailableError` unless
`CloudflarePlugin({ durableObject: { binding } })` is registered with its exported hub class (see
the cloudflare-plugin README). Before, rooms on Workers silently reached only one member per Worker.

A custom `IRealtimeBackplane` transport that rebuilds a `RealtimeFrame` from the fields it knows,
rather than forwarding the whole object, must also carry the new optional `exceptIds` (a list of
connection IDs, `@setu-ts/common`). Without it, a Workers sender whose broadcast excludes another
member can receive that broadcast twice. The shipped transports forward the whole frame.

`WebSocketPlugin()` now throws for a negative, infinite or `NaN` `heartbeatMs` or `idleTimeoutMs`,
and for a `heartbeatMs` above 2147483647. Use `0` to disable either; a value read from the
environment needs a numeric default.

### Durable Object lock TTL, binding kinds (`@setu-ts/cloudflare-plugin`)

`DurableObjectLock.acquire` throws a `RangeError` for a TTL that is not a whole number of
milliseconds from 1 to 2147483647 (it used to grant every caller for `Infinity`, `NaN`, zero or a
negative value). `isKvNamespace` refuses an R2-shaped binding, and `bindings.d1()` and
`bindings.service()` throw `CloudflareBindingMissingError` for a binding of another kind.

### Broker and queue bounds, health and delivery (`@setu-ts/messaging-plugin`, `@setu-ts/queue-plugin`, `@setu-ts/realtime-backplane-plugin`)

- RPC failures served by `errorHandler` change from 500 to 504 (`RequestTimeoutError`) or 502
  (`RemoteHandlerError`). Remote text stays on `remoteMessage`, outside the response. A custom
  response can catch and rethrow an application `HttpError` as before. RabbitMQ enqueue failures now
  distinguish definite refusal (503) from a lost confirmation or deadline (504).
- Service Bus `publishTimeoutMs` now defaults to 15000 ms over the entire send including retries. It
  aborts on expiry with `PublishTimeoutError` (504); a send outage is also 504 because a previous
  attempt may have arrived. Set 0 or a larger value for longer sends. `retryOptions` keeps its
  meaning inside the bound. The refusal codes `UnauthorizedAccess`, `MessagingEntityNotFound`,
  `MessagingEntityDisabled`, `MessageSizeExceeded` and `QuotaExceeded` take precedence over
  `retryable`, including an SDK `UnauthorizedAccess` with `retryable: true`. Refusals are returned
  unchanged and do not mark the data plane down. An `AggregateError` stays a refusal only when its
  last inner error has one of these refusal codes; every other aggregate is an outage, even with a
  final `SessionLockLost` and `retryable: false`. For non-aggregate errors, outages are
  `retryable: true`, codes `ServiceCommunicationProblem`, `ServiceTimeout` or `ServiceBusy`, and
  socket codes `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `EPIPE`,
  `ENOTFOUND` and `EAI_AGAIN`. The fallback applies only when `code` and `retryable` are undefined
  and `statusCode` is not a number. Status-only errors with a numeric `statusCode` are returned
  unchanged without changing reachability evidence. `maxConcurrentCalls` defaults to 1, so existing
  ordering stays intact; opt into 1–1000 for throughput, allowing later messages to run first. A
  reply inbox expires after five idle minutes, including during a longer receive-side outage. A
  receive report of `MessagingEntityNotFound`, or a send confirming the shared reply topic is
  missing, invalidates the local cached inbox; the next request recreates it once the shared reply
  topic exists (a missing topic fails the request with `ReplyInboxUnavailableError` when the refusal
  arrives within `timeoutMs`; the broker creates no topics). Requests already in flight may still
  time out. A request whose inbox is retired while it opens waits for the next one, and is refused
  after three in a row. `disconnect()` waits at most 5 s for reply-inbox cleanup still in flight,
  then logs one warning and continues; an inbox open that answers later is still closed. Transient
  receive errors retain the inbox; clean shutdown deletes it. No option changes are needed.
- On every built-in `@setu-ts/messaging-plugin` broker (not a `custom` adapter),
  `RequestOptions.timeoutMs` now counts from the `request()` call, so it also covers opening the
  reply inbox and publishing, and a request still waiting for its inbox is rejected on disconnect. A
  slow first inbox open uses part of the budget: raise `timeoutMs` if a first request after start
  needs more. The Cloudflare `WorkersBroker` is unchanged.
- Service Bus evidence now includes real publish outcomes (including timeouts), receive outages only
  from source `receive`, and delivered application and reply-inbox messages. Consume-only services
  become not-ready on receive transport outages, recovering on a successful publish, delivery or
  positive management probe. Exclude `messaging` through
  `HealthPlugin({ readiness: { exclude: ['messaging'] } })` to keep them in rotation.
- Pub/Sub create-path gRPC code 5 becomes `PubSubTopicMissingError` naming the source topic and
  subscription; the original code is on `cause.code`. A proven missing dead-letter topic still gives
  `PubSubDeadLetterTopicMissingError`. Its topic inspection now ends within 1500 ms. The prerelease
  SDK facade drops unused `PubSubSdkModule.topic().exists?`; substitute SDK modules provide
  `getMetadata` for inspection. The transport's `IPubSubTransport.topicExists` remains supported.
- Custom brokers use `ICustomMessageBroker`. Publish options are always validated, including
  reserved headers, even for an instance implementing the full internal adapter. Existing
  `publishWithHeaders` continues to carry producer tracing. The wrapper now calls `subscribe` (which
  must populate `MessageMetadata.headers`) rather than `subscribeWithHeaders`, and derives
  reachability from `isHealthy` rather than a custom `reachability`. Without a header channel the
  broker behaves as before, warning once when non-empty trace headers would be dropped. Confirm
  `ISubscription.fanOut` for independent copies.
- Queue reserve failures move from error on every tick to warn once per name and episode, then info
  with a failure count on recovery (error remains the fallback when warn is absent). Update alert
  severity/volume expectations. The `error` metadata on every queue loop-failure line
  (`queue reserve failed`, `queue poll failed`, `queue recurring failed`,
  `queue depth-probe failed`, `queue recurring enqueue failed`) now uses one-line `describeError`,
  including the error name and available classifiers/causes, with URL userinfo masked and no stack
  field added. Job-error reports keep their existing format. The optional `health.probeCacheMs`
  (5000 ms, 0 disables caching) and `health.probeTimeoutMs` (2000 ms) preserve the previous
  defaults; failures remain cached. `retryDelayMs` adds a fixed or callable delay for every adapter;
  omission or `undefined` keeps existing exponential backoff. Only a function or a finite
  non-negative number is accepted. Other runtime types (including `null`, numeric strings, objects
  and booleans) and invalid numbers throw `RangeError` synchronously at `QueuePlugin(...)` and
  `QueueService` construction; convert environment strings to numbers before supplying them.
- SQS's SDK path now probes all distinct configured queue URLs with `GetQueueAttributes` for
  `QueueArn`, explicitly selecting a separate one-attempt SDK client rather than matching the
  attribute list. Each request forwards `abortSignal` and aborts on expiry. Its per-call bound is
  `min(1500, floor(0.75 * health.probeTimeoutMs))` ms: 1500 ms with the default 2000 ms outer bound,
  750 ms with a configured 1000 ms. A hung endpoint reads down before the outer timeout. A missing
  queue or outage makes readiness fail; `sqs:GetQueueAttributes` is needed to detect a missing
  queue, even for a name configured to discard. Readiness can pass without that permission because
  403 proves reachability; redrive-policy reads still need the permissions in the next section.
  `HealthPlugin.readiness.exclude` can exclude the queue indicator. Other SQS commands and SNS
  publishes default to a 15000 ms `requestTimeoutMs`, including SDK retries; set 0 or a larger value
  to retain longer calls. A send may have arrived on 504. Start-path redrive reads stay finite:
  `min(requestTimeoutMs, 10000)` ms, or 10000 ms when the option is 0.
- SQS `waitTimeSeconds` now defaults to 20, reducing receives while delivering an arriving message
  immediately; 0 restores short polling. Receive uses
  `min(2147483647, waitTimeSeconds * 1000 + requestTimeoutMs)` ms; `requestTimeoutMs: 0` keeps it
  unbounded. Names reserve independently. An injected transport may ignore the new wait parameter,
  retaining short polling, and should honor the new optional trailing `{ abortSignal }` to end
  receives promptly at disconnect. Methods remain compatible.
- A full failure-free outbox sweep now starts another, including after `dispatch()` with scheduling
  off. Follow-ups yield through `runtime.setTimeout(..., 0)`, allowing event-loop timers between
  batches. During a backlog the relay runs back-to-back until it drains; the extra store work is one
  claim and one mark per delivered row, the cost of delivering the backlog. A sweep with any failure
  is never followed up. There is no switch or tuning option for the chain; `publishLimit` caps each
  sweep and `intervalMs` spaces scheduled sweeps, but neither throttles the chain. Call
  `outbox.dispatch()` after commit to avoid up to `relay.intervalMs` (default one second) of
  latency. This is explicit; there is no automatic after-commit hook.
- An injected Redis backplane pair must connect and subscribe within `commandTimeoutMs` (15000 ms),
  or its backplane open fails with `BackendUnavailableError`. Use 0 for an unbounded wait or connect
  clients before `app.start()`. Once the backplane's own open installs a connected pair, any close
  UNSUBSCRIBEs then QUITs both injected Redis clients, with disconnect as the fallback if QUIT
  fails, preserving 0.13.0 normal-close behavior; no normal-close migration is needed. This includes
  kernel cleanup after a later plugin fails or `stop()` cancels application start. To retry
  application `start()`, create a new application with new injected clients. A cancelled, failed or
  timed-out backplane open never disconnects or QUITs injected clients. It stops waiting, removes
  its own listeners and watches, and undoes late subscriptions unless a newer open is using the
  subscriber. The option also bounds built-client commands; injected-client commands after connect
  retain their own settings. Owned clients are force-disconnected when close cancels SUBSCRIBE,
  including with a finite bound. A stop during startup ends pending waits and leaves no late
  service/health registration; a messaging backplane connect overtaken by close rejects.

### Database refusals and store signals (`@setu-ts/database-plugin`, `@setu-ts/common`, audit, agent runs, vector store and multi-tenancy)

Problem Details database responses now use eleven condition-specific type URIs and titles instead of
`about:blank` and the status title. If a client switches on type/title, update it using
[Database problem types](problem-types.md). Distinguish write/lock conflict (retry), stale version
(reload then retry), and duplicate/FK violations (change the write). The `default` response format
is unchanged and still has no type. `ERROR_TYPE_BASE` keeps its value and exceptions re-exports it
from common; existing imports still work. Do not mutate DATABASE_PROBLEM_TYPES or its entries.

A TimeoutError now answers 504 rather than 503, including one whose own code is ETIMEDOUT; a
TimeoutError wrapping a separate connection-errno cause still answers 503. Bigtable's gRPC deadline,
Cosmos's SDK timeout and Prisma P1008/SocketTimeout also answer 504; P1017/ConnectionClosed is
connection-lost, also 504. A timed-out write may have run: use an idempotency key or reconcile the
stored result before retrying. Bare ECONNRESET/EPIPE and MongoNetworkError still answer 503,
including bare Cosmos socket errors; do not infer a known write outcome from them. DynamoDB SDK
TimeoutError now follows the unknown-outcome rule. MongoDB pool-cleared subclasses remain 503.

Foreign-key violations now answer 409, NOT NULL and repository length/range refusals 400, and lock
wait timeouts 409. Catch the named errors or inspect problem.type instead of treating every 409 as
retryable. Raw query/native work still has no repository entity for value-refusal mapping.
Database-specific errors thrown inside db.transaction are now classified; generic network errors
from foreign calls, application-wrapped causes and errors with a numeric `statusCode` (an
`HttpError`) remain application errors. Native Drizzle errors outside a transaction still reach the
caller as thrown. Commit maps only duplicate, conflict, FK and NOT NULL verdicts, never
UnknownTransactionCommitResult or unavailable/timeouts.

`idempotency.within` no longer treats any status-only 409 as a holder conflict. A store-side FK or
other unrelated 409 becomes store-failed. Custom transactional stores should raise DuplicateKeyError
for a claim race, or use a write-conflict/lock-timeout problem hint. The duplicate-key problem type
also works across copies of common. A function's own error still propagates as before.

Drizzle with pg-pool gets capacity counters by default; remove a manual poolStats callback if it
only reads those counters. Explicit callbacks win. mysql2 and Prisma have no matching public
counters. Releases now report progress for native queries too: a full pool without releases for the
progress window becomes degraded, even after taking a typed handle. Configure server/driver bounds
so a hung call releases its connection. pg-pool acquire timeout has reason pool-saturated; mariadb
45028 remains unreachable. No classified error adds Retry-After.

To make an audit row atomic with a business write, select database storage and call
`audit.log(entry, { scope: uow })` inside db.transaction. Register the entity named by options.table
with snake_case properties resource_id and user_id. Memory/log/file reject a scope with
AuditScopeUnsupportedError and write nothing; omit scope only when an independent write is intended.
Stamping and redaction apply to both paths. DynamoDB buffered plain update/delete pre-reads now use
ConsistentRead: true, costing one RCU per 4 KB. Outer writes still send no GetItem. Unsupported
conditional writes name their adapter. A directly constructed `BaseRepository` without an adapter
type names `database-plugin`; `PrismaRepository` and `DrizzleRepository` name `prisma` and
`drizzle`.

Failed model calls now log the original error's class and status hint, without provider text. Update
class-based alerts that matched generic Error. Cancelling a replay stream waits for its in-flight
store read and starts no further read; bound the store, for example with pg query_timeout. The
run-budget recipe in [durable runs](durable-runs.md#budgeting-a-run) builds one shared quota at
composition and uses the AI guide's saved middleware/usage modules.

The vector-store readiness probe warns on the first failure, repeats the same cause at debug and
logs recovery at info. A changed cause warns again. pgvector distinguishes a missing index from a
present but wrong relation: drop the wrong relation and create the expected index. Its saturation
rule still belongs to its own pool and differs from DatabasePlugin's.

Multi-tenancy now rejects a non-resolver array member at register(), naming its index; unknown name
strings and single objects without resolve are refused too. Pass resolver instances such as new
HeaderResolver() in arrays, or one supported name string. Fix these configurations before startup.

### Discovery and gRPC calls (`@setu-ts/service-discovery-plugin`, `@setu-ts/grpc-plugin`)

Warm discovery names now answer from cache immediately and refresh in the background. `cacheTtlMs`
is the age that starts a refresh; `0` refreshes every warm call, coalesced. Failed refreshes retain
the last list indefinitely with retries after 1, 2, 4, 8, 16, then 30 s. Alert on `staleForMs` and
`degraded` (warm read failures or held empty answers); warm lists at any age stay ready. Cold reads
use `resolveTimeoutMs` (2000 ms default, `0` unbounded). Both new timing options accept finite
values from 0 to 2147483647.

Empty answers hold warm nonempty lists for `emptyAnswerGraceMs` (30000 ms default); set `0` to
replace immediately. Reads and watches share this rule. At the grace deadline a per-name timer
starts a coalesced background read, respecting failure retry spacing. A still-empty answer replaces
the list and notifies all watchers, even without a repeated backend event. Nonempty answers,
replacement and close clear the timer. Changes from background reads also reach watchers once.
Missing DNS names now resolve `[]`, as static unknown names do, rather than causing a cold 503 or
retaining removed records indefinitely. Use a trusted host resolver. Other DNS errors remain
failures, reflected in health, including hung lookups. Reads and watches now share one pending raw
DNS lookup per name across caller aborts and timeouts. Stopping a caller does not cancel the query.
Discovery close invalidates all watches, attempts every provider stop, then surfaces cleanup errors
(a watch still in setup is stopped when setup settles, and its stop failure rejects every `watch()`
waiting on it); a read still queued at close never calls the provider. A nested watch delivery
supersedes the older broadcast.

No DNS configuration change is required. To select name servers, add the DNS arm's `servers` option
with IP literals (optional ports; IPv6 ports need brackets). This requires a runtime with
`createDnsResolver` (Node, Bun or Deno; not Workers). Fractional `resolveTimeoutMs` values round up
for the runtime's integer whole-lookup bound. On Deno SERVFAIL reads as absence after the grace
rule, and the underlying lookup may end about 2 s past the bound.

Consul defaults the registration id to `<serviceName>@<address>:<port>` so restarts replace their
own entry. `%` and `@` inside serviceName/address become `%25` and `%40`; other characters,
including IPv6 colons, remain readable. Explicit ids still win. Once after upgrading, list
`/v1/agent/services`, identify old uuid entries left by crashed processes, and deregister each via
`PUT /v1/agent/service/deregister/<URL-encoded-id>`; the new default cannot remove those old ids.

Connect and connect-node now require `^2.2.0` or newer, which first supplies `isWireError`; update
older peer installations. A wire `Internal` for a status Connect itself cannot decode now fails;
valid status 13 remains an application answer.

The gRPC client reports instance failure when it did not answer, refused the stream, returned
`Unavailable`, `Unimplemented`, `DeadlineExceeded` (wire or not), or returned `Canceled` on its own.
Every other server answer reports success, including application codes and `Internal`, `Unknown`,
`DataLoss`, except an `Internal` for a status Connect itself cannot decode. The same codes without a
server answer fail. A request that makes a healthy handler throw must not eject replicas. A replica
whose handlers fail every call with `Internal` (a broken dependency, say) is not ejected by call
outcomes. Take it out through readiness (health checks) instead; the same holds for a wrong service
or proxy answering a well-formed JSON error object on a non-200 that does not map to `Unavailable`,
`Unimplemented`, `DeadlineExceeded` or `Canceled` (a 400, 401, 403 or 500, say) on the default
`connect` protocol. A stream reset with HTTP/2 `ENHANCE_YOUR_CALM` before the response headers, by
the server or by this client's own session over its memory cap, is never counted against the
instance or resent; the call fails as `ResourceExhausted` with `GrpcExcessiveLoadError` as its
`cause`; send fewer headers or fewer concurrent streams, or keep fewer large replies in flight on
one connection. A few client-side faults raised before the request leaves (binary serialization,
`writeMaxBytes`, a request header Node refuses) report nothing, and a header `Headers` rejects fails
the call before any instance is picked. Caller abort reports nothing. Tight deadlines can therefore
eject healthy instances; size deadlines for normal latency. Streaming still reports success at
response headers only. A unary `Unavailable` carrying exactly `x-setu-unprocessed: shutdown` now
gets one resend on a new pick within the remaining deadline, regardless of wire status. This covers
the kernel's pre-pipeline drain 503, including custom error responders, which reaches a client over
HTTP/1.1 or through a proxy (over HTTP/2 a draining Node server refuses the stream, resent as
before). The header is reserved: remove it from application errors unless the request was not
processed and one resend is safe. Setting it on an application's own `Unavailable` makes that claim
and gets the same resend; the kernel does not strip it. Streaming calls, other codes and unmarked
errors are not resent. The instance still reports failure, a second marked failure surfaces, and
retry setup races caller abort and the remaining deadline. If stopped before sending, it returns the
original refusal and records no unsent outcome; a late pick cannot dispatch it. Discover individual
pods (headless DNS mode `'a'` or Kubernetes) to spread calls; a single Service address pins a
connection to one pod. Cancelling a response stream aborts the handler's `ctx.signal` before
awaiting cleanup without a bound; handlers must observe it to exit promptly.

Oversized headers no longer eject healthy replicas: once peer SETTINGS are known, a list over both
the advertised limit and 8 KiB (8192 octets) fails with `GrpcHeaderListTooLargeError` in the cause
chain, with no report or resend. A list at or under 8 KiB that exceeds the advertised limit instead
counts as `failure` against the instance; unary calls are resent once to another pick within the
remaining deadline, like a refused stream: that peer advertised less than any gRPC default. If the
resend meets the same fault, `Unavailable` names the header size and advertised limit. When no
header-list limit was known when the call started, a sent list over 65536 octets becomes that same
caller error only on `REFUSED_STREAM` (on Node the client's HTTP/2 library refused to send it);
`size` is the RFC 7541 §4.1 list size and `limit` is the client's 65536 threshold. Neither case
reports an outcome or resends. At or under 65536, refused-stream failure and resend remain; an
accepted larger list is unaffected. Shrink the headers on this error. A refusal from a peer shutting
down (its session closed or destroyed) stays a refused stream and is resent.

### Worker call cancellation (`@setu-ts/worker-pool-plugin`)

`WorkerRunOptions.signal` now withdraws queued work or terminates and replaces a running call's
worker, rejecting with `signal.reason` unchanged. Pre-aborted calls reject without queuing work.
Dashboards and alerts on `worker_pool_tasks_rejected_total` gain a `reason="aborted"` series for
these cancellations, including calls aborted after admission. They do not increment completed or
failed counts. A `signal` that is not an `AbortSignal` of this realm (a polyfill, or one from
another realm such as jsdom) now rejects the call with `TypeError` before it is admitted; it used to
be ignored. To keep cancelling from such a signal, pass a native `AbortController`'s signal and call
`controller.abort(otherSignal.reason)` at once if the other signal is already `aborted`, otherwise
from that signal's `abort` event, so the worker call rejects with the original reason; to run
without cancellation, omit `signal`.

### Provider arms: faults, bounds and options (`@setu-ts/storage-plugin`, `@setu-ts/secrets-plugin`, `@setu-ts/mail-plugin`, `@setu-ts/feature-flags-plugin`, `@setu-ts/notification-plugin`)

- **Outages are errors.** `exists()` and `delete()` reject on an outage or a refused credential on
  every storage provider; code that treated `false` as "not there" during an outage now sees the
  error. `delete()` of an absent key now resolves `false` on S3 and B2 too (a `HEAD` runs first),
  the answer every other provider gives. S3 `get`/`getStream` on a missing bucket (`NoSuchBucket`),
  Azure `ContainerNotFound` and a GCS `ENOENT` (a local file error) now reject instead of signalling
  an absent object. An S3 `HEAD` and a GCS `404` cannot tell a missing bucket from a missing object,
  so `exists`/`delete` there still answer `false`.
- **Status codes.** A storage write answered `502` now gives `BackendOutcomeUnknownError` (`504`); a
  read keeps `503`. A storage or cloud-secrets outage answers `503` (a write that may have been
  applied, `504`) instead of a masked `500`; a missing object read with `get`/`getStream` answers
  `404` (`StorageObjectNotFoundError`). Catch those classes rather than matching error messages: an
  unclassified failure's message now starts `storage-plugin (<provider>): <call> failed:` or
  `<ProviderClass> <get|set> failed:`.
- **Mail sends.** An SES or SendGrid send that does not settle within `requestTimeoutMs` rejects
  with `BackendOutcomeUnknownError` (`504`): the message may have gone out. A refused connection is
  `BackendUnavailableError` (`503`) on a single attempt; the SES client retries one by default and
  then answers `504`, since an earlier attempt may have delivered. S3 and B2 writes follow the same
  rule, so a write refused at connection time under the SDK's default retries is a `504`.
- **Time bounds.** Cloud calls are bounded by `requestTimeoutMs` (storage 30 s, secrets 5 s, SES and
  SendGrid 15 s). Raise it for large storage transfers, or set `0` to keep the old unbounded call.
- **GCS.** The SDK's own retry is off, so a `5xx` answers at once; retry in the caller. A provider
  constructed directly needs `now` for `getSignedUrl`. A custom `endpoint` sends credentials unless
  `endpointAuth: false`. Install `@google-cloud/storage@^7.18.0`. With credentials on, `put` to a
  custom endpoint uploads in one multipart request, because the SDK's resumable upload sends none.
  Setting `endpoint` while `STORAGE_EMULATOR_HOST` is set is refused with `RangeError` (the SDK
  sends JSON requests to the variable and uploads to `endpoint`); set one or the other. A
  `GcsProvider` built directly with `endpoint` and no `client` now needs `runtime.env` as its fourth
  argument, or the constructor throws `RangeError`. Buffered downloads release their streams at the
  deadline. A `put` past its bound answers `504` while its upload request may still finish: the SDK
  offers no way to cancel one.
- **Azure storage.** The client the arm builds has the SDK's own retry off (one attempt per call; an
  injected client keeps its own), so a refusal answers at once and a write's `503` means it was not
  sent; retry in the caller. `connectionString` now works as documented; a SAS-URL passed as
  `connectionString` is no longer accepted (use the SAS connection-string form).
- **B2.** Set `region` (a Backblaze region such as `us-west-004`) or `endpoint`.
- **Uploads.** A disallowed MIME type answers `415` instead of `400`. `createUploadMiddleware`
  throws `RangeError` for a `maxSize` or `maxFiles` that is not a whole number of at least 1, a
  `fieldname` that is not a non-empty string, or an `allowedMimeTypes` that is not an array of
  strings.
- **Storage keys.** A key with a `.` or `..` path segment is refused with a `400`. An empty key or
  one of only `/`, or one that is not a string (a `String` object included), is refused the same
  way.
- **LaunchDarkly.** An injected client receives `waitForInitialization({ timeout })`; implement
  `timeout`, not `timeoutSeconds`. `initTimeoutSeconds` must be a finite number in `(0, 2147483]`,
  so `0` is refused. A failed, timed-out or invalid (`valid: false`) startup snapshot leaves
  `status().healthy` false until a successful refill.
- **Slack.** A notification's `subject` is now part of the posted text.
- **SMTP.** A `contentId` attachment is sent `Content-Disposition: inline`. DNS refresh
  failures/empty answers respect the attempt TTL and keep the last transport; with no transport yet,
  a failed or timed-out lookup lets nodemailer resolve the host itself. `connectionTimeoutMs` also
  bounds DNS refreshes; concurrent sends share one lookup and disconnect wins connect. Under
  `dnsTtlMs` a send whose connection fails before any SMTP command moves to the next resolved
  address (at most four in all), so a failing send can take about `connectionTimeoutMs` times the
  addresses tried.
- **Vault.** HTTP 5xx reads and writes now reject with `SecretProviderUnavailableError` (503); 4xx
  handling is unchanged.
- **Other refusals.** Azure downloads with no body reject unless marked deleted. Bun filesystem
  errors retain their codes. Throwing upload-brand getters return undefined, sparse catalogue
  prefixes throw TypeError, and abort getter errors become the task rejection reason.

### SQS dead-letter targets and long jobs (`@setu-ts/queue-plugin`)

**BREAKING.** Every SQS job name a process consumes now needs a dead-letter target, and a consumer
without one is refused before its first poll with `SqsDeadLetterTargetMissingError`. A processor
declared in `QueuePlugin({ processors })` makes `app.start()` fail. Names a process only enqueues to
are not checked. Pick one per consumed name:

- `sqs: { deadLetterQueues: { 'report.build': '<dead-letter queue URL>' } }`;
- a redrive policy on the queue itself, used when `deadLetterQueues` has no entry for the name;
- `deadLetterQueues: { 'report.build': false }` to discard exhausted jobs: `onFailed` still runs,
  the message is deleted with a warning, and `queue_jobs_total` counts `discarded`.

Before 0.14.0 an exhausted job with no `deadLetterQueues` entry was deleted and counted as
dead-lettered.

A consumer role now needs `sqs:GetQueueAttributes` on the source queue (not for a name set to
`false`; with an explicit target URL a refused read only warns), plus `sqs:GetQueueUrl` and
`sqs:SendMessage` on a redrive-policy target (and `kms:GenerateDataKey` and `kms:Decrypt` for a
customer-managed KMS key). With a redrive policy whose `maxReceiveCount` is at or below a job's
`maxAttempts`, attempts are lowered to `maxReceiveCount - 1` (at least 1) and a warning says so; set
`maxReceiveCount` to `maxAttempts + 1` to keep them all.

Renewal reduces timeout-driven redelivery of jobs longer than `visibilityTimeoutSeconds`; SQS can
still deliver more than once, so keep processors idempotent. Other changes you may notice:
`visibilityTimeoutSeconds` outside 1 to 43,200 is refused; a message the adapter cannot read moves
to the dead-letter target instead of returning every timeout; a stale settle is reported as
`queue job settlement failed`; and on every adapter `queue_jobs_total` counts an outcome only after
its settle succeeded. A custom `ISqsTransport` without `getQueueAttributes` can consume only names
with a `deadLetterQueues` entry.

`SnsPublisher.publish(message)` never produced anything `SqsQueue` could read; use
`publishJob(name, data, options?)`, and give `SnsPublisher` a `runtime` (or pass `options.id`).

### Fan-out, consumer retries and the RabbitMQ outbox (`@setu-ts/messaging-plugin`, `@setu-ts/realtime-backplane-plugin`, `@setu-ts/common`)

- **BREAKING: the backplane's `'messaging'` transport needs fan-out.** It now refuses to start with
  `BackplaneFanOutUnsupportedError` when the broker does not confirm a fan-out subscription. Every
  built-in broker does. You are affected if you run it on Cloudflare's `WorkersBroker` (use the
  Durable Object backplane), on a `custom` broker (return `fanOut: true` from `subscribe` when the
  caller passed `fanOut: true` and every instance receives every message). On Service Bus without
  the `Manage` right it fails with the SDK's authorization error instead (grant it, or use the
  `'redis'` transport).
- **BREAKING: Redis Streams clients you implement yourself.** A fan-out subscription calls `xread`
  and `xrevrange`. `ioredis` and `fromNodeRedis` provide both; a hand-written `IRedisStreamsClient`
  without them is refused at that `subscribe()` with a `TypeError` naming the method. Add both
  methods (positional arguments, as `ioredis` takes them).
- **BREAKING: Pub/Sub and Service Bus retry by default.** Pub/Sub redelivers a failing handler with
  a delay by default, and limits attempts only with `deadLetterTopic`; Service Bus uses a delay and
  a limit. Set `consumerRetry: false` to keep the old behaviour. On Pub/Sub, give `deadLetterTopic`
  (an existing topic with a subscription) to bound the attempts; the policies apply only to
  subscriptions the broker creates, so an existing subscription keeps its settings, with one
  warning, until you change it in Google Cloud. A `deadLetterTopic` that does not exist fails the
  subscribe with `PubSubDeadLetterTopicMissingError`. On Service Bus a retry holds the message (and,
  at the default single concurrent call, the subscription) for its delay.
- **BREAKING: RabbitMQ outbox rows must be routable.** The relay now marks an unroutable row
  `failed` after its retries instead of `sent`: bind a queue for every outbox topic before rows are
  relayed. An outbox on an injected connection without `createConfirmChannel` and return listeners
  refuses to start with `OutboxPublisherConfirmsRequiredError`; a connection from `amqplib`'s
  `connect()` always has them.
- **Pub/Sub ordering.** On a broker with `enableMessageOrdering`, handlers of one ordering key now
  run one at a time; expect lower throughput per key.
- **Not breaking: late frames.** The backplane README no longer claims a frame is never late. To
  drop late frames, set `maxFrameAgeMs` on the `'messaging'` or `'redis'` transport (replicas'
  clocks must agree); the default delivers them as before.
- **Pub/Sub terminal dead-letter forwards** always time out after 15,000 ms, even with
  `publishTimeoutMs: 0`; ordinary publishes still honor 0.
- **`QueueSettlementState`** gains `'discarded'`: an exhaustive `switch` over it needs a new arm.

### `resolveHost` errors and the reserved `x-setu-unprocessed` drain marker (`@setu-ts/runtime`, `@setu-ts/kernel`, `@setu-ts/common`)

`IDnsResolver.resolveHost` now rejects with an `AggregateError` cause when both A and AAAA fail.
Code reading `error.cause.code` must inspect `error.cause.errors` instead, in A-then-AAAA order;
only classify a name as absent when every member indicates absence. One successful family continues
to return addresses. Runtime error codes otherwise remain unchanged; Deno 2.9.6 also reports
SERVFAIL as `NotFound`.

The response header `x-setu-unprocessed: shutdown` (`UNPROCESSED_HEADER` and `UNPROCESSED_SHUTDOWN`,
since 0.14.0) is reserved for the kernel's pre-pipeline shutdown answer. No request lifecycle hook,
middleware or handler ran; an error responder may format the answer. Its meaning is independent of
status (503 by default), and covers the Setu server, not work done by a proxy. Compare the value
exactly; other values are reserved. The kernel does not remove the header from other responses. An
application that sets it claims the request was not processed, and a client that honours the marker
may send that request again.

### Process signals, the drain and runtime differences (`@setu-ts/kernel`, `@setu-ts/runtime`, `@setu-ts/common`, `@setu-ts/logger-plugin`)

- **Drain bound.** Pass `drainTimeoutMs` to `app.start({ port, drainTimeoutMs })` to change the 10 s
  bound. With `QueuePlugin` registered the queue drains first, up to its own `drainTimeoutMs`
  (default 10 000; several named queues drain one after another, so add their bounds): budget
  queue + kernel + hooks inside the grace period minus the pre-stop delay — on the generated
  manifests keep both drains at 10 000 ms (10 + 10 + 5 = 25 s); the 20 000 ms kernel figure holds
  only without `QueuePlugin`. `PUBLIC_API.md` ("The two drain numbers, in one place") gives the
  default and the value that fits the generated deployment manifests, with the arithmetic.
- **SIGHUP.** `RuntimeSignal` now includes `'SIGHUP'`. Add it to an entry's signal loop so a closed
  terminal stops the application cleanly. An exhaustive `switch` over `RuntimeSignal` needs a new
  arm.
- **A stop during start.** `start()` rejects with `StartCancelledError` when `stop()` is called
  before it finishes, and `stop()` resolves without running `onStopping` or `onShutdown` (the start
  never finished); close hooks still run. An entry that logs every start failure should treat
  `StartCancelledError` as a clean stop. A plugin that waits at startup can pass `ctx.signal` to the
  wait. Once startup has passed its last step, a `stop()` that lands before `start()` resolves waits
  for it and stops normally.
- **gRPC streams hold the drain.** A streamed RPC reply in flight at `stop()` now finishes before
  the server closes, up to the drain bound, as a streamed body whose request registered `ctx.defer`
  cleanups already did. Other streams (SSE) are released as before, but every streamed body is now
  cancelled when its client leaves, and a Deno application that streams responses prints Deno's
  legacy-abort notice (`--unstable-no-legacy-abort` removes it).
- **New log lines.** `Server stopping`, `Shutdown drain finished`, `Server stopped`,
  `Process failed` (fatal), `Response stream failed`, `Response trailers failed` (Node),
  `Request aborted before completion` and `Startup cancelled` come through the registered logger.
  The request log records `101` (was `200`) for an accepted upgrade, and `499` with `aborted: true`
  (was the handler's status) for a request whose client left before the response. Alerts that count
  5xx request lines no longer count those requests; the kernel's error line still records a server
  fault. In a Deno application that logs requests, request logging now reads `request.signal`, so
  Deno prints its legacy-abort notice once per process; run Deno with `--unstable-no-legacy-abort`
  to remove it.
- **HEAD.** Every `GET` route answers `HEAD`. Remove a hand-written `HEAD` route that only repeated
  its `GET`.
- **Node refused upgrades.** A refused WebSocket upgrade on Node carries the response the pipeline
  produced (for example a Problem Details 401) instead of a bare status line, and `rejectRawUpgrade`
  writes `401 Unauthorized` (not `401 Bad Request`), with an empty reason phrase for a status it
  does not name.
- **Stream sources and `ctx.defer`.** When the request's signal aborts before a streamed response
  ends (on Workers, where the body is not cancelled for you), the kernel now cancels the body and
  runs the request's `ctx.defer` cleanups once its `cancel()` settles, with no time limit; on Node,
  Bun and Deno the consumer's cancel already waited for `cancel()` the same way. On every runtime,
  then, a custom `ReadableStream` source whose `cancel()` never settles keeps its request's
  resources (a request scope, a concurrency slot) until it does: make `cancel()` settle, and make it
  wait for any work the source still has running in `pull` or a pump it started. A source with no
  `cancel()` gets no wait, so that work is not covered by a limit released through `defer`. New in
  0.14.0: with a logger registered, a cleanup still waiting 30 s after the client left logs one
  `warn` line,
  `Request cleanup still waiting for the response stream to stop; its resources are still held`,
  with `requestId`, `method`, `path` and `waitedMs`, which names the route that stops admitting.
- **Workers.** A streamed body's `ctx.defer` cleanups run when a client leaves only if the request's
  signal fires: add `enable_request_signal` to `compatibility_flags` in `wrangler.toml` while the
  compatibility date is before 2026-11-17.

### Circuit breakers: a rate arm, and the SDK keeps its failures (`@setu-ts/common`, `@setu-ts/sdk`, `@setu-ts/resilience-plugin`)

- **Reading a policy.** `CircuitBreakerPolicy` is now a union of the count arm
  (`{ threshold, timeout, resetTimeout }`) and the rate arm
  (`{ failureRateThreshold, minimumCalls, timeout, resetTimeout }`). Code that reads
  `policy.threshold` must narrow first: `if (policy.threshold !== undefined) { … }`
  (`'threshold' in policy` does not narrow). Policy literals written before still type-check.
- **The SDK client's breaker no longer resets on success.** Before, any success emptied the failure
  window, so `threshold` meant "failures in a row". Now it means failures within `timeout`, as it
  always did in the resilience plugin: a flaky origin answering two calls in three can trip a
  `threshold: 5` breaker it never tripped before. Raise `threshold`, shorten `timeout`, or move to
  the rate arm (`failureRateThreshold`, `minimumCalls`). A call that succeeds after the circuit
  tripped no longer closes it; only the half-open probe does.
- **The SDK refuses an invalid policy everywhere.** `new HttpClient(...)` now checks the policy as
  `createClient` does, and the message names the field and value
  (`circuitBreaker.threshold must be a positive safe integer; received 0`). A test matching the old
  `circuitBreaker.threshold must be >= 1` text needs the new one. Values accepted before and refused
  now: a non-integer `threshold` or one above `Number.MAX_SAFE_INTEGER`; a missing `threshold` (with
  no rate field); `NaN` or a numeric string for `threshold`, `timeout` or `resetTimeout` (the old
  code coerced strings); a `timeout` of 0 or less, `Infinity` or above 2147483647, or missing; a
  negative, infinite or over-range `resetTimeout`, or a missing one. A `timeout: Infinity` once
  meant "failures in a row": use a finite window, or the rate arm.
- **The resilience plugin.** `ResiliencePlugin` now takes both arms through the same shared window.
  Existing valid count policies keep their behavior. Invalid `defaultCircuitBreaker` now throws
  `RangeError` at plugin registration, and invalid explicit policies at `wrap()`. Use a positive
  safe integer `threshold`/`minimumCalls`, finite 1–100 `failureRateThreshold`, finite `timeout`
  greater than 0 (count) or at least 10 (rate), at most 2147483647, and finite `resetTimeout` from 0
  to 2147483647. Choose one arm: combining count and rate fields is refused. Rate expiry uses ten
  buckets; choose `minimumCalls` to avoid tripping on low-volume noise.

### `--env-file` is now `--dotenv` (`@setu-ts/cli`)

Replace `setu new … --env-file <path>` and `setu generate app … --env-file <path>` with
`--dotenv <path>`; the value is read exactly as before. Under Node the old flag never reached `setu`
(Node read it itself and exited 9), so scripts that relied on it under Bun or Deno are the ones to
change. Projects already generated are unaffected: the flag only chooses where `setu` writes the
dotenv.

### Node 22.9.0 or newer (`@setu-ts/cli`, `@setu-ts/create`)

`setu` and `npm create @setu-ts` now refuse to start below Node 22.9.0. Upgrade to a supported
release line (`^22.23.4 || ^24.22.1 || >=26.12.1`); versions between the two still run, with a
warning.

### `.setu-ts/write.lock` (`@setu-ts/cli`)

`setu add`, `setu generate` and `setu sync` create `.setu-ts/write.lock/` while they write. New
projects ignore it in `.gitignore`; add the line `.setu-ts/write.lock/` to an existing project's
(and an existing workspace root's) `.gitignore`. If a command is killed, confirm no setu command is
still running in the project, then delete the directory before running another.

### Workspace root `test` (`@setu-ts/cli`)

A new npm or Bun workspace's root `test` script runs `scripts/test.mjs`, which passes while the
workspace has no members or libraries. To adopt it in an existing workspace, copy `scripts/test.mjs`
and the root `test` script from a fresh `setu new <name> --workspace`.

### Module pages (`@setu-ts/cli`)

`setu g module <name> --page` now writes a page with a loader, action and CSRF form, and no
`/api/<name>` routes. Pass `--page --api` when callers outside the app also need those routes.
Without `--page`, the API remains the default; `--api` requires `--page`. The generated API now
trims the name through the service's shared `parse` method, and refuses a name of only spaces. The
page's e2e test signs in through `test/support/sign-in.ts`, which `setu` writes once and never
overwrites; once the application replaces the placeholder sign-in, change `signIn` there to match.
Existing modules are untouched.

### Refusals in pages (`@setu-ts/react-router-plugin`)

A 4xx `HttpError` thrown from a loader or action used to answer 500. Wrap the call in
`serviceCall(request, work)` to keep its status, or `pageAction(intent, work)` in an action to show
it in the form. See [Pages that write through actions](./pages.md).

### Sign-out and the products action (`@setu-ts/cli` full-stack template)

A new full-stack project's products page adds a product through its action, and `/logout` is a
guarded page whose form posts to its action. An existing project keeps its files; copy
`app/routes/_app/logout.tsx` and the header's Sign out link from a fresh scaffold to adopt them.
Keep the link: a loader on the layout would move every child route's middleware refusal up to the
layout's error boundary.

### Auth routes leave the OpenAPI document (`@setu-ts/auth-plugin`)

The sign-in login, callback and logout routes, the SAML login, ACS and metadata routes, and the
protected-resource metadata route are no longer listed in the OpenAPI document; they still answer. A
client finds the metadata from the `resource_metadata` parameter of a `401`'s `WWW-Authenticate`
header. An `openapi.exclude: ['/auth/logout']` entry is no longer needed.

### `setu.W007` (`@setu-ts/cli`)

`setu check` warns when a page calls `fetch` on its own `/api/…`. Move the write to the page's
action and the read to its loader, or silence `setu.W007` in `.setu-ts/check.json` for a page that
calls an API it also publishes on purpose. `setu check --strict` fails on it.

### Security headers at 10 and CORS at 125 (`@setu-ts/http-security-plugin`)

Security headers moved from priority 250 to 10, and CORS from 200 to 125, so the request-size 400
and 413 (and any refusal after priority 10) carry the security headers, and an allowed origin's CORS
headers, like every other response. An application middleware registered between the new and the old
numbers now runs after them: it sees their headers already set, and a CORS preflight is answered
before it. Move such a middleware below 10 (or 125) if it must run first.

### Sessions: revocation markers and `storeCommit` (`@setu-ts/session-plugin`)

On the store strategy a sign-out or regeneration now writes a marker entry, `revoked:<id>` or
`superseded:<id>`, beside the session rows, and a regeneration that stays in the store also writes a
link, `successor:<id>`, naming the new id; all expire one second after `maxAge`, and an
`ISessionStore` of your own sees those ids. A commit that finds its session revoked while it ran is
refused and sends no cookie, and so is a commit whose request loaded the session `maxAge` or more
ago (a regeneration or a `clear()` sign-out refused that way still revokes the old id); one that
reaches its marker check that late ends its session (deleting its row under a `revoked` marker,
which every commit and regeneration that checks its markers afterwards refuses (one that committed
during the stall keeps its new id), without following its successor links; a stalled regeneration
deletes only its new row). Use Redis with `noeviction` (or a dedicated instance) for sessions;
cache-plugin's memory cache evicts at `maxSize` and is for development only.

Store commits now default to `storeCommit: 'changes'`: a commit writes this request's changes onto
the current row, and a commit whose row is gone is refused. Set `storeCommit: 'snapshot'` to keep
writing the whole payload. `SessionService.commit` returns `'written' | 'refused' | 'skipped'`
instead of `void` and takes an optional policy; a caller that awaited it is unaffected.

### Session responses carry `Cache-Control` (`@setu-ts/session-plugin`, `@setu-ts/react-router-plugin`)

A response for a signed-in visitor, a response that sets the session cookie, and one that read a
CSRF token now carry `Cache-Control: private, no-store` and `Vary: Cookie`; an anonymous response
that read the session carries `Vary: Cookie`. A page that a CDN cached by accident stops being
cached, which is the intent. To cache a page on purpose, set `Cache-Control` in the handler; the
plugin keeps it unless the response sets the session cookie (a directive set by a middleware outside
the session middleware before it runs is replaced by `private, no-store` for a signed-in visitor),
and logs one warning per route when it is per-visitor. On such a `public` response the plugin
withholds the session cookie for a commit that would only refresh the expiry (`rolling`,
`idleTimeoutMs`) or only store a new visitor's CSRF token or tenant binding: a form on a page you
mark `public` now fails CSRF on submit, so remove `public` from pages carrying a form. See the
session plugin's Caching section. A React Router route's `headers` export now replaces
`Cache-Control` rather than appending a second value. A new session holding only the CSRF token or
tenant binding is no longer committed on a `404` that is not a page navigation.

### `cacheMiddleware` stores no per-visitor response (`@setu-ts/cache-plugin`)

`cacheMiddleware` no longer stores a response marked `private` or `no-store` (or with a malformed
`Cache-Control`), nor one for a request whose session was written (an application key set, deleted
or cleared, or a `regenerate()` or `destroy()`), that read a CSRF token, or that read a restored
session holding application data, even when the handler marks it `public`, and a request carrying
`Authorization` or any cookie is served only an entry stored with `Cache-Control: public` that does
not vary on `Cookie` or `Authorization`. A response varying on either is stored and served only for
requests carrying no cookie and no `Authorization`, and so is a page that read the session even when
its handler replaced `Vary` and set `public`; a `Vary: *` response is never stored. An application
whose visitors all carry an unrelated cookie (analytics, consent) gets nothing cached until it marks
responses `public` or names its session cookie:
`cacheMiddleware({ credentialCookies: ['setu_session'] })`. A request carrying any cookie or
`Authorization` no longer shares a handler run with concurrent misses for the same key. One
exception stays the application's: a signed-in visitor's response that never touches the session API
and that the handler marks `public` is stored and replayed, so never mark a personalised response
`public`.

### Docs routes start no session (`@setu-ts/openapi-plugin`)

The Swagger UI page, the spec and the self-hosted assets no longer commit a session, so a `rolling`
session is not refreshed by them. The plugin adds `GET <docs endpoint>/csrf-token`, which Swagger
UI's Try-it-out calls read; an application route at that path now conflicts with it.

### Databases off PostgreSQL (`@setu-ts/database-plugin`)

- **A bound on every DynamoDB, Cosmos DB and Bigtable call.** A call still running after 15 s now
  rejects with `DatabaseTimeoutError` (`504`, outcome unknown) where it used to wait. A long scan or
  a large Bigtable read needs more: raise `requestTimeoutMs` on that arm, or set `0` to restore the
  SDK's own behaviour. The bound holds even where the SDK waits without observing cancellation:
  under sustained `429`s a throttled Cosmos call used to wait out the SDK's retry-after (up to 30 s)
  and now ends at the bound. If those waits should run to completion, raise `requestTimeoutMs`.
- **Bigtable client-side metrics are off whenever an endpoint is set**: `apiEndpoint` (a real
  private endpoint included), `clientOptions.apiEndpoint`, or `BIGTABLE_EMULATOR_HOST`. To keep
  them, pass `clientOptions: { metricsEnabled: true }`.
- **A NoSQL unit of work whose commit loses a precondition answers `409`.** A DynamoDB, Cosmos DB or
  Bigtable commit that fails a conditional write's precondition, or a buffered plain update of a row
  deleted meanwhile, now throws `SerializationConflictError` (`409`, rolled back, safe to retry)
  where it was a masked `500`; so does a DynamoDB `TransactionCanceledException` with a
  `TransactionConflict` reason, the same rule as a PostgreSQL serialization failure. A retry loop
  keyed on `409` now retries these; stop it on the conflict if retrying is wrong for the work.
- **One write per row in a NoSQL unit of work that writes it conditionally.** A conditional write to
  a row the unit of work has already written, or any write to the row after one, is refused at the
  call (`CosmosTransactionScopeError`, `BigtableTransactionScopeError`, DynamoDB's existing
  one-write-per-key refusal), and on Bigtable a conditional write must be the unit of work's only
  write. Write the row once per unit of work, merging the changes.
- **`/ready` can now report the three stores down.** The probe reads `readinessEntity` (DynamoDB and
  Bigtable; default the first mapped entity) or the database (Cosmos DB). An application with no
  entity mapped gets one `warn` at `connect()` and no probe. Set `readinessEntity` to a table the
  application's role can read.
- **The probe costs one read per uncached health check**, billed by the provider: a DynamoDB or
  Bigtable point read, or a Cosmos `database.read()`. The probe is cached for 5 s, so it costs at
  most one read per 5 s per connection; poll `/ready` less often to read less.
- **An injected Bigtable facade must accept the new filter variant and call options.**
  `BigtableFilter` gains `{ column: { cellLimit: number } }`, and `readRows` and `conditionalMutate`
  take an optional `{ timeoutMs }` (a facade may ignore it: the call is still rejected at
  `requestTimeoutMs`, `504`, though its own work runs on). Every data-source read now asks for the
  latest cell only: handle the variant in a facade that switches over the union.
- **Bigtable on an emulator gets `universeDomain: 'googleapis.com'`.** When `BIGTABLE_EMULATOR_HOST`
  is set, or `apiEndpoint` is set without your own `sslCreds`, and no universe domain is configured
  (`clientOptions.universeDomain`, `clientOptions.universe_domain` or
  `GOOGLE_CLOUD_UNIVERSE_DOMAIN`), the lazy arm passes it so the first call skips the SDK's
  credentials lookup. Emulator boot gets faster. A project with no `apiEndpoint` and no emulator
  variable, or with `sslCreds` beside its `apiEndpoint` and no emulator variable, keeps its universe
  domain (client-side metrics still turn off whenever an endpoint is set, as the metrics bullet
  says). A private `apiEndpoint` without `sslCreds` and with no universe configured also gets the
  `googleapis.com` default; if that endpoint serves another universe, set
  `clientOptions.universeDomain` or `GOOGLE_CLOUD_UNIVERSE_DOMAIN` to it.
- **Prisma conditional and versioned writes off PostgreSQL run in a short transaction.** On every
  connector except `postgresql` / `postgres` (and when the connector cannot be determined),
  `updateWhere` and `updateVersioned` run `updateMany` with the key and the predicate, then a
  `findUnique` read-back; `deleteWhere` and `deleteVersioned` run `deleteMany` and decide from its
  count. A lost race on MySQL now answers `409` / `404` instead of reporting success. A `keyColumns`
  that matches several rows throws, rolling back the root client's short transaction (inside a unit
  of work, the unit of work rolls back when the throw reaches it, so rethrow it if you catch it
  there): make `keyColumns` name the table's key.
- **A Prisma entity with `compositeKeyName` and no `keyColumns` stops the application at boot.**
  Constructing the adapter now throws `UnsupportedQueryFeatureError` (`'composite-key'`) naming the
  entity and the fix. Before, such an application could look as if it worked, but its key fell back
  to `['id']`: a conditional delete on MySQL addressed every row sharing that `id` and could delete
  another tenant's row while answering `true`. Set `entities.<Entity>.keyColumns` to the `@@id`
  columns in schema declaration order (for example `['tenantId', 'id']`). An empty `keyColumns` is
  refused the same way, since a conditional write would then match rows by its predicate alone: name
  the columns, or omit `keyColumns` for an `id` key.
- **Prisma conditional writes refuse `relationMode = "prisma"` off PostgreSQL.** On every connector
  except `postgresql` / `postgres`, `updateWhere`, `deleteWhere`, `updateVersioned` and
  `deleteVersioned` throw `UnsupportedRelationModeError` when the client's schema sets
  `relationMode = "prisma"`: Prisma's emulation drops the write's predicate (`updateMany` updates
  the selected ids without it; the emulated cascade of `deleteMany` runs before it is checked), so a
  lost race reported success. Set `relationMode = "foreignKeys"` (the default) in the datasource
  block and regenerate the client, or keep the mode and wait for prisma/orm#30758 (fix
  prisma-engines#5868) and a Setu release that accepts it. If `connect()` logs that it could not
  read the client's relationMode, the same writes are refused: confirm the schema uses
  `relationMode = "foreignKeys"`, then add `relationMode: 'foreignKeys'` to the Prisma adapter
  options (the last argument of `createPrismaDataSource` takes it too). On MongoDB, which allows
  only `\"prisma\"`, they are always refused: use Setu's native MongoDB backend
  (`DatabasePlugin({ type: 'mongodb', … })`). No application meets this today, since Prisma 7 has no
  MongoDB adapter.
- **Prisma hooks for `update` / `delete` do not see those writes.** A client extension (`$extends`
  query hook) or middleware written for `update` / `delete` (soft delete, audit) no longer sees
  conditional and versioned writes on those connectors: hook `updateMany` / `deleteMany` too.
- **Such a write holds a pool connection.** On the root client it runs in a `$transaction` with the
  unit of work's own `maxWait` of 2 s, so pool exhaustion answers `503` (`P2028`) as a unit of work
  already does. Size the pool for the concurrent writes.
- **Drizzle with MySQL writes through the repository** (it was a masked `500`), and its `contains`
  filter escapes with `!`. On mysql-proxy a write's read-back runs outside a transaction and the
  adapter logs one `warn`; use mysql2 when the read-back must be the row this write produced. Pass
  `dialect: 'mysql'` when the instance's class name does not reveal MySQL.
- **Drizzle on mysql2 refuses `NO_BACKSLASH_ESCAPES`.** Under that mode a bound string holding `'`
  could end its literal and change the statement, so `connect()` now throws
  `UnsupportedSqlModeError` when `@@SESSION.sql_mode` includes it (on the primary or any
  `withReplicas()` replica), and every later call refuses once a connection the pool opened later
  reported it (that connection's session first has the flag stripped, so the statement it was opened
  for runs without it). Remove `NO_BACKSLASH_ESCAPES` from the global `sql_mode`, from
  `init_connect`, and from any `SET SESSION` the application runs. A mysql2 release containing
  sidorares/node-mysql2#4684 fixes the escaping once it is stable, but this version still refuses
  the mode whatever mysql2 is installed.
- **Drizzle on mysql2 reads the session mode at `connect()`.** Start now fails when MySQL is
  unreachable or gives no answer within 2 s, where it used to come up and fail on the first query.
  Start the application after MySQL is up, or retry the start.
- **Errors through `query()` on MySQL.** A Prisma `P2010` carrying a duplicate key or a write
  conflict now answers `409` where it was `500`, mysql2 `ER_LOCK_DEADLOCK` answers `409`, and a
  closed mysql2 connection answers `503`. Code that caught the `500` should catch
  `DuplicateKeyError`, `SerializationConflictError` or `DatabaseUnavailableError`.

### `setu check` and CLI-owned files (`@setu-ts/cli`)

`setu check` now reads `setu.config.ts` with a parser and compares each CLI-owned file with what
`setu sync` would write, so a project that passed `0.13.0` can meet new findings:

- **`setu.E019` — a plugin registered twice.** `app.register(CachePlugin())` (or any factory whose
  package a starter already composes, or composes through an option you set) fails at startup with
  "Duplicate plugin name". Configure it through the starter's option the message names instead. A
  second instance with its own `name` is not reported.
- **`setu.E003` listing lines — a CLI-owned file was edited.** A seam barrel,
  `src/modules/index.ts`, a module `index.ts` or a member's `src/transport/index.ts` differs from
  its render by more than formatting. Move the hand-written statements into a file you own, then run
  `setu sync`; it prints each statement it removes before it rewrites the file.
- **`setu.W006` on a discarded factory call.** `ViewPlugin();` or a `const` holding a plugin that
  nothing reads registers nothing: pass it to `app.register(…)` or remove it.
- **Names with non-ASCII letters are refused.** Rename a module directory, artifact file or
  workspace member such as `café` to `cafe` (the refusal suggests it). A project name must also be a
  valid Docker image name once it is in kebab case (`.` and `-` only between letters or digits, so
  `My.App`, which becomes `my.-app`, is refused).

Two things stop failing: a computed `pagePolicies` key (`{ [ROUTE_ID]: … }`) no longer makes the
config unclassifiable, and a config that re-exports `createApp` from another module gets one
`setu.W001` instead of `setu.E006` (`--strict` still fails it; silence `setu.W001` for
`setu.config.ts` if that layout is deliberate).

A module `index.ts` that does not start with the CLI's marker line is now the project's own:
`setu sync` leaves it byte for byte and `setu check` does not compare it. To hand it back to the
CLI, make this its first line:
`/** CLI-owned; regenerated by setu generate module or setu generate … --module <name>. */`. A
deleted module index is `setu.E007` (with `setu.E015` for the activation barrel's import of it and
`setu.E003` for the index's missing entries), and `setu sync` writes it again.

For a middleware that guards some pages or routes only, run `setu generate policy <name>`
(`src/policies/`) and attach it through `pagePolicies` or a route's `middleware`; a file left in
`src/middleware/` is global. A data-only module a page needs (a message catalogue) belongs in
`src/shared/`; `setu check` lets a page import it by value and checks what it imports.

### Workspace output (`@setu-ts/cli`)

**Workspaces generate from the workspace's own name, and the gRPC members serve at the root.** The
workspace Compose file renders `name: ${COMPOSE_PROJECT_NAME:-<name>}` from the workspace's slug,
and local images become `<name>-<member>:dev`: Compose's `<project>-<service>` default. The
`k8s/members.yaml` placeholder, the `:dev` comment in the Deno Dockerfile and the image regex the
deploy step uses follow the same name. Slugging lower-cases the root basename, drops characters
outside lower-case ASCII letters, digits, `_` and `-`, drops leading and trailing separators,
preserves a single `_`, a double `__`, and hyphen runs, and collapses other separator runs to `-`;
`setu-workspace` is the fallback when nothing remains. A recorded name outside the combined
Compose/Docker grammar is refused rather than re-slugged. After regeneration,
`docker compose -f docker/compose.yaml up` starts under a new project name while the old
`setu-workspace` containers still hold the published ports, so run
`docker compose -p setu-workspace down --remove-orphans` first. Built deploy images are unchanged.

Standalone `setu new` / `setu add --broker` output now starts with `name: <slug>` in
`docker/compose.yaml`. When a developer-owned file shows no top-level `name:` line (plain or quoted
key), `setu add` prints
`shows no top-level name: line; unless it names its project another way, add this near the top` and
leaves the file in place.

Workspace gRPC members now serve Connect and gRPC at the root, not under `/grpc` — `GrpcPlugin`
carries no `basePath`, generated callers carry none either — and a caller hand-written against
`http://host:port/grpc` must drop the `/grpc` prefix. A full-stack member exempts the paths it
serves — the member's proto package and the health and reflection service paths, by `RegExp` — from
form CSRF, so a page route served at that shape would need the same exclusion added. A proto package
added by a developer is not exempt: add its exclusion in the member's config, after
`...csrfExclusions()` in `csrf.exclude`, not in the generated transport module, which `setu sync`
rewrites.

**Workspaces carry their own operating values, and `k8s/members.yaml` becomes generated.** Each
member may carry a `deploy` object in `setu.workspace.json` — `replicas`,
`resources.cpuRequest/memoryRequest/memoryLimit`, `readiness` and `liveness` (`path` and timing) and
`healthcheck` — rendered by both renderers, with absent fields keeping the current values. The probe
paths move there too, out of the managed file. `replicas` is a safe integer from 1 through
2147483647; resources take a narrow form of Kubernetes' quantity (one to 19 digits, optionally a
point and one to three decimals, an optional suffix, no exponent): CPU is zero or a whole number of
thousandths, at most 2^63-1 cores, and memory a whole number of bytes, at most 2^63-1; a healthcheck
duration is at most 2^63-1 nanoseconds; `periodSeconds` and healthcheck `retries` are integers from
1 through 2147483647, and `initialDelaySeconds` is an integer from 0 through 2147483647. An invalid
known value refuses with `invalid-deploy-setting`, the exact field path and its requirement, and a
memory request may not exceed its effective memory limit. An unknown key is ignored and kept in
`setu.workspace.json` until you fix or remove it, with one warning per unknown key, per run, from
the commands that rewrite or deploy workspace files: `setu sync`, `setu generate app`,
`setu workspace ports --reallocate`, `setu workspace broker`, `setu workspace rpc`,
`setu workspace build`, `setu workspace deploy`, `setu devtool enable`, and `setu add` when it
rewrites them. A member may not end in `-pods` and may be at most 58 characters, so its generated
`<member>-pods` Service is a unique Kubernetes DNS label; the manifest reader, `generate app` and
`adopt` enforce the same rule.

Deploy compares the on-disk `k8s/members.yaml` with the manifest's render and refuses on a
difference: the message is
``k8s/members.yaml does not match setu.workspace.json; run `setu sync` ``. The way out is root
`setu sync`, which now regenerates the managed Compose, Kubernetes and Dockerfile files from the
manifest (it used to only loop over the members). Those managed files live at the workspace root;
the generated `k8s/README.md` says to edit the manifest, not the file.

**Adopted members start, and members written before 0.14.0 regenerate their preload.** `setu adopt`
moves the member's tooling files into the member (`instrumentation.mjs`, `eslint.config.js`,
`.prettierrc.json`, `.prettierignore`), so an adopted member lints and starts with the tooling it
needs; a project that lacked one of those files keeps it absent. A Node member now always carries
the `instrumentation.mjs` its Dockerfile copies, written create-only by `generate app`,
`workspace ports --reallocate`, `adopt`, a broker switch, `devtool enable` and root `setu sync` — an
existing file is left byte for byte, and a command that created it says so once. An adopted member
reads its own transport module and is printed the lines to add to `setu.config.ts` (the import and
the plugin wiring), so the next broker or RPC switch keeps working.

**Workers projects are refused by `adopt`, as by `new --workspace`.** The command exits 1 with the
reason (each Worker is its own deploy unit) and writes nothing.

**`adopt` refuses a move/write overlap before it changes anything.** If a planned write would
overwrite a project file that adoption is about to move, the command exits 1, writing nothing, in
both a dry run and a real run. It names the project's source file and its destination and says
`Move or rename the project's file, then run setu adopt again.`

**gRPC callers get discovery, and replicas spread calls.** A member generated with gRPC targets but
no discovery gains `ServiceDiscoveryPlugin` wired to the generated map — the same wiring a
microservice member has. A hand-written config without discovery is refused with the lines to add
(or, when a name it needs is already imported with `type` or from another module, the import to
change), and a config the CLI cannot read is refused with the construct it stopped at (and its line,
where the call scanner has one) and no lines to add, since a suggested line could register the
plugin twice. Any registration satisfies the check, a provider of the member's own included, and the
plugin may be imported (by name or through a namespace) from a project module that re-exports it.
The check bundles the config in memory with esbuild and asks whether code the config reaches
references `ServiceDiscoveryPlugin`, imported by its name or through `npm:` or `jsr:`: a
registration in a project module the config spreads in, re-exports under another name or reaches
through a namespace import counts, and in an imported module an exported function nothing calls does
not (a top-level call does); every export of the config file itself counts, called or not. It reads
relative imports and resolves nothing else itself, so it fails closed: only builtins, `node:` and
`bun:` specifiers, and `@setu-ts/*` packages that cannot register the plugin (by name or through
`npm:` or `jsr:`), are left unread without a word. When no registration is found and any other
import was not read (a relative import that resolves to no file, leaves the workspace or is reached
through any symbolic link, even one that stays inside, a module that does not parse, a URL import, a
starter (`@setu-ts/rest-starter`, `microservice-starter`, `full-stack-starter`), whose plugin
builders register discovery, or any other package or alias, by name or through `npm:` or `jsr:`),
the refusal names those imports, says the registration may be there, and offers no lines, since a
second registration throws at startup. It says to move such a registration where the check reads it
— a starter's `serviceDiscovery` option becomes `ServiceDiscoveryPlugin(discoveryOptions())` in the
plugin list — and an `npm:` or `jsr:` import in the config file itself is refused as unreadable.
Every member gains a headless `<member>-pods` Service and the generated discovery module exports
`discoveryOptions()`, which takes the `dns` arm when `SETU_DISCOVERY=dns` is set (Kubernetes) and
the static map otherwise, so gRPC calls and discovered HTTP calls spread over replicas. Member
configs generated from this release call `ServiceDiscoveryPlugin(discoveryOptions())`; a config
written earlier is user-owned and refuses the next broker or RPC switch with the line to add.

**Emulator endpoints no longer reach the cluster.** Pub/Sub's `PUBSUB_EMULATOR_HOST`, the Service
Bus data connection string and the administration connection string are Compose-only, so a deployed
member no longer points its SDK at an emulator host that does not exist. Pub/Sub and Service Bus
emulator workspaces render no `<member>-transport` ConfigMap; brokers with real cluster defaults
keep theirs. A deployed Service Bus member needs `SERVICE_BUS_CONNECTION_STRING` in its Secret (a
Pub/Sub member needs `PUBSUB_PROJECT_ID`), and deploy refuses a file without it, by name; an
emulator member's committed `.env.example` declares the data connection beside the emulator row, so
the refusal names it. Emulator-only variables (`PUBSUB_EMULATOR_HOST`,
`SERVICE_BUS_ADMIN_CONNECTION_STRING`) are Compose-only and are never required in a Secret.

**The Service Bus stack is pinned and serves request-reply.** The emulator image is pinned to
`mcr.microsoft.com/azure-messaging/servicebus-emulator:2.0.1`, Compose publishes the administration
endpoint as `127.0.0.1:${SERVICE_BUS_ADMIN_PORT:-5300}:5300`, and the generated config declares the
`messaging.replies` topic with no subscriptions — the broker creates its reply inboxes at run time
through the administration endpoint, which `SERVICE_BUS_ADMIN_CONNECTION_STRING` points at
(Compose-only, `sb://servicebus:5300`; local `sb://127.0.0.1:5300`). Request-reply works against the
emulator; without that variable a broker created from the operator's `.env` fails `request()` with
`ReplyInboxUnavailableError`. A stopped emulator's administration probe throws `ECONNREFUSED` with
no numeric `statusCode`, so the health indicator reports `up` with `reachable: 'unknown'`, not
`down`; data-plane publish evidence drives the outage transition. The SQL sidecar switches from the
retired Azure SQL Edge to `mcr.microsoft.com/mssql/server:2022-CU28-ubuntu-22.04`. Because the
release also changes the project name, remove the old stack, `sqledge` included, with
`docker compose -p setu-workspace down --remove-orphans` before the next
`docker compose -f docker/compose.yaml up`.

**`add`, `generate`, `sync`, `client`, `build`, `agents` and `devtool enable` refuse a symlinked
member.** They exit 1 with the refusal and write nothing when the member is reached through a
symbolic link (inside the workspace, or a resolved directory outside it). Run inside a member, the
check walks both the shell's logical working directory and the physical `--dir` target, so `..`
cannot escape the logical workspace and reach a linked member elsewhere. From the workspace root,
`check` and `sync` report each linked member they visit as an error and exit 1 (root `sync` still
writes the other members' own files (barrels and transport modules, for example), but none of the
root-generated files: that batch holds every member's discovery module (and, on Node, its preload),
the linked member's included, so the writer refuses it whole with a second error, and `--dry-run`
reports the same refusal), and `devtool enable <member>` refuses the member it is given; each checks
only that member's entry. A link in an ancestor above the workspace moves both paths alike and is
not refused. When the shell exports no logical `PWD` and the command runs inside the link's target,
there is no logical chain to walk and that case is not detected.

**Local backing services listen on `127.0.0.1` only.** The Compose services the CLI writes publish
their ports as `127.0.0.1:${PORT:-…}:…`, and the host defaults use `127.0.0.1` (Kafka's advertised
host listener, the Service Bus emulator strings, Mailpit's `SMTP_HOST`). Another machine on the
network can no longer reach them. A workspace picks this up from root `setu sync`, which regenerates
its Compose file; a standalone project's `docker/compose.yaml` is the developer's own, so prefix its
port lines with `127.0.0.1:` by hand. A port published without the prefix listens on every
interface, as it did before.

**`workspace deploy` checks the cluster before it reports success.** After the rollout it reads each
member Secret's `resourceVersion` and its Deployment's pod-template stamp again. It exits 1, rather
than reporting success while pods keep older Secret values, when the Secret moved (another deploy
rotated it: run the deploy again) or when the pod template does not carry the version this run set
(something in the cluster rewrites the annotation, usually an admission policy: allow it, then
deploy again). That read needs the `get` verb on Secrets in the namespace, beside what applying them
needs. Before building, dry runs included, deploy asks `kubectl auth can-i get` for each member
Secret and refuses, naming the Secret, when the answer is no (or cannot be read), so nothing is
built or applied. On Secrets, deploy uses `create` and `patch` on each member Secret
(`<member>-env`, through server-side apply) and then `get` on it, and `get` alone on each
`--pull-secret` name. Narrowing the `get` rules limits reads through the Secrets API only: an
identity that can apply Deployments can still reach any Secret in the namespace through a pod.

**Ctrl-C exits 130, not 1.** A `workspace build` or `workspace deploy` interrupted mid-run exits 130
with one line naming what had happened: `Interrupted while building; nothing was applied.` when no
image finished, `Interrupted after building <members>; nothing was applied.` after at least one, or
``Interrupted while applying; run the same `setu workspace deploy` command again, with the same options, to finish.``
after the build. A deploy run without `--context` names the current context it was applying to
(``Interrupted while applying to context <name>; … again with `--context=<name>` and the same options, to finish.``),
so the retry cannot land on another cluster if the current context changes. Instead of a masked
`failed (exit 1)`, the shared `createCommandRunner` passes `signal` and `killSignal: 'SIGINT'`, so
any CLI command run through it sends SIGINT on abort.

**`workspace broker nats` warns once per string literal whose topic NATS would refuse**, in `src/`
and `setu.config.ts`, naming the file and line, then goes ahead. Only files that import
`@setu-ts/messaging-plugin` or name `CAPABILITIES.MESSAGING` are scanned, and only string literals
in them; a topic held in a constant or built at run time is not guessed at. In-process event names
in other files are not read, but one in a scanned file is (an `eventBus.subscribe('order.created')`
beside a messaging import warns too).

**`generate app` writes the empty keys its deploy needs.** Template-declared variables whose
`develop` value is `''` and which are not secrets (`TRUSTED_PROXIES` and `TRUST_FORWARDED_HOST` for
the full-stack template) are written into the operator file with their description as the comment
above them; an existing entry is never changed.

**README transport notices name the missing markers.** The notice says which markers are missing
(`<!-- setu:transport -->` and `<!-- /setu:transport -->`) and where they go, instead of the generic
"README.md has no transport section".

**`.dockerignore` describes its own build context.** A workspace says "The build context is the
workspace ROOT"; a standalone project says "The build context is this project's directory". The five
standalone `apps/*/.dockerignore` files regenerate.

### SSE messages with line breaks in `id` or `event` are refused (`@setu-ts/sse-plugin`)

Messages whose `id` contains a line break (`\r` or `\n`) or NUL (U+0000), whose `event` contains a
line break, whose `id` or `event` is not a string, or whose `retry` is not a non-negative whole
number of milliseconds are refused: `send` and `publish` throw a `TypeError` naming the problem and
write nothing. `publish` also checks the message once BEFORE delivering — a message it cannot encode
(a circular structure or a `bigint` nested in data included) throws from `publish` and no member and
no cross-replica backplane receives it. That includes `data` of `undefined`: `send` already refused
it, but `publish` used to deliver nothing silently and now throws, so check optional data before
publishing. A message refused on arrival from the realtime backplane is dropped and logged at `warn`
(`sse: refused backplane message`, with the channel and the reason, not the content).
`SsePlugin({ retryMs })` must be a whole number from 0 to 2147483647 — anything else is refused when
the plugin registers.

What to do: strip or encode line breaks before putting user text in `id` or `event`; wrap `publish`
in `try`/`catch` if a message may be unencodable; give `retryMs` a whole number. String `data` with
a lone `\r` now becomes extra `data:` lines (split at `\r\n`, `\r` and `\n`) — the browser joins
them with `\n`, so text with a lone `\r` arrives with `\n` there.

### `maxDepth` counts through fragments (`@setu-ts/graphql-plugin`)

Depth now counts through fragment spreads: a field inside a named fragment counts at the depth where
the fragment is spread, so a deep query written with fragments can no longer bypass `maxDepth`. Only
fields add a level — an inline fragment (`... on T { }`) and a fragment spread add none (before, an
inline fragment counted as a level) — and the deepest operation in the document is measured,
reporting one error. Top-level `__schema` and `__type` introspection is not counted (matched by the
field's own name, so an alias or a fragment name cannot use the exemption). Documents that are deep
only through fragments, which used to be served, are now refused.

What to do: if a legitimate client query is now refused, raise `maxDepth` to its real depth.

A `maxDepth` that is not a non-negative integer is refused when the plugin registers. If it comes
from an environment variable, give the variable a value or leave the option out (the default is 10):
`Number(undefined)` is `NaN`, which used to disable the limit silently. A negative `maxDepth` used
to turn the limit off; use `0` to keep it off.

### Documents are bounded at parse (`@setu-ts/graphql-plugin`)

The new `maxTokens` option (default 15,000) bounds a document's lexical tokens at parse, so a larger
document is answered with a parse error before any validation rule runs. If an application's clients
send larger documents, raise `maxTokens`. Setting it to `0` turns the token limit off; a document
that still exhausts the engine's call stack during parse or validation is answered with
`Document is too complex to process`, never a 500.

The new `maxNestingDepth` option (default 200) bounds the nesting of `{` and `[` in the source
before parsing, so a deeply nested document is answered like a parse error without ever reaching the
parser. A value that is not a non-negative integer is refused when the plugin registers; `0`
disables the limit. A document over the limit is answered with
`Document nesting exceeds <n> levels`. The same limit applies to the objects and arrays in a
request's `variables` (`Variables nesting exceeds <n> levels`); the variables object itself counts
as level 1, so a value nested 200 levels inside it is refused at the default; a client that sends
variables that deep needs a higher `maxNestingDepth`.

The plugin now needs graphql 16.6 or newer (peer range `^16.6.0`): the parser token limit was added
in 16.6.0. An application on 16.0–16.5 upgrades graphql within 16.x. An injected `graphqlModule`
must honour the parse option `maxTokens` or its newer name `maxLexicalTokens` (graphql 16.6 added
`maxTokens`; later 16.x releases also read `maxLexicalTokens`), and the plugin passes both.

### APQ `ttlSeconds` and `maxEntries` are checked (`@setu-ts/graphql-plugin`)

`GraphqlPlugin({ apq: { ttlSeconds } })` now refuses a value that is not a finite number above 0
with a `RangeError` when the plugin registers. An application without a cache store could pass
`NaN`, `0` or a negative number before, because the in-process fallback never read it; it now fails
at startup. With a cache store, such a value already broke APQ: `0` or a negative value kept nothing
in the memory, Redis or Cloudflare KV store, and `NaN` failed each write on the memory and Redis
stores. Omit `ttlSeconds` for the 300-second default, or set a positive number of seconds.

`apq.maxEntries` must now be a whole number of at least 1. `NaN` or `Infinity` used to leave the
in-process store without a bound, and `0` or a negative value kept a single entry; each is now
refused at startup, with or without a cache store. Omit it for the 1000-entry default.

### Only GraphQL errors are shown unmasked (`@setu-ts/graphql-plugin`)

With `maskInternalErrors` on (the default), an error with no wrapped cause reaches the client
unmasked only when it is a `GraphQLError` (graphql's own validation and parse errors, for instance)
or one of the plugin's own refusals. Some of graphql's own errors do carry a cause and stay masked,
as before: a variable value graphql cannot coerce, for one. A resolver that throws a plain `Error`
carrying a `path` array, which graphql used to pass through as the reported error, now gets
`Internal server error` and the error is logged. To show a message to the client, throw an `Error`
or a `GraphQLError` with an explicit `extensions.code`, or a 4xx `HttpError`. graphql wraps what a
resolver throws unless it already carries a `path` array, so an uncoded `GraphQLError` from a
resolver is masked too, as before; one built with a `path` is reported as is and shown.

### Event handlers changed during a publish (`@setu-ts/events-plugin`)

A publish is delivered to the handlers subscribed when `publish` was called. Subscribing or
unsubscribing during a dispatch takes effect from the next publish: a handler subscribed
mid-dispatch does not receive the in-flight event; a handler unsubscribed mid-dispatch that had not
run yet still receives it. Each unsubscribe function removes only its own subscription, and calling
it again does nothing — before, a second call could remove another registration of the same
function.

This only matters for code that subscribes or unsubscribes from inside a handler. If an existing
handler subscribes or unsubscribes, expect the subscription change to take effect on the next
publish, not the in-flight one.

### Heartbeat echoes no longer reach `onMessage` (`@setu-ts/websocket-plugin`)

When `heartbeatMs > 0`, an inbound TEXT frame exactly equal to `heartbeatPayload` (default `'ping'`)
on a route that takes part in heartbeats is dropped (an empty `heartbeatPayload` turns the drop off)
before the route's behaviours and `onMessage` handler — it still counts as inbound activity for
`idleTimeoutMs`. A route with `heartbeat: false`, binary frames, any other text, and
`heartbeatMs: 0` are unaffected.

What to do: remove any code that filtered the echo out yourself. An application whose own clients
send the heartbeat payload as a message (a client `'ping'` answered with `'pong'` from `onMessage`,
on the default payload) no longer receives it: set a different `heartbeatPayload`, or pass
`heartbeat: false` on that route and run its own liveness protocol.

### Redaction sees what is written (`@setu-ts/common`)

Redaction now sees a value the way `JSON.stringify` would write it: a value's `toJSON()` result is
what gets redacted (`toJSON` receives the property key), and any other object is walked by its own
enumerable fields. A boxed `String`, `Number`, `Boolean` or `BigInt` is written as `JSON.stringify`
writes it: its `toJSON` result when it has one (own or inherited), else `String(box)` or
`ToNumber(box)` for a string or number box (a conversion that throws is replaced by
`'[unserializable value]'`) and the stored primitive for a boolean or bigint box (`JSON.stringify`
itself throws on a bigint box), and a function-valued `toJSON` entry is left out of the copy; the
record passed to `redactRecord` is walked by its own fields, without applying its own `toJSON`. A
class instance in log metadata or audit metadata is therefore written as a plain, masked object
instead of passing through unredacted. An `Error` redacts as its serialized form; a `Date` and
binary values (`ArrayBuffer`, typed arrays, `Buffer`) pass through unchanged unless their `toJSON`
is not the built-in one (an own one, or a subclass's), which is then applied (an application class
named `Buffer` that extends `Uint8Array` is treated as the host `Buffer`); and a `toJSON` that
throws is replaced by `'[unserializable value]'` in that field, so the rest of the log entry is kept
(it used to replace all of the entry's metadata with `'[unserializable metadata]'`).

## 0.13.0

### `pagePolicies` and `RouteDefinition.middlewareGroups` (0.13.0)

Only two kinds of code need a change, and neither exists in a generated project:

- **A custom `loadRequestHandler`** (a hand-written development entry) must also return
  `pageRoutes: { build, matchRoutes }` — the build React Router serves and `matchRoutes` from the
  same `react-router` module — before the application sets `pagePolicies`; `ReactRouterPlugin`
  refuses to register without it. The default loader and the generated `dev.ts` already return it.
- **Code that dispatches a `RouteDefinition` itself**, instead of through the kernel, must run
  `middlewareGroups`: after the static `middleware`, call `select(ctx)` and run the named groups, in
  that order, before the handler. A dispatcher that ignores them skips the guards in them.

### `csrf.exemptBearer` and `IAgentRunService` (0.13.0)

Custom `IAgentRunService` implementations must add the required
`startAs({ tenantId, principalId }, definition, { messages })` member. It starts without a request
and calls no background hook; a later sweep recovers work after process eviction. Tenant is a
string; principal is a non-empty string or null.

`apiKey.header` and `jwt.header` set to `cookie` in any case now fail registration with
`AuthPluginConfigurationError`. Use a dedicated header such as `X-API-Key`, or session
authentication for cookies. Authenticated header credentials with a new session skip form CSRF by
default; a restored session or any non-Bearer Authorization still needs a token.
`csrf.exemptBearer: false` checks every unsafe request. An exempt request also commits no session
and sends no `Set-Cookie`, even on a `csrf.exclude`d path, so an API-key-to-cookie exchange route
needs `csrf.exemptBearer: false`, as a bearer exchange route already does. API-key validator throws
now propagate as `AuthenticationUnavailableError` (503 with `errorHandler`), including public
key-bearing routes; return null to reject an invalid key.

### Vector-store readiness (M140d, `@setu-ts/vector-store-plugin`, `@setu-ts/common`, `@setu-ts/cloudflare-plugin`)

`VectorStorePlugin` now registers a `vector-store` health indicator that joins `/ready`, so a
replica leaves readiness while its vector backend is unreachable, or while Qdrant refuses its API
key. To keep the previous behaviour, pass
`HealthPlugin({ readiness: { exclude: ['vector-store'] } })`. A custom `IVectorStoreAdapter` needs
no change: without the new optional `isHealthy()` it stays `up` as `reachable: 'unknown'`.

### Deployment output (M140c, `@setu-ts/cli`)

Images set `NODE_ENV=production`. New Bun and Deno `start` scripts set it too; a new Node `start`
script defaults it to `production` only when it is unset, keeping a preset value. A regenerated
Compose file adds healthchecks and `depends_on`. Broker defaults move from Deployment `env:` entries
to a `<member>-transport` ConfigMap listed before the Secret, so a value in
`k8s/secrets/<member>/.env` now takes effect.

A workspace member's config must call the transport module's `runtimeOptions()`, which serves gRPC
members over cleartext HTTP/2: `runtime: runtimeOptions(),` in a full-stack starter's options, or
`RuntimePlugin({ ...runtimeOptions(), <its existing options> })` in a plugin-list config, imported
from `./src/transport/index.ts`. `setu workspace broker`, `setu workspace rpc` and `setu add grpc`
refuse until it does and print the line to add. `setu sync` adds the export to each member's
transport module; `setu workspace ports --reallocate` rewrites the Dockerfile, Compose file and
Kubernetes manifest (it also reassigns every member's port). A Bun image now needs a `bun.lock`
beside `package.json` (run `bun install` and commit it; a project with only `bun.lockb` converts
with `bun install --save-text-lockfile`), and Bun and Deno images run the project's own `check`, so
an image no longer builds from code that check refuses. Existing members get no values written into
`k8s/secrets/<member>/.env`; only secrets recorded from now on are.

### Security defaults (M140a, `@setu-ts/auth-plugin`, `@setu-ts/session-plugin`, `@setu-ts/websocket-plugin`, `@setu-ts/sse-plugin`, `@setu-ts/cli`)

Use HS256 keys of at least 32 UTF-8 bytes; a missing or shorter key now raises
`AuthPluginConfigurationError`. Configure `jwt: {}` to resolve JWT_SECRET from secrets,
configuration or the environment. Fetch a fresh form-CSRF token after session regeneration,
including sign-in and MFA promotion. WebSocket messages default to a 1 MiB bound (`0` opts out); SSE
defaults to a 30-second heartbeat (`heartbeatMs: 0` opts out).

`@Roles`, `@Permissions`, `@RequirePolicy`, `@ScopedRoles`, `@ScopedPermissions` and method-level
`@Public` on a `@Gateway`'s WebSocket handlers now fail startup. Class-level HTTP authorization is
also refused unless the class also serves HTTP routes and the gateway declares its own handshake
guards. Authorize the handshake with `@Gateway(path, { guards })`.

`SessionPlugin` now reads `SESSION_SECRET` from configuration before the environment, and the
secrets plugin's `configFallback: false` no longer prevents a dotenv value from reaching it. An
invalid `maxMessageBytes` or `heartbeatMs` now throws instead of becoming unlimited or a 1 ms timer.
A generated `migration --down` reverses the newest migration; `--down=<n>` and `--down=all` reverse
more.

When upgrading a generated Deno project, update the exact CLI version in its `check` task alongside
the `@setu-ts/*` dependency versions. There is no `setu upgrade` command. Run the full-stack `build`
task before `start`; `start` no longer installs or builds. Installation runs without blanket
lifecycle-script permission, and third-party dependencies retain a one-day cooldown.

### Workers, Deno and Bun output (M140b, `@setu-ts/cli`)

`setu add queue` is refused on Workers. Use `CloudflarePlugin({ queue: { binding } })` with a
`queue` export. An empty `PORT`, broker, Redis or discovery value now falls back to its default.
Workers projects carry no `deno.json`.

### Generated code (M140d, `@setu-ts/cli`)

Generated event type names are PascalCase. `setu g schema` writes `z.strictObject({})`, which
refuses bodies with fields until fields are added. The devtool `dev` script runs `tsx` with the
telemetry preload and the project's dotenv flag.

### Typed capability lookups (M139g, `@setu-ts/common`, `@setu-ts/kernel`, `@setu-ts/testing`, `@setu-ts/react-router-plugin`, `@setu-ts/cli`)

`services.get(CAPABILITIES.LOGGER)` now infers `ILogger`. Correct explicit interfaces and widening
still work; downcasts and wrong token/interface pairs fail. Use the bound interface's methods, or
narrow with `instanceof` for an implementation's extra method
(`if (cache instanceof CacheService) await cache.getOrSet(…)`). `register` and `registerFactory`
require the whole bound contract: an empty or partial object no longer compiles, so tests use a full
double or `overrideCapability` for a partial replacement. A write under a `serviceToken` or
`requestServiceToken` takes its type from the token: drop an explicit type argument such as
`register<ProductsService>(PRODUCTS, …)`.

Replace `serviceToken<T>(name)` with `requestServiceToken<T>(name)` for entries registered with
`requestService`. Read those entries with `resolveRequestService` or React Router's `getService`;
raw `get` and `getAll` refuse them. Singleton entries keep `serviceToken`. Neither typed token can
be assigned from a plain string now. Custom strings, derived tokens and unbound standard tokens
retain explicit service types. Single generic registry implementations still compile.

A standard token reported as "not assignable to parameter of type 'UnboundToken'" can indicate a
wrong explicit interface or two installed copies of `@setu-ts/common`. Correct the pairing, or
dedupe common so all packages share its unique-symbol brands.

New full-stack scaffolds read `TRUST_FORWARDED_HOST`: leave it empty or `false` unless your listed
`TRUSTED_PROXIES` overwrite `X-Forwarded-Host`. `true` requires a nonempty proxy list; other values
fail configuration without echoing the value. `setu check` now warns with `setu.W006` when an
installed plugin has no call in `setu.config.ts`: a zero-config provider, or one whose registration
`setu add` prints (`session`, `telemetry`, `feature-flags`, `localization`, `multi-tenancy`,
`notification`, `service-discovery`, `static`, `graphql`, `grpc`, `database`, `vector-store`, `mcp`,
`di`, `cloudflare`, `react-router`). `auth-plugin` is not checked, because its quota helpers work
without the plugin. A config built on a starter gets the warning for an installed package whose
starter arm is unset, for the arms the starter registers only when set (`database`, `session`, `di`,
`graphql`, `serviceDiscovery`, `realtime.backplane`, `realtime.websocket`, `realtime.sse`,
`featureFlags`, `notifications`, `multiTenancy`, `reactRouter`, `static`). A project that registers
one of these from another module now gets the warning, and `setu check --strict` fails on it:
silence that id in `.setu-ts/check.json`. On Cloudflare Workers, `setu add cache` and
`setu add storage` are refused; serve both from `CloudflarePlugin`'s KV and R2 arms instead.

### Form bodies and file uploads (M137c, `@setu-ts/validation-plugin`, `@setu-ts/openapi-plugin`, `@setu-ts/sdk`)

Run `setu client` once to regenerate clients for routes with `forms: true`: `setu client --check`
reports drift until regeneration. Their document now lists JSON, urlencoded and multipart, or
multipart alone when a file field is present. Generated binary fields are typed `Blob`; a `File` is
assignable and keeps its name, while a bare `Blob` is named `blob` by the runtime.

Install `zod` (`^4.6.6`) when using `formFile` from `@setu-ts/validation-plugin/zod`. It is an
optional peer needed only by that subpath.

An operation whose request body lists only unsupported media types now throws `OpenApiCodegenError`
with `path` and `method`:
`request body media types … are not supported: the generated method would drop the body`. Previously
it silently generated a method with no body argument. List `application/json` or
`multipart/form-data` for that body, matching what the route accepts. Codegen selects JSON when
listed, otherwise multipart.

Code that reads a document through the `OpenApiDocument` type and indexes
`requestBody.content['application/json'].schema` no longer compiles under `strict`: the JSON entry
is optional because a file route lists `multipart/form-data` alone. Use `?.`, or check which media
type the body lists.

### Derived error responses (M137b, `@setu-ts/openapi-plugin`, `@setu-ts/rest-starter`, `@setu-ts/cli`)

The generated OpenAPI document now lists the errors a route's guards, body validator, route-level
rate limiter and idempotency middleware answer with, and emits each operation's responses in
ascending status order. Run `setu client` once to regenerate the typed client; until you do,
`setu client --check` reports the changed document as drift.

To stop the derived statuses, pass `OpenApiPlugin({ deriveErrorResponses: false })`. The ordering
stays, and a declared 409, 415, 422 or 429 without a description now reads by its status name rather
than `Response`.

`createRestApp()` sets `errorSchema: 'rfc9457'` while its validation format is RFC 9457, so derived
errors carry a `ProblemDetails` body. `buildRestPlugins()` installs no error handler and sets no
`errorSchema`, and neither does `createMicroserviceApp()`, which composes from it: pass
`openapi: { errorSchema: 'rfc9457' }` where an RFC 9457 `errorHandler` is installed. New `rest` and
`microservice` projects pass the same option in `setu.config.ts`; an existing project adds it there
to get the body.

### `trustForwardedHost`, worker-pool labels and the starter body limit (`@setu-ts/http-security-plugin`, `@setu-ts/worker-pool-plugin`, `@setu-ts/rest-starter`)

- **Behind a proxy, the public host is the `Host` header unless you opt in**
  (`@setu-ts/http-security-plugin`). If your proxy rewrites `Host` to an internal name and puts the
  public one in `X-Forwarded-Host`, add `trustForwardedHost: true` to `ipSecurity`; the table in
  [deployment](deployment.md) lists common proxies. Leave it off behind Cloudflare Tunnel, which
  passes a client's `X-Forwarded-Host` through. Nothing changes for `forwardedHeader: 'forwarded'`.
- **`X-Forwarded-Proto` is read from its rightmost entry** (`@setu-ts/http-security-plugin`), the
  value the proxy next to the application wrote; it was the leftmost. Behind two trusted proxies
  where the outer one terminates TLS and the inner one appends, the header arrives as `https, http`,
  so the published origin turns from `https://` into `http://`: `secure: 'auto'` session cookies
  lose `Secure`, `publicRequestUrl` builds `http://` links, and the WebSocket origin check refuses
  `https://` pages. Have the inner proxy overwrite `X-Forwarded-Proto` with the scheme the outer one
  received (nginx: `proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto` behind a
  TLS-terminating outer proxy), or switch to `forwardedHeader: 'forwarded'`.
- **Worker-pool dashboards** (`@setu-ts/worker-pool-plugin`). `task_module` values and the health
  payload's pool name are now the module's file name (`resize-image`), not its URL, and the health
  key is `task`, not `taskModule`. Update alert rules and dashboards that match the old values; set
  `pools[<specifier>].label` for a name of your choosing.
- **Starter applications refuse bodies over 1 MiB** (`@setu-ts/rest-starter`,
  `@setu-ts/microservice-starter`, `@setu-ts/full-stack-starter`). Routes that accept larger bodies
  (file uploads) raise the bound with `runtime: { maxBodyBytes: 10 * 1024 * 1024 }` in the starter
  options or the `setu.config.ts` builder.
- **A malformed `Content-Length` answers `400`** where `requestSize` is enabled. A correct client
  never sends one; no change is needed unless a test sends one deliberately.

<!-- version:history -->

## 0.12.0

### Workspace broker and RPC style (M138, `@setu-ts/cli`)

<!-- version:history -->

- **Flags.** Replace `setu new --workspace --transport <broker>` with `--broker <broker>`, and
  `--transport-url` with `--broker-url`. Replace `--transport grpc` with `--rpc grpc` on each
  `setu generate app` that should serve gRPC. Scripts and CI calling the old flags now exit `2`.
- **Manifest.** Nothing to do: a version-1 `setu.workspace.json` is read as before and written back
  as version 2 by the next command that writes it. A `0.11.0` CLI refuses a version-2 file, so
  upgrade every machine that runs `setu` in the workspace together.
- **Existing members.** Run `setu sync` in the workspace to write each member's
  `src/transport/index.ts`. Then make each `setu.config.ts` call it — `setu workspace broker` and
  `setu workspace rpc` refuse until it does, and print exactly these lines (since 0.13.0 also the
  `runtimeOptions()` call; see Deployment output above):
  - `import { messagingOptions, queueOptions, transportPlugins } from './src/transport/index.ts';`
    (a full-stack member also imports `csrfExclusions`);
  - `MessagingPlugin(messagingOptions())` and `...queueOptions()` inside `QueuePlugin`, in place of
    the literal broker options (`messaging: messagingOptions(config)` and
    `queue: { ...queueOptions(config) }` on a full-stack member);
  - `...transportPlugins(),` in the plugin list, in place of a `GrpcPlugin(...)` call
    (`for (const plugin of transportPlugins()) app.register(plugin);` on a full-stack member, and
    `csrf: { exclude: [...csrfExclusions()] }` in its session options).

### CLI gates, generators and workspace deploy (M131c, `@setu-ts/cli`)

- **Briefs.** Run `setu agents` and commit the rewritten briefs: `setu agents --check` reports every
  brief written by an older CLI as stale, so a CI job running it fails on the version bump.
- **Development ports.** Members now record `inspectPort`, and a full-stack member `vitePort`, from
  `devBasePort` (default `basePort + 2000`). `setu workspace ports --reallocate` adds them, but it
  also reassigns every member's application port from `basePort` and regenerates the discovery
  modules, container and Kubernetes files. For a member that never recorded an inspector port it
  prints the `--inspect=127.0.0.1:<port>` to set in `start:debug` and leaves the script unchanged,
  and it prints the lines a full-stack `dev.ts` that does not read `VITE_PORT` must set.
- **Deno tooling.** The runtime image no longer pins `@setu-ts/testing`: regenerate the container
  files with `setu workspace ports --reallocate`, which rewrites the devtool entries, discovery
  modules, manifest, container and Kubernetes files (and reassigns ports, above). Generated
  `deno run npm:` commands carry `--no-lock` in new projects only; in an existing member, add
  `--no-lock` to each such task by hand so it stops writing `deno.lock`.
- **Config wiring.** Imports alone no longer satisfy `setu check`: `registerModules` must be called
  (E006), and an imported registrar absent from a barrel's registration code reports E003. Add the
  call `setu check` names; `setu sync` restores a drifted barrel.
- **Unlisted services.** A service missing its `describe<Name>` export now reports W005 instead of
  E001, so the run still passes. A silence entry for E001 on that service matches nothing and now
  reports W004; replace it with W005.
- **Workers local variables.** Add `.dev.vars` to `.gitignore` by hand in an existing Workers
  project; every new one ignores it, including projects that emit no variables file.
- **Shadowed plugin commands.** `setu commands` omits a plugin command whose name a built-in verb
  reserves and warns once. Rename the plugin's command; built-in verbs always match first.
- **W001 silences.** The located W001 names the construct, line and symbols, and its path is now
  `setu.config.ts` rather than the barrel it used to name. A bare `"setu.W001"` entry still silences
  it; an entry naming a barrel path (`src/controllers/index.ts`, `src/modules/index.ts`) matches
  nothing and reports W004, so change its path to `setu.config.ts`.

New projects get all of this from `setu new`; V11-3's config comments and X93-8's card hint apply to
new scaffolds only.

### WebSocket Origin check and the GraphQL execute method rule (`@setu-ts/websocket-plugin`, `@setu-ts/graphql-plugin`, `@setu-ts/common`, `@setu-ts/kernel`)

- **Cross-site WebSocket handshakes are refused.** `WebSocketPlugin` now refuses, with `403`, every
  handshake whose `Origin` is neither the app's public origin nor listed in the new `allowedOrigins`
  option — on every WebSocket route, GraphQL's `/graphql/ws` included. Clients with no `Origin`
  header (Node, mobile, other servers) are unaffected. A browser front end served from another
  origin — a separate SPA host, or a dev server on its own port such as Vite's — must be listed:
  `WebSocketPlugin({ allowedOrigins: ['https://app.example.com', 'http://localhost:5173'] })`. The
  first refusal of each origin is logged at `warn` with the origin to add. Behind a reverse proxy —
  above all a TLS-terminating one, where the request URL is `http://` and every `https://` page
  would be refused — trust it with
  `HttpSecurityPlugin({ ipSecurity: { trustProxy: true, trustedProxies: [...] } })` so the public
  origin is the one the browser saw (the full-stack template sets this from its `TRUSTED_PROXIES`
  env var), or list the public origin in `allowedOrigins`. `checkOrigin: false` restores the old
  behaviour.
- **`IGraphqlService.execute(params, ctx)` without a method runs a mutation only for `POST`.** An
  application route that calls `execute` with a request context and no method from a `GET`, `HEAD`,
  `PUT` or other non-`POST` request now gets a `405` (`METHOD_NOT_ALLOWED`) for a mutation. Pass the
  method explicitly if the route is meant to run mutations.
- **Custom `IWebSocketService` implementations** may read the new optional third `routeUpgrade`
  argument, `publicOrigin`; ignoring it remains valid.

### GraphQL cross-site refusals and caller errors (`@setu-ts/graphql-plugin`, `@setu-ts/exceptions`)

- **A 4xx `HttpError` carries the status hint.** `notFound()`, `forbidden()` and every other 4xx
  `HttpError` now carry the `common` status hint, so without `errorHandler` the kernel's fallback
  serves its own status instead of `500`, with URL userinfo in its message masked. Update tests,
  dashboards and log alerts that expected the `500`.
- **GraphQL refuses cross-site requests and names caller errors.** A `POST` to `/graphql` or
  `/graphql/stream` whose `content-type` media type is not exactly `application/json` (parameters
  ignored) is now `415`, a missing header included; send `application/json`. A mutation over
  `GET /graphql/stream` is now `405` with `Allow: POST`; send it as a `POST`. A resolver that throws
  a 4xx `HttpError` or another 4xx-hinted error is answered with its `detail` and a code
  (`NOT_FOUND`, `FORBIDDEN`, `UNAUTHENTICATED`, …) instead of `Internal server error` /
  `INTERNAL_SERVER_ERROR`; update clients and dashboards that keyed on that code.

### Kernel, runtime and plugin contracts (M131b, `@setu-ts/kernel`, `@setu-ts/runtime`, `@setu-ts/auth-plugin`, `@setu-ts/resilience-plugin`, `@setu-ts/openapi-plugin`, `@setu-ts/messaging-plugin`, `@setu-ts/full-stack-starter`, `@setu-ts/cli`)

- **Header batches are atomic.** If `setHeaders` throws, none of its entries was written. Remove
  code that relied on partial writes, and make custom IResponse implementations validate the batch
  before applying it.
- **Request cleanup waits for the handler.** Buffered responses normally await cleanup. If
  middleware responds early without awaiting next(), the response returns immediately but scopes and
  deferred cleanup stay alive until the handler settles. Shutdown drain waits for that work within
  its existing bound; a handler still running when the bound expires has its cleanup run when it
  settles, after `stop()` returned and the close hooks ran. ctx.signal still means connection
  severance.
- **A definite session-stamp mismatch revokes the HTTP auth record.** It deletes the record and
  regenerates the session when the old cookie is next presented, even if that request then throws.
  With a store, an id revoked that way stays revoked if the stamp is later restored; an id never
  presented while the stamp differed is not revoked, and a copied encrypted-cookie session has no
  server-side record to revoke. So a stamp must only move forward: to end sessions, set a new value,
  never restore an old one. A reader fault remains a one-request suspension without mutation;
  read-only fromHeaders/WebSocket callers remain suspension-only. Sign in again after a definite
  mismatch.
- **A throwing request still revokes a regenerated session's old row.** With a session store, a
  handler that calls `regenerate()` and then throws (a failed sign-in or second-factor step) now
  loses the pre-login stored session, such as an anonymous cart; previously the old row survived.
- **Retry options are validated earlier.** `defaultRetry` is checked during registration, and
  selected policies at wrap time: limit must be a safe integer at least 1, delay finite,
  non-negative and at most 2147483647 ms (a runtime timer clamps anything longer to 1 ms). Invalid
  policies throw RangeError. Use limit 1 for one attempt.
- **OpenAPI component names can change.** A reused node uses its own Zod id, otherwise its site plus
  schema path (for example PostOrdersBodyLinesItems). Roots keep their own name and nullable
  primitives stay inline. Regenerate document and SDK together; inspect setu client --check for
  renamed component types. Explicit ids keep names stable across operation ordering; an id must
  match `[A-Za-z0-9._-]+` to be used as a name, and an id equal to another operation's root name
  gets a suffix rather than taking it.
- **Cancelled/failed body reads are client faults.** RequestBodyReadError carries a fixed 400 detail
  and retains the native cause. It logs at warn; HTTP metrics labels the hinted status and
  increments errors only for 5xx. Update tests/dashboards that expected a 500 or error-level upload
  cancellation. Bun's size message maps to RequestBodyTooLargeError/413; an omitted cap is reported
  as Infinity with a generic native-limit detail, not an invented configured limit.
- **The kernel fallback now honors 4xx hints without errorHandler.** It serves the hint's status,
  title and detail, as `errorHandler` would, and logs at warn. Request logging and HTTP metrics now
  label such a response with the status actually served (`fallbackErrorStatus`), and metrics count a
  thrown `HttpError` under `errorHandler` with its served status rather than 500. Unhinted and
  5xx-hinted errors retain opaque 500/error. Applications using errorHandler keep its configured
  format. `RouteRegistrationError` now lets startup code branch on regex-parameter,
  unsupported-pattern or duplicate, and decorated messages identify the controller/method; catch
  this class instead of matching generic Error strings.
- **Node start waits for binding.** A taken port rejects startup with its native code. Injected
  NodeServeHost implementations must also wait until bound. Regenerate the devtool entry to gain its
  creation/start catch and connector guidance. New Node start scripts check dist/main.js first; run
  build before start. Devtool help now names setu devtool enable.
- **Other contract repairs.** Boot validation now reports controller and unrelated findings together
  once. Diagnostics admission prefers idle untrusted sockets before trusted sockets at its unchanged
  32-socket cap. Kafka suppresses its already-delivered first-join rewind window; ordinary
  at-least-once redelivery remains.
- **Browser documents.** With reactRouter set, both full-stack factories default the HTTP security
  referrer policy to same-origin unless the application supplied a policy or disabled it/headers.
  Hand-composed React Router apps should set that policy themselves to avoid Origin: null form
  refusals. The generated view layout now emits its doctype; update existing full-document layouts
  with raw('<!DOCTYPE html>') before html. Fragments, renderView and @Render remain unchanged.
- **Typed DI tokens still have no runtime type guard.** T is erased. Run generated check/build
  (tsc); start:dev/tsx does not type-check.

### MCP route tools (M133, `@setu-ts/mcp-plugin`)

Existing applications require no migration. To opt in, run `setu add mcp`, register `McpPlugin({})`
and mark chosen routes with `mcpTool()` or controller methods with `@McpTool()`. The optional
`tools` list supplies exact method/path bindings as an alternative. Every tool route needs a
security brand or defined `schema.security`; `publicRoute()` and `@Public()` declare public intent.
Names must be unique and match `^[A-Za-z0-9_.-]{1,64}$`. Rate-limit tool routes. POST/PUT/PATCH
tools require a Zod v4 body validation brand. POST/PATCH also requires `idempotent()` or an explicit
`repeatable: true`. Object response schemas supply structured output. The SDK peer is
`@modelcontextprotocol/server` `^2.4.0`; it is loaded only at bootstrap.

`timeoutMs` defaults to 30000 ms (safe integer 1–600000). Its runtime deadline aborts the inner
request and races dispatch and result reading, answering `The tool timed out.` even when the route
ignores cancellation. Deadline or client abort cancels the response reader. A hung route remains in
flight until it settles or the kernel's shutdown drain cap. A client abort still answers
`The tool failed.`.

List every browser UI origin in `allowedOrigins`, including same-origin UIs. Idempotency-branded
tools need an authenticating security brand; anonymous side effects use `repeatable: true` without
an idempotency brand or derived key. Tool dispatch pins the bound route pattern.

Calls forward credentials and tenant headers and authenticate again through the kernel's new
`dispatch` entry. Third-party `IApplication` implementations keep compiling because `dispatch` is
optional, but must implement it to host this plugin. Branded identical calls in the store's TTL
replay even when the caller intended a second operation; vary an argument such as a client reference
when that is intended. Origin checks apply to the MCP endpoint, and accepted Origin is preserved for
inner CSRF checks. Lists filter scopes/authentication; roles and policies still run on the route.

### Full-stack kernel modules and `getService` (M130, `@setu-ts/cli`, `@setu-ts/common`, `@setu-ts/react-router-plugin`, `@setu-ts/full-stack-starter`)

The package additions are opt-in; the one change existing applications see is the full-stack
starter's OpenAPI exclusions below. The full-stack template changes shape, so a project scaffolded
with 0.11 keeps working but does not match what `setu new` now writes. To port one:

- Move business logic out of `app/features`, `app/services` and `app/models` into kernel modules
  under `src/modules/<name>/` (`setu g module <name>` writes the shape). Register each module's
  service with `services.register(TOKEN, requestService(factory))` and call
  `registerModules(app.router, app.services)` in `setu.config.ts`.
- In loaders, replace reads of `servicesContext` and the logger and secrets keys with
  `getService(context, TOKEN)`; a capability token carries no type, so name it, as in
  `getService<ILogger>(context, CAPABILITIES.LOGGER)`. `servicesContext` still works for plain
  services, but returns the `requestService` wrapper for a module token: read those with
  `getService`. Keep `populateLoadContext` for values that are not services (the session and CSRF
  token).
- Add `"~kernel/*": ["./src/*"]` to `tsconfig.json` `paths` (a Deno project also adds the prefix
  entry `"~kernel/": "./src/"` to `imports` in `deno.json`), and import kernel code from `app/` only
  as `import type` or from a `*.token.ts` module. `setu check` now reports any other value import as
  `setu.E017` (except React Router `.server` modules), and a page it cannot parse as `setu.E018`;
  silence either in `.setu-ts/check.json` while porting.
- Unsafe `/api` requests still pass the session's CSRF check. Browser code sends the page's token in
  `x-csrf-token`; generated tests sign a session through `/login` first.
- The full-stack starter now adds `react-router-plugin` to `openapi.excludeOwners` and `/__vite/*`
  to `openapi.exclude`, so `/*`, `/assets/*` and the Vite proxy leave `/openapi.json` and any
  generated client. The starter always adds these two entries, alongside the application's own.
- The generated `dev.ts` pins the HMR socket to `VITE_PORT` (default 5173) on `127.0.0.1`; copy the
  `server` block from `docs/react-router-dev.md`.

### A registry of real tenants (M127, `@setu-ts/multi-tenancy-plugin`, `@setu-ts/common`, `@setu-ts/database-plugin`)

Nothing changes until you set `tenants`: without it any resolved non-empty string id is still the
tenant (a custom resolver that returned an empty or non-string id now gets `404 Unknown Tenant`
rather than an empty tenant). To refuse invented tenants, add `tenants: ['acme', 'globex']` (or
`createDatabaseTenantRegistry()` from `@setu-ts/database-plugin`); an unknown id then answers
`404 Unknown Tenant` — set `unknownTenantStatus` for `400` or `403`. Replace a custom resolver that
only filtered ids against a list with the plain resolver plus `tenants`. In a queue or message
handler, call `tenancy.lookupTenant(payload.tenantId)` before `getRepositoryFor`. If you implement
`IMultiTenancyService` yourself, add `lookupTenant` or delegate to `MultiTenancyService`.

### Redis, readiness and outage statuses (M131a, `@setu-ts/common`, `@setu-ts/queue-plugin`, `@setu-ts/messaging-plugin`, `@setu-ts/realtime-backplane-plugin`, `@setu-ts/notification-plugin`, `@setu-ts/cli`)

A `notification` outage no longer fails `/ready`. If your replicas must leave the load balancer when
notifications cannot be sent, add `HealthPlugin({ readiness: { include: ['notification'] } })`.

`queue.add()`, a Redis Streams publish and a Redis backplane publish that fail on the backend now
answer `503` (`BackendUnavailableError`, not applied) or `504` (`BackendOutcomeUnknownError` or
`PublishTimeoutError`, may have been applied) instead of a masked `500`. A client that retried only
on `503` should retry a `504` only with an idempotency key. Code that caught the raw driver error
from `add()` or `publish()` should read it from the new error's `cause`.

Log metadata now masks URL userinfo in every unmatched string value, and so do trace attributes and
audit records when their plugin is given a redaction policy; `describeError` masks it in every error
line. A dashboard or test that matched a logged connection URL with its credentials must match
`scheme://***@host`. Log message strings are not redacted: keep credentials out of the text you pass
as the message.

A plugin that stops now removes the listeners it added to an injected Redis client, so one client
shared by several applications no longer reports into a stopped one's logger.

An injected Redis client now gets the plugin's connection-error listener, so its outages are logged;
if you attached your own `'error'` listener only to stop an unhandled-error crash, it can stay.

A project generated from now on runs `instrumentation.mjs` with `node --import`; keep the file and
the flag when you edit the start scripts or the Dockerfile, or lazily imported drivers record no
spans. A workspace member generated earlier gets the file written by the next command that
regenerates its Dockerfile (`setu generate app`, `setu adopt`, a broker switch,
`setu workspace ports --reallocate`, `devtool enable`, or root `setu sync`): the file is
create-only, so an existing one is left byte for byte. A standalone project still adds the file by
hand; those workspace commands do not visit an unrelated standalone directory. The Redis Streams
poll and reclaim timers now start at `connect()`: a test that counted timers created by
`subscribe()` should count them after `connect()` instead.

### Resource-server authentication (M132, `@setu-ts/auth-plugin`, `@setu-ts/common`)

Two behaviour changes, and one new capability.

**A malformed `act` claim is refused.** If your authorization server mints tokens whose `act` is
present but is not a JSON object with a non-empty `sub` or `client_id` — a string, an array, or an
object carrying neither — those tokens were accepted before and now answer `401`; the issuer
strategy reports the reason `act-malformed`. Decode a token your issuer mints and check that `act`
is an object carrying `sub` (or `client_id`), for example `{ "act": { "sub": "agent-123" } }`; fix
the issuer to emit that shape. A token without `act`, and one whose `act` is well formed, is
unaffected.

**Bearer 401s and scope 403s now carry `WWW-Authenticate`.** An application that configured `jwt`,
`issuers` or `resourceServer` sends `WWW-Authenticate: Bearer …` on a `401` (with
`error="invalid_token"` when the request carried a Bearer credential) and on a `403` from
`requireScopes` (`error="insufficient_scope", scope="…"`). If a test asserted the header was absent,
update it; a client that ignored the header is unaffected. Nothing from the request is echoed, and
an application-set header is left alone.

**Nothing else changes for users.** Existing `issuers` entries keep working: a single `audience`
string is still accepted, `toPrincipal` still receives the verified claims, and the roles and
permissions it returns are unchanged. `requireScopes`, `resourceServer` and
`requireAuth({ delegation })` are opt-in.

### Optimistic locking and outage statuses (M128, `@setu-ts/database-plugin`, `@setu-ts/common`, `@setu-ts/multi-tenancy-plugin`)

Replace a hand-written read-version / `updateWhere` / re-read sequence with
`updateVersioned(repo, id, expectedVersion, data)` (or `deleteVersioned`); it throws
`VersionConflictError` (`409`) or `EntityNotFoundError` (`404`), so remove your own mapping of a
`null` result. Records need a numeric version field (default `version`); `create` does not stamp it.
On the tenant path, a custom `ITenantDataStore` keeps compiling — the new `updateWhere`/
`deleteWhere` members are optional — but without them `updateVersioned` answers `501`.

An error your own `db.transaction(async (uow) => …)` work throws now reaches you as itself: if you
caught `DatabaseUnavailableError` around a transaction to detect a failed outbound call, catch the
call's own error instead. Some outage errors that answered `500` now answer `503` or `504` (see the
database-plugin README, "What a driver condition returns to the client"); a client that retried only
on `503` should treat `504` as "outcome unknown" and retry writes only when they are idempotent.
`getRepository()` may now return the same instance for repeated calls; do not attach state to it,
and do not derive the entity name from request input. A refused conditional-write precondition
(`UnsupportedQueryFeatureError` with feature `'write-precondition'`) now answers `400` instead of
`500`.

### Rate limiter now emits draft-11 `RateLimit` fields (`@setu-ts/auth-plugin`, `@setu-ts/common`, `@setu-ts/exceptions`)

If you parsed `RateLimit-Limit`, `RateLimit-Remaining` or `RateLimit-Reset` — or exposed them to
browser clients through CORS `exposedHeaders` — read the two Structured Field Lists of
draft-ietf-httpapi-ratelimit-headers-11 instead, and update that list to name `RateLimit` and
`RateLimit-Policy`:

```
# before
RateLimit-Limit: 100
RateLimit-Remaining: 99
RateLimit-Reset: 60

# after
RateLimit-Policy: "default";q=100;w=60
RateLimit: "default";r=99;t=60
```

`q` is the quota, `w` the window in whole seconds, `r` the remaining budget, and `t` the
non-negative delta-seconds until reset. Both are Lists, so stacked limiters append one member each
(`"a";q=10;w=60, "b";q=5;w=60`); give each limiter its own `policyName`, because the default name is
`'default'` for all of them. The factory now refuses a negative or fractional `max`, a non-positive
or non-integer `windowMs`, and an empty or non-printable-ASCII `policyName`. A fractional `windowMs`
is now refused (round it), and so is a `max` above 999999999999999.

Under the Problem Details formats (`rfc9457`, `rfc7807`) the 429's `type` and `title` changed from
the status-derived values (`about:blank` plus `Too Many Requests` under RFC 9457) to the IANA
`quota-exceeded` problem type and `Quota Exceeded`, with a `violated-policies` array naming the
policy. The `default` format is unchanged. If you build error responses yourself,
`ErrorResponseInit.problem` (type `ProblemTypeInit`) carries the same override and is honoured by
both Problem Details formatters and by status hints.

<!-- version:history -->

## 0.11.0

### One place for routes: controllers (#526, `@setu-ts/cli`, breaking)

<!-- version:history -->

A project that followed the guide without this change fails `setu check` with E014 (controllers or
services outside modules), E006 (a barrel not referenced from `setu.config.ts`, including a missing
`registerModules` call) and E003 (a barrel that no longer lists its artifacts). The layout is in
[the CLI guide](cli.md#controllers-and-domain-modules).

A flat project switches once:

```bash
setu g module orders --adopt-controllers
```

`--adopt-controllers` applies only to the first module, while `src/modules/` is empty. It moves
every file under `src/controllers/` and `src/services/` into `src/modules/orders/`, rewrites imports
and keeps their URLs; the scaffold's untouched greeting example moves without the flag.

A project that already has modules moves by hand: `git mv` the files into `src/modules/<name>/`, add
the module declaration, import and call `registerModules(app.router, app.services)` in
`setu.config.ts` (a class-based config also lists the module in `MODULES`), then run `setu sync`.

`.routes.ts` is now `<name>.controller.ts`. Once modules exist, `controller`, `route`, `service`,
`sse` and `setu add view` require `--module`; `schema` accepts it too.

<!-- version:history -->

### node-redis as a supported Redis client (M117, 0.11.0, `@setu-ts/common`, `@setu-ts/telemetry-plugin`, `@setu-ts/cli`)

Nothing changes for an application on ioredis: every plugin still loads ioredis lazily when no
client is injected, and scaffolds still default to it. To move a plugin to node-redis, install
`redis` (v5 or v6) and pass `fromNodeRedis(createClient({ url }))` as its `client` — one client per
plugin, two for the realtime backplane. A plugin's own `commandTimeoutMs` does not apply to an
injected client; set the adapter's (`fromNodeRedis(client, { commandTimeoutMs })`, default 15 s),
and keep it above the Redis Streams broker's `blockSizeMs`, which must be positive: `0` blocks
indefinitely, so a read the adapter had abandoned would stay open and could still take a message.
The idempotency store never closes an injected client, so close it at shutdown. For traces on Node,
add `instrumentations.redis`, install `@opentelemetry/instrumentation-redis` `^0.69.0`, and pass
`fromNodeRedis` a factory that imports `redis`
(`async () => (await import('redis')).createClient({ url })`): a `redis` loaded before the
application starts records no spans. Like every auto-instrumentation it is Node-only, so on Deno and
Bun it reports `unsupported platform` and records no spans.

A custom client implementing `IRedisLockClient` keeps compiling: `eval` now returns
`Promise<unknown>`. A custom `IRedisBackplaneClient` that exposes `connect()` and reports `status`
`'wait'` is now connected when the backplane starts.

<!-- version:history -->

### Workspace build, test and deploy from the root (M122, 0.11.0, `@setu-ts/cli`, `@setu-ts/common`)

<!-- version:history -->

`setu workspace build` and `setu workspace deploy` work in any existing workspace; nothing has to be
regenerated to run them. A workspace root created with 0.11.0 also gets `build` and `deploy` scripts
(Deno: tasks) and, on npm and Bun, `test`; on Deno, run `deno task --recursive test` from the root —
a root `test` task running it would call itself, because Deno's recursion includes the root. An
older root keeps its manifest — the CLI writes it once — so add the three entries yourself if you
want them: for npm, `"test": "npm run test --workspaces --if-present"`,
`"build": "setu workspace build"` and `"deploy": "setu workspace deploy"`.

Generated Deployments now read a `<member>-env` Secret through `envFrom`, and generated Compose
services read the member's own `.env` through an optional `env_file` and name their image
`<member>:dev`. That optional `env_file` form needs Docker Compose 2.24.0 or later. Existing
`k8s/members.yaml` and `docker/compose.yaml` pick these up the next time `setu generate app` (or
`setu workspace ports --reallocate`) regenerates them. Until then, `setu workspace deploy` refuses a
member that has a Secret — a `k8s/secrets/<member>/.env` file, or variables declared in its
`.env.example` — when its Deployment does not read that Secret, and prints the four `envFrom` lines
to add — which matters for a full-stack member, because nothing else sets its `SESSION_SECRET`. Put
each member's values in `k8s/secrets/<member>/.env`; the root `.env` ignore rule already covers that
path in older roots.

`parseEnv`, the dotenv parser `ConfigPlugin` uses, is now exported from `@setu-ts/common`. It was
internal to `@setu-ts/config-plugin`, whose own surface is unchanged.

<!-- version:history -->

### Session and account lifecycle (M124, 0.11.0, `@setu-ts/auth-plugin`)

Nothing breaks. Three things change what an existing application can rely on:

- **`signIn: { providers: [] }` no longer throws** when neither `mfa` nor `passkeys` is set. An
  application that worked around the refusal with `AuthPlugin({ session: { toPrincipal } })` and its
  own session key can move to `IAuthSessionService.signIn` to get `refreshPrincipal`, `amr` and
  session-id rotation at sign-in.
- **Adding `signIn.sessionStamp` to a running application ends every session whose user already has
  a stamp**: those sessions were recorded without one, and a recorded "no stamp" matches only a user
  whose stamp is still `null`. Deploy it when a one-time sign-out is acceptable, or return `null`
  until every session has been renewed.
- **`requireAuth()` without options is unchanged.** With `signInPage`, an anonymous `fetch()` still
  gets `401`; only a page navigation is redirected. A route guarded by a role or permission guard
  alone keeps answering `401`; put `requireAuth({ signInPage })` first to redirect it.

<!-- version:history -->

### `setu add messaging` and full-stack brokers (M121, 0.11.0, `@setu-ts/cli`)

Full-stack projects now accept `new --broker` / `--queue`, and full-stack workspace members receive
the workspace transport through their starter options. Existing standalone projects can run
`setu add messaging --broker redis` or `setu add queue --queue redis`; members use the workspace
transport automatically. Install again after adding so the selected client is available. Existing
calls and option values are preserved; review the exact property printed when manual configuration
is needed. Standalone `add` creates missing broker Compose files and prints the connection variable
and default, while leaving dotenv files unchanged; an existing `docker/compose.yaml` is never
rewritten, and a selected service it lacks is printed for you to add. Generated full-stack options
use `config.get`, so both dotenv values and deployment environment variables apply, with environment
taking precedence.

`setu add react-router` now refuses an app without a full-stack factory or an existing
ReactRouterPlugin. Create a full-stack project with `setu new <name> --template full-stack`, or a
workspace member with `setu generate app <name> --template full-stack`. Adding the dependency alone
does not create the frontend files, routes or build scripts. Workers continues to refuse broker and
queue flags.

<!-- version:history -->

### `setu add view` and the styled app shell (M123, 0.11.0, `@setu-ts/cli`)

Fresh full-stack scaffolds include Tailwind 4 through Vite, neutral shadcn tokens, Button/Card,
`components.json`, a fixed app shell and a light/dark/system theme toggle. Existing apps are not
rewritten. When copying files from a fresh scaffold, replace `classNames` from `app/lib/utils.ts`
with `cn` from shadcn's `cn` package (the copied components import it too) and add `cn`,
`class-variance-authority` and `radix-ui` to runtime dependencies. Add `tailwindcss` and
`@tailwindcss/vite` at `^4.3.3` to development dependencies and put `tailwindcss()` before
`reactRouter()` in Vite's plugins. Copy the stylesheet and theme files together with the layouts;
the shell resets its content scroll position on pathname changes.

Rerun `setu add view` to fill missing view setup in an existing project; a project whose
`setu.config.ts` already registers `ViewPlugin()` also gets the example `/ui` route. It preserves
existing files, pins, compiler choices and CSS tasks and prints what needs manual work; review every
note. A `build` or `start:dev` script the command creates or prefixes runs CSS once first; one that
already called `css` is left as it was, so check its order. Run the separate CSS watcher while
editing. Workers receives only the dependency/JSX/example-view pieces; use Wrangler static assets
for CSS. See [styling server-rendered views](./mvc.md#styling-server-rendered-views). If adding a
CSP, allow the static inline theme scripts by hash or nonce. (Since 0.14.0 the generated layout puts
the request's CSP nonce on both scripts; see
[styling server-rendered views](./mvc.md#styling-server-rendered-views).)

<!-- version:history -->

### `setu build`, production images and Bun library resolution (M120, 0.11.0, `@setu-ts/cli`)

Update existing Node scripts explicitly; the CLI does not rewrite scripts:

```json
{
  "build": "tsc --noEmit && setu build",
  "start": "node --enable-source-maps dist/main.js",
  "start:dev": "tsx watch main.ts",
  "start:debug": "node --inspect --import tsx main.ts"
}
```

Keep TypeScript, tsx and the matching CLI version as development dependencies. Full-stack Node
prefixes build and check with `react-router build && `; development/debug use dev.ts instead of
main.ts (development is `tsx dev.ts`, without watch). Prefix full-stack tests with
`react-router build && `, replacing `npm run build && `, so tests do not depend on wiring checks. In
full-stack socket main.ts import `* as serverBuild` from `./build/server/index.js` and call
`createApp(undefined, undefined, { serverBuild })`; in `setu.config.ts` that arm must also set
`assetsDir: './build/client/assets'` on Node, Bun and Deno (not Workers), or the page renders and
every `/assets/*.js` answers 404. Keep the config's path fallback for tests and set `allowJs: true`
in tsconfig.json so the static server-build import can be checked.

Bun keeps `start: bun run main.ts`; add `start:dev: bun --watch main.ts` and
`start:debug: bun --inspect main.ts`. Full-stack uses `bun run dev.ts` and `bun --inspect dev.ts`;
run its frontend build before starting, removing the build prefix from start. Deno keeps its
production start; add watch/inspect to its existing run command with the same grants. Full-stack
Deno instead uses `deno task install && deno run -A --watch dev.ts` and the inspect equivalent; its
check prefixes `deno task build && `.

Ignore dist/ in standalone Node projects. Workspace roots add `apps/*/build/` everywhere and
`apps/*/dist/` on Node/Bun. Use the generated Dockerfile from a fresh scaffold as the migration
template: Node builds in one stage, installs production dependencies in a separate stage and copies
dist/ and frontend build/. Bun installs with --production. Deno builds a declared frontend in a
Debian `frontend` stage, caches source, and switches a root `nodeModulesDir: "auto"` to `"manual"`
after installing (under `"auto"` a read-only container cannot start). Copy the generated
.dockerignore too: exclude node_modules, dist, build, coverage, git and dotenv files, keeping
.env.example. Workspace images use the root context and MEMBER build argument. See
[deployment](./deployment.md).

Generated install steps mount an optional build secret `npmrc` at `/root/.npmrc` (M120b), so
`docker build --secret id=npmrc,src=.npmrc …` or `NPMRC="$(cat .npmrc)" docker compose … up --build`
supplies a private registry token or npm settings without copying `.npmrc` into the image. An
existing project gets this by regenerating its Dockerfile and Compose file, or by adding
`--mount=type=secret,id=npmrc,target=/root/.npmrc` after `RUN` on each install line and a
`secrets: [npmrc]` build entry with a top-level `secrets: { npmrc: { environment: NPMRC } }`. The
mount needs BuildKit.

Bun workspace roots need bunfig.toml containing:

```toml
[install]
linker = "hoisted"
```

Rerun bun install. This exposes sibling libraries to members. Library generation creates a missing
file, preserves hoisted settings and refuses other or missing linker settings in existing TOML, with
the line to add. The CLI never rewrites user-owned TOML. The Bun image copies this file too.

For built Node migrations use `node dist/src/migrations/run.js`; in development use
`npx tsx src/migrations/run.ts`. Bun and Deno keep their source runners. Native `bun build` and
`deno compile` are available for custom packaging; generated services do not emit those steps.

<!-- version:history -->

### `setu check` in the generated check script (M118, 0.11.0, `@setu-ts/cli`)

New projects run `setu check` from their `check` script. Nothing rewrites an existing project's
scripts, so add it yourself. In a Node, Bun or Workers project, add the CLI as a development
dependency at your framework version and append ` && setu check` to the end of your existing `check`
script, keeping whatever runs before it:

<!-- version:history -->

```json
{
  "scripts": { "check": "tsc --noEmit && setu check" },
  "devDependencies": { "@setu-ts/cli": "^0.11.0" }
}
```

A Workers project with a build keeps its build first: its script becomes
`npm run build && tsc --noEmit && setu check`.

In a Deno project, add a `check` task (`main.dev.ts` belongs in the `deno check` list only when you
enabled the devtool):

```json
{
  "tasks": {
    "check": "deno check main.ts setu.config.ts && deno run -A npm:@setu-ts/cli@^0.13.0 check"
  }
}
```

Run `setu check` once before you add it. A project that copied or hand-wrote files into a seam
directory reports `setu.E003`; `setu sync` rewrites the barrels from their directories. A finding
you accept can be silenced in `.setu-ts/check.json` — see
[Silencing a finding](./cli.md#silencing-a-finding).

`setu devtool enable` replaces a scaffold's own `check` task with the devtool form, which adds
`main.dev.ts`. In a project that enabled the devtool before this release, re-running it refuses the
older `check` task by name; change the task to the form above, with `main.dev.ts` in the list.

A plugin command named `check` or `sync` is now shadowed by the built-in verb; rename it.

<!-- version:history -->

### Optional peers and `setu add` workspace root entries (M119f, 0.11.0, `@setu-ts/common`, `@setu-ts/cli`)

In a Node or Bun Setu workspace, re-run `setu add <plugin> --dir apps/<member>` for an installed
plugin whose optional peers are missing at the root, then run the printed install command from the
workspace root. The command now records its peers in both root and member `package.json`
`dependencies`, leaving a peer already in `dependencies`, `optionalDependencies` or a non-optional
`peerDependencies` as it is, adding an optional peer to `dependencies` at its own spec, moving one
declared only in `devDependencies` to `dependencies` with its pin unchanged, and recording a peer
the root `overrides` pins (a string value, or an object's `"."` entry) at the override's own spec,
since npm refuses a direct dependency whose spec differs from its override. A `$name` reference or a
conditional override (a version-selector key, or several rules for one package) is left to you with
a printed line. When a workspace member pins the peer at a different spec, the root entry is still
written at the CLI's range and a note names that member, since npm may install a second copy for it.
Both edited paths are printed. No framework pin is added at the root, and `setu add` still targets a
member.

For manually selected drivers, install peers where the framework package is installed, within the
version range it declares for them. Avoid conflicting member pins: they can produce nested copies
that a hoisted plugin cannot load. Existing pins are never corrected automatically. An absent root
`package.json` keeps the member-only behavior; JSONC or invalid JSON is refused by filename before
writing. Deno workspaces and standalone projects keep their existing behavior.

The startup error now names the loading package and the placement rule via the optional `requiredBy`
constructor option. Its `dependency` and `cause` are unchanged. See
[Optional peers in a workspace](./plugins.md#optional-peers-in-a-workspace).

<!-- version:history -->

### Portable data contract: tenant columns, cursors, unknown fields and refused values (M119e, 0.11.0, `@setu-ts/database-plugin`, `@setu-ts/common`, `@setu-ts/cloudflare-plugin`)

Restart pagination once on Memory, Prisma, Drizzle, MongoDB, DynamoDB, Cosmos DB, Bigtable and D1:
old cursors are refused with `InvalidCursorError` (400), because new fingerprints bind entity, key
columns and sort. Treat the cursor as a correctness token; continue enforcing tenant predicates.

On Drizzle, a default tenant column `tenant_id` resolves to the model property `tenantId` when
declared as `tenantId: text('tenant_id')`. Use model properties in payloads. The bridge caches the
resolved field per entity, stamps it last, strips it from updates, and uses it for ownership and
conditional writes. An absent or ambiguous column now throws `TenantColumnUnresolvedError` (500). An
explicit wrong Drizzle primary-key mapping now fails connect with `MissingKeyColumnError`; fix
`entities.<Entity>.primaryKey` or the table registration.

D1 unknown payload fields and invalid payload identifiers, and Prisma unknown payload fields now
answer 400 `UnknownPayloadFieldError`. PostgreSQL field type refusals through Drizzle, Prisma
validation and `P2007` known-request refusals, and D1 STRICT-table type refusals now answer 400
`InvalidFieldValueError`. SQL payload restriction is adapter-specific: Memory, MongoDB, DynamoDB,
Cosmos DB and Bigtable store unknown fields; restrict request fields in the route body schema.
Existing database-plugin imports of `UnknownPayloadFieldError` keep working; the class is now
defined in common.

Attach a node-postgres pool `'error'` listener in app setup (see the database-plugin README). The
framework installs a reporting listener only when the pool has none; the app owns closing it.

Prisma conditional-write validation now uses the same 400 split as ordinary writes, replacing its
previous 501. Prisma refusal causes contain a fresh error with only the original name and code in a
fixed message; query text and payload values are discarded.

<!-- version:history -->

### Upgrade `zod` and override `@azure/msal-node` for Azure secrets (0.11.0)

Upgrade Zod to `>=4.6.6 <5` and migrate any Zod 3 API usage. Zod 3 support has been removed;
validation is tested with Zod 4 only. OpenAPI schemas without `toJSONSchema` now produce `{}` and
the existing `not a recognized zod schema` diagnostic in `x-setu-unrepresentable`. Regenerate
OpenAPI documents and clients after upgrading.

If you use the Azure secrets provider (`@azure/identity`), add this pnpm override to your
`pnpm-workspace.yaml` until Azure ships an identity release that accepts patched MSAL Node:

```yaml
overrides:
  '@azure/msal-node': ^7.1.0
```

For npm, put `"overrides": { "@azure/msal-node": "^7.1.0" }` in the root `package.json`. Reinstall
dependencies and verify that the lockfile resolves MSAL Node 7.1.0 or newer. These steps address
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and
[GHSA-xcx6-jx8p-x3h5](https://github.com/advisories/GHSA-xcx6-jx8p-x3h5).

<!-- version:history -->

### NATS subscriptions without a queue are shared, and every publish is bounded (M119a, 0.11.0, `@setu-ts/messaging-plugin`)

Affects every application on the NATS arm that subscribes without a `queue`, and every application
on the Kafka, Pub/Sub, RabbitMQ, Redis Streams or NATS arm that publishes.

- **Queue-less NATS subscriptions no longer fan out.** Before this release a `subscribe()` with no
  `queue` gave every process its own durable consumer (`messaging-<uuid>`), so every replica
  received every message, and every start replayed the whole stream. The subscription now uses one
  durable JetStream consumer per topic — `<defaultQueue>.<topic>` (default prefix
  `messaging-consumers`) — shared by every replica: each message is delivered to ONE replica, and a
  restart resumes from the consumer's acknowledgement floor. A group created for the first time
  starts at messages published after it, so messages published before any replica of a new
  queue-less group subscribed are not delivered — the same rule as a new Kafka group. An explicit
  `queue` is unchanged. `respond()` with no queue follows the same path. If you relied on every
  replica receiving every message, pass a `queue` that is stable and unique per replica (for example
  the pod name). Do not build the queue from a random per-start value: it would leave a durable
  consumer behind on every start.
- **Catch `PublishTimeoutError`.** The Kafka, Pub/Sub, RabbitMQ, Redis Streams and NATS publish
  paths reject an expired publish with the exported `PublishTimeoutError` (readonly `topic: string`
  and `timeoutMs: number`). A timeout does not cancel the transport: the message may still be
  delivered, so retries need de-duplication. The Kafka, Pub/Sub and RabbitMQ message texts are
  unchanged from before.
- **Redis Streams publishes are bounded at 15 s by default.** Before this release a publish held
  indefinitely against a paused Redis. Set `publishTimeoutMs: 0` to keep the previous unbounded
  publish wait; consumer reads are unaffected.
- **The NATS publish bound moved from the client's fixed 5 s to `publishTimeoutMs` (default 15 s).**
  Code that relied on the 5-second refusal now sees 15 s by default; set `publishTimeoutMs` to the
  bound you need.
- **The NATS `request()` reply inbox is ephemeral.** It is deleted on shutdown and re-created if the
  server removes it, so it no longer leaves a durable consumer behind on every start.
- **Consumers earlier releases leaked are reaped.** On `connect()` the broker sets a 5-minute
  `inactive_threshold` on durable consumers named exactly `messaging-<uuid>` or
  `rr_2einbox_2e<uuid>` whose recorded `setu.queue` metadata is absent or matches, so the server
  removes them once nothing reads from them; a replica still running an older version keeps its
  consumer while it reads. A user queue literally named `messaging-<uuid>` is a reserved shape for
  this reason: such a consumer is reaped only after 5 min with no client attached.

<!-- version:history -->

### Health indicators gain a readiness membership, and a mail outage no longer drains every replica (M119b, 0.11.0, `@setu-ts/health-plugin`, `@setu-ts/mail-plugin`)

Affects every application that registers `HealthPlugin`, and — through the changed default and the
repaired probes — every application using `@setu-ts/mail-plugin`, `@setu-ts/queue-plugin`,
`@setu-ts/realtime-backplane-plugin`, `@setu-ts/database-plugin` (migration readiness) or the gRPC
health bridge.

- **A mail outage no longer fails `/ready`.** The `mail` indicator is registered outside readiness
  by default (V10-49). Its status mapping is unchanged: an unreachable mail backend still reads
  `down`, so `/health` reports the outage (503) and alerts still fire — but `/ready` ignores the
  indicator and stays 200, because an SMTP outage is shared by every replica and does not stop
  request serving. **To restore the previous behaviour, pass
  `HealthPlugin({ readiness: { include: ['mail'] } })`.**
- **Override readiness membership by name.**
  `HealthPlugin({ readiness: { include: [...], exclude: [...] } })` forces a named indicator into
  readiness (`include`) or out of it (`exclude`), overriding what the contributing plugin declared;
  a plugin can declare it itself with `ctx.health.register(name, fn, { readiness: false })`. An
  invalid list (a non-array, an empty or non-string name, the name `self`, or a name in both lists)
  throws `TypeError` at `HealthPlugin(...)`; names that match no registered indicator produce one
  count-only warning at startup. An indicator outside readiness still runs on `/health` — its `down`
  still 503s the endpoint and still alerts — but is absent from the `/ready` report.
- **A queue reachability check that does not answer is `up` with `reachable: 'unknown'`.** For every
  queue adapter, a check that does not answer within its 2 s bound now reports `up` with
  `reachable: 'unknown'` and no depth counts, instead of `down`: a queue backend that hangs keeps
  the replica in rotation where it used to be drained, and a stopped broker still reads `down` at
  once. The RabbitMQ adapter's check also opens and closes a throwaway channel, so a paused broker
  no longer reports `reachable: true` (V10-22).
- **A paused Redis no longer drains the replica through the backplane indicator (V10-20).** The
  `realtime-backplane` reachability check is cached for 5 s and bounded at 2 s; a check that does
  not answer within the bound reports `reachable: 'unknown'` and the status stays `up`.
- **gRPC health reads readiness.** `grpc.health.v1.Health/Check` for the whole server now maps the
  readiness report, so an indicator that is out of readiness (mail, by default) no longer turns the
  server `NOT_SERVING`.
- **A paused database reads `degraded` in one bound (V10-31).** With migration readiness opted in,
  the ledger is read only on a reachable connection; otherwise the indicator's result is returned
  unchanged with `data.migrations.state: 'unknown'` added — an adapter with no reachability check is
  still checked — and a paused database reads `degraded` within one ~2 s bound instead of `down`
  after ~4 s.

<!-- version:history -->

### Generated projects, CSRF and `setu add` defaults that broke a normal setup (M119c, 0.11.0, `@setu-ts/cli`, `@setu-ts/http-security-plugin`)

<!-- version:history -->

- **Full-stack behind a TLS proxy:** a project generated by `setu new --template full-stack` before
  0.11.0 answers 400 on every React Router action behind TLS termination. Add IP security yourself —
  `httpSecurity: { ipSecurity: { trustProxy: true, trustedProxies: ['<your proxy CIDRs>'] } }` — or
  read a `TRUSTED_PROXIES` value as new scaffolds do. List only your proxies — IPv6 proxies as
  single addresses, since an IPv6 CIDR matches nothing — and never `0.0.0.0/0`, which trusts every
  IPv4 client.
- **CSRF and `Origin: null`:** a same-origin form POST under the default `Referrer-Policy` now
  passes when the browser sends `Sec-Fetch-Site: same-origin`. If you set
  `referrerPolicy: 'same-origin'` only to work around the 403, you can keep or remove it. To keep
  refusing every `null` origin, set `csrf: { acceptNullOriginSameOrigin: false }`.
- **Swagger UI `{ baseUrl }`:** install `swagger-ui-dist` at exactly `5.33.3`
  (`npm install swagger-ui-dist@5.33.3 --save-exact`); a newer release fails the integrity hashes.
  On Deno, add `"swagger-ui-dist": "npm:swagger-ui-dist@5.33.3"` to the `imports` of the app's
  `deno.json` (in a workspace, the member's — as generated members do — or the root's), and keep
  `--allow-read` on the start task. With `nodeModulesDir: "auto"` — every generated Deno project,
  and in a workspace the root — Deno installs the entry on first run; with `"manual"` (Deno's
  default when the project also has a `package.json`), an entry that was never installed fails at
  startup with `OptionalDependencyUnavailableError`, so run `deno install` from the workspace root
  first.
- **Telemetry peers:** install
  `@opentelemetry/api@~1.9.0 @opentelemetry/sdk-trace-base@^2.9.0 @opentelemetry/resources@^2.9.0 @opentelemetry/context-async-hooks@^2.0.0`;
  unpinned names fail with ERESOLVE today.
- **Generated tests:** add `--test-force-exit` to an existing Node project's `test` and `test:e2e`
  scripts to stop a failed start hanging CI.

<!-- version:history -->

### Workers tests, `setu agents` output and module 404 details (M119h, 0.11.0, `@setu-ts/cli`)

<!-- version:history -->

- **Workers projects can run tests.** A `cloudflare-workers` project scaffolded before 0.11.0 has no
  test scripts, and its `deno.json` `test` task permits an empty suite. Add the two scripts and the
  devDependencies new scaffolds ship:

  ```json
  "scripts": {
    "test": "tsx --test --test-force-exit '**/!(*.e2e).test.ts'",
    "test:e2e": "tsx --test --test-force-exit '**/*.e2e.test.ts'"
  },
  "devDependencies": {
    "tsx": "^4.20.0",
    "@types/node": "^24.0.0"
  }
  ```

  Prefix both commands with `npm run build && ` when the tests need the built Worker, and add
  `"node"` to `types` in `tsconfig.json`. Then add `test/support/server.ts`, which boots the Worker
  on workerd through wrangler's `createTestHarness` (the `wrangler` dependency the project already
  has supplies it), and write tests that call `startTestServer()` and
  `fetch(server.baseUrl + path)`:

  ```ts
  import { createTestHarness } from 'wrangler';

  export async function startTestServer(): Promise<{
    readonly baseUrl: string;
    readonly stop: () => Promise<void>;
  }> {
    // Located from this file: a relative path would resolve from the working directory.
    const harness = createTestHarness({
      workers: [{ configPath: new URL('../../wrangler.toml', import.meta.url) }],
    });
    const { url } = await harness.listen();
    return {
      baseUrl: url.origin,
      stop: async () => {
        await harness.close();
      },
    };
  }
  ```

<!-- version:history -->

- **`setu agents --dry-run` speaks in `would create` / `would update` / `unchanged`.** A script that
  matched the old `would write <path>` line must match the verb; an unchanged brief is reported and
  no longer rewritten by the real run. Add `--strict` to `setu agents --check` where CI should also
  fail on a missing agent card.
- **A pre-0.11.0 generated module still echoes the id in its 404.** New modules answer
  `<Pascal> not found.`; an existing module keeps its text until you edit the detail in its
  controller or routes. A test that asserted the old `<Pascal> <id> was not found.` must assert the
  fixed detail instead, and should not assert that the id is echoed.
- **Re-run `setu agents` after upgrading.** `setu agents --check` reports every brief written by an
  older CLI as stale, so a CI job running it fails on the version bump; run `setu agents` and commit
  the rewritten briefs.

<!-- version:history -->

### DI lifetimes are enforced, and every request has a scope (M125, 0.11.0, `@setu-ts/di-plugin`, `@setu-ts/common`, `@setu-ts/decorator-plugin`, breaking)

Affects applications that register `DiPlugin`, and any code implementing `IContainer` itself. An
application without `DiPlugin` is unaffected.

<!-- version:history -->

- **A boot failure naming a `captive` dependency** means a `singleton` reaches a `scoped` service,
  directly or through `transient`s. Before 0.11.0 the singleton kept the first scope's instance for
  the life of the application. Make the dependent `scoped` too, or resolve the scoped service per
  request: `container.forRequest(ctx).resolve(token)` in a handler, or `@Params(Service(token))` on
  a decorated one. A decorated **controller** is always a singleton (it is built once, at
  registration, whatever `defaultScope` says), so a controller constructor that takes a scoped
  service needs the handler-parameter form:

  ```typescript
  // Before: constructor(private readonly reports: ReportService) {} — now a boot failure
  @Get()
  @Params(Service<ReportService>('report-service'))
  today(reports: ReportService) {
    return reports.summary();
  }
  ```

- **A boot failure naming a `missing` dependency or a `cycle`** used to surface on the first request
  that resolved it; it now fails `app.start()`, listing every finding at once.
- **`ScopeRequiredError`** replaces the old behaviour of a `scoped` token resolved on the root
  container quietly acting as a singleton. It is also thrown for a `transient` with a `dispose`
  option resolved on the root, which the root would otherwise keep until the application closes.
  Resolve it through `forRequest(ctx)` or a scope from `createScope()`.
- **`ContainerClosedError`**: `DiPlugin` closes the container after the last bootstrap hook. Move a
  `register` that runs after `app.start()` into a plugin's `register()`, `onInit` or `onBootstrap`.
  A scope may still register tokens its parent does not have, but registering one the parent has now
  throws; register the replacement on the root, or use `overrideProvider` in tests.
- **Factories receive their dependencies.** `useFactory` is called with the resolved `inject`
  entries in order. A zero-argument factory that resolves from a captured container keeps working,
  but boot validation cannot see what it uses; prefer
  `{ useFactory: (db: Db) => new Repo(db), inject: [DB] }`.
- **Own `IContainer` implementations** add `forRequest(ctx)` and `dispose()`. Delegating to the
  wrapped container, as `OverridingContainer` in `@setu-ts/testing` does, is enough for a wrapper.
- **`ScopeManager` is gone** from `@setu-ts/di-plugin`; nothing replaces it as an export.
- **Unit tests of a request-scoped handler** need the kernel's request context, which implements
  `ctx.defer`: test them through `createTestApp` and `inject()`. A `createTestContext` context makes
  `forRequest` throw `RequestScopeUnavailableError`.
- **A `dispose` that takes longer than 5 s** no longer holds the response, the scope's other
  disposals or `app.stop()`: it is reported (at `warn` for a request, in the `AggregateError` from
  `dispose()`) and the rest still run. The bound is per disposal, so k disposals that never settle
  hold `app.stop()` for about k × 5 s — longer than the drain bound (10 s unless `drainTimeoutMs`
  sets it) once k exceeds 2. A request scope's disposal failures are logged at `warn` as
  `Request scope disposal failed`, even when they settle after the kernel's own 5 s bound.
- **A provider registered on a scope lives as long as that scope.** A `singleton` lifetime there
  means once per scope; it is no longer created and kept on the root.
- **Shutdown and streamed responses.** A streamed response whose request used a scope stays
  in-flight until its body finishes, so `stop()` waits for it, up to the drain bound (10 s unless
  `drainTimeoutMs` sets it).

<!-- version:history -->

## 0.10.0

<!-- version:history -->

### Run a patched Node release (`engines.node ^22.23.4 || ^24.22.1 || >=26.12.1`, 0.10.0)

Every package now declares `"node": "^22.23.4 || ^24.22.1 || >=26.12.1"`: the first releases of each
supported line carrying the Node.js security fixes of 2026-10-21. npm only warns on an `engines`
mismatch unless `engine-strict` is set, so an older Node keeps installing; the range records the
floor, it does not enforce it. The fixes are in Node itself, so no Setu-TS code change closes them:

- **Upgrade Node** on developer machines, CI and servers.
- **Rebuild container images with `--pull`.** A cached `node:24-alpine` or `node:24-bookworm` layer
  stays on the release it was pulled at.
- **Rebuild every single executable (SEA)**, including one built from `docker/Dockerfile.compiled`.
  A SEA embeds the Node binary it was built with, so one built before the patch carries every one of
  these bugs until it is rebuilt with a patched Node. The advisory also names SEAs for
  CVE-2026-106074, under which `crypto.randomUUID()` and `crypto.randomInt()` can repeat values
  across processes — `runtime.uuid()` uses `crypto.randomUUID()` for connection, claim, audit and
  idempotency ids.
- **Treat outbound HTTPS as exposed until patched.** Node's `fetch` decompresses a
  `Content-Encoding: br` response itself, so a server that an attacker controls or can intercept
  reaches the Brotli decoder flaw (CVE-2026-111497, rated High, out-of-bounds write) through any
  outbound call: the SDK client, OIDC discovery and key-set fetches, Consul and Kubernetes
  discovery, Vault, and the SendGrid, Twilio, FCM and Slack providers.

<!-- version:history -->

### Declared `@ApiOperation` ids and descriptions (0.10.0)

`@ApiOperation({ operationId, description })` now reaches the document through optional
`RouteSchema.operationId` and `RouteSchema.description`; programmatic routes can declare both too.
Previously ignored ids are now used verbatim: `@ApiOperation({ operationId: 'listUsers' })` on
`GET /users` changes `get-users` to `listUsers`. Regenerate SDK clients and update their callers:
the method and every id-derived name can change — `<Op>Args`, `<Op>Error`, `is<Op>Error`,
`<Op>Error<status>Body`, `<Op>Body`, `<Op>Response<status>` and `<Op><Param>Param`. Hoisted
components follow the id too (`GetUsersBody` → `ListUsersBody`, only where a schema is hoisted), as
does `x-setu-unrepresentable[].at`; update references to those names.

Declared ids are reserved before derived ones. In a mixed document, an undeclared route's
`get-users` becomes `get-users-2` when another route declares `get-users`, even if the undeclared
route was registered first. Check those client names too. Documents without declared ids or
descriptions remain byte-identical.

Empty or whitespace-only ids and duplicate declared ids among included routes now fail `app.start()`
with `OperationIdError` from `@setu-ts/openapi-plugin`, carrying `reason: 'blank' | 'duplicate'` and
a message naming the id and affected `METHOD path` routes. Direct `OpenApiGenerator.generate()`
calls throw the same error. Remove an id to keep deriving it, or choose a unique nonblank id.
Excluded paths and owners neither claim nor collide. Startup scans routes without building the
document; routes registered after bootstrap are checked when the document is first built, so invalid
late declarations cause a request-time `500`.

Check SDK names as well: declared `getUsers` beside undeclared `GET /users` (derived `get-users`) is
valid OpenAPI, but `generateOpenApiClient` refuses it with `Duplicate operation name` because both
sanitize to `getUsers`. Choose ids with distinct sanitized TypeScript names.

<!-- version:history -->

### Environment secrets fall back to config (V9-77, 0.10.0, `@setu-ts/secrets-plugin`)

When CONFIG is registered, the default `EnvProvider` now resolves string secrets present only in
ConfigPlugin's snapshot, including `.env` values. Environment strings still win and are returned
unchanged. This also affects `SessionPlugin`'s `SESSION_SECRET` and full-stack starter apps, which
always compose `SecretsPlugin`. A consequence to check: `SessionPlugin` used to refuse to start when
no `SESSION_SECRET` existed outside a dotenv file; a dotenv file present at runtime now satisfies
that check. If a deployment relied on the refusal, keep dotenv files out of production or set
`configFallback: false`. To preserve environment-only reads, use:

```typescript
SecretsPlugin({ options: { configFallback: false } });
```

`configFallback` defaults to `true`. A non-boolean value throws at plugin construction naming
`options.configFallback`; other providers ignore the option. With no CONFIG capability, the env
provider silently reads only the environment.

A validation schema must declare the secret key or pass unknown keys through; stripped keys stay
missing. Config-sourced secrets follow `${NAME}` expansion: for literal references in secrets
containing `$`, use `ConfigPlugin({ expandVariables: false })` or set the secret in the real
environment. Only string config values qualify. On Workers, config normally contains the same string
bindings as `runtime.env` and adds no keys; an injected `ConfigPlugin({ instance })` or another
`IConfig` provider can supply additional keys. `envFilePath` requires filesystem support.

<!-- version:history -->

### Declare JSON media types on validated bodies (M114, 0.10.0, `@setu-ts/validation-plugin`)

Send `Content-Type: application/json` on JSON requests to `validateBody` or `@ValidateBody` routes
using the first-party validation service. It also accepts any `application/*+json` type, ignoring
case and parameters. An unsupported type, including `text/plain` or an absent header, now answers
`415 Unsupported Media Type` before reading the body. In particular, `fetch` with a string body and
no headers sends `text/plain` and is refused instead of validated; an empty body-validated request
without the header answers 415 instead of 400. A form type on a JSON-only route now answers 415
instead of 400; `{ forms: true }` still opts that validator into form bodies. Routes reading
`ctx.request.json()` directly are unchanged. Replacement `IValidationService` implementations own
their media-type handling. Cookie-authenticated routes still need `csrfMiddleware` or
`csrfFormMiddleware`.

<!-- version:history -->

### Refresh generated output for M114 (0.10.0, `@setu-ts/cli`, `@setu-ts/validation-plugin`)

**Existing generated modules need no layout changes.** Their `src/controllers/<name>.routes.ts`
files are still wired by the controllers barrel, and only newly generated modules use the new
layout. A project scaffolded before this milestone does not call `registerModules`;
`setu generate module` prints the import line and the `registerModules(app.router, app.services);`
call to add.

- **To adopt the new module layout for a pre-M114 functional module:** move
  `src/controllers/<name>.routes.ts` into `src/modules/<name>/`, change its service import to
  `./<name>.service.ts`, widen its registrar to
  `register<Pascal>Routes(router: IRouterApi, services?: IServiceRegistry)` (importing the type from
  `@setu-ts/common`; the regenerated index passes both), replace `src/modules/<name>/index.ts` with
  the registrar the CLI now generates — it imports `register<Pascal>Routes` from
  `./<name>.routes.ts` and exports
  `register<Pascal>Module(router: IRouterApi, services?: IServiceRegistry)`, which calls
  `register<Pascal>Routes(router, services)` — in the same change. The module scan admits a
  functional module only when its `index.ts` exports `register<Pascal>Module`, and the moved routes
  file no longer reaches the controllers barrel, so until the index is replaced the routes are not
  registered and every `--module <name>` command refuses the module. Then run any
  `setu generate … --module <name>` command (or add the two lines the command prints) so the
  activation barrel is regenerated. The module's `index.ts` no longer re-exports the service —
  import it from `./<name>.service.ts` directly.
- **To stop casting validated values:** switch the
  `ctx.state.get(validatedStateKey('body')) as z.infer<typeof Schema>` read to the validator itself
  — declare `const body = validateBody(Schema);`, list it in the route's `middleware`, and read
  `body.value(ctx)` in the handler. `value(ctx)` throws a `TypeError` naming the target when that
  validator did not run on the request or a later validator for the same target overwrote it. The
  state-key read still works and is unchanged if you keep it.
- **Generated tests and tasks:** new scaffolds split `test` (every `*.test.ts` except
  `*.e2e.test.ts`) and `test:e2e` (only `*.e2e.test.ts`, over real HTTP through the CLI-owned
  `test/support/server.ts`); `setu new` emits `test/e2e/app.e2e.test.ts` on socket targets, and
  `setu g module` adds a per-module `<name>.e2e.test.ts` beside the module. `<name>.test.ts`
  replaces `<name>.service.test.ts` (it drives the module in-process through
  `createTestApp({ app: await createApp() })`), and a module on Cloudflare Workers no longer emits a
  test.
- **Validation:** send the JSON media-type header described above. To accept form posts, pass
  `{ forms: true }` to `validateBody` or `@ValidateBody` and add `csrfFormMiddleware`; that route
  then validates `application/x-www-form-urlencoded` and `multipart/form-data` bodies with the same
  schema — numbers and booleans arrive as strings (use `z.coerce`), a file part is the framework's
  `FormFile` (not a web `File`), a repeated field becomes an array in wire order, and a name ending
  `[]` is always an array. An over-limit body on a validated route answers `413` instead of `400`
  when `RuntimePlugin({ maxBodyBytes })` is set. `zod` is declared by every template that installs
  `validation-plugin` and added by `setu add validation` on every runtime; `setu g module` and
  `setu g schema` print the runtime's install command in a project that lacks it.

<!-- version:history -->

### Refresh generated output for M113h (0.10.0, `@setu-ts/cli`, `@setu-ts/runtime`, `@setu-ts/kernel`)

New scaffolds emit the corrected output; an existing project keeps working, and these steps are what
adopts the fixes.

- **NATS.** New scaffolds set `streamSubjects: ['app.>', 'rr.req.app.>', 'rr.inbox.>']`, so every
  topic published through NATS must start with `app.`. An existing project keeps its own stream and
  subjects. If it uses `RealtimeBackplanePlugin` on the `'messaging'` transport, set
  `topic: 'app.realtime'`; its default `setu-ts.realtime` is outside the emitted set. Only one
  stream per account may own `rr.inbox.>`, so remove the scaffold's `MESSAGING` stream before
  adopting the set on an account that already has one.
- **Ignore rules.** Add `**/.env`, `**/.env.*` and `!**/.env.example` to `.dockerignore`, and
  `.env`, `.env.*`, `!.env.example` to the workspace root `.gitignore`. A custom `--env-file name`
  is not covered by the generic rules.
- **`ws` on Node.** Re-run `setu add websocket`; it writes the `ws` peer into `package.json` even
  when the plugin is already installed. A missing `ws` now also reports the failed handshake once
  instead of refusing silently.
- **Workers full-stack `check`.** A Workers full-stack project's `check` script now runs the build
  first, because its entry imports the compiled server build. An existing project can change its
  `check` script to `npm run build && tsc --noEmit`.
- **Adopted workspaces.** `setu adopt` records `healthProbes`/`metricsEndpoint` from the project's
  dependencies. A workspace adopted before this release keeps its manifest as written: an absent
  record stays "unknown", so its Kubernetes probes stay `tcpSocket` and its Prometheus annotations
  stay off until you set the fields.

<!-- version:history -->

### Add a `create<Pascal>JobProcessor` export to existing job modules, and expect `--dry-run` to exit 1 on a collision (M113i, 0.10.0, `@setu-ts/cli`)

**Standalone job modules in a functional project with `queue-plugin`.** `setu generate job` now
emits the module's exported `create<Pascal>JobProcessor` factory and the managed `src/jobs/index.ts`
barrel beside it. An existing standalone `src/jobs/<name>.job.ts` that exports no processor factory
is skipped and reported by `setu generate`: add the `create<Pascal>JobProcessor` export to the
module, or delete the file and regenerate it. A functional project without `queue-plugin` is
unchanged: the standalone function is emitted and scanned as before, with no skip report.

**`--dry-run` exit codes.** The `--dry-run` of `setu generate`, `setu new`, `setu library` and
`setu generate app` now reports `WOULD REFUSE: <path> already exists` for every file a real run
would refuse to overwrite and exits 1 when any exists, matching `setu adopt`; before, it printed
`would create` for every file and exited 0 before the existing-file check ran. A script or CI step
that ran a dry run over files that already exist and expected exit 0 must handle the new exit 1. A
clean dry run still exits 0, printing the `would create` / `would update` / `unchanged` lines.

<!-- version:history -->

### Pass the database and ledger to `runMigrations` (M113o, 0.10.0)

Regenerate managed `src/migrations/run.ts` and `index.ts` with `setu generate migration`. Replace
custom `runMigrations('up')` calls with
`runMigrations('up', { database, ledger: createMigrationLedger(database) })`, importing
`createMigrationLedger` from `@setu-ts/database-plugin`. Existing zero-argument `up`/`down` methods
remain assignable; new migrations can receive `{ database }`.

Create the application-owned ledger table or entity mapping described in the database-plugin README
before running. Run one migration job and make each change idempotent: ledger writes follow changes
outside any transaction. Memory history exists only in the serving process. Import `MIGRATION_NAMES`
from `./src/migrations/index.ts` and opt in with
`DatabasePlugin({ readiness: { migrations: MIGRATION_NAMES } })`. Socket entry points boot the whole
app without a port; named connections need a caller resolving that connection. Workers runners have
no executable entry block: call from code holding bindings or use `wrangler d1 migrations`.

Discovery warm-cache outages now keep the indicator `up`. If you alerted on `degraded`, inspect
`data.degraded` and `data.reachable` instead; `/ready` keeps serving warm replicas.

<!-- version:history -->

### Review `IRequest.ip`, rate-limit buckets and loader URLs (M113n, 0.10.0, breaking)

Node, Deno and Bun now set `IRequest.ip` to the socket peer, normalized from IPv4-mapped IPv6.
Unauthenticated `defaultRateLimitKey` calls therefore use `ip:<peer>` instead of one global
`anonymous` bucket. Review limiter budgets; behind a proxy register IP security with
`trustProxy: true` and `trustedProxies` to count clients rather than proxies.

The trusted-proxy walk now starts at that peer. List every legitimate proxy or sidecar; a sidecar
omitted from the list now resolves as the client and its forwarded headers are ignored. Direct
callers cannot select their own identity with a forged header. `proxyHops` and the leftmost default
still use header-only selection for the client IP, and in the `X-Forwarded-*` family a header too
short for `proxyHops`, or an all-trusted chain, resolves no client rather than the proxy itself.
With `trustedProxies`, a trusted proxy that sends no forwarding header also resolves no client, so
make sure each proxy writes one. Workers and plain fetch have no peer and retain the header-only
path. Workers can use `ipHeader: 'CF-Connecting-IP'`, which Cloudflare overwrites.

With IP security in `trustedProxies` mode and a trusted socket peer, React Router loaders/actions
now see the public URL; no other mode publishes a forwarded origin. Update redirects or tests that
expected the internal URL. `requestOriginOf` and `publicRequestUrl` in `@setu-ts/common` expose the
same origin. Select `forwardedHeader: 'forwarded'` for RFC 7239 instead of `X-Forwarded-*`; do not
also set `ipHeader`. Configure your proxy to overwrite the chosen origin headers. Use a configured
base URL for security-sensitive links.

`csrf: {}` works behind standard TLS termination using a validated `X-Forwarded-*` own-origin
candidate, even without IP security, for requests whose browser sends `Sec-Fetch-Site: same-origin`
(every current browser does). This comparison grants no proxy trust to session cookies or URLs.
Session `cookie.secure: 'auto'` follows the trusted origin protocol; its default stays `true`.
`'auto'` with `sameSite: 'none'` is refused at construction. See
[Behind a reverse proxy](./deployment.md#behind-a-reverse-proxy).

### Fix invalid scheduler times that reject with `RangeError` and refresh JWTs before `exp` (M113m, breaking)

**Fix invalid values before registering a job.** The async `delay` call now rejects with a
`RangeError` for a non-finite or negative `delayMs`; `every` rejects for a non-finite or
non-positive `intervalMs`; `delay`, `every` and `cron` reject for a non-finite or negative
`retry.delay`. Check configured or computed values before registration. Zero `delayMs` and zero
`retry.delay` are still accepted, and there is no upper delay or interval limit. Long waits now run
until their due time instead of being clamped to about 1 ms.

**Pause only re-runs unfinished one-shots.** A one-shot that already succeeded or exhausted its
retries is removed even while paused and is not re-run. A one-shot paused mid-retry stays registered
and resumes from attempt 1 with its original delay, discarding remaining backoff. Disconnect
releases its `:once` slot regardless of outcome. A cancelled fire is not reported as success:
diagnostics settle it with `false` and count it in `failed`, since no separate cancellation counter
exists. An in-flight handler can still reach a final success or failure after pause or disconnect.
`resume()` now rejects on a disconnected service: call `connect()` first.

**Refresh before `exp`.** First-party `JwtService.verify` now uses fractional seconds without clock
tolerance and rejects once `now >= exp`, instead of accepting a token for up to one second after
expiry; it also rejects while `now < nbf`. Update tests or clients that assumed a token remained
valid during the second of its `exp`. The outside-issuer verifier (`issuers`) now rejects exactly at
`exp + clockToleranceSec` too (previously only after it); its not-before check remains
`now + clockToleranceSec < nbf`.

### Key-change and cursor refusals answer `400`; Drizzle refuses unknown payload fields; bound PostgreSQL calls with `query_timeout` (M113g, breaking)

**Catch `PrimaryKeyChangeError`, not the old answers, for a key change through `update`.** Every
`update` and `updateWhere` of the eight data sources now refuses a payload that carries a key column
whose value differs from the addressed key, with `PrimaryKeyChangeError` (branded `400 Bad Request`,
fixed detail "An update cannot change a row's primary key."), before any I/O. If your code relied on
the old divergence — Drizzle, Prisma or D1 moving the row, or MongoDB, Cosmos DB or DynamoDB
answering success with the key column stripped — the same call now rejects. An equal value is still
accepted, compared as a string for `string`, `number`, `bigint` and `ObjectId`-like values and by
time for `Date` values, so `update('5', { id: 5 })` works and `'05'` against `5` is refused.
Bigtable's old `501` `UnsupportedQueryFeatureError` (`row-key`) answer is the same `400`; if you
branch on `instanceof UnsupportedQueryFeatureError` or on the `501` status for a Bigtable key
change, switch to `PrimaryKeyChangeError`.

**Catch `InvalidCursorError` for a bad cursor.** A `?cursor=` token that is malformed, was made
under a different sort, or is the wrong shape for the target now rejects with `InvalidCursorError`
(branded `400 Bad Request`, fixed detail "The pagination cursor is not valid for this query.") from
every `findPage` implementation, before any backend call; `instanceof UnsupportedQueryFeatureError`
no longer matches it. `501` remains for a backend that cannot page the query at all, so a catch that
meant "this backend cannot page" must now distinguish the two.

**Pick the columns before a Drizzle write.** A Drizzle `create`, `update` or `updateWhere` payload
that names a field that is not a column of the table is now refused by name before any I/O instead
of being dropped by Drizzle, with `UnknownPayloadFieldError` (`400`); if you passed a whole DTO,
project the table's columns first. A Drizzle table whose key column is not a column of the table is
now refused when the repository is created (`getRepository`), instead of lazily inside `findById`,
`update` or `delete` — check the table definition and the `primaryKey` override at startup, not on
first use.

**Bound PostgreSQL calls with `query_timeout`.** The plugin adds no call deadline of its own — a
JavaScript deadline cannot cancel the statement, and inside a transaction it rejects while the
statement may still commit. Set `query_timeout` (and `connectionTimeoutMillis` for the connect
attempt) on the `Pool` you hand Drizzle; a query that hits the bound now answers
`504 Gateway Timeout` with `DatabaseTimeoutError` (fixed detail "The database did not answer in
time."), and node-postgres's second connect-timeout message
(`Connection terminated due to connection timeout`) answers `503` beside
`timeout exceeded when trying to connect` instead of a masked `500`. The timed-out statement may
have run, so a write's outcome is unknown — make a retried write idempotent. The behaviour of a
timed-out statement inside a transaction is measured in this milestone; see the
`@setu-ts/database-plugin` README's `Bounding a call` section.

### Health `details` and `SwaggerOptions` (M113f, breaking)

**V9-47:** `/health`, `/live`, and `/ready` now return status-only checks by default:
`{ status, timestamp, checks: { name: { status } } }`. Dashboards that read `checks[*].data` or
`latencyMs` must set `HealthPlugin({ details: true })` (or a starter's `health: { details: true }`).
Programmatic health reports stay full and the gRPC bridge is unchanged; diagnostics never carried
indicator `data` and are unaffected.

**V9-49:** Swagger UI now self-hosts its assets. Install `swagger-ui-dist` (`^5`) in applications
that use `OpenApiPlugin` or a starter with Swagger enabled. On Deno, add
`"swagger-ui-dist": "npm:swagger-ui-dist@5.33.3"` to the `imports` of the app's `deno.json` (in a
workspace, the member's — as generated members do — or the root's), and keep `--allow-read` on the
start task. With `nodeModulesDir: "auto"` — every generated Deno project, and in a workspace the
root — Deno installs the entry on first run; with `"manual"` (Deno's default when the project also
has a `package.json`), an entry that was never installed fails at startup with
`OptionalDependencyUnavailableError`, so run `deno install` from the workspace root first. To use
the pinned external assets instead, set `OpenApiPlugin({ swagger: { assets: 'cdn' } })`, or a
starter's `openapi: { swagger: { assets: 'cdn' } }`. Workers needs that external mode or
`assets: { baseUrl: '/assets' }`; the starters select the CDN there when no Swagger asset mode is
chosen; a custom base must serve the exact 5.33.3 files for SRI to pass. Fresh CLI projects declare
the dependency and select CDN mode for Workers automatically. If you add `swagger-ui-dist` to an
existing npm project, it pulls in `@scarf/scarf`, whose `postinstall` sends install analytics; set
`"scarfSettings": { "enabled": false }` in your root `package.json` to opt out, as generated
projects do. In a workspace the setting belongs in the root `package.json`, the one npm is run from;
a member's own setting is ignored.

Errors thrown into `errorHandler` log once: `warn` below 500, `error` at 500 and above. The
responder terminals — an unmatched route's 404, a guard's 401/403, validation's 400/415, and the
kernel's pre-pipeline refusals — write the response and log nothing beyond the request logger's
completion record. Completion logs report the responder's status rule; a custom `respond` hook
choosing another status is not reflected there. Without a logger, handled 5xx and kernel unhandled
errors reach the runtime's default error sink.

### `principalAuthorityIsGlobal`, `exemptBearer`, anonymous sessions and `needsRehash` (M113e)

**Scoped RBAC no longer reads the principal's own roles.** If your scoped checks
(`requireScopedRole`, `requireScopedPermission`, `@ScopedRoles`, `@ScopedPermissions`) passed
because a token carried the role or permission, they now answer `403` until the principal holds a
grant for that scope. Issue the grants, or set `scopedRbac: { …, principalAuthorityIsGlobal: true }`
to keep the old behaviour — every principal role and permission then counts in every scope.

**Form CSRF skips only a bearer request that a bearer strategy authenticated and that restored no
session.** With `SessionPlugin({ csrf: {} })`, a request carrying `Authorization: Bearer <token>` is
no longer checked for a form token when a bearer (header-credential) strategy authenticated it and
it restored no session. If you added an `exclude` such as `/^\/api\//` only to let a bearer API
through, you can remove it. To keep checking those requests, set `csrf: { exemptBearer: false }`.
The exemption no longer trusts a bare header: a junk bearer header beside a session cookie is still
verified, and an unauthenticated bearer header is verified too. A request carrying a valid session
cookie must send the CSRF header even with a valid bearer token, because the handler would otherwise
act on that browser's session — so a browser app calling the bearer API while holding a session
cookie must send the CSRF header. A request the bearer rule exempts also gets no browser session:
whatever its handler writes to the session is not committed and no `Set-Cookie` is sent (M113e, L4),
so it cannot plant a session in a browser whose cookie no longer restores. The form-CSRF middleware
moved from priority 275 to 325 (after authentication at 300, before authorization at 350) to make
that check; custom middleware registered between 275 and 325 that relied on form CSRF having run
must move above 325.

**Anonymous sessions on the store strategy stay in the cookie.** Nothing to change. During a rolling
deploy an older replica treats the new anonymous cookie as no session, so a visitor with a form open
may get one `403` and must reload it; signed-in sessions are unaffected.

**`PasswordHasher` hashes at 600,000 iterations.** Existing hashes keep verifying. To upgrade them,
re-hash on a successful sign-in:

```typescript
if ((await hasher.verify(user.passwordHash, password)) && hasher.needsRehash(user.passwordHash)) {
  await saveHash(user.id, await hasher.hash(password));
}
```

On Cloudflare Workers, which are reported to refuse PBKDF2 counts above 100,000, construct the
hasher with `new PasswordHasher(runtime, { iterations: 100_000 })`.

### Outbox and inbox `release` refusals answer `400`/`404`/`409`; `OutboxRowStateError` gains `invalid-id` (M113j)

**`release` refusals no longer answer a masked `500`.** An unhandled `release` refusal under
`errorHandler` now answers its own status: `400` for a bad row id (`invalid-id`), `404` for an
absent row (`missing`), and `409` for a row in the wrong state (`not-failed` for the outbox,
`not-parked` for the inbox). `InboxRowStateError` and `OutboxRowStateError` are branded with
`withHttpStatusHint`, so the answer carries the mapped status with the class's own title and detail;
the row id and the stored status stay out of the body. No reader action is needed — match the new
status instead of the old `500`; the rejection is the same one.

**`OutboxRowStateError.outcome` gains `'invalid-id'`.** An outbox `release` with an empty or
non-string row id no longer rejects with a bare `TypeError`; it rejects with
`OutboxRowStateError('invalid-id')` (the `400` above), like the other refusals. If you switch on
`outcome` exhaustively without a `default`, add a case for `'invalid-id'`.

### Queue reconnect, `QueueProcessorDefinition` and Deno shutdown (M113c)

RabbitMQ queues now recover automatically. Unacked jobs can be delivered again with their original
attempt count after a reconnect; make processors idempotent. Injected connections remain
caller-owned.

Redis queues now use a renewed 30000 ms delivery lease (`visibilityTimeoutMs`, from `1000` to
`2147483647`, on both RedisQueue and QueuePlugin). Redis 5+ and `eval` are required for the lease; a
minimal injected client without `eval` keeps the old behavior, with one connection-error report
naming the inactive option when a reporter is configured (`QueuePlugin` always configures one). The
service renews every third of the lease while a processor runs, with no overlap, and reports renewal
failure once. Raise the duration for expected event-loop pauses; delivery remains at least once, so
make processors idempotent. A live stuck processor keeps renewing and is not reclaimed.

**Drain old replicas before upgrading.** Their processing scores are immediately expired under the
new model; stuck jobs return on reserve. Each abandoned lease counts as an attempt, and dispatch
dead-letters a job above `maxAttempts` without running it. Redis and RabbitMQ now reject a stale
ack, retry or dead-letter with internal `StaleClaimError`; the service records failed settlement and
leaves the current delivery intact. Claim tokens are delivery fences, not authorization; Redis ACLs
remain the boundary.

`QueueProcessorDefinition<T>` accepts typed payload processors and calls them as methods on the
definition. Its `processor` member loses `readonly`; enforce immutability in application code if
needed.

Deno stop initiates HTTP shutdown after the kernel's bounded drain and waits for shutdown or a 1000
ms grace, catching a rejection. Lifecycle cleanup then runs even with requests still in flight. Put
resource teardown in shutdown/close hooks. The default drain plus grace bounds stop at about 11 s.

Redis `keyPrefix` defaults to `queue:`. Give applications on shared Redis distinct prefixes. Drain
or migrate existing jobs before changing a deployed prefix; the RabbitMQ `prefix` option does not
configure Redis.

### Workers projects: thread `waitUntil` through the factory

<!-- version:history -->

A Workers project scaffolded by 0.10.0 passes the platform's `waitUntil` from `src/index.ts` into
`createApp` in `setu.config.ts` as its SECOND parameter, on every template. The CLI does not edit an
existing project, so a project scaffolded by 0.9.0 or earlier keeps what it had: only the
`microservice` template threaded `waitUntil`, and the others call `createApp(env)`.

`setu add cloudflare` prints a registration that reads `waitUntil`. To use it in an older `rest`,
`class-based` or `full-stack` Workers project, make two edits:

```typescript
// setu.config.ts — add the second parameter
export function createApp(
  env: Readonly<Record<string, unknown>> = {},
  waitUntil?: (promise: Promise<unknown>) => void,
  _devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
): IKernelApplication {

// src/index.ts — import the sink and pass it
import { waitUntil } from 'cloudflare:workers';
// …
return createApp(env, waitUntil);
```

<!-- version:history -->

A project scaffolded by 0.10.0 already has the parameter, named `_waitUntil` while nothing reads it;
rename it to `waitUntil` when you add the registration. From 0.13.0, `setu add cloudflare` adds the
`CloudflarePlugin` call and renames the parameter itself in a generated minimal, `rest` or
class-based configuration.

Without `waitUntil`, `CloudflarePlugin` now logs one warning at startup on Workers, and
`cacheApiMiddleware` awaits its cache write before answering instead of losing it.

### Full-stack Workers projects: pass `serverBuild` as a module

<!-- version:history -->

A `full-stack` Workers project scaffolded by 0.9.0 builds but cannot start: its `setu.config.ts`
locates the server build with `new URL('./build/server/index.js', import.meta.url)`, which a bundled
Worker cannot resolve. Scaffolding a new project is simplest. To repair an existing one:

- In `src/index.ts`, import the sink and the server build, then call
  `createApp(env, waitUntil, undefined, { serverBuild })`:

  ```typescript
  import { waitUntil } from 'cloudflare:workers';
  import * as serverBuild from '../build/server/index.js';
  // …
  return createApp(env, waitUntil, undefined, { serverBuild });
  ```

- In `tsconfig.json`, add `"allowJs": true` and `"node"` to `compilerOptions.types`, and add
  `@types/node` `^24.0.0` to devDependencies. The entry now imports the compiled server build, which
  has no declarations, so `tsc --noEmit` reports TS7016 on it without `allowJs`; fresh scaffolds set
  both, and name `"node"` because the tests use `node:test`. Verify with the project's `check`
  script, `npm run build && tsc --noEmit`.
- In `setu.config.ts`, give `createApp` a second `_waitUntil` parameter and widen the `ssr`
  parameter to
  `{ serverBuild: unknown } | Pick<ReactRouterPluginOptions, 'loadRequestHandler' | 'mode'>`. In the
  `reactRouter` options, pass `serverBuild: ssr.serverBuild` when `ssr` carries one, and keep
  `serverBuildPath` otherwise (`setu commands` loads this file without the entry).
- In `wrangler.toml`, add `[assets]` with `directory = "./build/client"` and `[build]` with
  `command = "npm run build"`, so the client bundle is served and the server build exists before the
  Worker is bundled.
- Create `.dev.vars` with `SESSION_SECRET` for `wrangler dev`, add it to `.gitignore`, and set the
  production value with `npx wrangler secret put SESSION_SECRET`.

### Readiness and `RedisRateLimitStore` outage migration (M113b)

<!-- version:history -->

- **Breaking readiness behaviour (M113b, 0.10.0).** Seven indicators now remain `up` where they
  previously reported `degraded`, so `/ready` changes from 503 to 200 and `/health` no longer
  changes overall status for these conditions. Migrate alerts to inbox `data.parked` /
  `data.reasons`, outbox `data.reasons` (all six reasons), realtime-backplane `data.reachable`,
  worker-pool `data.available`, static-files `data.fs`, auth `data.current` / `data.issuers`, and
  feature-flags `data.healthy` / `data.detail`. `degraded` still means out of rotation: `/ready`
  503, `/health` 200. Healthy Kubernetes and Consul discovery probes now preserve their receiver and
  allow readiness.
- **Breaking Redis outage responses (M113b).** Cache and rate-limit connection faults now carry 503
  status hints instead of reaching `errorHandler` as masked 500s; cache-backed sessions inherit the
  cache response. Update response handling to accept 503 and inspect `cause` instead of checking raw
  driver errors. WRONGTYPE/programming errors are unchanged.
- **Breaking rate-limit wait bound (M113b).** Built `RedisRateLimitStore` clients now use a 15000 ms
  command bound. Configure `commandTimeoutMs` higher for slow Redis, or `0` for the previous
  unbounded wait; configure injected clients directly.

### Messaging `publishTimeoutMs`, `reconnect` and Kafka group starts (M113a)

- Kafka and Pub/Sub now bound publishes at 15000 ms, including RPC and outbox publishes. Set
  `publishTimeoutMs` higher for slow brokers or to `0` for the previous unbounded wait. A timeout
  does not prove rejection: the message may still arrive, so retries need de-duplication.
- An injected Kafka factory without `admin()` reports unknown reachability. Supply an admin-capable
  factory for a probe; its timeouts remain your responsibility. Lazy clients build a separate
  short-timeout health client. Pub/Sub transports may return `undefined` from `isHealthy()`; code
  consuming that member directly must handle unknown. Existing boolean implementations still fit.
- Lazy NATS connections reconnect forever by default. To retain the previous budget use
  `reconnect: { maxAttempts: 10, waitMs: 2000 }`; exhausted connections stay down. Configure an
  injected connection yourself: combining `client` and `reconnect` throws `TypeError`.
- Fresh Kafka groups start at the high watermark captured during `subscribe()`. Remove sleeps or
  repeated publishes that worked around losing the first message; a single post-subscribe publish is
  delivered once the consumer joins, without replaying earlier history. Existing committed groups
  are unchanged. The first join seeks assigned uncommitted partitions to the minimum start offsets
  advertised by current members, so concurrent first starts also deliver messages published after
  any member’s subscription resolves, without replaying history before the first subscription. Group
  members are trusted for this: joining needs only Read on the group, so a principal without topic
  Read can still make a new group replay unlogged; restrict who can join the consumer group (Kafka
  group ACLs) where a replayed history matters. Without admin the step is skipped. Injected
  factories try importing kafkajs once at connect; if unavailable, members seek their own offsets
  and concurrent first starts can miss messages. A member crashing before the join takes its start
  offsets with it. Admin/metadata failures warn once per subscription with topic/group and remain
  non-fatal.

<!-- version:history -->

### `ReactRouterPluginOptions` is a union type (0.10.0, `@setu-ts/react-router-plugin`)

`ReactRouterPluginOptions` changed from an `interface` to a union `type`
(`ReactRouterPathOptions | ReactRouterModuleOptions`, exactly one arm required). An application that
does `interface X extends ReactRouterPluginOptions` no longer compiles (TS2312); use
`type X = ReactRouterPluginOptions & { … }` instead. A caller passing `serverBuildPath` is
unaffected.

<!-- version:history -->

### The SDK generator prefixes operations named `client` or `encodeURIComponent` (0.10.0, `@setu-ts/sdk`)

An operation whose method name is `client` or `encodeURIComponent` is emitted as `_client` or
`_encodeURIComponent`; before, `client` was a duplicate identifier and `encodeURIComponent` shadowed
the global every generated path calls. Callers of those operations change after regenerating.

<!-- version:history -->

### `agents` is a built-in CLI command (0.10.0, `@setu-ts/cli`)

Built-in verbs are matched before any plugin-registered command and always win, so a plugin command
named `agents` is no longer reachable. No in-repo plugin registers one; rename the plugin command if
yours does, following the `plugin:command` convention (`ICliApi.register`).

<!-- version:history -->

## 0.9.0

### The framework installs from npm (`npm:@setu-ts/`); `--runtime` defaults to `node`

<!-- version:history -->

From 0.9.0 the packages are published to npm under their own names (`@setu-ts/kernel`, …), and the
CLI is a Node program. What an existing project changes depends on its target:

<!-- version:history -->

- **Node, Bun or Workers project.** Replace each `npm:@jsr/setu-ts__<pkg>@^0.8.0` dependency with
  `^0.9.0` under the key it already has (`"@setu-ts/kernel": "^0.9.0"`), delete the
  `@jsr:registry=…` line from `.npmrc` (or the file, if that was its only line), and reinstall.
- **Deno project.** Search for `jsr:@setu-ts/[^"\s]+@[^"\s]+` (matching both `@^0.8.0` and
  `@0.8.0`). Replace each `jsr:@setu-ts/<pkg>@…` import, whatever its range, with
  `npm:@setu-ts/<pkg>@^0.9.0`, add `"nodeModulesDir": "auto"` to `deno.json`, and run
  `deno install`. The CLI now imports `setu.config.ts` from Node to find plugin commands, so it
  reads the project's `node_modules`; until `deno install` has created it, `setu <command>` refuses
  and says so.
- **A project you are adopting into a workspace.** `setu adopt` rewrites both pre-0.9 forms onto npm
  as it moves the project, and reports each pin it changed.

Scaffolding without `--runtime` now produces a Node project; pass `--runtime deno` where a script
relied on the old default. Install the CLI from npm: `npx @setu-ts/cli …`, `npm create @setu-ts`, or
`npm install --global @setu-ts/cli`.

Code that embeds the CLI through `@setu-ts/cli/main`: `MainProcess.prompt` now returns
`Promise<string | null>` and takes the run's interrupt signal as a second argument, and
`denoProcess` is replaced by `nodeProcess`.

### `RedactionPolicy.fields` values may now be a `FieldRedaction`

No action is required for a policy that supplies classification strings — every existing policy
behaves identically. Only code that READS a policy's `fields` values back as a `DataClassification`
is affected: the member is now `DataClassification | FieldRedaction`, so narrow with
`typeof value === 'string'` before using the value as a classification. No released framework code
path reads a policy back, so this is a note rather than a required migration.

### Set `maxWorkers` to size worker pools across task modules

WorkerPoolPlugin now caps the sum of worker slots across modules. The default is the largest of
available parallelism, defaultPoolSize and the sum of explicitly configured pool sizes. Applications
with several modules using fallback sizes share that budget; tasks may wait or cause idle workers to
retire. Set `maxWorkers` for your container's memory budget, or pass `maxWorkers: Infinity` to
restore the previous unbounded sum. Invalid explicit bounds throw `RangeError` at construction. Task
timeouts include time waiting for budget. `/health` now reports `budget: { maxWorkers, workers }`
(`null` for the unbounded limit).

A worker that does not signal ready within `startupTimeoutMs` (default 10 s, applied even with
`taskTimeoutMs: 0`) is terminated, its slot returns to the budget, and the oldest waiting task for
that module rejects with `WorkerTaskError` (`remoteName: 'WorkerStartupTimeout'`). When a queued
task expires while another module has work and no worker, the expiring module yields a starting
worker to it, so a module that never becomes ready cannot starve the others under steady demand.
Callbacks from removed slots are ignored. Termination throws/rejections are contained; shutdown
waits at most 1,000 ms per termination, including already-retired slots. This bounds waiting, not
physical thread exit: a failing host can leave a worker alive. Module metadata remains retained for
the service lifetime. `NaN` or `Infinity` legacy default/pool sizes contribute zero to the derived
budget; their per-pool behavior remains unchanged, while independently valid configured modules
remain usable.

With `taskTimeoutMs: 0` (or a per-call `run()` option of `timeoutMs: 0`) under a finite
`maxWorkers`, a task that never settles holds its slot until restart and can starve other modules;
keep a task timeout on modules that share the budget, or pass `maxWorkers: Infinity`. `register()`
logs a warning when the plugin-wide or a per-pool `taskTimeoutMs` is `0`; a per-call `timeoutMs: 0`
is not visible at registration and gets no warning. On Deno a timed-out CPU-bound task keeps running
after its slot is released, and may keep writing to a `SharedArrayBuffer` after its promise
rejected: do not reuse such a buffer.

`taskTimeoutMs` (plugin-wide and per pool) and the per-call `timeoutMs` are now validated: each must
be `0` or a positive integer no greater than 2147483647. `NaN` (what `Number()` returns for an unset
environment variable), negative, fractional and larger values used to be accepted and either
disabled the timeout or fired it after about 1 ms; they now throw `RangeError` at construction, or
reject that `run()` call. Parse configuration explicitly and pass `0` if you mean "no timeout".

The worker-pool example starts on 127.0.0.1 with scoped Deno permissions. Remote health exposure
requires an explicit application deployment decision.

### Pass `autoRegister: false` to keep a container closed

`DiPlugin()` now defaults `autoRegister` to `true`, so a token the container does not hold resolves
from the kernel's service registry. Nothing changes for a project that already passed
`autoRegister: true`. A project that relied on the old default to refuse framework capabilities
passes `DiPlugin({ autoRegister: false })`.

### Handle `409` for a duplicate key, where it used to be `500`

A write that duplicates a primary key or a unique index now rejects with `DuplicateKeyError` from
`@setu-ts/common` and answers `409 Conflict`. Before, every backend answered a masked `500`. Nothing
in your code has to change for the new status to be correct, but a test or a client matching `500`
for a duplicate stops matching. `instanceof DuplicateKeyError` replaces matching driver codes or
message text. Do not retry it: unlike `SerializationConflictError`, the same write fails the same
way.

### Make RabbitMQ handlers idempotent and configure `consumerRetry`

Durable consumer groups now retry handler failures with five total attempts and delays
`[5000, 30000, 120000, 600000]` ms. Make handlers idempotent: retries and a crash between confirmed
copy and original ack can repeat side effects. Deserialize and integration-event rejections
dead-letter immediately; `consumerRetry.isRetryable` can return false for other deterministic
failures. Set `consumerRetry: false` to retain the existing operator DLX policy.

Allow the application to declare durable `Q.retry.<delay>ms` quorum queues and `Q.dead`. Extend
vhost permissions before upgrading: the RabbitMQ user needs configure permission on `Q.dead` and
`Q.retry.<delay>ms`, read permission on `Q.retry.<delay>ms`, and write permission on the default
exchange, `amq.default`, which carries every retry and dead-letter copy (measured on RabbitMQ 4:
without them `subscribe()` fails with `403 ACCESS_REFUSED` on the first helper declaration, and a
copy published without `amq.default` write closes the channel). Changing delays is safe; changing
`deadLetterMaxLength` (default 10000) requires draining and deleting `Q.dead` before restart,
because RabbitMQ rejects changed queue arguments. Inspect `x-setu-attempts`, `x-setu-topic` and the
bounded `x-setu-error` in dead letters, and apply access/retention policy for their data. Default
prefetch is now 32 per consumer; configure `prefetch` for handler concurrency and latency. Injected
channels should implement `prefetch`. Private exclusive queues and RPC reply inboxes retain discard
behavior. A failed copy leaves the original unacked; the broker then closes that channel, which
returns it to `Q`, and reconnects, re-declaring the retry and dead queues before consuming again.

`ConsumerRetryOptions` now names the shared RabbitMQ/Redis retry object type; Redis behavior and its
existing option shape are unchanged.

Group names ending in `.dead` or `.retry.<digits>ms` are reserved when retries are enabled, and
generated helper names must fit 255 UTF-8 bytes. Rename conflicting groups, or set
`consumerRetry: false` to retain existing names. Migrate queues already occupying helper names in
the same vhost before enabling retries. Invalid names fail before declaration, so they cannot close
the shared consumer channel with a 406. Injected recovery channels must support publisher confirms,
`on`/`off` return listeners and `close()`; otherwise `subscribe()` on a retrying group now rejects,
so supply `createConfirmChannel()` or set `consumerRetry: false`. Mandatory retry/dead publishes
reject unroutable returns and leave the original unacked; `x-setu-disposition-id` is framework-owned
and replaced on each copy.

### Update `IRedisStreamsClient` facades and Redis consumer handlers

Injected messaging Redis facades must implement the required `xpending`, `xclaim`, and `xinfo`
methods using ioredis 5 RESP2 reply shapes, and accept `xgroup('DELCONSUMER', ...)`. A facade
missing a method now fails connection. Redis 6.2 or newer is required for `XPENDING IDLE`; its
trimmed-entry `XCLAIM` reply contains a null slot, which the facade must preserve.

Failed messages now redeliver, including pending entries from before an app restart. Make handlers
idempotent. Set `consumerRetry.delaysMs[0]` above the longest handler runtime to prevent another
replica claiming a slow handler's entry. Defaults are five total attempts, delays
`[30000, 60000, 300000, 600000]`, and a 5000 ms reclaim interval. `consumerRetry.isRetryable` can
return `false` for immediate dead-lettering; deserialize and integration-event rejections
dead-letter immediately regardless. There is no `consumerRetry: false` option.

Inspect failed messages in `<topic>.dead.<group>`; each carries its original fields,
`x-setu-source-id`, and `x-setu-deliveries`. Configure `deadLetterMaxLen` (default 10000,
approximate trimming) and suitable Redis access/retention policy for payload data.
`consumerIdleSweepMs` defaults to one hour. Clean consumers are removed on stop; consumers with
pending entries remain until their work is recovered.

### Set `referrerPolicy` for native full-stack forms (M101g)

Existing full-stack starter compositions should configure
`httpSecurity: { headers: { referrerPolicy: 'same-origin' } }` in `setu.config.ts`. The default
`no-referrer` policy can make Chromium send `Origin: null` on a native form post, which React Router
refuses. The full-stack scaffold now sets `same-origin`: cross-origin referrers remain suppressed,
and session CSRF and React Router origin checks remain enabled.

### Enable development policies with `setu devtool enable` (M101g)

Run `setu devtool enable` on an eligible Deno project to generate the CLI-managed
`src/devtool/diagnostics.ts` policy and wire recognized plugin calls. Manual configurations receive
guidance. Source options activate only when `createApp` receives its devtool argument. The module
contains approved names, never environment values, and is refreshed by `setu add`; keep
application-specific policies in application-owned configuration. Empty approval maps approve no
observations.

### Return `IKernelApplication` from scaffold factories (M101g, V8-12)

In `setu.config.ts`, replace `createApp`'s `IApplication` return annotation with
`IKernelApplication`, imported as a type from `@setu-ts/kernel`. For an async starter factory, use
`Promise<IKernelApplication>`. Remove the old common type import if nothing else reads it. The value
already has this type; the old annotation hid `inject`, `unregister`, and `hasPlugin` from
`createTestApp({ app: await createApp() })`. Workers' `boot` and `ensureBooted` helpers follow the
same type change in new scaffolds.

`setu add testing` now accepts `@setu-ts/testing`, putting it in Deno's import map or npm's
`devDependencies`. New socket-target scaffolds include `test/app.test.ts`; an existing project can
add the same composition-root smoke test using its runtime's test harness.

### Replace links inside a project before running a writing `setu` command

`setu` now refuses to write through, or `adopt` to move, a path reached through a symbolic link
inside the project or workspace, and refuses a dangling link, with nothing written. If you link a
file into a project on purpose (a shared `deno.json`, for example), replace the link with a copy
before running `generate`, `add`, `devtool enable`, `workspace ports --reallocate` or `adopt`. A
project reached through a linked parent directory needs no change.

### Refresh `main.dev.ts` and production images (M101f)

<!-- version:history -->

Upgrade every `@setu-ts/*` pin together before `setu devtool enable`; mixed versions are refused.
Apply the complete factory edit in the CLI README: the second parameter AND both usage spreads. The
development entry now stops when composition is discarded. Restore an edited entry before
`ports --reallocate`; only CLI-rendered entries are rewritten, and an unedited 0.8.0 entry counts as
one — the next reallocation or `devtool enable` upgrades it. Workspace manifests record
`devtoolBasePort` on first allocation, defaulting to `basePort + 1000` (capped at 65535). Standalone
defaults probe 4919–5019; read the reported port or pass `--devtool-port`.

Regenerate managed deployment files with `generate app`, `devtool enable`, or `ports --reallocate`
and rebuild production images to exclude the development entry and connector cache. Replace aliases
containing Unicode format characters (bidi controls, zero-width format characters) or the line and
paragraph separators U+2028/U+2029 with printable ones; these now fail at construction and wire
validation. Code matching the old "contains a control character" refusal text should match "contains
a control, format or line-separator character".

The devtool extension release must re-pin the framework to this milestone merge commit and retain
previous recipe renderings in its catalog. Until that cross-repository update, an older launcher may
refuse newly generated entries with `PREPARATION_FAILED`.

### Update programmatic CLI `Prompter` implementations

<!-- version:history -->

`Prompter.select` now returns `PromptSelection`. Replace a string result with
`{ kind: 'answer', value }`, inability to prompt with `{ kind: 'unavailable' }`, and user
cancellation with `{ kind: 'cancelled' }`. Cancellation stops scaffolding and exits `130`. This is a
breaking change for programmatic `Prompter` implementors and ships in `0.9.0`.

The four M101a entries (`acquireTimeoutMs`, `SecretProviderUnavailableError`, the `database` and
`queue` health data, `commandTimeoutMs`) do not fail to compile; each is a default that now applies
to a running application. The three M102 mail entries can. The three M101b messaging entries do not
fail to compile; each changes what a running broker names or refuses. The two M101c entries do not
fail to compile: one changes a documented recipe that otherwise refuses an IdP posting
`Origin: null`, the other makes the memory adapter refuse writes it used to accept. The RabbitMQ
durability entry does not fail to compile; it makes `publish()` and `add()` wait for the broker.

### Handle a rejecting RabbitMQ publish (`publishTimeoutMs`)

With `broker: 'rabbitmq'` (`messaging-plugin`) or `adapter: 'rabbitmq'` (`queue-plugin`),
`publish()` and `queue.add()` now resolve only once RabbitMQ has accepted the message, and reject
when it refuses it, when the channel closes first, or when `publishTimeoutMs` (default `15000`)
expires. Before, they resolved before RabbitMQ had stored anything and never rejected — which is
also why a broker restart could lose messages without any caller noticing. Code that published
without handling a rejection should now handle it. A rejection is not proof the message was dropped:
retrying can deliver it twice, so a retried message needs an idempotent consumer.

Messages are also published persistent now, so they survive a broker restart. To keep the old
transient publishes for deliberately ephemeral traffic, pass `persistentMessages: false`. An
injected AMQP connection without `createConfirmChannel()` still works, unconfirmed, and logs one
warning; a real amqplib connection always has the method.

### Give memory-adapter rows distinct keys, and do not change a key by `update` (M101c)

The memory adapter now refuses a `create` whose caller-supplied primary key is already stored, and
an `update` whose payload changes a primary-key value — every real backend already refuses both. A
test that inserted the same key twice, or renamed a row's id through `update`, now rejects: give
each row its own key (or let the adapter generate one), and delete and recreate a row to change its
id.

### Change the SAML CSRF recipe to use `CsrfOptions.exclude` instead of trusting the IdP origin (M101c)

If you run a SAML provider behind both CSRF defences, the documented recipe now exempts the ACS path
on **both** plugins rather than trusting the IdP's origin on `http-security-plugin`:

```diff
  SessionPlugin({
    secret: '…',
    csrf: { exclude: ['/auth/corp/acs'] },
  });
- HttpSecurityPlugin({ csrf: { trustedOrigins: ['https://sts.example.com'] } });
+ HttpSecurityPlugin({ csrf: { exclude: ['/auth/corp/acs'] } });
```

Why the change: an IdP that serves `Referrer-Policy: no-referrer` (Keycloak does) makes the browser
post the ACS with `Origin: null`. The old recipe's `trustedOrigins` admits only a REAL origin, so
under `Origin: null` the ACS answers `403` and sign-in is broken. The one allowlist answer —
`trustedOrigins: ['null']` — is worse than the exemption, because it admits every opaque-origin
`POST` on every route. `exclude` is path-scoped: it exempts the ACS, whose signed assertion,
single-use request and binding cookie are the defences the CSRF check would otherwise add. Nothing
to do if you do not run both CSRF defences in front of a SAML ACS, or if your IdP sends a real
origin and you keep `trustedOrigins` for it.

### Regenerate clients whose OpenAPI document declares `3xx` responses

Generated SDK clients keep an error arm for every declared `3xx`, including the statuses `fetch`
follows automatically (`301`, `302`, `303`, `307`, and `308`), since an unfollowed one — no
`Location` — still throws `HttpClientError`. Regenerate affected clients; any operation declaring an
auto-follow redirect or the OpenAPI `3XX` range now returns `unknown`, representing the follow
target body the document does not name. This also applies when the operation declares a `2xx`
response alongside the redirect.

### Keep `acquireTimeoutMs` below each scheduled job's interval

Every distributed-lock acquire is now bounded by `distributedLock.acquireTimeoutMs`, default `5000`.
An acquire still unsettled at the bound skips that fire. If a job runs more often than every five
seconds, set `acquireTimeoutMs` below its interval. If you set `commandTimeoutMs`, it must not
exceed a non-zero `acquireTimeoutMs`, or `SchedulerPlugin(...)` throws `RangeError`. `0` restores
the old unbounded wait, which leaves the schedule parked while the lock backend is unreachable.

### Catch `SecretProviderUnavailableError` where you handled a Vault error

A Vault request that fails on the network or times out (default `requestTimeoutMs: 5000`) now
rejects with `SecretProviderUnavailableError`, answered `503` through `errorHandler`, instead of a
plain `Error` answered as a masked `500`. Catch it by identity if you handled the old error, and
raise `requestTimeoutMs` if a slow Vault legitimately takes longer.

### Review alerts keyed on the `database` and `queue` health data

A Drizzle pool connection timeout now reports `degraded` instead of `down`, and, with `poolStats`
supplied, a saturated pool reports `up` with `reachable: 'unknown'` while its queries keep
completing through the adapter (a full pool with no completed query in 10 seconds reports
`degraded`; queries run on your own Drizzle instance are not counted, while once the typed
`getDrizzleDatabase`/`getDrizzleTransaction` seam is used progress is unobservable and saturation
reads `up`). Since 0.14.0, on pg-pool, error-free client releases count every query, so that
native-handle exemption ends there; it still applies to other clients. Counters are inferred by
default on pg-pool; see the Unreleased database entry above. An alert that paged on `down` for pool
exhaustion should watch `degraded` or `data.capacity` instead. Separately, a queue depth row the
latest diagnostics cycle could not read is now absent rather than repeating the previous count; a
dashboard should read `depthCoverage` instead of assuming every name has a row.

### Raise `commandTimeoutMs` for a slow Redis network

Cache and queue Redis commands are now bounded at `15000` ms through `commandTimeoutMs`. An injected
client is unaffected. Set `commandTimeoutMs` higher, or `0` to disable, if a command legitimately
takes longer.

### Await `TemplateEngine.render` if you call the mail template engine directly

`@setu-ts/mail-plugin`'s exported `TemplateEngine.render(name, data)` now returns a
`Promise<RenderedTemplate>` (M102), so a direct caller adds an `await`; unknown-template and
missing-placeholder refusals arrive as rejections rather than synchronous throws. Nothing to do if
you only ever reached templates through `IMailer.sendTemplate`, which already returned a promise.
The constructor's new second parameter (a view engine) is optional and only needed for the new
component-template arm, which `MailPlugin` supplies for you.

### Extend `MailStringTemplate`, not `MailTemplate`

`MailTemplate` is now the union `MailStringTemplate | MailComponentTemplate` (M102). TypeScript
refuses to extend or implement a union, so `interface X extends MailTemplate` (`TS2312`) and
`class Y implements MailTemplate` (`TS2422`) stop compiling. Name `MailStringTemplate` instead — it
carries the released `{ html?, text? }` shape. Anything that only holds or assigns a `MailTemplate`
value needs no change.

### Connect a `LogProvider` before sending through it directly

`@setu-ts/mail-plugin`'s `LogProvider` and `SendGridProvider` now reject a send while not connected,
matching the SMTP and SES providers. Through `MailPlugin` nothing changes, because the plugin
connects the provider during `register()`. A test that constructs `new LogProvider()` and sends on
it without connecting must add `await provider.connect()` first.

### Drain the old shared `messaging-consumers` Pub/Sub subscription

A Pub/Sub subscription with no `queue` is now named per topic, `messaging-consumers.<topic>`
(M101b). On upgrade every topic gets a new subscription, and an existing `messaging-consumers`
subscription keeps any backlog with no consumer. Pass
`SubscribeOptions.queue: 'messaging-consumers'` on the ONE topic that owns it until its backlog is
drained, then delete it. A subscription whose name is already bound to another topic now rejects
`subscribe()` with `PubSubSubscriptionBoundElsewhereError` instead of being attached to.

### Run NATS 2.10 or later for `setu.queue` consumer metadata

A NATS consumer now records its raw queue as `setu.queue` metadata (M101b), which the server accepts
from 2.10. On an older server every `subscribe()` rejects. If you use request-reply, the JetStream
stream must also cover `rr.req.<topic>` and `rr.inbox.>`.

### Pre-create Kafka topics, or expect `KafkaTopicUnavailableError`

A subscription to an unknown Kafka topic now retries for about 9 s (`retry`), then rejects with
`KafkaTopicUnavailableError` (M101b) — so on a broker without `auto.create.topics.enable`, `start()`
for a declared subscription to a missing topic fails after that budget rather than at once. Create
the topic first, or set `retry: { retries: 0 }` to fail immediately.

### Run Node.js 22 or later (`engines.node >=22`)

<!-- version:history -->

The documented floor was Node 18; five packages use `Promise.withResolvers`, which Node 22 was the
first to ship. Upgrade runtimes and production images to Node 22 or newer before installing `0.9.0`
(CI verifies on Node 24).

### Test a missing header against `undefined`, not `null`

`@Params(Header('X-Name'))` now passes `undefined` for an absent header, like a missing cookie or
query parameter. A handler testing `=== null` must test `=== undefined`.

### Match bare package names in lazy-import errors and `GrpcRuntimeLoadError`

Lazy-import failures now name the bare package (`ioredis`, `@connectrpc/connect`,
`@node-saml/node-saml`) instead of an `npm:…` specifier, including `GrpcRuntimeLoadError.specifier`
and the telemetry loaders' reported `specifier`. Code matching the old strings must match the bare
name.

### Handle a rejecting `NatsBroker` publish

`NatsBroker.publish()` now resolves only once JetStream has stored the message, and rejects with an
error naming the subject when no stream captures it. A publish that used to resolve silently now
rejects: await it, handle the rejection, and make sure a stream captures every subject you publish
to.

### Keep `RabbitMqBroker` names within 255 bytes

An exchange, queue, topic, message id or header name over 255 bytes is now refused (a processor at
registration, a publish before it is sent) instead of jamming the channel. Shorten any that exceed
the limit, counting the suffixes the queue adapter appends to a job name.

### Set a `content-type` on streamed responses that clients read as text

On Node, a `ctx.response.stream(...)` body with no `content-type` no longer arrives labelled
`text/plain; charset=UTF-8`, matching Deno, Bun and Workers. Set the content type explicitly where a
client relied on that default, and send `X-Content-Type-Options: nosniff` for untrusted bytes.

### Order a global `cacheMiddleware` after the locale and tenant middleware

`cache-plugin` and `cloudflare-plugin`'s `cacheApiMiddleware` now key on the resolved locale and
tenant, read when the cache middleware runs. A GLOBAL cache middleware must therefore run after the
locale (and tenancy) middleware — give it a higher priority number — and a per-request locale
override must happen before the lookup. Existing cached entries simply miss once.

### Rename Vault secrets that relied on a literal `%`, `?` or `#`

Each `/`-separated segment of a Vault secret name is now percent-encoded, and a name with an empty,
`.` or `..` segment is refused. A name that relied on a literal `%`, `?` or `#` reaching Vault
unencoded now reads a different path; rename those secrets. `connect()` also refuses an address that
is not an absolute `http:`/`https:` URL.

### Set `retry.maxRetryAfterMs` if a server's `Retry-After` may exceed the default cap

Generated and hand-built SDK clients now cap how long an honoured `Retry-After` may make them wait,
and surface the original error at once when the hint exceeds the cap. Raise `retry.maxRetryAfterMs`
where longer server-directed waits are acceptable. Client construction also refuses non-finite or
invalid retry counts and delays.

### Import `hono`, not `@hono/hono`, in views and templates

`@setu-ts/view-plugin` now depends on the npm package `hono`; `@hono/hono` is the JSR name and does
not exist on npm. Rewrite `@hono/hono/html` and `@hono/hono/jsx` imports as `hono/html` and
`hono/jsx`, set `jsxImportSource` to `hono/jsx`, and install `hono` as a direct dependency
(`npm install hono`, or `deno add npm:hono` on Deno), since your own compiler resolves those paths.

### Repair projects scaffolded by an earlier `setu new`

<!-- version:history -->

Three defects were in generated output, so a project scaffolded before `0.9.0` keeps them until you
copy the fix from a fresh scaffold:

- **Workers:** pin `wrangler` and `@cloudflare/workers-types` as a fresh
  `setu new --runtime cloudflare-workers` project does (the old pair fails `npm install` with
  `ERESOLVE`; for the current pins see
  [Raise the Workers toolchain pins](#raise-the-workers-toolchain-pins-setu-tscli)), and replace
  `src/index.ts`'s single memoized application with the per-`env` cache the new entry carries, so a
  bindings-only deploy is picked up.
- **Full-stack on Node or Bun:** run the build before production start. Use start:dev for
  development; see the M120 production scripts above.
- **Generated guards:** `setu generate guard <name>` now emits `requirePermission('<name>')`, which
  answers `501` unless `AuthPlugin` is registered with an `rbac` option. A guard generated earlier
  is unchanged.

<!-- version:history -->

## 0.8.0

The two `app.inject()` changes below are silent — they compile, so the compiler will not point at
them. Neither affects a served request.

### Check a test that asserts no `content-type` for a `Blob` body

`inject()` now defaults the request's content type from a non-empty `Blob.type`, which is what the
platform already does for `new Request(url, { body: blob })`. Before, a `Blob` was treated as bare
bytes and contributed nothing, so an injected multipart upload answered `500` with an error claiming
the body was not multipart — while the same bytes through `app.fetch` answered `200`.

Nothing to do if you pass an untyped `Blob`, a `Uint8Array` or an `ArrayBuffer`: those still carry
no default, because bytes alone say nothing about their encoding. Two cases DO change. A test that
asserted the header's absence for a typed `Blob` now sees the type and should assert it instead. And
a route that BRANCHES on the content type now takes the branch the blob declares — if the type does
not describe the bytes, either correct the type or set `headers['content-type']` explicitly, which
still wins over the default.

### Stop catching the eleven storage provider methods in a synchronous `try`/`catch`

`@setu-ts/storage-plugin`'s cloud providers guard every operation with a connection check that
throws. Ten of the methods — `S3Provider` `get`/`delete`/`exists`/`getSignedUrl`/`getStream`,
`GcsProvider` `put`/`getStream`, and `AzureBlobProvider` `delete`/`exists`/`getSignedUrl` — are
typed `Promise<...>` but were not `async`, so that throw escaped **synchronously**:
`provider.get('k').catch(handleIt)` never ran, and the error was uncaught instead of handled. The
methods are now `async`, so the "not connected" precondition arrives as a REJECTION, matching the
`IStorage` contract and the providers' own `async` methods (which always rejected).
`AzureBlobProvider.getSignedUrl`'s second refusal — the resolved client has no account key to sign
with — rejects for the same reason.

`LocalStorageProvider.getSignedUrl` is the eleventh. Its refusal is permanent rather than a
lifecycle precondition — local storage cannot presign at all — but it escaped the same way, and it
escaped further: `StorageService.getSignedUrl` passes the provider's promise straight through
without awaiting it, so the throw came out of the `IStorage` you resolve from
`CAPABILITIES.STORAGE`, not just out of the provider class. If you configured
`StoragePlugin({ provider: 'local' })` and called `storage.getSignedUrl(...).catch(...)`, the
`catch` never ran. It now rejects with the same message.

If you pass your OWN provider to the exported `StorageService`, its `delete`, `exists` and
`getSignedUrl` used to hand your provider's promise straight back without awaiting it, so a
synchronous throw from your provider escaped `IStorage` too. They are now `async`. Nothing changes
for the five built-in providers, which all return promises.

No source change is needed in either case, but the two differ in what they observe. An `await`
caller sees exactly what it saw before: the operand is evaluated inside the surrounding
`try`/`catch`, so a synchronous throw and a rejection were already caught the same way. A `.catch()`
caller sees a real difference, and it is the point of the fix — `provider.get('k').catch(handleIt)`
evaluated `provider.get('k')` BEFORE `.catch` was attached, so the throw escaped and `handleIt`
never ran; now the promise rejects and `handleIt` runs.

What does need a source change is code that wrapped one of the eleven calls in a synchronous
`try`/`catch` without awaiting — `try { const p = provider.get(k); } catch { … }` — which now never
catches, because the throw no longer happens at the call. Move the handling onto the promise:
`await` the call inside an `async` function with a `try`/`catch` around the `await`, or attach
`.catch(...)`.

### Stop relying on `inject()` mutating a `Headers` instance you passed

`inject()` used to write its content-type default onto the caller's own object when
`InjectRequest.headers` was a `Headers` rather than a plain record. Reusing one instance across two
requests — the ordinary way to hoist a shared auth header into a fixture — therefore carried the
first request's content type into the second, where it suppressed the correct default: a
`URLSearchParams` body following a JSON body arrived as JSON. The default is now written onto a
copy.

Nothing to do in the normal case, and a test that was silently getting the wrong content type starts
getting the right one. The one thing to change is code that READ the header back off its own
`Headers` object after calling `inject()`, expecting to find what `inject()` had put there. That
object is now untouched, and `InjectResponse.headers` is no substitute — those are the RESPONSE
headers. Either set the request's `content-type` explicitly, in which case it is both what you
passed and what the handler sees, or read `ctx.request.headers` inside the handler and report it.

<!-- version:history -->

### Create a new application instead of retrying a failed `start()`

If your code catches a rejected `app.start()` and calls `start()` again on the same application,
that retry now works only when the failure came before any plugin ran `register()` — plugin
resolution: a missing runtime provider, an unsatisfied dependency, a dependency cycle. Once
registration has begun, a second `start()` throws
`Cannot retry start() after plugins have registered … Create a new application instead.`

Most such retries already failed, with the misleading `Capability 'runtime' is already registered`.
One case used to succeed and is now refused: the first plugin to run threw before writing any state,
such as a runtime provider rejecting its options. In every case, rebuild the application (call your
`createApp()` again) and start that one.

### Remove hand-added global `authMiddleware()` calls

`AuthPlugin` now registers `authMiddleware()` globally at priority 300. Remove any existing global
`app.middleware.add(authMiddleware(), ...)` call; leaving it in place remains correct but executes
every passive strategy twice. If the old application deliberately attached authentication only to
selected routes, configure `middleware: false` and keep those route-level copies.

The `jwt` option is now optional. A configuration must still supply at least one passive request
strategy through `jwt`, `apiKey`, `session`, or `strategies`; `local` alone only verifies login
credentials and is refused at startup.

### Add `pending()` to a hand-written `IAuthSessionService`, and handle the new sign-in outcome

`IAuthSessionService` (`@setu-ts/common`) gains a REQUIRED member,
`pending(ctx): PendingSignIn | null`, so a class or object literal implementing the interface by
hand no longer type-checks. Add the member; a service that never holds a sign-in back can return
`null`. Applications that only consume the service `AuthPlugin` registers have nothing to add.

`SignInOutcome` also widens from one arm to two: `signIn` now resolves
`{ status: 'second-factor-required' }` when `signIn.mfa.required` answers `true`. Code that treated
every resolved `signIn` as a completed sign-in must branch on `status` — on that arm the session
holds a pending record, not the principal, so `requireAuth()` routes stay closed until the second
factor is completed through `TotpService.completeSignIn`. Without an `mfa` option the second arm is
never produced.

<!-- version:history -->

## 0.7.0

### Regenerate your client if you adopt `@HttpCode` or `@Redirect`

Nothing changes if you change nothing: `@setu-ts/decorator-plugin` gains `@HttpCode`,
`@ResponseHeader` and `@Redirect`, and `@setu-ts/openapi-plugin` gains `deriveResponseStatus`
(default `true`) — but the brand the derivation reads is new surface, so no handler written before
this release carries one and an untouched application produces a byte-identical document.

What DOES change the document is adopting the decorator, and that is the point of it. A route that
gains `@HttpCode(201)` is documented under `201` instead of the assumed `200`, so a client generated
from that document types its success body under `201` — a compile-time break for a call site reading
the success body under the old key, and the fix is to regenerate the client and read the new one.
Declaring `schema.response` (or `@ApiResponse`) still wins over the derivation, and
`OpenApiPlugin({ deriveResponseStatus: false })` restores the assumed `200` for every branded route.

Adopting the decorators also moves several checks from "never" to **startup**. `@HttpCode` takes an
integer in `[200, 599]`; `@Redirect` takes one in `[300, 399]` plus a non-blank target the runtime
will carry as a `Location` header; a header name and value must be ones the runtime accepts and the
same header name may not be declared twice; and one handler may not carry both `@HttpCode` and
`@Redirect`, because both set the status. Each refusal names the controller, the method and the
value. There is nothing to migrate — no released code can trip these — but a `register()` that
suddenly refuses is the decorator you just added, not a regression.

### Stop reading a multipart field named `unknown`

A multipart part whose `Content-Disposition` carries no `name` parameter is now DROPPED, where it
used to be delivered as a real field literally named `unknown` — colliding with any legitimate field
of that name. An EMPTY value in either spelling — `name=""` or `name=` — is still a field, with an
empty name. If you read a form field named `unknown`, you were reading parts no correct client sends
(the platform discards them); read the part's real name now. In exchange, a part your client sends
with the unquoted form — `name=x` rather than `name="x"` — now arrives under its REAL name instead
of `unknown`, and an upload sent with an unquoted `filename=a.txt` now reaches `getUploadedFile()`
instead of arriving as a text field. The full table of accepted spellings is pinned by
`packages/common/test/unit/form/multipart-platform-parity.test.ts`.

### Drop the cast around an injected `MongoClient`

`IMongoClient` (the `DatabasePlugin({ type: 'mongodb' })` injection seam) now admits the real
`mongodb` driver structurally: `connect()` returns `Promise<unknown>` because the driver's
`connect(): Promise<this>` is not assignable to `Promise<void>`. An application that wrote
`new MongoClient(url) as unknown as IMongoClient` to satisfy the option can now assign directly —
and the compile-time fixture `packages/database-plugin/test/types/mongo-seam.assert.ts` fails the
build if the seam drifts from the driver again.

### `inject()` refuses non-plain-object bodies (JavaScript callers)

`app.inject()` used to JSON-stringify whatever body it was handed; it now carries the documented
shapes verbatim (`Uint8Array`, `ArrayBuffer`, `Blob`, `URLSearchParams`, plain object, string) and
REFUSES every other shape with a `TypeError` naming the received type. TypeScript callers are
compile-checked; a JavaScript caller passing an array, `Date`, class instance or number must convert
first — arrays and plain data to a plain object, `Date` to a string or number, binary data to
`Uint8Array`. A byte body now also sets NO default content type, so an injected multipart test
request must pass its own `multipart/form-data; boundary=…` header, exactly as a served request
does.

<!-- version:history -->

### Check any view component you copied from the `0.6.0` docs

`@setu-ts/view-plugin`'s README and `docs/migration-nestjs.md` showed the class-based example with a
PLAIN template literal:

```typescript
// DO NOT USE — a plain template literal is a `string`, so nothing escapes it.
const UserList = (props: { readonly users: readonly string[] }) =>
  `<ul>${props.users.map((user) => `<li>${user}</li>`).join('')}</ul>`;
```

Escaping belongs to the rendering runtime, and a component that is already a `string` is returned
unchanged — so any value reaching it is written to the page verbatim. With a user-supplied name of
`<script>alert(1)</script>` that example emits the script tag, where JSX and hono's `html` tag both
emit `&lt;script&gt;`.

<!-- version:history -->

Nothing in the plugin changed and no version is affected — the engine always behaved this way. What
changed is the documentation. If you copied that shape, switch to either escaping form. The
`@hono/hono` import below is the JSR name earlier releases used; on npm write `hono/html` instead
(see "Import `hono`, not `@hono/hono`" under 0.9.0):

```tsx
// JSX — what `ViewPlugin()` selects with no options.
const UserList = (props: { readonly users: readonly string[] }) => (
  <ul>{props.users.map((user) => <li>{user}</li>)}</ul>
);
```

```typescript
// Or hono's `html` tag, for a project with no JSX toolchain.
import { html } from '@hono/hono/html';

const UserList = (props: { readonly users: readonly string[] }) =>
  html`<ul>${props.users.map((user) => html`<li>${user}</li>`)}</ul>`;
```

`raw()` remains the documented opt-out when you genuinely intend to emit trusted markup.

<!-- version:history -->

## 0.6.0

One change fails `deno check`, and only for a hand-written stand-in. Two change behaviour silently —
they compile, so the compiler will not point at them: check whether you upload files without a
`filename`, and whether anything reads a `415` response body.

### Check uploads posted without a `filename`

`@setu-ts/storage-plugin`'s `createUploadMiddleware` now delivers only the parts that declared a
`filename`, because it reads the request through M94b's shared form accessor and a part with no
`filename` is a plain form value in the web standard's terms. It used to report such a part as an
`UploadedFile` whose `filename` fell back to the field name.

**A browser file input always sends a `filename`, even an empty one for an empty input, so ordinary
uploads are unaffected** — and `filename=""` still arrives as a file. What changes is a non-browser
client (a hand-built `curl -F`, an SDK, a test fixture) posting a plain value under the upload field
name: `getUploadedFile(ctx)` now returns `undefined` for it, with no error and no log line.

Two ways forward, depending on what the part actually is:

```typescript
// It is a file: have the client declare a filename on the part.
//   Content-Disposition: form-data; name="file"; filename="report.csv"

// It is a plain field: read it as one, which is now possible on any request.
const form = await ctx.request.formData!();
const note = form.get('note'); // string | FormFile | undefined
if (typeof note === 'string') { /* … */ }
```

Relatedly, a `multipart/form-data` content-type carrying no `boundary=` now passes through the
upload middleware unparsed instead of being answered `400`: it cannot be parsed as a form at all, so
the shared classifier treats it as not-a-form. A handler that calls `formData()` on such a request
gets a `415`.

### A `415` response body's title changed under the Problem Details formats

`@setu-ts/exceptions` had no `STATUS_TITLES` row for `415`, so a `415` served through
`errorHandler({ format: 'rfc9457' })` (or `'rfc7807'`) carried `"title": "Error"`. It now carries
`"title": "Unsupported Media Type"`, matching what the same error already reported as `"message"`
under the `'default'` format. No action is needed unless something asserts or branches on that
string — a contract test with a recorded fixture, or a client mapping titles to messages.

### Add `unregister` to a hand-written `IKernelApplication`

`@setu-ts/kernel`'s `IKernelApplication` gained a required `unregister(name: string): boolean`,
which removes every pending plugin carrying that name before `start()` and throws once startup has
begun, plus a required `hasPlugin(name: string): boolean` — a pure read reporting whether such a
plugin is pending. It exists because overriding a capability is a _post-hoc_ substitution: by the
time an override replaces a service, the real plugin's `register()` has already run, so an eager
side effect inside it — `DatabasePlugin` calls `adapter.connect()` there — has already happened.
Only removing the plugin prevents that.

`createApplication` and all three starters return an implementation, so callers are unaffected. If
you wrote your own stand-in:

```typescript
// TS2741 Property 'unregister' is missing in type '…' but required in type 'IKernelApplication'.
const app: IKernelApplication = {
  // …router, middleware, services, register, start, stop, fetch, inject…
  unregister: (_name) => false, // see the note below
  hasPlugin: (_name) => false,
};
```

`false` is correct for a stand-in that holds no plugins of its own — there is never one to remove.
It is NOT a complete implementation of the contract: a stand-in that can be started must also throw
once startup has begun, since a plugin that already registered cannot be un-run.

The intended caller is `@setu-ts/testing`:

```typescript
import { createTestApp, overrideCapability } from '@setu-ts/testing';
import { CAPABILITIES } from '@setu-ts/common';
import { createApp } from '../setu.config.ts';

const app = await createTestApp({
  app: createApp(), // the composition production uses
  without: ['database'], // never connects
  overrides: [overrideCapability(CAPABILITIES.MAIL, fakeMailer)],
});
```

Nothing about existing tests changes: `createTestApp({ plugins: [...] })` behaves exactly as it did.

<!-- version:history -->

## 0.5.0

<!-- version:history -->

0.5.0 is a breaking release across several packages. Two changes fail `deno check`; the rest change
a status code, a response body, a Redis key, a consumer-group name or a CLI exit code, and are
listed here because each one can pass a type-checker and fail in production.

### Add `ping()` to an injected `IRedisClient`

`@setu-ts/cache-plugin`'s Redis store gained a reachability probe, so `IRedisClient` gained a
required `ping(): Promise<string>` member. If you pass your own client — the commonest case being a
test double — supply it:

```typescript
// TS2741 Property 'ping' is missing in type '…' but required in type 'IRedisClient'.
const client: IRedisClient = {
  // …get, set, del, exists, scan, quit…
  ping: () => Promise.resolve('PONG'),
};
```

`ioredis` already has it, so an application passing a real client needs no change. The probe treats
a rejection as unreachability rather than an error, so a double that rejects reports
`reachable: false` on `/health` and nothing else.

### Add `rotate` and `revokeFamily` to a custom `RefreshTokenStore`

`@setu-ts/auth-plugin` now revokes a whole credential family when a refresh token is replayed or a
session is logged out, which a store must implement:

```typescript
class MyStore implements RefreshTokenStore {
  // …existing members…

  /**
   * Must be ATOMIC: two concurrent refreshes of one token may not both succeed.
   * `rotated` says whether the presented token was live when `successor` was
   * stored — the loser of a race gets `{ record, rotated: false }`, which the
   * service reads as a replay.
   */
  async rotate(
    jti: string,
    successor: RefreshTokenRecord,
  ): Promise<IRefreshTokenRotation> {/* … */}

  /** Revokes the token and every descendant, and RETURNS what it revoked. */
  async revokeFamily(jti: string): Promise<readonly RefreshTokenRecord[]> {/* … */}
}
```

`revokeFamily` returns the records rather than `void` because their `accessTokenJti` values are what
the service revokes alongside them. Your records must also persist the optional lineage fields on
`RefreshTokenRecord` (`familyId`, `accessTokenJti`, `accessTokenExpiresAt`), or `revokeFamily` has
no chain to walk and a replayed token revokes only itself. `MemoryRefreshTokenStore` implements both
and is the in-repo reference.

Policy refusals also stopped disclosing the required role or permission: a `403` now reads
`Insufficient privileges`. Update tests asserting the old detail.

### Errors that were `500` now carry their real status

Every condition below is one a caller caused, or one a caller can retry, and all of them were
reaching clients as a masked `500`. They now answer honestly. Nothing about **your** code has to
change for these to be correct — but a `catch` or a test matching `500` will stop matching:

| Condition                                                              | Was | Now   |
| ---------------------------------------------------------------------- | --- | ----- |
| A malformed JSON request body (`IRequest.json()`)                      | 500 | `400` |
| A backend serialization conflict (`SerializationConflictError`)        | 500 | `409` |
| A transiently unreachable database (`DatabaseUnavailableError`)        | 500 | `503` |
| Bulkhead full / circuit open (`BulkheadFullError`, `CircuitOpenError`) | 500 | `503` |
| A resilience timeout (`TimeoutError`)                                  | 500 | `504` |
| A write to a read-only secret provider (`ReadOnlySecretProviderError`) | 500 | `501` |
| Memory-adapter raw SQL and `migrate()`                                 | 500 | `501` |

`instanceof SerializationConflictError` is the retry signal for optimistic concurrency, which the
masked `500` made unusable. None of these carries `Retry-After`.

One is also a call-shape change: `DatabaseService.query()` on the memory adapter used to throw
**synchronously** from a method typed `Promise`, so a caller using `.catch()` never saw it. It
rejects now. A synchronous `try`/`catch` around an un-awaited `query()` no longer catches — `await`
it, or use `.catch()`.

### The rate limiter's `429` body and Redis keys both change

`@setu-ts/auth-plugin`'s `rateLimitMiddleware` wrote its own `{ error, message }` body, ignoring
`errorHandler`'s configured format. It now answers in that format like every other refusal, so a
client reading `body.message` should read `body.detail` (or `body.details.detail` under
`format: 'default'`). The `Retry-After` and `RateLimit-*` headers are unchanged.

It also stopped refusing the operational probes. `exclude` now defaults to `/live`, `/ready`,
`/health`, `/metrics`, `/openapi.json` and `/docs` — an exhausted limiter used to answer `/live`
with `429`, which a kubelet reads as a failed liveness probe and restarts a container whose only
fault was load. A caller list **replaces** the defaults, so spread
`DEFAULT_RATE_LIMIT_EXCLUDED_PATHS` to extend them, or pass `exclude: []` for the previous
behaviour.

Finally, `RedisRateLimitStore` now namespaces its keys under `DEFAULT_RATE_LIMIT_KEY_PREFIX`
(`'setu:ratelimit:'`). Two applications sharing one managed Redis were previously counting against
each other's budget. In-flight counters under the old keys are orphaned but TTL-bounded, so the
blast radius is one window; pass `keyPrefix: ''` for the previous keys byte for byte.

### Kafka's shared `messaging-consumers` group is derived per topic

A subscription with no `queue` used to join one shared `messaging-consumers` group. Members of a
Kafka consumer group must subscribe the same topics, so an application subscribing two topics ended
with empty assignments and **no delivery at all**. The group is now `<defaultQueue>:<topic>`. If you
have tooling, dashboards or ACLs keyed on the literal `messaging-consumers`, repoint them at the
derived names. A caller-supplied `queue` still names the group itself and is unaffected.

### `CAPABILITIES.LOGGER` resolves to a wrapper

The registered `ILogger` is now a trace-enriching decorator around your configured transport, so
`logger instanceof ConsoleLogger` no longer holds. Every `ILogger` method behaves identically and
`level` passes through. Branch on behaviour or on your own configuration instead — `ILogger` is the
contract and the concrete class never was.

### The `setu` CLI refuses unknown flags, and bare `setu generate` exits 0

`setu` collected every flag and positional and consulted neither, so `setu new app --templat rest`
scaffolded the **minimal** project and reported success. Unknown flags and extra positionals now
exit `2` with nothing written. In the other direction, bare `setu generate` now exits `0` and lists
the schematics, where it printed the same guidance and exited `2`. A script branching on either exit
code needs updating; a script passing a stray flag was already misbehaving silently.

### Health indicators run concurrently under `indicatorTimeoutMs`

`/health` used to await each selected indicator in registration order, so a 2-second outage across
six dependency indicators held the endpoint for 12+ seconds and one never-settling indicator held it
forever. Indicators now run concurrently under `HealthPluginOptions.indicatorTimeoutMs` (default
5,000). Report shape and key order are unchanged; a timeout records
`{ status: 'down', data: { reason: 'timeout' } }`. If a test asserted wall-clock interleaving
between two indicators, assert on the report instead.

<!-- version:history -->

## 0.2.0

### Add `findPage` to a hand-written `IRepository`

<!-- version:history -->

`IRepository` gained a **required** `findPage(options: PageOptions): Promise<Page<Entity>>` member
in 0.2.0 (keyset cursor pagination). The `IDataSource.findPage?` the CHANGELOG's Added entry
describes is optional — a different type. If you implement `IRepository` by hand rather than
extending `BaseRepository` — the commonest case being a test double — you must now supply it:

<!-- version:history -->

```typescript
// Before — compiles until 0.2.0, then:
// TS2741 Property 'findPage' is missing in type '…' but required in type 'IRepository<UserRow, string>'.
class UserRepo implements IRepository<UserRow, string> {
  // …findById, findAll, findOne, create, update, delete, exists, count…
}

// After — the member is required on the interface.
class UserRepo implements IRepository<UserRow, string> {
  // …
  async findPage(options: PageOptions): Promise<Page<UserRow>> {
    // `nextCursor` is non-null IF AND ONLY IF the page is non-terminal, and is
    // never derived from `rows.length`: a page that returns exactly `limit`
    // rows may still be the last one. The row-based mechanism is to fetch one
    // more row than asked for and let the extra row be the signal.
    const limit = options.limit ?? 50;
    const rows = await this.load({ ...options, limit: limit + 1 });
    return rows.length > limit
      ? { rows: rows.slice(0, limit), nextCursor: this.cursorAfter(rows[limit - 1]) }
      : { rows, nextCursor: null };
  }
}
```

`load` and `cursorAfter` above stand for your own storage and sort key — the block is a **sketch of
the member**, not a file that compiles on its own, which is also why the class body is elided. For
one that does compile, and is type-checked and tested on every run, the in-repo reference
implementation is
[`repository-implementor.ts`](../packages/database-plugin/test/fixtures/repository-implementor.ts),
a hand-written `IRepository` that doubles as a compile-time tripwire: adding a required member to
the interface without updating it fails `deno check`.

<!-- version:history -->

## 0.1.0-alpha.10

### Remove `experimentalDecorators` from your own manifest

The decorator surface moved to TC39 standard decorators and the legacy form was removed. The
framework removed the option from all of **its own** declaration sites — that part is done for you.
What the release entry does not do for you: a project scaffolded by an earlier CLI still carries
`"compilerOptions": { "experimentalDecorators": true }` in its own `deno.json` (or the equivalent in
a generated Node `tsconfig.json`), and a migrated project that keeps it compiles its decorators
under the **legacy** semantics and fails `deno check` with `TS1238`/`TS1241` on every decorated
member.

The errors point at the decorators, not the option, which is exactly why this step needs to be
written down:

```text
TS1238  Unable to resolve signature of class decorator when called as an expression.
        The runtime will invoke the decorator with 1 arguments, but the decorator expects 2.
TS1241  Unable to resolve signature of method decorator when called as an expression.
```

Remove **that one key** from your project's manifest. Leave the rest of your `compilerOptions`
alone: Deno applies its own defaults to every option you do not specify, so declaring one option
does not disturb the others (measured on Deno 2.9.6 — a manifest declaring only
`experimentalDecorators` still type-checks under `strict`). If `experimentalDecorators` was the only
option you had, the whole `compilerOptions` object can go.

<!-- version:history -->

## 0.1.0-alpha.8

### Add `findOne` to a hand-written `IRepository`

The same class of change as `findPage` above, two releases earlier: `IRepository` gained a required
`findOne` member. A class implementing `IRepository` without extending `BaseRepository` must now
implement `findOne`.
