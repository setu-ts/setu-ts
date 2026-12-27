/**
 * SlackProvider — Slack incoming webhook over web-standard `fetch`.
 *
 * @module
 */

import type { NotificationDeadline } from '../http/bounded-http.ts';
import { boundedExchange, resolveNotificationDeadline } from '../http/bounded-http.ts';
import { createDefaultNotificationHttp } from '../http/default-http.ts';
import { readSlackOptions } from '../option-checks.ts';
import type { INotificationHttp } from '../interfaces/index.ts';
import type { SlackMessage, SlackProviderOptions, SlackTransport } from '../interfaces/index.ts';

/**
 * `SlackProvider` implements `SlackTransport` via a Slack incoming webhook URL.
 *
 * @since 0.1.0
 */
export class SlackProvider implements SlackTransport {
  private readonly webhookUrl: string;
  private readonly http: INotificationHttp;
  private readonly deadline: NotificationDeadline;

  /**
   * Creates a `SlackProvider`.
   *
   * @param options - Provider configuration
   * @param timing - The runtime timer surface for the bound (ambient timers when absent)
   * @throws {Error} If `webhookUrl` is missing
   * @throws {TypeError | RangeError} If an option is malformed
   */
  constructor(options: SlackProviderOptions, timing?: NotificationDeadline['timing']) {
    if (!options.webhookUrl) {
      throw new Error('SlackProvider requires "webhookUrl"');
    }
    readSlackOptions(options, '');
    this.webhookUrl = options.webhookUrl;
    this.http = options.http ?? createDefaultNotificationHttp();
    this.deadline = resolveNotificationDeadline(options.requestTimeoutMs, timing);
  }

  /**
   * Posts a message to the Slack webhook.
   *
   * Slack signals success only when HTTP 200 AND body is the literal `"ok"` —
   * a compound check: `!response.ok` **or** `response.text !== 'ok'` each
   * constitute failure arms.
   *
   * @param message - The Slack message
   * @throws {Error} If the response fails either the OK flag or the body check
   * @throws {BackendUnavailableError} If Slack could not be reached
   * @throws {BackendOutcomeUnknownError} If it did not answer within `requestTimeoutMs`
   */
  async send(message: SlackMessage): Promise<void> {
    const payload: { text: string; channel?: string } = { text: message.text };
    if (message.channel !== undefined) {
      payload.channel = message.channel;
    }
    const body = JSON.stringify(payload);
    const response = await boundedExchange(
      this.deadline,
      'notification-plugin (slack): send',
      this.http,
      (post) => post(this.webhookUrl, body, { 'Content-Type': 'application/json' }),
    );
    if (!response.ok || response.text !== 'ok') {
      const reason = !response.ok
        ? `Slack webhook error (${response.status})`
        : `Slack webhook error (unexpected response: ${response.text})`;
      throw new Error(reason);
    }
  }
}
