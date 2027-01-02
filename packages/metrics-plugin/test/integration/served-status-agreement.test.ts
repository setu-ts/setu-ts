/**
 * M131b: the status label HTTP metrics record for a thrown error is the status
 * the request is actually served with, with and without `errorHandler`.
 *
 * Without `errorHandler` the kernel's fallback serves a 400–499 status hint as
 * hinted and everything else as `500`; with it, the error responder decides.
 * The collector reads `responder?.statusFor?.(error) ?? fallbackErrorStatus(error)`,
 * so this drives both entry points under the same throws and compares the
 * served status to the scraped label.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { CAPABILITIES, isWebSocketUpgradeRequest, withHttpStatusHint } from '@setu-ts/common';
import type {
  IResponseSchemaService,
  IWebSocketService,
  RouteHandler,
  WebSocketEventSink,
  WebSocketUpgradeDecision,
} from '@setu-ts/common';
import { errorHandler, notFound } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { MetricsPlugin } from '../../src/index.ts';

const THROWS = {
  '/conflict': () =>
    withHttpStatusHint(new Error('stale'), {
      status: 409,
      title: 'Conflict',
      detail: 'Stale version.',
    }),
  '/outage': () =>
    withHttpStatusHint(new Error('down'), {
      status: 503,
      title: 'Unavailable',
      detail: 'Try later.',
    }),
  '/missing': () => notFound('missing'),
  '/fault': () => new Error('fault'),
} as const;

/** A handler that returns without answering, which its type does not allow. */
const unanswered = (() => Promise.resolve()) as unknown as RouteHandler;

/** The sink of an accepted upgrade, which no test reads. */
const WS_SINK: WebSocketEventSink = {
  onOpen: () => {},
  onMessage: () => {},
  onClose: () => {},
  onError: () => {},
};

