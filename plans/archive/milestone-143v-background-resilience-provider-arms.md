# Milestone 143v — Background Work, Resilience and Provider Arms (`@setu-ts/queue-plugin`, `resilience-plugin`, `feature-flags-plugin`, `secrets-plugin`, `localization-plugin`, `cloudflare-plugin`)

> **Status:** Planning — revised after plan review 1 (`m143v-plan-review-1.md`, 2 High, 7 Medium, 12
> Low; all verified). The maintainer approved all design decisions in §3 (D1–D12, each the
> recommended option, with a framework comparison table) on 2026-12-05, including the out-of-lane
> `common` JSDoc edit (D7) and the root fence-count test edit (D12). Plan review 2
> (`m143v-plan-review-2.md`, 0 High, 8 Medium, 9 Low) is fixed in §3.14; D13–D15 there were approved
> as recommended on 2026-12-05. Branch: `feat/m143v-background-lane`, cut from `origin/develop` at
> `646e18dc1`. `develop` and `main` are protected — all work (implementation + fixes) stays on this
> one branch until it merges via a single merge request. Lane: Background (the only letter in it).
> Ships in `0.14.0`. Security-audited (§10) for V13-286, where one user can be served another user's
> flags.

**Dependencies on other lanes, stated first.**

- **V13-313's `common` half is already fixed on the Pipeline lane's branch.** ROADMAP gives the
  `setRpcHandler` note in `packages/common/src/services/grpc.ts:5` to M143v, but M143s
  (`feat/m143s-pipeline-lane`, unmerged) has rewritten that module comment to describe
  `IGrpcService.claims` and `handleRequest`. This letter does not touch `grpc.ts` (D11); the MR
  description names the M143s commit that carries the half.
- **Out-of-lane edits (D7, D12, D14 and D15, all approved).** JSDoc only in `common` (Pipeline lane,
  M143s): `WrapOptions.timeout` and `BulkheadPolicy` in
  `packages/common/src/services/resilience.ts:191-214` state no range, and `ICacheStore.set`'s
  `@throws` in `packages/common/src/services/cache.ts:41-42` names only the `cache-plugin` stores
  (D10 adds KV). M143s's branch touches neither file (checked with
  `git diff origin/develop...feat/m143s-pipeline-lane`). One root tooling test,
  `test/package-readme-fence-compiler.test.ts`, pins a compilable-fence count per README and must
  move with the new fences (D12). `common/src/errors/error-responder.ts:287, :330` repeat the
  guard-status claim D4 changes (D14), and `docs/deployment.md:493-494` carries the shutdown order
  D9 changes (D15).
- **No kernel change.** V13-287 is fixed inside `queue-plugin` through the existing `onStopping` and
  `onClose` hooks (D8, D9). The kernel's own `drainTimeoutMs` (`StartOptions`,
  `packages/common/src/plugin.ts:441`) is not visible to a plugin, and exposing it would be a
  kernel/common change in the Pipeline lane.
- **No new package dependency.** Plan review 1 (H1) found that no plugin depends on
  `@setu-ts/exceptions` at run time (25 `devDependencies`, 0 `dependencies`), and AI_GUIDELINES §2.2
  and ARCHITECTURE.md:1567 limit plugins to `common` (and `kernel`). D4 therefore keeps the guard's
  titles local, as the CSRF and auth refusals do.
- **Handed over from M143t (GitLab !12):** the Workers KV half of V13-294 (D10), from
  `m143v-handover-from-m143t.md` in the session notes folder. Added to the ROADMAP row list on this
  branch.

## 0. Objective & scope

`app.stop()` waits for running queue jobs within a bound. LaunchDarkly receives the user key and the
tenant the caller passed, no attribute can replace them, and the snapshot cache can never answer one
context with another's flags. The flag guard's refusal names its status, and its first answer is the
real flag value. A directly built `SecretsService` refreshes its cache. Out-of-range resilience
timeouts and bulkhead limits are refused when the wrap is built, and so is a non-finite KV cache
TTL. The Cloudflare binding and localization documentation matches the code.

- **In scope:** V13-286 (High), V13-287 (High), V13-296, V13-299, V13-300, V13-301, V13-326 (§3.15),
  V13-313 (the `cloudflare-plugin` half), V13-321, and the KV half of V13-294. The design security
  review (§10) and the committed-tree security audit before merge.
- **NOT this milestone:** the `grpc.ts` half of V13-313 (M143s); exposing the kernel's drain bound
  to plugins (a Pipeline-lane change, not needed — D8); cancelling a running job's processor (§9);
  closing the rows, which is the milestone-wide `0.14.0` published re-run.

### 0.1 Measured on this branch (2026-12-05, source at `646e18dc1`)

The gap-hunt probes (`smoke/gap-hunt-2026-12-04/probes/`, git-excluded) were re-run with `node`
against this branch's `tsc -b` output, their `../../packages/` imports pointed at this worktree.
Output kept in the session notes folder (`m143v-evidence/probes-before-646e18dc1.txt`). Each code
row becomes a failing-first test in §6.

| Row      | Probe                                       | Measured                                                                                                                                                                                                |
| -------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V13-286  | `identity-ops/o-d2-d3-launchdarkly-context` | `{userId:'mallory', attributes:{key:'alice'}}` → context key `alice`, `true`; a later plain sync read for `mallory` → `true` from alice's snapshot; `{kind:'org', anonymous:true}` replaces both fields |
| V13-287  | `http-async/a-d1-queue-shutdown`            | control: stop after the job → clean. Stop at 21 ms while the job runs → `stop()` resolves at 21 ms, job finishes at 524 ms, `queue job settlement failed: MemoryQueue is not connected`                 |
| V13-296  | `identity-ops/i-d1-secrets-clock`           | control (clock `performance.now`): new value after the 1 s TTL. Default clock: old value after 1.5 s, provider called once. Plugin path refreshes                                                       |
| V13-299  | `identity-ops/o-d2-d3-launchdarkly-context` | control (tenant as attribute) → `true`; `{userId:'dave', tenantId:'acme'}` → context `{"kind":"user","key":"dave"}`, `false`                                                                            |
| V13-300  | `identity-ops/o-d4-flag-guard`              | `statusCode: 403` → `403 {"error":"Not Found"}`; flag ON in LaunchDarkly: first request 404, second 200                                                                                                 |
| V13-301  | `identity-ops/o-d5-resilience-bounds`       | control `timeout: 1000` → done. `3e9`, `NaN`, `-1` → `TimeoutError` in ≤ 2 ms. `maxConcurrent: 0` → all refused; `0` + `maxQueue: 5` → pending forever; `NaN` → all three run                           |
| V13-313  | `platform/pd8-cloudflare-wrongshape`        | `d1`/`queue`/`service`/`durableObject('WRONG')` → `wrongShape` error while their JSDoc says only "When the binding is absent"                                                                           |
| V13-321  | `new/nd5-locale-recipe`                     | 145 `.md` files scanned; `Custom('locale'` matches none; the localization README has no `Custom(`, `@Params` or decorator line                                                                          |
| V13-294h | read, not probed (hand-over from M143t)     | `KvCacheStore.set` passes `ttl` to `physicalTtlSeconds` (`kv-envelope.ts:126-128`): `Math.max(60, Math.ceil(NaN))` is `NaN`, `Infinity` stays `Infinity`; both reach `kv.put` as `expirationTtl`        |

## 1. Contracts verified from SOURCE (not names)

