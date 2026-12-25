import { describe, expect, it } from 'vitest';
import { escapeHtml, sendAccountMail } from '../../src/accounts/account-mail.ts';
import { RecordingMailer } from '../fixtures/account-app.ts';

describe('sendAccountMail', () => {
  it('escapes the link in the built-in HTML body and keeps it raw in the text body', async () => {
    const mailer = new RecordingMailer();
    const link = 'https://app.test/verify?token=a&x="<b>"';
    await sendAccountMail(mailer, 'email-verification', 'a@b.c', link, 0, undefined);
    const mail = mailer.sent[0]!;
    if (mail.kind !== 'message') throw new Error('expected a message');
    expect(mail.message.subject).toBe('Verify your email address');
    expect(mail.message.text).toContain(link);
    expect(mail.message.html).toContain(
      'href="https://app.test/verify?token=a&amp;x=&quot;&lt;b&gt;&quot;"',
    );
    expect(mail.message.html).not.toContain('<b>');
    expect(mail.message.text).toContain('1970-01-01T00:00:00.000Z');
  });

  it('calls the template with the link and an ISO expiry, under a custom subject', async () => {
    const mailer = new RecordingMailer();
    await sendAccountMail(mailer, 'password-reset', 'a@b.c', 'https://l', 1000, {
      template: 'reset',
    });
    expect(mailer.sent[0]).toEqual({
      kind: 'template',
      template: 'reset',
      envelope: { to: 'a@b.c', subject: 'Reset your password' },
      data: { link: 'https://l', expiresAt: '1970-01-01T00:00:01.000Z' },
    });
  });

  it('names the sender in both forms when one is set, and leaves it off otherwise', async () => {
    const mailer = new RecordingMailer();
    const send = (options: Parameters<typeof sendAccountMail>[5]): Promise<void> =>
      sendAccountMail(mailer, 'password-reset', 'a@b.c', 'https://l', 0, options);
    await send({ from: 'Setu <no-reply@app.test>' });
    await send({ from: 'no-reply@app.test', template: 'reset' });
    await send(undefined);
    await send({ template: 'reset' });
    const envelopes = mailer.sent.map((mail) =>
      mail.kind === 'message' ? mail.message : mail.envelope,
    );
    expect(envelopes.map((envelope) => envelope.from)).toEqual([
      'Setu <no-reply@app.test>',
      'no-reply@app.test',
      undefined,
      undefined,
    ]);
    expect(envelopes.map((envelope) => 'from' in envelope)).toEqual([true, true, false, false]);
  });

  it('escapes every HTML-special character', () => {
    expect(escapeHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
  });
});
