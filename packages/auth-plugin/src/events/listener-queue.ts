/**
 * The delivery queue one authentication-event listener owns.
 *
 * One call runs at a time. Sign-ins and sign-outs go before queued failures,
 * except that after {@linkcode PRIORITY_RUN} of them in a row one queued failure
 * goes next, so neither kind can hide the other. Each kind keeps its own order.
 *
 * The queue only decides whose turn it is. The call starts from a continuation
 * the event registered itself, in its own `emit()`: on Workers the listener then
 * runs in the request that event belongs to, which `waitUntil` keeps open.
 *
 * Where the runtime has `waitUntil`, an event is given up 25 s after its
 * `emit()`, because its request has ended by then: a waiting one is dropped, and
 * a running one gives up its turn. That is the only case in which two calls of
 * one listener can overlap.
 *
 * Internal — not exported from the package barrel.
 *
 * @module
 */
import type { AuthenticationEvent, IRuntimeServices, TimerHandle } from '@setu-ts/common';

/** A function subscribed to authentication events. */
export type AuthEventListener = (event: AuthenticationEvent) => Promise<void>;

/** How many sign-ins and sign-outs may go in a row while a failure waits. */
export const PRIORITY_RUN = 10;

/**
 * How many times per millisecond, on average, one listener's queue wakes
 * waiting events again before their own expiry. Were every waiting event woken
 * at every expiry, a full queue behind a hung listener would spend its time
 * setting timers.
 */
export const REWAKES_PER_MS = 10;

/** The least time between two warnings of one kind about one listener. */
export const WARNING_INTERVAL_MS = 60_000;

/** A failing listener. It names no event field and no error text: both may hold user data. */
export const LISTENER_FAILED_WARNING =
  'auth-plugin: an authentication event listener failed; the sign-in outcome is unchanged';

/** A call that outlived its limit, with how many events wait behind it. */
export function slowListenerWarning(waiting: number): string {
  return (
    'auth-plugin: an authentication event listener has not finished within its time limit; ' +
    `${waiting} events are waiting for it`
  );
}

/** Events one listener never got, by kind. A flood of failures has its own line. */
export function droppedWarning(failed: boolean, count: number): string {
  return `auth-plugin: a slow authentication event listener missed ${count} ${
    failed ? 'failed sign-in' : 'sign-in and sign-out'
  } events`;
}

/** What a queue needs from its source. */
export interface ListenerQueueOptions {
  /** Clock and timers. */
  readonly runtime: IRuntimeServices;
  /** The most events waiting per kind. */
  readonly maxPending: number;
  /** When a running call is reported. */
  readonly listenerTimeoutMs: number;
  /** Logs one line; must not throw. */
  readonly warn: (message: string) => void;
}

/** One event on its way to the listener. */
interface Delivery {
  readonly event: AuthenticationEvent;
  readonly failed: boolean;
  /** On the runtime's monotonic clock; `Infinity` where requests do not end. */
  readonly expiresAt: number;
  /** Resolves the promise whose continuation makes the call. */
  readonly start: () => void;
  /** Marks the event as dealt with. */
  readonly settle: () => void;
  state: 'waiting' | 'turn' | 'called' | 'done';
  /** Waiting: the expiry timer. Called: reports a slow call and ends its turn. */
  timer: TimerHandle | undefined;
}

/** Events lost since the last warning about them. */
interface DropCount {
  count: number;
  warnedAt: number;
}

