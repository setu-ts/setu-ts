/**
 * What a caller is answered when a mail cannot be sent, per provider: `503` when
 * the mail was not taken, `504` when it may have been, a masked `500` for a
 * refusal that repeating cannot change.
 *
 * SMTP runs the real nodemailer and SES the real AWS SDK, both against a server
 * in this file.
 *
 * @module
 */
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo, Server, Socket } from 'node:net';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import { toSmtpError } from '../../src/providers/bounded-send.ts';
import { SendGridProvider } from '../../src/providers/sendgrid-provider.ts';
import { SesProvider } from '../../src/providers/ses-provider.ts';
import { SmtpProvider } from '../../src/providers/smtp-provider.ts';

const mail = { from: 'a@x.test', to: 'b@x.test', subject: 's', text: 't' };
/** The masked `500`: no status hint, so the error handler hides the error. */
const MASKED = undefined;

const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const statusOf = (sending: Promise<unknown>): Promise<number | undefined | 'sent'> =>
  sending.then(
    () => 'sent' as const,
    (error: unknown) => httpStatusHintOf(error)?.status,
  );

type Step = 'greeting' | 'MAIL' | 'RCPT' | 'END';
type Reaction = string | ((socket: Socket) => void);

/** An SMTP server that answers normally except where `script` says otherwise. */
function smtp(script: Partial<Record<Step, Reaction>>): Promise<number> {
  return listen(
    createServer((socket) => {
      const react = (step: Step, normal: string): void => {
        const reaction = script[step] ?? normal;
        if (typeof reaction === 'string') socket.write(`${reaction}\r\n`);
        else reaction(socket);
      };
      react('greeting', '220 hi');
      let inData = false;
      socket.on('data', (chunk) => {
        const text = chunk.toString();
        if (inData) {
          if (!text.endsWith('.\r\n')) return;
          inData = false;
          react('END', '250 ok');
          return;
        }
        const verb = text.slice(0, 4).toUpperCase();
        if (verb === 'DATA') {
          inData = true;
          socket.write('354 go\r\n');
        } else if (verb === 'MAIL' || verb === 'RCPT') react(verb, '250 ok');
        else socket.write('250 ok\r\n');
      });
    }),
  );
}

const silence = (): void => {};
const close = (socket: Socket): void => void socket.end();
const reset = (socket: Socket): void => void socket.resetAndDestroy();

describe('SMTP', () => {
  const cases: [string, Partial<Record<Step, Reaction>>, number | undefined][] = [
    ['a server that never greets', { greeting: silence }, 503],
    ['a 421 greeting', { greeting: '421 busy' }, 503],
    ['a 554 greeting', { greeting: '554 no service' }, MASKED],
    ['a close before the greeting', { greeting: close }, 504],
    ['a 451 to MAIL FROM', { MAIL: '451 try later' }, 503],
    ['a 550 to RCPT TO', { RCPT: '550 no such user' }, MASKED],
    ['a 452 after the message', { END: '452 disk full' }, 503],
    ['a 554 after the message', { END: '554 refused' }, MASKED],
    ['a close after the message', { END: close }, 504],
    ['a reset after the message', { END: reset }, 504],
    ['no answer after the message', { END: silence }, 504],
  ];
  for (const [name, script, status] of cases) {
    it(`${name}: ${status ?? 'masked 500'}`, async () => {
      const provider = new SmtpProvider({
        host: '127.0.0.1',
        port: await smtp(script),
        connectionTimeoutMs: 300,
        greetingTimeoutMs: 300,
        // The first limit reached decides the status, so only one of them may be short.
        socketTimeoutMs: script.greeting === silence ? 5_000 : 300,
      });
      await provider.connect();
      expect(await statusOf(provider.send(mail))).toBe(status);
      await provider.disconnect();
    });
  }

  it('a refused connection and an unknown host: 503; a TLS failure: masked 500', async () => {
    const closed = await listen(createServer());
    await new Promise((resolve) => servers.pop()!.close(resolve));
    const plain = await smtp({});
    for (const [options, status] of [
      [{ host: '127.0.0.1', port: closed }, 503],
      [{ host: 'mail.invalid', port: 25 }, 503],
      [{ host: '127.0.0.1', port: plain, secure: true }, MASKED],
    ] as const) {
      const provider = new SmtpProvider({ ...options, connectionTimeoutMs: 2_000 });
      await provider.connect();
      expect(await statusOf(provider.send(mail)), JSON.stringify(options)).toBe(status);
      await provider.disconnect();
    }
  });

  it('a connection lost during the TLS handshake: 504; a port that is not one: masked 500', async () => {
    const offersStartTls = (socket: Socket): void => {
      socket.write('220 hi\r\n');
      socket.on('data', (chunk) => {
        if (chunk.toString().startsWith('EHLO')) socket.write('250-hi\r\n250 STARTTLS\r\n');
        else if (chunk.toString().startsWith('STARTTLS')) {
          socket.write('220 go\r\n');
          socket.once('data', () => socket.end());
        }
      });
    };
    // Once the client's bytes arrive: a reset at accept can reach it as a failed connect.
    const resetHandshake = (socket: Socket): void => void socket.once('data', () => reset(socket));
    for (const [name, options, status] of [
      ['closed', { port: await listen(createServer(close)), secure: true }, 504],
      ['reset', { port: await listen(createServer(resetHandshake)), secure: true }, 504],
      ['STARTTLS', { port: await listen(createServer(offersStartTls)) }, 504],
    ] as const) {
      const provider = new SmtpProvider({ host: '127.0.0.1', ...options });
      await provider.connect();
      expect(await statusOf(provider.send(mail)), name).toBe(status);
      await provider.disconnect();
    }
    // A port that is not one is refused at construction; the bad-port error
    // shape a transport still reports is classified as a masked 500.
    expect(() => new SmtpProvider({ host: '127.0.0.1', port: 99_999 })).toThrow(RangeError);
    const badPort = Object.assign(new Error('bad port'), {
      code: 'ECONNECTION',
      command: 'CONN',
      originalCode: 'ERR_SOCKET_BAD_PORT',
    });
    expect(httpStatusHintOf(toSmtpError(badPort, false))?.status).toBe(MASKED);
  });

  it('keeps the original as the cause, and wraps a transport that rejects with no Error', () => {
    const lost = Object.assign(new Error('gone'), { code: 'ECONNECTION', command: 'CONN' });
    expect(toSmtpError(lost, false).cause).toBe(lost);
    expect(toSmtpError(null, false).message).toBe('null');
    expect(toSmtpError('text', false).message).toBe('text');
  });
});

