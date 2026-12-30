/**
 * `NotificationService` — the `INotifier` implementation with parallel fan-out and `AggregateError`.
 *
 * @module
 */

import type { ChannelSendResult, INotifier, NotificationMessage } from '@setu-ts/common';
import {
  BackendOutcomeUnknownError,
  BackendUnavailableError,
  serializeError,
  withHttpStatusHint,
} from '@setu-ts/common';
import type { NotificationChannel } from '../interfaces/index.ts';
import { checks } from '../option-checks.ts';

/**
 * Coerces a rejection reason to an `Error`.
 *
 * @param reason - The rejection reason
 * @returns An `Error` instance
 * @since 0.1.0
 */
function toError(reason: unknown): Error {
  try {
    if (reason instanceof Error) {
      return reason;
    }
  } catch {
    // `instanceof` reads the left operand's prototype, and a revoked `Proxy`
    // throws from every internal method — so even the type test can reject out
    // of `sendSettled`, whose contract is that it never does. Fall through to
    // serialization, which is total.
  }
  // `serializeError` stringifies without throwing. `String(reason)` alone
  // throws for a value with no path to a primitive (a null-prototype object,
  // or one whose `toString` throws), which a channel is free to reject with —
  // and that throw would escape `sendSettled`, whose whole contract is that it
  // never rejects (M70f code review).
  return new Error(serializeError(reason).message);
}

/** One per-channel outcome carrying the original failure, before wrapping. */
interface ChannelOutcome {
  readonly channel: string;
  readonly ok: boolean;
  readonly error?: Error;
}

/**
 * Fans out a notification across every requested channel in parallel via
 * `Promise.allSettled`, recording one outcome per channel in request order and
 * **naming the channel on every failure** (X8-12).
 *
 * The channel name is held two lines above the site that used to discard it, so
 * attribution costs nothing: the resulting `AggregateError` (or `sendSettled`
 * result) names every failing channel without needing `.errors` to be rendered
 * in order.
 *
 * @param channels - The registered channel map
 * @param notification - The notification to fan out
 * @param channelNames - The checked channel names, in request order
 * @returns One outcome per requested channel, in request order
 */
async function dispatch(
  channels: Map<string, NotificationChannel>,
  notification: NotificationMessage,
  channelNames: readonly string[],
): Promise<ChannelOutcome[]> {
  const results = await Promise.allSettled(
    channelNames.map(async (name) => {
      const channel = channels.get(name);
      if (!channel) {
        throw new Error(`Unknown notification channel: ${name}`);
      }
      await channel.send(notification);
    }),
  );

  return results.map((result, index) => {
    const name = channelNames[index]!;
    if (result.status === 'fulfilled') {
      return { channel: name, ok: true } as const;
    }
    return { channel: name, ok: false, error: toError(result.reason) } as const;
  });
}

/**
 * Says how a failed `send` should be answered, when only outages failed it.
 *
 * The details speak of the notification alone: a handler may have done other
 * work before the send, so neither says that repeating the request is safe.
 *
 * @param error - The error `send` is about to throw
 * @param outcomes - One outcome per requested channel
 * @returns The same error, with a `503` hint when every channel was unavailable,
 *   a `504` hint when the notification may have gone out, and none otherwise
 */
function withOutageStatus(
  error: AggregateError,
  outcomes: readonly ChannelOutcome[],
): AggregateError {
  try {
    if (outcomes.every((outcome) => outcome.error instanceof BackendUnavailableError)) {
      return withHttpStatusHint(error, {
        status: 503,
        title: 'Service Unavailable',
        detail: 'The notification was not sent: every channel was unavailable.',
      });
    }
    const onlyOutages = outcomes.every(
      ({ error: failure }) =>
        failure === undefined ||
        failure instanceof BackendUnavailableError ||
        failure instanceof BackendOutcomeUnknownError,
    );
    if (!onlyOutages) return error;
    return withHttpStatusHint(error, {
      status: 504,
      title: 'Gateway Timeout',
      detail:
        'The notification may have been sent on some channels; at least one was unavailable or did not confirm it.',
    });
  } catch {
    // `instanceof` runs a `Proxy` error's traps, which may throw here after
    // `toError` accepted it. The aggregate is still what the caller gets.
    return error;
  }
}

