/**
 * The request line carries the one served status (`servedStatusOf`), read
 * through a real kernel application: an unanswered request, a client that
 * left, and an accepted WebSocket upgrade.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, isWebSocketUpgradeRequest } from '@setu-ts/common';
import type {
  IWebSocketService,
  WebSocketEventSink,
  WebSocketUpgradeDecision,
} from '@setu-ts/common';
import type { RouteHandler } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { LoggerPlugin } from '../../src/index.ts';
import { RecordingLogger } from '../fixtures/recording-logger.ts';

/** A handler that returns without answering, which its type does not allow. */
const unanswered = (() => Promise.resolve()) as unknown as RouteHandler;

/** The sink of an accepted upgrade, which no test reads. */
const WS_SINK: WebSocketEventSink = {
  onOpen: () => {},
  onMessage: () => {},
  onClose: () => {},
  onError: () => {},
};

describe('the request line of the served status (real kernel app)', () => {
  it('logs 500 for a handler that answers nothing, like the client gets', async () => {
    const logger = new RecordingLogger();
    const app = createApplication({
      plugins: [RuntimePlugin(), LoggerPlugin({ transport: 'noop', requestLogging: true })],
    });
    app.router.get('/unanswered', unanswered);
    app.register({
      name: 'recording-logger',
      version: '1.0.0',
      register: (ctx) => {
        ctx.services.register(CAPABILITIES.LOGGER, logger, { override: true });
      },
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: '/unanswered' });
      expect(res.statusCode).toBe(500);
      expect(logger.calls.filter((call) => call.level === 'info')).toEqual([
        {
          level: 'info',
          message: 'request completed',
          meta: {
            method: 'GET',
            path: '/unanswered',
            status: 500,
            duration: expect.any(Number),
          },
        },
      ]);
    } finally {
      await app.stop();
    }
  });

  it('logs 499 and aborted when the handler throws the abort of a client that left', async () => {
    const logger = new RecordingLogger();
    const app = createApplication({
      plugins: [RuntimePlugin(), LoggerPlugin({ transport: 'noop', requestLogging: true })],
    });
    const client = new AbortController();
    app.router.get('/left', (ctx) => {
      client.abort(new Error('gone'));
      throw ctx.signal.reason;
    });
    app.register({
      name: 'recording-logger',
      version: '1.0.0',
      register: (ctx) => {
        ctx.services.register(CAPABILITIES.LOGGER, logger, { override: true });
      },
    });
    await app.start();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/left',
        signal: client.signal,
      });
      expect(res.statusCode).toBe(500);
      // The kernel reports the same abort at info (see its own reporting
      // tests); the request line itself says 499 and aborted.
      expect(logger.calls.filter((call) => call.message === 'request completed')).toEqual([
        {
          level: 'info',
          message: 'request completed',
          meta: {
            method: 'GET',
            path: '/left',
            status: 499,
            duration: expect.any(Number),
            aborted: true,
          },
        },
      ]);
    } finally {
      await app.stop();
    }
  });

  it('logs 101 for an accepted WebSocket upgrade', async () => {
    const logger = new RecordingLogger();
    const app = createApplication({
      plugins: [RuntimePlugin(), LoggerPlugin({ transport: 'noop', requestLogging: true })],
    });
    app.register({
      name: 'accepting-websocket',
      version: '1.0.0',
      provides: [CAPABILITIES.WEBSOCKET],
      register: (ctx) => {
        const service = {
          available: true,
          connectionCount: 0,
          roomCount: 0,
          routeUpgrade(request: Request): Promise<WebSocketUpgradeDecision | null> {
            return isWebSocketUpgradeRequest(request.headers)
              ? Promise.resolve({ accept: true, sink: WS_SINK })
              : Promise.resolve(null);
          },
        } as unknown as IWebSocketService;
        ctx.services.register<IWebSocketService>(CAPABILITIES.WEBSOCKET, service);
      },
    });
    app.register({
      name: 'recording-logger',
      version: '1.0.0',
      register: (ctx) => {
        ctx.services.register(CAPABILITIES.LOGGER, logger, { override: true });
      },
    });
    await app.start();
    try {
      // `inject()` performs no handshake (the adapters answer 101 on the
      // wire), so the upgrade shows in the line the middleware writes.
      await app.inject({
        method: 'GET',
        url: '/ws',
        headers: { upgrade: 'websocket', connection: 'Upgrade' },
      });
      expect(logger.calls.filter((call) => call.level === 'info')).toEqual([
        {
          level: 'info',
          message: 'request completed',
          meta: { method: 'GET', path: '/ws', status: 101, duration: expect.any(Number) },
        },
      ]);
    } finally {
      await app.stop();
    }
  });

  it('logs 500 for an ordinary thrown error (control)', async () => {
    const logger = new RecordingLogger();
    const app = createApplication({
      plugins: [RuntimePlugin(), LoggerPlugin({ transport: 'noop', requestLogging: true })],
    });
    app.router.get('/fault', () => {
      throw new Error('fault');
    });
    app.register({
      name: 'recording-logger',
      version: '1.0.0',
      register: (ctx) => {
        ctx.services.register(CAPABILITIES.LOGGER, logger, { override: true });
      },
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: '/fault' });
      expect(res.statusCode).toBe(500);
      expect(logger.calls.filter((call) => call.level === 'info')).toEqual([
        {
          level: 'info',
          message: 'request completed',
          meta: { method: 'GET', path: '/fault', status: 500, duration: expect.any(Number) },
        },
      ]);
    } finally {
      await app.stop();
    }
  });
});
