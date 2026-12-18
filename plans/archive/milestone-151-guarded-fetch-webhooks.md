# Milestone 151 — Outbound requests to user-supplied URLs, and webhooks (`@setu-ts/runtime`, `@setu-ts/common`, `apps/webhooks`)

> **Status:** Planning. Branch: `feat/m151-guarded-fetch-webhooks`, cut from the ROADMAP commit
> `09392343a` so the section and the `!30`/`!35` renaming ship in this milestone's merge request.
> `develop` and `main` are protected — all work (implementation + fixes) stays on this one branch
> until it merges via a single merge request.

## 0. Objective & scope

An application that calls a URL a user or tenant supplied (a webhook endpoint, a callback, a link
preview) gets one framework-owned way to do it safely:
`IRuntimeServices.createGuardedFetch?(options)` returns a `fetch`-compatible function that refuses
internal addresses at the moment the socket picks its address (inside `lookup`), refuses IP-literal
targets before connecting, refuses redirects, is bounded in time and response size, and lets through
only exact trusted origins named in configuration. It is offered on Node, Deno and Bun and absent on
Workers, whose platform already refuses private targets. Sending and receiving webhooks is then
shown, not shipped: `apps/webhooks` composes existing plugins and the guarded fetch into a Standard
Webhooks sender and receiver, and `docs/webhooks.md` covers both directions.

- **In scope:** the D1–D3 guard (ROADMAP M151 rows 1–2), a docs page on outbound requests (row 3),
  `apps/webhooks` with its walkthrough and every example listing (rows 4–5), `docs/webhooks.md`
  rewritten for both directions, READMEs/agent cards/`PUBLIC_API.md`/`CHANGELOG.md`, the ROADMAP row
  and CLAUDE.md status flip, plan archived; the four leftover `m151` fixture prefixes renamed by
  subject (§3.10).
- **NOT this milestone:** a webhooks plugin (maintainer decision 2026-12-17: none); an egress proxy
  shipped by Setu (documented as a second layer only); a guard inside any runtime's built-in
  `fetch`; a per-job retry delay in `queue-plugin` (the example re-adds the job with `delayMs`,
  §3.9; no milestone owns a queue change — raise one only if the example review asks for it).

## 1. Contracts verified from SOURCE (not names)

