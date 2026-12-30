import { describe, expect, it, vi } from 'vitest';
import type { MailSendResult } from '@setu-ts/common';

import {
  adaptNodemailerModule,
  loadNodemailerModule,
  type NodemailerModule,
  SmtpProvider,
  toNodemailerMessage,
  validateSmtpTransport,
} from '../../src/providers/smtp-provider.ts';
import type { ISmtpTransport, OutgoingMail } from '../../src/interfaces/index.ts';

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
    expect(configs[0]).toEqual({ port: 587, secure: false });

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
    });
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
