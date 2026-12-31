import { describe, expect, it } from 'vitest';

import type { Component, IViewEngine, MailSendResult } from '@setu-ts/common';

import { MailService } from '../../src/services/mail-service.ts';
import type { MailServiceOptions } from '../../src/services/mail-service.ts';
import { type RenderedTemplate, TemplateEngine } from '../../src/templates/template-engine.ts';
import type { MailProvider, OutgoingMail } from '../../src/interfaces/index.ts';

/** Records every message handed to the provider, in order. */
class RecordingProvider implements MailProvider {
  readonly sent: OutgoingMail[] = [];
  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): Promise<void> {
    return Promise.resolve();
  }
  isReady(): boolean {
    return true;
  }
  send(message: OutgoingMail): Promise<MailSendResult> {
    this.sent.push(message);
    return Promise.resolve({ rejected: [] });
  }
}

describe('MailService.send', () => {
  it('M139c validates one attachment refusal table through send and sendTemplate before dispatch', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine({ file: { text: 'body' } }), {
      defaultFrom: 'nondefault@x.com',
    });
    const invalid: [string, unknown][] = [
      ...[
        '',
        'x'.repeat(256),
        '\ud800',
        1,
        ...Array.from({ length: 32 }, (_, i) => `x${String.fromCharCode(i)}y`),
        'x\x7fy',
        ...Array.from({ length: 32 }, (_, i) => `x${String.fromCharCode(0x80 + i)}y`),
      ].map((value): [string, unknown] => ['filename', value]),
      ...[null, 1, {}, []].map((value): [string, unknown] => ['content', value]),
      ...[
        'bad',
        '',
        1,
        'text/\rplain',
        'text/\nplain',
        'text/\x00plain',
        'text/\x7fplain',
        // Composite types embed as nested MIME structure, not as a file.
        'message/rfc822',
        'MESSAGE/rfc822',
        'multipart/mixed',
        'Multipart/alternative',
        // Parameters: only `charset` on a `text/*` type (and `method` on
        // `text/calendar`), one token, spaces only directly after `;`.
        'text/plain; charset=utf-8; disposition=inline',
        'text/plain; charset=utf-16',
        'text/calendar; method=REQUEST; disposition=REQUEST',
        // A parameter given twice refuses the value, in any case.
        'text/calendar; charset=utf-8; charset=utf-8',
        'text/plain; charset=utf-8; CHARSET=utf-8',
        'text/calendar; CHARSET=utf-8; charset=utf-8',
        'text/calendar; method=REQUEST; METHOD=PUBLISH',
        'image/png; charset=utf-8',
        'application/pdf; method=REQUEST',
        'text/plain; charset = utf-8',
        'text/plain; charset=utf-8 ',
        'text/plain;charset="utf-8"',
        'text/plain ;; charset=utf-8',
        'text/plain; charset=utf-8;extra=1',
      ].map((value): [string, unknown] => ['contentType', value]),
      ...[
        '',
        'x'.repeat(256),
        '<x>',
        'a b',
        1,
        ...Array.from({ length: 32 }, (_, i) => `x${String.fromCharCode(i)}y`),
        'x\x7fy',
      ].map((value): [string, unknown] => ['contentId', value]),
    ];
    for (const [field, value] of invalid) {
      const attachments = [
        { filename: 'valid', content: 'secret-content' },
        { filename: 'f', content: 'secret-content', [field]: value },
      ] as import('@setu-ts/common').MailAttachment[];
      const message = { to: 'to@x.com', subject: 'file', attachments };
      for (const call of [() => svc.send(message), () => svc.sendTemplate('file', message, {})]) {
        await expect(call()).rejects.toThrow(`Mail attachment 1: invalid ${field}`);
      }
    }
    expect(provider.sent).toHaveLength(0);
  });
  it('M139c accepts a filename just past the C1 range and with non-ASCII letters', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine({ file: { text: 'body' } }), {
      defaultFrom: 'nondefault@x.com',
    });
    for (const filename of ['r\u00e9sum\u00e9.pdf', 'x\u00a0y', 'x\u00ffy']) {
      await svc.send({
        to: 'to@x.com',
        subject: 'file',
        attachments: [{ filename, content: 'x' }],
      });
    }
    expect(provider.sent).toHaveLength(3);
  });
  it('M139c refuses a non-array attachment list and a non-object attachment through both entry points', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine({ file: { text: 'body' } }), {
      defaultFrom: 'nondefault@x.com',
    });
    const cases: [unknown, string][] = [
      [{ filename: 'f', content: 'x' }, 'Mail attachments must be an array; received an object'],
      ['not-a-list', 'Mail attachments must be an array; received a string'],
      [[null], 'Mail attachment 0: invalid attachment; received null'],
      [['file'], 'Mail attachment 0: invalid attachment; received a string'],
      [[['f', 'x']], 'Mail attachment 0: invalid attachment; received a list'],
    ];
    for (const [attachments, refusal] of cases) {
      const message = {
        to: 'to@x.com',
        subject: 'file',
        attachments: attachments as import('@setu-ts/common').MailAttachment[],
      };
      for (const call of [() => svc.send(message), () => svc.sendTemplate('file', message, {})]) {
        await expect(call()).rejects.toThrow(new TypeError(refusal));
      }
    }
    expect(provider.sent).toHaveLength(0);
  });
  it('M139c resolves UTF-8 text to bytes through both entry points and preserves byte attachments', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine({ file: { text: 'body' } }), {
      defaultFrom: 'nondefault@x.com',
    });
    const message = {
      to: 'to@x.com',
      subject: 'file',
      attachments: [
        {
          filename: 'é.txt',
          content: 'é🙂',
          contentType: 'text/plain',
          contentId: 'file@example.com',
        },
        { filename: 'empty', content: new Uint8Array() },
        {
          filename: 'x'.repeat(255),
          content: new Uint8Array([0, 255]),
          contentId: 'a'.repeat(255),
        },
      ],
    };
    for (const call of [() => svc.send(message), () => svc.sendTemplate('file', message, {})]) {
      await call();
      expect(provider.sent.at(-1)!.attachments).toEqual(
        message.attachments.map((a) => ({
          ...a,
          content: typeof a.content === 'string' ? new TextEncoder().encode(a.content) : a.content,
          // String content is UTF-8, so a text/* type announces it.
          ...(a.contentType === 'text/plain' ? { contentType: 'text/plain; charset=utf-8' } : {}),
        })),
      );
      expect(provider.sent.at(-1)!.from).toBe('nondefault@x.com');
    }
    expect(message.attachments[0]!.content).toBe('é🙂');
  });
  it('resolves the contentType of string content: text/* gets utf-8, a filename maps a text/* type, others stay bare', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine({ file: { text: 'body' } }), {
      defaultFrom: 'nondefault@x.com',
    });
    await svc.send({
      to: 'to@x.com',
      subject: 'file',
      attachments: [
        // text/* without a charset is given `; charset=utf-8` (any case).
        { filename: 'a.ics', content: 'x', contentType: 'TEXT/CALENDAR' },
        { filename: 'b.md', content: 'x', contentType: 'text/calendar; method=REQUEST' },
        { filename: 'c.txt', content: 'x' },
        // The filename maps to a text/* type, which already carries the charset.
        { filename: 'd.md', content: 'x' },
        // Non-text mappings and unknown names leave the field out.
        { filename: 'e.json', content: 'x' },
        { filename: 'no-extension', content: 'x' },
        // Byte content passes through as given, and stays unnamed without one.
        { filename: 'f.png', content: new Uint8Array([0]), contentType: 'image/png' },
        { filename: 'g.bin', content: new Uint8Array([1]) },
      ],
    });
    expect(provider.sent[0]?.attachments?.map((attachment) => attachment.contentType)).toEqual([
      'TEXT/CALENDAR; charset=utf-8',
      'text/calendar; method=REQUEST; charset=utf-8',
      'text/plain; charset=utf-8',
      'text/markdown; charset=utf-8',
      undefined,
      undefined,
      'image/png',
      undefined,
    ]);
  });
  it('uses the per-message from when present', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine(), { defaultFrom: 'default@x.com' });

    await svc.send({ to: 'a@x.com', subject: 'Hi', text: 'yo', from: 'me@x.com' });

    expect(provider.sent[0]?.from).toBe('me@x.com');
    expect(provider.sent[0]?.to).toBe('a@x.com');
  });

  it('falls back to the configured default from', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine(), { defaultFrom: 'default@x.com' });

    await svc.send({ to: 'a@x.com', subject: 'Hi', text: 'yo' });

    expect(provider.sent[0]?.from).toBe('default@x.com');
  });

  it('throws when neither a message from nor a default is available', async () => {
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new TemplateEngine());

    await expect(svc.send({ to: 'a@x.com', subject: 'Hi', text: 'yo' })).rejects.toThrow(
      'requires a "from" address',
    );
    expect(provider.sent).toHaveLength(0);
  });
});

