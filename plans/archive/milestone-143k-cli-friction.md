# Milestone 143k — Prompts, Devtool, Briefs, Client and Build (`@setu-ts/cli`, `@setu-ts/sdk`, `@setu-ts/telemetry-plugin`)

> **Status:** Planning — revised after plan review 1 (`m143k-plan-review-1.md`); the maintainer
> approved D1–D13 as recommended on 2026-12-12. Branch: `feat/m143k-cli-friction`, cut from
> `origin/develop` at `55df8561f`. `develop` and `main` are protected — all work (implementation +
> fixes) stays on this one branch until it merges via a single merge request. Lane: CLI (after
> M143f). Ships in `0.14.0`.

**Dependencies on other lanes, stated first.**

- **`packages/cli` waits for M143f.** M143f (`feat/m143f-generate-output`) holds `packages/cli` and
  is in its merge gate. Maintainer choice A (2026-12-12): this plan and the pieces outside
  `packages/cli` (§3.1–§3.6) proceed now; every `packages/cli` change starts only after M143f has
  merged to `develop` and `origin/develop` is merged into this branch. The CLI line numbers in §1
  are from `develop` at `55df8561f` and are re-read after that merge; V13-169's bare-`generate` exit
  is in M143f's `generate` area, so §3.12 is re-checked against M143f's code before it is built.
- **M149 and decorator ergonomics (!30) run in parallel** and touch `common`, `decorator-plugin`,
  `queue-plugin`, `messaging-plugin` and `storage-plugin`. This letter edits none of them except one
  additive, optional member on `ISpan` in `packages/common/src/services/telemetry.ts` (§3.6, D6,
  approved 2026-12-12). It also edits `packages/validation-plugin/src/zod/form-json.ts` (§3.3,
  approved), which neither M149 nor !30 touches. **Overlap with M149 (checked 2026-12-12 with
  `git diff origin/develop...feat/m149-background-work`):** M149 adds `SpanOptions.links` to the
  same `common/src/services/telemetry.ts`, threads `links` through `TelemetryService.startSpan` in
  `telemetry-plugin/src/services/telemetry-service.ts` and `tracing/tracer.ts`, and extends
  `test/unit/telemetry-service.test.ts`. §3.6 touches other hunks (`ISpan`, `OtelSpan`, `NoopSpan`,
  the middleware); whichever branch merges second merges `origin/develop` and re-runs the
  telemetry-plugin suite. !30 touches none of these files.
- **Halves handed over.** From M143l (`m143k-handover-from-m143l.md`, M143l plan row X2, D12, D20):
  binary responses in the generated client, the `x-setu-idempotency-key` extension, and a multipart
  JSON part sent as a typed `Blob`; M143k also removes the openapi-plugin README sentence that says
  `setu client` refuses such a document (`packages/openapi-plugin/README.md:419-420`). From M143s:
  the telemetry half of V13-289 (span names by the matched route template).

## 0. Objective & scope

A refusal names what is wrong and where. A non-interactive run never prompts, and a cancelled prompt
says it was cancelled. The agent brief matches the template it describes, `setu check` reports a
stale brief, and `setu agents --check` fails only on a real difference. `setu client` and
`setu build` errors name the method, path or source file. A generated client accepts the SDK's
idempotency option, returns binary bodies as `Blob`s and sends a JSON part of a multipart body as
JSON. The SDK realtime and SSE clients keep reconnecting after healthy sessions and do not drop
binary frames. Server spans are named by the route template, not the raw path.

- **In scope:** V13-122, V12-125, V13-32 (SDK half), V13-33, V13-57, V13-127, V13-169, V13-173,
  V13-174, V13-175, V13-177, V13-189, V13-190, V13-302, V13-307; the M143l hand-over halves (X2,
  D20); the V13-289 telemetry half.
- **NOT this milestone:** the OpenAPI half of V13-32 (shipped by M143l, `x-setu-idempotency-key` in
  `packages/openapi-plugin/src/generators/openapi-generator.ts:1749`); the kernel half of V13-289
  (`ctx.route`, shipped by M143s); V13-310 (heartbeat frames reaching `onMessage`, owned by M143u);
  sending binary frames from the SDK realtime client (§9); closing the rows, which is the
  milestone-wide `0.14.0` published re-run.

### 0.0 Upgrade steps (F18)

`docs/upgrading.md` gets one step for each: regenerate clients (the key header is no longer an
`opts` field; pass `request.idempotencyKey` or rely on `ClientOptions.idempotency`); a non-JSON 2xx
body is now a `Blob`; span names and `http.route` use the route template; binary frames go to
`onBinary` or `onError`; `maxAttempts` counts consecutive failed or short-lived connections; `CI`
suppresses prompts; `setu check` warns on a stale brief.

### 0.1 Measured on this branch (2026-12-12, source at `55df8561f`)

- **V13-32:** a document whose `idempotent()` route declares the derived header generates
  `IdempotencyKey: string` as a required `opts` field (`openapi-codegen.ts:1028`, `:1074`); the
  README call `api.op({ body }, { idempotencyKey })` fails `tsc`, and passing both throws
  `must not set both` (`http-client.ts:403-406`).
- **V13-302:** `#attempts` (`realtime-client.ts:35`) and the SSE loop's `attempts`
  (`sse-client.ts:58`) never reset on a successful open; gap-hunt probe R-D4: `maxAttempts: 3`,
  every open succeeds → four sockets then stop, delays `[100, 200, 400]`.
- **V13-307:** `#onMessage` returns early on `typeof event.data !== 'string'`
  (`realtime-client.ts:97`); gap-hunt probe N-D9: text, binary, text → two text frames delivered,
  `onError` never called.
- **V13-289 (telemetry half):** still open. `telemetry-middleware.ts:46` names the span
  `${method} ${request.path}` and `:62` sets `http.route` to the raw path. `ctx.route`
  (`common/src/http.ts:440-444`) is set by the kernel inside route dispatch
  (`kernel/src/application/application.ts:1836`), which runs inside `next()`, so it is readable only
  after `await next()`. `ISpan` (`common/src/services/telemetry.ts:106-151`) has no rename method.

## 1. Contracts verified from SOURCE (not names)

