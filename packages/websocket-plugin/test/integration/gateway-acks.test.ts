/**
 * Acknowledgements over a socket.
 *
 * A frame with an id receives the handler's data or an error. Caller errors
 * can include detail and field issues.
 *
 * The routing and reply decisions are driven over real sockets. Two cases
 * cannot be produced through one — a reply the socket refuses because the
 * handler closed it, and a reply writer that throws — and are driven directly
 * through the upgrade router's sink with a fake transport instead.
 *
 * @module
 */

import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DecoratorPlugin, Gateway, OnMessage } from '@setu-ts/decorator-plugin';
import { HttpError } from '@setu-ts/exceptions';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import type {
  IIngressBehavior,
  ILogger,
  IPlugin,
  IPluginContext,
  IValidationService,
  IWebSocketConnection,
  IWebSocketService,
  WebSocketEventSink,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  NO_ACKNOWLEDGEMENT,
  PLUGIN_PRIORITY,
  withHttpStatusHint,
} from '@setu-ts/common';
import { WebSocketPlugin } from '../../src/index.ts';
import type { WebSocketPluginOptions } from '../../src/index.ts';
import { createFakeTransport, createFakeLogger, upgradeRequest } from '../fixtures/fake-runtime.ts';
import type { FakeLogger, FakeTransport } from '../fixtures/fake-runtime.ts';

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
  return new Promise((resolve, reject) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    const timer = setTimeout(() => reject(new Error('timed out waiting for close')), 5000);
    socket.onclose = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/**
 * Sends the given frames and resolves with every message received within a
 * short settle window.
 *
 * A reply is written on a microtask while the following frame's handler may
 * write synchronously, so the two can reach the client in either order. A
 * window is what makes "no reply was sent" an assertion rather than an
 * assumption about ordering.
 */
async function framesAfter(client: WebSocket, frames: readonly string[]): Promise<string[]> {
  const seen: string[] = [];
  client.onmessage = (event: MessageEvent) => {
    seen.push(String(event.data));
  };
  for (const frame of frames) {
    client.send(frame);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  return seen;
}

/** A free port, claimed for this test process by the shared helper. */
function freePort(): Promise<number> {
  return nodeUnusedPort();
}

interface StartedGateway {
  readonly app: ReturnType<typeof createApplication>;
  readonly port: number;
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

/** Starts a real application with the given plugin options and registers one route. */
async function startGateway(
  register: (ws: IWebSocketService) => void,
  options: WebSocketPluginOptions = {},
  logger?: FakeLogger,
): Promise<StartedGateway> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ...(logger === undefined ? [] : [fakeLoggerPlugin(logger)]),
      WebSocketPlugin(options),
    ],
  });
  const port = await freePort();
  await app.start({ port });
  register(app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET));
  return { app, port };
}

/**
 * Upgrades through the service's own router and binds a fake transport into the
 * sink, so the reply path can be inspected frame by frame.
 */
async function connectSink(
  ws: IWebSocketService,
  path: string,
): Promise<{ sink: WebSocketEventSink; transport: FakeTransport }> {
  const decision = await ws.routeUpgrade?.(upgradeRequest(`http://localhost${path}`));
  if (decision?.accept !== true) {
    throw new Error(`upgrade for ${path} was refused`);
  }
  const transport = createFakeTransport();
  decision.sink.onOpen(transport);
  return { sink: decision.sink, transport };
}

