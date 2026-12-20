# Resilience policies for calls with per-request arguments (`@setu-ts/common`, `@setu-ts/resilience-plugin`)

> **Status:** Planning — D1 decided: option A (maintainer, 2026-12-20). Branch:
> `fix/resilience-call-args`, cut from `origin/develop` at `d6a32d188`. `main` and `develop` are
> protected — all work (implementation + fixes) stays on this one branch until it merges via a
> single PR into `develop`. No ROADMAP entry: a defect in merged code (`fix/`), so the CLAUDE.md
> status line is the only tracking edit.

## 0. Objective & scope

`IResilienceService.wrap(fn, options)` builds its breaker, bulkhead and retry state once and returns
`HardenedCall<T> = (signal?: AbortSignal) => Promise<T>`. The README tells callers to hoist the
`wrap()` so that state persists. A call whose arguments change per request — the
`apps/grpc-workspace` orders service calling billing's `Quote({ items })` — cannot pass those
arguments into a hoisted callable. Its only choices today are a `wrap()` per request, whose breaker
then never opens, or a shared mutable variable read by the hoisted closure, which races under
concurrent requests. This change adds one way to build the pattern chain once and run any call
through it per request, with that call's own arguments, sharing one breaker, bulkhead and retry
policy across calls. `wrap()` keeps its behaviour and becomes a thin user of the same chain.

Found while adding gRPC-aware retry to `apps/grpc-workspace` on `feat/example-apps-new-features`;
the maintainer chose on 2026-12-20 (example-apps D9, option A) to fix the seam before the example
uses it.

- **In scope:**
  - The contract addition in `packages/common/src/services/resilience.ts` chosen in §3.1.
  - Its implementation in `packages/resilience-plugin/src/services/resilience-service.ts`, with
    `wrap()` routed through the same chain builder (§3.2).
  - Tests, `PUBLIC_API.md`, the resilience README, `CHANGELOG.md` and `docs/upgrading.md` (§2, §6).
- **NOT this change:**
  - The `apps/grpc-workspace` orders → billing retry itself — `feat/example-apps-new-features`.
  - `@Retryable` (`packages/decorator-plugin/src/decorators/retryable.ts:110`) keeps its per-call
    `wrap(...)()`: it configures retry only, which holds no state across calls, so it is unaffected.

## 1. Contracts verified from SOURCE (not names)

