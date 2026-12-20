/**
 * The store slot the store channel and the inbox share, filled at
 * registration (an instance) or in `onInit` (a `RegistryFactory`).
 *
 * @module
 */

import type {
  INotificationStore,
  JsonValue,
  NotificationListOptions,
  NotificationPage,
  StoredNotification,
} from '@setu-ts/common';

/**
 * Raised by an inbox call, or a store channel delivery, made before the
 * plugin's `onInit` resolved its `RegistryFactory` store. `send` wraps the
 * delivery's refusal as the `cause` of its `AggregateError` member.
 *
 * @since 0.14.0
 */
export class NotificationStoreNotReadyError extends Error {
  /**
   * Creates the error.
   *
   * @since 0.14.0
   */
  constructor() {
    super(
      'The notification store is not resolved yet: a RegistryFactory store is resolved in onInit, so send to the store channel or read the inbox after start()',
    );
    this.name = 'NotificationStoreNotReadyError';
  }
}

/**
 * An {@linkcode INotificationStore} that forwards to the store `activate`
 * supplies, and rejects every call with {@linkcode NotificationStoreNotReadyError}
 * until then. Internal: not exported from the package.
 *
 * @since 0.14.0
 */
export class DeferredNotificationStore implements INotificationStore {
  #store: INotificationStore | undefined;

  /**
   * Supplies the store every later call forwards to.
   *
   * @param store - The resolved store
   */
  activate(store: INotificationStore): void {
    this.#store = store;
  }

  /** @inheritdoc */
  insert(notification: {
    readonly recipient: string;
    readonly subject?: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, JsonValue>>;
  }): Promise<StoredNotification> {
    return this.#run((store) => store.insert(notification));
  }

  /** @inheritdoc */
  list(recipient: string, options?: NotificationListOptions): Promise<NotificationPage> {
    return this.#run((store) => store.list(recipient, options));
  }

  /** @inheritdoc */
  countUnread(recipient: string): Promise<number> {
    return this.#run((store) => store.countUnread(recipient));
  }

  /** @inheritdoc */
  markRead(recipient: string, ids: readonly string[]): Promise<number> {
    return this.#run((store) => store.markRead(recipient, ids));
  }

  /** @inheritdoc */
  markAllRead(recipient: string): Promise<number> {
    return this.#run((store) => store.markAllRead(recipient));
  }

  /** @inheritdoc */
  delete(recipient: string, ids: readonly string[]): Promise<number> {
    return this.#run((store) => store.delete(recipient, ids));
  }

  /**
   * Runs `call` on the active store, or rejects when none is active yet.
   *
   * @param call - The forwarded call
   * @returns The call's result
   */
  async #run<T>(call: (store: INotificationStore) => Promise<T>): Promise<T> {
    const store = this.#store;
    if (store === undefined) throw new NotificationStoreNotReadyError();
    return await call(store);
  }
}