/**
 * `NotificationService` implements `INotifier`, fanning out a single
 * `NotificationMessage` across all requested channels in parallel via
 * `Promise.allSettled`. If any channel fails, it throws an `AggregateError`
 * whose members **each name their channel** (X8-12). `send` first checks
 * every requested name against the configured channels and, when any is
 * unknown, rejects with a plain `Error` before any channel is called.
 *
 * @since 0.1.0
 */
export class NotificationService implements INotifier {
  private readonly channels: Map<string, NotificationChannel>;

  /**
   * Creates a `NotificationService` with the given channel map.
   *
   * @param channels - Map of channel name to channel instance
   */
  constructor(channels: Map<string, NotificationChannel>) {
    this.channels = channels;
  }

  /**
   * Dispatches a notification on every requested channel.
   *
   * Every requested name is checked against the configured channels BEFORE
   * any channel is called: an unknown name rejects with an `Error` naming
   * the unknown and configured channels, and nothing is sent.
   *
   * @param notification - The notification to send
   * @throws {TypeError} When `channels` is not a list of strings
   * @throws {Error} When a requested channel is not configured
   * @throws {AggregateError} If one or more channels fail — each member names
   *   its channel (`"channel '<name>' failed"`) and carries the original error
   *   on `cause`, so the failure is attributable without rendering `.errors`.
   *   An uncaught one answers `503` when every channel failed with
   *   `BackendUnavailableError`, `504` when only outages failed but the
   *   notification may have gone out, and otherwise a masked `500`.
   */
  async send(notification: NotificationMessage): Promise<void> {
    const channelNames = checks.required.textList('channels', notification.channels);
    if (channelNames.length === 0) {
      return;
    }
    const unknown = [...new Set(channelNames.filter((name) => !this.channels.has(name)))];
    if (unknown.length > 0) {
      throw new Error(
        `Unknown notification channel(s): ${unknown.join(', ')}; configured: ${[...this.channels.keys()].join(', ') || 'none'}`,
      );
    }

    const outcomes = await dispatch(this.channels, notification, channelNames);
    const errors = outcomes
      .filter((o): o is ChannelOutcome & { ok: false; error: Error } => !o.ok)
      // Wrap each rejection with the channel it came from (X8-12): the member
      // names its channel and the original error is preserved on `cause`.
      .map((o) => new Error(`channel '${o.channel}' failed`, { cause: o.error }));

    if (errors.length > 0) {
      throw withOutageStatus(
        new AggregateError(errors, 'One or more notification channels failed'),
        outcomes,
      );
    }
  }

  /**
   * Dispatches a notification on every requested channel and reports the
   * settled outcome of each, without throwing for a failed channel.
   *
   * Unlike {@linkcode INotifier.send}, a failed channel is reported as
   * `{ channel, ok: false, error }` instead of thrown, so a caller (typically
   * one behind a retrying queue) can retry the failing channel alone instead
   * of re-sending the whole notification. One result per requested channel,
   * in request order.
   *
   * This rejects when `channels` is not a list of strings: the caller's
   * request is wrong and there is no channel to report on.
   *
   * @param notification - The notification to send
   * @returns One result per requested channel, in request order
   * @throws {TypeError} When `channels` is not a list of strings
   * @since 0.1.0
   */
  async sendSettled(notification: NotificationMessage): Promise<readonly ChannelSendResult[]> {
    const channelNames = checks.required.textList('channels', notification.channels);
    if (channelNames.length === 0) {
      return [];
    }
    const outcomes = await dispatch(this.channels, notification, channelNames);
    return outcomes.map((o): ChannelSendResult =>
      o.ok
        ? { channel: o.channel, ok: true }
        : { channel: o.channel, ok: false, error: serializeError(o.error) },
    );
  }
}
