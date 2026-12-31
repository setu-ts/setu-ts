/**
 * The one-address rule over every address field, the default sender, message
 * headers, and the `MailSendResult` a send reports — including the one warn
 * line refused recipients produce.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { ILogger, MailEvent, MailMessage, MailSendResult } from '@setu-ts/common';

import { MailService } from '../../src/services/mail-service.ts';
import { TemplateEngine } from '../../src/templates/template-engine.ts';
import { MailPlugin } from '../../src/plugin/mail-plugin.ts';
import type { MailProvider, OutgoingMail } from '../../src/interfaces/index.ts';

/** Records every message handed to the provider, in order. */
class RecordingProvider implements MailProvider {
  readonly sent: OutgoingMail[] = [];
  /** The answer the next send gives; `{ rejected: [] }` unless set. */
  answer: MailSendResult = { rejected: [] };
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
    return Promise.resolve(this.answer);
  }
}

// Compile-time pin: the service keeps the PRECISE result — its return type
// must be assignable to Promise<MailSendResult>, which IMailer's `| void`
// union would not be. The cast is type-only; the value is never used.
const preciseSend = null as unknown as ReturnType<MailService['send']>;
const preciseSendTemplate = null as unknown as ReturnType<MailService['sendTemplate']>;
const checkSend: Promise<MailSendResult> = preciseSend;
const checkSendTemplate: Promise<MailSendResult> = preciseSendTemplate;
void checkSend;
void checkSendTemplate;

const engine = (): TemplateEngine => new TemplateEngine({ tpl: { text: 'BODY' } });
const service = (
  provider: MailProvider = new RecordingProvider(),
  options?: {
    defaultFrom?: string;
    logger?: ILogger;
    onEvent?: (event: MailEvent) => Promise<void>;
  },
): MailService =>
  new MailService(provider, engine(), {
    ...(options?.defaultFrom === undefined ? {} : { defaultFrom: options.defaultFrom }),
    ...(options?.logger === undefined ? {} : { logger: options.logger }),
    ...(options?.onEvent === undefined ? {} : { onEvent: options.onEvent }),
  });

/** Address values that are not ONE address, in a form no mailer should take. */
const NOT_ONE_ADDRESS: readonly string[] = [
  'a@x.test, b@x.test',
  'a@x.test; b@x.test',
  'a@x.test b@x.test',
  'A <a@x.test>, B <b@x.test>',
  'team: a@x.test;',
  'nope',
  '@x.test',
  'a@x.test\nBcc: e@x.test',
  'a@x.test\u2028Bcc: e@x.test',
  `${'a'.repeat(248)}@x.test`,
];

/**
 * The refusal every address field produces, with the field's name. Only a
 * recipient field is told to pass a list for several people: a message has
 * one sender.
 */
const oneAddress = (field: string, entry?: number): TypeError =>
  new TypeError(
    `Mail ${field}${entry === undefined ? '' : ` entry ${entry}`} must be one address, ` +
      'such as a@example.com or "Name" <a@example.com>' +
      (field === 'from' ? '' : '; pass a list for several people'),
  );

