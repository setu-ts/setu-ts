/**
 * In-memory event bus implementation.
 *
 * @module
 */
import type { EventHandler, IDomainEvent, IEventBus, ILogger } from '@setu-ts/common';
import { observeCallback, optionChecks, serializeError } from '@setu-ts/common';
import type { EventsPluginOptions, EventDispatchOptions } from '../interfaces/index.ts';
import type { EventObservationCollector } from '../diagnostics/event-observations.ts';

const checks = optionChecks('events-plugin');

/**
 * Captures dispatch settings and keeps the caller's receiver for its error handler.
 * @internal
 * @since 0.15.0
 */
export function readEventDispatch(
  options: Pick<EventsPluginOptions, 'async' | 'errorHandler'> | undefined,
): { async: boolean; errorHandler: EventsPluginOptions['errorHandler'] } {
  return {
    async: checks.boolean('async', options?.async) ?? false,
    errorHandler: checks.func('errorHandler', options?.errorHandler)?.bind(options),
  };
}

/**
 * The per-bus observation attachment (M98j). The plugin attaches its
 * collector here during registration through the helper below; the bus's hot
 * path checks for an attachment before reading clocks or resolving aliases,
 * so an unobserved bus performs exactly one `WeakMap.get` per publish and
 * dispatch is otherwise untouched.
 *
 * @internal
 */
const OBSERVERS = new WeakMap<InMemoryEventBus, EventObservationCollector>();

/**
 * Attaches (or detaches, with `null`) the observation collector for one bus
 * instance. Internal — never a barrel export. A bus an application constructs
 * itself has no collector and is never observed.
 *
 * @param bus - The bus to attach to
 * @param collector - The collector, or `null` to detach
 * @internal
 */
export function attachEventObserver(
  bus: InMemoryEventBus,
  collector: EventObservationCollector | null,
): void {
  if (collector === null) {
    OBSERVERS.delete(bus);
  } else {
    OBSERVERS.set(bus, collector);
  }
}

/**
 * One subscription in the bus's per-type array. Internal (not a barrel export):
 * an unsubscribe closure carries its own entry identity and filters by it, so
 * an unsubscribe kept from before `clear()` can never remove a later
 * registration. Arrays are never mutated — every write replaces the array.
 *
 * @internal
 */
interface Subscription {
  readonly handler: EventHandler;
}

const ignore = (): void => {};

/**
 * In-memory publish/subscribe event bus.
 *
 * Implements `IEventBus`. Dispatch policy (`async`/`errorHandler`) is
 * configured at construction. Handler errors are isolated through
 * `errorHandler` and never cause `publish` to reject.
 *
 * A publish is delivered to exactly the subscriptions that existed when
 * `publish` was called. Subscribing or unsubscribing during a dispatch (by
 * any handler, any number of times) takes effect from the next publish.
 * Each unsubscribe function removes only its own subscription, and only once.
 *
 * M98j: when the plugin attached an observation collector, publish entry and
 * each existing handler await are instrumented WITHOUT changing dispatch —
 * no extra subscription, no reordering, no second handler evaluation.
 *
 * @since 0.1.0
 */
export class InMemoryEventBus implements IEventBus {
  private readonly handlers: Map<string, readonly Subscription[]>;
  private readonly async: boolean;
  private readonly errorHandler: (error: unknown, event: IDomainEvent) => void;
  private readonly pending: Set<Promise<void>>;

  /**
   * @param options - Dispatch configuration
   * @param logger - Optional logger for failures in the error handler
   * @throws {TypeError} When an option has the wrong type
   */
  constructor(options: EventDispatchOptions, logger?: Pick<ILogger, 'error'>) {
    const dispatch = readEventDispatch(checks.required.object('options', options));
    const errorHandler = dispatch.errorHandler;
    this.handlers = new Map();
    this.async = dispatch.async;
    this.errorHandler = (error, event) => {
      if (errorHandler === undefined) return;
      observeCallback(
        () => {
          const result: unknown = errorHandler(error, event);
          // `publish` does not wait for it; a stop does.
          if (typeof (result as PromiseLike<unknown> | undefined)?.then !== 'function') return;
          // One promise: a query builder runs again at each `then`.
          const work = Promise.resolve(result);
          this.#track(work.then(ignore, ignore));
          return work;
        },
        (failure) => logger?.error('Event errorHandler failed', { error: serializeError(failure) }),
      );
    };
    this.pending = new Set();
  }

