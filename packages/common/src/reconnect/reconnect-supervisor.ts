/**
 * Reconnect supervisor for the self-managed brokers.
 *
 * @module
 *
 * Shared by messaging and queue adapters. Brokers that own their
 * connection lifecycle use this to turn a broker blip into a self-repair
 * rather than a permanent outage, and to keep `isHealthy` truthful during the
 * outage window.
 *
 * Two modes, decided by the probed behaviour of each client (M70c §1/§3.5):
 *
 * - **`drive`** (RabbitMQ only): amqplib reconnects only when asked to, so the
 *   supervisor reconnects on the fault event, re-asserts broker-level state
 *   (the exchange), and replays every active subscription.
 * - **`observe`** (redis-streams, nats, kafka): the client reconnects itself.
 *   The supervisor only tracks the fault/recovery events so `isHealthy` is
 *   truthful during the window. It does NOT replay — those clients restore
 *   their own subscriptions (kafkajs restores its consumer group, ioredis's
 *   poll loop resumes, NATS re-establishes JetStream bindings after
 *   `Events.Reconnect`).
 *
 * Backoff is full-jitter exponential (`initialMs` 500, `maxMs` 30_000,
 * unbounded attempts), driven by `IRuntimeServices.setTimeout`. Unbounded
 * because a broker outage longer than any attempt cap is exactly the case that
 * must still self-repair; the health signal reports `down` throughout, so an
 * orchestrator can act in parallel.
 *
 * `stop()` cancels a pending attempt and removes **every** listener the
 * supervisor attached — the listener-accumulation class M47 fixed in
 * `resilience-plugin` and M50's review found twice in watch backoffs.
 *
 * @since 0.10.0
 */
import { callbackAnswers, observeCallback, optionChecks } from '../checks.ts';
import type { IRuntimeServices, TimerHandle } from '../runtime.ts';
import { retryDelayFor } from '../services/retry-delay.ts';

const checks = optionChecks('common');
const BACKOFF_RANGE = { min: Number.MIN_VALUE, max: 2_147_483_647 };
// The largest representable number less than 1.
const MAX_RANDOM_DRAW = 1 - Number.EPSILON / 2;

/**
 * Supervisor mode.
 *
 * @since 0.10.0
 */
export type ReconnectMode = 'drive' | 'observe';

/**
 * Options for {@linkcode ReconnectSupervisor}.
 *
 * @since 0.10.0
 */
export interface ReconnectSupervisorOptions {
  /** Runtime services providing the monotonic timer surface. */
  readonly runtime: IRuntimeServices;
  /** `drive` reconnects; `observe` only tracks fault/recovery. */
  readonly mode: ReconnectMode;
  /**
   * (drive) Re-establish the connection and channel. Called on each attempt.
   */
  readonly reconnect?: () => Promise<void>;
  /**
   * (drive) Re-assert broker-level state (e.g. the exchange) after a
   * successful reconnect.
   */
  readonly reassert?: () => Promise<void>;
  /**
   * (drive) Replay every active subscription after a successful reconnect.
   */
  readonly replay?: () => Promise<void>;
  /**
   * Register a fault listener on the current connection and return a
   * disposer that removes it. The supervisor calls this on {@linkcode start}
   * and, in drive mode, after each successful reconnect (the connection is
   * recreated), and calls the returned disposer when re-attaching or
   * tearing down.
   */
  readonly attachFaultListener: (onFault: () => void) => () => void;
  /**
   * (observe) Register a recovery listener and return a disposer that
   * removes it.
   */
  readonly attachRecoveryListener?: (onRecovered: () => void) => () => void;
  /**
   * Called once per outage, when the first fault is seen. What it throws,
   * or a promise it returns rejects with, is ignored.
   *
   * @returns Nothing
   * @since 0.15.0
   */
  readonly onLost?: () => void;
  /**
   * Called once per outage, when recovery is complete: in drive mode after
   * {@linkcode replay}. Never called after {@linkcode ReconnectSupervisor.stop}.
   * What it throws, or a promise it returns rejects with, is ignored.
   *
   * @returns Nothing
   * @since 0.15.0
   */
  readonly onRestored?: () => void;
  /** First backoff window, in milliseconds. @default 500 */
  readonly initialMs?: number;
  /** Backoff ceiling, in milliseconds. @default 30000 */
  readonly maxMs?: number;
}

