import { describe, expect, it, vi } from 'vitest';
import { NO_ACKNOWLEDGEMENT } from '@setu-ts/common';
import type {
  IIngressBehavior,
  IngressContext,
  IWebSocketConnection,
  WebSocketCloseEvent,
  WebSocketEventSink,
} from '@setu-ts/common';
import {
  buildContext,
  frameByteLength,
  isHeartbeatEcho,
  resolveOptions,
  WebSocketService,
} from '../../src/services/websocket-service.ts';
import { WebSocketUnavailableError } from '../../src/errors/websocket-errors.ts';
import {
  createFakeLogger,
  createFakeRuntime,
  createFakeTransport,
  type FakeLogger,
  type FakeTransport,
  requestFailingOnSecondHeaderRead,
  upgradeRequest,
} from '../fixtures/fake-runtime.ts';

/** Drives the router and returns the accepted sink, failing loudly otherwise. */
async function accept(
  service: WebSocketService,
  url: string,
  headers?: Record<string, string>,
): Promise<WebSocketEventSink> {
  const decision = await service.createUpgradeRouter()(upgradeRequest(url, headers));
  if (decision === null || !decision.accept) {
    throw new Error(`expected an accepted upgrade, got ${JSON.stringify(decision)}`);
  }
  return decision.sink;
}

/** Opens a live connection through the sink and returns its transport. */
function open(sink: WebSocketEventSink): FakeTransport {
  const transport = createFakeTransport();
  sink.onOpen(transport);
  return transport;
}

/** Builds a service with a fresh fake runtime. */
function build(
  options?: Parameters<typeof resolveOptions>[0],
  available = true,
  logger?: FakeLogger,
) {
  const runtime = createFakeRuntime();
  return {
    runtime,
    service: new WebSocketService(runtime, resolveOptions(options), available, logger),
  };
}

describe('websocket acknowledgements', () => {
  it('preserves data and the acknowledgement marker through a void ingress behaviour', async () => {
    const { service } = build();
    service.replaceIngressBehaviors([
      {
        async handle(_ctx, next) {
          await next();
        },
      },
    ]);
    const quiet = vi.fn(() => NO_ACKNOWLEDGEMENT);
    service.route('/ws', { events: { echo: (_conn, data) => Promise.resolve(data), quiet } });
    const sink = await accept(service, 'http://localhost/ws');
    const transport = open(sink);
    try {
      sink.onMessage('{"event":"echo","id":"1","data":7}');
      sink.onMessage('{"event":"quiet","id":"2"}');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(quiet).toHaveBeenCalledOnce();
      expect(transport.sent).toEqual(['{"id":"1","data":7}']);
    } finally {
      service.closeAll();
    }
  });
});

