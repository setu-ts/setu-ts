# Milestone 152c — HTTP, Observability and Clients (14 packages)

> **Status:** Built. Branch: `feat/152c-http-observability-clients`. All work stays on this one
> branch until it merges via a single PR. Ships in `0.15.0`. Security-audited before it merges. The
> design decisions D1–D12 are the recommended options of §10, taken 2026-12-25 under the user's
> delegation and confirmed by the user the same day, as relayed by the coordinating session.

## 0. Objective & scope

Close the 26 smoke rows ROADMAP gives this letter, two of them High. Each was re-checked against
`develop` at `03d3e4a57` and each still stands.

- **In scope:** `runtime`, `kernel`, `metrics-plugin`, `telemetry-plugin`, `openapi-plugin`, `sdk`,
  `decorator-plugin`, `websocket-plugin`, `grpc-plugin`, `worker-pool-plugin`, `static-plugin`,
  `exceptions` (README), `testing` (the request double of §3.11), the two background-jobs examples,
  the `common` files those own, and the website's problem-type pages.
- **NOT this milestone:** `packages/cli` (M152d writes the preload of §3.2), any `auth-plugin` code
  (M152a; its README gets one new section from here, agreed with that session), realtime on Workers
  (M152b).

## 1. Contracts verified from SOURCE (not names)

| Reference                    | Source (file:line)                                                                         | Verified surface / fact                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenTelemetry peer ranges    | `scripts/node-dependency-ranges.ts:47-64`, `scripts/node-manifests.ts:742-745`             | one range per package feeds the optional peer, the devDependency and the `npm:` alias of the member's `deno.json`; Deno 2.9.6 refuses an alias with a comparator range                                                                                                                                                                                         |
| `IRuntimeServices.waitUntil` | `packages/common/src/runtime.ts:726`                                                       | optional `(promise) => void`; present on Workers when `RuntimePlugin` was given one                                                                                                                                                                                                                                                                            |
| HTTP metrics collector       | `packages/metrics-plugin/src/collectors/http-collector.ts:181,196`                         | observes the duration after `next()`, outside the request span                                                                                                                                                                                                                                                                                                 |
| Exemplar store               | `packages/metrics-plugin/src/services/exemplar-store.ts:10`                                | reads `activeSpanContext()` at each observation                                                                                                                                                                                                                                                                                                                |
| Request span                 | `packages/telemetry-plugin/src/middleware/telemetry-middleware.ts:155`                     | stored in `ctx.state` under `TELEMETRY_SPAN_KEY`, a constant of the plugin                                                                                                                                                                                                                                                                                     |
| Span status                  | `packages/telemetry-plugin/src/middleware/telemetry-middleware.ts:212`                     | `>= 400` is set to error, everything else to ok                                                                                                                                                                                                                                                                                                                |
| Span processor factory       | `packages/telemetry-plugin/src/services/span-processor-factory.ts`                         | passes `{ exporter }` only                                                                                                                                                                                                                                                                                                                                     |
| Version strategy             | `packages/kernel/src/router/versioning.ts:28-54`                                           | `uri`, `header` with a name, `media-type` with a parameter; exported by the kernel, unknown to plugins                                                                                                                                                                                                                                                         |
| `RouteInfo`                  | `packages/common/src/plugin.ts:58`                                                         | `method`, `path`, `owner?`, `definition`; nothing on how a version is selected                                                                                                                                                                                                                                                                                 |
| Per-version document         | `packages/openapi-plugin/src/generators/documents.ts:296`                                  | filters routes by `apiVersion`; writes nothing about the selector                                                                                                                                                                                                                                                                                              |
| Definition delivery          | `packages/openapi-plugin/src/transformers/zod-to-openapi.ts` `#adaptDocument`              | looks for `#` in the root only, and rewrites `#/$defs/` references only                                                                                                                                                                                                                                                                                        |
| `binaryField`                | `packages/openapi-plugin/src/generators/openapi-generator.ts:156,2127`                     | takes the description, drops other annotations                                                                                                                                                                                                                                                                                                                 |
| `@CacheEvict`                | `packages/decorator-plugin/src/decorators/caching.ts:341`                                  | awaits `delete` or `clear` after the method and lets a failure reject the call                                                                                                                                                                                                                                                                                 |
| Follow-up delete             | `packages/cache-plugin/src/services/cache-service.ts:712-722`                              | a failed after-commit delete is a `warn`, never thrown                                                                                                                                                                                                                                                                                                         |
| Gateway errors               | `packages/websocket-plugin/src/services/websocket-service.ts:890`                          | returns when the route has no `onError`; decorated gateways never set one                                                                                                                                                                                                                                                                                      |
| gRPC handler errors          | `packages/grpc-plugin/src/transports/connect-router-builder.ts` `reportAndRethrow`         | always `error`, always the full stack                                                                                                                                                                                                                                                                                                                          |
| HTTP level rule              | `packages/exceptions/src/middleware/error-handler.ts:386`                                  | below 500 is `warn`, else `error`                                                                                                                                                                                                                                                                                                                              |
| gRPC resend                  | `packages/grpc-plugin/src/client/grpc-client.ts:768-774`                                   | one resend of a unary call, only for a `RefusedStream`                                                                                                                                                                                                                                                                                                         |
| Drain                        | `packages/kernel/src/application/application.ts:1252,1507,3317`                            | calls `adapter.beginDrain`, optional at `packages/common/src/runtime.ts:805`; only Node has it                                                                                                                                                                                                                                                                 |
| Upgrade router               | `packages/common/src/runtime.ts:829`                                                       | `setUpgradeRouter?(router)`; the plugin calls it from `register` (`websocket-plugin.ts:210`), before `listen`                                                                                                                                                                                                                                                  |
| Bun message ceiling          | `packages/runtime/src/adapters/bun/bun-ws-upgrader.ts:99`                                  | constant 16 MiB from `shared/websocket-ceiling.ts:14`                                                                                                                                                                                                                                                                                                          |
| Body cap                     | `packages/runtime/src/adapters/shared/fetch-mapping.ts:49,336`                             | `RequestBodyTooLargeError` (413) from buffered reads; `raw.body` has no cap                                                                                                                                                                                                                                                                                    |
| Refused request on Node      | `packages/runtime/src/adapters/node/refused-request.ts:17-54`                              | 400 with a body, and one log record                                                                                                                                                                                                                                                                                                                            |
| `respondWithError`           | `packages/common/src/errors/error-responder.ts:245`                                        | writes the configured error format; used by the kernel's 404                                                                                                                                                                                                                                                                                                   |
| Preload in pool workers      | probe, Node 24.22.1, 400 workers                                                           | 52.9 ms and 1.63 KB heap a worker today; 22.0 ms and 0.48 KB with a main-thread check; 21.4 ms and 0.17 KB with no preload                                                                                                                                                                                                                                     |
| npm resolution               | probe, npm of Node 24.22.1                                                                 | today's ranges fail beside Bigtable 6; with §3.1 both plugins install beside Bigtable 6 and Sentry 10, on a fresh install or when those are added later; added to or upgraded in a lockfile that already holds them they fail, unless the app lists `@opentelemetry/api@~1.10.0`; a 2.x SDK beside our 0.302 exporters does not, because they need `api ^1.10` |
| 2.x SDK                      | probe, `sdk-trace`, `resources` and `sdk-metrics` 2.12.2 with the 0.302 exporters          | traces and metrics both arrive at a collector, with the service name                                                                                                                                                                                                                                                                                           |
| Recursive schemas            | probe, 260 documents (13 shapes, 10 uses, id and no id)                                    | today 66 are broken; with §3.8 none, and none of the 194 correct ones changes                                                                                                                                                                                                                                                                                  |
| Component counting           | 6,000 random documents with the rules of V13-61, recursion, bodies and parameters included | none is broken; the 5,935 that are right today mean the same                                                                                                                                                                                                                                                                                                   |
| Bun `maxPayloadLength`       | probe, Bun 1.4.5                                                                           | honours up to `2^32 - 1`; `0` closes every message                                                                                                                                                                                                                                                                                                             |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                           | Resolution (picked side)                                   | Doc deliverable (same PR)                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | `metrics-plugin` JSDoc says its default name keeps metrics and traces joined; the default matches no exporting app | the code changes (§3.9)                                    | `metrics-plugin` JSDoc and README, `PUBLIC_API.md`                                                                                                                                                                                                               |
| C2  | The worker-pool README says to size `maxWorkers` by the number of modules; each pool defaults to the CPU count     | the code is right; give each pool a `size` that sums to it | `packages/worker-pool-plugin/README.md`, `PUBLIC_API.md:7228`                                                                                                                                                                                                    |
| C3  | `docs/problem-types.md` says a type URI need not resolve                                                           | pages are added (§3.13), the sentence is replaced          | `docs/problem-types.md`, `packages/exceptions/README.md`                                                                                                                                                                                                         |
| C5  | `serviceName` is documented as required with an exporter; `resources@^3.1.2` as needed beside Bigtable             | §3.9 gives the name a fallback; §3.1 widens the range      | telemetry README (options, line 26) and agent card, metrics README:70, `docs/database-backends.md:294`, `PUBLIC_API.md:12726`                                                                                                                                    |
| C6  | "Unmarked errors are not resent"                                                                                   | becomes false with V14-64                                  | `grpc-plugin` README ("Rolling restarts"), `PUBLIC_API.md:19698`                                                                                                                                                                                                 |
| C7  | "Bun and Deno check after buffering"; "use `bytes()` for a bounded read"; "no drain start on Deno"                 | change with §3.12, §3.11 and V14-75                        | `websocket-plugin` and `runtime` READMEs and agent card, `rest-starter` README and JSDoc, `common`, `websocket-plugin` and `runtime-plugin.ts:103` JSDoc, `PUBLIC_API.md:331,828,6064,6140,11268,17014`; the `storage-plugin` copies are agreed with M152b first |
| C4  | `@CacheEvict` JSDoc says an eviction failure propagates                                                            | changes with §3.3                                          | JSDoc, `decorator-plugin` README, `PUBLIC_API.md`                                                                                                                                                                                                                |