describe('one address per value — refusals through every field', () => {
  const cases: readonly {
    readonly label: string;
    readonly field: string;
    readonly entry?: number;
    readonly message: (value: unknown) => MailMessage;
  }[] = [
    {
      label: 'from',
      field: 'from',
      message: (value) => ({ to: 'to@x.test', from: value as string, subject: 's' }),
    },
    { label: 'to', field: 'to', message: (value) => ({ to: value as string, subject: 's' }) },
    {
      label: 'to list entry',
      field: 'to',
      entry: 1,
      message: (value) => ({ to: ['ok@x.test', value as string], subject: 's' }),
    },
    {
      label: 'cc',
      field: 'cc',
      entry: 0,
      message: (value) => ({ to: 'to@x.test', cc: [value as string], subject: 's' }),
    },
    {
      label: 'cc list entry',
      field: 'cc',
      entry: 1,
      message: (value) => ({ to: 'to@x.test', cc: ['ok@x.test', value as string], subject: 's' }),
    },
    {
      label: 'bcc',
      field: 'bcc',
      entry: 0,
      message: (value) => ({ to: 'to@x.test', bcc: [value as string], subject: 's' }),
    },
    {
      label: 'bcc list entry',
      field: 'bcc',
      entry: 1,
      message: (value) => ({ to: 'to@x.test', bcc: ['ok@x.test', value as string], subject: 's' }),
    },
    {
      label: 'replyTo',
      field: 'replyTo',
      message: (value) => ({ to: 'to@x.test', replyTo: value as string, subject: 's' }),
    },
    {
      label: 'replyTo list entry',
      field: 'replyTo',
      entry: 1,
      message: (value) => ({
        to: 'to@x.test',
        replyTo: ['ok@x.test', value as string],
        subject: 's',
      }),
    },
  ];

  for (const { label, field, entry, message } of cases) {
    it.each(NOT_ONE_ADDRESS)(`refuses %j as ${label}`, async (value) => {
      const provider = new RecordingProvider();
      const svc = service(provider, { defaultFrom: 'from@x.test' });
      await expect(svc.send(message(value))).rejects.toThrow(oneAddress(field, entry));
      expect(provider.sent).toHaveLength(0);
    });
  }

  it('refuses a replyTo list that names no address, and keeps an absent and a filled one working', async () => {
    const provider = new RecordingProvider();
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    await expect(svc.send({ to: 'to@x.test', replyTo: [], subject: 's' })).rejects.toThrow(
      'Mail replyTo must name at least one address',
    );
    // The shape rules follow `to`: no holes, strings only.
    await expect(
      svc.send({ to: 'to@x.test', replyTo: ['a@x.test'], subject: 's' }),
    ).resolves.toEqual({ rejected: [] });
    const holed = ['a@x.test'];
    holed.length = 2;
    delete (holed as unknown as { 1?: string })[1];
    await expect(svc.send({ to: 'to@x.test', replyTo: holed, subject: 's' })).rejects.toThrow(
      'Mail replyTo must be a list without holes',
    );
    await expect(svc.send({ to: 'to@x.test', replyTo: 5 as never, subject: 's' })).rejects.toThrow(
      'Mail replyTo must be a string or a list',
    );
    await expect(
      svc.send({ to: 'to@x.test', replyTo: [5] as never, subject: 's' }),
    ).rejects.toThrow('Mail replyTo entries must be strings');
  });

  it('keeps the old blank refusals for from, to and an empty list', async () => {
    const provider = new RecordingProvider();
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    await expect(svc.send({ to: 'to@x.test', from: '   ', subject: 's' })).rejects.toThrow(
      'Mail from must not be blank',
    );
    await expect(svc.send({ to: '   ', subject: 's' })).rejects.toThrow(
      'Mail to must name at least one address',
    );
    await expect(svc.send({ to: [], subject: 's' })).rejects.toThrow(
      'Mail to must name at least one address',
    );
    // A blank entry is refused as not one address, not as blank.
    await expect(svc.send({ to: ['ok@x.test', '  '], subject: 's' })).rejects.toThrow(
      oneAddress('to', 1),
    );
    expect(provider.sent).toHaveLength(0);
  });

  it('never puts a refused value in the message', async () => {
    const provider = new RecordingProvider();
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    const secret = 'boss@x.test, hidden@x.test';
    let shown = '';
    try {
      await svc.send({ to: secret, subject: 's' });
    } catch (error) {
      shown = (error as Error).message;
    }
    expect(shown).not.toContain(secret);
    expect(shown).not.toContain('boss@');
    expect(shown).not.toContain('hidden@');
    expect(provider.sent).toHaveLength(0);
  });

  it('offers a list for several people only on recipient fields, never on the sender', async () => {
    const provider = new RecordingProvider();
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    const messageOf = (message: MailMessage): Promise<string> =>
      svc.send(message).then(
        () => '',
        (error: Error) => error.message,
      );
    const sender = await messageOf({
      to: 'to@x.test',
      from: 'a@x.test, b@x.test',
      subject: 's',
    });
    expect(sender).toContain('Mail from must be one address');
    expect(sender).not.toContain('pass a list');
    const recipientFields = [
      { to: 'a@x.test, b@x.test', subject: 's' },
      { to: 'to@x.test', cc: ['a@x.test, b@x.test'], subject: 's' },
      { to: 'to@x.test', bcc: ['a@x.test, b@x.test'], subject: 's' },
      { to: 'to@x.test', replyTo: ['a@x.test, b@x.test'], subject: 's' },
    ] satisfies MailMessage[];
    for (const message of recipientFields) {
      expect(await messageOf(message)).toContain('pass a list for several people');
    }
  });
});

