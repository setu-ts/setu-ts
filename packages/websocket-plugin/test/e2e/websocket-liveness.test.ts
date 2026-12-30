import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import NodeWebSocket from 'ws';
import { CAPABILITIES } from '@setu-ts/common';
import type { IWebSocketConnection, IWebSocketService, WebSocketCloseEvent } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { unusedPort } from '../../../../test/node-helpers.ts';
import { WebSocketPlugin } from '../../src/index.ts';

function opened(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket did not open')), 5000);
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('socket failed to open'));
      },
      { once: true },
    );
  });
}

it('keeps a silent browser socket open and closes a peer that ignores pings', async () => {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      WebSocketPlugin({
        heartbeatMs: 25,
        idleTimeoutMs: 150,
        routes: [{ path: '/ws', handlers: {} }],
      }),
    ],
  });
  const port = await unusedPort();
  await app.start({ port, hostname: '127.0.0.1' });
  const url = `ws://127.0.0.1:${port}/ws`;
  const browser = new WebSocket(url);
  const silent = new NodeWebSocket(url, { autoPong: false });
  const messages: unknown[] = [];
  let pings = 0;
  browser.onmessage = (event) => void messages.push(event.data);
  silent.on('ping', () => {
    pings++;
  });
  try {
    await opened(browser);
    const [code, reason] = await once(silent, 'close', { signal: AbortSignal.timeout(5000) });
    expect(code).toBe(1001);
    expect(String(reason)).toBe('Idle timeout');
    expect(pings).toBeGreaterThan(0);
    await delay(450);
    expect(browser.readyState).toBe(WebSocket.OPEN);
    expect(messages).toEqual([]);
  } finally {
    browser.close();
    silent.terminate();
    await app.stop();
  }
});

it('closes a client that stops reading and keeps delivering to the room', async () => {
  const maxBufferedBytes = 128 * 1024;
  const app = createApplication({
    plugins: [RuntimePlugin(), WebSocketPlugin({ maxBufferedBytes })],
  });
  const port = await unusedPort();
  await app.start({ port, hostname: '127.0.0.1' });
  const service = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
  const room = service.room('clients');
  const connections = new Map<string, IWebSocketConnection>();
  const serverCloses: WebSocketCloseEvent[] = [];
  service.route('/ws', {
    onOpen(conn, context) {
      connections.set(context.query.peer ?? '', conn);
      room.add(conn);
    },
    onClose(conn, event) {
      if (conn === connections.get('slow')) serverCloses.push(event);
    },
  });
  const url = `ws://127.0.0.1:${port}/ws`;
  const slow = new NodeWebSocket(`${url}?peer=slow`);
  const healthy = new NodeWebSocket(`${url}?peer=healthy`);
  try {
    await Promise.all(
      [slow, healthy].map((client) =>
        once(client, 'open', {
          signal: AbortSignal.timeout(5000),
        }),
      ),
    );
    slow.pause();
    const blocked = connections.get('slow')!;
    const chunk = new Uint8Array(32 * 1024);
    for (let i = 0; i < 1024 && blocked.bufferedAmount === 0; i++) blocked.send(chunk);
    expect(blocked.bufferedAmount).toBeGreaterThan(0);
    expect(blocked.isOpen).toBe(true);

    const messages: string[] = [];
    healthy.on('message', (data, binary) => {
      if (!binary) messages.push(String(data));
    });
    for (let i = 0; i < 8 && blocked.isOpen; i++) {
      room.broadcast(chunk);
    }
    expect(blocked.isOpen).toBe(false);
    expect(connections.get('healthy')?.isOpen).toBe(true);
    room.broadcast('still here');

    const closed = once(slow, 'close', { signal: AbortSignal.timeout(5000) });
    slow.resume();
    const [code, reason] = await closed;
    expect(code).toBe(1013);
    expect(String(reason)).toBe('Client too slow');
    await expect.poll(() => serverCloses).toEqual([{ code: 1013, reason: 'Client too slow' }]);
    await expect.poll(() => messages.at(-1)).toBe('still here');
  } finally {
    slow.terminate();
    healthy.terminate();
    await app.stop();
  }
});
