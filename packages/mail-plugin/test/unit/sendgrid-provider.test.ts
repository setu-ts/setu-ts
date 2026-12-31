import { describe, expect, it } from 'vitest';

import { SendGridProvider, toSendGridBody } from '../../src/providers/sendgrid-provider.ts';
import type { IMailHttp, OutgoingMail } from '../../src/interfaces/index.ts';

/** Captures the last request and returns a configurable status. */
function fakeHttp(status = 202): {
  http: IMailHttp;
  calls: Array<{ url: string; init?: RequestInit | undefined }>;
} {
  const calls: Array<{ url: string; init?: RequestInit | undefined }> = [];
  const http: IMailHttp = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(null, { status }));
  };
  return { http, calls };
}

describe('toSendGridBody', () => {
  it('M139c maps the SendGrid v3 attachments shape and omits absent fields', () => {
    // SendGrid v3 reference: https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send#attachments
    const envelope = { from: 'from@x.com', to: 'to@x.com', subject: 'file' };
    expect(
      toSendGridBody({
        ...envelope,
        attachments: [
          { filename: 'file', content: new Uint8Array([0, 255]) },
          {
            filename: 'inline',
            content: new Uint8Array([1, 2, 3]),
            contentId: 'image@x',
            contentType: 'image/png',
          },
        ],
      })['attachments'],
    ).toEqual([
      { filename: 'file', content: 'AP8=', disposition: 'attachment' },
      {
        filename: 'inline',
        content: 'AQID',
        disposition: 'inline',
        content_id: 'image@x',
        type: 'image/png',
      },
    ]);
    expect(toSendGridBody(envelope)).not.toHaveProperty('attachments');
  });
  it('maps recipients, sender, subject, and both content types', () => {
    const message: OutgoingMail = {
      from: 'me@x.com',
      to: ['a@x.com', 'b@x.com'],
      cc: ['c@x.com'],
      bcc: ['d@x.com'],
      subject: 'Hi',
      text: 'plain',
      html: '<b>rich</b>',
    };
    const body = toSendGridBody(message) as Record<string, unknown>;
    const p = (body.personalizations as Array<Record<string, unknown>>)[0];
    expect(p?.to).toEqual([{ email: 'a@x.com' }, { email: 'b@x.com' }]);
    expect(p?.cc).toEqual([{ email: 'c@x.com' }]);
    expect(p?.bcc).toEqual([{ email: 'd@x.com' }]);
    expect(body.from).toEqual({ email: 'me@x.com' });
    expect(body.subject).toBe('Hi');
    expect(body.content).toEqual([
      { type: 'text/plain', value: 'plain' },
      { type: 'text/html', value: '<b>rich</b>' },
    ]);
  });

  it('handles a single string recipient and omits absent bodies', () => {
    const body = toSendGridBody({ from: 'me@x.com', to: 'solo@x.com', subject: 'S' });
    const p = (body.personalizations as Array<Record<string, unknown>>)[0];
    expect(p?.to).toEqual([{ email: 'solo@x.com' }]);
    expect(body.content).toEqual([]);
  });

  it('splits every display name into { email, name }, leaving name out when absent', () => {
    const body = toSendGridBody({
      from: 'Shop <shop@x.com>',
      to: ['"Doe, Jane" <jane@x.com>', 'plain@x.com'],
      cc: ['CC <cc@x.com>'],
      bcc: ['BCC <bcc@x.com>'],
      subject: 'S',
    });
    const p = (body.personalizations as Array<Record<string, unknown>>)[0];
    expect(body.from).toEqual({ email: 'shop@x.com', name: 'Shop' });
    expect(p?.to).toEqual([{ email: 'jane@x.com', name: 'Doe, Jane' }, { email: 'plain@x.com' }]);
    expect(p?.cc).toEqual([{ email: 'cc@x.com', name: 'CC' }]);
    expect(p?.bcc).toEqual([{ email: 'bcc@x.com', name: 'BCC' }]);
  });

  it('puts one reply-to in reply_to and several in reply_to_list, never both', () => {
    const one = toSendGridBody({
      from: 'me@x.com',
      to: 'a@x.com',
      subject: 'S',
      replyTo: 'Help <help@x.com>',
    });
    expect(one.reply_to).toEqual({ email: 'help@x.com', name: 'Help' });
    expect(one).not.toHaveProperty('reply_to_list');

    const several = toSendGridBody({
      from: 'me@x.com',
      to: 'a@x.com',
      subject: 'S',
      replyTo: ['r1@x.com', 'R2 <r2@x.com>'],
    });
    expect(several.reply_to_list).toEqual([
      { email: 'r1@x.com' },
      { email: 'r2@x.com', name: 'R2' },
    ]);
    expect(several).not.toHaveProperty('reply_to');

    const absent = toSendGridBody({ from: 'me@x.com', to: 'a@x.com', subject: 'S' });
    expect(absent).not.toHaveProperty('reply_to');
    expect(absent).not.toHaveProperty('reply_to_list');
  });

  it('carries headers at the top level, and omits them when absent', () => {
    const headers = { 'List-Unsubscribe': '<mailto:unsub@x.com>' };
    const body = toSendGridBody({ from: 'me@x.com', to: 'a@x.com', subject: 'S', headers });
    expect(body.headers).toEqual(headers);
    expect(toSendGridBody({ from: 'me@x.com', to: 'a@x.com', subject: 'S' })).not.toHaveProperty(
      'headers',
    );
  });

  it('sends the bare attachment type, stripping a charset SendGrid refuses', () => {
    const body = toSendGridBody({
      from: 'me@x.com',
      to: 'a@x.com',
      subject: 'S',
      attachments: [
        {
          filename: 'a.txt',
          content: new Uint8Array([1]),
          contentType: 'text/plain; charset=utf-8',
        },
      ],
    });
    expect((body.attachments as Array<Record<string, unknown>>)[0]?.type).toBe('text/plain');
  });

  it('refuses a calendar method SendGrid cannot carry, naming SMTP and SES', () => {
    expect(() =>
      toSendGridBody({
        from: 'me@x.com',
        to: 'a@x.com',
        subject: 'S',
        attachments: [
          {
            filename: 'a.ics',
            content: new Uint8Array([1]),
            contentType: 'text/calendar; method=REQUEST',
          },
        ],
      }),
    ).toThrow(/SendGrid cannot carry a calendar method.*SMTP.*SES/s);
  });
});