  /** Counts work nobody awaits, for {@linkcode InMemoryEventBus.whenIdle}. */
  #track(work: Promise<void>): void {
    const tracked = work.then(() => {
      this.pending.delete(tracked);
    });
    this.pending.add(tracked);
  }

  /**
   * Publishes an event to every subscriber of its type.
   *
   * @typeParam T - The event payload type
   * @param event - The event to publish
   */
  async publish<T>(event: IDomainEvent<T>): Promise<void> {
    // `type` is read ONCE: dispatch and observation use the same value, so an
    // accessor-typed event runs its getter exactly as often as unobserved and
    // cannot be counted under an alias other than the one it dispatched to.
    const type = event.type;
    const subscriptions = this.handlers.get(type) ?? [];
    const observer = OBSERVERS.get(this);
    const alias = observer?.aliasFor(type);

    if (observer !== undefined && alias !== undefined) {
      // A no-subscriber publication is still a publication: observed as
      // succeeded with `noSubscribers`, then the unchanged early return.
      if (subscriptions.length === 0) {
        // One clock read: the settlement reuses the start reading.
        const startedAt = observer.begin(alias, 'publish');
        observer.end(alias, 'publish', startedAt, true, true, startedAt?.at ?? null);
        return;
      }
      await this.#dispatchObserved(observer, alias, event, subscriptions);
      return;
    }

    if (subscriptions.length === 0) return;

    const dispatch = async () => {
      for (const { handler } of subscriptions) {
        try {
          await handler(event);
        } catch (err) {
          this.errorHandler(err, event);
        }
      }
    };

    if (this.async) {
      const p = dispatch().then(() => {
        this.pending.delete(p);
      });
      this.pending.add(p);
      return;
    }

    await dispatch();
  }

  /**
   * The observed dispatch: instruments publish entry and each EXISTING
   * handler await. Handler failures count on the handler record and the
   * thrown value reaches `errorHandler` before dispatch continues.
   * Async publication resolves before the handlers settle, exactly as the
   * unobserved bus; its publish record settles when the dispatch settles.
   *
   * @param observer - The attached collector
   * @param alias - The already-approved alias for this event type
   * @param event - The event being dispatched
   * @param subscriptions - The subscriptions that existed when publish was called
   */
  async #dispatchObserved(
    observer: EventObservationCollector,
    alias: string,
    event: IDomainEvent,
    subscriptions: readonly Subscription[],
  ): Promise<void> {
    // Every collector call below is non-throwing by contract (a failing
    // clock latches `collection-failed` inside the collector), so no
    // observation can change a result, reject a publish, or reach the
    // application's errorHandler.
    // One clock read per boundary edge: each handler starts at the reading
    // the previous boundary settled at, and the publish settles at the last
    // handler's settlement — 1 + subscriptions reads per publication.
    const publishStartedAt = observer.begin(alias, 'publish');
    let last: number | null = publishStartedAt?.at ?? null;
    const dispatch = async () => {
      for (const { handler } of subscriptions) {
        const handlerStartedAt = observer.begin(alias, 'handler', last);
        let failed = false;
        let error: unknown;
        try {
          await handler(event);
        } catch (err) {
          failed = true;
          error = err;
        }
        last = observer.end(alias, 'handler', handlerStartedAt, !failed);
        if (failed) {
          this.errorHandler(error, event);
        }
      }
    };

    if (this.async) {
      const p = dispatch().then(() => {
        this.pending.delete(p);
        observer.end(alias, 'publish', publishStartedAt, true, false, last);
      });
      this.pending.add(p);
      return;
    }

    await dispatch();
    observer.end(alias, 'publish', publishStartedAt, true, false, last);
  }

  /**
   * Publishes multiple events, each to its own subscribers.
   *
   * @param events - The events to publish, in array order
   */
  async publishBatch(events: IDomainEvent[]): Promise<void> {
    for (const event of events) {
      await this.publish(event);
    }
  }

  /**
   * Subscribes to an event type.
   *
   * A publish is delivered to exactly the subscriptions that existed when it
   * was called. Subscribing or unsubscribing during a dispatch (by any
   * handler, any number of times) takes effect from the next publish.
   *
   * @typeParam T - The event payload type
   * @param type - Event type name
   * @param handler - Invoked for each published event of the type
   * @returns Call to remove the subscription — removes only this subscription, and does nothing after the first call
   */
  subscribe<T>(type: string, handler: EventHandler<T>): () => void {
    const eventType = checks.required.text('type', type);
    const callback = checks.required.func('handler', handler);
    // Every subscription gets a fresh entry object, so an unsubscribe closure
    // filters by identity: calling the same unsubscribe twice, or calling a
    // kept unsubscribe after clear(), can never touch a later registration.
    const entry: Subscription = { handler: callback as EventHandler };
    const existing = this.handlers.get(eventType) ?? [];
    this.handlers.set(eventType, [...existing, entry]);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      // Read the CURRENT array: a later publish may have captured the old
      // one, and this must not resurrect or replace it.
      const current = this.handlers.get(eventType);
      if (current === undefined) return;
      if (!current.includes(entry)) return;
      this.handlers.set(
        eventType,
        current.filter((s) => s !== entry),
      );
    };
  }

  /**
   * Removes all subscriptions.
   *
   * Internal method for lifecycle cleanup (NOT on `IEventBus`).
   */
  clear(): void {
    this.handlers.clear();
  }

  /**
   * Resolves once no fire-and-forget handler or asynchronous `errorHandler` runs, including the ones started
   * by events that running handlers publish meanwhile.
   *
   * Internal (concrete class only, NOT on `IEventBus`): the plugin waits for it
   * at shutdown.
   */
  async whenIdle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending);
  }

  /**
   * How many published events still run their fire-and-forget handlers, and how
   * many `errorHandler` calls are not finished.
   *
   * Internal (concrete class only, NOT on `IEventBus`).
   */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Returns the count of subscribed event types (for health reporting).
   */
  get subscriptionCount(): number {
    return this.handlers.size;
  }
}