| Reference                         | Source (file:line)                                                                    | Verified surface / fact                                                                                                                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ResilientCall<T>`                | `packages/common/src/services/resilience.ts:37`                                       | `(signal: AbortSignal) => Promise<T>`; a zero-argument function stays assignable.                                                                                                                                                                                    |
| `HardenedCall<T>`                 | `packages/common/src/services/resilience.ts:51`                                       | `(signal?: AbortSignal) => Promise<T>`; no argument slot.                                                                                                                                                                                                            |
| `IResilienceService.wrap`         | `packages/common/src/services/resilience.ts:306`                                      | `wrap<T>(fn: ResilientCall<T>, options?: WrapOptions): HardenedCall<T>` — the interface's only member.                                                                                                                                                               |
| `WrapOptions`                     | `packages/common/src/services/resilience.ts:259`                                      | `circuitBreaker`, `retry` (partial, merged over `defaultRetry`), `timeout`, `bulkhead`.                                                                                                                                                                              |
| `ResilienceService.wrap`          | `packages/resilience-plugin/src/services/resilience-service.ts:95-150`                | Resolves and validates policies, then builds timeout → retry → breaker → bulkhead closures around the one `fn`; the returned function checks `throwIfAborted` first.                                                                                                 |
| `CircuitBreaker.execute`          | `packages/resilience-plugin/src/patterns/circuit-breaker.ts:79`                       | Already generic per call: `execute<T>(fn: ResilientCall<T>, signal?)`.                                                                                                                                                                                               |
| `Bulkhead.run`                    | `packages/resilience-plugin/src/patterns/bulkhead.ts:129`                             | Already generic per call: `run<T>(fn: ResilientCall<T>, signal?)`.                                                                                                                                                                                                   |
| `runWithRetry` / `runWithTimeout` | `packages/resilience-plugin/src/patterns/retry.ts:221`, `timeout.ts:66`               | Generic per call; neither holds state between calls.                                                                                                                                                                                                                 |
| Default retry predicate           | `packages/resilience-plugin/src/patterns/retry.ts:149-150`                            | `defaultRetryOn` reads `retryHintOf(error)` from `@setu-ts/common` first, then `statusCode`/`status`.                                                                                                                                                                |
| Other `IResilienceService` makers | `grep -rln "implements IResilienceService"` over `packages`, `apps`                   | `ResilienceService`, plus two hand-built test doubles that gain `policy`: `packages/common/test/unit/index.test.ts:151` and `packages/decorator-plugin/test/unit/retryable.test.ts` (`recorderService`, found by `tsc`; the class-only grep missed object literals). |
| `wrap` consumers                  | `decorator-plugin/src/decorators/retryable.ts:110`, `plugin/decorator-plugin.ts:1096` | Both call `wrap(fn, { retry })` — unchanged by this plan.                                                                                                                                                                                                            |

## 2. Committed-doc conflicts — resolved here, shipped as named doc deliverables

| #   | Conflict                                                                                                                                                                                               | Resolution (picked side)                                                                                          | Doc deliverable (same PR)                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| C1  | `packages/resilience-plugin/README.md:37-40` says to hoist `wrap()` and call per request, which no call with per-request arguments can follow; `PUBLIC_API.md` (Resilience section) lists `wrap` only. | The README is right about sharing state; it is incomplete. The new entry point (§3.1) is how such calls share it. | README "Hoist the wrapped call" note and Usage gain the per-argument form; PUBLIC_API.md Resilience section. |

## 3. Design decisions

### 3.1 D1 — the shape that runs a per-request call through shared state (decided: A)

**Decision:** which public shape lets a call with per-request arguments run through one shared
breaker, bulkhead and retry policy. **Context:** `HardenedCall<T>`
(`packages/common/src/services/resilience.ts:51`) has no argument slot, and `wrap()` (`:306`) binds
one `fn` when the chain is built
(`packages/resilience-plugin/src/services/resilience-service.ts:107-130`). Every pattern layer is
already generic per call (§1), so the chain itself can take a different function each call.

| Option                                                | What it does                                                                                                                                                                                                                                                                                                                                                                                                     | What frameworks do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Developer impact and way out                                                                                                                                                                                                                                                                                                    | Cost and effect                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A (recommended)** `policy(options)` → `{ execute }` | New `IResilienceService.policy(options?: WrapOptions): IResiliencePolicy`, where `IResiliencePolicy.execute<T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T>`. Hoist the policy; per request call `policy.execute((signal) => billing.quote({ items }, { signal }))`. `T` is per call, so one policy can guard several methods of one dependency. `wrap(fn, o)` becomes `policy(o)` plus a bound `fn`. | cockatiel: policy built once, `execute(fn, signal?)` per call, `fn` gets `{ signal }`, README: reuse "the same circuit breaker across multiple requests" ([README](https://github.com/connor4312/cockatiel)). Polly v8: pipeline built at startup, `ExecuteAsync(callback, token)` per call ([pipelines](https://www.pollydocs.org/pipelines/index.html)). Failsafe: a saved `FailsafeExecutor` runs `executor.run(this::connect)` ([failsafe.dev](https://failsafe.dev/)). resilience4j: `circuitBreaker.executeSupplier(supplier)` ([source](https://github.com/resilience4j/resilience4j/blob/master/resilience4j-circuitbreaker/src/main/java/io/github/resilience4j/circuitbreaker/CircuitBreaker.java)). | Hit: a third-party `IResilienceService` implementation (none first-party, §1) must add `policy`. Way out: build the chain once in `policy` and keep `wrap` as `policy(o)` plus `fn` — the shape §3.2 uses. Callers of `wrap` change nothing. A caller with arguments moves from a per-request `wrap()` to a hoisted `policy()`. | Small: one interface and type in `common`, `wrap` refactored around a chain builder already generic per layer. Arguments travel through the closure (cockatiel's way), not a state slot (Polly's). Breaking for implementors, ships in minor `0.14.0`. |
| B `wrap` over a function of arguments                 | New `wrapWith<A, T>(fn: (args: A, signal: AbortSignal) => Promise<T>, options?): (args: A, signal?: AbortSignal) => Promise<T>`. Hoist `const quote = resilience.wrapWith((args, signal) => billing.quote(args, { signal }), opts)`; per request `quote({ items })`.                                                                                                                                             | opossum: `new CircuitBreaker(action)`, `breaker.fire(x, y)` passes its arguments to the action ([README](https://github.com/nodeshift/opossum)). resilience4j: `static <T, R> Function<T, R> decorateFunction(circuitBreaker, function)` ([source](https://github.com/resilience4j/resilience4j/blob/master/resilience4j-circuitbreaker/src/main/java/io/github/resilience4j/circuitbreaker/CircuitBreaker.java)). Polly v8's state overload passes a parameter "without using a closure" ([pipelines](https://www.pollydocs.org/pipelines/index.html)).                                                                                                                                                       | Hit: same implementors as A (a new method). Callers get a typed, argument-shaped callable. Way out for several methods on one dependency: none — each `wrapWith` builds its own breaker, so `Quote` and a second billing method cannot share one; the caller would fall back to A's shape by hand.                              | Small, similar to A. One `A` and one `T` per wrapped function ties state to one method; a single argument object (not a rest tuple) because an optional trailing `signal` after rest parameters cannot be typed. Breaking for implementors, `0.14.0`.  |
| C hardened call that also takes a function            | `HardenedCall<T>` gains `execute<U>(fn: ResilientCall<U>, signal?): Promise<U>`, sharing the state of the `wrap()` that produced it: `const guarded = resilience.wrap(defaultFn, opts); guarded.execute((s) => billing.quote({ items }, { signal: s }))`.                                                                                                                                                        | no analogue found — cockatiel, Polly, Failsafe and resilience4j all separate the policy from the call; none returns a bound call that also runs other calls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Hit: every caller that builds a `HardenedCall` by hand (a test double, a custom implementation) must add `execute`, since the type itself changes. Way out: none cheap — the `wrap` signature still demands a `fn` a caller with only per-request calls does not have, so it passes a dummy.                                    | Small code, but a confusing shape: the bound `fn` and `T` are meaningless for the argument case. Widens a type used outside the service. Breaking for implementors and hand-built `HardenedCall`s.                                                     |
| D no change (status quo)                              | Keep `wrap` only; document a per-request `wrap()` or a closure reading shared state.                                                                                                                                                                                                                                                                                                                             | cockatiel warns a breaker not reused "won't do anything" ([README](https://github.com/connor4312/cockatiel)) — the per-request `wrap()` this would leave callers with.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Hit: every call with arguments. A per-request `wrap()` loses the breaker and bulkhead silently (README:37-40); a shared variable races under concurrency. Way out: none that keeps state. The example-apps rule forbids both in an example.                                                                                     | No code. The `apps/grpc-workspace` retry stays blocked.                                                                                                                                                                                                |

**Why A:** it is the shape every verified library leads with (policy built once, a call run through
it per request), and only A lets several calls to one dependency share one breaker.

- **Test home:** `test/unit/resilience-service.test.ts` (policy cases),
  `test/integration/resilience-integration.test.ts` (one breaker across calls with different
  arguments).

### 3.2 One chain builder behind both entry points

- **Decision:** `ResilienceService` gets a private `#buildChain(options)` that resolves and
  validates the policies exactly as `wrap()` does today (same order, same error classes, same
  moment; the timeout, retry and missing-default refusals name their entry point, `resilience.wrap`
  or `resilience.policy`) and returns a generic
  `<T>(fn: ResilientCall<T>, signal?: AbortSignal) => Promise<T>` with the `throwIfAborted` check
  first. `policy(options)` returns `Object.freeze({ execute })` over it. `wrap(fn, options)` builds
  the chain once and returns `async (signal) => execute(fn, signal)`.
