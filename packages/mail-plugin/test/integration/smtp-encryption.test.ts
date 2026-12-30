/**
 * SMTP encryption against a plain server that offers AUTH but no STARTTLS:
 * a local host logs in without encryption, a required upgrade is refused
 * before any AUTH line reaches the server, and a non-local configured host
 * requires encryption even when it resolves to a loopback address.
 *
 * @module
 */
import type { AddressInfo, Server, Socket } from 'node:net';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SmtpProvider } from '../../src/providers/smtp-provider.ts';

const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

interface PlainServer {
  port: number;
  lines: string[];
  messages: () => number;
}

async function plainAuthServer(): Promise<PlainServer> {
  const lines: string[] = [];
  let messages = 0;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 plain.test ESMTP\r\n');
    let buffer = '';
    let inData = false;
    let authStep: 'user' | 'pass' | undefined;
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        lines.push(line);
        if (inData) {
          if (line === '.') {
            inData = false;
            messages += 1;
            socket.write('250 queued\r\n');
          }
          continue;
        }
        if (authStep === 'user') {
          authStep = 'pass';
          socket.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (authStep === 'pass') {
          authStep = undefined;
          socket.write('235 authenticated\r\n');
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') {
          socket.write('250-plain.test\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n');
        } else if (line.toUpperCase().startsWith('AUTH PLAIN')) {
          socket.write('235 authenticated\r\n');
        } else if (line.toUpperCase().startsWith('AUTH LOGIN')) {
          // With an initial response the password step is next.
          authStep = line.split(/\s+/).length > 2 ? 'pass' : 'user';
          socket.write('334 VXNlcm5hbWU6\r\n');
        } else if (line.toUpperCase().startsWith('STARTTLS')) {
          // Not offered: an unrecognised command, so a 5yz ETLS, not a 4yz answer.
          socket.write('500 STARTTLS not offered\r\n');
        } else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go\r\n');
        } else if (verb === 'QUIT') {
          socket.end('221 bye\r\n');
        } else {
          socket.write('250 ok\r\n');
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, lines, messages: () => messages };
}

const mail = { from: 'a@x.test', to: 'b@x.test', subject: 's', text: 't' };
const auth = { user: 'u', pass: 'p' };
const NO_ENCRYPTION =
  'mail-plugin (smtp): the server offers no encryption (STARTTLS), so the mail was not sent. Use secure: true for a TLS port, or requireTls: false to send without encryption.';

describe('SMTP encryption against a plain AUTH server', () => {
  it('logs in on a local host without encryption', async () => {
    const { port, lines, messages } = await plainAuthServer();
    const provider = new SmtpProvider({
      host: '127.0.0.1',
      port,
      auth,
      connectionTimeoutMs: 2_000,
      greetingTimeoutMs: 2_000,
      socketTimeoutMs: 2_000,
    });
    await provider.connect();
    await provider.send(mail);
    await provider.disconnect();
    expect(lines.some((line) => line.toUpperCase().startsWith('AUTH'))).toBe(true);
    expect(messages()).toBe(1);
  });

  it('sends no AUTH line when requireTls is set, and refuses with the encryption text', async () => {
    const { port, lines, messages } = await plainAuthServer();
    const provider = new SmtpProvider({
      host: '127.0.0.1',
      port,
      auth,
      requireTls: true,
      connectionTimeoutMs: 2_000,
      greetingTimeoutMs: 2_000,
      socketTimeoutMs: 2_000,
    });
    await provider.connect();
    const error = await provider.send(mail).catch((reason: unknown) => reason);
    await provider.disconnect();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(NO_ENCRYPTION);
    expect((error as Error).cause).toMatchObject({ code: 'ETLS', command: 'STARTTLS' });
    expect(lines.some((line) => line.toUpperCase().startsWith('AUTH'))).toBe(false);
    expect(messages()).toBe(0);
  });

  it('requires encryption for a non-local host even when it resolves to loopback', async () => {
    const { port, lines, messages } = await plainAuthServer();
    const provider = new SmtpProvider(
      {
        host: 'smtp.example.test',
        port,
        auth,
        dnsTtlMs: 60_000,
        connectionTimeoutMs: 2_000,
        greetingTimeoutMs: 2_000,
        socketTimeoutMs: 2_000,
      },
      {
        hrtime: () => performance.now(),
        dns: {
          resolveHost: () => Promise.resolve(['127.0.0.1']),
          resolveSrv: () => Promise.resolve([]),
        },
        random: () => 0,
      },
    );
    await provider.connect();
    const error = await provider.send(mail).catch((reason: unknown) => reason);
    await provider.disconnect();
    expect((error as Error).message).toBe(NO_ENCRYPTION);
    expect(lines.some((line) => line.toUpperCase().startsWith('AUTH'))).toBe(false);
    expect(messages()).toBe(0);
  });

  it('an explicit requireTls: false sends to a non-local host without encryption', async () => {
    const { port, lines, messages } = await plainAuthServer();
    const provider = new SmtpProvider(
      {
        host: 'smtp.example.test',
        port,
        auth,
        requireTls: false,
        dnsTtlMs: 60_000,
        connectionTimeoutMs: 2_000,
        greetingTimeoutMs: 2_000,
        socketTimeoutMs: 2_000,
      },
      {
        hrtime: () => performance.now(),
        dns: {
          resolveHost: () => Promise.resolve(['127.0.0.1']),
          resolveSrv: () => Promise.resolve([]),
        },
        random: () => 0,
      },
    );
    await provider.connect();
    await provider.send(mail);
    await provider.disconnect();
    expect(lines.some((line) => line.toUpperCase().startsWith('AUTH'))).toBe(true);
    expect(messages()).toBe(1);
  });
});