describe('one address per value — accepted values pass on trimmed', () => {
  it('trims from, a lone to, list entries and replyTo, on the message the provider receives', async () => {
    const provider = new RecordingProvider();
    const svc = service(provider);
    await svc.send({
      from: '  Shop <shop@x.test>  ',
      to: ['  a@x.test ', ' b@x.test'],
      cc: [' c@x.test'],
      bcc: [' d@x.test'],
      replyTo: '  help@x.test  ',
      subject: 's',
    });
    expect(provider.sent[0]).toMatchObject({
      from: 'Shop <shop@x.test>',
      to: ['a@x.test', 'b@x.test'],
      cc: ['c@x.test'],
      bcc: ['d@x.test'],
      replyTo: 'help@x.test',
    });
    await svc.send({
      from: 'from@x.test',
      to: '  to@x.test  ',
      replyTo: [' r1@x.test ', 'r2@x.test'],
      subject: 's',
    });
    expect(provider.sent[1]).toMatchObject({
      to: 'to@x.test',
      replyTo: ['r1@x.test', 'r2@x.test'],
    });
  });

  it('trims the configured default sender before it is used', async () => {
    const provider = new RecordingProvider();
    const svc = service(provider, { defaultFrom: '  default@x.test  ' });
    await svc.send({ to: 'to@x.test', subject: 's' });
    expect(provider.sent[0]?.from).toBe('default@x.test');
  });
});

describe('the default sender is one address', () => {
  // A message has one sender: neither refusal offers a list.
  const refusal = new TypeError(
    'defaults.from must be one address, such as a@example.com or "Name" <a@example.com>',
  );

  it.each(NOT_ONE_ADDRESS)('the service constructor refuses %j, naming defaults.from', (value) => {
    expect(() => service(new RecordingProvider(), { defaultFrom: value })).toThrow(refusal);
  });

  it.each(NOT_ONE_ADDRESS)('MailPlugin refuses %j at creation with the same text', (value) => {
    expect(() => MailPlugin({ defaults: { from: value } })).toThrow(refusal);
  });

  it('accepts a named default sender and omits the option when absent', () => {
    expect(() => MailPlugin({ defaults: { from: 'Shop <shop@x.test>' } })).not.toThrow();
    expect(() => MailPlugin({ defaults: {} })).not.toThrow();
    expect(() => MailPlugin()).not.toThrow();
    expect(() =>
      service(new RecordingProvider(), { defaultFrom: 'no-reply <noreply@x.test>' }),
    ).not.toThrow();
  });
});

