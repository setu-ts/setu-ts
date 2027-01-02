# Upgrading Setu-TS

The CHANGELOG answers "what changed in the framework"; this guide answers "what must I change in
**my** project". A release that demands reader action adds an entry here, version by version — that
is a release step, not a memory exercise.

Each heading names the release that **shipped** the change, so an upgrade spanning several releases
is the union of every section between the version you are on and the one you are moving to.

`## Unreleased` holds entries written as their milestone landed, which is where the knowledge is;
cutting a release renames that heading to the version and is a rename, not a recall.

## Unreleased

Services registered under a standard capability token must implement its whole interface.

### Use `createApplicationRunner` in an existing Worker (optional)

Add `@setu-ts/cloudflare-plugin` at the same version as your other Setu packages. Move anything you
added to `boot()` after `app.start()`, such as `queue.process(...)`, into a plugin in
`setu.config.ts`. Then, in `src/index.ts`, replace the cache and boot functions with this import and
declaration:

```typescript
import { createApplicationRunner } from '@setu-ts/cloudflare-plugin';

const withApplication = createApplicationRunner((env) => createApp(env, waitUntil), waitUntil);
```

Keep handler exports that already call `withApplication`. In an older entry, run each handler's body
through `withApplication(env, async (app) => …)`. For full-stack, keep passing
`undefined, { serverBuild }` after `waitUntil`. Remove the unused `IKernelApplication` import.

### Handle outbound failures from `sdk` and `discoveryFetch()`

With `errorHandler()`, a route that lets these errors pass now answers 503 when a connection could
not be made and 504 when the SDK deadline elapsed or the connection was lost after sending. Routes
that depend on a different response should catch the error and return their chosen status.

### Configure rotation for `SessionPlugin`

Apps using a managed session secret now get an ordered comma-separated list. Each key must be at
least 32 characters; spaces around it are removed. The first key signs new sessions and all keys can
verify them. To keep a comma or an outer space as part of a single key, pass the literal through the
explicit `secret` option. In an existing full-stack scaffold, remove the
`secret: config.getOrThrow<string>('SESSION_SECRET')` line from `setu.config.ts` so the plugin can
resolve and split the named secret.

### Clear fields with `null` in `database-plugin`

Apps updating MongoDB or memory records should use `null` to clear a field. An `undefined` field in
an update now leaves the stored value alone, including in a versioned update.

### Give each module provider in `decorator-plugin` its own token

Apps listing separate factories, or a class and a factory, under the same token now fail to start.
Give each entry its own token, or share the same provider entry across modules.

### Quote env values that contain a hash (`parseEnv`)

**Who:** anyone with an unquoted `#` in a value of a `.env` file or of `k8s/secrets/<member>/.env`.

Put the value in quotes: `DB_PASSWORD="abc#def"`. Then run `setu workspace deploy` again, which
names the values a `#` shortens. An app reading its own `.env` does not warn.

### Pass printable `contentType` values to `storage-plugin`

Apps supplying upload content types now get 400 for characters outside printable ASCII or spaces at
either end. Clean and validate the value before passing it to `put`, `putStream` or a signed upload.
The same rule applies to Workers R2 storage.

### Check the repository names `setu.W013` names

**Who:** Projects whose CI runs `setu check --strict` (`@setu-ts/cli`'s `setu check`).

- `setu check` reports `setu.W013` when a `getRepository('<name>')` call names no entry of the
  application's Drizzle table map. Correct the spelling, or export the table the name stands for
  from `src/database/schema.ts`, add it under that name when you wrote the table map by hand, and
  run `db:generate` and `db:migrate`.
- When the call is deliberate, silence it in `.setu-ts/check.json`. It stops a build only under
  `setu check --strict`; the generated `check` script does not pass that flag.

See the [changelog](../CHANGELOG.md).

### Use `windowMs` and `timeoutMs` in policies

**Who:** Apps with resilience or SDK policies.

- Rename breaker `timeout` and `resetTimeout` to `windowMs` and `resetTimeoutMs`, retry `delay` and
  `maxDelay` to `delayMs` and `maxDelayMs`, and resilience wrap or policy `timeout` to `timeoutMs`.
  See the [changelog](../CHANGELOG.md).

### Use `delayMs`, `defaultTtlSeconds` and `transactionTimeoutMs`

**Who:** Apps configuring scheduler retries, cache stores or database transaction timeouts.

- Rename scheduler retry `delay` to `delayMs`, cache `defaultTtl` to `defaultTtlSeconds` and
  database `transactionTimeout` to `transactionTimeoutMs`. See the [changelog](../CHANGELOG.md).

### Use `isRealPathContained`

**Who:** Apps importing the real-path containment helper from `@setu-ts/common`.

- Import and call `isRealPathContained` in place of `assertRealPathContained`. See the
  [changelog](../CHANGELOG.md).

### Configure queue adapters through `QueuePlugin` and other plugin factories

**Who:** Apps importing a name that the changelog lists as no longer exported.

- Use the plugin factory and its documented options to configure adapters and clients, and the
  public service API to run operations. See the [changelog](../CHANGELOG.md).
- Replace `fullJitterDelay(attempt, initialMs, maxMs)` with `retryDelayFor` from
  `@setu-ts/common/retry-delay`. It counts attempts from 1:
  `retryDelayFor({ delayMs: initialMs, maxDelayMs: maxMs, backoff: 'exponential' }, attempt + 1)`.
- The other names have no replacement.

### Remove the `setRpcHandler` interceptor

**Who:** Custom runtime adapters and gRPC integrations using the old interceptor.

- Remove the adapter hook and let the kernel dispatch gRPC. Code calling `createFetchHandler`
  directly can use `GrpcService.claims` and `handleRequest`. Delete catches for
  `GrpcUnavailableError`, which was never thrown. See the [changelog](../CHANGELOG.md).

### Replace `DataSource` and other deprecated names

**Who:** Apps importing these deprecated types or calling the old adapter method.

- Use `IS3Backend`, `IDataSource`, `createDataSource` and `TraceHeaderSource`. Delete catches for
  `MessagingNotSupportedError`. See the [changelog](../CHANGELOG.md).

### Use `rfc9457` for errors

**Who:** Apps configuring the removed Problem Details format.

- Change `rfc7807` to `rfc9457` and `rfc7807Formatter` to `rfc9457Formatter`. Update clients that
  expect a status-derived `type` to accept `about:blank`. See the [changelog](../CHANGELOG.md).

### Check `DecoratorPlugin` classes that extend a decorated class

**Who:** Apps with `DecoratorPlugin` whose controllers, services or ingress classes extend another
decorated class.

- Remove a guard, interceptor or middleware from the subclass when the base class has the same one;
  it would run twice.
- When both classes are listed, override each inherited `@RouteName` method and give it its own
  name.
- Move HTTP guards off a base class that ingress-only classes extend, unless the base is a listed
  controller with routes; the start is refused.
- Put `@Inject()` on a subclass whose own constructor takes no arguments when the base class has an
  `@Inject` list.
- Keep `@Controller` on every class that `autoDiscover` should find.

### Correct the classes listed in `DecoratorPlugin`

**Who:** Apps whose start is now refused.

- **Two classes with one token** (without `DiPlugin`, only when one is a service): give one its own
  `@Injectable({ token })`. The default token is the class name.
- **A listed class or a `@Module` provider with `scope: 'scoped'`:** register `DiPlugin` before
  `DecoratorPlugin`, or remove the scope.
- **An `@Inject` list that is missing or shorter than the constructor:** name a token for each
  required argument, or give the argument a default value.

### Answer bytes and streams through `ctx.response`

**Who:** Decorated controllers that return a web `Response`, bytes, a `Blob` or a `ReadableStream`.

```typescript
// Before
@Get('/report')
report() { return new Response(bytes); }
// After
@Get('/report')
@Params(Ctx())
report(ctx: IRequestContext) { return ctx.response.send(bytes); }
```

For a stream, return `ctx.response.stream(body)`.

### Handle a missing `ctx.query` value

**Who:** Code that reads `ctx.query`, and controllers that use `Query('name')`, `Header('name')` or
`Cookie('name')`.

```typescript
// Before
@Params(Query('page'))
list(page: string) { … }
// After
@Params(Query('page'))
list(page = '1') { … }
```

On a validated route, name the schema's type: `Query<number>('page')`.

### Check `onStopping`, `onShutdown` and `onClose` hooks

**Who:** Apps and plugins that register these hooks.

- Hooks now also run after a start that failed. Register a hook that needs the finished start inside
  `onBootstrap`.
- `onClose` hooks run newest first. Close a resource in the plugin that opens it, and list that
  plugin in `dependencies` of the plugins that use it.

### Answer every request and await `next()`

**Who:** Apps with a handler or middleware that can finish without calling a response method, or
that pass a computed status.

- Await or return `next()` in every middleware.
- For an empty answer, call `ctx.response.send()`.
- Pass `status()` and `redirect()` a whole number from 200 to 599.
- Catch the error when a global middleware or request hook passes `ctx.request.path` to
  `decodeURIComponent`: paths with a malformed escape reach it now.

### Declare every 2xx status sent with `json()`

**Who:** Apps with routes that declare response schemas.

- Add each 2xx status that the handler sends with `json()` to `schema.response`. A description
  without a schema is enough, but then the body is sent as it is.
- Call `status(201)` before `json()`; the body is checked at the status that is set at that moment.

### Expect encoded paths from `urlFor()`

**Who:** Apps whose route patterns hold spaces or non-ASCII text, such as `/café`.

- Use the path `urlFor()` returns as it is; don't encode it again.
- Remove the encoded copy, `/caf%C3%A9`, if you registered both.

### Set the content type you want before `json()`

**Who:** Apps that set a `content-type` before `json()`, `text()` or `html()`.

- Remove the header, or correct it: it is sent now, where the method's own type replaced it before.

### Raise `hookTimeoutMs` for slow shutdown hooks

**Who:** Apps with a stopping, shutdown or close hook that can take longer than 30 seconds, such as
a plugin's `drainTimeoutMs` or a `selfRegistration.drainDelayMs` above that.

- A hook that takes longer is no longer waited for: the next hooks run, and `stop()` rejects.
- Pass `app.start({ hookTimeoutMs })` with a higher number of milliseconds, or `0` for no limit.

### Set caching headers for errors in `respond`

**Who:** Apps that set `cache-control`, `etag` or another header about the body before an error is
answered, and want it on the error.

- Set the header in the `respond` hook of `errorHandler`. A `cache-control` with `no-store` stays on
  the error without a change, and one with `private` becomes plain `private`.

### Check middleware that runs around `cors` and `ipSecurity`

**Who:** applications that register `HttpSecurityPlugin` with `cors` or `ipSecurity`.

- Middleware of your own from 39 to 125 now runs after both and sees the resolved client address. At
  36 to 38 it can run between the two. Give it a priority below 35 to keep it before both.
- A `cors.origin` function can no longer read the tenant or the locale. Decide from the origin
  itself.
- An answered preflight no longer appears in the request log.

### Write `cors.origin` and `csrf.trustedOrigins` as a browser sends them

**Who:** applications that list origins for `HttpSecurityPlugin`.

```typescript
// Before
const before = ['https://App.example.com:443/'];
// After: lower case, no default port, no final slash
const after = ['https://app.example.com'];
```

### Return `none()` from a tenant resolver instead of throwing

**Who:** applications with their own `ITenantResolver` or `jwt.decode` for `MultiTenancyPlugin`.

- Return `none()` when the request names no tenant. A throw now answers `503`.
- Return `null` from `jwt.decode` for a token it cannot read.

### Expect decoded ids from the `path` tenant resolver

**Who:** applications that use `resolver: 'path'` with ids that hold encoded characters.

`/acme%20west` now names the tenant `acme west`, not `acme%20west`. If you stored the encoded form
as the tenant id, store the decoded one.

### Correct `tenants` ids and header names that cannot work

**Who:** applications with one schema per tenant and a fixed `tenants` list, or with their own
`header.name` or `jwt.headerName`.

- With one schema per tenant, use ids that can name a schema: `big_corp`, not `big-corp`.
- Use header names without spaces or `:`.

### Send `Origin` with cross-site requests that `csrf` checks

**Who:** applications called by a client that sends `Sec-Fetch-Site: cross-site` itself.

Browsers send `Origin` here and need no change. Another client must send an `Origin` listed in
`csrf.trustedOrigins`, or leave `Sec-Fetch-Site` out.

### Choose `onUnknownOutcome` for `idempotent()` routes

**Who:** applications whose `idempotent()` routes call a database, a broker, a mail server or
another service.

When the handler throws an error that is answered with `504`, such as a call that timed out, a
repeat of the key now gets the same `504` and the handler does not run again. A read that timed out
counts too.

- In the client, check whether the work was saved. If not, send the request with a new key.
- For a handler that only reads or is safe to run twice, keep the former behaviour:

```typescript
idempotent({ onUnknownOutcome: 'release' });
```

### Pass `idempotent()` a `redaction` policy with `fields`

**Who:** applications that pass `redaction` to `idempotent()`.

Pass a policy with `fields`, or a redaction service. `{}` and `[]` now throw when `idempotent()` is
called.

### Correct `SessionPlugin` cookie settings that cannot work

**Who:** applications that set `cookie`, `maxAge` or `csrf.headerName` on `SessionPlugin`.

- Use a cookie name without spaces, `;`, `=` or accents, and a plain domain and path.
- Give a `__Host-` name `secure`, the path `/` and no domain. Give a `__Secure-` name `secure`.
- Use a header name without spaces or `:` for `csrf.headerName`.

### Keep `keySet.minRefreshIntervalMs` within `maxStaleMs`

**Who:** applications that set `keySet` on an `AuthPlugin` issuer.

Set `minRefreshIntervalMs` to at most `maxStaleMs`. Its default is 60 seconds, so set it too when
`maxStaleMs` is shorter than that.

### Set `timeoutMs` for calls that take longer than 30 seconds

**Who:** Apps whose SDK client calls an API that needs more than 30 seconds to begin its answer.

Such a call now fails with a `DOMException` named `TimeoutError`, or is retried where the client
retries. Set `timeoutMs` on the client or on the request, or `0` for no limit.

### Keep the path of `baseUrl` out of request paths

**Who:** Apps whose SDK `baseUrl` has a path and no final `/`, and apps that pass a `Date` in
`query`.

- With `https://api.example.com/v1`, `users` went to `/users`. It goes to `/v1/users` now. Remove
  the path from `baseUrl`, or from the request paths that repeat it.
- A `Date` arrives as `2026-01-02T03:04:05.000Z`. Read that form on the server.

### Call the final address with `createApiKeyAuthInterceptor`

**Who:** Apps that send an API key through the SDK to an address that redirects.

A redirect to another origin, and any redirect in a browser, now throws an `HttpClientError`. Set
`baseUrl` to the address the API answers on.

### Retry without an error from `responseInterceptors`

**Who:** Apps with `retry` and an entry in `responseInterceptors` that throws to have the call sent
again.

Call `request` again in the application instead. Failed statuses and connections are still retried.

### Reopen `createSseClient` and `createRealtimeClient` after a refusal

**Who:** Apps that rely on a realtime client to connect again after the server refused it.

- The SSE client stops after a `204`, a `4xx` other than `408` and `429`, or an answer that is not
  an event stream. The WebSocket client stops after close code `1008`.
- `onError` gets the reason and the state becomes `closed`. Create a new client to connect again.
- For a token that expires, pass a function: `headers` for SSE, `url` for WebSocket. It runs before
  every connection.

### Regenerate a client made with `setu client`

**Who:** Apps with a client from `setu client` or `generateOpenApiClient`.

- Run `setu client`, or your own generation script, and compile.
- `data` typed `void` may now be `unknown`. Document the answer, or check the value.
- Pass path arguments that are not empty, `.` or `..`; the method throws a `TypeError` for them.
- For an `OpenApiCodegenError`, change the parameter it names. The SDK README lists what is refused.

### Compare the document of `OpenApiPlugin`

**Who:** Apps whose OpenAPI document is stored, compared or used to generate code.

- The derived id of `GET /files/*` is `get-files-by-wildcard`. Declare an `operationId` to choose
  it.
- `GET /users/:id` and `POST /users/:userId` share `/users/{id}`. Use one name to avoid the warning.
- With `errorSchema`, a declared error schema is under `application/problem+json` as well as
  `application/json`, and an error without a schema has the Problem Details body. Write
  `content: {}` for an error without a body.

### Expect `400` from `validationError()`

**Who:** Apps that call `validationError()`, or create an `HttpError` with a status below 400 or
above 599.

- Change clients and tests that wait for `422`, or throw `new HttpError(422, message, { errors })`;
  with `rfc9457` its `type` is then `about:blank`.
- In GraphQL, a resolver's error has the code `BAD_REQUEST`, not `BAD_USER_INPUT`.
- `new HttpError(302, …)` throws a `RangeError`. Answer with `ctx.response` instead.
- `respondWithError` with a status below 400 answers `500` when `errorHandler` is registered.

### Set `maxErrors` to list more than 100 errors

**Who:** Apps whose clients read more than 100 errors from one answer, and tests that compare whole
errors.

- Set `ValidationPlugin({ maxErrors: 500 })`, for example.
- Add `location` to the errors your tests compare: `body`, `query`, `params`, `headers` or
  `cookies`.

### Handle lists and empty requests in `validateQuery` and `validateBody`

**Who:** Routes with a query field such as `z.union([z.string(), z.array(z.string())])`, or an
optional body.

- Handle the list for a repeated name, or declare the field as `z.string()` to get the last value.
- `z.object(…).optional()` answered `415` to a request without a body. Remove `.optional()` to keep
  that.

### Give `MailPlugin` the options of its provider

**Who:** apps that register `MailPlugin`.

- Remove the options that belong to another provider, such as `region` for SMTP. They were ignored.
- Make sure `options.host` and `options.apiKey` have a value: an empty variable now stops the start.
- With `transport`, leave out `host`, `port`, `auth` and the time limits: the transport has its own.
- Write `provider` as a literal, or choose between whole option objects. A `provider` that is any of
  several names no longer compiles.

### Give `to`, `cc` and `bcc` one address per list entry

**Who:** apps that send mail, and mail sent through `notification-plugin`.

```typescript
// Before
{ to: 'ada@example.com, lin@example.com' }
// After
{ to: ['ada@example.com', 'Lin Lee <lin@example.com>'] }
```

- Pass a name as `Name <address>`; put it in double quotes when it contains a comma or a similar
  sign.
- Check text a user typed with `parseMailAddress` from `@setu-ts/common`: it returns `undefined` for
  anything but one address.

### Encrypt SMTP logins, or turn `requireTls` off

**Who:** apps that use `provider: 'smtp'` with `auth`.

- Nothing changes when the server offers STARTTLS or listens on port 465.
- For a server with its own certificate authority, pass the certificate as `tls: { ca }`.
- For a server without encryption, set `requireTls: false`. The login then travels unencrypted.
- A `transport` you pass in decides this itself.

### Raise `socketTimeoutMs` for a slow SMTP server

**Who:** apps whose SMTP server answers slowly.

Set `connectionTimeoutMs`, `greetingTimeoutMs` or `socketTimeoutMs` to the time it needs.

### Write local storage keys such as `a//b` without the empty part

**Who:** apps with `provider: 'local'`.

Remove the empty parts from the keys you pass. The files stay where they are: `a//b` was always
stored as `a/b`, so use `a/b` to read it.

### Name only configured channels in `send()`

**Who:** apps that call `send()` with channel names (`@setu-ts/notification-plugin`).

Remove every name that has no configured channel, or call `sendSettled()`, which still sends on the
others. `send()` now rejects before any channel is called.

### Use plain ASCII in storage `metadata`

**Who:** apps that pass `metadata` to `put` or `putStream`.

Use letters, digits, `-` and `_` in names, and printable ASCII in values. Encode other text
yourself, for example with `encodeURIComponent`. On Azure, a name is letters, digits and `_`, and
does not start with a digit.

### Handle `undefined` from `getUploadedFile`

**Who:** apps that use `createUploadMiddleware`.

Answer the request yourself when `getUploadedFile(ctx)` returns `undefined`. It returned an empty
file without a name when the form's file field was left empty.

### Keep `/ready` watching storage if you rely on it

**Who:** apps that take a replica out of service when storage is down.

Add `HealthPlugin({ readiness: { include: ['storage'] } })`.

### Set `cacheControl` for hashed files

**Who:** apps that serve build output with `StaticPlugin`.

A name with a hash in it was cached for a year. Say which files may be:

```typescript
StaticPlugin({
  root: './dist/assets',
  urlPrefix: '/assets',
  cacheControl: 'public, max-age=31536000, immutable',
});
```

Use it only for a folder whose file names change with their content. The React Router build folder
keeps its long cache without a change.

### Ask for `/docs/`, not `/docs`, or follow the redirect

**Who:** clients and tests that ask for a folder without its closing slash.

Follow the redirect, or ask for `/docs/` in place of `/docs`.

### Prepare for the scrypt hashes of `PasswordHasher`

**Who:** applications that use `PasswordHasher` (`auth-plugin`).

- Keep `algorithm: 'pbkdf2'` until every instance runs the new version: a 0.14.1 instance answers
  `500` to a sign-in with a scrypt hash.
- Make the column that stores the hash at least 100 characters wide; a scrypt hash takes 83.
- On Cloudflare Workers, set the `nodejs_compat` flag.
- To keep writing PBKDF2 hashes, pass `algorithm: 'pbkdf2'`, on Workers with `iterations: 100_000`.
  `iterations` is refused without `algorithm`.
- To replace older hashes at sign-in, check `hasher.needsRehash(stored)` after `verify`.

### Set `graphiql` and `introspection` where production needs them

**Who:** applications whose clients or tools read the schema with `NODE_ENV=production`
(`graphql-plugin`).

Pass `introspection: true`, and `graphiql: true` for the page, to `GraphqlPlugin`.

### Expect `BAD_USER_INPUT` with status 400 for refused GraphQL values

**Who:** clients that send `Accept: application/graphql-response+json` (`graphql-plugin`).

A variable or argument of the wrong type now answers `400` with the code `BAD_USER_INPUT`, as a
validation error does. Read `errors` on that status too. With `application/json` it stays `200`.

### Catch errors inside `onOpen` to keep a connection open

**Who:** `WebSocketPlugin` applications whose `onOpen` can throw or reject (`websocket-plugin`).

A failed `onOpen` now closes the connection with `1011`, after `onError` or the log line. Where the
connection should stay open, catch the error inside `onOpen`.

### Set `heartbeatPayload` for clients that expect the text `ping`

**Who:** applications with `heartbeatMs` on Node, Bun or Deno (`websocket-plugin`).

The heartbeat is a protocol ping now, which browsers answer by themselves. Set
`heartbeatPayload: 'ping'` where a client:

- waits for that text to know that the server is alive, or
- sends the text `ping` by itself, which otherwise reaches `onMessage`.

On Deno, the first upgrade now prints Deno's `request.signal` notice. To silence it, start Deno with
`--unstable-no-legacy-abort`. A project made by a recent CLI has the setting in its root
`deno.json`: `"unstable": ["no-legacy-abort"]`.

### Set `maxBufferedBytes` for clients that fall far behind

**Who:** applications that send more than 16 MiB in one message or at once, or that send to slow
clients (`websocket-plugin`).

A connection with more than 16 MiB of unsent data closes with `1013`. Raise `maxBufferedBytes`, turn
it off with `0`, or check `conn.bufferedAmount` before you send.

### Add `close` and `members` to your own `SseChannel`

**Who:** own `ISseService` classes and test doubles (`common`).

- `close()` ends the streams of the channel's members.
- `members()` returns the open members as a new array.

### Add `close` and `members` to your own `WebSocketRoom`

**Who:** own `IWebSocketService` classes and test doubles (`common`).

- `close(code, reason)` closes the room's connections.
- `members()` returns the open members as a new array.

### Move path parameters such as `/ws/:id` to the query

**Who:** applications that register a path such as `/ws/:id` (`websocket-plugin`).

Such a route never matched `/ws/42`, and registering it now throws a `TypeError`. Register `/ws`,
connect to `/ws?id=42`, and read `query.id` in `onOpen`.

### Check the text of a 4xx `HttpError` in event handlers

**Who:** applications with named WebSocket events (`websocket-plugin`).

The reply to an event now carries the message and `details` of a 4xx `HttpError`, as an HTTP
response does. Keep internal text out of both.

### Name the tools that need a transaction (`transactionalTools`)

**Who:** apps with `AgentRunsPlugin` whose tools read `call.unitOfWork`.

- Add `transactionalTools: ['refund']` to the run definition, with the tools that write through
  `call.unitOfWork`. Those writes commit together with the tool's result, as before.
- Another tool runs without a transaction and can run again after a crash, a stop or a timeout, with
  the same `call.idempotencyKey`. Pass that key to the service it calls.
- With no named tool you can remove `IdempotencyPlugin`, unless something else uses it.

### Expect a tool's own `needsApproval` to stop the run

**Who:** apps with `AgentRunsPlugin` and a tool that sets `needsApproval`.

The run now waits for a decision through `decide()`. Remove `needsApproval` from a tool that should
run without one, or give the tool an entry in `approval.tools`, which decides first.

### Describe dates as text in a tool's `inputSchema`

**Who:** apps with `AgentRunsPlugin` and a tool whose `inputSchema` uses `z.date()`,
`z.coerce.date()`, `z.bigint()`, `z.map()` or `z.set()`.

The application no longer starts, and names the tool. Take text or a number and convert it:
`z.iso.datetime().transform((text) => new Date(text))`.

### Stop converting `inputSchema` tool input yourself

**Who:** apps with `AgentRunsPlugin` and a tool whose `inputSchema` changes its input: a
`transform`, a `default`, `z.coerce`, or an object schema that drops unknown keys.

The tool now gets the converted value, as `streamText` gives it. Remove a second conversion in
`execute`, in `needsApproval` and in the functions of `approval.tools`.

For a tool that needs an approval, convert to a BigInt, `Map`, `Set` or class instance inside
`execute`: an approval cannot show such a value, so the call now fails.

### Allow approval functions and input checks their time in `timeouts.toolMs`

**Who:** agent-run definitions with `timeouts.toolMs`, and a function in `approval.tools` or a tool
whose `inputSchema` has an asynchronous check.

The function and the check now get `toolMs` as well. A function that takes longer fails the run, and
a check that takes longer is a tool error. Set `toolMs` to the slowest of the three.

### Send model messages to `start` and `startAs`

**Who:** callers of `start()` and `startAs()`.

Send at least one message. Convert a chat's messages first:
`start(ctx, 'assistant', { messages: await convertToModelMessages(uiMessages) })`.

### Expect a 400 from `decide` for a malformed decision

**Who:** callers of `decide()` that handle its refusals by status.

A decision without a boolean `approved`, or with a `reason` over 1,024 characters, is now a 400. A
409 means that the approval or the run can no longer be decided.

### Add the `crashes` column to the agent-runs table

**Who:** apps with `AgentRunsPlugin`.

Add the column before you deploy, and the two indexes. For PostgreSQL:

```sql
ALTER TABLE agent_runs ADD COLUMN crashes integer NOT NULL DEFAULT 0;
CREATE INDEX agent_runs_tenant_created ON agent_runs (tenant_id, created_at, id);
CREATE INDEX agent_run_approvals_tenant_pending
  ON agent_run_approvals (tenant_id, status, deadline, id);
```

Then add `crashes` to the Drizzle table or the Prisma model.

### Complete a custom `IAgentRunService` or `IAgentRunStore`

**Who:** custom `IAgentRunService` or `IAgentRunStore` implementations, and code that reads
`pendingApprovals`.

- A service adds `list`, `listApprovals`, `retry`, `getAs`, `cancelAs` and `retryAs`.
- `get` and `getAs` also return `uiMessages`.
- A store adds `list` and `pendingApprovals`, and keeps `crashes` on the run row.
- Items of `pendingApprovals` keep `id`, `runId`, `toolCallId`, `toolName`, `input`, `status` and
  `deadline`. Read nothing else from them.

### Renew the token when MCP answers `401`

**Who:** MCP clients that send a Bearer token.

An expired or invalid token now gets `401`, for a list of tools too. Get a new token and send the
request again, or send no token to see the public tools.

### Declare one success status for a tool's `outputSchema`

**Who:** apps with `McpPlugin` whose tool routes declare more than one success status, such as `200`
and `204`.

Such a tool has no `outputSchema` and answers with text only. Declare one success status with an
object schema, and answer with it, to give the tool a described result.

### Remove `U+0000` from vector ids, scopes and filterable values

**Who:** apps that write ids, scopes or filterable metadata from outside text to a vector store.

These values are refused when they contain the character U+0000. Remove it first:
`id.replaceAll('\u0000', '')`. It is removed from `content` for you.

### Choose `whenUnavailable` for cache reads

**Who:** Apps using `getOrSet`, `@Cacheable` or `cacheMiddleware`.

- Allow for loaders and handlers to call the source during a cache outage.
- Set `CachePlugin({ whenUnavailable: 'refuse' })` to keep returning 503 through `errorHandler`.

### Replace a cron step larger than its field, such as `*/90`

**Who:** Apps with a queue or scheduler cron job whose step is larger than its field, such as `*/90`
in minutes.

Such a step matched only the field's first value: `*/90 * * * *` ran every hour, and `0 */90 * * *`
once a day. Write that value to keep it: `0`, or `1` for the day of the month and the month. For a
range such as `10-20/90`, write its start. For another interval in the scheduler, use `every`.

### Rename `timezone` to `timeZone` in job options

**Who:** Apps that still pass `timezone` in the options of a scheduler job.

The key was ignored, so the job ran in the scheduler's own zone. Rename it to `timeZone` on cron
jobs, and remove it from `every` and `delay` jobs.

### Read only the `ctx.params` a route declares

**Who:** inline route handlers that read `ctx.params`.

- Correct a parameter name the path does not have.
- Handle `undefined` for a `:name?` parameter.
- A registrar typed `IRouterApi` does not know the prefix it is mounted under. Type it
  `IRouterApi<'/orders/:id'>`, or annotate the handler's argument.
- To read a key held in a variable, or one from a `version` or a generic path, annotate the
  argument: `(ctx: IRequestContext) => …`.

### Declare all of `urlFor` in a fake router

**Who:** tests and custom code that implement `IRouterApi` or `IRouteUrls`.

Declare `urlFor(name: string, params?, query?)`, or `(name: string, ..._: unknown[])` when it
ignores them. A fake that stores the route declares the parameter as
`RouteHandler | RouteDefinition`, or casts it to `RouteDefinition`.

### Rename a plugin command called `types`

**Who:** plugins that register a CLI command named `types`.

Give the command another name, such as `app:types`.

### Update `hono` to 5

**Who:** Apps that declare `hono` in `package.json` or register routes like `/files/*/:name?`.

- Update `hono` to `^5.0.6` in your app's `package.json` so it shares one installed copy with
  Setu-TS. This applies to apps that import `hono/jsx`, `hono/html` or use Hono directly. See
  [Hono's migration guide](https://github.com/honojs/hono/blob/main/docs/MIGRATION.md).
- Use `/files/*` in place of `/files/*/:name?`. Registration now refuses an optional parameter
  directly after a wildcard segment.
- A path that ends in two wildcards, such as `/a/*/*`, now also matches `/a/b`. Add a route for
  `/a/:name` if another handler should answer it.

### Write full import paths for `setu generate custom` on Deno

**Who:** Deno projects with a custom schematic, or a `--config` module, whose relative imports have
no file extension.

Add the extension: `./helper.ts`, not `./helper`. Define aliases in `deno.json`.

### Pass options of the documented type, not `process.env` text or `null`

**Who:** apps that pass environment text or `null` as an option, or a CORS `origin` that holds `*`
or `,`.

- Convert environment text to a number or a boolean.
- Pass `jwt.secret` as a string of at least 32 bytes or a `Uint8Array`.
- Leave out an option you don't use instead of passing `null`.
- With `config-plugin`, use `z.coerce.number()` and `z.stringbool()` in the schema.
- For CORS, list each origin in full, or pass a matcher function.

```typescript
// Before
const smtp = { port: process.env.SMTP_PORT, secure: process.env.SMTP_SECURE };
// After
const smtp = {
  port: Number(process.env.SMTP_PORT ?? 587),
  secure: process.env.SMTP_SECURE === 'true',
};
```

### Give a route its complete `middleware` list when you register it

**Who:** applications that add to a route's `middleware` list, or to a list of its
`middlewareGroups`, after registering the route.

The router copies the lists at registration, so a function added later does not run. Build the list
first, then register the route.

### Set the health `endpoints` you do not want to `undefined`

**Who:** applications whose `HealthPlugin({ endpoints })` leaves out any of `health`, `live` and
`ready`, `endpoints: {}` included.

The paths you leave out are now served at their defaults. To serve only `/live`, write
`endpoints: { health: undefined, live: '/live', ready: undefined }`. Set all three to `undefined` to
serve none.

### Handle `DatabaseTimeoutError` for a lost connection

**Who:** apps that retry or alert on `DatabaseUnavailableError` or a `503`.

- Handle `DatabaseTimeoutError` with reason `connection-lost` as well.
- After it, repeat a write only if the write is idempotent.

### Correct `tenantColumn` and `blindIndex.column` names

**Who:** apps that see `TenantColumnUnresolvedError` or `FieldEncryptionConfigError` in the log.

- Write the name exactly as in the table; the log names it.
- On Prisma, and for encryption on Drizzle, write the model's property name.

### Name the key column of a D1 table, not `rowid`

**Who:** apps on D1 that write `rowid`, `oid` or `_rowid_`.

- Write the key column by its own name.

### Read an auth or session store error from `cause`

**Who:** applications with their own session, TOTP, refresh-token, passkey, quota or rate-limit
store, `IAccessTokenRevocationStore.revoke`, `AccountDirectory`, `local.verify`, quota `limit`,
`rateLimitMiddleware`'s `keyGenerator`, passkey `userName`, or `resolvePrincipal` and session-stamp
reader in `RefreshTokenService` and the account flows; and alerts on a masked `500` or the driver's
error class.

With `errorHandler`, expect `503` when it is known that nothing was sent, such as a refused
connection, and `504` for any other lost connection or timeout, because the call may have been
applied. The driver's `code` and `name` are on `error.cause`; in the `errorHandler` log line the
driver's class moves from `cause.name` to `cause.cause.name`. An error that carries its own HTTP
status, or that is not recognised as an outage, is unchanged.

### Let a Worker's startup finish with `waitUntil`

**Who:** Cloudflare Workers projects generated by 0.9 to 0.14 (`@setu-ts/cli`).

In `src/index.ts`, add this import if it is missing, as in most 0.9 projects:

```ts
import { waitUntil } from 'cloudflare:workers';
```

Add this line in `acquire`, above `created.app.then(`:

```ts
waitUntil(created.app.catch(() => undefined));
```

In the same file, replace each `await booted.app;` with:

```ts
await booted.app.catch((error: unknown) => {
  if (apps.get(env) === booted) apps.delete(env);
  throw error;
});
```

The startup now continues after the request that began it. If a request cannot wait for it, the next
one starts the application again.

### Close the Redis clients you pass as `client`

**Who:** applications that pass their own Redis client to `QueuePlugin`, the scheduler's
`distributedLock`, `RealtimeBackplanePlugin`, `CachePlugin` or the Redis Streams broker.

These plugins no longer close it when the application stops, so close it yourself, after
`app.stop()`; an open client can keep the process running. Clients a plugin builds from a `url`, or
from `fromNodeRedis(() => ...)`, are still closed for you.

### Expect JSON copies from the `memory` queue

**Who:** applications and tests that use the `memory` queue adapter.

A processor now receives a copy of the payload as JSON gives it: a `Date` arrives as a string, and a
`bigint` rejects `add()`. In tests, compare payloads by value (`toEqual`), not by reference.

### Leave out metadata you do not have in `publishIntegrationEvent`

**Who:** producers that pass `null` for `correlationId`, `causationId` or `aggregateId`.

`publishIntegrationEvent` and `outbox.write` now throw a `TypeError` for it. Leave the field out, or
pass `undefined`.

### Pass the unit of work to `outbox.write` and `audit.log`

**Who:** code that passes the database service as the scope of either call.

Such a write never joined your transaction, and is now a compile error and a `TypeError`. Pass the
unit of work the `db.transaction(async (uow) => ...)` callback receives.

### Update a hand-written `IRedisLockClient`

**Who:** applications whose `distributedLock.client` is neither ioredis nor `fromNodeRedis`.

The lock now calls `set(key, value, 'PX', ttl, 'NX')`; the flags were in the order
`'NX', 'PX', ttl`.

### Replace the `nats` package with the NATS 3.x packages

**Who:** applications with `broker: 'nats'`.

- Replace the package:

```bash
pnpm remove nats
pnpm add @nats-io/transport-node @nats-io/jetstream
```

- In a workspace, do this in each member that uses NATS, and in the root if it lists `nats`.
- If you pass your own `client`, open it with the new package, and take `headersFactory` from there
  too:

```typescript
import { connect, headers } from '@nats-io/transport-node';

const client = await connect({ servers: 'nats://localhost:4222' });
MessagingPlugin({ broker: 'nats', client, headersFactory: headers });
```

- If you read NATS errors from `cause`, check `name`. The 2.x codes, such as `TIMEOUT`, are gone.

### Raise `amqplib` to 2.4.5 or a later 2.x

**Who:** applications that use RabbitMQ with `@setu-ts/messaging-plugin` or `@setu-ts/queue-plugin`.

Set `amqplib` to `^2.4.5` and remove `@types/amqplib`, as the package has its own types. With
`heartbeat=0` in the URL there are now no heartbeats; before, the server's interval applied. To keep
another version, install it under another name and pass its connection as `client`; 0.10 also needs
its types under that name (`@types/<name>@npm:@types/amqplib@0.10`). The plugins do not reopen a
connection you pass in: when it is lost, restart the application.

### Give every subscription its own `queue`

**Who:** applications that subscribe two topics with one `queue`, subscribe one topic twice without
`queue` and `fanOut`, or pass a blank `queue`.

These are now refused, with `QueueTopicConflictError`, `SharedDefaultQueueError` and `TypeError`.
Use one queue per topic, and leave `queue` out for the default. For two subscribers of one topic,
give each its own `queue`, or pass `fanOut: true` to give each every message.

### Call `subscribe` while the application starts

**Who:** applications that call `subscribe`, `subscribeBatch` or `respond` while they stop, such as
from an `onStopping` hook.

These calls now reject on every broker of `MessagingPlugin`. Subscribe while the application starts.
A running handler's `request` still gets its reply.

### Subscribe with `messaging-plugin` before you publish to a new group

**Who:** applications on Redis Streams or NATS whose new subscribers expect old messages.

A group that is new on the server now starts at the messages published after it, except on a NATS
stream with work-queue retention. Groups that exist go on where they stopped. In tests, subscribe
first.

### Create the Kafka and NATS dead-letter topics of `consumerRetry`

**Who:** applications on Kafka without `auto.create.topics.enable`, or on a NATS stream they created
themselves.

Create the topic `<topic>.dead.<group>` for each Kafka subscription, or add the subject
`_setu_dead.<stream>.>` to the NATS stream. The
[brokers guide](./messaging-brokers.md#kafka-failures) gives the exact names. Without them, a
message whose attempts are used up holds its Kafka partition, or is retried on NATS.
`consumerRetry: false` keeps no copy.

### Read the renamed Redis dead-letter streams (`._64ead.`)

**Who:** applications on Redis Streams whose `queue` or `defaultQueue` has `dead` or `_64ead`
between dots, or at the start before a dot, such as `a.dead.b` or `dead.b`.

Failed messages now go to `<topic>.dead.a._64ead.b` instead of `<topic>.dead.a.dead.b`. Read the new
stream, and handle what the old one still holds. A part `_64ead` in the same place gets one more
`_`. Every other name keeps its stream, also one that ends in `.dead`.

### Begin NATS topics on a `work-queue` stream with a fixed part

**Who:** applications that subscribe to a topic such as `*.eu` or `>` on a stream with work-queue
retention.

Such a subscription is now refused with a `TypeError`. Begin the topic with a fixed part, as in
`orders.*.eu`, or use a stream with limits retention.

### Use well-formed text for `queue` and `defaultQueue`

**Who:** applications that build these names from cut or random text.

A name with half of a surrogate pair is now refused with a `TypeError`. Use another name, or call
`toWellFormed()` on it.

### Set `concurrency` to 1 for handlers that need order

**Who:** applications on NATS or Pub/Sub whose handlers rely on running one at a time.

Up to 32 handlers of one subscription now run at once. Set `concurrency: 1`, or on Pub/Sub publish
with an `orderingKey`.

### Set `trimHandled: false` to keep handled Redis stream messages

**Who:** applications on Redis Streams that read a stream again later, or outside the framework.

Messages every group has handled are now removed after an hour. Set `trimHandled: false` to keep
them. A group nobody uses any more holds messages back: delete it with `XGROUP DESTROY`.

### Allow `EXPIRE` and `DEL` for a limited Redis user

**Who:** applications that call `request()` on `redis-streams` with a Redis user limited by an ACL.

Allow both commands on `rr.inbox.*`. Without `EXPIRE`, `request()` fails with
`ReplyInboxUnavailableError`.

### Give the process more time to stop (`drainTimeoutMs`)

**Who:** applications deployed with manifests generated before this release.

A stop now also waits up to 5 seconds each for message handlers and scheduled jobs. Raise
`terminationGracePeriodSeconds` and `stop_grace_period` to 45 seconds, or lower the waits
([shutdown times](./deployment.md#how-the-pieces-line-up)).

### Expect new `cache:` keys in Redis

**Who:** applications with `CachePlugin({ store: 'redis' })`.

Without a `prefix`, keys now start with `cache:default:` or `cache:<name>:`. The cache starts empty
once, and sessions stored in it are signed out. Old entries stay until their TTL ends, and without a
TTL until you delete them. `prefix: ''` keeps the old keys, but `clear()` then rejects.

### Check the routes behind `cacheMiddleware` and `cacheApiMiddleware`

**Who:** applications that use `cacheMiddleware` or `cacheApiMiddleware`.

- Responses to requests with a credential, a signed-in user or a guard are stored only when they say
  `Cache-Control: public`. `no-cache` responses are never stored.
- Without `ttlSeconds` and a store default, `cacheMiddleware` stores for 60 seconds.
- To delete a stored response, use `cachedResponseKey` instead of a key you built; delete `HEAD`
  separately.
- Code that builds a `CachedResponsePayload` needs its new required fields.
- Put `cacheApiMiddleware` before middleware that opens a database transaction; inside one it stores
  nothing.
- Use `cacheMiddleware` when `Vary` names a header the
  [edge cache](../packages/cloudflare-plugin/README.md) does not list, such as `Origin`.
- Build a custom `key` with `cacheApiKey`, your own parts in its `url`.

### Check code that relies on `getOrSet` and transactions

**Who:** applications that use the cache in their own code.

- With `getOrSet` and `cacheMiddleware`, `joinTimeoutMs` (default 5000) is the delay before one
  waiting caller starts another load. The first successful load answers every eligible caller. When
  the newest load fails, `getOrSet` passes its error on and can retry a cancelled load.
- A value kept by `staleSeconds` is returned past its TTL only to `getOrSet` calls that pass
  `staleSeconds`.
- With `CachePlugin`, inside `db.transaction()`, other requests see a value from `cache.set()`, and
  a response of `cacheMiddleware`, only after the commit. A cache class of your own in front of it
  must pass on `setNow`.
- Without a TTL an entry never expires. Set `defaultTtlSeconds` to change that.

### Sign out with `destroy()` or `clear()`

**Who:** applications with `SessionPlugin({ store })` that sign out with `session.delete('user')`.

Deleting the last key keeps the session in the store, empty, and is no sign-out. To sign out, call
`destroy()`, or `clear()` without setting a key after it. `@setu-ts/auth-plugin` already does.

### Keep `regenerate()` sessions in a store that does not evict them

**Who:** applications with `SessionPlugin({ store })` that set `storeCommit: 'snapshot'`, or call
`regenerate()` or `setPersistence()`, directly or through `@setu-ts/auth-plugin` sign-in.

A request no longer writes back a session whose row is gone; the visitor is signed out. The
exception is a request that calls `regenerate()` or `setPersistence()` itself after another one has
already moved the session to a new id, when no sign-out there is seen. If another request called
`regenerate()` and its handler then threw, a second `regenerate()` is refused too, and the visitor
signs in again. Use Redis with `noeviction`, or a dedicated instance, so that no row disappears
early.

### `where` values are plain values

**Who:** applications that put an array, a plain object, a `Map`, a `Set`, a promise or un-awaited
Drizzle query, `undefined`, `NaN`, an infinite number or an invalid `Date` in `where`, a `filter` or
(`undefined` excepted) a record key; that use an undocumented `filter` operator or `orderBy`
direction; or that nest a `filter` over 50 levels.

`where` takes `null`, text, finite numbers, bigints, booleans and class instances such as `Date`,
but none with a field beginning with `$`; Prisma takes only instances it sends as one value. Any
other value gets `InvalidQueryError` (400). On D1, pass a time as its stored text or number. Write
comparisons as a `filter` and leave out `undefined` fields. Wrap a Drizzle subquery as
``sql`(${subquery})` ``.

```typescript
import type { IDatabaseService } from '@setu-ts/database-plugin';

interface Article {
  id: string;
  status: string;
  author: { id: string };
}
declare const db: IDatabaseService;
const repo = db.getRepository<Article>('Article');

// Refused
repo.findAll({ where: { status: undefined, author: { id: 'u1' } } });

// Write
repo.findAll({
  filter: { type: 'comparison', field: ['author', 'id'], operator: 'eq', value: 'u1' },
});
```

### D1's data source checks `filter` and `orderBy`

**Who:** applications that call D1's data source directly.

Pass only the documented `filter` operators and node types, `'asc'` or `'desc'` in `orderBy`, and a
`limit` of `-1` or a whole number, `1` or more for `findPage`. Anything else is refused with
`CloudflareUnsupportedError` (400).

### `limit` is a whole number

**Who:** applications that pass a fractional `limit`, a negative one other than `-1`, a limit read
from a request without checking it, or `0`.

`limit` is `-1` or a whole number. `0` returns no rows, and `findPage` needs `1` or more. Anything
else is refused with `InvalidQueryError` (400). Pass `-1` for no limit. Bound a limit read from a
request yourself, because `-1` there asks for every row. `findOne` ignores `limit`.

```typescript
// No limit, and a limit from a request
repo.findAll({ limit: -1 });
repo.findAll({ limit: Math.min(Math.max(Number(ctx.query.limit ?? 20), 1), 100) });
```

### Handle `TransactionRollbackOnlyError` at the commit

**Who:** applications that catch a failed statement on PostgreSQL or CockroachDB, or a deadlock or a
full lock table (`1206`) on MySQL, inside `transaction()` and keep going.

The database has then ended the transaction. When the callback catches the error and returns,
`transaction()` rejects with `TransactionRollbackOnlyError`, `reason: 'failed-statement'`, a
masked 500. Let the error leave the callback. On PostgreSQL and CockroachDB you can also run a
savepoint through the native Drizzle handle, as the
[transactions guide](./database-transactions.md#a-failed-statement-ends-the-transaction-since-0150)
shows; a check before the write misses what another transaction writes in between. The other reason,
`'nested-failure'`, is unchanged.

```typescript
// Refused at the commit
await db.transaction(async (uow) => {
  await uow.getRepository('User').create({ id: 'a', rank: 1 });
  await uow.getRepository('User').create({ id: 'b', rank: -1 }).catch(() => {});
});

// Write: the error leaves the callback, and the caller sees it.
await db.transaction(async (uow) => {
  await uow.getRepository('User').create({ id: 'a', rank: 1 });
  await uow.getRepository('User').create({ id: 'b', rank: -1 });
});
```

### Handle `InvalidFieldValueError` from MySQL comparisons

**Who:** applications on Drizzle and MySQL that compare a column with a value of another type, in
`where`, a `filter`, a key or a write condition.

A number, bigint or boolean is sent as text to a text column: `42` finds `'42'`, and `true` finds
`'1'`, the text MySQL stores for it. A number column takes numbers, bigints, booleans and text that
is a number (a whole number for an integer column). Any other text, and a `Date`, is refused with
`InvalidFieldValueError` (400). A `timestamp` or `datetime` column takes a `Date`, or text when it
is declared with `mode: 'string'`. Pass the value in the type of its column.

```typescript
const accounts = db.getRepository<{ id: string; active: boolean }>('Account');

// Refused: 'true' is not a number, and MySQL stores a boolean as a number.
accounts.findAll({ filter: { type: 'comparison', field: 'active', operator: 'eq', value: 'true' } });

// Write
accounts.findAll({ where: { active: true } });
```

### Pass whole numbers to Prisma `Int` fields

**Who:** applications on Prisma that compare an `Int` field with a number from a request.

A number that is not whole is refused with `InvalidFieldValueError` (400) in `where`, a `filter`, a
key and a write condition. Validate or round the number first. In the data of a write, Prisma still
drops the fraction.

### Keep Prisma `Decimal` values within 1,000 digits

**Who:** applications on Prisma that store a number with more than 1,000 digits before or after the
point, in a PostgreSQL `numeric` column without a declared precision or with a negative scale.

Such a value is refused with `InvalidFieldValueError` (400) in a condition, a key and the data of a
write. A repository still reads such a row. To compare with the value or to write it, use your own
Prisma client.

### Keep a Prisma `where` and the lists of a write within 10,000 values

**Who:** applications on Prisma that query with more than 10,000 values, write more than 10,000 list
members at once, or use a `Date` outside the years 0000 to 9999.

`where` and `filter` hold at most 10,000 values together; more answers `InvalidQueryError` (400).
The lists in the data of one write hold at most 10,000 members together, and a `Date` has a year
from 0000 to 9999; anything else answers `InvalidFieldValueError` (400). What is inside JSON is not
counted, except each member of a `Json[]` list. A `Date` in it is not checked: pass it as text.
Split longer lists, or use your own Prisma client. Keep other times in a text or `BigInt` column.

### Write related `Prisma` records through their own repositories

**Who:** applications on Prisma that write a relation, such as `lines: { create: … }`, through a
repository or tenant store, or use a hand-made client.

`create`, `update` and `updateWhere` take the model's own columns; a relation answers
`UnknownPayloadFieldError` (400). Write each record through its own repository; for a tenant, pass
`uow` to `store.withUnitOfWork` or `tenancy.getRepository` (not in the database arm), and check that
a foreign key names the tenant's row:

```typescript
await db.transaction(async (uow) => {
  const order = await uow.getRepository<Order>('Order').create({ customerId });
  await uow.getRepository('OrderLine').create({ orderId: order.id, sku });
});
```

A many-to-many relation without a model has no repository: link with your own client after the
transaction, write everything in its `$transaction`, or give the join table a model.

A client whose models show no `fields` takes no object value, such as JSON: add `fields`, with a
`typeName` each.

### Write times that a Prisma `DateTime` column can give back

**Who:** applications on Prisma that write times at the edges of the calendar.

On MySQL, a `DateTime` column starts at the year 0100, except `@db.Date` and `@db.Time`. A column
with fewer than three decimals, such as `@db.Timestamp(0)` on PostgreSQL, refuses a time that would
round to the year 10000, and `@db.Time(0)` one that would round to midnight: send whole seconds. A
refused write answers `InvalidFieldValueError` (400).

### Spell field names on D1 as they are configured, and implement `fieldKey` in a custom adapter

**Who:** applications on D1 that write a column in other capitals than the key, tenant, stamp or
encryption settings, and authors of adapters that send field names as column names to a database
that ignores their case.

A write that names such a column in another spelling, or one column twice, answers
`UnknownPayloadFieldError` (400). A query does so for the encrypted, blind-index and tenant columns
of field encryption. Use the configured spelling. In a custom adapter, return equal keys from
`fieldKey(field)` for names that reach one column.

### Pass `create` and `update` an object of fields

**Who:** applications that pass a request body to a repository or a tenant store without validating
it.

`create` and `update`, and `updateWhere` of a tenant store, answer 400 for text, a list, bytes,
`null` or `undefined`. Validate the body with a schema first.

### Name at most 10,000 fields in one `create` or `update`

**Who:** applications that store thousands of columns in one record, and applications on Cloud
Bigtable with a column named like a member of every object, such as `toString`.

More fields answer `InvalidQueryError` (400). Keep them in one object field, or split the update. On
Cloud Bigtable, a column with such a name answers `UnknownPayloadFieldError` (400): give the field
another name, or map it to another column with `columns`.

### Create the Prisma client with `queryPlanCacheMaxSize: 100`

**Who:** every application on Prisma.

The plugin logs one warning for each Prisma connection at start when the client is created without
the option or with more than 100. The option exists from Prisma 7.8, and an earlier 7 refuses it, so
update Prisma first:

```typescript
const prismaClient = new PrismaClient({ adapter, queryPlanCacheMaxSize: 100 });
```

A client extension now sees a number or text for a `Decimal` field as a `Decimal`, and text for a
`DateTime`, `BigInt` or `Bytes` field as a `Date`, a `bigint` or bytes, when Prisma can read the
text. It sees a list in the data of a write as `{ set: [...] }`, except on a `Json[]`, `Bytes[]` or
`DateTime[]` field. A `model` extension that replaces a method calculates with
`new Prisma.Decimal(String(value))`.

### Keep a `filter` within 1,000 conditions

**Who:** applications that build a `filter` with one condition for each value of a long list, or
that pass Prisma a long `in` list on a path inside a JSON field, or one of whole numbers below
-2,147,483,648 or above 2,147,483,647 on an `Int` or `Float` field.

More than 1,000 comparisons and groups are refused with `InvalidQueryError` (400). Write one `in`
condition on a column instead, or a native query. `where`, `orderBy`, `select` and a write condition
name at most 1,000 fields each, and the paths of one `filter` hold at most 10,000 names together
below their fields. Leave `select` out to read every column.

### Handle `InvalidFieldValueError` for a key of the wrong type

**Who:** applications that pass another record key than text, a number or a record, or that treat
every masked 500 from DynamoDB, Cosmos DB or Bigtable alike.

Another key than text, a number or a record is refused with `InvalidQueryError` (400). A key whose
type DynamoDB, Cosmos DB or Bigtable refuses, such as a number for a text key, answers
`InvalidFieldValueError` (400). Pass the key in the type of its column.

### Name only columns in a Prisma `select`

**Who:** applications on Prisma whose `select` names a relation or a computed field.

On Prisma, `select` takes the columns of the model. Another name, such as a relation or a computed
field of a client extension, is refused with `UnknownPayloadFieldError` (400), unless the client's
models show no `fields`. Read related rows through their own repository, or with your Prisma client.
Leave `select` out to get the computed fields.

### Name only columns of the table on D1 and in the memory adapter's `findPage`

**Who:** applications that pass field names from a request, or misspelled ones, to a repository.

A name that is no column is refused with `UnknownPayloadFieldError` (400): on D1 in `select`,
`orderBy`, `where`, `filter` and a write condition, and in the memory adapter's `findPage` in
`select` and `orderBy`. Correct the name, or check it against your own list first.

### Keep JSON for Prisma within 1,000 levels, and `$type` out of `toJSON()` answers

**Who:** applications that write JSON or class instances through Prisma.

A field that nests more than 1,000 objects and lists is refused with `InvalidFieldValueError` (400),
and so are an answer of `toJSON()` that holds an object with text in a `$type` key, a plain object
whose `$type` is empty text, and an object with a `toStringTag` of `[object Decimal]` that holds no
finite decimal. Store deeper data as text, and pass a plain object in place of the `toJSON()`: its
`$type` key is stored as it is.

### Query options of `IRepository` are checked against the entity type

**Who:** applications that call `getRepository` with an entity type and query by a field that type
does not have.

`FindOptions<Entity>`, `PageOptions<Entity>` and `CountOptions<Entity>` check the field names of
`where`, `orderBy` and `select` against the entity, and the type of each `where` value: a misspelled
field no longer compiles. `null` is accepted for every field. Make the entity type name the stored
fields, or query through a repository without a type (`getRepository('User')`) or typed
`Record<string, unknown>`, where every field name compiles. The field names inside a `filter` are
not checked. A third type argument types what `create` takes:
`getRepository<User, string, UserDraft>('User')`.

```typescript
interface User {
  id: string;
  name: string;
}
const users = db.getRepository<User>('User');

// Before: compiled.
users.findAll({ where: { nme: 'Ada' } });

// After
users.findAll({ where: { name: 'Ada' } });
```

### Classes that implement `IRepository`, `IUnitOfWork` or `IDatabaseService`

**Who:** applications with a class that implements one of these interfaces, or extends
`BaseRepository`, `UnitOfWork`, `DatabaseService`, `DrizzleRepository` or `PrismaRepository`.

Name the entity type on each read, and declare the third type parameter, `Create`, with the same
default:

```typescript
// Before
findAll(options?: FindOptions): Promise<UserRow[]>
findPage(options: PageOptions): Promise<Page<UserRow>>
count(options?: CountOptions): Promise<number>
getRepository<Entity, Id extends EntityKey = string>(entity: string): IRepository<Entity, Id>

// After
findAll(options?: FindOptions<UserRow>): Promise<UserRow[]>
findPage(options: PageOptions<UserRow>): Promise<Page<UserRow>>
count(options?: CountOptions<UserRow>): Promise<number>
getRepository<Entity, Id extends EntityKey = string, Create = Partial<Entity>>(
  entity: string,
): IRepository<Entity, Id, Create>
```

### Read the new members of `CursorValue`

**Who:** code that reads a `CursorValue` from `decodeCursor` and handles only `string`, `number` and
`Date`.

`CursorValue` also covers `boolean`, `null`, `CursorExactTime` (`{ t: 'X', v }`) and `CursorMissing`
(`{ t: 'U' }`). Handle them with `keysetAfter`, or refuse them by name: `keysetPredicate` refuses
them with `InvalidCursorError`.

```typescript
// Before
function render(value: CursorValue): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return value.toISOString();
}

// After
function render(value: CursorValue): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value === null || typeof value === 'boolean') return String(value);
  return value.t === 'X' ? value.v : '';
}
```

### Handle a 400 or a 504 `database-timeout` where a 500 was served

**Who:** applications whose error handling treats every masked 500 alike.

Two answers are no longer a masked 500. A refused CHECK constraint is
`CheckConstraintViolationError` (400, type `check-violation`). A statement the database cancelled
(PostgreSQL `statement_timeout`, MySQL `max_execution_time`) is `DatabaseTimeoutError` with reason
`bound` (504, type `database-timeout`). A 504 leaves the outcome of a write unknown: retry it only
when it is idempotent.

### Restart an old Prisma cursor on `InvalidCursorError`

**Who:** clients that keep a `nextCursor` from Prisma across the upgrade.

A Prisma cursor minted before this release is refused once with `InvalidCursorError` (400). When a
sort time is finer than a millisecond and other rows share its millisecond, the same error answers a
cursor whose row, or the row after it, moved in the sort, stopped matching or was deleted. Restart
the walk from the first page on that error.

### `start:dev` restarts on server edits

**Who:** full-stack projects on Node or Bun that run `start:dev`, and on Deno that run `dev`.

Add the watcher to the existing command: `tsx watch` on Node, `bun --watch run` on Bun, and
`--watch` after `deno run -A` in Deno's `dev` task (its `start:dev` already watches). Edits under
`src/` or in `setu.config.ts` then restart the server, and records held in memory are lost. Edits
under `app/` still update the page without a restart, except in a file `setu.config.ts` imports.
Workers has no `dev.ts`: `wrangler dev` is unchanged.

```json
// Node: "start:dev": "tsx --import ./instrumentation.mjs --env-file-if-exists=.env dev.ts"
// becomes:
"start:dev": "tsx watch --import ./instrumentation.mjs --env-file-if-exists=.env dev.ts"
```

### `react-router typegen` runs before `check` and `build`

**Who:** full-stack projects whose pages import `./+types/…`, on any runtime.

Prefix `check`, and `build` on Node and Bun, with `react-router typegen && `. On Deno, set
`check:app` to
`deno task install && react-router typegen && deno check src/**/*.ts && deno check --unstable-sloppy-imports app/**/*.ts app/**/*.tsx`.
Then add the generated types beside the project's own roots:

```json
// tsconfig.json, in "compilerOptions" (deno.json: only this entry)
"rootDirs": [".", "./.react-router/types"]
// tsconfig.json, beside "compilerOptions"; without "**/*" the rest is not checked
"include": ["**/*", ".react-router/types/**/*"]
```

### The layout scrolls the window (`AppLayout.tsx`)

**Who:** full-stack projects with the generated `app/components/layouts/AppLayout.tsx`.

Remove the `useEffect`/`useRef` pair that reset a content region's `scrollTop`, and drop the frame's
`flex h-dvh flex-col overflow-hidden`. Make the header `sticky top-0 z-40 … bg-background`, the
sidebar `sticky top-14 h-[calc(100dvh-3.5rem)] …`, and the content wrapper a plain `flex`; give
`main` no `ref` or `overflow-y-auto`, but add `[&_[id]]:scroll-mt-14`. For page titles, export
`meta = () => [{ title: 'Orders' }]` from each route.

### `handleError` logs route errors of 500 and above

**Who:** full-stack projects with the generated `app/entry.server.tsx`.

Every route error except a 404 was logged as a failure, a 403 included. Replace the 404-only early
return with the status check below; one of 500 or above is logged with its `status` and
`statusText`, not its data:

```ts
if (isRouteErrorResponse(error)) {
  if (error.status < 500) return;
  getService<ILogger>(context, CAPABILITIES.LOGGER).error('SSR request failed', {
    path: new URL(request.url).pathname,
    requestId: context.get(requestIdContext),
    status: error.status,
    statusText: error.statusText,
  });
  return;
}
```

### `vite.config.ts` writes compressed copies and lists first-load packages

**Who:** full-stack projects on Node, Bun or Deno that serve the client build themselves.

Copy the `compressClientFiles` function from a new project's `vite.config.ts` (or from
`apps/full-stack/vite.config.ts` in this repository), add it to the `plugins` array, and add the
imports it uses (`existsSync`, `writeFileSync`, `join`, `resolve`, `brotliCompressSync`, `gzipSync`,
and `type Plugin`). Then add this line to the config:

```ts
optimizeDeps: { include: ['class-variance-authority', 'cn', 'radix-ui'] },
```

Workers projects get neither: the platform compresses the files and there is no `dev.ts`.

### A test database of its own (`.env.test`, `db:migrate:test`)

**Who:** projects on Node, Bun or Deno that have, or later add, `@setu-ts/database-plugin` with
Drizzle or Prisma.

Run `setu add database --type <type>` (again). It names a test database in `.env.test`, loads that
file in the test scripts, and adds `test/support/migrate.ts` with the `db:migrate:test` command,
which Deno prints instead. `test/support/server.ts` and `app.ts` then stop unless `DATABASE_URL` is
the address in `.env.test`, written in full and, for PostgreSQL, with its database name. It keeps
edited files and prints what to add. Run `db:migrate:test` then, and after each migration.

`setu g module` also adds the check to `test/support/server.ts`. In a project without
`test/support/migrate.ts`, it acts once `.env.test` names a `DATABASE_URL`.

Tests that relied on development records now start with an empty database.

### When plugin commands and `setu commands` load no dotenv file

**Who:** projects where `setu commands` prints `Cannot read the envFilePath declaration`.

There, plugin commands, `setu commands`, `setu client` and `setu types` load no dotenv file. Write
the path as text, without `./`, in the one call that loads it, or export the variables:

```typescript
createApplication({
  plugins: [ConfigPlugin({ envFilePath: '.env', envFileOptional: true })],
});
```

The CLI's rule is in [`setu credentials init`](cli-build.md#setu-credentials-init).

### Keep a member's SQLite files out of its image with `deploy.dockerignore`

**Who:** Bun and Deno workspace members with `@setu-ts/database-plugin` on SQLite.

With Drizzle, run `setu add database --type drizzle --dialect sqlite` in the member again. It lists
the database files in the root `.dockerignore`, so the member's image no longer copies them.

With Prisma, add each database file, by its path in the member, and its `-*` companions to the
member's `deploy.dockerignore` in `setu.workspace.json`, then run `setu sync` at the workspace root.

### Full-stack Workers `test` and `test:e2e` run one file at a time

**Who:** full-stack projects on Cloudflare Workers with more than one test file.

Add `--test-concurrency=1` before the quoted pattern in the `test` and `test:e2e` scripts of
`package.json`. Each test file that starts the Worker builds the project, and one build deletes what
another file reads.

### A Deno application ends with `SIGHUP` after its terminal closes

**Who:** Deno applications whose supervisor reads the exit status after sending `SIGHUP`.

After a `SIGHUP`, `runtime.exit()` now ends the process with that signal, whatever code you pass: a
shell reports 129 for a clean stop (was 0) and for a failed one (was 1). Accept 129 and read the log
to tell them apart, or send `SIGTERM`, which keeps the exit code. `unload` listeners no longer run
on this path. A `SIGHUP` listener you add on `Deno` yourself keeps the plain exit code. Before Deno
2.9, ending with the signal needs `--allow-run`; without it, your code is used.

### `serverBuild` and `serverBuildPath` are checked at start

**Who:** applications that pass `serverBuild` or `serverBuildPath` to `ReactRouterPlugin`.

With the default loader, the start now refuses a build with no `routes`, `entry.module` or `assets`,
naming the missing parts and the server file to use (such as `build/server/index.js`). Point the
option at that file instead of the client build or a wrong path. A build given as a function is
checked at a production start, and otherwise when it is called. If the function throws at start, the
plugin logs a warning and starts, unless `pagePolicies` need the build.

### Add the route files `setu.W010` names

**Who:** full-stack projects that run `setu check --strict` (`@setu-ts/cli`).

Add the file to `app/routes.ts`, move it into a folder that a `flatRoutes` call reads, or delete it.

### Check the `bearerAuth` sign-in in your starter's OpenAPI document

**Who:** starter applications whose only sign-in is a JWT in `Authorization: Bearer`, with none of
`securitySchemes`, `security` and `deriveSecurity` set in `openapi` or in a named document.

The document now declares `bearerAuth`, lists it and a `WWW-Authenticate` header on routes with an
auth guard, and marks `publicRoute()` routes as public. `openapi: { securitySchemes: {} }` leaves
the document as it was.

### Copy the development server's address into `dev.ts`

**Who:** full-stack projects on Node, Bun or Deno, whose `dev.ts` the CLI wrote earlier.

The new `dev.ts` matches Vite's own defaults: it listens on this machine and answers the host names
`server.allowedHosts` permits. In yours, add the address and pass it to `app.start()`:

```ts
const hostname = runtime.env.DEV_HOST || '127.0.0.1';
// …
await app.start({ port, hostname, drainTimeoutMs: 10_000 });
```

To open the server from another device or a container, set `DEV_HOST=0.0.0.0`, on a network you
trust. Sign-in over plain HTTP from there also needs `cookie: { secure: 'auto' }` in the `session`
options; behind an HTTPS proxy, production then needs `TRUSTED_PROXIES`, which
[older projects do not read yet](#generated-projects-csrf-and-setu-add-defaults).

Then add `isAllowedHost` and the `development-hosts` middleware from
[the development guide](react-router-dev.md#4-add-the-host-check-and-the-proxy-route) before the
proxy route.

### Keep the last log lines on Node with `flushOutput`

**Who:** Node projects whose `main.ts` the CLI wrote earlier, above all with
`LoggerPlugin({ transport: 'pino' })`, which kept these lines before.

On Node, `runtime.exit()` drops stdout output that a slow log reader has not taken yet. From the
entry in [the deployment guide](deployment.md#graceful-shutdown), copy `flushOutput`, the signal
loop and the startup `catch` into your `main.ts`.

### Send an expired form to the sign-in page (`csrf.signInPage`)

**Who:** applications whose visitors sign in and submit forms, on `@setu-ts/session-plugin`.

A form sent after the session ended still answers `403` until you name the sign-in page. In a
full-stack project, add `signInPage` to the `csrf` block under `session` in `setu.config.ts`, and
keep an `exclude` that is already there:

```ts
csrf: { signInPage: '/login' },
```

### Let `dev.ts` finish its shutdown on `SIGTERM`

**Who:** full-stack projects on Node, Bun or Deno, whose `dev.ts` the CLI wrote earlier.

Vite ends the process on `SIGTERM` before your application has stopped. In `dev.ts`, add this line
before the one that calls `vite.createServer()`, outside any `try`:

```ts
const ownListeners = new Set(process.listeners('SIGTERM'));
```

Then remove the listener Vite added, on the line after `viteServer` is set:

```ts
for (const listener of process.listeners('SIGTERM')) {
  if (!ownListeners.has(listener)) process.off('SIGTERM', listener);
}
```

### Remove `prerender` from `react-router.config.ts`

**Who:** applications on `@setu-ts/react-router-plugin` whose configuration sets `prerender`.

The plugin now refuses such a production build, also from a custom `loadRequestHandler` that returns
`pageRoutes`. Remove the setting, and `ssr: false` if you set it, and build again: every page is
rendered per request.

### Stay on `prisma` 7

**Who:** applications with `@setu-ts/database-plugin` and Prisma.

`npm install` now stops with `ERESOLVE` when `prisma` or `@prisma/client` is not version 7. Set both
to `^7`, and the driver adapter with them.

### Have the `fieldKeys` secrets ready at start

**Who:** applications that set `SecretsPlugin({ fieldKeys })`.

The start now reads every named secret and fails when one is missing or shorter than 32 bytes. With
Vault, AWS, GCP or Azure it waits for the backend, up to `requestTimeoutMs` for each secret; do not
set that to `0`.

### Import `EntityNotFoundError` from `@setu-ts/common`

**Who:** applications that import `EntityNotFoundError` from `@setu-ts/database-plugin`, or expect
`update()` of a missing record to fail with a 500.

Change the import. `update()` of a missing record now throws this error, a 404, on every adapter;
the tenant store answers `null` for it under every isolation strategy.

### Handle `database-unconfirmed` like a timeout

**Who:** MongoDB, PostgreSQL and Bigtable applications that retry on a 503, or list the database
problem types.

These now answer 504 with the type `database-unconfirmed`. The write may have been stored, so check
before you repeat it.

- **MongoDB:** the write concern was not met, or the server interrupted the write (`11601`).
- **PostgreSQL:** a connection error of class `08`, except `08001`, `08003` and `08004`.
- **Bigtable:** gRPC `14`, unless the client says that nothing was sent.

### Handle a 409 at the commit (`SerializationConflictError`)

**Who:** applications that use the tenant store or a conditional write inside a transaction on D1 or
the memory adapter, or on an entity there with data-change listeners.

The commit now throws `SerializationConflictError` (409) when a row such a write matched is gone, or
no longer meets its condition, and nothing is saved: run the whole transaction again. On D1, make
one versioned write per row and transaction.

### Do not match the `detail` of a 409 or 503 (`DatabaseUnavailableError`)

**Who:** clients that compare the `detail` of a 409 or 503 answer.

Three texts changed: "The write conflicted with a concurrent transaction.", "The database is
temporarily unavailable." (or "… connection pool is busy."), and "The backend is unavailable." Read
the status instead, or with `format: 'rfc9457'` the problem `type`, which database errors have. What
the request saved before the failure may stay, so repeat a request only when that is safe.

### Size `maxOpen` for the tenants active together

**Who:** applications with one database per tenant and more active tenants than `maxOpen`.

A tenant's service now stays open at least 100 ms, so requests of other tenants can wait longer.
Raise `maxOpen`, or set `minOpenMs: 0` for the earlier behavior.

### Read `occurredAt` from authentication events

**Who:** applications that subscribe to `CAPABILITIES.AUTH_EVENTS`, or build an
`AuthenticationEvent` in a test.

Events carry a required `occurredAt` (epoch milliseconds); add it to the ones you build. A listener
gets its events one at a time, and a slow call no longer makes it miss the next ones: store
`occurredAt`, not the time of the call.

### End the access tokens issued without `accessToken.expiresIn`

**Who:** applications that create `RefreshTokenService` (`@setu-ts/auth-plugin`) without
`accessToken.expiresIn`.

New access tokens last 15 minutes; set `accessToken: { expiresIn }` for another lifetime. Tokens
already minted have no `exp` and stay valid until you rotate the JWT secret, so rotate it.

### Return the previous record from a custom `revokeFamily`

**Who:** applications with their own `RefreshTokenStore` (`@setu-ts/auth-plugin`).

Refresh token ids are now `<familyId>.<random>`; widen a column that is shorter than 73 characters.
`revokeFamily()` must return every member that is neither expired nor rotated and the most recently
rotated one; older ancestors may be left out.

### Read custom claims at the top level of `RefreshTokenService` tokens

**Who:** code that reads `claims` inside a token `RefreshTokenService` minted
(`@setu-ts/auth-plugin`).

Read `payload.tenant` instead of `payload.claims.tenant`. `principal.claims` holds the custom claims
directly, not under a nested `claims`.

### State the `{ tenantId }` in every account-flow call

**Who:** applications that use `accounts` with multi-tenancy, or whose account records have a
`tenant` field (`@setu-ts/auth-plugin`).

Pass `{ tenantId }` as the last argument of `requestPasswordReset`, `resetPassword`,
`sendEmailVerification` and `verifyEmail`, or `{ tenantId: null }` when all tenants share the
accounts. With `MultiTenancyPlugin` registered, a call without it throws. Without that plugin such a
call finds only records that name no tenant: for the others `sendEmailVerification` throws,
`requestPasswordReset` logs a `warn` and sends nothing, and the other two answer `invalid`. Use the
tenant your directory receives in every query, and return it as `tenantId` on each record. Links
mailed before the upgrade are `invalid` once a tenant is passed.

### The "Server listening" log line names the bind address `host`

**Who:** log pipelines that read the bind address from that line (`@setu-ts/kernel`).

Read `host` instead of `hostname`; `hostname` is now only the logger's machine name.

### Add `telemetry-plugin` or `metrics-plugin` beside an existing Bigtable or Sentry

**Who:** projects that add `@setu-ts/telemetry-plugin` or `@setu-ts/metrics-plugin`, or upgrade to
0.15.0, with `@google-cloud/bigtable` 6 or `@sentry/node` 10 already installed.

npm can still refuse that order. Run `npm install @opentelemetry/api@~1.10.0` first.

### Handle a failed `@CacheEvict` yourself if a stale entry is not acceptable

**Who:** applications that rely on the call failing when the cache is down
(`@setu-ts/decorator-plugin`).

A failed eviction now logs a `warn` and the call succeeds. To keep the error, replace the decorator
with a call to the cache's `delete()` in the method, or `clear()` for `allEntries`.

### Alert on 5xx server spans of `telemetry-plugin`, not on 4xx

**Who:** applications with alerts or dashboards on failed server spans
(`@setu-ts/telemetry-plugin`).

A 4xx no longer marks the span as an error. To count client errors, filter on
`http.response.status_code`.

### Watch `warn` for gRPC errors that callers cause

**Who:** applications with alerts on `gRPC handler failed` at `error` (`@setu-ts/grpc-plugin`).

Codes such as `NotFound` and `PermissionDenied`, and calls the client ended, are now logged at
`warn`. `error` is left for faults of the server.

### Rethrow a refused (`Unavailable`) gRPC call in client interceptors

**Who:** applications whose gRPC client interceptors wrap errors or call `next` more than once
(`@setu-ts/grpc-plugin`).

- To keep the automatic resend of a unary call, rethrow the error `next` rejected with. An error of
  your own now reaches the caller, even when its `cause` is the refusal.
- After calling a fallback service, throw your own error: rethrowing sends the call again.
- When an attempt ends in a refusal and another of its requests may have run, the caller now gets
  `Unavailable`. When the call is safe to repeat, wrap the client method in resilience-plugin's
  `retry`.

### Send one valid `Host` header

**Who:** clients, probes and proxies that send an empty, repeated or malformed one
(`@setu-ts/runtime`).

Such a request now gets a `400` on Node, Deno and Bun. Send a name or address with an optional port.

### Expect a different close code for a message over `maxMessageBytes` on Bun

**Who:** WebSocket applications on Bun whose `onClose` reads the close code
(`@setu-ts/websocket-plugin`).

On Bun a message over `WebSocketPlugin`'s `maxMessageBytes` is now refused by the server itself, as
on Node. The client still sees close code `1009`, but the route's `onClose` gets `1006` instead of
`1009`. If you count oversized messages on that code, count `1006` closes as well.

### Regenerate clients of versioned `openapi-plugin` documents (`RouteVersionSelector`)

**Who:** applications whose `versioning` strategy is `header` or `media-type`, and that publish an
OpenAPI document.

- Regenerate each client. A generated `@setu-ts/sdk` client then sends its version by itself, unless
  your route declares the version header, which stays an argument. Until then it reaches the default
  version, as before.
- With another generator under `header`, pass the new required header parameter. It is absent when
  your route declares that header itself, and when the header is `Accept`, `Content-Type` or
  `Authorization`.
- If your code reads the document under `media-type`, expect keys such as `application/json;v=2`.

### Regenerate clients after the `openapi-plugin` component fixes

**Who:** API clients generated from documents with shared or self-referring schemas, or with an
intersection as `params`, `query`, `headers` or an upload body.

Regenerate the client, then:

- Rename imported types. An anonymous object or array is now a component only when used twice (in
  one schema, among request bodies, among responses, or across both when documented alike) or
  self-referring. Among request bodies, and among responses, a copy of a schema with an id gets no
  second component (`Address2`). `.meta({ id })` keeps a name fixed.
- Pass the new arguments and body fields. An intersection now lists its fields also when it, or a
  part, has an id, a description or a refinement.

### Set the `service.name` of your traces and metrics

**Who:** applications that export traces without `serviceName`, or metrics without
`export.otlp.serviceName` (`@setu-ts/telemetry-plugin`, `@setu-ts/metrics-plugin`).

The name was `hono-app`. Traces now take `OTEL_SERVICE_NAME`, else `unknown_service`; metrics take
the telemetry plugin's name first. Set the name you want, and update dashboards that filter on
`hono-app`.

### Read a logger's own extra members from the registry, not `ctx.logger`

**Who:** plugins that use extra members of `ctx.logger` or of its `child()`, compare the object,
await a log call, or rely on a throwing logger to stop `start()` (`@setu-ts/kernel`).

`ctx.logger` and its children are now guards with only `ILogger`'s members, and a logger's own
failure is dropped without a report. Read the logger itself with
`ctx.services.get(CAPABILITIES.LOGGER)`.

### `audit.log()` rejects when an async logger fails

**Who:** `AuditPlugin({ storage: 'log' })` with a logger whose methods return a promise
(`@setu-ts/audit-plugin`).

`audit.log()` now waits for that promise, and rejects when it does. Handle the rejection where you
call it. A recorded sign-in still succeeds: a failure is logged as a warning, on standard error too
(the log channel on Workers). While one log call is pending, later sign-ins, failed sign-ins and
sign-outs wait and are recorded once it settles. They are lost only when the listener's queue is
full, on Workers about 25 seconds after they happened, or at shutdown.

### `setu check` reports a logger nothing registers

**Who:** projects that ran `setu add logger` without registering `LoggerPlugin()` (`@setu-ts/cli`).

`setu check` now warns `setu.W006`, and `setu check --strict` fails. Add `LoggerPlugin()` to
`setu.config.ts`, or remove the package.

### Read a guarded fetch's network error from `cause`

**Who:** code that reads `code` or `name` from a `createGuardedFetch` rejection
(`@setu-ts/runtime`).

A network failure now rejects like `fetch`, with `TypeError('fetch failed')`. Read
`error.cause.code` instead of `error.code`.

### `setu sync --dry-run` fails when an error would remain

**Who:** scripts that run it and expect exit `0` (`@setu-ts/cli`).

It now exits `1`, as `setu sync` does. Fix the reported finding.

### Regenerate clients when `openapi-plugin` schemas carry an id

**Who:** API clients generated from schemas with an explicit id (`@setu-ts/openapi-plugin`).

A schema one route uses is now a component under its id, or under the next free name (`Line2`) when
a schema registered with `addSchema` also contains it. Regenerate the client and rename the types
your code imports.

### Allow one Redis connection per `redis-streams` subscription

**Who:** applications using `MessagingPlugin({ broker: 'redis-streams' })`
(`@setu-ts/messaging-plugin`).

Each subscription, responder and reply inbox now opens its own Redis connection. Check the server's
`maxclients` and any proxy limit. If you pass a node-redis factory to `fromNodeRedis`, return a new
client on each call; returning a shared one is refused.

### Give each `SqsQueue` job name its own standard queue

**Who:** `QueuePlugin({ adapter: 'sqs' })` with two job names on one URL, or a `.fifo` queue or SNS
topic (`@setu-ts/queue-plugin`).

Both now throw at construction. Create one standard queue per name.

### Grant an SQS consumer `sqs:SendMessage` on its own queue

**Who:** SQS consumers with a restricted IAM policy (`@setu-ts/queue-plugin`).

Grant `sqs:SendMessage` on the source queue, and `kms:GenerateDataKey` when it is encrypted. Without
them a job stopped by a shutdown still spends an attempt.

### `IMailEventSource` listeners are no longer skipped

**Who:** code that subscribes to `CAPABILITIES.MAIL_EVENTS` (`@setu-ts/mail-plugin`).

A slow listener now gets its events late instead of missing them, and listeners no longer wait for
each other. Events are still dropped at a full queue, after 25 seconds on Workers, and after the
last drain at shutdown. A listener that never settles can hold a stop for two
`events.drainTimeoutMs`, 10 seconds by default.

### A mail outage answers `503` or `504`

**Who:** clients and alerts that read a masked `500` as a mail outage (`@setu-ts/mail-plugin`).

Expect `503` when the message was not accepted, and `504` when it may have gone out. A `503` means
the message can be sent again, not that repeating the request is safe: the handler may have done
other work first. Code that read an SMTP error's `code` or `responseCode` finds them on
`error.cause` for these two.

### An outage in `notifier.send` answers `503` or `504`

**Who:** clients and alerts that read a masked `500` from a route that sends notifications
(`@setu-ts/notification-plugin`).

Expect `503` when an outage stopped every channel, and `504` when only outages failed but the
notification may have gone out on some channel. An error answer from Twilio, FCM or Slack, a `5xx`
included, and a database error in a `store` channel still answer `500`. Neither the `503` nor the
`504` says that repeating the request is safe: the handler may have done other work first. The
`AggregateError` itself is unchanged.

### `requestTimeoutMs` bounds a notification send at 15 seconds

**Who:** applications using the Twilio, FCM or Slack channels (`@setu-ts/notification-plugin`).

Set `requestTimeoutMs` if a send may take longer, or `0` for no bound. A refused, lost or expired
send now fails with `BackendUnavailableError` or `BackendOutcomeUnknownError` instead of the `fetch`
error.

### A stalled `gcs` download stream now ends

**Who:** `getStream` on the `gcs` provider (`@setu-ts/storage-plugin`).

A wait for the next chunk longer than `requestTimeoutMs` errors the stream. Raise the bound if your
bucket can pause for longer.

### Call `connect()` before subscribing to the Durable Object backplane

**Who:** code that calls `subscribe()` on `DurableObjectBackplane` itself
(`@setu-ts/cloudflare-plugin`).

A publish no longer opens the socket. Call `connect()` from the request that subscribes.

### Omit `delayMs` instead of passing `NaN`

**Who:** callers of `add()` that compute `delayMs` (`@setu-ts/queue-plugin`,
`@setu-ts/cloudflare-plugin`).

A `delayMs` that is not a finite number (`NaN`, `Infinity`, or `null` from JavaScript) now throws a
`RangeError`. Omit it to run the job at once.

### Queue jobs are aborted before `drainTimeoutMs` ends

**Who:** processors that finish work after a shutdown begins (`@setu-ts/queue-plugin`).

`job.signal` now aborts one second before `drainTimeoutMs` ends, or halfway through a bound under
two seconds. Raise `drainTimeoutMs` by a second if your jobs need all of it.

### Pub/Sub limits one backplane `orderingKey` to 1 MB a second

**Who:** `RealtimeBackplanePlugin({ transport: 'messaging' })` over the Pub/Sub broker
(`@setu-ts/realtime-backplane-plugin`).

Frames now carry one ordering key per instance, and Pub/Sub accepts 1 MB a second per key. Add
instances or use the `'redis'` transport if one instance sends more.

### Commit `.env.test` so a fresh clone's tests run

**Who:** projects with a `JWT_SECRET` or `SESSION_SECRET` made by an earlier CLI (`@setu-ts/cli`).

Run `setu add auth` or `setu add session` again. It writes `.env.test` with test-only secrets,
allows it in `.gitignore` and, on Node and Deno, adds it to the generated test scripts; commit those
files. On Workers it updates `test/support/server.ts` instead. A script or server you edited is
named with what to add. A `.env.test` of your own is left alone.

### Accept `null` in optional `--fields` fields

**Who:** modules generated with an optional field (`note:string?`) before 0.15 (`@setu-ts/cli`).

- **With a `<name>.schemas.ts`:** replace `.optional()` with `.nullish()` on those fields. Without
  it a module whose database returns `null` for one answers `500`, even after it saved the row. Then
  run the `client` script if there is one.
- **Full-stack:** a PATCH ignores `null`. Generate the same module in a scratch project and copy its
  `<name>.types.ts` and the `_apply` function of its `<name>.service.ts`. A blank value or `null` in
  a PATCH then clears the field. `form.get()` answers `null` for an input the form lacks, so pass
  `form.get('note') ?? undefined` there, or `?? 'false'` for a checkbox.
- **Any other module:** nothing.

### Repair the files `setu.E021` and `setu.E022` name

**Who:** projects whose `src/controllers/index.ts` or a module's `index.ts` registers a `.routes.ts`
file, and class-based modules scaffolded before 0.11 (`@setu-ts/cli`).

`setu sync` no longer drops their routes; it stops. A `.routes.ts` file outside the barrel's folder
is not covered, so move it in first. For `setu.E021`, rename each `.routes.ts` file to
`.controller.ts`. For `setu.E022`, delete the module's old `index.ts`. Then run `setu sync`.

### Register or rename your own `.subscription.ts` and `.responder.ts` files

**Who:** functional and full-stack projects that have messaging, and hand-written files of those
names in `src/messaging/` (`@setu-ts/cli`).

They are now generated artifacts, and `setu check` fails on them. Export
`register<Name>Subscription` or `register<Name>Responder` from each, run `setu sync`, and add the
`messageHandlers()` lines `setu check` prints to `setu.config.ts`. Or move them out of the folder,
or keep an `src/messaging/index.ts` of your own.

### Write `--dry-run`, not `--dry-run=true`, and no value on any plain flag

**Who:** scripts that pass `--dry-run=true` or another value to a flag that takes none
(`@setu-ts/cli`).

It is refused with exit `2`. Write `--dry-run`, or leave the flag out where the script relied on a
real run: any value used to turn it off.

### Call the transport module where `setu.W009` asks for it

**Who:** workspace members made before 0.12, or by `setu adopt` (`@setu-ts/cli`).

`setu check` reports a member that imports nothing from `src/transport/index.ts`, or that still
registers the empty service map, as `setu.W009`, and `setu check --strict` fails. Run `setu sync`
first if that file is missing, then make the changes the finding prints.

### Check a project `setu adopt` converted with 0.14

**Who:** workspaces made with `setu adopt` from a project with a broker, or with its own `docker/`,
`k8s/`, `public/`, ORM or credentials files (`@setu-ts/cli`).

- `adopt` replaced files in `docker/` and `k8s/`. Take yours back from git history: the Docker ones
  into `apps/<member>/docker/`, where `compose.yaml` needs a `name:` other than the root one's, and
  the `k8s/` ones under another name.
- It left `public/`, `prisma/`, `drizzle/`, their config files and the credentials file at the root.
  Move them into `apps/<member>/` with their ignore rules, such as `/prisma/dev.db`.
- It recorded the `memory` broker. Make the changes `setu.W009` prints, import `messagingOptions`
  from `src/transport/index.ts`, pass `messagingOptions()` (full-stack: `messagingOptions(config)`)
  to the messaging call, then run `setu workspace broker <name>`.

### Restore the `.dockerignore` rules `setu adopt` dropped

**Who:** workspaces made with `setu adopt` before 0.15 from a project with rules of its own in
`.dockerignore` (`@setu-ts/cli`).

Take your own rules from git history, without comments and the lines the CLI wrote. A `!` rule is
refused: name what to leave out instead. In `setu.workspace.json`:

- list them in the member's `deploy.dockerignore`, without a leading `/`;
- when the root has a `libs/` folder, list each rule that can match inside it in the top-level
  `libsDockerignore` too, relative to it: `libs/a.key` becomes `a.key`, and `**/*.key` stays.

Then run `setu sync`, and use CLI 0.15 or later from then on: an older one drops these rules. Until
then an image can hold files they kept out.

### Move Wrangler and `compatibility_date` together on Workers

**Who:** Workers projects that raise Wrangler to `~4.172.1` (`@setu-ts/cli`).

Set `compatibility_date = "2026-12-07"` and remove `enable_request_signal`, which that date turns on
and Wrangler warns about when both are there. A project that keeps its Wrangler needs no change.

### Name the topic of a `messaging` backplane on NATS

**Who:** projects where `setu add realtime-backplane --backplane messaging` wrote the call, on a
NATS broker (`@setu-ts/cli`).

Add `topic: 'app.<project>.realtime'` to `RealtimeBackplanePlugin`, the same on every instance. NATS
has no stream for the default topic.

### Serve `public/` from the full-stack development server

**Who:** full-stack projects on Node, Deno or Bun with files in `public/`, such as a favicon
(`@setu-ts/cli`).

In `dev.ts`, add `assetsDir: './public/assets'` beside `loadRequestHandler`. In `setu.config.ts`,
add `'assetsDir'` to the `Pick<ReactRouterPluginOptions, …>` that `createApp` takes.

### Refresh `instrumentation.mjs`

**Who:** Node projects with telemetry and a `pg`, `mysql2` or `mongodb` driver, or with worker
threads (`@setu-ts/cli`).

With one of the drivers, run `setu add telemetry` again. The file then hooks the driver and does
nothing in worker threads; spans also need the `instrumentations` option the command names. In a
file you edited, add the driver modules it prints. There, and in a project without those drivers,
register the hook only when `isMainThread` from `node:worker_threads` is true.

### Copy the new `scripts/dev.mjs`

**Who:** Node and Bun workspaces whose members have a `start:dev` script (`@setu-ts/cli`).

No command rewrites this file. Run `setu new` with `--workspace` and the same `--runtime` in an
empty folder, then copy its `scripts/dev.mjs` over yours. It stops on the first service whose
command exits with an error or cannot start. It also stops every service when its terminal closes,
even under `nohup`: to keep a run going without a terminal, use a terminal multiplexer such as
`tmux`. In watch mode a command can outlive a crash and wait for an edit, as `tsx watch` does; the
runner does not see that crash.

### Add `keyPrefix` to the scheduler's distributed lock

**Who:** applications that set `distributedLock` with `storage: 'redis'` (`scheduler-plugin`).

- Add `keyPrefix`, one per application and the same on all its replicas. `SchedulerPlugin(...)`
  refuses the options without it, `enabled: false` included.
- The lock keys moved under it (`<keyPrefix>scheduler:run:<job>` and friends). Widen a Redis user
  limited to `scheduler:*`; during a rolling update old and new keys do not meet, so a firing can
  run twice. Stop the old replicas first when that hurts.

### Handle the `delay()`, `resume()` and `getNextRun` rejections

**Who:** callers of `getNextRun`, and callers of `delay()` or `resume()` with the shared lock
(`scheduler-plugin`).

- `delay()` and `resume()` reject with `SchedulerLockUnavailableError` while the lock does not
  answer; a `delay` declared in `jobs` or with `@Delay` stops the start. Catch the rejection and
  call again.
- `getNextRun` rejects while a `delay` job runs; for a running `every` or `cron` job it answers the
  run after the present one.

### Pass plain `data` to scheduled jobs

**Who:** scheduler users who keep state in `job.data`, or pass class instances or functions as
`data` (`scheduler-plugin`).

- Each attempt receives a copy of `data`; keep mutable state outside it.
- `data` must survive `structuredClone`: class instances lose their methods, and a function in it
  rejects the registration.

### Give each recurring schedule its own `id`

**Who:** applications that call `addRecurring` more than once for one job name, or call it on
RabbitMQ or SQS (`queue-plugin`).

- On RabbitMQ and SQS `addRecurring` rejects with `RecurringNotSupportedError`; schedule with the
  scheduler plugin and `queue.add()` instead.
- One schedule is stored per `id`, which defaults to the job name. In one process a second call
  without `id` and with other cron or data is refused; across processes the later call replaces the
  first. Give concurrent schedules their own `id`.

### Register `addRecurring` schedules again and delete the old Redis keys

**Who:** applications with recurring jobs on the `redis` queue adapter (`queue-plugin`).

- Schedules stored by earlier versions are not read: call `addRecurring` for each at startup, and
  add again the ones your code created at run time. Until every replica is upgraded, an occurrence
  can run twice.
- One warning at the start names the old keys: `<prefix>recurring:due` can be deleted;
  `<prefix>recurring:jobs` only when no job is named `recurring`.

### Register one processor per job name (`DuplicateProcessorError`)

**Who:** applications that register two processors for one queue job name — two `process()` calls,
two `processors` entries or two `@Processor` methods — on the queue or Cloudflare Queues, and test
doubles of the queue (`queue-plugin`).

The second registration throws `DuplicateProcessorError` and the first stands; two declared
processors for one name stop the start. Keep one registration per name.

### Set `keyPrefix` or `prefix` on a named queue

**Who:** applications that register `QueuePlugin({ name })` without `keyPrefix` (Redis) or `prefix`
(RabbitMQ) (`queue-plugin`).

A named queue now derives its own place: `queue@<name>:` in Redis, `he.queue@<name>:` on RabbitMQ.
Waiting jobs stay behind, a producer and a worker that name the queue differently no longer meet,
and RabbitMQ permissions tied to the old names no longer fit. To keep the old place, set
`keyPrefix: 'queue:'` or `prefix: 'he.queue'`; otherwise drain the old queue first.

### Keep `maxAttempts` within 1,000,000

**Who:** applications that pass a very large `maxAttempts` or `defaultMaxAttempts` (`queue-plugin`).

A whole number from 1 to 1000000 is accepted; more is refused with a `RangeError` at the call. Lower
the number.

### Expect attempts to be spent (`QueueShutdownError` and lost RabbitMQ deliveries)

**Who:** code that threw `QueueShutdownError` itself to requeue a job, and RabbitMQ applications
that lose a worker or its connection (`queue-plugin`).

- A self-thrown `QueueShutdownError` now spends an attempt; throw a normal error and set
  `maxAttempts` instead.
- A lost RabbitMQ delivery spends an attempt too: with `maxAttempts: 1` the job is dead-lettered
  with `onFailed` and does not run again. Raise `maxAttempts` where a second run is safe; `onFailed`
  can run twice after a refused dead letter and reconnect.

### Prepare RabbitMQ for the shared `QueuePlugin` delay queues

**Who:** applications that delay or retry jobs on RabbitMQ (`queue-plugin`).

- Every worker declares the `<prefix>.delay.*` exchanges and queues before its first poll, also when
  nothing is delayed: give the user configure, write and read rights on `<prefix>.*`, and write on
  `amq.default`. RabbitMQ must be 3.10 or later, with its `stream_queue` feature flag enabled.
- Delays move in 100 ms steps; more than about 310 days refuses `add()` with a `RangeError`. A job
  name keeps at most 199 bytes, with `%`, `.`, `*` and `#` counting three.
- Delete the old `<prefix>.<name>.delay` queues once they are empty.

### Read queue state through `getJob`

**Who:** code and dashboards that read the queue's Redis keys directly, or `getJob().attempts`
between two attempts (`queue-plugin`, `scheduler-plugin`).

- The keys have other names: `<name>:dead:jobs` is `<name>:dead-jobs`, `recurring:*` is
  `schedules*`, and the scheduler lock's keys moved under `keyPrefix`. Read jobs with `getJob` and
  schedules with `listRecurring` instead of the keys.
- Between two attempts `getJob()` reports the attempts started, one less than before; adjust
  comparisons.

### Add `removeRecurring`, `listRecurring` and `signal` to your own implementations

**Who:** own `IQueue` classes and test doubles, tests that build a `ScheduledJob` by hand, and own
RabbitMQ connection wrappers (`queue-plugin`, `common`).

- `IQueue` requires `removeRecurring(id)` and `listRecurring()`; implement both.
- `ScheduledJob` requires `signal`, the attempt's `AbortSignal`.
- The channels of an injected RabbitMQ connection must also provide `assertExchange`, `bindQueue`,
  `bindExchange`, `checkQueue`, `nack` and `on`; a missing one is refused when the adapter connects.

### Upgrade `ws` to 8.23.4 or later

**Who:** Node applications with the optional `ws` package installed (`@setu-ts/runtime`,
`@setu-ts/websocket-plugin`, `@setu-ts/cli`).

- `ws` 8.x below 8.23.4 has High advisories (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525): the other side of a connection can use up memory or
  processor time, or end the process.
- Raise `ws` in your `package.json` to `^8.23.4` and install, so that an older lockfile moves too.
- A Workers project still gets `ws` 8.23.1 through `wrangler`, in its local development server only,
  until `wrangler` updates it.

### Run `setu` in the version your project uses

**Who:** projects on an older Setu-TS release where someone runs a newer `setu`.

`setu add`, `setu generate app` and `setu workspace broker` or `rpc` write packages of the CLI's own
release, so a newer CLI now stops and prints the command to use. Run that command, or upgrade the
project's `@setu-ts` packages first.

### Expect exit `1` when the project refuses a command

**Who:** scripts that read the exit code of `setu`.

Treat `1` as "this project refuses the command" and `2` as "the command is typed wrongly". A missing
member, an unsupported runtime or template, and a file you own in the way now exit `1`.

### Write `build` and `dist` with a leading slash in the ignore files

**Who:** projects made with an earlier `setu new` that have, or may get, a source folder called
`build` or `dist`.

In `.gitignore`, `.dockerignore` and `.prettierignore`, write the generated entries with a leading
slash, such as `/dist/` and `/build/`. Without it the entry also matches folders under `src/`, which
are then missing from Git and from the image. `setu` does not edit these files for you.

### Move a broker address out of `setu.workspace.json`

**Who:** workspaces whose broker address has more than a scheme, host, port and path.

Remove the address from `setu.workspace.json`, set the broker's variable, such as `REDIS_URL`, in
each member's `.env` and in your secret store, then run `setu sync`.

### Rewrite the module indexes with `setu sync`

**Who:** functional and full-stack projects with modules.

Run `setu sync`. It rewrites `src/modules/<name>/index.ts`; controllers and services do not change.
In CI, `setu sync --check` fails when a file is out of date.

A workspace root `Dockerfile` or `.dockerignore` without the CLI's marker line counts as yours.
`setu sync` leaves it alone and prints what it lacks: add those lines, or delete the file and run
`setu sync` to get a new one.

### Remove `MODULE_CONTROLLERS` and `MODULE_SERVICES`

**Who:** class-based projects that still list `MODULE_CONTROLLERS` or `MODULE_SERVICES`.

Once every folder in `src/modules/` has a `<name>.module.ts`, change `setu.config.ts` before you run
`setu sync`:

```typescript
import { MODULES } from './src/modules/index.ts';

DecoratorPlugin({ modules: [...MODULES] });
```

### Repair what `setu.W011` and `setu.W012` name

**Who:** Cloudflare Workers projects, and class-based projects with `@Gateway` classes.

- `setu.W011`: replace the plugin with the `CloudflarePlugin` option or Worker export the finding
  names. The plugin starts on Workers but loses its work.
- `setu.W012`: move the gateway to an `.ingress.ts` file of its own, or add the class to
  `DecoratorPlugin({ ingress: [...] })`.

### Fill `${NAME}` references in environment values only with `'all'`

**Who:** `config-plugin` apps that set `${NAME}` references in real environment variables, or that
have `\$` in a dotenv file.

- Set `ConfigPlugin({ expandVariables: 'all' })` to keep filling references in environment values.
- In a file, `\$` is now read as a plain `$`, so `\${NAME}` stays text. Before, the backslash was
  kept; `expandVariables: false` still keeps it.
- An unknown or circular reference names the variable that holds it.

### Read settings with `get`, not by printing the configuration

**Who:** `config-plugin` apps that serialize the service or pass `default: null`.

- `JSON.stringify(config)` gives `{}`. Read each setting with `get`.
- `get(name, { default: null })` returns `null` for a missing setting instead of `undefined`.
- A name every object has, such as `toString`, reads as missing unless you set it.

### Expect a `percentage` rollout's membership to change once

**Who:** `feature-flags-plugin` apps using `percentage` rollouts.

Users are placed again by a MurmurHash3 hash over 10,000 steps, so some move in or out of a share
once, on this upgrade. Two flags now place users independently, and shares down to 0.01% hold.

### Test with a few users using `percentage: 0`

**Who:** `feature-flags-plugin` apps that kept a `users` list on a flag with `enabled: false`.

```typescript
// Before
{ enabled: false, users: ['qa-1'] }
// After: the users list alone decides
{ enabled: true, percentage: 0, users: ['qa-1'] }
```

### Remove unknown fields and empty lists from a `FeatureFlagsPlugin` flag

**Who:** `feature-flags-plugin` apps that pass flag definitions in code or in a store.

- A flag may carry only `enabled`, `percentage`, `users` and `tenants`; remove anything else.
- Give every `users` and `tenants` list at least one entry.
- In code the definition is refused; from a store the flag is off, the other flags still load, and
  the problem is logged once until the flag loads cleanly.
- Copy only the known fields in your store, not every column, and leave out what is empty or `null`:

```typescript
flags[row.name] = {
  enabled: row.enabled,
  ...(row.percentage != null ? { percentage: row.percentage } : {}),
  ...(row.users?.length ? { users: row.users } : {}),
  ...(row.tenants?.length ? { tenants: row.tenants } : {}),
};
```

### Raise `requestTimeoutMs` when flags take over five seconds to load

**Who:** `feature-flags-plugin` apps on the `database` provider with a slow store.

A load now ends after 5 seconds, and the application does not start when its first load does. Set
`options.requestTimeoutMs` higher, or to `0` for no limit.

### Rename the `config` flag provider to `static`

**Who:** `feature-flags-plugin` apps with `provider: 'config'`.

```typescript
// Before
FeatureFlagsPlugin({ provider: 'config', options: { flags } })
// After
FeatureFlagsPlugin({ provider: 'static', options: { flags } })
```

Replace an import of `ConfigProvider` with `StaticProvider`, and of `ConfigProviderOptions` with
`StaticProviderOptions`.

### Remove unknown `FeatureFlagsPlugin` options

**Who:** `feature-flags-plugin` apps that pass options the plugin does not document.

The unknown option is refused by name when the application starts, in the plugin options and in a
provider's `options`. Remove it, or move it into the arm of the provider it belongs to.

### Expect `false` from `isEnabledAsync` for an unknown LaunchDarkly flag

**Who:** `feature-flags-plugin` apps on LaunchDarkly with `fallbackValue: true`.

Once connected, `isEnabledAsync` and the route guard answer `false` for a flag LaunchDarkly doesn't
know, as `isEnabled` already did. Create the flag there to turn it on.

### Rename `aws-kms` to `aws-secrets-manager` and `cacheTtl` to `cacheTtlSeconds`

**Who:** `secrets-plugin` apps with `provider: 'aws-kms'` or an `options.cacheTtl`.

```typescript
// Before
SecretsPlugin({ provider: 'aws-kms', options: { region: 'us-east-1', cacheTtl: 60 } })
// After
SecretsPlugin({ provider: 'aws-secrets-manager', options: { region: 'us-east-1', cacheTtlSeconds: 60 } })
```

Replace an import of `AwsKmsProvider` with `AwsSecretsManagerProvider`, and of
`AwsKmsProviderOptions` with `AwsSecretsManagerProviderOptions`. The old names are refused with the
new one.

### Replace `SecretsProviderOptions` with the per-provider options types

**Who:** `secrets-plugin` code that imports `SecretsProviderOptions` or passes one provider's
options to another.

- Use the arm's own type: `EnvSecretsOptions`, `AwsSecretsOptions`, `GcpSecretsOptions`,
  `AzureSecretsOptions`, `VaultSecretsOptions`, `CredentialsFileSecretsOptions` or
  `CustomSecretsOptions`.
- Move each option into the `options` of the provider that takes it; an option the chosen provider
  does not take, and any unknown key, is refused by name at construction.

### Include `secrets` in readiness when an outage must withdraw a replica

**Who:** deployments whose orchestrator relied on `/ready` failing during a `secrets-plugin`
provider outage.

```typescript
HealthPlugin({ readiness: { include: ['secrets'] } })
```

Without it the indicator stays in `/health` only, and the last cached values keep serving.

### Name one Vault field with `#`

**Who:** `secrets-plugin` Vault users whose secret paths carry a `#`.

A name with `#` now names a field of the item: `db/main#password` reads the field `password`, and a
name without `#` the field `value`. The last `#` separates the field, so for a path that itself has
a `#`, add the field: `team#1/db` becomes `team#1/db#value`.

### Give the `secrets-plugin` Vault token read as well as write rights

**Who:** `secrets-plugin` Vault deployments whose token could only create and update.

A write reads the item first and sends the version it read, keeping every other field, so Vault
refuses it without read rights on the path. Grant read, or write through a token that has it.

### Point `address` at the active node or a load balancer

**Who:** `secrets-plugin` Vault deployments whose cluster answers with a redirect to another
address.

The client follows one redirect, and only to the configured `address`; a redirect elsewhere refuses
the request. Set `address` to the active node or the load balancer that answers directly.

### Store large `secrets-plugin` Vault numbers as text

**Who:** writers of Vault items whose fields hold numbers that JSON numbers cannot keep exactly.

A write refuses when a field it must keep holds such a number, instead of rounding it. Store the
value as a JSON string.

### Split `JWT_SECRET` on commas into a rotation list

**Who:** `auth-plugin` deployments whose `JWT_SECRET` value contains commas, or spaces or line
breaks at its ends.

- A value with commas is a rotation list now: the first key signs, every key verifies, and each
  needs 32 bytes; spaces around a part are ignored.
- Spaces and line breaks at the ends of a value without commas are ignored too. A key stored with
  them changes, so tokens issued before the upgrade stop verifying.
- To keep a key exactly as it is, commas and spaces included, pass it as `jwt.secret` in code, which
  is never split.

### Count 4xx answers as failures with `isFailure`

**Who:** Apps with a circuit breaker in `ResiliencePlugin`.

A 4xx answer, its gRPC counterpart such as `NotFound`, and a call its caller cancelled no longer
open the breaker. The error needs a `status`, a `statusCode` or a status hint to be recognised; any
other error counts as a failure. To decide yourself:

```typescript
circuitBreaker: { threshold: 5, windowMs: 10_000, resetTimeoutMs: 30_000, isFailure: () => true }
```

### Read errors of a `GrpcPlugin` service by their new code

**Who:** Callers of a service with `GrpcPlugin`.

- An `HttpError` in a handler reaches the caller with the code of its status and no longer as
  `Internal`: 404 is `NotFound`, 403 is `PermissionDenied`, 409 is `Aborted`.
- Its message is sent too when the status is below 500. Remove from it what a caller may not read.
- A handler that throws a `ConnectError` is not affected.

### Set `timeoutMs` for streaming gRPC calls

**Who:** Apps that read a stream through `grpcClient()`.

A streaming call no longer ends after 5 seconds. Set the limit you want on the client or on the
call:

```typescript
grpcClient(services, OrderService, 'orders', { timeoutMs: 5000 });
```

Calls with one answer keep the 5 seconds. A misspelled option of `grpcClient()` or of `clients` now
throws.

### Pass `retryOn` to repeat more gRPC errors

**Who:** Apps that wrap `grpcClient()` calls in `retry` of `ResiliencePlugin`.

Only `Unavailable` is repeated by default. `Unknown`, `DeadlineExceeded`, `ResourceExhausted`,
`Unimplemented`, `Internal`, `DataLoss` and a connection lost during the call no longer are, because
the server may have done the work. For a call that is safe to run twice, name every code to repeat,
`Unavailable` too:

```typescript
const codes = [Code.Unavailable, Code.Internal];
const retry = {
  limit: 3,
  delayMs: 100,
  retryOn: (error: unknown) => codes.includes(ConnectError.from(error).code),
};
```

### Expect 503 and 504 from routes that call with `grpcClient()`

**Who:** Apps whose route lets an error of `grpcClient()` pass.

- `Unavailable` is answered with 503 and `DeadlineExceeded` with 504. Both were 500.
- Update tests, alerts and clients that expect 500.

### Switch on `reflection` in `GrpcPlugin` where you need it

**Who:** Apps whose gRPC service is called with `grpcurl`, `grpcui` or another tool that reads
reflection.

```typescript
GrpcPlugin({ reflection: true, services });
```

Or give the tool the `.proto` file. Reflection lists every service to anyone who can reach the port.

### Check which fields `LoggerPlugin` and `AuditPlugin` mask

**Who:** Apps with `LoggerPlugin` or `AuditPlugin` that set no list of their own.

- The logger masks more names, such as `accessToken`, `client_secret` and `newPassword`.
- The audit trail masks the same names; it masked none before.

To keep a value, give your own list. It replaces ours:

```typescript
AuditPlugin({ storage: 'database', redaction: { fields: { '**.password': 'secret' } } });
```

`{ fields: {} }` masks nothing. To add names to ours, start from `DEFAULT_SECRET_FIELD_PATTERNS` of
`@setu-ts/common`.

### Correct the names in `record.dataChanges.entities`

**Who:** Apps with `AuditPlugin` and `record.dataChanges`.

With Prisma and Drizzle, a name the database does not have refuses the start. Use the name you pass
to `getRepository()`. Other databases have no list of names: a warning at start asks you to check
them.

An app without a `storage` gets a warning too, because its trail is lost at each restart. Choose
one, or set `storage: 'memory'`.

### Read the `status` field of error log lines

**Who:** Log searches and alerts on the error lines of `errorHandler()` and on
`Unhandled request error`.

- `statusCode` is now `status`, as in the request lines.
- The error is one text in `error`, with its causes. `cause` no longer holds the thrown error.
- `stack` is there from status 500 up.
- Every error line has `requestId`, `method`, `path` and `status`, and the trace id when there is a
  trace.

### Set `spanProcessor: 'simple'` in tests that read spans at once

**Who:** Tests and apps with `TelemetryPlugin`, an `otlp` or custom exporter and no `spanProcessor`.

Spans are sent in batches by default. A test that reads its exporter right after a request finds
nothing yet: set `spanProcessor: 'simple'` there. Production needs no change; a crash can lose the
last few seconds. The console exporter still writes each span at once.

### Rename the request span attributes such as `http.method`

**Who:** Dashboards and alerts on the request spans of `TelemetryPlugin`.

| Before             | Now                                                                    |
| ------------------ | ---------------------------------------------------------------------- |
| `http.method`      | `http.request.method`                                                  |
| `http.status_code` | `http.response.status_code`                                            |
| `http.url`         | `url.scheme`, `server.address`, `server.port`, `url.path`, `url.query` |

`service.version` is sent only when you set `serviceVersion` or `OTEL_RESOURCE_ATTRIBUTES`.

### Sum the new `route` label of the HTTP metrics

**Who:** Queries and alerts on the HTTP metrics of `MetricsPlugin`.

`http_requests_total` and the other HTTP metrics have a `route` label, such as `/users/:id`. Sum
over it where you want one value:

```text
sum by (method, status) (rate(http_requests_total[5m]))
```

`MetricsPlugin({ routeLabel: false })` leaves it out.

### Correct metric names and labels that `MetricsPlugin` refuses

**Who:** Apps with metrics of their own.

- A name or label that Prometheus cannot read throws where the metric is created: `my-metric`
  becomes `my_metric`. A histogram has no label `le`, a summary no label `quantile`.
- A metric created without `labels` refuses a label when it is recorded. Name it in `labels`.
- A metric may not have the name of a line another one writes, such as `latency_count` beside a
  histogram `latency`.

### Replace `defaultMetrics` with `httpMetrics`

**Who:** Apps that set `defaultMetrics` in `MetricsPlugin`.

Remove it, or rename it to `httpMetrics`. Both did the same; `httpMetrics` is `true` by default.

### Wrap ready-made HTML in a returned list with `raw()`

**Who:** Views whose component returns a list directly, such as `(p) => p.items.map(…)`.

```typescript
// Before
const Page = () => ['<h1>News</h1>', '<p>None yet.</p>'];
// After
const Page = () => [raw('<h1>News</h1>'), raw('<p>None yet.</p>')];
```

Import `raw` from `@setu-ts/view-plugin`, and use it only for HTML you wrote. JSX, `html` templates
and plain text in the list need no change.

### Expect 503 and 504 from a full `worker-pool-plugin` pool

**Who:** Alarms and clients that look for a 500 when a worker pool is full or a task takes too long.

- Look for `503` when the pool is full (`WorkerQueueFullError`) and `504` when a task takes too long
  (`WorkerTaskTimeoutError`).
- To answer otherwise, catch the error in the handler and send your own response.

### Give each command and query of `cqrs-plugin` one handler

**Who:** applications with two handlers for one command or query type, in `commandHandlers`,
`queryHandlers`, or methods with `@CommandHandler` or `@QueryHandler`.

Only the last of the two ran before. Now the start stops and names both:

- Remove the handler you do not need, or give it another `type`.
- To replace a handler on purpose, for example in a test, call `commandBus.register(type, handler)`.
  It still replaces the earlier one.

### Send JSON from `inject()` as an object

**Who:** Tests that call `inject()` with a JSON string as `body` and no `content-type`.

```typescript
// Before
await app.inject({ method: 'POST', url: '/users', body: '{"name":"Ada"}' });
// After
await app.inject({ method: 'POST', url: '/users', body: { name: 'Ada' } });
```

Or keep the string and add `headers: { 'content-type': 'application/json' }`.

### Correct the option names of `rest-starter` and the other starters

**Who:** Apps whose start is now refused with "is not an option of the starter".

- Correct the spelling. The message lists the names of the REST options.
- Remove a name the starter does not have, and register that plugin with `app.register(...)`.

### Move time in scheduler tests with `createTestClock()`

**Who:** Tests that use a runner's fake timers with the scheduler or other plugins.

```typescript
const clock = createTestClock('2026-01-01T00:00:00Z');
const app = await createTestApp({ app: createApp(), overrides: [clock.plugin] });
await clock.advance(60_000);
```

Fake timers that replace only `setTimeout` leave the steady clock standing still, so an interval job
does not run.

### Let `idempotency-plugin` keys of multipart forms run out

**Who:** Apps with `idempotency-plugin` whose clients repeat multipart forms across the update.

A form is now compared by its fields, not by its raw bytes. A key stored before the update answers
`422` when its form is sent again.

- Update when few repeats are expected. A new key runs the handler again, so a client should not
  send one for a form that was already processed.
- The answers end when the stored keys expire.

### Install one version of `@setu-ts/decorator-plugin`

**Who:** Apps whose start is refused with "another installed copy of @setu-ts/decorator-plugin".

The application refuses to start when it can tell that a class was decorated by one installed copy
of the package while `DecoratorPlugin` comes from another. Run `pnpm why @setu-ts/decorator-plugin`,
point every package at the same version, and install again. With `autoDiscover`, a file that exports
such a class is skipped with a warning.

### Load `.env.local` in a generated Node project

**Who:** Node projects made with `setu new` or `setu generate app` whose configuration loads `.env`
or names no file.

Add the second flag to `start`, `start:dev`, `start:debug` and any migration script, so they read
the same files as plugin commands do now. A later flag wins:

```text
--env-file-if-exists=.env --env-file-if-exists=.env.local
```

In `prisma.config.ts`, put `'.env.local'` before `'.env'` in the file list. For Drizzle, delete
`drizzle.config.ts`, run `setu add database --type drizzle --dialect <yours>` again, and put your
own edits back. With the devtool, change the `dev` script too. Delete a `.env.local` you do not want
read. A project whose `envFilePath` names other files is unchanged.

### Exempt gRPC `reflection` from form CSRF yourself

**Who:** Full-stack workspace members that serve gRPC with `reflection: true`.

`setu sync` removes the reflection path from `csrfExclusions()`. Add it in the member's
`setu.config.ts`, or `grpcurl` gets a 403:

```typescript
exclude: [...csrfExclusions(), /^\/grpc\.reflection\.v1\.ServerReflection\/[A-Za-z_]\w*$/],
```

## 0.14.1

### Send request bodies without `Upgrade` on Node

With a WebSocket router installed, a Node server now answers 400 to an upgrade request that carries
a body, such as a POST asking for `h2c`, instead of dropping the body. A client that sends one
should send the same request without the `Upgrade` and `Connection: Upgrade` headers.

<!-- version:history -->

## 0.14.0

### Use a non-blank `@Subscribe` topic

A blank or whitespace-only `@Subscribe` topic now refuses `start()` in the startup pre-pass; rename
the topic.

### Align JSON responses with their schemas (`ResponseSchemaError`)

**Who:** routes that declare parseable response schemas, including schemas declared for API
documentation.

- Register `ValidationPlugin` or another response schema provider. Without one, a parseable
  declaration refuses startup. Use branded JSON Schema or documentation metadata for
  documentation-only declarations.
- Make each JSON body match its declared status schema. A mismatch becomes a server error. The
  schema's parsed output is serialized. Framework error writers bypass shaping.
- The plugin strips extra keys for a top-level object it can rewrite. Nested schemas, unions and
  transforms retain their own behavior.

### Rename colliding metric names (`_total`)

Rename one metric and update its queries. Metric registration reserves the OpenMetrics family and
each counter's `_total` sample name across exposition formats.

### Encode hashes in route patterns as `%23`

Use `%23` in the route pattern and request path for a literal hash. Registration refuses raw `#`.

### Use a supported retry `backoff`

Replace unknown `backoff` values with `'fixed'` to keep the previous fixed waits, or use
`'exponential'`. The resilience plugin and SDK now refuse unknown values with `RangeError`.

### Review retry defaults (`WrapOptions.retry`)

**Who:** resilience and SDK consumers with retry policies, and custom resilience providers.

- Set `jitter: 'none'` to restore deterministic exponential waits. The computed delay is capped by
  `maxDelay` or the timer ceiling (2,147,483,647 ms). In the SDK, set `maxRetryAfterMs` explicitly
  to keep a separate limit for delta-seconds `Retry-After`.
- In resilience, set `retryOn: () => true` to retry failures such as 400 or 404 again. Caller
  cancellation still stops retries. The SDK keeps its own HTTP retry eligibility rules.
- Custom providers must accept partial objects in `WrapOptions.retry`. Merge them over your default
  policy and require `limit` and `delay` when no default supplies them.

### gRPC client errors stop the default retry (`retryOn`)

**Who:** resilience users whose retried calls are gRPC clients.

- A gRPC client error carries a retry hint the default predicate reads first: it repeats
  `Unavailable`, `DeadlineExceeded`, `ResourceExhausted`, and stops on `NotFound`,
  `InvalidArgument`, `PermissionDenied` and the other caller faults. A fault the SERVER never
  answered — a connection reset or another transport fault — is still retried, as is a refused
  stream or drain 503; the excessive-load refusal is NOT: marked final.
- An application that relied on repeating those faults passes `retry: { retryOn: () => true }` to
  its `wrap` — which needs the plugin's `defaultRetry`, or `limit` and `delay`
  (`retry: { retryOn: () => true, limit: 3, delay: 100 }`), since a partial policy without
  `defaultRetry` throws.

### Implement `policy` in custom resilience services

**Who:** custom `IResilienceService` implementations and hand-built test doubles.

Add `policy(options)` returning `{ execute(fn, signal?) }` that builds the pattern chain once and
shares it across calls, with the same resolution, validation and error classes as `wrap`.
Applications using `ResiliencePlugin` change nothing.

### Sync workspace members for `transportPlugins({ grpc })` (`setu sync`)

**Who:** workspace projects.

- Every member's generated `src/transport/index.ts` changes, so `setu check` reports drift until
  `setu sync` runs. Run it once at the workspace root.

### Expect canonical base64url in verified tokens (`base64url`)

**Who:** applications verifying outside-issuer JWTs, replaying tokens issued elsewhere, resolving
tenants from JWT payloads, or receiving padded passkey/WebAuthn ceremony fields.

- Signed values, every verified JWT segment, refresh tokens, session cookie segments and
  passkey/WebAuthn fields (`clientDataJSON`, `attestationObject`, `authenticatorData`, `signature`)
  decode as canonical base64url only: alphabet `A-Z a-z 0-9 - _`, no `+`, `/` or `=` padding, spare
  bits zero. Other spellings are refused like tampering: `signed.verify` answers `malformed`, JWT
  verification rejects, a reset link answers `invalid`, a cookie yields an empty session.
- Outside issuers and passkey clients must stop padding base64url fields (`=`); Setu-minted tokens
  keep verifying. `jwt.decode()` reads only the payload segment and answers `null` for non-canonical
  payloads, so `JwtResolver` resolves no tenant; verification checks every segment canonically.

### Narrow `MiddlewareLike` before calling it

**Who:** code that consumes a `MiddlewareLike` value as a callable middleware function.

- Check for a capability token (`typeof value === 'string'`) before calling it; `MiddlewareLike` now
  includes `CapabilityToken`. Decorator callers pass tokens without changing anything.

### Split gateway handlers by event name (`@OnMessage`)

**Who:** gateway authors moving dispatch logic out of an existing message handler.

Keep bare `@OnMessage` for the fallback. Give each named event its own `@OnMessage('event')`
binding. Startup refuses two handlers for the same event name or two fallback handlers.

### Review the sampling policy (`sampling.parentBased: false`)

**Who:** apps using the telemetry plugin's built-in tracer provider.

The sampling ratio applies to root spans, and a child keeps its parent's sampling decision. Set
`sampling: { type: 'traceidratio', ratio: 0.1, parentBased: false }` to apply the bare ratio
sampler, substituting your previous ratio. Without a `sampling` option, spans were always sampled;
set `sampling: { type: 'traceidratio', ratio: 1, parentBased: false }` to keep that. Public-facing
services should strip or regenerate an inbound `traceparent` at the edge proxy, so callers cannot
force sampling.

### Add baggage to the transactional outbox (`baggage`)

**Who:** SQL-backed transactional outboxes.

Apply the matching DDL using your outbox table name. Add the nullable field to the application's
registered Drizzle table or Prisma model as well. SQL adapters reject fields missing from the
registered entity.

```sql
-- PostgreSQL
ALTER TABLE setu_outbox ADD COLUMN baggage text;
-- SQLite
ALTER TABLE setu_outbox ADD COLUMN baggage TEXT;
-- MySQL
ALTER TABLE setu_outbox ADD COLUMN baggage TEXT NULL;
```

In Drizzle, add `baggage: text('baggage')` using the database dialect's `text` builder. In Prisma,
add `baggage String?` (with `@db.Text` for MySQL) and regenerate the client.

### Update Node and OpenTelemetry peers (`@opentelemetry/sdk-trace`)

**Who:** Node CLI users and applications exporting traces or preloading instrumentation.

- Upgrade to a supported Node release. The startup floor is 22.15.0 and the supported range is
  `^22.23.4 || ^24.22.1 || >=26.12.1`.
- Replace the trace base SDK dependency with `@opentelemetry/sdk-trace@^3.1.2`. Use
  `@opentelemetry/resources@^3.1.2`, `@opentelemetry/api@~1.10.0`,
  `@opentelemetry/context-async-hooks@^3.1.2` where used, and
  `@opentelemetry/exporter-trace-otlp-http@^0.302.0` for OTLP/HTTP. Match instrumentation peers to
  the manifest. Preview `setu add telemetry` before updating a CLI-generated preload.
- In custom SDK setups, construct `TracerProvider` with its resource, sampler and processors. Where
  you used `register()`, call `trace.setGlobalTracerProvider`, install a global context manager and
  set a global W3C propagator.

### Send valid `Accept` quality values

**Who:** clients sending custom `Accept` headers.

Send RFC 9110 quality values. Use `q=0.5` in place of `q=.5` or `q=5e-1`, and round `q=0.1234` to at
most three fractional digits. Invalid ranges are ignored by static files, GraphQL, the metrics
endpoint, media-type versioning and `respondByAccept`. Auth redirects, session HTML cache marking
and static SPA fallback require an explicit positive-quality HTML range.

### Update custom `IRouterApi` and OpenAPI services

**Who:** custom providers and manually built test doubles for the router, signed values and OpenAPI
contracts.

Implement `IRouterApi.urlFor`, `IRouterApi.methodFor` and `IRouterApi.prefixesVersionsInPaths()` in
router implementations. Named routes must be unique across bindings. With URI versioning, place the
version on the route definition and remove any version prefix you already prepended to that same
path. Implement `IOpenApiService.getDocument(name)` for named OpenAPI documents. Implement
`ISignedValues.signRoute(name, params, options)` by looking up the URL and signing it with the
registered route method. Add `duplicate-name` and `invalid-version` cases to exhaustive
`RouteRegistrationError.reason` switches.

### Generated Workers queues take the project name and a `deadLetterQueue`

**Who:** Workers projects generated before this release (`@setu-ts/cli`'s microservice template).

Point the `MESSAGES` and `JOBS` producers at `<name>-messages` and `<name>-jobs`, and add their
consumers in `wrangler.toml` and `case` arms in `src/index.ts` beside the old ones. Add a `JOBS_DLQ`
producer on `<name>-jobs-dlq`, `max_retries = 3` and `dead_letter_queue = "<name>-jobs-dlq"` on the
new jobs consumer, `max_batch_size = 10` on the new messages consumer, and
`queue: { binding: 'JOBS', maxRetries: 3, deadLetterQueue: 'JOBS_DLQ' }` in `setu.config.ts`. Create
the queues:

```bash
npx wrangler queues create <name>-messages
npx wrangler queues create <name>-jobs
npx wrangler queues create <name>-jobs-dlq
```

Deploy. Once the old queues stay empty, remove their consumers and `case` arms and redeploy, then
detach and delete them (if no other Worker binds them):

```bash
npx wrangler queues consumer remove messages <worker>
npx wrangler queues consumer remove jobs <worker>
npx wrangler queues delete messages
npx wrangler queues delete jobs
```

New projects need nothing.

### `streamTimeout` bounds the SSR render and `onError` logs once

**Who:** full-stack projects generated before this release (`@setu-ts/cli`).

- Add `export const streamTimeout = 5_000;` and render under
  `AbortSignal.any([request.signal, AbortSignal.timeout(streamTimeout + 1_000)])`: the bound reaches
  a RETURNED loader promise — deferred data streamed with `<Await>` — ending the render one second
  after the data stream stops. A loader that AWAITS a never-settling promise holds the request
  before the entry runs.
- `onError` calls the module's `handleError` once the shell has rendered, keeping a pre-shell error
  until it resolves — a pre-shell `<Suspense>` throw once answered 500 unlogged; a rejecting render
  stays React Router's report. A client that leaves is the kernel's 499; a render timeout logs once
  per request, not once per pending `<Suspense>` boundary.

New projects get both.

### Deno `deno.json` gains `unstable` and a locked `check`

**Who:** Deno projects generated before this release (`@setu-ts/cli`).

- Add `"unstable": ["no-legacy-abort"]` to `deno.json` (the workspace root's; a member's copy only
  warns).
- Pin `@setu-ts/cli` exactly under both `@setu-ts/cli` and `npm:@setu-ts/cli` (each member's
  `deno.json` in a workspace), and run `check` as
  `deno run --allow-read --allow-env --allow-run --allow-sys npm:@setu-ts/cli check`, so the CLI
  resolves from `deno.lock` instead of `-A --no-lock`.
- Refresh the Dockerfile (root `setu sync`; standalone: copy the `frontend` stage from a fresh
  `setu new`). It caches only that pin, for a `check` running the bare `npm:@setu-ts/cli`; otherwise
  the `check` stage fetches the CLI without the token.

### The generated signal loop takes `SIGHUP` and passes `drainTimeoutMs`

**Who:** projects with the generated `main.ts`, full-stack `dev.ts` or the devtool's `main.dev.ts`
(`@setu-ts/cli`).

<!-- version:history -->

- Loop over `SIGTERM`, `SIGINT` and `SIGHUP`, and install the loop before `app.start()` so a signal
  during the start can cancel it.
- Pass `drainTimeoutMs: 10_000` to `app.start()`, and treat `StartCancelledError` — `start()`
  rejected because `stop()` was called — as a clean stop: one info line, exit 0.
- A devtool project: re-run `setu devtool enable` (in a workspace, `setu devtool enable <member>`
  from the root), which rewrites an unedited 0.13.0 entry.

New projects get the loop. Queue 10 s + kernel 10 s + 5 s hooks fit the generated 30 s grace minus
the 5 s pre-stop sleep, with or without `QueuePlugin`.

### Workers projects gain a compatibility date, the request-signal flag and `waitUntil`

**Who:** Workers projects generated before this release (`@setu-ts/cli`).

- Set `compatibility_date = "2026-10-23"` and
  `compatibility_flags = ["nodejs_compat", "enable_request_signal"]` in `wrangler.toml`: the date
  matches the pinned workerd, and the flag is what lets a client abort reach the kernel at this
  date.
- Pass the factory's `waitUntil` parameter to `RuntimePlugin` in `setu.config.ts`
  (`{ env, ...(waitUntil ? { waitUntil } : {}), maxBodyBytes: 1_048_576 }`), so post-response work
  stays alive; `CloudflarePlugin` falls back to it. The parameter arrives from `src/index.ts`; where
  `setu.config.ts` names it `_waitUntil` — the underscore marks one nothing reads — rename it to
  `waitUntil` first.

New projects get both.

### The full-stack `csrfContext` is a getter, so a page without a form sets no cookie

**Who:** full-stack projects generated before this release (`@setu-ts/cli`).

`setu.config.ts` set the CSRF token on every request; it now sets a getter —
`context.set(csrfContext, () => getCsrfToken(ctx))` — and the app's `getCsrfToken` calls it, so the
token is minted only when a page renders a form. A page that renders none sets no cookie. Type the
key `contextKeyFor<(() => string) | null>('app.csrf', null)` in `app/server/context-keys.server.ts`,
and end `getCsrfToken` — which lives in `app/server/session.server.ts` — with
`requireValue(context.get(csrfContext), 'CSRF token')()`.

New projects get it.

### Bare `setu generate` exits `2` again

**Who:** scripts that call bare `setu generate` and branch on its exit code (`@setu-ts/cli`).

The schematics list prints on stderr and the command exits `2`, a usage error. The earlier step
[The `setu` CLI refuses unknown flags, and bare `setu generate` exits 0](#the-setu-cli-refuses-unknown-flags-and-bare-setu-generate-exits-0)
records the `0` exit this reverses. Explicit `--help` still prints the same list on stdout and exits
`0`.

### `setu check --strict` fails on a stale brief

**Who:** CI steps running `setu check --strict` or `setu agents --check` in projects with a
`setu agents` brief (`@setu-ts/cli`).

`setu check` now reports `setu.W008` when an `AGENTS.md` brief's `setu agents` section differs from
what this CLI renders (the heading's version stamp aside); `--strict` fails on it. Project and
member briefs gain a `## Corrections` section and an `llms.txt` pointer, and the full-stack rules
changed, so those briefs differ and `setu agents --check` exits `1` until `setu agents` rewrites
them; that command has no silences. Under `setu check` you can instead silence W008 in
`.setu-ts/check.json`; the [CI recipe](./cli-check.md#wiring-check-setu-check-and-setu-sync) runs
with `--strict --no-silence`, so silences do not help there.

### `setu check` and `setu sync` stderr gain two pointer lines

**Who:** scripts that parse the findings `setu check`, `setu build` or `setu sync` print to stderr.

The first finding of each id in a run now prints two more lines, `Docs:` and `Repair:`, indented two
spaces after any `<member>: ` prefix. Skip a line that, once that prefix and the leading spaces are
trimmed, starts with `Docs:` or `Repair:`, or read `setu check --json`, which prints the findings as
data.

### `--dir` naming a file is refused

**Who:** scripts passing `--dir` a path that is a file, and CI checking the exit code
(`@setu-ts/cli`).

Every built-in command now refuses `--dir <file>` with a named error and exits `1`. `setu build`,
`setu client`, `setu credentials init` and `setu commands` exited `2` (a usage error) before, so a
script checking the code sees `1` now.

### `setu build` refuses a task reference whose file does not exist

**Who:** projects whose build passed with a stale `*.task.ts` reference (`@setu-ts/cli`).

A reference that parses but names no file on disk now refuses the build, naming the file and line.
Fix or delete the stale path; a build that references existing task files is unaffected.

### `setu adopt` refuses files it cannot inspect

**Who:** `setu adopt` with an unreadable file; CI checking the code (`@setu-ts/cli`).

Before moving, `setu adopt` refuses a write target, manifest, marker or config it reads and cannot
inspect, a malformed manifest, and a non-regular move source — exit `1` where some exited `0`
before. Link refusals are unchanged. Fix the file or replace the link and run again. Files move by
rename at any size; only a cross-device move falls back to a copy, which needs a readable file of at
most 1 MiB, and a dry run cannot tell a move crosses devices.

### Unknown request methods are recorded as `_OTHER`

**Who:** dashboards and alerts query `http.method` on spans from `@setu-ts/telemetry-plugin`.

An unknown request method — `PROPFIND`, or the lower-case `patch` that `IApplication.dispatch()`
keeps — is now recorded as `http.method: _OTHER`, with the raw value, cut to its first 64
characters, in `http.request.method_original`. A query filtering `http.method` for the raw value
matches nothing now; add an `_OTHER` branch or read `http.request.method_original`.

### `idempotencyHeader` replaces the required key header option

**Who:** projects with a generated client whose document declares a required idempotency-key header
(`@setu-ts/sdk`).

Regenerate the client, then move a key passed through `opts` to the trailing `request` parameter —
or pass no key:

```typescript
// Before: the required key header was a field of the operation's opts
api.createOrder({ body, idempotencyKey: 'k' });
// After: the caller's key is the trailing request parameter's, or omitted — the client supplies one
api.createOrder({ body }, { idempotencyKey: 'k' });
api.createOrder({ body });
```

- The generated method sends the header itself, and the client supplies a key from
  `ClientOptions.idempotency.generateKey` when configured, else the default generator.
- A keyed operation with no body, query or other header parameter loses its `opts` argument:
  `request` follows the path parameters.
- The operation is keyed: its retries cover any method, including `409`.

### Generated clients return a `Blob` for non-JSON 2xx bodies

**Who:** callers of a generated client whose document declares a non-JSON 2xx media type
(`@setu-ts/sdk`).

- A non-JSON 2xx body (for example `application/octet-stream`) now arrives as a `Blob` in `data`,
  where it was `undefined` before; read it with `blob.arrayBuffer()`.
- `+json` 2xx media types render their schema; `*/*` and `application/*` render `unknown`; every
  other media type, ranges such as `text/*` and `image/*` included, renders `globalThis.Blob`; an
  event-stream body is never read whole.
- Hand-written `client.request` calls are unchanged unless they set the new `binaryResponse` flag.

### `http.route` and span names use the route template

**Who:** dashboards, alerts and trace queries keyed on server span names or `http.route`
(`@setu-ts/telemetry-plugin`).

- A server span starts as the bare method (`GET`, or `HTTP` outside the known set) and is renamed
  `{method} {route template}` (`GET /users/:id`) once the kernel matches a route; `http.route`
  carries the template, never the raw path.
- A request answered before dispatch — a 404, or a later global middleware responding — keeps the
  bare method and no `http.route`.
- Update views and alerts keyed on raw paths such as `/users/42`.
- Trace diagnostics `operations` lists must name the final span: the template form when matched, the
  bare method otherwise; a sampler reading the name at start sees the bare method.

### Binary frames go to `onBinary` or `onError`

**Who:** `createRealtimeClient` consumers whose server can send binary frames (`@setu-ts/sdk`).

- A binary frame now reaches `onBinary` as an `ArrayBuffer` in arrival order; before, non-string
  frames were dropped.
- Without `onBinary`, the frame is reported through `onError` instead of being dropped silently.
- Text frames and `onMessage` are unchanged, except that a text frame or heartbeat arriving while a
  Blob frame is read waits for that read, so frames stay in arrival order; a heartbeat reply whose
  send fails is reported through `onError`.

### `maxAttempts` counts consecutive failed connections

**Who:** realtime and SSE clients with a bounded `reconnect.maxAttempts` (`@setu-ts/sdk`).

- `maxAttempts` now caps consecutive failed or short-lived (under 5 seconds) connections: a
  connection that stays open at least 5 seconds resets the budget, so healthy sessions no longer
  exhaust it, and the next delay returns to the base.
- The SSE delay after a reset is the server's `retry:` value when one was received, else the
  configured base, clamped by `maxDelayMs`; a connection accepted and closed at once still exhausts
  the budget.

### A custom `IQueue` implements `getJob` and the job controls

**Who:** code that implements `IQueue` or builds an `IJob` itself, test doubles included
(`@setu-ts/common`).

- Give every `IJob` a `signal: AbortSignal` and an `updateProgress(progress)` returning a promise.
- Add `getJob(name, id)` to the queue; reject with `JobStateUnavailableError` when it keeps no job
  records.
- A processor may now return a value; type a wrapper that forwards it as `unknown`, not `void`.

### `IngressKind` includes `messaging-batch`

**Who:** custom `IIngressBehavior` implementations with exhaustive ingress-kind switches.

Add a `'messaging-batch'` case to the switch. It receives a batch array as the payload.

### NATS streams capture the `_setu_sched` subject space

**Who:** applications using scheduled delivery (`PublishOptions.delayMs`) with the NATS broker
(`@setu-ts/messaging-plugin`).

A stream the broker creates now also captures the stream's own schedule subject space,
`_setu_sched.<stream>.>`, with `allow_msg_schedules: true`. The framework never updates an existing
stream in place, so a stream created before this release refuses its first delayed publish with
`ScheduledDeliveryUnsupportedError`, naming both settings. Add `_setu_sched.<stream>.>` and
`allow_msg_schedules: true` to the existing stream's configuration, or delete the stream and let the
broker recreate it. A stream name is one subject token — it may not contain `.`, `*`, `>`, `/`, `\`
or whitespace — because the schedule space embeds it.

### The reserved `x-opt-` header prefix

**Who:** applications publishing headers whose names start with `x-opt-`
(`@setu-ts/messaging-plugin`).

`x-opt-` is now a reserved publish-header prefix — the AMQP message-annotation space that RabbitMQ
quorum queues (`x-opt-delivery-time`) and Azure Service Bus (`x-opt-scheduled-enqueue-time`) read —
so `publish` refuses those names with `RangeError: publish options header "…" is reserved`. Rename
the headers. Workers also drop reserved headers on messages already in flight.

### A custom `IWorkerHandle` receives a `transfer` argument

**Who:** applications implementing `IWorkerHandle` or a custom worker host (`@setu-ts/common`,
`@setu-ts/runtime`, `@setu-ts/worker-pool-plugin`).

`IWorkerHandle.postMessage` gained an optional second parameter, the transfer list. An
implementation that ignores it still compiles and runs — buffers are then copied, never moved — so
`WorkerRunOptions.transfer` silently does nothing there. To support transfer, post the list as the
second argument (Node's `transferList`, the web `{ transfer }` option), and accept the transfer list
a task's `transferable()` reply carries.

### A RabbitMQ `.ready` queue is declared with `x-max-priority`

**Who:** every application using the RabbitMQ queue adapter (`@setu-ts/queue-plugin`).

The `<prefix>.<job>.ready` queue is now asserted with `x-max-priority: 9`, so a `.ready` queue
created before this release fails to redeclare with `PRECONDITION_FAILED` and the consumer refuses
to start. Delete each `.ready` queue before upgrading — the jobs waiting in it are lost. The
`.delay` and `.dead` queues are unchanged and keep their jobs.

### A custom `IFileSystem` needs `rename` for a local `put`

**Who:** applications that give the runtime their own `IFileSystem` and store through the `local`
storage provider (`@setu-ts/common`, `@setu-ts/storage-plugin`).

The `local` provider's `put` now writes a temporary file beside the object and renames it into
place, so a file system without the optional `rename(from, to)` fails every `put` with
`StorageOperationUnsupportedError`. Add a `rename` that moves a file and replaces an existing
destination, as the Node, Deno and Bun adapters do.

### A sparse `to`, `cc`, `bcc` or `attachments` list is refused

**Who:** code that sends mail with a `to`, `cc`, `bcc` or `attachments` array that has missing
entries (`@setu-ts/mail-plugin`).

`send` and `sendTemplate` now refuse such an array with
`TypeError: Mail <field> must be a list without holes`. Compact the list first:
`list.filter(() => true)` keeps every present entry and drops the holes, since `filter` skips them.

### A mail `cc` or `bcc` must be an array

**Who:** code that sends mail with a `cc` or `bcc` that is a `Set`, another iterable, a lone string
or `null`, or a `to` that is neither a string nor an array (`@setu-ts/mail-plugin`).

`send` and `sendTemplate` now refuse such a `to` with
`TypeError: Mail to must be a string or a list` and such a `cc` or `bcc` with
`TypeError: Mail <field> must be a list`. Pass an array: `Array.from(value)` for an iterable,
`[address]` for a lone address.

### Mail recipients, `from` and `subject` must be strings

**Who:** code that sends mail with a `to`, `cc` or `bcc` entry that is not a string, a non-null
`from` or a configured default sender (`defaults.from`) that is not a string, or a present `subject`
that is not a string (`@setu-ts/mail-plugin`).

`send` and `sendTemplate` now refuse such an entry with
`TypeError: Mail <field> entries must be strings`, such a `from` with
`TypeError: Mail from must be a string`, and such a `subject` with
`TypeError: Mail subject must be a string`. Pass strings: convert each entry to its address string,
pass the sender's bare address, and pass `String(subject)`.

### Generated `/api` routes are behind sign-in

**Who:** callers of a generated full-stack `/api/<name>` route, and tests that call one anonymously
(`@setu-ts/cli`'s `setu g module`). For modules generated from now on; existing modules keep their
routes open.

Callers send a signed-in session cookie, plus its CSRF token on an unsafe method. Without sign-in, a
GET or a token-carrying unsafe request answers a Problem Details 401; an unsafe request without the
token answers 403 from the CSRF check first. `setu g module` with `/api` routes wrote
`src/shared/require-signed-in.ts` once and never overwrites it; to serve a route anonymously, remove
`middleware: [requireSignedIn]` from that route and drop the generated e2e test's 401 checks.

### `signedSession` is now `anonymousSession`

**Who:** tests that import `signedSession` from the generated `test/support/session.ts`, including
the `*.e2e.test.ts` files earlier `setu g module` runs wrote (`@setu-ts/cli`'s full-stack projects).

Rename each import: `anonymousSession` returns the cookie and CSRF token of a first visit, the same
way `signedSession` used to. `signedInSession()` keeps its name. The next `g module` rewrites
`session.ts` and drops the old name, so an older e2e test fails at import until renamed. A
`session.ts` you edited is yours — `setu` refuses to overwrite it without its `Regenerated by setu`
line: rename the import there by hand, restore the first line
`// Regenerated by setu g module; do not edit this file.`, or delete it to let `g module` rewrite
it.

### Interrupted commands exit `143` or `129`

**Who:** scripts and CI that read a `setu` exit status (`@setu-ts/cli`).

An interrupted command now rolls its writes back on SIGTERM and SIGHUP as SIGINT always rolled them
back. The exit status names the signal: 143 for SIGTERM, 129 for SIGHUP, 130 for SIGINT. A script
that treats only 130 as "interrupted" must also accept 143 and 129. A second signal now ends a hung
command at once (outside a file transaction), and a repeat of the same signal within 100 ms counts
as one.

### `MainRuntime` requires `hrtime`

**Who:** code that builds a `MainRuntime` for `runMain` by hand (`@setu-ts/cli`).

`MainRuntime` now requires `hrtime` — monotonic milliseconds — which the signal boundary reads to
tell a duplicate Ctrl-C delivery from a real second press. `nodeRuntime()` already supplies it; a
hand-built runtime must add it.

### `setu.E020` reports an unlisted module class

**Who:** class-based projects whose `setu check` now fails (`@setu-ts/cli`'s `setu check`).

`setu check` reports `setu.E020` for each exported `@Injectable` or `@Controller` class in a
class-based module's `*.service.ts` / `*.controller.ts` files that its `@Module({ … })` does not
list. It reports nothing for a list it cannot read: anything but a plain array of direct imports
from those files or classes declared in the module file.

- List the class in the `providers` or `controllers` array the finding names; or
- silence it in `.setu-ts/check.json`: `"silence": ["setu.E020"]` silences every instance, and
  `{ "id": "setu.E020", "path": "<the class's file>" }` silences that class's file.

### MongoDB ranges move to `^7.8.0`

**Who:** applications using `DatabasePlugin({ type: 'mongodb' })`, or the MongoDB idempotency or
inbox/outbox stores (`@setu-ts/database-plugin`, `@setu-ts/idempotency-plugin`,
`@setu-ts/messaging-plugin`).

Install `mongodb@^7.8.0`. The 7.x driver requires Node.js 20.19 or newer and MongoDB server 4.4
(wire version 9) or newer.

### `IPluginContext.options` is removed

**Who:** plugins that read `ctx.options`, and tests that build an `IPluginContext` by hand
(`@setu-ts/kernel`, `@setu-ts/common`).

```typescript
// Before
export const MyPlugin = (options: MyOptions): IPlugin => ({
  name: 'my-plugin',
  version: '1.0.0',
  register(ctx) {
    start(ctx.options);
  },
});

// After: the factory's closure holds the options
export const MyPlugin = (options: MyOptions): IPlugin => ({
  name: 'my-plugin',
  version: '1.0.0',
  register() {
    start(options);
  },
});
```

Delete `options` from hand-built `IPluginContext` objects in tests; a cast such as
`as unknown as IPluginContext` hides the stale property from the type check.

### `stop()` can reject

**Who:** code that stops an application, and plugins with shutdown hooks (`@setu-ts/kernel`,
`@setu-ts/runtime`).

- Every stopping, shutdown and close hook runs even when one fails, one failure rejects `stop()` as
  itself, several together as an `AggregateError`. Handle the rejection where you assumed `stop()`
  resolves.
- A close hook registered inside `onClose` no longer runs in that phase; call the cleanup directly.

### `EnvVarSpec.default` is written into the environment

**Who:** plugins that declare environment defaults (`@setu-ts/kernel`).

- A default that fails its `type` now fails the start; correct the default.
- Two plugins with different defaults for one absent variable fail the start; agree on one.
- `ctx.config.get()` still does not see the default: the ConfigPlugin reads the environment when it
  registers.

### `router.group()` takes two arguments

**Who:** routes that passed a third argument to `router.group()` (`@setu-ts/kernel`).

```typescript
// Before
router.group('/admin', (r) => r.get('/users', listUsers), requireAdmin);

// After
router.group('/admin', (r) => r.get('/users', { handler: listUsers, middleware: [requireAdmin] }));
```

### `@Render` needs a view engine the root container can build

**Who:** applications with a `@Render` route (`@setu-ts/decorator-plugin`).

A request-scoped view engine, or one whose constructor throws, now fails the start instead of
answering 500 on every rendered page. Register the engine as a singleton.

### One `@OnOpen`, `@OnMessage` and `@OnClose` per gateway

**Who:** WebSocket gateways (`@setu-ts/decorator-plugin`).

A gateway with two handlers for one event is refused at start. Dispatch inside one handler instead.

### A custom `IValidationService` implements `validateAsync`

**Who:** a custom validation service, or a `ValidationService` subclass that overrides `validate`
(`@setu-ts/validation-plugin`).

The validation middleware parses Zod schemas asynchronously and calls `validateAsync` first, so
behaviour your `validate` adds (a transform, logging) no longer runs on routes. Implement or
override `validateAsync` as well.

### Starter OpenAPI documents reference `ProblemDetails`

**Who:** microservice and full-stack projects, and custom `build*Plugins()` compositions
(`@setu-ts/microservice-starter`, `@setu-ts/full-stack-starter`).

`createMicroserviceApp`, `createFullStackApp` and `createFullStackAppFromConfig` install the RFC
9457 `errorHandler`, so error responses in their documents change. A composition that installs that
handler itself passes `{ errorHandlerInstalled: true }` to its `build*Plugins()` call.

### `LaunchDarklyContext` is a union

**Who:** code reading `.key` on a `LaunchDarklyContext`, or checking `.kind === 'user'`
(`@setu-ts/feature-flags-plugin`).

`LaunchDarklyContext` is now `LaunchDarklyUserContext | LaunchDarklyMultiContext`: with a `tenantId`
the provider sends LaunchDarkly a multi-context, so narrow first. Target tenants in LaunchDarkly
with its own context kind `tenant`.

### `createFlagGuard` refuses statuses outside 400–599

**Who:** code passing `createFlagGuard` a `statusCode` (`@setu-ts/feature-flags-plugin`).

`statusCode` must be an integer from 400 to 599; anything else throws a `RangeError` when the guard
is created, whether or not `fallback` is set. The guard now awaits `isEnabledAsync` when the
resolved service exposes it, so a cold-context fallback no longer refuses the first request.

### `wrap()` refuses unusable timeouts and bulkhead limits

**Who:** `wrap()` callers and `ResiliencePlugin` configurations (`@setu-ts/resilience-plugin`).

`timeout` must be a finite number above 0 and at most 2147483647 ms; a bulkhead policy's
`maxConcurrent` a safe integer of at least 1 (or `Infinity`) and `maxQueue` one of at least 0 (or
`Infinity`). Anything else is a `RangeError` at `wrap()`, and at `ResiliencePlugin` registration for
`defaultBulkhead`.

### `QueuePlugin` waits for running jobs when the application stops

**Who:** applications with `QueuePlugin` registered (`@setu-ts/queue-plugin`).

- `app.stop()` now waits up to `QueuePluginOptions.drainTimeoutMs` (default 10000; `0` does not
  wait) for running jobs; past the bound one warning names the running processors and the bound.
- Budget the drains together: queue + kernel `drainTimeoutMs` + hooks inside the orchestrator's
  grace period; on the generated manifests keep both drains at 10 000 ms.

### `signIn.refreshPrincipal` must return the session's own user

**Who:** applications whose `signIn.refreshPrincipal` re-reads the user (`@setu-ts/auth-plugin`).

- A returned principal whose `id` differs from the signed-in one makes the request anonymous, as
  `null` does; end the session (`IAuthSessionService.signOut`) and sign the new user in when a
  re-read changes the id on purpose.
- Return a plain object: a class instance or ORM document no longer brings its other own properties
  onto `ctx.request.user`.

### `RefreshTokenService` requires `resolvePrincipal`

**Who:** applications configuring `RefreshTokenService` (`@setu-ts/auth-plugin`).

- `resolvePrincipal` is required: return the user's current principal (the `id` must match the
  stored one) or `null` to refuse; a `null` or a mismatched `id` revokes the whole token family.
- `(stored) => stored` keeps the old snapshot behaviour. A custom store must persist the new
  required `familyExpiresAt`; a refresh token stored before the upgrade is refused, and its user
  signs in again.

### `prefixCacheKey` output changes

**Who:** code reading or writing tenant-prefixed cache entries (`@setu-ts/multi-tenancy-plugin`).

`prefixCacheKey(tenantId, key)` is now length-prefixed (`'4:acme:users:list'` with the default
separator), closing a collision where a tenant named `a:b` read tenant `a`'s entries. Existing
tenant-prefixed entries are not found after upgrading — re-seed the cache; the first reads are cold.

### `cacheMiddleware` caches only `GET` and `HEAD`

**Who:** applications whose non-`GET`/`HEAD` requests relied on the middleware
(`@setu-ts/cache-plugin`).

Any other method runs the route untouched — no lookup, no store, no coalescing, no `X-Cache` header.
Call the cache store itself if the value must be cached.

### `ttlSeconds` of zero or less stores nothing

**Who:** applications using the memory and Redis cache stores (`@setu-ts/cache-plugin`).

- A `ttlSeconds` of zero or less removes the entry under the key; omit the TTL to keep an entry
  until it is evicted. `NaN` or an infinite TTL throws a `RangeError`.
- The memory store round-trips values through JSON: a `Date` reads back as its ISO string, and a
  value with no JSON form makes `set` throw a `TypeError`. Cache JSON-shaped values and re-hydrate
  after `get`.

### `UnitOfWork` has no `commit()` or `rollback()`

**Who:** code that finalizes a transaction by hand (`@setu-ts/database-plugin`).

`IDatabaseService.transaction(work)` is the only way a transaction is finalized: it commits when
`work` returns and rolls back when `work` throws. Remove the `commit()` / `rollback()` call.

### The Workers KV cache follows the `ICacheStore.set` TTL rule

**Who:** applications configuring `KvCacheStore` or a KV-backed cache
(`@setu-ts/cloudflare-plugin`).

A non-finite `defaultTtlSeconds` — at construction, so at plugin registration — or a non-finite
`ttlSeconds` on `set` throws a `RangeError` before any KV call; a TTL of zero or less deletes the
key and writes nothing instead of an already-expired envelope. Fractional TTLs keep their behaviour.

### `OpenApiDocumentOptionsError` refuses an undeclared scheme

**Who:** routes whose `schema.security`, or middleware, names a security scheme
(`@setu-ts/openapi-plugin`).

An operation naming a scheme the document's `securitySchemes` do not declare fails the start with
`OpenApiDocumentOptionsError` (reason `document-security`). Declare the scheme in that document's
`securitySchemes`, or name a declared one in the route's `schema.security`.

### `.meta({ id })` keeps an inlined component name

**Who:** projects whose generated client imports document component names
(`@setu-ts/openapi-plugin`).

- An anonymous object or array definition referenced exactly once is now inlined, and an anonymous
  primitive (a reused date string, for example) is inlined wherever it is used, except a reused
  `formFile()` schema, which keeps one component. An anonymous enum is inlined unless separate
  bodies or responses use the same enum schema. A component nothing references is dropped, so a
  generated client that imported such a type name loses it.
- The way out is `.meta({ id })` on that child, or registering the schema with `addSchema`, which is
  always kept.

### Upload routes are documented as `multipart/form-data`

**Who:** routes uploading through `createUploadMiddleware` (`@setu-ts/openapi-plugin`).

The document now documents such a route as `multipart/form-data` only; a document patched by hand
for this can drop the patch. An app wanting a JSON document sets `schema.excludeFromDocument` and
contributes its own path through `getSpec()`.

### Hand-declared `Authorization`, `Accept` and `Content-Type` parameters are dropped

**Who:** routes declaring an `Authorization`, `Accept` or `Content-Type` header parameter by hand
(`@setu-ts/openapi-plugin`).

OpenAPI 3.1 says such a parameter "SHALL be ignored", and Swagger UI draws it but never sends it, so
the generator drops it with one warning per route. The way out is a security scheme.

### A media-type entry's `schema` is optional

**Who:** consumers reading `.schema` on a media-type entry of the exported `OpenApiResponse` type
(`@setu-ts/openapi-plugin`).

A media type may be documented with no schema (raw bytes), so `.schema` is now
`OpenApiSchemaObject | undefined`; a consumer reading it without a null check no longer compiles
under `strict`. Use `?.` or a presence check.

### `requirePolicy` answers `503` on a grant-source outage

**Who:** clients of the scoped and policy guards (`@setu-ts/auth-plugin`).

When a scoped grant source times out, fails, or exceeds its grant limit, the guards answer `503`
instead of `403`; access is never granted. `requirePolicy` answers `503` only when its target
carries `context`. An app that wants `403` catches in its grant source and returns `[]`.

### `If-Modified-Since` is honoured only as an HTTP-date

**Who:** clients sending `If-Modified-Since` to a public file or hashed asset
(`@setu-ts/static-plugin`, `@setu-ts/react-router-plugin`).

Both file servers now honour `If-Modified-Since` only as an HTTP-date and ignore any other value, an
ISO 8601 date included, which they used to compare. A client that sent an ISO date gets `200` where
it got `304`; send the HTTP-date the `Last-Modified` header carries.

### Security headers send `Cross-Origin-Opener-Policy`

**Who:** applications with a popup sign-in or checkout that returns to one of your pages
(`@setu-ts/http-security-plugin`).

The header now defaults to `same-origin-allow-popups`, so a popup that leaves for another origin and
returns loses `window.opener` there. Set `Cross-Origin-Opener-Policy: unsafe-none` on that callback
route's response. A page that must talk back to a cross-origin opener passes
`crossOriginOpenerPolicy: false`.

### `contentSecurityPolicy.nonce` in an existing project

**Who:** existing full-stack projects turning on a nonce-based CSP (`@setu-ts/cli`,
`@setu-ts/react-router-plugin`).

- In `setu.config.ts`, add
  `contentSecurityPolicy: { nonce: true, scriptSrc: "'self' 'strict-dynamic'" }` to
  `httpSecurity.headers`, with `reportOnly` under the Vite development server only; copy the policy
  from a fresh full-stack project.
- `app/lib/nonce.ts` exports `NonceContext`; `app/entry.server.tsx` reads `cspNonceContext` from
  `loadContext`, spreads `{ nonce }` on `<ServerRouter>` and `renderToReadableStream`, and wraps the
  router in `NonceContext`.
- `app/root.tsx` puts the nonce from `useContext(NonceContext)` on the inline theme script, with
  `suppressHydrationWarning`.

Keep `reportOnly: true` until the edits are in. A project using `rpInitiatedLogout` adds the OIDC
end-session origin, and the `postLogoutRedirectUri` origin when it redirects straight back, to
`formAction`.

### `setu add view` pages need a nonce

**Who:** projects that ran `setu add view` before this release and turn on a nonce-based CSP
(`@setu-ts/cli`).

Running it again does not rewrite an existing view, so make three edits — until then both inline
scripts are blocked: pass `cspNonceOf(ctx)` from `@setu-ts/common` in the views controller's
`renderView` call, thread `{ nonce }` through `src/views/home.tsx`, and put `nonce={nonce}` on both
`<script>` elements in `src/views/layout.tsx`. The page is then sent
`Cache-Control: private, no-store`.

### Static files stay inside `root`

**Who:** projects serving a `.br`/`.gz` sidecar, an index or a `fallback` file through a symlink
(`@setu-ts/static-plugin`).

A sidecar, index or `fallback` file is served only when its real path is inside `root`; a symlink
pointing outside now answers as missing, and there is no option to turn the check off — copy the
file into `root`. `maxBufferBytes` read from an unset variable (`NaN`) now throws a `RangeError` at
start: give it a value or leave the option out.

### `If-Range` needs a strong `ETag`

**Who:** deployments resuming downloads with `Range` and `If-Range` (`@setu-ts/static-plugin`).

A resumed download gets a 206 only when `If-Range` is a strong tag equal to the current `ETag`;
anything else gets the whole file. A deployment with `etag: false` used to resume any `If-Range`
request — keep `etag` on where downloads must resume. A file whose stat has no `mtime` gets no
`ETag`.

### A control character in a header value throws `RangeError`

**Who:** applications setting a header option value with a line break, NUL or a character above
U+00FF (`@setu-ts/http-security-plugin`).

The plugin or middleware now throws a `RangeError` at construction instead of failing every response
with a 500. Remove the character, and write every non-ASCII host in its punycode form.

### Upgrade `ws` to 8.23.0 or later

**Who:** applications with the optional `ws` peer installed (`@setu-ts/runtime`, `@setu-ts/cli`).

Every `ws` 8.x below 8.23.0 has GHSA-37g9-w4hg-h9qr (memory exhaustion through unbounded automatic
pong replies). Raise `ws` in your `package.json` to `^8.23.0` and reinstall; a project
`setu add websocket` wrote earlier keeps its `^8.18.0` range, so this edit is the fix there too.

### Rename `SchedulerPlugin`'s `timezone` option to `timeZone`

**Who:** applications passing `timezone` to `SchedulerPlugin` (`@setu-ts/scheduler-plugin`).

An options object that still carries a `timezone` key throws when the plugin is created, whatever
the value, so a forgotten rename cannot silently run your jobs in UTC. Rename the key, or delete it
if it was `'UTC'`, which is still the default. Other IANA zones are accepted now; an offset such as
`'+01:00'` or `null` is refused.

### A malformed `Sec-WebSocket-Key` is refused on Deno and Workers

**Who:** hand-written tests or scripts sending a WebSocket handshake by hand (`@setu-ts/runtime`).

A `Sec-WebSocket-Key` that is not 16 bytes of base64 gets 400, and a `Sec-WebSocket-Version` the
runtime does not accept gets 400 on Deno and 426 on Workers — before the connection opens, where the
route's hooks used to run first on Workers. A client sending a real handshake, as every browser
does, sees no change.

### A missing R2 object is `StorageObjectNotFoundError`

**Who:** code catching `CloudflareObjectNotFoundError` (`@setu-ts/cloudflare-plugin`).

- `R2Storage.get` and `getStream` now throw `StorageObjectNotFoundError` from `@setu-ts/common`;
  replace `instanceof CloudflareObjectNotFoundError` with it, and its `key` is the path you passed.
- A route that lets the error through now answers 404 rather than a masked 500.

### Raise the `wrangler` pins

**Who:** Workers projects generated before this release (`@setu-ts/cli`).

The old `wrangler` pin installs undici and sharp versions with High advisories. Raise it to
`"wrangler": "~4.153.0"` and `"@cloudflare/workers-types"` to `"^5.20261023.1"` together — wrangler
declares a peer range on the types — then reinstall. New projects get these pins.

### Pass `waitUntil` to `RuntimePlugin` on Workers

**Who:** Workers applications (`@setu-ts/runtime`, `@setu-ts/cloudflare-plugin`).

```typescript
import { env, waitUntil } from 'cloudflare:workers';

createApplication({ plugins: [RuntimePlugin({ env, waitUntil }), CloudflarePlugin({ env })] });
```

`RuntimePlugin({ waitUntil })` keeps the kernel's asynchronous `ctx.defer` cleanups alive after a
client leaves (without it workerd may cut them off). Pass the module import, never one request's
`ctx.waitUntil`. An existing `CloudflarePlugin({ waitUntil })` keeps working and wins.

### Workers queue consumers need a `deadLetterQueue`

**Who:** Workers applications consuming queues (`@setu-ts/cloudflare-plugin`).

`queue.process()` now throws `CloudflareUnsupportedError` unless the queue arm says where an
exhausted job goes:

```typescript
CloudflarePlugin({
  env,
  waitUntil,
  queue: { binding: 'JOBS', maxRetries: 3, deadLetterQueue: 'JOBS_DLQ' }, // or deadLetterQueue: false
});
```

`deadLetterQueue` names a Queues producer binding (add a `[[queues.producers]]` stanza for it), or
`false` discards exhausted jobs with one warning each. A Worker that only adds jobs needs nothing.

### `cacheApiMiddleware` stores nothing per visitor

**Who:** applications caching responses that set cookies or serve signed-in visitors
(`@setu-ts/cloudflare-plugin`).

- A response with `Cache-Control: private` or `no-store` is no longer stored — **including
  `private=Set-Cookie`**; drop `Set-Cookie` from cacheable responses instead.
- A request carrying `Authorization` or a cookie is served only an entry that says `public`; set
  `credentialCookies` to the cookies that identify a visitor if an analytics cookie should not make
  a request uncacheable.
- `ttlSeconds` now writes `max-age=N` without `public`; return `Cache-Control: public, …` yourself
  for a response a signed-in visitor may share.

### `ws.room()` on Workers needs the Durable Object arm

**Who:** applications using WebSocket rooms on Cloudflare Workers (`@setu-ts/websocket-plugin`).

`ws.room()` and `ws.peek()` throw `WebSocketRoomsUnavailableError` unless
`CloudflarePlugin({ durableObject: { binding } })` is registered with its exported hub class;
before, rooms on Workers silently reached only one member per Worker. A custom `IRealtimeBackplane`
transport that rebuilds a frame must carry the optional `exceptIds`, or a broadcast can arrive
twice.

### `heartbeatMs` and `idleTimeoutMs` must be valid numbers

**Who:** applications configuring WebSocket routes (`@setu-ts/websocket-plugin`).

`WebSocketPlugin()` now throws for a negative, infinite or `NaN` `heartbeatMs` or `idleTimeoutMs`,
and for a `heartbeatMs` above 2147483647. Use `0` to disable either; a value read from the
environment needs a numeric default.

### `DurableObjectLock` TTL and binding kinds are checked

**Who:** applications using `DurableObjectLock` or the binding helpers
(`@setu-ts/cloudflare-plugin`).

`DurableObjectLock.acquire` throws a `RangeError` for a TTL that is not a whole number of
milliseconds from 1 to 2147483647 — it used to grant every caller for `Infinity`, `NaN`, zero or a
negative value. `isKvNamespace` refuses an R2-shaped binding, and `bindings.d1()` and
`bindings.service()` throw for a binding of another kind.

### Service Bus `publishTimeoutMs` defaults to 15000 ms

**Who:** applications publishing over Service Bus (`@setu-ts/messaging-plugin`).

`publishTimeoutMs` now bounds the entire send including retries and aborts on expiry with a 504; set
`0` or a larger value for longer sends. A consume-only service becomes not-ready on receive outages:
exclude `messaging` with `HealthPlugin({ readiness: { exclude: ['messaging'] } })` to keep it in
rotation.

### Raise `timeoutMs` for a slow first request

**Who:** applications on a built-in `@setu-ts/messaging-plugin` broker.

`RequestOptions.timeoutMs` now counts from the `request()` call, so it also covers opening the reply
inbox: a slow first inbox open uses part of the budget. Raise it if a first request after start
needs more. The Cloudflare `WorkersBroker` is unchanged.

### `retryDelayMs` must be a number or a function

**Who:** applications setting `retryDelayMs` (`@setu-ts/queue-plugin`).

Only a function or a finite non-negative number is accepted; omission keeps the existing exponential
backoff. Other types, including `null` and numeric strings, and invalid numbers throw a `RangeError`
at `QueuePlugin(...)` construction — convert environment strings to numbers first.

### SQS probes need `sqs:GetQueueAttributes`

**Who:** applications consuming SQS queues (`@setu-ts/queue-plugin`).

- Readiness probes each configured queue URL with `GetQueueAttributes`: grant
  `sqs:GetQueueAttributes` on the source queue, or a missing queue or outage goes undetected.
- Other SQS commands and SNS publishes default to a 15000 ms `requestTimeoutMs`, including SDK
  retries; set `0` or a larger value to retain longer calls.
- SQS long polling defaults to `waitTimeSeconds: 20`; `0` restores short polling.

### An injected Redis pair fails with `BackendUnavailableError`

**Who:** applications injecting their own Redis clients into the realtime backplane
(`@setu-ts/realtime-backplane-plugin`).

An injected pair must connect and subscribe within `commandTimeoutMs` (15000 ms), or the backplane
open fails with `BackendUnavailableError`. Use `0` for an unbounded wait, or connect the clients
before `app.start()`; to retry `start()`, create a new application with new clients.

### `DATABASE_PROBLEM_TYPES` replaces the old titles

**Who:** clients switching on a database error's `type` or `title` (`@setu-ts/common`,
`@setu-ts/database-plugin`).

Problem Details database responses now use eleven condition-specific type URIs and titles instead of
`about:blank` and the status title — update a client that switches on them, per
[Database problem types](problem-types.md). `ERROR_TYPE_BASE` keeps its value; do not mutate
`DATABASE_PROBLEM_TYPES` or its entries.

### `TimeoutError` answers `504`, not `503`

**Who:** clients of database errors and retry loops (`@setu-ts/database-plugin`).

- A `TimeoutError` now answers 504, and a timed-out write may have run: retry only idempotently,
  with an idempotency key or by reconciling the stored result.
- Foreign-key violations now answer 409 and NOT NULL refusals 400; catch the named errors or inspect
  `problem.type` instead of treating every 409 as retryable.

### Custom stores raise `DuplicateKeyError` for a claim race

**Who:** applications with a custom transactional store behind `idempotency.within`
(`@setu-ts/idempotency-plugin`).

`within` no longer treats any status-only 409 as a holder conflict — a store-side FK or other
unrelated 409 is now store-failed. Raise `DuplicateKeyError` for a claim race, or use a
write-conflict/lock-timeout problem hint.

### `register()` refuses a bad resolver list

**Who:** applications configuring multi-tenancy resolvers (`@setu-ts/multi-tenancy-plugin`).

`register()` now refuses a non-resolver array member (naming its index), an unknown name string, or
a single object without `resolve` — fix the configuration before startup. Pass resolver instances
such as `new HeaderResolver()` in arrays, or one supported name string.

### `resolveTimeoutMs` and `cacheTtlMs` are checked

**Who:** applications configuring `ServiceDiscoveryPlugin` (`@setu-ts/service-discovery-plugin`).

- Provider reads now default to a 2 s bound (`resolveTimeoutMs`); set `resolveTimeoutMs: 0` to
  restore unbounded reads.
- `cacheTtlMs` outside 0–2147483647, or `NaN` or `Infinity`, is refused with a `RangeError` at
  `ServiceDiscoveryPlugin(...)`; pass a finite value.

### `emptyAnswerGraceMs` holds an empty answer

**Who:** applications relying on discovery answers (`@setu-ts/service-discovery-plugin`).

- An empty answer now holds the warm nonempty list for `emptyAnswerGraceMs` (30000 ms default); set
  `emptyAnswerGraceMs: 0` to restore immediate replacement.
- A missing DNS name now resolves `[]` instead of a cold 503; set `provider: 'custom'` with a
  provider that rejects absent-name lookups if that policy is required.

### Set `selfRegistration.id` to keep a Consul identity

**Who:** applications registering with Consul (`@setu-ts/service-discovery-plugin`).

Consul ids now default to `<serviceName>@<address>:<port>` so restarts replace their own entry; set
`selfRegistration.id` explicitly to preserve an existing identity. Once after upgrading, list
`/v1/agent/services` and deregister the old uuid entries left by crashed processes — the new default
cannot remove them.

### Connect peers require `^2.2.0`

**Who:** applications with `@connectrpc/connect` or `@connectrpc/connect-node` installed
(`@setu-ts/grpc-plugin`).

Both now require `^2.2.0` or newer, the first version supplying `isWireError`; update older peer
installations.

### An `Internal` answer is a success, a fault is not

**Who:** applications whose gRPC handlers throw, and dashboards on ejection counts
(`@setu-ts/grpc-plugin`).

- A server answer — `Internal`, `Unknown` or `DataLoss` included — counts as success, so a throwing
  handler no longer ejects replicas; take a broken replica out through readiness, or set
  `ejection: false`.
- A stream reset with `ENHANCE_YOUR_CALM` fails as `GrpcExcessiveLoadError`, and an oversized header
  list as `GrpcHeaderListTooLargeError`; neither is counted against the instance nor resent.

### `WorkerRunOptions.signal` cancels a call

**Who:** applications cancelling worker calls (`@setu-ts/worker-pool-plugin`).

`signal` withdraws queued work or terminates and replaces a running call's worker, rejecting with
`signal.reason` unchanged. A `signal` that is not an `AbortSignal` of this realm now rejects the
call with a `TypeError`; pass a native `AbortController`'s signal, or omit it to run without
cancellation.

### `exists()` and `delete()` reject on an outage

**Who:** code calling `exists()` or `delete()` on a storage provider (`@setu-ts/storage-plugin` and
the other provider arms).

An outage or a refused credential now rejects instead of answering "not there"; `delete()` of an
absent key resolves `false`. A write that answered `502` now rejects with
`BackendOutcomeUnknownError` (`504`) — catch the error classes rather than matching messages.

### `requestTimeoutMs` bounds every provider call

**Who:** applications with large transfers or slow providers (`@setu-ts/storage-plugin`,
`@setu-ts/secrets-plugin`, `@setu-ts/mail-plugin`).

Cloud calls are now bounded by `requestTimeoutMs` (storage 30 s, secrets 5 s, mail 15 s): raise it
for large transfers, or set `0` to keep the old unbounded call. A mail send that does not settle
within the bound rejects with `BackendOutcomeUnknownError` (`504`) — the message may have gone out.

### The `gcs` arm's retry is off

**Who:** applications using the `gcs` storage arm (`@setu-ts/storage-plugin`).

The SDK's own retry is off, so a `5xx` answers at once — retry in the caller. Install
`@google-cloud/storage@^7.18.0`; setting `endpoint` while `STORAGE_EMULATOR_HOST` is set is refused
with a `RangeError`, so set one or the other.

### Azure `connectionString` works; B2 needs `region`

**Who:** applications using the `azure` or `b2` storage arms (`@setu-ts/storage-plugin`).

Azure's `connectionString` now works as documented; a SAS-URL passed as `connectionString` is no
longer accepted — use the SAS connection-string form. B2 needs `region` (a Backblaze region such as
`us-west-004`) or `endpoint`.

### An injected LaunchDarkly client gets `waitForInitialization`

**Who:** applications injecting an `ILaunchDarklyClient` (`@setu-ts/feature-flags-plugin`).

An injected client now receives `waitForInitialization({ timeout })` — implement `timeout`, not
`timeoutSeconds`. `initTimeoutSeconds` must be a finite number in `(0, 2147483]`, so `0` is refused.

### `createUploadMiddleware` answers `415` for a disallowed type

**Who:** applications with upload routes (`@setu-ts/storage-plugin`).

A disallowed MIME type now answers `415` instead of `400`. `createUploadMiddleware` also throws a
`RangeError` for a `maxSize` or `maxFiles` that is not a whole number of at least 1, a `fieldname`
that is not a non-empty string, or an `allowedMimeTypes` that is not an array of strings.

### Every consumed SQS name needs `deadLetterQueues`

**Who:** applications consuming SQS jobs (`@setu-ts/queue-plugin`).

- Pick one per consumed name:
  `sqs: { deadLetterQueues: { 'report.build': '<dead-letter queue URL>' } }`, a redrive policy on
  the queue itself, or `false` to discard exhausted jobs (`onFailed` still runs).
- A consumer without one is refused before its first poll with `SqsDeadLetterTargetMissingError`;
  its role also needs `sqs:GetQueueAttributes` on the source queue.
- `SnsPublisher.publish` never produced anything `SqsQueue` could read: use
  `publishJob(name, data, options?)` and give `SnsPublisher` a `runtime`.

### The `'messaging'` backplane transport needs fan-out

**Who:** applications running the realtime backplane's `'messaging'` transport on a non-built-in
broker (`@setu-ts/realtime-backplane-plugin`).

The transport refuses to start with `BackplaneFanOutUnsupportedError` when the broker does not
confirm a fan-out subscription. Every built-in broker does; on a `custom` broker return
`fanOut: true` from `subscribe` when the caller passed it. On Service Bus without the `Manage`
right, grant it or use the `'redis'` transport.

### Hand-written Redis Streams clients need `xread`

**Who:** applications implementing `IRedisStreamsClient` themselves (`@setu-ts/common`,
`@setu-ts/messaging-plugin`).

A fan-out subscription calls `xread` and `xrevrange`, which `ioredis` and `fromNodeRedis` provide; a
hand-written client without them is refused at that `subscribe()` with a `TypeError` naming the
method. Add both methods, with the positional arguments `ioredis` takes.

### `deadLetterTopic` bounds Pub/Sub consumer retries

**Who:** applications consuming Pub/Sub or Service Bus (`@setu-ts/messaging-plugin`).

Pub/Sub and Service Bus consumers now retry by default; `consumerRetry: false` keeps the old
behaviour. Give Pub/Sub a `deadLetterTopic` (an existing topic with a subscription) to bound the
attempts — a policy applies only to subscriptions the broker creates, and a topic that does not
exist fails the subscribe.

### The outbox publishes with `mandatory`

**Who:** applications with a RabbitMQ outbox (`@setu-ts/messaging-plugin`).

The relay now marks an unroutable row `failed` after its retries instead of `sent`: bind a queue for
every outbox topic before rows are relayed. An outbox on an injected connection without
confirm-channel support refuses to start with `OutboxPublisherConfirmsRequiredError`; a connection
from `amqplib`'s `connect()` always has it.

### `QueueSettlementState` gains `'discarded'`

**Who:** code switching exhaustively over `QueueSettlementState` (`@setu-ts/common`).

The type gains `'discarded'` (a job discarded instead of dead-lettered); an exhaustive `switch` over
it needs a new arm.

### `resolveHost` rejects with an `AggregateError` cause

**Who:** code reading `error.cause.code` from a failed `IDnsResolver.resolveHost`
(`@setu-ts/runtime`).

When both address families fail, the cause is now an `AggregateError`: inspect `error.cause.errors`
in A-then-AAAA order, and classify a name as absent only when every member indicates absence. One
successful family still returns addresses.

### `x-setu-unprocessed` is reserved

**Who:** applications setting response headers themselves (`@setu-ts/common`, `@setu-ts/kernel`).

`x-setu-unprocessed: shutdown` is reserved for the kernel's pre-pipeline shutdown answer, and an
application that sets it claims the request was not processed — a client honoring the marker may
send that request again. Remove the header from application errors; compare its value exactly
elsewhere.

### Every `GET` route answers `HEAD`

**Who:** applications with a hand-written `HEAD` route (`@setu-ts/kernel`).

Every `GET` route now answers `HEAD` with the `GET`'s headers and no body. Remove a hand-written
`HEAD` route that only repeated its `GET`; an explicit `HEAD` route still wins at equal rank.

### `SIGHUP` joins `RuntimeSignal`

**Who:** entries and code switching over `RuntimeSignal` (`@setu-ts/runtime`).

`RuntimeSignal` now includes `'SIGHUP'`: add it to an entry's signal loop so a closed terminal stops
the application cleanly, and give an exhaustive `switch` a new arm.

### `ctx.defer` cleanups run when a client leaves

**Who:** applications streaming responses (`@setu-ts/kernel`, `@setu-ts/runtime`).

A streamed body is now cancelled when its client leaves, and the request's `ctx.defer` cleanups run
once the body's `cancel()` settles. On Workers, add `enable_request_signal` to `compatibility_flags`
in `wrangler.toml` while the compatibility date is before 2026-11-17.

### `drainTimeoutMs` bounds the shutdown drain

**Who:** applications tuning shutdown (`@setu-ts/kernel`).

Pass `drainTimeoutMs` to `app.start({ port, drainTimeoutMs })` to change the 10 s bound. Budget
queue + kernel + hooks inside the grace period minus the pre-stop delay; on the generated manifests
keep both drains at 10 000 ms — queue 10 s + kernel 10 s + 5 s hooks = 25 s = 30 s grace − 5 s
pre-stop, with or without `QueuePlugin`.

### `start()` rejects with `StartCancelledError`

**Who:** entries logging start failures and plugins waiting at startup (`@setu-ts/kernel`).

`start()` now rejects with `StartCancelledError` when `stop()` is called before it finishes, and
`stop()` resolves without running `onStopping` or `onShutdown`; close hooks still run. Treat
`StartCancelledError` as a clean stop, and pass `ctx.signal` to a startup wait.

### A stream source's `cancel()` must settle

**Who:** applications with a custom `ReadableStream` source (`@setu-ts/kernel`).

The kernel now runs a request's `ctx.defer` cleanups once the body's `cancel()` settles, with no
time limit: a source whose `cancel()` never settles keeps its request's resources until it does.
Make `cancel()` settle, and wait for any work still running in `pull` or a pump you started.

### `CircuitBreakerPolicy` is a union

**Who:** code reading a breaker policy, and `HttpClient` and `ResiliencePlugin` configurations
(`@setu-ts/common`, `@setu-ts/sdk`, `@setu-ts/resilience-plugin`).

- `CircuitBreakerPolicy` is now the count arm (`{ threshold, timeout, resetTimeout }`) or the rate
  arm (`{ failureRateThreshold, minimumCalls, … }`); code reading `policy.threshold` narrows with
  `if (policy.threshold !== undefined)` — `'threshold' in policy` does not narrow.
- The SDK client's breaker keeps its failures within `timeout` instead of resetting on success:
  raise `threshold`, shorten `timeout`, or move to the rate arm.
- An invalid policy is a `RangeError` at `ResiliencePlugin()` registration or `wrap()`; combining
  count and rate fields is refused.

### `--env-file` is now `--dotenv`

**Who:** scripts passing `--env-file` to `setu new` or `setu generate app` (`@setu-ts/cli`).

Replace `--env-file <path>` with `--dotenv <path>`; the value is read exactly as before, and
projects already generated are unaffected. Under Node the old flag never reached `setu`, so scripts
that relied on it under Bun or Deno are the ones to change.

### `setu` and `npm create @setu-ts` need Node 22.15.0

**Who:** everyone running the CLI (`@setu-ts/cli`, `@setu-ts/create`).

Both refuse to start below Node 22.15.0. Upgrade to a supported line
(`^22.23.4 || ^24.22.1 || >=26.12.1`); versions between the floor and the supported range still run,
with a warning.

### `.setu-ts/write.lock`

**Who:** existing projects and workspace roots (`@setu-ts/cli`).

`setu add`, `setu generate` and `setu sync` create `.setu-ts/write.lock/` while they write. Add
`.setu-ts/write.lock/` to your `.gitignore`; if a command is killed, confirm no setu command is
still running, then delete the directory before running another.

### A workspace root `test` that passes empty

**Who:** existing npm or Bun workspaces (`@setu-ts/cli`).

A new workspace's root `test` script runs `scripts/test.mjs`, which passes while the workspace has
no members or libraries. To adopt it, copy `scripts/test.mjs` and the root `test` script from a
fresh `setu new <name> --workspace`.

### `setu g module --page` writes a page only

**Who:** applications generating modules (`@setu-ts/cli`).

`setu g module <name> --page` writes a page with a loader, action and CSRF form, and no
`/api/<name>` routes; pass `--page --api` when callers outside the app also need those routes. The
page's e2e test signs in through `test/support/sign-in.ts`, which `setu` writes once — change
`signIn` there once the application replaces the placeholder.

### `serviceCall` keeps a refusal's status

**Who:** loaders and actions throwing a 4xx `HttpError` (`@setu-ts/react-router-plugin`).

A 4xx `HttpError` thrown from a loader or action used to answer 500. Wrap the call in
`serviceCall(request, work)` to keep its status, or `pageAction(intent, work)` in an action to show
it in the form — see [Pages that write through actions](./pages.md).

### The full-stack template signs out through `/logout`

**Who:** existing full-stack projects (`@setu-ts/cli`).

An existing project keeps its files; copy `app/routes/_app/logout.tsx` and the header's Sign out
link from a fresh scaffold to adopt them. Keep the link: a loader on the layout would move every
child route's middleware refusal up to the layout's error boundary.

### `setu.W007` warns on a page fetching its own API

**Who:** full-stack pages calling their own `/api/…` (`@setu-ts/cli`).

Move the write to the page's action and the read to its loader, or silence `setu.W007` in
`.setu-ts/check.json` for a page that calls an API it also publishes on purpose.
`setu check --strict` fails on it.

### The request-size `400` and `413` carry the headers

**Who:** applications with middleware registered between the old and new priorities
(`@setu-ts/http-security-plugin`).

Security headers moved to priority 10 and CORS to 125, so the request-size `400` and `413` carry
them like every other response. Middleware that ran between the numbers now runs after: move it
below 10 (or 125) if it must run first.

### `storeCommit` defaults to `'changes'`

**Who:** applications on the session store strategy (`@setu-ts/session-plugin`).

- A commit writes this request's changes onto the current row; set `storeCommit: 'snapshot'` to keep
  writing the whole payload. A commit whose row is gone is refused (with `'snapshot'`, and for
  `regenerate()`, [since 0.15.0](#keep-regenerate-sessions-in-a-store-that-does-not-evict-them)).
- A sign-out or regeneration writes a `revoked:<id>` or `superseded:<id>` marker beside the session
  rows, so a custom `ISessionStore` sees those ids; a commit finding its session revoked is refused
  and sends no cookie.
- Use Redis with `noeviction` (or a dedicated instance) for sessions; the memory cache evicts at
  `maxSize` and is for development only.

### Responses for a signed-in visitor are `private, no-store`

**Who:** applications caching pages or setting `Cache-Control` by hand (`@setu-ts/session-plugin`,
`@setu-ts/react-router-plugin`).

A response for a signed-in visitor, one setting the session cookie and one that read a CSRF token
now carry `Cache-Control: private, no-store` and `Vary: Cookie`. The plugin keeps a handler's own
`Cache-Control` unless the response sets the session cookie. Remove `public` from pages carrying a
form: on such a response the plugin withholds the session cookie a CSRF token needs, so the form
fails on submit.

### `cacheMiddleware` stores no per-visitor response

**Who:** applications whose visitors carry cookies or `Authorization` (`@setu-ts/cache-plugin`).

- A response marked `private` or `no-store` is never stored, and a request carrying `Authorization`
  or any cookie is served only an entry stored with `Cache-Control: public` that does not vary on
  `Cookie` or `Authorization`.
- A visitor carrying an unrelated cookie (analytics, consent) gets nothing cached until you name it:
  `cacheMiddleware({ credentialCookies: ['setu_session'] })`.
- A signed-in visitor's response that never touches the session API is stored when marked `public` —
  never mark a personalised response `public`.

### The docs `csrf-token` route can conflict

**Who:** applications with a route at the docs `csrf-token` path (`@setu-ts/openapi-plugin`).

The plugin adds `GET <docs endpoint>/csrf-token`, which Swagger UI's Try-it-out calls read; an
application route at that path now conflicts with it. The docs page, spec and assets commit no
session, so a `rolling` session is not refreshed by them.

### `requestTimeoutMs` bounds every NoSQL call

**Who:** applications on the DynamoDB, Cosmos DB or Bigtable arms (`@setu-ts/database-plugin`).

A call still running after 15 s now rejects with `DatabaseTimeoutError` (`504`, outcome unknown)
where it used to wait. Raise `requestTimeoutMs` on that arm for a long scan or large read, or set
`0` to restore the SDK's own behaviour.

### Prisma conditional writes need `keyColumns`

**Who:** applications with a Prisma entity declaring `compositeKeyName`
(`@setu-ts/database-plugin`).

An entity with `compositeKeyName` and no `keyColumns` now stops the application at boot: set
`entities.<Entity>.keyColumns` to the `@@id` columns in schema declaration order (for example
`['tenantId', 'id']`). An empty `keyColumns` is refused the same way; before, the key fell back to
`['id']` and a conditional delete could address every row sharing it.

### Prisma conditional writes refuse `relationMode`

**Who:** applications on a Prisma connector other than PostgreSQL (`@setu-ts/database-plugin`).

The four conditional writes throw `UnsupportedRelationModeError` when the client's schema sets
`relationMode = "prisma"`: Prisma's emulation drops the write's predicate. Set
`relationMode = "foreignKeys"` in the datasource block and regenerate the client; on MongoDB use
Setu's native MongoDB backend instead.

### Drizzle on mysql2 refuses `NO_BACKSLASH_ESCAPES`

**Who:** applications on Drizzle with mysql2 (`@setu-ts/database-plugin`).

`connect()` now throws `UnsupportedSqlModeError` under `NO_BACKSLASH_ESCAPES`, where a bound string
holding `'` could end its literal: remove the mode from the global `sql_mode`, `init_connect` and
any `SET SESSION` you run. Start also fails when MySQL is unreachable at start — start after MySQL
is up, or retry.

### An injected Bigtable client handles `cellLimit`

**Who:** applications injecting an `IBigtableClient` (`@setu-ts/database-plugin`).

`BigtableFilter` gains `{ column: { cellLimit } }` and the read methods take an optional
`{ timeoutMs }`; handle the variant in a facade that switches over the union. Client-side metrics
are off whenever an endpoint is set: pass `clientOptions: { metricsEnabled: true }` to keep them.

### Errors through `query()` answer `409`

**Who:** code catching database errors on MySQL or a NoSQL store (`@setu-ts/database-plugin`).

A Prisma `P2010` carrying a duplicate key or write conflict through `query()` now answers 409 where
it was 500, and a NoSQL commit that lost its precondition throws `SerializationConflictError` (409:
run the whole transaction again); catch `DuplicateKeyError`, `SerializationConflictError` or
`DatabaseUnavailableError` instead of the old 500.

### `setu check` reports new findings

<!-- version:history -->

**Who:** projects upgrading from 0.13.0 (`@setu-ts/cli`).

<!-- version:history -->

`setu check` now parses `setu.config.ts` and compares each CLI-owned file with what `setu sync`
would write, so a project that passed 0.13.0 can meet new findings:

- `setu.E019`: a plugin its starter already registers, registered by hand — configure it through the
  starter's option the message names instead.
- `setu.W006`: a factory call whose result is discarded (`ViewPlugin();`) — pass it to
  `app.register(…)` or remove it.

### `setu.E003` lists the lines a CLI-owned file differs by

**Who:** projects whose CLI-owned files were hand-edited (`@setu-ts/cli`).

A seam barrel, `src/modules/index.ts`, a module `index.ts` or a member's `src/transport/index.ts`
that differs from its render by more than formatting is now `setu.E003`, listing each line. Move the
hand-written statements into a file you own, then run `setu sync`, which prints what it removes
before rewriting.

### `setu new` and friends refuse non-ASCII names

**Who:** projects with a non-ASCII module, artifact or member name (`@setu-ts/cli`).

Rename it — `café` to `cafe` — as the refusal suggests. A project name must also be a valid Docker
image name once it is in kebab case: `.` and `-` only between letters or digits, so `My.App`, which
becomes `my.-app`, is refused.

### A module `index.ts` without the marker is yours

**Who:** projects that hand-edited a module `index.ts` (`@setu-ts/cli`).

A module `index.ts` that does not start with the CLI's marker line is now the project's own:
`setu sync` leaves it byte for byte and `setu check` does not compare it. To hand it back, make this
its first line:
`/** CLI-owned; regenerated by setu generate module or setu generate … --module <name>. */`. A
deleted module index is `setu.E007`, and `setu sync` writes it again.

### `setu sync` regenerates workspace files under the project name

**Who:** existing workspaces (`@setu-ts/cli`).

The workspace Compose file and the Kubernetes dev manifests now tag images
`<workspace>-<member>:dev`, and the deploy step's image regex matches that line.
`setu workspace deploy` still builds, loads and pushes `<member>:<commit>`, so two workspaces with a
member of the same name share image names in one cluster or registry. After regeneration,
`docker compose -f docker/compose.yaml up` starts under a new project name while the old
`setu-workspace` containers still hold the published ports — run
`docker compose -p setu-workspace down --remove-orphans` first.

### `GrpcPlugin` serves at the root, not `/grpc`

**Who:** applications with workspace gRPC members (`@setu-ts/cli`).

Workspace gRPC members now serve Connect and gRPC at the root: a caller hand-written against
`http://host:port/grpc` drops the `/grpc` prefix, and generated callers regenerate. A proto package
added by a developer is not exempt from form CSRF: add its exclusion in the member's config after
`...csrfExclusions()` in `csrf.exclude`, not in the generated transport module, which `setu sync`
rewrites.

### `k8s/members.yaml` is fully generated

**Who:** workspaces deploying to Kubernetes (`@setu-ts/cli`).

`k8s/members.yaml` is now generated from `setu.workspace.json`, and deploy refuses a hand-edited or
stale file — run root `setu sync`. Probe paths and the new `deploy` object (replicas, resources,
readiness/liveness, healthcheck) move into each member's block in `setu.workspace.json`; edit the
manifest, not the file.

### Member discovery moves to `discoveryOptions()`

**Who:** workspaces with gRPC members (`@setu-ts/cli`).

The generated discovery module now exports `discoveryOptions()`, which takes the `dns` arm when
`SETU_DISCOVERY=dns` is set (Kubernetes) and the static map otherwise; member configs call
`ServiceDiscoveryPlugin(discoveryOptions())`. A config written earlier refuses the next broker or
RPC switch with the line to add.

### Secrets carry `SERVICE_BUS_CONNECTION_STRING`

**Who:** workspaces deploying a Service Bus or Pub/Sub member (`@setu-ts/cli`).

Emulator values no longer reach the cluster: a deployed Service Bus member needs
`SERVICE_BUS_CONNECTION_STRING` in its Secret (a Pub/Sub member needs `PUBSUB_PROJECT_ID`), and
deploy refuses a file without one. The Service Bus SQL sidecar switches to a pinned
`mcr.microsoft.com/mssql/server` image — remove the old stack, `sqledge` included, with
`docker compose -p setu-workspace down --remove-orphans` before the next `docker compose` up.

### Publish backing-service ports on `127.0.0.1`

**Who:** standalone projects with a hand-written `docker/compose.yaml` (`@setu-ts/cli`).

The CLI's Compose services now publish their ports on `127.0.0.1` only, so another machine on the
network can no longer reach them. A workspace picks this up from root `setu sync`; a standalone
project's `docker/compose.yaml` is the developer's own — prefix its port lines with `127.0.0.1:` by
hand.

### SSE messages with line breaks in `id` or `event` are refused

**Who:** applications publishing SSE messages built from user text (`@setu-ts/sse-plugin`).

- Strip or encode line breaks before putting user text in `id` or `event`; `send` and `publish`
  throw a `TypeError` and write nothing.
- `publish` now checks the message before delivering: one it cannot encode (a circular structure or
  a `bigint` included) throws from `publish` — wrap it in `try`/`catch`, and check optional `data`
  before publishing.
- `SsePlugin({ retryMs })` must be a whole number from 0 to 2147483647.

### `maxDepth` counts through fragments

**Who:** applications whose clients send queries written with fragments (`@setu-ts/graphql-plugin`).

Depth now counts through fragment spreads, so a deep query written with fragments can no longer
bypass `maxDepth`: raise it to the query's real depth if a legitimate one is refused. Only fields
add a level, and top-level introspection is not counted. A `maxDepth` that is not a non-negative
integer is refused at registration — give an environment variable a value, or leave the option out;
use `0` to keep the limit off.

### `maxTokens` and `maxNestingDepth` bound documents

**Who:** applications whose clients send large or deeply nested documents
(`@setu-ts/graphql-plugin`).

The new `maxTokens` (default 15000) and `maxNestingDepth` (default 200) bound a document at parse,
so an oversized one gets a parse error instead of a 500; raise either for your clients, or set `0`
to turn a limit off. The plugin now needs graphql 16.6 or newer — an application on 16.0–16.5
upgrades within 16.x.

### APQ `ttlSeconds` and `maxEntries` are checked

**Who:** applications configuring `GraphqlPlugin({ apq })` (`@setu-ts/graphql-plugin`).

`ttlSeconds` must be a finite number above 0 and `maxEntries` a whole number of at least 1; a `NaN`,
`0` or negative value that a cache-less application could pass before is now a `RangeError` at
registration. Omit either for the 300-second and 1000-entry defaults.

### Only `GraphQLError` is shown unmasked

**Who:** resolvers throwing plain errors and clients reading them (`@setu-ts/graphql-plugin`).

With `maskInternalErrors` on, only a `GraphQLError` with no wrapped cause and the plugin's own
refusals are shown unmasked; a resolver throwing a plain `Error` now gets `Internal server error`
and the error is logged. To show a message, throw a `GraphQLError` with an explicit
`extensions.code`, or a 4xx `HttpError`.

### Subscribing during a `publish` takes effect next time

**Who:** handlers that subscribe or unsubscribe from inside another handler
(`@setu-ts/events-plugin`).

A publish is delivered to the handlers subscribed when `publish` was called: a handler subscribed
mid-dispatch does not receive the in-flight event, and one unsubscribed mid-dispatch that had not
run still receives it. Each unsubscribe function removes only its own subscription.

### Heartbeat echoes no longer reach `onMessage`

**Who:** applications whose clients echo the heartbeat payload (`@setu-ts/websocket-plugin`).

An inbound TEXT frame equal to `heartbeatPayload` (default `'ping'`) is now dropped before the
route's behaviours and `onMessage` — remove any code that filtered the echo out yourself. A client
that sends the payload as a message no longer receives it: set a different `heartbeatPayload`, or
pass `heartbeat: false` on that route and run its own liveness protocol.

### An IPv6 CIDR in `trustedProxies` now matches its range

**Who:** apps listing an IPv6 CIDR in `trustedProxies` (`@setu-ts/http-security-plugin`).

- What changes: those proxies' forwarded headers are now trusted — an entry such as
  `2001:db8:1::/48` used to match nothing, and now matches every address in the range.
- Action: remove any entry you did not mean to trust.

### Project refusals of `setu add` exit 1

**Who:** scripts that check `setu add`'s exit code.

- A run the project refuses exits 1. Among them: a workspace root run against itself; a package,
  `--adapter`, socket database `--type` or `--redis-client` the runtime refuses; a transport flag or
  `--redis-client` inside a workspace member; a disagreeing client; `--backplane messaging` with no
  broker; decorators on a functional project; React Router outside full-stack; a second schema tool;
  a refused `--module`, one the project lacks, or none where modules need one.
- A wrong command line still exits 2, for example: an unknown package, a duplicate, a flag on the
  wrong command, an unknown fixed-set value, a malformed `--module` name.
- Scripts testing for 2 here test for 1, or non-zero.

### `setu add` refuses a `setu.config.ts` over 64 KiB

**Who:** projects whose `setu.config.ts` is larger than 65,536 bytes.

- `setu add` exits 1 before writing, naming the file and its size.
- Move code out of `setu.config.ts` into a module it imports, then run `setu add` again.

### The `pgvector` Compose service moves to host port 5433

**Who:** projects with the pgvector Compose service from an earlier `setu add vector-store`.

- `setu add database` now writes a `postgres` service on host port 5432, which pgvector used to
  publish through the same `POSTGRES_PORT` variable.
- Before adding a PostgreSQL database, change the pgvector `ports` line to
  `'127.0.0.1:${PGVECTOR_PORT:-5433}:5432'` and the port in `PGVECTOR_URL` to 5433.

### Deno projects need Deno `2.8`

**Who:** Deno projects scaffolded or extended by `setu`.

- Generated `setu.config.ts` and `src/` read `process.env` on every runtime, and Deno type-checks
  `process` only from 2.8, so an older Deno cannot type-check the generated project.
- Upgrade Deno to 2.8 or newer; no project file changes.

### A nested `transaction()` joins the caller

**Who:** applications calling `db.transaction()` inside another transaction's work
(`@setu-ts/database-plugin`).

A nested `transaction()` on the SAME `DatabaseService` now runs on the outer unit of work and opens
no transaction of its own, so both commit or roll back together; a nested call on a different
service opens its own transaction as before. An inner failure makes the whole transaction
rollback-only: an outer work that catches the error and returns anyway has its commit refused with
`TransactionRollbackOnlyError`, and a nested call asking for a different isolation level throws
`NestedTransactionOptionsError` before its work runs. Review nested calls that expected an
independent inner transaction; a runtime without `createAsyncContext` keeps the old behaviour, with
one warning at registration.

### A write through an ended `UnitOfWork` throws

**Who:** applications holding a unit of work past its transaction (`@setu-ts/database-plugin`).

Once a transaction's work has settled — committed, rolled back or thrown — its unit of work is
ended, and a `getRepository()` on it or any write through a repository it handed out throws
`Error: The unit of work has ended: its transaction was committed or rolled back` instead of running
outside the transaction. Code that kept a unit of work past its `transaction()` call — a closure, a
retry, a scheduled callback — must open a new transaction instead.

### Audit `integrity` needs the `integrity` column

**Who:** applications enabling `integrity` with `storage: 'database'` (`@setu-ts/audit-plugin`).

A signed entry carries an `integrity` field, and the SQL adapters refuse an unknown field, so add
the column before enabling: `ALTER TABLE audit_logs ADD COLUMN integrity text;` — or the table
`options.table` names. Add it to the entity the application registered for that table too — the
Drizzle table column or Prisma model field (`text` / optional `String?`): the adapters refuse an
unknown payload field, so a signed write into an entity without `integrity` is refused even when the
table has the column. A table without the column keeps working while integrity is off: only signed
entries write it.

### `SchemaPerTenant` refuses ids that cannot form a schema name

**Who:** applications on the schema arm whose tenant ids are not lowercase schema names
(`@setu-ts/multi-tenancy-plugin`), including the default in-memory tenant store.

- A tenant id whose schema name would not match `^[a-z_][a-z0-9_]{0,62}$` — a dash, an uppercase
  letter, a UUID — or an empty id now answers `404` with `TenantSchemaNameRefusedError`; a prefix
  that cannot start a valid name throws `TypeError` at construction.
- Use conforming ids, or pass your own `{ kind: 'schema', resolveSchema }` strategy that maps ids to
  valid schema names — one returning a non-conforming name still gets the database store's
  `TypeError`, a 500.

### `setu check` reports the links it refuses

**Who:** projects with barrels, module evidence or shared imports behind refused links
(`@setu-ts/cli`).

`setu check` now reports barrel or registration imports that leave `src/` (setu.E015), `app/` or
`src/shared/` resolving outside the project (setu.E018), and a module whose recognition evidence is
refused (setu.E013 — the module stays listed; `setu sync` holds its barrels back). Functional
evidence: its `index.ts`, a controller beside it, one the walk below finds, or a token; class-based:
its `.module.ts` or the controller and service pair. Refused evidence is not only a link — also a
non-regular file, or an unclassifiable path; below a functional module, also a backslash path, a
depth limit, or an unreadable directory. Replace such links, or silence the finding in
`.setu-ts/check.json`.

### `setu sync` and the module generators hold the activation barrel

**Who:** projects with an unactivated or refused-evidence module (`@setu-ts/cli`).

Every module barrel follows `setu sync`'s rule: rewritten only when sync would rewrite it, dropping
no entry sync keeps. An index lacking only its registrar export is never newly listed: a generator
keeps it only when the barrel already imports that registrar from the index, and `setu sync` also
when it restores that export in a CLI-owned index. A held barrel keeps its bytes; the new module's
files are written. A generator prints one `Held …` line naming each blocking path; `setu sync`
reports them as `setu.E013` (an unreadable activation barrel as `setu.E004`) and prints none.
`--module` runs refuse a module with refused evidence. Run `setu sync` after fixing them.

### `min-release-age` and `minimumReleaseAge` in new npm and Bun projects

**Who:** nothing breaks; an existing npm or Bun project can opt in.

- A fresh `setu new` gives npm and Bun projects the one-day cooldown Deno already had, `@setu-ts/*`
  exempt.
- Opt in by copying the generated file to the project or workspace root; both read the root file
  when installing from a member.
- The `.npmrc` keys are read by npm only: 11.17+ applies both, 11.10–11.16 the age but not the
  exemption, npm 10 ignores both.
- On Bun, a framework package added later must join `minimumReleaseAgeExcludes` by name.

`.npmrc` (npm):

```ini
# npm 11.17 or later only: install dependency versions published at least 1 day ago.
# @setu-ts/* is exempt so a project pinned to a framework release installs on release day.
min-release-age=1
min-release-age-exclude[]=@setu-ts/*
```

`bunfig.toml`, inside its `[install]` table (Bun):

```toml
# Install only dependency versions published at least 1 day ago.
# Bun matches exact names only, so every @setu-ts package is listed.
minimumReleaseAge = 86400
minimumReleaseAgeExcludes = [
  "@setu-ts/agent-runs-plugin",
  # …one line per framework package…
]
```

The equivalents, `@setu-ts/*` exempt: pnpm, `pnpm-workspace.yaml`:

```yaml
minimumReleaseAge: 1440
minimumReleaseAgeExclude:
  - '@setu-ts/*'
```

Yarn 4.10 or later, `.yarnrc.yml`:

```yaml
npmMinimalAgeGate: 1440
npmPreapprovedPackages:
  - '@setu-ts/*'
```

Yarn 1 has no such setting.

### List gateway classes in `controllers`

Class-level `@Roles`, `@Permissions`, `@Public`, `@RequirePolicy` and the scoped variants on a
gateway class now refuse `start()` unless the class is listed in `controllers` (it also needs HTTP
routes and `@Gateway(path, { guards })`, as before). List the class there, or drop the declaration.
For an inherited declaration, list the declaring (base) class.

<!-- version:history -->

## 0.13.0

### `pagePolicies` and `RouteDefinition.middlewareGroups`

**Who:** hand-written development entries and code that dispatches a `RouteDefinition` itself
(`@setu-ts/react-router-plugin`, `@setu-ts/kernel`).

- A custom `loadRequestHandler` must also return `pageRoutes: { build, matchRoutes }` — the build
  React Router serves and `matchRoutes` from the same `react-router` module — before the application
  sets `pagePolicies`; `ReactRouterPlugin` refuses to register without it. The default loader and
  the generated `dev.ts` already return it.
- Code that dispatches a `RouteDefinition` itself must run `middlewareGroups`: after the static
  `middleware`, call `select(ctx)` and run the named groups, in that order, before the handler. A
  dispatcher that ignores them skips the guards in them.

### Custom `IAgentRunService` implementations add `startAs`

**Who:** custom `IAgentRunService` implementations (`@setu-ts/agent-runs-plugin`).

Add the required `startAs({ tenantId, principalId }, definition, { messages })` member. It starts a
durable run without a request and calls no background hook; a later sweep recovers work after
process eviction. Tenant is a string; principal is a non-empty string or null.

### `apiKey.header` and `jwt.header` reject `cookie`

**Who:** applications configuring API-key or JWT authentication, and exchange routes
(`@setu-ts/auth-plugin`, `@setu-ts/common`).

- `apiKey.header` or `jwt.header` set to `cookie` in any case now fails registration with
  `AuthPluginConfigurationError`. Use a dedicated header such as `X-API-Key`, or session
  authentication for cookies.
- Authenticated header credentials with a new session skip form CSRF by default; a restored session
  or any non-Bearer Authorization still needs a token. An exempt request commits no session and
  sends no `Set-Cookie`, even on a `csrf.exclude`d path, so an API-key-to-cookie exchange route
  needs `csrf.exemptBearer: false`.
- A validator throwing for a malformed or unknown key now propagates as
  `AuthenticationUnavailableError` (503 with `errorHandler`) instead of 401 — check the key format
  and return `null` to reject it.

### Scoped tokens are confined by default (`confineScopedTokens`)

**Who:** applications whose identity provider stamps every access token with scopes
(`@setu-ts/auth-plugin`).

A principal whose token carries a `scope` or `scp` claim now fails every role, permission and
scoped-RBAC check, and reaches only routes guarded by `requireScopes` — issuing a narrow token can
no longer widen it to its subject's whole role
([Scoped tokens are confined](../packages/auth-plugin/README.md#scoped-tokens-are-confined)). Move
those routes to `requireScopes`, sign browsers in with a session, or set
`confineScopedTokens: false` to restore the 0.12 behaviour. Sessions and tokens without a scope
claim are unaffected.

### A JWT without `sub` authenticates nothing

**Who:** applications issuing or accepting JWTs (`@setu-ts/auth-plugin`).

The JWT strategy refuses a verified token whose `sub` claim is missing or not a non-empty string:
the request stays anonymous, so guarded routes answer 401 and `request.user` is absent. Issue tokens
whose `sub` names the principal.

### `vector-store` joins `/ready`

**Who:** applications with `VectorStorePlugin` registered, and custom `IVectorStoreAdapter`
implementations (`@setu-ts/vector-store-plugin`, `@setu-ts/common`, `@setu-ts/cloudflare-plugin`).

A replica now leaves readiness while its vector backend is unreachable, or while Qdrant refuses its
API key. To keep the previous behaviour, pass
`HealthPlugin({ readiness: { exclude: ['vector-store'] } })`. A custom adapter needs no change:
without the new optional `isHealthy()` it stays `up` as `reachable: 'unknown'`.

### Member configs call `runtimeOptions()`

**Who:** workspace members that serve gRPC (`@setu-ts/cli`).

- A member's config must call the transport module's `runtimeOptions()`, serving gRPC over cleartext
  HTTP/2: `runtime: runtimeOptions(),` in a full-stack starter, or
  `RuntimePlugin({ ...runtimeOptions(), … })` in a plugin-list config, from
  `./src/transport/index.ts`. `setu workspace broker`, `setu workspace rpc` and `setu add grpc`
  refuse until it does and print the line to add.
- A Bun image needs a committed `bun.lock` (run `bun install`; convert a `bun.lockb` with
  `bun install --save-text-lockfile`), and Bun/Deno images run the project's own `check`.
- Broker defaults move to a `<member>-transport` ConfigMap listed before each member's Secret, so a
  `k8s/secrets/<member>/.env` value now takes effect; `setu workspace ports --reallocate` rewrites
  the Dockerfile, Compose and Kubernetes files.

### Short HS256 secrets raise `AuthPluginConfigurationError`

**Who:** applications with HS256 JWTs (`@setu-ts/auth-plugin`).

Use HS256 keys of at least 32 UTF-8 bytes; a missing or shorter key now raises
`AuthPluginConfigurationError` at registration. Configure `jwt: {}` to resolve JWT_SECRET from
secrets, configuration or the environment.

### `regenerate()` clears the form CSRF token

**Who:** applications that regenerate a session at sign-in or MFA promotion
(`@setu-ts/session-plugin`).

Fetch a fresh form-CSRF token after session regeneration, including sign-in and MFA promotion.

### `SESSION_SECRET` resolves from configuration first

**Who:** applications setting `SESSION_SECRET` (`@setu-ts/session-plugin`,
`@setu-ts/secrets-plugin`).

`SessionPlugin` reads `SESSION_SECRET` from configuration before the environment, and the secrets
plugin's `configFallback: false` no longer prevents a dotenv value from reaching it.

### WebSocket messages are bounded by `maxMessageBytes`

**Who:** applications with WebSocket routes (`@setu-ts/websocket-plugin`).

Messages default to a 1 MiB bound; set `maxMessageBytes: 0` to opt out, or a larger bound. A value
that is not a whole number from 0 to 2^31 - 1 is refused at construction instead of becoming
unlimited.

### SSE heartbeats: `heartbeatMs: 0` opts out

**Who:** applications with SSE routes (`@setu-ts/sse-plugin`).

Heartbeats default to 30 seconds. Set `heartbeatMs: 0` to disable them; a NaN, negative, fractional
or over-2^31-1 value is refused at registration.

### `@Gateway` handshake guards are enforced

**Who:** WebSocket gateways (`@setu-ts/decorator-plugin`).

`@Roles`, `@Permissions`, `@RequirePolicy`, `@ScopedRoles`, `@ScopedPermissions` and method-level
`@Public` on a `@Gateway`'s WebSocket handlers now fail startup, and class-level HTTP authorization
is refused unless the class also serves HTTP routes and the gateway declares its own handshake
guards. Authorize the handshake with `@Gateway(path, { guards })`.

### Update the CLI pin in `check`

**Who:** projects generated by an older CLI (`@setu-ts/cli`).

Update the exact CLI version in the project's `check` task alongside the `@setu-ts/*` dependency
versions; there is no `setu upgrade` command.

### Run `build` before `start`

**Who:** full-stack projects (`@setu-ts/cli`).

Run the full-stack `build` task before `start`; `start` no longer installs or builds. Installation
runs without blanket lifecycle-script permission, and third-party dependencies retain a one-day
cooldown.

### `setu add queue` is refused on Workers

**Who:** Workers projects (`@setu-ts/cli`, `@setu-ts/cloudflare-plugin`).

Use `CloudflarePlugin({ queue: { binding } })` with a `queue` export instead; `setu generate job`
there names that reason. An empty `PORT`, broker, Redis or discovery value now falls back to its
default, and Workers projects carry no `deno.json`.

### `CapabilityServices` types capability reads and writes

**Who:** code reading or registering capability services (`@setu-ts/common`, `@setu-ts/kernel`,
`@setu-ts/testing`, `@setu-ts/react-router-plugin`, `@setu-ts/cli`).

- Reads infer the bound interface: `services.get(CAPABILITIES.LOGGER)` infers `ILogger`; downcasts
  and wrong token/interface pairs fail — use the bound interface's methods, or narrow with
  `instanceof` for an implementation's extra method.
- `register` and `registerFactory` require the whole bound contract: an empty or partial object no
  longer compiles; tests use a full double or `overrideCapability`. A write under a token takes its
  type from the token — drop an explicit type argument such as
  `register<ProductsService>(PRODUCTS, …)`.
- A standard token reported as "not assignable to parameter of type 'UnboundToken'" can mean a wrong
  explicit interface or two installed copies of `@setu-ts/common` — correct the pairing, or dedupe
  common.

### Request-bound entries use `requestServiceToken`

**Who:** code registering or reading request-bound services (`@setu-ts/common`,
`@setu-ts/react-router-plugin`).

Replace `serviceToken<T>(name)` with `requestServiceToken<T>(name)` for entries registered with
`requestService`, and read them with `resolveRequestService` or React Router's `getService`; raw
`get` and `getAll` refuse them. Singleton entries keep `serviceToken`, and neither typed token can
be assigned from a plain string. Custom strings, derived tokens and unbound standard tokens retain
explicit service types; single generic registry implementations still compile.

### `setu.W006` warns on unregistered providers

**Who:** projects running `setu check` (`@setu-ts/cli`).

- `setu check` warns with `setu.W006` when an installed plugin has no call in `setu.config.ts`: a
  zero-config provider, or one whose registration `setu add` prints. `auth-plugin` is not checked,
  because its quota helpers work without the plugin.
- A config built on a starter gets the warning for an installed package whose starter arm is unset;
  a project that registers one of these from another module now gets the warning, and
  `setu check --strict` fails on it — silence that id in `.setu-ts/check.json`.
- On Cloudflare Workers, `setu add cache` and `setu add storage` are refused; serve both from
  `CloudflarePlugin`'s KV and R2 arms instead.

### Regenerate clients for `forms: true` routes

**Who:** projects with routes that carry `forms: true` (`@setu-ts/openapi-plugin`, `@setu-ts/sdk`).

Run `setu client` once to regenerate clients for those routes; `setu client --check` reports drift
until regeneration. Their document now lists JSON, urlencoded and multipart, or multipart alone when
a file field is present. Generated binary fields are typed `Blob`; a `File` is assignable and keeps
its name, while a bare `Blob` is named `blob` by the runtime.

### `formFile` needs the `zod` peer

**Who:** projects using `formFile` (`@setu-ts/validation-plugin`).

Install `zod` (`^4.6.6`) when using `formFile` from `@setu-ts/validation-plugin/zod`. It is an
optional peer needed only by that subpath. On npm, a project on Zod 3 or below 4.6.6 answers
`ERESOLVE` instead of installing: upgrade Zod to `^4.6.6`, or install with `--legacy-peer-deps` in a
project that never imports `@setu-ts/validation-plugin/zod`.

### `OpenApiCodegenError` refuses unsupported bodies

**Who:** projects whose document lists a request body with unsupported media types
(`@setu-ts/openapi-plugin`, `@setu-ts/sdk`).

An operation whose request body lists only unsupported media types now throws `OpenApiCodegenError`
with `path` and `method`, instead of silently generating a method with no body argument. List
`application/json` or `multipart/form-data` for that body, matching what the route accepts; codegen
selects JSON when listed, otherwise multipart.

### `OpenApiDocument` request bodies may omit JSON

**Who:** code reading a document through the `OpenApiDocument` type (`@setu-ts/sdk`,
`@setu-ts/openapi-plugin`).

The JSON entry of `requestBody.content` is optional — a file route lists `multipart/form-data` alone
— so indexing `requestBody.content['application/json'].schema` no longer compiles under `strict`.
Use `?.`, or check which media type the body lists.

### `deriveErrorResponses` documents a route's middleware errors

**Who:** projects using the generated OpenAPI document and typed client (`@setu-ts/openapi-plugin`,
`@setu-ts/rest-starter`, `@setu-ts/cli`).

- The generated document lists the errors a route's guards, body validator, rate limiter and
  idempotency middleware answer with, in ascending status order. Run `setu client` once; until you
  do, `setu client --check` reports drift. Regenerated `is<Op>Error` guards match every declared
  non-2xx status, so branching on one checks `e.status`.
- Pass `OpenApiPlugin({ deriveErrorResponses: false })` to stop the derived statuses; the ordering
  stays, and a declared 409, 415, 422 or 429 without a description reads by its status name.
- `createRestApp()` sets `errorSchema: 'rfc9457'` under RFC 9457; `buildRestPlugins()` and
  `createMicroserviceApp()` do not — pass `openapi: { errorSchema: 'rfc9457' }` where an RFC 9457
  `errorHandler` is installed.

### `setu build` refuses a computed worker-task reference

**Who:** projects with worker-pool tasks (`@setu-ts/cli`, `@setu-ts/worker-pool-plugin`).

Only a literal `new URL('./<name>.task.ts', import.meta.url)` is bundled and rewritten. Any other
expression naming a `.task.ts` path — a template literal, a concatenation, `import.meta.resolve` —
refuses the build with
`<file>:<line>: worker task references must use new URL('<relative>.task.ts', import.meta.url).`
Keep the literal in the call: a path held in a variable builds, and the task is then missing from
`dist/` at run time
([Building with `setu build`](../packages/worker-pool-plugin/README.md#building-with-setu-build)).

### `X-Forwarded-Host` is believed only on opt-in

**Who:** applications behind a reverse proxy (`@setu-ts/http-security-plugin`, `@setu-ts/cli`).

- If your proxy rewrites `Host` to an internal name and puts the public one in `X-Forwarded-Host`,
  add `trustForwardedHost: true` to `ipSecurity`; the table in [deployment](deployment.md) lists
  common proxies. Leave it off behind Cloudflare Tunnel, which passes a client's `X-Forwarded-Host`
  through. Nothing changes for `forwardedHeader: 'forwarded'`.
- New full-stack scaffolds read `TRUST_FORWARDED_HOST`: leave it empty or `false` unless your listed
  `TRUSTED_PROXIES` overwrite `X-Forwarded-Host`; `true` requires a nonempty proxy list, and other
  values fail configuration without echoing the value.

### `X-Forwarded-Proto` is read from its rightmost entry

**Who:** applications behind two trusted proxies where the outer one terminates TLS
(`@setu-ts/http-security-plugin`).

The header arrives as `https, http`, so the published origin turns from `https://` into `http://`:
`secure: 'auto'` session cookies lose `Secure`, `publicRequestUrl` builds `http://` links, and the
WebSocket origin check refuses `https://` pages. Have the inner proxy overwrite `X-Forwarded-Proto`
with the scheme the outer one received (nginx:
`proxy_set_header X-Forwarded-Proto $http_x_forwarded_proto` behind a TLS-terminating outer proxy),
or switch to `forwardedHeader: 'forwarded'`.

### Worker-pool pools are named by `label`

**Who:** deployments with worker-pool dashboards or alerts (`@setu-ts/worker-pool-plugin`).

`task_module` values and the health payload's pool name are now the module's file name
(`resize-image`), not its URL, and the health key is `task`, not `taskModule`. Update alert rules
and dashboards that match the old values; set `pools[<specifier>].label` for a name of your
choosing.

### Starter apps bound `maxBodyBytes` at 1 MiB

**Who:** starter applications with routes that take larger bodies (`@setu-ts/rest-starter`,
`@setu-ts/microservice-starter`, `@setu-ts/full-stack-starter`).

Routes that accept larger bodies (file uploads) raise the bound with
`runtime: { maxBodyBytes: 10 * 1024 * 1024 }` in the starter options or the `setu.config.ts`
builder; client- and bidi-streaming gRPC calls are bounded per message by
`GrpcPlugin({ readMaxBytes })` instead.

<!-- version:history -->

## 0.12.0

### `--broker` and `--rpc` replace `--transport`

**Who:** workspace authors upgrading an existing workspace (`@setu-ts/cli`).

<!-- version:history -->

- Replace `setu new --workspace --transport <broker>` with `--broker <broker>` and `--transport-url`
  with `--broker-url`; replace `--transport grpc` with `--rpc grpc` on each `setu generate app` that
  should serve gRPC. Scripts and CI calling the old flags exit `2`.
- `setu.workspace.json` needs nothing: a version-1 file is read as before and written back as
  version 2, and a 0.11.0 CLI refuses a version-2 file — upgrade every machine that runs `setu` in
  the workspace together.
- Existing members: run `setu sync` to write each member's `src/transport/index.ts`, then make each
  `setu.config.ts` call it — `setu workspace broker` and `setu workspace rpc` refuse, printing the
  exact lines to add, until it does.

### Run `setu agents` and commit the rewritten briefs

**Who:** workspaces whose agent briefs were written by an older CLI (`@setu-ts/cli`).

The rewritten briefs include the available verification commands; `setu agents --check` reports
every brief written by an older CLI as stale, so a CI job running it fails on the version bump. Run
`setu agents` and commit the result.

### Members record `inspectPort` and `vitePort`

**Who:** workspace members (`@setu-ts/cli`).

- Members record `inspectPort`, and a full-stack member `vitePort` allocated in
  `setu.workspace.json`; optional `devBasePort` (default `basePort + 2000`) controls the range and
  every allocator skips every recorded port.
- `setu workspace ports --reallocate` adds them, but it also reassigns every member's application
  port and regenerates the discovery, container and Kubernetes files; for a member that never
  recorded an inspector port it prints the `--inspect=127.0.0.1:<port>` to set in `start:debug`, and
  the `VITE_PORT` lines a full-stack `dev.ts` that does not read it must set.

### A failed boot prints one `Startup failed` line

**Who:** projects created by an older CLI (`@setu-ts/cli`).

<!-- version:history -->

Copy the boot catch the 0.12.0 `main.ts` generates, so a startup failure names the cause without
dumping error properties that may carry secrets. `boot()` creates and starts the application, and
`app` stays bound for the shutdown block that follows it:

```typescript
const app = await boot().catch((error: unknown) => {
  console.error(`Startup failed: ${describeError(error)}`);
  return runtime.exit(1);
});
```

<!-- version:history -->

`describeError` comes from `@setu-ts/common`. The `StartCancelledError` branch a project created now
also carries is its own 0.14.0 step,
[`start()` rejects with `StartCancelledError`](#start-rejects-with-startcancellederror).

### Start scripts carry the runtime's `--env-file` flag

**Who:** projects created by an older CLI, on any runtime (`@setu-ts/cli`).

The generated `start`, `start:dev` and `test` scripts load dotenv themselves; a project created
earlier adds the flag by hand: Node takes `--env-file-if-exists=<path>`, the project's dotenv path
(`.env` by default), Bun takes `--env-file` only for a file not named `.env`, Deno takes
`--env-file=<path>` when the config declares one, and a Workers project takes none.

### The full-stack error handler logs through `describeError`

**Who:** full-stack projects created by an older CLI (`@setu-ts/cli`).

Copy the generated `handleError` in `app/entry.server.tsx`: it returns for an aborted request and
for a React Router 404, and logs everything else once through the application logger as
`SSR request failed` — path, request id, `describeError` and a masked stack — instead of a raw stack
trace on stderr.

### Deno tooling commands carry `--no-lock`

**Who:** workspace members with Deno tooling tasks (`@setu-ts/cli`).

- Generated `deno run npm:` commands carry `--no-lock` in new projects only; in an existing member,
  add `--no-lock` to each such task by hand so it stops writing `deno.lock`. Then delete `deno.lock`
  and run `deno install`, so entries for packages the member no longer imports leave the lock.
- The runtime image no longer pins `@setu-ts/testing`; regenerate the container files with
  `setu workspace ports --reallocate`, which also reassigns ports (see the ports step above).

### `registerModules` must be called

**Who:** projects running `setu check` (`@setu-ts/cli`).

Imports alone no longer satisfy `setu check`: `registerModules` must be called (E006), and an
imported registrar absent from a barrel's registration code reports E003. Add the call `setu check`
names; `setu sync` restores a drifted barrel.

### A missing `describe<Name>` export reports W005

**Who:** projects whose services are not listed in a barrel (`@setu-ts/cli`).

A service missing its `describe<Name>` export now reports W005 instead of E001, so the run still
passes. A silence entry for E001 on that service matches nothing and now reports W004; replace it
with W005.

### Ignore `.dev.vars` in existing Workers projects

**Who:** existing Workers projects (`@setu-ts/cli`).

Add `.dev.vars` to `.gitignore` by hand; every new Workers project ignores it, including projects
that emit no variables file.

### `setu commands` omits reserved plugin names

**Who:** projects whose plugins declare commands (`@setu-ts/cli`).

`setu commands` omits a plugin command whose name a built-in verb reserves and warns once. Rename
the plugin's command; built-in verbs always match first.

### W001 silences move to `setu.config.ts`

**Who:** projects silencing `setu.W001` (`@setu-ts/cli`).

The located W001 names the construct, line and affected symbols, and its path is now
`setu.config.ts` rather than the barrel it used to name. A bare `"setu.W001"` entry still silences
it; an entry naming a barrel path (`src/controllers/index.ts`, `src/modules/index.ts`) matches
nothing and reports W004, so change its path to `setu.config.ts`.

### WebSocket handshakes check `Origin`

**Who:** applications with browser front ends on another origin (`@setu-ts/websocket-plugin`,
`@setu-ts/kernel`).

- `WebSocketPlugin` answers `403` to a handshake whose `Origin` is neither the app's public origin
  nor in the new `allowedOrigins` option — on every WebSocket route, GraphQL's `/graphql/ws`
  included. Clients with no `Origin` are unaffected; `checkOrigin: false` restores the old
  behaviour.
- List a browser front end served from another origin — a separate SPA host, or a dev server such as
  Vite's — in `allowedOrigins`. The first refusal of each origin is logged at `warn` with the origin
  to add.
- Behind a TLS-terminating proxy the request URL is `http://`, so every `https://` page would be
  refused: trust the proxy with `ipSecurity.trustProxy`, or list the public origin.

### `IGraphqlService.execute` runs mutations only for `POST`

**Who:** application routes that call `execute` with a request context (`@setu-ts/graphql-plugin`).

A route that calls `execute` with a request context and no method from a `GET`, `HEAD`, `PUT` or
other non-`POST` request now gets a `405` (`METHOD_NOT_ALLOWED`) for a mutation. Pass the method
explicitly if the route is meant to run mutations.

### A 4xx `HttpError` carries the status hint

**Who:** applications, tests and dashboards that keyed on a masked `500` (`@setu-ts/common`,
`@setu-ts/kernel`, `@setu-ts/graphql-plugin`, `@setu-ts/exceptions`).

- `notFound()`, `forbidden()` and every other 4xx `HttpError` now carry the status hint, so without
  `errorHandler` the kernel's fallback serves the hint's status, title and detail — and logs at
  `warn` — instead of `500`; metrics label the status actually served (`fallbackErrorStatus`).
- A GraphQL resolver that throws a 4xx-hinted error is answered with the hint's `detail` and an
  `extensions.code` instead of `Internal server error`; a 5xx stays masked.
- Update tests, dashboards and log alerts that expected the `500` or `INTERNAL_SERVER_ERROR`;
  applications using `errorHandler` keep its configured format, and unhinted or 5xx-hinted errors
  keep an opaque `500`.

### GraphQL content-type must be exactly `application/json`

**Who:** API clients posting to GraphQL (`@setu-ts/graphql-plugin`).

- `POST /graphql` and `POST /graphql/stream` require the `content-type` media type to equal
  `application/json` (parameters ignored) and answer anything else `415`, a missing header included;
  send `application/json`.
- A mutation over `GET /graphql/stream` is refused `405` with `Allow: POST`; send it as a `POST`.

### `setHeaders` writes the batch or nothing

**Who:** code calling `setHeaders` and custom `IResponse` implementations (`@setu-ts/common`,
`@setu-ts/kernel`).

If `setHeaders` throws, none of its entries was written: prior headers are preserved and frozen
errors are cached. Remove code that relied on partial writes, and make custom IResponse
implementations validate the batch before applying it.

### `regenerate()` and session stamps revoke cleanly

**Who:** applications with session stores, sign-in and MFA flows (`@setu-ts/session-plugin`,
`@setu-ts/auth-plugin`).

- A definite session-stamp mismatch deletes the HTTP auth record and regenerates its session when
  the old cookie is next presented, even if that request then throws. A stamp must only move forward
  — to end sessions, set a new value, never restore an old one; sign in again after a definite
  mismatch.
- A handler that calls `regenerate()` and then throws loses the pre-login stored session, such as an
  anonymous cart: the superseded store row is deleted before the error is rethrown.
- Read-only `fromHeaders` and WebSocket callers stay suspension-only.

### Invalid retry options throw `RangeError`

**Who:** applications configuring retries (`@setu-ts/resilience-plugin`).

`defaultRetry` is checked during registration and selected policies at wrap time: limit must be a
safe integer at least 1, delay finite, non-negative and at most 2^31 - 1 ms (a runtime timer clamps
anything longer to 1 ms). Invalid policies throw `RangeError`; use limit 1 for one attempt, and a
computed exponential backoff is capped at the timer bound.

### `RouteRegistrationError` names the reason

**Who:** startup code that catches route-registration failures (`@setu-ts/kernel`,
`@setu-ts/common`, `@setu-ts/decorator-plugin`).

`RouteRegistrationError` carries reason, method, path and cause, so startup code can branch on
regex-parameter, unsupported-pattern or duplicate instead of matching generic Error strings;
decorated refusals name the controller and method.

### `RequestBodyReadError` is a client fault

**Who:** applications with upload routes, and tests and dashboards expecting a `500`
(`@setu-ts/runtime`, `@setu-ts/common`, `@setu-ts/metrics-plugin`).

- `RequestBodyReadError` carries a fixed safe 400 hint and the native cause; it logs at `warn`, and
  HTTP metrics count only 5xx as errors. Bun's size refusal becomes `RequestBodyTooLargeError`/413.
- Update tests and dashboards that expected a `500` or error-level upload cancellation.

### `NodeServeHost` implementations wait for binding

**Who:** Node applications and injected host implementations (`@setu-ts/runtime`, `@setu-ts/cli`).

- The default Node host waits for binding and rejects a taken port with its native error; injected
  `NodeServeHost` implementations share that obligation.
- Regenerate the devtool entry to gain its creation/start catch and connector guidance; new Node
  start scripts check `dist/main.js` first — run `build` before `start`, and devtool usage strings
  name `setu devtool enable`.

### React Router defaults `referrerPolicy` to same-origin

**Who:** hand-composed React Router applications (`@setu-ts/full-stack-starter`,
`@setu-ts/react-router-plugin`, `@setu-ts/http-security-plugin`).

With React Router configured, both starter entry points default `referrerPolicy` to same-origin and
preserve explicit or disabled-header choices. Hand-composed React Router apps should set that policy
themselves to avoid `Origin: null` form refusals.

### The generated layout emits a doctype (`renderView` unchanged)

**Who:** full-stack projects with full-document layouts (`@setu-ts/cli`, `@setu-ts/view-plugin`).

The generated view layout now emits its doctype; update existing full-document layouts with
`raw('<!DOCTYPE html>')` before `html`. Fragments, `renderView` and `@Render` continue sending
engine output unchanged.

### `createToken<T>` has no runtime type guard

**Who:** code using typed DI tokens (`@setu-ts/di-plugin`, `@setu-ts/common`).

`createToken<T>` carries compile-time inference only — T is erased, so there is no runtime type
guard — and tsx/`start:dev` does not type-check: run tsc through the generated check/build scripts.

### `setu client` reports renamed OpenAPI components

**Who:** projects whose OpenAPI document reuses schemas across operations
(`@setu-ts/openapi-plugin`, `@setu-ts/sdk`).

Hoisted schemas take their own Zod id or a site-plus-schema-path name, so regenerating a document
can rename component types: regenerate document and SDK together and run `setu client --check` to
see renames. Explicit ids keep names stable; an id must match `[A-Za-z0-9._-]+`, and an id equal to
another operation's root name gets a suffix rather than taking it.

### Opt in to `McpPlugin` route tools

**Who:** applications that want MCP tools; existing ones require no migration
(`@setu-ts/mcp-plugin`).

- Run `setu add mcp`, register `McpPlugin({})` and mark chosen routes with `mcpTool()` or controller
  methods with `@McpTool()`; the optional `tools` list supplies exact method/path bindings as an
  alternative.
- Every tool route needs a security brand or defined `schema.security`; names must be unique and
  match `^[A-Za-z0-9_.-]{1,64}$`; rate-limit tool routes; POST/PUT/PATCH tools require a Zod v4 body
  validation brand, and POST/PATCH also `idempotent()` or `repeatable: true`.
- `timeoutMs` (default 30000) bounds each call; list every browser UI origin in `allowedOrigins`;
  third-party `IApplication` implementations must add the optional `dispatch` entry to host the
  plugin.

### Port a full-stack project to `src/modules`

**Who:** projects that want the new full-stack shape (`@setu-ts/cli`, `@setu-ts/common`,
`@setu-ts/react-router-plugin`, `@setu-ts/full-stack-starter`).

- Move business logic out of `app/features`, `app/services` and `app/models` into kernel modules
  under `src/modules/<name>/` (`setu g module <name>` writes the shape); register each module's
  service with `requestService(factory)`, call `registerModules(app.router, app.services)` in
  `setu.config.ts`, and read module tokens in loaders with `getService(context, TOKEN)` —
  `servicesContext` still works for plain services. Keep `populateLoadContext` for values that are
  not services.
- Add `"~kernel/*": ["./src/*"]` to `tsconfig.json` `paths` (a Deno project also adds the prefix
  entry `"~kernel/": "./src/"` to `imports` in `deno.json`); `setu check` reports a value import of
  kernel code from `app/` as `setu.E017`, and an unparsable page as `setu.E018` — silence either in
  `.setu-ts/check.json` while porting.

### The starter adds `openapi.excludeOwners`

**Who:** full-stack applications regenerating from the starter (`@setu-ts/full-stack-starter`,
`@setu-ts/cli`).

The template changes shape, so a project scaffolded with 0.11 keeps working but does not match what
`setu new` writes; the package additions are opt-in, and the one change existing applications see is
here: the starter adds `react-router-plugin` to `openapi.excludeOwners` and `/__vite/*` to
`openapi.exclude`, so `/*`, `/assets/*` and the Vite proxy leave `/openapi.json` and any generated
client. It always adds these two entries, alongside the application's own.

### `tenants` checks every resolved id

**Who:** multi-tenant applications (`@setu-ts/multi-tenancy-plugin`, `@setu-ts/common`,
`@setu-ts/database-plugin`).

- Nothing changes until you set `tenants`: any resolved non-empty string id is still the tenant. Set
  it — a list, an `ITenantRegistry`, `createDatabaseTenantRegistry()` or a `RegistryFactory` — to
  refuse invented ids; an unknown id answers `404` (`unknownTenantStatus` for `400` or `403`).
- Replace a custom resolver that only filtered ids against a list with the plain resolver plus
  `tenants`.
- A queue or message handler calls `tenancy.lookupTenant(payload.tenantId)` before
  `getRepositoryFor`; an out-of-tree `IMultiTenancyService` adds the required `lookupTenant(id)` or
  delegates to `MultiTenancyService`.

### A `notification` outage no longer fails `/ready`

**Who:** replicas that must leave the load balancer when notifications cannot be sent
(`@setu-ts/notification-plugin`).

The `notification` indicator registers with `{ readiness: false }`, as `mail` already is; restore it
to readiness with `HealthPlugin({ readiness: { include: ['notification'] } })`.

### Enqueue and publish failures answer `503`/`504`

**Who:** queue, messaging and backplane applications, and clients that retry them
(`@setu-ts/common`, `@setu-ts/queue-plugin`, `@setu-ts/messaging-plugin`,
`@setu-ts/realtime-backplane-plugin`).

- `queue.add()`, a Redis Streams publish and a Redis backplane publish that fail on the backend
  answer `503` (`BackendUnavailableError`, not applied) or `504` (`BackendOutcomeUnknownError` or
  `PublishTimeoutError`, may have been applied) instead of a masked `500`.
- A client that retried only on `503` should retry a `504` only with an idempotency key; code that
  caught the raw driver error should read it from the new error's `cause`.

### `describeError` and log metadata mask URL userinfo

**Who:** dashboards and tests matching logged connection URLs (`@setu-ts/common`).

- Every string value no redaction pattern matches has its `scheme://user:password@host` rewritten to
  `scheme://***@host` in what a redaction service sees — log metadata, trace attributes and audit
  records; a log MESSAGE string is not redacted, so keep credentials out of the text you pass as the
  message.
- `describeError` masks it in every name, message and classifier value before the 8192-character
  bound; a dashboard or test that matched a logged connection URL with its credentials must match
  `scheme://***@host`.

### Node scaffolds run `instrumentation.mjs`

**Who:** Node projects and workspace members (`@setu-ts/cli`).

- A project generated from now on runs `instrumentation.mjs` with `node --import`; keep the file and
  the flag when you edit the start scripts or the Dockerfile, or lazily imported drivers record no
  spans.
- A workspace member generated earlier gets the file from the next command that regenerates its
  Dockerfile; the file is create-only, so an existing one is left byte for byte. A standalone
  project still adds it by hand.

### Broker timers start at `connect()`

**Who:** tests counting the broker's poll timers (`@setu-ts/messaging-plugin`).

The broker starts one poll and one reclaim timer at `connect()` for all subscriptions, so a handler
that subscribes lazily no longer parents every poll span to its request; a test that counted timers
created by `subscribe()` should count them after `connect()` instead.

### A malformed `act` claim is refused

**Who:** applications whose authorization server mints delegation tokens (`@setu-ts/auth-plugin`).

- A token whose `act` is present but is not a JSON object with a non-empty `sub` or `client_id` — a
  string, an array, or an object carrying neither — was accepted before and now answers `401`; the
  issuer strategy reports the reason `act-malformed`. A token without `act`, and one whose `act` is
  well formed, is unaffected.
- Decode a token your issuer mints and check that `act` is an object carrying `sub` (or
  `client_id`), for example `{ "act": { "sub": "agent-123" } }`; fix the issuer to emit that shape.

### 401s and scope 403s carry `WWW-Authenticate`

**Who:** applications with a bearer strategy or `resourceServer`, and their tests
(`@setu-ts/auth-plugin`, `@setu-ts/common`).

- An application that configured `jwt`, `issuers` or `resourceServer` sends
  `WWW-Authenticate: Bearer …` on a `401` (with `error="invalid_token"` when the request carried a
  Bearer credential) and on a `403` from `requireScopes` (`error="insufficient_scope", scope="…"`).
- If a test asserted the header was absent, update it; a client that ignored the header is
  unaffected. Nothing from the request is echoed, and an application-set header is left alone.

### `updateVersioned` replaces hand-written locking

**Who:** applications doing optimistic locking (`@setu-ts/database-plugin`).

- Replace a hand-written read-version / `updateWhere` / re-read sequence with
  `updateVersioned(repo, id, expectedVersion, data)` or `deleteVersioned`; it throws
  `VersionConflictError` (`409`) or `EntityNotFoundError` (`404`), so remove your own mapping of a
  `null` result.
- Records need a numeric version field (default `version`); `create` does not stamp it.
- A custom `ITenantDataStore` keeps compiling — the new `updateWhere`/`deleteWhere` members are
  optional — but without them `updateVersioned` answers `501`.

### `transaction()` does not classify your own errors

**Who:** applications catching errors around `db.transaction()` (`@setu-ts/database-plugin`).

- An error your own transaction work throws reaches you as itself: if you caught
  `DatabaseUnavailableError` around a transaction to detect a failed outbound call, catch the call's
  own error instead. Repository calls inside the work are still classified.
- Database outage errors that answered `500` now answer `503` or `504`, and a refused
  conditional-write precondition (`UnsupportedQueryFeatureError`) answers `400`; a client that
  retried only on `503` should treat `504` as outcome unknown and retry writes only when they are
  idempotent.

### `getRepository()` returns one instance per entity

**Who:** applications calling `getRepository()` repeatedly (`@setu-ts/database-plugin`).

`getRepository()` returns one repository per entity instead of rebuilding its data source and
wrapper on every call; do not attach state to it, and do not derive the entity name from request
input.

### The rate limiter emits draft-11 `RateLimit` fields

**Who:** clients parsing the old headers (`@setu-ts/auth-plugin`, `@setu-ts/common`,
`@setu-ts/exceptions`).

If you parsed `RateLimit-Limit`, `RateLimit-Remaining` or `RateLimit-Reset` — or exposed them
through CORS `exposedHeaders` — read the two Structured Field Lists of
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

- `q` is the quota, `w` the window in seconds, `r` remaining, `t` the seconds until reset; stacked
  limiters append one member each, so give each its own `policyName`. The factory now refuses
  options it used to accept, such as a fractional `windowMs`.
- Under the Problem Details formats (`rfc9457`, `rfc7807`) the 429's type and title changed to the
  IANA `quota-exceeded` type; the `default` format is unchanged. `ErrorResponseInit.problem`
  overrides it by hand, and nothing restores the old behaviour.

<!-- version:history -->

## 0.11.0

### One place for routes: `controller.ts` files

**Who:** projects that register routes (`@setu-ts/cli`).

A project that followed the guide without this change fails `setu check` (E014, E006, E003); the
layout is in [the CLI guide](cli-generate.md#where-files-go). A flat project switches once:

```bash
setu g module orders --adopt-controllers
```

`--adopt-controllers` applies only to the first module, while `src/modules/` is empty; it moves
every file under `src/controllers/` and `src/services/` into the module, rewrites imports and keeps
their URLs. A project that already has modules moves by hand: `git mv` the files into
`src/modules/<name>/`, add the module declaration, call `registerModules(app.router, app.services)`
in `setu.config.ts`, then run `setu sync`. `.routes.ts` is now `<name>.controller.ts`; once modules
exist, `controller`, `route`, `service`, `sse` and `setu add view` require `--module`.

### Move a plugin to node-redis with `fromNodeRedis`

**Who:** applications moving a Redis-backed plugin off ioredis (`@setu-ts/common`,
`@setu-ts/telemetry-plugin`, `@setu-ts/cli`).

Nothing changes for an application on ioredis. To move a plugin, install `redis` (v5 or v6) and pass
`fromNodeRedis(createClient({ url }))` as its `client` — one client per plugin, two for the realtime
backplane. Set the adapter's `commandTimeoutMs` (default 15 s) above the Redis Streams broker's
`blockSizeMs`, which must be positive. Close an injected client at shutdown; for traces on Node add
`instrumentations.redis`, the optional `@opentelemetry/instrumentation-redis` peer, and a
`NodeRedisClientFactory` that imports `redis` lazily.

### Add `build`, `deploy` and `test` scripts to an older workspace root

**Who:** existing workspace roots (`@setu-ts/cli`).

<!-- version:history -->

`setu workspace build` and `setu workspace deploy` work in any existing workspace. A root created
with 0.11.0 also gets the scripts (Deno: tasks); an older root keeps its manifest, so add the three
entries yourself: for npm, `"test": "npm run test --workspaces --if-present"`,
`"build": "setu workspace build"` and `"deploy": "setu workspace deploy"`; on Deno run
`deno task --recursive test` from the root (a root `test` task would call itself).

Generated Deployments read a `<member>-env` Secret through `envFrom`, and Compose services read the
member's `.env` (Docker Compose 2.24.0 or later). Deploy refuses a member whose Deployment does not
read its Secret, printing the `envFrom` lines to add; put values in `k8s/secrets/<member>/.env`.

### `signIn` accepts an empty `providers` list

**Who:** password-only applications that worked around the old refusal (`@setu-ts/auth-plugin`).

`signIn: { providers: [] }` no longer throws when neither `mfa` nor `passkeys` is set. An
application that worked around the refusal with `AuthPlugin({ session: { toPrincipal } })` and its
own session key can move to `IAuthSessionService.signIn` to get `refreshPrincipal`, `amr` and
session-id rotation at sign-in.

### `signIn.sessionStamp` ends every session of a user

**Who:** applications adding a stamp to a running application (`@setu-ts/auth-plugin`).

Adding `signIn.sessionStamp` to a running application ends every session whose user already has a
stamp: those sessions were recorded without one, and a recorded "no stamp" matches only a user whose
stamp is still `null`. Deploy it when a one-time sign-out is acceptable, or return `null` until
every session has been renewed.

### `requireAuth({ signInPage })` redirects page navigations

**Who:** applications adding a sign-in page redirect (`@setu-ts/auth-plugin`).

`requireAuth()` without options is unchanged. With `signInPage`, an anonymous `fetch()` still gets
`401`; only a page navigation is redirected. A route guarded by a role or permission guard alone
keeps answering `401`; put `requireAuth({ signInPage })` first to redirect it.

### `setu add messaging` and full-stack brokers

**Who:** standalone and workspace projects adding a broker or queue (`@setu-ts/cli`).

Existing standalone projects can run `setu add messaging --broker redis` or
`setu add queue --queue redis`; members receive the workspace transport automatically. Install again
after adding so the selected client is available. Existing calls and option values are preserved;
review the exact property printed when manual configuration is needed. Generated full-stack options
use `config.get`, so dotenv values and deployment environment variables both apply.

`setu add react-router` now refuses an app without a full-stack factory; create one with
`setu new <name> --template full-stack` or `setu generate app <name> --template full-stack`. Workers
continues to refuse broker and queue flags.

### `setu add view` and the styled app shell

**Who:** full-stack projects copying files from a fresh scaffold (`@setu-ts/cli`).

- Replace `classNames` from `app/lib/utils.ts` with `cn` from shadcn's `cn` package; add `cn`,
  `class-variance-authority` and `radix-ui` to runtime dependencies, `tailwindcss` and
  `@tailwindcss/vite` at `^4.3.3` to development dependencies, and put `tailwindcss()` before
  `reactRouter()` in Vite's plugins.
- Rerun `setu add view` to fill missing view setup; it preserves existing files and prints what
  needs manual work. A `build` or `start:dev` script it creates runs CSS once first.
- Workers receives only the dependency/JSX/example pieces; use Wrangler static assets for CSS. If
  adding a CSP, allow the inline theme scripts by hash or nonce.

### `setu build`, production images and Bun library resolution

**Who:** projects with generated Node, Bun or Deno scripts and images (`@setu-ts/cli`).

Update existing Node scripts explicitly; the CLI does not rewrite them:

```json
{
  "build": "tsc --noEmit && setu build",
  "start": "node --enable-source-maps dist/main.js",
  "start:dev": "tsx watch main.ts",
  "start:debug": "node --inspect --import tsx main.ts"
}
```

- Keep TypeScript, tsx and the CLI as development dependencies; prefix full-stack build and test
  with `react-router build && `. In full-stack socket `main.ts` pass the compiled server build to
  `createApp`, set `assetsDir` in `setu.config.ts` (not Workers) and `allowJs: true`.
- Bun roots need the hoisted linker; rerun `bun install` after adding it:

```toml
[install]
linker = "hoisted"
```

- Deno images switch the root's `nodeModulesDir` to `"manual"`. Use the generated Dockerfile and
  `.dockerignore` as the migration template; the optional `npmrc` build secret needs BuildKit.

### `setu check` in the generated check script

**Who:** projects whose `check` script should also gate wiring (`@setu-ts/cli`).

Nothing rewrites an existing project's scripts, so add it yourself: in a Node, Bun or Workers
project, add the CLI as a development dependency and append ` && setu check` to the end of the
existing `check` script, keeping whatever runs before it:

<!-- version:history -->

```json
{
  "scripts": { "check": "tsc --noEmit && setu check" },
  "devDependencies": { "@setu-ts/cli": "^0.11.0" }
}
```

A Workers project with a build keeps its build first. In a Deno project, add a `check` task
(`main.dev.ts` belongs in the `deno check` list only when you enabled the devtool):

```json
{
  "tasks": {
    "check": "deno check main.ts setu.config.ts && deno run -A npm:@setu-ts/cli@^0.14.1 check"
  }
}
```

Run `setu check` once before you add it; `setu sync` rewrites barrels for `setu.E003`. A plugin
command named `check` or `sync` is now shadowed by the built-in verb; rename it.

### Optional peers and `setu add` root entries

**Who:** Node and Bun Setu workspaces installing plugins with optional peers (`@setu-ts/common`,
`@setu-ts/cli`).

Re-run `setu add <plugin> --dir apps/<member>` for a plugin whose optional peers are missing at the
root, then run the printed install command from the root: the command records its peers in both root
and member `package.json` `dependencies`, leaving existing entries as they are.

For manually selected drivers, install peers within the version range the framework package
declares; avoid conflicting member pins, which can produce nested copies a hoisted plugin cannot
load. Deno workspaces and standalone projects are unchanged.

### Legacy cursors are refused with `InvalidCursorError`

**Who:** applications paginating with `findPage` on Memory, Prisma, Drizzle, MongoDB, DynamoDB,
Cosmos DB, Bigtable or D1 (`@setu-ts/database-plugin`, `@setu-ts/cloudflare-plugin`).

New fingerprints bind entity, key columns and sort, so old cursors are refused with
`InvalidCursorError` (400): restart pagination once on upgrade. Treat the cursor as a correctness
token and keep enforcing tenant predicates.

### A Drizzle tenant column resolves to `tenantId`

**Who:** Drizzle data sources with a tenant column (`@setu-ts/database-plugin`).

On Drizzle, a default tenant column `tenant_id` resolves to the model property `tenantId` when
declared as `tenantId: text('tenant_id')`. Use model properties in payloads. The bridge caches the
resolved field per entity, stamps it last, strips it from updates, and uses it for ownership and
conditional writes. An absent or ambiguous column now throws `TenantColumnUnresolvedError` (500).

### Refused values answer `InvalidFieldValueError`

**Who:** applications writing payloads through Drizzle, Prisma or D1 (`@setu-ts/database-plugin`,
`@setu-ts/cloudflare-plugin`).

D1 unknown payload fields and invalid identifiers, and Prisma unknown payload fields, answer 400
`UnknownPayloadFieldError`. PostgreSQL field-type refusals, `P2007` refusals and D1 STRICT-table
refusals answer 400 `InvalidFieldValueError`. Memory, MongoDB, DynamoDB, Cosmos DB and Bigtable
store unknown fields — restrict request fields in the route body schema. Attach a node-postgres pool
`'error'` listener in app setup; the app owns closing it. Prisma conditional writes use the same 400
split, replacing `501`.

### Upgrade `zod` and override `@azure/msal-node` for Azure secrets

**Who:** applications validating with Zod 3 and users of the Azure secrets provider
(`@setu-ts/openapi-plugin`, `@setu-ts/validation-plugin`, `@setu-ts/decorator-plugin`).

Upgrade Zod to `>=4.6.6 <5` and migrate any Zod 3 API usage; OpenAPI schemas without `toJSONSchema`
now produce `{}` and the existing `not a recognized zod schema` diagnostic. Regenerate OpenAPI
documents and clients after upgrading.

If you use the Azure secrets provider (`@azure/identity`), add this pnpm override to your
`pnpm-workspace.yaml` until Azure ships an identity release that accepts patched MSAL Node:

```yaml
overrides:
  '@azure/msal-node': ^7.1.0
```

For npm, put `"overrides": { "@azure/msal-node": "^7.1.0" }` in the root `package.json`, reinstall,
and verify the lockfile resolves MSAL Node 7.1.0 or newer. These steps address
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and
[GHSA-xcx6-jx8p-x3h5](https://github.com/advisories/GHSA-xcx6-jx8p-x3h5).

### NATS subscriptions share one consumer, and `publishTimeoutMs` bounds publishes

**Who:** applications on the NATS arm without a `queue`, and every application that publishes
(`@setu-ts/messaging-plugin`).

- A queue-less `subscribe()` (or `respond()`) now shares one durable consumer per topic: each
  message reaches one replica. To keep the old fan-out, pass a `queue` stable and unique per replica
  (for example the pod name) — never a random per-start value.
- Publishes reject with `PublishTimeoutError` at `publishTimeoutMs` (default 15000 ms); a timeout
  does not cancel delivery, so retries need de-duplication. `publishTimeoutMs: 0` restores the
  unbounded Redis Streams wait; the NATS bound moved from the client's fixed 5 s.
- The `request()` reply inbox is ephemeral, and consumers earlier releases leaked are reaped after 5
  minutes idle.

### A mail outage no longer fails `/ready`

**Who:** applications registering `HealthPlugin`, and those using `@setu-ts/mail-plugin`,
`@setu-ts/queue-plugin`, `@setu-ts/realtime-backplane-plugin`, `@setu-ts/database-plugin` migration
readiness or the gRPC health bridge.

- A mail outage no longer fails `/ready`: the `mail` indicator is registered outside readiness by
  default, while `/health` still reports the outage (503). To restore the previous behaviour, pass
  `HealthPlugin({ readiness: { include: ['mail'] } })`.
- `HealthPlugin({ readiness: { include: [...], exclude: [...] } })` overrides membership by name; an
  invalid list throws `TypeError` at `HealthPlugin(...)`.
- An unanswered queue or backplane reachability check reports `up` with `reachable: 'unknown'`, gRPC
  health maps readiness, and a paused database reads `degraded` in one bound.

### Generated projects, CSRF and `setu add` defaults

**Who:** existing projects and apps behind a TLS proxy (`@setu-ts/cli`,
`@setu-ts/http-security-plugin`).

<!-- version:history -->

- **Full-stack behind a TLS proxy:** a project generated before 0.11.0 answers 400 on every
  full-stack action. Add IP security
  (`httpSecurity: { ipSecurity: { trustProxy: true, trustedProxies: [...] } }`) or read
  `TRUSTED_PROXIES` as new scaffolds do; never trust `0.0.0.0/0`.
- **CSRF:** a same-origin form POST under the default referrer policy now passes; remove a
  `referrerPolicy: 'same-origin'` workaround, or keep refusing with
  `csrf: { acceptNullOriginSameOrigin: false }`.
- **Swagger UI `{ baseUrl }`:** install `swagger-ui-dist@5.33.3` exactly (Deno: import-map entry +
  `--allow-read`).
- **Telemetry:** `setu add telemetry` records the four OpenTelemetry peers; unpinned names fail
  ERESOLVE.
- **Generated tests:** add `--test-force-exit` to an existing Node project's `test` scripts.

### A `cloudflare-workers` project can run tests

**Who:** Workers projects scaffolded before this release (`@setu-ts/cli`).

<!-- version:history -->

A `cloudflare-workers` project scaffolded before 0.11.0 has no test scripts, and its `deno.json`
`test` task permits an empty suite. Add the two scripts and the devDependencies new scaffolds ship:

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

Prefix both commands with `npm run build && ` when the tests need the built Worker, and add `"node"`
to `types` in `tsconfig.json`. Then add `test/support/server.ts`, which boots the Worker on workerd
through wrangler's `createTestHarness`, and write tests that call `startTestServer()` and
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

### `setu agents` reports stale briefs after an upgrade

**Who:** projects with an `AGENTS.md` written by an older CLI (`@setu-ts/cli`).

- Re-run `setu agents` and commit the rewritten briefs: `setu agents --check` reports every brief
  written by an older CLI as stale, so a CI job running it fails on the version bump.
- `setu agents --dry-run` speaks in `would create` / `would update` / `unchanged`; a script that
  matched the old `would write <path>` line must match the verb.
- Add `--strict` to `setu agents --check` where CI should also fail on a missing agent card.

### A generated module 404 says `not found`

**Who:** projects with modules generated before this release (`@setu-ts/cli`).

<!-- version:history -->

A pre-0.11.0 generated module still echoes the id in its 404; new modules answer
`<Pascal> not found.` An existing module keeps its text until you edit the detail in its controller
or routes. A test that asserted the old `<Pascal> <id> was not found.` must assert the fixed detail
instead, and should not assert that the id is echoed.

### A `singleton` reaching a `scoped` service fails the boot

**Who:** applications that register `DiPlugin`, and any code implementing `IContainer` itself
(`@setu-ts/di-plugin`, `@setu-ts/common`, `@setu-ts/decorator-plugin`).

- A boot failure naming a `captive` dependency means a `singleton` reaches a `scoped` service,
  directly or through `transient`s. Make the dependent `scoped` too, or resolve per request:
  `container.forRequest(ctx).resolve(token)` in a handler, or `@Params(Service(token))` on a
  decorated one.
- A decorated **controller** is always a singleton, so a controller constructor that takes a scoped
  service needs the handler-parameter form:

```typescript
// Before: constructor(private readonly reports: ReportService) {} — now a boot failure
@Get()
@Params(Service<ReportService>('report-service'))
today(reports: ReportService) {
  return reports.summary();
}
```

- A boot failure naming a `missing` dependency or a `cycle` used to surface on first resolution; it
  now fails `app.start()`, listing every finding at once. A `scoped` token resolved on the root
  container throws `ScopeRequiredError`; resolve it through `forRequest(ctx)` or a scope from
  `createScope()`.

### `DiPlugin` closes the container after the last bootstrap hook

**Who:** code that registers providers after start, and tests (`@setu-ts/di-plugin`).

- **`ContainerClosedError`**: move a `register` that runs after `app.start()` into a plugin's
  `register()`, `onInit` or `onBootstrap`.
- A scope may still register tokens its parent does not have, but registering one the parent has now
  throws; register the replacement on the root, or use `overrideProvider` in tests.
- A provider registered on a scope lives as long as that scope; a `singleton` lifetime there means
  once per scope.

### `useFactory` receives its resolved `inject` entries

**Who:** factories registered with `useFactory` (`@setu-ts/common`).

`useFactory` is called with the resolved `inject` entries in order. A zero-argument factory that
resolves from a captured container keeps working, but boot validation cannot see what it uses;
prefer:

```typescript
{ useFactory: (db: Db) => new Repo(db), inject: [DB] }
```

### Own `IContainer` implementations add `forRequest` and `dispose`

**Who:** applications implementing `IContainer` themselves (`@setu-ts/common`).

Add `forRequest(ctx)` and `dispose()`. Delegating to the wrapped container, as `OverridingContainer`
in `@setu-ts/testing` does, is enough for a wrapper. `ScopeManager` is gone from
`@setu-ts/di-plugin`; nothing replaces it as an export.

### `forRequest` needs a real request context

**Who:** unit tests of request-scoped handlers (`@setu-ts/kernel`, `@setu-ts/testing`).

Test them through `createTestApp` and `inject()`: a `createTestContext` context makes `forRequest`
throw `RequestScopeUnavailableError`. A `dispose` that takes longer than 5 s no longer holds the
response, the scope's other disposals or `app.stop()` — it is reported and the rest still run. A
streamed response whose request used a scope keeps `stop()` waiting for its body, up to the drain
bound.

<!-- version:history -->

## 0.10.0

### `engines.node` now requires a patched release

**Who:** projects on any runtime (`@setu-ts/cli` included).

Every package now declares `"node": "^22.23.4 || ^24.22.1 || >=26.12.1"`, carrying the 2026-10-21
Node security fixes — upgrade Node on machines, CI and servers.

- **Rebuild container images with `--pull`** (a cached layer stays old).
- **Rebuild every single executable (SEA)**, including one from `docker/Dockerfile.compiled`: it
  embeds the Node binary it was built with. CVE-2026-106074 also names SEAs: `crypto.randomUUID()`
  and `crypto.randomInt()` can repeat values — `runtime.uuid()` uses the former for its ids.
- **Treat outbound HTTPS as exposed until patched**: Node's `fetch` decompresses `br` itself,
  reaching the Brotli decoder flaw (CVE-2026-111497) through the SDK client, OIDC fetches, service
  discovery, Vault, and the SendGrid, Twilio, FCM and Slack providers.

### Declared `@ApiOperation` ids and descriptions

**Who:** applications documenting routes and generating SDK clients (`@setu-ts/openapi-plugin`,
`@setu-ts/sdk`).

`@ApiOperation({ operationId, description })` now reaches the document and previously ignored ids
are used verbatim: `listUsers` on `GET /users` replaces `get-users`. Regenerate SDK clients and
update callers — every id-derived name (`<Op>Args`, `<Op>Error`, hoisted components,
`x-setu-unrepresentable[].at`) can change, and declared ids are reserved first, so an undeclared
route can shift to `get-users-2`.

Blank or duplicate declared ids fail `app.start()` with `OperationIdError`; remove an id to keep
deriving it. Routes registered after bootstrap are checked when the document is first built, so
invalid ones cause a request-time `500`. Declared `getUsers` beside derived `get-users` both
sanitize to `getUsers`, which the SDK generator refuses — choose distinct sanitized names.

### The default `EnvProvider` falls back to config

**Who:** applications reading secrets from the environment (`@setu-ts/secrets-plugin`,
`@setu-ts/session-plugin`).

The default `EnvProvider` now resolves string secrets present only in ConfigPlugin's snapshot,
including `.env` values; environment strings still win. A dotenv file at runtime now satisfies
`SessionPlugin`'s missing-`SESSION_SECRET` refusal — keep dotenv files out of production, or keep
environment-only reads with:

```typescript
SecretsPlugin({ options: { configFallback: false } });
```

`configFallback` defaults to `true`; a non-boolean value throws at construction. A validation schema
must declare the secret key or pass unknown keys through — stripped keys stay missing.
Config-sourced secrets follow `${NAME}` expansion: for literal references in secrets containing `$`,
use `ConfigPlugin({ expandVariables: false })` or set the secret in the real environment. Only
string config values qualify; on Workers, config normally adds no keys beyond `runtime.env`.

### Validated bodies require `application/json`

**Who:** applications calling validated routes (`@setu-ts/validation-plugin`).

Send `Content-Type: application/json` on JSON requests to `validateBody` or `@ValidateBody` routes
using the first-party validation service; any `application/*+json` type also passes, ignoring case
and parameters. An unsupported type — including `text/plain` or an absent header — now answers
`415 Unsupported Media Type` before reading the body: `fetch` with a string body and no headers is
refused, and an empty body-validated request without the header answers 415 instead of 400. A form
type on a JSON-only route answers 415 instead of 400; `{ forms: true }` still opts that validator
into form bodies. Routes reading `ctx.request.json()` directly are unchanged, and replacement
`IValidationService` implementations own their media-type handling. Cookie-authenticated routes
still need `csrfMiddleware` or `csrfFormMiddleware`.

### Modules live in `src/modules/<name>/`

<!-- version:history -->

**Who:** projects with pre-0.10.0 functional modules (`@setu-ts/cli`).

Existing modules need no layout changes: `src/controllers/<name>.routes.ts` files stay wired by the
controllers barrel; only new ones use the new layout. `setu generate module` prints the
`registerModules(app.router, app.services);` line and import to add.

<!-- version:history -->

To adopt the layout for a pre-0.10.0 module, move `src/controllers/<name>.routes.ts` into
`src/modules/<name>/`, change its service import to `./<name>.service.ts`, widen its registrar to
`register<Pascal>Routes(router: IRouterApi, services?: IServiceRegistry)`, and replace
`src/modules/<name>/index.ts` with the CLI-generated registrar — it exports
`register<Pascal>Module(router, services?)` calling it — in the same change. Until the index is
replaced, `--module <name>` commands refuse the module. Then run a `--module <name>` generate
command to regenerate the activation barrel. The `index.ts` no longer re-exports the service —
import it from `./<name>.service.ts`.

### Read validated values with `value(ctx)`

**Who:** applications casting validated bodies (`@setu-ts/validation-plugin`).

To stop casting validated values, switch the
`ctx.state.get(validatedStateKey('body')) as z.infer<typeof Schema>` read to the validator itself —
declare `const body = validateBody(Schema);`, list it in the route's `middleware`, and read
`body.value(ctx)` in the handler. `value(ctx)` throws a `TypeError` naming the target when that
validator did not run on the request or a later validator for the same target overwrote it. The
state-key read still works and is unchanged if you keep it.

### Generated tests split `test` and `test:e2e`

**Who:** projects regenerating tests and tasks (`@setu-ts/cli`).

New scaffolds split `test` (every `*.test.ts` except `*.e2e.test.ts`) and `test:e2e` (only
`*.e2e.test.ts`, over real HTTP through the CLI-owned `test/support/server.ts`); `setu new` emits
`test/e2e/app.e2e.test.ts` on socket targets, and `setu g module` adds a per-module
`<name>.e2e.test.ts` beside the module. `<name>.test.ts` replaces `<name>.service.test.ts` (it
drives the module in-process through `createTestApp({ app: await createApp() })`), and a module on
Cloudflare Workers no longer emits a test.

### Form bodies need `{ forms: true }` and CSRF

**Who:** applications accepting form posts on validated routes (`@setu-ts/validation-plugin`,
`@setu-ts/session-plugin`).

Send the JSON media-type header above. To accept form posts, pass `{ forms: true }` to
`validateBody` or `@ValidateBody` and add `csrfFormMiddleware`; that route then validates
`application/x-www-form-urlencoded` and `multipart/form-data` bodies with the same schema — numbers
and booleans arrive as strings (use `z.coerce`), a file part is the framework's `FormFile` (not a
web `File`), a repeated field becomes an array in wire order, and a name ending `[]` is always an
array. An over-limit body on a validated route answers `413` instead of `400` when
`RuntimePlugin({ maxBodyBytes })` is set. `zod` is declared by every template that installs
`validation-plugin` and added by `setu add validation` on every runtime.

### NATS scaffolds set `streamSubjects`

**Who:** projects publishing through NATS (`@setu-ts/cli`, `@setu-ts/realtime-backplane-plugin`).

New scaffolds set `streamSubjects: ['app.>', 'rr.req.app.>', 'rr.inbox.>']`, so every topic
published through NATS must start with `app.`. An existing project keeps its own stream and
subjects. If it uses `RealtimeBackplanePlugin` on the `'messaging'` transport, set
`topic: 'app.realtime'`; its default `setu-ts.realtime` is outside the emitted set. Only one stream
per account may own `rr.inbox.>`, so remove the scaffold's `MESSAGING` stream before adopting the
set on an account that already has one.

### Ignore dotenv files in `.gitignore` and `.dockerignore`

**Who:** projects with workspace ignore rules (`@setu-ts/cli`).

Add `**/.env`, `**/.env.*` and `!**/.env.example` to `.dockerignore`, and `.env`, `.env.*`,
`!.env.example` to the workspace root `.gitignore`. A custom `--env-file name` is not covered by the
generic rules.

### Re-run `setu add websocket` for the `ws` peer

**Who:** Node projects using websockets (`@setu-ts/cli`, `@setu-ts/runtime`).

Re-run `setu add websocket`; it writes the `ws` peer into `package.json` even when the plugin is
already installed. A missing `ws` now also reports the failed handshake once instead of refusing
silently.

### A Workers full-stack `check` runs the build first

**Who:** Workers full-stack projects (`@setu-ts/cli`).

A Workers full-stack project's `check` script now runs the build first, because its entry imports
the compiled server build. An existing project can change its `check` script to
`npm run build && tsc --noEmit`.

### Set `healthProbes` and `metricsEndpoint` on adopted workspaces

**Who:** workspaces adopted before this release (`@setu-ts/cli`).

`setu adopt` records `healthProbes`/`metricsEndpoint` from the project's dependencies. A workspace
adopted before this release keeps its manifest as written: an absent record stays "unknown", so its
Kubernetes probes stay `tcpSocket` and its Prometheus annotations stay off until you set the fields.

### Existing job modules export `create<Pascal>JobProcessor`

**Who:** functional projects with `queue-plugin` and standalone job modules (`@setu-ts/cli`,
`@setu-ts/queue-plugin`).

`setu generate job` now emits the module's exported `create<Pascal>JobProcessor` factory and the
managed `src/jobs/index.ts` barrel beside it. An existing standalone `src/jobs/<name>.job.ts` that
exports no processor factory is skipped and reported by `setu generate`: add the
`create<Pascal>JobProcessor` export to the module, or delete the file and regenerate it. A
functional project without `queue-plugin` is unchanged: the standalone function is emitted and
scanned as before, with no skip report.

### `--dry-run` exits 1 on a collision

**Who:** scripts and CI steps running CLI dry runs (`@setu-ts/cli`).

The `--dry-run` of `setu generate`, `setu new`, `setu library` and `setu generate app` now reports
`WOULD REFUSE: <path> already exists` for every file a real run would refuse to overwrite and exits
1 when any exists, matching `setu adopt`; before, it printed `would create` for every file and
exited 0 before the existing-file check ran. A script or CI step that ran a dry run over files that
already exist and expected exit 0 must handle the new exit 1. A clean dry run still exits 0,
printing the `would create` / `would update` / `unchanged` lines.

### Pass the database and ledger to `runMigrations`

**Who:** applications running migrations (`@setu-ts/database-plugin`).

Regenerate managed `src/migrations/run.ts` and `index.ts` with `setu generate migration`. Replace
custom `runMigrations('up')` calls with
`runMigrations('up', { database, ledger: createMigrationLedger(database) })`, importing
`createMigrationLedger` from `@setu-ts/database-plugin`. Existing zero-argument `up`/`down` methods
remain assignable; new migrations can receive `{ database }`.

Create the application-owned ledger table or entity mapping from the database-plugin README before
running. Run one migration job and make each change idempotent: ledger writes follow changes outside
any transaction. Import `MIGRATION_NAMES` from `./src/migrations/index.ts` and opt in with
`DatabasePlugin({ readiness: { migrations: MIGRATION_NAMES } })`. Socket entry points boot without a
port; named connections need a caller. Workers runners have no entry block: call from code holding
bindings or use `wrangler d1 migrations`.

### A warm discovery cache reports `up` during outages

**Who:** applications alerting on discovery health (`@setu-ts/service-discovery-plugin`).

Discovery warm-cache outages now keep the indicator `up`. If you alerted on `degraded`, inspect
`data.degraded` and `data.reachable` instead; `/ready` keeps serving warm replicas.

### `IRequest.ip` is the socket peer

**Who:** applications behind proxies and using rate limits (`@setu-ts/runtime`, `@setu-ts/common`,
`@setu-ts/http-security-plugin`).

Node, Deno and Bun now set `IRequest.ip` to the socket peer, normalized from IPv4-mapped IPv6.
Unauthenticated `defaultRateLimitKey` calls therefore use `ip:<peer>` instead of one global
`anonymous` bucket. Review limiter budgets; behind a proxy register IP security with
`trustProxy: true` and `trustedProxies` to count clients rather than proxies. The trusted-proxy walk
now starts at that peer: list every legitimate proxy or sidecar, because a sidecar omitted from the
list now resolves as the client and its forwarded headers are ignored. Direct callers cannot select
their own identity with a forged header.

### Loaders see the public URL behind `trustedProxies`

**Who:** full-stack applications behind `trustedProxies` (`@setu-ts/react-router-plugin`,
`@setu-ts/common`, `@setu-ts/http-security-plugin`).

With IP security in `trustedProxies` mode and a trusted socket peer, React Router loaders/actions
now see the public URL; no other mode publishes a forwarded origin. Update redirects or tests that
expected the internal URL. `requestOriginOf` and `publicRequestUrl` in `@setu-ts/common` expose the
same origin. Select `forwardedHeader: 'forwarded'` for RFC 7239 instead of `X-Forwarded-*`; do not
also set `ipHeader`. Configure your proxy to overwrite the chosen origin headers. Use a configured
base URL for security-sensitive links.

### `csrf: {}` behind TLS termination

**Who:** applications behind TLS termination (`@setu-ts/http-security-plugin`,
`@setu-ts/session-plugin`).

`csrf: {}` works behind standard TLS termination using a validated `X-Forwarded-*` own-origin
candidate, even without IP security, for requests whose browser sends `Sec-Fetch-Site: same-origin`
(every current browser does). This comparison grants no proxy trust to session cookies or URLs.
Session `cookie.secure: 'auto'` follows the trusted origin protocol; its default stays `true`.
`'auto'` with `sameSite: 'none'` is refused at construction. See
[Behind a reverse proxy](./deployment.md#behind-a-reverse-proxy).

### Invalid scheduler times reject with `RangeError`

**Who:** applications registering scheduler jobs (`@setu-ts/scheduler-plugin`).

Fix invalid values before registering a job: the async `delay` call now rejects with a `RangeError`
for a non-finite or negative `delayMs`; `every` rejects for a non-finite or non-positive
`intervalMs`; `delay`, `every` and `cron` reject for a non-finite or negative `retry.delay`. Zero
`delayMs` and zero `retry.delay` are still accepted, and there is no upper delay or interval limit.
Long waits now run until their due time instead of being clamped to about 1 ms. `resume()` now
rejects on a disconnected service: call `connect()` first.

### Refresh tokens before `exp`

**Who:** applications verifying JWTs (`@setu-ts/auth-plugin`).

First-party `JwtService.verify` now uses fractional seconds without clock tolerance and rejects once
`now >= exp`, instead of accepting a token for up to one second after expiry; it also rejects while
`now < nbf`. Update tests or clients that assumed a token remained valid during the second of its
`exp`. The outside-issuer verifier (`issuers`) now rejects exactly at `exp + clockToleranceSec` too
(previously only after it); its not-before check remains `now + clockToleranceSec < nbf`.

### A key change through `update` answers `PrimaryKeyChangeError`

**Who:** applications updating rows (`@setu-ts/database-plugin`, `@setu-ts/cloudflare-plugin`).

Every `update` and `updateWhere` of the eight data sources now refuses a payload carrying a key
column whose value differs from the addressed key, with `PrimaryKeyChangeError` (branded
`400 Bad Request`), before any I/O. If your code relied on the old divergence — a driver moving the
row or answering success with the key column stripped — the same call now rejects. An equal value is
still accepted, compared as a string (`update('5', { id: 5 })` works; `'05'` against `5` is refused)
or by time for `Date` values. Bigtable's old `501` `UnsupportedQueryFeatureError` (`row-key`) answer
is the same `400`; branch on the error, not the status.

### Bad cursors answer `InvalidCursorError`

**Who:** applications paging with cursors (`@setu-ts/database-plugin`).

A `?cursor=` token that is malformed, was made under a different sort, or is the wrong shape for the
target now rejects with `InvalidCursorError` (branded `400 Bad Request`, fixed detail "The
pagination cursor is not valid for this query.") from every `findPage` implementation, before any
backend call; `instanceof UnsupportedQueryFeatureError` no longer matches it. `501` remains for a
backend that cannot page the query at all, so a catch that meant "this backend cannot page" must now
distinguish the two.

### Drizzle refuses unknown payload fields with `UnknownPayloadFieldError`

**Who:** applications writing through Drizzle (`@setu-ts/database-plugin`).

Pick the columns before a Drizzle write: a `create`, `update` or `updateWhere` payload that names a
field that is not a column of the table is now refused by name before any I/O instead of being
dropped by Drizzle, with `UnknownPayloadFieldError` (`400`); if you passed a whole DTO, project the
table's columns first. A Drizzle table whose key column is not a column of the table is now refused
when the repository is created (`getRepository`), instead of lazily inside `findById`, `update` or
`delete` — check the table definition and the `primaryKey` override at startup, not on first use.

### Bound PostgreSQL calls with `query_timeout`

**Who:** applications on PostgreSQL (`@setu-ts/database-plugin`).

The plugin adds no call deadline of its own — a JavaScript deadline cannot cancel the statement, and
inside a transaction it rejects while the statement may still commit. Set `query_timeout` (and
`connectionTimeoutMillis` for the connect attempt) on the `Pool` you hand Drizzle; a query that hits
the bound now answers `504 Gateway Timeout` with `DatabaseTimeoutError` (fixed detail "The database
did not answer in time."), and node-postgres's second connect-timeout message answers `503` beside
`timeout exceeded when trying to connect` instead of a masked `500`. The timed-out statement may
have run, so a write's outcome is unknown — make a retried write idempotent. See the
`@setu-ts/database-plugin` README's `Bounding a call` section.

### Set `details: true` for full health bodies

**Who:** dashboards reading health indicator data (`@setu-ts/health-plugin`).

`/health`, `/live`, and `/ready` now return status-only checks by default:
`{ status, timestamp, checks: { name: { status } } }`. Dashboards that read `checks[*].data` or
`latencyMs` must set `HealthPlugin({ details: true })` (or a starter's `health: { details: true }`).
Programmatic health reports stay full and the gRPC bridge is unchanged; diagnostics never carried
indicator `data` and are unaffected.

### `SwaggerOptions` selects the asset mode

**Who:** applications serving Swagger UI (`@setu-ts/openapi-plugin`).

Swagger UI now self-hosts its assets. Install `swagger-ui-dist` (`^5`) where `OpenApiPlugin` or a
starter serves Swagger. On Deno, add `"swagger-ui-dist": "npm:swagger-ui-dist@5.33.3"` to the
`imports` of the app's `deno.json` (workspace: the member's or root's), and keep `--allow-read` on
the start task. With `nodeModulesDir: "manual"` (Deno's default beside a `package.json`), run
`deno install` from the workspace root first, or startup fails with
`OptionalDependencyUnavailableError`. For the pinned external assets instead, set
`OpenApiPlugin({ swagger: { assets: 'cdn' } })`; Workers needs that mode or
`assets: { baseUrl: '/assets' }` serving the exact 5.33.3 files for SRI. `swagger-ui-dist` pulls
`@scarf/scarf`, whose `postinstall` sends analytics; set `"scarfSettings": { "enabled": false }` in
the root `package.json` npm runs from.

### Scoped RBAC needs grants: `principalAuthorityIsGlobal`

**Who:** applications using scoped RBAC (`@setu-ts/auth-plugin`).

Scoped RBAC no longer reads the principal's own roles. If your scoped checks (`requireScopedRole`,
`requireScopedPermission`, `@ScopedRoles`, `@ScopedPermissions`) passed because a token carried the
role or permission, they now answer `403` until the principal holds a grant for that scope. Issue
the grants, or set `scopedRbac: { …, principalAuthorityIsGlobal: true }` to keep the old behaviour —
every principal role and permission then counts in every scope.

### `exemptBearer` exempts only authenticated bearer requests

**Who:** applications with `SessionPlugin({ csrf: {} })` (`@setu-ts/session-plugin`).

With `SessionPlugin({ csrf: {} })`, a request with `Authorization: Bearer <token>` skips the
form-token check only when a bearer strategy authenticated it and it restored no session. Remove an
`exclude` such as `/^\/api\//` added only for a bearer API; set `csrf: { exemptBearer: false }` to
keep checking. The exemption trusts no bare header: junk and unauthenticated bearer headers are
still verified. A request holding a valid session cookie must still send the CSRF header with a
valid bearer token; an exempted request's session writes are not committed and send no `Set-Cookie`.
The form-CSRF middleware moved from priority 275 to 325; custom middleware that relied on it running
must move above 325.

### `PasswordHasher` hashes at 600,000 iterations

**Who:** applications storing password hashes (`@setu-ts/auth-plugin`).

Existing hashes keep verifying. To upgrade them, re-hash on a successful sign-in:

```typescript
if ((await hasher.verify(user.passwordHash, password)) && hasher.needsRehash(user.passwordHash)) {
  await saveHash(user.id, await hasher.hash(password));
}
```

On Cloudflare Workers, which are reported to refuse PBKDF2 counts above 100,000, construct the
hasher with `new PasswordHasher(runtime, { iterations: 100_000 })`. Since 0.15.0, add
`algorithm: 'pbkdf2'`.

### `OutboxRowStateError` gains `'invalid-id'`

**Who:** applications releasing outbox and inbox rows (`@setu-ts/messaging-plugin`).

An unhandled `release` refusal now answers its own status instead of a masked `500`: `400` for a bad
row id (`invalid-id`), `404` for an absent row (`missing`), and `409` for a row in the wrong state
(`not-failed` for the outbox, `not-parked` for the inbox). No reader action is needed — match the
new status instead of the old `500`; the rejection is the same one.

An outbox `release` with an empty or non-string row id no longer rejects with a bare `TypeError`; it
rejects with `OutboxRowStateError('invalid-id')` (the `400` above), like the other refusals. If you
switch on `outcome` exhaustively without a `default`, add a case for `'invalid-id'`.

### `visibilityTimeoutMs` renews the delivery lease

**Who:** applications running Redis queues (`@setu-ts/queue-plugin`).

Redis queues now use a renewed 30000 ms delivery lease (`visibilityTimeoutMs`, `1000`–`2147483647`).
Redis 5+ and `eval` are required; an injected client without `eval` keeps the old behavior, with one
report naming the inactive option. The service renews every third of the lease while a processor
runs, reporting renewal failure once. Raise the duration for expected event-loop pauses; delivery
remains at least once; make processors idempotent. A live stuck processor keeps renewing and is not
reclaimed.

Drain old replicas before upgrading: their scores expire immediately, each abandoned lease counts as
an attempt; dispatch dead-letters a job above `maxAttempts` without running it. RabbitMQ queues
recover automatically — unacked jobs redeliver with their original attempt count.

### `QueueProcessorDefinition` processors run as methods

**Who:** applications defining queue processors (`@setu-ts/queue-plugin`).

`QueueProcessorDefinition<T>` accepts typed payload processors and calls them as methods on the
definition. Its `processor` member loses `readonly`; enforce immutability in application code if
needed.

### Redis `keyPrefix` namespaces the queue keys

**Who:** applications sharing a Redis instance (`@setu-ts/queue-plugin`).

Redis `keyPrefix` defaults to `queue:`. Give applications on shared Redis distinct prefixes. Drain
or migrate existing jobs before changing a deployed prefix; the RabbitMQ `prefix` option does not
configure Redis.

### Deno `close()` waits a 1000 ms grace

**Who:** Deno applications (`@setu-ts/runtime`).

Deno stop initiates HTTP shutdown after the kernel's bounded drain and waits for shutdown or a 1000
ms grace, catching a rejection. Lifecycle cleanup then runs even with requests still in flight. Put
resource teardown in shutdown/close hooks. The default drain plus grace bounds stop at about 11 s.

### Workers projects: thread `waitUntil` through the factory

**Who:** Workers projects (`@setu-ts/cloudflare-plugin`).

<!-- version:history -->

0.10.0 scaffolds pass `waitUntil` from `src/index.ts` into `createApp` in `setu.config.ts` as its
second parameter, on every template. The CLI does not edit existing projects, so one scaffolded by
0.9.0 or earlier keeps what it had — only `microservice` threaded `waitUntil`, the others call
`createApp(env)`.

`setu add cloudflare` prints a registration that reads `waitUntil`; in an older project, make two
edits:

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

A 0.10.0 project already has the parameter, named `_waitUntil`; rename it to `waitUntil` when you
add the registration. From 0.13.0, `setu add cloudflare` adds the `CloudflarePlugin` call and
renames the parameter itself in generated configurations.

Without `waitUntil`, `CloudflarePlugin` logs one warning at startup on Workers; `cacheApiMiddleware`
awaits its cache write before answering instead of losing it.

### Full-stack Workers projects: pass `serverBuild` as a module

**Who:** Workers full-stack projects (`@setu-ts/cli`).

<!-- version:history -->

A `full-stack` Workers project scaffolded by 0.9.0 cannot start: `setu.config.ts` locates the server
build with `new URL('./build/server/index.js', import.meta.url)`, unresolvable in a bundled Worker.
A new scaffold is simplest; to repair one:

- `src/index.ts`: import the sink and the server build, then pass `serverBuild` as `createApp`'s
  fourth argument:

  ```typescript
  import { waitUntil } from 'cloudflare:workers';
  import * as serverBuild from '../build/server/index.js';
  // …
  return createApp(env, waitUntil, undefined, { serverBuild });
  ```

- `tsconfig.json`: `"allowJs": true`, `"node"` in `compilerOptions.types`, `@types/node` `^24.0.0`
  in devDependencies.
- `setu.config.ts`: a second `_waitUntil` parameter on `createApp`; `ssr` widened to
  `{ serverBuild: unknown } | Pick<ReactRouterPluginOptions, 'loadRequestHandler' | 'mode'>`,
  passing `serverBuild: ssr.serverBuild` when present, else `serverBuildPath`.
- `wrangler.toml`: `[assets]` with `directory = "./build/client"`, `[build]` with
  `command = "npm run build"`. A gitignored `.dev.vars` carries `SESSION_SECRET` for `wrangler dev`;
  set production with `wrangler secret put SESSION_SECRET`.

### Readiness stays `up` where indicators used to degrade

**Who:** applications alerting on indicator status (`@setu-ts/health-plugin`,
`@setu-ts/messaging-plugin`).

Seven indicators now remain `up` where they previously reported `degraded`, so `/ready` changes from
503 to 200 and `/health` no longer changes overall status for these conditions. Migrate alerts to
inbox `data.parked` / `data.reasons`, outbox `data.reasons` (all six reasons), realtime-backplane
`data.reachable`, worker-pool `data.available`, static-files `data.fs`, auth `data.current` /
`data.issuers`, and feature-flags `data.healthy` / `data.detail`. `degraded` still means out of
rotation: `/ready` 503, `/health` 200. Healthy Kubernetes and Consul discovery probes now preserve
their receiver and allow readiness.

### `RedisRateLimitStore` bounds commands at 15000 ms

**Who:** applications rate-limiting through Redis (`@setu-ts/auth-plugin`, `@setu-ts/cache-plugin`).

Cache and rate-limit connection faults now carry `503` status hints instead of reaching
`errorHandler` as masked 500s; cache-backed sessions inherit the cache response. Update response
handling to accept 503 and inspect `cause` instead of checking raw driver errors. WRONGTYPE and
programming errors are unchanged.

Built `RedisRateLimitStore` clients now use a 15000 ms command bound. Configure `commandTimeoutMs`
higher for slow Redis, or `0` for the previous unbounded wait; configure injected clients directly.

### Messaging `publishTimeoutMs`, `reconnect` and Kafka group starts

**Who:** applications publishing through a broker (`@setu-ts/messaging-plugin`).

Kafka and Pub/Sub now bound publishes at 15000 ms. Set `publishTimeoutMs` higher for slow brokers,
or `0` for the old unbounded wait. A timeout does not prove rejection: the message may still arrive,
so retries need de-duplication.

An injected Kafka factory without `admin()` reports unknown reachability; supply an admin-capable
factory for a probe. Pub/Sub `isHealthy()` may return `undefined` — handle unknown.

Lazy NATS connections reconnect forever by default; `reconnect: { maxAttempts: 10, waitMs: 2000 }`
restores the previous budget.

Fresh Kafka groups start at the high watermark at `subscribe()`: remove sleeps or repeated publishes
that worked around losing the first message; restrict consumer group membership — joining needs only
Read.

### `ReactRouterPluginOptions` is a union type

**Who:** applications implementing the options type (`@setu-ts/react-router-plugin`).

`ReactRouterPluginOptions` changed from an `interface` to a union
(`ReactRouterPathOptions | ReactRouterModuleOptions`, exactly one arm required). An application that
does `interface X extends ReactRouterPluginOptions` no longer compiles (TS2312); use
`type X = ReactRouterPluginOptions & { … }` instead. A caller passing `serverBuildPath` is
unaffected.

### The SDK generator prefixes operations named `client` or `encodeURIComponent`

**Who:** applications regenerating SDK clients (`@setu-ts/sdk`).

An operation whose method name is `client` or `encodeURIComponent` is emitted as `_client` or
`_encodeURIComponent`; before, `client` was a duplicate identifier and `encodeURIComponent` shadowed
the global every generated path calls. Callers of those operations change after regenerating.

### `agents` is a built-in CLI command

**Who:** projects with plugin-registered commands (`@setu-ts/cli`).

Built-in verbs are matched before any plugin-registered command and always win, so a plugin command
named `agents` is no longer reachable. No in-repo plugin registers one; rename the plugin command if
yours does, following the `plugin:command` convention (`ICliApi.register`).

<!-- version:history -->

## 0.9.0

### Install the framework from `npm` and keep `--runtime deno`

**Who:** Node, Bun, Workers and Deno projects pinning the framework, and CLI installers
(`@setu-ts/cli`).

<!-- version:history -->

- **Node, Bun or Workers project.** Replace each `npm:@jsr/setu-ts__<pkg>@^0.8.0` dependency with
  `^0.9.0` under `"@setu-ts/<pkg>"`, delete the `@jsr:registry=…` line from `.npmrc` (or the file if
  it was the only line), and reinstall.
- **Deno project.** Swap each `jsr:@setu-ts/<pkg>@…` import for `npm:@setu-ts/<pkg>@^0.9.0`, add
  `"nodeModulesDir": "auto"` to the Deno workspace root's `deno.json`/`deno.jsonc` (or the
  project's) and run `deno install`.
- **An adopted project.** `setu adopt` rewrites both pre-0.9 forms onto npm and reports each pin
  changed.

Scaffolding without `--runtime` now produces a Node project; pass `--runtime deno` where a script
relied on it. Install the CLI with `npx @setu-ts/cli …`, `npm create @setu-ts`, or
`npm install --global @setu-ts/cli`.

### `MainProcess.prompt` is async and `denoProcess` is now `nodeProcess`

**Who:** code that embeds the CLI through `@setu-ts/cli/main` (`@setu-ts/cli`).

`MainProcess.prompt` now returns `Promise<string | null>` and takes the run's interrupt signal as a
second argument; an interrupt ends a pending question. `denoProcess` is replaced by `nodeProcess`,
and both executables set `process.exitCode` rather than calling `process.exit`.

### Set `maxWorkers` to size worker pools across task modules

**Who:** multi-module applications using `WorkerPoolPlugin` (`@setu-ts/worker-pool-plugin`).

- `maxWorkers` caps the sum of worker slots across modules, defaulting to the largest of available
  parallelism, `defaultPoolSize` and the explicit pool sizes.
- Set it for your container's memory budget, or pass `maxWorkers: Infinity` to restore the previous
  unbounded sum.
- An invalid explicit bound throws `RangeError` at construction, and `/health` reports
  `budget: { maxWorkers, workers }`.

### Set `taskTimeoutMs` and `startupTimeoutMs` within their limits

**Who:** applications setting worker-pool timeouts (`@setu-ts/worker-pool-plugin`).

- `taskTimeoutMs` (plugin-wide and per pool) and a per-call `timeoutMs` must be `0` or a positive
  integer no greater than 2 147 483 647; `NaN`, negative, fractional and larger values now throw
  `RangeError`. Parse configuration explicitly and pass `0` for no timeout.
- A worker that misses `startupTimeoutMs` (default 10 000 ms, applied even with `taskTimeoutMs: 0`)
  is terminated, its slot returns to the budget, and the oldest waiting task rejects with
  `WorkerTaskError`.
- On Deno a timed-out CPU-bound task keeps running after its slot is released, so do not reuse its
  `SharedArrayBuffer`.

### Pass `autoRegister: false` to keep a container closed

**Who:** applications that relied on the old `DiPlugin()` default (`@setu-ts/di-plugin`).

`DiPlugin()` now defaults `autoRegister` to `true`, so an unheld token resolves from the kernel's
service registry. Pass `DiPlugin({ autoRegister: false })` to keep resolution confined to the
container. Explicit registrations still win, and `createContainer()` outside the plugin is
unchanged.

### Handle `409` for a duplicate key, where it used to be `500`

**Who:** tests or clients that match a duplicate-key failure (`@setu-ts/common`,
`@setu-ts/database-plugin`).

- A write that duplicates a primary key or unique index now rejects with `DuplicateKeyError` and
  answers `409 Conflict`; nothing in your code must change for the new status to be correct.
- Replace a match on `500`, a driver code or message text with `instanceof DuplicateKeyError`.
- Do not retry it: unlike `SerializationConflictError`, the same write fails the same way.

### Make RabbitMQ handlers idempotent and configure `consumerRetry`

**Who:** durable RabbitMQ consumer groups (`@setu-ts/messaging-plugin`).

- Handlers now retry failures with five total attempts and delays `[5000, 30000, 120000, 600000]`
  ms, so make them idempotent: a retry, or a crash between a copy and its ack, can repeat side
  effects.
- Deserialize and integration-event rejections dead-letter immediately; `consumerRetry.isRetryable`
  can return `false` for other deterministic failures. Set `consumerRetry: false` to keep the
  operator-DLX policy.
- Default prefetch is 32 per consumer. Group names ending `.dead` or `.retry.<digits>ms` are
  reserved; rename them, or set `consumerRetry: false`. Injected recovery channels need confirms,
  `on`/`off` return listeners and `close()`.

### Grant the RabbitMQ user permission on `Q.dead` and `Q.retry.<delay>ms`

**Who:** RabbitMQ deployments enabling consumer retries (`@setu-ts/messaging-plugin`).

Extend vhost permissions before upgrading: configure on `Q.dead` and `Q.retry.<delay>ms`, read on
`Q.retry.<delay>ms`, and write on `amq.default`, which carries every retry and dead-letter copy.
Without them `subscribe()` fails with `403 ACCESS_REFUSED` on the first helper declaration. Changing
delays is safe; changing `deadLetterMaxLength` (default 10000) requires draining and deleting
`Q.dead` before restart.

### Update `IRedisStreamsClient` facades and Redis consumer handlers

**Who:** injected Redis Streams facades and Redis consumer handlers (`@setu-ts/messaging-plugin`).

- A facade must implement `xpending`, `xclaim` and `xinfo` using ioredis 5 RESP2 reply shapes, and
  accept `xgroup('DELCONSUMER', ...)`; one missing method fails the connection. Redis 6.2 or newer
  is required.
- Failed messages now redeliver, including pending entries from before a restart: make handlers
  idempotent, and set `consumerRetry.delaysMs[0]` above the longest handler runtime.
- Configure `consumerRetry`, `reclaimIntervalMs`, `deadLetterMaxLen` and `consumerIdleSweepMs`;
  there is no `consumerRetry: false` option. Inspect failures in `<topic>.dead.<group>`.

### Set `referrerPolicy` for native full-stack forms

**Who:** existing full-stack starter compositions (`@setu-ts/full-stack-starter`).

Configure `httpSecurity: { headers: { referrerPolicy: 'same-origin' } }` in `setu.config.ts`. The
default `no-referrer` can make Chromium send `Origin: null` on a native form post, which React
Router refuses; `same-origin` keeps cross-origin referrers suppressed and the session CSRF and
origin checks enabled.

### Enable development policies with `setu devtool enable`

**Who:** Deno projects opting into devtool diagnostics (`@setu-ts/cli`).

- Run `setu devtool enable` to generate the CLI-managed `src/devtool/diagnostics.ts` policy and wire
  recognised plugin calls; a manual configuration receives guidance.
- Source options activate only when `createApp` receives its devtool argument. Empty approval maps
  approve no observations, and `setu add` refreshes an existing policy.
- Keep application-specific policies in application-owned configuration.

### Return `IKernelApplication` from scaffold factories

**Who:** `setu.config.ts` factories and tests that build the application (`@setu-ts/kernel`,
`@setu-ts/testing`).

```typescript
// Before
import type { IApplication } from '@setu-ts/common';
export function createApp(): IApplication { … }
// After
import type { IKernelApplication } from '@setu-ts/kernel';
export function createApp(): IKernelApplication { … }
```

For an async starter factory, use `Promise<IKernelApplication>`, and remove the old common import if
nothing else reads it. `setu add testing` pins `@setu-ts/testing`; new scaffolds include a smoke
test.

### Replace symbolic links inside a project before a writing `setu` command

**Who:** projects that deliberately link a file into the project (`@setu-ts/cli`).

Replace the link with a copy before running `generate`, `add`, `devtool enable`,
`workspace ports --reallocate` or `adopt`; a writing command refuses a path reached through a link
inside the project, or a dangling link, with nothing written. A project reached through a linked
parent directory needs no change.

### Refresh `main.dev.ts` and production images

**Who:** projects using the generated development entry (`@setu-ts/cli`).

- Upgrade every `@setu-ts/*` pin together before `setu devtool enable`; mixed versions are refused.
  Apply the factory edit in the CLI README: the second parameter and both usage spreads.
- Restore an edited entry before `ports --reallocate`; only CLI-rendered entries are rewritten.
  Workspace manifests record `devtoolBasePort` on first allocation (default `basePort + 1000`), and
  standalone defaults probe 4919–5019.
- Regenerate managed deployment files with `generate app`, `devtool enable` or `ports --reallocate`,
  and rebuild production images to exclude the development entry and connector cache.

### Replace diagnostic aliases holding `Cf` or `U+2028` characters

**Who:** diagnostics aliases containing bidi controls, zero-width characters or separators
(`@setu-ts/cli`).

Replace aliases containing Unicode format characters (`Cf`), the line separator `U+2028` or the
paragraph separator `U+2029` with printable ones; they now fail at construction and wire validation.
Code matching the old refusal text matches "contains a control, format or line-separator character".

### Update programmatic CLI `Prompter` implementations

**Who:** programmatic `Prompter` implementors (`@setu-ts/cli`).

`Prompter.select` now returns `PromptSelection`. Replace a string result with
`{ kind: 'answer', value }`, inability to prompt with `{ kind: 'unavailable' }`, and user
cancellation with `{ kind: 'cancelled' }`; cancellation stops scaffolding and exits `130`.

### Handle a rejecting RabbitMQ publish (`publishTimeoutMs`)

**Who:** applications publishing through RabbitMQ (`@setu-ts/messaging-plugin`,
`@setu-ts/queue-plugin`).

- `publish()` and `queue.add()` now resolve only once RabbitMQ has accepted the message, and reject
  when it refuses, the channel closes first, or `publishTimeoutMs` (default `15000`) expires. Handle
  the rejection.
- A rejection is not proof the message was dropped: a retry can deliver it twice, so a retried
  message needs an idempotent consumer.
- Messages publish persistent now; pass `persistentMessages: false` for deliberately ephemeral
  traffic. An injected connection without `createConfirmChannel()` still works, unconfirmed, and
  logs one warning.

### Give memory-adapter rows distinct keys, and do not change a key by `update`

**Who:** tests inserting rows into the memory adapter (`@setu-ts/database-plugin`).

- A `create` whose caller-supplied primary key is already stored now rejects, and so does an
  `update` whose payload changes a primary-key value; every real backend already refuses both.
- Give each row its own key, or let the adapter generate one. To change a row's id, delete and
  recreate it.

### Change the SAML CSRF recipe to use `CsrfOptions.exclude` instead of trusting the IdP origin

**Who:** SAML providers behind both CSRF defences (`@setu-ts/http-security-plugin`,
`@setu-ts/session-plugin`).

```diff
  SessionPlugin({
    secret: '…',
    csrf: { exclude: ['/auth/corp/acs'] },
  });
- HttpSecurityPlugin({ csrf: { trustedOrigins: ['https://sts.example.com'] } });
+ HttpSecurityPlugin({ csrf: { exclude: ['/auth/corp/acs'] } });
```

An IdP that serves `Referrer-Policy: no-referrer` (Keycloak does) makes the browser post the ACS
with `Origin: null`, which `trustedOrigins` cannot admit; `exclude` is path-scoped, and the signed
assertion, single-use request and binding cookie remain the defences. Nothing to do if you do not
run both defences in front of a SAML ACS.

### Regenerate clients whose OpenAPI document declares `3xx` responses

**Who:** generated SDK clients (`@setu-ts/sdk`).

Generated clients keep an error arm for every declared `3xx`, including the statuses `fetch` follows
automatically (`301`, `302`, `303`, `307` and `308`). Regenerate affected clients; an operation that
may follow a redirect now returns `unknown`, representing the follow target the document does not
name.

### Keep `acquireTimeoutMs` below each scheduled job's interval

**Who:** `SchedulerPlugin` applications using a distributed lock (`@setu-ts/scheduler-plugin`).

Every acquire is bounded by `distributedLock.acquireTimeoutMs` (default `5000`), and an acquire
still unsettled at the bound skips that fire. If a job runs more often than every five seconds, set
`acquireTimeoutMs` below its interval. A `commandTimeoutMs` above a non-zero `acquireTimeoutMs`
throws `RangeError`; `0` restores the old unbounded wait.

### Catch `SecretProviderUnavailableError` where you handled a Vault error

**Who:** applications reading secrets from Vault (`@setu-ts/secrets-plugin`).

A Vault request that fails on the network or times out (default `requestTimeoutMs: 5000`) now
rejects with `SecretProviderUnavailableError`, answered `503` through `errorHandler`, instead of a
plain error answered as a masked `500`. Catch it by identity, and raise `requestTimeoutMs` if a slow
Vault legitimately takes longer.

### Review alerts keyed on the `database` and `queue` health data

**Who:** dashboards and alerts on database or queue health (`@setu-ts/database-plugin`,
`@setu-ts/queue-plugin`).

- A Drizzle pool connection timeout now reports `degraded` instead of `down`. With `poolStats`, a
  saturated pool reports `up` with `reachable: 'unknown'` while its queries keep completing, and
  `degraded` after 10 seconds without one; watch `degraded` or `data.capacity` instead of `down`.
- A queue depth row the latest diagnostics cycle could not read is now absent rather than repeating
  the previous count; read `depthCoverage` instead of assuming every name has a row.

### Raise `commandTimeoutMs` for a slow Redis network

**Who:** applications using Redis for cache or queue commands (`@setu-ts/cache-plugin`,
`@setu-ts/queue-plugin`).

Cache and queue Redis commands are now bounded at `15000` ms through `commandTimeoutMs`. An injected
client is unaffected. Set it higher, or `0` to disable, if a command legitimately takes longer.

### Await `TemplateEngine.render` if you call the mail template engine directly

**Who:** code calling `TemplateEngine` directly (`@setu-ts/mail-plugin`).

`TemplateEngine.render(name, data)` now returns a `Promise<RenderedTemplate>`, so add an `await`;
unknown-template and missing-placeholder refusals arrive as rejections rather than synchronous
throws. Nothing to do if you only reached templates through `IMailer.sendTemplate`. The
constructor's new second parameter (a view engine) is optional and only needed for the
component-template arm.

### Extend `MailStringTemplate`, not `MailTemplate`

**Who:** code extending or implementing the mail template type (`@setu-ts/mail-plugin`).

`MailTemplate` is now the union `MailStringTemplate | MailComponentTemplate`, which TypeScript
refuses to extend or implement. Name `MailStringTemplate` instead: it carries the released
`{ html?, text? }` shape. Anything that only holds or assigns a `MailTemplate` value needs no
change.

### Connect a `LogProvider` or `SendGridProvider` before sending directly

**Who:** tests or code constructing a mail provider directly (`@setu-ts/mail-plugin`).

`LogProvider` and `SendGridProvider` now reject a send while not connected, matching the SMTP and
SES providers. Add `await provider.connect()` before sending. Through `MailPlugin` nothing changes,
because the plugin connects the provider during `register()`.

### Drain the old shared `messaging-consumers` Pub/Sub subscription

**Who:** Pub/Sub messaging consumers (`@setu-ts/messaging-plugin`).

A subscription with no `queue` is now named per topic, `messaging-consumers.<topic>`, so an existing
`messaging-consumers` subscription keeps its backlog with no consumer. Pass
`SubscribeOptions.queue: 'messaging-consumers'` on the one topic that owns it until its backlog is
drained, then delete it. A name already bound to another topic now rejects `subscribe()` with
`PubSubSubscriptionBoundElsewhereError`.

### Run NATS 2.10 or later for `setu.queue` consumer metadata

**Who:** NATS messaging consumers (`@setu-ts/messaging-plugin`).

A NATS consumer now records its raw queue as `setu.queue` metadata, which the server accepts from
2.10; on an older server every `subscribe()` rejects. If you use request-reply, the JetStream stream
must also cover `rr.req.<topic>` and `rr.inbox.>`.

### Pre-create Kafka topics, or expect `KafkaTopicUnavailableError`

**Who:** Kafka messaging consumers (`@setu-ts/messaging-plugin`).

A subscription to an unknown topic now retries for about 9 s (`retry`) and then rejects with
`KafkaTopicUnavailableError`. Create the topic first, or set `retry: { retries: 0 }` to fail
immediately.

### Run Node.js 22 or later (`engines.node >=22`)

**Who:** every deployment that installs the framework (`@setu-ts/runtime`).

<!-- version:history -->

The documented floor was Node 18; five packages use `Promise.withResolvers`, which Node 22 was the
first to ship. Upgrade runtimes and production images to Node 22 or newer before installing `0.9.0`
(CI verifies on Node 24).

### Test a missing header against `undefined`, not `null`

**Who:** handlers reading a header through `@Params(Header(…))` (`@setu-ts/decorator-plugin`).

`@Params(Header('X-Name'))` now passes `undefined` for an absent header, like a missing cookie or
query parameter. Change a handler that tests `=== null` to test `=== undefined`.

### Match bare package names in lazy-import errors and `GrpcRuntimeLoadError`

**Who:** code matching a lazy-import error (`@setu-ts/grpc-plugin`, `@setu-ts/telemetry-plugin`,
`@setu-ts/auth-plugin`).

Lazy-import failures now name the bare package (`ioredis`, `@connectrpc/connect`,
`@node-saml/node-saml`) instead of an `npm:…` specifier, including `GrpcRuntimeLoadError.specifier`
and the telemetry loaders' reported `specifier`. Code matching the old strings must match the bare
name.

### Handle a rejecting `NatsBroker` publish

**Who:** applications publishing through NATS (`@setu-ts/messaging-plugin`).

`NatsBroker.publish()` now resolves only once JetStream has stored the message, and rejects with an
error naming the subject when no stream captures it. Await it, handle the rejection, and make sure a
stream captures every subject you publish to.

### Keep `RabbitMqBroker` names within 255 bytes

**Who:** RabbitMQ brokers and queues with long names (`@setu-ts/messaging-plugin`,
`@setu-ts/queue-plugin`).

An exchange, queue, topic, message id or header name over 255 bytes is now refused instead of
jamming the channel. Shorten any that exceed the limit, counting the suffixes the queue adapter
appends to a job name.

### Set a `content-type` on streamed responses that clients read as text

**Who:** applications streaming a response body on Node (`@setu-ts/runtime`).

On Node, a `ctx.response.stream(...)` body with no `content-type` no longer arrives labelled
`text/plain; charset=UTF-8`, matching Deno, Bun and Workers. Set the content type explicitly where a
client relied on that default, and send `X-Content-Type-Options: nosniff` for untrusted bytes.

### Order a global `cacheMiddleware` after the locale and tenant middleware

**Who:** applications using a global cache middleware (`@setu-ts/cache-plugin`,
`@setu-ts/cloudflare-plugin`).

`cacheMiddleware` and `cacheApiMiddleware` now key on the resolved locale and tenant, read when the
cache middleware runs. A global cache middleware must therefore run after the locale (and tenancy)
middleware — give it a higher priority number — and a per-request locale override must happen before
the lookup. Existing cached entries simply miss once.

### Rename Vault secrets that relied on a literal `%`, `?` or `#`

**Who:** applications reading Vault secrets (`@setu-ts/secrets-plugin`).

Each `/`-separated segment of a Vault secret name is now percent-encoded, and a name with an empty,
`.` or `..` segment is refused. A name that relied on a literal `%`, `?` or `#` reaching Vault
unencoded now reads a different path; rename those secrets. `connect()` also refuses an address that
is not an absolute `http:`/`https:` URL.

### Set `retry.maxRetryAfterMs` if a server's `Retry-After` may exceed the default cap

**Who:** generated and hand-built SDK clients (`@setu-ts/sdk`).

Client retries now cap how long an honoured `Retry-After` may make them wait, and surface the
original error at once when the hint exceeds the cap. Raise `retry.maxRetryAfterMs` where longer
server-directed waits are acceptable. Construction also refuses non-finite or invalid retry counts
and delays.

### Import `hono`, not `@hono/hono`, in views and templates

**Who:** view-plugin users whose code imports Hono's helpers (`@setu-ts/view-plugin`).

Rewrite `@hono/hono/html` and `@hono/hono/jsx` imports as `hono/html` and `hono/jsx`, set
`jsxImportSource` to `hono/jsx`, and install `hono` as a direct dependency (`npm install hono`, or
`deno add npm:hono`). Your own compiler resolves those paths.

### Repair projects scaffolded by an earlier `setu new`

<!-- version:history -->

**Who:** projects scaffolded before `0.9.0` (`@setu-ts/cli`).

Three defects were in generated output, so an earlier scaffold keeps them until you copy the fix:

- **Workers:** pin `wrangler` and `@cloudflare/workers-types` as a fresh scaffold does (see
  [Raise the `wrangler` pins](#raise-the-wrangler-pins)). Use
  [`createApplicationRunner`](#use-createapplicationrunner-in-an-existing-worker-optional) to start
  a separate application for each environment object after a bindings-only deploy.
- **Full-stack on Node or Bun:** run the build before production start; use `start:dev` for
  development.
- **Generated guards:** `setu generate guard <name>` now emits `requirePermission('<name>')`, which
  answers `501` unless `AuthPlugin` is registered with an `rbac` option. A guard generated earlier
  is unchanged.

<!-- version:history -->

## 0.8.0

### A `Blob` body's `content-type` default changed

**Who:** tests injecting a typed `Blob`, or a route that branches on the request content type
(`@setu-ts/kernel`).

- `inject()` now defaults the content type from a non-empty `Blob.type`; a test that asserted the
  header's absence should assert the type instead.
- A route that branches on the content type now takes the branch the blob declares; correct the
  type, or set `headers['content-type']`, which still wins.
- An untyped `Blob`, `Uint8Array` or `ArrayBuffer` still carries no default.

### Move the `catch` for a storage provider call onto its promise

**Who:** code wrapping one of the eleven storage provider methods in a synchronous `try`/`catch`
(`@setu-ts/storage-plugin`).

- The methods now reject instead of throwing synchronously, so
  `try { const p = provider.get(k); } catch { … }` never catches: `await` the call in an `async`
  function, or attach `.catch(...)`.
- An `await` caller sees no difference; a `.catch()` handler now runs, which is the point of the
  fix.
- `StorageService.delete`, `exists` and `getSignedUrl` are now `async` for a custom provider too.

### Stop reading the request header back off your own `Headers` object

**Who:** tests that read a header back from the `Headers` instance they passed to `inject()`
(`@setu-ts/kernel`).

`inject()` now writes its default onto a copy, so that object is untouched and
`InjectResponse.headers` holds response headers. Set the request's `content-type` explicitly, or
read `ctx.request.headers` inside the handler.

<!-- version:history -->

### Create a new application instead of retrying a failed `start()`

**Who:** code that catches a rejected `app.start()` and calls `start()` again (`@setu-ts/kernel`).

A retry now works only when the failure came before any plugin ran `register()` — a missing runtime
provider, an unsatisfied dependency, a cycle. Otherwise rebuild with your `createApp()` and start
that application.

### Remove hand-added global `authMiddleware()` calls

**Who:** applications that added `app.middleware.add(authMiddleware(), ...)` themselves
(`@setu-ts/auth-plugin`).

`AuthPlugin` now registers `authMiddleware()` globally at priority 300. Remove your global copy;
left in place it stays correct but runs every passive strategy twice. To keep authentication on
selected routes, set `middleware: false` and keep the route-level copies.

### Add `pending()` to a hand-written `IAuthSessionService`

**Who:** classes or object literals implementing `IAuthSessionService` by hand (`@setu-ts/common`,
`@setu-ts/auth-plugin`).

`IAuthSessionService` gains a required `pending(ctx): PendingSignIn | null`; add the member,
returning `null` if a sign-in is never held back. `SignInOutcome` also gains
`{ status: 'second-factor-required' }`, so branch on `status` before treating a resolved `signIn` as
complete, and finish the factor through `TotpService.completeSignIn`.

<!-- version:history -->

## 0.7.0

### Regenerate a client that reads a `@HttpCode` success body

**Who:** routes adopting `@HttpCode` or `@Redirect`, and clients generated from their document
(`@setu-ts/decorator-plugin`, `@setu-ts/openapi-plugin`).

- A route with `@HttpCode(201)` is documented under `201`, so regenerate the client and read the
  success body under the new status.
- An invalid status, header or target is refused at `register()`; one handler may not carry both
  `@HttpCode` and `@Redirect`.
- `OpenApiPlugin({ deriveResponseStatus: false })` restores the assumed `200` for every branded
  route.

### Stop reading a multipart field named `unknown`

**Who:** applications reading a form field named `unknown`, or reading an unquoted `filename`
(`@setu-ts/common`).

A part whose `Content-Disposition` carries no `name` parameter is now dropped instead of delivered
as `unknown`; read the part's real name. An empty `name=""` is still a field, and an unquoted
`filename=a.txt` now reaches `getUploadedFile()`.

### Drop the cast around an injected `MongoClient`

**Who:** applications that passed a real `mongodb` client to `DatabasePlugin({ type: 'mongodb' })`
(`@setu-ts/database-plugin`).

`IMongoClient` now admits the driver structurally, with `connect()` returning `Promise<unknown>`, so
`new MongoClient(url) as unknown as IMongoClient` can assign directly.

### `inject()` refuses non-plain-object bodies (JavaScript callers)

**Who:** JavaScript callers passing an array, `Date`, class instance or number, and injected
multipart tests (`@setu-ts/kernel`).

- Convert an array or plain data to a plain object, a `Date` to a string or number, and binary data
  to `Uint8Array`; TypeScript callers are compile-checked.
- A byte body now sets no default content type, so pass `multipart/form-data; boundary=…` yourself.

<!-- version:history -->

### Check any view component you copied from the `0.6.0` docs

**Who:** projects that copied the class-based view example from the view-plugin README or
`docs/migration-nestjs.md` (`@setu-ts/view-plugin`).

A plain template literal is a `string`, so the engine returns it unchanged and nothing escapes it.
Before:

```typescript
// DO NOT USE — a plain template literal is a `string`, so nothing escapes it.
const UserList = (props: { readonly users: readonly string[] }) =>
  `<ul>${props.users.map((user) => `<li>${user}</li>`).join('')}</ul>`;
```

<!-- version:history -->

After, with JSX (what `ViewPlugin()` selects with no options) or hono's `html` tag. The `@hono/hono`
import is the JSR name earlier releases used; on npm write `hono/html`:

```tsx
const UserList = (props: { readonly users: readonly string[] }) => (
  <ul>{props.users.map((user) => <li>{user}</li>)}</ul>
);
```

```typescript
import { html } from '@hono/hono/html';

const UserList = (props: { readonly users: readonly string[] }) =>
  html`<ul>${props.users.map((user) => html`<li>${user}</li>`)}</ul>`;
```

`raw()` remains the documented opt-out for trusted markup.

<!-- version:history -->

## 0.6.0

### Check uploads posted without a `filename`

**Who:** non-browser clients posting a plain value under the upload field name
(`@setu-ts/storage-plugin`).

- Have the client declare a `filename` on the part when it really is a file.
- Otherwise read the value as a form field: `const form = await ctx.request.formData!()`, then
  `form.get('note')`; a string is a plain value.

A `multipart/form-data` content-type with no `boundary=` now passes through unparsed, and
`formData()` on it answers `415`.

### A `415` response body's `title` changed

**Who:** contract tests with a recorded fixture, or clients mapping titles to messages
(`@setu-ts/exceptions`).

A `415` under the `rfc9457` format now carries `"title": "Unsupported Media Type"` instead of
`"Error"`, matching its `'default'` message. Update a fixture or mapping that asserts the old
string.

### Add `unregister` to a hand-written `IKernelApplication`

**Who:** your own stand-in for `IKernelApplication` (`@setu-ts/kernel`).

```typescript
// Before: TS2741 Property 'unregister' is missing
const app: IKernelApplication = { /* …router, middleware, services, register, start, stop, fetch, inject… */ };
// After
const app: IKernelApplication = {
  // …the same members…
  unregister: (_name) => false,
  hasPlugin: (_name) => false,
};
```

`false` is correct for a stand-in with no plugins of its own; one that can start must also throw
once startup has begun. `createApplication` and all three starters already return an implementation.

<!-- version:history -->

## 0.5.0

<!-- version:history -->

0.5.0 is a breaking release across several packages. Two changes fail `deno check`; the rest change
a status code, a response body, a Redis key, a consumer-group name or a CLI exit code, and are
listed here because each one can pass a type-checker and fail in production.

### Add `ping()` to an injected `IRedisClient`

**Who:** applications that inject their own Redis client — a test double most commonly
(`@setu-ts/cache-plugin`).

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

**Who:** custom refresh-token stores (`@setu-ts/auth-plugin`).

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

`revokeFamily` returns the records because their `accessTokenJti` values are what the service
revokes alongside them. Persist the optional lineage fields on `RefreshTokenRecord` (`familyId`,
`accessTokenJti`, `accessTokenExpiresAt`) or `revokeFamily` has no chain to walk;
`MemoryRefreshTokenStore` implements both and is the in-repo reference. A `403` now reads
`Insufficient privileges` — update tests asserting the old detail.

### Errors that were `500` now carry their real status

**Who:** code or tests matching a `500` from a refused request (`@setu-ts/database-plugin`,
`@setu-ts/runtime`, `@setu-ts/resilience-plugin`, `@setu-ts/secrets-plugin`).

- A malformed JSON body (`IRequest.json()`) answers `400`; a backend serialization conflict
  (`SerializationConflictError`) `409` — the retry signal for optimistic concurrency; a transiently
  unreachable database (`DatabaseUnavailableError`) `503`.
- `BulkheadFullError` and `CircuitOpenError` answer `503`, a resilience `TimeoutError` `504`, a
  write to a read-only secret provider (`ReadOnlySecretProviderError`) `501`, and memory-adapter raw
  SQL or `migrate()` `501` — whose `query()` rejects now instead of throwing synchronously, so
  `await` it or use `.catch()`.
- None of these carries `Retry-After`, and nothing else must change for them to be correct — but a
  `catch` or test matching `500` will stop matching.

### The rate limiter's `429` body answers in the configured format

**Who:** clients reading the rate limiter's refusal body (`@setu-ts/auth-plugin`).

- `rateLimitMiddleware` now answers the `429` in `errorHandler`'s configured format like every other
  refusal, instead of its own `{ error, message }` body; a client reading `body.message` should read
  `body.detail` (or `body.details.detail` under `format: 'default'`).
- The `Retry-After` and `RateLimit-*` headers are unchanged.

### `exclude` defaults to the operational paths

**Who:** applications passing their own rate-limit `exclude` list (`@setu-ts/auth-plugin`).

- An exhausted limiter no longer refuses `/live`, `/ready`, `/health`, `/metrics`, `/openapi.json`
  and `/docs` — `exclude` now defaults to those six, where a burst of abuse used to make `/live`
  answer `429` and a kubelet restart the container.
- A caller list **replaces** the defaults, so spread `DEFAULT_RATE_LIMIT_EXCLUDED_PATHS` to extend
  them, or pass `exclude: []` for the previous behaviour.

### `RedisRateLimitStore` namespaces its keys

**Who:** applications sharing one managed Redis, or tooling reading rate-limit keys
(`@setu-ts/auth-plugin`).

- Keys now sit under `keyPrefix` (default `'setu:ratelimit:'`, exported as
  `DEFAULT_RATE_LIMIT_KEY_PREFIX`), so two applications sharing one Redis no longer count against
  each other's budget.
- In-flight counters under the old keys are orphaned but TTL-bounded, so the blast radius is one
  window; pass `keyPrefix: ''` for the previous keys byte for byte.

### Kafka's shared `messaging-consumers` group is derived per topic

**Who:** Kafka applications subscribing more than one topic, and tooling keyed on group names
(`@setu-ts/messaging-plugin`).

- A subscription with no `queue` used to join one shared `messaging-consumers` group; members of a
  Kafka consumer group must subscribe the same topics, so an application subscribing two topics
  ended with empty assignments and **no delivery at all**. The group is now
  `<defaultQueue>:<topic>`.
- Repoint tooling, dashboards or ACLs keyed on the literal `messaging-consumers` at the derived
  names. A caller-supplied `queue` still names the group itself and is unaffected.

### `CAPABILITIES.LOGGER` resolves to a wrapper

**Who:** code branching on the logger's concrete class (`@setu-ts/logger-plugin`).

The registered `ILogger` is now a trace-enriching decorator around your configured transport, so
`logger instanceof ConsoleLogger` no longer holds. Every `ILogger` method behaves identically and
`level` passes through. Branch on behaviour or on your own configuration instead — `ILogger` is the
contract and the concrete class never was.

### The `setu` CLI refuses unknown flags, and bare `setu generate` exits 0

**Who:** scripts calling the CLI (`@setu-ts/cli`).

- Unknown flags and extra positionals now exit `2` with nothing written, where a stray flag used to
  scaffold the wrong project and report success; remove or correct it.
- Bare `setu generate` now lists the schematics and exits `0`, where it printed the same guidance
  and exited `2`. A script branching on either exit code needs updating.

### Health indicators run concurrently under `indicatorTimeoutMs`

**Who:** applications and tests reading `/health` (`@setu-ts/health-plugin`).

- Indicators now run concurrently under `HealthPluginOptions.indicatorTimeoutMs` (default 5,000),
  where `/health` used to await each selected indicator in registration order and one never-settling
  indicator held the endpoint forever. Report shape and key order are unchanged; a timeout records
  `{ status: 'down', data: { reason: 'timeout' } }`.
- If a test asserted wall-clock interleaving between two indicators, assert on the report instead.

<!-- version:history -->

## 0.2.0

### Add `findPage` to a hand-written `IRepository`

**Who:** classes implementing `IRepository` by hand rather than extending `BaseRepository` — a test
double most commonly (`@setu-ts/database-plugin`).

<!-- version:history -->

`IRepository` gained a **required** `findPage(options: PageOptions): Promise<Page<Entity>>` member
in 0.2.0 (keyset cursor pagination) — a different type from the optional `IDataSource.findPage?` the
CHANGELOG describes. A class implementing `IRepository` without extending `BaseRepository` must now
supply it:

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

`load` and `cursorAfter` stand for your own storage and sort key — the block is a sketch of the
member, not a file that compiles on its own. The in-repo reference
[`repository-implementor.ts`](../packages/database-plugin/test/fixtures/repository-implementor.ts)
is type-checked and tested on every run and doubles as a compile-time tripwire: adding a required
member to the interface without updating it fails `deno check`.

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