/**
 * Full-jitter exponential backoff delay.
 *
 * Returns a uniformly random value in `[0, min(maxMs, initialMs * 2^attempt)]`
 * (AWS's "full jitter"), through `retryDelayFor` from
 * `@setu-ts/common/retry-delay` with an exponential, fully jittered policy.
 * Exported for unit testing the bounds; the supervisor is the in-repo caller.
 *
 * @param attempt - Zero-based attempt index
 * @param initialMs - First backoff window
 * @param maxMs - Backoff ceiling
 * @param random - Uniform draw in `[0, 1)`; defaults to `Math.random`
 * @returns The delay to wait before the next attempt, in milliseconds
 * @since 0.10.0
 */
export function fullJitterDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const index = checks.required.number('attempt', attempt, { min: 0, integer: true });
  const delay = checks.required.number('initialMs', initialMs, BACKOFF_RANGE);
  const maxDelay = checks.required.number('maxMs', maxMs, BACKOFF_RANGE);
  const draw = checks.required.func('random', random);
  const answer = callbackAnswers('common', 'random').sync(draw());
  const value = checks.required.number('random result', answer, { min: 0, max: MAX_RANDOM_DRAW });
  return retryDelayFor(
    { delayMs: delay, backoff: 'exponential', jitter: 'full', maxDelayMs: maxDelay },
    index + 1,
    () => value,
  );
}

/**
 * Owns backoff, the reconnect attempt loop (drive mode), and fault/recovery
 * tracking (both modes) for a broker's connection.
 *
 * @since 0.10.0
 */
export class ReconnectSupervisor {
  #faulted = false;
  /** Whether a drive-mode attempt is under way. */
  #attempting = false;
  #running = false;
  #stopping = false;
  #pending: TimerHandle | null = null;
  #disposers: Array<() => void> = [];
  readonly #options: ReconnectSupervisorOptions;
  readonly #mode: ReconnectSupervisorOptions['mode'];
  readonly #initialMs: number;
  readonly #maxMs: number;

  /**
   * Creates a supervisor.
   *
   * @param options - Mode, callbacks, timer surface and backoff windows
   * @throws {Error} When `mode` is `'drive'` but `reconnect`/`replay` are missing
   * @throws {TypeError} When `mode`, a backoff window, `onLost` or `onRestored` has the wrong type
   * @throws {RangeError} When a backoff window is not above 0 and at most 2147483647
   */
  constructor(options: ReconnectSupervisorOptions) {
    this.#mode = checks.required.oneOf('mode', options.mode, ['drive', 'observe']);
    this.#initialMs = checks.number('initialMs', options.initialMs, BACKOFF_RANGE) ?? 500;
    this.#maxMs = checks.number('maxMs', options.maxMs, BACKOFF_RANGE) ?? 30_000;
    if (this.#mode === 'drive' && (!options.reconnect || !options.replay)) {
      throw new Error('ReconnectSupervisor drive mode requires reconnect and replay');
    }
    checks.func('onLost', options.onLost);
    checks.func('onRestored', options.onRestored);
    // Kept as it is, so that callbacks declared on a class are found.
    this.#options = options;
  }

  /**
   * Whether the broker is currently in a fault window (unreachable).
   *
   * @returns `true` while a fault is active and recovery has not been observed
   */
  get faulted(): boolean {
    return this.#faulted;
  }

  /**
   * Arms the supervisor: attaches the fault (and, in observe mode, recovery)
   * listeners. Called from the broker's `connect()`.
   */
  start(): void {
    if (this.#running || this.#stopping) {
      return;
    }
    this.#running = true;
    this.#attachListeners();
  }

