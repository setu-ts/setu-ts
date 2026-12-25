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

  it.each(['', '  ', 'a@x.com\nBcc: b@x.com', 'a@x.com\r'])(
    'refuses the sender %j before the mailer sees it',
    async (email) => {
      await expect(sent({ email })).rejects.toThrow('Email channel requires "from.email"');
    },
  );
});
