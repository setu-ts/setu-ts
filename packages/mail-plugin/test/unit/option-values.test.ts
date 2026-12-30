import { describe, expect, it } from 'vitest';

import type { Component, ILogger, MailEvent } from '@setu-ts/common';

import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  LogProvider,
  MailPlugin,
  MailService,
  SendGridProvider,
  SesProvider,
  SmtpProvider,
  TemplateEngine,
} from '../../src/index.ts';
import type {
  LogProviderOptions,
  MailEventOptions,
  MailPluginOptions,
  SendGridProviderOptions,
  SesProviderOptions,
  SmtpProviderOptions,
  SmtpRuntime,
} from '../../src/index.ts';
import type { MailProvider, OutgoingMail } from '../../src/interfaces/index.ts';
import { RecordingMailProvider } from '../fixtures/recording-mail-provider.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept: readonly string[];
      control: unknown;
      below?: unknown;
      above?: unknown;
      extraRefused?: readonly unknown[];
    }
  | { skip: string };

function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
  display: (key: string) => string = (key) => key,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          const value = input.make();
          if (value instanceof Promise) void value.catch(() => undefined);
          expect(() => build(key, value), input.label).toThrow(display(key));
        }
        for (const value of row.extraRefused ?? []) {
          expect(() => build(key, value)).toThrow(display(key));
        }
        if (row.below !== undefined) {
          expect(() => build(key, row.below)).toThrow(display(key));
        }
        if (row.above !== undefined) {
          expect(() => build(key, row.above)).toThrow(display(key));
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const booleanCase = { kind: 'boolean', accept: ['undefined'], control: true } as const;
const textCase = { kind: 'text', accept: ['undefined'], control: 'name' } as const;
const objectAccept = [
  'undefined',
  'empty record',
  'class instance',
  'marked invalid key',
  'marked record',
] as const;
const timerNoZero = {
  kind: 'timerMs',
  accept: ['undefined'],
  control: 5000,
  below: 0,
  above: 2147483648,
} as const;
const portCase = {
  kind: 'number',
  accept: ['undefined', 'one'],
  control: 587,
  below: 0,
  above: 65536,
  extraRefused: [1.5],
} as const;
const requestTimeoutCase = {
  kind: 'number',
  accept: ['undefined', 'zero', 'fraction', 'one'],
  control: 5000,
  below: -1,
  above: 2147483648,
} as const;

const smtpRuntime: SmtpRuntime = {
  dns: {
    resolveHost: () => Promise.resolve(['127.0.0.1']),
    resolveSrv: () => Promise.resolve([]),
  },
  hrtime: () => 0,
};

const smtpTable: Record<keyof Required<SmtpProviderOptions>, Case> = {
  host: textCase,
  port: portCase,
  secure: booleanCase,
  auth: {
    kind: 'object',
    accept: ['undefined'],
    control: { user: 'u', pass: 'p' },
    extraRefused: [
      {},
      { user: 'u' },
      { pass: 'p' },
      { user: '', pass: 'p' },
      { user: 'u', pass: '' },
      { user: 5, pass: 'p' },
    ],
  },
  transport: {
    kind: 'object',
    accept: [...objectAccept],
    control: { sendMail: () => Promise.resolve({}) },
  },
  requireTls: booleanCase,
  tls: {
    kind: 'object',
    accept: [...objectAccept],
    control: { minVersion: 'TLSv1.2' },
  },
  connectionTimeoutMs: timerNoZero,
  greetingTimeoutMs: timerNoZero,
  socketTimeoutMs: timerNoZero,
  dnsTtlMs: {
    kind: 'number',
    accept: ['undefined', 'zero', 'fraction', 'one'],
    control: 1000,
    below: -1,
  },
};

cases<SmtpProviderOptions>('Smtp provider options via MailPlugin', smtpTable, (key, value) =>
  MailPlugin({
    provider: 'smtp',
    options: { host: 'smtp.example.com', [key]: value },
  } as unknown as MailPluginOptions),
);

cases<SmtpProviderOptions>(
  'Smtp provider options via SmtpProvider',
  smtpTable,
  (key, value) =>
    new SmtpProvider(
      { host: 'smtp.example.com', [key]: value } as unknown as SmtpProviderOptions,
      smtpRuntime,
    ),
);

function sesBase(key: string, value: unknown): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  if (key === 'accessKeyId' && value !== undefined) base.secretAccessKey = 'secret';
  if (key === 'secretAccessKey' && value !== undefined) base.accessKeyId = 'key';
  return base;
}

