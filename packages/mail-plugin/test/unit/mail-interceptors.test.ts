/**
 * Mail interceptors (D14): `MailPluginOptions.interceptors` are refused at
 * plugin creation when malformed, run in order after template rendering and
 * before `#resolve` so validation applies to the final message, cancel the send
 * on `false`, and fail the send on a throw — identically for `send` and
 * `sendTemplate`. A return that is neither a message nor `false` is refused at
 * the interceptor boundary with a positional `TypeError`, never left to crash
 * further down the pipeline.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  CAPABILITIES,
  type IMailer,
  type MailAttachment,
  type MailEvent,
  type MailInterceptor,
  type MailMessage,
} from '@setu-ts/common';

import { MailPlugin } from '../../src/plugin/mail-plugin.ts';
import { MailService } from '../../src/services/mail-service.ts';
import { TemplateEngine } from '../../src/templates/template-engine.ts';
import type { OutgoingMail } from '../../src/interfaces/index.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import { RecordingMailProvider } from '../fixtures/recording-mail-provider.ts';

/** Builds a service with the given interceptors and an event recorder. */
function serviceWith(
  interceptors: readonly MailInterceptor[],
  events: MailEvent[],
  provider: RecordingMailProvider = new RecordingMailProvider(),
): { svc: MailService; provider: RecordingMailProvider } {
  const svc = new MailService(provider, new TemplateEngine({ tpl: { text: 'BODY' } }), {
    defaultFrom: 'from@x.com',
    interceptors,
    onEvent: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  });
  return { svc, provider };
}

describe('MailPluginOptions.interceptors — validation at plugin creation', () => {
  const refused: [string, unknown][] = [
    ['null', null],
    ['a string', 'not-a-function'],
    ['a number', 42],
    ['a plain object', { run: () => undefined }],
    ['an array of numbers', [1, 2, 3]],
    ['an array containing null', [null]],
    ['an array containing a string', [(message: MailMessage) => message, 'nope']],
    ['an array containing a number', [() => undefined, 7]],
  ];
  for (const [label, value] of refused) {
    it(`refuses ${label} with a TypeError`, () => {
      expect(() => MailPlugin({ interceptors: value as readonly MailInterceptor[] })).toThrow(
        TypeError,
      );
    });
  }

  it('accepts an absent list, an empty list, and a list of functions', () => {
    expect(() => MailPlugin()).not.toThrow();
    expect(() => MailPlugin({ interceptors: [] })).not.toThrow();
    expect(() => MailPlugin({ interceptors: [(message) => message] })).not.toThrow();
  });
});

