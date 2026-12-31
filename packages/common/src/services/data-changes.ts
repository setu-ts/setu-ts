/**
 * Data-change hooks — the subscription seam a plugin that may not import
 * `@setu-ts/database-plugin` uses to see every repository write to an entity
 * it subscribed to, INSIDE the write's own transaction.
 *
 * A listener failure rolls the write back, and a listener's own write — made
 * through the event's {@linkcode DataChangeEvent.scope} — commits or rolls
 * back with it, so "no change without its side effect" holds on every
 * backend the database plugin serves. The audit plugin is the intended
 * consumer; the port lives in `common` because the implementing package must
 * name it without importing the plugin that consumes it (AI_GUIDELINES §2.2).
 *
 * Writes that bypass the repository layer — `query()`, the typed Drizzle
 * seam — are not seen.
 *
 * @module
 * @since 0.14.0
 */

import type { EntityKey } from './database.ts';
import type { IOutboxWriteScope } from './outbox.ts';

/**
 * One repository write to a subscribed entity, delivered after the write
 * returned and inside the write's own transaction.
 *
 * @since 0.14.0
 */
export interface DataChangeEvent {
  /** The entity the write targeted. */
  readonly entity: string;
  /** What the write did: `update` covers `update` AND `updateWhere`. */
  readonly operation: 'create' | 'update' | 'delete';
  /**
   * The row's key. On `create`: the created row's `id` field when it is a
   * string or number, else absent. On every other operation: the key the
   * write was called with.
   */
  readonly id?: EntityKey;
  /**
   * The row as stored before the write; present only when a subscriber for
   * this entity asked for `before`, and never on `create`.
   */
  readonly before?: Readonly<Record<string, unknown>> | null;
  /** The row the write returned; absent on `delete`. */
  readonly after?: Readonly<Record<string, unknown>>;
  /**
   * The write's transaction. Writes made through it are NOT reported to any
   * listener — the recursion guard: a listener that writes to a watched
   * entity through this scope is not called again for that write.
   */
  readonly scope: IOutboxWriteScope;
}

/**
 * What a subscriber wants to see: the entities to watch, and whether each
 * event carries the row as stored before the write.
 *
 * @since 0.14.0
 */
export interface DataChangeSubscription {
  /** The entities to watch; at least one, each a non-empty string. */
  readonly entities: readonly string[];
  /** Read and carry the prior row (`before`) for non-`create` events. */
  readonly before?: boolean;
}

/**
 * The data-change source `@setu-ts/database-plugin` registers under
 * `CAPABILITIES.DATA_CHANGES`.
 *
 * @since 0.14.0
 */
export interface IDataChangeSource {
  /**
   * Whether the database has this entity (optional).
   *
   * @param entity - The name as passed to `getRepository()`
   * @returns `undefined` when the database has no list of its entities
   * @since 0.15.0
   */
  hasEntity?(entity: string): boolean | undefined;
  /**
   * Subscribes `listener` to writes on `options.entities`. Listeners run in
   * subscription order, one at a time, inside the write's own transaction;
   * the first rejection propagates unchanged and later listeners do not run.
   *
   * @param options - The entities to watch and whether to carry `before`
   * @param listener - Called after each watched entity's write returned
   * @returns A function that unsubscribes; calling it twice is a no-op
   * @throws {TypeError} When `entities` is not an array, is empty, or holds a
   *   non-string or empty string — thrown before anything is registered
   * @since 0.14.0
   */
  subscribe(
    options: DataChangeSubscription,
    listener: (event: DataChangeEvent) => Promise<void>,
  ): () => void;
}
