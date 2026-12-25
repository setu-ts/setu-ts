/**
 * The delivery queue one mail event listener owns: events in emission order,
 * one call at a time.
 *
 * The queue only decides whose turn it is. The call starts from a continuation
 * the event registered itself, in its own `dispatch()`: on Workers the listener
 * then runs in the request that event belongs to, which `waitUntil` keeps open.
 *
 * Where the runtime has `waitUntil`, an event is given up 25 s after its
 * `dispatch()`, because its request has ended by then: a waiting one is dropped,
 * and a running one gives up its turn. That is the only case in which two calls
 * of one listener can overlap.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 */
import type { IRuntimeServices, MailEvent, TimerHandle } from '@setu-ts/common';

/** A mail lifecycle listener: sync or async, void or a promise. */
export type MailEventListener = (event: MailEvent) => void | Promise<void>;

/** The least time between two warnings of one kind about one listener. */
export const WARNING_INTERVAL_MS = 60_000;

/** What a queue needs from its source. */
export interface ListenerQueueOptions {
  /** Clock and timers. */
  readonly runtime: IRuntimeServices;
  /** The most events waiting. */
  readonly maxPending: number;
  /** When a running call is reported. */
  readonly listenerTimeoutMs: number;
  /** Reports a listener that threw or rejected; must not throw. */
  readonly failed: (event: MailEvent, error: unknown) => void;
  /** Logs one line; must not throw. */
  readonly warn: (message: string) => void;
}

/** A call that outlived its limit, with how many events wait behind it. */
export function slowListenerWarning(waiting: number): string {
  return (
    'mail-plugin: a mail event listener has not finished within its time limit; ' +
    `${waiting} events are waiting for it`
  );
}

/** Events one listener never got. */
export function droppedWarning(count: number): string {
  return `mail-plugin: a slow mail event listener missed ${count} events`;
}

/** One event on its way to the listener. */
interface Delivery {
  readonly event: MailEvent;
  /** On the runtime's monotonic clock; `Infinity` where requests do not end. */
  readonly expiresAt: number;
  /** Resolves the promise whose continuation makes the call. */
  readonly start: () => void;
  /** Marks the event as dealt with. */
  readonly settle: () => void;
  state: 'waiting' | 'turn' | 'called' | 'done';
  /** Waiting: the expiry timer. Called: the slow-call timer. */
  timer: TimerHandle | undefined;
}

/** See the module description. */
export class ListenerQueue {
  readonly #listener: MailEventListener;
  readonly #options: ListenerQueueOptions;
  readonly #waiting: Delivery[] = [];
  /** The delivery whose turn it is. */
  #current: Delivery | undefined;
  #slowWarnedAt = -Infinity;
  /** Events lost since the last warning about them. */
  #dropped = 0;
  #droppedWarnedAt = -Infinity;

  constructor(listener: MailEventListener, options: ListenerQueueOptions) {
    this.#listener = listener;
    this.#options = options;
  }

  /** Whether nothing waits or runs. */
  get idle(): boolean {
    return this.#current === undefined && this.#waiting.length === 0;
  }

