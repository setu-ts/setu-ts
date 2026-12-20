import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';
/** Real-socket heartbeat exercise for the portable client. */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '../../../websocket-plugin/src/index.ts';
import { createRealtimeClient } from '../../src/realtime/realtime-client.ts';
import { createApp as createRealtimeClientApp } from '../../../../apps/realtime-clients/setu.config.ts';

function freePort(): Promise<number> {
  return nodeUnusedPort();
}

describe('createRealtimeClient (e2e)', () => {
  it('delivers real text, binary, and text frames in wire order', async () => {
    const port = await freePort();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin({
          scalingNotice: false,
          routes: [
            {
              path: '/ws/frames',
              handlers: {
                onOpen(connection) {
                  connection.send('first');
                  connection.send(new Uint8Array([0, 127, 255]));
                  connection.send('last');
                },
              },
            },
          ],
        }),
      ],
    });
    await app.start({ port });
    try {
      const frames: unknown[] = [];
      const errors: unknown[] = [];
      const client = createRealtimeClient({
        url: `ws://127.0.0.1:${port}/ws/frames`,
        parse: (data) => data,
        reconnect: { maxAttempts: 0 },
        onMessage: (message) => frames.push(message.data),
        onBinary: (data: ArrayBuffer) => frames.push([...new Uint8Array(data)]),
        onError: (error) => errors.push(error),
      });
      try {
        await expect.poll(() => frames.at(-1)).toBe('last');
        expect(frames).toEqual(['first', [0, 127, 255], 'last']);
        expect(errors).toEqual([]);
      } finally {
        client.close();
      }
    } finally {
      await app.stop();
    }
  });

  it('keeps a read-only subscriber alive through the real idle sweep', async () => {
    const port = await freePort();
    const app = createRealtimeClientApp();
    await app.start({ port });
    let unexpectedlyClosed = false;
    let stopping = false;
    const client = createRealtimeClient({
      url: `ws://127.0.0.1:${port}/ws/idle`,
      parse: (data) => data,
      reconnect: { maxAttempts: 0 },
      onMessage: () => {},
      onStateChange: (state) => {
        if (state === 'closed' && !stopping) unexpectedlyClosed = true;
      },
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(unexpectedlyClosed).toBe(false);
    } finally {
      stopping = true;
      client.close();
      await app.stop();
    }
  });
});
