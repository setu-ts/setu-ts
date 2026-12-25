/**
 * EmailChannel — builds a `MailMessage` from a `NotificationMessage` and delegates to `IMailer`.
 *
 * @module
 */

import type { IMailer, NotificationMessage } from '@setu-ts/common';
import type { NotificationChannel } from '../interfaces/index.ts';

/** A control character (a line break and NUL included) or a Unicode line separator. */
const CONTROL = /[\p{Cc}\u2028\u2029]/u;

/** An address alone, or in angle brackets after an optional quoted or plain name. */
const SENDER = /^(?:([^<>"]+)|(?:"(?:[^"\\]|\\.)*"\s*|[^@<>()[\]\\,;:"]*)<([^<>]+)>)$/u;

/**
 * One label of an address: no space, no invisible character, and none of the
 * characters that separate or group addresses.
 */
const LABEL = String.raw`[^\s@.<>()[\]\\,;:"\p{Cf}\p{DI}]+`;
const ADDRESS = new RegExp(String.raw`^${LABEL}(?:\.${LABEL})*@${LABEL}(?:\.${LABEL})*$`, 'u');

/** The longest address SMTP carries (RFC 5321, section 4.5.3.1.3, less its angle brackets). */
const MAX_ADDRESS_LENGTH = 254;

/** Whether a sender is exactly one address, with or without a display name. */
function isOneSender(from: string): boolean {
  if (CONTROL.test(from)) return false;
  const match = SENDER.exec(from.trim());
  const address = match?.[1] ?? match?.[2];
  // The length is checked first: normalizing a long run of combining marks
  // takes quadratic time.
  if (address === undefined || address.length > MAX_ADDRESS_LENGTH) return false;
  // A mail library rewrites a domain to its compatibility form, which turns a
  // full-width comma into a plain one, and reads an ideographic full stop as a
  // dot, so that form is checked as well.
  const rewritten = address.normalize('NFKC').replaceAll('\u3002', '.');
  return ADDRESS.test(address) && ADDRESS.test(rewritten);
}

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
   * @throws {Error} If `to.email` is absent, `from.email` is not exactly one
   *   address (with or without a display name) or holds a control character or
   *   line separator, or the mailer rejects
   */
  async send(notification: NotificationMessage): Promise<void> {
    const email = notification.to.email;
    if (!email) {
      throw new Error('Email channel requires "to.email"');
    }
    const from = notification.from?.email;
    // The mailer checks only that a sender is a string. A second address or a
    // control character in one can change who the mail is sent from.
    if (from !== undefined && !isOneSender(from)) {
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