describe('MailService.sendTemplate', () => {
  it('renders the body and reaches the provider with the resolved default from', async () => {
    const provider = new RecordingProvider();
    const engine = new TemplateEngine({
      welcome: { html: '<h1>Hi {{ name }}</h1>', text: 'Hi {{ name }}' },
    });
    // A NON-default from (empty per-message) exercises the shared resolution path.
    const svc = new MailService(provider, engine, { defaultFrom: 'noreply@myapp.com' });

    await svc.sendTemplate('welcome', { to: 'u@x.com', subject: 'Welcome' }, { name: 'John' });

    const sent = provider.sent[0];
    expect(sent?.from).toBe('noreply@myapp.com');
    expect(sent?.subject).toBe('Welcome');
    expect(sent?.html).toBe('<h1>Hi John</h1>');
    expect(sent?.text).toBe('Hi John');
  });

  it('does not call the provider when template rendering throws (short-circuit)', async () => {
    const provider = new RecordingProvider();
    const engine = new TemplateEngine({ welcome: { text: 'Hi {{ name }}' } });
    const svc = new MailService(provider, engine, { defaultFrom: 'x@x.com' });

    await expect(svc.sendTemplate('welcome', { to: 'u@x.com', subject: 'W' }, {})).rejects.toThrow(
      'Unknown template variable',
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('does not fill in a template subject the message replaces', async () => {
    const provider = new RecordingProvider();
    const engine = new TemplateEngine(
      {
        plain: { text: 'Hi', subject: 'Welcome, {{ name }}!' },
        component: { view: () => 'Hi', subject: 'Welcome, {{ name }}!' },
      },
      { render: () => 'Hi' } as unknown as IViewEngine,
    );
    const svc = new MailService(provider, engine, { defaultFrom: 'x@x.com' });
    for (const template of ['plain', 'component']) {
      await svc.sendTemplate(template, { to: 'u@x.com', subject: 'Own' }, {});
      await expect(svc.sendTemplate(template, { to: 'u@x.com' }, {})).rejects.toThrow(
        'Unknown template variable',
      );
      await expect(engine.render(template, {})).rejects.toThrow('Unknown template variable');
    }
    expect(provider.sent.map((mail) => mail.subject)).toEqual(['Own', 'Own']);
  });

  it('renders through a render of the engine’s own, whatever subject the message has', async () => {
    class OwnEngine extends TemplateEngine {
      override render(name: string): Promise<RenderedTemplate> {
        return Promise.resolve({ text: `own ${name}`, subject: 'Template' });
      }
    }
    const provider = new RecordingProvider();
    const svc = new MailService(provider, new OwnEngine(), { defaultFrom: 'x@x.com' });
    await svc.sendTemplate('a', { to: 'u@x.com', subject: 'Own' }, {});
    await svc.sendTemplate('b', { to: 'u@x.com' }, {});
    expect(provider.sent.map((mail) => [mail.text, mail.subject])).toEqual([
      ['own a', 'Own'],
      ['own b', 'Template'],
    ]);
  });

  it('uses the template subject, filled in, when the message gives none', async () => {
    const provider = new RecordingProvider();
    const engine = new TemplateEngine({
      welcome: { text: 'Hi {{ user.name }}', subject: 'Welcome, {{ user.name }}!' },
    });
    const svc = new MailService(provider, engine, { defaultFrom: 'x@x.com' });
    await svc.sendTemplate('welcome', { to: 'u@x.com' }, { user: { name: 'Ada' } });
    expect(provider.sent[0]?.subject).toBe('Welcome, Ada!');
    expect(provider.sent[0]?.text).toBe('Hi Ada');
  });

  it('keeps the message subject verbatim and never fills it in', async () => {
    const provider = new RecordingProvider();
    const engine = new TemplateEngine({
      welcome: { text: 'Hi {{ name }}', subject: 'Template {{ name }}' },
    });
    const svc = new MailService(provider, engine, { defaultFrom: 'x@x.com' });
    await svc.sendTemplate(
      'welcome',
      { to: 'u@x.com', subject: 'Literal {{ name }}' },
      { name: 'Ada' },
    );
    expect(provider.sent[0]?.subject).toBe('Literal {{ name }}');
  });

  it('refuses when neither the message nor the template gives a subject', async () => {
    const provider = new RecordingProvider();
    const engine = new TemplateEngine({ welcome: { text: 'Hi' } });
    const svc = new MailService(provider, engine, { defaultFrom: 'x@x.com' });
    await expect(svc.sendTemplate('welcome', { to: 'u@x.com' }, {})).rejects.toThrow(
      'Mail subject must be a string; received undefined',
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('still refuses a non-string subject from the message', async () => {
    const provider = new RecordingProvider();
    const engine = new TemplateEngine({ welcome: { text: 'Hi', subject: 'Template' } });
    const svc = new MailService(provider, engine, { defaultFrom: 'x@x.com' });
    await expect(
      svc.sendTemplate('welcome', { to: 'u@x.com', subject: 42 as never }, {}),
    ).rejects.toThrow('Mail subject must be a string');
    expect(provider.sent).toHaveLength(0);
  });
});

describe('MailService.sendTemplate — component arm (M102)', () => {
  const Body: Component<{ name: string }> = (p) => `<p>${p.name}</p>`;
  const Text: Component<{ name: string }> = (p) => `Hi ${p.name}`;

  it('renders both bodies through the view engine and reaches the provider', async () => {
    const provider = new RecordingProvider();
    const view: IViewEngine = {
      render: <P>(component: Component<P>, props: P) => Promise.resolve(String(component(props))),
    };
    const engine = new TemplateEngine({ welcome: { view: Body, text: Text } }, view);
    const svc = new MailService(provider, engine, { defaultFrom: 'noreply@myapp.com' });

    await svc.sendTemplate('welcome', { to: 'u@x.com', subject: 'Welcome' }, { name: 'Ada' });

    const sent = provider.sent[0];
    expect(sent?.from).toBe('noreply@myapp.com');
    expect(sent?.subject).toBe('Welcome');
    expect(sent?.html).toBe('<p>Ada</p>');
    expect(sent?.text).toBe('Hi Ada');
  });

  it('never reaches the provider when the view engine rejects (short-circuit)', async () => {
    const provider = new RecordingProvider();
    const view: IViewEngine = {
      render: () => Promise.reject(new Error('render failed')),
    };
    const engine = new TemplateEngine({ welcome: { view: Body } }, view);
    const svc = new MailService(provider, engine, { defaultFrom: 'x@x.com' });

    await expect(
      svc.sendTemplate('welcome', { to: 'u@x.com', subject: 'W' }, { name: 'Ada' }),
    ).rejects.toThrow('render failed');
    expect(provider.sent).toHaveLength(0);
  });
});

/** Asserts the constructor refuses with a message naming `expected`. */
function refusedAtConstruction(build: () => unknown, expected: string): void {
  expect(build).toThrow(expected);
}

describe('MailService constructor — interceptors and event sink', () => {
  const engine = (): TemplateEngine => new TemplateEngine({ file: { text: 'body' } });

  it.each([
    { label: '{}', make: () => ({}) },
    { label: 'text', make: () => 'nope' },
    { label: 'a number', make: () => 42 },
    { label: 'null', make: () => null },
    { label: 'a promise', make: () => Promise.resolve() },
  ])('refuses interceptors that are $label, naming the option', ({ make }) => {
    const value = make();
    refusedAtConstruction(
      () =>
        new MailService(new RecordingProvider(), engine(), {
          interceptors: [value] as never,
        }),
      'interceptors[0]',
    );
  });

  it.each([
    { label: '{}', make: () => ({}) },
    { label: 'text', make: () => 'nope' },
    { label: 'a number', make: () => 42 },
    { label: 'null', make: () => null },
    { label: 'a promise', make: () => Promise.resolve() },
  ])('refuses an event sink that is $label, naming the option', ({ make }) => {
    const value = make();
    refusedAtConstruction(
      () =>
        new MailService(new RecordingProvider(), engine(), {
          onEvent: value as never,
        }),
      'onEvent',
    );
  });

  it('refuses an interceptors value that is no list, naming the option', () => {
    refusedAtConstruction(
      () =>
        new MailService(new RecordingProvider(), engine(), {
          interceptors: 'nope' as never,
        }),
      "'interceptors' must be a list of functions",
    );
  });

  it('keeps interceptors left out, undefined, empty, and a working sink and interceptor, working', async () => {
    const provider = new RecordingProvider();
    const events: string[] = [];
    const svc = new MailService(provider, engine(), {
      interceptors: [(message) => ({ ...message, subject: `Interceptor — ${message.subject}` })],
      onEvent: (event) => {
        events.push(event.type);
        return Promise.resolve();
      },
    });
    await svc.send({ from: 'a@x.com', to: 'b@x.com', subject: 'Hello', text: 'body' });
    // The interceptor ran, in order, before the provider saw the message.
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]?.subject).toBe('Interceptor — Hello');
    // The sink received the lifecycle events of the send.
    expect(events).toEqual(['sending', 'sent']);

    // Left out, undefined and empty all keep sending without any of them.
    const without: readonly MailServiceOptions[] = [
      {},
      { interceptors: undefined, onEvent: undefined } as unknown as MailServiceOptions,
      { interceptors: [] },
    ];
    for (const options of without) {
      const plain = new MailService(new RecordingProvider(), engine(), options);
      await expect(
        plain.send({ from: 'a@x.com', to: 'b@x.com', subject: 'Hello', text: 'body' }),
      ).resolves.toEqual({ rejected: [] });
    }
  });
});