describe('headers', () => {
  const withHeaders = async (headers: unknown): Promise<OutgoingMail | undefined> => {
    const provider = new RecordingProvider();
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    await svc.send({
      to: 'to@x.test',
      subject: 's',
      headers: headers as NonNullable<MailMessage['headers']>,
    });
    return provider.sent[0];
  };

  it('passes accepted headers on, copied once, so a later caller edit has no effect', async () => {
    const headers: Record<string, string> = {
      'List-Unsubscribe': '<https://x.test/unsub/a1b2>, <mailto:unsub@x.test>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Trace': 't-1',
    };
    const sent = await withHeaders(headers);
    expect(sent?.headers).toEqual(headers);
    // The copy is not the caller's object.
    expect(sent?.headers).not.toBe(headers);
    headers['X-Trace'] = 'forged-after-send';
    expect(sent?.headers?.['X-Trace']).toBe('t-1');
  });

  it('a __proto__ entry stays a harmless header', async () => {
    const sent = await withHeaders(
      JSON.parse('{"X-Trace": "t", "__proto__": "injected"}') as Record<string, string>,
    );
    // JSON.parse keeps `__proto__` as an own key; an object literal would set
    // the prototype instead, so the expectation is built the same way.
    expect(sent?.headers).toEqual(JSON.parse('{"X-Trace": "t", "__proto__": "injected"}'));
    expect(Object.getPrototypeOf(sent?.headers)).toBe(Object.prototype);
    // Nothing leaked where a prototype write would have gone.
    expect(({} as Record<string, unknown>).injected).toBeUndefined();
  });

  it('absent headers stay absent', async () => {
    const sent = await withHeaders(undefined);
    expect(sent?.headers).toBeUndefined();
  });

  it.each([
    'from',
    'From',
    'FROM',
    'sender',
    'Sender',
    'to',
    'To',
    'cc',
    'CC',
    'bcc',
    'BCC',
    'reply-to',
    'Reply-To',
    'subject',
    'Subject',
    'date',
    'Date',
    'message-id',
    'Message-ID',
    'mime-version',
    'Mime-Version',
    'return-path',
    'Return-Path',
    'content-type',
    'Content-Type',
    'CONTENT-TRANSFER-ENCODING',
    'content-disposition',
  ])('refuses the reserved header %j, in any casing', async (name) => {
    await expect(withHeaders({ [name]: 'forged' })).rejects.toThrow(
      `Mail headers cannot set the header "${name.toLowerCase()}"; the message sets it`,
    );
  });

  it.each([
    ['a space', 'Has Space'],
    ['a colon', 'Has:Colon'],
    ['a quote', 'Has"Quote'],
    ['a paren', 'Has(Paren)'],
    ['a slash', 'Has/Slash'],
    ['an empty name', ''],
  ])('refuses a header name with %s, saying its position and not the name', async (_, name) => {
    await expect(withHeaders({ OK: 'fine', [name]: 'v' })).rejects.toThrow(
      'Mail headers entry 1 must be a valid header name',
    );
  });

  it('refuses a value with a control character or a line separator, naming the header and never the value', async () => {
    for (const [name, value] of [
      ['X-Trace', 'a\rb'],
      ['X-Trace', 'a\nb'],
      ['X-Trace', 'a\r\nb'],
      ['X-Trace', 'a\u0000b'],
      ['X-Trace', 'a\u2028b'],
      ['X-Trace', 'a\u2029b'],
      ['X-Trace', 5],
      ['X-Trace', null],
    ] as const) {
      await expect(withHeaders({ [name]: value as string })).rejects.toThrow(
        'Mail header "x-trace" must be a string with no control character or line separator',
      );
    }
  });

  it('refuses two names equal without case, naming the header', async () => {
    await expect(withHeaders({ 'X-Trace': 'a', 'x-trace': 'b' })).rejects.toThrow(
      'Mail headers sets the header "x-trace" twice (compared without case)',
    );
  });

  it.each([
    ['a list', []],
    ['null', null],
    ['a string', 'X-Trace: t'],
    ['a number', 5],
    // A non-plain object is refused, not read as "no headers": its entries
    // would otherwise silently disappear (a Map's keys are not own fields).
    ['a Map', new Map([['X-Trace', 't']])],
    ['a Date', new Date(0)],
    [
      'a class instance',
      new (class Headers {
        XTrace = 't';
      })(),
    ],
    ['a function', () => ({})],
  ])('refuses headers that are %s', async (_, value) => {
    await expect(withHeaders(value)).rejects.toThrow('Mail headers must be a plain record');
  });

  it('accepts a null-prototype record, copied like any other', async () => {
    const headers: Record<string, string> = Object.create(null) as Record<string, string>;
    headers['X-Trace'] = 't';
    const sent = await withHeaders(headers);
    expect(sent?.headers).toEqual({ 'X-Trace': 't' });
    expect(sent?.headers).not.toBe(headers);
    headers['X-Trace'] = 'forged-after-send';
    expect(sent?.headers?.['X-Trace']).toBe('t');
  });
});

