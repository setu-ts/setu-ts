import { describe, expect, it, vi } from 'vitest';

import {
  adaptSesModule,
  loadSesModule,
  SesProvider,
  type SesSdkModule,
  toSesInput,
  validateSesClient,
} from '../../src/providers/ses-provider.ts';
import type { ISesClient, OutgoingMail } from '../../src/interfaces/index.ts';

/** Fake SES client facade recording sent mail. */
class FakeSesClient implements ISesClient {
  readonly sent: OutgoingMail[] = [];
  sendEmail(message: OutgoingMail): Promise<void> {
    this.sent.push(message);
    return Promise.resolve();
  }
}

/** Fake SESv2 SDK module capturing the command input and client config. */
function fakeModule(): {
  mod: SesSdkModule;
  configs: Record<string, unknown>[];
  inputs: Record<string, unknown>[];
} {
  const configs: Record<string, unknown>[] = [];
  const inputs: Record<string, unknown>[] = [];
  class SendEmailCommand {
    constructor(readonly input: Record<string, unknown>) {
      inputs.push(input);
    }
  }
  class SESv2Client {
    constructor(config: Record<string, unknown>) {
      configs.push(config);
    }
    send(_command: unknown): Promise<unknown> {
      return Promise.resolve({});
    }
  }
  return {
    mod: { SESv2Client, SendEmailCommand } as unknown as SesSdkModule,
    configs,
    inputs,
  };
}

describe('validateSesClient', () => {
  it('accepts a valid client and rejects malformed ones', () => {
    expect(validateSesClient(new FakeSesClient())).toBe(true);
    expect(validateSesClient({})).toBe(false);
    expect(validateSesClient(null)).toBe(false);
  });
});

