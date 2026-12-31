# @setu-ts/common

`IRuntimeServices.reportError?` is the optional last-resort JSON error sink used by the kernel and
`errorHandler` when no logger is registered, by `RuntimePlugin`'s HTTP adapters then too (a refused
request, a failed WebSocket handshake), by `GraphqlPlugin` then too (a masked internal error, a
failed subscription), and by `AuditPlugin` for a sign-in record its log storage lost.
Implementations contain serialization and write failures. `IErrorResponder.statusFor?` purely
predicts the owner's served status for a thrown value; request logging consumes it without reporting
a clamp twice. A custom response hook can serve a different status, which the predictor does not
reflect.

Shared types, interfaces, and capability tokens for the Setu-TS framework.

This package is the framework's contract layer: every other package depends on it, and it depends on
nothing. It contains interfaces, type aliases, constants and small shared helpers.

## Installation

```bash
# npm (pnpm add / yarn add / bun add work the same way)
npm install @setu-ts/common

# Deno
deno add npm:@setu-ts/common
```

## What's Inside

<!-- version:history -->

`OptionalDependencyUnavailableError(dependency, { cause?, requiredBy? })` preserves `dependency` and
the original `cause`. Since 0.11.0, loaders pass their npm package name as `requiredBy` to make the
message actionable; it is used only in the message, with no new instance field:
`Optional dependency 'ioredis' could not be loaded by '@setu-ts/cache-plugin'. Install it where '@setu-ts/cache-plugin' is installed, in the version range that package declares for it — in an npm, Yarn or Bun workspace that is usually the workspace root, not the member — or choose an option that does not need it on this runtime.`
Without `requiredBy`, the message says `the package that loads it` generically.

<!-- version:history -->

| Area                | Exports                                                                                                                                                                                                                                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capability tokens   | `CAPABILITIES`, `createCapabilityToken()`, `CapabilityToken`, `StandardCapability`                                                                                                                                                                                                                              |
| Plugin contract     | `IPlugin`, `IPluginContext`, `IApplication`, context APIs (`IRouterApi`, `IMiddlewareApi`, `ILifecycleApi`, …)                                                                                                                                                                                                  |
| Service registry    | `IServiceRegistry`, `RegisterOptions`, `ServiceFactory`                                                                                                                                                                                                                                                         |
| HTTP abstractions   | `IRequest`, `IResponse`, `IRequestContext`, `IMiddleware`, `MiddlewareFunction`, `RouteHandler`, `RouteDefinition`, `ResponseSnapshot`, `ResponseSnapshotInit`                                                                                                                                                  |
| Request services    | `serviceToken()`, `ServiceToken`, `requestServiceToken()`, `RequestServiceToken`, `requestService()`, `RequestBoundService`, `resolveRequestService()`, `RequestServiceUnavailableError` — one instance per request and token, shared by kernel routes and React Router loaders (0.12.0)                        |
| Runtime abstraction | `IRuntimeServices`, `IFileSystem`, `IHttpAdapter`                                                                                                                                                                                                                                                               |
| Optional DI         | `IContainer`, `Provider`, `ServiceScope`, `createToken`, `InjectionToken`, `ContainerToken`, `InjectEntry`                                                                                                                                                                                                      |
| Domain contracts    | `ILogger`, `IConfig`, `IValidationService`, `IHealthIndicator`, `IMetric`, `IJwtService`, `IOrmAdapter`, `ICacheStore`, `IEventBus`, `IMessageBroker`, `IQueue`, `ISecretManager`, `IAuditLogger`, `ICircuitBreaker`, `IStorage`, `IMailer`, `INotifier`, `IFeatureFlags`, `ITenantResolver`, `ITenantRegistry` |
| Shared types        | `HttpMethod`, `RuntimePlatform`, `LogLevel`, `LifecyclePhase`, `HealthStatus`, `MetricType`, `PLUGIN_PRIORITY`                                                                                                                                                                                                  |
| Utility types       | `Result<T, E>` (`ok`, `err`, `isOk`, `isErr`, `unwrap`), `Option<T>` (`some`, `none`, `isSome`, `isNone`, `fromNullable`), `PathPattern` (`createPathMatcher`)                                                                                                                                                  |

<!-- version:history -->

## Brands for form parts, JSON Schemas and conditional requests (since 0.14.0)

`FORM_JSON_METADATA` (`Symbol.for('setu.form-json.metadata')`), `FormJsonMetadata`
(`readonly schema?: unknown`), `withFormJsonMetadata(schema, metadata)` and
`formJsonMetadataOf(value)` brand a schema with the inner schema of a JSON part of a form without a
Zod dependency. `@setu-ts/validation-plugin`'s `formJson` brands with it, and
`@setu-ts/openapi-plugin` reads it to splice the inner schema into the document and to add the
per-part `encoding` to the multipart arm. Branding preserves identity and is non-enumerable; the
reader rejects foreign brands and a present `schema` key that is not an object or `null`.

`JSON_SCHEMA_BRAND` (`Symbol.for('setu.json-schema')`), `withJsonSchema(schema)` and
`jsonSchemaOf(value)` mark a plain JSON Schema object that `@setu-ts/openapi-plugin`'s
`ZodToOpenApi.transform` passes through verbatim (a deep-frozen copy) before its Zod check; nothing
duck-types `toJSONSchema`. A branded schema that carries `$defs` or `definitions` (anywhere in its
schema positions) is refused at document build with `OpenApiDocumentOptionsError`, reason
`json-schema-defs`: its `#/$defs/...` pointers would dangle in an OpenAPI document; register shared
parts with `addSchema` and reference them as `#/components/schemas/<name>`. The brand's value IS the
schema object, so the reader hands it back verbatim; a foreign value — including a brand whose value
is not the branded object — reads as absent rather than being trusted.

`computeETag(stat)`, `shouldReturn304(options)` and `formatHttpDate(date)` (with the
`ConditionalOptions` type) are the shared conditional-request helpers moved from
`@setu-ts/static-plugin`, unchanged in behaviour but one: a strong `"size-mtimeMs"` ETag, weak when
`mtime` is absent (RFC 9110 §13.1.5), If-None-Match before If-Modified-Since (RFC 9110 §13.1.3),
weak comparison, whole-second precision, and the one change, If-Modified-Since honoured only as an
HTTP-date (RFC 9110 §5.6.7: IMF-fixdate, or the obsolete RFC 850 and asctime forms) and ignored
otherwise, an ISO 8601 date included (RFC 9110 §13.1.3); and `Date.toUTCString()` as the HTTP-date
(RFC 7231). `computeETag` itself yields a weak tag without an `mtime`; `@setu-ts/static-plugin` and
`@setu-ts/react-router-plugin` read the helpers through `sendStaticFile`, which sends no validator
then, so the two first-party file servers cannot disagree again.

<!-- version:history -->

## Static files, CSP nonces and field keys (since 0.14.0)

Three helpers two or more plugins share, so none imports another:

- `sendStaticFile(ctx, { fs, path, stat, requestPath, … })` answers one resolved file with
  `ETag`/`Last-Modified` and 304, a single `Range` on `GET`, a `.br`/`.gz` sidecar chosen from
  `Accept-Encoding` (when a `contains` check is given, only a sidecar it allows; without one, every
  sidecar), `Vary: Accept-Encoding`, a stream above `maxBufferBytes` (1 MiB) when `fs.readStream`
  exists, and `text/*`, JavaScript and `application/json` types with `charset=utf-8`.
  `static-plugin` and `react-router-plugin` both serve through it. A `cacheControl` callback may
  return a promise.
- `createStaticFileRoute(options)` builds a route handler from `StaticFileRouteOptions`. Its members
  are `fs`, optional `logger`, `create`, `missing`, `notFound` and `malformed`. `create` receives
  the filesystem, a `respond` function for a resolved file and a `contains` check, and returns a
  handler for a decoded path. `missing` answers a path that is missing or cannot be reached;
  `notFound` answers a path with control characters; `malformed` answers malformed URL encoding. A
  filesystem failure that is not a missing path answers 500 and writes a log line.
- `cspNonceOf(ctx)` returns the Content-Security-Policy nonce `http-security-plugin` published for
  the request (`CSP_NONCE_STATE_KEY`, a `CspNonceSlot`), or `undefined`. Reading it calls
  `markPerVisitorResponse(ctx)`: the response is sent `Cache-Control: private, no-store`
  (`PRIVATE_NO_STORE`) and no in-app cache stores it.
- `createFieldKeyring(subtle, { current, keys, blindIndex? })` derives non-extractable AES-256-GCM
  keys per key id, and an HMAC-SHA-256 blind-index key, from secret strings of at least 32 bytes
  (HKDF-SHA-256). It returns the `IFieldKeyring` that `database-plugin`'s field encryption reads:
  pass it as `encryption.keyring`, or provide it from a plugin that lists
  `CAPABILITIES.FIELD_KEYRING` in its `provides` (`SecretsPlugin({ fieldKeys })` does).
  `assertFieldKeyIds` applies its key-id checks alone.

`assertStorageKey(path)` throws an `Error` with a `400` status hint when a key is empty, only `/` or
not a string, or has a `.` or `..` path segment. `storageKeyRefusal(path)` returns that `Error`, or
`undefined` for a key that may be used.

```typescript
import { cspNonceOf, type IRequestContext } from '@setu-ts/common';

export function inlineScript(ctx: IRequestContext, code: string): string {
  const nonce = cspNonceOf(ctx);
  return `<script${nonce === undefined ? '' : ` nonce="${nonce}"`}>${code}</script>`;
}
```

<!-- version:history -->

## DNS and unprocessed responses (since 0.14.0)

`DnsResolverOptions` configures the optional `IRuntimeServices.createDnsResolver` with readonly
IP-literal `servers` and a whole-lookup `timeoutMs`. Node, Bun and Deno implement it; Workers omits
it. `IDnsResolver.resolveHost` rejects with an `AggregateError` cause holding both family errors in
A-then-AAAA order when both fail. One successful family is still returned.

