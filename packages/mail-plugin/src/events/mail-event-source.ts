/**
 * MailEventSource — the {@linkcode IMailEventSource} registered under
 * `CAPABILITIES.MAIL_EVENTS`. The mailer dispatches every lifecycle event
 * ({@linkcode MailEvent}) here; this is the single place listeners are called,
 * so subscription order, unsubscribe semantics and failure handling live in
 * one implementation (the one-capability-one-implementation rule).
 *
 * A listener is application code observing the mail pipeline, so it is never
 * allowed to change a send's outcome: a listener that throws or rejects is
 * logged at `warn` through the logger capability (when one is registered) and
 * the dispatch moves on to the next listener.
 *
 * Delivery is bounded AND serialized (the M148 D40/D41 rule the auth event
 * source ships, copied here): every dispatch chains behind the previous one on
 * the source's ONE delivery chain, so a listener is never called twice at once
 * even under overlapping sends, and events reach listeners in emission order.
 * Each listener call is raced against a fixed {@linkcode LISTENER_TIMEOUT_MS}
 * limit through the runtime's timer. A call that outlives the limit is not
 * cancelled — later listeners and later events go on while it runs — and that
 * listener is skipped by later dispatches until the call settles, with one
 * busy warn per skipped run, so one listener never has two calls running and
 * still sees its events in send order. A listener that never settles therefore
 * cannot stop the mail being sent.
 *
 * {@linkcode MailEventSource.dispatch} returns once the event is QUEUED (the
 * auth event source's `emit` rule): the delivery runs detached behind the
 * chain, so a send never waits for the deliveries of events queued by OTHER
 * sends, and a listener answering just under its limit cannot hold a send for
 * minutes. Where the invocation ends with its response (Workers), the detached
 * delivery rides `runtime.waitUntil` and stays alive until it settles.
 *
 * The backlog is capped (M148 D40 rule): an event arriving while
 * {@linkcode MAX_PENDING_DELIVERIES} deliveries are still pending is dropped,
 * with one warn per run of drops, so a flood of concurrent sends cannot grow
 * the delivery chain without bound.
 *
 * Dispatch iterates a SNAPSHOT of the subscription list, so a listener that
 * unsubscribes itself or another listener mid-dispatch cannot break the loop
 * or skip a listener.
 *
 * @module
 */
import {
  describeError,
  type ILogger,
  type IMailEventSource,
  type IRuntimeServices,
  type MailEvent,
  type TimerHandle,
} from '@setu-ts/common';

/** A mail lifecycle listener: sync or async, void or a promise. */
type MailEventListener = (event: MailEvent) => void | Promise<void>;

/**
 * The fixed limit one listener call is raced against, in milliseconds — the
 * same 5000 ms bound the auth event source puts on one listener call (M148
 * D40, copied for mail by M149 D14). A call that outlives it is not
 * cancelled: it is warned about once and the listener is skipped until the
 * call settles.
 */
const LISTENER_TIMEOUT_MS = 5000;

/** The time each shutdown phase gives queued deliveries, matching the auth event source. */
const DELIVERY_DRAIN_MS = 5000;

/** The fixed warning when the drain reaches its bound with deliveries still pending. */
const DRAIN_TIMED_OUT_WARNING = 'mail-plugin: mail event drain timed out; deliveries abandoned';

/**
 * The one line a failing listener produces: the fixed text plus the event's
 * type and the error's description in the meta — never the event itself.
 */
const LISTENER_FAILED_WARNING = 'A mail event listener failed; the send outcome is unaffected';

/**
 * The one line a listener call that outlived its {@linkcode LISTENER_TIMEOUT_MS}
 * limit produces (M148 D40 rule): fixed text, never the event and never the
 * listener's own error text. One line per timed-out call — the dispatch moves
 * on to the next listener, and that listener is skipped until the call
 * settles ({@linkcode LISTENER_BUSY_WARNING}).
 */
const LISTENER_TIMED_OUT_WARNING = 'A mail event listener timed out';

/**
 * The one line per RUN of skipped events for one listener (M148 D41 rule): a
 * listener whose call timed out is not called again until that call settles,
 * so its calls never overlap and never finish out of order. Warned on the
 * first skip and cleared when the timed-out call settles — never naming an
 * event.
 */
const LISTENER_BUSY_WARNING = 'A mail event listener is still busy after a timeout; events skipped';

