/**
 * MailEventSource — the {@linkcode IMailEventSource} registered under
 * `CAPABILITIES.MAIL_EVENTS`. The mailer dispatches every lifecycle event
 * ({@linkcode MailEvent}) here; this is the single place listeners are called.
 *
 * {@linkcode MailEventSource.dispatch} queues the event for every listener and
 * returns at once, so a listener can neither hold a send nor change its outcome.
 * Each listener function has its own bounded queue (see `listener-queue.ts`), so
 * a slow or hung one delays nobody else. A listener that throws or rejects is
 * logged at `warn` through the logger capability, when one is registered.
 *
 * @module
 */
import {
  deadlineRangeError,
  describeError,
  type ILogger,
  type IMailEventSource,
  type IRuntimeServices,
  type MailEvent,
  type TimerHandle,
} from '@setu-ts/common';
import type { MailEventOptions } from '../interfaces/index.ts';
import { ListenerQueue, type MailEventListener } from './listener-queue.ts';

/** The defaults of `MailPluginOptions.events`. */
export const DEFAULT_MAIL_EVENT_OPTIONS: Required<MailEventOptions> = {
  maxPending: 10_000,
  listenerTimeoutMs: 5_000,
  drainTimeoutMs: 5_000,
};

/**
 * How long after `dispatch()` an event may still be delivered where the runtime
 * has `waitUntil`. Workers ends such work about 30 s after the response, and an
 * event is dispatched before it.
 */
export const DELIVERY_WINDOW_MS = 25_000;

/**
 * The one line a failing listener produces: the fixed text plus the event's
 * type and the error's description in the meta — never the event itself.
 */
export const LISTENER_FAILED_WARNING =
  'A mail event listener failed; the send outcome is unaffected';

/** What the last stop drain gave up. */
export function discardedWarning(count: number): string {
  return `mail-plugin: ${count} mail event deliveries were unfinished at shutdown`;
}

/**
 * Checks `MailPluginOptions.events` and applies its defaults.
 *
 * @param options - The configured limits
 * @returns Every limit, resolved
 * @throws {RangeError} When a limit is out of range
 */
export function resolveMailEventOptions(
  options: MailEventOptions = {},
): Required<MailEventOptions> {
  const { maxPending, listenerTimeoutMs, drainTimeoutMs } = DEFAULT_MAIL_EVENT_OPTIONS;
  const resolved = {
    maxPending: options.maxPending === undefined ? maxPending : options.maxPending,
    listenerTimeoutMs:
      options.listenerTimeoutMs === undefined ? listenerTimeoutMs : options.listenerTimeoutMs,
    drainTimeoutMs: options.drainTimeoutMs === undefined ? drainTimeoutMs : options.drainTimeoutMs,
  };
  if (!Number.isSafeInteger(resolved.maxPending) || resolved.maxPending < 1) {
    throw new RangeError(
      'MailPlugin options.events.maxPending must be a whole number of 1 or more',
    );
  }
  for (const name of ['listenerTimeoutMs', 'drainTimeoutMs'] as const) {
    const value = resolved[name];
    if (!Number.isSafeInteger(value) || value < 1 || deadlineRangeError(name, value) !== null) {
      throw new RangeError(
        `MailPlugin options.events.${name} must be a whole number of milliseconds between 1 and 2147483647`,
      );
    }
  }
  return resolved;
}

/**
 * The in-memory mail event source.
 *
 * @example
 * ```typescript
 * const source = new MailEventSource(ctx.runtime, logger);
 * const stop = source.subscribe((event) => {
 *   if (event.type === 'failed') alerts.raise(event.error);
 * });
 * await source.dispatch({ type: 'sending', envelope });
 * stop();
 * ```
 *
 * @since 0.14.1
 */
export class MailEventSource implements IMailEventSource {
  /** One registration object per `subscribe` call, in subscription order. */
  readonly #subscriptions: { readonly listener: MailEventListener }[] = [];
  /** One queue per listener function, kept while it is subscribed or busy. */
  readonly #queues = new Map<MailEventListener, ListenerQueue>();
  readonly #runtime: IRuntimeServices;
  readonly #logger: ILogger | undefined;
  readonly #options: Required<MailEventOptions>;
  /** Deliveries neither finished nor dropped, and who waits for that to be none. */
  #unfinished = 0;
  #idleWaiters: (() => void)[] = [];

  /**
   * @param runtime - Clock, timers, and `waitUntil` where there is one
   * @param logger - The logger capability; a failing listener is dropped
   *   silently without one
   * @param options - Validated limits with every default applied
   */
  constructor(
    runtime: IRuntimeServices,
    logger?: ILogger,
    options: Required<MailEventOptions> = DEFAULT_MAIL_EVENT_OPTIONS,
  ) {
    this.#runtime = runtime;
    this.#logger = logger;
    this.#options = options;
  }