<!-- version:history -->

The response header `x-setu-unprocessed: shutdown` (`UNPROCESSED_HEADER` and `UNPROCESSED_SHUTDOWN`,
since 0.14.0) is reserved for the kernel's pre-pipeline shutdown answer. No request lifecycle hook,
middleware or handler ran; an error responder may format the answer. Its meaning is independent of
status (503 by default), and covers the Setu server, not work done by a proxy. Compare the value
exactly; other values are reserved. The kernel does not remove the header from other responses. An
application that sets it claims the request was not processed, and a client that honours the marker
may send that request again.

`uploadMetadataOf` treats throwing brand or metadata getters as absent and returns valid metadata by
identity.

<!-- version:history -->

## Retry hints (since 0.14.0)

`withRetryHint(error, { retryable })` brands an error with whether repeating the failed call can
help, and `retryHintOf(error)` reads the brand back (`RETRY_HINT` is its `Symbol.for` key,
`RetryHint` the shape). It is the retry counterpart of `withHttpStatusHint`: the status hint decides
how an error is ANSWERED, the retry hint how it may be REPEATED. The reader is narrow on purpose —
retry predicates and the gRPC client's preserve-existing-hint check (`@setu-ts/resilience-plugin`'s
default reads it first, before any status field); the kernel fallback and `errorHandler` never look
at it, so branding an error never changes the HTTP response a client sees. A malformed or hostile
brand reads as absent, and the answer is a frozen snapshot. `@setu-ts/grpc-plugin`'s clients mark
every `ConnectError`, and only `Unavailable` may be repeated; a call its caller cancelled is not
marked. The default retry predicate can then tell a transient `UNAVAILABLE` from a permanent
`NOT_FOUND` without knowing gRPC's code table.

<!-- version:history -->

## Guarded outbound requests (since 0.14.0)

`GuardedFetch` — the `fetch`-compatible function the optional `IRuntimeServices.createGuardedFetch`
returns on Node, Bun and Deno (Workers omits the member); `GuardedFetchOptions` — its
`trustedOrigins`, `timeoutMs` (default 30 000), `maxResponseBytes` (default 1 048 576),
`maxRequestBytes` (default 1 048 576) and `resolver` settings; `OutboundRequestRefusedError` — the
one named refusal, carrying `origin` (scheme, host and port only, never the path or query) `address`
for the address reason, and `status` for a redirect or a response-size refusal;
`OutboundRefusalReason` —
`'protocol' | 'address' | 'redirect' | 'response-too-large' | 'request-too-large' | 'credentials'`,
the rule the refusal names.

## Usage

<!-- version:history -->

Since 0.13.0, standard tokens infer their interfaces from the augmentable `CapabilityServices` map.
`StandardCapabilityToken<K>` carries a standard key; `CapabilityKey` is the plain key union.
`KeysServing<T>` permits correct explicit types and widening on reads; `KeysAccepting<T>` makes a
write supply the whole bound contract, and a write under a typed token reads its entry type from the
token (`TokenEntry<Tok>`). `UnboundCapability` and `UnboundToken` preserve explicit lookups of
unmapped and custom tokens. `ServiceToken<T>` carries a singleton type;
`requestServiceToken<T>(name)` creates a `RequestServiceToken<T>` for a `requestService` wrapper.
Resolve that token through `resolveRequestService`, which builds one instance per request; `get` and
`getAll` refuse request-bound tokens at compilation.

Resolve capabilities by token, typed by the interfaces defined here:

```typescript
import { CAPABILITIES, type IPlugin } from '@setu-ts/common';

export function MyPlugin(): IPlugin {
  return {
    name: 'my-plugin',
    version: '1.0.0',
    dependencies: [CAPABILITIES.LOGGER],
    register(ctx) {
      const logger = ctx.services.get(CAPABILITIES.LOGGER);
      logger.info('my-plugin registered');
    },
  };
}
```

Handle fallible operations without throwing:

```typescript
import { err, ok, type Result } from '@setu-ts/common';

function parsePort(raw: string): Result<number, RangeError> {
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536
    ? ok(port)
    : err(new RangeError(`Invalid port: ${raw}`));
}
```

### Response snapshots

`IResponse.snapshot().headers` is the documented live `Headers` view for middleware and application
code. `ResponseSnapshot.responseInit` is an `@internal` kernel-to-runtime optimization hint:
adapters may use its snapshot-local header input while constructing a native response, including
adding derived headers such as `Content-Length`. Do not consume it from application or middleware
code.

## Rules

- Zero dependencies, always.
- No runtime-specific APIs — ever.
- Every export is public API: documented in the repository's `PUBLIC_API.md`, JSDoc'd, and covered
  by the backward-compatibility policy.

## Ingress behaviours

`IngressKind`, `IngressContext`, `IIngressBehavior`, `BehaviorLike`, and `composeBehaviorChain`
provide one transport-neutral, void-result behaviour chain for queue jobs, scheduler fires, broker
deliveries, and WebSocket frames. An `IngressContext` contains only `kind`, `name`, `payload`, and
the optional `attempt`, `headers` and `consumer` fields. Behaviours run in declared order; returning
without `next()` short-circuits the native handler.

`consumer` is a dispatch identity, not a capability or state bag: the subscription's
`SubscribeOptions.queue` when given, otherwise `subscription:<instance>:<n>` on `'messaging'`, and
the job name on `'queue'`; absent on `'scheduler'` and `'websocket'`. It exists so per-consumer
state (an idempotency record) is keyed per subscriber rather than per topic.

`WebSocketUpgradeGuard` and `WebSocketGuardDecision` are the separate, route-scoped handshake guard
types. They run before an accepted upgrade; they are not frame behaviours.

### Idempotency

`CAPABILITIES.IDEMPOTENCY` (`'idempotency'`) names the provider of the idempotency service. The
`common` package holds only the contracts — the store port `IIdempotencyStore` and its
`IdempotencyClaimRequest`, `IdempotencyClaimResult` and `IdempotencySettleResult` types, the service
contract `IIdempotencyService`, the route option type `IdempotentRouteOptions` with
`IdempotencyKeySource` and `IdempotencyFingerprintSource`, and the ingress option types
`IdempotentIngressOptions` (with its shared half `IdempotentIngressCommonOptions`),
`IngressIdempotencyKeySource` and `IngressIdempotencyFingerprintSource`. The mechanism —
`IdempotencyPlugin`, `idempotent()`, `idempotentIngress()` and `@Idempotent` — lives in
`@setu-ts/idempotency-plugin`. The guarantee is **no duplicate processing within the limits of the
store** — it is not a single-execution guarantee.

### Error diagnostics

`serializeError()` preserves ordinary error fields plus a deliberately small classifier allowlist:
`code`, `errno`, `syscall`, `severity`, `constraint`, `codeName`, and `statusCode`. Only strings,
finite numbers, and booleans are kept; objects such as driver query payloads and `$metadata` are
omitted. Classifier strings are capped at 512 Unicode code points, aggregate errors keep at most
eight direct members, and the complete serialized tree is bounded to 64 nodes. An aggregate that is
truncated reports `omittedErrorCount`.

<!-- version:history -->

## Cron presets (since 0.14.0)

`CRON_PRESETS` names common 5-field expressions, for the scheduler plugin (`@Cron`, its `jobs`
option, `IScheduler.cron()`) and for queue recurring jobs. `CronScheduleOptions` is the options type
of `IScheduler.cron()`: `ScheduleOptions` plus the IANA `timeZone` the expression is read in.

```typescript
import { CRON_PRESETS, type CronScheduleOptions } from '@setu-ts/common';

const expression: string = CRON_PRESETS.EVERY_DAY_AT_3AM; // '0 3 * * *'
const options: CronScheduleOptions = { timeZone: 'Europe/Berlin' };
```

The scheduler plugin's README lists the presets, by name or range, and how daily and sub-daily jobs
behave on a daylight-saving change. Queue recurring jobs accept the presets too, but read them in
UTC.

## Circuit-breaker window

`createBreakerWindow(policy, now)` is the circuit-breaker trip rule, written once; the SDK client's
per-origin breaker and the resilience plugin's breaker both run on it. `CircuitBreakerPolicy` has
two arms:

- **count** — `{ threshold, timeout, resetTimeout }`: trips when `threshold` failures are less than
  `timeout` ms old. Failures are timestamped exactly.
- **rate** — `{ failureRateThreshold, minimumCalls, timeout, resetTimeout }`: trips when the window
  holds at least `minimumCalls` calls and at least `failureRateThreshold` percent of them failed.
  The window is ten buckets of `timeout / 10` ms aligned on the clock, so a call counts for between
  `0.9 · timeout` and `timeout`. Only a failure can trip it.

A success never clears recorded failures. `now` is a monotonic millisecond clock. An invalid policy,
or one mixing both arms, is refused by `breakerPolicyRangeError` (thrown by `createBreakerWindow`).
`breakerOutcomeOf(error)` decides whether a rejection counts as a failure at all. The module imports
nothing at run time and is also served alone as `@setu-ts/common/breaker-window`.

## Option and callback checks

`optionChecks(owner)` reads options as supplied. Optional checks return `undefined` for omitted
values. Required checks also refuse `undefined`, and both refuse `null`. Lists and records are
returned as frozen shallow copies. This example checks the duration options used by a breaker.

```typescript
import { createBreakerWindow } from '@setu-ts/common/breaker-window';
import { optionChecks } from '@setu-ts/common/checks';

const checks = optionChecks('http-client');
const timeout = checks.required.timerMs('timeout', 10_000);
const resetTimeout = checks.timerMs('resetTimeout', undefined) ?? 5_000;
const window = createBreakerWindow(
  { failureRateThreshold: 50, minimumCalls: 20, timeout, resetTimeout },
  () => performance.now(),
);
window.recordSuccess();
if (window.recordFailure()) {
  // open the circuit
}
```

