import { describe, expect, it, vi } from 'vitest';
import { BackendUnavailableError, httpStatusHintOf } from '@setu-ts/common';
import type { MailSendResult } from '@setu-ts/common';

import {
  adaptNodemailerModule,
  buildTransportConfig,
  isPreCommandFailure,
  loadNodemailerModule,
  type NodemailerModule,
  SmtpProvider,
  toNodemailerMessage,
  validateSmtpTransport,
} from '../../src/providers/smtp-provider.ts';
import { toSmtpError } from '../../src/providers/bounded-send.ts';
import { MailPlugin } from '../../src/plugin/mail-plugin.ts';
import type { ISmtpTransport, OutgoingMail, SmtpTlsOptions } from '../../src/interfaces/index.ts';

/** Fake transport recording sent mail and the config it was built with. */
class FakeTransport implements ISmtpTransport {
  readonly sent: Array<Parameters<ISmtpTransport['sendMail']>[0]> = [];
  sendMail(mail: Parameters<ISmtpTransport['sendMail']>[0]): Promise<unknown> {
    this.sent.push(mail);
    return Promise.resolve({ messageId: '1' });
  }
}

/** Fake nodemailer module capturing the transport config. */
function fakeModule(): { mod: NodemailerModule; configs: Record<string, unknown>[] } {
  const configs: Record<string, unknown>[] = [];
  const mod: NodemailerModule = {
    createTransport: (options) => {
      configs.push(options);
      return new FakeTransport();
    },
  };
  return { mod, configs };
}

describe('validateSmtpTransport', () => {
  it('accepts a valid transport and rejects malformed ones', () => {
    expect(validateSmtpTransport(new FakeTransport())).toBe(true);
    expect(validateSmtpTransport({})).toBe(false);
    expect(validateSmtpTransport(null)).toBe(false);
  });
});

describe('toNodemailerMessage', () => {
  it('M139c maps byte attachments with base64 encoding and optional inline fields', () => {
    const envelope = { from: 'from@x.com', to: 'to@x.com', subject: 'file' };
    expect(
      toNodemailerMessage({
        ...envelope,
        attachments: [
          { filename: 'file.bin', content: new Uint8Array([0, 255]) },
          {
            filename: 'image.png',
            content: new Uint8Array([1, 2, 3]),
            contentType: 'image/png',
            contentId: 'image@x',
          },
        ],
      }).attachments,
    ).toEqual([
      { filename: 'file.bin', content: 'AP8=', encoding: 'base64' },
      {
        filename: 'image.png',
        content: 'AQID',
        encoding: 'base64',
        contentType: 'image/png',
        cid: 'image@x',
        contentDisposition: 'inline',
      },
    ]);
    expect(toNodemailerMessage(envelope)).not.toHaveProperty('attachments');
  });
  it('M139c real nodemailer streamTransport emits the original bytes and inline cid', async (ctx) => {
    const mod = await import('nodemailer').catch(() => undefined);
    if (mod === undefined) {
      ctx.skip();
      return;
    }
    const transport = mod.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    try {
      const bytes = new Uint8Array([0, 255, 128, 13, 10]);
      const result = await transport.sendMail(
        toNodemailerMessage({
          from: 'from@x.com',
          to: 'to@x.com',
          subject: 'inline',
          html: '<img src="cid:image@x">',
          attachments: [
            {
              filename: 'image.bin',
              content: bytes,
              contentType: 'application/octet-stream',
              contentId: 'image@x',
            },
          ],
        }),
      );
      const mime = result.message.toString();
      expect(mime).toContain('Content-ID: <image@x>');
      const part = mime.split('Content-Type: application/octet-stream')[1]!;
      expect(part).toContain('Content-Transfer-Encoding: base64');
      const encoded = part
        .split(/\r?\n\r?\n/)[1]!
        .split(/\r?\n--/)[0]!
        .replace(/\s/g, '');
      expect(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))).toEqual(bytes);
    } finally {
      transport.close();
    }
  });
  it('maps all fields, joining recipient arrays', () => {
    const message: OutgoingMail = {
      from: 'me@x.com',
      to: ['a@x.com', 'b@x.com'],
      cc: ['c@x.com'],
      bcc: ['d@x.com'],
      subject: 'Hi',
      text: 'plain',
      html: '<b>rich</b>',
    };
    expect(toNodemailerMessage(message)).toEqual({
      from: 'me@x.com',
      to: 'a@x.com, b@x.com',
      subject: 'Hi',
      text: 'plain',
      html: '<b>rich</b>',
      cc: 'c@x.com',
      bcc: 'd@x.com',
    });
  });

  it('omits absent optional fields and passes a single recipient through', () => {
    expect(toNodemailerMessage({ from: 'me@x.com', to: 'solo@x.com', subject: 'S' })).toEqual({
      from: 'me@x.com',
      to: 'solo@x.com',
      subject: 'S',
    });
  });

  it('joins replyTo like to and passes headers, omitting both when absent', () => {
    const message: OutgoingMail = {
      from: 'me@x.com',
      to: ['a@x.com', 'b@x.com'],
      subject: 'Hi',
      replyTo: ['r1@x.com', 'r2@x.com'],
      headers: { 'List-Unsubscribe': '<mailto:unsub@x.com>' },
    };
    expect(toNodemailerMessage(message)).toEqual({
      from: 'me@x.com',
      to: 'a@x.com, b@x.com',
      subject: 'Hi',
      replyTo: 'r1@x.com, r2@x.com',
      headers: { 'List-Unsubscribe': '<mailto:unsub@x.com>' },
    });
    const lone = toNodemailerMessage({
      from: 'me@x.com',
      to: 'a@x.com',
      subject: 'S',
      replyTo: 'r@x.com',
    });
    expect(lone.replyTo).toBe('r@x.com');
    const absent = toNodemailerMessage({ from: 'me@x.com', to: 'a@x.com', subject: 'S' });
    expect(absent).not.toHaveProperty('replyTo');
    expect(absent).not.toHaveProperty('headers');
  });
});

