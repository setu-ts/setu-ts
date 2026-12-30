/**
 * A request that runs to completion without an answer fails like a thrown
 * error: every hook, middleware stage and the handler returned, nothing threw,
 * and no response method was called, so the request is answered 500 through the
 * ordinary failure path — `onError` hooks, the configured error format, the
 * log and the in-flight count included. A WebSocket upgrade that was accepted
 * and a dispatched gRPC call are answers, and must not be reported.
 */

import { describe, expect, it } from 'vitest';
import { CAPABILITIES, isWebSocketUpgradeRequest } from '@setu-ts/common';
import type {
  ILogger,
  IRequestContext,
  IPlugin,
  IPluginContext,
  IWebSocketService,
  MiddlewareFunction,
  RouteHandler,
  RpcCall,
  RpcReply,
  RpcTransport,
  WebSocketEventSink,
  WebSocketUpgradeDecision,
} from '@setu-ts/common';
import type { IGrpcService } from '@setu-ts/common';
import { RuntimePlugin } from '@setu-ts/runtime';

import { createApplication } from '../../src/application/application.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

function runtimePlugin(): IPlugin {
  const fake = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.RUNTIME, fake.runtime);
    },
  };
}

/** An `IWebSocketService` that accepts every RFC 6455 upgrade on `/ws`. */
function wsPlugin(sink: WebSocketEventSink): IPlugin {
  const routeUpgrade = (request: Request): Promise<WebSocketUpgradeDecision | null> =>
    isWebSocketUpgradeRequest(request.headers) && new URL(request.url).pathname === '/ws'
      ? Promise.resolve({ accept: true, sink })
      : Promise.resolve(null);
  const service = {
    routeUpgrade,
    available: true,
    connectionCount: 0,
    route: () => {
      throw new Error('not used by this test');
    },
    room: () => {
      throw new Error('not used by this test');
    },
    broadcast: () => {
      throw new Error('not used by this test');
    },
  } as unknown as IWebSocketService;
  return {
    name: 'fake-websocket',
    version: '1.0.0',
    provides: [CAPABILITIES.WEBSOCKET],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.WEBSOCKET, service);
    },
  };
}

/** An `IGrpcService` that claims `application/grpc` requests and answers once. */
function grpcPlugin(reply: RpcReply): IPlugin {
  const service = {
    available: true,
    claims: (raw: Request): boolean => raw.headers.get('content-type') === 'application/grpc',
    handleRpc: (_call: RpcCall, _transport: RpcTransport): Promise<RpcReply> =>
      Promise.resolve(reply),
  } as unknown as IGrpcService;
  return {
    name: 'fake-grpc',
    version: '1.0.0',
    provides: [CAPABILITIES.GRPC],
    register(ctx: IPluginContext) {
      ctx.services.register(CAPABILITIES.GRPC, service);
    },
  };
}

const WS_SINK: WebSocketEventSink = {
  onOpen: () => {},
  onMessage: () => {},
  onClose: () => {},
  onError: () => {},
};

/** Registers lifecycle hooks the way an application does, from a plugin. */
function hooksPlugin(on: {
  onError?: (error: Error) => void;
  onResponse?: (ctx: IRequestContext) => void;
}): IPlugin {
  return {
    name: 'hooks',
    version: '1.0.0',
    register(ctx: IPluginContext) {
      if (on.onError !== undefined) ctx.lifecycle.onError((error) => on.onError?.(error));
      if (on.onResponse !== undefined) ctx.lifecycle.onResponse((ctx) => on.onResponse?.(ctx));
    },
  };
}

/** A handler that returns without answering, which its type does not allow. */
const unanswered = (() => Promise.resolve()) as unknown as RouteHandler;