- **Why:** CLAUDE.md "one capability, one implementation": both entry points funnel through one
  chain, so they cannot drift.
- **Test home:** `resilience-service.test.ts` — one table of option sets drives `wrap(fn, o)()` and
  `policy(o).execute(fn)` and asserts identical outcomes, under a non-default config.

### 3.3 State shared across calls of one policy

- **Decision:** one `policy()` holds one breaker and one bulkhead; every `execute` of it shares
  them. Two `policy()` calls never share state.
- **Why:** the purpose of the change (§0).
- **Test home:** `resilience-integration.test.ts` — five `execute` calls carrying five different
  argument objects against a failing fake open the breaker; the sixth fails fast with
  `CircuitOpenError` and never invokes its function. A second `policy()` with the same options is
  still closed. A bulkhead `maxConcurrent: 1, maxQueue: 0` sheds the second concurrent `execute`
  with `BulkheadFullError`.

### 3.4 Retry predicate and the gRPC retry hint

- **Decision:** `execute` uses the same resolved retry policy, so `retryOn` defaults to
  `defaultRetryOn`, which reads `retryHintOf` first. No new retry code.
- **Why:** the hint is honoured by the shared `runWithRetry`; a second path would split it.
- **Test home:** `resilience-service.test.ts` — an `execute` whose function throws an error carrying
  a `false` retry hint with status 503 runs once; one carrying a `true` hint with status 404 retries
  to the limit.

### 3.5 Caller signal

- **Decision:** `execute(fn, signal)` links `signal` into every layer exactly as `HardenedCall`
  does: an already-aborted signal rejects before `fn` runs, an abort mid-call reaches `fn`'s signal,
  stops retry between attempts and rejects a queued bulkhead waiter.