describe('resolveOptions', () => {
  it.each([Number.NaN, Infinity, -Infinity, -1, 1.5, 2 ** 31])(
    'refuses a frame limit Node ws would coerce to unlimited (%s)',
    (maxMessageBytes) => {
      const build = (): void => void resolveOptions({ maxMessageBytes });
      expect(build).toThrow(RangeError);
      expect(build).toThrow(
        /^websocket-plugin: 'maxMessageBytes' must be a whole number at least 0 at most 2147483647 \(finite\); received /,
      );
    },
  );

  it.each([
    ['heartbeatMs', Number.NaN],
    ['heartbeatMs', -1],
    ['heartbeatMs', Infinity],
    ['idleTimeoutMs', Number.NaN],
    ['idleTimeoutMs', -5],
  ] as const)('refuses %s = %s, which would spin or disable the sweep', (name, value) => {
    const build = (): void => void resolveOptions({ heartbeatMs: 1000, [name]: value });
    expect(build).toThrow(RangeError);
    expect(build).toThrow(new RegExp(`^websocket-plugin: '${name}' must be a number at least 0`));
  });

  it('refuses a heartbeat setInterval would fire after 1 ms, and accepts 2^31 - 1', () => {
    const build = (): void => void resolveOptions({ heartbeatMs: 2 ** 31 });
    expect(build).toThrow(RangeError);
    expect(build).toThrow(
      /^websocket-plugin: 'heartbeatMs' must be a number at least 0 at most 2147483647 \(finite\); received /,
    );
    expect(resolveOptions({ heartbeatMs: 2 ** 31 - 1 }).heartbeatMs).toBe(2 ** 31 - 1);
    expect(resolveOptions({ heartbeatMs: 1000, idleTimeoutMs: 2 ** 31 }).idleTimeoutMs).toBe(
      2 ** 31,
    );
  });

  it('accepts the largest representable frame limit', () => {
    expect(resolveOptions({ maxMessageBytes: 2 ** 31 - 1 }).maxMessageBytes).toBe(2 ** 31 - 1);
  });

  it('carries the resolved frame limit to the transport sink, preserving zero opt-out', async () => {
    for (const limit of [undefined, 0, 64]) {
      const service = new WebSocketService(
        createFakeRuntime(),
        resolveOptions(limit === undefined ? {} : { maxMessageBytes: limit }),
        true,
      );
      service.route('/ws', {});
      const sink = await accept(service, 'http://localhost/ws');
      expect(sink.maxMessageBytes).toBe(limit ?? 1_048_576);
      sink.onClose({ code: 1000, reason: '' });
      service.closeAll();
    }
  });
  it('applies inert defaults', () => {
    expect(resolveOptions()).toEqual({
      maxConnections: 0,
      heartbeatMs: 0,
      heartbeatPayload: 'ping',
      idleTimeoutMs: 0,
      maxMessageBytes: 1_048_576,
      // The Origin check is on by default, with no extra origins allowed.
      checkOrigin: true,
      allowedOrigins: [],
    });
  });

  it('keeps every supplied value', () => {
    expect(
      resolveOptions({
        maxConnections: 10,
        heartbeatMs: 1000,
        heartbeatPayload: 'beat',
        idleTimeoutMs: 5000,
        maxMessageBytes: 64,
        checkOrigin: false,
        allowedOrigins: ['https://app.example.com'],
      }),
    ).toEqual({
      maxConnections: 10,
      heartbeatMs: 1000,
      heartbeatPayload: 'beat',
      idleTimeoutMs: 5000,
      maxMessageBytes: 64,
      checkOrigin: false,
      allowedOrigins: ['https://app.example.com'],
    });
  });

  it('refuses an idle timeout with no heartbeat to sweep on', () => {
    expect(() => resolveOptions({ idleTimeoutMs: 1000 })).toThrow('requires heartbeatMs');
  });
});

describe('frameByteLength', () => {
  it('measures text by its UTF-8 encoding, not its string length', () => {
    // 4 characters, 8 bytes — a length-based check would undercount.
    expect('日本語だ'.length).toBe(4);
    expect(frameByteLength('日本語だ')).toBe(12);
  });

  it('measures binary frames by byte length', () => {
    expect(frameByteLength(new Uint8Array(9))).toBe(9);
  });
});

describe('buildContext', () => {
  it('exposes url, path, query, and headers', () => {
    const context = buildContext(
      upgradeRequest('http://localhost/ws/chat?room=general&tab=2', { 'x-token': 'abc' }),
      undefined,
    );

    expect(context.path).toBe('/ws/chat');
    expect(context.query).toEqual({ room: 'general', tab: '2' });
    expect(context.headers.get('x-token')).toBe('abc');
    expect(context.protocol).toBeUndefined();
  });

  it('carries the negotiated protocol when one was selected', () => {
    const context = buildContext(upgradeRequest('http://localhost/ws'), 'chat');

    expect(context.protocol).toBe('chat');
  });
});

