/**
 * Circuit breaker pattern — closed/open/half-open state machine over the
 * committed `CircuitState` union, driven by an injected monotonic clock.
 *
 * While a half-open trial runs, other calls are refused until that trial is
 * older than `resetTimeoutMs` (or, with `resetTimeoutMs: 0`, the rolling
 * `windowMs`); the next call then becomes the new trial. A trial replaced this
 * way closes a circuit that is still half-open when it succeeds, and changes
 * nothing when it fails. Its caller receives its own result or error.
 *
 * @module
 */
import type {
  BreakerOutcome,
  CallbackAnswers,
  CircuitBreakerPolicy,
  CircuitState,
  ICircuitBreaker,
  IBreakerWindow,
  ResilientCall,
} from '@setu-ts/common';
import {
  breakerOutcomeOf,
  callbackAnswers,
  createBreakerWindow,
  optionChecks,
} from '@setu-ts/common';
import { CircuitOpenError } from '../errors.ts';
import { throwIfAborted } from './abort.ts';

const checks = optionChecks('resilience-plugin');
const defaultAnswers = callbackAnswers('resilience-plugin', 'isFailure');

/**
 * Captures the breaker fields once for validation and use.
 * @internal
 * @since 0.15.0
 */
export function snapshotBreakerPolicy(
  name: string,
  value: CircuitBreakerPolicy,
): CircuitBreakerPolicy {
  const policy = checks.required.object(name, value);
  // One read of each field: the checked copy is the one used, so a getter
  // cannot pass the check and then hand the cooldown something else.
  if (Object.hasOwn(policy, 'timeout')) {
    throw new TypeError("circuitBreaker: 'timeout' was renamed to 'windowMs'.");
  }
  if (Object.hasOwn(policy, 'resetTimeout')) {
    throw new TypeError("circuitBreaker: 'resetTimeout' was renamed to 'resetTimeoutMs'.");
  }
  const isFailure = checks.func(`${name}.isFailure`, policy.isFailure);
  return {
    threshold: policy.threshold,
    failureRateThreshold: policy.failureRateThreshold,
    minimumCalls: policy.minimumCalls,
    windowMs: policy.windowMs,
    resetTimeoutMs: policy.resetTimeoutMs,
    ...(isFailure === undefined ? {} : { isFailure: isFailure.bind(policy) }),
  } as CircuitBreakerPolicy;
}

/**
 * A circuit breaker protecting an unreliable dependency.
 *
 * Internal to the resilience plugin — not exported from `src/index.ts`. The
 * monotonic clock (`hrtime`) is injected so the rolling failure window and the
 * open→half-open cooldown are measured as durations, never against wall-clock
 * time (never `Date.now()`).
 */
export class CircuitBreaker implements ICircuitBreaker {
  readonly #resetTimeoutMs: number;
  readonly #hrtime: () => number;

  readonly #window: IBreakerWindow;
  /** The policy's own filter, absent for the default rule. */
  readonly #isFailure: ((error: unknown) => boolean) | undefined;
  readonly #answers: CallbackAnswers;
  /**
   * How old a half-open trial may grow before the next call becomes the new
   * trial: `resetTimeoutMs`, or — when that is `0` — the rolling `windowMs`,
   * which the policy range keeps above 0.
   */
  readonly #trialAgeMs: number;
  /** Current state; `open` is realized lazily via {@linkcode state}. */
  #state: CircuitState = 'closed';
  /** Monotonic timestamp the breaker last opened. */
  #openedAt = 0;
  /** True while a half-open trial call is in flight (single-probe guard). */
  #probing = false;
  /** The number of the most recently admitted trial. */
  #trial = 0;
  /** Monotonic timestamp the current trial was admitted at. */
  #trialStartedAt = 0;

  /**
   * @param policy - The breaker thresholds and windows
   * @param hrtime - A monotonic clock (`runtime.hrtime()`)
   * @param answers - Reads what the policy's `isFailure` returned
   * @throws {RangeError} When the policy fails breakerPolicyRangeError
   */
  constructor(
    policy: CircuitBreakerPolicy,
    hrtime: () => number,
    answers: CallbackAnswers = defaultAnswers,
  ) {
    const snapshot = snapshotBreakerPolicy('circuitBreaker', policy);
    this.#window = createBreakerWindow(snapshot, hrtime);
    this.#resetTimeoutMs = snapshot.resetTimeoutMs;
    this.#trialAgeMs = snapshot.resetTimeoutMs > 0 ? snapshot.resetTimeoutMs : snapshot.windowMs;
    this.#hrtime = hrtime;
    this.#isFailure = snapshot.isFailure;
    this.#answers = answers;
  }

