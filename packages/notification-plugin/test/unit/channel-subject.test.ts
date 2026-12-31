/**
 * What each channel does with a notification's `subject`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { INotificationStore, NotificationMessage } from '@setu-ts/common';
import { EmailChannel } from '../../src/channels/email-channel.ts';
import { PushChannel } from '../../src/channels/push-channel.ts';
import { SlackChannel } from '../../src/channels/slack-channel.ts';
import { SmsChannel } from '../../src/channels/sms-channel.ts';
import { StoreChannel } from '../../src/channels/store-channel.ts';
import type { NotificationChannel } from '../../src/interfaces/index.ts';

const base = {
  to: { email: 'a@x.com', phone: '+15550100', token: 'device', user: 'u1' },
  body: 'Body',
};

/** Hands a channel a transport that records what it is given. */
type Make = (record: (message: unknown) => Promise<void>) => NotificationChannel;

const CHANNELS: Record<string, { make: Make; withSubject: object; without: object }> = {
  email: {
    make: (record) =>
      new EmailChannel('email', {
        send: async (message) => {
          await record(message);
          return { rejected: [] };
        },
        sendTemplate: () => Promise.resolve({ rejected: [] }),
      }),
    withSubject: { to: 'a@x.com', subject: 'Title', text: 'Body' },
    without: { to: 'a@x.com', subject: '(no subject)', text: 'Body' },
  },
  sms: {
    make: (send) => new SmsChannel('sms', { send }),
    withSubject: { to: '+15550100', body: 'Body' },
    without: { to: '+15550100', body: 'Body' },
  },
  push: {
    make: (send) => new PushChannel('push', { send }),
    withSubject: { to: 'device', title: 'Title', body: 'Body' },
    without: { to: 'device', body: 'Body' },
  },
  slack: {
    make: (send) => new SlackChannel('slack', { send }),
    withSubject: { text: '*Title*\nBody' },
    without: { text: 'Body' },
  },
  store: {
    make: (insert) => new StoreChannel('store', { insert } as unknown as INotificationStore),
    withSubject: { recipient: 'u1', subject: 'Title', body: 'Body' },
    without: { recipient: 'u1', body: 'Body' },
  },
};

describe('notification subject per channel', () => {
  for (const [name, { make, withSubject, without }] of Object.entries(CHANNELS)) {
    it(name, async () => {
      const given: unknown[] = [];
      const channel = make((message) => {
        given.push(message);
        return Promise.resolve();
      });
      const message: NotificationMessage = { ...base, channels: [name] };
      await channel.send({ ...message, subject: 'Title' });
      await channel.send(message);
      expect(given).toEqual([withSubject, without]);
    });
  }
});
