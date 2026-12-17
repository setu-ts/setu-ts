/**
 * Per-event gateway routing over real sockets.
 *
 * A route that declares `events` selects a handler by the `event` member of a
 * `{ event, data, id? }` text frame. Everything else — a binary frame, a text
 * frame that is not an envelope, and an envelope naming an event the route does
 * not hold — belongs to the fallback `onMessage`, or is dropped with one `debug`
 * log when the route has no fallback.
 *
 * The cases run against a real kernel application on a real port with real
 * `WebSocket` clients, because the routing decision lives in the adapter's
 * frame sink: a fake transport would prove only that the fake agrees with the
 * implementation.
 *
 * @module
 */

import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type {
  IIngressBehavior,
  ILogger,
  IngressContext,
  IPlugin,
  IPluginContext,
  IWebSocketService,
} from '@setu-ts/common';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import { WebSocketPlugin } from '../../src/index.ts';
import { createFakeLogger } from '../fixtures/fake-runtime.ts';
import type { FakeLogger } from '../fixtures/fake-runtime.ts';

/** Resolves once the socket is open, or rejects on error/timeout. */
function opened(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for open')), 5000);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error('socket errored before opening'));
    };
  });
}

/** Resolves with the next inbound message. */
function nextMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for message')), 5000);
    socket.onmessage = (event: MessageEvent) => {
      clearTimeout(timer);
      resolve(String(event.data));
    };
  });
}

/** Resolves once the socket has closed. */
function closed(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    socket.onclose = () => resolve();
  });
}

/** A free port, claimed for this test process by the shared helper. */
function freePort(): Promise<number> {
  return nodeUnusedPort();
}

/** A minimal plugin that publishes a capturing logger under the logger token. */
function fakeLoggerPlugin(logger: ILogger): IPlugin {
  return {
    name: 'fake-logger-plugin',
    version: '0.0.0',
    provides: [CAPABILITIES.LOGGER],
    priority: PLUGIN_PRIORITY.HIGH,
    register(ctx: IPluginContext): void {
      ctx.services.register<ILogger>(CAPABILITIES.LOGGER, logger);
    },
  };
}

interface StartedGateway {
  readonly app: ReturnType<typeof createApplication>;
  readonly port: number;
  readonly ws: IWebSocketService;
}

/**
 * Starts a real application, optionally with a capturing logger, and registers
 * one gateway route on it.
 */
async function startGateway(
  register: (ws: IWebSocketService) => void,
  logger?: FakeLogger,
): Promise<StartedGateway> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ...(logger === undefined ? [] : [fakeLoggerPlugin(logger)]),
      WebSocketPlugin(),
    ],
  });
  const port = await freePort();
  await app.start({ port });
  const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
  register(ws);
  return { app, port, ws };
}

