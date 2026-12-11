/**
 * DataChangeHooks — the `IDataChangeSource` the DatabasePlugin registers
 * under `CAPABILITIES.DATA_CHANGES` (M148).
 *
 * Subscriptions are kept in insertion order. {@linkcode DataChangeHooks.emit}
 * calls every listener whose subscription lists the event's entity, in that
 * order, one at a time: the first rejection propagates unchanged and later
 * listeners do not run. A subscription added or removed during an emit does
 * not change that emit's listener list — the list is snapshotted first.
 *
 * Internal — not exported from the package barrel: the plugin is the one
 * consumer, and a subscriber reaches it through the `common` contract.
 *
 * @module
 * @since 0.14.0
 */
import type { DataChangeEvent, DataChangeSubscription, IDataChangeSource } from '@setu-ts/common';

/**
 * One live subscription, normalized at subscribe time: the entity list
 * copied (a caller mutating its array later cannot rewrite a live
 * subscription) and `before` resolved to a plain boolean.
 *
 * @internal
 * @since 0.14.0
 */
interface Subscription {
  /** The entities this subscription lists. */
  readonly entities: readonly string[];
  /** Whether this subscription asked for the prior row. */
  readonly before: boolean;
  /** The listener called for each matching event. */
  readonly listener: (event: DataChangeEvent) => Promise<void>;
}

/**
 * The subscription registry behind `CAPABILITIES.DATA_CHANGES`.
 *
 * @since 0.14.0
 */
export class DataChangeHooks implements IDataChangeSource {
  /** Live subscriptions, in insertion order. */
  private readonly _subscriptions: Subscription[] = [];

  /** @inheritdoc */
  subscribe(
    options: DataChangeSubscription,
    listener: (event: DataChangeEvent) => Promise<void>,
  ): () => void {
    // Every refusal happens BEFORE anything is registered: a rejected
    // subscription leaves the registry exactly as it was.
    // A string `entities` is refused, not iterated: iterating it would read
    // the name as a list of its CHARACTERS ('Widget' subscribing to 'W',
    // 'i', 'd', …) — a JavaScript caller's mistake that would otherwise
    // register silently.
    if (!Array.isArray(options.entities)) {
      throw new TypeError('subscribe: entities must be an array of entity names');
    }
    if (options.entities.length === 0) {
      throw new TypeError('DataChangeHooks.subscribe: entities must list at least one entity.');
    }
    for (const entity of options.entities) {
      if (typeof entity !== 'string' || entity === '') {
        throw new TypeError('DataChangeHooks.subscribe: every entity must be a non-empty string.');
      }
    }
    const subscription: Subscription = {
      entities: [...options.entities],
      before: options.before === true,
      listener,
    };
    this._subscriptions.push(subscription);
    let active = true;
    return (): void => {
      // Calling the returned function twice is a no-op: the flag, not the
      // list, decides — a second call never removes a different subscription.
      if (!active) return;
      active = false;
      this._subscriptions.splice(this._subscriptions.indexOf(subscription), 1);
    };
  }

  /**
   * Whether some live subscription lists `entity`.
   *
   * @param entity - The entity name
   * @returns `true` when at least one live subscription lists it
   * @since 0.14.0
   */
  watches(entity: string): boolean {
    return this._subscriptions.some((subscription) => subscription.entities.includes(entity));
  }

  /**
   * Whether some live subscription listing `entity` asked for `before`.
   *
   * @param entity - The entity name
   * @returns `true` when at least one live subscription listing it has
   *   `before: true`
   * @since 0.14.0
   */
  wantsBefore(entity: string): boolean {
    return this._subscriptions.some(
      (subscription) => subscription.entities.includes(entity) && subscription.before,
    );
  }

  /**
   * Delivers `event` to every listener whose subscription lists its entity,
   * in subscription order, one at a time.
   *
   * The first rejection propagates unchanged and later listeners do not run;
   * a listener that throws synchronously is treated as a rejection. The
   * listener list is snapshotted, so a subscription added or removed during
   * this emit does not change this emit's list.
   *
   * @param event - The write's event
   * @returns A promise that settles when every delivered listener settled,
   *   or rejects with the first rejection unchanged
   * @since 0.14.0
   */
  async emit(event: DataChangeEvent): Promise<void> {
    const snapshot = [...this._subscriptions];
    for (const subscription of snapshot) {
      if (!subscription.entities.includes(event.entity)) continue;
      // A synchronous throw from the listener surfaces here as a rejection of
      // this method (an `async` function turns it into one), stopping the
      // loop exactly like a rejected promise does.
      await subscription.listener(event);
    }
  }
}