| Reference                                   | Source (file:line)                                                              | Verified surface / fact                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FlagContext`                               | `packages/common/src/services/feature-flags.ts:13-37`                           | `userId?`, `tenantId?`, `attributes?: Readonly<Record<string, string \| number \| boolean>>`. No reserved-name rule                                                                                                                                                                                                                   |
| `IFeatureFlags`                             | `packages/common/src/services/feature-flags.ts:51-89`                           | sync `isEnabled`; optional `isEnabledAsync?`, documented as the accurate path for LaunchDarkly                                                                                                                                                                                                                                        |
| `toLaunchDarklyContext`                     | `packages/feature-flags-plugin/src/providers/launchdarkly-provider.ts:43-55`    | `{ ...base, ...attributes }` — attributes written last, so `key`/`kind`/`anonymous` replace the base. `tenantId` is never read                                                                                                                                                                                                        |
| `cacheKeyFor`                               | `launchdarkly-provider.ts:64-66`                                                | `userId ?? '__anonymous__'`; attributes and tenant ignored; a real `userId` of `'__anonymous__'` shares the anonymous key                                                                                                                                                                                                             |
| `LaunchDarklyContext`                       | `packages/feature-flags-plugin/src/providers/launchdarkly-module.ts:23-32`      | single interface, `kind: 'user'`, index signature; exported from `src/index.ts:59` and listed in PUBLIC_API.md:10763                                                                                                                                                                                                                  |
| LaunchDarkly SDK context types              | `node_modules/.pnpm/@launchdarkly+js-sdk-common@2.32.2/…/api/context/`          | `LDMultiKindContext { kind: 'multi'; [kind: string]: 'multi' \| LDContextCommon }`; `LDContextCommon` has `key`, `name?`, `_meta?: LDContextMeta` (an object the event filter writes into), `anonymous?`, and free attributes                                                                                                         |
| `FeatureFlagService.isEnabledAsync`         | `packages/feature-flags-plugin/src/services/feature-flags-service.ts:57-63`     | always present on the registered service; falls back to the provider's sync `isEnabled` when the provider has no async path                                                                                                                                                                                                           |
| `createFlagGuard`                           | `packages/feature-flags-plugin/src/middleware/feature-flag-middleware.ts:40-78` | calls sync `flags.isEnabled` (`:63`); refusal is `respondWithError(ctx, { status, title: 'Not Found' })` (`:76-77`) whatever the status; JSDoc example uses an undefined `c` (`:30`)                                                                                                                                                  |
| `respondWithError`                          | `packages/common/src/errors/error-responder.ts:245-271`                         | sanitises the status, delegates to an installed responder, else writes `{ error: title }`                                                                                                                                                                                                                                             |
| `statusTitle` / `STATUS_TITLES`             | `packages/exceptions/src/errors/exceptions.ts:50-77`                            | 403 → `Forbidden`, 404 → `Not Found`, 14 codes, `Error` otherwise; exported from `packages/exceptions/src/index.ts:38`; a devDependency of every plugin that lists it, a runtime dependency of none                                                                                                                                   |
| `SecretsService` clock                      | `packages/secrets-plugin/src/services/secrets-service.ts:30-35, 57-62`          | default `() => 0`; JSDoc says it "still caches within a request". The plugin passes the runtime clock (`secrets-plugin.ts:182`)                                                                                                                                                                                                       |
| `MemoryStore` default clock (precedent)     | `packages/cache-plugin/src/stores/memory-store.ts:28, 69`                       | `options?.clock ?? (() => performance.now())`                                                                                                                                                                                                                                                                                         |
| `runWithTimeout`                            | `packages/resilience-plugin/src/patterns/timeout.ts:41-66`                      | passes `ms` straight to `timers.setTimeout`; no range check                                                                                                                                                                                                                                                                           |
| `Bulkhead`                                  | `packages/resilience-plugin/src/patterns/bulkhead.ts:39-42, 76-77`              | copies `maxConcurrent` and `maxQueue ?? 0` unchecked; `active >= maxConcurrent` is never true for `NaN`                                                                                                                                                                                                                               |
| `validateRetryPolicy` (precedent)           | `packages/resilience-plugin/src/patterns/retry.ts:16-36`                        | `MAX_TIMER_DELAY_MS = 2_147_483_647`; delay must be finite, ≥ 0, ≤ max; `RangeError` naming the label                                                                                                                                                                                                                                 |
| `ResilienceService.wrap`                    | `packages/resilience-plugin/src/services/resilience-service.ts:80-128`          | resolves retry (validated) and breaker (validated at registration) and bulkhead (unchecked), reads `options.timeout` unchecked                                                                                                                                                                                                        |
| `ResiliencePlugin` registration checks      | `packages/resilience-plugin/src/plugin/resilience-plugin.ts:44-52`              | validates `defaultCircuitBreaker` and `defaultRetry`; not `defaultBulkhead`                                                                                                                                                                                                                                                           |
| `WrapOptions.timeout`, `BulkheadPolicy`     | `packages/common/src/services/resilience.ts:191-214`                            | no range stated (the breaker policies above them state theirs, `:99-113`)                                                                                                                                                                                                                                                             |
| `QueueService.disconnect`                   | `packages/queue-plugin/src/services/queue-service.ts:286-313`                   | clears worker/recurring/renewal timers, `adapter.disconnect()`, then awaits reserve tasks and preparations — never the dispatched processors                                                                                                                                                                                          |
| `#dispatchJob`                              | `queue-service.ts:715-841`                                                      | processor promise is fire-and-forget (`:838`); `reg.inFlight` counts it; its renewal timer lives in `#renewalHandles`                                                                                                                                                                                                                 |
| Queue lifecycle hooks                       | `packages/queue-plugin/src/plugin/queue-plugin.ts:380-383`                      | `onClose` → `observation?.close(); await service.disconnect()` — the diagnostics collector closes first. No `onStopping`. `disconnect()` is also called on a failed prepare (`:341`)                                                                                                                                                  |
| Kernel stop order                           | `packages/kernel/src/application/application.ts:1150-1205`                      | `onStopping` (awaited, LIFO) → HTTP drain ≤ `drainTimeoutMs`, which returns at once with nothing in flight (`:3077`) → adapter close → `onShutdown` (LIFO, `lifecycle-manager.ts:216`) → `onClose` (FIFO, `:237`). Telemetry, the Cloudflare broker, the idempotency runtime and the messaging outbox drain shut down in `onShutdown` |
| `IPluginLifecycle.onStopping`               | `packages/common/src/plugin.ts:362-382`                                         | runs while still serving; awaited                                                                                                                                                                                                                                                                                                     |
| `StartOptions.drainTimeoutMs`               | `packages/common/src/plugin.ts:441`                                             | HTTP requests only; whole ms 0–2 147 483 647, default 10 000, refused with `TypeError`; not exposed on the plugin context; PUBLIC_API.md:260 says "there is no other shutdown option"                                                                                                                                                 |
| `ICloudflareBindings` JSDoc                 | `packages/cloudflare-plugin/src/bindings/binding-registry.ts:74-131`            | `kv`/`r2` say "absent, or not KV-/R2-shaped"; `d1` (`:106`), `queue` (`:114`), `service` (`:122`), `durableObject` (`:130`) say only "absent"; `get<T>` says this package has "no facade" for Vectorize (`:75-77`)                                                                                                                    |
| Cloudflare `wrongShape` throws              | `binding-registry.ts:210-238`                                                   | `d1`/`queue`/`service`/`durableObject` throw `CloudflareBindingMissingError.wrongShape` on a present binding of the wrong type                                                                                                                                                                                                        |
| Vectorize facade                            | `packages/cloudflare-plugin/src/index.ts:161-166`                               | exports `VectorizeVectorStore`, `VectorizeIndexLike`, `VectorizeVectorLike`; `ICloudflareBindings` has no `vectorize()` accessor                                                                                                                                                                                                      |
| `KvCacheStore`                              | `packages/cloudflare-plugin/src/stores/kv-cache-store.ts:74-107`                | `defaultTtlSeconds` stored unchecked; `set` computes `expiresAt` and `physicalTtlSeconds(ttl)` with no finiteness check                                                                                                                                                                                                               |
| `ICacheStore.set` TTL rule                  | `packages/common/src/services/cache.ts` (M143t)                                 | ≤ 0 stores nothing and removes an existing entry (`:31-32`); fractions honoured; `NaN`/±Infinity `RangeError` before any store call. KV today writes an already-expired envelope for ≤ 0 (`kv-cache-store.ts:103-106`)                                                                                                                |
| `classifyTtl` (rule source, not importable) | `packages/cache-plugin/src/utils/ttl.ts`                                        | the message `cache TTL must be a finite number of seconds or omitted, got <v>`; internal to `cache-plugin`                                                                                                                                                                                                                            |
| `Custom` / `registerParameterResolver`      | `docs/decorators.md:861-890`                                                    | `registerParameterResolver(name, (ctx) => …)` and `Custom<T>(name)` inside `@Params(...)`                                                                                                                                                                                                                                             |
| `ctx.request.locale`, `localizerFor`        | `packages/localization-plugin/README.md:10-14, 101-131`                         | the middleware writes the resolved locale; `localizerFor(ctx)` returns the localizer, default locale when unresolved                                                                                                                                                                                                                  |
| M103 promise                                | `ROADMAP.md:12945-12947`                                                        | "a `@Params(Custom('locale'))` resolver is the application's two lines, shown in the README rather than shipped as a decorator"                                                                                                                                                                                                       |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                 | Resolution (picked side)                                          | Doc deliverable (same PR)                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| C1  | `SecretsServiceOptions.clock` JSDoc "still caches within a request" vs a cache that never expires                        | the code changes (D5); the JSDoc describes the new default        | `secrets-service.ts:30-34` JSDoc; one README sentence under the cache TTL                             |
| C2  | `createFlagGuard` JSDoc: "short-circuits to a redirect / 404" vs a configured status; example uses undefined `c`         | the code changes (D4); the JSDoc names the status and title       | `feature-flag-middleware.ts` JSDoc; feature-flags README guard section                                |
| C3  | `ICloudflareBindings` JSDoc vs `wrongShape` throws; "no facade" for Vectorize vs `VectorizeVectorStore`                  | the code is right                                                 | `binding-registry.ts:75-131` JSDoc; PUBLIC_API.md `ICloudflareBindings` rows if they repeat the claim |
| C4  | ROADMAP M103 promises a README locale recipe that does not exist                                                         | the README gains it                                               | `packages/localization-plugin/README.md` section (§3.11)                                              |
| C5  | `cacheKeyFor` comment: keying on attributes "would make the cache unbounded" vs the LRU cap that already bounds it       | the cache is bounded by `maxCachedContexts`; the key changes (D2) | `launchdarkly-provider.ts` comment and class JSDoc; feature-flags README LaunchDarkly section         |
| C6  | PUBLIC_API.md:18262-18264 says only `kv`/`r2`/`durableObject` check the binding's shape; `d1`, `queue`, `service` do too | the code is right                                                 | PUBLIC_API.md cloudflare section                                                                      |
| C7  | PUBLIC_API.md:10756, 10763, 10764, 10803 describe the single-kind context, the guard's 404 and the per-`userId` cache    | the code changes (D1–D4)                                          | those PUBLIC_API.md rows; `launchdarkly-module.ts` JSDoc                                              |
| C8  | PUBLIC_API.md:260 "there is no other shutdown option"; docs/upgrading.md:863 and docs/deployment.md:488 drain budgets    | the queue gains its own bound (D8, D9)                            | those three texts name the queue drain and add it to the budget                                       |
| C9  | Agent cards for feature-flags (`:47-48, 57-60`), queue, resilience (`:38-48`), cloudflare (`:46`) and secrets            | the code changes                                                  | the five `AGENT_CARD.md` files                                                                        |

