/**
 * SMTP refused recipients through the REAL nodemailer against a scripted
 * `node:net` server: a server that refuses ONE of two recipients still takes
 * the message for the other, so the send resolves with that address in
 * `rejected` and a `messageId`; a server that refuses the ONLY recipient fails
 * the send.
 *
 * The server reads commands line by line from a buffer that survives any TCP
 * chunk split — a command (or the DATA terminator) may arrive across several
 * `data` events, so nothing here assumes one chunk per line.
 *
 * @module
 */
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SmtpProvider } from '../../src/providers/smtp-provider.ts';

/** The recipient the scripted server refuses with a 550. */
const REFUSED = 'refused@x.test';

let server: Server;
let port = 0;
/** Messages the server took to completion (a full DATA body). */
let delivered = 0;
/** Open connections, destroyed in `afterAll` so the close cannot hang. */
const sockets = new Set<Socket>();

function speakSmtp(socket: Socket): void {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.write('220 smtp.test ESMTP\r\n');
  // Commands are buffered until a full CRLF-terminated line is present; the
  // DATA body is buffered until the whole `CRLF.CRLF` terminator is seen.
  let commands = '';
  let inData = false;
  let body = '';
  socket.on('data', (chunk) => {
    if (inData) {
      body += chunk.toString();
      if (body.endsWith('\r\n.\r\n')) {
        inData = false;
        body = '';
        delivered += 1;
        socket.write('250 queued\r\n');
      }
      return;
    }
    commands += chunk.toString();
    let end: number;
    // Each pass consumes one CRLF-terminated line, so `commands` shrinks by
    // at least two characters every pass and the loop always ends.
    while ((end = commands.indexOf('\r\n')) !== -1) {
      const line = commands.slice(0, end);
      commands = commands.slice(end + 2);
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === 'EHLO' || verb === 'HELO') {
        socket.write('250 smtp.test\r\n');
      } else if (verb === 'RCPT') {
        const refused = line.toLowerCase().includes(`<${REFUSED}>`);
        socket.write(refused ? '550 no such user\r\n' : '250 ok\r\n');
      } else if (verb === 'DATA') {
        inData = true;
        body = '';
        socket.write('354 go ahead\r\n');
      } else if (verb === 'QUIT') {
        socket.end('221 bye\r\n');
      } else {
        // MAIL FROM, RSET, NOOP and anything else the client sends.
        socket.write('250 ok\r\n');
      }
    }
  });
}

beforeAll(async () => {
  server = createServer(speakSmtp);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A provider on the scripted server, through the real lazy nodemailer import. */
function provider(): SmtpProvider {
  return new SmtpProvider({
    host: '127.0.0.1',
    port,
    connectionTimeoutMs: 2_000,
    greetingTimeoutMs: 2_000,
    socketTimeoutMs: 5_000,
  });
}

describe('SMTP refused recipients with the real nodemailer', () => {
  it('one of two recipients refused resolves with that address and a messageId', async () => {
    const smtp = provider();
    await smtp.connect();
    try {
      const result = await smtp.send({
        from: 'sender@x.test',
        to: ['ok@x.test', REFUSED],
        subject: 'partial',
        text: 'body',
      });
      expect(result.rejected).toEqual([REFUSED]);
      expect(typeof result.messageId).toBe('string');
      expect(result.messageId).not.toBe('');
      // The message was taken for the accepted recipient.
      expect(delivered).toBe(1);
    } finally {
      await smtp.disconnect();
    }
  }, 10_000);

  it('the only recipient refused rejects the send', async () => {
    const smtp = provider();
    await smtp.connect();
    const before = delivered;
    try {
      await expect(
        smtp.send({ from: 'sender@x.test', to: REFUSED, subject: 'all', text: 'body' }),
      ).rejects.toThrow(/all recipients were rejected/);
      // No message body was taken.
      expect(delivered).toBe(before);
    } finally {
      await smtp.disconnect();
    }
  }, 10_000);
});