/** Flushes the microtask the acknowledgement is written on. */
async function settled(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('gateway acknowledgements (real sockets)', () => {
  it('answers a frame with an id with the handler value as data', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/acks', {
        events: {
          echo: (_conn, data) => ({ echo: data }),
          nothing: () => undefined,
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/acks`);
    try {
      await opened(client);

      const dataAck = nextMessage(client);
      client.send('{"event":"echo","id":"7","data":{"text":"hi"}}');
      expect(await dataAck).toBe('{"id":"7","data":{"echo":{"text":"hi"}}}');

      // A handler that resolved nothing still acknowledges: the reply carries
      // the id and no data member.
      const emptyAck = nextMessage(client);
      client.send('{"event":"nothing","id":"8"}');
      expect(await emptyAck).toBe('{"id":"8"}');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('answers a caller error with its hinted status, title and detail', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/hinted', {
        events: {
          missing: () => {
            throw withHttpStatusHint(new Error('room 42 does not exist'), {
              status: 404,
              title: 'Not Found',
              detail: 'No such room.',
            });
          },
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/hinted`);
    try {
      await opened(client);
      const reply = nextMessage(client);
      client.send('{"event":"missing","id":"9"}');
      expect(await reply).toBe(
        '{"id":"9","error":{"status":404,"title":"Not Found","detail":"No such room."}}',
      );
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it.each(['events', 'decorator'])(
    'returns validation issues from a handler registered through %s',
    async (registration) => {
      const schema = z.object({
        email: z.email({ error: 'Use a valid email.' }),
        name: z.string().min(1, { error: 'Enter a name.' }),
      });
      const stored: unknown[] = [];
      function validate(_conn: IWebSocketConnection, data: unknown): void {
        const validation = app.services.get<IValidationService>(CAPABILITIES.VALIDATION);
        const result = validation.validate(schema, data);
        if (!result.success)
          throw new HttpError(422, 'Check the fields.', { issues: result.error });
        stored.push(result.value);
      }
      @Gateway('/validation')
      class ValidationGateway {
        @OnMessage('save')
        save(conn: IWebSocketConnection, data: unknown): void {
          validate(conn, data);
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          ValidationPlugin(),
          WebSocketPlugin(),
          ...(registration === 'decorator'
            ? [DecoratorPlugin({ ingress: [ValidationGateway] })]
            : []),
        ],
      });
      const port = await freePort();
      await app.start({ port });
      if (registration === 'events') {
        app.services
          .get<IWebSocketService>(CAPABILITIES.WEBSOCKET)
          .route('/validation', { events: { save: validate } });
      }
      const client = new WebSocket(`ws://127.0.0.1:${port}/validation`);
      try {
        await opened(client);
        const reply = nextMessage(client);
        client.send(
          JSON.stringify({ id: 'invalid', event: 'save', data: { email: 'wrong', name: '' } }),
        );
        expect(JSON.parse(await reply)).toEqual({
          id: 'invalid',
          error: {
            status: 422,
            title: 'Unprocessable Entity',
            detail: 'Check the fields.',
            details: {
              issues: [
                { path: 'email', message: 'Use a valid email.', code: 'invalid_format' },
                { path: 'name', message: 'Enter a name.', code: 'too_small' },
              ],
            },
          },
        });
        expect(stored).toEqual([]);

        const accepted = nextMessage(client);
        const data = { email: 'valid@example.com', name: 'Sam' };
        client.send(JSON.stringify({ id: 'valid', event: 'save', data }));
        expect(JSON.parse(await accepted)).toEqual({ id: 'valid' });
        expect(stored).toEqual([data]);
      } finally {
        client.close();
        try {
          await closed(client);
        } finally {
          await app.stop();
        }
      }
    },
  );

  it('keeps a server hint status and title and omits its text and fields', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/server-error', {
        events: {
          unavailable: () => {
            throw withHttpStatusHint(new Error('private server message'), {
              status: 503,
              title: 'Service Unavailable',
              detail: 'private server detail',
              details: { private: 'private server fields' },
            });
          },
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/server-error`);
    try {
      await opened(client);
      const reply = nextMessage(client);
      client.send('{"id":"busy","event":"unavailable"}');
      expect(JSON.parse(await reply)).toEqual({
        id: 'busy',
        error: { status: 503, title: 'Service Unavailable' },
      });
    } finally {
      client.close();
      try {
        await closed(client);
      } finally {
        await app.stop();
      }
    }
  });

  it('masks an unbranded throw as 500 and reports it without putting its text on the wire', async () => {
    const reported: Error[] = [];
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/masked', {
        events: {
          boom: () => {
            throw new Error('secret: postgres://user:pw@db/internal');
          },
        },
        onError: (_conn, error) => {
          reported.push(error);
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/masked`);
    try {
      await opened(client);
      const reply = nextMessage(client);
      client.send('{"event":"boom","id":"10"}');
      const frame = await reply;

      expect(frame).toBe('{"id":"10","error":{"status":500,"title":"Internal Server Error"}}');
      expect(frame).not.toContain('secret');
      // The operator still sees the cause through onError.
      expect(reported).toHaveLength(1);
      expect(reported[0]?.message).toContain('secret');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('answers nothing for a frame without an id', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/fire-and-forget', {
        events: {
          fire: () => 'a value nobody asked for',
          marker: (conn) => {
            conn.send('marker');
          },
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/fire-and-forget`);
    try {
      await opened(client);
      // No acknowledgement may follow the fire-and-forget frame, then or later.
      expect(await framesAfter(client, ['{"event":"fire"}', '{"event":"marker"}'])).toEqual([
        'marker',
      ]);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('drops a frame whose id is outside the grammar instead of routing or replying', async () => {
    let handled = 0;
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/invalid-id', {
        events: {
          echo: (_conn, data) => {
            handled++;
            return data;
          },
          marker: (conn) => {
            conn.send('marker');
          },
        },
        // A fallback is present, so "dropped" cannot be confused with "no
        // handler claims it": a malformed request reaches neither path.
        onMessage: (conn, data) => {
          conn.send(`fallback:${String(data)}`);
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/invalid-id`);
    try {
      await opened(client);
      const frames = await framesAfter(client, [
        JSON.stringify({ event: 'echo', id: '', data: 1 }),
        JSON.stringify({ event: 'echo', id: 'a'.repeat(65), data: 2 }),
        '{"event":"marker"}',
      ]);

      // Neither malformed request is answered, routed to its event's handler,
      // or handed to the fallback: the only frame the client ever sees is the
      // marker's.
      expect(frames).toEqual(['marker']);
      expect(handled).toBe(0);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('answers 404 when no handler on the route takes a request that asked for a reply', async () => {
    const logger = createFakeLogger();
    const { app, port } = await startGateway(
      (ws) => {
        // Events-only route: no fallback, so an unknown event has no claimant.
        ws.route('/ws/unknown-request', {
          events: {
            known: (conn) => {
              conn.send('handled');
            },
          },
        });
      },
      {},
      logger,
    );
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown-request`);
    try {
      await opened(client);
      const reply = nextMessage(client);
      client.send('{"event":"missing","id":"7","data":{"room":42}}');
      expect(await reply).toBe('{"id":"7","error":{"status":404,"title":"Not Found"}}');

      // Answered once, at debug — the drop is a routing fact, not noise.
      const answers = logger.entries.filter(
        (entry) => entry.message === 'websocket: no handler for an event request',
      );
      expect(answers).toHaveLength(1);
      expect(answers[0]?.level).toBe('debug');
      expect(answers[0]?.metadata).toEqual({ path: '/ws/unknown-request', event: 'missing' });

      // The route's own event still dispatches afterwards.
      const known = nextMessage(client);
      client.send('{"event":"known"}');
      expect(await known).toBe('handled');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('answers nothing for an unknown event without an id, even with no fallback', async () => {
    const logger = createFakeLogger();
    const { app, port } = await startGateway(
      (ws) => {
        ws.route('/ws/unknown-no-id', {
          events: {
            marker: (conn) => {
              conn.send('marker');
            },
          },
        });
      },
      {},
      logger,
    );
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown-no-id`);
    try {
      await opened(client);
      // No id, so no reply may follow the unknown event, then or later; the
      // marker is the only frame the client ever sees.
      expect(
        await framesAfter(client, ['{"event":"missing","data":1}', '{"event":"marker"}']),
      ).toEqual(['marker']);
      // The drop is logged, exactly once, as a drop.
      const drops = logger.entries.filter(
        (entry) => entry.message === 'websocket: dropped a frame no handler claims',
      );
      expect(drops).toHaveLength(1);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('hands an unknown event with an id to a present fallback instead of answering 404', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/unknown-with-fallback', {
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
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown-with-fallback`);
    try {
      await opened(client);
      // The fallback owns the frame, id and all; a 404 would be a second,
      // competing answer to a request nothing protocol-level took.
      const fallback = nextMessage(client);
      client.send('{"event":"missing","id":"7","data":1}');
      expect(await fallback).toBe('fallback:{"event":"missing","id":"7","data":1}');

      const quiet = await framesAfter(client, ['{"event":"known"}']);
      expect(quiet).toEqual(['handled']);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('answers the masked 500 when a resolved value cannot be serialized', async () => {
    const reported: Error[] = [];
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/unserializable', {
        events: {
          // A BigInt has no JSON form: the acknowledgement's serialization
          // throws after the handler succeeded.
          count: () => 9007199254740993n,
          marker: (conn) => {
            conn.send('marker');
          },
        },
        onError: (_conn, error) => {
          reported.push(error);
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unserializable`);
    try {
      await opened(client);
      const reply = nextMessage(client);
      client.send('{"event":"count","id":"11"}');
      const frame = await reply;

      // The caller learns the handler's outcome could not be delivered, and
      // no exception text crosses the wire.
      expect(frame).toBe('{"id":"11","error":{"status":500,"title":"Internal Server Error"}}');
      expect(frame).not.toContain('BigInt');
      expect(reported).toHaveLength(1);

      // The route keeps working: the next frame is answered normally.
      const marker = nextMessage(client);
      client.send('{"event":"marker"}');
      expect(await marker).toBe('marker');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('runs the behaviour chain for an unknown request, short-circuiting the 404', async () => {
    const seen: { readonly name: string; readonly payload: unknown }[] = [];
    let invocations = 0;
    const gate: IIngressBehavior = {
      handle(context, next): Promise<void> | void {
        invocations++;
        seen.push({ name: context.name, payload: context.payload });
        // Answers without `next()`, exactly as a throttle or auth behaviour
        // would; the unknown event is the first frame, the marker the second.
        if (invocations === 1) return;
        return next();
      },
    };
    const { app, port } = await startGateway(
      (ws) => {
        ws.route('/ws/unknown-gated', {
          events: {
            marker: (conn) => {
              conn.send('marker');
            },
          },
        });
      },
      { behaviors: [gate] },
    );
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown-gated`);
    try {
      await opened(client);
      // The behaviour saw the unknown probe; its own answer is the only one,
      // so no 404 follows it.
      expect(
        await framesAfter(client, ['{"event":"missing","id":"7","data":1}', '{"event":"marker"}']),
      ).toEqual(['marker']);
      expect(seen[0]).toEqual({ name: '/ws/unknown-gated#missing', payload: 1 });
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('still answers 404 for an unknown request when the behaviour chain passes through', async () => {
    const seen: string[] = [];
    const passthrough: IIngressBehavior = {
      handle(context, next): Promise<void> {
        seen.push(context.name);
        return next();
      },
    };
    const logger = createFakeLogger();
    const { app, port } = await startGateway(
      (ws) => {
        ws.route('/ws/unknown-passthrough', {
          events: {
            marker: (conn) => {
              conn.send('marker');
            },
          },
        });
      },
      { behaviors: [passthrough] },
      logger,
    );
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown-passthrough`);
    try {
      await opened(client);
      const reply = nextMessage(client);
      client.send('{"event":"missing","id":"8"}');
      expect(await reply).toBe('{"id":"8","error":{"status":404,"title":"Not Found"}}');
      expect(seen).toEqual(['/ws/unknown-passthrough#missing']);
      const answers = logger.entries.filter(
        (entry) => entry.message === 'websocket: no handler for an event request',
      );
      expect(answers).toHaveLength(1);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('writes one reply when a behaviour throws after next() on an unknown request', async () => {
    const reported: Error[] = [];
    let invocations = 0;
    const failsLate: IIngressBehavior = {
      async handle(_context, next): Promise<void> {
        invocations += 1;
        if (invocations > 1) return next();
        // Reached the terminal (which must no longer write the 404 itself),
        // then failed: the id may earn exactly one reply, the masked error.
        // The marker frame after it passes through untouched.
        await next();
        throw new Error('behaviour failed after next');
      },
    };
    const { app, port } = await startGateway(
      (ws) => {
        ws.route('/ws/unknown-late-throw', {
          events: {
            marker: (conn) => {
              conn.send('marker');
            },
          },
          onError: (_conn, error) => {
            reported.push(error);
          },
        });
      },
      { behaviors: [failsLate] },
    );
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown-late-throw`);
    try {
      await opened(client);
      const frames = await framesAfter(client, [
        '{"event":"missing","id":"5","data":1}',
        '{"event":"marker"}',
      ]);

      // Exactly one reply for the id — the masked error, never a 404 followed
      // by a second reply — and the failure reaches onError once. The reply is
      // written when the chain settles, so only the COUNT is ordering-safe.
      expect(frames).toHaveLength(2);
      expect(frames).toContain('{"id":"5","error":{"status":500,"title":"Internal Server Error"}}');
      expect(frames).toContain('marker');
      expect(frames.filter((frame) => frame.includes('"id":"5"'))).toHaveLength(1);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.message).toContain('behaviour failed after next');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('answers one masked error when a behaviour throws before next() on an unknown request', async () => {
    const reported: Error[] = [];
    let invocations = 0;
    const failsEarly: IIngressBehavior = {
      handle(_context, next): Promise<void> | void {
        invocations += 1;
        if (invocations > 1) return next();
        throw new Error('behaviour refused the probe');
      },
    };
    const { app, port } = await startGateway(
      (ws) => {
        ws.route('/ws/unknown-early-throw', {
          events: {
            marker: (conn) => {
              conn.send('marker');
            },
          },
          onError: (_conn, error) => {
            reported.push(error);
          },
        });
      },
      { behaviors: [failsEarly] },
    );
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/unknown-early-throw`);
    try {
      await opened(client);
      const frames = await framesAfter(client, [
        '{"event":"missing","id":"6","data":1}',
        '{"event":"marker"}',
      ]);

      // The throw is masked (no hint on it) and reported; no 404 on top, and
      // the id's only reply. The reply is written when the chain settles, so
      // only the COUNT is ordering-safe.
      expect(frames).toHaveLength(2);
      expect(frames).toContain('{"id":"6","error":{"status":500,"title":"Internal Server Error"}}');
      expect(frames).toContain('marker');
      expect(frames.filter((frame) => frame.includes('"id":"6"'))).toHaveLength(1);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.message).toBe('behaviour refused the probe');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('sends no acknowledgement when a behaviour short-circuits before the handler', async () => {
    let invocations = 0;
    let handlerRan = false;
    // A behaviour that answers without `next()` is the server saying the
    // handler never ran; the service must not acknowledge on its behalf. The
    // first frame is gated, the second passes — frames are handled in order, so
    // the marker below is reliably the second invocation.
    const gate: IIngressBehavior = {
      handle(_context, next): Promise<void> | void {
        invocations++;
        if (invocations === 1) return;
        return next();
      },
    };
    const { app, port } = await startGateway(
      (ws) => {
        ws.route('/ws/gated', {
          events: {
            echo: (conn) => {
              handlerRan = true;
              conn.send('ran');
            },
            marker: (conn) => {
              conn.send('marker');
            },
          },
        });
      },
      { behaviors: [gate] },
    );
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/gated`);
    try {
      await opened(client);
      expect(
        await framesAfter(client, ['{"event":"echo","id":"1"}', '{"event":"marker"}']),
      ).toEqual(['marker']);
      expect(handlerRan).toBe(false);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });

  it('sends no acknowledgement when the handler returns the marker', async () => {
    const { app, port } = await startGateway((ws) => {
      ws.route('/ws/quiet', {
        events: {
          // The handler answered the request itself (or decided it needs no
          // reply); returning `undefined` could not say so.
          quiet: () => NO_ACKNOWLEDGEMENT,
          marker: (conn) => {
            conn.send('marker');
          },
        },
      });
    });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/quiet`);
    try {
      await opened(client);
      expect(
        await framesAfter(client, ['{"event":"quiet","id":"1"}', '{"event":"marker"}']),
      ).toEqual(['marker']);
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });
});

describe('gateway acknowledgement write failures (sink)', () => {
  it('reports a reply the socket refused because the handler closed it', async () => {
    const reported: Error[] = [];
    const { app } = await startGateway((ws) => {
      ws.route('/ws/closes-first', {
        events: {
          close: (conn) => {
            conn.close(1000, 'done');
            return 'too late';
          },
        },
        onError: (_conn, error) => {
          reported.push(error);
        },
      });
    });
    try {
      const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
      const { sink, transport } = await connectSink(ws, '/ws/closes-first');
      sink.onMessage('{"event":"close","id":"1"}');
      await settled();

      expect(transport.sent).toEqual([]);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.message).toContain('it is not open');
    } finally {
      await app.stop();
    }
  });

  it('reports both a refused error reply and the handler failure behind it', async () => {
    const reported: Error[] = [];
    const { app } = await startGateway((ws) => {
      ws.route('/ws/closes-then-throws', {
        events: {
          explode: (conn) => {
            conn.close(1000, 'done');
            throw new Error('handler failed');
          },
        },
        onError: (_conn, error) => {
          reported.push(error);
        },
      });
    });
    try {
      const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
      const { sink, transport } = await connectSink(ws, '/ws/closes-then-throws');
      sink.onMessage('{"event":"explode","id":"1"}');
      await settled();

      expect(transport.sent).toEqual([]);
      // The handler's failure is reported either way; the refused reply is a
      // second, separate fault, and neither is swallowed.
      expect(reported.map((error) => error.message)).toEqual([
        expect.stringContaining('it is not open'),
        'handler failed',
      ]);
    } finally {
      await app.stop();
    }
  });

  it('reports a handler failure without an id and answers nothing', async () => {
    const reported: Error[] = [];
    const { app } = await startGateway((ws) => {
      ws.route('/ws/fire-failure', {
        events: {
          explode: (_conn: IWebSocketConnection) => {
            throw new Error('no id, still reported');
          },
        },
        onError: (_conn, error) => {
          reported.push(error);
        },
      });
    });
    try {
      const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
      const { sink, transport } = await connectSink(ws, '/ws/fire-failure');
      sink.onMessage('{"event":"explode"}');
      await settled();

      expect(transport.sent).toEqual([]);
      expect(reported.map((error) => error.message)).toEqual(['no id, still reported']);
    } finally {
      await app.stop();
    }
  });
});
