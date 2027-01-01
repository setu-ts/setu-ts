# @setu-ts/sdk

Portable, zero-npm-dependency client SDK for consuming Setu-TS APIs from browsers and servers.
Provides an injectable `fetch` HTTP client, bearer and API-key authentication interceptors,
per-origin retry with backoff, circuit breaker, and sliding-window rate limiting, plus a pure
generator that turns OpenAPI 3.1 documents into type-checked TypeScript client source.

This package does **not** register a plugin or resolve capability tokens. It is an external-consumer
library with no dependency on `kernel`, `runtime`, or any plugin. Its imports from `@setu-ts/common`
use the type layer and the dependency-free `breaker-window`, `retry-delay` and `trace-headers`
subpaths.

## Installation

```bash
# npm / pnpm / yarn
npm install @setu-ts/sdk@^0.14.1

# Bun
bun add @setu-ts/sdk@^0.14.1

# Deno
deno add npm:@setu-ts/sdk@^0.14.1
```

## Quick Start

```typescript
import { createBearerAuthInterceptor, createClient } from '@setu-ts/sdk';

const client = createClient({
  baseUrl: 'https://api.example.com',
  requestInterceptors: [createBearerAuthInterceptor('my-token')],
  retry: {
    limit: 3,
    delayMs: 500,
    backoff: 'exponential',
  },
});

const res = await client.request<User>({
  method: 'GET',
  path: 'users/123',
});

console.log(res.data); // User
```

## Options

`createClient(options)` takes:

