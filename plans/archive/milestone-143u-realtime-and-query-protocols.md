# Milestone 143u — Realtime and Query Protocols (`@setu-ts/sse-plugin`, `graphql-plugin`, `websocket-plugin`, `events-plugin`)

> **Status:** Planning. The maintainer approved all six design decisions in §3 (D1–D6, each the
> recommended option, with a framework comparison) on 2026-12-05, including D6, the JSDoc-only
> out-of-lane edit to `common`. After plan review 1 it approved D7 (introspection is outside the
> depth count) and D8 (the `IEventBus` delivery rule in `common` JSDoc), both option A, on the same
> day. Branch: `feat/m143u-protocols-lane`, cut from `origin/develop` at `4640db099`. `develop` and
> `main` are protected — all work (implementation + fixes) stays on this one branch until it merges
> via a single merge request. Lane: Protocols (the only letter in it). Ships in `0.14.0`.
> Security-audited (§10): SSE frames and GraphQL documents are network input.

**Dependencies on other lanes, stated first.**

- **No signature change to an existing `common` contract.** Two `common` JSDoc blocks describe
  behaviour this letter fixes and must be corrected in the same merge request, both in
  `packages/common/src/services/sse.ts`: `SseMessage.data` (`:30`, "split on `\n`") and
  `ISseConnection.send` / `comment` (`:76`, "`@throws {Error}` If the connection is closed"; `:85`,
  no line rule), plus `SseChannel.publish` (`:117-123`); and, by D8, `IEventBus` in
  `packages/common/src/services/events.ts:60-83`. `common` belongs to the Pipeline lane (M143s). The
  edit is JSDoc only, no type change, and was approved by the maintainer as an out-of-lane edit
  (decision D6, 2026-12-05), the way M143t's D8 and M143h's D-1 were.
- **V13-310 names `sdk` (CLI lane).** The fix is server-side only (D4): the SDK client already
  answers the heartbeat (`packages/sdk/src/realtime/realtime-client.ts:99`) and needs no change. No
  `sdk` file is edited.
- No row of this letter is a half owned elsewhere.

## 0. Objective & scope

No text in an SSE message or comment can add a field or an event. The GraphQL depth limit counts
through fragment spreads, the way `maxNodes` already does. An event handler can unsubscribe itself
(or another handler) during dispatch without any other subscriber missing that event. A custom
GraphQL `buildContext` receives the request context on HTTP and SSE. Heartbeat replies stay out of
WebSocket application handlers. `ISseConnection.send` and `comment` are documented as what they do.

- **In scope:** V13-282 (High), V13-283 (High), V13-305, V13-308, V13-310, V13-314. The design
  security review (§10) and the committed-tree security audit before merge.
- **NOT this milestone:** the SDK client's heartbeat handling (already correct, CLI lane); GraphQL
  query cost analysis beyond depth and node count (§9); closing the rows, which is the
  milestone-wide `0.14.0` published re-run.

### 0.1 Measured on this branch (2026-12-05, source at `4640db099`)

The gap-hunt probes (`smoke/gap-hunt-2026-12-04/probes/`, git-excluded) were re-run with `node`
against this branch's `tsc -b` output, their `../../packages/` imports pointed at this worktree.
Output kept in the session notes folder (`m143u-evidence/probes-before-4640db099.txt`). Each becomes
a failing-first test in §6.

| Row     | Probe                                       | Measured                                                                                                                               |
| ------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| V13-282 | `realtime/r-d1-sse-frame-injection.mjs`     | `data: "hi\r\revent: admin\rdata: forged"` → a second event of type `admin`; `\n` in `id`/`event` adds a `data:` line or a whole event |
| V13-283 | `realtime/r-d2-graphql-depth-fragments.mjs` | depth-8 inline query refused at `maxDepth: 3`; the same depth through 7 chained fragments → 200, 8 resolver calls                      |
| V13-305 | `new/nd7-events-self-unsubscribe.mjs`       | control `[once#1,B#1,C#1,…]`; self-unsubscribing first handler → `[once#1,C#1,B#2,C#2]`, sync and `async: true` alike                  |
| V13-308 | `new/nd4-graphql-buildcontext.mjs`          | default context holds `requestContext`; `buildContext` input keys are `[request, services]` only                                       |
| V13-310 | `realtime/r-d6-ws-heartbeat-reply.mjs`      | route `onMessage` received 6 `'ping'` frames beside 1 application message (`heartbeatMs: 50`, SDK client)                              |
| V13-314 | `realtime/r-d3-sse-send-after-close.mjs`    | `send()`/`comment()` after `close()` → no throw, nothing on the wire; `common` says `@throws {Error} If the connection is closed`      |

