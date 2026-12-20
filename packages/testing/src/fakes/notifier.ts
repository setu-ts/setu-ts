import type { ChannelSendResult, INotifier, NotificationMessage } from '@setu-ts/common';
import { assertRecorded } from './assert-recorded.ts';

/** An in-memory notifier with a recording and assertions. */
export interface FakeNotifier extends INotifier {
  /** Notifications from both send methods in call order. */
  readonly sent: readonly NotificationMessage[];
  /** Records the notification and returns one `{ channel, ok: true }` per requested channel, in request order, including duplicates. */
  sendSettled(notification: NotificationMessage): Promise<readonly ChannelSendResult[]>;
  /** Asserts at least one match, or exactly `times` matches when supplied. */
  assertSent(predicate?: (entry: NotificationMessage) => boolean, times?: number): void;
  /** Asserts that no notification matches the predicate. */
  assertNotSent(predicate: (entry: NotificationMessage) => boolean): void;
  /** Asserts that no notification was recorded. */
  assertNothingSent(): void;
  /** Empties the recording. */
  clear(): void;
}

function describeNotification(entry: NotificationMessage): string {
  return `${JSON.stringify(entry.body)} via ${JSON.stringify(entry.channels)}`;
}

/**
 * Creates a notifier that records sends without delivering them or resolving channel providers.
 * Each entry copies the notification's top-level fields and its channel list; the recipient
 * record and metadata are shared. Channels are not checked: `sendSettled` reports
 * `ok: true` for every channel, including one no provider serves.
 */
export function fakeNotifier(): FakeNotifier {
  const sent: NotificationMessage[] = [];

  function send(notification: NotificationMessage): Promise<void> {
    sent.push({ ...notification, channels: [...notification.channels] });
    return Promise.resolve();
  }

  return {
    get sent() {
      return sent.slice();
    },
    send,
    async sendSettled(notification) {
      // Read the channels at call time, as the real service does.
      const results = notification.channels.map((channel) => ({ channel, ok: true as const }));
      await send(notification);
      return results;
    },
    assertSent(predicate, times) {
      assertRecorded(sent, describeNotification, 'notifications to be sent', predicate, times);
    },
    assertNotSent(predicate) {
      assertRecorded(sent, describeNotification, 'notifications to be sent', predicate, 0);
    },
    assertNothingSent() {
      assertRecorded(sent, describeNotification, 'notifications to be sent', undefined, 0);
    },
    clear() {
      sent.length = 0;
    },
  };
}