| Reference                                      | Source (file:line)                                                                                                                                  | Verified surface / fact                                                                                                                                                                                 |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ClientRequest`                                | `packages/sdk/src/http/contracts.ts:41-72`                                                                                                          | `method`, `path`, `query?`, `headers?`, `json?`, `multipart?: object`, `idempotencyKey?`, `signal?`; nothing selects how a body is read                                                                 |
| `OperationRequestOptions`                      | `packages/sdk/src/http/contracts.ts:79-88`                                                                                                          | `idempotencyKey?`, `signal?`; generated code forwards only these (`openapi-codegen.ts:1507-1509`)                                                                                                       |
| `ClientResponse.data`                          | `packages/sdk/src/http/contracts.ts:96-105`; `http-client.ts:334-347`                                                                               | Parsed only when `Content-Type` is JSON; any other 2xx body leaves `data: undefined`                                                                                                                    |
| Client idempotency                             | `packages/sdk/src/http/idempotency-key.ts:18-25, 45-67`; `http-client.ts:232-260, 403-406`                                                          | Default header `Idempotency-Key`, default methods `POST`/`PATCH`; caller key wins; a key is generated only when `ClientOptions.idempotency` is set and the method is in `methods`; key + header → throw |
| `x-setu-idempotency-key`                       | `packages/openapi-plugin/src/generators/openapi-generator.ts:328-335, 1737-1750`                                                                    | Set to `true` on the derived key header parameter; `name` is the route's `keyHeader` (any header name), `required` unchanged                                                                            |
| `SdkOpenApiParameter`, `SdkOpenApiMediaType`   | `packages/sdk/src/codegen/openapi-types.ts:95-101, 123-125`                                                                                         | No vendor extension field; the media type has `schema?` only (no `encoding`)                                                                                                                            |
| Codegen header params                          | `packages/sdk/src/codegen/openapi-codegen.ts:582-599, 1028, 1074, 1481-1495`                                                                        | Every header parameter becomes an `opts` field, required when the document says so, written into `headers`                                                                                              |
| Codegen success type                           | `packages/sdk/src/codegen/openapi-codegen.ts:1102-1137`                                                                                             | Only `application/json` content is typed; any other 2xx media type renders `void`                                                                                                                       |
| Multipart field refusal                        | `packages/sdk/src/codegen/openapi-codegen.ts:676-695`                                                                                               | An object, null, or array-of-object/array/null field throws `OpenApiCodegenError` "is not a flat form value"                                                                                            |
| `encodeMultipart`                              | `packages/sdk/src/http/multipart.ts:12-33`                                                                                                          | Appends `Blob`, string, number, boolean, bigint; throws `TypeError` naming the field otherwise                                                                                                          |
| `OpenApiCodegenError`                          | `packages/sdk/src/errors.ts:59-69`                                                                                                                  | `path: string \| undefined`, `method: string \| undefined`                                                                                                                                              |
| `IWebSocketTransport`, `RealtimeClientOptions` | `packages/sdk/src/realtime/websocket-contracts.ts:9-24, 46-71`                                                                                      | `onmessage(event: MessageEvent)`; options have `parse?(data: string)`, `onMessage`, `onError?`; no binary callback                                                                                      |
| `IClientTiming`                                | `packages/sdk/src/http/contracts.ts:154-160`                                                                                                        | `now()` monotonic, `sleep(ms, signal?)`                                                                                                                                                                 |
| `websocket-plugin` sends binary                | `packages/websocket-plugin/src/connection/websocket-connection.ts:103`                                                                              | `send(data: string \| Uint8Array)`: a Setu server can send binary frames to the SDK client                                                                                                              |
| `ISpan`                                        | `packages/common/src/services/telemetry.ts:106-151`                                                                                                 | `setAttribute`, `setAttributes`, `setStatus`, `recordException`, `end`, `spanContext`; no `updateName`                                                                                                  |
| `IRequestContext.route`                        | `packages/common/src/http.ts:440-444`; `kernel/src/application/application.ts:1583-1588, 1836`                                                      | `readonly route?: string` (`@since 0.14.0`); set at route dispatch, the terminal of the global pipeline                                                                                                 |
| `OtelSpan`, `NoopSpan`                         | `packages/telemetry-plugin/src/services/telemetry-service.ts:75, 223`                                                                               | The plugin's two `ISpan` implementations; `OtelSpan` wraps an OTel API span, which has `updateName(name)`                                                                                               |
| `setu client` error path                       | `packages/cli/src/client/generate.ts:99-108`; `commands/client.ts:201-204`                                                                          | The codegen error is rethrown unchanged; the command prints `cause.message` only                                                                                                                        |
| `setu build` task discovery                    | `packages/cli/src/build/task-entries.ts:177-235, 297-325`; `commands/build.ts:187-250`                                                              | A missing task target is still added as an entry; esbuild then reports it with `location: null`, printed as `:: Could not resolve …`                                                                    |
| Brief comparison                               | `packages/cli/src/commands/agents.ts:155-206`; `agents/brief-file.ts:25-31`; `agents/render.ts:26-27`                                               | Whole-section comparison after whitespace folding; the heading embeds `VERSION`                                                                                                                         |
| `setu check` per project                       | `packages/cli/src/commands/check.ts:151-183`; `commands/build.ts:176`                                                                               | Runs plugin detection, diagnosis, silencing and rendering; never reads `AGENTS.md`; `setu build` runs `setu check` first                                                                                |
| devtool `dev` script refusal                   | `packages/cli/src/devtool/npm-manifest.ts:12-14, 92-97`; `commands/devtool.ts:162-169`; `commands/new.ts:613-621`                                   | Any `dev` value not byte-equal to the one recomputed now is "a script you wrote"; `new` and `devtool enable` compute the env-file flag differently                                                      |
| Interactivity                                  | `packages/cli/src/main.ts:92-100, 160`; `prompt.ts:107`                                                                                             | Prompts whenever stdin is a TTY; `CI` is never read                                                                                                                                                     |
| Cancelled prompts                              | `packages/cli/src/commands/new.ts:717-720`; `commands/add.ts:3726-3727`                                                                             | `new` prints `Cancelled; nothing was written.`; `add` returns 130 silently                                                                                                                              |
| Interactive `new` ordering                     | `packages/cli/src/commands/new.ts:713-778, 524-565, 841-900`                                                                                        | All questions are asked before the runtime, name, template, overlay and target checks                                                                                                                   |
| Logger and broker questions                    | `packages/cli/src/commands/new-interactive.ts:188-240`; `workspace/transport.ts:346, 382, 410, 457, 506, 554`                                       | Workers asks `Logger?` with one choice; standalone broker labels read "shared by every member"                                                                                                          |
| Brief rules                                    | `packages/cli/src/agents/rules.ts:127-137`                                                                                                          | Full-stack rules say "Guard actions with `pagePolicies` … not path middleware" and "No module-level caches"                                                                                             |
| Generated stores                               | `packages/cli/src/schematics/module-full-stack.ts:77-91`; `templates/full-stack-module-files.ts:49-58`; `templates/full-stack-app-files.ts:392-438` | The module service keeps a module-level `Map`; the template pages guard with React Router route middleware `requireUser`                                                                                |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                           | Resolution (picked side)                          | Doc deliverable (same PR)                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| C1  | `packages/sdk/README.md` shows `api.op({ body }, { idempotencyKey })`, which does not type-check for a keyed route | The README is right; the generator changes (§3.1) | README example kept and type-checked by its fence; PUBLIC_API.md `OperationRequestOptions` paragraph updated                   |
| C2  | `RealtimeReconnectOptions.maxAttempts` JSDoc says "after close"; the code counts every reconnect over the lifetime | The JSDoc is right; the code changes (§3.4)       | `websocket-contracts.ts`, `sse-contracts.ts` JSDoc sharpened to "consecutive failed or short-lived connections"; PUBLIC_API.md |
| C3  | `packages/openapi-plugin/README.md:419-420` says `setu client` refuses a file field beside a `formJson()` field    | The SDK changes (§3.3); the sentence goes         | Sentence removed; replaced by one line on how the client sends the JSON part                                                   |
| C4  | Full-stack brief rules contradict the template (V13-189, V13-190)                                                  | The template is right; the brief changes (§3.14)  | `rules.ts` texts; `docs/pages.md` if it repeats the rule (checked at implementation)                                           |

## 3. Design decisions

Each decision below carries its comparison table in the decision message to the maintainer
(`m143k-decisions-1.md` in the session notes folder); this section records the chosen design. Plan
review 1 (`m143k-plan-review-1.md`, 2 High, 10 Medium, 7 Low) is folded in; each fix names its
finding (F1–F19).

### 3.1 The generated client supplies the idempotency key (V13-32, D1)

- **Decision:** a header parameter with `x-setu-idempotency-key: true` **and** `required: true` is
  not an `opts` field. The generated method passes `idempotencyHeader: '<wire name>'` to
  `client.request`. A new optional `ClientRequest.idempotencyHeader?: string` means "the server
  requires a key under this header": the client sends, in this order, the caller's `idempotencyKey`;
  else the value of that header in the request's own `req.headers` (validated; never the client's
  static `ClientOptions.headers`, F3); else a key from `ClientOptions.idempotency.generateKey`; else
  one from the default generator — for every method, whether or not `ClientOptions.idempotency` is
  configured or lists the method. Exactly one key header is sent: when `ClientOptions.idempotency`
  names a different header, the request's header is used and the configured one is not added (F3). A
  static `ClientOptions.headers` entry under the request's header name is removed for that request
  and never used as the key (F3). Without `crypto.getRandomValues` and with no caller key, the
  request throws the existing `CRYPTO_UNAVAILABLE` message before any network call.
- **Generation-time rules (F4):** a marked header with `required: false` stays an ordinary optional
  `opts` field (the server does not require it); two marked headers on one operation, or a marked
  header whose name is not an HTTP token, throw `OpenApiCodegenError` with the method and path.
  `SdkOpenApiParameter` gains `'x-setu-idempotency-key'?: boolean`. At run time an
  `idempotencyHeader` that is not an HTTP token throws `RangeError` (a hand-written call).
- **Why:** the server requires the key, so the client is what must supply it; the document keeps
  `required: true`. One argument (`request.idempotencyKey`) instead of two that conflict. Stripe's
  SDK and Fern's generated SDKs mint a key unless the caller supplies one.
- **Test home:** `openapi-codegen.test.ts` (no `opts` field; `idempotencyHeader` emitted; optional
  marked header kept as a field; two marked headers and a bad name refused; a `tsc` check that
  `api.op({ body }, { idempotencyKey })` and `api.op({ body })` both compile); `http-client.test.ts`
  (each key source and its precedence, a static default header not used, one header sent when the
  configured name differs, a method outside `methods`, crypto missing, a bad `idempotencyHeader`);
  `generated-client.test.ts` (end to end against a fake fetch; one key reused across a retry).

### 3.2 Binary success responses are returned as `Blob` (X2, D2)

- **Decision:** in the generator, a 2xx media type is classified once: JSON (`application/json` or
  any `+json` suffix, F6) renders its schema; `text/event-stream` keeps today's rendering (`void`)
  and is never read as a `Blob` (F5); `*/*` renders `unknown` (F6); any other media type renders
  `globalThis.Blob`. Several media types on one status give the union. A new optional
  `ClientRequest.binaryResponse?: boolean`: when `true`, a 2xx body whose `Content-Type` is not JSON
  and not `text/event-stream` is read with `response.blob()` and returned as `data`; JSON is still
  parsed. `data` stays `undefined` for `204`, `205`, a `HEAD` request and a `Content-Length: 0`
  response (F6). A failed `blob()` read is marked executed like a failed JSON parse (F6). The
  generator sets the flag on exactly the operations whose 2xx responses list a `Blob` arm. `text/*`
  other than event streams is a `Blob` too (one rule).
- **Why:** today such a body is `data: undefined` and typed `void`. orval and hey-api read
  `application/*`, `image/*` and similar as `Blob`; openapi-fetch exposes `parseAs: 'blob'`. An
  opt-in field keeps every existing hand-written `request()` call unchanged; an event stream never
  ends, so reading it whole would never resolve (the MCP document lists one,
  `mcp-plugin/src/plugin/document.ts:80-83`).
- **Test home:** `http-client.test.ts` (Blob for octet-stream and `text/plain`, JSON still parsed,
  `204`/`205`/`HEAD`/empty undefined, event stream not read, failed read marked executed, flag
  absent unchanged); `openapi-codegen.test.ts` (types incl. `+json`, `*/*`, event stream, and the
  emitted flag); `generated-client.test.ts` (end to end).

### 3.3 A JSON part of a multipart body is sent as a typed `Blob` (M143l D20, D3)

- **Decision:** `SdkOpenApiMediaType` gains
  `encoding?: Readonly<Record<string, { readonly contentType?: string }>>`. A top-level multipart
  field whose encoding content type is JSON (`application/json` or `+json`) **and whose schema is
  not a binary string** (`format: 'binary'`, or an array of them, F2) is accepted whatever its
  schema; the generated method replaces a present, non-`Blob` value with
  `new Blob([JSON.stringify(value)], { type: '<contentType>' })` (the content type written through
  the generator's single-quote escaping; for a comma-joined `contentType` list the first JSON entry
  is used). A `Blob` value is sent as given (F2). A field without a JSON encoding keeps today's
  rules.
- **Server half (F1, out-of-lane `validation-plugin`):** `FormData.append(name, blob)` gives the
  part `filename="blob"`, and Setu's parser turns any part with a filename into a `FormFile`
  (`common/src/form/form-body.ts:266-273`). `formJson` therefore also accepts a `FormFile` whose
  MIME essence is JSON: its bytes (`FormFile.data`, synchronous) are decoded as UTF-8 and parsed
  like a string part; a `FormFile` of any other type is a single `custom` issue ("Expected a JSON
  value"). `validation-plugin` is outside the packages of M149 and !30.
- **Why:** M143l D20 (accepted 2026-11-28); openapi-generator's typescript-fetch and
  typescript-axios templates send a non-primitive part this way, and orval does it exactly when the
  encoding says JSON. Done in generated code, so `encodeMultipart` and `ClientRequest.multipart` are
  unchanged.
- **Test home:** `codegen-form-bodies.test.ts` (accepted; emitted wrapper; optional field omitted; a
  JSON-only `formFile` field not wrapped; a non-JSON object field still refused);
  `validation-plugin` `form-json.test.ts` (JSON `FormFile` parsed; other `FormFile` refused);
  `generated-client.test.ts` plus one round trip against a real Setu route with `formFile()` and
  `formJson()` fields (F1).

### 3.4 Reconnect budgets count consecutive failures (V13-302, D4)

- **Decision:** a connection that stayed open for at least `STABLE_CONNECTION_MS = 5_000` (internal
  constant, measured with `IClientTiming.now()`) resets the attempt counter and the backoff delay
  when it closes; a shorter-lived connection counts as a failed attempt (F7). Realtime: open time
  runs from `onopen` of the current socket to its `onclose`. SSE: from the accepted response to the
  end of `#consume` (a clean end or an error); after the reset the next delay is the server's
  `retry:` value when one was received, else the configured base (F8). `maxAttempts` therefore caps
  consecutive failed or short-lived connections.