## 1. Contracts verified from SOURCE (not names)

| Reference                               | Source (file:line)                                                          | Verified surface / fact                                                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SseMessage`                            | `packages/common/src/services/sse.ts:24-50`                                 | `id?: string`, `event?: string`, `data: JsonValue`, `retry?: number`; JSDoc says a string is split on `\n`                                                                       |
| `ISseConnection.send` / `comment`       | `packages/common/src/services/sse.ts:71-85`                                 | `send(msg): void` documented `@throws {Error} If the connection is closed`; `comment(text): void` with no line rule                                                              |
| `encodeSseMessage` / `encodeSseComment` | `packages/sse-plugin/src/utils/sse-frame.ts:36-72`                          | internal (not in `src/index.ts`); `id`/`event` written verbatim; `data` split on `\n` only; comment written as `: ${text}\n\n`                                                   |
| `SseConnection.#enqueue`                | `packages/sse-plugin/src/connection/sse-connection.ts:117-159`              | `send`/`comment` build the frame lazily in `#enqueue`, which returns before building it when closed — so a closed send never throws and never encodes                            |
| `SseChannelImpl.publish`                | `packages/sse-plugin/src/channels/channel-registry.ts:83-115`               | `publishLocal` swallows a member's `send` throw per member; the backplane forward follows local delivery                                                                         |
| graphql-plugin SSE encoder              | `packages/graphql-plugin/src/transports/sse/sse-frame.ts`                   | fixed `event:` names and `JSON.stringify` data only — JSON escapes `\r`/`\n`, so this encoder cannot be injected (checked, no change)                                            |
| `createDepthLimitRule`                  | `packages/graphql-plugin/src/security/depth-limit.ts:34-97`                 | public export; a `Field` visitor counting `'selectionSet'` keys in its 4th argument (graphql-js's `path`, named `ancestors`) — a fragment definition's fields start a fresh path |
| `countResolvedFields`                   | `packages/graphql-plugin/src/security/max-nodes.ts:84-135`                  | expands spreads with a memo and an `expanding` cycle guard; largest operation wins — the shape D2 reuses                                                                         |
| `GraphqlContextInput`                   | `packages/graphql-plugin/src/interfaces/options.ts:262-267`                 | `{ services: unknown; request?: unknown; connection?: GraphqlConnectionInfo }` — graphql-plugin's own type, not `common`                                                         |
| `#buildContextValue`                    | `packages/graphql-plugin/src/services/graphql-service.ts:202-224`           | builds `{ services, request }` (+ `connection`); the `requestContext` it holds is not passed on                                                                                  |
| GraphQL SSE transport                   | `packages/graphql-plugin/src/transports/sse/graphql-sse-handler.ts:325-327` | supplies `requestContext: ctx` to `subscribe()`; the WS transport supplies `connection` only                                                                                     |
| `IEventBus.subscribe`                   | `packages/common/src/services/events.ts:82`                                 | `subscribe<T>(type, handler): Unsubscribe`; no dispatch-order or re-entrancy rule documented                                                                                     |
| `InMemoryEventBus`                      | `packages/events-plugin/src/bus/in-memory-event-bus.ts:80-224`              | dispatch iterates the live per-type array (`:100`, `:149`) across `await`s; unsubscribe `splice`s that same array (`:223`)                                                       |
| WS inbound dispatch                     | `packages/websocket-plugin/src/services/websocket-service.ts:953-1000`      | `onMessage` touches the connection, checks `maxMessageBytes`, then dispatches every frame to the route handler / behaviour chain                                                 |
| `WsRoute.heartbeat`                     | `packages/websocket-plugin/src/routing/ws-route-table.ts:31-35`             | whether a route takes part in the shared heartbeat; defaults `true`                                                                                                              |
| `heartbeatMs` / `heartbeatPayload`      | `packages/websocket-plugin/src/interfaces/index.ts:55-71`                   | an application-level text frame, default `'ping'`, sent when `heartbeatMs > 0`                                                                                                   |
| SDK heartbeat echo                      | `packages/sdk/src/realtime/realtime-client.ts:98-100`                       | a frame equal to the heartbeat payload is suppressed client-side and sent back verbatim                                                                                          |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                    | Resolution (picked side)                                        | Doc deliverable (same PR)                                                                                       |
| --- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| C1  | `ISseConnection.send` "throws if closed" (`common/src/services/sse.ts:76`) vs the code, which drops                         | the code (D5): a closed connection drops, `isOpen` tells you    | `common` JSDoc (D6), `PUBLIC_API.md:5345`, `sse-plugin` README                                                  |
| C2  | `SseMessage.data` "split on `\n`" vs the browser, which also breaks lines on `\r` and `\r\n`                                | the WHATWG event-stream rule (D1)                               | `common` JSDoc (D6), `sse-plugin` README, `encodeSseMessage` JSDoc                                              |
| C3  | `buildContext` JSDoc "Receives services and request" vs a default context that also gets `requestContext`                   | both get it (D3)                                                | `options.ts` JSDoc, `PUBLIC_API.md:18548` / `:18614`, `graphql-plugin` README                                   |
| C5  | `SseMessage.data` `:35-38` "local delivery swallows", `SseChannel.publish` has no `@throws`                                 | the code after D1: `publish` throws for any unencodable message | `common` JSDoc (D6), `PUBLIC_API.md:5347` / `:5350`, `encodeSseComment` JSDoc, `sse-plugin/AGENT_CARD.md:41-42` |
| C6  | `graphql-plugin` README `:110` / `:261` and the `maxDepth` JSDoc name no fragment rule                                      | fields count, fragments add no level (D2)                       | `graphql-plugin` README, `options.ts` `maxDepth` JSDoc                                                          |
| C7  | `events-plugin/AGENT_CARD.md:63`, its README and `IEventBus` (`common/src/services/events.ts:60-83`) state no delivery rule | the D5 snapshot rule                                            | `events-plugin` README and agent card, `common` JSDoc (D8)                                                      |
| C4  | `websocket-plugin` README `:340` "your client … may reply" vs replies reaching `onMessage`                                  | replies are dropped before the handler (D4)                     | `websocket-plugin` README, `PUBLIC_API.md:5470` / `:5514`, `heartbeatPayload` JSDoc                             |

## 3. Design decisions

### 3.1 SSE frames refuse what would add a field or an event (V13-282, D1)

- **Decision:** `encodeSseMessage` splits a string `data` on every event-stream line terminator
  (`\r\n`, `\r`, `\n`), one `data:` line each, so the browser reassembles it as the same lines
  joined by `\n`. An `id` or `event` holding `\r` or `\n`, or an `id` holding U+0000 (which a
  browser silently ignores, breaking `Last-Event-ID` resume), throws `TypeError` naming the field.
  `encodeSseComment` splits its text on the same terminators and prefixes every line with `: `.
  `SseChannelImpl.publish` encodes once before local delivery and the backplane forward, so a
  refused message throws to the publisher instead of being swallowed per member by `publishLocal`.
  An `id` or `event` that is not a string, and a `retry` that is not a non-negative safe integer,
  also throw `TypeError` (a template literal would write an array `['a\nb']` or a string arriving
  over the backplane verbatim). `SsePlugin({ retryMs })` is validated at construction the way
  `heartbeatMs` already is (`sse-service.ts:69-76`). A message arriving over the backplane
  (`SseService.deliverRemoteFrame`, `sse-service.ts:123-136`) is checked once before local delivery;
  a refused one is dropped and logged at `warn` with the channel name and the refused field, never
  the message content (an older replica during a rollout, or a hostile backplane writer).
- **Why:** refusing a value that cannot be expressed is what the encoder already does for
  `data: undefined`; stripping or escaping would change an id or event name silently, and the
  browser has no escape for an id or an event name. `data` can carry line breaks losslessly, so it
  is split, not refused.
- **Test home:** `sse-frame.test.ts` (each terminator, each field, U+0000, comment lines, the
  probe's seven cases parsed by a WHATWG parser), `channel-registry.test.ts` (publish throws and
  delivers nothing, forwards nothing; circular and `undefined` data now throw from `publish`),
  `sse-connection.test.ts` (`send` throws on an open connection), `sse-service.test.ts` (`retryMs`
  refused), `backplane.test.ts` (a remote frame with a line break in `id`, `event` or `retry` is
  delivered to nobody and logged once).

### 3.2 The depth limit expands fragment spreads (V13-283, D2)

- **Decision:** `createDepthLimitRule` counts depth at the `Document` node, like
  `createMaxNodesRule`: a new `operationDepth(document)` in `depth-limit.ts` expands fragment
  spreads with a per-fragment memo (the depth below a fragment does not depend on where it is
  spread) and an `expanding` guard that counts a re-entered fragment as `0` (`NoFragmentCycles`
  reports the cycle). Depth is the number of nested **fields**; inline fragments and fragment
  spreads add no level. The document's depth is its deepest operation. The refusal message keeps its
  wording and reports that depth. The exported signature is unchanged; the visitor type returned
  changes from `{ Field? }` to `{ Document? }`. Root-level introspection fields are counted by D7,
  not here.
- **Why:** one shape for both limiters in one package, linear in the document's size. Counting a
  fragment as a level would make `{ a { ...F } }` deeper than the same fields inline, so a client
  refactoring into fragments would be refused. The old rule counted an inline fragment as a level;
  that over-count is dropped, which only admits documents whose field nesting is within the limit.
- **Test home:** `depth-limit.test.ts` (chain of fragments refused; same depth inline refused;
  shallow fragments served; inline fragment adds no level; cycle terminates; deepest of two
  operations; memo — a fragment spread many times is walked once), `graphql-service.test.ts` (the
  probe's three queries through the HTTP route).

### 3.2a Introspection is outside the depth count (plan review 1, H1, D7)

- **Decision:** a `Field` node at an operation's top level whose **field name** is `__schema` or
  `__type`, and everything below it, adds nothing to the depth D2 counts. The match is on the field
  node's name only — never an alias, an operation name or a fragment name — and only at the top
  level of an operation (spreads and inline fragments at the top level included), which is the only
  place those two fields are valid. An application field below an introspection field cannot exist,
  so nothing escapes the bound. `__typename` stays an ordinary leaf field.
- **Why:** the standard introspection query (`getIntrospectionQuery()`, graphql 16.15.0) has field
  depth 15 under D2 and the default `maxDepth` is 10 (`graphql-plugin.ts:47-49`), so the default
  GraphiQL and schema codegen would be refused. The subtree is still bounded by graphql-js's
  `MaxIntrospectionDepthRule`, which is in `specifiedRules` and which the plugin runs
  (`graphql-service.ts:386`); `introspection: false` still refuses it through the existing rule.
  Matching names other than the field's own is the bypass GraphQL Armor shipped and fixed
  (GHSA-hmfr-rx46-4jx2).
- **Test home:** `depth-limit.test.ts` (the full `getIntrospectionQuery()` document passes at
  `maxDepth: 10`; a query or fragment **named** `__schema` and an alias `__schema: root` get no
  exemption; a deep application query beside `__schema` in one operation is still refused),
  `graphql-service.test.ts` (introspection through the HTTP route at the plugin defaults).

### 3.3 `buildContext` receives the request context (V13-308, D3)

- **Decision:** `GraphqlContextInput` gains `requestContext?: IRequestContext`, set exactly when the
  default context sets it: on HTTP `execute()` and on the GraphQL SSE transport; absent on the
  WebSocket transport (per X6-6) and on a server-side `execute()` called without one. `request`
  stays.
- **Why:** the default and custom contexts are built from the same `#buildContextValue` input, so a
  custom builder sees what the default sees; absence rather than `undefined`, matching
  `DefaultGraphqlContext` under `exactOptionalPropertyTypes`.
- **Test home:** `graphql-service.test.ts` (HTTP: `input.requestContext === ctx` and its `signal`;
  server-side call without one: key absent), `graphql-ws-context.test.ts` (WS: key absent),
  `graphql-sse-handler.test.ts` (present).

### 3.4 Heartbeat replies are dropped before the handler (V13-310, D4)

- **Decision:** in `websocket-service.ts` `onMessage`, after `touch()` (the reply still counts as
  activity for idle eviction) and the size check, a **text** frame exactly equal to
  `heartbeatPayload` is dropped — not dispatched to `onMessage` or the behaviour chain — when
  `heartbeatMs > 0` and the route takes part in the heartbeat (`route.heartbeat`). A route that
  opted out, or a plugin with heartbeats off, delivers every frame as today. Same in request-bound
  mode. An empty `heartbeatPayload` (`''`, accepted today, `websocket-service.ts:158`) turns the
  filter off, so empty text frames are never dropped. A dropped echo does not enter the ingress
  behaviour chain, so a frame-counting or throttling behaviour does not see it; the README says so,
  and the per-frame `maxMessageBytes` check and idle touch still apply.
- **Why:** the plugin sends the payload and the first-party client echoes it, so the echo is
  protocol traffic the plugin owns; every application would otherwise need the same filter. Binary
  frames are never matched.
- **Test home:** `websocket-service.test.ts` (echo dropped and still touches; application text
  delivered; heartbeat off → `'ping'` delivered; opted-out route → delivered; binary `ping` bytes
  delivered; behaviour chain not entered for an echo; empty payload → nothing dropped),
  `heartbeat.test.ts` unchanged.

### 3.5 A handler set changed during dispatch does not change who receives that event (V13-305, D5 part 1)

- **Decision:** `InMemoryEventBus` keeps each type's handlers as an immutable array replaced on
  every `subscribe` and unsubscribe (copy-on-write). `publish` reads the array once, so a dispatch
  delivers to exactly the handlers subscribed when `publish` was called: an unsubscribe during
  dispatch (itself or another handler) takes effect from the next publish, and a handler subscribed
  during dispatch first receives the next publish. Both reverse today's live-array behaviour, where
  a handler subscribed mid-dispatch got the in-flight event and an unsubscribed handler that had not
  run yet skipped it; §4 lists them. Each subscription is its own entry (`{ handler }`), and its
  unsubscribe removes exactly that entry, once: calling it twice no longer removes a second
  registration of the same function (today `indexOf` does, `in-memory-event-bus.ts:220-225`), and an
  unsubscribe kept from before `clear()` cannot remove a later registration. The unsubscribe reads
  the current array from the map, not a captured one.
- **Why:** publish stays allocation-free (writes are rare, publishes are hot); one rule for sync,
  `async: true` and the observed path, which all take the array as an argument.
- **Test home:** `in-memory-event-bus.test.ts` (self-unsubscribe: next subscriber receives;
  unsubscribe another mid-dispatch: still called this time, not next; subscribe mid-dispatch: not
  called this time; async mode same; observed mode same; one function subscribed twice and one
  unsubscribe called twice → one registration left; unsubscribe after `clear()` and re-subscribe →
  no-op).

### 3.6 `send` and `comment` on a closed connection drop (V13-314, D5 part 2)

- **Decision:** the behaviour stays — a closed connection drops — and the contract says so:
  `ISseConnection.send` and `comment` "do nothing once the connection is closed; check `isOpen`". A
  frame that cannot be encoded (D1, `data: undefined`) still throws on an **open** connection; on a
  closed one the frame is never built, so nothing throws.
- **Why:** a connection closes when the client goes away, at any moment between a check and a send;
  throwing would turn every disconnect race into an application error. `SseChannel.publish` already
  skips closed members.
- **Test home:** `sse-connection.test.ts` (send/comment after close: no throw, nothing enqueued).

### 3.7 The `common` JSDoc edit (D6)

- **Decision:** `packages/common/src/services/sse.ts` JSDoc only — `SseMessage.data` (line rule, and
  `:35-38`, which says local delivery swallows a failure while the backplane throws: both now throw
  from `publish`), `SseMessage.id` / `event` / `retry` (refused values), `ISseConnection.send`
  (`@throws {TypeError}` for an unencodable message on an open connection; dropped when closed),
  `comment` (lines), `SseChannel.publish` (`:117-123`, a new `@throws {TypeError}`). No type
  changes. Out-of-lane (Pipeline owns `common`), approved by the maintainer on 2026-12-05.
- **Why:** C1 and C2 are lies in the contract itself; a README alone leaves them in every editor
  hover.
- **Test home:** none (JSDoc); the docs-claims pass checks each sentence against D1/D5.

### 3.8 The `IEventBus` contract states the delivery rule (plan review 1, L6, D8)

- **Decision:** `packages/common/src/services/events.ts` JSDoc only (`IEventBus` and `subscribe`,
  `:60-83`): a publish is delivered to the handlers subscribed when it was called; subscribing or
  unsubscribing during dispatch takes effect from the next publish; an unsubscribe removes only its
  own subscription. No type changes. Out-of-lane like D6, approved by the maintainer on 2026-12-05.
- **Why:** the rule belongs in the contract every bus implements, not only in one README.
- **Test home:** none (JSDoc); D5's tests assert the rule on `InMemoryEventBus`.

### 3.9 A token limit at parse, and the node counter without recursion (security re-audit, D9)

- **Decision:** a new `GraphqlPluginOptions.maxTokens` (default `15_000`, `0` disables) is passed to
  graphql's own `parse(source, { maxTokens })` in `prepareDocument`
  (`packages/graphql-plugin/src/execution/executor.ts:217`), the one parse every transport shares. A
  document over the limit gets the existing 400 parse-error outcome before validation runs. The
  value is validated like `maxNodes` (a safe integer ≥ 0, else `GraphqlService` throws at
  registration). `countResolvedFields` (`security/max-nodes.ts`) becomes an explicit-stack walk like
  `operationDepth` (D2). Approved by the maintainer on 2026-12-05 (option A of three).
- **Why:** the re-audit of `f303416c0` found that a ~10,000-fragment chain overflows graphql's own
  `NoFragmentCycles` rule and a ~2,000-fragment chain overflows the `maxNodes` counter, answering
  500 (HTTP, SSE) or nothing (WebSocket). Bounding the document at parse stops the cost before any
  validation rule runs; 15,000 is graphql-java's default, the standard introspection query is 163
  tokens and a 2,000-fragment chain is 21,992.
- **Test home:** `executor.test.ts` or `graphql-service.test.ts` (option refusal table, the limit
  passed to parse, `0` disables), `max-nodes.test.ts` (a 10,000-fragment chain counted without
  throwing), `graphql-security-e2e.test.ts` (a 2,000-fragment chain with `maxNodes` set and a
  20,000-token document at defaults answer 400, not 500).

### 3.10 A nesting limit before parse, and no stack overflow reaches the client (security re-audit 3, D10)

- **Decision:** a new `GraphqlPluginOptions.maxNestingDepth` (default `200`, `0` disables) is
  checked in `prepareDocument` before `parse`, by an internal non-recursive scan of the source
  (`packages/graphql-plugin/src/security/nesting-limit.ts`, not exported from `src/index.ts`) that
  counts `{` and `[` nesting outside strings, block strings and comments. A document over the limit
  gets the parse-error outcome with `Document nesting exceeds <n> levels`; the same limit bounds the
  object/array nesting of `variables` (`Variables nesting exceeds <n> levels`, re-audit 4), and
  `isExposable` masks an error whose message is the engine's stack overflow. Validated like
  `maxNodes`. Separately, a stack-overflow `RangeError` (message `Maximum call stack size exceeded`;
  other `RangeError`s propagate, code review 6) thrown by `runtime.parse` or `runtime.validate`
  becomes a fixed client error, `Document is too complex to process`, through the same outcome path
  (never a 500, never the engine's message), and is not cached. Approved by the maintainer on
  2026-12-05 (option A of three).
- **Why:** re-audit 3 of `ee96116d3` found two copies of an ~800-level selection (~4,800 tokens)
  overflow graphql@16.15.0 `OverlappingFieldsCanBeMerged` inside the default token budget (HTTP/SSE
  500, WS silent), and parser recursion inside the budget answered with the engine's stack-overflow
  message. A nesting bound at parse is how two established servers bound this (`maxRuleDepth` 500,
  `MaxAllowedRecursionDepth` 200); the guard makes "no 500" hold for any recursive rule a bound
  misses.
- **Test home:** `nesting-limit.test.ts` (strings, block strings, escapes, comments, early exit),
  `executor.test.ts` (refusal before parse; `RangeError` from a fake `parse`/`validate` → the fixed
  error, not cached; other errors unchanged), `graphql-service.test.ts` (option refusal table),
  `graphql-security-e2e.test.ts` (the duplicated deep selection and a 3,000-level nesting at
  defaults answer the client error, not 500).

### 3.11 The graphql floor is 16.6, and both token keys are passed (code review 5, D11)

- **Decision:** `packages/graphql-plugin/package.json` peer range and devDependency become `^16.6.0`
  (graphql 16.6.0 added the parser token limit). `prepareDocument` passes
  `{ maxLexicalTokens: n, maxTokens: n }`: 16.6–16.14 read `maxTokens`, 16.15 and later read
  `maxLexicalTokens` (`maxTokens` is deprecated there, removed in v18). The docs state that an
  injected `graphqlModule` must honour the option. `apps/graphql-demo` and the CLI client template
  keep `^16` (other lanes' files; both resolve 16.15): deferred to M143e, the next CLI-lane letter
  (maintainer, 2026-12-05). Approved by the maintainer on 2026-12-05 (option A of three).
- **Why:** on graphql 16.0–16.5 the documented default silently did nothing.
- **Test home:** `executor.test.ts` (both keys reach `parse`).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none for implementors of a published interface. Behaviour changes,
each with a `CHANGELOG.md` entry and an upgrade note, ship in minor `0.14.0`: SSE `send`/`publish`
throw `TypeError` for an `id`/`event` with a line break, a non-string `id`/`event` or an invalid
`retry`; `channel.publish` now throws for any unencodable message (circular, `undefined` or `bigint`
data) where local-only delivery used to swallow it; `SsePlugin({ retryMs })` is validated; a refused
backplane message is dropped and logged; an event handler subscribed during dispatch no longer
receives the in-flight event, an unsubscribed handler that had not run yet still receives it, and a
repeated unsubscribe removes only its own registration; `createDepthLimitRule` refuses fragment-deep
documents it used to serve, and no longer counts an inline fragment as a level; a WebSocket route
with heartbeats on no longer receives the heartbeat echo.

| Exported symbol                          | Kind            | Consumer / real code path that READS it                                            |
| ---------------------------------------- | --------------- | ---------------------------------------------------------------------------------- |
| `GraphqlContextInput.requestContext`     | interface field | the application's `buildContext` (`options.ts:389`), built by `#buildContextValue` |
| `createDepthLimitRule` (changed visitor) | function        | `GraphqlService` validation rules (`graphql-service.ts:391`)                       |

No symbol is added to or removed from any `src/index.ts`. `encodeSseMessage`, `encodeSseComment` and
the depth helper stay internal.

### 4.1 Options — every option names its consumer

| Option                        | Consumer                                  | Behavior (per implementation)                                     |
| ----------------------------- | ----------------------------------------- | ----------------------------------------------------------------- |
| `heartbeatPayload` (existing) | heartbeat sweep + new inbound echo filter | sent each tick; an inbound text frame equal to it is dropped (D4) |
| `maxDepth` (existing)         | `createDepthLimitRule`                    | now counts through fragment spreads (D2)                          |
| `buildContext` (existing)     | `GraphqlService.execute` / `subscribe`    | input now carries `requestContext` where the default context does |
| `maxTokens` (new, D9)         | `prepareDocument` → graphql `parse`       | documents over the limit get the 400 parse error; `0` disables    |
| `maxNestingDepth` (new, D10)  | `prepareDocument` → nesting scan          | documents nested deeper get the parse-error outcome; `0` disables |

## 5. Implementation files

| File                                                                       | Purpose                                                                  |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `packages/sse-plugin/src/utils/sse-frame.ts`                               | line-terminator split for `data` and comments; `id`/`event` refusal (D1) |
| `packages/sse-plugin/src/channels/channel-registry.ts`                     | `publish` validates once before delivery and forward (D1)                |
| `packages/sse-plugin/src/services/sse-service.ts`                          | `retryMs` validation; remote-frame check and `warn` (D1)                 |
| `packages/sse-plugin/src/connection/sse-connection.ts`                     | JSDoc for D5 (behaviour unchanged)                                       |
| `packages/graphql-plugin/src/security/depth-limit.ts`                      | `Document`-level depth with fragment expansion (D2)                      |
| `packages/graphql-plugin/src/interfaces/options.ts`                        | `GraphqlContextInput.requestContext`, `buildContext` JSDoc (D3)          |
| `packages/graphql-plugin/src/services/graphql-service.ts`                  | `#buildContextValue` passes `requestContext` (D3)                        |
| `packages/websocket-plugin/src/services/websocket-service.ts`              | inbound heartbeat echo dropped (D4)                                      |
| `packages/websocket-plugin/src/interfaces/index.ts`                        | `heartbeatPayload` JSDoc (D4)                                            |
| `packages/events-plugin/src/bus/in-memory-event-bus.ts`                    | copy-on-write handler arrays (D5)                                        |
| `packages/common/src/services/sse.ts`                                      | JSDoc only (D6)                                                          |
| `packages/common/src/services/events.ts`                                   | JSDoc only (D8)                                                          |
| READMEs, AGENT_CARDs, `PUBLIC_API.md`, `CHANGELOG.md`, `docs/upgrading.md` | C1–C4 and the behaviour changes in §4                                    |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                             | src covered                             | Key assertions                                                                                                    |
| --------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `packages/sse-plugin/test/unit/sse-frame.test.ts`                     | `sse-frame.ts`                          | D1 per terminator and field; U+0000 in `id`; comment lines; the probe's cases → one event each by a WHATWG parser |
| `packages/sse-plugin/test/unit/channel-registry.test.ts`              | `channel-registry.ts`                   | refused message throws from `publish`; no member and no backplane forward receives it                             |
| `packages/sse-plugin/test/unit/sse-connection.test.ts`                | `sse-connection.ts`                     | open `send` of a refused message throws; closed `send`/`comment` no throw, nothing enqueued                       |
| `packages/graphql-plugin/test/unit/depth-limit.test.ts`               | `depth-limit.ts`                        | D2 cases incl. cycle, memo, deepest operation, inline fragment, disabled rule                                     |
| `packages/graphql-plugin/test/unit/graphql-service.test.ts`           | `graphql-service.ts`, `options.ts`      | probe queries through the route; `buildContext` input `requestContext` present / absent                           |
| `packages/graphql-plugin/test/unit/graphql-sse-handler.test.ts`       | `graphql-service.ts`                    | SSE `buildContext` input has `requestContext`                                                                     |
| `packages/sse-plugin/test/unit/sse-service.test.ts`                   | `sse-service.ts`                        | `retryMs` refusal; `deliverRemoteFrame` refusal logged without content                                            |
| `packages/sse-plugin/test/integration/backplane.test.ts`              | `sse-service.ts`, `channel-registry.ts` | injected `id`/`event`/`retry` from a remote frame reaches no member                                               |
| `packages/graphql-plugin/test/integration/graphql-ws-context.test.ts` | `graphql-service.ts`                    | WS `buildContext` input has no `requestContext`                                                                   |
| `packages/websocket-plugin/test/unit/websocket-service.test.ts`       | `websocket-service.ts`                  | D4 matrix (on/off, opted-out route, binary, behaviour chain, touch, request-bound mode)                           |
| `packages/events-plugin/test/unit/in-memory-event-bus.test.ts`        | `in-memory-event-bus.ts`                | D5 matrix in sync, async and observed modes                                                                       |

Every test is written failing-first against `4640db099`; each probe in §0.1 is re-run after the fix
and its output kept beside the before run.

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143u-protocols-lane
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage sse-plugin graphql-plugin websocket-plugin events-plugin common
pnpm run test:deno-lane
pnpm run ci:local --include compat --include node-build   # through setu-suite-queue, one at a time
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
pnpm run check:versions && pnpm run audit:ci && pnpm run check:browser
```

Then the code-review and docs-claims passes, the fresh-context security audit (§10), and the
CodeRabbit CLI until clean.

## 8. Risks & mitigations

- **An application that sends ids or event names with line breaks now gets a `TypeError`** → that
  traffic was already corrupt on the wire; the error names the field; CHANGELOG and upgrade note.
- **`maxDepth` refuses fragment-heavy documents it used to serve** → that is the fix; the refusal is
  the same validation error; the upgrade note says how to measure a client's deepest query.
- **An application that relied on receiving the `'ping'` echo** → only when it reused the heartbeat
  payload as its own message; documented, and a route can opt out of the heartbeat.
- **The `common` JSDoc edit crosses into the Pipeline lane** → JSDoc only, approved as D6; M143s is
  told of the edit so its own `common` changes merge around it.

## 9. Out of scope

- GraphQL cost analysis (per-field weights, list multipliers); `maxDepth` and `maxNodes` stay the
  two bounds.
- A `once()` helper on `IEventBus` — a `common` contract addition nobody asked for; self-unsubscribe
  now works.
- The SDK client's heartbeat code (CLI lane; already correct).
- Closing the rows: the `0.14.0` published re-run.

## 10. Design security review

The committed-tree security audit runs before merge, following
`.roo/skills/security-audit/SKILL.md`, in a fresh context handed only this plan, the branch, the
commit and the reports.

**Assets.** The integrity of an SSE stream a browser acts on (event type, id, data boundaries); the
GraphQL executor's CPU and resolver budget; delivery of domain events to every subscriber; the
request's abort signal and identity inside a custom GraphQL context; the WebSocket application's
message stream.

**Attackers and faults.** A user whose text is echoed into an SSE `data`, `id`, `event` or `retry`,
or a comment; a backplane writer (a compromised or older replica, or anyone who can write the
backplane topic); a client sending a deep document through fragments, fragment cycles, or a fragment
spread thousands of times; a handler that unsubscribes during dispatch; a client sending the
heartbeat payload as a message.

**Budgets.** None added: the depth walk is memoized per fragment and linear in the document; no
per-request or per-connection structure is introduced.

Obligations it probes, each with a positive control:

1. **No SSE injection.** For every terminator in `data`, `id`, `event` and a comment, through
   `send`, `channel.publish` and a backplane-received message, a WHATWG parser sees exactly the one
   event (or none, for a refused message) the caller meant.
2. **Depth is bounded through fragments.** Chained, repeated and cyclic fragments, inline fragments
   and multi-operation documents cannot exceed `maxDepth` resolver nesting; the walk terminates and
   stays linear on a document of many spreads. The introspection exemption (D7) holds only for the
   real `__schema`/`__type` field at an operation's top level: an alias, an operation name or a
   fragment named `__schema` gains nothing.
3. **Delivery.** No subscriber subscribed at publish time misses that event, whatever handlers do to
   the subscription list.
4. **Context.** `buildContext` sees the same request context the default context carries, and none
   on the WebSocket path.
5. **Heartbeat filter is narrow.** Only an exact text echo on a heartbeat-participating route with a
   non-empty payload is dropped; every other frame reaches the handler. Dropped echoes skip the
   ingress behaviour chain, so a client can send them at any rate within `maxMessageBytes` and idle
   rules; the audit confirms that costs no more than the touch and one string comparison per frame.
