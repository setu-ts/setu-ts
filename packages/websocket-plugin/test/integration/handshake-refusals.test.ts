/**
 * A client's malformed WebSocket handshake gets the same answer on every
 * runtime (V13-276): Node's `ws` rules, which Deno's adapter now applies itself.
 *
 * Runs on a real server on whichever runtime executes it — Node on the Node
 * lane, Deno on the Deno lane — and sends raw handshakes, so the answer is the
 * one a client sees on the wire. The table is the measured behaviour per case.
 * Bun answers its own handshake (it sends 426 for a version mismatch); the
 * Workers adapter's own check is `workers-handshake-refusal.test.ts` and the
 * Workers e2e (a missing key, before `onOpen`); the adapter-side
 * platform faults are `handshake-platform-faults.test.ts` in the runtime package.
 *
 * @module
 */

import { CAPABILITIES, type IWebSocketService } from '@setu-ts/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createServer } from 'node:net';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '../../src/index.ts';

const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

/** One handshake: its extra headers and the status and headers a client must get. */
interface Case {
  readonly name: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
  readonly version?: string;
  /** Whether the handshake sends `Connection: Upgrade` (default: it does). */
  readonly connection?: false;
  readonly method?: string;
}

/** The client-fault arm, the same on Node and Deno. */
const CASES: readonly Case[] = [
  // RFC 6455 needs `Connection: Upgrade`; without it this is no upgrade, so the
  // WebSocket route does not match. Only a Worker-to-Worker call on Workers is
  // treated otherwise (workers-handshake-refusal.test.ts).
  {
    name: 'Upgrade without Connection: not an upgrade',
    headers: { key: KEY, version: '13' },
    connection: false,
    status: 404,
  },
  { name: 'a POST handshake', headers: { key: KEY, version: '13' }, method: 'POST', status: 400 },
  { name: 'a valid handshake', headers: { key: KEY, version: '13' }, status: 101 },
  { name: 'version 8, which ws accepts', headers: { key: KEY, version: '8' }, status: 101 },
  { name: 'no key', headers: { version: '13' }, status: 400 },
  { name: 'a key that is not 16 bytes', headers: { key: 'short', version: '13' }, status: 400 },
  {
    name: 'a key without its padding',
    headers: { key: 'dGhlIHNhbXBsZSBub25jZQ', version: '13' },
    status: 400,
  },
  { name: 'no version', headers: { key: KEY }, status: 400, version: '13, 8' },
  { name: 'version 7', headers: { key: KEY, version: '7' }, status: 400, version: '13, 8' },
  {
    name: 'a version that is not a number',
    headers: { key: KEY, version: 'x' },
    status: 400,
    version: '13, 8',
  },
];

