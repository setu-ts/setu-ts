/**
 * Mail policy for the example: a suppression list that cancels sends, and a
 * listener that logs every lifecycle event the mailer emits.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, MailEvent, MailInterceptor } from '@setu-ts/common';

/**
 * The one address this example suppresses. Sending to it is cancelled before
 * any provider is reached, and the mail event source reports `cancelled`.
 */
export const SUPPRESSED_ADDRESS = 'blocked@example.com';

/** Addresses whose mail is cancelled, matched case-insensitively. */
const SUPPRESSED_ADDRESSES: readonly string[] = [SUPPRESSED_ADDRESS];

/** One recipient list, whether the message named a single address or several. */
function recipientsOf(to: string | readonly string[]): readonly string[] {
  return typeof to === 'string' ? [to] : to;
}

/**
 * Cancels a message when any recipient of `to`, `cc` or `bcc` is suppressed,
 * and otherwise passes it on unchanged. Interceptors run after template
 * rendering and before defaults and validation, so the final message is what
 * is checked.
 */
export const suppressionInterceptor: MailInterceptor = (message) => {
  const recipients = [
    ...recipientsOf(message.to),
    ...(message.cc ?? []),
    ...(message.bcc ?? []),
  ].map((address) => address.trim().toLowerCase());
  return recipients.some((address) => SUPPRESSED_ADDRESSES.includes(address)) ? false : message;
};

/** The metadata a mail event is logged with: the envelope, never a body. */
function eventFields(event: MailEvent): Record<string, unknown> {
  return {
    type: event.type,
    to: event.envelope.to,
    subject: event.envelope.subject,
    ...(event.type === 'failed' ? { error: event.error } : {}),
  };
}

/**
 * Subscribes to `CAPABILITIES.MAIL_EVENTS` once every plugin has registered
 * and logs `sending`, `sent`, `failed` and `cancelled`.
 *
 * @returns The plugin to pass to `createApplication({ plugins: [...] })`
 */
export function MailEventsLoggingPlugin(): IPlugin {
  return {
    name: 'mail-events-logging',
    version: '0.1.0',
    register(ctx) {
      let unsubscribe: (() => void) | undefined;
      // onInit, not register: the mail plugin that provides the event source
      // may register after this one.
      ctx.lifecycle.onInit(() => {
        unsubscribe = ctx.services
          .get(CAPABILITIES.MAIL_EVENTS)
          .subscribe((event) => ctx.logger?.info('mail event', eventFields(event)));
      });
      ctx.lifecycle.onClose(() => {
        unsubscribe?.();
      });
    },
  };
}