const sesTable: Record<keyof Required<SesProviderOptions>, Case> = {
  region: textCase,
  accessKeyId: textCase,
  secretAccessKey: textCase,
  endpoint: textCase,
  requestTimeoutMs: requestTimeoutCase,
  timing: { skip: 'timing is not checked' },
  client: {
    kind: 'object',
    accept: [...objectAccept],
    control: { sendEmail: () => Promise.resolve() },
  },
};

cases<SesProviderOptions>('Ses provider options via MailPlugin', sesTable, (key, value) =>
  MailPlugin({
    provider: 'ses',
    options: { ...sesBase(key, value), [key]: value },
  } as unknown as MailPluginOptions),
);

cases<SesProviderOptions>(
  'Ses provider options via SesProvider',
  sesTable,
  (key, value) =>
    new SesProvider({ ...sesBase(key, value), [key]: value } as unknown as SesProviderOptions),
);

const sendGridTable: Record<keyof Required<SendGridProviderOptions>, Case> = {
  apiKey: textCase,
  endpoint: textCase,
  http: { kind: 'func', accept: ['undefined'], control: () => Promise.resolve(new Response()) },
  requestTimeoutMs: requestTimeoutCase,
  timing: { skip: 'timing is not checked' },
};

cases<SendGridProviderOptions>(
  'SendGrid provider options via MailPlugin',
  sendGridTable,
  (key, value) =>
    MailPlugin({
      provider: 'sendgrid',
      options: { apiKey: 'key', [key]: value },
    } as unknown as MailPluginOptions),
);

cases<SendGridProviderOptions>(
  'SendGrid provider options via SendGridProvider',
  sendGridTable,
  (key, value) =>
    new SendGridProvider({ apiKey: 'key', [key]: value } as unknown as SendGridProviderOptions),
);

const logTable: Record<keyof Required<LogProviderOptions>, Case> = {
  logger: { skip: 'logger is not checked' },
  sink: { kind: 'func', accept: ['undefined'], control: () => undefined },
};

cases<LogProviderOptions>('Log provider options via MailPlugin', logTable, (key, value) =>
  MailPlugin({ provider: 'log', options: { [key]: value } as LogProviderOptions }),
);

cases<LogProviderOptions>(
  'Log provider options via LogProvider',
  logTable,
  (key, value) => new LogProvider({ [key]: value } as LogProviderOptions),
);

cases<MailPluginOptions>(
  'MailPlugin options',
  {
    provider: { kind: 'oneOf', accept: ['undefined'], control: 'log' },
    options: { kind: 'object', accept: [...objectAccept], control: {} },
    defaults: { kind: 'object', accept: [...objectAccept], control: { from: 'a@x.com' } },
    templates: { skip: 'covered by the template tests below' },
    interceptors: {
      kind: 'functionList',
      accept: ['undefined'],
      control: [(message: unknown) => message],
    },
    events: { kind: 'object', accept: [...objectAccept], control: {} },
  },
  (key, value) => MailPlugin({ provider: 'log', [key]: value } as unknown as MailPluginOptions),
);

cases<MailEventOptions>(
  'Mail event options',
  {
    maxPending: {
      kind: 'number',
      accept: ['undefined', 'one'],
      control: 100,
      below: 0,
      extraRefused: [1.5],
    },
    listenerTimeoutMs: timerNoZero,
    drainTimeoutMs: timerNoZero,
  },
  (key, value) => MailPlugin({ events: { [key]: value } as unknown as MailEventOptions }),
  (key) => `events.${key}`,
);