describe('SendGridProvider', () => {
  it('requires an api key on connect', async () => {
    await expect(new SendGridProvider().connect()).rejects.toThrow('requires options.apiKey');
  });

  it('POSTs to the endpoint with a Bearer header and reports readiness', async () => {
    const { http, calls } = fakeHttp(202);
    const provider = new SendGridProvider({ apiKey: 'SG.key', http });

    expect(provider.isReady()).toBe(false);
    await provider.connect();
    expect(provider.isReady()).toBe(true);

    await provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi', text: 'yo' });

    expect(calls[0]?.url).toBe('https://api.sendgrid.com/v3/mail/send');
    const headers = (calls[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer SG.key');

    await provider.disconnect();
    expect(provider.isReady()).toBe(false);
  });

  it('reports the x-message-id response header as the messageId, only when present', async () => {
    const message: OutgoingMail = { from: 'me@x.com', to: 'a@x.com', subject: 'Hi' };
    const withId = new SendGridProvider({
      apiKey: 'k',
      http: () =>
        Promise.resolve(new Response(null, { status: 202, headers: { 'x-message-id': 'sg-123' } })),
    });
    await withId.connect();
    expect(await withId.send(message)).toEqual({ rejected: [], messageId: 'sg-123' });

    const withoutId = new SendGridProvider({
      apiKey: 'k',
      http: () => Promise.resolve(new Response(null, { status: 202 })),
    });
    await withoutId.connect();
    expect(await withoutId.send(message)).toEqual({ rejected: [] });

    const emptyId = new SendGridProvider({
      apiKey: 'k',
      http: () =>
        Promise.resolve(new Response(null, { status: 202, headers: { 'x-message-id': '' } })),
    });
    await emptyId.connect();
    expect(await emptyId.send(message)).toEqual({ rejected: [] });
  });

  it('uses a custom endpoint and throws on a non-2xx response', async () => {
    const { http, calls } = fakeHttp(401);
    const provider = new SendGridProvider({
      apiKey: 'k',
      endpoint: 'https://eu.sendgrid.example/send',
      http,
    });
    await provider.connect();
    await expect(provider.send({ from: 'me@x.com', to: 'a@x.com', subject: 'Hi' })).rejects.toThrow(
      'SendGrid send failed: HTTP 401',
    );
    expect(calls[0]?.url).toBe('https://eu.sendgrid.example/send');
  });

  it('rejects a send before connect and after disconnect, making no HTTP request', async () => {
    // Before this, a send after app.stop() still POSTed a REAL email to
    // SendGrid. Observed through `.catch`, so a synchronous throw would fail.
    const { http, calls } = fakeHttp();
    const provider = new SendGridProvider({ apiKey: 'k', http });
    const message: OutgoingMail = { from: 'me@x.com', to: 'a@x.com', subject: 'Hi' };
    const before = await provider.send(message).then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    expect(before).toBe('SendGridProvider is not connected');

    await provider.connect();
    await provider.disconnect();
    const after = await provider.send(message).then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    expect(after).toBe('SendGridProvider is not connected');

    expect(calls).toHaveLength(0);
  });
});