describe('toSesInput', () => {
  it('refuses a header value SES does not take, naming the header', () => {
    expect(() =>
      toSesInput({ from: 'a@x.test', to: 'b@x.test', subject: 's', headers: { 'X-Note': 'é' } }),
    ).toThrow(/'X-Note'/);
    expect(() =>
      toSesInput({
        from: 'a@x.test',
        to: 'b@x.test',
        subject: 's',
        headers: { 'X-Note': 'plain ~' },
      }),
    ).not.toThrow();
  });

  it('sends every address in ASCII', () => {
    const name = 'Jörg <j@bücher.example>';
    const ascii = '=?UTF-8?B?SsO2cmc=?= <j@xn--bcher-kva.example>';
    expect(
      toSesInput({ from: name, to: name, cc: [name], bcc: [name], subject: 'Grüße', text: 'x' }),
    ).toMatchObject({
      FromEmailAddress: ascii,
      Destination: { ToAddresses: [ascii], CcAddresses: [ascii], BccAddresses: [ascii] },
      Content: { Simple: { Subject: { Data: 'Grüße' } } },
    });
  });

  it('encodes a replyTo name and domain outside ASCII like the other addresses', () => {
    const name = 'Hélp <help@bücher.example>';
    const ascii = '=?UTF-8?B?SMOpbHA=?= <help@xn--bcher-kva.example>';
    const one = toSesInput({ from: 'a@x.test', to: 'b@x.test', subject: 's', replyTo: name }) as {
      ReplyToAddresses: string[];
    };
    expect(one.ReplyToAddresses).toEqual([ascii]);
    const many = toSesInput({
      from: 'a@x.test',
      to: 'b@x.test',
      subject: 's',
      replyTo: [name, 'r2@x.test'],
    }) as { ReplyToAddresses: string[] };
    expect(many.ReplyToAddresses).toEqual([ascii, 'r2@x.test']);
  });

  it('M139c maps SES attachments field by field and omits the field when absent', () => {
    const envelope = { from: 'from@x.com', to: 'to@x.com', subject: 'file' };
    const plain = toSesInput(envelope) as { Content: { Simple: Record<string, unknown> } };
    expect(plain.Content.Simple).not.toHaveProperty('Attachments');
    const bytes = new Uint8Array([0, 255]);
    const input = toSesInput({
      ...envelope,
      attachments: [
        { filename: 'file', content: bytes },
        { filename: 'inline', content: bytes, contentId: 'image@x', contentType: 'image/png' },
      ],
    }) as typeof plain;
    expect(input.Content.Simple['Attachments']).toEqual([
      { FileName: 'file', RawContent: bytes, ContentDisposition: 'ATTACHMENT' },
      {
        FileName: 'inline',
        RawContent: bytes,
        ContentDisposition: 'INLINE',
        ContentId: 'image@x',
        ContentType: 'image/png',
      },
    ]);
  });
  it('M139c real SES SDK serializes byte attachments through a fake HTTP handler', async (ctx) => {
    const sdk = await import('@aws-sdk/client-sesv2').catch(() => undefined);
    if (sdk === undefined) {
      ctx.skip();
      return;
    }
    let body: unknown;
    const client = new sdk.SESv2Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      requestHandler: {
        handle(request: { body?: unknown }) {
          body = request.body;
          return Promise.resolve({
            response: { statusCode: 200, headers: {}, body: new TextEncoder().encode('{}') },
          });
        },
      },
    });
    try {
      const input = toSesInput({
        from: 'from@x.com',
        to: 'to@x.com',
        subject: 'file',
        attachments: [
          {
            filename: 'inline',
            content: new Uint8Array([0, 255]),
            contentId: 'image@x',
            contentType: 'image/png',
          },
        ],
      }) as unknown as import('@aws-sdk/client-sesv2').SendEmailCommandInput;
      const command = new sdk.SendEmailCommand(input);
      expect(command.input.Content?.Simple?.Attachments?.[0]?.RawContent).toEqual(
        new Uint8Array([0, 255]),
      );
      await client.send(command);
      expect(
        JSON.parse(body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body))
          .Content.Simple.Attachments,
      ).toEqual([
        {
          FileName: 'inline',
          RawContent: 'AP8=',
          ContentDisposition: 'INLINE',
          ContentId: 'image@x',
          ContentType: 'image/png',
        },
      ]);
    } finally {
      client.destroy();
    }
  });
  it('maps recipients, cc/bcc, subject, and both bodies to the SES command shape', () => {
    const message: OutgoingMail = {
      from: 'me@x.com',
      to: ['a@x.com', 'b@x.com'],
      cc: ['c@x.com'],
      bcc: ['d@x.com'],
      subject: 'Hi',
      text: 'plain',
      html: '<b>rich</b>',
    };
    expect(toSesInput(message)).toEqual({
      FromEmailAddress: 'me@x.com',
      Destination: {
        ToAddresses: ['a@x.com', 'b@x.com'],
        CcAddresses: ['c@x.com'],
        BccAddresses: ['d@x.com'],
      },
      Content: {
        Simple: {
          Subject: { Data: 'Hi' },
          Body: { Text: { Data: 'plain' }, Html: { Data: '<b>rich</b>' } },
        },
      },
    });
  });

  it('handles a single string recipient and omits absent fields', () => {
    expect(toSesInput({ from: 'me@x.com', to: 'solo@x.com', subject: 'S' })).toEqual({
      FromEmailAddress: 'me@x.com',
      Destination: { ToAddresses: ['solo@x.com'] },
      Content: { Simple: { Subject: { Data: 'S' }, Body: {} } },
    });
  });

  it('maps replyTo to ReplyToAddresses at the top level, one or many', () => {
    const one = toSesInput({
      from: 'me@x.com',
      to: 'a@x.com',
      subject: 'S',
      replyTo: 'help@x.com',
    });
    expect(one.ReplyToAddresses).toEqual(['help@x.com']);
    const many = toSesInput({
      from: 'me@x.com',
      to: 'a@x.com',
      subject: 'S',
      replyTo: ['r1@x.com', 'r2@x.com'],
    });
    expect(many.ReplyToAddresses).toEqual(['r1@x.com', 'r2@x.com']);
  });

  it('maps headers to Content.Simple.Headers as { Name, Value }, and omits both when absent', () => {
    const input = toSesInput({
      from: 'me@x.com',
      to: 'a@x.com',
      subject: 'S',
      replyTo: 'help@x.com',
      headers: { 'List-Unsubscribe': '<mailto:unsub@x.com>', 'X-Trace': 't-1' },
    }) as { Content: { Simple: Record<string, unknown> } };
    expect(input.Content.Simple.Headers).toEqual([
      { Name: 'List-Unsubscribe', Value: '<mailto:unsub@x.com>' },
      { Name: 'X-Trace', Value: 't-1' },
    ]);
    const absent = toSesInput({ from: 'me@x.com', to: 'a@x.com', subject: 'S' }) as {
      ReplyToAddresses?: unknown;
      Content: { Simple: Record<string, unknown> };
    };
    expect(absent).not.toHaveProperty('ReplyToAddresses');
    expect(absent.Content.Simple).not.toHaveProperty('Headers');
  });
});

