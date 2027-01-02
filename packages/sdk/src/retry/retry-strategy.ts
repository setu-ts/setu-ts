/**
 * Internal retry strategy for the HTTP client.
 *
 * Implements retry classification, `Retry-After` parsing, and
 * the fixed/exponential backoff loop using the shared `RetryPolicy` from common.
 *
 * Classification operates on the real error type emitted by `HttpClient` —
 * `HttpClientError` for non-2xx responses (carrying `status` and `headers`)
 * and transport rejections otherwise — rather than a raw `Response`.
 *
 * @internal
 */

import { checks } from '../http/client-checks.ts';
import { systemNow } from '../http/timing.ts';
import type { ClientRetryPolicy, IClientTiming } from '../http/contracts.ts';

// The one retry-delay schedule, shared with the resilience plugin's retry
// pattern. A dependency-free `common` subpath, like the breaker window: the
// SDK's browser bundle carries no other `common` runtime code.
import { retryDelayFor } from '@setu-ts/common/retry-delay';

import { HttpClientError, outboundRefusalReasonOf } from '../errors.ts';

// JavaScript runtimes clamp larger setTimeout delays, commonly to 1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Every field of a retry policy; the compiler refuses a missing one. */
const RETRY_POLICY_FIELDS = {
  limit: true,
  delayMs: true,
  backoff: true,
  jitter: true,
  maxDelayMs: true,
  maxRetryAfterMs: true,
} satisfies Record<keyof ClientRetryPolicy, true>;

/**
 * Validate a retry policy and return a frozen shallow copy of it.
 *
 * The one owner of the retry bounds, run by the `HttpClient` constructor so a
 * client built directly enforces what `createClient()` documents. Copying is
 * load-bearing: the client keeps the copy rather than the caller's object, so
 * raising `maxRetryAfterMs`, `delayMs` or `limit` after construction cannot move
 * the validated cap or reach `timing.sleep` with an unchecked delay.
 *
 * @param policy - The caller-supplied retry policy
 * @returns A frozen copy of the validated policy
 * @throws {RangeError} For a backoff other than `fixed` or `exponential`
 * @throws {Error} When another retry setting is invalid
 * @internal
 */
export function validateRetryPolicy(policy: ClientRetryPolicy): Readonly<ClientRetryPolicy> {
  policy = checks.required.object('retry', policy);
  if ('delay' in Object(policy)) {
    throw new TypeError("sdk retry: 'delay' was renamed to 'delayMs'.");
  }
  if ('maxDelay' in Object(policy)) {
    throw new TypeError("sdk retry: 'maxDelay' was renamed to 'maxDelayMs'.");
  }
  // Read each field once, by name: a spread would lose inherited fields and getters.
  const given = policy;
  policy = Object.fromEntries(
    Object.keys(RETRY_POLICY_FIELDS)
      .map((field) => [field, given[field as keyof ClientRetryPolicy]] as const)
      .filter(([, value]) => value !== undefined),
  ) as unknown as ClientRetryPolicy;
  if (!Number.isSafeInteger(policy.limit) || policy.limit < 1) {
    throw new Error('retry.limit must be a positive safe integer');
  }
  if (!Number.isFinite(policy.delayMs) || policy.delayMs < 0) {
    throw new Error('retry.delayMs must be a finite non-negative number');
  }
  if (policy.delayMs > MAX_TIMER_DELAY_MS) {
    throw new Error('retry.delayMs exceeds the maximum timer delay');
  }
  if (
    policy.maxDelayMs !== undefined &&
    (!Number.isFinite(policy.maxDelayMs) || policy.maxDelayMs < 0)
  ) {
    throw new Error('retry.maxDelayMs must be a finite non-negative number');
  }
  if (policy.maxDelayMs !== undefined && policy.maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new Error('retry.maxDelayMs exceeds the maximum timer delay');
  }
  if (
    policy.backoff !== undefined &&
    policy.backoff !== 'fixed' &&
    policy.backoff !== 'exponential'
  ) {
    throw new RangeError("retry.backoff must be 'fixed' or 'exponential'");
  }
  // Widened to `string` on purpose: the check guards a JavaScript caller's
  // value, which no union type can promise.
  const jitter: string | undefined = policy.jitter;
  if (jitter !== undefined && jitter !== 'none' && jitter !== 'full') {
    throw new Error("retry.jitter must be 'none' or 'full'");
  }
  // With a cap set, every wait is bounded by it, so the uncapped schedule
  // can never overflow the timer range; the two refusals below apply only
  // when maxDelayMs is unset.
  if (policy.maxDelayMs === undefined) {
    const largestPolicyDelay = policy.delayMs * 2 ** (policy.limit - 1);
    if (policy.backoff === 'exponential' && !Number.isFinite(largestPolicyDelay)) {
      throw new Error('retry exponential backoff must remain finite');
    }
    if (policy.backoff === 'exponential' && largestPolicyDelay > MAX_TIMER_DELAY_MS) {
      throw new Error('retry exponential backoff exceeds the maximum timer delay');
    }
  }
  if (
    policy.maxRetryAfterMs !== undefined &&
    (!Number.isFinite(policy.maxRetryAfterMs) || policy.maxRetryAfterMs < 0)
  ) {
    throw new Error('retry.maxRetryAfterMs must be a finite non-negative number');
  }
  if (policy.maxRetryAfterMs !== undefined && policy.maxRetryAfterMs > MAX_TIMER_DELAY_MS) {
    throw new Error('retry.maxRetryAfterMs exceeds the maximum timer delay');
  }
  return Object.freeze(policy);
}