describe('smtp auth credentials', () => {
  const builds = [
    (auth: unknown) => new SmtpProvider({ auth } as unknown as SmtpProviderOptions),
    (auth: unknown) =>
      MailPlugin({ provider: 'smtp', options: { host: 'smtp.example.com', auth } as never }),
  ];
  for (const [index, build] of builds.entries()) {
    it(`accepts a password with spaces at the edges (${index})`, () => {
      expect(() => build({ user: 'u', pass: ' p ' })).not.toThrow();
    });
    it(`refuses an empty or non-string password without showing it (${index})`, () => {
      for (const pass of ['', 5]) {
        let message = '';
        try {
          build({ user: 'u', pass });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain('auth.pass');
        if (pass === 5) expect(message).not.toContain('5');
        expect(() => build({ user: 'u', pass })).toThrow(TypeError);
      }
    });
  }
});

describe('ses credentials go together', () => {
  const builds = [
    (options: unknown) => new SesProvider(options as SesProviderOptions),
    (options: unknown) => MailPlugin({ provider: 'ses', options } as unknown as MailPluginOptions),
  ];
  for (const [index, build] of builds.entries()) {
    it(`refuses exactly one of the two keys (${index})`, () => {
      expect(() => build({ accessKeyId: 'key' })).toThrow(
        "'accessKeyId' and 'secretAccessKey' go together",
      );
      expect(() => build({ secretAccessKey: 'secret' })).toThrow(
        "'accessKeyId' and 'secretAccessKey' go together",
      );
    });
    it(`accepts both and neither (${index})`, () => {
      expect(() => build({ accessKeyId: 'key', secretAccessKey: 'secret' })).not.toThrow();
      expect(() => build({})).not.toThrow();
    });
  }
});

describe('template shape', () => {
  const View = (() => '<p>x</p>') as unknown as Component<never>;
  const bad: unknown[] = [{}, { htm: 'x' }, { view: undefined }, { view: View, html: 'x' }];
  for (const [index, template] of bad.entries()) {
    it(`refuses template ${index} in MailPlugin and TemplateEngine`, () => {
      const expected = index === 3 ? 'templates.welcome.html' : "template 'welcome'";
      expect(() => MailPlugin({ templates: { welcome: template } as never })).toThrow(expected);
      expect(() => new TemplateEngine({ welcome: template } as never)).toThrow(expected);
    });
  }
  it('keeps a template given as a class instance, and one named like an object member', async () => {
    class Welcome {
      get html(): string {
        return '<p>{{ name }}</p>';
      }
    }
    const engine = new TemplateEngine({ welcome: new Welcome(), ['__proto__']: { text: 'plain' } });
    await expect(engine.render('welcome', { name: 'Ada' })).resolves.toEqual({
      html: '<p>Ada</p>',
    });
    await expect(engine.render('__proto__', {})).resolves.toEqual({ text: 'plain' });
  });
  it('accepts a string or component subject, and refuses a non-string one', () => {
    expect(() =>
      MailPlugin({ templates: { welcome: { text: 'x', subject: 'Hi {{ name }}' } } }),
    ).not.toThrow();
    expect(() =>
      MailPlugin({ templates: { welcome: { view: View, subject: 'Hi' } } }),
    ).not.toThrow();
    expect(() =>
      MailPlugin({ templates: { welcome: { text: 'x', subject: 42 } as never } }),
    ).toThrow('templates.welcome.subject');
    expect(() => new TemplateEngine({ welcome: { text: 'x', subject: 42 } as never })).toThrow(
      'templates.welcome.subject',
    );
  });
  it('accepts an empty text template', () => {
    expect(() => MailPlugin({ templates: { welcome: { text: '' } } })).not.toThrow();
    expect(() => new TemplateEngine({ welcome: { text: '' } })).not.toThrow();
  });
});

describe('template variables', () => {
  const engine = new TemplateEngine({ t: { text: 'v={{ value }}' } });
  for (const value of [undefined, null]) {
    it(`refuses ${String(value)}`, async () => {
      await expect(engine.render('t', { value })).rejects.toThrow(
        'Unknown template variable "value" in template "t"',
      );
    });
  }
  for (const [value, rendered] of [
    [0, 'v=0'],
    [false, 'v=false'],
    ['', 'v='],
  ] as const) {
    it(`renders ${String(value)}`, async () => {
      expect((await engine.render('t', { value })).text).toBe(rendered);
    });
  }
});

function recordingService(): {
  provider: RecordingMailProvider;
  events: MailEvent[];
  svc: MailService;
} {
  const provider = new RecordingMailProvider();
  const events: MailEvent[] = [];
  const svc = new MailService(provider, new TemplateEngine(), {
    defaultFrom: 'from@x.com',
    onEvent: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  });
  return { provider, events, svc };
}

describe('MailService recipient and sender blanks', () => {
  for (const to of ['', ' ', [], ['', ' ']] as const) {
    it(`refuses to=${JSON.stringify(to)} before the provider, with one failed event`, async () => {
      const { provider, events, svc } = recordingService();
      await expect(svc.send({ to: to as never, subject: 's', text: 'x' })).rejects.toThrow(
        new TypeError('Mail to must name at least one address'),
      );
      expect(provider.sent).toHaveLength(0);
      expect(events.filter((event) => event.type === 'failed')).toHaveLength(1);
    });
  }
  it('refuses a blank from in the same way', async () => {
    const { provider, events, svc } = recordingService();
    await expect(svc.send({ to: 'a@x.com', subject: 's', from: '', text: 'x' })).rejects.toThrow(
      new TypeError('Mail from must not be blank'),
    );
    expect(provider.sent).toHaveLength(0);
    expect(events.filter((event) => event.type === 'failed')).toHaveLength(1);
  });
});

describe('LogProvider sink failures', () => {
  const MESSAGE: OutgoingMail = { from: 'me@x.com', to: 'a@x.com', subject: 'Hi', text: 'yo' };
  async function sendWithSink(
    sink: (message: OutgoingMail) => unknown,
  ): Promise<{ warnings: string[]; provider: LogProvider }> {
    const warnings: string[] = [];
    const logger = {
      info: () => undefined,
      debug: () => undefined,
      warn: (message: string) => {
        warnings.push(message);
      },
      error: () => undefined,
    } as unknown as ILogger;
    const provider = new LogProvider({ logger, sink } as unknown as LogProviderOptions);
    await provider.connect();
    await provider.send(MESSAGE);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await provider.disconnect();
    return { warnings, provider };
  }
  it('a throwing sink does not fail the send', async () => {
    const { warnings, provider } = await sendWithSink(() => {
      throw new Error('boom');
    });
    expect(provider.messages).toEqual([MESSAGE]);
    expect(warnings).toEqual(['mail sink failed']);
  });
  it('a rejecting sink does not fail the send', async () => {
    const { warnings, provider } = await sendWithSink(() => Promise.reject(new Error('boom')));
    expect(provider.messages).toEqual([MESSAGE]);
    expect(warnings).toEqual(['mail sink failed']);
  });
});

class AnswerProvider implements MailProvider {
  readonly isHealthy: () => Promise<boolean>;
  constructor(answer: unknown) {
    this.isHealthy = () => Promise.resolve(answer) as Promise<boolean>;
  }
  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): Promise<void> {
    return Promise.resolve();
  }
  isReady(): boolean {
    return true;
  }
  send(): Promise<{ rejected: string[] }> {
    return Promise.resolve({ rejected: [] });
  }
}