/** A free local port. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address !== null) resolve(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

/** Sends one raw handshake and resolves with the response head. */
function handshake(
  port: number,
  headers: Case['headers'],
  connection = true,
  method = 'GET',
): Promise<string> {
  const lines = [
    `${method} /ws HTTP/1.1`,
    'Host: 127.0.0.1',
    'Upgrade: websocket',
    ...(connection ? ['Connection: Upgrade'] : []),
    ...(headers['key'] === undefined ? [] : [`Sec-WebSocket-Key: ${headers['key']}`]),
    ...(headers['version'] === undefined ? [] : [`Sec-WebSocket-Version: ${headers['version']}`]),
  ];
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let head = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no response head; got ${JSON.stringify(head)}`));
    }, 5000);
    socket.on('data', (chunk: Uint8Array) => {
      head += new TextDecoder().decode(chunk);
      if (head.includes('\r\n\r\n')) {
        clearTimeout(timer);
        socket.destroy();
        resolve(head.slice(0, head.indexOf('\r\n\r\n')));
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** The status code and lower-cased headers of a response head. */
function parse(head: string): { status: number; headers: Map<string, string> } {
  const [statusLine = '', ...rest] = head.split('\r\n');
  const headers = new Map<string, string>();
  for (const line of rest) {
    const colon = line.indexOf(':');
    if (colon > 0)
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(statusLine.split(' ')[1]), headers };
}

describe('a malformed handshake is refused the same way on every runtime (V13-276)', () => {
  let app: IKernelApplication;
  let port = 0;

  beforeAll(async () => {
    port = await freePort();
    app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin({
          maxConnections: 2,
          routes: [{ path: '/ws', handlers: { onOpen: () => {} } }],
        }),
      ],
    });
    await app.start({ port, hostname: '127.0.0.1' });
  });

  afterAll(async () => {
    await app.stop();
  });

  for (const entry of CASES) {
    it(`${entry.name}: ${String(entry.status)}`, async () => {
      const { status, headers } = parse(
        await handshake(port, entry.headers, entry.connection !== false, entry.method),
      );

      expect(status).toBe(entry.status);
      if (status === 101) {
        const service = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
        for (let turn = 0; turn < 200 && service.connectionCount > 0; turn++) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(service.connectionCount).toBe(0);
      }
      if (entry.version !== undefined) {
        expect(headers.get('sec-websocket-version')).toBe(entry.version);
      }
    });
  }
  it('keeps admission available after repeated malformed handshakes', async () => {
    for (const headers of [
      { key: 'short', version: '13' },
      { key: KEY, version: '7' },
    ]) {
      for (let attempt = 0; attempt < 5; attempt++) {
        expect(parse(await handshake(port, headers)).status).toBe(400);
      }
    }
    expect(parse(await handshake(port, { key: KEY, version: '13' })).status).toBe(101);
  });
});

if (process.versions['deno'] !== undefined) {
  it('releases a reserved place when a Deno client closes during the handshake', async () => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();
    let opens = 0;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin({
          maxConnections: 1,
          routes: [
            {
              path: '/ws',
              handlers: {
                onOpen: () => {
                  opens++;
                },
                onMessage: (connection, message) => {
                  connection.send(message);
                },
              },
            },
          ],
        }),
      ],
    });
    app.router.get('/', (ctx) => ctx.response.text('ready'));
    app.middleware.add(async (ctx, next) => {
      await next();
      if (ctx.request.headers.get('x-pause') === 'yes') {
        entered.resolve();
        await resume.promise;
        exited.resolve();
      }
    });
    const port = await freePort();
    await app.start({ port, hostname: '127.0.0.1' });
    const origin = `http://127.0.0.1:${port}`;
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        [
          'GET /ws HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${KEY}`,
          'Sec-WebSocket-Version: 13',
          'X-Pause: yes',
          '',
          '',
        ].join('\r\n'),
      );
    });
    const closed = new Promise<void>((resolve) => {
      socket.once('close', resolve);
    });
    try {
      await entered.promise;
      expect(parse(await handshake(port, { key: KEY, version: '13' })).status).toBe(503);
      socket.destroy();
      await closed;
      expect(await (await fetch(origin)).text()).toBe('ready');
      resume.resolve();
      await exited.promise;
      expect(await (await fetch(origin)).text()).toBe('ready');

      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      try {
        const message = await new Promise<unknown>((resolve, reject) => {
          ws.addEventListener('open', () => ws.send('hello'), { once: true });
          ws.addEventListener('message', (event) => resolve(event.data), { once: true });
          ws.addEventListener('error', () => reject(new Error('WebSocket did not open')), {
            once: true,
          });
        });
        expect(message).toBe('hello');
        expect(opens).toBe(1);
        const done = new Promise<void>((resolve) =>
          ws.addEventListener('close', () => resolve(), { once: true }),
        );
        ws.close();
        await done;
        const service = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
        expect(service.connectionCount).toBe(0);
        expect(parse(await handshake(port, { key: KEY, version: '13' })).status).toBe(101);
      } finally {
        ws.close();
      }
    } finally {
      socket.destroy();
      resume.resolve();
      await app.stop();
    }
  });
}