## 3. Design decisions

### 3.1 D1 — OpenTelemetry peers beside Bigtable (V14-78)

- **Decision:** Widen the optional peers: `resources` and `sdk-metrics` to `>=1.30.0 <4.0.0` in both
  plugins, `api` to `>=1.9.0 <1.11.0` and `sdk-trace` to `>=2.0.0 <4.0.0` in `telemetry-plugin`. A
  2.x SDK with API 1.10 exports as a 3.x one does, run through both plugins. An export that loads
  1.x is refused with an error naming the package and `^3.1.2`, the version npm installs with the
  exporters: 1.x of `resources` has no `resourceFromAttributes`, and 1.x of `sdk-metrics` no
  `AggregationType`; 2.x and 3.x have both. The range table gains a separate peer range for these
  packages: the devDependency and the `npm:` alias keep the single range of today, because Deno
  refuses a comparator range in an alias.
- **Why:** npm checks an optional peer against whatever it hoisted, even when nothing uses it. M152d
  changes nothing in `add database`. One case stays, because npm also resolves absent optional peers
  against the lockfile: a plugin added to, or upgraded in, a project that already has Bigtable 6 or
  Sentry 10. Both READMEs and the upgrade guide give the way out,
  `npm install @opentelemetry/api@~1.10.0`. `setu add telemetry` already installs it; M152d is told
  that `setu add metrics` does not.
- **Test home:** `test/node-dependency-ranges.test.ts` (new); `test/unit/node-manifests.test.ts`,
  which refuses an alias with a space or a comparator; `otlp-producer.test.ts` and `tracer.test.ts`
  with a 1.x-shaped module; real installs beside Bigtable 6 and Sentry 10 recorded in the PR: fresh,
  added before and after, and with the way out.

### 3.2 D2 — The telemetry preload and pool workers (V14-87)

- **Decision:** The generated preload registers its loader hook only on the main thread, and only
  when `@opentelemetry/instrumentation` resolves. Pool workers keep inheriting `execArgv`. M152d
  writes the template and its test, which starts a worker under the real generated file with and
  without the package. This letter ships the README text and no `src`. The row closes with M152d.
- **Why:** No instrumentation is ever enabled inside a pool worker, so the hook there is pure cost.
- **Test home:** `packages/cli` (M152d). M152d is also told that `module.register` is deprecated at
  run time from Node 26.

### 3.3 D3 — A committed write whose eviction fails (V14-54)

- **Decision:** `@CacheEvict` returns the method's result when `delete()` or `clear()` rejects, and
  logs one `warn` with the class, the method and the error's name and code. No key and no error
  text. The key function and the capability lookup stay outside the catch, so a declaration fault
  still rejects. Without a logger nothing is written.
- **Why:** The write is stored; a 503 makes the client repeat it. Inside an outer `@Transactional`
  the eviction runs before the commit: its failure no longer rolls the write back, and the cache's
  own delete after the commit still runs. The README says both.
- **Test home:** `packages/decorator-plugin/test/integration/caching.test.ts`; "propagates an
  eviction failure" is inverted.

### 3.4 D4 — Spans on Workers (V14-114)

- **Decision:** `SpanExporter.export` takes a callback and returns nothing, so the wrapped exporter
  creates a promise that settles in that callback and hands it to `runtime.waitUntil`. With the
  batch processor, the end of every span without a local parent hands over a `forceFlush()`; that
  covers HTTP requests and queue deliveries. A child that ends after its outermost span leaves with
  the next flush or the timer; the README says so, that the default `simple` processor holds every
  export, and that every request flushes on its own, so more than 30 at once in one isolate meet the
  exporter's limit. The promise handed over never rejects, and a `waitUntil` that throws is ignored,
  as `kernel/src/context/deferred.ts` `keepAlive` does. The wrapper forwards `shutdown` and
  `forceFlush`.
- **Why:** It is the platform's own way to outlive a response, and it adds no latency. Probed in
  `workerd`: a raw `forceFlush()` writes two uncaught errors a request while the collector is down.
- **Test home:** `packages/telemetry-plugin/test/unit/worker-flush.test.ts` (new): a request, a
  consumer span, a rejecting flush, a throwing `waitUntil`. A guarded `workerd` run,
  `test/integration/worker-flush-real.test.ts` (new), with `wrangler` as a devDependency.

### 3.5 D5 — How a per-version client selects its version (V14-7)

- **Decision:** `RouteInfo` gains
  `versionSelector?: { in: 'header'; name } | { in: 'media-type'; parameter }`, filled by the kernel
  for every route unless the strategy is `uri`. The generator writes the selector on every operation
  whose version is known, in every document: the route's own version, or, for a version-neutral
  route in an `apiVersion` document, that document's version, so a `defaultVersion` cannot send the
  call elsewhere.

  | Strategy     | In the document                                                                                                                                                     | Our generated client                         |
  | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
  | `header`     | a required header parameter, `enum` of the one version, marked `x-setu-api-version: true`; left alone when the route declares that header itself, whatever its case | sends a marked header; it is not an argument |
  | `media-type` | every media type of a 2xx response gets `;<parameter>=<version>` and keeps its essence; the operation carries `x-setu-accept`, all of them in order                 | sends `x-setu-accept` as `Accept`            |

  A 2xx that may have a body but declares none (all but 204 and 205) gets `application/json` with
  the parameter and an empty object, so other generators and Swagger can send it. Whenever the route
  itself declares no 2xx media type (a 204, a redirect, or nothing at all), `x-setu-accept` is
  `*/*;<parameter>=<version>`. An operation with only a 204 has no content, and the README says to
  set `Accept` by hand in other clients. Error responses keep `application/json`, so declared error
  types stay. A `header` strategy on a name OpenAPI ignores as a parameter (`Accept`,
  `Content-Type`, `Authorization`) is not documented, and the generator warns once.

- **Why:** The selector is in the document, so every generator sees it wherever OpenAPI can say it.
  OpenAPI ignores a parameter named `Accept`, hence the media type. Swagger prefills a required
  parameter from `enum` only.
- **Test home:** `version-documents.test.ts`; the sdk codegen tests, with a declared 409 and an
  application's own one-value header that stays an argument; `api-version-clients.test.ts` (new, sdk
  integration): generated clients call v1 and v2 under both strategies, with a versioned 204
  `DELETE`, a `GET` without a schema, a PDF route that refuses other types, a 201 without a schema,
  a neutral route beside a v1 one with another parameter name, and a `defaultVersion`.

### 3.6 D6 — gRPC log levels (V14-28)

- **Decision:** Codes whose HTTP mapping is below 500 (`Canceled`, `InvalidArgument`, `NotFound`,
  `AlreadyExists`, `PermissionDenied`, `Unauthenticated`, `ResourceExhausted`, `FailedPrecondition`,
  `Aborted`, `OutOfRange`) log at `warn` with code and message, no stack. So does the cancellation
  itself, when the client ended the call by leaving or by its deadline: the call's signal is
  aborted, and the error, or a cause at any level, is that signal's own reason (compared by
  identity; on Node it is a string), an `AbortError` with the reason as its message (the AWS SDK) or
  with the platform's own `code` (20 or `ABORT_ERR`), or a Connect error with `Canceled` or
  `DeadlineExceeded`. Every other failure logs at `error` with the stack, as today, also after the
  client has left (a library with an abort error of its own is one: ioredis uses the same shape for
  a lost connection, so the README says to rethrow `signal.reason`): a `TimeoutError` of the
  handler's own is one. A call cut by the server's own drain bound has the same reason and logs at
  `warn`; the drain line already says why. The Node adapter knows no gRPC code; it writes no
  "Response trailers failed" line for a request that was aborted, because nobody is left to read
  them.
- **Why:** It is the framework's HTTP rule. Probed: one client abort writes two `error` lines today.
- **Test home:** `handler-error-logging.test.ts`, a table over all sixteen codes, and
  `grpc-log-levels-real.test.ts` (new, integration): a client abort and a client deadline, unary and
  streaming, over HTTP/2: at most one line, none at `error`; the handler's own timeout and a
  `TypeError` after the client left, and the `AbortError` ioredis throws for a lost connection:
  `error`; an error whose cause is the reason, and an `AbortError` as the AWS SDK and as the
  platform throw it: `warn`.

