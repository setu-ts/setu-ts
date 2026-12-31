/**
 * DataChangeHooks — the `IDataChangeSource` the DatabasePlugin registers
 * under `CAPABILITIES.DATA_CHANGES`.
 *
 * Subscriptions are kept in insertion order. {@linkcode DataChangeHooks.emit}
 * calls every listener whose subscription covers the event's entity under the
 * writing service's key, in that
 * order, one at a time: the first rejection propagates unchanged and later
 * listeners do not run. A subscription added or removed during an emit does
 * not change that emit's listener list — the list is snapshotted first.
 *
 * Entities are compared through the WRITING service's adapter key, passed to
 * {@linkcode DataChangeHooks.watches}, {@linkcode DataChangeHooks.wantsBefore}
 * and {@linkcode DataChangeHooks.emit} per call: a subscription matches when
 * the key of one of its listed names equals the key of the written name, so
 * every name the adapter keys alike is covered. The key function is
 * stable per service (each `DatabaseService` holds one bound function), and
 * each subscription memoises its listed names' keys per key function in a
 * `WeakMap`, so a write does not recompute them. Two services over different
 * adapters sharing one registry — the root and a per-tenant service — each
 * match through their own key, because each writes through its own.
 *
 * Internal — not exported from the package barrel: the plugin is the one
 * consumer, and a subscriber reaches it through the `common` contract.
 *
 * @module
 * @since 0.14.0
 */
import { describeValueKind } from '@setu-ts/common';
import type {
  DataChangeEvent,
  DataChangeSubscription,
  IDatabaseAdapter,
  IDataChangeSource,
} from '@setu-ts/common';

/**
 * The adapter key function a writing service hands to
 * {@linkcode DataChangeHooks}: `entity` → the key of the table it reaches.
 * The `IDatabaseAdapter.entityKey` shape, bound to its adapter.
 *
 * @since 0.14.1
 */
export type EntityKeyOf = (entity: string) => string;

/**
 * One live subscription, normalized at subscribe time: the entity list
 * copied (a caller mutating its array later cannot rewrite a live
 * subscription), `before` resolved to a plain boolean, and the listed
 * names' keys memoised per key function — built lazily on the first write
 * a service asks with, never per write.
 *
 * @internal
 * @since 0.14.1
 */
interface Subscription {
  /** The entities this subscription lists. */
  readonly entities: readonly string[];
  /** Whether this subscription asked for the prior row. */
  readonly before: boolean;
  /** The listener called for each matching event. */
  readonly listener: (event: DataChangeEvent) => Promise<void>;
  /** The listed names' keys, memoised per key function (a service's is one stable function). */
  readonly keyed: WeakMap<EntityKeyOf, ReadonlySet<string>>;
}

/**
 * The subscription's listed names' keys under `key`, from the memo (or
 * built and stored on the first ask for that key function).
 */
function keyedEntitiesOf(subscription: Subscription, key: EntityKeyOf): ReadonlySet<string> {
  const memo = subscription.keyed.get(key);
  if (memo !== undefined) return memo;
  const built = new Set(subscription.entities.map(key));
  subscription.keyed.set(key, built);
  return built;
}

/**
 * The subscription registry behind `CAPABILITIES.DATA_CHANGES`.
 *
 * @since 0.14.1
 */
export class DataChangeHooks implements IDataChangeSource {
  /** Live subscriptions, in insertion order. */
  private readonly _subscriptions: Subscription[] = [];
  /** The adapter that answers {@linkcode DataChangeHooks.hasEntity}. */
  private _adapter: IDatabaseAdapter | undefined;

  /** Names the adapter whose entities this source reports on. */
  attach(adapter: IDatabaseAdapter): void {
    this._adapter = adapter;
  }

  /** @inheritdoc */
  hasEntity(entity: string): boolean | undefined {
    return this._adapter?.hasEntity?.(entity);
  }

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
    const entities: readonly unknown[] = options.entities;
    if (!Array.isArray(entities)) {
      throw new TypeError(
        `subscribe: entities must be an array of entity names; received ${describeValueKind(entities)}`,
      );
    }
    if (entities.length === 0) {
      throw new TypeError('DataChangeHooks.subscribe: entities must list at least one entity.');
    }
    // Each entry is read once, and the list registered is the one checked.
    const names: string[] = [];
    for (let index = 0; index < entities.length; index += 1) {
      const entity: unknown = Object.hasOwn(entities, index) ? entities[index] : undefined;
      if (typeof entity !== 'string' || entity === '') {
        throw new TypeError(
          `DataChangeHooks.subscribe: every entity must be a non-empty string; received ${describeValueKind(entity)}.`,
        );
      }
      names.push(entity);
    }
    const subscription: Subscription = {
      entities: names,
      before: options.before === true,
      listener,
      keyed: new WeakMap(),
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
   * Whether some live subscription lists `entity`, compared through the
   * writing service's key: a subscription matches when `key` maps one of its
   * listed names to the same table key it maps `entity` to.
   *
   * @param entity - The entity name being written
   * @param key - The writing service's adapter key function
   * @returns `true` when at least one live subscription lists it
   * @throws When `key` throws for a listed name or for `entity` — a refusal
   *   propagates, it is never read as "not watched"
   * @since 0.14.0
   */
  watches(entity: string, key: EntityKeyOf): boolean {
    const written = key(entity);
    return this._subscriptions.some((subscription) =>
      keyedEntitiesOf(subscription, key).has(written),
    );
  }

  /**
   * Whether some live subscription listing `entity` — under the writing
   * service's key, as {@linkcode DataChangeHooks.watches} matches — asked
   * for `before`.
   *
   * @param entity - The entity name being written
   * @param key - The writing service's adapter key function
   * @returns `true` when at least one live subscription listing it has
   *   `before: true`
   * @throws When `key` throws for a listed name or for `entity`
   * @since 0.14.0
   */
  wantsBefore(entity: string, key: EntityKeyOf): boolean {
    const written = key(entity);
    return this._subscriptions.some(
      (subscription) => keyedEntitiesOf(subscription, key).has(written) && subscription.before,
    );
  }

  /**
   * Delivers `event` to every listener whose subscription lists its entity —
   * under the writing service's key, as {@linkcode DataChangeHooks.watches}
   * matches — in subscription order, one at a time. The event keeps the
   * entity name the caller wrote; matching never rewrites it.
   *
   * The first rejection propagates unchanged and later listeners do not run;
   * a listener that throws synchronously is treated as a rejection. The
   * listener list is snapshotted, so a subscription added or removed during
   * this emit does not change this emit's list.
   *
   * @param event - The write's event
   * @param key - The writing service's adapter key function
   * @returns A promise that settles when every delivered listener settled,
   *   or rejects with the first rejection unchanged
   * @throws When `key` throws for a listed name or for the event's entity
   * @since 0.14.0
   */
  async emit(event: DataChangeEvent, key: EntityKeyOf): Promise<void> {
    const snapshot = [...this._subscriptions];
    const written = key(event.entity);
    for (const subscription of snapshot) {
      if (!keyedEntitiesOf(subscription, key).has(written)) continue;
      // A synchronous throw from the listener surfaces here as a rejection of
      // this method (an `async` function turns it into one), stopping the
      // loop exactly like a rejected promise does.
      await subscription.listener(event);
    }
  }
}
