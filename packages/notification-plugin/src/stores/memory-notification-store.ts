/**
 * `MemoryNotificationStore` — an in-process `INotificationStore`.
 *
 * @module
 */

import type {
  INotificationStore,
  IRuntimeServices,
  JsonValue,
  NotificationListOptions,
  NotificationPage,
  StoredNotification,
} from '@setu-ts/common';
import { decodeCursor, encodeCursor } from '@setu-ts/common';
import { checks } from '../option-checks.ts';
import { resolveListLimit } from './list-limit.ts';
import { idsRefusal, recipientRefusal } from './recipient.ts';

/** One kept notification, with its insertion sequence for a stable order. */
interface Entry {
  readonly id: string;
  readonly recipient: string;
  readonly subject?: string;
  readonly body: string;
  readonly data?: Readonly<Record<string, JsonValue>>;
  readonly createdAt: number;
  readonly seq: number;
  readAt?: number;
}

/** Where the previous page ended: its last item's creation time and sequence. */
interface Anchor {
  readonly createdAt: number;
  readonly seq: number;
}

/**
 * The cursor's sort fingerprint, which binds a cursor to its recipient: a
 * cursor presented for another recipient carries a different one. It holds an
 * unkeyed SHA-256 digest of the recipient rather than the recipient itself:
 * the digest does not reveal the recipient, but whoever holds a cursor from a
 * URL or a log can test a guessed recipient (a tenant id or an email) against
 * it.
 *
 * @param recipient - The recipient the cursor was issued for
 * @returns The fingerprint
 */
async function cursorBinding(recipient: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(recipient));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0'));
  return `notification-inbox:${hex.join('')}`;
}

/**
 * Newest first: a later creation time first, and among equal creation times
 * the later insertion first.
 *
 * @param a - One entry
 * @param b - The other entry
 * @returns The sort order
 */
function newestFirst(a: Anchor, b: Anchor): number {
  return b.createdAt - a.createdAt || b.seq - a.seq;
}

/**
 * Whether `entry` comes after `anchor` in newest-first order.
 *
 * @param entry - The candidate entry
 * @param anchor - The previous page's last entry
 * @returns `true` when `entry` belongs on a later page
 */
function isAfter(entry: Anchor, anchor: Anchor): boolean {
  return newestFirst(anchor, entry) < 0;
}

/**
 * An in-process {@linkcode INotificationStore}, for tests and single-process
 * applications; its contents are lost when the process exits.
 *
 * Every method is scoped by `recipient`: an id that belongs to another
 * recipient is ignored, never read, changed or deleted, and a `recipient` that
 * is not a non-empty string is refused with a `TypeError`. `list` returns
 * notifications newest first, by creation time and then by insertion order,
 * so two notifications created in the same millisecond still page exactly
 * once each. Its cursor is opaque and bound to the recipient it was issued
 * for, through an unkeyed SHA-256 digest of the recipient: the digest does not
 * reveal the recipient, but whoever holds the cursor can test a guessed
 * recipient against it. Ids come from `crypto.randomUUID()`; creation and read times from the
 * injected runtime clock. Stored `data` is a copy, and every returned
 * notification is a fresh object.
 *
 * @example
 * ```typescript
 * NotificationPlugin({
 *   channels: {
 *     inbox: {
 *       provider: 'store',
 *       store: (services) =>
 *         new MemoryNotificationStore(services.get(CAPABILITIES.RUNTIME)),
 *     },
 *   },
 * });
 * ```
 * @since 0.14.1
 */
export class MemoryNotificationStore implements INotificationStore {
  readonly #runtime: Pick<IRuntimeServices, 'now'>;
  readonly #byRecipient = new Map<string, Map<string, Entry>>();
  #seq = 0;

  /**
   * Creates an empty store.
   *
   * @param runtime - The runtime services, read for `now()` (creation and read
   *   times)
   * @since 0.14.0
   */
  constructor(runtime: Pick<IRuntimeServices, 'now'>) {
    this.#runtime = runtime;
  }