- **Why:** the JSDoc says "after close"; reconnecting-websocket and partysocket reset their counter
  only after `minUptime` (5 s by default in partysocket), so a server that accepts and closes at
  once (`websocket-service.ts:990` closes a refused socket with `1011`) still exhausts the budget,
  while every healthy session starts a fresh one.
- **Test home:** `realtime-client.test.ts`, `sse-client.test.ts` (healthy 5 s sessions keep
  reconnecting at the base delay; open-then-close at once exhausts `maxAttempts`; server `retry:`
  kept after a reset; the existing exhaustion tests unchanged).

### 3.5 Binary frames reach the application (V13-307, D5)

- **Decision:** `RealtimeClientOptions` gains `onBinary?: (data: ArrayBuffer) => void`.
  `IWebSocketTransport` gains an optional `binaryType?: string`; the client sets it to
  `'arraybuffer'` on every socket it creates (Bun defaults to `nodebuffer`, Node and Deno to `blob`,
  F9). A non-string frame is passed to `onBinary` as an `ArrayBuffer`; one that still arrives as a
  `Blob` (a transport without `binaryType`) is read with `arrayBuffer()` first, keeping frame order
  for text frames that follow. Without `onBinary`, the frame is reported through `onError` as an
  `Error` naming the cause
  (`Realtime client received a binary frame and no onBinary handler is set.`), never dropped
  silently. Text frames are unchanged.
