/**
 * AuthEventSource — the `IAuthEventSource` the AuthPlugin registers under
 * `CAPABILITIES.AUTH_EVENTS` when its `signIn` option is configured (M148
 * D5).
 *
 * Subscriptions are kept in insertion order. {@linkcode AuthEventSource.emit}
 * starts the delivery and returns AT ONCE — listeners run after the sign-in
 * outcome is decided and DETACHED from it, so a listener that never settles
 * must not hang the sign-in. Deliveries start in emission order (chained),
 * each calling every live listener in subscription order. Each listener
 * call is awaited for up to 5000 ms; a call past that limit is not
 * cancelled — later listeners and later events go on while it runs — and
 * that listener is skipped by later events until the call settles, so one listener never
 * has two calls running and still sees its events in emission order. A
 * listener that throws or rejects is logged at `warn` — the fixed
 * {@linkcode LISTENER_FAILED_WARNING}, never the event and never the
 * listener's own error text — and the next listener still runs. Delivery
 * NEVER rejects and NEVER changes the sign-in outcome: the opposite of the
 * database plugin's data-change seam, whose first rejection rolls the write
 * back. A sign-in is not a transaction, and an audit sink that is down must
 * not turn a good password into a failed login.
 *
 * The subscription list is snapshotted before delivery, so a subscription
 * added or removed during an emit does not change that emit's list. Emission
 * costs nothing when nobody is subscribed: the list is checked before
 * anything else happens.
 *
 * Internal — not exported from the package barrel: the plugin is the one
 * consumer, and a subscriber reaches it through the `common` contract.
 *
 * @module
 * @since 0.14.0
 */
import type {
  AuthenticationEvent,
  AuthenticationEventMethod,
  AuthMethod,
  IAuthEventSource,
  IRuntimeServices,
  TimerHandle,
} from '@setu-ts/common';
import { DELIVERY_DRAIN_MS } from '../accounts/account-flows.ts';

/**
 * The most deliveries waiting at once PER CLASS (M148 D40, audit A1): failed
 * sign-ins form one class, sign-ins and sign-outs the other, and an event
 * arriving while this many of its class are still pending is dropped. So a
 * flood of failed sign-ins — which any unauthenticated client can produce —
 * cannot push a completed sign-in or a sign-out out of the backlog (it is
 * still delivered after the failures already queued: one emission chain),
 * and the whole backlog stays bounded at twice this. Exported from this module for
 * the tests that fill the backlog — never from the package barrel.
 *
 * @since 0.14.0
 */
export const MAX_PENDING_DELIVERIES = 1000;

/**
 * The one line a failing listener produces: the message names no event field
 * and no error text, because the event may carry a user id and the listener's
 * own error may quote anything the listener touched.
 *
 * @since 0.14.0
 */
export const LISTENER_FAILED_WARNING =
  'auth-plugin: an authentication event listener failed; the sign-in outcome is unchanged';

/**
 * The one line a listener call that outlived its 5000 ms limit produces
 * (M148 D40): same shape as {@linkcode LISTENER_FAILED_WARNING}, and never
 * the event's contents. One line per timed-out call — the chain moves on to
 * the next listener, and that listener is skipped until the call settles
 * ({@linkcode LISTENER_BUSY_WARNING}).
 *
 * @since 0.14.0
 */
export const LISTENER_TIMED_OUT_WARNING = 'auth-plugin: an authentication event listener timed out';

/**
 * The one line per RUN of skipped events for one listener (M148 D41): a
 * listener whose call timed out is not called again until that call
 * settles, so its calls never overlap and never finish out of order. Warned
 * on the first skip and cleared when the timed-out call settles — never
 * naming an event. Exported from this module for the tests — never from the
 * package barrel.
 *
 * @since 0.14.0
 */
export const LISTENER_BUSY_WARNING =
  'auth-plugin: an authentication event listener is still busy after a timeout; events skipped';

/**
 * The one line per RUN of sign-in and sign-out drops (M148 D40, audit A1):
 * warned on the first dropped event of that class and cleared only once that
 * class has drained to empty, so a sustained flood warns once — never naming
 * an event or a tenant. Exported from this module for the tests — never from
 * the package barrel.
 *
 * @since 0.14.0
 */