  /**
   * Adds a listener. It gets every event dispatched from now on, in order and
   * one at a time. A function subscribed twice gets each event twice, still one
   * call at a time.
   *
   * @param listener - Called for every event
   * @returns A function that removes THIS subscription; calling it more than
   *   once is a no-op. An event dispatched before it is still delivered
   * @since 0.14.0
   */
  subscribe(listener: MailEventListener): () => void {
    const registration = { listener };
    this.#subscriptions.push(registration);
    let active = true;
    return (): void => {
      // The flag decides, not the list: a second call never removes another subscription.
      if (!active) return;
      active = false;
      this.#subscriptions.splice(this.#subscriptions.indexOf(registration), 1);
      this.#release(listener);
    };
  }

  /**
   * Queues one event for every current listener and returns at once.
   *
   * On a runtime with `waitUntil` it hands over one promise, which settles when
   * every listener has had the event or after {@linkcode DELIVERY_WINDOW_MS}.
   *
   * @param event - The lifecycle event to deliver
   * @returns Once the event is queued; never rejects
   * @since 0.14.0
   */
  dispatch(event: MailEvent): Promise<void> {
    const runtime = this.#runtime;
    const requestEnds = runtime.waitUntil !== undefined;
    const expiresAt = requestEnds ? runtime.hrtime() + DELIVERY_WINDOW_MS : Infinity;
    const deliveries: Promise<void>[] = [];
    for (const { listener } of this.#subscriptions) {
      const delivery = this.#queueOf(listener).add(event, expiresAt);
      if (delivery === undefined) continue;
      this.#unfinished += 1;
      deliveries.push(delivery.then(() => this.#finished(listener)));
    }
    if (requestEnds && deliveries.length > 0) {
      const bound = this.#bound(Promise.all(deliveries), DELIVERY_WINDOW_MS);
      try {
        runtime.waitUntil?.(bound);
      } catch {
        // The event is queued already, so the caller must not change course.
      }
    }
    return Promise.resolve();
  }

  /**
   * Waits until every delivery is finished, for at most `drainTimeoutMs`.
   * `MailPlugin` runs this in `onStopping`, while requests are still served, and
   * once more in `onShutdown`, after the last request.
   *
   * @param last - Whether nothing runs after this drain: what is left is then
   *   discarded, with one warning giving the count
   */
  async drain(last = false): Promise<void> {
    if (this.#unfinished > 0) {
      const idle = new Promise<void>((resolve) => {
        this.#idleWaiters.push(resolve);
      });
      await this.#bound(idle, this.#options.drainTimeoutMs);
    }
    if (!last) return;
    let left = 0;
    for (const queue of this.#queues.values()) left += queue.discard();
    if (left > 0) this.#warn(discardedWarning(left));
  }

  #queueOf(listener: MailEventListener): ListenerQueue {
    let queue = this.#queues.get(listener);
    if (queue === undefined) {
      queue = new ListenerQueue(listener, {
        runtime: this.#runtime,
        maxPending: this.#options.maxPending,
        listenerTimeoutMs: this.#options.listenerTimeoutMs,
        failed: (event, error) =>
          this.#warn(LISTENER_FAILED_WARNING, {
            eventType: event.type,
            error: describeError(error),
          }),
        // Later, because a logger may send mail or unsubscribe a listener: that
        // must not happen while `dispatch()` is still handing this event out.
        warn: (message) => queueMicrotask(() => this.#warn(message)),
      });
      this.#queues.set(listener, queue);
    }
    return queue;
  }

  /** Forgets the queue of a listener that left, once it has nothing to do. */
  #release(listener: MailEventListener): void {
    if (this.#subscriptions.some((subscription) => subscription.listener === listener)) return;
    if (this.#queues.get(listener)?.idle === true) this.#queues.delete(listener);
  }

  #finished(listener: MailEventListener): void {
    this.#unfinished -= 1;
    this.#release(listener);
    if (this.#unfinished > 0) return;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }

  /** Settles with `work`, or after `ms`; `work` never rejects here. */
  async #bound(work: Promise<unknown>, ms: number): Promise<void> {
    let timer: TimerHandle | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = this.#runtime.setTimeout(resolve, ms);
    });
    await Promise.race([work, limit]);
    if (timer !== undefined) this.#runtime.clearTimeout(timer);
  }

  /** Writes one line that never names the event; a throwing logger is ignored. */
  #warn(message: string, meta?: Record<string, unknown>): void {
    try {
      this.#logger?.warn(message, meta);
    } catch {
      // A broken logger must not stop a delivery.
    }
  }
}
