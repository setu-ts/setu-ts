/**
 * Tests for `EmailChannel` — address extraction + payload shaping.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { IMailer, MailMessage, NotificationMessage } from '@setu-ts/common';
import { EmailChannel } from '../../src/channels/email-channel.ts';

describe('EmailChannel', () => {
  it('calls mailer.send with correct MailMessage shape', async () => {
    let captured: Parameters<IMailer['send']>[0] | undefined;
    const mailer: IMailer = {
      send: (msg: MailMessage) => {
        captured = msg;
        return Promise.resolve();
      },
      sendTemplate: () => Promise.resolve(),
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
        return Promise.resolve();
      },
      sendTemplate: () => Promise.resolve(),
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
      send: () => Promise.resolve(),
      sendTemplate: () => Promise.resolve(),
    };
    const channel = new EmailChannel('email', mailer);
    const notification: NotificationMessage = {
      channels: ['email'],
      to: {},
      body: 'Body text',
    };

    await expect(channel.send(notification)).rejects.toThrow('Email channel requires "to.email"');
  });

  const sent = async (from?: NotificationMessage['from']): Promise<MailMessage[]> => {
    const messages: MailMessage[] = [];
    const channel = new EmailChannel('email', {
      send: (message) => {
        messages.push(message);
        return Promise.resolve();
      },
      sendTemplate: () => Promise.resolve(),
    });
    await channel.send({
      channels: ['email'],
      to: { email: 'user@example.com' },
      body: 'b',
      ...(from !== undefined && { from }),
    });
    return messages;
  };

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
    'a@x.test\uff0cb.test',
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
