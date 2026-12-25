import { afterEach, describe, expect, it, vi } from 'vitest';

import { CAPABILITIES, PLUGIN_PRIORITY, type IMailer, type MailEvent } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { MailPlugin } from '../../src/index.ts';
import type { OutgoingMail } from '../../src/interfaces/index.ts';

describe('Mail integration (through a real kernel app)', () => {
  it('resolves IMailer and sends direct + templated mail, read back via the sink', async () => {
    const sent: OutgoingMail[] = [];
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MailPlugin({
          provider: 'log',
          defaults: { from: 'noreply@myapp.com' },
          templates: {
            welcome: { html: '<h1>Hi {{ name }}</h1>', text: 'Hi {{ name }}' },
          },
          options: { sink: (m) => sent.push(m) },
        }),
      ],
    });
    await app.start();

    expect(app.services.has('mail')).toBe(true);
    const mailer = app.services.get<IMailer>('mail');

    // Direct send — default `from` is applied, message reaches the provider.
    await mailer.send({
      to: 'user@example.com',
      subject: 'Welcome',
      html: '<h1>Welcome!</h1>',
      text: 'Welcome!',
    });

    // Templated send — body rendered with escaping, subject taken from envelope.
    await mailer.sendTemplate(
      'welcome',
      { to: 'user@example.com', subject: 'Welcome' },
      {
        name: 'A & B',
      },
    );

    expect(sent).toHaveLength(2);
    expect(sent[0]?.from).toBe('noreply@myapp.com');
    expect(sent[0]?.subject).toBe('Welcome');
    expect(sent[1]?.html).toBe('<h1>Hi A &amp; B</h1>');
    expect(sent[1]?.text).toBe('Hi A & B');

    await app.stop();
  });

  it('surfaces a rendering error and never reaches the provider (short-circuit)', async () => {
    const sent: OutgoingMail[] = [];
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MailPlugin({
          provider: 'log',
          defaults: { from: 'x@x.com' },
          templates: { welcome: { text: 'Hi {{ name }}' } },
          options: { sink: (m) => sent.push(m) },
        }),
      ],
    });
    await app.start();

    const mailer = app.services.get<IMailer>('mail');
    await expect(
      mailer.sendTemplate('welcome', { to: 'u@x.com', subject: 'W' }, {}),
    ).rejects.toThrow('Unknown template variable');
    expect(sent).toHaveLength(0);

    await app.stop();
  });
});

describe('Mail delivery during application stop', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['before stop', 'during stopping'])(
    'waits for queued mail deliveries emitted %s',
    async (when) => {
      const message = { to: 'user@example.com', subject: 'Welcome' };
      let stoppingHookRan = false;
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          MailPlugin({ defaults: { from: 'sender@example.com' } }),
          {
            name: 'mail-stop-probe',
            version: '1.0.0',
            // Stopping hooks run in reverse registration order.
            priority: PLUGIN_PRIORITY.HIGH,
            dependencies: [CAPABILITIES.RUNTIME],
            register(ctx): void {
              ctx.lifecycle.onStopping(async () => {
                stoppingHookRan = true;
                if (when === 'during stopping') {
                  await ctx.services.get(CAPABILITIES.MAIL).send(message);
                }
              });
            },
          },
        ],
      });
      await app.start();
      vi.useFakeTimers();
      const gate = Promise.withResolvers<void>();
      const seen: MailEvent['type'][] = [];
      app.services.get(CAPABILITIES.MAIL_EVENTS).subscribe(async (event) => {
        seen.push(event.type);
        if (event.type === 'sending') await gate.promise;
      });
      let stopped: Promise<void> | undefined;
      let seenAtStop: MailEvent['type'][] | undefined;
      try {
        if (when === 'before stop') await app.services.get(CAPABILITIES.MAIL).send(message);
        stopped = app.stop().then(() => {
          seenAtStop = [...seen];
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(seen).toEqual(['sending']);
        expect(stoppingHookRan).toBe(when === 'during stopping');
        expect(seenAtStop).toBeUndefined();
        gate.resolve();
        await stopped;
        expect(seenAtStop).toEqual(['sending', 'sent']);
      } finally {
        gate.resolve();
        await (stopped ?? app.stop());
      }
    },
  );

  // One bound before the kernel waits for requests, and one after.
  it('finishes stopping after two drain bounds with a listener still hung', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), MailPlugin({ defaults: { from: 'sender@example.com' } })],
    });
    await app.start();
    vi.useFakeTimers();
    const gate = Promise.withResolvers<void>();
    const listener = vi.fn(() => gate.promise);
    app.services.get(CAPABILITIES.MAIL_EVENTS).subscribe(listener);
    try {
      await app.services.get(CAPABILITIES.MAIL).send({ to: 'user@example.com', subject: 'Hi' });
      let stopped = false;
      const stopping = app.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(stopped).toBe(true);
      await stopping;
    } finally {
      gate.resolve();
      await app.stop();
    }
  });
});