describe('a request that ends without an answer', () => {
  it('fails 500 through the ordinary failure path, and onError hooks see the cause', async () => {
    const seen: string[] = [];
    let released = false;
    const app = createApplication({
      plugins: [runtimePlugin(), hooksPlugin({ onError: (error) => seen.push(error.message) })],
    });
    app.router.get('/quiet', {
      middleware: [
        async (_ctx, next) => {
          await next();
        },
      ],
      handler: ((): void => {
        released = true;
      }) as unknown as RouteHandler,
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/quiet' });
      expect(response.statusCode).toBe(500);
      expect(JSON.parse(response.body ?? '')).toEqual({ error: 'Internal Server Error' });
      expect(seen).toEqual([
        expect.stringContaining('GET /quiet ended without an answer. If a middleware calls'),
      ]);
      expect(released).toBe(true);
    } finally {
      // A leaked in-flight count would hold this drain until its deadline.
      await expect(app.stop()).resolves.toBeUndefined();
    }
  });

  it('keeps its answer when a handler nothing awaited writes later', async () => {
    let failures = 0;
    const log = (): void => {};
    const logger: ILogger = {
      level: 'info',
      fatal: log,
      error: () => void failures++,
      warn: log,
      info: log,
      debug: log,
      trace: log,
      child: () => logger,
    };
    for (let delay = 0; delay <= 10; delay++) {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          {
            name: 'logger',
            version: '1.0.0',
            provides: [CAPABILITIES.LOGGER],
            register: (ctx) => ctx.services.register(CAPABILITIES.LOGGER, logger),
          },
        ],
      });
      app.router.get('/late', {
        middleware: [
          ((_ctx, next): void => {
            void next();
          }) as (...args: Parameters<MiddlewareFunction>) => unknown as MiddlewareFunction,
        ],
        handler: async (ctx) => {
          for (let n = 0; n < delay; n++) await Promise.resolve();
          return ctx.response.status(200).json({ late: true });
        },
      });
      await app.start();
      try {
        for (const send of [
          async () => {
            const answer = await app.inject({ method: 'GET', url: '/late' });
            return `${answer.statusCode} ${answer.body}`;
          },
          async () => {
            const answer = await app.fetch(new Request('http://localhost/late'));
            return `${answer.status} ${await answer.text()}`;
          },
        ]) {
          failures = 0;
          const answer = await send();
          // The handler may still answer first; a request reported as failed stays failed.
          expect(`${delay}: ${answer}`).toBe(
            `${delay}: ${failures > 0 ? '500 {"error":"Internal Server Error"}' : '200 {"late":true}'}`,
          );
        }
      } finally {
        await app.stop();
      }
    }
  });

  it('sends a header that a cleanup adds to a failed answer', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.router.get('/cleanup', (ctx) => {
      ctx.defer?.(async () => {
        await Promise.resolve();
        ctx.response.header('x-late', '1');
      });
      throw new Error('handler failed');
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/cleanup' });
      expect([response.statusCode, response.headers.get('x-late')]).toEqual([500, '1']);
    } finally {
      await app.stop();
    }
  });

  it('never carries the request path in the message', async () => {
    const seen: string[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), hooksPlugin({ onError: (error) => seen.push(error.message) })],
    });
    app.router.get('/orders/:id', unanswered);
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/orders/42' });
      expect(response.statusCode).toBe(500);
      expect(seen[0]).toContain('GET /orders/:id ended without an answer');
      expect(seen[0]).toContain('call ctx.response.send().');
      expect(seen.join(' ')).not.toContain('/orders/42');
    } finally {
      await app.stop();
    }
  });

  it('names an unmatched route when the pipeline stopped before dispatch', async () => {
    const seen: string[] = [];
    const app = createApplication({
      plugins: [runtimePlugin(), hooksPlugin({ onError: (error) => seen.push(error.message) })],
    });
    app.middleware.add(async () => {});
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/anywhere' });
      expect(response.statusCode).toBe(500);
      expect(seen).toEqual([
        expect.stringContaining('GET unmatched route ended without an answer'),
      ]);
    } finally {
      await app.stop();
    }
  });

  it('answers now when a middleware does not await next(), and a later write changes nothing', async () => {
    let wrote = false;
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.middleware.add((_ctx, next) => {
      // The handler is started but never awaited by this stage.
      void next();
      return Promise.resolve();
    });
    app.router.get('/slow', (async (ctx: IRequestContext) => {
      // A timer, so the kernel's completion check runs before the write.
      await new Promise((resolve) => setTimeout(resolve, 5));
      ctx.response.status(201).text('late');
      wrote = true;
    }) as unknown as RouteHandler);
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/slow' });
      expect(response.statusCode).toBe(500);
      expect(response.body).toBe('{"error":"Internal Server Error"}');
      // The handler's write lands after the answer; it must not throw.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(wrote).toBe(true);
    } finally {
      await app.stop();
    }
  });

  it('keeps a response hook able to answer after next()', async () => {
    const app = createApplication({
      plugins: [
        runtimePlugin(),
        hooksPlugin({
          onResponse: (ctx) => {
            ctx.response.text('answered late');
          },
        }),
      ],
    });
    app.router.get('/hooked', unanswered);
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/hooked' });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('answered late');
    } finally {
      await app.stop();
    }
  });

  it('keeps a synchronous answered handler synchronous', async () => {
    const app = createApplication({ plugins: [runtimePlugin()] });
    app.router.get('/sync', (ctx) => ctx.response.text('now'));
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: '/sync' });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe('now');
    } finally {
      await app.stop();
    }
  });

  it('does not report a request whose client has left', async () => {
    const seen: string[] = [];
    const client = new AbortController();
    const app = createApplication({
      plugins: [runtimePlugin(), hooksPlugin({ onError: (error) => seen.push(error.message) })],
    });
    app.router.get('/left', ((ctx: IRequestContext): void => {
      client.abort();
      expect(ctx.signal.aborted).toBe(true);
    }) as unknown as RouteHandler);
    await app.start();
    try {
      await app.dispatch!(new Request('http://localhost/left', { signal: client.signal }));
      expect(seen).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  it('does not report an accepted WebSocket upgrade', async () => {
    const app = createApplication({ plugins: [runtimePlugin(), wsPlugin(WS_SINK)] });
    await app.start();
    try {
      const response = await app.dispatch!(
        new Request('http://localhost/ws', {
          headers: { upgrade: 'websocket', connection: 'Upgrade' },
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('');
    } finally {
      await app.stop();
    }
  });

  it('does not report a dispatched gRPC call', async () => {
    const reply: RpcReply = {
      status: 200,
      headers: new Headers({ 'content-type': 'application/grpc' }),
      body: new Uint8Array([1, 2]),
    };
    const app = createApplication({ plugins: [runtimePlugin(), grpcPlugin(reply)] });
    await app.start();
    try {
      const response = await app.dispatch!(
        new Request('http://localhost/invoke', {
          method: 'POST',
          headers: { 'content-type': 'application/grpc' },
          body: 'frame',
        }),
      );
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
    } finally {
      await app.stop();
    }
  });
});