  /**
   * The current circuit state, recomputing open→half-open eligibility lazily
   * so a read after `resetTimeoutMs` reports `half-open`.
   */
  get state(): CircuitState {
    if (this.#state === 'open' && this.#cooldownElapsed()) {
      return 'half-open';
    }
    return this.#state;
  }

  /**
   * Executes a call through the breaker.
   *
   * @typeParam T - The call's result type
   * @param fn - The protected call, handed the cancellation signal
   * @param signal - Optional caller-owned signal cancelling the call
   * @returns The call result
   * @throws {CircuitOpenError} When the breaker is open (fails fast without
   * invoking `fn`), or while a half-open trial younger than the trial age —
   * `resetTimeoutMs`, or with `resetTimeoutMs: 0` the rolling `windowMs` — is
   * already in flight
   */
  async execute<T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T> {
    // A cancelled call must not consume a half-open probe slot or count a
    // failure against the rolling window.
    throwIfAborted(signal);

    if (this.#state === 'open') {
      if (!this.#cooldownElapsed()) {
        throw new CircuitOpenError();
      }
      // Cooldown elapsed → move to half-open and run a single trial.
      this.#state = 'half-open';
    }

    if (this.#state === 'half-open') {
      if (this.#probing && this.#hrtime() - this.#trialStartedAt < this.#trialAgeMs) {
        throw new CircuitOpenError();
      }
      return await this.#runTrial(fn, signal);
    }

    // closed
    try {
      const result = await fn(signal ?? new AbortController().signal);
      this.#window.recordSuccess();
      return result;
    } catch (error) {
      const outcome = this.#outcomeOf(error, signal);
      if (outcome === 'failure') this.#recordFailure();
      else if (outcome === 'success') this.#window.recordSuccess();
      throw error;
    }
  }

  /**
   * Runs a single half-open trial call, transitioning on its outcome.
   *
   * The newest trial's success closes the circuit, also when a call admitted
   * before it opened failed meanwhile. An older trial's success closes it while
   * it is still half-open, so a healthy dependency slower than `#trialAgeMs`
   * recovers under steady traffic. Each
   * trial carries a number: only the newest one re-opens the circuit when it
   * fails, and closing keeps every trial still running from re-opening it.
   */
  async #runTrial<T>(fn: ResilientCall<T>, signal: AbortSignal | undefined): Promise<T> {
    const trial = ++this.#trial;
    this.#trialStartedAt = this.#hrtime();
    this.#probing = true;
    try {
      const result = await fn(signal ?? new AbortController().signal);
      if (trial === this.#trial || this.#state === 'half-open') {
        // Success → close, clear the failure window and retire newer trials.
        this.#trial++;
        this.#state = 'closed';
        this.#window.reset();
        this.#probing = false;
      }
      return result;
    } catch (error) {
      if (trial === this.#trial) {
        this.#probing = false;
        // Failure → re-open and reset the cooldown. Any other rejection says
        // nothing about recovery: the next call becomes the new trial.
        if (this.#outcomeOf(error, signal) === 'failure') {
          this.#state = 'open';
          this.#openedAt = this.#hrtime();
        }
      }
      throw error;
    }
  }

  /** How this breaker records a rejection, by the rule it shares with the SDK. */
  #outcomeOf(error: unknown, signal: AbortSignal | undefined): BreakerOutcome {
    return breakerOutcomeOf(error, {
      signal,
      isFailure: this.#isFailure,
      answers: this.#answers,
    });
  }

  /** Records a closed-state failure and trips open when the threshold is met. */
  #recordFailure(): void {
    if (this.#window.recordFailure()) {
      this.#state = 'open';
      this.#openedAt = this.#hrtime();
    }
  }

  /** True once the open→half-open cooldown has elapsed. */
  #cooldownElapsed(): boolean {
    return this.#hrtime() - this.#openedAt >= this.#resetTimeoutMs;
  }
}
