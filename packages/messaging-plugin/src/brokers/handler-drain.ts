/**
 * Counts the deliveries a broker is still running, so that stopping can wait
 * for them.
 *
 * @module
 */
import type { TimerHandle } from '@setu-ts/common';

/**
 * Which deliveries a stop waits for first.
 *
 * - `shared`: another process can take these subscriptions over, so they stop
 *   while the application still serves.
 * - `rest`: only this process receives them (independent copies, responders),
 *   so they stop after the last HTTP request.
 */
export type DrainPhase = 'shared' | 'rest';

/** How long a stop or an `unsubscribe()` waits for handlers that still run. */
export const SHUTDOWN_DRAIN_MS = 5000;

/**
 * How long a handler has to settle its message once `unsubscribe()` has
 * stopped waiting: a handler that awaits its own `unsubscribe()` ends only then.
 */
export const LATE_RESULT_MS = 1000;

/** The steps that end one subscription. */
export interface EndingSubscription {
  /** Takes no further message; running handlers go on. */
  stop(): void;
  /** Waits for them, up to a bound, and returns how many still run. */
  idle(timeoutMs: number): Promise<number>;
  /** Gives back what still runs and closes the subscription. */
  finish(): Promise<void>;
}

/**
 * Ends a subscription after its running handlers. After 5 seconds it returns
 * without them, and the subscription is closed a moment later.
 *
 * @param subscription - The subscription to end
 * @returns Resolves when it is closed, or when the wait ran out
 * @throws What closing it failed with
 */
export async function endAfterHandlers(subscription: EndingSubscription): Promise<void> {
  subscription.stop();
  if ((await subscription.idle(SHUTDOWN_DRAIN_MS)) === 0) return await subscription.finish();
  void subscription
    .idle(LATE_RESULT_MS)
    .then(() => subscription.finish())
    .catch(() => {});
}

/** Timer source for the wait; `IRuntimeServices` satisfies it. */
export interface DrainClock {
  /** Schedules the bound. */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  /** Cancels it. */
  clearTimeout(handle: TimerHandle): void;
}

/**
 * Tracks running deliveries per {@linkcode DrainPhase}. A delivery is tracked
 * until it is settled with the broker, not only until its handler returned.
 * @internal
 */
export class HandlerDrain {
  readonly #clock: DrainClock;
  readonly #running: Record<DrainPhase, number> = { shared: 0, rest: 0 };
  readonly #idle: Record<DrainPhase, Set<() => void>> = { shared: new Set(), rest: new Set() };

  /** @param clock - Timer source for the bound */
  constructor(clock: DrainClock) {
    this.#clock = clock;
  }

  /**
   * Counts one delivery until its promise settles, whether it resolves or
   * rejects.
   *
   * @param phase - The phase the subscription belongs to
   * @param work - The delivery, its settlement included
   * @returns The same promise; the caller still handles its rejection
   */
  track<T>(phase: DrainPhase, work: Promise<T>): Promise<T> {
    this.#running[phase]++;
    const done = (): void => {
      this.#running[phase]--;
      if (this.#running[phase] > 0) return;
      for (const wake of [...this.#idle[phase]]) wake();
    };
    work.then(done, done);
    return work;
  }

  /**
   * How many deliveries of a phase are running now.
   *
   * @param phase - The phase to count
   * @returns The number of deliveries not yet settled
   */
  running(phase: DrainPhase): number {
    return this.#running[phase];
  }

  /**
   * Waits until no delivery of a phase is running, or the bound passes.
   *
   * @param phase - The phase to wait for
   * @param timeoutMs - The bound; `0` does not wait
   * @returns How many deliveries still run
   */
  async wait(phase: DrainPhase, timeoutMs: number): Promise<number> {
    if (this.#running[phase] === 0 || timeoutMs <= 0) return this.#running[phase];
    const waiters = this.#idle[phase];
    let wake!: () => void;
    const waiting = new Promise<void>((resolve) => (wake = resolve));
    waiters.add(wake);
    const timer = this.#clock.setTimeout(wake, timeoutMs);
    await waiting;
    waiters.delete(wake);
    this.#clock.clearTimeout(timer);
    return this.#running[phase];
  }
}