describe('gateway per-event routing (real sockets)', () => {
  it('dispatches a text frame to the handler its event names, with the frame data', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/gateway', {
        events: {
          'chat.send': (conn, data) => {
            conn.send(`chat:${JSON.stringify(data)}`);
          },
          'room.count': (conn) => {
            conn.send('count:7');
          },
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/gateway`);
    try {
      await opened(client);

      const chatFrame = nextMessage(client);
      client.send('{"event":"chat.send","data":{"text":"hi","n":2}}');
      expect(await chatFrame).toBe('chat:{"text":"hi","n":2}');

      // An envelope without `data` reaches its handler with `undefined`, not a
      // fabricated empty payload.
      const countFrame = nextMessage(client);
      client.send('{"event":"room.count"}');
      expect(await countFrame).toBe('count:7');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('routes a binary frame, a non-envelope and an unknown event to the fallback onMessage', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/mixed', {
        events: {
          known: (conn) => {
            conn.send('handled');
          },
        },
        onMessage: (conn, data) => {
          conn.send(typeof data === 'string' ? `fallback:${data}` : 'binary');
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/mixed`);
    try {
      await opened(client);

      const binary = nextMessage(client);
      client.send(new Uint8Array([1, 2, 3]));
      expect(await binary).toBe('binary');

      const plainText = nextMessage(client);
      client.send('hello');
      expect(await plainText).toBe('fallback:hello');

      const unknown = nextMessage(client);
      client.send('{"event":"unknown","data":1}');
      expect(await unknown).toBe('fallback:{"event":"unknown","data":1}');

      // The control: the route's own event still dispatches, so the fallback
      // claims only what the event table does not.
      const known = nextMessage(client);
      client.send('{"event":"known"}');
      expect(await known).toBe('handled');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('drops a frame no handler claims, logging it once at debug', async () => {
    const logger = createFakeLogger();
    const { app, port } = await startGateway((ws) => {
      // No onMessage: this route speaks only its event protocol.
      ws.route('/ws/events-only', {
        events: {
          ping: (conn) => {
            conn.send('pong');
          },
        },
      });
    }, logger);
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/events-only`);
    try {
      await opened(client);

      // The unknown event is dropped; the following ping's reply is the next
      // frame, which proves the dropped one produced no reply at all.
      const pong = nextMessage(client);
      client.send('{"event":"nope","data":1}');
      client.send('{"event":"ping"}');
      expect(await pong).toBe('pong');

      const drops = logger.entries.filter(
        (entry) => entry.message === 'websocket: dropped a frame no handler claims',
      );
      expect(drops).toHaveLength(1);
      expect(drops[0]?.level).toBe('debug');
      expect(drops[0]?.metadata).toEqual({ path: '/ws/events-only', event: 'nope' });
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('drops a binary frame on a routable route with no fallback, logging it once at debug', async () => {
    const logger = createFakeLogger();
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/events-binary', {
        events: {
          ping: (conn) => {
            conn.send('pong');
          },
        },
      });
    }, logger);
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/events-binary`);
    try {
      await opened(client);

      // A binary frame is the application's own protocol, so it is never an
      // envelope: dropped like any other frame nothing claims. The following
      // ping's reply proves the drop produced no reply.
      const pong = nextMessage(client);
      client.send(new Uint8Array([1, 2, 3]));
      client.send('{"event":"ping"}');
      expect(await pong).toBe('pong');

      const drops = logger.entries.filter(
        (entry) => entry.message === 'websocket: dropped a binary frame no handler claims',
      );
      expect(drops).toHaveLength(1);
      expect(drops[0]?.level).toBe('debug');
      expect(drops[0]?.metadata).toEqual({ path: '/ws/events-binary' });
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('treats inherited names such as toString and __proto__ as unknown events', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/hostile', {
        events: {
          real: (conn) => {
            conn.send('handled');
          },
        },
        onMessage: (conn, data) => {
          conn.send(`fallback:${String(data)}`);
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/hostile`);
    try {
      await opened(client);
      for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
        const reply = nextMessage(client);
        client.send(JSON.stringify({ event: name }));
        // The prototype chain is never consulted: each reaches the fallback,
        // which echoes the raw frame rather than any inherited function.
        expect(await reply).toBe(`fallback:{"event":"${name}"}`);
      }
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('shows ingress behaviours the path-qualified event name and the frame data', async () => {
    const seen: IngressContext<unknown>[] = [];
    const recorder: IIngressBehavior = {
      handle(context: IngressContext<unknown>, next: () => Promise<void>): Promise<void> {
        seen.push(context);
        return next();
      },
    };
    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin({ behaviors: [recorder] })],
    });
    const port = await freePort();
    await app.start({ port });
    const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
    ws.route('/ws/observed', {
      events: {
        'chat.send': (conn, data) => {
          conn.send(`handled:${JSON.stringify(data)}`);
        },
      },
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/observed`);
    try {
      await opened(client);
      const reply = nextMessage(client);
      client.send('{"event":"chat.send","data":{"text":"hi"}}');
      expect(await reply).toBe('handled:{"text":"hi"}');

      // `name` distinguishes two events on one route; `payload` is what the
      // handler gets, so a behaviour can inspect one without the envelope.
      expect(seen).toEqual([
        { kind: 'websocket', name: '/ws/observed#chat.send', payload: { text: 'hi' } },
      ]);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });
});