describe('MailService interceptors — order, chaining, and validation', () => {
  it('runs interceptors in order, each seeing the previous one output', async () => {
    const provider = new RecordingMailProvider();
    const seen: MailMessage[] = [];
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      interceptors: [
        (message) => {
          seen.push(message);
          return { ...message, cc: ['cc@x.com'] };
        },
        (message) => {
          seen.push(message);
          return { ...message, subject: `${message.subject}+` };
        },
      ],
    });

    await svc.send({ to: 'to@x.com', subject: 'Hi' });

    // The first interceptor saw the original; the second saw the first's output.
    expect(seen[0]).toEqual({ to: 'to@x.com', subject: 'Hi' });
    expect(seen[1]?.cc).toEqual(['cc@x.com']);
    expect(provider.sent[0]?.cc).toEqual(['cc@x.com']);
    expect(provider.sent[0]?.subject).toBe('Hi+');
  });

  it('runs interceptors after template rendering for sendTemplate', async () => {
    const provider = new RecordingMailProvider();
    let interceptedHtml: string | undefined;
    const svc = new MailService(
      provider,
      new TemplateEngine({ welcome: { html: '<h1>Hi {{ name }}</h1>', text: 'Hi {{ name }}' } }),
      {
        defaultFrom: 'from@x.com',
        interceptors: [
          (message) => {
            interceptedHtml = message.html;
            return message;
          },
        ],
      },
    );

    await svc.sendTemplate('welcome', { to: 'to@x.com', subject: 'Hi' }, { name: 'Ada' });

    // The interceptor saw the RENDERED body; the sendTemplate envelope has none.
    expect(interceptedHtml).toBe('<h1>Hi Ada</h1>');
    expect(provider.sent[0]?.html).toBe('<h1>Hi Ada</h1>');
  });

  it('applies attachment validation to the interceptors final message', async () => {
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    // An interceptor produces an attachment `#resolve` must refuse. The invalid
    // content is cast past the type on purpose — the type system refusing it is
    // not the point; the runtime validation applying to the final message is.
    const invalid = [{ filename: 'f', content: 123 }] as unknown as readonly MailAttachment[];
    const { svc } = serviceWith(
      [(message) => ({ ...message, attachments: invalid })],
      events,
      provider,
    );

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow(
      'Mail attachment 0: invalid content',
    );
    expect(provider.sent).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['failed']);
  });

  it('lets an interceptor add attachments that validation then accepts', async () => {
    const provider = new RecordingMailProvider();
    const { svc } = serviceWith(
      [(message) => ({ ...message, attachments: [{ filename: 'note.txt', content: 'hello' }] })],
      [],
      provider,
    );

    await svc.send({ to: 'to@x.com', subject: 'Hi' });

    expect(provider.sent[0]?.attachments).toEqual([
      {
        filename: 'note.txt',
        content: new TextEncoder().encode('hello'),
        // String content is UTF-8; the filename's text/* mapping announces it.
        contentType: 'text/plain; charset=utf-8',
      },
    ]);
  });

  it('still emits failed with a readable envelope for a malformed attachment', async () => {
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    // A non-string filename is cast past the type on purpose: the failed path
    // must describe it without throwing, not be prevented by the types.
    const invalid = [{ filename: 42, content: 'x' }] as unknown as readonly MailAttachment[];
    const { svc } = serviceWith(
      [(message) => ({ ...message, attachments: invalid })],
      events,
      provider,
    );

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow(
      'Mail attachment 0: invalid filename',
    );
    expect(provider.sent).toHaveLength(0);
    // The failed event is still emitted, and the malformed attachment is
    // described as best it can be (empty filename) without throwing.
    expect(events.map((event) => event.type)).toEqual(['failed']);
    const failed = events[0];
    if (failed?.type === 'failed') {
      expect(failed.envelope.attachments).toEqual([{ filename: '', size: 1 }]);
    }
  });
});

describe('MailService interceptors — cancel and failure', () => {
  it('cancels the send when an interceptor returns false', async () => {
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    const { svc } = serviceWith(
      [(message) => (message.subject === 'cancel' ? false : message)],
      events,
      provider,
    );

    await svc.send({ to: 'to@x.com', subject: 'cancel' });

    expect(provider.sent).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['cancelled']);
    expect(events[0]?.envelope).toEqual({
      from: 'from@x.com',
      to: ['to@x.com'],
      cc: [],
      bcc: [],
      subject: 'cancel',
      attachments: [],
    });
  });

  it('fails the send when an interceptor throws, without calling the provider', async () => {
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    const boom = new Error('interceptor boom');
    const svc = new MailService(provider, new TemplateEngine(), {
      defaultFrom: 'from@x.com',
      interceptors: [
        () => {
          throw boom;
        },
      ],
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toBe(boom);
    expect(provider.sent).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['failed']);
    const failed = events[0];
    if (failed?.type === 'failed') expect(failed.error).toBe('Error');
  });

  it('fails the send when an interceptor rejects', async () => {
    const provider = new RecordingMailProvider();
    const events: MailEvent[] = [];
    const boom = new TypeError('interceptor reject');
    const { svc } = serviceWith([() => Promise.reject(boom)], events, provider);

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toBe(boom);
    expect(provider.sent).toHaveLength(0);
    const failed = events[0];
    if (failed?.type === 'failed') expect(failed.error).toBe('TypeError');
  });
});