- **Why:** a Setu server can send binary (`websocket-plugin` `send(Uint8Array)`);
  reconnecting-websocket and partysocket pass the native event through. A separate callback keeps
  `onMessage`'s parsed `TIncoming` type honest; one buffer type on every runtime keeps it portable.
- **Test home:** `realtime-client.test.ts` (ArrayBuffer and Blob frames delivered in order,
  `binaryType` set, no handler → one `onError`); `realtime-client-socket.test.ts` (a real socket
  sending binary).

### 3.6 Server spans are named by the route template (V13-289 telemetry half, D6)

- **Decision:** `ISpan` gains an optional `updateName?(name: string): this` (additive, out-of-lane
  `common`, needs the maintainer's agreement); the plugin's internal `SpanHandle` gains the same
  optional member (F16). `OtelSpan` delegates to the OTel span's `updateName` when the wrapped span
  has one; `NoopSpan` returns itself. `telemetryMiddleware` starts the span as `${method}` and, in a
  `finally` around `next()` (so the throw path runs it before `withSpan` ends the span), when
  `ctx.route` is defined sets `http.route` to it and renames the span `${method} ${route}`. With no
  matched route (a 404), `http.route` is not set and the name stays `${method}`.
- **Why:** OpenTelemetry HTTP semantic conventions name a server span `{method} {http.route}`, fall
  back to `{method}`, and say instrumentation must not default to the URI path; `@hono/otel` and
  `@opentelemetry/instrumentation-http` rename the span with `updateName` once the route is known.
- **Test home:** `telemetry-middleware.test.ts` (the existing `http.route = '/items/1'` assertion
  flips; a context whose `route` is set during `next()`; the 404 and throw paths; a span without
  `updateName` keeps `${method}`); `telemetry-service.test.ts` (`OtelSpan.updateName` delegates,
  `NoopSpan` returns itself).

### 3.7 `setu client` refusals name the operation (V13-33)

- **Decision:** `client/generate.ts` rethrows an `OpenApiCodegenError` that carries `method` and
  `path` as `<METHOD> <path>: <message>`. The SDK's own messages that embed the path today (missing
  `operationId`, duplicate operation, path template) stop embedding it, so the prefix is the one
  place the operation is named (F17); the command prints the result through `escapeName`.
- **Test home:** `client-command.test.ts` (a real `OpenApiCodegenError` with both fields; a control
  character in the path escaped); `openapi-codegen.test.ts` (the reworded messages).

### 3.8 `setu build` names the file holding a missing task reference, and why (V13-57)

- **Decision:** `discoverTasks` checks that each referenced task target exists. When it does not, it
  refuses before esbuild runs with `<file>:<line>: the worker task <target> does not exist`; when
  `<file>` is inside the React Router server build (`build/server/`), the message adds that the
  reference was copied into the server bundle, where its relative URL no longer points at the task,
  and that the page should import the service through a module that does not carry the task
  reference (F14). `build.ts` drops the empty `file:line:` prefix when esbuild reports no location.
- **Test home:** `build-task-entries.test.ts`, `build-command.test.ts`.

### 3.9 `setu check` reports a stale agent brief (V12-125, D7)

- **Decision:** the staleness computation in `commands/agents.ts:155-206` moves into one internal
  function (`agents/staleness.ts`) used by both `setu agents --check` and `setu check`; it renders a
  workspace member's brief with the member flag and checks the workspace root's brief from the root,
  exactly as `setu agents` does (F11). `setu check` runs it only when `AGENTS.md` holds the brief
  markers and reports each stale brief as a **warning** finding with a stable id (the next free
  `setu.W…` id after M143f, in `diagnostics/ids.ts` and the id lists of `docs/cli.md` and the CLI
  README, F12); `setu check --strict` makes it an error, as for every warning.