export const BACKLOG_FULL_WARNING =
  'auth-plugin: sign-in and sign-out event backlog full; events dropped';

/**
 * The one line per RUN of failed sign-in drops (audit A1) — its own line, so
 * routine drops in a flood of failures never hide a sign-in or sign-out
 * drop. Same run rule as {@linkcode BACKLOG_FULL_WARNING}. Exported from this
 * module for the tests — never from the package barrel.
 *
 * @since 0.14.0
 */
export const FAILED_BACKLOG_FULL_WARNING =
  'auth-plugin: failed sign-in event backlog full; events dropped';

/**
 * The one line when a stop drain gives up with deliveries still pending
 * (M148 D40): the deliveries are abandoned, and nothing about them is named.
 * Exported from this module for the tests — never from the package barrel.
 *
 * @since 0.14.0
 */
export const DRAIN_TIMED_OUT_WARNING =
  'auth-plugin: authentication event drain timed out; deliveries abandoned';

/**
 * Maps the recorded `amr` methods to the event method, by the LAST method:
 * the factor that completed the sign-in. `'fed'` answers `null` — the record
 * does not say which federation carried it, and the owning route (the OAuth
 * callback, the SAML ACS) is the only place that knows; an empty list answers
 * `null` too, because a sign-in with no recorded method reports nothing
 * rather than guessing.
 *
 * @param methods - The recorded methods, in order
 * @returns The event method, or `null` when the record cannot name one
 * @since 0.14.0
 */
export function eventMethodOf(methods: readonly AuthMethod[]): AuthenticationEventMethod | null {
  switch (methods.at(-1)) {
    case 'pwd':
      return 'password';
    case 'otp':
      return 'mfa';
    case 'pop':
      return 'passkey';
    default:
      // `'fed'` and anything else: the owning route reports it, or nothing.
      return null;
  }
}

/**
 * The subscription registry behind `CAPABILITIES.AUTH_EVENTS`.
 *
 * @since 0.14.0
 */
export class AuthEventSource implements IAuthEventSource {
  /**
   * Live subscriptions, in insertion order — one registration object per
   * `subscribe` call, so unsubscribing removes exactly that registration even
   * when the same function is subscribed more than once.
   */
  readonly #subscriptions: { readonly listener: (event: AuthenticationEvent) => Promise<void> }[] =
    [];
  /** The best-effort warn reporting; a throwing implementation is ignored. */
  readonly #warn: ((message: string) => void) | undefined;
  /** The runtime the deliveries ride; `waitUntil` keeps them past the response. */
  readonly #runtime: IRuntimeServices | undefined;
  /** In-flight deliveries, removed as each settles. */
  readonly #pending = new Set<Promise<void>>();
  /** The delivery every new emission chains behind (emission order, I3). */
  #chain: Promise<void> = Promise.resolve();
  /** Pending deliveries per class (A1): failed sign-ins, and everything else. */
  #pendingFailed = 0;
  #pendingOther = 0;
  /** Per class: set on its first drop, cleared once that class has drained to empty. */
  #failedBacklogWarned = false;
  #otherBacklogWarned = false;
  /**
   * Listeners whose call timed out and has not settled yet (D41), each with
   * whether its skip warn was logged. Removed ONLY when that call settles —
   * never on unsubscribe, so a listener that leaves and comes back (or is
   * still listed by a delivery already running) is not called again while
   * its abandoned call runs. Weakly keyed: an entry never keeps a listener
   * alive.
   */
  readonly #busy = new WeakMap<
    (event: AuthenticationEvent) => Promise<void>,
    { warned: boolean }
  >();

  /**
   * Builds the source.
   *
   * @param warn - Best-effort warn reporting for a failing listener; a
   *   throwing implementation is ignored, and without one the line is dropped
   * @param runtime - The runtime the detached deliveries ride: `waitUntil`
   *   keeps an in-flight delivery alive past the response (Workers), `drain()`
   *   bounds the wait with the runtime's timers, and each listener call is
   *   limited to `DELIVERY_DRAIN_MS` (M148 D40). Without one, `drain` returns
   *   at once and listener calls are awaited unbounded
   */
  constructor(warn?: (message: string) => void, runtime?: IRuntimeServices) {
    this.#warn = warn;
    this.#runtime = runtime;
  }

