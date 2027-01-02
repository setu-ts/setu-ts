# @setu-ts/resilience-plugin

Circuit breaker, retry, timeout, and bulkhead. Registers an `IResilienceService` under
`CAPABILITIES.RESILIENCE` (`'resilience'`).

Zero dependencies. `wrap()` and `policy()` compose the four patterns around any
`(signal: AbortSignal) => Promise<T>` in a fixed order — **bulkhead → circuitBreaker → retry →
timeout → fn** — and builds them once per `wrap` or `policy` into a state-preserving chain, so the
breaker and bulkhead accumulate state across calls.

## Installation

```bash
npm install @setu-ts/resilience-plugin
# Deno: deno add npm:@setu-ts/resilience-plugin
```

```typescript
import { ResiliencePlugin } from '@setu-ts/resilience-plugin';
```

## Usage

```typescript
import { ResiliencePlugin } from '@setu-ts/resilience-plugin';
import { CAPABILITIES, type IResilienceService } from '@setu-ts/common';

app.register(
  ResiliencePlugin({
    defaultRetry: { limit: 3, delayMs: 100, backoff: 'exponential' },
    defaultCircuitBreaker: { threshold: 5, windowMs: 10_000, resetTimeoutMs: 30_000 },
  }),
);

const resilience = app.services.get<IResilienceService>(CAPABILITIES.RESILIENCE);

// `retry: true` consumes the plugin default; `timeoutMs` is per-wrap.
const callApi = resilience.wrap(() => externalApi.call(), { retry: true, timeoutMs: 2000 });

await callApi();
```

A call whose arguments change per request hoists a `policy()` instead — the chain is built once, and
every request runs its own arguments through it:

```typescript
declare const billing: {
  quote(order: { items: number[] }, opts: { signal?: AbortSignal }): Promise<{ total: number }>;
};

// Hoist the policy once, at module or plugin scope:
const billingPolicy = resilience.policy({ circuitBreaker: true, retry: true, timeoutMs: 2000 });

// Per request, that request's arguments travel in the closure:
const items = [1, 2, 3];
const quote = await billingPolicy.execute((signal) => billing.quote({ items }, { signal }));
```

> **Hoist the wrapped call — or the policy.** `wrap()` and `policy()` build their breaker, bulkhead
> and retry state ONCE — so one written inside a handler runs fresh on every request and its circuit
> breaker can never open (retry and timeout still work, which makes the mistake silent). Hoist at
> module or plugin scope; call per request. For a call whose arguments change per request, hoist a
> `policy()` and call `execute` per request with a closure carrying that request's arguments: one
> policy shares one breaker, bulkhead and retry policy across every call and every result type.

## Options