| Reference                                  | Source (file:line)                                                                                                                                                                                                                                                                                                                                                                                                                              | Verified surface / fact                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IRuntimeServices` optional members        | `packages/common/src/runtime.ts:379`, `:518` (`createDnsResolver?`), `:613` (`waitUntil?`)                                                                                                                                                                                                                                                                                                                                                      | Optional, absent-not-no-op members are the established pattern for per-platform capabilities; `createGuardedFetch?` follows `createDnsResolver?`.                                                                                                                                                                                 |
| `IDnsResolver.resolveHost`                 | `packages/common/src/runtime.ts:318`                                                                                                                                                                                                                                                                                                                                                                                                            | `resolveHost(hostname): Promise<readonly string[]>` — A + AAAA literals; rejects only when both families fail.                                                                                                                                                                                                                    |
| `DnsResolverOptions` / `createDnsResolver` | `packages/common/src/runtime.ts:326`, `:518`                                                                                                                                                                                                                                                                                                                                                                                                    | `{ servers, timeoutMs }`; throws `RangeError` on invalid options — the precedent for option validation here.                                                                                                                                                                                                                      |
| Runtime factories                          | `packages/runtime/src/adapters/node/node-runtime.ts:251-299`, `deno/deno-runtime.ts:124-289`, `bun/bun-runtime.ts:130-213`, `workers/cf-runtime.ts:62`                                                                                                                                                                                                                                                                                          | Each factory takes injected `dns`/`createDnsResolver` and lists them in the returned services; Workers omits them by comment at `cf-runtime.ts:62`.                                                                                                                                                                               |
| Static `node:` imports in `runtime`        | `packages/runtime/src/adapters/node/node-http2-listener.ts:40-49`, `shared/node-dns-resolver.ts:14`, `diagnostics/node-local-diagnostics-listener.ts:1`                                                                                                                                                                                                                                                                                         | `runtime` already imports `node:http`, `node:net`, `node:dns/promises` statically; a new `node:http`/`node:https`/`node:dns` import is within precedent.                                                                                                                                                                          |
| `runtime` dependencies                     | `packages/runtime/package.json` (`dependencies`)                                                                                                                                                                                                                                                                                                                                                                                                | `@hono/node-server`, `@setu-ts/common`; adding `ipaddr.js` changes the manifest → `release:verify` runs.                                                                                                                                                                                                                          |
| Error classes in `common`                  | `packages/common/src/errors/optional-dependency.ts:43`, `errors/queue.ts:23`                                                                                                                                                                                                                                                                                                                                                                    | Named errors with `override readonly name` live under `common/src/errors/`.                                                                                                                                                                                                                                                       |
| SDK fetch seam                             | `packages/sdk/src/http/contracts.ts:233`                                                                                                                                                                                                                                                                                                                                                                                                        | `readonly fetch?: (input: RequestInfo, init?: RequestInit) => Promise<Response>` — a `(input: string \| URL \| Request, init?) => Promise<Response>` is assignable.                                                                                                                                                               |
| Existing address helpers                   | `packages/auth-plugin/src/utils/loopback.ts:19`, `packages/http-security-plugin/src/middleware/normalize-ip.ts:95`                                                                                                                                                                                                                                                                                                                              | Exact-name loopback check and an internal IPv6 normaliser; neither classifies ranges, so nothing is reused or duplicated.                                                                                                                                                                                                         |
| No user-URL fetch today                    | `grep "fetch(" packages/*/src` (survey 2026-12-17)                                                                                                                                                                                                                                                                                                                                                                                              | Every outbound `fetch` in `src` targets a configured, registry or fixed URL; no plugin needs to adopt the guard in this milestone.                                                                                                                                                                                                |
| Outbox                                     | `packages/messaging-plugin/src/interfaces/index.ts:350` (`outbox?`), `:1380` (`IOutbox.write(scope, definition, payload, input?)`, `dispatch()`); `packages/database-plugin/src/outbox/database-outbox-store.ts:514`                                                                                                                                                                                                                            | Write inside `db.transaction((uow) => outbox.write(uow, …))`, `dispatch()` after commit; relay needs `SchedulerPlugin`. Working use: `apps/ai-chat/src/modules/chat/chat.usage.ts:38`.                                                                                                                                            |
| Integration events                         | `packages/messaging-plugin/src/integration/definition.ts:84`, `integration/subscribe.ts:149` (inbox overload), `:205`                                                                                                                                                                                                                                                                                                                           | `defineIntegrationEvent({ type, version, topic: '…v1', parse })`; `onIntegrationEvent(def, handler, { inbox… })` passed to `MessagingPlugin({ subscriptions })`.                                                                                                                                                                  |
| Queue                                      | `packages/common/src/services/queue.ts:159` (`AddJobOptions`: `delayMs`, `maxAttempts`, `timeoutMs`, `priority`, `headers`), `:288` (`IQueue.add/process`)                                                                                                                                                                                                                                                                                      | No per-job retry delay: a throw retries on the plugin-wide schedule. The example therefore returns normally and re-adds with `delayMs` (§3.9).                                                                                                                                                                                    |
| Scheduler                                  | `packages/scheduler-plugin/src/interfaces/index.ts:104` (`jobs`), `:225` (`trigger: 'every'`)                                                                                                                                                                                                                                                                                                                                                   | Cleanup job declared as `{ trigger: 'every', name, intervalMs, handler }`.                                                                                                                                                                                                                                                        |
| Field encryption                           | `packages/database-plugin/src/interfaces/index.ts:366`, `:475`, `:499`; `packages/secrets-plugin/src/interfaces/index.ts:249`, `:289`; test `packages/database-plugin/test/integration/field-encryption.test.ts:50`                                                                                                                                                                                                                             | Text columns encrypted with AES-256-GCM on every adapter including memory; reads decrypt; keyring from `SecretsPlugin({ fieldKeys })`.                                                                                                                                                                                            |
| Multi-tenancy                              | `packages/multi-tenancy-plugin/src/interfaces/index.ts:128`; `packages/common/src/services/tenancy.ts:99`, `:127`                                                                                                                                                                                                                                                                                                                               | Header resolver; `getRepository(ctx, …)` in handlers, `getRepositoryFor(tenantId, …)` in jobs. Use: `apps/multi-tenant/setu.config.ts:18`.                                                                                                                                                                                        |
| Example conventions                        | `apps/data-retention/{main.ts,setu.config.ts,smoke.ts,package.json}`; `scripts/check-apps.ts:78`, `:103-138`                                                                                                                                                                                                                                                                                                                                    | `check-apps` discovers `apps/*`, needs `start` + `smoke`, runs `check`, `smoke`, `test`.                                                                                                                                                                                                                                          |
| Example listings                           | `docs/examples.md:23` + sections (gate `scripts/check-docs.ts:1459`); `docs/cli.md:113`; `apps/README.md:40` (gate `check-docs.ts:2567`); `packages/cli/src/examples/catalog.ts:2-19`; `manifest.ts` (`pnpm run examples:manifest`); `packages/cli/test/unit/examples.test.ts:99`; `scripts/check-deploy.ts:70-122` (+ `test/deploy-gate.test.ts:51`); `test/guide-fence-compiler.test.ts:169` (`total`); `website/src/lib/example-start.ts:10` | Every list the new example joins.                                                                                                                                                                                                                                                                                                 |
| `standardwebhooks` 1.4.2                   | npm tarball `dist/index.mjs`, `index.d.ts` (read 2026-12-17)                                                                                                                                                                                                                                                                                                                                                                                    | `new Webhook(secret)` (`whsec_` base64); `sign(msgId, Date, payload): 'v1,<b64>'`; `verify(payload, headers)` splits `webhook-signature` on spaces and accepts any match; ±300 s timestamp tolerance; throws `WebhookVerificationError`. No runtime dependencies; MIT; published 2026-12-04 (past the 1-day `minimumReleaseAge`). |
| `ipaddr.js` 2.5.0                          | npm tarball `lib/ipaddr.js` (probe 2026-12-17)                                                                                                                                                                                                                                                                                                                                                                                                  | `parse`, `kind()`, `range()`, `isIPv4MappedAddress()`, `toIPv4Address()`, `match(parseCIDR('2000::/3'))`; zero deps; MIT; published 2026-08-04.                                                                                                                                                                                   |

**Plan-time probes (2026-12-17, Node 24.22.1, Deno 2.9.6, Bun 1.4.5; scripts kept in the session
scratchpad, results restated here):**

1. A `lookup` on `http.request` **decides the address**: `decide.invalid` with a lookup answering
   `127.0.0.1` reached a 127.0.0.1 listener; lookup called once, with `{ all: true }` on all three.
2. **Literal hosts skip `lookup`** on all three: `127.0.0.1`, `[::1]`, `[::ffff:127.0.0.1]` and the
   non-standard `127.1`, `0177.0.0.1`, `0x7f.1`, `2130706433` reached the loopback listener with
   zero lookup calls (the request URL is canonicalised by the WHATWG parser first).
3. **WHATWG canonicalisation**: `127.1`, `0177.0.0.1`, `0x7f.1`, `2130706433` → `127.0.0.1`;
   `[::ffff:127.0.0.1]` → `[::ffff:7f00:1]`; `0` → `0.0.0.0`; `169.254.169.254.` →
   `169.254.169.254`. The guard classifies `new URL(input).hostname`, the same string `node:http`
   connects to.
4. **D3 classification** gives refuse for 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, 0/8,
   100.64/10, 192.0.0/24, 198.18/15, multicast, broadcast, `::1`, `::`, `::ffff:7f00:1`, `::7f00:1`,
   `64:ff9b::/96`, `64:ff9b:1::/48`, `fd00:ec2::254`, `fc00::/7`, `fe80::/10`, `ff00::/8`,
   `2001:db8::/32`, 6to4 `2002::/16`, Teredo `2001::/32`; allow for `8.8.8.8`, `::ffff:8.8.8.8`,
   `2606:4700::1111`, `2001:4860:4860::8888`.
5. **Deno permissions**: a `node:https` request with a `node:dns` lookup to example.com succeeded
   under `--allow-net` alone.

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                 | Resolution (picked side)                                                 | Doc deliverable (same PR)                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| C1  | `docs/webhooks.md:14-16` documents a hex HMAC over `timestamp.bytes`, its own format; ROADMAP M151 D2 picks Standard Webhooks.                                                           | Standard Webhooks (D2).                                                  | `docs/webhooks.md` rewritten for both directions in Standard Webhooks format.               |
| C2  | ROADMAP row 4 says the endpoint is disabled "after repeated failure" and `retry-after` is honoured, but `AddJobOptions` (`common/src/services/queue.ts:159`) has no per-job retry delay. | The example implements both in application code (§3.9); no queue change. | The README walkthrough states that the delivery job schedules its own next attempt and why. |

## 3. Design decisions

D1–D3 are the maintainer's (2026-12-17) and are not re-opened. §3.4, §3.5 and §3.10 were new; the
maintainer approved each as recommended on 2026-12-17.

### 3.1 Contract: `IRuntimeServices.createGuardedFetch?(options?)` in `common`

- **Decision:** add to `packages/common/src/runtime.ts`:
  `createGuardedFetch?(options?: GuardedFetchOptions): GuardedFetch`, with
  `type GuardedFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>` and
  `GuardedFetchOptions` (§4.1). Optional member, absent on Workers; set on Node, Deno and Bun.
  Invalid options throw `RangeError` at creation, like `createDnsResolver`.
- **Why:** an optional member is how the contract already says "not on this platform"
  (`createDnsResolver?`, `waitUntil?`); a `fetch`-shaped function drops into `ClientOptions.fetch`
  and any library that takes a `fetch`.
- **Test home:** `common/test/unit/guarded-fetch-contract.test.ts` (type-level assignability to the
  SDK seam), runtime wiring tests (§6).

### 3.2 Mechanism: `node:http`/`node:https` with a validating `lookup` (D1)

- **Decision:** `packages/runtime/src/adapters/shared/guarded-fetch.ts` builds one request per call
  with `agent: false` (a fresh connection, so every connection passes `lookup`) and a `lookup` that
  resolves through `options.resolver.resolveHost` when given, else `node:dns`
  `lookup({ all: true })`, classifies every address (§3.3) and answers the callback in both the
  `all` and single forms (probe 1 shows `all: true` on every runtime; the single form is kept for
  safety). Before connecting, the URL is parsed with `new URL`, only `http:`/`https:` pass, and a
  hostname that is an IP literal (brackets stripped, `net.isIP`) is classified directly (probe 2:
  lookup never runs for it). The request is normalised once through `new Request(input, init)`:
  method, headers (`host` dropped, as `fetch` forbids it), body read as bytes. TLS verification is
  Node's default. The same file serves all three runtimes.
- **Why:** probes 1–2 on all three runtimes; dispatcher-based guards fail open on Bun (ROADMAP).
- **Test home:** `guarded-fetch.test.ts` (seam), `guarded-fetch-real.test.ts`,
  `guarded-fetch-bun-deno.test.ts`.

### 3.3 Address classification on `ipaddr.js` (D3)

- **Decision:** `packages/runtime/src/adapters/shared/address-policy.ts` exports (internally)
  `isPublicAddress(literal: string): boolean` and `addressRangeOf(literal)` for the error text:
  `ipaddr.parse`; an IPv4-mapped IPv6 address is unmapped and judged as IPv4; IPv4 passes only when
  `range() === 'unicast'`; IPv6 only when `range() === 'unicast'` and inside `2000::/3`. Unparseable
  input is refused. No Setu-written parser.
- **Why:** D3; probe 4 table. 6to4 and Teredo are refused as a consequence (they embed IPv4
  addresses); documented.
- **Test home:** `address-policy.test.ts` iterates one data table (probe 4's cases plus the OWASP
  minimum deny set) — the set lives in the test, not in prose.

### 3.4 A name that resolves to some public and some refused addresses — NEW, to the maintainer

- **Decision (maintainer, 2026-12-17):** refuse the whole request when any resolved address is
  refused, naming the first refused address.
- **Why:** an internal address in a public answer is a misconfiguration or an attack, and the
  refusal is visible at endpoint registration in the example; matches request-filtering-agent, the
  Node library whose rule D3 copies. The alternative (drop refused addresses, connect to the rest)
  is equally safe because `lookup` pins the address, and is what ssrf_filter, Advocate and
  Smokescreen do.
- **Test home:** `guarded-fetch.test.ts` "mixed answer".

### 3.5 Default bounds — NEW, to the maintainer

- **Decision (maintainer, 2026-12-17):** `timeoutMs` default `30_000`, covering connection, request,
  response headers and the full body read; `maxResponseBytes` default `1_048_576` (1 MiB). Both
  overridable; `0` is refused (`RangeError`), so a guarded call is never unbounded.
- **Why:** Standard Webhooks recommends a 15–30 s request timeout; Svix uses 30 s. No surveyed guard
  sets a body cap by default, but an unbounded body from a URL a user chose is a memory
  denial-of-service, and webhook responses are not read for content.
- **Decision (maintainer, 2026-12-18, re-audit R1, option A):** `maxRequestBytes` default
  `1_048_576`, validated like `maxResponseBytes`; a larger request body rejects with
  `'request-too-large'` before anything is sent. Every buffered request chunk checks the deadline
  and yields, so a synchronous body source cannot starve the time bound or the abort.
- **Why:** the guard bounds requests a user can steer; a response cap without a request cap left a
  relayed upload unbounded in memory (1.7 GiB inside a 1 s bound in the re-audit).
- **Test home:** `guarded-fetch.test.ts` "defaults", "timeout", "response too large", "request too
  large".

### 3.6 Refusals: one named error in `common`

- **Decision:** `OutboundRequestRefusedError` in `packages/common/src/errors/outbound-request.ts`,
  `name = 'OutboundRequestRefusedError'`, `reason: OutboundRefusalReason` =
  `'protocol' | 'address' | 'redirect' | 'response-too-large' | 'request-too-large' | 'credentials'`,
  `origin: string` (never the path or query, which may carry tokens), `address?: string` for
  `'address'`, `status?: number` for `'redirect'` and a declared-length `'response-too-large'`. A
  URL with credentials is a `'credentials'` refusal (maintainer, 2026-12-18, re-audit R2, option A);
  an unparseable URL is a `TypeError` with a fixed message that carries none of the input. The
  message names the rule. A timeout rejects with `DOMException('…', 'TimeoutError')` and a caller
  abort with `signal.reason` — the same shapes `fetch` and `AbortSignal.timeout` produce, so caller
  code handles both fetches alike.
- **Why:** callers (the example's delivery job) branch on `reason`: an `'address'` refusal is
  permanent, a timeout is retryable. It lives in `common` because application code and other
  packages catch it, and `common` already holds the named errors.
- **Test home:** `common/test/unit/outbound-request-refused.test.ts`; each reason driven in
  `guarded-fetch.test.ts`.

### 3.7 Redirects, trusted origins, body size

- **Decision:** a response with status 301, 302, 303, 307 or 308 rejects with reason `'redirect'`
  (the socket is destroyed, body unread), whatever `init.redirect` says. `trustedOrigins` are exact
  origins (`new URL(x).origin === x` is required at creation, else `RangeError`); a request whose
  origin is listed skips address classification only — protocol, redirect, size and time rules still
  apply. `maxResponseBytes` refuses a declared `Content-Length` above it before reading, and
  otherwise errors the body stream with `'response-too-large'` once the count passes it.
- **Why:** D1 (redirects refused; trusted origins from configuration only); Standard Webhooks treats
  3xx as failure.
- **Test home:** `guarded-fetch.test.ts`, `guarded-fetch-real.test.ts`.

### 3.8 Runtime wiring

- **Decision:** `createNodeRuntimeServices`, `createDenoRuntimeServices` and
  `createBunRuntimeServices` set `createGuardedFetch` (injectable parameter, default the shared
  implementation, as `createDnsResolver` is); `createCloudflareRuntimeServices` omits it and the
  comment at `cf-runtime.ts:62` lists it. Deno needs `--allow-net` only (probe 5).
- **Test home:** `create-runtime-services.test.ts`, `cf-runtime.test.ts` (key absent), runtime
  `barrel-exports.test.ts` unchanged (nothing new exported from `runtime`).

### 3.9 `apps/webhooks` composition

- **Decision:** one app, existing plugins only — `RuntimePlugin`, `ConfigPlugin`, `LoggerPlugin`,
  `ValidationPlugin`, `MultiTenancyPlugin` (header resolver), `SecretsPlugin({ fieldKeys })`,
  `DatabasePlugin({ type: 'memory', encryption })`, `MessagingPlugin({ outbox, subscriptions })`,
  `SchedulerPlugin({ jobs })`, `QueuePlugin()`.
  - **Endpoints per tenant** (`WebhookEndpoint`: `url`, `secret`, `previousSecret`,
    `previousSecretUntil`, `status`, `failureCount`): both secrets encrypted fields. Registering
    validates the URL with `new URL` and `http:`/`https:` only; no address check at registration
    (the guard checks at send time, where it counts).
  - **Order change through the outbox:** `POST /orders`, `PATCH /orders/:id` write the order and
    `outbox.write(uow, orderChanged, …)` in one transaction, then `dispatch()`.
  - **Fan-out:** `onIntegrationEvent(orderChanged, …, { inbox })` creates one `WebhookDelivery` per
    enabled endpoint of the tenant (`webhook-id` = `msg_<envelope id>_<endpoint id>`, stable across
    retries) and `queue.add('webhook-delivery', { tenantId, deliveryId }, { maxAttempts: 1 })`.
  - **Delivery job:** signs with `Webhook.sign` per active secret, space-joined (rotation); POSTs
    with the guarded fetch (`timeoutMs: 15_000`); `2xx` → delivered, `failureCount` reset; `410` →
    endpoint disabled; `OutboundRequestRefusedError` → delivery `refused`, no retry; anything else
    (3xx included, timeouts) → failed attempt, next attempt re-added with `delayMs` from
    `retry-after` (seconds or HTTP date, capped at 24 h) or the backoff schedule; after the last
    attempt, and when `failureCount` reaches its limit, the endpoint is disabled. The job returns
    normally in every case, so the queue's own retry never runs (§2 C2).
  - **Delivery log, redelivery, cleanup:** `GET /deliveries`, `POST /deliveries/:id/redeliver`
    (re-adds the job, same `webhook-id`); a scheduler `every` job deletes deliveries past retention.
  - **Receiver in the same app:** `POST /receiver` verifies with `Webhook.verify` over
    `IRequest.bytes()`, de-duplicates on `webhook-id`, answers `204`. The sender reaches it through
    `WEBHOOKS_TRUSTED_ORIGINS` (config), so the smoke run proves both ends.
  - **Smoke:** starts the app on a free port, registers an endpoint at the receiver's trusted origin
    and one at `http://localhost:<port>/receiver` (not trusted), changes an order, and asserts the
    first delivery `delivered` with a verified receipt and the second `refused` with reason
    `'address'`; then rotates the secret and asserts a delivery verifies under both secrets.
- **Why:** ROADMAP rows 4–5; no plugin; the smoke run is the end-to-end proof.
- **Test home:** `apps/webhooks/smoke.ts`, `apps/webhooks/test/*.test.ts`.

### 3.10 Leftover `m151` test-fixture prefixes

- **Decision (maintainer, 2026-12-17):** rename the four prefixes from the decorator-ergonomics
  change (`!30`) by subject — `write_stamps_` and `write_stamps_run_`
  (`packages/database-plugin/test/integration/write-stamps-postgres.test.ts:45,138`),
  `decorated_cache:` (`packages/decorator-plugin/test/integration/caching.test.ts:252`),
  `decorated_tx_evict:`
  (`packages/decorator-plugin/test/integration/decorated-transaction-cache.test.ts:117`).
- **Why:** `m151` now names this milestone; tests are named by subject.
- **Test home:** the four suites themselves (each prefix is a unique-per-run namespace only).

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** none — `createGuardedFetch` is an optional member of
`IRuntimeServices`; a custom runtime that omits it still conforms. Ships in minor `0.14.0`.

| Exported symbol                                            | Kind             | Consumer / real code path that READS it                                                    |
| ---------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------ |
| `GuardedFetch` (`@setu-ts/common`)                         | type             | Return type of `createGuardedFetch`; the example's delivery service holds one.             |
| `GuardedFetchOptions` (`@setu-ts/common`)                  | type             | Parameter of `createGuardedFetch`; read by `runtime/src/adapters/shared/guarded-fetch.ts`. |
| `IRuntimeServices.createGuardedFetch?` (`@setu-ts/common`) | interface member | Implemented by the Node, Deno, Bun factories; called by `apps/webhooks`.                   |
| `OutboundRequestRefusedError` (`@setu-ts/common`)          | class            | Thrown by `guarded-fetch.ts`; caught by the example's delivery job (`reason` branches).    |
| `OutboundRefusalReason` (`@setu-ts/common`)                | type             | Type of `OutboundRequestRefusedError.reason`; the example switches on it.                  |

`@setu-ts/runtime` exports nothing new: `guarded-fetch.ts` and `address-policy.ts` are internal.

### 4.1 Options — every option names its consumer

| Option                               | Consumer                        | Behavior (per implementation)                                                                                     |
| ------------------------------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `trustedOrigins?: readonly string[]` | `guarded-fetch.ts` origin check | Exact origins skip address classification only; a non-origin string throws `RangeError`. Same on Node, Deno, Bun. |
| `timeoutMs?: number`                 | `guarded-fetch.ts` timer        | Default 30 000 (§3.5); positive integer ≤ 2 147 483 647 else `RangeError`; rejects with `TimeoutError`.           |
| `maxResponseBytes?: number`          | `guarded-fetch.ts` body counter | Default 1 MiB (§3.5); positive integer else `RangeError`.                                                         |
| `maxRequestBytes?: number`           | `guarded-fetch.ts` body buffer  | Default 1 MiB (§3.5); positive integer else `RangeError`; a larger body is refused before sending.                |
| `resolver?: IDnsResolver`            | `guarded-fetch.ts` lookup       | When given, `resolveHost` answers the lookup (e.g. `runtime.createDnsResolver({...})`); else `node:dns` `lookup`. |

Per-call `init.signal` aborts the request; per-call `init.redirect` is ignored (§3.7).

## 5. Implementation files

| File                                                                                  | Purpose                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/common/src/runtime.ts`                                                      | `GuardedFetch`, `GuardedFetchOptions`, `createGuardedFetch?` with JSDoc.                                                                                                                                                                                                                                     |
| `packages/common/src/errors/outbound-request.ts`                                      | `OutboundRequestRefusedError`, `OutboundRefusalReason`.                                                                                                                                                                                                                                                      |
| `packages/common/src/index.ts`                                                        | Barrel exports of the four new symbols.                                                                                                                                                                                                                                                                      |
| `packages/runtime/src/adapters/shared/address-policy.ts`                              | D3 classifier on `ipaddr.js`.                                                                                                                                                                                                                                                                                |
| `packages/runtime/src/adapters/shared/guarded-fetch.ts`                               | The guard; internal seam `createGuardedFetchWith(deps)` (request function, lookup, classifier) for unit tests.                                                                                                                                                                                               |
| `packages/runtime/src/adapters/{node,deno,bun}/*-runtime.ts`, `workers/cf-runtime.ts` | Wiring (§3.8).                                                                                                                                                                                                                                                                                               |
| `packages/runtime/package.json`                                                       | `ipaddr.js` `^2.5.0` dependency (regenerated through `scripts/node-manifests.ts` if it owns the field).                                                                                                                                                                                                      |
| `apps/webhooks/**`                                                                    | The example: `README.md`, `main.ts`, `setu.config.ts`, `smoke.ts`, `package.json`, `tsconfig.json`, `src/modules/{endpoints,orders,deliveries,receiver}/…`, `test/…`.                                                                                                                                        |
| `docs/outbound-requests.md`                                                           | Row 3: the guard, the SDK seam, Workers, an egress proxy as a second layer.                                                                                                                                                                                                                                  |
| `docs/webhooks.md`                                                                    | Both directions, Standard Webhooks.                                                                                                                                                                                                                                                                          |
| Listings                                                                              | `docs/examples.md`, `docs/cli.md`, `apps/README.md`, `packages/cli/src/examples/catalog.ts` + regenerated `manifest.ts`, `packages/cli/test/unit/examples.test.ts`, `scripts/check-deploy.ts`, `test/guide-fence-compiler.test.ts` count, website docs navigation (every listing grepped at implementation). |
| Docs of record                                                                        | `PUBLIC_API.md` (runtime section + member table at `:1005`), `packages/runtime/README.md`, `AGENT_CARD.md`, `packages/common/README.md`, `CHANGELOG.md`, `docs/upgrading.md` (no step: additive), ROADMAP row, CLAUDE.md status.                                                                             |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                                                                                                            | src covered                                                  | Key assertions (and the signature each call type-checks against)                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/common/test/unit/outbound-request-refused.test.ts`                                                                                                         | `errors/outbound-request.ts`                                 | `name`, `reason`, `origin`, `address`/`status` per reason; message names the rule; no path or query in message or fields.                                                                                                                                                                                                                                                                                                                                                                                          |
| `packages/common/test/unit/guarded-fetch-contract.test.ts`                                                                                                           | `runtime.ts` (types)                                         | A `GuardedFetch` is assignable to `ClientOptions['fetch']` shape `(input: RequestInfo, init?) => Promise<Response>`.                                                                                                                                                                                                                                                                                                                                                                                               |
| `packages/runtime/test/unit/address-policy.test.ts`                                                                                                                  | `address-policy.ts`                                          | One table: every probe-4 row and OWASP's minimum set refused, public controls allowed, mapped addresses judged as IPv4, garbage refused.                                                                                                                                                                                                                                                                                                                                                                           |
| `packages/runtime/test/unit/guarded-fetch.test.ts`                                                                                                                   | `guarded-fetch.ts`                                           | Through `createGuardedFetchWith`: protocol refusal; literal refusal before the request function is called; lookup refusal (`all` and single forms); mixed answer (§3.4); resolver path; trusted origin skips classification but not redirect/size; redirect statuses refused, 304 not; `Content-Length` above cap; streamed overflow; timeout → `TimeoutError`; abort → `signal.reason`; `host` header dropped; option `RangeError`s; defaults.                                                                    |
| `packages/runtime/test/integration/guarded-fetch-real.test.ts`                                                                                                       | `guarded-fetch.ts`, `address-policy.ts` (real sockets, Node) | Real listener on 127.0.0.1/::1: refused for `localhost`, `127.0.0.1`, `127.1`, `0177.0.0.1`, `0x7f.1`, `2130706433`, `[::1]`, `[::ffff:127.0.0.1]`, `[::7f00:1]`, `[64:ff9b::7f00:1]`, `169.254.169.254`, a name resolved by an injected resolver to 10.0.0.1; positive controls: the trusted origin reaches the listener, and the seam with a classifier that calls 127.0.0.1 public reaches it (proves the refusal, not the network, stopped the others); a 302 from the listener refused; a 2 MiB body refused. |
| `packages/runtime/test/integration/guarded-fetch-bun-deno.test.ts` + `test/fixtures/guarded-fetch-probe.ts`                                                          | same, on Deno and Bun                                        | The bundled fixture (the `runtime-edges-bun-deno.test.ts` pattern) runs the real-listener cases under `deno run --allow-net` and `bun`; each arm runs when its binary is installed.                                                                                                                                                                                                                                                                                                                                |
| `packages/runtime/test/integration/guarded-fetch-public.test.ts`                                                                                                     | `guarded-fetch.ts`                                           | Guarded by `GUARDED_FETCH_PUBLIC_URL`: reaches a public HTTPS target with TLS verified (positive control); run for the evidence on all three runtimes.                                                                                                                                                                                                                                                                                                                                                             |
| `packages/runtime/test/unit/create-runtime-services.test.ts`, `cf-runtime.test.ts`, `node-runtime.test.ts`, `deno-runtime.test.ts`, `bun-runtime.test.ts` (extended) | runtime factories                                            | Member present on Node/Deno/Bun and uses the injected creator; absent on Workers.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `apps/webhooks/smoke.ts`, `apps/webhooks/test/*.test.ts`                                                                                                             | the example                                                  | §3.9 smoke; unit tests for retry-after parsing, signature rotation, 410 and failure-limit disable, redelivery keeping `webhook-id`, receiver refusing a bad signature and a replayed `webhook-id`.                                                                                                                                                                                                                                                                                                                 |

External-dep rule: `ipaddr.js` is a regular dependency imported statically (not optional, so no lazy
import); every test above runs the real library.

## 7. Verification gates

```bash
git branch --show-current   # feat/m151-guarded-fetch-webhooks
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage packages/common packages/runtime   # per-file ≥90% branch/function/line, ANSI-stripped
pnpm run ci:local --shard cli                         # catalog + examples test
pnpm run test:deno-lane
pnpm run check:apps                                   # apps/webhooks check, smoke, test
pnpm run check:docs
pnpm run release:publish --dry-run
pnpm run release:verify 0.13.0                        # runtime package.json changes
```

Plus the merge gate (`ci:local --include compat --include node-build`, `audit:ci`, `check:browser`,
website build for `docs/`), the guard probes on Node/Deno/Bun with positive controls (§6), the
code-review and docs-claims passes, and a **committed-tree security audit** in a fresh context
(`.roo/skills/security-audit/SKILL.md`): obligation probes for every refusal rule above with
positive controls, negative controls that remove each check (literal check, lookup check,
mapped-address unmapping, `2000::/3` test, redirect refusal, size cap) and watch a probe go red, and
the audit record in the merge request.

## 8. Risks & mitigations

- **A runtime changes whether `lookup` runs for a literal or decides the address** (Bun and Deno
  reimplement `node:http`) → the Deno/Bun real-listener suite fails on the next runtime upgrade; the
  literal check does not depend on `lookup` at all.
- **WHATWG URL and `node:http` disagree on a hostname** → the guard classifies `URL.hostname` and
  passes that same parsed URL to `request`, so both read one string; the non-standard literal cases
  cover it.
- **`ipaddr.js` changes a range name** → the classification table test pins every case.
- **A webhook endpoint behind a public name that later rebinds to an internal address** → checked at
  every connection, never at registration.
- **Deno permission drift** → probe 5 recorded; the Deno arm runs with `--allow-net` only.

## 9. Out of scope

- A webhooks plugin (maintainer decision 2026-12-17).
- An egress proxy shipped by Setu; documented as a second layer in `docs/outbound-requests.md`.
- Adopting the guard inside existing plugins: none fetches a user-supplied URL today (§1).
- A per-job retry delay in `queue-plugin` (§2 C2) — no milestone owns it.
- Asymmetric (`v1a`/ed25519) Standard Webhooks signatures: the example uses symmetric `v1`.

## 10. Design security review

Added 2026-12-18 at the maintainer's direction (option A), after the first committed-tree audit
found the plan had none; the obligations below are the re-audit's probe list.

**Reviewed flow.** A tenant or user supplies a URL; the application calls `GuardedFetch`; the guard
parses the URL, refuses non-HTTP schemes and IP-literal hosts outside the allow-list, resolves the
name through its validating `lookup` on the connection itself, sends, and bounds the answer in time
and size. In `apps/webhooks`, an order's change is written to the outbox in the order's transaction,
fanned out to one delivery row and one queue job per enabled endpoint of that tenant, signed with
the endpoint's secret(s) and POSTed through the one guarded fetch; the receiver verifies a Standard
Webhooks signature over the raw bytes, then commits one receipt per `webhook-id`.

**Assets.** The application's internal network and the hosts' metadata services (169.254.169.254,
`fd00:ec2::254`); credentials in URLs; each endpoint's signing secret; one tenant's endpoints,
deliveries and payloads; the receiver's integrity (a delivery acted on once, and only when signed).

**Attackers.** A tenant registering a URL that names, resolves or rebinds to an internal address, or
redirects there; a subscriber that answers slowly, endlessly or hugely; a caller that streams a
request body that never ends; anyone on the network replaying, forging or flooding the receiver; a
tenant reading or rotating another tenant's endpoints.

**Budgets.** `timeoutMs` 30 000 for the whole exchange, request body buffering included;
`maxResponseBytes` 1 MiB, declared or streamed; the example's delivery bound 15 000 ms, receiver
body 1 MiB, ±300 s signature window, secrets of at least 32 bytes.

**Obligations to probe (each with a positive control and a negative control):**

1. §3.3: every non-public literal — loopback, private, link-local, CGNAT, reserved and benchmarking
   blocks, multicast, the metadata addresses, IPv4-mapped, 6to4, Teredo, NAT64 and the alternate
   IPv4 spellings — is refused before a socket opens, on Node, Deno and Bun.
2. §3.2 and §3.4: a name resolving to a refused address, or to any mix of public and refused
   addresses, is refused whole at connect time; a rebinding name is checked on every connection; an
   empty answer fails closed.
3. §3.7: the five redirect statuses are refused whatever `init.redirect` says; a trusted origin is
   an exact origin and skips only the address rule.
4. §3.5: the time bound and a caller abort settle the call in every phase — body buffering, headers
   and body — and send nothing when they fire before the request; the size cap holds declared and
   streamed; nothing outlives a refusal (timers, sockets).
5. §3.6: no refusal's message or field carries a path, query or credential; a URL with userinfo is
   refused before any lookup.
6. TLS verification stays on; a caller `Host` header and proxy environment variables cannot steer
   the connection.
7. §3.8: Workers offers no `createGuardedFetch`, and the example refuses to start without it.
8. §3.9: the receiver verifies before any parse or write, refuses stale, future, tampered and
   wrong-secret deliveries, and commits exactly one receipt for concurrent copies of one message;
   its body is bounded.
9. §3.9: a tenant can neither read nor change another tenant's endpoints or deliveries; a secret is
   shown once, stored encrypted, at least 32 bytes and accepted by the library; rotation keeps the
   old secret for 24 hours and refuses an overlapping second rotation.
10. §3.9: every delivery leaves through the guarded fetch; no other outbound path reaches a tenant
    URL.

**Design-review findings** (each a claim about the code the audit checks):

| Threat                                                       | Resolution                                                                           |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| A check-then-connect guard loses to DNS rebinding            | The address is checked inside `lookup`, on the connection (§3.2)                     |
| A mixed DNS answer lets the socket pick the internal address | The whole answer is refused (§3.4)                                                   |
| A request body that never ends holds the call open           | Buffering is raced against the bound and the abort; the body is cancelled            |
| Credentials in the URL leak through errors or are forwarded  | Userinfo URLs are refused up front with an origin-only message                       |
| Concurrent replays of one delivery act twice                 | The receiver commits through the idempotency tier-C record                           |
| An env-configured proxy is assumed to see guarded calls      | Documented: the guard connects directly; make the proxy the network's only route out |