describe('MailService.isHealthy answers', () => {
  for (const answer of ['yes', 1]) {
    it(`direct: ${String(answer)} is false`, async () => {
      const svc = new MailService(new AnswerProvider(answer), new TemplateEngine(), {
        defaultFrom: 'x@y.com',
      });
      expect(await svc.isHealthy()).toBe(false);
    });
    it(`cached: ${String(answer)} is false`, async () => {
      const svc = new MailService(new AnswerProvider(answer), new TemplateEngine(), {
        defaultFrom: 'x@y.com',
        probeTiming: {
          hrtime: () => 0,
          setTimer: (fn, ms) => setTimeout(fn, ms),
          clearTimer: (handle) => clearTimeout(handle as number),
        },
      });
      expect(await svc.isHealthy()).toBe(false);
    });
  }
  it('undefined stays undefined on both paths', async () => {
    const direct = new MailService(new AnswerProvider(undefined), new TemplateEngine(), {
      defaultFrom: 'x@y.com',
    });
    expect(await direct.isHealthy()).toBeUndefined();
    const cached = new MailService(new AnswerProvider(undefined), new TemplateEngine(), {
      defaultFrom: 'x@y.com',
      probeTiming: {
        hrtime: () => 0,
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (handle) => clearTimeout(handle as number),
      },
    });
    expect(await cached.isHealthy()).toBeUndefined();
  });
});

describe('the SendGrid API key', () => {
  it('refuses a line break inside it without repeating the key', () => {
    const build = (apiKey: string): unknown => new SendGridProvider({ apiKey });
    let message = '';
    try {
      build('SG.first\nsecond');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("'apiKey'");
    expect(message).not.toContain('first');
  });
});