// Idempotent/safe methods that may be automatically retried.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/**
 * Errors raised AFTER a response arrived (a JSON parse failure, a response
 * interceptor). The server executed, so a keyed request outside the safe set
 * must not repeat it (M109b §3.9).
 */
const EXECUTED = new WeakSet<object>();

/**
 * Tags an error as raised after the server executed. Mutates nothing the
 * caller can see: the tag lives in this module's `WeakSet`.
 *
 * @internal
 * @param error - Whatever was thrown after a response arrived
 * @returns The same error, tagged
 */
export function markExecuted<T>(error: T): T {
  if (typeof error === 'object' && error !== null) EXECUTED.add(error);
  return error;
}

/** True when an error was raised after a response arrived. */
function isExecuted(error: unknown): boolean {
  return typeof error === 'object' && error !== null && EXECUTED.has(error);
}

/** Retryable status codes: 408, 425, 429, and 500–599 — plus `409` when keyed. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * IMF fixdate — `Sun, 06 Nov 1994 08:49:37 GMT` — the one HTTP-date form the
 * `Retry-After` date form is honored in. The match runs BEFORE `Date.parse`:
 * the parser also accepts spellings outside the HTTP date rules (two-digit
 * years, `UTC`, a missing weekday, a one-digit day), and honoring those would
 * disagree with every sender that spells the header per RFC 9110.
 */
const IMF_FIXDATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/;

/**
 * Read a string as an IMF-fixdate epoch value.
 *
 * @param value - A header value
 * @returns The epoch milliseconds, or `null` when the spelling is not the one
 * honored form or names no real instant
 */
function parseFixdate(value: string): number | null {
  if (!IMF_FIXDATE.test(value)) return null;
  const at = Date.parse(value);
  // `30 Feb` parses as a day in March, so the date must come back as written.
  // The weekday is not compared: the instant is clear without it.
  return Number.isNaN(at) || new Date(at).toUTCString().slice(4) !== value.slice(4) ? null : at;
}

/**
 * Parse a `Retry-After` header value into the milliseconds to wait.
 *
 * Delta-seconds (one or more decimal digits, RFC 9110) counts as today. The
 * HTTP-date form waits until that instant by the system clock — measured from
 * the answer's own `Date` header when it is a readable fixdate (so a server
 * clock skew does not shift the wait), from the local clock otherwise — and
 * never waits backwards: the delta is at least `0`. Any other spelling is
 * unreadable and yields `null`, like today.
 *
 * @param headers - The failing response's headers
 * @returns The wait in milliseconds, or `null` for no or unreadable header
 */
function parseRetryAfterMs(headers: Headers): number | null {
  const value = headers.get('Retry-After');
  if (value === null) return null;
  const text = value.trim();
  // RFC delta-seconds is one or more decimal digits. `Number()` alone also
  // accepts JavaScript spellings such as `1e3`, `+3`, and `0x10`.
  if (/^[0-9]+$/.test(text)) return Number(text) * 1000;
  const at = parseFixdate(text);
  if (at === null) return null;
  const dateHeader = headers.get('Date');
  const from = (dateHeader !== null ? parseFixdate(dateHeader.trim()) : null) ?? systemNow();
  return Math.max(0, at - from);
}

