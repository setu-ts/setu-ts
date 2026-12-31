/**
 * Recording `IMailer` capturing the last `MailMessage` for email-channel and integration tests.
 *
 * @module
 */

import type { IMailer, MailMessage, MailSendResult } from '@setu-ts/common';

/**
 * Creates a fake `IMailer` that records sent messages. Every send resolves
 * with an empty refusal list.
 *
 * @returns The fake mailer
 * @since 0.1.0
 */
export function createFakeMailer(): IMailer & {
  getLastMessage(): MailMessage | undefined;
  reset(): void;
} {
  let lastMessage: MailMessage | undefined;

  const delivered = (): MailSendResult => ({ rejected: [] });

  return {
    send(message: MailMessage): Promise<MailSendResult> {
      lastMessage = message;
      return Promise.resolve(delivered());
    },
    sendTemplate(): Promise<MailSendResult> {
      return Promise.resolve(delivered());
    },
    getLastMessage(): typeof lastMessage {
      return lastMessage;
    },
    reset(): void {
      lastMessage = undefined;
    },
  };
}