| Option                 | Type                          | Default                                 | Description                                                             |
| ---------------------- | ----------------------------- | --------------------------------------- | ----------------------------------------------------------------------- |
| `baseUrl`              | `string`                      | —                                       | Absolute `http:` or `https:` URL without credentials. Required.         |
| `headers`              | `HeadersInit`                 | —                                       | Headers merged into every request.                                      |
| `fetch`                | `typeof fetch`                | global `fetch`                          | Injected transport.                                                     |
| `timing`               | `IClientTiming`               | `performance.now()` + abort-aware sleep | Clock and sleep seam, so tests need no real time.                       |
| `retry`                | `ClientRetryPolicy`           | off                                     | Retry with fixed or exponential backoff.                                |
| `circuitBreaker`       | `CircuitBreakerPolicy`        | off                                     | Count or failure-rate breaker over a rolling window.                    |
| `rateLimit`            | `ClientRateLimitPolicy`       | off                                     | Sliding-window limiter.                                                 |
| `idempotency`          | `ClientIdempotencyOptions`    | off                                     | Generated keys for `POST`/`PATCH`; see [Keyed retries](#keyed-retries). |
| `requestInterceptors`  | `ClientRequestInterceptor[]`  | `[]`                                    | Run in order before the request.                                        |
| `responseInterceptors` | `ClientResponseInterceptor[]` | `[]`                                    | Run in order after the response.                                        |

`fetch` and `timing` are the two seams that keep the client testable without a network or real time.
Two things still use the platform's clock: `timeoutMs`, and a `Retry-After` date without a `Date`
header beside it. See [Resilience](#resilience) for the three policy shapes and
[Authentication](#authentication) for the bundled interceptors.

The `fetch` default needs no browser-specific value: it resolves `globalThis.fetch` **at call
time**, with the global as its receiver, so the default transport works in a browser unchanged. (An
injected `fetch` is called without a receiver.)

## HTTP Client

`createClient(options)` returns an `IHttpClient` whose single method is
`request<TResponse, TBody>(request: ClientRequest<TBody>): Promise<ClientResponse<TResponse>>`.

### ClientOptions

| Option                 | Type                          | Description                                                                                            |
| ---------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `baseUrl`              | `string` (required)           | Base URL for every request                                                                             |
| `headers`              | `HeadersInit`                 | Default headers cloned into each request                                                               |
| `fetch`                | `Function`                    | Injectable fetch seam (default bound to the global realm)                                              |
| `timing`               | `IClientTiming`               | Injectable timing seam (defaults to `createDefaultClientTiming()`)                                     |
| `timeoutMs`            | `number`                      | Time limit of one attempt in ms (default 30,000; `0` turns it off)                                     |
| `retry`                | `ClientRetryPolicy`           | Retry policy (transport failures + 408/425/429/5xx on safe methods; any method, and `409`, when keyed) |
| `circuitBreaker`       | `CircuitBreakerPolicy`        | Per-origin circuit breaker policy: count arm or rate arm                                               |
| `rateLimit`            | `ClientRateLimitPolicy`       | Per-origin sliding-window rate limiter                                                                 |
| `idempotency`          | `ClientIdempotencyOptions`    | Generated idempotency keys; see [Keyed retries](#keyed-retries)                                        |
| `requestInterceptors`  | `ClientRequestInterceptor[]`  | Run once before resilient execution                                                                    |
| `responseInterceptors` | `ClientResponseInterceptor[]` | Run after successful parse; skipped on failure                                                         |

### Request

```typescript
interface ClientRequest<TBody = never> {
  method: string;
  path: string;
  query?: Record<
    string,
    | string
    | number
    | boolean
    | bigint
    | Date
    | (string | number | boolean | bigint | Date)[]
    | null
    | undefined
  >;
  headers?: HeadersInit;
  json?: TBody;
  multipart?: object;
  idempotencyKey?: string;
  idempotencyHeader?: string;
  binaryResponse?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}
```

- `path` must be relative. A leading slash, a scheme-relative `//host/x`, and a fully absolute
  `https://host/x` are all rejected — otherwise a request could leave `baseUrl`'s origin and bypass
  the per-origin circuit breaker and rate limiter.
- `path` is added to the path of `baseUrl`: with `https://host/v1` or `https://host/v1/`, `items`
  goes to `https://host/v1/items`.
- Query values are text, numbers, booleans, bigints or dates, or lists of them. A date is sent as
  ISO text. `undefined` and `null` entries are left out; arrays repeat the key.
- `json` is serialized with `JSON.stringify`; `Content-Type: application/json` is set automatically.
- `multipart` accepts a `FormData`, sent as given, or a plain object of flat fields — any other body
  (`URLSearchParams`, `Map`, a class instance) throws `TypeError`. In a plain object, `undefined` is
  skipped; `Blob` or `File` is appended as a file; strings are kept; numbers, booleans and bigints
  use `String()`; arrays repeat the key. A `File` keeps its name and the runtime names a bare `Blob`
  `blob`. A `null` field or array element is omitted like `undefined`, and the encoder throws a
  `TypeError` naming the field for nested arrays or other object values. `json` and `multipart` are
  mutually exclusive; supplying both throws `TypeError` before request interceptors run. The client
  removes any `Content-Type` — merged, or set by a request interceptor — so the runtime sets the
  multipart boundary, and re-sends the same `FormData` on a retry.
- `signal` aborts fetches, queued waits, and retry attempts.
- `timeoutMs` limits one attempt, from the request until the headers of the answer arrive, redirects
  included: 30 seconds by default, `0` for no limit. It never stops the reading of a body, and waits
  for the rate limiter or a retry do not count. An attempt that takes longer fails with a
  `DOMException` named `TimeoutError`, is retried like a connection failure, and counts as a failure
  for the circuit breaker. `signal` ends the whole call at any time.

### Response

```typescript
interface ClientResponse<T> {
  status: number;
  headers: Headers;
  data?: T;
}
```

- `data` is parsed when the response `Content-Type` names JSON: `application/json` or any structured
  `+json` suffix (`application/problem+json`, `application/vnd.api+json`). Media-type parameters and
  casing are ignored.
- `data` is `undefined` for `204`, for an empty body, and for a non-JSON content type — unless the
  request sets `binaryResponse`, in which case a non-JSON 2xx body arrives as a `Blob`: JSON is
  still parsed, `text/event-stream` is never read whole (the body is cancelled), and `data` stays
  `undefined` for `204`/`205`, a `HEAD` request and a `Content-Length: 0` response. A failed read is
  marked executed, so a keyed non-safe request is not retried.
- Non-2xx responses throw `HttpClientError` rather than resolving.

## Authentication

### Bearer Token

```typescript
import { createBearerAuthInterceptor } from '@setu-ts/sdk';

const client = createClient({
  baseUrl: 'https://api.example.com',
  requestInterceptors: [
    // Literal token
    createBearerAuthInterceptor('my-token'),
    // Or async provider
    createBearerAuthInterceptor(() => tokenStore.get()),
  ],
});
```

### API Key

```typescript
import { createApiKeyAuthInterceptor } from '@setu-ts/sdk';

const client = createClient({
  baseUrl: 'https://api.example.com',
  requestInterceptors: [
    // Default header: X-API-Key
    createApiKeyAuthInterceptor('my-key'),
    // Custom header
    createApiKeyAuthInterceptor('my-key', 'Authorization'),
  ],
});
```

Both factories accept a literal string or a value provider that may be asynchronous. The header is
only set when the request has not already supplied that header.

A request with a key from `createApiKeyAuthInterceptor` follows redirects within the same origin. A
redirect to another address throws an `HttpClientError` with the redirect's status: call the final
address directly. In a browser every redirect of such a request does, because the page cannot see
its address; the status is then `0`.

A value in `headers` of `createClient` or `createSseClient` is sent again when the server redirects
to another origin: `fetch` removes `Authorization` there, but not a header of your own such as
`X-API-Key`. For a key, use the interceptor instead. For SSE, pass a `fetch` that uses
`redirect: 'error'`.

## Resilience

### Retry

```typescript
import { BackoffStrategy } from '@setu-ts/sdk';

const client = createClient({
  baseUrl: 'https://api.example.com',
  retry: {
    limit: 3, // total attempts
    delayMs: 500, // base delay in ms
    backoff: 'exponential' as BackoffStrategy,
  },
});
```

Retries transport rejections and statuses 408, 425, 429, 500-599. By default, only retries safe
methods (GET, HEAD, OPTIONS, PUT, DELETE). A refusal from a guarded outbound request — the
`OutboundRequestRefusedError` a `fetch` from `runtime.createGuardedFetch` rejects with — is never
retried, whatever its reason and method: the guard refuses the same request again. When a retryable
response carries a `Retry-After` header, in seconds or as an HTTP date, that delay replaces the
computed backoff only when it is within the policy cap. Set `maxRetryAfterMs` explicitly, or omit it
to use the policy's largest backoff after applying `maxDelayMs` and before jitter. A larger hint
surfaces the original `HttpClientError` immediately, with its headers intact.

A response interceptor that throws ends the call; it is not retried on any method.

`backoff` is `'fixed'` or `'exponential'`, and `'fixed'` when left out. An unknown value raises
`RangeError` at construction.

At construction, `limit` must be a positive safe integer, `delayMs` must be finite and non-negative,
and every explicit or derived delay must be at most `2_147_483_647` ms, the portable JavaScript
timer maximum. Runtime strings, non-finite values, and timer-overflowing delays are rejected so they
cannot disable the cap or be clamped into an immediate retry.

### Keyed retries

`ClientRequest.idempotencyKey` supplies a key; `ClientOptions.idempotency` generates one by default
for `POST` and `PATCH`. The default header is `Idempotency-Key`; configure `idempotency.header` to
match the server. When `ClientOptions.idempotency` applies to the request's method and
`ClientRequest.idempotencyKey` is absent, a request that already carries the configured header uses
its value as the key. Without matching configuration the header is sent but does not make the
request keyed, and a request carrying both `idempotencyKey` and that header is refused rather than
either value replacing the other. The same key is reused across retry attempts, including a
retryable `409`.

`ClientRequest.idempotencyHeader` names the header under which the server requires a key: the
request is keyed on EVERY method — whatever `ClientOptions.idempotency` lists — and exactly one
header carries the key. The key is, in order: the caller's `idempotencyKey`; else the value of that
header in the request's own `headers` (validated — a value from the client's static `headers` is
never the key, and the merged entry under that name is removed); else one from
`ClientOptions.idempotency.generateKey` or the default generator. `generateKey` may be asynchronous.
A caller key together with the request's own key header is refused, and an invalid header name
throws a `RangeError` before any network call.

Keyed `POST`/`PATCH` retries are safe ONLY when the server de-duplicates on that key, for example
with `idempotent()` or `within`. Against a server that does not, a retried `POST` can execute twice.
A keyed request carries a non-safelisted header, so a cross-origin browser call triggers a CORS
preflight; the server must list that header in `Access-Control-Allow-Headers`. For the page to read
the replay response, `Access-Control-Expose-Headers` must list `Idempotent-Replayed`, and
`Idempotent-Body-Omitted` and `Retry-After` if the page uses them.

A generated operation takes the same key per call in its trailing `request` parameter
(`request?: OperationRequestOptions`): `api.createOrder({ body }, { idempotencyKey })` — or without
it, `api.createOrder({ body })`, because a generated client supplies a key when the caller does not.
A document's required `x-setu-idempotency-key` header is not an `opts` field: the generated method
passes `idempotencyHeader` with the header's wire name. The API version of an operation is no
argument either, unless the route declares the version header itself: the method sends the version
header or `Accept` value the document names. The `idempotencyKey`, `signal` and `timeoutMs` fields
carry the same meaning as the same-named fields of `ClientRequest`, and the generated code forwards
only those fields.

### Circuit Breaker

```typescript
const client = createClient({
  baseUrl: 'https://api.example.com',
  circuitBreaker: {
    threshold: 5,
    windowMs: 30_000,
    resetTimeoutMs: 10_000,
  },
});
```

Or trip on a failure rate instead of a count:

```typescript
const client = createClient({
  baseUrl: 'https://api.example.com',
  circuitBreaker: {
    failureRateThreshold: 50, // percent of the calls in the window
    minimumCalls: 20,
    windowMs: 30_000,
    resetTimeoutMs: 10_000,
  },
});
```

Per-origin circuit breaker, on the trip rule `createBreakerWindow` from `@setu-ts/common`. An open
circuit throws `ClientCircuitOpenError` before consuming a rate-limit slot. The breaker counts one
failure per exhausted transient sequence (not one per retry attempt). A 4xx answer or a request its
caller aborted is no failure; `isFailure: (error) => boolean` on the policy decides otherwise. A
success never clears recorded failures: five failures within `windowMs` trip the count arm above
however many successes fall between them. An invalid policy, or one mixing both arms, throws a
`RangeError` naming the field when the client is built.

The two windows are independent:

- `windowMs` is the rolling window used to decide when the circuit **trips**. On the count arm,
  `threshold` failures less than `windowMs` old open the circuit. On the rate arm, the window is ten
  buckets of `windowMs / 10` ms, so a call counts for between `0.9 · windowMs` and `windowMs`, and
  the circuit opens on a failure once the window holds at least `minimumCalls` calls of which at
  least `failureRateThreshold` percent failed.
- `resetTimeoutMs` is how long the circuit **stays open**, measured from the moment it tripped. It
  is not shortened by `windowMs` elapsing, so `windowMs` may safely be shorter than
  `resetTimeoutMs`.

After `resetTimeoutMs` elapses, exactly one half-open probe is admitted; concurrent callers get
`ClientCircuitOpenError` until that probe is older than `resetTimeoutMs` — or, with
`resetTimeoutMs: 0`, older than the rolling `windowMs`. The next call then becomes the new probe,
and a replaced probe closes a circuit that is still half-open when it succeeds, and changes nothing
when it fails. Only a successful probe closes the circuit, and it clears the window: a call admitted
before the trip that succeeds afterwards leaves the circuit open. A **failed** probe reopens it and
restarts `resetTimeoutMs`, so a dead dependency is probed once per cooldown rather than on every
request.

What counts as a failure: a 5xx response, a transport rejection, or an exhausted retry sequence. A
4xx `HttpClientError` does **not** — a bad request means the caller was wrong, not that the origin
is unhealthy — and on the rate arm it counts as a call the origin answered, so a mostly-404 client
does not trip on a rare 5xx. A caller abort is not recorded at all. A guarded outbound refusal
(`OutboundRequestRefusedError`) is judged by its reason: `redirect` and `response-too-large` mean
the origin answered, so a refused 5xx is a failure and any other a call it answered; `address`,
`protocol`, `credentials` and `request-too-large` reasons were never sent and are not recorded.

### Rate Limiting

```typescript
const client = createClient({
  baseUrl: 'https://api.example.com',
  rateLimit: {
    maxRequests: 100,
    windowMs: 60_000,
  },
});
```

Per-origin sliding-window limiter. When the window is full, the client waits until the oldest
retained timestamp expires. `maxRequests` is a whole number of at least 1; `windowMs` is a whole
number from 1 to `2_147_483_647`.

## Interceptors

### Request Interceptors

```typescript
import { ClientRequestContext, ClientRequestInterceptor } from '@setu-ts/sdk';

const loggingInterceptor: ClientRequestInterceptor = (ctx: ClientRequestContext) => {
  // The context carries the resolved `url` and the mutable `headers`; the
  // method is not part of it.
  console.log(ctx.url.href);
  ctx.headers.set('x-request-id', crypto.randomUUID());
};

const client = createClient({
  baseUrl: 'https://api.example.com',
  requestInterceptors: [loggingInterceptor],
});
```

Request interceptors receive a mutable `ClientRequestContext` (resolved `URL` and `Headers`) and
execute once in registration order before the outbound attempt sequence. Request and response
interceptors may be asynchronous.

Use `createTraceContextInterceptor(telemetry)` to propagate the active span as a W3C `traceparent`.
It reads `activeSpanContext()` per request, preserves a caller-supplied header, and omits invalid or
absent contexts. The telemetry service is structural and imported type-only, so the SDK keeps its
zero-runtime-dependency boundary (its one runtime import from `common` is the dependency-free
breaker window).

### Response Interceptors

```typescript
import { ClientRequestContext, ClientResponse, ClientResponseInterceptor } from '@setu-ts/sdk';

const timingInterceptor: ClientResponseInterceptor<unknown> = (
  response: ClientResponse<unknown>,
  request: ClientRequestContext,
) => {
  console.log(`${request.url.href} → ${response.status}`);
  return response;
};
```

Response interceptors receive a successful `ClientResponse<T>` and its immutable request
description. They are skipped entirely when the request throws.

## OpenAPI Code Generation

In a Setu project, use the CLI to generate and check the typed client:

```bash
setu add sdk
npm install
npm run client             # src/clientsdk/api.ts
npm run client:check       # opt-in CI drift gate
setu client --input openapi.json
```

The command loads this project's own SDK. It boots the app without a port by default, including
bootstrap hooks, and always stops it; `--input <file|url>` reads JSON without booting. REST
scaffolds already register OpenApiPlugin. Output is marked as managed, formatted for the target, and
replaced only when its first line carries the CLI marker. `--check` never writes and exits 1 when
the file is missing or stale. `--factory` and `--type-name` select the factory and interface names
(`createApi` and `Api` by default). See the
[CLI guide](https://setu-ts.dev/docs/cli-build/#typed-client-setu-client) for all options and
bounds.

```typescript
import { createClient } from '@setu-ts/sdk';

const client = createClient({ baseUrl: 'https://api.example.com' });
// The generated factory takes it:
// import { createApi } from './src/clientsdk/api.ts';
// const api = createApi(client);
```

For other tooling, `generateOpenApiClient(document, options?)` remains the pure OpenAPI 3.1 to
TypeScript function. Its options are `factoryName`, `apiTypeName` and `sdkImport` (default
`@setu-ts/sdk`).

The generated factory accepts an `IHttpClient` and returns typed operation methods. Schema mapping
covers primitives, arrays, objects with `required`, `$ref`, `enum`, `const`, `anyOf`, `allOf`,
`additionalProperties`, `null`, and `integer`. A string with `format: 'binary'` maps to
`globalThis.Blob` — qualified, so a component schema named `Blob` cannot capture it (a `File` is
assignable). A generated method sends `json` when the request body lists `application/json`,
otherwise `multipart` when it lists `multipart/form-data`, regardless of map order. Optional
multipart bodies omit the request key when no body is supplied. A multipart field whose `encoding`
names a JSON content type is sent as a JSON part — a `Blob` typed with the first concrete JSON type
in the encoding, or `application/json` when only a `+json` range such as `application/*+json` is
listed — through a generated `toJsonPart` helper, unless its schema, or an item of its array or
tuple, is a binary string (nullable included); a value that is already a `Blob` is sent as is, with
its own type, and a `FormData` body passes through untouched.

A 2xx response's type follows its media types: JSON (`application/json`, any `+json`) renders its
schema, `*/*` and `application/*` render `unknown`, `text/event-stream` stays `void`, and every
other media type, ranges such as `text/*` and `image/*` included, renders `globalThis.Blob` — the
generator then sets `binaryResponse`, so a non-JSON 2xx body arrives as a `Blob` (JSON is still
parsed, and an event stream is never read).

`SdkOpenApiOperation.deprecated?: boolean` marks a deprecated operation. Only `deprecated: true`
emits `/** @deprecated */` above its interface member, so an editor flags `api.oldOperation()`; the
factory method's JSDoc says "Deprecated operation." without the tag, so the generated file never
uses its own deprecated symbol and stays clean under `@typescript-eslint/no-deprecated`. False and
omitted flags preserve the generated bytes. Routes excluded from the OpenAPI document have no
generated client method; they can still be served by the application.

**The output is publishable, formatted and lint-clean.** `createApi` has a written-out return type
(`export interface Api`), so JSR does not reject the file as a slow type; the source round-trips
through `deno fmt` unchanged and needs no lint pragma. Both properties are load-bearing rather than
cosmetic: the generated file's own header says "Do not edit manually", so a consumer who cannot
publish or format it has nowhere to go.

### Generated names and shapes

- **Operation methods are lower-camelCase and preserve interior casing.** An `operationId` is split
  on every run of non-alphanumeric characters and re-joined, so `listUsers` stays `listUsers` and
  `get-users-{id}` becomes `getUsersId`. A leading digit run is prefixed with `n`, a reserved word
  is prefixed with `_`, and an id that sanitizes to nothing becomes `operation`.
- **Component schemas and argument interfaces are PascalCase.** Component `User` emits
  `export type User`, and operation `listUsers` emits `export interface ListUsersArgs`.
- **The factory returns a named interface.** `export interface Api { … }` lists every operation's
  signature and is the factory's return type; rename it with `apiTypeName`.
- **Two names that derive onto one identifier throw** `OpenApiCodegenError` rather than emitting a
  file with a duplicate declaration, and the diagnostic names both originals. Component schemas,
  `*Args` interfaces, `*Error` unions, the client interface and the `apiTypeName` / `factoryName`
  options all draw from ONE registry, so a component named `ListUsersArgs` beside an operation
  `listUsers` is refused rather than silently emitting two declarations of one name. Each of those
  names derives from something the document or the caller WROTE, so a clash is a real problem you
  must see.
- **A hoisted alias ALLOCATES its name instead of throwing.** The four hoisted aliases — a request
  body, a parameter, a success response and an error body — name an anonymous inline schema the
  document never named, so the generator may pick any identifier and a clash is its own problem to
  solve. Each asks the registry for its preferred name first, so no alias that generates today is
  ever renamed; a success response then tries `…Response<status>Body`, which reads correctly beside
  a component of the same name; and every arm finally takes a numeric suffix (`…2`, `…3`) allocated
  through the registry, because a suffix is not a namespace and a document may legally declare the
  suffixed name too. This matters because `@setu-ts/openapi-plugin` names a reused response schema
  `${operationId}Response${status}` — exactly the derivation used here — so a schema that is both
  reused and enclosed in an inline body used to abort generation outright.
- **Declared error responses are typed.** An operation declaring an observable non-2xx response also
  emits a union discriminated on the literal `status` and a narrowing guard:

  ```typescript
  try {
    await api.getUserById('1');
  } catch (e) {
    if (isGetUserByIdError(e) && e.status === 404) {
      e.body.code; // typed by the document's 404 schema
    }
  }
  ```

  Every declared `3xx` keeps its error arm, the auto-follow statuses (`301`, `302`, `303`, `307`,
  and `308`) included: Fetch returns such a response itself when it carries no `Location`, and the
  client then throws `HttpClientError` with that status. Any operation declaring an auto-follow
  redirect or a `3XX` range returns `unknown`, because the follow target body is selected at runtime
  and is not described by the source operation.

  `HttpClientError` is generic in its body (`HttpClientError<TBody = unknown>`), so the bare name
  means what it always did. The union is discriminated on `status` because
  `HttpClientError<A> | HttpClientError<B>` is not — `status` is `number` on both arms. A `default`
  response and range codes such as `4XX` are skipped: they name no single status.

- **Formatting matches `deno fmt`.** Two-space indentation, a signature past 100 columns wrapped one
  parameter per line, and a path template too long for one line emitted as an equivalent
  `[…].join('')` — a template literal is not usable there, because `deno fmt` rewraps a long one at
  whichever `${` happens to fit, which no generator can predict.
- **No multi-line type is written at a use site.** An inline (non-`$ref`) body, parameter or success
  response is hoisted into an exported alias. A rendered type lands at several indentation levels,
  and a success type lands at two at once — the client interface's signature and the
  `client.request<…>` type argument — so no single indentation is correct for a multi-line object
  literal and `deno fmt` reindents whatever is emitted. A schema that `@setu-ts/openapi-plugin`
  derived from `validateBody` and used once arrives inline, so this is the ordinary case.
- **No lint pragma.** An empty-object schema emits `Record<PropertyKey, never>` rather than `{}`,
  which is both what the schema means and what `deno lint`'s `ban-types` accepts. A narrowed pragma
  could not be emitted unconditionally either: an ignore matching nothing is itself reported as
  `ban-unused-ignore`.
- **Path parameters are positional arguments; everything else lives in `opts`.** Each path
  placeholder is substituted and percent-encoded, including a placeholder that shares a segment with
  literal text (`/files/{id}.json`).
- **Every operation ends with an optional trailing `request` parameter** —
  `request?: OperationRequestOptions`, after the path parameters and after `opts` — whose
  `idempotencyKey`, `signal` and `timeoutMs` fields carry the same meaning as the same-named fields
  of `ClientRequest`; the generated code forwards only those fields. A path parameter whose
  identifier is `client`, `opts`, `request`, `encodeURIComponent`, `encodePathArgument` or
  `joinQueryList` is emitted with a `_` prefix, so it cannot shadow the factory's `client`, the
  method's locals or the functions the file calls; path parameters are positional, so no caller
  changes. An operation whose method name is `client` or `encodeURIComponent` is emitted as
  `_client` or `_encodeURIComponent` — a renamed method, but before, `client` never compiled and
  `encodeURIComponent` broke every generated path that encodes a parameter. A document component
  named `OperationRequestOptions` is refused like `ClientResponse`, rather than shadowing the import
  the generated file claims from `sdkImport`.
- **`opts` is required when any of its fields is required.** A required query parameter or a
  `requestBody` marked `required` makes the `opts` parameter itself required, so a caller cannot
  omit it and silently skip a mandatory value.
- **Wire names are preserved.** The query key and header name sent on the wire are the original
  OpenAPI names (`user_id`, `X-API-Key`); only the TypeScript field identifier is derived. Header
  values are stringified, so a non-`string` header schema still compiles.
- **All eight operation slots are generated**, including `trace`. Parameters declared at the
  path-item level are merged into every operation on that path; an operation's own parameter
  overrides a shared one with the same `name` and `in`.
- **Document text can never escape into code.** Text emitted into a comment (the `operationId` on
  each generated method) has comment terminators escaped and line breaks collapsed, and every
  emitted string literal and path template is escaped for its own context.

### Requests a generated client sends

- A path argument that is empty, `.` or `..` throws a `TypeError` that names it, before anything is
  sent. A parameter marked `x-setu-wildcard` keeps its slashes, and each part between them follows
  the same rule.
- Dates in paths and queries are sent as ISO text. A header that is `null` is left out.
- A query list repeats its name; with `explode: false` it is joined with commas, and an empty list
  sends nothing.
- `$ref`s to shared parameters, request bodies and responses are read.
- An operation without a documented answer body returns `data` typed `unknown`; one that answers
  only `204` or `205`, a `HEAD` and an event stream return `void`.
- An error body is read from every JSON media type, `application/problem+json` included.
- These are refused with an `OpenApiCodegenError` whose `path`, and `method` where there is one,
  name the operation:
  - a `$ref` as a whole path item;
  - a parameter that is an object, a list of objects, or described by `content`;
  - a list in a path or a header, and a path parameter that may be `null`;
  - a query tuple with optional positions, and a parameter schema that contains itself;
  - a query style other than `form`, and a path or header style other than `simple`.
- A component named like a type the file uses (`Promise`, `Record`, `PropertyKey`) is emitted as
  `<Name>Schema`.

### Codegen diagnostics

Declared OpenAPI ids name generated methods just like derived ones: `listUsers` produces
`listUsers`. Distinct ids may sanitize to one method name: declared `getUsers` beside undeclared
`GET /users` (derived `get-users`) is valid OpenAPI, but code generation refuses it with
`Duplicate operation name`. Choose ids that yield distinct TypeScript names. Changing an id also
changes its generated argument, error and inline-schema type names; regenerate clients and update
their callers.

`generateOpenApiClient` throws `OpenApiCodegenError` — carrying `path` and `method` where they apply
— rather than emitting a client that misbehaves or does not compile:

| Condition                                                                                                                                                                                                 | Why it is rejected                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing `operationId`                                                                                                                                                                                     | No name to derive a method from                                                                                                                                                                                                                                                                                                                                |
| Two operations deriving onto one method name                                                                                                                                                              | Duplicate declaration; both originals are named                                                                                                                                                                                                                                                                                                                |
| Two emitted TYPE names colliding                                                                                                                                                                          | Duplicate declaration; one registry covers every emitted name. A HOISTED alias is the exception and does NOT throw — it allocates (see the naming rules above)                                                                                                                                                                                                 |
| Parameter with `in: 'cookie'`                                                                                                                                                                             | Unsupported location                                                                                                                                                                                                                                                                                                                                           |
| Path placeholder with no matching `in: 'path'` parameter                                                                                                                                                  | Emitted source would reference an undeclared argument                                                                                                                                                                                                                                                                                                          |
| `in: 'path'` parameter absent from the path template                                                                                                                                                      | The caller's value would be silently dropped                                                                                                                                                                                                                                                                                                                   |
| Two placeholders in one template deriving onto one argument name                                                                                                                                          | Duplicate parameter in the emitted signature                                                                                                                                                                                                                                                                                                                   |
| Malformed local `$ref`                                                                                                                                                                                    | No component name to resolve                                                                                                                                                                                                                                                                                                                                   |
| Request body content lists only unsupported media types                                                                                                                                                   | The generated method would drop the body; `OpenApiCodegenError` names the media types, `path` and `method`. List `application/json` or `multipart/form-data` for that body.                                                                                                                                                                                    |
| `multipart/form-data` body schema not an object of form fields                                                                                                                                            | `multipart` sends a flat object, so a primitive, a missing schema, a schema that is not a plain `type: 'object'` (no top-level `anyOf`, `oneOf`, `allOf`, `enum` or `const`), or a `$ref` that does not resolve to one could not be sent                                                                                                                       |
| `multipart/form-data` field whose schema is an object or `null` (a type list such as `['object','null']` counts as its non-null type), or an array of objects, arrays or nulls, without a JSON `encoding` | `encodeMultipart` sends only flat values, so an object value, or an array of objects or arrays, would throw, and a field or array element that can only be `null` would never be sent, because the encoder omits a `null` field or array element; the error names the field. A field whose `encoding` names a JSON content type is sent as a JSON part instead |
| A header marked `x-setu-idempotency-key` whose name is not an HTTP token                                                                                                                                  | A key could never be sent under a name that is not a valid HTTP token; the error names the field                                                                                                                                                                                                                                                               |
| One operation declaring more than one required `x-setu-idempotency-key` header                                                                                                                            | Exactly one key header can be sent; the client cannot choose between two                                                                                                                                                                                                                                                                                       |

<!-- version:history -->

That body refusal reads
`request body media types … are not supported: the generated method would drop the body`. Before
0.13.0, such an operation silently generated a method with no body argument.

## Outbound HTTP observations (devtool)

`createObservedFetch` wraps a fetch so the local diagnostics connector can count its attempts: how
many started and are in flight, how many resolved or failed, the last response's status class and
its time to headers. It never reads a URL, header, body, signal or error, and it never changes what
the wrapped fetch receives or returns. Build it only when the application factory receives its
devtool composition, so a production entry carries no wrapper at all, and register its `plugin` in
that one application:

```typescript
import type { IPlugin } from '@setu-ts/common';
import type { KernelDiagnosticsOptions } from '@setu-ts/kernel';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createClient, createObservedFetch } from '@setu-ts/sdk';

const PAYMENTS_URL = 'https://payments.internal.example';

export function createApp(
  _env?: Readonly<Record<string, unknown>>,
  devtool?: { plugins?: readonly IPlugin[]; diagnostics?: KernelDiagnosticsOptions },
) {
  const observed = devtool ? createObservedFetch({ alias: 'payments-api' }) : undefined;
  const payments = createClient({
    baseUrl: PAYMENTS_URL,
    ...(observed ? { fetch: observed.fetch } : {}),
  });
  void payments; // routes use `payments`
  return createApplication({
    plugins: [RuntimePlugin(), ...(observed ? [observed.plugin] : []), ...(devtool?.plugins ?? [])],
    ...(devtool?.diagnostics !== undefined ? { diagnostics: devtool.diagnostics } : {}),
  });
}
```

The alias is disclosed to a paired devtool as written — choose a non-secret label, never a hostname.
A wrapped fetch should not depend on its receiver (prefer `(input, init) => fetch(input, init)`); a
direct `observed.fetch(url)` call forwards `undefined`. One helper serves one application:
registering its `plugin` in a second one throws. The helper needs `crypto.getRandomValues` (Node ≥
19, Deno, Bun, workerd, browsers).

## Errors

| Error                    | When thrown                                                 |
| ------------------------ | ----------------------------------------------------------- |
| `HttpClientError`        | Non-2xx HTTP response (carries `status`, `headers`, `body`) |
| `ClientCircuitOpenError` | Circuit breaker is open for the request origin              |
| `OpenApiCodegenError`    | Invalid OpenAPI document during code generation             |

With `errorHandler()`, an uncaught SDK deadline or a lost connection after sending answers 504. A
connection the transport reports as refused or never made answers 503. Some transports, including
browser fetch, give no connection stage for a failed request. An unclassified failure keeps its
usual 500 response.

A plain `fetch` with `AbortSignal.timeout()` still answers 500 if the timeout escapes the route
through `errorHandler()`. To answer 504, import `withHttpStatusHint` from `@setu-ts/common` and use
these two lines in the catch block for that fetch. Here `timeoutHint` is
`{ status: 504, title: 'Gateway Timeout', detail: 'The upstream service did not answer.' }`.

```typescript
if (error instanceof DOMException && error.name === 'TimeoutError') throw withHttpStatusHint(error, timeoutHint);
throw error;
```

## Public Surface

| Export                        | Kind        | Description                              |
| ----------------------------- | ----------- | ---------------------------------------- |
| `createClient`                | factory     | Creates an `IHttpClient` instance        |
| `IHttpClient`                 | interface   | Client contract (`request<T>()`)         |
| `ClientOptions`               | interface   | Factory options                          |
| `ClientRequest`               | type        | Outbound request description             |
| `ClientResponse`              | type        | Parsed response                          |
| `ClientRequestContext`        | type        | Mutable context for request interceptors |
| `ClientRequestInterceptor`    | type        | Request interceptor signature            |
| `ClientResponseInterceptor`   | type        | Response interceptor signature           |
| `IClientTiming`               | interface   | Timing seam (`now()`, `sleep()`)         |
| `createDefaultClientTiming`   | factory     | Default timing over `performance.now()`  |
| `createObservedFetch`         | factory     | Devtool outbound-attempt counters        |
| `ObservedFetch`               | interface   | `{ fetch, plugin }` returned by it       |
| `ObservedFetchOptions`        | interface   | `{ alias, fetch?, timing? }`             |
| `ClientRateLimitPolicy`       | type        | Sliding-window rate limiter config       |
| `RetryPolicy`                 | re-export   | From `@setu-ts/common`                   |
| `CircuitBreakerPolicy`        | re-export   | From `@setu-ts/common`                   |
| `BackoffStrategy`             | re-export   | From `@setu-ts/common`                   |
| `createBearerAuthInterceptor` | factory     | Bearer-token request interceptor         |
| `createApiKeyAuthInterceptor` | factory     | API-key request interceptor              |
| `HttpClientError`             | error class | Failed non-2xx response                  |
| `ClientCircuitOpenError`      | error class | Fail-fast circuit state                  |
| `OpenApiCodegenError`         | error class | Invalid-spec diagnostic                  |
| `generateOpenApiClient`       | function    | Pure OpenAPI → TypeScript generator      |
| `OpenApiCodegenOptions`       | type        | Generator options                        |
| `SdkOpenApi*`                 | types       | Structural OpenAPI 3.1 subset            |

## Portability

- **Zero npm dependencies** — uses only web-standard APIs (`URL`, `Headers`, `AbortSignal`,
  `performance.now()`).
- **Browser and server** — runs in browsers, Node.js, Deno, Bun, and Cloudflare Workers. The default
  transport needs no browser-specific value: it resolves `globalThis.fetch` at call time with the
  global as its receiver, so the default works in a browser unchanged.
- **Injectable `fetch`** — tests inject a fake; the default is bound to the global realm.
- **Injectable timing** — `IClientTiming` makes backoff, breaker windows, and rate-limit waits
  testable without real time.

---

[Architecture](https://github.com/setu-ts/setu-ts/blob/main/ARCHITECTURE.md) ·
[Public API](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#sdk--client-sdk-setu-tssdk)

## Realtime events, acknowledgements and retry timing

Call `client.emit(event, data)` once the socket is open for a fire-and-forget event, or
`await client.request(event, data)` for the acknowledgement. Wait for `onStateChange` to report
`'open'` before sending. `client.on(event, handler)` subscribes to server pushes and returns an
unsubscribe function.

An error acknowledgement rejects with `RealtimeAckError`, which carries the reply's status and
title, not its `detail` or `details`, a deadline with `RealtimeAckTimeoutError` and a closed
connection with `RealtimeDisconnectedError`. Requests expire after 10 seconds by default and are
never replayed on reconnect. A late acknowledgement is discarded. A server push with no event
listener goes to `onMessage`.

Exponential HTTP retry defaults to full jitter. Use `jitter: 'none'` for deterministic waits and
`maxDelayMs` to cap the calculated schedule. The default `Retry-After` limit, for seconds and dates,
follows the policy's largest capped delay. Set `maxRetryAfterMs` to bound it separately.

## Realtime clients

`createSseClient` consumes an SSE endpoint through `fetch` on every supported runtime. It sends
configured headers on every reconnect, ignores comment-frame heartbeats, parses JSON events, applies
server `retry:` delays, and sends `Last-Event-ID` after an identified event. It does not delegate to
`EventSource`, so bearer authentication works equally in browsers and server runtimes. A relative
`url` is resolved against the page address; outside a page, `url` must be absolute.

```typescript
import { createSseClient } from '@setu-ts/sdk';

const events = createSseClient({
  url: 'https://api.example.com/sse/scores',
  headers: { Authorization: 'Bearer token' },
  onEvent: ({ event, data }) => console.log(event, data),
});
// later: events.close()
```

`createRealtimeClient` wraps the global WebSocket with the server's application-level keep-alive
contract. When the server sends a text heartbeat (`'ping'` by default on Workers, or its
`heartbeatPayload`), it filters that frame and replies to keep the server's inbound-idle timer
fresh. It reconnects with backoff, and re-applies the configured room query value.

```typescript
import { createRealtimeClient } from '@setu-ts/sdk';

const board = createRealtimeClient({
  url: 'wss://api.example.com/ws/board',
  room: 'game-7',
  onMessage: ({ data }) => console.log(data),
});
```

Binary frames reach the application: binary frames — `ArrayBuffer`s, views and `Blob`s — arrive at
`onBinary` as `ArrayBuffer`s in arrival order (the client sets the socket's `binaryType` to
`'arraybuffer'` when the transport exposes it), and without `onBinary` they are reported through
`onError` instead of being dropped. An `onBinary` that throws is reported through `onError`, and
later frames still arrive; a frame of any other type is reported through `onError` too, and so is a
heartbeat reply whose send fails. While a Blob frame is read, or an asynchronous `parse` is pending,
later messages, pushes and binary frames wait, so they stay in arrival order. A heartbeat and a
reply to `request` are answered at once.

When the server refuses a connection, the client stops: `onError` gets the reason and the state
becomes `closed`. Create a new client to connect again.

- `createSseClient` stops after a `204`, a `4xx` other than `408` and `429`, or an answer that is
  not `text/event-stream`. Network errors, `5xx`, `408` and `429` connect again.
- `createRealtimeClient` stops after close code `1008` or `4401`. Every other close connects again.

A handshake refused by a guard (401, 403, 503) is tried again, because the platform does not tell
the client the status. To stop the client, accept the connection and close it with code 1008 or
4401, or set `maxAttempts`.

For a token that expires, pass a function. It runs before every connection and may be asynchronous;
one that fails counts as a failed connection.

```typescript
import { createRealtimeClient, createSseClient } from '@setu-ts/sdk';

declare function freshToken(): Promise<string>;

const events = createSseClient({
  url: 'https://api.example.com/sse/scores',
  headers: async () => ({ Authorization: `Bearer ${await freshToken()}` }),
  onEvent: ({ data }) => console.log(data),
});
const board = createRealtimeClient({
  url: async () => `wss://api.example.com/ws/board?ticket=${await freshToken()}`,
  onMessage: ({ data }) => console.log(data),
});
```

An SSE event that cannot be parsed, or one over 10,485,760 characters, is reported through `onError`
and skipped. A server's `retry:` below 100 ms counts as 100 ms. Each wait of either client is
shortened by a random part of up to half, so that many clients do not return at the same moment.

Both realtime clients reset their reconnect budget after a connection that stays open at least 5
seconds, so `maxAttempts` caps consecutive failed or short-lived connections: a healthy session does
not exhaust it, and the next delay returns to the base — for SSE, to the server's `retry:` value
when one was received, else the configured base. For both clients, `reconnect.maxAttempts` is a
whole number of at least 0, and `reconnect.delayMs` and `reconnect.maxDelayMs` are numbers from 0 to
`2_147_483_647`. `parse`, `onMessage`, `onBinary`, `onError`, `onStateChange` and `on` handlers may
be asynchronous for the realtime client; `parse`, `onEvent`, `onError` and `onStateChange` may be
asynchronous for the SSE client.

## Exports

| Export                          | Kind      |
| ------------------------------- | --------- |
| `createApiKeyAuthInterceptor`   | function  |
| `createBearerAuthInterceptor`   | function  |
| `createClient`                  | function  |
| `createDefaultClientTiming`     | function  |
| `createObservedFetch`           | function  |
| `createRealtimeClient`          | function  |
| `createSseClient`               | function  |
| `createTraceContextInterceptor` | function  |
| `generateOpenApiClient`         | function  |
| `ClientCircuitOpenError`        | class     |
| `HttpClientError`               | class     |
| `OpenApiCodegenError`           | class     |
| `RealtimeAckError`              | class     |
| `RealtimeAckTimeoutError`       | class     |
| `RealtimeDisconnectedError`     | class     |
| `ClientIdempotencyOptions`      | interface |
| `ClientOptions`                 | interface |
| `ClientRateLimitPolicy`         | interface |
| `ClientRequest`                 | interface |
| `ClientRequestContext`          | interface |
| `ClientResponse`                | interface |
| `IClientTiming`                 | interface |
| `IHttpClient`                   | interface |
| `IRealtimeClient`               | interface |
| `ISseClient`                    | interface |
| `IWebSocketTransport`           | interface |
| `ObservedFetch`                 | interface |
| `ObservedFetchOptions`          | interface |
| `OpenApiCodegenOptions`         | interface |
| `OperationRequestOptions`       | interface |
| `RawSseEvent`                   | interface |
| `RealtimeClientOptions`         | interface |
| `RealtimeMessage`               | interface |
| `RealtimeReconnectOptions`      | interface |
| `RealtimeRequestOptions`        | interface |
| `RetryPolicy`                   | interface |
| `SdkOpenApiDocument`            | interface |
| `SdkOpenApiOperation`           | interface |
| `SdkOpenApiParameter`           | interface |
| `SdkOpenApiPathItem`            | interface |
| `SdkOpenApiRequestBody`         | interface |
| `SdkOpenApiResponse`            | interface |
| `SdkOpenApiSchema`              | interface |
| `SseClientOptions`              | interface |
| `SseEvent`                      | interface |
| `SseReconnectOptions`           | interface |
| `BackoffStrategy`               | type      |
| `CircuitBreakerPolicy`          | type      |
| `ClientRequestInterceptor`      | type      |
| `ClientResponseInterceptor`     | type      |
| `ClientRetryPolicy`             | type      |
| `RealtimeClientState`           | type      |
| `SseClientState`                | type      |
| `SseEventMap`                   | type      |
| `WebSocketFactory`              | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.