- **Why:** parity with `wrap`'s documented cancellation (resilience.ts:296-301).
- **Test home:** `test/integration/cancellation.test.ts` — the existing cancellation cases run
  against `policy().execute` as well as `wrap()`.

### 3.6 `wrap()` unchanged

- **Decision:** `wrap()`'s signature, validation errors, the moment they throw (at `wrap`, before
  any call), and per-callable state are unchanged.
- **Why:** existing callers and `@Retryable` depend on them.
- **Test home:** the whole existing suite passes unmodified; plus a negative test: two `wrap()`
  calls with the same options do not share a breaker (opening one leaves the other closed), and an
  invalid policy still throws at `wrap()` with no call made.

## 4. Exported surface — every symbol names its consumer

**Breaking for implementors:** a required `policy` member is added to the published
`IResilienceService` interface; a custom implementation must add it — ships in minor `0.14.0`.

| Exported symbol                        | Kind      | Consumer / real code path that READS it                                                                                                                                                                    |
| -------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IResilienceService.policy` (`common`) | method    | `ResilienceService.policy`; `apps/grpc-workspace` orders → billing on `feat/example-apps-new-features`; README Usage.                                                                                      |
| `IResiliencePolicy` (`common`)         | interface | Return type of `policy`; `ResilienceService`; imported from `@setu-ts/common`, like `IResilienceService`: the plugin barrel (`packages/resilience-plugin/src/index.ts:21-23`) re-exports no `common` type. |

### 4.1 Options — every option names its consumer

| Option                          | Consumer                        | Behavior (per implementation)                                                           |
| ------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| `policy(options?: WrapOptions)` | `ResilienceService.#buildChain` | Same `WrapOptions` as `wrap`, same defaults, same validation and errors. No new option. |

## 5. Implementation files

| File                                                            | Purpose                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `packages/common/src/services/resilience.ts`                    | `IResiliencePolicy`, `IResilienceService.policy`, JSDoc with an argument-carrying example. |
| `packages/common/src/index.ts`                                  | Export `IResiliencePolicy`.                                                                |
| `packages/resilience-plugin/src/services/resilience-service.ts` | `#buildChain`, `policy`, `wrap` routed through it.                                         |

## 6. Test plan (every `src/` file mapped; per-file 90% bar)

| Test file                                                                    | src covered                            | Key assertions (and the signature each call type-checks against)                                                                                                        |
| ---------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/resilience-plugin/test/unit/resilience-service.test.ts`            | `resilience-service.ts`                | §3.2 parity table; §3.4 hint cases; `policy(true options)` with and without defaults throws as `wrap` does; frozen result. `execute<T>(fn: ResilientCall<T>, signal?)`. |
| `packages/resilience-plugin/test/integration/resilience-integration.test.ts` | `resilience-service.ts` via the plugin | §3.3 one breaker across calls with different arguments; separate policies separate; bulkhead shared; §3.6 negative test.                                                |
| `packages/resilience-plugin/test/integration/cancellation.test.ts`           | `resilience-service.ts`                | §3.5 pre-aborted, mid-call, between retries, queued bulkhead — through `policy().execute`.                                                                              |
| `packages/common/test/unit/index.test.ts`                                    | `common/src/index.ts`                  | `IResiliencePolicy` is exported (type-level).                                                                                                                           |

## 7. Verification gates

```bash
git branch --show-current   # MUST be fix/resilience-call-args
pnpm run check:plan
pnpm run fmt:check
pnpm run lint
pnpm run check
pnpm run test:tooling
pnpm test:coverage packages/common packages/resilience-plugin packages/decorator-plugin
pnpm run test:deno-lane
pnpm run release:publish --dry-run
```

Read the ANSI-stripped per-file table for every changed `src` file (≥90% branch/function/line). Then
the code-review and docs-claims passes and the CodeRabbit CLI run. No security audit: the change
crosses no trust boundary (an in-process composition of existing patterns).

## 8. Risks & mitigations

- Refactoring `wrap` moves validation timing → §3.6 negative test asserts the throw still happens at
  `wrap()` before any call, and the existing suite runs unmodified.
- A generic `execute<T>` over one breaker mixes result types → each call's `T` is local to its
  `execute`; the breaker counts outcomes only and stores no result (`circuit-breaker.ts:79`).

## 9. Out of scope

- Using the new shape in `apps/grpc-workspace` — `feat/example-apps-new-features`, after this
  merges.
- A Polly-style state argument on `execute` — not chosen in D1; arguments travel by closure.