### 3.7 D7 — One `Host` rule (V14-172, V14-173)

- **Decision:** One shared `isValidHost(value)` in `host-header.ts`, used by the three adapters on
  served requests only and before the request is mapped. A value is valid when it is an authority
  without userinfo, that is a bracketed IPv6 address, or one or more letters, digits and
  `-._~%!$&'()*+;=`, then an optional `:` with zero or more digits, and `new URL('http://' + value)`
  accepts it. Only names matched by this pattern skip the parse; over 936,335 hits it never
  disagreed with `URL`: `/^(?!.*xn--)(?:[a-z0-9_-]+\.)*[a-z][a-z0-9_-]*(?::[0-9]{1,4})?$/i`. A comma
  is refused, because Bun joins two `Host` lines with one.

  A request is refused when a `Host` line is present and invalid, when there are two (Node counts
  them in `rawHeaders`, since it keeps only the first in `headers`), when the authority of the
  request URL is invalid (it comes from `:authority` or an absolute target), or when Bun gives a URL
  that `URL` cannot parse or that is not `http` or `https`. The answer is Node's fixed 400 document,
  with one `warn` that quotes no header. A Node upgrade refused by this rule gets the same; its
  other refusals are unchanged.

  | Request                                                                    | Today                                                                                                                                          | After                                                                 |
  | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
  | `Host` with a path, query, userinfo or space                               | Node 400; Deno serves it, with another path for a path; Bun 500                                                                                | 400                                                                   |
  | `Host` empty                                                               | Node serves the listen hostname or answers 400, an upgrade 400; Deno its own name; Bun 500                                                     | 400                                                                   |
  | `Host` twice, HTTP/1.1                                                     | Node and Bun serve the first; Deno 400                                                                                                         | 400; on Deno its own, with no body                                    |
  | `Host` bad, good absolute target                                           | Node ignores it; Deno serves; Bun 500                                                                                                          | 400                                                                   |
  | `Host` of `web.0x1`, `web.1`; on Deno and Bun also `h:99999`, `a%2Fb.test` | served until something parses the URL, then 500; Node answers 400 to the last two, and an upgrade to all                                       | 400                                                                   |
  | `Host` with `"`, `{`, `}`, a backtick or a comma                           | Node and Deno serve; Bun 500, and serves the comma                                                                                             | 400                                                                   |
  | absolute target with a bad authority, good `Host`                          | Node 400 for `h:99999`, but serves `u@b.test` and `b,c`; Deno serves until something parses the URL; Bun drops the authority and serves `Host` | 400 on Node and Deno; Bun unchanged, as the application never sees it |
  | `CONNECT`                                                                  | Bun 500 for `1.2.3.4:80`, else 404                                                                                                             | 400 on Bun                                                            |
  | HTTP/2, bad `:authority`                                                   | Node 400 for `h:99999`, a stream reset for userinfo, but serves `a,b` and `web.1`; Deno 500, or served with userinfo                           | 400 on Deno, and on Node for those it serves                          |
  | HTTP/2, good `:authority`, bad `host`                                      | served, and `h:99999` or `a,b` is shown to the application; Node, and Bun with `http2`, hide a value with a `/`                                | 400 wherever the application would see the value                      |
  | absent on HTTP/1.1                                                         | Node and Bun 400, Bun with `http2` serves it, a Node upgrade reads `localhost`; Deno its listener's name                                       | unchanged; Deno cannot tell it from HTTP/1.0                          |
  | absent on HTTP/1.0                                                         | Node serves the listen hostname or answers 400; Deno its listener's name; Bun 500                                                              | 400 on Bun, which has no URL to serve                                 |
  | absent on HTTP/2                                                           | normal: `:authority` is used                                                                                                                   | unchanged                                                             |
  | name, IPv4, `127.1`, `[::1]:80`, upper case                                | served                                                                                                                                         | served                                                                |
  | `a.test:`, `127.1:80`, `[0:0:0:0:0:0:0:1]:80`, `a%41.test`                 | Node 400; Deno and Bun serve                                                                                                                   | unchanged; Node's own server refuses them                             |

  A valid `Host` that names another host than a valid target or `:authority` is out of scope.

- **Why:** The header decides the URL every later check reads. RFC 9112 §3.2 requires a 400 for an
  invalid or repeated value whatever the target's form, and allows an empty one only for a target
  with no authority. Workers, `inject()`, in-process `fetch` and the diagnostics listener are not
  touched.
- **Test home:** `packages/runtime/test/unit/host-header.test.ts` (new) and
  `packages/runtime/test/integration/host-rule.test.ts` (new): the table above as data, over raw
  sockets and HTTP/2, plain and upgrade, Node in the Vitest lane, Deno and Bun in theirs.
  `node-upgrade-host-real.test.ts` stays; its comment on the empty `Host` is corrected, and so is
  the JSDoc at `node-ws-upgrader.ts:445`.

### 3.8 D8 — A schema that refers to itself (V14-174)

- **Decision:** `#adaptDocument` looks for `#` in the root and in every reachable definition, claims
  the root's component name before it delivers the definitions, and rewrites `#` to it in both.
  Nothing else changes. A second copy, `Cat2`, can appear in a document that is broken today.
- **Why:** Over 260 documents it repairs all 66 broken ones and changes none of the 194 correct
  ones. Reusing the schema's own name changes 78 correct documents and breaks 10 with an exclusive
  union.
- **Test home:** `packages/openapi-plugin/test/integration/recursive-schemas.test.ts` (new): the
  260-row table asserts that every reference resolves, none is `#` and no component refers to
  itself. For the strict-object shapes the generated client also compiles; a `z.lazy` union that
  contains a record of itself does not compile today even when used once, which no row covers.

- **Comparison first:** before the first schema fix (this one, V14-175, V13-61), a seeded random
  comparison is built, `packages/openapi-plugin/test/integration/random-schemas.test.ts` (new). It
  generates schemas with ids, clones, recursion and shared children, uses each at one to three
  sites, whole and nested, as a response, a request body and a parameter, and compares the document
  of `develop` with the branch's. The two must mean the same: compared with references followed (a
  pair already being compared counts as equal, for recursion), an `allOf` of one member merged, a
  nested `anyOf` flattened and equal members merged, save for what V14-175 adds and for documents
  that `develop` writes with a broken reference. Every name declared with `id` stays, too; the
  generator uses a copy of a named schema on one route only, because on two it loses the name today
  as well. Its schemas include unions, nullables of nullables, recursion, bodies and parameters, and
  no intersections: `develop` writes an `allOf` nothing can satisfy for some, which the branch
  repairs. The list in `x-setu-unrepresentable` is left out, because it depends on how often a
  schema is converted. Checked on the prototypes: the same in all 5,935 random documents that
  `develop` writes without a broken reference. It runs after each fix. The committed test keeps the
  generator and the rules that need no old output: references resolve, no `#`, no self-reference,
  annotations kept.

### 3.9 D9 — The service name on OTLP metrics (V14-35)

- **Decision:** The order is the option, the telemetry service's name, `OTEL_SERVICE_NAME` when not
  empty, then `unknown_service`. `ITelemetryService` gains an optional `serviceName`, set by the
  no-op service too, and left out when `tracerProviderFactory` is given without a name.
  `metrics-plugin` declares `CAPABILITIES.TELEMETRY` as an optional dependency, so telemetry
  registers first whatever the order. Both plugins drop `hono-app`.
- **Why:** It is the OpenTelemetry fallback, and it joins both signals by default.
- **Test home:** `otlp-producer.test.ts`, `tracer.test.ts`, `metrics-integration.test.ts` with both
  registration orders.

### 3.10 D10 — An editable API-key header in Swagger (V13-63)

- **Decision:** `deriveSecurity` gains `headerParameter: true`, on the plugin and on a named
  document. With it, each operation that carries an `apiKey`-in-header scheme, derived or declared
  by the route, also lists that header as an optional string parameter, unless the route declares it
  itself. The option is refused at start, against each document's effective scheme, for another
  scheme type and for the header names OpenAPI reserves (`Accept`, `Content-Type`, `Authorization`).
  The default stays the Authorize button. A new self-contained section of the auth README says how
  to use Swagger with an API key and links "Guards and OpenAPI".
- **Why:** The scheme is the right default; the field is what the row asks for. The header name is
  already in `securitySchemes`, so `auth-plugin` needs no code.
- **Test home:** `packages/openapi-plugin/test/unit/derive-security-header.test.ts` (new).

### 3.11 D11 — A bounded request stream (V13-320)