  /**
   * Reports a fault (error/close/disconnect event). In drive mode this starts
   * the reconnect attempt loop; in observe mode it only marks the fault so
   * `isHealthy` is truthful while the client self-heals.
   */
  fault(): void {
    if (this.#stopping || !this.#running) {
      return;
    }
    // One attempt loop per fault window. A client may report the same loss
    // through more than one event — amqplib's `onSocketError` emits `'error'`
    // and then `'close'`, and both are wired to this method — and without
    // this guard each would start its own reconnect loop, so a single outage
    // would open two connections, orphan one of them (the second's
    // `#reconnect()` replaces `#connection` after the first already stored
    // it, and nothing ever closes the loser), and register a duplicate
    // consumer per active subscription.
    if (this.#faulted) {
      return;
    }
    this.#faulted = true;
    this.#notify('onLost');
    if (this.#mode === 'drive') {
      this.#scheduleAttempt(0);
    }
  }

  /**
   * Reports recovery (reconnect/connect event). Clears the fault and any
   * pending drive-mode attempt. While an attempt runs it does nothing: that
   * attempt still has to replay, and reports the recovery when it is done.
   */
  recovered(): void {
    if (this.#stopping || this.#attempting) {
      return;
    }
    const wasFaulted = this.#faulted;
    this.#faulted = false;
    this.#cancelPending();
    if (wasFaulted) this.#notify('onRestored');
  }

  /**
   * Tears down: cancels a pending attempt and removes every attached
   * listener. Called from the broker's `disconnect()`.
   */
  stop(): void {
    this.#stopping = true;
    this.#running = false;
    this.#faulted = false;
    this.#cancelPending();
    this.#detachListeners();
  }

  /** Runs one owner callback. What it throws or rejects with changes nothing. */
  #notify(name: 'onLost' | 'onRestored'): void {
    observeCallback(
      () => this.#options[name]?.(),
      () => undefined,
    );
  }

  #attachListeners(): void {
    const disposeFault = this.#options.attachFaultListener(() => this.fault());
    this.#disposers.push(disposeFault);
    if (this.#options.attachRecoveryListener) {
      const disposeRecovery = this.#options.attachRecoveryListener(() => this.recovered());
      this.#disposers.push(disposeRecovery);
    }
  }

  #detachListeners(): void {
    for (const dispose of this.#disposers) {
      const result = dispose();
      observeCallback(
        () => result,
        () => undefined,
      );
    }
    this.#disposers = [];
  }

  #reattachListeners(): void {
    this.#detachListeners();
    this.#attachListeners();
  }

  #scheduleAttempt(attempt: number): void {
    if (this.#stopping) {
      return;
    }
    // Never overwrite a live handle: the field tracks one timer, so replacing
    // it without cancelling would leak the previous timer and fire two
    // attempts.
    this.#cancelPending();
    const initialMs = this.#initialMs;
    const maxMs = this.#maxMs;
    const delay = fullJitterDelay(attempt, initialMs, maxMs);
    this.#pending = this.#options.runtime.setTimeout(() => {
      this.#pending = null;
      void this.#attempt(attempt);
    }, delay);
  }

  #cancelPending(): void {
    if (this.#pending !== null) {
      this.#options.runtime.clearTimeout(this.#pending);
      this.#pending = null;
    }
  }

  async #attempt(attempt: number): Promise<void> {
    if (this.#stopping) {
      return;
    }
    this.#attempting = true;
    try {
      await this.#options.reconnect?.();
      if (this.#options.reassert) {
        await this.#options.reassert();
      }
      await this.#options.replay?.();
      // Stopped while reconnecting: attach nothing to a connection that the
      // owner is closing, and report nothing.
      if (this.#stopping) return;
      // Success: clear the fault and re-attach listeners to the new connection.
      this.#attempting = false;
      this.#faulted = false;
      this.#reattachListeners();
      this.#notify('onRestored');
    } catch {
      this.#attempting = false;
      // Failure: retry with backoff. Unbounded — a long outage must still
      // self-repair, and the health signal reports `down` throughout.
      this.#scheduleAttempt(attempt + 1);
    }
  }
}
