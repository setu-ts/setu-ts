/**
 * Resilience service — composes circuit breaker, retry, timeout, and bulkhead
 * patterns around a caller-supplied async function.
 *
 * @module
 */
import type {
  BulkheadPolicy,
  CircuitBreakerPolicy,
  HardenedCall,
  IResiliencePolicy,
  IResilienceService,
  IRuntimeServices,
  ILogger,
  ResilientCall,
  RetryPolicy,
  WrapOptions,
} from '@setu-ts/common';
import { breakerPolicyRangeError, callbackAnswers, optionChecks } from '@setu-ts/common';
import type { ITimers, ResiliencePluginOptions } from '../interfaces/index.ts';
import { throwIfAborted } from '../patterns/abort.ts';
import { CircuitBreaker, snapshotBreakerPolicy } from '../patterns/circuit-breaker.ts';
import { Bulkhead, validateBulkheadPolicy } from '../patterns/bulkhead.ts';
import type { ResolvedRetryPolicy } from '../patterns/retry.ts';
import { runWithRetry, validateRetryPolicy } from '../patterns/retry.ts';
import { runWithTimeout, validateTimeoutMs } from '../patterns/timeout.ts';

const checks = optionChecks('resilience-plugin');

/** The longest delay every runtime's `setTimeout` accepts, in milliseconds. */
const MAX_TIMER_MS = 2_147_483_647;

/** Does nothing: absorbs a handed-over promise's outcome, and is a holding timer's callback. */
const noop = (): void => {};

/**
 * Lets one call finish after its request, where the runtime can: the whole
 * run promise is handed to `waitUntil` with its rejection absorbed, so the
 * caller keeps their own outcome and no rejection goes unhandled. Outside a
 * request there is nothing to extend; the call still runs.
 *
 * @param runtime - The runtime services carrying `waitUntil`
 * @param work - The whole call, its queue wait included
 */
function keepAliveFor(runtime: IRuntimeServices, work: Promise<unknown>): void {
  try {
    runtime.waitUntil?.(work.then(noop, noop));
  } catch {
    // The host refuses the hand-over; the call still runs.
  }
}

/**
 * Keeps a waiting call's request open on Cloudflare Workers, which ends a
 * request that has nothing of its own left to run, even while it waits for a
 * slot another request frees. One pending timer is enough; it does nothing.
 *
 * @param runtime - The runtime services whose timer is used
 * @returns The hold for the bulkhead, or `undefined` on every other runtime
 */
function requestHoldFor(runtime: IRuntimeServices): (() => () => void) | undefined {
  if (runtime.platform() !== 'cloudflare-workers') return undefined;
  return () => {
    const timer = runtime.setTimeout(noop, MAX_TIMER_MS);
    return () => runtime.clearTimeout(timer);
  };
}

/**
 * Copies and validates a retry policy. Each caller field is read once. Only
 * the frozen copy is used by the retry loop, and optional fields are carried
 * only when present. The predicate keeps the receiver that supplied it.
 */
function resolveRetryPolicy(
  policy: Partial<RetryPolicy>,
  entry?: ChainEntry,
  defaults?: RetryPolicy,
): ResolvedRetryPolicy {
  const pick = <K extends keyof ResolvedRetryPolicy>(
    key: K,
  ): ResolvedRetryPolicy[K] | undefined => {
    const field = policy[key];
    return field === undefined ? defaults?.[key] : field;
  };
  if (Object.hasOwn(policy, 'delay')) {
    throw new TypeError("resilience-plugin: 'delay' was renamed to 'delayMs'.");
  }
  if (Object.hasOwn(policy, 'maxDelay')) {
    throw new TypeError("resilience-plugin: 'maxDelay' was renamed to 'maxDelayMs'.");
  }
  const limit = pick('limit');
  const delayMs = pick('delayMs');
  if (entry !== undefined && (limit === undefined || delayMs === undefined)) {
    throw new Error(
      `${entry}: a retry policy object requires defaultRetry in ResiliencePlugin ` +
        'options, or must carry limit and delayMs itself',
    );
  }
  const backoff = pick('backoff');
  const jitter = pick('jitter');
  const maxDelayMs = pick('maxDelayMs');
  const predicate = policy.retryOn;
  const retryOn = predicate === undefined ? defaults?.retryOn : predicate;
  // Without an entry point these are the plugin's defaults: the check below
  // refuses a bound that is left out there.
  const copy = {
    limit,
    delayMs,
    ...(backoff === undefined ? {} : { backoff }),
    ...(jitter === undefined ? {} : { jitter }),
    ...(maxDelayMs === undefined ? {} : { maxDelayMs }),
    ...(retryOn === undefined ? {} : { retryOn }),
  } as ResolvedRetryPolicy;
  validateRetryPolicy(
    copy,
    entry === undefined ? 'ResiliencePlugin.defaultRetry' : `${entry} retry`,
  );
  return Object.freeze(
    predicate === undefined ? copy : { ...copy, retryOn: predicate.bind(policy) },
  );
}