/**
 * The most deliveries waiting or running at once (M148 D40 rule, copied for
 * mail): an event arriving while this many are still pending is dropped, so a
 * flood of concurrent sends cannot grow the delivery chain without bound.
 * Exported from this module for the tests that fill the backlog — never from
 * the package barrel.
 *
 * @since 0.14.0
 */
export const MAX_PENDING_DELIVERIES = 1000;

/**
 * The one line per RUN of dropped events (M148 D40 rule): warned on the first
 * drop and cleared only once the backlog has drained to empty, so a sustained
 * flood warns once — never naming an event.
 */
const BACKLOG_FULL_WARNING = 'A mail event backlog is full; events dropped';

/**
 * One subscription: the listener plus its own object identity. Removal filters
 * by THIS entry, never by the listener function, so the same listener can be
 * subscribed more than once and one unsubscribe only ever removes its own
 * subscription.
 */
interface MailSubscription {
  readonly listener: MailEventListener;
}

/**
 * The in-memory mail event source.
 *
 * @example
 * ```typescript
 * const source = new MailEventSource(logger, ctx.runtime);
 * const stop = source.subscribe((event) => {
 *   if (event.type === 'failed') alerts.raise(event.error);
 * });
 * await source.dispatch({ type: 'sending', envelope });
 * stop();
 * ```
 *
 * @since 0.14.0
 */
export class MailEventSource implements IMailEventSource {
  #subscriptions: MailSubscription[] = [];
  readonly #logger: ILogger | undefined;
  /**
   * The runtime whose timers bound each listener call. `MailPlugin` supplies
   * it from `ctx.runtime`; a directly built source may omit it (see the
   * constructor).
   */
  readonly #runtime: IRuntimeServices | undefined;
  /**
   * Listeners whose call timed out and has not settled yet (M148 D41 rule),
   * each with whether its skip warn was logged. Removed ONLY when that call
   * settles — never on unsubscribe, so a listener that leaves and comes back
   * (or is still listed by a dispatch already running) is not called again
   * while its abandoned call runs. Weakly keyed: an entry never keeps a
   * listener alive.
   */
  readonly #busy = new WeakMap<MailEventListener, { warned: boolean }>();
  /**
   * The delivery every new dispatch chains behind (M148 D40 rule — ONE chain
   * per source): deliveries run in emission order and a listener is never
   * called twice at once, even under overlapping sends. Always a promise that
   * resolves — a delivery never breaks the chain.
   */
  #chain: Promise<void> = Promise.resolve();
  /** Deliveries waiting or running; the backlog the cap bounds. */
  readonly #pending = new Set<Promise<void>>();
  /** Set on the backlog's first drop, cleared once it has drained to empty. */
  #backlogWarned = false;

  /**
   * Builds the source.
   *
   * @param logger - The logger capability, captured by `MailPlugin` at
   *   registration; `undefined` when none is registered, and a failing
   *   listener is then dropped silently
   * @param runtime - The runtime whose timers bound each listener call
   *   ({@linkcode LISTENER_TIMEOUT_MS}). `MailPlugin` supplies it from
   *   `ctx.runtime`. Without one there is no timer to race and listener calls
   *   are awaited unbounded — the documented degradation of a directly built
   *   source.
   * @since 0.14.0
   */
  constructor(logger?: ILogger, runtime?: IRuntimeServices) {
    this.#logger = logger;
    this.#runtime = runtime;
  }

  /**
   * Adds a listener. Listeners are called in subscription order for every
   * dispatched event.
   *
   * @param listener - Called for every event, in send order
   * @returns A function that removes THIS subscription; calling it more than
   *   once is a no-op, and it never removes a different subscription of the
   *   same listener
   * @since 0.14.0
   */
  subscribe(listener: MailEventListener): () => void {
    const subscription: MailSubscription = { listener };
    this.#subscriptions.push(subscription);
    return (): void => {
      // Filter by the unique entry, so a second subscription of the same
      // listener function survives and a repeat call finds the entry gone.
      this.#subscriptions = this.#subscriptions.filter((entry) => entry !== subscription);
    };
  }