  /**
   * Stores a notification with a new id and the current time.
   *
   * @param notification - Recipient, body, and optional subject and data
   * @returns The stored notification
   * @since 0.14.0
   */
  insert(notification: {
    readonly recipient: string;
    readonly subject?: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, JsonValue>>;
  }): Promise<StoredNotification> {
    const refusal = recipientRefusal(notification.recipient, 'MemoryNotificationStore.insert');
    if (refusal !== undefined) return Promise.reject(refusal);
    const entry: Entry = {
      id: crypto.randomUUID(),
      recipient: notification.recipient,
      body: notification.body,
      createdAt: this.#runtime.now(),
      seq: this.#seq++,
      ...(notification.subject === undefined ? {} : { subject: notification.subject }),
      ...(notification.data === undefined ? {} : { data: structuredClone(notification.data) }),
    };
    let entries = this.#byRecipient.get(entry.recipient);
    if (entries === undefined) {
      entries = new Map();
      this.#byRecipient.set(entry.recipient, entries);
    }
    entries.set(entry.id, entry);
    return Promise.resolve(toStored(entry));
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
   * @throws {RangeError} When `limit` is out of range, or `cursor` is malformed
   *   or was issued for another recipient (the promise rejects)
   * @since 0.14.0
   */
  async list(
    recipient: string,
    options?: NotificationListOptions | null,
  ): Promise<NotificationPage> {
    const refusal = recipientRefusal(recipient, 'MemoryNotificationStore.list');
    if (refusal !== undefined) throw refusal;
    // `?? {}` rather than a parameter default: a JavaScript caller's `null`
    // means "no options" too.
    const { unreadOnly, limit: requested, cursor } = options ?? {};
    checks.boolean('unreadOnly', unreadOnly);
    const limit = resolveListLimit(requested);
    const binding = await cursorBinding(recipient);
    const anchor = cursor === undefined ? undefined : readCursor(cursor, binding);
    const matching = this.#entries(recipient)
      .filter((entry) => !unreadOnly || entry.readAt === undefined)
      .filter((entry) => anchor === undefined || isAfter(entry, anchor))
      .sort(newestFirst);
    const page = matching.slice(0, limit);
    return {
      items: page.map(toStored),
      ...(matching.length > limit ? { nextCursor: writeCursor(page[limit - 1]!, binding) } : {}),
    };
  }

  /**
   * Counts the recipient's unread notifications.
   *
   * @param recipient - Whose notifications
   * @returns The unread count
   * @since 0.14.0
   */
  countUnread(recipient: string): Promise<number> {
    const refusal = recipientRefusal(recipient, 'MemoryNotificationStore.countUnread');
    if (refusal !== undefined) return Promise.reject(refusal);
    return Promise.resolve(this.#entries(recipient).filter((e) => e.readAt === undefined).length);
  }

  /**
   * Marks the recipient's notifications with these ids read. An id that is
   * unknown, belongs to another recipient, or is already read changes nothing
   * and is not counted.
   *
   * @param recipient - Whose notifications
   * @param ids - The notification ids
   * @returns How many changed
   * @throws {TypeError} When `recipient` is not a non-empty string, or `ids`
   *   is not a list of strings (the promise rejects)
   * @since 0.14.0
   */
  markRead(recipient: string, ids: readonly string[]): Promise<number> {
    const refusal = recipientRefusal(recipient, 'MemoryNotificationStore.markRead');
    if (refusal !== undefined) return Promise.reject(refusal);
    const idsRefusalError = idsRefusal(ids, 'MemoryNotificationStore.markRead');
    if (idsRefusalError !== undefined) return Promise.reject(idsRefusalError);
    const entries = this.#byRecipient.get(recipient);
    const now = this.#runtime.now();
    let changed = 0;
    for (const id of ids) {
      const entry = entries?.get(id);
      if (entry !== undefined && entry.readAt === undefined) {
        entry.readAt = now;
        changed++;
      }
    }
    return Promise.resolve(changed);
  }

  /**
   * Marks every one of the recipient's unread notifications read.
   *
   * @param recipient - Whose notifications
   * @returns How many changed
   * @since 0.14.0
   */
  markAllRead(recipient: string): Promise<number> {
    const refusal = recipientRefusal(recipient, 'MemoryNotificationStore.markAllRead');
    if (refusal !== undefined) return Promise.reject(refusal);
    return this.markRead(
      recipient,
      this.#entries(recipient).map((entry) => entry.id),
    );
  }

  /**
   * Deletes the recipient's notifications with these ids. An id that is
   * unknown or belongs to another recipient deletes nothing.
   *
   * @param recipient - Whose notifications
   * @param ids - The notification ids
   * @returns How many were deleted
   * @throws {TypeError} When `recipient` is not a non-empty string, or `ids`
   *   is not a list of strings (the promise rejects)
   * @since 0.14.0
   */
  delete(recipient: string, ids: readonly string[]): Promise<number> {
    const refusal = recipientRefusal(recipient, 'MemoryNotificationStore.delete');
    if (refusal !== undefined) return Promise.reject(refusal);
    const idsRefusalError = idsRefusal(ids, 'MemoryNotificationStore.delete');
    if (idsRefusalError !== undefined) return Promise.reject(idsRefusalError);
    const entries = this.#byRecipient.get(recipient);
    let deleted = 0;
    for (const id of ids) {
      if (entries?.delete(id) === true) deleted++;
    }
    if (entries !== undefined && entries.size === 0) this.#byRecipient.delete(recipient);
    return Promise.resolve(deleted);
  }

  /**
   * The recipient's entries, in no particular order.
   *
   * @param recipient - Whose entries
   * @returns The entries
   */
  #entries(recipient: string): Entry[] {
    return Array.from(this.#byRecipient.get(recipient)?.values() ?? []);
  }
}

/**
 * Copies an entry out as a `StoredNotification`, so a caller cannot change the
 * store through what it returned.
 *
 * @param entry - The kept entry
 * @returns A fresh notification
 */
function toStored(entry: Entry): StoredNotification {
  return {
    id: entry.id,
    recipient: entry.recipient,
    body: entry.body,
    createdAt: new Date(entry.createdAt),
    ...(entry.subject === undefined ? {} : { subject: entry.subject }),
    ...(entry.data === undefined ? {} : { data: structuredClone(entry.data) }),
    ...(entry.readAt === undefined ? {} : { readAt: new Date(entry.readAt) }),
  };
}

/**
 * Encodes where a page ended as an opaque cursor bound to the recipient.
 *
 * @param last - The page's last entry
 * @param binding - The recipient's {@linkcode cursorBinding}
 * @returns The cursor
 */
function writeCursor(last: Anchor, binding: string): string {
  return encodeCursor({
    orderedValues: [last.createdAt, last.seq],
    keyValues: [],
    sortFingerprint: binding,
  });
}

/**
 * Decodes a cursor issued by {@linkcode writeCursor} for this recipient.
 *
 * @param cursor - The cursor the caller passed
 * @param binding - The listed recipient's {@linkcode cursorBinding}
 * @returns Where the previous page ended
 * @throws {RangeError} When the cursor is malformed or bound to another
 *   recipient
 */
function readCursor(cursor: string, binding: string): Anchor {
  const payload = decodeCursor(cursor);
  if (payload === null) {
    throw new RangeError('Notification list cursor is malformed');
  }
  if (payload.sortFingerprint !== binding) {
    throw new RangeError('Notification list cursor was not issued for this recipient');
  }
  const [createdAt, seq] = payload.orderedValues;
  if (
    payload.orderedValues.length !== 2 ||
    typeof createdAt !== 'number' ||
    typeof seq !== 'number'
  ) {
    throw new RangeError('Notification list cursor is malformed');
  }
  return { createdAt, seq };
}