`callbackAnswers` checks callback results. `observeCallback` reports a background callback's throw
or rejection once and drops reporting failures. `describeValueKind` labels an input for messages.

## Redaction

Classification and redaction live in `@setu-ts/common` so every egress plugin shares one policy
shape. A `RedactionPolicy` maps dot-path field patterns to a classification, and classifications to
redactors:

| Member            | Meaning                                                                     |
| ----------------- | --------------------------------------------------------------------------- |
| `fields`          | Dot-path patterns, each mapped to a classification or to a `FieldRedaction` |
| `redactors`       | Redactor selected by the classification a matched pattern carries           |
| `defaultRedactor` | Fallback used when `redactors` has no entry for that classification         |

A `fields` value is either a classification string (`'pii'`) or a `FieldRedaction`
(`{ classification, redactor? }`). The object form lets one classification carry two treatments —
mask the email, erase the name — without inventing a second classification string. `redactValue` and
`redactRecord` select a redactor in this order: the matched field's own `redactor`, then
`redactors[classification]`, then `defaultRedactor`, then `eraseRedactor`.

The framework knows four classifications — `DATA_CLASSIFICATIONS.PII` (`'pii'`), `PHI` (`'phi'`),
`PCI` (`'pci'`) and `SECRET` (`'secret'`) — and accepts any other string, which reaches
`redactors[<string>]`.

Every string value no pattern matches still passes one value-based rule: URL userinfo is masked, so
`redis://user:password@host:6379` becomes `redis://***@host:6379` wherever it sits in the record. It
is a best-effort rule for credentials pasted into text, not a parser; the cases it handles are
tested as a table:

- the userinfo runs to the URL's last `@` on its word, so an unencoded `@`, `/`, `#`, `?` or `://`
  in the password is masked with it;
- a password holding one run of whitespace is masked to the next `@` on the line when the text
  before the whitespace has a `user:password` colon (`redis://:pw x@host`), and a username holding
  whitespace when the next word is `name:password@host` (`redis://us er:pw@host`);
- a password holding `@` then whitespace (`redis://:p@ab cd@host`) is masked to the next word's `@`
  only when the text after the first `@` has no `.`, `:` or `/`.

Left unmasked, as known limits: a password holding a line break (a URL never spans lines), more than
one run of whitespace after an `@` in the password, or `@` then whitespace where the text after the
`@` looks like a host (`redis://:p@s.ec ret@host`). Over-masked, erring toward hiding: a path `@`
after a port, and plain words after a credentialed URL whose host has no `.`, `:` or `/`. Untouched:
a URL with no userinfo, an email address, and an `@` in a path. The scan is linear and applies to
strings of any length.

The rule applies where a redaction service runs: the logger's metadata by default, and trace
attributes and audit records only when those plugins are given a policy. A log message string is not
redacted. `describeError` therefore masks every name, message and classifier value itself, before
its 8192-character bound, so the framework's connection-error lines and the line a generated
`main.ts` prints on a failed start cannot carry a password even when the bound cuts the URL. The
rule is also exported as `maskUrlUserinfo(value)`.

```typescript
import { createMaskRedactor, createRedactionService, DATA_CLASSIFICATIONS } from '@setu-ts/common';

const service = createRedactionService({
  fields: {
    'user.email': {
      classification: DATA_CLASSIFICATIONS.PII,
      redactor: createMaskRedactor({ keep: 4 }),
    },
    'user.name': DATA_CLASSIFICATIONS.PII,
    'auth.token': DATA_CLASSIFICATIONS.SECRET,
  },
});

service.redactRecord({ user: { email: 'jane@example.com', name: 'Jane' } });
```

The precedence above is executable:

<!-- assert:js -->

| Expression                                                                                                                                                                                                                                     | Value                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `(await import('@setu-ts/common')).createRedactionService({ fields: { email: { classification: 'pii', redactor: () => 'field' } }, redactors: { pii: () => 'class' } }).redactValue('email', 'x')`                                             | `"field"`            |
| `(await import('@setu-ts/common')).createRedactionService({ fields: { name: { classification: 'pii' } }, redactors: { pii: () => 'class' } }).redactValue('name', 'x')`                                                                        | `"class"`            |
| `(await import('@setu-ts/common')).createRedactionService({ fields: { name: { classification: 'pii' } }, defaultRedactor: () => 'default' }).redactValue('name', 'x')`                                                                         | `"default"`          |
| `(await import('@setu-ts/common')).createRedactionService({ fields: { token: { classification: 'secret' } } }).redactValue('token', 'x')`                                                                                                      | `"[Redacted]"`       |
| `(await import('@setu-ts/common')).createRedactionService({ fields: { 'user.email': { classification: 'pii', redactor: (await import('@setu-ts/common')).createMaskRedactor({ keep: 4 }) } } }).redactValue('user.email', 'jane@example.com')` | `"************.com"` |