describe('metrics label the served status for a thrown error (M131b)', () => {
  it('records the response schema failure as the same 500 the client receives', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MetricsPlugin(),
        {
          name: 'schema-provider',
          version: '1.0.0',
          provides: [CAPABILITIES.RESPONSE_SCHEMA],
          register(ctx) {
            ctx.services.register<IResponseSchemaService>(CAPABILITIES.RESPONSE_SCHEMA, {
              compile: () => ({
                shape: () => ({ success: false, error: [{ path: 'id', message: 'Invalid id' }] }),
              }),
            });
          },
        },
      ],
    });
    app.middleware.add(errorHandler(), { priority: 0 });
    app.router.get('/schema-failure', {
      schema: { response: { 200: { safeParse: () => undefined } } },
      handler: (ctx) => ctx.response.json({ id: null }),
    });
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: '/schema-failure' });
      expect(res.statusCode).toBe(500);
      const scrape = await app.inject({ method: 'GET', url: '/metrics' });
      expect(scrape.body).toMatch(/http_requests_total\{[^}]*status="500"[^}]*\} 1\b/);
    } finally {
      await app.stop();
    }
  });

  for (const handler of [false, true]) {
    it(`agrees with the response (errorHandler=${handler})`, async () => {
      const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin()] });
      if (handler) app.middleware.add(errorHandler(), { priority: 0 });
      for (const [path, make] of Object.entries(THROWS))
        app.router.get(path, () => {
          throw make();
        });
      await app.start();
      try {
        const served = new Map<string, number>();
        for (const path of Object.keys(THROWS)) {
          const res = await app.inject({ method: 'GET', url: `http://localhost${path}` });
          served.set(path, res.statusCode);
        }
        const scrape = (await app.inject({ method: 'GET', url: 'http://localhost/metrics' })).body;
        for (const status of new Set(served.values())) {
          const count = [...served.values()].filter((value) => value === status).length;
          // One series per route, each with one request.
          const series = new RegExp(
            `http_requests_total\\{[^}]*status="${status}"[^}]*\\} 1\\b`,
            'g',
          );
          expect(scrape?.match(series), String(status)).toHaveLength(count);
        }
        // Without errorHandler the kernel serves a 4xx hint — the 409 hint and a
        // 4xx HttpError, which carries one — and 500 for the rest.
        if (!handler)
          expect(Object.fromEntries(served)).toEqual({
            '/conflict': 409,
            '/outage': 500,
            '/missing': 404,
            '/fault': 500,
          });
      } finally {
        await app.stop();
      }
    });
  }

  describe('unanswered, client-left and upgrade requests', () => {
    it('counts the 500 of a handler that answers nothing as an error', async () => {
      const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin()] });
      app.middleware.add(errorHandler(), { priority: 0 });
      app.router.get('/unanswered', unanswered);
      await app.start();
      try {
        const res = await app.inject({ method: 'GET', url: '/unanswered' });
        expect(res.statusCode).toBe(500);
        const scrape = (await app.inject({ method: 'GET', url: '/metrics' })).body;
        expect(scrape).toMatch(/http_requests_total\{[^}]*status="500"[^}]*\} 1\b/);
        expect(scrape).toMatch(/http_request_errors_total\{[^}]*status="500"[^}]*\} 1\b/);
      } finally {
        await app.stop();
      }
    });

    it('labels 499 and raises no error for a client that left before the throw was answered', async () => {
      const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin()] });
      app.middleware.add(errorHandler(), { priority: 0 });
      const client = new AbortController();
      app.router.get('/left', (ctx) => {
        client.abort(new Error('gone'));
        throw ctx.signal.reason;
      });
      await app.start();
      try {
        await app.inject({ method: 'GET', url: '/left', signal: client.signal });
        const scrape = (await app.inject({ method: 'GET', url: '/metrics' })).body;
        expect(scrape).toMatch(/http_requests_total\{[^}]*status="499"[^}]*\} 1\b/);
        // The client's own abort is no error of the service: no error series
        // was recorded at all.
        expect(scrape).not.toMatch(/http_request_errors_total\{/);
        expect(scrape).not.toMatch(/http_request_errors_total\{[^}]*status="499"/);
      } finally {
        await app.stop();
      }
    });

    it('labels an accepted WebSocket upgrade 101', async () => {
      const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin()] });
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
              // A plain GET (the /metrics scrape) is not an upgrade.
              return isWebSocketUpgradeRequest(request.headers)
                ? Promise.resolve({ accept: true, sink: WS_SINK })
                : Promise.resolve(null);
            },
          } as unknown as IWebSocketService;
          ctx.services.register<IWebSocketService>(CAPABILITIES.WEBSOCKET, service);
        },
      });
      await app.start();
      try {
        // `inject()` performs no handshake (the adapters answer 101 on the
        // wire); the collector still sees the accepted upgrade.
        await app.inject({
          method: 'GET',
          url: '/ws',
          headers: { upgrade: 'websocket', connection: 'Upgrade' },
        });
        const scrape = (await app.inject({ method: 'GET', url: '/metrics' })).body;
        expect(scrape).toMatch(/http_requests_total\{[^}]*status="101"[^}]*\} 1\b/);
        expect(scrape).not.toMatch(/http_request_errors_total\{[^}]*status="101"/);
      } finally {
        await app.stop();
      }
    });

    it('labels an ordinary thrown error 500 (control)', async () => {
      const app = createApplication({ plugins: [RuntimePlugin(), MetricsPlugin()] });
      app.middleware.add(errorHandler(), { priority: 0 });
      app.router.get('/fault', () => {
        throw new Error('fault');
      });
      await app.start();
      try {
        const res = await app.inject({ method: 'GET', url: '/fault' });
        expect(res.statusCode).toBe(500);
        const scrape = (await app.inject({ method: 'GET', url: '/metrics' })).body;
        expect(scrape).toMatch(/http_requests_total\{[^}]*status="500"[^}]*\} 1\b/);
        expect(scrape).toMatch(/http_request_errors_total\{[^}]*status="500"[^}]*\} 1\b/);
      } finally {
        await app.stop();
      }
    });
  });
});