- **Decision:** `IRequest` gains an optional
  `bodyStream(options?: { maxBytes?: number }): ReadableStream<Uint8Array>`. `raw.body` stays as it
  is. One function, `boundedBodyStream`, is exported from the new subpath
  `@setu-ts/common/body-stream` and used by the four implementers: the runtime's request, the
  kernel's `InjectedRequest` and `DispatchedRequest`, and the `testing` double.
  `RequestBodyTooLargeError` and `RequestBodyReadError` move to `common`, and `runtime` re-exports
  the same classes. The first takes an optional name for the limit, so its message names `maxBytes`
  when the call set the bound. The two background-jobs examples move to it and keep their byte
  count; they read the first chunk with bytes before they call `putStream`, so a missing body is a
  400 that leaves an object stored under the same key untouched.

  | Case                                                | Behaviour                                                                                               |
  | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
  | no body                                             | an empty stream; runtimes disagree on when `raw.body` is `null`, so this does not depend on it          |
  | past the bound                                      | the stream errors with `RequestBodyTooLargeError` (413) and cancels its source                          |
  | `maxBytes` given                                    | it is the bound, above or below the server's `maxBodyBytes`; the error names `maxBytes`                 |
  | not given, served request                           | the server's `maxBodyBytes`; without one there is no bound                                              |
  | not given, `inject()`, `dispatch()`, the double     | no bound: they do not know the server's; the JSDoc says so                                              |
  | `maxBytes` negative, not finite or not whole        | `RangeError` from the call; `0` refuses any byte                                                        |
  | after `bytes()`, `text()`, `json()` or a form read  | the bytes already read, as a stream, under the same bound                                               |
  | a buffered read or a second `bodyStream()` after it | an error saying the body was already taken as a stream; a 500, not the client's fault                   |
  | the client leaves                                   | the stream errors with `RequestBodyReadError` (400), as buffered reads do                               |
  | the reader cancels                                  | the source is cancelled                                                                                 |
  | an in-process form body made by Node (`FormData`)   | the source is released, never cancelled: cancelling it crashes the process, past the bound or by reader |

  The last row is a parameter of the function. The runtime passes `releasesOnRefusal`, as its
  buffered reads do; the kernel's two classes test the content type alone, so a served body that an
  application wraps in a `Request` of that type and dispatches is released, not cancelled. Bun's own
  `maxRequestBodySize` still applies above any `maxBytes`, and the README says so.

- **Why:** An upload route needs streaming and a bound at once, and its limit is usually larger than
  the one for JSON.
- **Test home:** `packages/runtime/test/unit/body-stream.test.ts` (new) with one row per case,
  `kernel/test/unit/inject-body-stream.test.ts` (new) for both kernel classes, `FormData` through
  `app.fetch` and `app.dispatch` included, `testing/test/unit/mock-context.test.ts`, the Deno and
  Bun integration tests, and the examples' smoke scripts, with an empty `POST` on a used key: 400,
  and the old object is still there. The examples keep a byte count for their reply.

### 3.12 D12 — The WebSocket limit on Bun (V13-41)

- **Decision:** `setUpgradeRouter` takes a second, optional `{ maxMessageBytes }`. The plugin passes
  its option; the Bun adapter gives it to `Bun.serve`, with `0` as `2^32 - 1`, and its ceiling
  report takes the passed limit as honoured, `0` included, so it writes no warning. Deno still warns
  for `0`. Not passed, it stays 16 MiB. Deno's own fixed ceiling is unchanged.
- **Why:** The limit must be known at `listen`, and the 1 MiB default then applies before Bun
  buffers a message. Bun closes with 1009 on the wire, but `onClose` then gets 1006; the README says
  so.
- **Test home:** `bun-ws-upgrader.test.ts`, `runtime-edges.test.ts` (the report; the Bun case at
  line 422 is inverted), and a 20 MiB message in `runtime-edges-bun-deno.test.ts`.

### 3.13 Fixes with one reasonable answer

Each entry gives the cause, the fix and the test that fails without it.

- **V14-24** — `websocket-service.ts:890` returns when the route has no `onError`, and a decorated
  gateway never sets one. A failure of a handler, a behaviour or an acknowledgement is then logged
  by the service: `warn` without a stack when `fallbackErrorStatus(error)` is below 500, else
  `error` with it, the HTTP rule, naming the route and event and adding no frame. A handler that
  fails and whose error reply also fails writes one line. A send on a connection that is no longer
  open throws a marked internal error that names the connection. On the connection whose frame is
  being handled it logs at `debug`: the client left. On another one it logs at `warn`: the caller is
  still there and gets an error reply. Any other failure after the client left keeps its level. An
  event name is cut at `MAX_LOGGED_EVENT_LENGTH`. Socket and protocol errors reach the same function
  from the adapters and any client can cause them, so they log at `debug`. A route with `onError`
  keeps today's behaviour. Test: `gateway-events.test.ts`, a hand-registered route, an unmasked
  frame, a client that leaves before the acknowledgement and one that leaves before the handler's
  own send: none writes an `error`. A handler that sends to another, closed connection writes a
  `warn`, and one that fails otherwise after the client left an `error`.
