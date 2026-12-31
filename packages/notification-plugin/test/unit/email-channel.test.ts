/**
 * Tests for `EmailChannel` — address extraction + payload shaping. The one
 * address grammar itself is `parseMailAddress`'s, table-tested in
 * `packages/common/test/unit/mail-address.test.ts`; this file holds what the
 * channel adds on top of it.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';
import type { IMailer, MailMessage, MailSendResult, NotificationMessage } from '@setu-ts/common';
import { EmailChannel } from '../../src/channels/email-channel.ts';

const DELIVERED = (): MailSendResult => ({ rejected: [] });

describe('EmailChannel', () => {
  it('calls mailer.send with correct MailMessage shape', async () => {
    let captured: Parameters<IMailer['send']>[0] | undefined;
    const mailer: IMailer = {
      send: (msg: MailMessage) => {
        captured = msg;
        return Promise.resolve(DELIVERED());
      },
      sendTemplate: () => Promise.resolve(DELIVERED()),
    };
    const channel = new EmailChannel('email', mailer);
    const notification: NotificationMessage = {
      channels: ['email'],
      to: { email: 'user@example.com' },
      subject: 'Hello',
      body: 'Body text',
    };

    await channel.send(notification);

    expect(captured).toBeDefined();
    expect(captured!.to).toBe('user@example.com');
    expect(captured!.subject).toBe('Hello');
    expect(captured!.text).toBe('Body text');
    expect(channel.name).toBe('email');
  });

  it('uses default subject "(no subject)" when subject is absent', async () => {
    let captured: Parameters<IMailer['send']>[0] | undefined;
    const mailer: IMailer = {
      send: (msg: MailMessage) => {
        captured = msg;
        return Promise.resolve(DELIVERED());
      },
      sendTemplate: () => Promise.resolve(DELIVERED()),
    };
    const channel = new EmailChannel('email', mailer);
    const notification: NotificationMessage = {
      channels: ['email'],
      to: { email: 'user@example.com' },
      body: 'Body text',
    };

    await channel.send(notification);

    expect(captured!.subject).toBe('(no subject)');
  });

  it('throws when to.email is missing', async () => {
    const mailer: IMailer = {
      send: () => Promise.resolve(DELIVERED()),
      sendTemplate: () => Promise.resolve(DELIVERED()),
    };
    const channel = new EmailChannel('email', mailer);
    const notification: NotificationMessage = {
      channels: ['email'],
      to: {},
      body: 'Body text',
    };

    await expect(channel.send(notification)).rejects.toThrow('Email channel requires "to.email"');
  });

  it('refuses to.email that is not exactly one address, naming the field', async () => {
    const mailer: IMailer = {
      send: () => Promise.resolve(DELIVERED()),
      sendTemplate: () => Promise.resolve(DELIVERED()),
    };
    const channel = new EmailChannel('email', mailer);
    for (const email of [
      'a@example.com, b@example.com',
      'a@example.com b@example.com',
      'a@example.com\nBcc: e@example.com',
      'not-an-address',
      '  ',
      'a@example.com\u0000Bcc: e@example.com',
    ]) {
      const notification: NotificationMessage = {
        channels: ['email'],
        to: { email },
        body: 'Body text',
      };
      await expect(channel.send(notification)).rejects.toThrow(
        'Email channel requires "to.email" to be one address',
      );
    }
  });

  it('passes to.email with a display name on as given', async () => {
    const messages: MailMessage[] = [];
    const channel = new EmailChannel('email', {
      send: (message) => {
        messages.push(message);
        return Promise.resolve(DELIVERED());
      },
      sendTemplate: () => Promise.resolve(DELIVERED()),
    });
    await channel.send({
      channels: ['email'],
      to: { email: 'Support <support@example.com>' },
      body: 'b',
    });
    expect(messages[0]?.to).toBe('Support <support@example.com>');
  });

  const sent = async (from?: NotificationMessage['from']): Promise<MailMessage[]> => {
    const messages: MailMessage[] = [];
    const channel = new EmailChannel('email', {
      send: (message) => {
        messages.push(message);
        return Promise.resolve(DELIVERED());
      },
      sendTemplate: () => Promise.resolve(DELIVERED()),
    });
    await channel.send({
      channels: ['email'],
      to: { email: 'user@example.com' },
      body: 'b',
      ...(from !== undefined && { from }),
    });
    return messages;
  };

  it('refuses a long address without normalizing it, which takes quadratic time', async () => {
    const normalize = vi.spyOn(String.prototype, 'normalize');
    const channel = new EmailChannel('email', {
      send: () => Promise.resolve(DELIVERED()),
      sendTemplate: () => Promise.resolve(DELIVERED()),
    });
    try {
      await expect(
        channel.send({
          channels: ['email'],
          to: { email: 'to@x.test' },
          body: 'b',
          from: { email: `a${'\u0301\u0316'.repeat(200)}@x.test` },
        }),
      ).rejects.toThrow('from.email');
      // Only the short recipient was normalized; the long sender was refused
      // before any normalization ran on it.
      expect(normalize.mock.contexts).toEqual(['to@x.test']);
    } finally {
      normalize.mockRestore();
    }
  });

  it('passes from.email on, and names no sender without one', async () => {
    expect((await sent({ email: 'Shop <shop@example.com>' }))[0]!.from).toBe(
      'Shop <shop@example.com>',
    );
    expect((await sent())[0]).not.toHaveProperty('from');
    expect((await sent({}))[0]).not.toHaveProperty('from');
  });

  it.each([
    'a@example.com',
    ' a@example.com ',
    'first.last+orders@mail.example.co.uk',
    "o'brien_1=x@example.com",
    'ordrer@blåbær.example',
    'ordrer@bla\u030abær.example',
    'a@xn--fiqs8s.example',
    `${'a'.repeat(247)}@x.test`,
    'Family \u{1f468}\u200d\u{1f469} <family@example.com>',
    '山田（太郎） <taro@example.com>',
    '用户@例え.example',
    '<a@example.com>',
    'Shop <shop@example.com>',
    "St. Mary's & Co - Orders <shop@example.com>",
    'Zoë Müller <zoe@example.com>',
    '山田 太郎 <taro@example.com>',
    '"Doe, Jane" <jane@example.com>',
    '"Doe, Jane"<jane@example.com>',
    String.raw`"The \"Shop\": sales@home (EU)" <shop@example.com>`,
  ])('passes the sender %j on as given', async (email) => {
    expect((await sent({ email }))[0]!.from).toBe(email);
  });

  it.each([
    '',
    '  ',
    'example.com',
    '@example.com',
    'a@',
    '.a@x.test',
    'a.@x.test',
    'a..b@x.test',
    'a@x..test',
    'a@x.test.',
    'Shop <.a@x.test>',
    'a@x.test, b@x.test',
    `${'a'.repeat(248)}@x.test`,
    'a@x.test\uff1bb.test',
    'a@x.test\uff08b.test',
    'a\uff20x.test',
    'a@x.test\uff20b.test',
    'a@x\u200b.test',
    'a\u202e@x.test',
    'a@x\ufe0f.test',
    'a@x.test; b@x.test',
    'a@x.test b@x.test',
    'A <a@x.test>, B <b@x.test>',
    'A <a@x.test> <b@x.test>',
    'a@x.test <b@x.test>',
    '<a@x.test> b@x.test',
    'A <a@x.test, b@x.test>',
    'team: a@x.test, b@x.test;',
    'Doe, Jane <jane@x.test>',
    '"Jane <jane@x.test>',
    'Jane" <jane@x.test>',
    'Shop (EU) <a@x.test>',
    'Jane <jane@x.test',
    'a@x.test\nBcc: e@x.test',
    'a@x.test\r\nBcc: e@x.test',
    'a@x.test\r',
    '\na@x.test',
    'a@x.test\u0000Bcc: e@x.test',
    'a@x.test\u000bBcc: e@x.test',
    'a@x.test\u0085Bcc: e@x.test',
    'a@x.test\u2028Bcc: e@x.test',
    'a@x.test\u2029Bcc: e@x.test',
    'a@x.test\u2028',
    'Jane\u0000 <jane@x.test>',
    '"Jane\nBcc: e@x.test" <jane@x.test>',
    'Jane\u007f <jane@x.test>',
  ])('refuses the sender %j before the mailer sees it', async (email) => {
    await expect(sent({ email })).rejects.toThrow('Email channel requires "from.email"');
  });
});