/**
 * Execute `fn` with retry logic governed by `policy`.
 *
 * Retries transport rejections and `HttpClientError` responses with retryable
 * status codes, and only for safe/idempotent methods. When a retryable
 * response carries a `Retry-After` header — delta-seconds, or the HTTP-date
 * form — that wait replaces the computed backoff for that attempt. A refusal
 * from a guarded outbound request (`OutboundRequestRefusedError`, recognised
 * by its name) is never retried, whatever its reason and method: the guard
 * refuses the same request again. A call that `callEnded` reports as over —
 * a response interceptor that threw — is never retried either, on any method.
 *
 * @internal
 */
export async function runWithRetry<T>(
  fn: () => Promise<T>,
  policy: ClientRetryPolicy,
  method: string,
  timing: IClientTiming,
  signal?: AbortSignal,
  keyed = false,
  successfulResponseReceived?: () => boolean,
  callEnded?: () => boolean,
): Promise<T> {
  let lastError: unknown;
  const safeMethod = SAFE_METHODS.has(method.toUpperCase());
  // A keyed request may be repeated on ANY method (M109b §3.9).
  const canRetry = keyed || safeMethod;
  // The default bound is the LARGEST backoff the schedule can actually
  // produce: the policy's growth capped at `maxDelayMs` (or the timer maximum),
  // and zero when the delay is zero — `0 * 2 ** 1024` is NaN, and a NaN bound
  // would honour every `Retry-After`. The result is always finite and within
  // the timer range. An explicit `maxRetryAfterMs` keeps winning.
  const largestScheduleDelay =
    policy.delayMs === 0
      ? 0
      : Math.min(
          policy.maxDelayMs ?? MAX_TIMER_DELAY_MS,
          policy.backoff === 'exponential'
            ? policy.delayMs * 2 ** (policy.limit - 1)
            : policy.delayMs,
        );
  const maxRetryAfterMs = policy.maxRetryAfterMs ?? largestScheduleDelay;

  for (let attempt = 1; attempt <= policy.limit; attempt++) {
    try {
      const result = await fn();
      return result;
    } catch (error) {
      lastError = error;

      // Never retry aborted requests.
      if (signal?.aborted) throw error;

      // A response interceptor that threw has ended the call on EVERY method:
      // the caller's own code refused the answer, so no second request is
      // made — whatever was thrown, a primitive included.
      if (callEnded?.()) throw error;

      // A keyed, non-safe method whose response already arrived is never
      // repeated: the server executed (M109b §3.9).
      if (keyed && !safeMethod && (successfulResponseReceived?.() || isExecuted(error))) {
        throw error;
      }

      let isRetryable: boolean;
      let retryAfter: number | null = null;

      if (error instanceof HttpClientError) {
        // HTTP response error — classify on the real error type. A keyed
        // request also retries 109a's and tier C's `409` (M109b §3.9).
        isRetryable = isRetryableStatus(error.status) || (keyed && error.status === 409);
        retryAfter = parseRetryAfterMs(error.headers);
      } else if (outboundRefusalReasonOf(error) !== undefined) {
        // A guarded outbound request the guard refused is permanent, whatever
        // its reason: the same request is refused again. Never repeated, on
        // any method, keyed or not.
        isRetryable = false;
      } else {
        // Transport rejection (non-HttpClientError throw) — retryable on
        // safe methods. No Retry-After header to consider.
        isRetryable = true;
      }
      // Transport rejections (non-HttpClientError throws) are retryable on
      // safe methods; they carry no status or Retry-After. A guard refusal
      // is neither: nothing was sent, or the answer was final.

      if (!isRetryable) throw error;
      if (!canRetry) throw error;
      if (attempt === policy.limit) throw error;
      if (retryAfter !== null && retryAfter > maxRetryAfterMs) throw error;

      // The wait comes from the one shared schedule rule (`retryDelayFor`),
      // so the client and the resilience plugin jitter and cap identically:
      // `delayMs * 2^(attempt - 1)` for exponential, capped at `maxDelayMs` (or
      // the timer maximum), with full jitter by default on exponential.
      //
      // A `Retry-After` value replaces the computed backoff.
      let delay = retryDelayFor(policy, attempt);
      if (retryAfter !== null) {
        delay = retryAfter;
      }

      await timing.sleep(delay, signal);
    }
  }

  // Should not reach here, but exhaustively throw last error.
  throw lastError;
}