- **V14-32** — `http-collector.ts:181,196` observes after the telemetry middleware (priority 30,
  inside the collector's 20) has ended the span, so nothing is active. `TELEMETRY_SPAN_KEY` moves to
  `common`; the collector reads that span and records inside the exemplar store's new internal
  `withContext(context, record)`, which holds the context for that synchronous call, sampled flag
  included. With no request span the store still reads `activeSpanContext()`. Test:
  `metrics-plugin/test/integration/exemplars.test.ts`.
- **V14-36** — `telemetry-middleware.ts:212` marks `>= 400`, and `telemetry-service.ts:225` marks
  every throw. A server span is marked error from 500 up; a 4xx is left unset; below 400 it stays
  `ok`. A thrown error uses the status it is served with (`responder.statusFor`, else
  `fallbackErrorStatus`), the collector's rule at `http-collector.ts:172`; that status is also
  recorded as `http.status_code`, which a throw leaves out today. A thrown 4xx records no exception.
  `withSpan` itself is unchanged for other callers. Test: `telemetry-middleware.test.ts`, thrown and
  answered, both sides of 500.
- **V14-38** — nothing reads the export result. The trace and metric exporters are wrapped: one
  `warn` at the first failure, naming the endpoint's origin only, and one `info` once an export
  succeeds and none has failed for 60 seconds. Failures and successes that alternate therefore write
  one line, not hundreds. The exporter's own "concurrent export limit" failure is a second, separate
  state with its own text, which advises the batch processor with `simple`, and a larger
  `maxExportBatchSize` or fewer flushes at once with `batch`. The metric wrapper forwards
  `selectAggregation` and `selectAggregationTemporality`. A stop with the collector down still waits
  for the exporter's own 10-second timeout, for metrics up to twice; the README names
  `OTEL_EXPORTER_OTLP_TIMEOUT`, which shortens it. Test: `reporting-exporter.test.ts` (new) with an
  outage, a recovery and alternating results on a fake clock; `push-report.test.ts` (new).
- **V14-46** — five `status(404).send()` and one text 400 in `static-handler.ts:98-223`, and the 404
  of `static-files-service.ts:53`. All answer through `respondWithError`, as the kernel's own 404
  does. Test: `static-handler.test.ts` and the service's test.
- **V14-51** — `span-processor-factory.ts` passes the exporter only. A new option `batch` takes
  `maxQueueSize`, `maxExportBatchSize`, `scheduledDelayMillis` and `exportTimeoutMillis`: positive
  integers, the two times at most 2147483647, the batch no larger than the queue, and by default the
  smaller of 512 and the queue. A queue of more than 29 batches is refused at start: a flush sends
  all of them at once beside one that may be running, and the OTLP exporter drops what is past 30
  (probed with a healthy collector: 30 batches lose one, 29 none). It is refused at start without
  `spanProcessor: 'batch'`, and with `tracerProviderFactory`, which brings its own processors. The
  README also lists `tracerProviderFactory`. Test: `span-processor-factory.test.ts` and a real-SDK
  run.
- **V14-64** — `grpc-client.ts:298` resends only a `RefusedStream`. The client now records how each
  transport call ended: in `markTransport`, and for a client without interceptors, which does not
  install it, from its one call. When every transport call of an attempt failed without a
  connection, none is pending, and the attempt's own error is one of theirs, the attempt is resent
  like a `RefusedStream`: once, unary only, within the call's deadline, and the instance still
  counts a failure. "Without a connection" means a system error with `syscall` `connect` or
  `getaddrinfo` in the cause chain, or an `AggregateError` whose members all are, which is what a
  name with two addresses gives. An interceptor's own failed connection never counts, and an
  interceptor that answers with its own error keeps it, also with the refusal as its cause. One that
  runs a fallback and then rethrows the refusal itself cannot be told from none: the call is resent,
  and the README says to throw its own error. When no instance could be reached, the final error
  says that the service could not be connected to, not that it refused the call. A connection lost
  after it was made is not resent. Test: `call-outcome.test.ts`; `grpc-client-e2e.test.ts` with a
  closed port, a closed `localhost`, a second live instance, and three interceptors: one that fails
  to connect after the reply, one that calls a fallback service, one that throws its own error with
  the refusal as its cause. No handler runs twice.
- **V14-71** — `unwrapDeclaredResponse` answers `undefined` both for a wrapper that only documents
  and for a schema it cannot enforce, and `response-schemas.ts:149` lists both. The two are
  separated: a description or headers alone is skipped; a branded JSON Schema and a schema under
  `content` are still listed. Test: `response-schemas.test.ts`: "warns for a documentation-only
  wrapper without a schema" is inverted, a `content`-only row is added, and the three tests that
  list a description-only response (the cap, "does not refuse when nothing can parse", "warns per
  unenforceable status") use unenforceable schemas.
- **V14-75** — `application.ts:1478` answers 503 on a kept-alive connection. The Deno and Bun
  adapters gain `beginDrain`; from then on their HTTP/1.1 responses carry `Connection: close`,
  except an upgrade response. Node sets `shouldKeepAlive = false` on an HTTP/1.1 response; HTTP/2
  keeps its GOAWAY. Node and Bun close at once, and a client that is still sending would lose the
  503 (probed on both: 40 of 40 at 8 MiB). So a response over a declared body that was not read to
  its end keeps its connection. On Node that means not received in full; on Bun, not read through
  the request's own readers, so a body read through `raw.body` keeps it too. The kernel's own
  refusal, which carries `UNPROCESSED_HEADER`, is the exception, because no handler ran that could
  still use the body (an application that sets that reserved header itself says the same of its
  request): a `Content-Length` of at most 64 KiB is first read, for at most 250 ms, and the response
  closes the connection if that reached the end. Probed on both, 5 bytes to 8 MiB, buffered,
  streamed and split: every 503 arrives, a client that sends small `POST`s gets one connection per
  request, and one that never sends its body gets the 503 after 250 ms. Probed: Bun 1.4.5 closes the
  socket itself, Deno 2.9.6 sends the header and leaves closing to the client. Test:
  `drain-unprocessed-marker-node.test.ts` and `runtime-edges-bun-deno.test.ts`, reading raw bytes;
  during the drain a small JSON `POST` gets its 503 and a closed connection, a declared body that
  never comes gets its 503, a streamed 8 MiB `fetch` upload gets its own, and a handler admitted
  before the drain, whose response stream first reads `raw.body` when it is pulled
  (`highWaterMark: 0`), answers in full with a `Content-Length` of 10 and the second half sent after
  the handler returned, on both; `deno-http-adapter.test.ts:382` is inverted.
- **V14-88** — documentation, C2. The section says that each pool, unless given a `size`, takes the
  CPU count, and gives the example of modules that all have a size and sum to `maxWorkers`, with
  `defaultPoolSize` as the one-setting alternative. Checked by the docs-claims pass.
- **V14-175** — `openapi-generator.ts:2127` hands `binaryField` the description alone. The field's
  registry metadata is copied, all but the id, `type`, `format` and `contentMediaType`, so the field
  stays a binary string. Test: `form-fields.test.ts`, one row per annotation, those four included.
- **V13-61** — in one conversion Zod visits children before their parent, so a second use of an
  already counted schema counts its children again. While counting, the transformer tags each node,
  then walks the converted result from the root through its `$defs`, asks the hook once for every
  use, outermost first, and goes below a schema only at its first use on that side. An unnamed copy
  of a schema with an `id` is asked for once per conversion, as today, so that the copy does not
  take the component from the name. An anonymous schema is then a component when it is really used
  in two places, as the README says, however many routes use its parent: `Money`, used by `Order`
  and by its `Line`, is one. Over 6,000 random documents, anonymous components with a single
  reference fall from 3,783 to 1,535. A described copy still counts as a schema of its own, as
  today. Test: `component-naming.test.ts`: the row's case, the child outside before and after its
  parent in one response, `/order` with `/lines`, and a refined, a described and a narrowed copy of
  a named schema twice in one response and inside a recursive parent: the name stays.
- **V14-23** — no page answers `https://setu-ts.dev/errors` or a type below it. An index page and a
  page for each type the framework writes, from one data file: the eleven of
  `DATABASE_PROBLEM_TYPES`, `validation`, `not-acceptable`, `unsupported-api-version`, and, for the
  RFC 7807 format, the sixteen statuses of `STATUS_TITLES` and the 410 and 451 of the feature-flag
  guard. The index says what any other number means. Test: `test/problem-type-pages.test.ts` (new,
  root, so a package change runs it) collects the named types from the package sources and the
  numbers from the two status tables, and fails for one with no page; `about:blank` and types on
  other hosts are skipped. `website`'s own tests check that the pages build, and the comment in
  `check-links.mjs` is corrected.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none; every new interface member is optional.

**Changes for applications,** shipped in minor 0.15.0. Each gets one CHANGELOG line and the JSDoc
and README edits of its package; "step" means a short step in `docs/upgrading.md` too.

| Change                                                                                                 | From            | Step                              |
| ------------------------------------------------------------------------------------------------------ | --------------- | --------------------------------- |
| An export refuses a 1.x OpenTelemetry SDK; peers accept 1.30 to 3.x                                    | D1              | step: beside an existing Bigtable |
| A failed eviction no longer fails the call, nor rolls back an outer transaction                        | D3              | step                              |
| Documents with versioned routes name the version; under `media-type` their media types change          | D5              | step: regenerate clients          |
| gRPC caller faults log at `warn`; an aborted call writes at most one line                              | D6              | step: alerts                      |
| Bad, empty and repeated `Host` answer 400                                                              | D7              | step                              |
| Recursive schemas get valid references                                                                 | D8              | step: regenerate clients          |
| `hono-app` is gone as a service name                                                                   | D9              | step: dashboards                  |
| Bun refuses a message over the plugin's limit itself; `onClose` gets 1006                              | D12             | step                              |
| New log lines: gateway errors, export outages                                                          | V14-24, V14-38  | —                                 |
| A 4xx no longer marks a server span as an error or records its exception; a throw records its status   | V14-36          | step: trace alerts                |
| Static refusals carry the configured error body                                                        | V14-46          | —                                 |
| A gRPC call that never connected is resent once                                                        | V14-64          | —                                 |
| Connections close while draining, on every runtime                                                     | V14-75          | —                                 |
| Built-in HTTP metrics carry exemplars; Workers stay alive for exports                                  | V14-32, D4      | —                                 |
| Upload fields keep their annotations; the start warning skips description-only responses               | V14-175, V14-71 | —                                 |
| A schema is a component when it is really used twice; others are written inline, and some names change | V13-61          | step: regenerate clients          |

`PUBLIC_API.md` gets every symbol and option below, and the corrections of §2.

| Exported symbol                                                                                  | Kind             | Consumer / real code path that READS it                           |
| ------------------------------------------------------------------------------------------------ | ---------------- | ----------------------------------------------------------------- |
| `TELEMETRY_SPAN_KEY` (`common`, re-exported as today)                                            | const            | telemetry middleware writes it, metrics collector reads it        |
| `RouteVersionSelector` (`common`)                                                                | type             | `RouteInfo.versionSelector`, read by the document generator       |
| `BatchSpanProcessorConfig` (`telemetry-plugin`)                                                  | type             | the `batch` option, read by the span processor factory            |
| `RouteInfo.versionSelector`                                                                      | optional field   | kernel fills it, `openapi-plugin` document generator reads        |
| `ITelemetryService.serviceName`                                                                  | optional field   | metrics OTLP producer                                             |
| `IRequest.bodyStream`                                                                            | optional method  | the upload routes of both background-jobs examples                |
| `boundedBodyStream` (`common/body-stream`)                                                       | function         | the four `IRequest` implementers                                  |
| `BodyStreamOptions`, `asBodyReadFailure`, `bodyTakenError`, `isInProcessFormData` (same subpath) | type, functions  | the same implementers                                             |
| `isCounting` on the options of `ZodToOpenApi`                                                    | optional option  | the generator's counting pass, read by the transformer            |
| `RequestBodyTooLargeError`, `RequestBodyReadError` (`common`, re-exported by `runtime`)          | classes          | `boundedBodyStream` throws them; error handler reads their status |
| `x-setu-api-version`, `x-setu-accept` on the OpenAPI types                                       | optional members | written by the document generator, read by the client generator   |
| `IHttpAdapter.setUpgradeRouter` second parameter                                                 | optional param   | `websocket-plugin` passes it, the Bun adapter reads it            |

### 4.1 Options — every option names its consumer

| Option                                                                                                            | Consumer                | Behavior (per implementation)                                                                                            |
| ----------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `TelemetryPlugin({ batch })`: `maxQueueSize`, `maxExportBatchSize`, `scheduledDelayMillis`, `exportTimeoutMillis` | span processor factory  | passed to the batch processor; refused with `simple` or `tracerProviderFactory`, and for a queue of more than 29 batches |
| `deriveSecurity.headerParameter`                                                                                  | document generator      | adds the header; refused for any other scheme and for the names OpenAPI reserves                                         |
| `bodyStream({ maxBytes })`                                                                                        | runtime request mapping | the bound of that stream; Node, Deno, Bun, Workers, `inject`                                                             |

## 5. Implementation files

| File                                                                                                                                                                                                                                                                                     | Purpose                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `common/src/{http,plugin,runtime,index}.ts`, `services/telemetry.ts`, `telemetry-span-key.ts` (new)                                                                                                                                                                                      | the optional members and the moved key                     |
| `common/src/body-stream.ts`, `errors/request-body.ts` (new), `common/deno.json`, `scripts/node-manifests.ts` (`sourcePaths`), `test/deno-lane/lane.config.json`, `test/api-docs-generation.test.ts`, `test/fixtures/snippets/tsconfig.json`; the manifests and tsconfigs are regenerated | the bounded stream, its two errors and its subpath (§3.11) |
| `scripts/{node-dependency-ranges,node-manifests}.ts`, two manifests, `pnpm-lock.yaml`                                                                                                                                                                                                    | §3.1                                                       |
| `runtime/src/adapters/shared/host-header.ts` (new)                                                                                                                                                                                                                                       | the one `Host` check                                       |
| `runtime/src/adapters/{node,deno,bun}/*-http-adapter.ts`, `node/node-ws-upgrader.ts`                                                                                                                                                                                                     | `Host`, drain, message limit, trailers log                 |
| `runtime/src/adapters/bun/bun-ws-upgrader.ts`, `shared/websocket-ceiling.ts`                                                                                                                                                                                                             | §3.12                                                      |
| `runtime/src/adapters/shared/fetch-mapping.ts`                                                                                                                                                                                                                                           | `bodyStream`                                               |
| `kernel/src/application/{inject-body,dispatched-request}.ts`, `testing/src/mock-context.ts`                                                                                                                                                                                              | `bodyStream`                                               |
| `kernel/src/router/router.ts`, `application/response-schemas.ts`                                                                                                                                                                                                                         | version selector, start warning                            |
| `telemetry-plugin/src/exporters/reporting-exporter.ts` (new)                                                                                                                                                                                                                             | failure reporting and `waitUntil`                          |
| `telemetry-plugin/src/{middleware,services,tracing,plugin,interfaces}/*`                                                                                                                                                                                                                 | status, batch options, flush, service name                 |
| `metrics-plugin/src/export/{otlp-producer,push-report (new)}.ts`                                                                                                                                                                                                                         | service name, SDK refusal, reporting                       |
| `metrics-plugin/src/plugin/metrics-plugin.ts`, `collectors/http-collector.ts`, `services/exemplar-store.ts`                                                                                                                                                                              | order, exemplars                                           |
| `openapi-plugin/src/{transformers,generators,interfaces}/*`, `services/openapi-service.ts`, `plugin/openapi-plugin.ts`                                                                                                                                                                   | §3.5, §3.8, §3.10, V14-175, V13-61                         |
| `sdk/src/codegen/{openapi-codegen,openapi-types}.ts`                                                                                                                                                                                                                                     | marked header, `x-setu-accept`                             |
| `decorator-plugin/src/decorators/caching.ts`                                                                                                                                                                                                                                             | §3.3                                                       |
| `websocket-plugin/src/{services/websocket-service,connection/websocket-connection}.ts`                                                                                                                                                                                                   | V14-24                                                     |
| `websocket-plugin/src/plugin/websocket-plugin.ts`                                                                                                                                                                                                                                        | passes the limit of §3.12                                  |
| `grpc-plugin/src/transports/connect-router-builder.ts`, `client/{grpc-client,call-outcome}.ts`                                                                                                                                                                                           | §3.6, V14-64                                               |
| `static-plugin/src/handler/static-handler.ts`, `services/static-files-service.ts`                                                                                                                                                                                                        | V14-46                                                     |
| `apps/background-jobs`, `apps/background-jobs-decorators` upload routes                                                                                                                                                                                                                  | §3.11                                                      |
| `website/src/lib/problem-types.ts`, `src/pages/errors/{index,[type]}.astro` (new), `scripts/check-links.mjs`                                                                                                                                                                             | V14-23                                                     |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

Each test is written first and seen to fail. §3 names the assertions of each; new files are marked
there.

| Test file                                                                                                       | src covered                                       | Key assertions                                                                           |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `test/node-dependency-ranges.test.ts`, `test/unit/node-manifests.test.ts` (root)                                | the range table, the generator, both manifests    | each peer range admits 1.30, 2.x and 3.x, and refuses 4; every alias is one Deno accepts |
| `test/problem-type-pages.test.ts` (root)                                                                        | the website data file                             | every type the packages write has a page                                                 |
| `common/test/unit/body-stream.test.ts` (new), `runtime/test/unit/body-stream.test.ts`                           | `body-stream.ts`, `fetch-mapping.ts`              | the table of §3.11                                                                       |
| `kernel/test/unit/inject-body-stream.test.ts`, `testing/test/unit/mock-context.test.ts`                         | the two kernel requests, the double               | the same table                                                                           |
| `runtime/test/unit/host-header.test.ts`, `integration/host-rule.test.ts`                                        | `host-header.ts`, three adapters, upgrader        | the table of §3.7                                                                        |
| `runtime` `drain-unprocessed-marker-node`, `runtime-edges-bun-deno`, `deno-http-adapter` tests                  | three adapters                                    | `Connection: close` while draining; a handshake keeps its header                         |
| `runtime` `bun-ws-upgrader`, `runtime-edges` tests                                                              | `bun-ws-upgrader.ts`, `websocket-ceiling.ts`      | the passed limit, `0`, no false warning                                                  |
| `websocket-plugin/test/unit/websocket-plugin.test.ts`                                                           | `websocket-plugin.ts`                             | the option reaches `setUpgradeRouter`                                                    |
| `kernel` router, versioning and response-schema unit tests                                                      | `router.ts`, `response-schemas.ts`                | selector per strategy, none under `uri`; no warning without a schema                     |
| `telemetry-plugin/test/unit/{reporting-exporter,worker-flush}.test.ts`, `integration/worker-flush-real.test.ts` | `reporting-exporter.ts`, service, middleware      | one line per outage; each export held; no rejection escapes                              |
| `telemetry-plugin` tracer, middleware, factory tests                                                            | `tracer.ts`, middleware, factory, plugin          | §3.1, §3.9, V14-36, V14-51                                                               |
| `metrics-plugin/test/unit/{otlp-producer,push-report}.test.ts`                                                  | `otlp-producer.ts`, `push-report.ts`              | name order, 1.x refusal, one line per outage                                             |
| `metrics-plugin/test/integration/{exemplars,metrics-integration}.test.ts`                                       | collector, exemplar store, plugin                 | a built-in HTTP metric carries the request's trace id; both orders                       |
| `openapi-plugin` recursive, random-schema, version, form, naming and security tests                             | transformer, generators, service and plugin       | §3.5, §3.8, §3.10, V14-175, V13-61                                                       |
| `sdk` codegen tests, `sdk/test/integration/api-version-clients.test.ts`                                         | `openapi-codegen.ts`                              | both versions answered; an unmarked one-value header is an argument                      |
| `decorator-plugin/test/integration/caching.test.ts`                                                             | `caching.ts`                                      | the result returns, one `warn`; a bad key still rejects                                  |
| `websocket-plugin/test/{integration/gateway-events,unit/websocket-connection}.test.ts`                          | `websocket-service.ts`, `websocket-connection.ts` | one line; none when `onError` is set; a bad frame is `debug`                             |
| `grpc-plugin` logging, call-outcome and client tests                                                            | builder, client, `call-outcome.ts`                | §3.6, V14-64                                                                             |
| `static-plugin` handler and service tests                                                                       | `static-handler.ts`, `static-files-service.ts`    | configured error body on each refusal                                                    |

## 7. Verification gates

```bash
git branch --show-current   # feat/152c-http-observability-clients
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
setu-suite-queue timeout 3000 pnpm run ci:local   # shards one after another; deno-lane never beside tooling
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.1                    # manifests change
```

`website/` is a pnpm project of its own: `pnpm test` and `pnpm build` run inside it.

`--shard deno-lane` on its own runs every shard, so it is paired with `static`.

Docs-claims checks the edge cases of each changed sentence (empty, zero, missing, each runtime), not
only its usual case.

Then code-review and docs-claims, CodeRabbit once the maintainer agrees, `develop` merged in once,
and the security audit in a fresh context on the commit to merge.

### Security review

Trust boundaries touched, and what the audit has to prove, each with a positive control:

| Boundary                       | Threat                                                                  | Control                                                                                                                                                      | Obligation                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Host` and `:authority` (§3.7) | a crafted value changes the path or host that guards read               | one check before mapping, plain, upgrade and HTTP/2                                                                                                          | every value is refused or never shown to the application: none makes the path that guards read differ from the one that is routed, adds userinfo or answers 500 on any runtime; the 400 reflects nothing                                                                                                                                                     |
| Request body (§3.11)           | an unbounded or slow upload fills memory, or a refusal ends the process | the stream counts bytes and errors at the bound                                                                                                              | no byte past the bound reaches the application, on every implementer; the source is cancelled, or released for an in-process form body; the process survives both; a missing or false length changes nothing                                                                                                                                                 |
| WebSocket frames (§3.12)       | a large message is buffered before the check                            | the plugin's limit reaches `Bun.serve`                                                                                                                       | with the default, a message over 1 MiB is refused by Bun itself; only an explicit `0` lifts it                                                                                                                                                                                                                                                               |
| New log lines                  | headers, keys, frames or credentials in them                            | endpoint origin only; for a cache failure the error's name and code; a gateway or gRPC error is written as HTTP errors are, through the redacting serializer | the framework adds no header, key, body, frame, exporter credential or URL userinfo to any line; a client cannot cause an `error` line with a bad frame, or by leaving when the handler's error is the cancellation as §3.6 defines it                                                                                                                       |
| gRPC log level (§3.6)          | a real fault hidden as `warn`                                           | only the ten caller codes, and the cancellation of a call the client ended                                                                                   | an unknown error is still `error` with its stack, also after the client has left; so is a server code on a live call                                                                                                                                                                                                                                         |
| gRPC resend (V14-64)           | a call run twice                                                        | only when every transport call failed without a connection; unary, once                                                                                      | neither a reset after connecting, nor an interceptor's own failed connection, nor an interceptor's fallback call, nor a second transport call, nor one still pending causes a resend; the README names the one case an interceptor must avoid, rethrowing the refusal after a fallback                                                                       |
| Cache eviction (§3.3)          | stale data served after a permission change                             | documented; the warning names the method; `cache.delete()` in the method still fails the call                                                                | the README says that a failed eviction leaves the old value until it expires                                                                                                                                                                                                                                                                                 |
| Drain (V14-75)                 | a header removed, a handshake broken, the 503 lost                      | only `Connection` is set, during drain, never on an upgrade, nor on Node or Bun over a body that is still unread                                             | no other header changes; a client that reads while it sends gets the 503 (`@hono/node-server` ends an unread request after 500 ms); a declared body that never comes delays it by 250 ms at most, and does not hold the drain; the body of a request a handler answered is never read by the adapter, unless the application sets the reserved header itself |
| Workers flush (§3.4)           | a telemetry fault fails a request                                       | the promise never rejects; a throwing `waitUntil` is ignored                                                                                                 | with the collector down, every response is unchanged and nothing is uncaught                                                                                                                                                                                                                                                                                 |
| API-key header (§3.10)         | a key written into the document                                         | name only, never a value or an example                                                                                                                       | the document holds no key                                                                                                                                                                                                                                                                                                                                    |

## 8. Risks & mitigations

- Deno leaves closing the socket to the client → the test asserts the header there and the close on
  Bun.
- The tags of V13-61 could reach a document → the random test asserts that no tag key is in it.
- The random comparison finds a difference → the fix is narrowed, never the rule.
- A sibling letter edits `common` too → `develop` is merged in once, before the last review.
- `workerd` tests need a download in CI → the unit test proves the hand-over; the real run is
  guarded.

## 8a. Approved extras

Found in review, outside the 26 rows, and approved by the user on 2026-12-25 (option A of each):

- **A `@Subscription` handler keeps `this`.** `ingress-registration.ts` calls the handler on its
  definition. The other handlers in that file are bound by `methodOf` already.
- **An intersection keeps its fields in the document** when it or a part has an id, a description or
  a refinement: `params`, `query`, `headers` and upload bodies read them through
  `generators/object-fields.ts`, which merges by the rules Zod validates with. A field is required
  when any part requires it, and must satisfy every part that defines it. What cannot be merged is
  left out and reported, and the document never refuses what the route accepts because of it.
- **A gRPC attempt that may have run is not sent again.** When an interceptor made several requests
  for one unary call, a refused stream or a marked shutdown `503` on the last one sent the whole
  call again, although an earlier one had run. `TransportCalls` now counts all three unprocessed
  endings, and an attempt is sent again only when every request ended in one. An interceptor's own
  error is its answer, as it already was for a failed connection.

## 9. Out of scope

- The smoke register: no row closes until it is re-run on published `0.15.0` packages.
- Telemetry from inside pool workers: no row asks for it.
- Empty 404s in `react-router-plugin/src/assets/static-assets.ts`: the same pattern as V14-46, in a
  package no 152 letter owns; reported as a follow-up.
- A second Swagger login form for API keys beyond §3.10.

## 10. Decision record

The tables the decisions of §3 were taken from, as corrected by the plan review. Each: **recommended
option taken 2026-12-25 under the user's delegation**, and confirmed by the user the same day.

### The two High rows

**Decision D1 (V14-78):** how does a project with Bigtable install again? **Context:** Bigtable 6
brings OpenTelemetry 1.x. Our optional peers ask for 3.x
(`scripts/node-dependency-ranges.ts:47-64`), so npm refuses the install.

| Option              | What it does                                                                                                                                       | What frameworks do                                                                                                                                                                                     | Developer impact and way out                                                             | Cost and effect                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **A (recommended)** | Accept 1.30 up to 4 for `resources` and `sdk-metrics`, 2.x or 3.x for `sdk-trace`, and API 1.9 or 1.10; refuse a loaded 1.x SDK with a named error | [Sentry](https://github.com/getsentry/sentry-javascript/blob/develop/packages/opentelemetry/package.json) and [@vercel/otel](https://www.npmjs.com/package/@vercel/otel) also accept API 1.9 and later | Nobody has to act; exporting with 1.x is refused, and the error names 3.x                | Small; fixes both plugins with no CLI change, also beside Sentry 10, which brings 2.x |
| B                   | `setu add database` also installs the OpenTelemetry 3.x set                                                                                        | no analogue found                                                                                                                                                                                      | Every Bigtable project gets packages it may not use; adding Bigtable by hand still fails | Small, in M152d; fixes only the CLI path                                              |

**Why A:** it fixes the cause; the one install it leaves, a plugin added to a project that already
has Bigtable, has a one-line way out.

**Decision D2 (V14-87):** what does the telemetry preload do in pool workers? **Context:** pool
workers inherit `--import`, so each one registers a hook that nothing there uses. That costs 52.9 ms
per worker start, against 21.4 ms with no preload.

| Option              | What it does                                                                                               | What frameworks do                                                                                      | Developer impact and way out                                                               | Cost and effect                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| **A (recommended)** | The preload registers its hook only on the main thread, and only if the OpenTelemetry package is installed | [dd-trace](https://github.com/DataDog/dd-trace-js/blob/master/initialize.mjs) checks `isMainThread` too | Existing projects update one generated file; anyone who wants the hook in workers edits it | Small, template in M152d; 22.0 ms per start, and extra memory for 8 workers drops from 208 to 97 MB |
| B                   | The pool starts workers without the inherited Node flags                                                   | [Node](https://nodejs.org/api/worker_threads.html) inherits them by default                             | The app's own `--import` and other flags stop reaching workers                             | Small, in `runtime`; breaks a Node default                                                          |

**Why A:** it removes the cost without touching the app's own flags.

### Behaviour at run time

**Decision D3 (V14-54):** what does a saved write answer when its `@CacheEvict` fails? **Context:**
the write is stored, but the failed cache delete turns the call into a 503 (`caching.ts:341`). The
cache plugin's own delete after a commit only logs a warning.

| Option              | What it does                          | What frameworks do                                                                                                                                                                                                                                                                                   | Developer impact and way out                                                                         | Cost and effect                             |
| ------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **A (recommended)** | Return the result and log one warning | [Rails](https://github.com/rails/rails/blob/main/activesupport/lib/active_support/cache/redis_cache_store.rb) and [Symfony](https://github.com/symfony/symfony/blob/7.4/src/Symfony/Component/Cache/Traits/AbstractAdapterTrait.php) report it and return false                                      | Readers may see the old value until it expires; call `cache.delete()` in the method to get the error | Small; clients stop repeating a saved write |
| B                   | Keep failing the call                 | [Spring's default](https://github.com/spring-projects/spring-framework/blob/main/spring-context/src/main/java/org/springframework/cache/interceptor/SimpleCacheErrorHandler.java) rethrows; [Django](https://github.com/django/django/blob/main/django/core/cache/backends/redis.py) lets it through | The client sees a failure for a write that worked; catch it around the call                          | Documentation only; the row stays as it is  |

**Why A:** a 503 invites the client to repeat a write that already succeeded.

**Decision D4 (V14-114):** how does a span leave a Worker? **Context:** the Worker ends before the
export finishes. `waitUntil` is already available at `common/src/runtime.ts:726`.

| Option              | What it does                                                                    | What frameworks do                                                                                                                                               | Developer impact and way out                                                       | Cost and effect                                                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A (recommended)** | Hand each export, and a batch flush when an outermost span ends, to `waitUntil` | [Sentry for Cloudflare](https://github.com/getsentry/sentry-javascript/blob/develop/packages/cloudflare/src/wrapRequestHandlerWithInit.ts) does this per request | The app passes `waitUntil` to `RuntimePlugin`; without it, spans can still be lost | Medium; no added response time, also for queue deliveries, within [Cloudflare's 30 s](https://developers.cloudflare.com/workers/runtime-apis/context/) |
| B                   | Wait for the export before answering                                            | no analogue found                                                                                                                                                | Every response waits for the collector; the way out is to turn telemetry off       | Small; a slow collector slows the app                                                                                                                  |

**Why A:** it's the platform's own way to finish work after a response.

**Decision D6 (V14-28):** which gRPC failures log at `error`? **Context:** every failure logs at
`error` with a stack, even `NotFound`. Our HTTP rule is `warn` below 500 (`error-handler.ts:386`).

| Option              | What it does                                                                                                                                  | What frameworks do                                                                                                                                                                                                                                                                                                                         | Developer impact and way out                                                 | Cost and effect              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ---------------------------- |
| **A (recommended)** | Codes that map below HTTP 500, and the cancellation of a call the client ended, log at `warn` with no stack; the rest log at `error` with one | [grpc-dotnet](https://github.com/grpc/grpc-dotnet/blob/master/src/Grpc.AspNetCore.Server/Internal/GrpcServerLog.cs) logs a status answer at information and a crash at error, and lowers errors of a [cancelled call](https://github.com/grpc/grpc-dotnet/blob/master/src/Grpc.AspNetCore.Server/Internal/HttpContextServerCallContext.cs) | Alerts on `error` stop firing for caller mistakes; alert on the code instead | Small; same rule as HTTP     |
| B                   | Log only unknown errors                                                                                                                       | [NestJS](https://github.com/nestjs/nest/blob/master/packages/microservices/exceptions/base-rpc-exception-filter.ts) does this                                                                                                                                                                                                              | Refused calls leave no log line; the app logs them itself                    | Small; less to diagnose with |

**Why A:** one rule for both protocols.

**Decision D7 (V14-172, V14-173):** what do bad and empty `Host` headers answer? **Context:** on
Deno a crafted `Host` changes the request path; on Bun it answers 500. For an empty one, Node's
plain requests use the listen hostname, or answer 400 if there is none. Node upgrades answer 400,
Deno uses its listener's name and Bun answers 500.

| Option              | What it does                                                     | What frameworks do                                                                                                                                                                                  | Developer impact and way out                                                                                                          | Cost and effect                                   |
| ------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **A (recommended)** | One shared check on all three adapters; bad or empty answers 400 | [nginx](https://github.com/nginx/nginx/blob/master/src/http/ngx_http_request.c) answers 400 to both                                                                                                 | A client sending an empty `Host`, or a bad one beside an absolute-form target, now gets 400 from Node too; it must send the real name | Medium; one table tested on three runtimes        |
| B                   | Same check, but an empty `Host` uses the listen hostname         | [@hono/node-server](https://github.com/honojs/node-server/blob/main/src/request.ts) has such a fallback; [Go](https://github.com/golang/go/blob/master/src/net/http/server.go) accepts an empty one | No change on plain Node; the app may see a name the client never sent                                                                 | Medium; needs a rule for servers with no hostname |

**Why A:** [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112#section-3.2) allows an empty value only
when the address has no host, and an HTTP address always has one.

**Decision D9 (V14-35):** which service name do OTLP metrics carry? **Context:** with no name set,
metrics report the framework's old name, `hono-app` (`otlp-producer.ts:105`), even when telemetry
has a real one.

| Option              | What it does                                                                            | What frameworks do                                                                                                                                                                          | Developer impact and way out                                            | Cost and effect                            |
| ------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------ |
| **A (recommended)** | Use the option, then telemetry's name, then `OTEL_SERVICE_NAME`, then `unknown_service` | [OpenTelemetry](https://github.com/open-telemetry/semantic-conventions/blob/main/docs/resource/service.md) requires an `unknown_service` fallback, with the program's name when it is known | Dashboards filtering on `hono-app` change; set `serviceName` to keep it | Small; metrics and traces match by default |
| B                   | Require a name when exporting                                                           | no analogue found                                                                                                                                                                           | An app with no name fails to start; set the option                      | Small; stricter than OpenTelemetry         |

**Why A:** both signals agree with no setup.

**Decision D12 (V13-41):** how does Bun learn the WebSocket message limit? **Context:** the Bun
adapter fixes 16 MiB (`bun-ws-upgrader.ts:99`), so a higher or unlimited `maxMessageBytes` has no
effect.

| Option              | What it does                                                                            | What frameworks do                                                                                                                                         | Developer impact and way out                                     | Cost and effect                                          |
| ------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------- |
| **A (recommended)** | The plugin passes its limit to the adapter before it listens; `0` becomes Bun's maximum | [Bun](https://bun.sh/docs/runtime/http/websockets) and [ws](https://github.com/websockets/ws/blob/master/doc/ws.md) both take the limit as a server option | Large messages work; no app change                               | Small; our 1 MiB default then applies before Bun buffers |
| B                   | Raise the fixed number to Bun's maximum                                                 | no analogue found                                                                                                                                          | Large messages work, but Bun buffers any size before we check it | Tiny; opens a memory risk                                |

**Why A:** the limit still protects memory.

### API documents and clients

**Decision D5 (V14-7):** how does a generated client reach its own API version? **Context:** each
per-version document filters routes but never says how to select that version (`documents.ts:296`).

| Option              | What it does                                                                                                                                               | What frameworks do                                                                                                                                                                                                | Developer impact and way out                                                                                                                      | Cost and effect                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **A (recommended)** | Header versioning: a required header with one allowed value, sent by our client by itself. Media-type versioning: `application/json;v=2`, sent as `Accept` | [ASP.NET API Versioning](https://github.com/dotnet/aspnet-api-versioning/blob/main/src/AspNetCore/WebApi/src/Asp.Versioning.Mvc.ApiExplorer/ApiVersionParameterDescriptionContext.cs) describes both the same way | Regenerate clients; no new argument to pass. A 204 under media-type versioning can only be selected by our client; elsewhere set `Accept` by hand | Medium, across `common`, `kernel`, `openapi-plugin` and `sdk`; other generators see it too |
| B                   | A private field in the document that only our client reads                                                                                                 | no analogue found                                                                                                                                                                                                 | Other generators still can't reach a version; set the header by hand                                                                              | Smaller; helps only our client                                                             |

**Why A:** the document itself becomes correct.

**Decision D8 (V14-174):** how is a schema that refers to itself written? **Context:** the
self-reference `#` is rewritten only at the top level (`zod-to-openapi.ts` `#adaptDocument`), so
nested copies keep it and generated clients don't compile. The plan review reversed this decision:
the first version recommended B.

| Option              | What it does                               | What frameworks do                                                                                                | Developer impact and way out                                                                                         | Cost and effect                                                                                           |
| ------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **A (recommended)** | Only rewrite the reference, everywhere     | no analogue found                                                                                                 | Affected clients are regenerated and compile; a twin type `Cat2` can appear, only in documents that are broken today | Small; 66 of 260 test documents repaired, none of the 194 correct ones changed                            |
| B                   | Rewrite it and reuse the schema's own name | [Pydantic](https://github.com/pydantic/pydantic/blob/main/pydantic/json_schema.py) points to one named definition | One type, `Cat`; types are renamed in documents that are correct today, so those clients change too                  | Medium; 78 of 194 correct documents change, and 10 with an exclusive union break unless they are left out |

**Why A:** it repairs every broken document and touches no other.

**Decision D10 (V13-63):** how can Swagger show an editable API-key header? **Context:** the header
name is already in the document's security scheme, so the Authorize button works, but there's no
field on each operation.

| Option              | What it does                                                                                      | What frameworks do                                                                                                                                                  | Developer impact and way out                                                                           | Cost and effect                                         |
| ------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| **A (recommended)** | An opt-in, `deriveSecurity: { scheme, headerParameter: true }`, plus a section in the auth README | [Swashbuckle](https://github.com/domaindrivendev/Swashbuckle.AspNetCore/blob/master/docs/configure-and-customize-swaggergen.md) lets apps add this through a filter | Nothing changes unless switched on; refused for a header name OpenAPI ignores, such as `Authorization` | Small; the README section ships here, agreed with M152a |
| B                   | Only document the Authorize button                                                                | [FastAPI](https://github.com/fastapi/fastapi/blob/master/fastapi/openapi/utils.py) keeps keys out of the parameters                                                 | No field per operation; declare the header on each route by hand                                       | Tiny; closes half the row                               |

**Why A:** it gives the field the row asks for and keeps the standard default.

**Decision D11 (V13-320):** how does a route stream a large upload safely? **Context:** buffered
reads stop at `maxBodyBytes`, but `raw.body` has no limit, so two of our examples each wrote their
own.

| Option              | What it does                                                                | What frameworks do                                                                                                                                            | Developer impact and way out                                                           | Cost and effect                                                                     |
| ------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **A (recommended)** | Add `request.bodyStream({ maxBytes })`, which fails with 413 past the limit | [ASP.NET's Kestrel](https://github.com/dotnet/aspnetcore/blob/main/src/Servers/Kestrel/Core/src/Internal/Http/MessageBody.cs) limits the streamed read itself | New and optional; `raw.body` stays as it is                                            | Medium, on every runtime and in `inject()`; both examples drop their own limit code |
| B                   | Put the limit on `raw.body` itself                                          | Kestrel, as above                                                                                                                                             | Uploads that stream past the limit today break; raise the server limit for every route | Medium; `raw` is no longer the untouched request                                    |

**Why A:** a route can choose its own limit without breaking existing uploads.