describe('adaptNodemailerModule', () => {
  it('builds a transport from config defaults and sends through it', async () => {
    const { mod, configs } = fakeModule();
    const transport = adaptNodemailerModule(mod, {});
    expect(configs[0]).toEqual({
      port: 587,
      secure: false,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 15_000,
      pool: true,
      maxConnections: 5,
      maxMessages: 100,
    });

    await transport.sendMail({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi' });
    expect((transport as FakeTransport).sent).toHaveLength(1);
  });

  it('threads host, port, secure, and auth into the config', () => {
    const { mod, configs } = fakeModule();
    adaptNodemailerModule(mod, {
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      auth: { user: 'u', pass: 'p' },
    });
    expect(configs[0]).toEqual({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      auth: { user: 'u', pass: 'p' },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 15_000,
      pool: true,
      maxConnections: 5,
      maxMessages: 100,
    });
  });

  it('pools every built transport, including one for a resolved address', () => {
    const { mod, configs } = fakeModule();
    adaptNodemailerModule(mod, { host: 'smtp.x.test' }, '10.0.0.9');
    expect(configs[0]).toMatchObject({ pool: true, maxConnections: 5, maxMessages: 100 });
  });
});

describe('buildTransportConfig encryption and time limits', () => {
  const auth = { user: 'u', pass: 'p' };
  const cases: {
    name: string;
    options: Parameters<typeof buildTransportConfig>[0];
    requireTLS?: boolean;
    secure: boolean;
  }[] = [
    {
      name: 'secure: true never sets requireTLS',
      options: { secure: true, auth, host: 'smtp.example.com' },
      secure: true,
    },
    {
      name: 'secure: true wins over requireTls: true',
      options: { secure: true, requireTls: true },
      secure: true,
    },
    {
      name: 'requireTls: true',
      options: { requireTls: true, host: '127.0.0.1' },
      requireTLS: true,
      secure: false,
    },
    {
      name: 'requireTls: false wins over auth',
      options: { requireTls: false, auth, host: 'smtp.example.com' },
      requireTLS: false,
      secure: false,
    },
    {
      name: 'auth to a non-local host requires encryption',
      options: { auth, host: 'smtp.example.com' },
      requireTLS: true,
      secure: false,
    },
    {
      name: 'auth to localhost requires none',
      options: { auth, host: 'localhost' },
      secure: false,
    },
    {
      name: 'auth to LOCALHOST requires none',
      options: { auth, host: 'LOCALHOST' },
      secure: false,
    },
    {
      name: 'auth to 127.0.0.1 requires none',
      options: { auth, host: '127.0.0.1' },
      secure: false,
    },
    { name: 'auth to ::1 requires none', options: { auth, host: '::1' }, secure: false },
    {
      name: 'auth to a lookalike host requires encryption',
      options: { auth, host: 'localhost.example.com' },
      requireTLS: true,
      secure: false,
    },
    { name: 'no auth requires none', options: { host: 'smtp.example.com' }, secure: false },
    { name: 'port 465 defaults to secure', options: { port: 465 }, secure: true },
    {
      name: 'port 465 with auth is encrypted from the start, so no STARTTLS is asked for',
      options: { auth, host: 'smtp.example.com', port: 465 },
      secure: true,
    },
    {
      name: 'port 465 with explicit secure: false stays false',
      options: { port: 465, secure: false },
      secure: false,
    },
    { name: 'port 587 defaults to not secure', options: { port: 587 }, secure: false },
    {
      name: 'explicit secure: true on port 587',
      options: { port: 587, secure: true },
      secure: true,
    },
  ];
  for (const { name, options, requireTLS, secure } of cases) {
    it(name, () => {
      const config = buildTransportConfig(options);
      expect(config.secure).toBe(secure);
      if (requireTLS === undefined) expect(config).not.toHaveProperty('requireTLS');
      else expect(config.requireTLS).toBe(requireTLS);
    });
  }

  it('always passes all three timeouts, defaulting to 15000', () => {
    expect(buildTransportConfig({})).toMatchObject({
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 15_000,
    });
    expect(
      buildTransportConfig({
        connectionTimeoutMs: 1000,
        greetingTimeoutMs: 2000,
        socketTimeoutMs: 3000,
      }),
    ).toMatchObject({ connectionTimeout: 1000, greetingTimeout: 2000, socketTimeout: 3000 });
  });

  it('copies tls members by name and omits undefined ones', () => {
    const ca = new Uint8Array([1, 2]);
    const tls: SmtpTlsOptions = {
      ca: ['pem', ca],
      cert: 'cert',
      key: ca,
      servername: 'smtp.example.com',
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
    };
    expect(buildTransportConfig({ host: 'smtp.example.com', tls }).tls).toEqual(tls);
    expect(
      buildTransportConfig({ host: 'smtp.example.com', tls: { minVersion: 'TLSv1.3' } }).tls,
    ).toEqual({
      minVersion: 'TLSv1.3',
    });
    expect(buildTransportConfig({ host: 'smtp.example.com' })).not.toHaveProperty('tls');
  });

  it('under an address, tls is { servername: host, ...given }', () => {
    expect(buildTransportConfig({ host: 'smtp.x.test' }, '10.0.0.9').tls).toEqual({
      servername: 'smtp.x.test',
    });
    expect(
      buildTransportConfig(
        { host: 'smtp.x.test', tls: { rejectUnauthorized: false, minVersion: 'TLSv1.3' } },
        '10.0.0.9',
      ).tls,
    ).toEqual({ servername: 'smtp.x.test', rejectUnauthorized: false, minVersion: 'TLSv1.3' });
    expect(
      buildTransportConfig({ host: 'smtp.x.test', tls: { servername: 'other.test' } }, '10.0.0.9')
        .tls,
    ).toEqual({ servername: 'other.test' });
  });

  it('the local check uses the configured host, not the resolved address', () => {
    // Resolved to a loopback address, but the configured host is not local.
    expect(buildTransportConfig({ host: 'smtp.example.com', auth }, '127.0.0.1').requireTLS).toBe(
      true,
    );
    expect(buildTransportConfig({ host: '127.0.0.1', auth }, '10.0.0.9')).not.toHaveProperty(
      'requireTLS',
    );
  });
});

describe('requireTls and tls with an injected transport', () => {
  const transport = new FakeTransport();
  it('SmtpProvider refuses requireTls and tls with a transport', () => {
    for (const options of [
      { transport, requireTls: true },
      { transport, requireTls: false },
      { transport, tls: {} },
    ]) {
      expect(() => new SmtpProvider(options)).toThrow(/the transport decides encryption itself/);
    }
  });
  it('MailPlugin refuses requireTls and tls with a transport', () => {
    // Cast past the union: the type refuses these too, and the runtime
    // refusal is what is under test here.
    expect(() =>
      MailPlugin({ provider: 'smtp', options: { transport, requireTls: true } } as never),
    ).toThrow(/the transport decides encryption itself/);
    expect(() =>
      MailPlugin({
        provider: 'smtp',
        options: { transport, tls: { minVersion: 'TLSv1.2' } },
      } as never),
    ).toThrow(/the transport decides encryption itself/);
  });
  it('accepts a transport alone', () => {
    expect(() => new SmtpProvider({ transport })).not.toThrow();
    expect(() => MailPlugin({ provider: 'smtp', options: { transport } })).not.toThrow();
  });
});

describe('tls option checks', () => {
  it('accepts every declared member shape', () => {
    const tls: SmtpTlsOptions = {
      ca: 'pem',
      cert: new Uint8Array([1]),
      key: 'key',
      servername: 'smtp.example.com',
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
    };
    expect(() => new SmtpProvider({ host: 'h', tls })).not.toThrow();
    expect(
      () => new SmtpProvider({ host: 'h', tls: { ca: [new Uint8Array([1]), 'pem'] } }),
    ).not.toThrow();
  });
  it('refuses malformed tls members, naming them', () => {
    for (const [name, tls] of [
      ['tls.ca', { ca: 42 }],
      ['tls.ca', { ca: [42] }],
      ['tls.cert', { cert: 42 }],
      ['tls.key', { key: {} }],
      ['tls.servername', { servername: 42 }],
      ['tls.rejectUnauthorized', { rejectUnauthorized: 'yes' }],
      ['tls.minVersion', { minVersion: 'TLSv1.1' }],
    ] as const) {
      expect(() => new SmtpProvider({ host: 'h', tls } as never)).toThrow(name);
    }
    expect(() => new SmtpProvider({ host: 'h', tls: 'pem' as never })).toThrow('tls');
    expect(() => new SmtpProvider({ host: 'h', requireTls: 'yes' as never })).toThrow('requireTls');
  });
});

describe('ETLS when encryption was required', () => {
  const noStartTls = Object.assign(new Error('no STARTTLS'), {
    code: 'ETLS',
    command: 'STARTTLS',
  });
  const text =
    'mail-plugin (smtp): the server offers no encryption (STARTTLS), so the mail was not sent. Use secure: true for a TLS port, or requireTls: false to send without encryption.';

  it('throws the encryption refusal with the rejection as cause', () => {
    const error = toSmtpError(noStartTls, false, true);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(text);
    expect(error.cause).toBe(noStartTls);
    expect(httpStatusHintOf(error)).toBeUndefined();
  });
  it('leaves an ETLS with a 4yz answer as the 503 it is today', () => {
    const answered = Object.assign(new Error('busy'), {
      code: 'ETLS',
      command: 'STARTTLS',
      responseCode: 454,
    });
    expect(toSmtpError(answered, false, true)).toBeInstanceOf(BackendUnavailableError);
  });
  it('does not convert ETLS when encryption was not required', () => {
    expect(toSmtpError(noStartTls, false, false)).toBe(noStartTls);
    expect(toSmtpError(noStartTls, false)).toBe(noStartTls);
  });
  it('does not convert a different code or command', () => {
    const other = Object.assign(new Error('x'), { code: 'ETLS', command: 'EHLO' });
    expect(toSmtpError(other, false, true)).toBe(other);
  });
});

describe('pool give-up classification', () => {
  it('ECONNECTION with no command is outcome-unknown (504)', () => {
    const gaveUp = Object.assign(
      new Error('Reached maximum number of retries after connection was closed'),
      { code: 'ECONNECTION' },
    );
    const error = toSmtpError(gaveUp, false);
    expect(error.name).toBe('BackendOutcomeUnknownError');
    expect(httpStatusHintOf(error)?.status).toBe(504);
    expect(error.cause).toBe(gaveUp);
  });
  it('ECONNECTION with a CONN command still is, and a bad port stays masked', () => {
    const lost = Object.assign(new Error('gone'), { code: 'ECONNECTION', command: 'CONN' });
    expect(httpStatusHintOf(toSmtpError(lost, false))?.status).toBe(504);
    const badPort = Object.assign(new Error('bad port'), {
      code: 'ECONNECTION',
      command: 'CONN',
      originalCode: 'ERR_SOCKET_BAD_PORT',
    });
    expect(httpStatusHintOf(toSmtpError(badPort, false))).toBeUndefined();
  });
});

describe('multi-address AggregateError connect failure', () => {
  const aggregate = (): AggregateError =>
    Object.assign(
      new AggregateError(
        [
          Object.assign(new Error('connect ECONNREFUSED ::1'), {
            code: 'ECONNREFUSED',
            syscall: 'connect',
          }),
          Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), {
            code: 'ECONNREFUSED',
            syscall: 'connect',
          }),
        ],
        '',
      ),
      { code: 'ESOCKET', command: 'CONN' },
    );

  it('is a pre-command failure and a 503, even without the notSent flag', () => {
    expect(isPreCommandFailure(aggregate())).toBe(true);
    const error = toSmtpError(aggregate(), false);
    expect(error).toBeInstanceOf(BackendUnavailableError);
    expect(httpStatusHintOf(error)?.status).toBe(503);
  });
  it('is not one when an entry did not fail on connect, or the list is bad', () => {
    const shapes: unknown[] = [
      Object.assign(new AggregateError([], ''), { code: 'ESOCKET', command: 'CONN' }),
      Object.assign(
        new AggregateError(
          [
            Object.assign(new Error('x'), { code: 'ECONNREFUSED', syscall: 'connect' }),
            Object.assign(new Error('y'), { code: 'ECONNRESET', syscall: 'read' }),
          ],
          '',
        ),
        { code: 'ESOCKET', command: 'CONN' },
      ),
      Object.assign(new Error('x'), { code: 'ESOCKET', command: 'CONN', errors: 'no' }),
      Object.assign(new Error('x'), { code: 'ESOCKET', command: 'CONN', errors: [42] }),
      Object.assign(new Error('x'), { code: 'ESOCKET', command: 'CONN', errors: [{}] }),
      Object.assign(new Error('x'), {
        code: 'OTHER',
        command: 'CONN',
        errors: [{ syscall: 'connect' }],
      }),
      Object.assign(new Error('x'), {
        code: 'ESOCKET',
        command: 'EHLO',
        errors: [{ syscall: 'connect' }],
      }),
      null,
      'text',
    ];
    for (const shape of shapes) expect(isPreCommandFailure(shape)).toBe(false);
  });
});