/** The table both HTTP providers follow. */
const ANSWERS: [number, number | undefined][] = [
  [400, MASKED],
  [401, MASKED],
  [403, MASKED],
  [413, MASKED],
  [429, 503],
  [500, 504],
  [502, 504],
  [503, 503],
  [504, 504],
];

describe('SendGrid', () => {
  it('a refused fetch to localhost, wrapped as an AggregateError cause: 503', async () => {
    const closed = await listen(createServer());
    await new Promise((resolve) => servers.pop()!.close(resolve));
    const provider = new SendGridProvider({
      apiKey: 'k',
      endpoint: `http://localhost:${closed}/v3/mail/send`,
      requestTimeoutMs: 2_000,
    });
    await provider.connect();
    expect(await statusOf(provider.send(mail))).toBe(503);
    await provider.disconnect();
  });

  for (const [answered, status] of ANSWERS) {
    it(`HTTP ${answered}: ${status ?? 'masked 500'}`, async () => {
      const provider = new SendGridProvider({
        apiKey: 'k',
        http: () =>
          Promise.resolve(Response.json({ errors: [{ message: 'why' }] }, { status: answered })),
      });
      await provider.connect();
      const error = (await provider.send(mail).catch((reason: unknown) => reason)) as Error;
      expect(httpStatusHintOf(error)?.status).toBe(status);
      const refusal = status === undefined ? error : (error.cause as Error);
      expect(refusal.message).toBe(`SendGrid send failed: HTTP ${answered}: why`);
    });
  }
});

describe('SES through the real SDK', () => {
  /** Answers each request with the next entry, repeating the last. */
  async function ses(answers: { status: number; type?: string }[]) {
    let requests = 0;
    const port = await listen(
      createHttpServer((request, response) => {
        request.resume();
        request.on('end', () => {
          const { status, type } = answers[Math.min(requests, answers.length - 1)]!;
          requests += 1;
          response.writeHead(status, {
            'content-type': 'application/json',
            ...(type !== undefined && { 'x-amzn-errortype': type }),
          });
          response.end(JSON.stringify(status < 300 ? { MessageId: 'm' } : { message: 'why' }));
        });
      }),
    );
    const provider = new SesProvider({
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'secret',
      endpoint: `http://127.0.0.1:${port}`,
    });
    await provider.connect();
    return { provider, requests: () => requests };
  }

  it('a refused address, which the SDK does not retry: masked 500', async () => {
    const { provider, requests } = await ses([{ status: 400, type: 'MessageRejected' }]);
    expect(await statusOf(provider.send(mail))).toBe(MASKED);
    expect(requests()).toBe(1);
  });

  for (const [name, answer] of [
    ['ThrottlingException', { status: 400, type: 'ThrottlingException' }],
    ['LimitExceededException', { status: 400, type: 'LimitExceededException' }],
    ['a 429 with no known name', { status: 429 }],
    ['a 503', { status: 503 }],
    ['a 500', { status: 500 }],
  ] as const) {
    it(`${name} after the SDK retried: 504`, async () => {
      const { provider, requests } = await ses([answer]);
      expect(await statusOf(provider.send(mail))).toBe(504);
      expect(requests()).toBeGreaterThan(1);
    });
  }

  for (const [answered, status] of ANSWERS) {
    it(`HTTP ${answered} from an injected client that sent once: ${status ?? 'masked 500'}`, async () => {
      const refusal = Object.assign(new Error('why'), {
        $metadata: { httpStatusCode: answered, attempts: 1 },
      });
      const provider = new SesProvider({
        client: { sendEmail: () => Promise.reject(refusal) },
      });
      await provider.connect();
      expect(await statusOf(provider.send(mail))).toBe(status);
    });
  }
});