  /** @inheritdoc */
  subscribe(listener: (event: AuthenticationEvent) => Promise<void>): () => void {
    // Refused BEFORE anything is registered: a rejected subscription leaves
    // the registry exactly as it was.
    if (typeof listener !== 'function') {
      throw new TypeError('AuthEventSource.subscribe: listener must be a function.');
    }
    const registration = { listener };
    this.#subscriptions.push(registration);
    let active = true;
    return (): void => {
      // Calling the returned function twice is a no-op: the flag, not the
      // list, decides — a second call never removes a different subscription.
      if (!active) return;
      active = false;
      this.#subscriptions.splice(this.#subscriptions.indexOf(registration), 1);
    };
  }

  /**
   * Starts the delivery of `event` and returns at once — plan §3.5: listeners
   * run after the response is decided, and delivery is DETACHED from it, so
   * a listener that never settles must not hang the sign-in. The delivery is
   * the source's own work: it is kept in the pending set until it settles
   * (removed by the promise itself), chained after the previous delivery so
   * events reach listeners in emission order (an audit trail never records a
   * sign-out before its sign-in), and handed to the runtime's `waitUntil`
   * where there is one. This method never throws and never rejects.
   *
   * Listeners of one event are called in subscription order, each awaited
   * for up to 5000 ms; a listener that throws or rejects is warned about once
   * and the next listener still runs.
   *
   * @param event - The sign-in outcome to deliver
   * @since 0.14.0
   */
  emit(event: AuthenticationEvent): void {
    // No subscriber, no work: nothing is snapshotted and no listener runs.
    if (this.#subscriptions.length === 0) return;
    // D40: the backlog is CAPPED, per class (audit A1). An event arriving
    // while MAX_PENDING_DELIVERIES of its class are still pending is dropped —
    // never delivered, never chained. A failed sign-in counts only against
    // the failure class, so a flood of them cannot drop a sign-in or a
    // sign-out. One warn per class per run of drops: the class's flag is set
    // on its first drop and cleared only when that class has drained to
    // empty (below), so
    // a sustained flood warns once rather than per accepted event, and the
    // warn names nothing about any event (O8).
    const failed = event.type === 'sign-in-failed';
    if ((failed ? this.#pendingFailed : this.#pendingOther) >= MAX_PENDING_DELIVERIES) {
      const warned = failed ? this.#failedBacklogWarned : this.#otherBacklogWarned;
      if (!warned) {
        if (failed) this.#failedBacklogWarned = true;
        else this.#otherBacklogWarned = true;
        try {
          this.#warn?.(failed ? FAILED_BACKLOG_FULL_WARNING : BACKLOG_FULL_WARNING);
        } catch {
          // A throwing logger must not abort the emit either.
        }
      }
      return;
    }
    // Chained behind the previous delivery: emission order across events.
    const job = this.#chain.then(() => this.#deliver(event));
    if (failed) this.#pendingFailed++;
    else this.#pendingOther++;
    const tracked = job.finally(() => {
      // A class's run of drops ends only when that class has fully drained.
      if (failed) {
        this.#pendingFailed--;
        if (this.#pendingFailed === 0) this.#failedBacklogWarned = false;
      } else {
        this.#pendingOther--;
        if (this.#pendingOther === 0) this.#otherBacklogWarned = false;
      }
      this.#pending.delete(tracked);
    });
    this.#pending.add(tracked);
    this.#chain = job;
    // Where an invocation ends with its response (Workers), keep the delivery
    // alive until it settles; elsewhere drain() on stop is the bound. A
    // throwing waitUntil is ignored, as the kernel's keepAlive is: the
    // delivery is already queued, so the caller must not change course.
    try {
      this.#runtime?.waitUntil?.(tracked);
    } catch {
      // drain() on stop still bounds it.
    }
  }

  /**
   * Delivers `event` to every live listener, in subscription order, each
   * call awaited for up to 5000 ms. Each listener call is raced against a fixed 5000 ms limit (M148
   * D40): a call that outlives it is warned about with the fixed timeout
   * line and the delivery moves on to the next listener, so one listener
   * that never settles cannot stop every later event. The timed-out call is
   * not cancelled, so that listener is SKIPPED by later events until the
   * call settles (D41), with one busy warn per skipped run: its calls never
   * overlap and its events stay in emission order. A listener that throws
   * or rejects before the limit is warned about once with the failure line;
   * this method never rejects. Without a runtime there is no timer to race
   * and the calls are awaited unbounded.
   *
   * @param event - The sign-in outcome to deliver
   */
  async #deliver(event: AuthenticationEvent): Promise<void> {
    const snapshot = [...this.#subscriptions];
    for (const { listener } of snapshot) {
      const busy = this.#busy.get(listener);
      if (busy !== undefined) {
        // D41: its timed-out call is still running — skip, warn once per run.
        if (!busy.warned) {
          busy.warned = true;
          this.#warnSafely(LISTENER_BUSY_WARNING);
        }
        continue;
      }
      let failed = false;
      let timedOut = false;
      try {
        if (this.#runtime === undefined) {
          // D40: without a runtime there is no timer to race — the call is
          // awaited unbounded (documented on the constructor).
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
              }, DELIVERY_DRAIN_MS);
            });
            await Promise.race([call, limit]);
            if (timedOut) {
              // D41: the call keeps running; the listener is skipped until it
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
      } catch {
        // A synchronous throw from the listener surfaces here as a rejection
        // of the call, caught exactly like a rejected promise does — only
        // when the limit did not already win.
        failed = true;
      }
      if (failed || timedOut) {
        this.#warnSafely(timedOut ? LISTENER_TIMED_OUT_WARNING : LISTENER_FAILED_WARNING);
      }
    }
  }

  /**
   * Logs one fixed line; a throwing logger is ignored, so it can never abort
   * a delivery.
   *
   * @param message - One of the fixed warn constants of this module
   */
  #warnSafely(message: string): void {
    try {
      this.#warn?.(message);
    } catch {
      // A throwing logger must not abort the delivery either.
    }
  }

  /**
   * Waits for detached deliveries, bounded at
   * {@linkcode DELIVERY_DRAIN_MS} — the same bound the account flows' drain
   * uses. `AuthPlugin` runs this from `ctx.lifecycle.onStopping` AND from
   * `ctx.lifecycle.onShutdown` (M148 D40), because the kernel runs
   * `onStopping` before it drains in-flight requests: the second drain
   * catches an event a request emitted while it was still in flight at stop.
   * When the bound wins with deliveries still pending, they are abandoned
   * and ONE fixed warn is logged — never an event's contents. Without a
   * runtime there is no timer to bound the wait, and `drain` returns at
   * once rather than hanging on a delivery that may never settle.
   *
   * @returns When every delivery settled or the bound passed
   * @since 0.14.0
   */
  async drain(): Promise<void> {
    if (this.#pending.size === 0) return;
    // D40: no runtime, no timer to bound the wait — return at once instead
    // of hanging on a delivery that may never settle.
    const runtime = this.#runtime;
    if (runtime === undefined) return;
    let handle: ReturnType<NonNullable<IRuntimeServices['setTimeout']>> | undefined;
    const bound = new Promise<void>((resolve) => {
      handle = runtime.setTimeout(resolve, DELIVERY_DRAIN_MS);
    });
    const abandoned = await Promise.race([
      Promise.allSettled([...this.#pending]).then(() => false),
      bound.then(() => true),
    ]);
    if (handle !== undefined) runtime.clearTimeout(handle);
    if (abandoned && this.#pending.size > 0) {
      // D40: the bound won with deliveries still pending — they are
      // abandoned, and one fixed warn reports it, naming no event.
      try {
        this.#warn?.(DRAIN_TIMED_OUT_WARNING);
      } catch {
        // A throwing logger must not abort the drain either.
      }
    }
  }
}