See the repository's
[`PUBLIC_API.md`](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#redaction) for the
`FieldRedaction` type, the classification table, and the full contract, and
[`ARCHITECTURE.md`](https://github.com/setu-ts/setu-ts/blob/main/ARCHITECTURE.md) for how this
package fits the plugin architecture.

## HTTP negotiation, named routes and propagation

Use `parseAcceptHeader` to read media ranges. Invalid quality values remove their range.
`negotiateMediaType` selects a representation, `acceptsMediaType` tests one representation and
`respondByAccept` dispatches between handlers and adds `Vary: Accept`. For an explicit HTML
navigation check use `{ explicit: true }`, which requires an exact range with positive quality.

`IRouteUrls` resolves registered names to origin-relative paths and HTTP methods.
`IResponseSchemaService` is the kernel's provider port for compiling declared response schemas.
Named-event clients and servers share `RealtimeEvent`, `parseEventFrame`, `sendEvent` and
`NO_ACKNOWLEDGEMENT`.

Use the dependency-free `@setu-ts/common/retry-delay` subpath for `retryDelayFor`; the root entry
continues to export `fullJitterDelay(attempt, initialMs, maxMs, random?)`. The
`@setu-ts/common/trace-headers` subpath provides the W3C trace and baggage wire codec. Use an
allowlist for baggage before forwarding it.

## Exports

### `@setu-ts/common`

| Export                                | Kind      |
| ------------------------------------- | --------- |
| `acceptsMediaType`                    | function  |
| `accessWasDecided`                    | function  |
| `appendVary`                          | function  |
| `assertCursorKinds`                   | function  |
| `assertFieldKeyIds`                   | function  |
| `assertPrimaryKeyUnchanged`           | function  |
| `assertRealPathContained`             | function  |
| `assertStorageKey`                    | function  |
| `assertTransferList`                  | function  |
| `attachConnectionErrorReporter`       | function  |
| `attachPoolErrorListener`             | function  |
| `authenticationFailureInit`           | function  |
| `authorizationFailureInit`            | function  |
| `brandErrorResponder`                 | function  |
| `breakerOutcomeOf`                    | function  |
| `breakerPolicyRangeError`             | function  |
| `cacheControlDirectives`              | function  |
| `callbackAnswers`                     | function  |
| `causeMessage`                        | function  |
| `checkMessageHandler`                 | function  |
| `checkMessageTopic`                   | function  |
| `checkSerializedMessage`              | function  |
| `checkWritePrecondition`              | function  |
| `chunkBatch`                          | function  |
| `closeOwnedRedisClient`               | function  |
| `closesGivenRedisClient`              | function  |
| `compileRealtimeDiagnosticsAlias`     | function  |
| `composeBehaviorChain`                | function  |
| `computeETag`                         | function  |
| `contentTypeFor`                      | function  |
| `contextToTraceparent`                | function  |
| `createBreakerWindow`                 | function  |
| `createCachedProbe`                   | function  |
| `createCapabilityToken`               | function  |
| `createConnectionErrorReporter`       | function  |
| `createFieldKeyring`                  | function  |
| `createMaskRedactor`                  | function  |
| `createPathMatcher`                   | function  |
| `createRealtimeHandlerErrorReporter`  | function  |
| `createRealtimeObservationCollector`  | function  |
| `createRedactionService`              | function  |
| `createStaticFileRoute`               | function  |
| `createToken`                         | function  |
| `cspNonceOf`                          | function  |
| `deadlineRangeError`                  | function  |
| `decodeCursor`                        | function  |
| `decodeFrameData`                     | function  |
| `describeError`                       | function  |
| `describeValueKind`                   | function  |
| `dispatchRealtimeFrame`               | function  |
| `encodeCursor`                        | function  |
| `encodeFrameData`                     | function  |
| `encodeRedirectLocation`              | function  |
| `eraseRedactor`                       | function  |
| `err`                                 | function  |
| `errorResponderOf`                    | function  |
| `extractContextFromHeaders`           | function  |
| `fallbackErrorHint`                   | function  |
| `fallbackErrorStatus`                 | function  |
| `formatHttpDate`                      | function  |
| `formEncodingOf`                      | function  |
| `formFileMetadataOf`                  | function  |
| `formJsonMetadataOf`                  | function  |
| `fromNodeRedis`                       | function  |
| `fromNullable`                        | function  |
| `fullJitterDelay`                     | function  |
| `guardLogger`                         | function  |
| `hasConnectionLinks`                  | function  |
| `hasForbiddenAliasCharacter`          | function  |
| `hasTopicWildcard`                    | function  |
| `httpStatusHintOf`                    | function  |
| `idempotencyMetadataOf`               | function  |
| `ifNoneMatchMatches`                  | function  |
| `installRequestIdentityGuard`         | function  |
| `ipv6ToBigInt`                        | function  |
| `isAbortRejection`                    | function  |
| `isConnectionFault`                   | function  |
| `isConnectionFaultCode`               | function  |
| `isErr`                               | function  |
| `isHiddenPath`                        | function  |
| `isLexicallyContained`                | function  |
| `isMissingFileError`                  | function  |
| `isNone`                              | function  |
| `isOk`                                | function  |
| `isPageNavigation`                    | function  |
| `isPromiseLike`                       | function  |
| `isScopeType`                         | function  |
| `isSecretNotFound`                    | function  |
| `isSome`                              | function  |
| `isUnreachablePathError`              | function  |
| `isValidPublishId`                    | function  |
| `isWebSocketUpgradeRequest`           | function  |
| `isWorkerReadySignal`                 | function  |
| `isWorkerTaskReply`                   | function  |
| `isWorkerTaskRequest`                 | function  |
| `jsonSchemaOf`                        | function  |
| `keysetAfter`                         | function  |
| `keysetPredicate`                     | function  |
| `markAccessDecided`                   | function  |
| `markPerVisitorResponse`              | function  |
| `maskUrlUserinfo`                     | function  |
| `mcpToolMetadataOf`                   | function  |
| `mintNextCursor`                      | function  |
| `negotiateMediaType`                  | function  |
| `none`                                | function  |
| `normalizeIp`                         | function  |
| `observeCallback`                     | function  |
| `ok`                                  | function  |
| `onResponseEnd`                       | function  |
| `openGivenRedisClient`                | function  |
| `optionChecks`                        | function  |
| `pageDataRequestOf`                   | function  |
| `parseAcceptHeader`                   | function  |
| `parseBaggage`                        | function  |
| `parseBatchSubscribeOptions`          | function  |
| `parseCacheControl`                   | function  |
| `parseCookie`                         | function  |
| `parseEnv`                            | function  |
| `parseEventFrame`                     | function  |
| `parseFormBody`                       | function  |
| `parseJsonBody`                       | function  |
| `parseMailAddress`                    | function  |
| `parsePagePath`                       | function  |
| `parsePublishOptions`                 | function  |
| `parseTraceparentToContext`           | function  |
| `publicRequestUrl`                    | function  |
| `publishHeaderNameProblem`            | function  |
| `publishHeaderValueProblem`           | function  |
| `publishIdProblem`                    | function  |
| `rateLimitMetadataOf`                 | function  |
| `refuseTopicWildcard`                 | function  |
| `replaceLocale`                       | function  |
| `replacePrincipal`                    | function  |
| `replaceTenant`                       | function  |
| `requestErrorFields`                  | function  |
| `requestOriginOf`                     | function  |
| `requestService`                      | function  |
| `requestServiceToken`                 | function  |
| `requestTraceFields`                  | function  |
| `resolveKeysetSort`                   | function  |
| `resolveProbeTiming`                  | function  |
| `resolveRegistryEntry`                | function  |
| `resolveRequestService`               | function  |
| `resolveResponseStatus`               | function  |
| `resolveViewEngine`                   | function  |
| `respondByAccept`                     | function  |
| `respondWithAuthorizationFailure`     | function  |
| `respondWithError`                    | function  |
| `responseMetadataOf`                  | function  |
| `retryHintOf`                         | function  |
| `routeMiddlewareOf`                   | function  |
| `scopedPermissionAbility`             | function  |
| `scopedRoleAbility`                   | function  |
| `scopeFromParam`                      | function  |
| `scopeFromTenant`                     | function  |
| `sealRequestIdentity`                 | function  |
| `securityMetadataOf`                  | function  |
| `sendEvent`                           | function  |
| `sendStaticFile`                      | function  |
| `serializeBaggage`                    | function  |
| `serializeCookie`                     | function  |
| `serializeError`                      | function  |
| `serviceToken`                        | function  |
| `setUpgradeIntent`                    | function  |
| `shouldReturn304`                     | function  |
| `some`                                | function  |
| `sortFingerprint`                     | function  |
| `splitWorkerEnv`                      | function  |
| `storageKeyRefusal`                   | function  |
| `tenantBindingMismatch`               | function  |
| `toBackendFault`                      | function  |
| `traceHeaders`                        | function  |
| `unwrap`                              | function  |
| `upgradeIntentOf`                     | function  |
| `uploadMetadataOf`                    | function  |
| `usablePrincipal`                     | function  |
| `validatedStateKey`                   | function  |
| `validationMetadataOf`                | function  |
| `vectorRecordKey`                     | function  |
| `watchConnection`                     | function  |
| `withDeadline`                        | function  |
| `withFormFileMetadata`                | function  |
| `withFormJsonMetadata`                | function  |
| `withHttpStatusHint`                  | function  |
| `withIdempotencyMetadata`             | function  |
| `withJsonSchema`                      | function  |
| `withMcpToolMetadata`                 | function  |
| `withRateLimitMetadata`               | function  |
| `withResponseMetadata`                | function  |
| `withRetryHint`                       | function  |
| `withSecurityMetadata`                | function  |
| `withUploadMetadata`                  | function  |
| `withValidationMetadata`              | function  |
| `writeUnshapedJson`                   | function  |
| `AgentRunApprovalError`               | class     |
| `AgentRunDefinitionError`             | class     |
| `AgentRunLeaseLostError`              | class     |
| `AgentRunNotFoundError`               | class     |
| `AgentRunStateError`                  | class     |
| `AgentRunStoreUnavailableError`       | class     |
| `BackendOutcomeUnknownError`          | class     |
| `BackendUnavailableError`             | class     |
| `BatchConsumptionUnsupportedError`    | class     |
| `DuplicateKeyError`                   | class     |
| `DuplicateProcessorError`             | class     |
| `EntityNotFoundError`                 | class     |
| `InvalidCursorError`                  | class     |
| `InvalidFieldValueError`              | class     |
| `JobPriorityUnsupportedError`         | class     |
| `JobStateUnavailableError`            | class     |
| `JobTimeoutError`                     | class     |
| `MalformedRequestBodyError`           | class     |
| `OptionalDependencyUnavailableError`  | class     |
| `OutboundRequestRefusedError`         | class     |
| `PrimaryKeyChangeError`               | class     |
| `QueueRateLimitUnsupportedError`      | class     |
| `QueueShutdownError`                  | class     |
| `ReconnectSupervisor`                 | class     |
| `RequestBodyReadError`                | class     |
| `RequestBodyTooLargeError`            | class     |
| `RequestServiceUnavailableError`      | class     |
| `ResponseSchemaError`                 | class     |
| `RouteRegistrationError`              | class     |
| `ScheduledDeliveryUnsupportedError`   | class     |
| `SecretNotFoundError`                 | class     |
| `SerializationConflictError`          | class     |
| `StorageObjectNotFoundError`          | class     |
| `StorageOperationUnsupportedError`    | class     |
| `UnknownPayloadFieldError`            | class     |
| `UnsupportedFormEncodingError`        | class     |
| `VectorCollectionMismatchError`       | class     |
| `VectorCollectionUnknownError`        | class     |
| `VectorDimensionError`                | class     |
| `VectorFilterError`                   | class     |
| `VectorOperationUnsupportedError`     | class     |
| `VectorRecordError`                   | class     |
| `VectorScopeInvalidError`             | class     |
| `VectorScopeRequiredError`            | class     |
| `VectorVersionConflictError`          | class     |
| `AUTHENTICATION_FAILURE_STATE_KEY`    | const     |
| `BAGGAGE_HEADER`                      | const     |
| `BAGGAGE_MAX_BYTES`                   | const     |
| `BAGGAGE_MAX_MEMBER_BYTES`            | const     |
| `BAGGAGE_MAX_MEMBERS`                 | const     |
| `CAPABILITIES`                        | const     |
| `CLIENT_IP_STATE_KEY`                 | const     |
| `COOKIE_DEPENDENT_RESPONSE_STATE_KEY` | const     |
| `CREDENTIAL_SOURCE_STATE_KEY`         | const     |
| `CRON_PRESETS`                        | const     |
| `CSP_NONCE_STATE_KEY`                 | const     |
| `CSRF_EXEMPT_STATE_KEY`               | const     |
| `CSRF_TOKEN_ACCESS_STATE_KEY`         | const     |
| `DATA_CLASSIFICATIONS`                | const     |
| `DATABASE_PROBLEM_TYPES`              | const     |
| `DEDUPLICATION_ID_HEADER`             | const     |
| `DEFAULT_BATCH_MAX_SIZE`              | const     |
| `DEFAULT_BATCH_MAX_WAIT_MS`           | const     |
| `DEFAULT_SECRET_FIELD_PATTERNS`       | const     |
| `ERROR_RESPONDER_BRAND`               | const     |
| `ERROR_RESPONDER_STATE_KEY`           | const     |
| `ERROR_TYPE_BASE`                     | const     |
| `FORM_FILE_METADATA`                  | const     |
| `FORM_JSON_METADATA`                  | const     |
| `HTTP_STATUS_HINT`                    | const     |
| `IDEMPOTENCY_METADATA`                | const     |
| `IDEMPOTENCY_RECORD_KIND`             | const     |
| `INBOX_RECORD_KIND`                   | const     |
| `JSON_SCHEMA_BRAND`                   | const     |
| `MAX_PUBLISH_HEADER_NAME_BYTES`       | const     |
| `MAX_PUBLISH_HEADER_VALUE_BYTES`      | const     |
| `MAX_PUBLISH_HEADERS`                 | const     |
| `MAX_PUBLISH_ID_BYTES`                | const     |
| `MAX_SCOPE_ID_LENGTH`                 | const     |
| `MCP_TOOL_METADATA`                   | const     |
| `NO_ACKNOWLEDGEMENT`                  | const     |
| `ORDERING_KEY_HEADER`                 | const     |
| `OUTBOX_RECORD_KIND`                  | const     |
| `PAGE_DATA_REQUEST_STATE_KEY`         | const     |
| `PER_VISITOR_RESPONSE_STATE_KEY`      | const     |
| `PLUGIN_PRIORITY`                     | const     |
| `PRIVATE_NO_STORE`                    | const     |
| `RATE_LIMIT_METADATA`                 | const     |
| `REALTIME_FRAME_EXCEPT_IDS_LIMIT`     | const     |
| `REQUEST_ORIGIN_STATE_KEY`            | const     |
| `REQUIRED_SCOPES_STATE_KEY`           | const     |
| `RESERVED_HEADER_NAMES`               | const     |
| `RESERVED_HEADER_PREFIXES`            | const     |
| `RESPONSE_METADATA`                   | const     |
| `RETRY_HINT`                          | const     |
| `SCOPED_RBAC_POLICY`                  | const     |
| `SECURITY_METADATA`                   | const     |
| `SESSION_STATE_KEY`                   | const     |
| `SESSION_TENANT_BINDING_KEY`          | const     |
| `SESSION_TENANT_BINDING_STATE_KEY`    | const     |
| `TELEMETRY_CONTEXT_OPAQUE`            | const     |
| `TELEMETRY_SPAN_KEY`                  | const     |
| `TENANT_HEADERS_STATE_KEY`            | const     |
| `TRACEPARENT_HEADER`                  | const     |
| `TRACESTATE_HEADER`                   | const     |
| `UNPROCESSED_HEADER`                  | const     |
| `UNPROCESSED_SHUTDOWN`                | const     |
| `UPGRADE_INTENT`                      | const     |
| `UPLOAD_METADATA`                     | const     |
| `VALIDATION_METADATA`                 | const     |
| `AcceptMediaRange`                    | interface |
| `AcceptsMediaTypeOptions`             | interface |
| `AccountFlowCallOptions`              | interface |
| `AddJobOptions`                       | interface |
| `AgentRunApprovalList`                | interface |
| `AgentRunApprovalListOptions`         | interface |
| `AgentRunApprovalRow`                 | interface |
| `AgentRunChunkBatch`                  | interface |
| `AgentRunEntryRow`                    | interface |
| `AgentRunList`                        | interface |
| `AgentRunListOptions`                 | interface |
| `AgentRunListPage`                    | interface |
| `AgentRunListQuery`                   | interface |
| `AgentRunPendingApproval`             | interface |
| `AgentRunPendingPage`                 | interface |
| `AgentRunPendingQuery`                | interface |
| `AgentRunRow`                         | interface |
| `AgentRunSummary`                     | interface |
| `AgentRunSweepReport`                 | interface |
| `AgentRunView`                        | interface |
| `AppRoutes`                           | interface |
| `AuditEntry`                          | interface |
| `AuditLogOptions`                     | interface |
| `AuthenticationEvent`                 | interface |
| `AuthorizationDecisionObservation`    | interface |
| `AuthorizationDecisionStep`           | interface |
| `AuthorizationDiagnosticsBatch`       | interface |
| `BatchMessage`                        | interface |
| `BatchSubscribeOptions`               | interface |
| `BehaviorLike`                        | interface |
| `BreakerOutcomeContext`               | interface |
| `BulkheadPolicy`                      | interface |
| `ByteRange`                           | interface |
| `CacheControlDirective`               | interface |
| `CacheDiagnosticsRecord`              | interface |
| `CacheDiagnosticsResponse`            | interface |
| `CacheDiagnosticsSnapshot`            | interface |
| `CachedProbeOptions`                  | interface |
| `CallbackAnswers`                     | interface |
| `CapabilityServices`                  | interface |
| `CircuitBreakerCountPolicy`           | interface |
| `CircuitBreakerRatePolicy`            | interface |
| `ClassProvider`                       | interface |
| `CompiledResponseSchema`              | interface |
| `ConfigDiagnosticsSnapshot`           | interface |
| `ConfigProvenanceEntry`               | interface |
| `ConnectionErrorReporter`             | interface |
| `ConnectionErrorReporterOptions`      | interface |
| `ConnectionWatch`                     | interface |
| `CookieAttributes`                    | interface |
| `CqrsCommand`                         | interface |
| `CqrsQuery`                           | interface |
| `CqrsRequest`                         | interface |
| `CronScheduleOptions`                 | interface |
| `CspNonceSlot`                        | interface |
| `CursorPayload`                       | interface |
| `DataChangeEvent`                     | interface |
| `DataChangeSubscription`              | interface |
| `DeadlineOptions`                     | interface |
| `DiagnosticsBatch`                    | interface |
| `DiagnosticsEdge`                     | interface |
| `DiagnosticsEvent`                    | interface |
| `DiagnosticsNode`                     | interface |
| `DiagnosticsSnapshot`                 | interface |
| `DispatchOptions`                     | interface |
| `DnsResolverOptions`                  | interface |
| `EncodedPayload`                      | interface |
| `EnvVarSpec`                          | interface |
| `Err`                                 | interface |
| `ErrorResponderTarget`                | interface |
| `ErrorResponseInit`                   | interface |
| `EventDiagnosticsRecord`              | interface |
| `EventDiagnosticsResponse`            | interface |
| `EventDiagnosticsSnapshot`            | interface |
| `FactoryProvider`                     | interface |
| `FieldKeyMaterial`                    | interface |
| `FieldRedaction`                      | interface |
| `FlagContext`                         | interface |
| `FormBody`                            | interface |
| `FormFile`                            | interface |
| `FormFileMetadata`                    | interface |
| `FormJsonMetadata`                    | interface |
| `GetOrSetOptions`                     | interface |
| `GraphqlConnectionInfo`               | interface |
| `GraphqlExecutionOutcome`             | interface |
| `GraphqlExecutionResult`              | interface |
| `GraphqlFormattedError`               | interface |
| `GraphqlOperationContext`             | interface |
| `GraphqlRequestParams`                | interface |
| `GrpcClientOptions`                   | interface |
| `GrpcClientTlsOptions`                | interface |
| `GrpcServiceDefinition`               | interface |
| `GrpcServiceRegistration`             | interface |
| `GuardedFetchOptions`                 | interface |
| `HandlerResult`                       | interface |
| `HealthCheckResult`                   | interface |
| `HealthDiagnosticsObservation`        | interface |
| `HealthDiagnosticsSnapshot`           | interface |
| `HealthIndicatorOptions`              | interface |
| `HealthReport`                        | interface |
| `HttpStatusHint`                      | interface |
| `IAccountFlows`                       | interface |
| `IAdapterTransaction`                 | interface |
| `IAgentRunService`                    | interface |
| `IAgentRunStore`                      | interface |
| `IApplication`                        | interface |
| `IAsyncContext`                       | interface |
| `IAuditLogger`                        | interface |
| `IAuthEventSource`                    | interface |
| `IAuthorizationDiagnosticsSource`     | interface |
| `IAuthorizationPolicyService`         | interface |
| `IAuthorizationService`               | interface |
| `IAuthService`                        | interface |
| `IAuthSessionService`                 | interface |
| `IAuthStrategy`                       | interface |
| `IBreakerWindow`                      | interface |
| `ICacheDiagnosticsSource`             | interface |
| `ICacheService`                       | interface |
| `ICacheStore`                         | interface |
| `ICircuitBreaker`                     | interface |
| `ICliApi`                             | interface |
| `ICommandBus`                         | interface |
| `ICommandHandler`                     | interface |
| `IConfig`                             | interface |
| `IConfigDiagnosticsSource`            | interface |
| `IContainer`                          | interface |
| `ICounter`                            | interface |
| `ICqrsFacade`                         | interface |
| `ICsrfTokenAccess`                    | interface |
| `IDatabaseAdapter`                    | interface |
| `IDataChangeSource`                   | interface |
| `IDataSource`                         | interface |
| `IDecoratorApi`                       | interface |
| `IdempotencyClaimRequest`             | interface |
| `IdempotentIngressCommonOptions`      | interface |
| `IdempotentRouteOptions`              | interface |
| `IdempotentWithinOptions`             | interface |
| `IdempotentWithinResult`              | interface |
| `IDiagnosticsSource`                  | interface |
| `IDnsResolver`                        | interface |
| `IDomainEvent`                        | interface |
| `IEnvironmentApi`                     | interface |
| `IErrorResponder`                     | interface |
| `IEventBus`                           | interface |
| `IEventDiagnosticsSource`             | interface |
| `IFeatureFlags`                       | interface |
| `IFieldKeyring`                       | interface |
| `IFileSystem`                         | interface |
| `IGauge`                              | interface |
| `IGrantSource`                        | interface |
| `IGraphqlService`                     | interface |
| `IGrpcService`                        | interface |
| `IHealthApi`                          | interface |
| `IHealthDiagnosticsSource`            | interface |
| `IHealthIndicator`                    | interface |
| `IHealthService`                      | interface |
| `IHistogram`                          | interface |
| `IHttpAdapter`                        | interface |
| `IIdempotencyService`                 | interface |
| `IIdempotencyStore`                   | interface |
| `IInboxStore`                         | interface |
| `IIngressBehavior`                    | interface |
| `IJob`                                | interface |
| `IJwtService`                         | interface |
| `ILifecycleApi`                       | interface |
| `ILocalDiagnosticsListener`           | interface |
| `ILocalDiagnosticsListenerFactory`    | interface |
| `ILocalizer`                          | interface |
| `ILogger`                             | interface |
| `IMailer`                             | interface |
| `IMailEventSource`                    | interface |
| `IMessageBroker`                      | interface |
| `IMetadataStore`                      | interface |
| `IMetric`                             | interface |
| `IMetricsApi`                         | interface |
| `IMetricsService`                     | interface |
| `IMiddleware`                         | interface |
| `IMiddlewareApi`                      | interface |
| `IMultiTenancyService`                | interface |
| `InboxFailureUpdate`                  | interface |
| `InboxIds`                            | interface |
| `InboxRecord`                         | interface |
| `InboxStoreStats`                     | interface |
| `IngressContext`                      | interface |
| `InjectionToken`                      | interface |
| `INotificationStore`                  | interface |
| `INotifier`                           | interface |
| `IOpenApiApi`                         | interface |
| `IOpenApiService`                     | interface |
| `IOrmAdapter`                         | interface |
| `IOutboundHttpDiagnosticsSource`      | interface |
| `IOutboxStore`                        | interface |
| `IOutboxWriteScope`                   | interface |
| `IPipelineBehavior`                   | interface |
| `IPlugin`                             | interface |
| `IPluginContext`                      | interface |
| `IPrincipal`                          | interface |
| `IPrincipalActor`                     | interface |
| `IQueryBus`                           | interface |
| `IQueryHandler`                       | interface |
| `IQueue`                              | interface |
| `IQueueDiagnosticsSource`             | interface |
| `IRealtimeBackplane`                  | interface |
| `IRealtimeConnectionLink`             | interface |
| `IRealtimeDiagnosticsSource`          | interface |
| `IRealtimeHandlerErrorReporter`       | interface |
| `IRealtimeLinkBackplane`              | interface |
| `IRealtimeObservationCollector`       | interface |
| `IRedactionService`                   | interface |
| `IRequest`                            | interface |
| `IRequestContext`                     | interface |
| `IResiliencePolicy`                   | interface |
| `IResilienceService`                  | interface |
| `IResponse`                           | interface |
| `IResponseSchemaService`              | interface |
| `IRouterApi`                          | interface |
| `IRouteUrls`                          | interface |
| `IRuntimeServices`                    | interface |
| `IScheduler`                          | interface |
| `ISchedulerDiagnosticsSource`         | interface |
| `IScopedRoleSource`                   | interface |
| `ISecretManager`                      | interface |
| `IServiceDiscovery`                   | interface |
| `IServiceRegistry`                    | interface |
| `ISession`                            | interface |
| `ISessionService`                     | interface |
| `ISessionStore`                       | interface |
| `ISignedValues`                       | interface |
| `ISpan`                               | interface |
| `ISseConnection`                      | interface |
| `ISseService`                         | interface |
| `ISsrService`                         | interface |
| `IStorage`                            | interface |
| `IStorageDiagnosticsSource`           | interface |
| `ISubscription`                       | interface |
| `ISummary`                            | interface |
| `ITelemetryService`                   | interface |
| `ITenant`                             | interface |
| `ITenantDataStore`                    | interface |
| `ITenantRegistry`                     | interface |
| `ITenantRepository`                   | interface |
| `ITenantResolver`                     | interface |
| `ITenantUnitOfWork`                   | interface |
| `ITraceDiagnosticsSource`             | interface |
| `ITransaction`                        | interface |
| `ITransactionalIdempotencyStore`      | interface |
| `ITransactionIsolationSupport`        | interface |
| `ITransactionRunner`                  | interface |
| `ITransactionScope`                   | interface |
| `IValidationService`                  | interface |
| `IVectorStore`                        | interface |
| `IVectorStoreAdapter`                 | interface |
| `IViewEngine`                         | interface |
| `IWebSocketConnection`                | interface |
| `IWebSocketService`                   | interface |
| `IWebSocketTransport`                 | interface |
| `IWorkerHandle`                       | interface |
| `IWorkerHost`                         | interface |
| `IWorkerPool`                         | interface |
| `JobStateRecord`                      | interface |
| `JwtSignOptions`                      | interface |
| `ListObjectsOptions`                  | interface |
| `ListObjectsResult`                   | interface |
| `LocalDiagnosticsListenerOptions`     | interface |
| `MailAttachment`                      | interface |
| `MailEnvelope`                        | interface |
| `MailMessage`                         | interface |
| `MailSendResult`                      | interface |
| `MaskOptions`                         | interface |
| `MessageMetadata`                     | interface |
| `MetricConfig`                        | interface |
| `MetricOptions`                       | interface |
| `MiddlewareOptions`                   | interface |
| `ModuleFactoryProvider`               | interface |
| `None`                                | interface |
| `NormalizedQuery`                     | interface |
| `NotificationListOptions`             | interface |
| `NotificationMessage`                 | interface |
| `NotificationPage`                    | interface |
| `NumberRange`                         | interface |
| `Ok`                                  | interface |
| `OptionChecks`                        | interface |
| `OutboundHttpDiagnosticsRecord`       | interface |
| `OutboundHttpDiagnosticsResponse`     | interface |
| `OutboundHttpDiagnosticsSnapshot`     | interface |
| `OutboxKey`                           | interface |
| `OutboxRecord`                        | interface |
| `OutboxStoreStats`                    | interface |
| `PageDataRequest`                     | interface |
| `PageResult`                          | interface |
| `ParsedBatchBounds`                   | interface |
| `ParsedMailAddress`                   | interface |
| `ParsedPublishOptions`                | interface |
| `ParsedTraceparent`                   | interface |
| `PendingSignIn`                       | interface |
| `PickOptions`                         | interface |
| `PluralForms`                         | interface |
| `PolicyAbilityInfo`                   | interface |
| `PolicyDefinition`                    | interface |
| `ProbeTiming`                         | interface |
| `ProblemTypeInit`                     | interface |
| `ProcessOptions`                      | interface |
| `ProviderOptions`                     | interface |
| `PublishOptions`                      | interface |
| `PutObjectOptions`                    | interface |
| `QueueAttemptObservation`             | interface |
| `QueueDepthObservation`               | interface |
| `QueueDiagnosticsBatch`               | interface |
| `QueueDiagnosticsSourceBatch`         | interface |
| `QueueDiagnosticsSourceStatus`        | interface |
| `QueueRateLimit`                      | interface |
| `QueueSourceAttemptObservation`       | interface |
| `QueueSourceDepthObservation`         | interface |
| `RbacConfig`                          | interface |
| `RealtimeDiagnosticsGauges`           | interface |
| `RealtimeDiagnosticsOptions`          | interface |
| `RealtimeDiagnosticsRecord`           | interface |
| `RealtimeDiagnosticsResponse`         | interface |
| `RealtimeDiagnosticsSnapshot`         | interface |
| `RealtimeEvent`                       | interface |
| `RealtimeFrame`                       | interface |
| `RealtimeGaugeReading`                | interface |
| `RealtimeHandlerErrorReporterOptions` | interface |
| `RealtimeLinkChange`                  | interface |
| `RealtimeObservationCollectorInit`    | interface |
| `ReconnectSupervisorOptions`          | interface |
| `RecurringOptions`                    | interface |
| `RecurringSchedule`                   | interface |
| `RedactionContext`                    | interface |
| `RedactionPolicy`                     | interface |
| `RegisterOptions`                     | interface |
| `RequestBoundService`                 | interface |
| `RequestOptions`                      | interface |
| `RespondByAcceptOptions`              | interface |
| `RetryHint`                           | interface |
| `RetryOptions`                        | interface |
| `RetryPolicy`                         | interface |
| `RoleDefinition`                      | interface |
| `RoomBroadcastOptions`                | interface |
| `RouteDefinition`                     | interface |
| `RouteIdempotencyMetadata`            | interface |
| `RouteInfo`                           | interface |
| `RouteMcpToolMetadata`                | interface |
| `RouteMediaTypeDocumentation`         | interface |
| `RouteMiddlewareGroups`               | interface |
| `RouteRateLimitMetadata`              | interface |
| `RouteResponseDocumentation`          | interface |
| `RouteResponseHeader`                 | interface |
| `RouteResponseMetadata`               | interface |
| `RouteSchema`                         | interface |
| `RouteSecurityMetadata`               | interface |
| `RouteValidationMetadata`             | interface |
| `RpcCall`                             | interface |
| `RpcReply`                            | interface |
| `RpcTransport`                        | interface |
| `ScheduledJob`                        | interface |
| `ScheduleOptions`                     | interface |
| `SchedulerDiagnosticsRecord`          | interface |
| `SchedulerDiagnosticsResponse`        | interface |
| `SchedulerDiagnosticsSnapshot`        | interface |
| `ScopedGrant`                         | interface |
| `ScopedRbacTarget`                    | interface |
| `ScopedRoleDefinition`                | interface |
| `ScopeRef`                            | interface |
| `SendStaticFileOptions`               | interface |
| `SerializedError`                     | interface |
| `ServiceInstance`                     | interface |
| `SignedUpload`                        | interface |
| `SignedUploadUrlOptions`              | interface |
| `SignedUrlOptions`                    | interface |
| `SignInOptions`                       | interface |
| `SignRouteOptions`                    | interface |
| `SignUrlOptions`                      | interface |
| `SignValueOptions`                    | interface |
| `Some`                                | interface |
| `SpanContext`                         | interface |
| `SpanOptions`                         | interface |
| `SplitWorkerEnv`                      | interface |
| `SrvRecord`                           | interface |
| `SseChannel`                          | interface |
| `SseMessage`                          | interface |
| `StartOptions`                        | interface |
| `StaticFileRouteOptions`              | interface |
| `StatResult`                          | interface |
| `StorageDiagnosticsRecord`            | interface |
| `StorageDiagnosticsResponse`          | interface |
| `StorageDiagnosticsSnapshot`          | interface |
| `StorageObjectDetails`                | interface |
| `StorageObjectSummary`                | interface |
| `StoredNotification`                  | interface |
| `StreamOptions`                       | interface |
| `SubscribeOptions`                    | interface |
| `TaskPoolStats`                       | interface |
| `TelemetryContext`                    | interface |
| `TelemetryContextSource`              | interface |
| `TraceDiagnosticsBatch`               | interface |
| `TraceHeaderSource`                   | interface |
| `TraceLinkRelationship`               | interface |
| `TraceObservation`                    | interface |
| `TraceparentSource`                   | interface |
| `TraceSamplerDescription`             | interface |
| `TransactionalIdempotencyClaim`       | interface |
| `TransactionalIdempotencyRecord`      | interface |
| `TransactionOptions`                  | interface |
| `UploadMetadata`                      | interface |
| `ValidationIssue`                     | interface |
| `ValidationMiddlewareOptions`         | interface |
| `ValueProvider`                       | interface |
| `VectorCollectionSpec`                | interface |
| `VectorMatch`                         | interface |
| `VectorQuery`                         | interface |
| `VectorRecord`                        | interface |
| `VectorReplaceOptions`                | interface |
| `VerifyUrlOptions`                    | interface |
| `VerifyValueOptions`                  | interface |
| `WebSocketCloseEvent`                 | interface |
| `WebSocketConnectionContext`          | interface |
| `WebSocketEventSink`                  | interface |
| `WebSocketHandlers`                   | interface |
| `WebSocketRoom`                       | interface |
| `WebSocketRouteOptions`               | interface |
| `WebSocketUpgradeIntent`              | interface |
| `WorkerErrorShape`                    | interface |
| `WorkerReadySignal`                   | interface |
| `WorkerRunOptions`                    | interface |
| `WorkerSpawnOptions`                  | interface |
| `WorkerTaskReply`                     | interface |
| `WorkerTaskRequest`                   | interface |
| `WrapOptions`                         | interface |
| `AgentRunApprovalView`                | type      |
| `AgentRunJson`                        | type      |
| `AgentRunStatus`                      | type      |
| `AnonymousPolicyCheck`                | type      |
| `AuthenticationEventMethod`           | type      |
| `AuthenticationEventReason`           | type      |
| `AuthenticationFailure`               | type      |
| `AuthMethod`                          | type      |
| `AuthorizationCoverage`               | type      |
| `AuthorizationDecisionOperation`      | type      |
| `AuthorizationDecisionReason`         | type      |
| `AuthorizationFailure`                | type      |
| `AuthorizationSourceState`            | type      |
| `BackendFault`                        | type      |
| `BackoffStrategy`                     | type      |
| `BatchMessageHandler`                 | type      |
| `BreakerOutcome`                      | type      |
| `CacheDiagnosticsOperation`           | type      |
| `CapabilityKey`                       | type      |
| `CapabilityToken`                     | type      |
| `ChannelSendResult`                   | type      |
| `CircuitBreakerPolicy`                | type      |
| `CircuitState`                        | type      |
| `CliCommandHandler`                   | type      |
| `Component`                           | type      |
| `ConditionalOptions`                  | type      |
| `ConfigProvenanceOrigin`              | type      |
| `ConfigSchemaEffect`                  | type      |
| `ConnectionErrorLogger`               | type      |
| `Constructor`                         | type      |
| `ContainerToken`                      | type      |
| `CursorExactTime`                     | type      |
| `CursorMissing`                       | type      |
| `CursorValue`                         | type      |
| `DataClassification`                  | type      |
| `DecoratorHandler`                    | type      |
| `DiagnosticsEdgeKind`                 | type      |
| `DiagnosticsEventKind`                | type      |
| `DiagnosticsEventOutcome`             | type      |
| `DiagnosticsEventStage`               | type      |
| `DiagnosticsFailureCode`              | type      |
| `DiagnosticsInspectorState`           | type      |
| `DiagnosticsNodeKind`                 | type      |
| `DiagnosticsSnapshotState`            | type      |
| `EmailVerificationOutcome`            | type      |
| `EmailVerificationSendOutcome`        | type      |
| `EntityKey`                           | type      |
| `EventDiagnosticsCoverage`            | type      |
| `EventDiagnosticsState`               | type      |
| `EventHandler`                        | type      |
| `EventObservationOperation`           | type      |
| `FatalErrorOrigin`                    | type      |
| `FilterComparison`                    | type      |
| `FilterExpression`                    | type      |
| `FilterOperator`                      | type      |
| `FormEncoding`                        | type      |
| `FormValue`                           | type      |
| `GrantQuery`                          | type      |
| `GraphqlSubscriptionOutcome`          | type      |
| `GrpcServingStatus`                   | type      |
| `GuardedFetch`                        | type      |
| `HardenedCall`                        | type      |
| `HealthIndicatorFn`                   | type      |
| `HealthObservationState`              | type      |
| `HealthStatus`                        | type      |
| `HttpMethod`                          | type      |
| `IdempotencyClaimResult`              | type      |
| `IdempotencyFingerprintSource`        | type      |
| `IdempotencyKeySource`                | type      |
| `IdempotencySettleResult`             | type      |
| `IdempotentIngressOptions`            | type      |
| `InboxReleaseOutcome`                 | type      |
| `InboxStatus`                         | type      |
| `IngressIdempotencyFingerprintSource` | type      |
| `IngressIdempotencyKeySource`         | type      |
| `IngressKind`                         | type      |
| `InjectEntry`                         | type      |
| `INotificationInbox`                  | type      |
| `ITenantIsolationStrategy`            | type      |
| `JobProcessor`                        | type      |
| `JobProgress`                         | type      |
| `JobState`                            | type      |
| `JoinPath`                            | type      |
| `JsonValue`                           | type      |
| `KeysAccepting`                       | type      |
| `KeysetClause`                        | type      |
| `KeysServing`                         | type      |
| `KnownRouteName`                      | type      |
| `LifecyclePhase`                      | type      |
| `LoadBalanceStrategy`                 | type      |
| `LocalizationMessage`                 | type      |
| `LogLevel`                            | type      |
| `LogMetadata`                         | type      |
| `MailEvent`                           | type      |
| `MailInterceptor`                     | type      |
| `MessageCatalogue`                    | type      |
| `MessageHandler`                      | type      |
| `MetricType`                          | type      |
| `MiddlewareFunction`                  | type      |
| `NextFunction`                        | type      |
| `NodeRedisAdapter`                    | type      |
| `NodeRedisAdapterOptions`             | type      |
| `NodeRedisClientFactory`              | type      |
| `NodeRedisClientLike`                 | type      |
| `Option`                              | type      |
| `OrderDirection`                      | type      |
| `OutboundHttpStatusClass`             | type      |
| `OutboundRefusalReason`               | type      |
| `OutboxStatus`                        | type      |
| `OutboxTransition`                    | type      |
| `ParsedEventFrame`                    | type      |
| `PasswordResetOutcome`                | type      |
| `PathParams`                          | type      |
| `PathPattern`                         | type      |
| `PluginPriority`                      | type      |
| `PolicyAbility`                       | type      |
| `PolicyCheck`                         | type      |
| `PolicyRef`                           | type      |
| `PolicyTarget`                        | type      |
| `Provider`                            | type      |
| `QueueDepthCoverage`                  | type      |
| `QueueDepthCycleCoverage`             | type      |
| `QueueDepthScope`                     | type      |
| `QueueDiagnosticsFailure`             | type      |
| `QueueProcessorOutcome`               | type      |
| `QueueSettlementState`                | type      |
| `QueueSourceFailure`                  | type      |
| `QueueSourceState`                    | type      |
| `RealtimeFrameHandler`                | type      |
| `RealtimeFrameKind`                   | type      |
| `RealtimeGaugeState`                  | type      |
| `RealtimeObservationOperation`        | type      |
| `RealtimeSourceKind`                  | type      |
| `ReconnectMode`                       | type      |
| `Redactor`                            | type      |
| `RegistryFactory`                     | type      |
| `RequestHandler`                      | type      |
| `RequestOrigin`                       | type      |
| `RequestServiceToken`                 | type      |
| `ResilientCall`                       | type      |
| `ResponseEnd`                         | type      |
| `ResponseSnapshot`                    | type      |
| `ResponseSnapshotInit`                | type      |
| `Result`                              | type      |
| `RouteHandler`                        | type      |
| `RouteName`                           | type      |
| `RouteParams`                         | type      |
| `RouteVersionSelector`                | type      |
| `RpcFetchHandler`                     | type      |
| `RuntimePlatform`                     | type      |
| `RuntimeSignal`                       | type      |
| `SchedulerBackoff`                    | type      |
| `SchedulerDiagnosticsOperation`       | type      |
| `SchedulerJobHandler`                 | type      |
| `ScopeSource`                         | type      |
| `SecurityRequirement`                 | type      |
| `ServerHandle`                        | type      |
| `ServiceFactory`                      | type      |
| `ServiceOutcome`                      | type      |
| `ServiceScope`                        | type      |
| `ServiceToken`                        | type      |
| `SessionData`                         | type      |
| `SessionPersistence`                  | type      |
| `SessionView`                         | type      |
| `SignedValueResult`                   | type      |
| `SignInOutcome`                       | type      |
| `SpanAttributeValue`                  | type      |
| `SpanKind`                            | type      |
| `SpanStatus`                          | type      |
| `StandardCapability`                  | type      |
| `StandardCapabilityToken`             | type      |
| `StorageDiagnosticsOperation`         | type      |
| `TimerHandle`                         | type      |
| `TokenEntry`                          | type      |
| `TraceCoverage`                       | type      |
| `TraceInstrumentationKind`            | type      |
| `TraceOutcome`                        | type      |
| `TraceParentVisibility`               | type      |
| `TraceSourceState`                    | type      |
| `TransactionIsolationLevel`           | type      |
| `UnboundCapability`                   | type      |
| `UnboundToken`                        | type      |
| `Unsubscribe`                         | type      |
| `UrlArguments`                        | type      |
| `UrlParams`                           | type      |
| `ValidationTarget`                    | type      |
| `VectorFieldType`                     | type      |
| `VectorFilter`                        | type      |
| `VectorMetadataValue`                 | type      |
| `WebSocketEventHandler`               | type      |
| `WebSocketGuardDecision`              | type      |
| `WebSocketReadyState`                 | type      |
| `WebSocketUpgradeDecision`            | type      |
| `WebSocketUpgradeGuard`               | type      |
| `WebSocketUpgradeRouter`              | type      |
| `WritePrecondition`                   | type      |
| `WritePreconditionCheck`              | type      |

### `@setu-ts/common/body-stream`

| Export                | Kind      |
| --------------------- | --------- |
| `asBodyReadFailure`   | function  |
| `assertBodyChunk`     | function  |
| `bodyTakenError`      | function  |
| `boundedBodyStream`   | function  |
| `isInProcessFormData` | function  |
| `BodyStreamOptions`   | interface |

### `@setu-ts/common/breaker-window`

| Export                    | Kind      |
| ------------------------- | --------- |
| `breakerOutcomeOf`        | function  |
| `breakerPolicyRangeError` | function  |
| `createBreakerWindow`     | function  |
| `BreakerOutcomeContext`   | interface |
| `IBreakerWindow`          | interface |
| `BreakerOutcome`          | type      |

### `@setu-ts/common/checks`

| Export              | Kind      |
| ------------------- | --------- |
| `callbackAnswers`   | function  |
| `describeValueKind` | function  |
| `observeCallback`   | function  |
| `optionChecks`      | function  |
| `CallbackAnswers`   | interface |
| `NumberRange`       | interface |
| `OptionChecks`      | interface |

### `@setu-ts/common/response-cache`

| Export                    | Kind      |
| ------------------------- | --------- |
| `ageSeconds`              | function  |
| `assessStorable`          | function  |
| `checkCacheKey`           | function  |
| `freshnessSeconds`        | function  |
| `headerDifference`        | function  |
| `initialAgeSeconds`       | function  |
| `isResponseCacheKey`      | function  |
| `judgeResponse`           | function  |
| `mergeStoredHeaders`      | function  |
| `requestCredential`       | function  |
| `responseCacheKey`        | function  |
| `responseCacheRules`      | function  |
| `servableTo`              | function  |
| `variantKey`              | function  |
| `varyNames`               | function  |
| `varyValues`              | function  |
| `SINGLE_RESPONSE_HEADERS` | const     |
| `RequestCredentialInput`  | interface |
| `ResponseCacheKeyInput`   | interface |
| `ResponseCacheOptions`    | interface |
| `ResponseCacheRules`      | interface |
| `ResponseJudgement`       | interface |
| `ResponseScope`           | interface |
| `StorableInput`           | interface |
| `RequestCredential`       | type      |
| `ResponseCacheVaryValue`  | type      |
| `ResponseStoreRefusal`    | type      |
| `StoredHeader`            | type      |

### `@setu-ts/common/retry-delay`

| Export          | Kind     |
| --------------- | -------- |
| `retryDelayFor` | function |

### `@setu-ts/common/trace-headers`

| Export                     | Kind      |
| -------------------------- | --------- |
| `contextToTraceparent`     | function  |
| `parseBaggage`             | function  |
| `parseTraceparentValue`    | function  |
| `serializeBaggage`         | function  |
| `traceHeaders`             | function  |
| `BAGGAGE_HEADER`           | const     |
| `BAGGAGE_MAX_BYTES`        | const     |
| `BAGGAGE_MAX_MEMBER_BYTES` | const     |
| `BAGGAGE_MAX_MEMBERS`      | const     |
| `TRACEPARENT_HEADER`       | const     |
| `TRACESTATE_HEADER`        | const     |
| `ParsedTraceparent`        | interface |
| `TelemetryContextSource`   | interface |
| `TraceHeaderSource`        | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Readiness and dependency outages

`isConnectionFault(error: unknown): boolean` walks up to five cause objects, stops at cycles, and
recognises the eight node/net connection-fault codes plus measured ioredis 5 and node-redis 6 outage
rejections (closed, offline, socket closed, destroyed, connect timeout, socket timeout). It never
mutates errors. Command errors such as WRONGTYPE remain unclassified.

`isConnectionFaultCode(code: unknown): boolean` returns true only for a string in the module-private
set: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `ENOTFOUND`,
`EAI_AGAIN`, `EPIPE`. Use the predicate instead of the removed, unreleased `CONNECTION_FAULT_CODES`
export; callers cannot mutate the classification vocabulary.

<!-- version:history -->

## Using node-redis (0.11.0)

Every Redis-backed plugin uses ioredis by default and takes an injected `client`. To use
[node-redis](https://www.npmjs.com/package/redis) (`redis`, v5 or v6) instead, wrap a client you
build in `fromNodeRedis` and pass it to that option:

```typescript
import { fromNodeRedis } from '@setu-ts/common';
import { createClient } from 'redis';

const url = 'redis://127.0.0.1:6379';
const cacheClient = fromNodeRedis(createClient({ url }));
const queueClient = fromNodeRedis(createClient({ url }), { commandTimeoutMs: 5_000 });
```

No Setu-TS package depends on `redis`: install it in your application. `fromNodeRedis` types its
argument structurally, and the one adapter fits every plugin's `client` option — cache, queue, Redis
Streams messaging, the realtime backplane (`client` and `subscriber`), the scheduler lock,
idempotency and the auth rate-limit store.

- **Who closes it.** Your application closes a client it passes in; every plugin leaves it open, so
  several plugins can share one. The exception is a client from a factory,
  `fromNodeRedis(() => client)`: the plugin that gets it closes it. The auth rate-limit and quota
  stores are no plugins: their `disconnect()` and `close()`, which your application calls, close the
  client passed to them (the rate-limit store only when it has used it). The backplane needs a
  second connection: `client: fromNodeRedis(base)` and
  `subscriber: fromNodeRedis(base.duplicate())`.
- **Lazy connect.** The adapter connects on its first command (or when a plugin calls `connect()`),
  as ioredis does by default, so building it opens no socket. A client you already connected is used
  as it is.
- **A bound on every command.** node-redis does not bound a command once it is written: against a
  paused or stopped server it waits indefinitely. The adapter rejects any command — and the lazy
  connect — after `commandTimeoutMs` (default 15 000; `0` disables; otherwise a finite number up to
  2 147 483 647, else `RangeError`) with `Error('Command timed out')`, the error ioredis raises, so
  the plugins report an outage. The command is not cancelled; a late reply is discarded. A plugin's
  own `commandTimeoutMs` option applies only to a client the plugin builds.
- **An `'error'` listener is always attached**, because node-redis rethrows an unlistened `'error'`
  event and would crash the process. `onError(error)` receives each event; without it the listener
  stays silent and failures surface through the rejected commands and health.
- **Traces: pass a factory.** OpenTelemetry's `redis` instrumentation patches node-redis as Node
  loads it, and `TelemetryPlugin` registers it when the application starts — after a configuration
  that imports `redis` has already loaded it, so those commands record no spans. Pass a factory
  instead of a client and `redis` loads on the first connect:
  `fromNodeRedis(async () => (await import('redis')).createClient({ url }))`. The factory runs once
  per connection (a failure is retried on the next connect), and `on`/`off` listeners registered
  before it wait for the client. A `setu new --redis-client node-redis` project does this in
  `src/node-redis.ts`.
- **Second connections.** Redis Streams messaging reads each subscription on a connection of its
  own, made with the adapter's `duplicate()`. The adapter has one when the client you pass has a
  `duplicate()`, as node-redis clients do, or when you pass a factory, which must return a new
  client on each call. Keep `commandTimeoutMs` above that broker's `blockSizeMs`.
- **RESP3.** node-redis 6 speaks RESP3 by default, where some replies are maps. The adapter turns
  map replies back into the RESP2 shapes the plugins read, so either protocol works.
- **Closing.** `quit()` closes the client (falling back to `destroy()` when that exceeds the bound)
  and is idempotent; `status` reports `'wait'`, `'connecting'`, `'ready'` or `'end'`.

Cluster and sentinel clients (`createCluster`, `createSentinel`) are not supported.

<!-- version:history -->

## Portable database refusals (0.11.0)

`UnknownPayloadFieldError(entity, field, options?)` and `InvalidFieldValueError(entity, options?)`
carry fixed 400 HTTP details without caller field names or values. The former is also re-exported by
`@setu-ts/database-plugin`. `sortFingerprint(orderBy, { entity, keyColumns })` binds a cursor to its
entity, key columns and sort; omitting scope preserves the legacy string. The fingerprint checks
correctness; authorization still comes from the query's tenant predicates.

<!-- version:history -->

### The cursor contract (0.15.0)

`CursorValue` is what a keyset cursor carries for one sort or key field:

- `string`, `number` or `Date`;
- `boolean`, for a true/false sort field, or `null`, for a field that is null in the cursor row; a
  key column never carries either;
- `CursorExactTime` (`{ t: 'X', v }`), a time with every stored fractional second, as the database
  renders it;
- `CursorMissing` (`{ t: 'U' }`), a field absent from the row.

`keysetPredicate` takes a `string`, `number` or `Date` and throws `InvalidCursorError` for any other
value. `keysetAfter(payload, orderBy, keyColumns, { nulls, nullable, distinguishesMissing? })`
builds the "row after this one" comparison for every `CursorValue`, as legs of `KeysetClause`: `eq`,
`gt` or `lt` with a value (a boolean with `eq` only), or `is-null`, `not-null` or `is-missing`.
`nulls` is `'lowest'` or `'highest'`, where the store sorts nulls. A backend translates the clauses
into its own query language.
`assertCursorKinds(payload, orderBy, keyColumns, { nullable, missing?, date?, scalar?, exactTime? })`
throws `InvalidCursorError` for a value the store cannot compare on its field, and a `TypeError`
when `scalar` or `nullable` answers anything but `true` or `false`. `mintNextCursor` takes a sixth
argument, `cursorValue(row, field)`, through which a backend returns an exact time or a missing
field, as a new object: one the row itself stores is refused.
