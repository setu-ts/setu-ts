import type { IMailer, MailMessage, MailSendResult } from '@setu-ts/common';
import { assertRecorded } from './assert-recorded.ts';

/** The one answer a recording mailer can give: nothing was refused. */
const DELIVERED: MailSendResult = { rejected: [] };

/** What `sendTemplate` takes: a message without bodies, whose subject the template may supply. */
type TemplateMessage = Omit<MailMessage, 'html' | 'text' | 'subject'> & {
  readonly subject?: string;
};

/** One recorded mail: a direct `send` or a `sendTemplate` call (recorded without rendering). */
export type FakeMailEntry =
  | { readonly kind: 'send'; readonly message: MailMessage }
  | {
      readonly kind: 'template';
      readonly template: string;
      readonly message: TemplateMessage;
      readonly data: Readonly<Record<string, unknown>>;
    };

/** An in-memory mailer with a recording and assertions. */
export interface FakeMailer extends IMailer {
  /**
   * Records the message and resolves with an empty refusal list — the precise
   * result, not the `void` an `IMailer` may also answer.
   *
   * @since 0.15.0
   */
  send(message: MailMessage): Promise<MailSendResult>;
  /**
   * Records the template call and resolves with an empty refusal list — the
   * precise result, not the `void` an `IMailer` may also answer.
   *
   * @since 0.15.0
   */
  sendTemplate(
    template: string,
    message: TemplateMessage,
    data: Readonly<Record<string, unknown>>,
  ): Promise<MailSendResult>;
  /** Direct and templated sends in call order. */
  readonly sent: readonly FakeMailEntry[];
  /** Asserts at least one match, or exactly `times` matches when supplied. */
  assertSent(predicate?: (entry: FakeMailEntry) => boolean, times?: number): void;
  /** Asserts that no entry matches the predicate. */
  assertNotSent(predicate: (entry: FakeMailEntry) => boolean): void;
  /** Asserts that no mail was recorded. */
  assertNothingSent(): void;
  /** Empties the recording. */
  clear(): void;
}

function describeMail(entry: FakeMailEntry): string {
  const subject = JSON.stringify(entry.message.subject);
  return entry.kind === 'send'
    ? `send ${subject}`
    : `template ${JSON.stringify(entry.template)} (${subject})`;
}

/**
 * Creates a mailer that records direct sends and template names, envelopes and data without rendering or delivery.
 * Each entry copies the top-level fields of the message and data; nested values such as address lists and attachments are shared.
 * Messages are not checked the way a mail provider checks them. Every send resolves with an empty refusal list.
 */
export function fakeMailer(): FakeMailer {
  const sent: FakeMailEntry[] = [];
  return {
    get sent() {
      return sent.slice();
    },
    send(message) {
      sent.push({ kind: 'send', message: { ...message } });
      return Promise.resolve(DELIVERED);
    },
    sendTemplate(template, message, data) {
      sent.push({ kind: 'template', template, message: { ...message }, data: { ...data } });
      return Promise.resolve(DELIVERED);
    },
    assertSent(predicate, times) {
      assertRecorded(sent, describeMail, 'mail to be sent', predicate, times);
    },
    assertNotSent(predicate) {
      assertRecorded(sent, describeMail, 'mail to be sent', predicate, 0);
    },
    assertNothingSent() {
      assertRecorded(sent, describeMail, 'mail to be sent', undefined, 0);
    },
    clear() {
      sent.length = 0;
    },
  };
}