## 3. Design decisions

### 3.1 Reserved context fields always win (V13-286, D1)

- **Decision:** `toLaunchDarklyContext` writes the base fields AFTER the attributes and drops the
  reserved names `key`, `kind`, `anonymous` and `_meta` from `attributes`. `name` stays an ordinary
  attribute. (`_meta` is dropped because the SDK reads it as an object of private and redacted
  attribute lists; a primitive there breaks the event filter, and a caller attribute must not steer
  those lists.) The provider logs one `warn` per reserved name, the first time it drops it, naming
  the attribute only, never its value. The exported `toLaunchDarklyContext` has no logger and drops
  silently.
- **Why:** the user key is the identity LaunchDarkly evaluates and the snapshot is cached for. An
  attribute must not be able to change it, and a refusal would turn a hot-path sync `isEnabled` into
  a throw.
- **Test home:** `launchdarkly-provider.test.ts` — each reserved name in `attributes` leaves `kind`,
  `key` and `anonymous` as the base set them, through `isEnabled`, `isEnabledAsync` and the refill;
  the warn fires once per name and carries no value; `name` passes through.

### 3.2 The snapshot cache key is the whole context, built in one place (V13-286, D2)

- **Decision:**
  - One internal helper, `contextCacheKey(context)`, builds every cache key: `isEnabled`,
    `isEnabledAsync`, `#scheduleRefill`, `#refill`, and `start()`'s anonymous prewarm (today a
    literal `'__anonymous__'`, `launchdarkly-provider.ts:257`).
  - The key is `JSON.stringify` of `[user, tenant, attributes]`, where `user` and `tenant` are
    `null` when absent, and `attributes` is the list of `[name, typeof value, String(value)]`
    triples after D1's filtering, sorted by name. The type tag keeps `NaN`, `Infinity`, `-Infinity`,
    `null`-looking strings and numbers apart (plain `JSON.stringify` writes all three non-finite
    numbers as `null`).
  - An empty `userId` or `tenantId` counts as absent (the SDK refuses an empty key, and an invalid
    multi-context would fail the whole evaluation onto `fallbackValue`).
  - The anonymous context is `[null, …]`, so a real `userId` of `'__anonymous__'` no longer shares
    its entry.
  - `isEnabledAsync` schedules a refill only when that context has no snapshot (today it refills on
    every call), so the guard (D4) does not add a full evaluation per request.
  - An `update` event bumps an internal epoch as it clears the map; a refill that started under an
    earlier epoch writes nothing, so a kill switch flipped mid-refill cannot be overwritten by the
    pre-update snapshot.
  - The refill-failure warning logs `userId` (as today) and never the composite key, so tenant and
    attribute values do not reach the log.
  - The LRU cap (`maxCachedContexts`, default 10 000) bounds the map, as now.
- **Why:** a snapshot is the evaluation of one exact context. Keying on `userId` alone serves one
  tenant's or one attribute set's snapshot to another; with D3 the same user in two tenants would
  read the wrong tenant's flags. A caller that varies an attribute per request gets a cache miss on
  the sync path (fallback once per new context, then real state); `isEnabledAsync` is unaffected.
- **Test home:** `launchdarkly-provider.test.ts` — mallory-after-alice (the probe); the same user in
  two tenants; the same user with two attribute sets; `NaN` vs `Infinity` vs `'null'` attribute
  values; `'__anonymous__'` as a real `userId`; `''` as absent; the prewarmed anonymous snapshot is
  read by a context-less `isEnabled`; a refill resolving after an `update` is discarded; a refill
  failure for a context carrying a sentinel attribute writes no log line containing it;
  `isEnabledAsync` on a warm context starts no refill. `launchdarkly-growth.test.ts` keeps its cap.

### 3.3 The tenant is a `tenant` context kind (V13-299, D3)