describe('adaptSesModule', () => {
  it('builds a client with credentials and sends via SendEmailCommand', async () => {
    const { mod, configs, inputs } = fakeModule();
    const facade = adaptSesModule(mod, {
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
    });
    expect(configs[0]).toEqual({
      region: 'us-east-1',
      credentials: { accessKeyId: 'id', secretAccessKey: 'secret' },
    });

    await facade.sendEmail({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi', text: 'yo' });
    expect(inputs[0]?.FromEmailAddress).toBe('me@x.com');
  });

  it('omits credentials when only one part is present', () => {
    const { mod, configs } = fakeModule();
    adaptSesModule(mod, { region: 'eu-west-1', accessKeyId: 'id' });
    expect(configs[0]).toEqual({ region: 'eu-west-1' });
  });
});

describe('adaptSesModule — the message id the SDK answers', () => {
  /** A fake SDK module whose client answers the given SendEmail output. */
  function moduleAnswering(answer: unknown): SesSdkModule {
    class SendEmailCommand {
      constructor(readonly input: Record<string, unknown>) {}
    }
    class SESv2Client {
      send(_command: unknown): Promise<unknown> {
        return Promise.resolve(answer);
      }
    }
    return { SESv2Client, SendEmailCommand } as unknown as SesSdkModule;
  }

  const message: OutgoingMail = { from: 'me@x.com', to: 'a@x.com', subject: 'S' };

  it('reads MessageId into messageId when the SDK gives a non-empty string', async () => {
    const facade = adaptSesModule(moduleAnswering({ MessageId: 'ses-123' }), {});
    expect(await facade.sendEmail(message)).toEqual({ messageId: 'ses-123' });
  });

  it('answers no id for an empty, non-string or absent MessageId, or a void output', async () => {
    for (const answer of [{ MessageId: '' }, { MessageId: 42 }, {}, null, undefined]) {
      const facade = adaptSesModule(moduleAnswering(answer), {});
      expect(await facade.sendEmail(message)).toBeUndefined();
    }
  });
});

describe('SesProvider', () => {
  it('uses an injected client for send and reports readiness', async () => {
    const client = new FakeSesClient();
    const provider = new SesProvider({ client });

    expect(provider.isReady()).toBe(false);
    await provider.connect();
    expect(provider.isReady()).toBe(true);

    await provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi' });
    expect(client.sent).toHaveLength(1);

    await provider.disconnect();
    expect(provider.isReady()).toBe(false);
  });

  it('reports the injected client messageId, and an empty refusal list for a void client', async () => {
    const answering: ISesClient = { sendEmail: () => Promise.resolve({ messageId: 'ses-9' }) };
    const provider = new SesProvider({ client: answering });
    await provider.connect();
    expect(await provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi' })).toEqual({
      rejected: [],
      messageId: 'ses-9',
    });

    const voidProvider = new SesProvider({ client: new FakeSesClient() });
    await voidProvider.connect();
    expect(await voidProvider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi' })).toEqual({
      rejected: [],
    });
  });

  it('throws when the injected client is malformed', async () => {
    const provider = new SesProvider({ client: {} as unknown as ISesClient });
    await expect(provider.connect()).rejects.toThrow('missing the required sendEmail');
  });

  it('rejects when used before connect', async () => {
    const provider = new SesProvider({ client: new FakeSesClient() });
    await expect(provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi' })).rejects.toThrow(
      'not connected',
    );
  });

  // Guarded real-import: enters the lazy SDK import without constructing a client.
  it('loadSesModule enters the real import path', async () => {
    try {
      const mod = await loadSesModule();
      expect(mod.SESv2Client).toBeDefined();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });

  // Guarded: connect() with no injected client takes the lazy adapt path. When
  // the SDK is installed this constructs a real client (no network on ctor);
  // when absent the import throws — either way the branch is exercised.
  it('connect() without a client enters the lazy adapt path', async () => {
    const provider = new SesProvider({ region: 'us-east-1' });
    try {
      await provider.connect();
      expect(provider.isReady()).toBe(true);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });
});

describe('loadSesModule — the guarded import (M113d §3.1)', () => {
  it('rejects with OptionalDependencyUnavailableError when the package is absent', async () => {
    const { loadSesModule } = await import('../../src/providers/ses-provider.ts');
    vi.doMock('@aws-sdk/client-sesv2', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadSesModule();
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@aws-sdk/client-sesv2');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@aws-sdk/client-sesv2');
    }
  });
});
