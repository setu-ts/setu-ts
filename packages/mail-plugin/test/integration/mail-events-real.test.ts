/**
 * D14 real proof against Mailpit: an interceptor that changes the subject has
 * that change in the DELIVERED message (read back through Mailpit's API), and
 * the `sent` event fires. Guarded on `SMTP_URL` (Mailpit's SMTP port) and
 * `MAILPIT_API_URL` (its HTTP API); skips without either, exactly like the
 * other SMTP real suites.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { CAPABILITIES, type IMailEventSource, type IMailer, type MailEvent } from '@setu-ts/common';

import { MailPlugin } from '../../src/plugin/mail-plugin.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

const SMTP = process.env['SMTP_URL'];
const API = process.env['MAILPIT_API_URL'];

/** One Mailpit message as the search API returns it. */
interface MailpitMessage {
  readonly ID: string;
  readonly Subject: string;
}

/**
 * Polls Mailpit's search until the message lands or the deadline passes. SMTP
 * acceptance and Mailpit indexing are not atomic, so a single immediate search
 * can race; the loop is bounded by the deadline, so it always terminates.
 *
 * @param query - The Mailpit search query
 * @returns The first matching message, or `undefined` on timeout
 */
async function waitForMessage(query: string): Promise<MailpitMessage | undefined> {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const response = await fetch(`${API}/api/v1/search?query=${encodeURIComponent(query)}`);
    const body = (await response.json()) as { messages: MailpitMessage[] };
    if (body.messages.length > 0) return body.messages[0];
    if (performance.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe.skipIf(SMTP === undefined || API === undefined)('Mail events on Mailpit (D14)', () => {
  it('an interceptor-changed subject is visible in the delivered message and sent fires', async () => {
    const url = new URL(SMTP ?? '');
    // The explicit IPv4 loopback keeps nodemailer off `::1`, which the scoped
    // net permission does not grant (the outage-real lesson).
    const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname;
    const port = url.port === '' ? 1025 : Number(url.port);

    // Unique per run so a leftover message from an earlier run cannot match.
    const unique = `m149real${Math.floor(performance.now() * 1000)}`;
    const events: MailEvent[] = [];

    const fake = createFakeContext();
    await MailPlugin({
      provider: 'smtp',
      options: { host, port, secure: false },
      defaults: { from: 'noreply@myapp.test' },
      interceptors: [(message) => ({ ...message, subject: `${message.subject} [intercepted]` })],
    }).register(fake.ctx);

    try {
      const source = fake.registered.get(CAPABILITIES.MAIL_EVENTS) as IMailEventSource;
      source.subscribe((event) => {
        events.push(event);
      });
      const mailer = fake.registered.get(CAPABILITIES.MAIL) as IMailer;

      await mailer.send({ to: 'recipient@myapp.test', subject: unique, text: 'body' });

      // The send fired sending → sent.
      expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);

      // The interceptor's change reached the delivered message.
      const delivered = await waitForMessage(`subject:${unique}`);
      expect(delivered).toBeDefined();
      expect(delivered?.Subject).toBe(`${unique} [intercepted]`);
    } finally {
      await Promise.all(fake.onCloseHandlers.map((hook) => hook()));
    }
  });
});