describe('the send result and the refused-recipients warning', () => {
  it('resolves with the provider answer, normalised and frozen; sendTemplate too', async () => {
    const provider = new RecordingProvider();
    provider.answer = {
      rejected: ['b@x.test', 42, null, 'c@x.test'] as unknown as string[],
      messageId: '<m@x.test>',
    };
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    const result = await svc.send({ to: ['a@x.test', 'b@x.test', 'c@x.test'], subject: 's' });
    expect(result).toEqual({ rejected: ['b@x.test', 'c@x.test'], messageId: '<m@x.test>' });
    expect(Object.isFrozen(result.rejected)).toBe(true);
    // A copy: the provider can change its own list afterwards with no effect.
    (provider.answer.rejected as string[]).push('late@x.test');
    expect(result.rejected).toEqual(['b@x.test', 'c@x.test']);

    provider.answer = { rejected: ['b@x.test'], messageId: '<m@x.test>' };
    const templateResult = await svc.sendTemplate(
      'tpl',
      { to: ['a@x.test', 'b@x.test'], subject: 's' },
      {},
    );
    expect(templateResult).toEqual({ rejected: ['b@x.test'], messageId: '<m@x.test>' });
  });

  it('names a refused address as the message spells it', async () => {
    const provider = new RecordingProvider();
    provider.answer = {
      rejected: ['Bad@example.com', 'bad2@xn--bcher-kva.example', 'unknown@x.test'],
    };
    const { rejected } = await service(provider, { defaultFrom: 'from@x.test' }).send({
      to: ['Bob <Bad@EXAMPLE.com>', 'good@x.test'],
      bcc: ['"q" <bad2@bücher.example>'],
      subject: 's',
    });
    expect(rejected).toEqual(['Bad@EXAMPLE.com', 'bad2@bücher.example', 'unknown@x.test']);
  });

  it.each([
    ['one recipient', { to: 'B <b@x.test>' }, ['b@x.test']],
    [
      'all three fields',
      { to: ['a@x.test'], cc: ['b@x.test'], bcc: ['c@x.test', 'a@X.test'] },
      ['a@x.test', 'b@x.test', 'c@x.test'],
    ],
  ])('rejects when every recipient was refused: %s', async (_label, recipients, rejected) => {
    const provider = new RecordingProvider();
    provider.answer = { rejected };
    const events: string[] = [];
    const svc = service(provider, {
      defaultFrom: 'from@x.test',
      onEvent: (event) => {
        events.push(event.type);
        return Promise.resolve();
      },
    });
    await expect(svc.send({ ...recipients, subject: 's' })).rejects.toThrow('every recipient');
    expect(events).toEqual(['sending', 'failed']);
  });

  it.each(['html', 'text'] as const)('refuses a %s body that is not text', async (field) => {
    const provider = new RecordingProvider();
    const message = { to: 'a@x.test', subject: 's', [field]: { path: '/some/file' } };
    await expect(
      service(provider, { defaultFrom: 'from@x.test' }).send(message as unknown as MailMessage),
    ).rejects.toThrow(`Mail ${field} must be a string`);
    expect(provider.sent).toHaveLength(0);
  });

  it('keeps a messageId only when it is a non-empty string', async () => {
    const provider = new RecordingProvider();
    provider.answer = { rejected: [], messageId: '' };
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    expect(await svc.send({ to: 'a@x.test', subject: 's' })).toEqual({ rejected: [] });
    provider.answer = undefined as unknown as MailSendResult;
    expect(await svc.send({ to: 'a@x.test', subject: 's' })).toEqual({ rejected: [] });
    provider.answer = { rejected: [], messageId: '<m@x.test>' };
    expect(await svc.send({ to: 'a@x.test', subject: 's' })).toEqual({
      rejected: [],
      messageId: '<m@x.test>',
    });
  });

  it('a transport answering something else entirely reports an empty refusal list', async () => {
    const provider = new RecordingProvider();
    provider.answer = 'delivered' as unknown as MailSendResult;
    const svc = service(provider, { defaultFrom: 'from@x.test' });
    expect(await svc.send({ to: 'a@x.test', subject: 's' })).toEqual({ rejected: [] });
  });

  it('warns once with the count and the id, and no address anywhere in the log', async () => {
    const warns: Array<{ message: string; data?: Record<string, unknown> }> = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (message: string, data?: Record<string, unknown>) => {
        // exactOptionalPropertyTypes: omit `data` rather than assign undefined.
        warns.push(data === undefined ? { message } : { message, data });
      },
      error: () => {},
    } as unknown as ILogger;
    const provider = new RecordingProvider();
    provider.answer = { rejected: ['secret-b@x.test', 'secret-c@x.test'], messageId: '<m@x.test>' };
    const svc = service(provider, { defaultFrom: 'from@x.test', logger });
    await svc.send({ to: ['a@x.test', 'secret-b@x.test', 'secret-c@x.test'], subject: 's' });
    expect(warns).toHaveLength(1);
    expect(warns[0]?.message).toBe(
      'The mail server refused some recipients; the others were sent the message',
    );
    expect(warns[0]?.data).toEqual({ refused: 2, messageId: '<m@x.test>' });
    expect(JSON.stringify(warns)).not.toContain('secret-b@');
    expect(JSON.stringify(warns)).not.toContain('secret-c@');
    expect(JSON.stringify(warns)).not.toContain('a@x.test');
  });

  it('warns without a messageId when the provider gave none, and not at all for an empty list', async () => {
    const warns: unknown[] = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (message: string, data?: Record<string, unknown>) => {
        warns.push([message, data]);
      },
      error: () => {},
    } as unknown as ILogger;
    const provider = new RecordingProvider();
    provider.answer = { rejected: ['b@x.test'] };
    const svc = service(provider, { defaultFrom: 'from@x.test', logger });
    await svc.send({ to: ['a@x.test', 'b@x.test'], subject: 's' });
    expect(warns).toEqual([
      ['The mail server refused some recipients; the others were sent the message', { refused: 1 }],
    ]);
    provider.answer = { rejected: [], messageId: '<m@x.test>' };
    await svc.send({ to: 'a@x.test', subject: 's' });
    expect(warns).toHaveLength(1);
  });

  it('a logger that throws never changes the outcome', async () => {
    const provider = new RecordingProvider();
    provider.answer = { rejected: ['b@x.test'], messageId: '<m@x.test>' };
    const svc = service(provider, {
      defaultFrom: 'from@x.test',
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {
          throw new Error('logger down');
        },
        error: () => {},
      } as unknown as ILogger,
    });
    expect(await svc.send({ to: ['a@x.test', 'b@x.test'], subject: 's' })).toEqual({
      rejected: ['b@x.test'],
      messageId: '<m@x.test>',
    });
  });

  it('a cancelled send resolves with an empty refusal list, no id and no warning', async () => {
    const warns: unknown[] = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (message: string) => {
        warns.push(message);
      },
      error: () => {},
    } as unknown as ILogger;
    const provider = new RecordingProvider();
    const svc = new MailService(provider, engine(), {
      defaultFrom: 'from@x.test',
      logger,
      interceptors: [() => false],
    });
    expect(await svc.send({ to: 'a@x.test', subject: 's' })).toEqual({ rejected: [] });
    expect(warns).toEqual([]);
    expect(provider.sent).toHaveLength(0);
  });
});