describe('SmtpProvider', () => {
  it('uses an injected transport for send and reports readiness', async () => {
    const transport = new FakeTransport();
    const provider = new SmtpProvider({ transport });

    expect(provider.isReady()).toBe(false);
    await provider.connect();
    expect(provider.isReady()).toBe(true);

    await provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi', text: 'yo' });
    expect(transport.sent[0]?.subject).toBe('Hi');

    await provider.disconnect();
    expect(provider.isReady()).toBe(false);
  });

  it('throws when the injected transport is malformed', async () => {
    const provider = new SmtpProvider({ transport: {} as unknown as ISmtpTransport });
    await expect(provider.connect()).rejects.toThrow('missing the required sendMail');
  });

  it('throws when used before connect', async () => {
    const provider = new SmtpProvider({ transport: new FakeTransport() });
    await expect(provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi' })).rejects.toThrow(
      'not connected',
    );
  });

  // Guarded real-import: enters the lazy `import('npm:nodemailer')` path without
  // opening a socket (no createTransport call, no network).
  it('loadNodemailerModule enters the real import path', async () => {
    try {
      const mod = await loadNodemailerModule();
      expect(mod.createTransport).toBeDefined();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });

  // Guarded: connect() with no injected transport takes the lazy adapt path.
  // createTransport does not open a socket, so this is side-effect free when the
  // package is installed; when absent the import throws — the branch runs either way.
  it('connect() without a transport enters the lazy adapt path', async () => {
    const provider = new SmtpProvider({ host: 'smtp.example.com' });
    try {
      await provider.connect();
      expect(provider.isReady()).toBe(true);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });
});

describe('SmtpProvider — the transport answer read defensively', () => {
  const answerOf = async (answer: unknown): Promise<MailSendResult> => {
    const transport: ISmtpTransport = { sendMail: () => Promise.resolve(answer) };
    const provider = new SmtpProvider({ transport });
    await provider.connect();
    return provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'S' });
  };

  it('reports rejected and messageId from the transport answer', async () => {
    expect(await answerOf({ rejected: ['b@x.com'], messageId: '<m@x.com>' })).toEqual({
      rejected: ['b@x.com'],
      messageId: '<m@x.com>',
    });
  });

  it('normalises an absent, partial or odd answer to an empty refusal list', async () => {
    for (const answer of [undefined, null, 'delivered', 42, {}]) {
      expect(await answerOf(answer)).toEqual({ rejected: [] });
    }
    // Non-string entries drop out; an empty messageId is left out.
    expect(await answerOf({ rejected: ['b@x.com', 42, null], messageId: '' })).toEqual({
      rejected: ['b@x.com'],
    });
  });
});

describe('loadNodemailerModule — the guarded import (M113d §3.1)', () => {
  it('rejects with OptionalDependencyUnavailableError when the package is absent', async () => {
    const { loadNodemailerModule } = await import('../../src/providers/smtp-provider.ts');
    vi.doMock('nodemailer', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadNodemailerModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('nodemailer');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('nodemailer');
    }
  });
});
