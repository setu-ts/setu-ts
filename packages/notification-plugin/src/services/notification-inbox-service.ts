/**
 * `NotificationInboxService` — the `INotificationInbox` the plugin registers
 * under `CAPABILITIES.NOTIFICATION_INBOX` when a store channel is configured.
 *
 * @module
 */

import type {
  INotificationInbox,
  INotificationStore,
  NotificationListOptions,
  NotificationPage,
} from '@setu-ts/common';
import { checks } from '../option-checks.ts';
import { resolveListLimit } from '../stores/list-limit.ts';
import { idsRefusal, recipientRefusal } from '../stores/recipient.ts';

/**
 * The read side of the store channel's {@linkcode INotificationStore}: every
 * store method except `insert`, each forwarded with the same `recipient`.
 *
 * Pass a `recipient` taken from the authenticated principal, never from
 * request input, and include the tenant id in it in a multi-tenant app. The
 * store ignores an id that belongs to another recipient.
 *
 * Every method refuses a `recipient` that is not a non-empty string with a
 * `TypeError`, `markRead` and `delete` refuse `ids` that are not a list of
 * strings with a `TypeError`, and `list` refuses a `limit` that is not a
 * whole number from 1 to 100 with a `RangeError`, before the store is
 * called, whatever store is configured.
 *
 * @example
 * ```typescript
 * const inbox = ctx.services.get(CAPABILITIES.NOTIFICATION_INBOX);
 * const unread = await inbox.countUnread(principal.id);
 * ```
 * @since 0.14.1
 */
export class NotificationInboxService implements INotificationInbox {
  readonly #store: INotificationStore;

  /**
   * Creates the inbox over a store.
   *
   * @param store - The store the store channel writes to
   * @since 0.14.0
   */
  constructor(store: INotificationStore) {
    this.#store = store;
  }

  /**
   * Lists the recipient's notifications, newest first.
   *
   * @param recipient - Whose notifications
   * @param options - `unreadOnly`, `limit` (1–100, default 20) and `cursor`;
   *   absent or `null` means none
   * @returns One page, with `nextCursor` when more follow
   * @throws {TypeError} When `recipient` is not a non-empty string, or
   *   `unreadOnly` is not a boolean (the promise rejects)
   * @throws {RangeError} When `limit` is out of range, or the store refuses
   *   the `cursor` (the promise rejects)
   * @since 0.14.0
   */
  async list(
    recipient: string,
    options?: NotificationListOptions | null,
  ): Promise<NotificationPage> {
    const refusal = recipientRefusal(recipient, 'NotificationInboxService.list');
    if (refusal !== undefined) throw refusal;
    // A JavaScript caller's `null` means "no options"; the store gets `undefined`.
    const resolved = options ?? undefined;
    checks.boolean('unreadOnly', resolved?.unreadOnly);
    resolveListLimit(resolved?.limit);
    return await this.#store.list(recipient, resolved);
  }

  /**
   * Counts the recipient's unread notifications.
   *
   * @param recipient - Whose notifications
   * @returns The unread count
   * @throws {TypeError} When `recipient` is not a non-empty string (the
   *   promise rejects)
   * @since 0.14.0
   */
  countUnread(recipient: string): Promise<number> {
    const refusal = recipientRefusal(recipient, 'NotificationInboxService.countUnread');
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.#store.countUnread(recipient);
  }

  /**
   * Marks the recipient's notifications with these ids read.
   *
   * @param recipient - Whose notifications
   * @param ids - The notification ids
   * @returns How many changed
   * @throws {TypeError} When `recipient` is not a non-empty string, or `ids`
   *   is not a list of strings (the promise rejects)
   * @since 0.14.0
   */
  markRead(recipient: string, ids: readonly string[]): Promise<number> {
    const refusal = recipientRefusal(recipient, 'NotificationInboxService.markRead');
    if (refusal !== undefined) return Promise.reject(refusal);
    const idsRefusalError = idsRefusal(ids, 'NotificationInboxService.markRead');
    if (idsRefusalError !== undefined) return Promise.reject(idsRefusalError);
    return this.#store.markRead(recipient, ids);
  }

  /**
   * Marks every one of the recipient's notifications read.
   *
   * @param recipient - Whose notifications
   * @returns How many changed
   * @throws {TypeError} When `recipient` is not a non-empty string (the
   *   promise rejects)
   * @since 0.14.0
   */
  markAllRead(recipient: string): Promise<number> {
    const refusal = recipientRefusal(recipient, 'NotificationInboxService.markAllRead');
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.#store.markAllRead(recipient);
  }

  /**
   * Deletes the recipient's notifications with these ids.
   *
   * @param recipient - Whose notifications
   * @param ids - The notification ids
   * @returns How many were deleted
   * @throws {TypeError} When `recipient` is not a non-empty string, or `ids`
   *   is not a list of strings (the promise rejects)
   * @since 0.14.0
   */
  delete(recipient: string, ids: readonly string[]): Promise<number> {
    const refusal = recipientRefusal(recipient, 'NotificationInboxService.delete');
    if (refusal !== undefined) return Promise.reject(refusal);
    const idsRefusalError = idsRefusal(ids, 'NotificationInboxService.delete');
    if (idsRefusalError !== undefined) return Promise.reject(idsRefusalError);
    return this.#store.delete(recipient, ids);
  }
}