- **Why:** a warning ends "check ignores a stale brief" without failing every image build after a
  CLI upgrade (`compose.ts:298` runs `setu check` in the image's check stage, F12); a project that
  wants the gate passes `--strict`.
- **Test home:** `agents/staleness.test.ts` (new), `check-command.test.ts`, `check-e2e.test.ts`,
  `agents/check-mode.test.ts`.

### 3.10 A version stamp alone is not a stale brief (V13-127, D8)

- **Decision:** the staleness function (§3.9) compares with the `# Setu-TS <version> — agent brief`
  heading line replaced by a fixed token; `normalizeBrief` and `spliceBrief` are unchanged, so
  `setu agents` (write mode) still rewrites the stamp (F10). `setu agents --check` passes on a
  stamp-only difference and prints one notice line naming both versions.
- **Test home:** `agents/check-mode.test.ts` (the existing stamp-change test flips to exit 0 with
  the notice), `agents/staleness.test.ts`, `brief-file.test.ts` (write mode still updates the
  stamp).

### 3.11 The devtool refusal stops calling the CLI's own script the user's (V13-122, D9)

- **Decision:** one function computes the env-file flag of the Node `dev` script, used by `new`,
  `app` and `devtool enable`, so a script the current CLI wrote always matches (F15). A `dev` script
  of a shape an earlier CLI wrote (`tsx`, optionally `--import ./instrumentation.mjs`, any
  `--env-file-if-exists=…` flags, `main.dev.ts`) is still refused, with wording that says an earlier
  `setu` wrote it and shows the line to use; any other value keeps today's wording. Nothing is
  rewritten without the developer.
- **Test home:** `devtool-npm-manifest.test.ts`, `generated-guidance.test.ts`,
  `devtool-e2e.test.ts`.

### 3.12 Messages and exit codes (V13-169, V13-175, V13-177; D10)

- **Decision:** the `cd` hint prints the project root relative to the working directory (`new`,
  `examples/new`, `app`); bare `setu generate` prints the schematic list to stderr and exits with
  the usage code `2` (D10); `add`'s "Failed to update the manifest" reads "Failed to update the
  project files" and names the path that failed, including on `ENOSPC` (F13); a cancelled `add`
  prints `Cancelled; nothing was written.` before exiting 130; a question with one choice is not
  asked (its answer is applied); standalone broker and queue choices use a label without "shared by
  every member". The false "rollback incomplete" (F13) is re-probed first with the X110 D03 steps on
  `develop` after the M143f merge: if `restoreFile`'s unchanged-bytes return (`be86ff0d1`) already
  ends it, a regression test pins it; otherwise the relocation journal's restore after a failed
  unlink is fixed.
- **Test home:** `new-command.test.ts`, `app-command.test.ts`, `examples.test.ts`,
  `write-files-rollback.test.ts` (the relocation case), `generate-command.test.ts`,
  `commands/add-choice-prompts.test.ts`, `new-interactive.test.ts`.

### 3.13 Interactive runs (V13-173, V13-174; D11, D12)

- **Decision (D11):** prompts are offered only when stdin is a TTY **and** `CI` is unset or one of
  `''`, `'0'`, `'false'` (case-insensitive); the check sits in the one interactivity decision
  (`main.ts:92-100`), so `new` and `add` both obey it. Documented in `docs/cli.md` and the CLI
  README.
- **Decision (D12):** interactive `new` runs every check that depends only on flags and the working
  directory (runtime, Redis client, name rules, Workers name, template, `--broker`/`--queue` against
  a supplied template, existing target) before the first question; answers are validated as each is
  given.
- **Test home:** `main-node-runtime.test.ts`, `process-boundary.test.ts`, `new-interactive.test.ts`,
  `new-command.test.ts`.

### 3.14 The full-stack brief matches the template (V13-189, V13-190; D13)

- **Decision:** both full-stack rule texts say that route middleware
  (`export const middleware = [requireUser]`) guards pages and their actions for sign-in, and that
  `pagePolicies` are kernel middleware `(ctx, next)` keyed by route id for kernel-level guards (rate
  limits, uploads) on one operation; and that the generated module's `Map` is a sample store a
  repository replaces, with no other module-level caches. Within the brief budget
  (`agents/budget.test.ts`).
- **Test home:** `agents/rule-blocks.test.ts`, `render-brief.test.ts`, `budget.test.ts`.

### 3.15 Implementation specifics (plan review 2)

Plan review 2 (`m143k-plan-review-2.md`, 1 High, 8 Medium, 4 Low) is folded in here; where this
section is more specific than §3.1–§3.14, this section governs.

**§3.1 client (R2-1).**

- A caller `idempotencyKey` together with the request's own key header still throws today's
  `ClientRequest must not set both idempotencyKey and the '<header>' header.`
  (`http-client.ts:403-409`).
- The request's own header is read from `req.headers` with the same undefined-skipping walk as
  `http-client.ts:205-216`, comparing names case-insensitively; the merged entry under that name is
  deleted, then the one key is set; the request is keyed (`keyed = true`); `idempotency.methods` is
  not consulted on this path. A request interceptor can still overwrite the header, as today.
- The name is validated by the shared HTTP-token check in `idempotency-key.ts` (the one
  `resolveClientIdempotencyOptions` uses, exported internally as `validateIdempotencyHeaderName`),
  throwing `RangeError('ClientRequest.idempotencyHeader must be an HTTP token.')`.
- No new crypto check: the default generator's `drawHexBytes` already throws `CRYPTO_UNAVAILABLE` at
  request time.

**§3.1 codegen (R2-2).** Dropping the key header recomputes `hasArgs` and `argsRequired`
(`openapi-codegen.ts:1056, 1073`): a keyed operation with no body, query or other header loses its
`opts` argument, so `request` becomes the argument after the path parameters. Tested, and named in
the upgrade step. The emitted header name goes through `escapeSingleQuote` (`'` is a valid token
character).

**§3.2 (F6, R2-10).**

- Response media-type keys are classified by essence (parameters and case dropped). JSON:
  `application/json` and any `+json`. `unknown`: `*/*` and `application/*`. Event stream:
  `text/event-stream`. Every other concrete type is `Blob`.
- At run time a 2xx with no `Content-Type` under `binaryResponse` is a `Blob`. A `Blob` of size `0`
  is still returned (the status said the body exists). An operation whose responses include a
  redirect stays `unknown` and never gets the flag.
- Error arms are unchanged (JSON only; `application/problem+json` stays `unknown` there).
- The JSDoc of `ClientResponse.data`, `ClientRequest` and the response interceptor in `contracts.ts`
  stop saying "JSON only".

**§3.3 generated wrapper (R2-4).**

- One generated module-level helper, `function toJsonPart(value: unknown, type: string): Blob`, is
  emitted once when any operation needs it. It returns `value` unchanged when it is already a
  `Blob`, else `new Blob([JSON.stringify(value)], { type })`.
- The method builds `multipart` with an explicit `FormData` check:
  `body instanceof FormData ? body : { ...body, <field>: body.<field> === undefined ? undefined : toJsonPart(body.<field>, '<type>') }`,
  for each JSON field. A `FormData` passes through untouched.
- Field access uses bracket notation with `escapeSingleQuote` for a name that is not an identifier.
- The field's argument type is the rendered schema type `T | globalThis.Blob`.
- The optional-body form wraps the same way inside its existing `=== undefined` guard.
- The relaxation sits inside the `getBodySchema` field loop (`openapi-codegen.ts:679-695`).
- Content types are compared by essence; the first JSON entry of a comma-separated list is used.
- The SDK's own path-embedding messages are reworded in P2, keeping the second operation's path in
  the duplicate-operation message (R2-13, F17).

**§3.3 `formJson` server half (R2-5).**

- `form-file.ts`'s `PART_ESSENCE`, `UNSAFE_PART_TYPE` and its structural `FormFile` check
  (`form-file.ts:21-25, 51-59`) move into one internal module shared by both files.
- `formJson` treats a value passing that check as a part: its MIME essence must be JSON
  (`application/json` or `+json`) and its bytes are decoded with
  `new TextDecoder('utf-8', { fatal: true })` and parsed. Any failure (another type, invalid UTF-8,
  invalid JSON) is the existing single `custom` issue "Expected a JSON value".
- The JSDoc at `form-json.ts:4-17` says so.

**§3.3 round trip (R2-3).** The F1 round-trip test lives in root
`test/sdk-multipart-roundtrip.test.ts` (the `tooling` member, which already imports package sources
by relative path, e.g. `test/realtime-backplane-origin.test.ts:25`), so no `package.json` changes.
It runs after P2 and P4.

**§3.4 SSE (R2-6, F8).** One rule, applied after every `#consume` (clean end or error), with
`openedAt` cleared at the top of each loop iteration:

| How `#consume` ended | Open ≥ 5 s                                                     | Open < 5 s, or never opened                                                               |
| -------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| clean end            | `attempts = 0`; delay = `min(serverRetry ?? base, maxDelayMs)` | attempts counted; delay = `min(serverRetry ?? base, maxDelayMs)` (today's clean-end rule) |
| error                | `attempts = 0`; delay = `min(serverRetry ?? base, maxDelayMs)` | attempts counted; delay doubled as today                                                  |

The realtime client follows the same rule: an open of ≥ 5 s resets `#attempts` before the reconnect
is scheduled, and the delay is computed from the reset counter (still clamped by `maxDelayMs`).
Tests drive `now()` forward by at least 5,000 ms. The existing fakes return `now: () => 0`, so the
existing exhaustion tests keep passing unchanged.

**§3.5 frames (R2-7, R2-8).**

- `binaryType = 'arraybuffer'` is set on every socket the factory returns, an injected factory's
  included, when the property exists.
- Delivery is synchronous while nothing is pending. A text frame is handled at once (heartbeat
  replies stay synchronous). An `ArrayBuffer` goes to `onBinary` at once. An `ArrayBuffer` view
  (Node `Buffer`, `Uint8Array`) is copied out with `slice` and delivered at once.
- A `Blob` starts an `arrayBuffer()` read and switches the socket into queued mode: every later
  frame of that socket waits in a FIFO queue until the read settles, then the queue drains in order,
  returning to synchronous mode when it is empty.
- After each await, a frame is dropped if the client closed or the socket changed. A failed read
  goes to `onError`. Any other frame type goes to `onError`
  (`Realtime client received an unsupported frame type.`).
- Tests: Blob, text, ArrayBuffer, text arrive in that order; a heartbeat in synchronous mode is
  answered synchronously.
- The real-socket test starts its own Node WebSocket server inside the test file
  (`realtime-client-socket.test.ts`); `apps/realtime-clients` is not changed.

**§3.6 telemetry (R2-9).**

- `ctx.route` is set only at route dispatch, so every request answered before dispatch keeps the
  name `${method}` without `http.route`: a 404, and also a response from a later global middleware
  (CORS preflight, authentication, rate limiting). That is the semantic-conventions fallback.
- The initial `http.route` set (`telemetry-middleware.ts:62`) is deleted.
- `TraceDiagnosticsOptions.operations`
  (`diagnostics-plugin/src/.../diagnostic-span-processor.ts:183`, PUBLIC_API.md `:7117`, `:11882`)
  matches the final span name. A sampler that reads the name at start sees `${method}`.
- The telemetry README, PUBLIC_API and the upgrade step say both. A test covers the short-circuit
  case. `packages/diagnostics-plugin` joins the §7 coverage run.

**CLI (F11, F19).**

- `setu check --dir <member>` finds the workspace root by walking up to `setu.workspace.json`. It
  renders that member's brief with the member flag, and checks the root brief only when run at the
  root.
- The `examples/new.ts` hint is tested in `packages/cli/test/unit/examples.test.ts` (there is no
  `examples-new.test.ts`).

**Pieces and order (review 2, question 4).**

| Piece | Files                                                                                                                                        | Depends on                                          |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| P1    | `sdk/src/http/{contracts,http-client,idempotency-key}.ts` + tests                                                                            | —                                                   |
| P3    | `sdk/src/realtime/*` + tests (incl. the in-test socket server)                                                                               | —                                                   |
| P4    | `validation-plugin/src/zod/{form-json,form-file}.ts` + shared module; `common/src/services/telemetry.ts` `ISpan`; `telemetry-plugin` + tests | —                                                   |
| P2    | `sdk/src/codegen/*` + codegen tests, fixtures, `generated-client.test.ts`                                                                    | P1's field names (fixtures type-check against them) |
| P2b   | root `test/sdk-multipart-roundtrip.test.ts`                                                                                                  | P2, P4                                              |
| P5    | docs, PUBLIC_API, CHANGELOG, upgrade guide, AGENT_CARD                                                                                       | all of the above                                    |

P1, P3 and P4 run in parallel; P2 starts once P1 is committed; P2b and P5 follow. Source JSDoc stays
with its code piece.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none. `ISpan.updateName` is optional; every other addition is an
optional field. Ships in minor `0.14.0`.

| Exported symbol                                 | Kind                   | Consumer / real code path that READS it                                         |
| ----------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| `ClientRequest.idempotencyHeader` (sdk)         | field on exported type | `HttpClient.request` key resolution; written by every generated keyed operation |
| `ClientRequest.binaryResponse` (sdk)            | field on exported type | `HttpClient.request` body reading; written by generated binary operations       |
| `SdkOpenApiParameter['x-setu-idempotency-key']` | field on exported type | `buildOpShape` header split                                                     |
| `SdkOpenApiMediaType.encoding`                  | field on exported type | `getBodySchema` field check and the multipart emitter                           |
| `RealtimeClientOptions.onBinary`                | field on exported type | `RealtimeClient.#onMessage`                                                     |
| `IWebSocketTransport.binaryType`                | field on exported type | `RealtimeClient.#connect` sets it to `'arraybuffer'`                            |
| `ISpan.updateName` (common)                     | optional method        | `telemetryMiddleware` after `next()`                                            |

No new export from any `src/index.ts`; the CLI's shared staleness function is internal. The
`SpanHandle` member (`telemetry-plugin`) is internal. Every added field is documented in
PUBLIC_API.md (`ClientRequest` at `:17849`, `OperationRequestOptions`, the realtime options, `ISpan`
near `:12000` and `:12022`, re-read at P5).

### 4.1 Options — every option names its consumer

| Option                            | Consumer                    | Behavior (per implementation)                                            |
| --------------------------------- | --------------------------- | ------------------------------------------------------------------------ |
| `ClientRequest.idempotencyHeader` | `HttpClient.request`        | §3.1; an invalid header name throws `RangeError` before any network call |
| `ClientRequest.binaryResponse`    | `HttpClient.request`        | §3.2                                                                     |
| `RealtimeClientOptions.onBinary`  | `RealtimeClient.#onMessage` | §3.5, §3.15                                                              |
| `IWebSocketTransport.binaryType`  | `RealtimeClient.#connect`   | Set to `'arraybuffer'` when present (§3.15)                              |

## 5. Implementation files

| File                                                                                                                                                                                                                                                                                                                                                                                | Purpose                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `packages/sdk/src/http/contracts.ts`                                                                                                                                                                                                                                                                                                                                                | `idempotencyHeader`, `binaryResponse`                        |
| `packages/sdk/src/http/http-client.ts`                                                                                                                                                                                                                                                                                                                                              | Key resolution for a required header; Blob reading           |
| `packages/sdk/src/http/idempotency-key.ts`                                                                                                                                                                                                                                                                                                                                          | Shared header-name validation reused for `idempotencyHeader` |
| `packages/sdk/src/codegen/openapi-types.ts`                                                                                                                                                                                                                                                                                                                                         | Extension field, `encoding`                                  |
| `packages/sdk/src/codegen/openapi-codegen.ts`                                                                                                                                                                                                                                                                                                                                       | §3.1–§3.3 generation                                         |
| `packages/sdk/src/realtime/realtime-client.ts`, `websocket-contracts.ts`                                                                                                                                                                                                                                                                                                            | §3.4, §3.5                                                   |
| `packages/validation-plugin/src/zod/form-json.ts`                                                                                                                                                                                                                                                                                                                                   | §3.3 server half: a JSON `FormFile` (out-of-lane, F1)        |
| `packages/sdk/src/realtime/sse-client.ts`, `sse-contracts.ts`                                                                                                                                                                                                                                                                                                                       | §3.4                                                         |
| `packages/common/src/services/telemetry.ts`                                                                                                                                                                                                                                                                                                                                         | `ISpan.updateName?` (D6, out-of-lane, additive)              |
| `packages/telemetry-plugin/src/services/telemetry-service.ts`                                                                                                                                                                                                                                                                                                                       | `OtelSpan`/`NoopSpan` `updateName`                           |
| `packages/telemetry-plugin/src/middleware/telemetry-middleware.ts`                                                                                                                                                                                                                                                                                                                  | §3.6                                                         |
| `packages/cli/src/client/generate.ts`                                                                                                                                                                                                                                                                                                                                               | §3.7                                                         |
| `packages/cli/src/build/task-entries.ts`, `commands/build.ts`                                                                                                                                                                                                                                                                                                                       | §3.8                                                         |
| `packages/cli/src/agents/staleness.ts` (new), `diagnostics/ids.ts`                                                                                                                                                                                                                                                                                                                  | §3.9, §3.10 shared staleness and the new finding id          |
| `packages/cli/src/commands/agents.ts`, `commands/check.ts`, `agents/brief-file.ts`                                                                                                                                                                                                                                                                                                  | §3.9, §3.10                                                  |
| `packages/cli/src/devtool/npm-manifest.ts`                                                                                                                                                                                                                                                                                                                                          | §3.11                                                        |
| `packages/cli/src/commands/new.ts`, `new-interactive.ts`, `add.ts`, `app.ts`, `generate.ts`, `examples/new.ts`, `utils/file-writer.ts`, `workspace/transport.ts`, `main.ts`                                                                                                                                                                                                         | §3.12, §3.13                                                 |
| `packages/cli/src/agents/rules.ts`                                                                                                                                                                                                                                                                                                                                                  | §3.14                                                        |
| Docs: `packages/sdk/README.md` (incl. the `ClientRequest` block `:128-138` and "Keyed retries" `:239-245`), `packages/sdk/AGENT_CARD.md` (`:40-53`), `packages/openapi-plugin/README.md`, `packages/telemetry-plugin/README.md`, `packages/validation-plugin/README.md` (`formJson`), `packages/cli/README.md`, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md`, `docs/cli.md` | §2, F18; one CHANGELOG line per change                       |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                          | src covered                              | Key assertions (and the signature each call type-checks against)                                        |
| ------------------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `packages/sdk/test/unit/http-client.test.ts`                       | `http-client.ts`, `contracts.ts`         | §3.1 key sources and precedence; §3.2 Blob vs JSON vs 204; flags absent → unchanged                     |
| `packages/sdk/test/unit/idempotency-key.test.ts`                   | `idempotency-key.ts`                     | Header-name validation shared by both fields                                                            |
| `packages/sdk/test/unit/openapi-codegen.test.ts`                   | `openapi-codegen.ts`, `openapi-types.ts` | §3.1 and §3.2 emitted code; generated output type-checks with both README call shapes                   |
| `packages/sdk/test/unit/codegen-form-bodies.test.ts`               | `openapi-codegen.ts`                     | §3.3 acceptance and wrapper; non-JSON object field still refused                                        |
| `packages/sdk/test/e2e/generated-client.test.ts` + fixtures        | generated client end to end              | Key reused across a retry; Blob body; JSON part read back with its content type                         |
| `packages/sdk/test/unit/realtime-client.test.ts`                   | `realtime-client.ts`                     | §3.4 reset after 5 s open (§3.15 table); §3.5 binary delivery order, `binaryType`, the no-handler error |
| `packages/sdk/test/e2e/realtime-client-socket.test.ts`             | `realtime-client.ts`                     | A real socket's binary frame reaches `onBinary`                                                         |
| `packages/sdk/test/unit/sse-client.test.ts`                        | `sse-client.ts`                          | §3.4 the §3.15 attempts/delay table; server `retry:` kept and clamped                                   |
| `packages/telemetry-plugin/test/unit/telemetry-middleware.test.ts` | `telemetry-middleware.ts`                | §3.6 name and `http.route` from `ctx.route`; 404 and throw paths                                        |
| `packages/telemetry-plugin/test/unit/telemetry-service.test.ts`    | `telemetry-service.ts`                   | `updateName` delegation and no-op                                                                       |
| `packages/validation-plugin/test/unit/form-json.test.ts`           | `form-json.ts`                           | A JSON `FormFile` parsed; a non-JSON `FormFile` one `custom` issue                                      |
| `test/sdk-multipart-roundtrip.test.ts` (new, root tooling member)  | generated client against a real Setu app | `formFile()` + `formJson()` route answers 200 with the parsed JSON part (F1)                            |
| `packages/cli/test/unit/agents/staleness.test.ts` (new)            | `agents/staleness.ts`                    | Member flag, workspace root, stamp-only, markers absent                                                 |
| CLI tests named in §3.7–§3.14                                      | the CLI files in §5                      | As stated per decision; existing assertions of the old behaviour flip                                   |

Each fix is shown failing before it and passing after it (the test run against the parent commit).

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143k-cli-friction, never develop or main
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage packages/sdk packages/telemetry-plugin packages/common packages/validation-plugin packages/diagnostics-plugin   # through setu-suite-queue
pnpm run ci:local --shard cli                                               # CLI pieces, never unsharded
pnpm run test:deno-lane
pnpm run release:publish --dry-run
```

Then the full merge gate of CLAUDE.md "Key conventions" on the head commit. `release:verify` runs
only if a `package.json` changes (none is planned).

## 8. Risks & mitigations

- A minted key for a keyed operation outside `ClientOptions.idempotency.methods` changes retry
  behaviour for that operation (a keyed request retries on any method) → only operations whose
  document says the server de-duplicates on the key are affected, which is the condition that makes
  the retry safe; stated in the upgrade note.
- `binaryResponse` reads a large body into memory → the same as a JSON body today; a stream mode is
  out of scope (§9).
- A stale brief reported by `setu check` → a warning by default (D7), so image builds and
  `setu build` keep passing; only `--strict` fails, and the finding is silencable.
- The `formJson` server half changes `validation-plugin`, outside the CLI lane → no M149 or !30
  branch touches `form-json.ts` (checked with `git diff origin/develop...<branch>` before the edit).
- M143f's merge moves CLI line numbers → §1's CLI rows are re-read after the merge, before any CLI
  edit.

## 9. Out of scope

- Sending binary frames from the SDK realtime client (`send` stays text/JSON); no row asks for it.
- A streamed (`ReadableStream`) response mode in the SDK; no row asks for it.
- A floor on the reconnect delay: `delayMs: 0` and an SSE `retry: 0` still reconnect without a pause
  after a failed connection. This predates M143k and is registered as its own row rather than folded
  in.
- V13-310 (heartbeat replies reaching `onMessage`): M143u.
- The kernel half of V13-289: shipped by M143s.

## 10. Design security review

**Status:** completed 2026-12-13, AFTER implementation. The committed-tree audit of `3e1a98670`
found the plan had none (blocking); this section is that review, written from the design decisions
above, and the audit is re-run against it. It does not restate the audit's results as obligations
met.

**Reviewed flows.**

1. Every CLI command reads `setu.workspace.json` (the project's own, and each ancestor's in the
   workspace walk), `package.json` and `deno.json`/`deno.jsonc` from disk through the bounded
   regular-file read, and prints warnings and refusals that name those paths.
2. `setu adopt` plans a conversion from a project's files, checks link containment, collisions and
   every write target and move source, then moves and writes inside one journaled transaction that
   rolls back on failure.
3. `setu devtool enable` builds a `dev` script from `envFilePath` in the project configuration and
   writes it into `package.json`, where a shell runs it; it keeps or refuses an existing `dev`
   script.
4. `setu client` and the SDK code generator turn an OpenAPI document (`--input`, or the app's own)
   into TypeScript; `setu build` echoes esbuild error lines.
5. `setu agents` writes a brief section into `AGENTS.md` from the project's manifests and rules.
6. Runtime packages: the telemetry middleware names request spans by route template; `formJson`
   parses JSON file parts of a form body; the SDK realtime clients reconnect and decode frames; the
   SDK HTTP client sends an idempotency header.

**Assets.** Files outside the project (host files reachable through links); the developer's project
files (not to be lost or half-moved); the developer's shell (the `dev` script); the developer's
terminal (control sequences in printed names); the generated client's integrity; the agent brief's
integrity; the telemetry backend's cardinality budget; server memory and the event loop.

**Attackers.**

- A hostile repository or dependency the developer clones or runs the CLI in: crafted manifests,
  links, FIFOs, devices, oversized or non-UTF-8 files, names with terminal escapes, an ancestor
  directory the developer does not control.
- A hostile or mistaken project configuration (`envFilePath`) or existing `dev` script.
- A hostile OpenAPI document (operation ids, paths, schema keys, media types, header names).
- Hostile text in project manifests aimed at an agent reading the brief (prompt injection, a forged
  end marker).
- A remote client sending arbitrary HTTP methods and paths, or hostile form parts; a hostile
  realtime server (accept-then-drop, malformed frames).
- A same-user local process racing `setu adopt` between its checks and its moves.

**Approved budgets.** Every manifest and every file the CLI inspects or moves is read whole only up
to 1 MiB, regular files only, without following a link out of the project. The realtime clients
count a connection as stable (and reset the attempt count) only after `STABLE_CONNECTION_MS` (5 s).
`formJson` has no byte bound of its own: it is bounded by the request body limit
(`runtime.maxBodyBytes`), which the application sets.

**Obligations on the committed-tree audit.**

1. Manifest reads: a FIFO, a link to `/dev/zero`, a file over 1 MiB, invalid UTF-8, a directory and
   an unreadable file, as the project's own manifest and as an ancestor, never hang; the project's
   own is refused, an ancestor is skipped or warned about; no raw control byte from a path reaches
   the terminal.
2. `setu adopt`: a link at a move source, a write target, a directory or the config is refused
   before the first move and the outside file is never opened or its size disclosed; an oversized or
   non-regular source and a FIFO are refused before the first move; an interrupted run rolls back
   exactly.
3. Devtool: no `envFilePath` value or existing script lets shell syntax, an absolute or `..` path, a
   leading `-` or a look-alike character reach the written `dev` script.
4. Codegen: no hostile text in any OpenAPI position executes code or breaks the syntax of the
   generated module; `setu build` and `setu client` error lines are escaped.
5. Briefs: manifest text cannot add content outside the brief's data positions or forge its end
   marker; the developer's own text outside the section is kept.
6. Runtime: span names do not carry request text and stay bounded under arbitrary methods and paths;
   `formJson` refuses malformed media types and JSON with a fixed message and keeps `__proto__` as
   data; an accept-then-drop server cannot drive reconnects past `maxAttempts`; CRLF or quotes in an
   idempotency header or key are refused before sending.
7. Each control above has a negative control: remove it and observe the probe fail.

**Findings table.**

| #   | Threat                                       | Resolution (a claim the audit checks)                                                   |
| --- | -------------------------------------------- | --------------------------------------------------------------------------------------- |
| T1  | Hang or memory blow-up on a crafted manifest | bounded, non-blocking, regular-file-only read (`utils/node-regular-file.ts`)            |
| T2  | Terminal injection through printed paths     | every printed name goes through `escapeName`                                            |
| T3  | Host file read or disclosed by `adopt`       | containment check before any target is read; `assertMovableSource` stats before opening |
| T4  | Half-moved project                           | every refusal before the first move; the journaled transaction rolls back               |
| T5  | Shell injection through the `dev` script     | `readEnvFilePath` allows only `[A-Za-z0-9._-]` path parts; refused existing values      |
| T6  | Code injection in a generated client         | every document string is escaped into a literal                                         |
| T7  | Prompt injection or a forged brief marker    | manifest text is placed only in data positions; one end marker                          |
| T8  | Span-name cardinality and request text       | span names from the route template and known methods only                               |
| T9  | Reconnect storm                              | the attempt count resets only after a stable connection                                 |
