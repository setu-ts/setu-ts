/**
 * EmailChannel — builds a `MailMessage` from a `NotificationMessage` and delegates to `IMailer`.
 *
 * @module
 */

import type { IMailer, NotificationMessage } from '@setu-ts/common';
import { parseMailAddress } from '@setu-ts/common';
import type { NotificationChannel } from '../interfaces/index.ts';

/**
 * `EmailChannel` dispatches notifications through the resolved `IMailer`.
 *
 * @param name - The channel dispatch name
 * @param mailer - The injected `IMailer` (typically from M29's MailPlugin)
 * @since 0.1.0
 */
export class EmailChannel implements NotificationChannel {
  readonly name: string;
  private readonly mailer: IMailer;

  constructor(name: string, mailer: IMailer) {
    this.name = name;
    this.mailer = mailer;
  }

  /**
   * Builds a `MailMessage` and sends it via `IMailer`. The sender is
   * `from.email` when given, otherwise the mailer's own default.
   *
   * @param notification - The notification to send
   * @throws {Error} If `to.email` is absent, `to.email` or `from.email` is not
   *   exactly one address (with or without a display name) or holds a control
   *   character or line separator, or the mailer rejects
   */
  async send(notification: NotificationMessage): Promise<void> {
    const email = notification.to.email;
    if (!email) {
      throw new Error('Email channel requires "to.email"');
    }
    // A second address or a control character in one recipient or sender can
    // change who the mail is sent to or from: both are checked to be exactly
    // one address before the mailer sees them.
    if (parseMailAddress(email) === undefined) {
      throw new Error(
        'Email channel requires "to.email" to be one address, such as a@example.com or ' +
          '"Name" <a@example.com>, with no control character',
      );
    }
    const from = notification.from?.email;
    if (from !== undefined && parseMailAddress(from) === undefined) {
      throw new Error(
        'Email channel requires "from.email" to be one address, such as a@example.com or ' +
          '"Name" <a@example.com>, with no control character',
      );
    }
    await this.mailer.send({
      ...(from !== undefined && { from }),
      to: email,
      subject: notification.subject ?? '(no subject)',
      text: notification.body,
    });
  }

  /**
   * Reports the mail transport's reachability by asking the injected
   * `IMailer`, which is the only channel in this package whose transport
   * offers a side-effect-free probe.
   *
   * `isHealthy` is optional on `IMailer`, so an injected mailer that does not
   * implement it — an application's own stub, or a `MailService` over a
   * provider with no probe — yields `undefined` rather than a guess.
   *
   * @returns `true` reachable, `false` contacted and unreachable, `undefined`
   * when the mailer cannot answer
   * @since 0.6.0
   */
  async isHealthy(): Promise<boolean | undefined> {
    if (typeof this.mailer.isHealthy !== 'function') {
      return undefined;
    }
    return await this.mailer.isHealthy();
  }
}
