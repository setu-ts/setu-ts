/**
 * Connection reuse through the real nodemailer pool: sequential sends share
 * one connection, a connection dropped by the server after the final dot
 * delivers the mail once and is replaced, and `disconnect()` closes the
 * pool's sockets.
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

interface PoolServer {
  port: number;
  connections: () => number;
  messages: () => number;
  openSockets: () => number;
}

async function poolServer(dropAfterDot: boolean): Promise<PoolServer> {
  let connections = 0;
  let messages = 0;
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 pool.test ESMTP\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            messages += 1;
            socket.write('250 queued\r\n');
            if (dropAfterDot) socket.destroy();
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'DATA') {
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
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    messages: () => messages,
    openSockets: () => sockets.size,
  };
}

const mail = { from: 'a@x.test', to: 'b@x.test', subject: 's', text: 't' };

describe('SMTP pool', () => {
  it('five mails use one connection', async () => {
    const { port, connections, messages } = await poolServer(false);
    const provider = new SmtpProvider({
      host: '127.0.0.1',
      port,
      connectionTimeoutMs: 2_000,
      greetingTimeoutMs: 2_000,
      socketTimeoutMs: 2_000,
    });
    try {
      await provider.connect();
      for (let i = 0; i < 5; i++) await provider.send(mail);
      expect(messages()).toBe(5);
      expect(connections()).toBe(1);
    } finally {
      await provider.disconnect();
    }
  });

  it('a server that drops after the final dot gets the mail once, and the next send opens a new connection', async () => {
    const { port, connections, messages } = await poolServer(true);
    const provider = new SmtpProvider({
      host: '127.0.0.1',
      port,
      connectionTimeoutMs: 2_000,
      greetingTimeoutMs: 2_000,
      socketTimeoutMs: 2_000,
    });
    try {
      await provider.connect();
      await provider.send(mail);
      expect(messages()).toBe(1);
      await provider.send(mail);
      expect(messages()).toBe(2);
      expect(connections()).toBe(2);
    } finally {
      await provider.disconnect();
    }
  });

  it('disconnect closes the pool sockets', async () => {
    const { port, openSockets } = await poolServer(false);
    const provider = new SmtpProvider({
      host: '127.0.0.1',
      port,
      connectionTimeoutMs: 2_000,
      greetingTimeoutMs: 2_000,
      socketTimeoutMs: 2_000,
    });
    await provider.connect();
    await provider.send(mail);
    expect(openSockets()).toBe(1);
    await provider.disconnect();
    const deadline = performance.now() + 1_000;
    while (openSockets() > 0 && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(openSockets()).toBe(0);
  });
});
