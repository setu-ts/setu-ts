/**
 * Multi-channel notification contract, fulfilled by the NotificationPlugin
 * under `CAPABILITIES.NOTIFICATION`.
 *
 * @module
 */
import type { SerializedError } from '../errors/serialize-error.ts';
import type { JsonValue } from '../types.ts';

/**
 * A notification dispatched across one or more channels.
 *
 * @since 0.1.0
 */
export interface NotificationMessage {
  /** Channel names to dispatch on (e.g. `['email', 'sms']`). */
  readonly channels: readonly string[];
  /** Recipient addresses keyed by channel (e.g. `{ email: '…', phone: '…' }`). */
  readonly to: Readonly<Record<string, string>>;
  /**
   * Sender per channel. Only the email channel reads one: `email` replaces the
   * mailer's default sender for this notification. It is exactly one address,
   * with or without a display name.
   *
   * @since 0.15.0
   */
  readonly from?: { readonly email?: string };
  /**
   * Subject or title. The email channel sends it as the subject (without one,
   * `(no subject)`), push as the title, Slack in bold above the body, and the
   * store keeps it. The sms channel does not send it: an SMS has no subject, and
   * a longer text can cost another segment.
   */
  readonly subject?: string;
  /** Notification body. */
  readonly body: string;
  /**
   * Channel-specific extras.
   *
   * The email, sms, push and slack channels accept these but do not read
   * them. The store channel keeps them as `StoredNotification.data` when they
   * are JSON. No other channel can be registered.
   */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * The settled outcome of dispatching a notification on a single channel.
 *
 * One element is returned per requested channel, in request order, by
 * {@linkcode INotifier.sendSettled}. A channel that failed reports `ok: false`
 * with the serialized error rather than throwing, so a caller can retry one
 * channel without re-sending the ones that succeeded.
 *
 * @since 0.1.0
 */
export type ChannelSendResult =
  | { readonly channel: string; readonly ok: true }
  | { readonly channel: string; readonly ok: false; readonly error: SerializedError };

/**
 * One notification kept by an {@linkcode INotificationStore}.
 *
 * @since 0.14.0
 */
export interface StoredNotification {
  /** Store-assigned id. */
  readonly id: string;
  /** Opaque recipient key, from `NotificationMessage.to.user`. */
  readonly recipient: string;
  /** Subject, when the notification had one. */
  readonly subject?: string;
  /** Notification body. */
  readonly body: string;
  /** The notification's JSON `metadata`, when it had any. */
  readonly data?: Readonly<Record<string, JsonValue>>;
  /** When the notification was stored. */
  readonly createdAt: Date;
  /** When the recipient marked it read; absent while unread. */
  readonly readAt?: Date;
}

/**
 * Options for {@linkcode INotificationInbox.list}.
 *
 * @since 0.14.0
 */
export interface NotificationListOptions {
  /** Only unread notifications. */
  readonly unreadOnly?: boolean;
  /** Page size, a whole number from 1 to 100 (default 20). */
  readonly limit?: number;
  /** `nextCursor` from the previous page for the same recipient. */
  readonly cursor?: string;
}

/**
 * One page of {@linkcode INotificationInbox.list}, newest first.
 *
 * @since 0.14.0
 */
export interface NotificationPage {
  /** The notifications on this page. */
  readonly items: readonly StoredNotification[];
  /** Cursor for the next page; absent on the last page. */
  readonly nextCursor?: string;
}

/**
 * Storage port behind the notification store channel and the inbox. Every
 * method is scoped by `recipient`: an id that belongs to another recipient is
 * ignored, never read, changed or removed.
 *
 * `@setu-ts/notification-plugin` ships `MemoryNotificationStore`; a database
 * store implements the same port.
 *
 * @since 0.14.0
 */
export interface INotificationStore {
  /**
   * Stores a notification.
   *
   * @param notification - Everything but the id, creation time and read time
   * @returns The stored notification
   */
  insert(notification: {
    readonly recipient: string;
    readonly subject?: string;
    readonly body: string;
    readonly data?: Readonly<Record<string, JsonValue>>;
  }): Promise<StoredNotification>;
  /**
   * Lists a recipient's notifications, newest first.
   *
   * @throws {RangeError} When `limit` is out of range or `cursor` was not
   *   issued for this recipient
   */
  list(recipient: string, options?: NotificationListOptions): Promise<NotificationPage>;
  /** Counts a recipient's unread notifications. */
  countUnread(recipient: string): Promise<number>;
  /**
   * Marks the recipient's notifications with these ids read.
   *
   * @returns How many changed
   */
  markRead(recipient: string, ids: readonly string[]): Promise<number>;
  /**
   * Marks every one of the recipient's notifications read.
   *
   * @returns How many changed
   */
  markAllRead(recipient: string): Promise<number>;
  /**
   * Deletes the recipient's notifications with these ids.
   *
   * @returns How many were deleted
   */
  delete(recipient: string, ids: readonly string[]): Promise<number>;
}

/**
 * The read side of stored notifications, registered under
 * `CAPABILITIES.NOTIFICATION_INBOX`. It has the store's methods minus
 * `insert`. Pass a `recipient` taken from the authenticated principal — never
 * from request input — and include the tenant id in it in a multi-tenant app.
 *
 * @example
 * ```typescript
 * const inbox = ctx.services.get(CAPABILITIES.NOTIFICATION_INBOX);
 * const page = await inbox.list(principal.id, { unreadOnly: true });
 * ```
 * @since 0.14.0
 */
export type INotificationInbox = Omit<INotificationStore, 'insert'>;

/**
 * Multi-channel notification dispatcher.
 *
 * @example
 * ```typescript
 * const notifier = ctx.services.get<INotifier>(CAPABILITIES.NOTIFICATION);
 * await notifier.send({
 *   channels: ['email', 'sms'],
 *   to: { email: user.email, phone: user.phone },
 *   subject: 'Order shipped',
 *   body: 'Your order is on its way.',
 * });
 * ```
 * @since 0.1.0
 */
export interface INotifier {
  /**
   * Dispatches a notification on every requested channel.
   *
   * Every requested channel name is checked against the configured channels
   * before any channel is called: an unknown name rejects with an `Error`
   * naming the unknown and configured channels, and nothing is sent.
   *
   * @param notification - The notification to send
   * @throws {Error} If a requested channel is not configured
   * @throws {AggregateError} If one or more channels fail. The plugin's
   *   notifier lets an uncaught one answer `503` when every channel failed with
   *   `BackendUnavailableError`, `504` when only outages failed but the
   *   notification may have gone out, and otherwise a masked `500`
   */
  send(notification: NotificationMessage): Promise<void>;
  /**
   * Dispatches a notification on every requested channel and reports the
   * settled outcome of each, without throwing.
   *
   * Unlike {@linkcode INotifier.send} — which refuses an unknown channel
   * before sending anything — this reports an unknown channel name as
   * `ok: false` and sends on the known ones, so a caller (typically one
   * behind a retrying queue) can retry the failing channel alone instead of
   * re-sending the whole notification.
   *
   * Optional on the contract so existing implementors are not broken; resolve
   * it with `?.` and fall back to {@linkcode INotifier.send} when absent.
   *
   * @param notification - The notification to send
   * @returns One non-throwing result per requested channel, in request order
   * @since 0.1.0
   */
  sendSettled?(notification: NotificationMessage): Promise<readonly ChannelSendResult[]>;
}