describe('the sent event names refused recipients only when there are some', () => {
  const sentEvents = async (
    answer: MailSendResult,
  ): Promise<{ events: MailEvent[]; result: MailSendResult; provider: RecordingProvider }> => {
    const events: MailEvent[] = [];
    const provider = new RecordingProvider();
    provider.answer = answer;
    const svc = service(provider, {
      defaultFrom: 'from@x.test',
      onEvent: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    });
    const result = await svc.send({
      to: ['a@x.test', 'b@x.test', 'c@x.test'],
      cc: ['cc@x.test'],
      subject: 's',
    });
    return { events, result, provider };
  };

  it('carries no rejected field when the server took everyone', async () => {
    const { events } = await sentEvents({ rejected: [] });
    expect(events.map((event) => event.type)).toEqual(['sending', 'sent']);
    const sent = events[1];
    expect(sent?.type).toBe('sent');
    expect(sent).not.toHaveProperty('rejected');
  });

  it('carries the refused addresses as its own frozen copy, and still names everyone addressed', async () => {
    const answer: MailSendResult = { rejected: ['b@x.test', 'c@x.test'], messageId: '<m@x.test>' };
    const { events, result, provider } = await sentEvents(answer);
    const sent = events[1];
    expect(sent?.type).toBe('sent');
    if (sent?.type !== 'sent') throw new Error('expected a sent event');
    expect(sent.rejected).toEqual(['b@x.test', 'c@x.test']);
    // A copy: neither the result's list nor the provider's own array.
    expect(sent.rejected).not.toBe(result.rejected);
    expect(sent.rejected).not.toBe(answer.rejected);
    expect(Object.isFrozen(sent.rejected)).toBe(true);
    (answer.rejected as string[]).push('late@x.test');
    expect(sent.rejected).toEqual(['b@x.test', 'c@x.test']);
    // The envelope still names everyone the mail was addressed to.
    expect(sent.envelope.to).toEqual(['a@x.test', 'b@x.test', 'c@x.test']);
    expect(sent.envelope.cc).toEqual(['cc@x.test']);
    expect(provider.sent).toHaveLength(1);
  });
});