  /**
   * Dispatches one event: queues its delivery behind the previous one on the
   * source's ONE chain — so a listener is never called twice at once even
   * under overlapping sends, and events reach listeners in emission order —
   * and returns once the event is QUEUED. The delivery runs detached (the
   * auth event source's `emit` rule): a send never waits for the deliveries of
   * events queued by OTHER sends, and a listener that never settles cannot
   * hold a send past its limit. A delivery reports every listener failure and
   * never rejects, so this method never fails on one.
   *
   * The backlog is capped (M148 D40 rule): an event arriving while
   * {@linkcode MAX_PENDING_DELIVERIES} deliveries are still pending is
   * dropped — never delivered, never chained — with one warn per run of drops,
   * cleared when the backlog drains to empty. The send is unaffected either
   * way: observers never change a send's outcome.
   *
   * Where the invocation ends with its response (Workers), the detached
   * delivery rides `runtime.waitUntil` and stays alive until it settles; a
   * throwing waitUntil is ignored, as the kernel's keepAlive is — the delivery
   * is already queued, so the caller must not change course.
   *
   * Termination: every delivery is bounded — the snapshot is finite and each
   * listener call is raced against {@linkcode LISTENER_TIMEOUT_MS} — so the
   * chain always advances and the pending count always returns to zero.
   *
   * @param event - The lifecycle event to deliver
   * @returns Once the event is queued (or dropped at a full backlog); never
   *   rejects — delivery failures are reported inside the detached delivery
   * @since 0.14.0
   */
  dispatch(event: MailEvent): Promise<void> {
    // D40 rule: the backlog is CAPPED. One warn per run of drops — set on the
    // first drop, cleared only when the backlog drains to empty (below), so a
    // sustained flood warns once rather than per event, and the warn names
    // nothing about any event.
    if (this.#pending.size >= MAX_PENDING_DELIVERIES) {
      if (!this.#backlogWarned) {
        this.#backlogWarned = true;
        this.#warnListener(BACKLOG_FULL_WARNING, { eventType: event.type });
      }
      return Promise.resolve();
    }
    // Chained behind the previous delivery: emission order across events, and
    // one listener is never called twice at once even under overlapping sends.
    const delivery = this.#chain.then(() => this.#deliver(event));
    // A delivery never rejects — #deliver reports every listener failure — and
    // the catch keeps the chain usable even if one ever did.
    const settled = delivery.catch((): void => {
      // Unreachable under #deliver's contract.
    });
    this.#chain = settled;
    // The delivery settles independently of this method (it is detached), so
    // the backlog count is released THERE, not here: a run of drops ends only
    // when the backlog has drained to empty.
    const tracked = settled.finally(() => {
      this.#pending.delete(tracked);
      if (this.#pending.size === 0) this.#backlogWarned = false;
    });
    this.#pending.add(tracked);
    // Where an invocation ends with its response (Workers), keep the delivery
    // alive until it settles; elsewhere the cap bounds the backlog. A throwing
    // waitUntil is ignored, as the kernel's keepAlive is: the delivery is
    // already queued, so the caller must not change course.
    try {
      this.#runtime?.waitUntil?.(tracked);
    } catch {
      // The delivery is already queued; the cap bounds it either way.
    }
    // Return once the event is QUEUED: the send waits for neither this
    // delivery nor the ones queued before it.
    return Promise.resolve();
  }

  /**
   * Waits for the queued deliveries at the start of this drain, up to
   * {@linkcode DELIVERY_DRAIN_MS}. The stopping and shutdown hooks call it
   * on either side of the kernel's request drain, so the second call also
   * sees mail emitted by requests that were still in flight. Without a
   * runtime timer, it returns immediately.
   *
   * @returns When the deliveries settle or the bound passes
   */
  async drain(): Promise<void> {
    if (this.#pending.size === 0) return;
    const runtime = this.#runtime;
    if (runtime === undefined) return;
    const bound = Promise.withResolvers<void>();
    const handle = runtime.setTimeout(bound.resolve, DELIVERY_DRAIN_MS);
    const abandoned = await Promise.race([
      Promise.allSettled([...this.#pending]).then(() => false),
      bound.promise.then(() => true),
    ]);
    runtime.clearTimeout(handle);
    if (abandoned && this.#pending.size > 0) {
      this.#warnListener(DRAIN_TIMED_OUT_WARNING);
    }
  }

  /**
   * Delivers one event to a snapshot of the current listeners, in
   * subscription order. Each listener call is raced against a fixed
   * {@linkcode LISTENER_TIMEOUT_MS} limit through the runtime's timer (M148
   * D40 rule): a call that outlives it is warned about once with the fixed
   * timeout line and the delivery moves on to the next listener, so one
   * listener that never settles cannot stop the send or every later event.
   * The timed-out call is not cancelled, so that listener is skipped by later
   * deliveries until the call settles (M148 D41 rule), with one busy warn per
   * skipped run: its calls never overlap and its events stay in send order. A
   * listener that throws or rejects within the limit is reported once and the
   * next listener still runs. This method never rejects: a send's outcome can
   * never be changed by an observer. Without a runtime there is no timer to
   * race and the calls are awaited unbounded (documented on the constructor).
   *
   * @param event - The lifecycle event to deliver
   */
  async #deliver(event: MailEvent): Promise<void> {
    // The snapshot is the whole reason an unsubscribe during dispatch is safe:
    // the loop below iterates THIS array, so a listener removing itself (or a
    // sibling) from the live list mutates only that list, never this one.
    const subscriptions = [...this.#subscriptions];
    for (const { listener } of subscriptions) {
      const busy = this.#busy.get(listener);
      if (busy !== undefined) {
        // The listener's timed-out call is still running — skip it, and warn
        // once per skipped run, never per event, so a backlog of events does
        // not warn per event.
        if (!busy.warned) {
          busy.warned = true;
          this.#warnListener(LISTENER_BUSY_WARNING, { eventType: event.type });
        }
        continue;
      }
      let failed = false;
      let timedOut = false;
      let failure: unknown;
      try {
        if (this.#runtime === undefined) {
          // Without a runtime there is no timer to race — the call is awaited
          // unbounded (documented on the constructor).
          await listener(event);
        } else {
          // A local, so the closures below see a narrowed non-null runtime.
          const runtime = this.#runtime;
          let timer: TimerHandle | undefined;
          try {
            // The call is detached from the race: once the limit has won, a
            // late rejection is swallowed, never surfaced as an unhandled
            // rejection.
            const call = Promise.resolve().then(() => listener(event));
            call.catch((): void => {});
            const limit = new Promise<void>((resolve) => {
              timer = runtime.setTimeout(() => {
                timedOut = true;
                resolve();
              }, LISTENER_TIMEOUT_MS);
            });
            await Promise.race([call, limit]);
            if (timedOut) {
              // The call keeps running; the listener is skipped until it
              // settles. A busy listener is never called, so no second entry
              // can replace this one before the call settles.
              this.#busy.set(listener, { warned: false });
              void call
                .finally(() => {
                  this.#busy.delete(listener);
                })
                .catch((): void => {});
            }
          } finally {
            // Cleared whatever the outcome: delivered, failed or timed out —
            // an armed limit never fires for a settled call.
            if (timer !== undefined) runtime.clearTimeout(timer);
          }
        }
      } catch (error) {
        // A synchronous throw or a rejection before the limit wins surfaces
        // here — reported like any listener failure. A limit that won resolved
        // the race instead, so this catch never runs for a timed-out call.
        failed = true;
        failure = error;
      }
      if (timedOut) {
        this.#warnListener(LISTENER_TIMED_OUT_WARNING, { eventType: event.type });
      } else if (failed) {
        this.#reportListenerFailure(event, failure);
      }
    }
  }

  /**
   * Reports a failing listener at `warn` when a logger is registered. A logger
   * that throws of its own is swallowed: reporting an observer's failure must
   * never become a failure of the send being observed (the kernel's
   * `#logSafely` rule — logging never changes the outcome it reports).
   *
   * @param event - The event whose listener failed
   * @param error - The value the listener threw or rejected with
   */
  #reportListenerFailure(event: MailEvent, error: unknown): void {
    this.#warnListener(LISTENER_FAILED_WARNING, {
      eventType: event.type,
      error: describeError(error),
    });
  }

  /**
   * Writes one fixed listener warning line at `warn`, with meta that never
   * names the event itself. A logger that throws of its own is swallowed:
   * reporting an observer's failure must never become a failure of the send
   * being observed (the kernel's `#logSafely` rule — logging never changes
   * the outcome it reports).
   *
   * @param message - One of the fixed warning lines of this module
   * @param meta - The event type and, for a failure, the error description
   */
  #warnListener(message: string, meta?: Record<string, unknown>): void {
    if (this.#logger === undefined) return;
    try {
      this.#logger.warn(message, meta);
    } catch {
      // See above: a broken logger leaves no safe channel, and the send must
      // not pay for it.
    }
  }
}