| Option                  | Type                   | Description                                                                                                                                                                                                      |
| ----------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultCircuitBreaker` | `CircuitBreakerPolicy` | Count or rate policy, consumed when a `wrap` or `policy` sets `circuitBreaker: true`. Invalid defaults throw `RangeError` when the plugin is created; invalid explicit policies throw at `wrap()` or `policy()`. |
| `defaultRetry`          | `RetryPolicy`          | Used by `retry: true` and as defaults for partial retry policies.                                                                                                                                                |
| `defaultBulkhead`       | `BulkheadPolicy`       | Consumed when a `wrap` or `policy` sets `bulkhead: true`.                                                                                                                                                        |

Setting a pattern to `true` with **no matching plugin default throws** — an unconfigured policy is a
mistake, not a silent no-op. A retry `limit` must be a safe integer at least 1 and `delayMs` must be
finite and non-negative. Invalid `defaultRetry` throws `RangeError` when the plugin is created; an
invalid policy selected by `wrap` or `policy` throws `RangeError` when it is selected, before any
function runs. `limit: 1` is valid and executes one attempt. Delays are milliseconds.

## Errors

`TimeoutError`, `BulkheadFullError`, and `CircuitOpenError` are exported for `instanceof` handling,
and each carries an HTTP status an application running `errorHandler` answers with. Shedding is the
bulkhead's purpose, so the status is part of the contract rather than an implementation detail:

| Error               | Served status | The condition the caller can act on                             |
| ------------------- | ------------- | --------------------------------------------------------------- |
| `BulkheadFullError` | `503`         | The bulkhead is at capacity and shed the call — back off.       |
| `CircuitOpenError`  | `503`         | The breaker is failing fast on a failing dependency — back off. |
| `TimeoutError`      | `504`         | The protected call did not answer within its deadline.          |

**None of them carries `Retry-After`.** The bulkhead's queue drains on the order of one protected
call's latency, which the framework does not measure, so it holds no honest value to state; `503` is
itself the retryable signal (RFC 9110). The rate limiter's `Retry-After` is the deliberate asymmetry
— a fixed window genuinely knows when it resets.

## Semantics

- The circuit breaker uses a monotonic rolling failure window with an open → half-open cooldown.
- An error with a 3xx or 4xx status, or the matching gRPC code such as `NotFound`, doesn't count as
  a failure of the service. Neither does a request that the guarded `fetch` refused before sending,
  or a call whose caller left. Every other rejection counts, also one that ran into a time limit. To
  decide yourself, set `isFailure` on the breaker policy; `() => true` counts every rejection. The
  SDK client's breaker follows the same rule.
- An operation that ends itself with an `AbortError` looks like a caller that left. Use
  `AbortSignal.timeout()` for its time limit, or count it with `isFailure`.
- A count policy `{ threshold, windowMs, resetTimeoutMs }` trips at `threshold` failures within
  `windowMs` ms. A rate policy `{ failureRateThreshold, minimumCalls, windowMs, resetTimeoutMs }`
  trips on a failure when at least `minimumCalls` calls are in the window and at least
  `failureRateThreshold` percent failed. Both successes and failures count toward `minimumCalls`.
  The rate window uses ten buckets of `windowMs / 10` ms: expiry is bucket-granular, so a call
  counts for between `0.9 * windowMs` and `windowMs`. Success never clears failures. Only a
  successful half-open probe resets the window. Already-aborted calls are not recorded. The breaker
  records the result of its inner layers (retry and timeout): rejection is failure, resolution is
  success. It sees the final result after retries, not each attempt: a timed-out attempt followed by
  a successful retry records success. With a timeout and no successful retry, the timeout counts as
  failure even if the function ignores the signal and later resolves. Without a timeout, a function
  ignoring a mid-flight abort and resolving records success.
- While a half-open trial runs, other calls are refused until that trial is older than
  `resetTimeoutMs` — or, with `resetTimeoutMs: 0`, older than the rolling `windowMs`. The next call
  then becomes the new trial. A replaced trial closes a breaker that is still half-open when it
  succeeds, and changes nothing when it fails. A trial that nobody replaced counts whenever it ends.
- On Cloudflare Workers, pass `waitUntil` to `RuntimePlugin`, as generated projects do, so that a
  bulkhead call can finish and free its slot after its request. Cloudflare keeps work alive for up
  to 30 seconds after the response, and a call that runs longer keeps its slot. Without `waitUntil`,
  or after those 30 seconds, queued calls can also hang when other waiting clients have left. A call
  in the queue can then wait until the client leaves; `maxQueue: 0` or a `signal` ends that.
- On Cloudflare Workers, a queued call whose client left can hold its place in `maxQueue` until
  `maxConcurrent` more slots have been freed. Make a protected function `async`: an error it throws
  at once can otherwise let more calls wait than `maxQueue`.
- Policies use the shared `breakerPolicyRangeError` validation: `threshold` and `minimumCalls` are
  positive safe integers, `failureRateThreshold` is finite from 1 to 100, `windowMs` is finite and
  greater than 0 (count) or at least 10 (rate), at most 2147483647; `resetTimeoutMs` is finite from
  0 to 2147483647. Fields of both arms, or neither arm, are refused.
- The `timeoutMs` of `wrap` and `policy` is finite, above 0 and at most 2147483647 ms.
  `BulkheadPolicy.maxConcurrent` is a safe integer of at least 1 and `maxQueue`, when set, a safe
  integer of at least 0 — `Infinity` still means "no limit" for both. Every violation is a
  `RangeError`: at `wrap()` or `policy()` for the selected policies, and when the plugin is created
  for `defaultBulkhead`.
- **`timeoutMs` cancels the attempt.** The wrapped function receives an `AbortSignal` that the
  timeout aborts when the deadline elapses, with the `TimeoutError` as its `reason`; the timer is
  cleared in a `finally`. Forward the signal to your I/O (`fetch(url, { signal })`) and the call is
  genuinely cancelled. Work that ignores the signal keeps running in the background while the
  caller's `await` rejects — a property of the supplied function, not of the wrapper.
- **`timeoutMs` limits each try, not the whole call.** Retry delays and the time spent waiting in
  the bulkhead queue are not part of it. To limit the whole call, pass a signal:
  `policy.execute(fn, AbortSignal.timeout(5000))`, or give it to the function `wrap` returns. The
  signal ends a call that waits in the queue or between two tries. A try that is already running
  ends only when `fn` uses the signal it receives, or at its `timeoutMs`.
- The bulkhead is a bounded FIFO queue; overflow rejects with `BulkheadFullError`.

## Retry defaults and partial overrides

Retry policies count total attempts. Exponential backoff defaults to full jitter and fixed backoff
uses exact delays. Set `jitter: 'none'` for deterministic waits. `maxDelayMs` caps the delay before
jitter and must be within the timer limit (2,147,483,647 ms). A full-jitter wait is a whole number
of milliseconds and never exceeds the cap.

The default predicate reads a retry hint first (`retryHintOf` in `@setu-ts/common`): an error
branded with one — `@setu-ts/grpc-plugin`'s clients mark every `ConnectError`, and only
`Unavailable` may be repeated; a call its caller cancelled is not marked — is retried exactly when
its `retryable` says so, before any status field is read. Without a hint, the predicate skips 4xx
failures except 408, 425 and 429, retries a 5xx, and retries anything carrying no status at all; the
`common` status hint gets the same 4xx rule. Set `retryOn: () => true` to restore retrying those
failures. A throwing predicate ends the sequence with its own error. A caller abort ends retries.
`retryOn` may be asynchronous: `(error: unknown) => boolean | Promise<boolean>`. Invalid backoff,
jitter, cap or predicate values raise `RangeError`. A retry object in `wrap` or `policy` merges over
`defaultRetry`. Without a default, supply `limit` and `delayMs`; omitted backoff then means fixed.
To repeat more codes of a gRPC call, pass `retryOn`, and wrap only calls that are safe to run twice.

## Exports

| Export                    | Kind      |
| ------------------------- | --------- |
| `ResiliencePlugin`        | function  |
| `BulkheadFullError`       | class     |
| `CircuitOpenError`        | class     |
| `TimeoutError`            | class     |
| `ResiliencePluginOptions` | interface |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#resilience-setu-tsresilience-plugin).