/**
 * Captures the default policies at plugin or service construction.
 * @internal
 * @since 0.15.0
 */
export function readResilienceOptions(options?: ResiliencePluginOptions): ResiliencePluginOptions {
  const opts = checks.object('options', options);
  const breaker = opts?.defaultCircuitBreaker;
  const retry = checks.object('defaultRetry', opts?.defaultRetry);
  const bulkhead = opts?.defaultBulkhead;
  const defaultCircuitBreaker =
    breaker === undefined ? undefined : snapshotBreakerPolicy('defaultCircuitBreaker', breaker);
  if (defaultCircuitBreaker !== undefined) {
    const refusal = breakerPolicyRangeError(defaultCircuitBreaker);
    if (refusal !== null) throw refusal;
  }
  const resolvedRetry = retry === undefined ? undefined : resolveRetryPolicy(retry);
  const defaultBulkhead =
    bulkhead === undefined
      ? undefined
      : validateBulkheadPolicy(bulkhead, 'ResiliencePlugin.defaultBulkhead');
  return {
    ...(defaultCircuitBreaker === undefined ? {} : { defaultCircuitBreaker }),
    ...(resolvedRetry === undefined
      ? {}
      : { defaultRetry: { ...resolvedRetry, backoff: resolvedRetry.backoff ?? 'fixed' } }),
    ...(defaultBulkhead === undefined ? {} : { defaultBulkhead }),
  };
}

/**
 * One resolved pattern layer: runs a call through the layers beneath it.
 * Generic over the call's result type and taking the call itself per
 * invocation, so a chain built once serves many calls — the shape both
 * `wrap` (one bound call) and `policy` (one call per `execute`) run through.
 * The signal is REQUIRED at the layers: every layer hands the next one a
 * live signal, and optionality lives at the chain's boundary, where the
 * never-aborted stand-in is supplied.
 */
type ChainLayer = <T>(fn: ResilientCall<T>, signal: AbortSignal) => Promise<T>;

/**
 * The public entry point a chain is built for, named in the timeout, retry
 * and missing-default refusals the build raises, so such an error from
 * `policy()` names `policy` and one from `wrap()` names `wrap`. Bulkhead and
 * circuit-breaker range errors name only the field.
 */
type ChainEntry = 'resilience.wrap' | 'resilience.policy';

/**
 * A resolved pattern chain, as `#buildChain` returns it: the caller's signal
 * is OPTIONAL, the aborted-signal check runs before any layer, and a missing
 * signal is replaced by the chain's never-aborted stand-in.
 */
type PatternChain = <T>(fn: ResilientCall<T>, signal?: AbortSignal) => Promise<T>;

/**
 * The concrete resilience service registered under `CAPABILITIES.RESILIENCE`.
 * Internal to the plugin — not exported from `src/index.ts`.
 */
export class ResilienceService implements IResilienceService {
  readonly #runtime: IRuntimeServices;
  readonly #options: ResiliencePluginOptions;
  readonly #timers: ITimers;
  readonly #logger: ILogger | undefined;