  /**
   * Queues one event. Never throws, and never calls the listener synchronously.
   *
   * @param event - The event
   * @param expiresAt - When to give it up, on `runtime.hrtime()`; `Infinity` for never
   * @returns Settles when the listener has had the event or the event was
   *   dropped; `undefined` when the queue is full
   */
  add(event: MailEvent, expiresAt: number): Promise<void> | undefined {
    this.#advance();
    if (this.#waiting.length >= this.#options.maxPending) {
      this.#drop();
      return undefined;
    }
    const done = Promise.withResolvers<void>();
    const turn = Promise.withResolvers<void>();
    const delivery: Delivery = {
      event,
      expiresAt,
      start: turn.resolve,
      settle: done.resolve,
      state: 'waiting',
      timer: undefined,
    };
    // Registered here, in the event's own dispatch(), so the call belongs to its request.
    void turn.promise.then(() => this.#call(delivery));
    this.#waiting.push(delivery);
    this.#advance();
    this.#armExpiry(delivery);
    return done.promise;
  }

  /**
   * Gives up everything still waiting and stops every timer. A running call is
   * not cancelled.
   *
   * @returns How many events the listener has not finished
   */
  discard(): number {
    const left = this.#waiting.splice(0);
    if (this.#current !== undefined) left.push(this.#current);
    for (const delivery of left) this.#finish(delivery);
    this.#reportDrops(true);
    return left.length;
  }

  /** Discards what has expired, then hands out the turn when it is free. */
  #advance(): void {
    const now = this.#options.runtime.hrtime();
    // Emission order is expiry order, so only the front can have expired.
    while (this.#waiting.length > 0 && this.#waiting[0].expiresAt <= now) {
      this.#finish(this.#waiting.shift()!);
      this.#drop();
    }
    const current = this.#current;
    if (current !== undefined && current.expiresAt <= now) {
      // Its request has ended: the call, if there was one, may never settle.
      const lost = current.state === 'turn';
      this.#finish(current);
      this.#current = undefined;
      if (lost) this.#drop();
    }
    this.#reportDrops(false);
    if (this.#current !== undefined) return;
    const next = this.#waiting.shift();
    if (next === undefined) return;
    this.#stopTimer(next);
    next.state = 'turn';
    this.#current = next;
    next.start();
  }

  /** Makes the call; runs as a continuation of the event's own `dispatch()`. */
  async #call(delivery: Delivery): Promise<void> {
    if (this.#current !== delivery || delivery.state !== 'turn') return;
    delivery.state = 'called';
    this.#watch(delivery, this.#options.listenerTimeoutMs);
    try {
      await this.#listener(delivery.event);
    } catch (error) {
      this.#options.failed(delivery.event, error);
    }
    this.#finish(delivery);
    // A call that lost its turn frees nothing: another event holds it now.
    if (this.#current === delivery) {
      this.#current = undefined;
      this.#advance();
    }
  }

  /** Reports a call still running after `delay`, then once per interval while it runs. */
  #watch(delivery: Delivery, delay: number): void {
    const { runtime, warn } = this.#options;
    delivery.timer = runtime.setTimeout(() => {
      // A timer of another request cannot be stopped on every runtime.
      if (delivery.state !== 'called') return;
      const now = runtime.hrtime();
      let next = this.#slowWarnedAt + WARNING_INTERVAL_MS - now;
      if (next <= 0) {
        this.#slowWarnedAt = now;
        next = WARNING_INTERVAL_MS;
        warn(slowListenerWarning(this.#waiting.length));
      }
      // The logger may have sent mail, which can end this call's turn.
      if (delivery.state === 'called') this.#watch(delivery, next);
    }, delay);
  }

  /**
   * Wakes a waiting event at the earliest expiry before its own turn, so an
   * event is never stuck behind a call whose request has ended. The timer
   * belongs to the event's own request, like its call.
   */
  #armExpiry(delivery: Delivery): void {
    if (delivery.state !== 'waiting' || delivery.expiresAt === Infinity) return;
    const { runtime } = this.#options;
    const earliest = Math.min(this.#current?.expiresAt ?? Infinity, this.#waiting[0].expiresAt);
    delivery.timer = runtime.setTimeout(
      () => {
        // Not stopped in time: `timer` may hold the slow-call timer by now.
        if (delivery.state !== 'waiting') return;
        delivery.timer = undefined;
        this.#advance();
        this.#armExpiry(delivery);
      },
      Math.max(1, Math.ceil(earliest - runtime.hrtime())),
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

  #drop(): void {
    this.#dropped += 1;
    this.#reportDrops(false);
  }

  /** Logs the drops not yet reported, at most once per interval unless `all`. */
  #reportDrops(all: boolean): void {
    const now = this.#options.runtime.hrtime();
    if (this.#dropped === 0) return;
    if (!all && now - this.#droppedWarnedAt < WARNING_INTERVAL_MS) return;
    const dropped = this.#dropped;
    // Before the warning: a logger that sends mail comes back here.
    this.#dropped = 0;
    this.#droppedWarnedAt = now;
    this.#options.warn(droppedWarning(dropped));
  }
}