- **Decision:** with a non-empty `tenantId`, the provider sends a multi-context
  `{ kind: 'multi', user: { key, anonymous?, …attributes }, tenant: { key: tenantId } }`; without
  one, the single `user` context it sends today. `LaunchDarklyContext` becomes the union of two
  exported interfaces, `LaunchDarklyUserContext` (today's shape) and `LaunchDarklyMultiContext`.
- **Why:** LaunchDarkly targets an organisation through its own context kind with its own key, so
  rules and percentage rollouts can address the tenant directly; an attribute on the user would
  collide with a caller attribute of the same name.
- **Test home:** `launchdarkly-provider.test.ts` (context sent for user + tenant, tenant only, user
  only); `launchdarkly-real-import.test.ts`, guarded on the real SDK: a `TestData` instance from
  `@launchdarkly/node-server-sdk/integrations`, passed as
  `ldOptions.updateProcessor: td.getFactory()` with `sendEvents: false` and `diagnosticOptOut: true`
  (not `offline`). A flag on for `ifMatch('tenant', 'key', 'acme')` answers `true` for
  `{ userId: 'dave', tenantId: 'acme' }` and `false` for tenant `other`. A flag on only for user
  `alice`: after warming with `isEnabledAsync`, the sync read for
  `{ userId: 'mallory', attributes: { key: 'alice' } }` and a plain `{ userId: 'mallory' }` are
  `false`; the positive control, alice's warmed sync read, is `true`.

### 3.4 The flag guard awaits the async path, refuses bad statuses, and names its status (V13-300, D4)

- **Decision:**
  - The guard evaluates `await flags.isEnabledAsync(flag, context)` when the resolved service has
    the method, else `flags.isEnabled(flag, context)`.
  - `createFlagGuard` refuses a `statusCode` that is not an integer from 400 to 599 with a
    `RangeError` when it is called, so the title always describes the status actually served (plan
    review M4: `respondWithError` would otherwise turn `4004` into a 500 under a title computed from
    `4004`).
  - The refusal title comes from a local map in the guard — 401 `Unauthorized`, 403 `Forbidden`, 404
    `Not Found`, 410 `Gone`, 451 `Unavailable For Legal Reasons`, 503 `Service Unavailable` — and
    `Error` for any other status, the fallback `statusTitle` uses. No new dependency (see the
    dependency note above; the CSRF and auth refusals also write their titles literally).
  - The JSDoc example is rewritten to a valid handler.
- **Why:** the guard decides access, the case `IFeatureFlags.isEnabledAsync`'s JSDoc names; the sync
  path's cold-context fallback is the wrong answer there. Plugins may depend only on `common`, and
  `STATUS_TITLES` lives in `exceptions`.
- **Test home:** `feature-flag-middleware.test.ts` — through a kernel app and `inject`: 403 →
  `Forbidden`, 404 → `Not Found`, 418 → `Error`; `statusCode` 399, 600, 403.5 and `NaN` refused at
  `createFlagGuard`; an `IFeatureFlags` with only `isEnabled` still works; a provider whose async
  answer is `true` while its cold sync answer is `false` lets the first request through.

### 3.5 A directly built `SecretsService` uses a real monotonic clock (V13-296, D5)

- **Decision:** the default clock becomes `() => performance.now()`, the `MemoryStore` precedent.
  The JSDoc says so; the plugin keeps passing the runtime clock.
- **Why:** a TTL that never expires is a cache that never refreshes a rotated secret.
  `performance.now()` is monotonic and exists on Node, Deno, Bun and Workers.
- **Test home:** `secrets-service.test.ts` — default clock, `cacheTtlSeconds: 1`,
  `vi.spyOn(performance, 'now')` advanced past the TTL: the second read reaches the provider.

### 3.6 Resilience refuses out-of-range timeouts and bulkhead limits (V13-301, D6)

- **Decision:**
  - `timeout` must be a finite number above 0 and at most 2 147 483 647 ms; `wrap()` reads it once
    and checks that value with `validateTimeoutMs` (`patterns/timeout.ts`) before building the
    chain.
  - `BulkheadPolicy.maxConcurrent` must be a safe integer ≥ 1 or `Infinity`, and `maxQueue`, when
    set, a safe integer ≥ 0 or `Infinity` (the p-limit rule). `Bulkhead`'s constructor reads each
    field once and validates that copy with `validateBulkheadPolicy` (`patterns/bulkhead.ts`), the
    circuit-breaker precedent (`circuit-breaker.ts:43-51`), so both `wrap` arms — a per-wrap policy
    and `bulkhead: true` — are covered, and a getter or a later mutation of `defaultBulkhead` cannot
    slip past. `ResiliencePlugin()` also validates `defaultBulkhead` at registration, so a bad
    default fails the boot, not the first `wrap`.
  - `Infinity` stays accepted as "no limit" for `maxConcurrent` and `maxQueue`, as it works today
    and as p-limit and cockatiel accept it; `NaN`, `-Infinity`, fractions and values below the floor
    are refused.
  - Each refusal is a `RangeError` naming the field. Both helpers are internal.
- **Why:** a timer above 2^31-1 ms, `NaN` or negative fires at once, so the call times out
  immediately; `maxConcurrent: 0` with a queue hangs forever; `NaN` disables the limit.
- **Test home:** `timeout.test.ts`, `bulkhead.test.ts` (helper tables, boundaries, a getter that
  changes value on the second read), `resilience-service.test.ts` (`wrap` refuses each value before
  any call runs; `1` and `2147483647` accepted; `bulkhead: true` with a mutated default refused),
  `resilience-plugin.test.ts` (`defaultBulkhead` refused at registration).

### 3.7 `common` states the resilience ranges and the KV refusal (V13-301, V13-294 half, D7 — out-of-lane, JSDoc only)

- **Decision:** `WrapOptions.timeout`, `BulkheadPolicy.maxConcurrent` and `BulkheadPolicy.maxQueue`
  in `packages/common/src/services/resilience.ts` gain the ranges of D6, in the words the breaker
  policies above them use. `ICacheStore.set`'s `@throws`
  (`packages/common/src/services/cache.ts:41-42`), which names only the `cache-plugin` memory and
  Redis stores, also names the Workers KV store (D10). No type change.
- **Why:** the contract is where a caller reads the range and who refuses; the breaker fields
  already state theirs.
- **Test home:** none (JSDoc); the docs-claims review checks it against D6's tests.

### 3.8 The queue drain has its own bound (V13-287, D8)

- **Decision:** a new `QueuePluginOptions.drainTimeoutMs` — the longest `stop()` waits for running
  jobs. A whole number from 0 to 2 147 483 647, default 10 000, `0` does not wait. `QueuePlugin()`
  refuses anything else with a `RangeError` before registration, next to the other `resolve*` checks
  (`queue-plugin.ts:85-101`) — the queue's own convention, where the kernel's `StartOptions` check
  throws `TypeError`. `QueueService` (internal, not exported) takes it as an internal option whose
  default is `0`; the plugin always passes the resolved value, so only unit tests that build the
  service directly see `0`.
- **Why:** the kernel's `drainTimeoutMs` covers HTTP requests and is not on the plugin context. The
  same vocabulary and default keep the two bounds explainable side by side.
- **Test home:** `queue-plugin.test.ts` (the range refusals, the default reaching the service),
  `queue-service.test.ts` (the bound).

### 3.9 Running jobs are awaited at the end of `onStopping`; the adapter disconnects at `onClose` (V13-287, D9)

- **Decision:**
  - `QueuePlugin` registers an `onStopping` hook that calls an internal `QueueService.drain()`:
    1. stop intake — set `#intakeStopped`, clear the worker and recurring timers (in-flight
       recurring ticks are waited for in step 2, inside the bound, and enqueue nothing once the flag
       is set);
    2. wait for the in-flight reserve tasks, the in-flight recurring ticks (their jobs are still
       dispatched, because the service is still connected and the generation unchanged) and every
       dispatched processor — tracked in a new `#running` set of their promises — together, up to
       `drainTimeoutMs`. Claim-renewal timers keep running throughout.
    3. When the bound expires first, log one `warn` — `queue drain timed out`,
       `{ running, drainTimeoutMs }` — and return.
  - `onClose` keeps `observation?.close(); await service.disconnect()`. `disconnect()` calls
    `drain()` itself (a no-op when `onStopping` already drained, and the only wait when the service
    is used directly or on the failed-prepare path), then — in this order — bumps `#generation`,
    sets `#connected = false`, clears renewal timers, and calls `adapter.disconnect()`. Today the
    generation and the flag move first (`queue-service.ts:287-288`), which makes a late reserve task
    drop jobs it has already claimed.
  - `add()` keeps working throughout (the service stays connected until `onClose`).
  - Past the bound, a running job's ack fails against the closed adapter and is reported as today.
    Per adapter: Redis, SQS and RabbitMQ redeliver it after the visibility timeout or on the channel
    close; the memory adapter loses it with the process, as it loses every queued job.
- **Why (plan review 1, H2):** `onClose` runs after every `onShutdown`, by which point telemetry's
  tracer, the Cloudflare broker, the idempotency runtime and the messaging outbox drain are shut
  down, and the queue's own diagnostics collector closes before `disconnect()`. At the end of
  `onStopping` every dependency is still up and the application still serves. The cost is sequential
  time: queue drain, then HTTP drain. The budget arithmetic is D13 (§3.14.3). A plugin registered
  before the queue runs its `onStopping` after the queue's wait (LIFO), so a service-discovery
  deregistration can be delayed by up to the bound while the application keeps serving normally.
- **Mechanism:** §3.14.2.
- **Test home:** `queue-service.test.ts` — the probe as a test (`drain` while a job runs resolves
  after the job settles, its ack succeeds, no settlement error); bound expiry warns once with the
  count and returns; `drainTimeoutMs: 0` returns at once; a job that a reserve task dispatches
  during the drain has settled, with its ack recorded, before `drain()` resolves; a held
  `fetchRecurringDue` with `drainTimeoutMs: 50` still lets `drain()` return near 50 ms, and nothing
  is enqueued when it is later released; no timer is left armed after `drain()` resolves early;
  `connect()` after `disconnect()` drains again on the next stop; with a fake adapter implementing
  `claimRenewal` and jobs carrying a `claimToken` (the memory adapter has none), a renewal fires
  during the wait; `disconnect()` after `drain()` does not wait again; `disconnect()` alone drains.
  `queue-plugin.test.ts` — through a kernel app and `app.stop()`: the job's ack lands and a
  diagnostics settlement is observed before `stop()` resolves, and no new job is reserved after
  `stop()` begins.

### 3.10 KV cache TTLs follow the `ICacheStore.set` rule exactly (V13-294 half, D10)

- **Decision:** `KvCacheStore` refuses a non-finite (or non-number) `defaultTtlSeconds` with a
  `RangeError` in its constructor, and a non-finite `ttlSeconds` in `set` before any `kv` call, with
  the message `cache TTL must be a finite number of seconds or omitted, got <value>` — the
  `cache-plugin` wording, mirrored because plugins may not import it. A TTL ≤ 0 now calls
  `this.#kv.delete(this.#key(key))` (the prefixed key, like every other KV call in the store) and
  writes nothing, as the rule states, instead of writing an already-expired envelope. Fractional
  TTLs keep today's behaviour, which already matches.
- **Why:** the rule `ICacheStore.set` states since M143t; KV otherwise sends `NaN` or `Infinity` as
  `expirationTtl`.
- **Test home:** `kv-cache-store.test.ts` (`NaN`, `Infinity`, `-Infinity`, a string cast through
  `unknown`, on `set` and at construction, `put` never called; `ttl: 0` and `-1` delete and do not
  put; with `prefix: 'p:'`, `set('k', v, 0)` after `set('k', v)` leaves no `p:k` in `FakeKv`);
  `cloudflare-plugin.test.ts` (`cache.defaultTtlSeconds: NaN` refused at registration).

### 3.11 Documentation rows (V13-313, V13-321)

- **Decision:** `ICloudflareBindings.d1`/`queue`/`service`/`durableObject` say "When absent, or not
  D1-/Queues-/service-/Durable-Object-shaped", as `kv` and `r2` do, and PUBLIC_API.md's cloudflare
  section stops saying only three accessors check the shape (C6). `get<T>` says it is for bindings
  with no typed accessor — Hyperdrive, Workers AI, Analytics Engine — and that Vectorize is reached
  through `VectorizeVectorStore` and its `VectorizeIndexLike` facade. The localization README gains
  "Reading the locale in a decorated handler":
  `registerParameterResolver('locale', (ctx) => ctx.request.locale)` with a
  `Locale = () => Custom<string | undefined>('locale')` helper, and the same for
  `localizerFor(ctx)`, in a fence the README fence compiler compiles.
- **Why:** the rows; C3, C4, C6.
- **Test home:** the probes `pd8-cloudflare-wrongshape` and `nd5-locale-recipe` re-run after;
  `test/package-readme-fence-compiler.test.ts` compiles the recipe (D12).

### 3.12 The `grpc.ts` half of V13-313 stays with M143s (D11)

- **Decision:** no edit to `packages/common/src/services/grpc.ts` on this branch.
- **Why:** M143s already rewrote the comment on its branch; a second edit would only conflict.
- **Test home:** none; the MR description cites the M143s commit.

### 3.13 The README fence counts move with the new fences (D12 — out-of-lane root test)

- **Decision:** `test/package-readme-fence-compiler.test.ts` pins one compilable-fence count per
  README (localization `:119`, feature-flags `:145`, queue `:72`, resilience `:126`, secrets `:182`,
  cloudflare `:176`). Each README this letter gives a new compilable fence gets its count raised by
  exactly the number added, in the same commit. No other change to the test.
- **Why:** the pinned count is how the gate notices a fence that silently stopped compiling; leaving
  it fails `test:tooling`.
- **Test home:** the test itself, under `test:tooling`.

### 3.14 Implementation specifics (plan review 2)

Settled here so no implementer has to choose. Names, messages and signatures below are exact; tests
assert them.

#### 3.14.1 Feature flags (D1–D4)

- **One read of the attributes.** A new internal function in `launchdarkly-provider.ts`,
  `filterAttributes(attributes: FlagContext['attributes']): { kept: Array<[string, string | number | boolean]>; dropped: string[] }`,
  reads `Object.entries(attributes ?? {})` once, puts each reserved name (`key`, `kind`,
  `anonymous`, `_meta`) in `dropped` and every other pair in `kept`. An internal
  `buildContext(context?: FlagContext): { ldContext: LaunchDarklyContext; cacheKey: string; dropped: string[] }`
  calls it once and builds both the LaunchDarkly context and the cache key (D2) from the same `kept`
  list. `toLaunchDarklyContext(context)` returns `buildContext(context).ldContext`; the provider
  calls `buildContext` in `isEnabled`, `isEnabledAsync`, `#scheduleRefill`/`#refill` and `start()`'s
  prewarm (`buildContext(undefined)`), and logs each name in `dropped` once. `contextCacheKey` in
  §3.2 is the `cacheKey` of `buildContext`; there is no second function.
- **Empty and tenant-only contexts.** `userId === ''` and `tenantId === ''` are treated as absent.
  `{ tenantId: 'acme' }` with no user sends
  `{ kind: 'multi', user: { key: '__anonymous__', anonymous: true }, tenant: { key: 'acme' } }`.
- **Types** (`launchdarkly-module.ts`, `@since 0.14.0` on the new ones):
  ```typescript
  export interface LaunchDarklyUserContext {
    readonly kind: 'user';
    readonly key: string;
    readonly anonymous?: boolean;
    readonly [attribute: string]: string | number | boolean | undefined;
  }
  export interface LaunchDarklyMultiContext {
    readonly kind: 'multi';
    readonly user: {
      readonly key: string;
      readonly anonymous?: boolean;
      readonly [attribute: string]: string | number | boolean | undefined;
    };
    readonly tenant: { readonly key: string };
  }
  export type LaunchDarklyContext = LaunchDarklyUserContext | LaunchDarklyMultiContext;
  ```
- **The update epoch is a new field, `#updateEpoch`,** bumped in the `update` listener
  (`launchdarkly-provider.ts:251-253`) beside `#snapshots.clear()`. `#refill` captures it at the
  start and skips only the `#snapshots.set` (and the LRU eviction) when it changed. `#generation`,
  its checks and the `finally` at `:383` stay exactly as they are. Test: after an update discards a
  refill, the next `isEnabled` for that context schedules a new refill.
- **Log lines.** D1:
  `logger.warn('launchdarkly: dropped a reserved context attribute', { attribute })`, once per name
  per provider instance. The refill-failure warn keeps its message and the field `contextKey`,
  holding `userId` (or `'__anonymous__'`) only — never the composite key.
- **Fake client** (`test/fixtures/fake-launchdarkly.ts`): its lookup key becomes
  `kind === 'multi' ? `${user.key}@${tenant.key}` : key`, so user contexts keep today's key and the
  existing `snapshotCalls` assertions pass; it records every context received in a new
  `contexts: LaunchDarklyContext[]` array. Hung calls reuse the patching pattern already in
  `launchdarkly-provider.test.ts:54, :88-97`.
- **Guard.** `statusCode`, when given, is checked whether or not `fallback` is set:
  `RangeError('feature-flags: createFlagGuard statusCode must be an integer from 400 to 599')`. The
  kernel-app tests copy the pattern in `test/e2e/feature-flags-e2e.test.ts:8, :29`; the existing
  unit tests (`feature-flag-middleware.test.ts:11-60`, a fake context) stay.
- **README exports table** (`packages/feature-flags-plugin/README.md:125-160`) is generated:
  `pnpm run docs:exports` after the barrel change.

#### 3.14.2 Queue drain (D8, D9)

- **State** in `QueueService`: `#running = new Set<Promise<void>>()` (the promise returned by
  `processor().catch(...)` at `queue-service.ts:838`, removed in its own `.finally`);
  `#recurringTicks = new Set<Promise<void>>()` (each `#processRecurring()` call from the recurring
  interval, maintained like `#reserveTasks` at `:711-712`); `#intakeStopped = false`;
  `#draining: Promise<void> | null = null`; `#drainTimeoutMs`.
- **`drain(): Promise<void>`** — memoised: when `#draining` is set it returns it (concurrent and
  later calls share one drain, including one that timed out). Otherwise it sets `#intakeStopped`,
  clears the worker and recurring intervals, and runs:
  ```text
  deadline = runtime.setTimeout(resolveExpired, drainTimeoutMs)   // skipped when drainTimeoutMs is 0
  while (reserveTasks.size + recurringTicks.size + running.size > 0 && !expired)
    await Promise.race([Promise.allSettled([...reserveTasks, ...recurringTicks, ...running]), expiredPromise])
  finally: runtime.clearTimeout(deadline)
  ```
  so work dispatched during the wait is awaited too. With `drainTimeoutMs: 0` it returns at once
  without arming a timer. It never rejects (the kernel's `runStopping` has no per-hook catch). On
  expiry it logs once through the existing `warn ?? error` pattern (`:803`):
  `'queue drain timed out'`, `{ running: #running.size, drainTimeoutMs }`.
- **Recurring ticks** check `#intakeStopped` before each `adapter.enqueue` in `#processRecurring`
  (`:861-904`) and enqueue nothing once it is set.
- **`connect()`** resets `#intakeStopped = false` and `#draining = null` before restarting the loops
  (`:275-284`).
- **`disconnect()`**: `await this.drain()`, then `#generation++`, `#connected = false`, clear the
  worker/recurring/renewal timers,
  `try { await adapter.disconnect() } finally { …the existing block at :305-312, unchanged… }`.
- **Option plumbing.** `drainTimeoutMs` joins the internal options of the `QueueService` constructor
  (default `0`) and of `BehaviorChainQueueService` (`queue-plugin.ts:462-482`). The range check is a
  new `resolveDrainTimeoutMs(value: number | undefined): number` exported from `queue-service.ts`
  (internal to the package), called by `QueuePlugin()` beside the other `resolve*` checks and
  defaulting to `10_000`:
  `RangeError('queue-plugin: options.drainTimeoutMs must be a whole number of milliseconds from 0 to 2147483647')`.
- **`onStopping`** hook in `QueuePlugin`: `ctx.lifecycle.onStopping(() => service.drain())`,
  registered next to the existing `onClose` (`queue-plugin.ts:380`); the comment at `:377-379`
  becomes "a settlement completing past the drain bound is discarded".
- **Tests reuse:** `FakeRuntimeServices.advanceMs` (`test/fixtures/fake-runtime.ts:106`) for the
  deadline; the `claimRenewal` fake in `test/unit/lease-renewal.test.ts:10-26`; for the
  diagnostics-during-stop test, a test plugin whose `onShutdown` reads `source.read(0)` (after the
  queue's `onStopping`, before its `onClose`), with `startWith`/`until`/`sources` from
  `test/integration/queue-diagnostics.test.ts:32-54`.

#### 3.14.3 The shutdown budget (D13)

The committed budget (PUBLIC_API.md:258-267) recommends a 20 000 ms kernel drain for projects on the
generated manifests (30 s grace − 5 s pre-stop = 25 s; 20 s drain + 5 s hooks). With the queue drain
added before the HTTP drain, the rule becomes **queue `drainTimeoutMs` + kernel `drainTimeoutMs` +
hooks ≤ grace − pre-stop**. The docs say: with `QueuePlugin` on the generated manifests, keep both
drains at their 10 000 ms defaults (10 + 10 + 5 = 25 s); the 20 000 ms kernel figure holds only
without `QueuePlugin`. Edit sites: PUBLIC_API.md:258 ("there is no other shutdown option") and
:260-267, docs/upgrading.md:861-864, and docs/deployment.md:493-494.

#### 3.14.4 Resilience and KV (D6, D10)

- `validateTimeoutMs(ms: number, label: string): void` in `patterns/timeout.ts`;
  `validateBulkheadPolicy(policy: BulkheadPolicy, label: string): BulkheadPolicy` in
  `patterns/bulkhead.ts`, returning the read-once copy, following
  `validateRetryPolicy(policy, label)` (`retry.ts:26`). Labels: `'resilience.wrap timeout'`,
  `'bulkhead'` (in the constructor), `'ResiliencePlugin.defaultBulkhead'` (at registration).
  Messages: `${label}: must be a finite number above 0 and at most 2147483647 ms`;
  `${label}: maxConcurrent must be a safe integer of at least 1, or Infinity`;
  `${label}: maxQueue must be a safe integer of at least 0, or Infinity`. `wrap`'s `@throws`
  (`resilience-service.ts:77-79`) names timeout and bulkhead too.
- KV: the `RangeError` message is
  `cache TTL must be a finite number of seconds or omitted, got ${String(value)}`; `set` gains JSDoc
  stating the throw and the ≤ 0 delete; the fakes are `FakeKv`/`FakeClock` in
  `packages/cloudflare-plugin/test/fakes.ts` with the `store()` helper at
  `kv-cache-store.test.ts:21`.

#### 3.14.5 Every documentation site (grep-verified in plan review 2)

- **Feature flags:** `launchdarkly-provider.ts:22, :56-66, :78-83, :107` comments;
  `src/interfaces/index.ts:221` (`FlagGuardOptions.statusCode`: 400–599, the `RangeError`); README
  `:95-97` (guard) and `:101-108` (cache, tenant kind, reserved names); AGENT_CARD `:47-48, :57-60`;
  PUBLIC_API.md `:10756, :10763, :10764, :10802-10806`, and `:15204, :15512` (`statusCode` "any
  serveable status").
- **Queue:** README options table `:197-218` (`drainTimeoutMs` row) and a shutdown paragraph;
  PUBLIC_API.md `:9060-9061`; AGENT_CARD.
- **Resilience:** README `:88-91`; AGENT_CARD `:38-48`; PUBLIC_API.md `:9981` (`BulkheadPolicy`).
- **Secrets:** `secrets-service.ts:30-34`; one README sentence; AGENT_CARD.
- **Cloudflare:** README `:81` (`cache.defaultTtlSeconds`) and `:638` ("`ICacheStore.set` accepts
  any TTL"); `src/options.ts:30-31`; `kv-cache-store.ts:39-40, :96`; PUBLIC_API.md `:18001` and
  `:18262-18264` (C6); `binding-registry.ts:75-131`; AGENT_CARD `:46`.
- **Common (D7):** `services/resilience.ts:191-214`; `services/cache.ts:34-35` and `:41-42`. **(D14,
  approved):** `errors/error-responder.ts:287, :330`.
- **Budget:** §3.14.3.
- **CHANGELOG** bullets per §5. **docs/upgrading.md**, under `## Unreleased` (`:13`), one note each:
  `LaunchDarklyContext` narrowing (D3); the guard's `RangeError` and async evaluation (D4); the
  timeout and bulkhead refusals with `Infinity` still accepted (D6); the KV TTL refusal and delete
  on ≤ 0, beside the M143t cache-TTL note (`:26-49`) (D10); the queue `drainTimeoutMs` and budget
  (D8, D9, D13); the secrets default clock (D5).
- **Fence counts (D12):** localization 7 → 8; any other README whose count changes is raised by
  exactly the fences added.

### 3.15 Redaction sees what the serializer writes (V13-326, D16 — out-of-lane `common` change, approved)

Added 2026-12-05 by the maintainer's decision (register V13-326 under M143v; `logger-plugin` joins
the lane). Measured on this branch with the real `LoggerPlugin`
(`m143v-evidence/probe-v13-326-before.txt`): an own `toJSON`, a prototype `toJSON`, a nested
`toJSON`, and a class instance with a plain `password` or URL field all reach the log unmasked; a
plain object is masked (control). The cause is the shared walker, not the logger: `descend`
(`packages/common/src/redaction/redaction-service.ts:236-300`) copies only plain objects
(`isTraversable`, `:345-354`), returns any other object untouched, and copies an own `toJSON`
function into the masked result, so `JSON.stringify` writes raw text. The walker serves
logger-plugin, telemetry-plugin, audit-plugin, idempotency-plugin and the kernel. Approved option A
(framework table in the 2026-12-05 conversation: Sentry `normalize()` model).

- **Decision:**
  - Redaction runs on the JSON form of a value. A new internal helper in `redaction-service.ts`,
    `jsonForm(value: unknown): unknown`, returns `value` unchanged unless it is a non-null object
    whose `toJSON` property (own or inherited, read once) is a function; then it returns
    `toJSON.call(value, key)` — called once, the way `JSON.stringify` calls it (never again on its
    result). A throwing `toJSON` getter or call returns the constant
    `UNSERIALIZABLE_VALUE = '[unserializable value]'` (internal).
  - `descend` applies `jsonForm` to each child before the existing decision (so the path match, the
    default URL-userinfo mask on strings and the descent all see the JSON form), and `redactRecord`
    applies it to the record itself. The child read stays one read per property.
  - `isTraversable` returns `true` for any non-null object that is not a function: an array, or any
    other object whatever its prototype. A non-array object is copied by the existing `snapshotCopy`
    from its own enumerable entries (`Object.entries`), so a class instance becomes a plain object
    of its own fields — exactly what `JSON.stringify` writes for it — and an own `toJSON` never
    survives into the copy, because `jsonForm` already replaced the value.
  - Some objects keep their meaning instead of being flattened, checked in `jsonForm` before
    `toJSON`: a `Date`, an `ArrayBuffer` or an `ArrayBuffer.isView` value (typed arrays and
    `Buffer`) is returned unchanged, as today; an `Error` (its `Object.prototype.toString` tag, so
    no extra prototype read through a Proxy) is replaced by `serializeError(value)` from
    `../errors/` (the form the logger already gives a top-level error), which is then walked, so its
    message and stack are masked and a custom log sink still receives them.
  - The traversability cache (one answer per object per redaction) and the depth bound are kept.
  - `redactValue(path, value)` (the public single-value entry) is unchanged.
- **Why:** M96 made one redaction seam for every egress path; the defect is in that seam. Redacting
  the serialized form is what Sentry does; redacting the live graph is what lets `toJSON` output
  bypass pino's and LogTape's redactors.
- **Test home:**
  - `packages/common/test/unit/redaction-tojson.test.ts` (new): own `toJSON`, prototype `toJSON`,
    nested `toJSON`, a `toJSON` returning an object with a secret field, a `toJSON` returning a URL
    with userinfo, a class instance with a `password` field and with a URL field, a throwing
    `toJSON` (→ the constant), a throwing `toJSON` getter, a `toJSON` whose result references the
    original (cycle), a `Date` (→ the same object), a `Map` (→ `{}`), a nested `Error` whose message
    holds URL userinfo (→ its `serializeError` form, masked), a `Uint8Array` and a `Buffer` (→ the
    same object, unchanged), each through `redactRecord` with the default policy; plus a control
    that a plain object's output is unchanged from today. Each case except the controls fails on
    `b3bef2ae4`.
  - `packages/logger-plugin/test/integration/logger-tojson-redaction.test.ts` (new; not
    `logger-plugin.test.ts`, which M143s's branch edits): the probe's cases through a real kernel
    app with `LoggerPlugin({ format: 'json' })`, asserting no captured line contains the secret.
  - `packages/audit-plugin/test/unit/audit-service.test.ts`, one added case: an audit entry whose
    metadata holds a class instance with a `password` field stores it masked.
  - The existing redaction suites (`redaction-service.test.ts`,
    `redaction-default-patterns.test.ts`, `redaction-url-userinfo.test.ts`) stay green unchanged.
- **Docs:** the `IRedactionService` JSDoc and PUBLIC_API.md redaction section state the rule
  ("redaction sees the value as `JSON.stringify` would write it: `toJSON` is applied, and any object
  is walked by its own enumerable fields"); CHANGELOG `### Security` (V13-326, Informational);
  `docs/upgrading.md` note (a class instance in audit metadata or logs is now stored/written as a
  plain, masked object).
- **Security audit obligation 8:** every probed shape, at depth 0 and nested, through
  `redactRecord`, the logger and one audit path, writes no secret; a `toJSON` is called at most once
  per value per redaction; a hostile `toJSON` (throws, returns a cycle, returns the original object)
  cannot crash the logger or hang the walk.

### 3.16 Review round 1 (code review and docs-claims on `74b5f28fa`)

- **D17 — the drain cancels a blocking reserve (approved 2026-12-06, option A).** An internal
  optional `QueueAdapter.abortReserves?(): void`, not barrel-exported, is called by
  `QueueService.drain()` when intake stops; a throw is reported as `queue reserve abort failed` and
  the drain goes on. `SqsQueue` implements it: it aborts every controller in `#receives` with
  `Error('SqsQueue is draining')` and answers later reserves with `[]` until `connect()` clears the
  flag. A reserve rejection after intake stopped is not reported as an outage. Redis and RabbitMQ
  (`basicGet`) never block, so they omit it. An aborted receive's messages reappear after the
  visibility timeout, as on `disconnect()`.
- **D18 — §3.16 redaction design kept as built (approved 2026-12-06, option A).** Put to the
  maintainer against D16 as approved (B: strict `JSON.stringify` form; C: D16 with no review fixes),
  with the change list and the measured cost (nested record 2.70 µs on the base, 4.72 µs as built).
  The `38f3866ff` narrowing of D16 (nested `Error` serialized, binary values passed through) and the
  `Date` pass-through are part of what was approved here.
- **Redaction (§3.15) hardening.** Kinds come from internal slots (`Date.prototype.getTime`, the
  `ArrayBuffer` `byteLength` getter, `Error.isError` with a guarded `instanceof` fallback, the boxed
  primitives' `valueOf`), never `Symbol.toStringTag`; a function-valued own `toJSON` is left out of
  every copy; boxed primitives become their primitive; `toJSON` receives the property key for every
  nested value.
- **Rounds 2–6 (on `7ddf482bb` … `fb35f6e36`).** The answer always comes from a slot, read by one
  built-in brand method; the prototype and the tag only choose which. `isView`, `Error.isError` and
  `Array.isArray` first; then one guarded prototype read — `Object.prototype` or `null` is ordinary,
  this realm's `Date`/`ArrayBuffer`/box prototype runs that brand only; any other prototype reads
  `Object.prototype.toString`, whose built-in tag (from the slots) picks at most one brand. A boxed
  string's exotic own `length` (non-writable, non-enumerable, non-configurable number) runs the
  string brand wherever it sits. Nothing throws unless a hint lies. A throwing check per kind had
  made redaction 50–270× slower; measured back to 0.62 µs for a flat record and 2.54 µs for one
  holding a `URL`, `Headers` and `Set` (the benchmark and its output are kept with the milestone's
  verification evidence, outside the tree). The record passed to `redactRecord` is walked by its own
  fields and its own `toJSON` is not applied, so the result is always a record. An own `toJSON` on a
  `Date` or binary value is applied; the built-in ones are not. `SqsQueue.abortReserves` is
  documented as public (`@since 0.14.0`). No reserve recovery is logged after the drain starts.
  Every LaunchDarkly provider warning is guarded against a throwing logger.
- **Flag guard and provider.** `createFlagGuard` reads `statusCode`, `fallback` and `context` once
  at creation; the dropped-attribute warn is guarded so a throwing logger cannot make `isEnabled`
  throw.
- **Docs.** The queue term of the shutdown budget is the sum over every named `QueuePlugin` (their
  `onStopping` hooks run one after another); the queue waits in its own `onStopping` hook, not "at
  the end of the phase"; the timeout warning's `running` counts processors; the KV TTL rules are
  scoped to the KV store; telemetry attributes are not part of V13-326.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** `LaunchDarklyContext` becomes a union. Code that reads `.key` or
checks `.kind === 'user'` on a `LaunchDarklyContext` must narrow first — that covers callers of
`toLaunchDarklyContext(...)` and an injected `ILaunchDarklyClient` whose methods read context fields
(the repository's own `test/fixtures/fake-launchdarkly.ts:75-88` does, and is updated). A client
that only forwards the context keeps compiling. Ships in minor `0.14.0`, as a `**BREAKING — …**`
bullet under CHANGELOG `### Changed`.

| Exported symbol                             | Kind      | Consumer / real code path that READS it                                                           |
| ------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------- |
| `LaunchDarklyContext` (changed: union)      | type      | `ILaunchDarklyClient.boolVariation`/`allFlagsState` parameters; return of `toLaunchDarklyContext` |
| `LaunchDarklyUserContext` (new)             | interface | member of the union; built by `toLaunchDarklyContext` without a tenant                            |
| `LaunchDarklyMultiContext` (new)            | interface | member of the union; built by `toLaunchDarklyContext` with a tenant                               |
| `toLaunchDarklyContext` (changed behaviour) | function  | `LaunchDarklyProvider.isEnabledAsync` and `#refill`                                               |
| `LaunchDarklyProvider` (changed behaviour)  | class     | `FeatureFlagsPlugin` (`provider: 'launchdarkly'`): cache key, prewarm, refill rule (D2)           |
| `createFlagGuard` (changed behaviour)       | function  | application routes: awaits the async path, refuses bad `statusCode`, local titles (D4)            |
| `SecretsService` (changed behaviour)        | class     | `SecretsPlugin` and direct construction: default clock (D5)                                       |
| `ResiliencePlugin` (changed behaviour)      | function  | applications: `defaultBulkhead` refused at registration (D6)                                      |
| `QueuePlugin` (changed behaviour)           | function  | applications: `onStopping` drain, `drainTimeoutMs` (D8, D9)                                       |
| `QueuePluginOptions` (new field)            | type      | `QueuePlugin()` — see 4.1                                                                         |
| `KvCacheStore` (changed behaviour)          | class     | `CloudflarePlugin` `cache` option and direct construction: TTL refusals, delete on ≤ 0 (D10)      |

No other export changes. `validateTimeoutMs`, `validateBulkheadPolicy`, `contextCacheKey`,
`QueueService.drain` and the guard's title map are internal.

### 4.1 Options — every option names its consumer

| Option                              | Consumer                                                                                    | Behavior (per implementation)                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QueuePluginOptions.drainTimeoutMs` | `QueuePlugin()` range check → `QueueService.drain()` (from `onStopping` and `disconnect()`) | same for every adapter (memory, Redis, RabbitMQ, SQS): bounds the wait for reserve tasks and running processors; what happens to a job past the bound differs per adapter (§3.9) |

## 5. Implementation files

| File                                                                                 | Purpose                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/feature-flags-plugin/src/providers/launchdarkly-provider.ts`               | D1 reserved fields, D2 key helper, refill rule, update epoch, log fields, D3                                                                                   |
| `packages/feature-flags-plugin/src/providers/launchdarkly-module.ts`                 | D3 context union types and their JSDoc                                                                                                                         |
| `packages/feature-flags-plugin/src/middleware/feature-flag-middleware.ts`            | D4 async evaluation, `statusCode` check, title map, JSDoc example                                                                                              |
| `packages/feature-flags-plugin/src/index.ts`                                         | export the two new context interfaces                                                                                                                          |
| `packages/feature-flags-plugin/test/fixtures/fake-launchdarkly.ts`                   | §3.14.1 fake changes                                                                                                                                           |
| `packages/secrets-plugin/src/services/secrets-service.ts`                            | D5 default clock and JSDoc                                                                                                                                     |
| `packages/resilience-plugin/src/patterns/timeout.ts`                                 | D6 `validateTimeoutMs`                                                                                                                                         |
| `packages/resilience-plugin/src/patterns/bulkhead.ts`                                | D6 `validateBulkheadPolicy`, read-once copy in the constructor                                                                                                 |
| `packages/resilience-plugin/src/services/resilience-service.ts`                      | D6 timeout check in `wrap`                                                                                                                                     |
| `packages/resilience-plugin/src/plugin/resilience-plugin.ts`                         | D6 `defaultBulkhead` at registration                                                                                                                           |
| `packages/common/src/services/resilience.ts`                                         | D7 JSDoc only                                                                                                                                                  |
| `packages/queue-plugin/src/interfaces/index.ts`                                      | D8 option                                                                                                                                                      |
| `packages/queue-plugin/src/plugin/queue-plugin.ts`                                   | D8 range check, D9 `onStopping` hook                                                                                                                           |
| `packages/queue-plugin/src/services/queue-service.ts`                                | D9 `#running`, tracked recurring tick, `drain`, `disconnect` order                                                                                             |
| `packages/cloudflare-plugin/src/stores/kv-cache-store.ts`                            | D10                                                                                                                                                            |
| `packages/cloudflare-plugin/src/bindings/binding-registry.ts`                        | §3.11 JSDoc                                                                                                                                                    |
| `packages/localization-plugin/README.md`                                             | §3.11 recipe                                                                                                                                                   |
| `test/package-readme-fence-compiler.test.ts`                                         | D12 counts (localization 7 → 8; others unchanged)                                                                                                              |
| READMEs and `AGENT_CARD.md` of feature-flags, queue, resilience, secrets, cloudflare | behaviour docs for D1–D6, D8–D10 (C1–C3, C9)                                                                                                                   |
| `PUBLIC_API.md`, `docs/upgrading.md`, `docs/deployment.md`                           | C1–C3, C6–C8                                                                                                                                                   |
| `CHANGELOG.md`                                                                       | `### Security` (V13-286), `### Fixed`, `### Changed` (D10 delete; a `**BREAKING — …**` bullet for D3), `### Added` (D8); each bullet ends `(M143v, !N; V13-…)` |
| ROADMAP M143v row list                                                               | the V13-294 half (done in the plan commit)                                                                                                                     |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                | src covered                              | Key assertions (and the signature each call type-checks against)                                                                          |
| ------------------------------------------------------------------------ | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `feature-flags-plugin/test/unit/launchdarkly-provider.test.ts`           | `launchdarkly-provider.ts`               | §3.1–3.3 cases through `toLaunchDarklyContext(ctx?: FlagContext)` and the recording fake `ILaunchDarklyClient`; each fails on `646e18dc1` |
| `feature-flags-plugin/test/unit/launchdarkly-growth.test.ts`             | `launchdarkly-provider.ts`               | LRU cap still holds with the new key                                                                                                      |
| `feature-flags-plugin/test/integration/launchdarkly-real-import.test.ts` | `launchdarkly-module.ts`, provider       | guarded real SDK through `TestData` (§3.3): tenant-kind targeting, the reserved-`key` case with its positive control                      |
| `feature-flags-plugin/test/unit/feature-flag-middleware.test.ts`         | `feature-flag-middleware.ts`             | §3.4 cases; a kernel app via `inject` for bodies and the first-request answer                                                             |
| `secrets-plugin/test/unit/secrets-service.test.ts`                       | `secrets-service.ts`                     | §3.5 refresh after TTL with the default clock                                                                                             |
| `resilience-plugin/test/unit/timeout.test.ts`, `bulkhead.test.ts`        | `timeout.ts`, `bulkhead.ts`              | helper tables, boundaries, read-once copy                                                                                                 |
| `resilience-plugin/test/unit/resilience-service.test.ts`                 | `resilience-service.ts`                  | `wrap(fn, { timeout })` and `{ bulkhead }` refusals before `fn` runs; mutated default refused                                             |
| `resilience-plugin/test/unit/resilience-plugin.test.ts`                  | `resilience-plugin.ts`                   | `defaultBulkhead` refused at registration                                                                                                 |
| `queue-plugin/test/unit/queue-service.test.ts`                           | `queue-service.ts`                       | §3.9 cases with the memory adapter, plus a fake adapter with `claimRenewal` for the renewal case                                          |
| `queue-plugin/test/unit/queue-plugin.test.ts`                            | `queue-plugin.ts`, `interfaces/index.ts` | §3.8 range table and default; `app.stop()` waits for the job and its diagnostics settlement; no reserve after `stop()` begins             |
| `cloudflare-plugin/test/unit/stores/kv-cache-store.test.ts`              | `kv-cache-store.ts`                      | §3.10 table                                                                                                                               |
| `cloudflare-plugin/test/unit/plugin/cloudflare-plugin.test.ts`           | `cloudflare-plugin.ts` (unchanged path)  | `cache.defaultTtlSeconds: NaN` refused at registration                                                                                    |
| `cloudflare-plugin/test/unit/bindings/binding-registry.test.ts`          | `binding-registry.ts` (JSDoc only)       | unchanged; JSDoc checked by the docs-claims review and the probe                                                                          |
| `test/package-readme-fence-compiler.test.ts`                             | the six READMEs                          | new fences compile; counts raised by exactly the number added                                                                             |

Every code test is shown failing on `646e18dc1` before its fix is applied (the probe output in §0.1
is the before-evidence; the tests repeat it).

## 7. Verification gates

```bash
git branch --show-current   # MUST be feat/m143v-background-lane
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run check:docs
pnpm run test:tooling
pnpm test:coverage feature-flags-plugin queue-plugin resilience-plugin secrets-plugin cloudflare-plugin localization-plugin common
pnpm run test:deno-lane
pnpm run release:publish --dry-run
pnpm run release:verify 0.14.0
```

Suites run one at a time through `setu-suite-queue`; logs stay in the session notes folder. The
probes in §0.1 are re-run on the final tree and kept as after-evidence.

## 8. Risks & mitigations

- **A job that never settles holds `stop()` for the whole bound, before the HTTP drain.** → The
  bound is the answer, logged with the running count; `0` restores today's behaviour; the budget
  texts add the two bounds.
- **A plugin registered before the queue (service discovery) runs its `onStopping` after the queue's
  wait.** → The application still serves normally during that wait; documented beside the budget.
- **A caller with per-request attributes loses the sync cache.** → Documented in the README with the
  `isEnabledAsync` advice; the LRU cap keeps memory bounded.
- **Code that reads fields off `LaunchDarklyContext` stops compiling.** → the CHANGELOG
  `**BREAKING**` bullet and `docs/upgrading.md` show the narrowing. Rules that read a `tenant`
  attribute keep matching: it is not a reserved name and still travels on the `user` context.
- **The out-of-lane `common` JSDoc and root-test edits conflict with another lane.** → M143s does
  not touch `resilience.ts`; the fence test is edited one line per README; whichever merges second
  rebases.

## 9. Out of scope

- Cancelling a running processor when the drain bound expires: `IJob` has no `AbortSignal`
  (`packages/common/src/services/queue.ts`); adding one is a `common` contract change for a later
  letter.
- Exposing the kernel's `drainTimeoutMs` to plugins (Pipeline lane).
- The `grpc.ts` half of V13-313 (M143s, D11).
- Moving `STATUS_TITLES` into `common` so every plugin can share it (Pipeline lane).
- Closing the rows: the `0.14.0` published re-run.

## 10. Design security review

The committed-tree security audit runs before merge, following
`.roo/skills/security-audit/SKILL.md`, in a fresh context handed only this plan, the branch, the
commit and the reports.

**Assets.** Which flags a user is served (entitlements, gated features, kill switches); the identity
and tenant LaunchDarkly evaluates; the integrity of the per-context snapshot cache; the values in a
flag context (an email, an IP) that must not reach logs; job acknowledgement at shutdown (a job
processed twice or lost); the freshness of a rotated secret.

**Attackers and faults.** An application that forwards client-controlled data into
`FlagContext.attributes` (a profile field, a header), so a user can name an attribute `key`, `kind`,
`anonymous` or `_meta`, or pick values that encode alike (`NaN`, `Infinity`, `'null'`); a user who
belongs to two tenants; a user whose id is `'__anonymous__'` or `''`; a flag flipped while a refill
is in flight; a shutdown during a slow job; a configuration value that reaches a timer as `NaN` or
above 2^31-1.

**Budgets.** The snapshot map stays capped at `maxCachedContexts`; the drain wait at
`drainTimeoutMs`; one `warn` per reserved attribute name per provider; at most one refill per
context while a snapshot exists.

Obligations it probes, each with a positive control:

1. **No attribute replaces the identity.** For each reserved name, through `isEnabled`,
   `isEnabledAsync`, the startup prewarm and a direct `toLaunchDarklyContext` call, and with the key
   and the context built from one read of the attributes, the context LaunchDarkly receives carries
   the caller's `userId` (or the anonymous marker), `kind` and `anonymous`.
2. **No cross-context snapshot.** No sequence of calls makes the sync path answer a context from a
   snapshot fetched for a different `userId`, `tenantId` or attribute set — including non-finite
   attribute values, the `'__anonymous__'` and `''` user ids, LRU eviction, and a refill that
   resolves after an `update`.
3. **The tenant reaches LaunchDarkly** as the `tenant` kind's key, and only from a non-empty
   `tenantId`.
4. **No context value in logs.** A refill failure or a dropped reserved attribute writes no tenant
   id or attribute value to the logger.
5. **The guard decides from the real value** on the first request and answers the configured status
   with its own title; an unserveable `statusCode` is refused when the guard is built.
6. **Shutdown.** No job's ack runs against a disconnected adapter inside the bound, and its
   dependencies are still up while it runs; past the bound, the warn names the count and the job is
   redelivered by Redis, SQS and RabbitMQ (and lost, with every other queued job, by the memory
   adapter).
7. **Bounds.** Every refused timeout, bulkhead and KV TTL value is refused before a timer, a call or
   a `kv.put` runs.
