import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { MailPlugin } from '@setu-ts/mail-plugin';
import { NotificationPlugin } from '@setu-ts/notification-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { describe, expect, it, vi } from 'vitest';
import {
  fakeMailer,
  fakeNotifier,
  fakeQueue,
  inject,
  overrideCapability,
} from '../../src/index.ts';

describe('recording fakes with real plugins', () => {
  it.each([false, true])(
    'routes mail, jobs and notifications through the registry (overrides: %s)',
    async (override) => {
      const sentByProvider = vi.fn();
      const postedByProvider = vi.fn(() => Promise.resolve({ ok: true, status: 200, text: 'ok' }));
      const realQueue = QueuePlugin({ adapter: 'memory' });
      const mail = fakeMailer();
      const queue = fakeQueue();
      const notifier = fakeNotifier();
      const realJobReads: Promise<unknown>[] = [];
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          MailPlugin({
            provider: 'log',
            defaults: { from: 'orders@example.com' },
            options: { sink: sentByProvider },
          }),
          {
            ...realQueue,
            async register(ctx) {
              await realQueue.register(ctx);
              const provider = ctx.services.get(CAPABILITIES.QUEUE);
              const add = provider.add.bind(provider);
              vi.spyOn(provider, 'add').mockImplementation(async (name, data, options) => {
                const id = await add(name, data, options);
                realJobReads.push(provider.getJob(name, id));
                return id;
              });
            },
          },
          NotificationPlugin({
            channels: {
              slack: {
                provider: 'slack',
                options: {
                  webhookUrl: 'https://example.com/webhook',
                  http: { post: postedByProvider },
                },
              },
            },
          }),
          ...(override
            ? [
                overrideCapability(CAPABILITIES.MAIL, mail),
                overrideCapability(CAPABILITIES.QUEUE, queue),
                overrideCapability(CAPABILITIES.NOTIFICATION, notifier),
              ]
            : []),
        ],
      });
      const message = { to: 'reader@example.com', subject: 'Receipt', text: 'Order 42' };
      const notice = { channels: ['slack'], to: { channel: '#orders' }, body: 'Order 42' };
      const data = { order: 42 };
      app.router.post('/orders', async (ctx) => {
        await ctx.services.get(CAPABILITIES.MAIL).send(message);
        await ctx.services.get(CAPABILITIES.QUEUE).add('dispatch-order', data);
        await ctx.services.get(CAPABILITIES.NOTIFICATION).send(notice);
        return ctx.response.status(201).json({ accepted: true });
      });

      await app.start();
      try {
        const response = await inject(app, { method: 'POST', url: '/orders' });
        expect(response.statusCode).toBe(201);
        expect(response.json()).toEqual({ accepted: true });

        if (override) {
          expect(mail.sent).toEqual([{ kind: 'send', message }]);
          expect(queue.added).toEqual([
            {
              kind: 'job',
              id: expect.any(String),
              name: 'dispatch-order',
              data,
              options: undefined,
            },
          ]);
          expect(notifier.sent).toEqual([notice]);
          expect(sentByProvider).not.toHaveBeenCalled();
          expect(postedByProvider).not.toHaveBeenCalled();
          expect(realJobReads).toEqual([]);
        } else {
          expect(sentByProvider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(message));
          expect(postedByProvider).toHaveBeenCalledTimes(1);
          expect(await Promise.all(realJobReads)).toEqual([
            expect.objectContaining({ name: 'dispatch-order', state: 'waiting' }),
          ]);
          expect([mail.sent, queue.added, notifier.sent]).toEqual([[], [], []]);
        }
      } finally {
        await app.stop();
      }
    },
  );
});