describe('MailService interceptors — send and sendTemplate share one path', () => {
  it('drives send and sendTemplate under the same interceptors to identical provider calls and events', async () => {
    const interceptors: MailInterceptor[] = [
      (message) => ({ ...message, subject: `${message.subject}!`, cc: ['cc@x.com'] }),
    ];

    const providerA = new RecordingMailProvider();
    const eventsA: MailEvent[] = [];
    const { svc: svcA } = serviceWith(interceptors, eventsA, providerA);

    const providerB = new RecordingMailProvider();
    const eventsB: MailEvent[] = [];
    const { svc: svcB } = serviceWith(interceptors, eventsB, providerB);

    await svcA.send({ to: 'to@x.com', subject: 'Hi', text: 'BODY' });
    await svcB.sendTemplate('tpl', { to: 'to@x.com', subject: 'Hi' }, {});

    // Both reached the provider with the interceptor's changes applied.
    expect(providerA.sent).toHaveLength(1);
    expect(providerB.sent).toEqual(providerA.sent);
    // And both emitted the identical event sequence.
    expect(eventsB).toEqual(eventsA);
    expect(eventsA.map((event) => event.type)).toEqual(['sending', 'sent']);
  });
});

describe('MailPlugin — interceptor wiring', () => {
  it('runs the configured interceptors through the registered mailer', async () => {
    const sunk: OutgoingMail[] = [];
    const fake = createFakeContext();
    await MailPlugin({
      provider: 'log',
      defaults: { from: 'from@x.com' },
      options: { sink: (message) => sunk.push(message) },
      interceptors: [(message) => ({ ...message, subject: `${message.subject} (intercepted)` })],
    }).register(fake.ctx);

    const mailer = fake.registered.get(CAPABILITIES.MAIL) as IMailer;
    await mailer.send({ to: 'to@x.com', subject: 'Hi' });

    expect(sunk[0]?.subject).toBe('Hi (intercepted)');
    await Promise.all(fake.onCloseHandlers.map((hook) => hook()));
  });
});

describe('MailService interceptors — a return that is neither a message nor false', () => {
  /**
   * An interceptor returning `value`, cast past the type on purpose: the type
   * system refusing it is not the point — the runtime refusal at the
   * interceptor boundary is what these tests drive.
   */
  function returns(value: unknown): MailInterceptor {
    return (() => value) as unknown as MailInterceptor;
  }

  const notMessages: [string, unknown][] = [
    ['undefined', undefined],
    ['null', null],
    ['a string', 'nope'],
    ['a number', 42],
    ['a boolean true', true],
    ['an array', []],
  ];

  for (const [label, value] of notMessages) {
    it(`refuses ${label} with a positional TypeError, a failed event and no provider call`, async () => {
      const events: MailEvent[] = [];
      const provider = new RecordingMailProvider();
      const { svc } = serviceWith([returns(value)], events, provider);

      await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow(
        'mail interceptor #1 must return a message or false',
      );
      expect(provider.sent).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual(['failed']);
      const failed = events[0];
      if (failed?.type === 'failed') expect(failed.error).toBe('TypeError');
    });
  }

  it('names the offending interceptor position, not just the first', async () => {
    const events: MailEvent[] = [];
    const { svc } = serviceWith([(message) => message, returns(undefined)], events);

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow(
      'mail interceptor #2 must return a message or false',
    );
    expect(events.map((event) => event.type)).toEqual(['failed']);
  });

  it('fails send when an interceptor returns nothing', async () => {
    // The reviewer's exact probe: an interceptor that falls off the end and
    // returns undefined — refused at the boundary, not as a crash deeper in
    // the pipeline.
    const events: MailEvent[] = [];
    const provider = new RecordingMailProvider();
    const { svc } = serviceWith([returns(undefined)], events, provider);

    await expect(svc.send({ to: 'to@x.com', subject: 'Hi' })).rejects.toThrow(
      'mail interceptor #1 must return a message or false',
    );
    expect(provider.sent).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['failed']);
  });

  it('fails sendTemplate identically — the same shared path', async () => {
    const events: MailEvent[] = [];
    const provider = new RecordingMailProvider();
    const svc = new MailService(provider, new TemplateEngine({ tpl: { text: 'BODY' } }), {
      defaultFrom: 'from@x.com',
      interceptors: [returns(undefined)],
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });

    await expect(svc.sendTemplate('tpl', { to: 'to@x.com', subject: 'Hi' }, {})).rejects.toThrow(
      'mail interceptor #1 must return a message or false',
    );
    expect(provider.sent).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(['failed']);
  });
});