  /**
   * @param runtime - Runtime services supplying the monotonic clock and timers
   * @param options - Plugin options carrying the default policies
   * @param logger - Optional logger for retry callback answers
   */
  constructor(runtime: IRuntimeServices, options?: ResiliencePluginOptions, logger?: ILogger) {
    this.#runtime = runtime;
    this.#options = readResilienceOptions(options);
    this.#logger = logger;
    this.#timers = {
      setTimeout: (fn, ms) => runtime.setTimeout(fn, ms),
      clearTimeout: (handle) => runtime.clearTimeout(handle),
    };
  }

  /**
   * Wraps `fn` with the selected patterns, building the pattern chain once and
   * returning a state-preserving closure (§3.2/§3.7).
   *
   * Each layer receives and forwards the cancellation signal, so an outer
   * abort reaches the innermost call and the `timeoutMs` layer's own abort is
   * scoped to a single attempt.
   *
   * @typeParam T - The protected call's result type
   * @param fn - The protected call, handed the current attempt's signal
   * @param options - Which patterns to apply and their policies
   * @returns A hardened callable reusing one shared pattern chain, accepting an
   * optional caller-owned signal
   * @throws {RangeError} When the selected timeout, retry, circuit-breaker,
   * or bulkhead policy is invalid
   * @throws {Error} When a pattern is requested as `true` with no matching
   * `default*` policy configured on the plugin, or a retry object is given
   * with no `defaultRetry` and without `limit` and `delayMs` of its own
   */
  wrap<T>(fn: ResilientCall<T>, options: WrapOptions = {}): HardenedCall<T> {
    const call = checks.required.func('wrap function', fn);
    const execute = this.#buildChain(options, 'resilience.wrap');
    return (signal) => execute(call, signal);
  }

  /**
   * Builds the pattern chain once and returns a reusable policy: every
   * `execute` shares ONE breaker, bulkhead and retry policy, the result type
   * is per call, and the call's arguments travel in its closure. Validation
   * and error classes are the same as {@linkcode ResilienceService.wrap}'s,
   * and happen here — at `policy()` time, before any call — with the timeout,
   * retry and missing-default refusals naming `resilience.policy`.
   *
   * @param options - Which patterns to apply and their policies
   * @returns A frozen policy whose `execute` runs calls through the shared chain
   * @throws {RangeError} When the selected timeout, retry, circuit-breaker,
   * or bulkhead policy is invalid
   * @throws {Error} When a pattern is requested as `true` with no matching
   * `default*` policy configured on the plugin, or a retry object is given
   * with no `defaultRetry` and without `limit` and `delayMs` of its own
   */
  policy(options: WrapOptions = {}): IResiliencePolicy {
    const execute = this.#buildChain(options, 'resilience.policy');
    return Object.freeze({
      execute: <T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T> => execute(fn, signal),
    });
  }

  /**
   * Resolves and validates the selected policies — in the same order, with
   * the same error classes, at the same moment `wrap` has always thrown them,
   * the timeout, retry and missing-default refusals naming `entry` — and
   * builds the pattern chain ONCE over them, generic over the call handed to
   * it per invocation. The ONE circuit breaker and ONE bulkhead are created
   * here, never per call, so every invocation of `wrap`'s callable and every
   * `execute` of the same policy share their state.
   *
   * @param options - Which patterns to apply and their policies
   * @param entry - The entry point named in the timeout, retry and missing-default refusals
   * @returns The resolved chain: it checks the caller's signal before any
   * layer and substitutes its never-aborted stand-in for a missing signal
   * @throws {RangeError} When the selected timeout, retry, circuit-breaker,
   * or bulkhead policy is invalid
   * @throws {Error} When a pattern is requested as `true` with no matching
   * `default*` policy configured on the plugin, or a retry object is given
   * with no `defaultRetry` and without `limit` and `delayMs` of its own
   */
  #buildChain(options: WrapOptions, entry: ChainEntry): PatternChain {
    const opts = checks.required.object(`${entry} options`, options);
    const breakerPolicy = this.#resolveCircuitBreaker(opts.circuitBreaker, entry);
    if (Object.hasOwn(opts, 'timeout')) {
      throw new TypeError(`${entry}: 'timeout' was renamed to 'timeoutMs'.`);
    }
    const retryPolicy = this.#resolveRetry(opts.retry, entry);
    const bulkheadPolicy = this.#resolveBulkhead(opts.bulkhead, entry);
    // Read once, then check that value before any chain is built: a deadline
    // a runtime timer cannot honour would fire at once, and the call must
    // never reach the chain.
    const timeoutMs = opts.timeoutMs;
    if (timeoutMs !== undefined) {
      validateTimeoutMs(timeoutMs, `${entry} timeoutMs`);
    }

    // Built once per chain, not per invocation: the stand-in handed to layers
    // when the caller supplies no signal of their own. It is never aborted, so
    // sharing it across invocations is safe.
    const neverAborted = new AbortController().signal;

    // Innermost first: the bare call. The layers below each take a REQUIRED
    // signal, because every layer hands the next one a live signal.
    let call: ChainLayer = (fn, signal) => fn(signal);

    if (timeoutMs !== undefined) {
      const inner = call;
      call = (fn, signal) => runWithTimeout((s) => inner(fn, s), timeoutMs, this.#timers, signal);
    }

    if (retryPolicy !== undefined) {
      const inner = call;
      const logger = this.#logger;
      const answers = callbackAnswers('resilience-plugin', 'retryOn', () => logger);
      call = (fn, signal) =>
        runWithRetry((s) => inner(fn, s), retryPolicy, this.#timers, signal, answers);
    }

    if (breakerPolicy !== undefined) {
      // Created ONCE per chain, not per invocation: every execution of this
      // chain shares this breaker's rolling window and state.
      const logger = this.#logger;
      const breaker = new CircuitBreaker(
        breakerPolicy,
        () => this.#runtime.hrtime(),
        callbackAnswers('resilience-plugin', 'isFailure', () => logger),
      );
      const inner = call;
      call = (fn, signal) => breaker.execute((s) => inner(fn, s), signal);
    }

    if (bulkheadPolicy !== undefined) {
      // Created ONCE per chain, not per invocation: every execution of this
      // chain shares this bulkhead's slots and queue. Each admitted call's
      // whole run is handed to `waitUntil`, so a queued call that is admitted
      // continues after the request that made it has ended.
      const bulkhead = new Bulkhead(
        bulkheadPolicy,
        (work) => keepAliveFor(this.#runtime, work),
        requestHoldFor(this.#runtime),
      );
      const inner = call;
      call = (fn, signal) => bulkhead.run((s) => inner(fn, s), signal);
    }

    const chain = call;
    // `async` is load-bearing: `throwIfAborted` must surface as a REJECTED
    // promise, never a synchronous throw, or `wrap(fn)(sig).catch(...)` and
    // `policy().execute(fn, sig).catch(...)` would raise instead of catching
    // and the chain's `Promise<T>` return type would be a lie.
    return async <T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T> => {
      // Checked here rather than only inside the layers, so EVERY configuration
      // behaves the same — including a chain with no layers at all, and the
      // timeout-only and breaker-only chains, which would otherwise invoke the
      // call and resolve successfully for a caller that had already cancelled.
      throwIfAborted(signal);
      return await chain(fn, signal ?? neverAborted);
    };
  }

  /** Resolves the effective circuit-breaker policy, or `undefined` for none. */
  #resolveCircuitBreaker(
    value: WrapOptions['circuitBreaker'],
    entry: ChainEntry,
  ): CircuitBreakerPolicy | undefined {
    if (value === undefined || value === false) {
      return undefined;
    }
    if (value === true) {
      if (this.#options.defaultCircuitBreaker === undefined) {
        throw new Error(
          `${entry}: circuitBreaker: true requires defaultCircuitBreaker in ResiliencePlugin options`,
        );
      }
      return this.#options.defaultCircuitBreaker;
    }
    return checks.required.object(`${entry} circuitBreaker`, value);
  }

  /**
   * Resolves the effective retry policy, or `undefined` for none.
   *
   * `true` takes the plugin's `defaultRetry` unchanged. An object is a
   * PARTIAL policy merged over `defaultRetry` — the one merge seam a
   * hand-written `wrap` call, a `policy` call and `@Retryable` all pass through. With no default
   * configured the object must carry `limit` and `delayMs` itself.
   */
  #resolveRetry(value: WrapOptions['retry'], entry: ChainEntry): ResolvedRetryPolicy | undefined {
    if (value === undefined || value === false) {
      return undefined;
    }
    if (value === true) {
      if (this.#options.defaultRetry === undefined) {
        throw new Error(`${entry}: retry: true requires defaultRetry in ResiliencePlugin options`);
      }
      return this.#options.defaultRetry;
    }
    const policy = checks.required.object(`${entry} retry`, value);
    return resolveRetryPolicy(policy, entry, this.#options.defaultRetry);
  }

  /** Resolves the effective bulkhead policy, or `undefined` for none. */
  #resolveBulkhead(value: WrapOptions['bulkhead'], entry: ChainEntry): BulkheadPolicy | undefined {
    if (value === undefined || value === false) {
      return undefined;
    }
    if (value === true) {
      if (this.#options.defaultBulkhead === undefined) {
        throw new Error(
          `${entry}: bulkhead: true requires defaultBulkhead in ResiliencePlugin options`,
        );
      }
      return this.#options.defaultBulkhead;
    }
    return checks.required.object(`${entry} bulkhead`, value);
  }
}