/** See the module description. */
export class ListenerQueue {
  readonly #listener: AuthEventListener;
  readonly #options: ListenerQueueOptions;
  readonly #priority: Delivery[] = [];
  readonly #failures: Delivery[] = [];
  /** The delivery whose turn it is. */
  #current: Delivery | undefined;
  /** Sign-ins and sign-outs given a turn since the last failure. */
  #run = 0;
  #slowWarnedAt = -Infinity;
  /** The last time slot given to a woken event, on `runtime.hrtime()`. */
  #rewakeAt = -Infinity;
  readonly #dropped: { readonly priority: DropCount; readonly failures: DropCount } = {
    priority: { count: 0, warnedAt: -Infinity },
    failures: { count: 0, warnedAt: -Infinity },
  };

  constructor(listener: AuthEventListener, options: ListenerQueueOptions) {
    this.#listener = listener;
    this.#options = options;
  }

  /** Whether nothing waits or runs. */
  get idle(): boolean {
    return (
      this.#current === undefined && this.#priority.length === 0 && this.#failures.length === 0
    );
  }

  /**
   * Queues one event. Never throws, and never calls the listener synchronously.
   *
   * @param event - The event
   * @param expiresAt - When to give it up, on `runtime.hrtime()`; `Infinity` for never
   * @returns Settles when the listener has had the event or the event was
   *   dropped; `undefined` when the queue for its kind is full
   */
  add(event: AuthenticationEvent, expiresAt: number): Promise<void> | undefined {
    this.#advance();
    const failed = event.type === 'sign-in-failed';
    const queue = failed ? this.#failures : this.#priority;
    if (queue.length >= this.#options.maxPending) {
      this.#drop(failed);
      return undefined;
    }
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let start!: () => void;
    const turn = new Promise<void>((resolve) => {
      start = resolve;
    });
    const delivery: Delivery = {
      event,
      failed,
      expiresAt,
      start,
      settle,
      state: 'waiting',
      timer: undefined,
    };
    // Registered here, in the event's own emit(), so the call belongs to its request.
    void turn.then(() => this.#call(delivery));
    queue.push(delivery);
    this.#advance();
    this.#armExpiry(delivery);
    return done;
  }

  /**
   * Gives up everything still waiting and stops every timer. A running call is
   * not cancelled.
   *
   * @returns How many events the listener has not finished
   */
  discard(): number {
    const waiting = [...this.#priority.splice(0), ...this.#failures.splice(0)];
    for (const delivery of waiting) this.#finish(delivery);
    const running = this.#current;
    if (running !== undefined) this.#finish(running);
    this.#reportDrops(true);
    return waiting.length + (running === undefined ? 0 : 1);
  }

  /** Discards what has expired, then hands out the turn when it is free. */
  #advance(): void {
    const now = this.#options.runtime.hrtime();
    for (const queue of [this.#priority, this.#failures]) {
      // Emission order is expiry order, so only the front can have expired.
      while (queue.length > 0 && queue[0].expiresAt <= now) {
        const expired = queue.shift()!;
        this.#finish(expired);
        this.#drop(expired.failed);
      }
    }
    const current = this.#current;
    if (current !== undefined && current.expiresAt <= now) {
      // Its request has ended: the call, if there was one, may never settle.
      const lost = current.state === 'turn';
      this.#finish(current);
      this.#current = undefined;
      if (lost) this.#drop(current.failed);
    }
    this.#reportDrops(false);
    if (this.#current !== undefined) return;

    const failureNext =
      this.#failures.length > 0 && (this.#priority.length === 0 || this.#run >= PRIORITY_RUN);
    const next = (failureNext ? this.#failures : this.#priority).shift();
    if (next === undefined) return;
    this.#run = failureNext ? 0 : this.#run + 1;
    this.#stopTimer(next);
    next.state = 'turn';
    this.#current = next;
    next.start();
  }

  /** Makes the call; runs as a continuation of the event's own `emit()`. */
  async #call(delivery: Delivery): Promise<void> {
    if (this.#current !== delivery || delivery.state !== 'turn') return;
    delivery.state = 'called';
    this.#watch(delivery, this.#options.runtime.hrtime() + this.#options.listenerTimeoutMs);
    try {
      await this.#listener(delivery.event);
    } catch {
      this.#options.warn(LISTENER_FAILED_WARNING);
    }
    this.#finish(delivery);
    // A call that lost its turn frees nothing: another event holds it now.
    if (this.#current === delivery) {
      this.#current = undefined;
      this.#advance();
    }
  }

  /**
   * Reports a call still running at `warnAt`, then once per interval while it
   * runs, and ends its turn when its request's time is up.
   */
  #watch(delivery: Delivery, warnAt: number): void {
    const { runtime, warn } = this.#options;
    const wakeAt = Math.min(warnAt, delivery.expiresAt);
    delivery.timer = runtime.setTimeout(
      () => {
        // A timer of another request cannot be stopped on every runtime.
        if (delivery.state !== 'called') return;
        const now = runtime.hrtime();
        let next = warnAt;
        if (now >= warnAt) {
          if (now - this.#slowWarnedAt >= WARNING_INTERVAL_MS) {
            this.#slowWarnedAt = now;
            warn(slowListenerWarning(this.#priority.length + this.#failures.length));
          }
          next = this.#slowWarnedAt + WARNING_INTERVAL_MS;
        }
        if (now >= delivery.expiresAt) this.#advance();
        // Its turn may be over, here or through an event the logger emitted.
        if (delivery.state === 'called') this.#watch(delivery, next);
      },
      Math.max(1, Math.ceil(wakeAt - runtime.hrtime())),
    );
    try {
      // The warning alone must not keep a finished process alive.
      runtime.unrefTimer?.(delivery.timer);
    } catch {
      // The timer still works.
    }
  }

  /**
   * Wakes a waiting event at the earliest expiry before its own turn. It drops
   * the event on time while a younger call is running, and it takes the turn
   * from a call whose request the runtime killed, timers included; any other
   * running call ends its own turn ({@linkcode ListenerQueue.#watch}). The timer
   * belongs to the event's own request, like its call.
   *
   * An event woken before its turn takes the next free time slot, and sleeps
   * until then or until the earliest expiry, whichever is later. The slots
   * bound the timers that many waiting events set, and spread the events, so
   * that one is normally awake soon after each expiry. An event whose own expiry
   * comes before its slot wakes then, and leaves the slot free.
   */
  #armExpiry(delivery: Delivery, woken = false): void {
    if (delivery.state !== 'waiting' || delivery.expiresAt === Infinity) return;
    const { runtime } = this.#options;
    const earliest = Math.min(
      this.#current?.expiresAt ?? Infinity,
      this.#priority[0]?.expiresAt ?? Infinity,
      this.#failures[0]?.expiresAt ?? Infinity,
    );
    const now = runtime.hrtime();
    let wakeAt = earliest;
    if (woken) {
      const slot = Math.max(now, this.#rewakeAt) + 1 / REWAKES_PER_MS;
      if (slot < delivery.expiresAt) {
        this.#rewakeAt = slot;
        wakeAt = Math.max(earliest, slot);
      } else {
        wakeAt = delivery.expiresAt;
      }
    }
    delivery.timer = runtime.setTimeout(
      () => {
        // Not stopped in time: `timer` may hold the slow-call timer by now.
        if (delivery.state !== 'waiting') return;
        delivery.timer = undefined;
        this.#advance();
        this.#armExpiry(delivery, true);
      },
      Math.max(1, Math.ceil(wakeAt - now)),
    );
  }

  /** Ends one delivery, whatever its state; ending it twice changes nothing. */
  #finish(delivery: Delivery): void {
    this.#stopTimer(delivery);
    delivery.state = 'done';
    delivery.settle();
  }

  #stopTimer(delivery: Delivery): void {
    if (delivery.timer === undefined) return;
    this.#options.runtime.clearTimeout(delivery.timer);
    delivery.timer = undefined;
  }

  #drop(failed: boolean): void {
    this.#dropped[failed ? 'failures' : 'priority'].count += 1;
    this.#reportDrops(false);
  }

  /** Logs the drops not yet reported, at most once per interval and kind unless `all`. */
  #reportDrops(all: boolean): void {
    const now = this.#options.runtime.hrtime();
    for (const kind of ['priority', 'failures'] as const) {
      const drops = this.#dropped[kind];
      if (drops.count === 0 || (!all && now - drops.warnedAt < WARNING_INTERVAL_MS)) continue;
      const { count } = drops;
      // Before the warning: a logger that emits an event comes back here.
      drops.count = 0;
      drops.warnedAt = now;
      this.#options.warn(droppedWarning(kind === 'failures', count));
    }
  }
}