describe('WebSocketService', () => {
  it('reports availability and starts empty', () => {
    const { service } = build();

    expect(service.available).toBe(true);
    expect(service.connectionCount).toBe(0);
    expect(service.roomCount).toBe(0);
    expect(service.routeCount).toBe(0);
  });

  it('throws WebSocketUnavailableError when the adapter cannot upgrade', () => {
    const { service } = build(undefined, false);

    expect(service.available).toBe(false);
    expect(() => service.route('/ws', {})).toThrow(WebSocketUnavailableError);
    expect(service.routeCount).toBe(0);
  });

  it('starts the heartbeat once the first route is registered', () => {
    const { runtime, service } = build({ heartbeatMs: 1000 });
    expect(runtime.intervals).toHaveLength(0);

    service.route('/ws', {});

    expect(runtime.intervals).toHaveLength(1);
    expect(service.routeCount).toBe(1);
  });

  it('falls through with null for a path it does not serve', async () => {
    const { service } = build();
    service.route('/ws/known', {});

    const decision = await service.createUpgradeRouter()(
      upgradeRequest('http://localhost/ws/other'),
    );

    expect(decision).toBeNull();
  });

  it('drives onOpen with the connection and its context', async () => {
    const { service } = build();
    let seen: { conn: IWebSocketConnection; room: string | undefined } | null = null;
    service.route('/ws/chat', {
      onOpen: (conn, context) => {
        seen = { conn, room: context.query.room };
      },
    });

    const sink = await accept(service, 'http://localhost/ws/chat?room=general');
    open(sink);

    expect(seen).not.toBeNull();
    expect(seen!.room).toBe('general');
    expect(seen!.conn.path).toBe('/ws/chat');
    expect(service.connectionCount).toBe(1);
  });

  it('delivers inbound frames to onMessage and refreshes the idle stamp', async () => {
    const { runtime, service } = build();
    const received: (string | Uint8Array)[] = [];
    let stampAtMessage = 0;
    service.route('/ws', {
      onMessage: (conn, data) => {
        received.push(data);
        stampAtMessage = (conn as unknown as { lastSeenAt: number }).lastSeenAt;
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    runtime.advance(500);
    sink.onMessage('hello');

    expect(received).toEqual(['hello']);
    expect(stampAtMessage).toBe(runtime.hrtime());
  });

  it('closes with 1009 and suppresses onMessage for an oversized frame', async () => {
    const { service } = build({ maxMessageBytes: 4 });
    const received: unknown[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    const transport = open(sink);
    sink.onMessage('this is far too long');

    expect(transport.closes).toEqual([{ code: 1009, reason: 'Message too large' }]);
    expect(received).toEqual([]);
  });

  it('delivers a frame exactly at the size limit', async () => {
    const { service } = build({ maxMessageBytes: 5 });
    const received: unknown[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    const transport = open(sink);
    sink.onMessage('12345');

    expect(received).toEqual(['12345']);
    expect(transport.closes).toEqual([]);
  });

  it('deregisters the connection and evicts it from rooms on close', async () => {
    const { service } = build();
    const closes: WebSocketCloseEvent[] = [];
    service.route('/ws', {
      onOpen: (conn) => {
        service.room('lobby').add(conn);
      },
      onClose: (_conn, event) => {
        closes.push(event);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    expect(service.connectionCount).toBe(1);
    expect(service.roomCount).toBe(1);

    sink.onClose({ code: 1000, reason: 'bye' });

    expect(closes).toEqual([{ code: 1000, reason: 'bye' }]);
    expect(service.connectionCount).toBe(0);
    // The room held only that connection, so it is discarded too.
    expect(service.roomCount).toBe(0);
  });

  it('refuses at capacity and accepts again once a connection closes', async () => {
    const { service } = build({ maxConnections: 1 });
    service.route('/ws', {});
    const router = service.createUpgradeRouter();

    const first = await router(upgradeRequest('http://localhost/ws'));
    expect(first?.accept).toBe(true);
    (first as { sink: WebSocketEventSink }).sink.onOpen(createFakeTransport());

    const second = await router(upgradeRequest('http://localhost/ws'));
    expect(second).toEqual({ accept: false, status: 503 });

    (first as { sink: WebSocketEventSink }).sink.onClose({ code: 1000, reason: '' });
    const third = await router(upgradeRequest('http://localhost/ws'));
    expect(third?.accept).toBe(true);
  });

  it('does not exceed maxConnections when handshakes overlap', async () => {
    // Every accepted upgrade occupies a slot from the moment it is accepted.
    // Counting only connections that have already reached onOpen would let a
    // burst of concurrent handshakes all pass the check, since onOpen fires
    // only after the adapter has completed the handshake.
    const { service } = build({ maxConnections: 2 });
    service.route('/ws', {});
    const router = service.createUpgradeRouter();

    const decisions = await Promise.all([
      router(upgradeRequest('http://localhost/ws')),
      router(upgradeRequest('http://localhost/ws')),
      router(upgradeRequest('http://localhost/ws')),
    ]);

    expect(decisions.filter((d) => d?.accept === true)).toHaveLength(2);
    expect(decisions.filter((d) => d?.accept === false)).toEqual([
      {
        accept: false,
        status: 503,
      },
    ]);
  });

  it('frees a reserved slot when an accepted handshake never opens', async () => {
    const { service } = build({ maxConnections: 1 });
    service.route('/ws', {});
    const router = service.createUpgradeRouter();

    const first = await router(upgradeRequest('http://localhost/ws'));
    expect(first?.accept).toBe(true);
    // The adapter failed the handshake after the router accepted, so the peer
    // never opens. Its slot must not leak.
    if (first?.accept === true) {
      first.sink.onClose({ code: 1006, reason: 'handshake aborted' });
    }

    const second = await router(upgradeRequest('http://localhost/ws'));
    expect(second?.accept).toBe(true);
  });

  it('logs the cause and refuses with 500 when route selection throws', async () => {
    const logger = createFakeLogger();
    const { service } = build(undefined, true, logger);
    service.route('/ws', {});

    const decision = await service.createUpgradeRouter()(
      requestFailingOnSecondHeaderRead('http://localhost/ws'),
    );

    expect(decision).toEqual({ accept: false, status: 500 });
    expect(logger.entries).toHaveLength(1);
    const [entry] = logger.entries;
    expect(entry.level).toBe('error');
    expect(entry.message).toBe('WebSocket upgrade routing failed');
    expect(entry.metadata?.url).toBe('http://localhost/ws');
    expect((entry.metadata?.error as Error).message).toBe('request already closed');
  });

  it('refuses with 500 without a logger registered', async () => {
    // The logger is optional; a routing failure must still be contained.
    const { service } = build();
    service.route('/ws', {});

    const decision = await service.createUpgradeRouter()(
      requestFailingOnSecondHeaderRead('http://localhost/ws'),
    );

    expect(decision).toEqual({ accept: false, status: 500 });
  });

  it('releases the admission slot when route selection throws after claiming it', async () => {
    // The throw lands between claiming the slot and returning a sink, so
    // nothing will ever arrive to settle it. A leaked slot here would let a
    // handful of routing failures permanently starve maxConnections.
    const { service } = build({ maxConnections: 1 });
    service.route('/ws', {});
    const router = service.createUpgradeRouter();

    const failed = await router(requestFailingOnSecondHeaderRead('http://localhost/ws'));
    expect(failed).toEqual({ accept: false, status: 500 });

    const next = await router(upgradeRequest('http://localhost/ws'));
    expect(next?.accept).toBe(true);
  });

  it('refuses with 400 when the requested subprotocol is unacceptable', async () => {
    const { service } = build();
    service.route('/ws', {}, { protocols: ['chat'] });

    const decision = await service.createUpgradeRouter()(
      upgradeRequest('http://localhost/ws', { 'sec-websocket-protocol': 'binary' }),
    );

    expect(decision).toEqual({ accept: false, status: 400 });
  });

  it('carries the negotiated protocol into the decision', async () => {
    const { service } = build();
    service.route('/ws', {}, { protocols: ['chat'] });

    const decision = await service.createUpgradeRouter()(
      upgradeRequest('http://localhost/ws', { 'sec-websocket-protocol': 'chat' }),
    );

    expect(decision?.accept === true && decision.protocol).toBe('chat');
  });

  it('routes a synchronous handler throw to onError instead of escaping', async () => {
    const { service } = build();
    const errors: Error[] = [];
    service.route('/ws', {
      onMessage: () => {
        throw new Error('handler blew up');
      },
      onError: (_conn, error) => {
        errors.push(error);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('boom');

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toBe('handler blew up');
  });

  it('routes a rejected async handler to onError', async () => {
    const { service } = build();
    const errors: Error[] = [];
    service.route('/ws', {
      onMessage: () => Promise.reject(new Error('async failure')),
      onError: (_conn, error) => {
        errors.push(error);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('boom');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(errors.map((e) => e.message)).toEqual(['async failure']);
  });

  it('forwards a transport error to onError', async () => {
    const { service } = build();
    const errors: Error[] = [];
    service.route('/ws', {
      onError: (_conn, error) => {
        errors.push(error);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onError(new Error('socket died'));

    expect(errors.map((e) => e.message)).toEqual(['socket died']);
  });

  it('tolerates a throwing onError rather than breaking event dispatch', async () => {
    const { service } = build();
    service.route('/ws', {
      onMessage: () => {
        throw new Error('first');
      },
      onError: () => {
        throw new Error('reporter also failed');
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);

    expect(() => sink.onMessage('boom')).not.toThrow();
  });

  it('ignores events that arrive before onOpen', async () => {
    const { service } = build();
    const seen: string[] = [];
    service.route('/ws', {
      onMessage: () => {
        seen.push('message');
      },
      onClose: () => {
        seen.push('close');
      },
      onError: () => {
        seen.push('error');
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    sink.onMessage('early');
    sink.onClose({ code: 1006, reason: '' });
    sink.onError(new Error('early'));

    expect(seen).toEqual([]);
    expect(service.connectionCount).toBe(0);
  });

  it('runs without any handlers configured', async () => {
    const { service } = build();
    service.route('/ws', {});

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);

    expect(() => {
      sink.onMessage('quiet');
      sink.onError(new Error('quiet'));
      sink.onClose({ code: 1000, reason: '' });
    }).not.toThrow();
  });

  it('closes every connection, stops the heartbeat, and clears rooms on closeAll', async () => {
    const { runtime, service } = build({ heartbeatMs: 1000 });
    service.route('/ws', {
      onOpen: (conn) => {
        service.room('lobby').add(conn);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    const transport = open(sink);

    service.closeAll();

    expect(transport.closes).toEqual([{ code: 1001, reason: 'Server shutting down' }]);
    expect(service.connectionCount).toBe(0);
    expect(service.roomCount).toBe(0);
    expect(runtime.intervals[0]?.cleared).toBe(true);
  });

  it('returns the same room instance for a repeated name', () => {
    const { service } = build();

    expect(service.room('lobby')).toBe(service.room('lobby'));
    expect(service.roomCount).toBe(1);
  });
});

describe('WebSocketService.peek (M74 / X3-8)', () => {
  function build() {
    const runtime = createFakeRuntime();
    return new WebSocketService(runtime, resolveOptions(), true);
  }

  it('returns undefined before room() has ever been called for that name', () => {
    const service = build();

    expect(service.peek('board:acme')).toBeUndefined();
    expect(service.roomCount).toBe(0);
  });

  it('returns the identical room object room() returns', () => {
    const service = build();
    const created = service.room('board:acme');

    expect(service.peek('board:acme')).toBe(created);
  });

  it('leaves roomCount unchanged across lookups of unknown names', () => {
    const service = build();

    for (let i = 0; i < 50; i++) {
      service.peek(`board:${i}`);
    }

    expect(service.roomCount).toBe(0);
  });

  it('is the non-allocating read room() is not', () => {
    // Both halves in one test, so the difference is the assertion rather than
    // an inference across two files: room() grows the registry, peek() does not.
    const service = build();

    service.peek('a');
    expect(service.roomCount).toBe(0);

    service.room('a');
    expect(service.roomCount).toBe(1);
  });
});

describe('heartbeat echo', () => {
  it('drops the payload frame, then delivers a real one', async () => {
    const { service } = build({ heartbeatMs: 1000 });
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('ping');

    expect(received).toEqual([]);

    sink.onMessage('hello');
    expect(received).toEqual(['hello']);
  });

  it('counts an echo as activity for the idle sweep', async () => {
    const { runtime, service } = build({ heartbeatMs: 1000 });
    let opened: IWebSocketConnection | undefined;
    let handlerCalled = false;
    service.route('/ws', {
      onOpen: (conn) => {
        opened = conn;
      },
      onMessage: () => {
        handlerCalled = true;
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    runtime.advance(500);
    sink.onMessage('ping');

    expect(handlerCalled).toBe(false);
    expect(opened).toBeDefined();
    expect((opened as unknown as { lastSeenAt: number }).lastSeenAt).toBe(runtime.hrtime());
  });

  it('delivers the payload frame when the heartbeat is disabled', async () => {
    const { service } = build();
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('ping');

    expect(received).toEqual(['ping']);
  });

  it('delivers the payload frame on a route that opted out of the heartbeat', async () => {
    const { service } = build({ heartbeatMs: 1000 });
    const received: (string | Uint8Array)[] = [];
    service.route(
      '/ws',
      {
        onMessage: (_conn, data) => {
          received.push(data);
        },
      },
      { heartbeat: false },
    );

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('ping');

    expect(received).toEqual(['ping']);
  });

  it('delivers a binary frame that encodes the payload', async () => {
    const { service } = build({ heartbeatMs: 1000 });
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    const frame = new TextEncoder().encode('ping');
    sink.onMessage(frame);

    expect(received).toEqual([frame]);
  });

  it('drops the custom payload and delivers the default one', async () => {
    const { service } = build({ heartbeatMs: 1000, heartbeatPayload: 'hb' });
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('hb');

    expect(received).toEqual([]);

    sink.onMessage('ping');
    expect(received).toEqual(['ping']);
  });

  it('delivers an empty frame when the payload is empty', async () => {
    const { service } = build({ heartbeatMs: 1000, heartbeatPayload: '' });
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('');

    expect(received).toEqual(['']);
  });

  it('never reaches an ingress behaviour, but a real frame does', async () => {
    const runtime = createFakeRuntime();
    const seen: string[] = [];
    const service = new WebSocketService(
      runtime,
      resolveOptions({ heartbeatMs: 1000 }),
      true,
      undefined,
      undefined,
      [
        {
          handle(ctx: IngressContext, next: () => Promise<void>): void | Promise<void> {
            seen.push(String(ctx.payload));
            return next();
          },
        },
      ] satisfies readonly IIngressBehavior[],
    );
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('ping');
    await Promise.resolve();

    expect(seen).toEqual([]);
    expect(received).toEqual([]);

    sink.onMessage('hello');
    await Promise.resolve();

    expect(seen).toEqual(['hello']);
    expect(received).toEqual(['hello']);
  });

  it('closes with 1009 and never reaches the echo drop when the frame is oversized', async () => {
    const { service } = build({
      heartbeatMs: 1000,
      heartbeatPayload: 'a-very-long-heartbeat-payload',
      maxMessageBytes: 4,
    });
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    const transport = open(sink);
    sink.onMessage('a-very-long-heartbeat-payload');

    expect(transport.closes).toEqual([{ code: 1009, reason: 'Message too large' }]);
    expect(received).toEqual([]);
  });

  it('drops the payload frame in request-bound mode (Workers) too', async () => {
    const runtime = { ...createFakeRuntime(), platform: () => 'cloudflare-workers' as const };
    const service = new WebSocketService(runtime, resolveOptions({ heartbeatMs: 1000 }), true);
    const received: (string | Uint8Array)[] = [];
    service.route('/ws', {
      onMessage: (_conn, data) => {
        received.push(data);
      },
    });

    const sink = await accept(service, 'http://localhost/ws');
    open(sink);
    sink.onMessage('ping');
    sink.onMessage('hello');

    expect(received).toEqual(['hello']);
    service.closeAll();
  });

  it('is false for a binary frame whose bytes match the payload', () => {
    expect(
      isHeartbeatEcho(
        new TextEncoder().encode('ping'),
        resolveOptions({ heartbeatMs: 1000 }),
        true,
      ),
    ).toBe(false);
  });

  it('is false when the heartbeat is disabled', () => {
    expect(isHeartbeatEcho('ping', resolveOptions({ heartbeatMs: 0 }), true)).toBe(false);
  });

  it('is false when the payload is empty', () => {
    expect(
      isHeartbeatEcho('', resolveOptions({ heartbeatMs: 1000, heartbeatPayload: '' }), true),
    ).toBe(false);
  });

  it('is false on a route that opted out of the heartbeat', () => {
    expect(isHeartbeatEcho('ping', resolveOptions({ heartbeatMs: 1000 }), false)).toBe(false);
  });

  it('is false when the frame is not exactly the payload', () => {
    expect(isHeartbeatEcho('pong', resolveOptions({ heartbeatMs: 1000 }), true)).toBe(false);
  });

  it('is true when every condition holds', () => {
    expect(isHeartbeatEcho('ping', resolveOptions({ heartbeatMs: 1000 }), true)).toBe(true);
    expect(
      isHeartbeatEcho('hb', resolveOptions({ heartbeatMs: 1000, heartbeatPayload: 'hb' }), true),
    ).toBe(true);
  });
});
