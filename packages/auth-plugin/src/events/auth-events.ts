/**
 * AuthEventSource — the `IAuthEventSource` the AuthPlugin registers under
 * `CAPABILITIES.AUTH_EVENTS` when its `signIn` option is configured.
 *
 * {@linkcode AuthEventSource.emit} queues the event for every listener and
 * returns at once: listeners run after the sign-in outcome is decided and
 * detached from it, so a listener can neither hang nor change a sign-in. Each
 * listener function has its own bounded queue (see `listener-queue.ts`), so a
 * slow or hung one delays nobody else. A listener that throws or rejects is
 * logged at `warn` with a fixed line, never the event and never its error text.
 * A sign-in is not a transaction: an audit sink that is down must not turn a
 * good password into a failed login.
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
import type { AuthEventOptions } from '../interfaces/index.ts';
import { ListenerQueue } from './listener-queue.ts';
import type { AuthEventListener } from './listener-queue.ts';

/** An event as the sign-in paths report it; `emit()` adds the time. */
export type ReportedAuthenticationEvent = Omit<AuthenticationEvent, 'occurredAt'>;

/** The defaults of `signIn.events`. */
export const DEFAULT_AUTH_EVENT_OPTIONS: Required<AuthEventOptions> = {
  maxPending: 10_000,
  listenerTimeoutMs: 5_000,
  drainTimeoutMs: 5_000,
};

/**
 * How long after `emit()` an event may still be delivered where the runtime has
 * `waitUntil`. Workers ends such work about 30 s after the response, and an
 * event is emitted before it.
 */
export const DELIVERY_WINDOW_MS = 25_000;

/**
 * How much longer than {@linkcode DELIVERY_WINDOW_MS} the request is kept open
 * for a call that hangs. Workers cancels a request's timers once its last
 * `waitUntil` promise settles, and the timer that ends the call's turn fires at
 * the end of the window.
 */
const HAND_OVER_MS = 1_000;

/** What the last stop drain gave up: storage is about to close. */
export function discardedWarning(count: number): string {
  return `auth-plugin: ${count} authentication event deliveries were unfinished at shutdown`;
}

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
  readonly #subscriptions: { readonly listener: AuthEventListener }[] = [];
  /** One queue per listener function, kept while it is subscribed or busy. */
  readonly #queues = new Map<AuthEventListener, ListenerQueue>();
  readonly #runtime: IRuntimeServices;
  readonly #options: Required<AuthEventOptions>;
  readonly #warn: (message: string) => void;
  /** Deliveries neither finished nor dropped, and who waits for that to be none. */
  #unfinished = 0;
  #idleWaiters: (() => void)[] = [];

  /**
   * @param warn - Best-effort warn reporting; a throwing one is ignored
   * @param runtime - Clock, timers, and `waitUntil` where there is one
   * @param options - Validated `signIn.events` with every default applied
   */
  constructor(
    warn: ((message: string) => void) | undefined,
    runtime: IRuntimeServices,
    options: Required<AuthEventOptions> = DEFAULT_AUTH_EVENT_OPTIONS,
  ) {
    this.#runtime = runtime;
    this.#options = options;
    this.#warn = (message) => {
      try {
        warn?.(message);
      } catch {
        // A throwing logger must not stop a delivery.
      }
    };
  }

  /** @inheritdoc */
  subscribe(listener: AuthEventListener): () => void {
    // Refused BEFORE anything is registered: a rejected subscription leaves
    // the registry exactly as it was.
    if (typeof listener !== 'function') {
      throw new TypeError('AuthEventSource.subscribe: listener must be a function.');
    }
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
   * Queues `event` for every current listener and returns at once. This method
   * never throws, and with nobody subscribed it does nothing at all.
   *
   * On a runtime with `waitUntil` it hands over one promise, which settles when
   * every listener has had the event or gave it up, about
   * {@linkcode DELIVERY_WINDOW_MS} after this call.
   *
   * @param event - The sign-in outcome; `occurredAt` is stamped here
   */
  emit(event: ReportedAuthenticationEvent): void {
    if (this.#subscriptions.length === 0) return;
    const runtime = this.#runtime;
    const stamped: AuthenticationEvent = { ...event, occurredAt: runtime.now() };
    const requestEnds = runtime.waitUntil !== undefined;
    const expiresAt = requestEnds ? runtime.hrtime() + DELIVERY_WINDOW_MS : Infinity;
    const deliveries: Promise<void>[] = [];
    for (const { listener } of this.#subscriptions) {
      const delivery = this.#queueOf(listener).add(stamped, expiresAt);
      if (delivery === undefined) continue;
      this.#unfinished += 1;
      deliveries.push(delivery.then(() => this.#finished(listener)));
    }
    if (!requestEnds || deliveries.length === 0) return;
    const bound = this.#bound(Promise.all(deliveries), DELIVERY_WINDOW_MS + HAND_OVER_MS);
    try {
      runtime.waitUntil?.(bound);
    } catch {
      // The event is queued already, so the caller must not change course.
    }
  }

  /**
   * Waits until every delivery is finished, for at most `drainTimeoutMs`.
   * `AuthPlugin` runs this in `onStopping`, while requests are still served,
   * and once more in `onShutdown`, after the last request and before storage
   * closes.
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

  #queueOf(listener: AuthEventListener): ListenerQueue {
    let queue = this.#queues.get(listener);
    if (queue === undefined) {
      queue = new ListenerQueue(listener, {
        runtime: this.#runtime,
        maxPending: this.#options.maxPending,
        listenerTimeoutMs: this.#options.listenerTimeoutMs,
        warn: this.#warn,
      });
      this.#queues.set(listener, queue);
    }
    return queue;
  }

  /** Forgets the queue of a listener that left, once it has nothing to do. */
  #release(listener: AuthEventListener): void {
    if (this.#subscriptions.some((subscription) => subscription.listener === listener)) return;
    if (this.#queues.get(listener)?.idle === true) this.#queues.delete(listener);
  }

  #finished(listener: AuthEventListener): void {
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
}
