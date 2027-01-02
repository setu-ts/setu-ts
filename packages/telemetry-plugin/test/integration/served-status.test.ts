/**
 * The request span carries the one served status (`servedStatusOf`), read
 * through a real kernel application with a recording tracer host: an
 * unanswered request, a client that left, an accepted upgrade, and a span
 * that covers the body of a streamed answer.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES,
  isWebSocketUpgradeRequest,
  TELEMETRY_CONTEXT_OPAQUE,
  withHttpStatusHint,
} from '@setu-ts/common';
import type {
  IWebSocketService,
  RouteHandler,
  TelemetryContext,
  WebSocketEventSink,
  WebSocketUpgradeDecision,
} from '@setu-ts/common';
import { errorHandler } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { TelemetryPlugin } from '../../src/index.ts';
import type { TracerHost } from '../../src/index.ts';

/** A handler that returns without answering, which its type does not allow. */
const unanswered = (() => Promise.resolve()) as unknown as RouteHandler;

/** The OpenTelemetry status codes a span handle receives. */
const STATUS = { unset: 0, ok: 1, error: 2 } as const;

/** One recorded span, as the middleware left it. */
interface RecordedSpan {
  attributes: Record<string, unknown>;
  statusCode: number;
  exceptions: unknown[];
  endedAt: number | undefined;
}

/** A TracerHost whose spans record their attributes, status and end time. */
function createRecordingHost(): { host: TracerHost; recorded: RecordedSpan[] } {
  const recorded: RecordedSpan[] = [];
  const host: TracerHost = {
    startSpan(_name: string) {
      const entry: RecordedSpan = {
        attributes: {},
        statusCode: STATUS.unset,
        exceptions: [],
        endedAt: undefined,
      };
      recorded.push(entry);
      return {
        setAttribute(key: string, value: unknown) {
          entry.attributes[key] = value;
          return this;
        },
        setAttributes(attributes: Record<string, unknown>) {
          for (const [key, value] of Object.entries(attributes)) entry.attributes[key] = value;
          return this;
        },
        setStatus(status: { readonly code: number }) {
          // As in the real library, OK is final.
          if (entry.statusCode !== STATUS.ok) entry.statusCode = status.code;
          return this;
        },
        recordException(error: Error) {
          entry.exceptions.push(error);
          return this;
        },
        end() {
          entry.endedAt = performance.now();
          return this;
        },
        updateName(_newName: string) {
          return this;
        },
        spanContext() {
          return {
            traceId: '1'.repeat(32),
            spanId: '2'.repeat(16),
            traceFlags: '01',
          };
        },
      };
    },
    extractContext(_headers: Headers): TelemetryContext {
      return { _opaque: TELEMETRY_CONTEXT_OPAQUE };
    },
    injectContext(_context: TelemetryContext) {
      return {};
    },
    shutdown: async () => {},
    forceFlush: async () => {},
  };
  return { host, recorded };
}

/** An app with the telemetry middleware on a recording host. */
async function start(
  host: TracerHost,
  beforeStart?: (app: IKernelApplication) => void,
  options?: Parameters<IKernelApplication['start']>[0],
) {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      TelemetryPlugin({
        serviceName: 'served-status',
        exporter: 'console',
        tracerProviderFactory: () => Promise.resolve(host),
      }),
    ],
  });
  if (beforeStart !== undefined) beforeStart(app);
  const sink: WebSocketEventSink = {
    onOpen: () => {},
    onMessage: () => {},
    onClose: () => {},
    onError: () => {},
  };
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
            ? Promise.resolve({ accept: true, sink })
            : Promise.resolve(null);
        },
      } as unknown as IWebSocketService;
      ctx.services.register(CAPABILITIES.WEBSOCKET, service);
    },
  });
  await app.start(options);
  return app;
}

describe('the request span of the served status (real kernel app)', () => {
  it('marks a handler that answers nothing a 500 error', async () => {
    const { host, recorded } = createRecordingHost();
    const app = await start(host);
    try {
      app.router.get('/unanswered', unanswered);
      const res = await app.inject({ method: 'GET', url: '/unanswered' });
      expect(res.statusCode).toBe(500);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.attributes['http.response.status_code']).toBe(500);
      expect(recorded[0]!.statusCode).toBe(STATUS.error);
      expect(recorded[0]!.endedAt).toBeDefined();
    } finally {
      await app.stop();
    }
  });

  it('records 499, no error, for a handler that throws the abort of a client that left', async () => {
    const { host, recorded } = createRecordingHost();
    const app = await start(host);
    try {
      const client = new AbortController();
      app.router.get('/left', (ctx) => {
        client.abort(new Error('gone'));
        throw ctx.signal.reason;
      });
      const res = await app.inject({ method: 'GET', url: '/left', signal: client.signal });
      expect(res.statusCode).toBe(500);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.attributes['http.response.status_code']).toBe(499);
      // A client that left is not an error span, and no exception of the
      // service is recorded for it.
      expect(recorded[0]!.statusCode).not.toBe(STATUS.error);
      expect(recorded[0]!.exceptions).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  it('records 101 for an accepted WebSocket upgrade', async () => {
    const { host, recorded } = createRecordingHost();
    const app = await start(host);
    try {
      await app.inject({
        method: 'GET',
        url: '/ws',
        headers: { upgrade: 'websocket', connection: 'Upgrade' },
      });
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.attributes['http.response.status_code']).toBe(101);
      expect(recorded[0]!.statusCode).not.toBe(STATUS.error);
    } finally {
      await app.stop();
    }
  });

  it('marks an ordinary thrown error a 500 error (control)', async () => {
    const { host, recorded } = createRecordingHost();
    const app = await start(host);
    try {
      app.router.get('/fault', () => {
        throw new Error('fault');
      });
      const res = await app.inject({ method: 'GET', url: '/fault' });
      expect(res.statusCode).toBe(500);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.attributes['http.response.status_code']).toBe(500);
      expect(recorded[0]!.statusCode).toBe(STATUS.error);
      expect(recorded[0]!.exceptions).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('keeps the span of a streamed answer open until its body has ended', async () => {
    const { host, recorded } = createRecordingHost();
    const app = await start(host);
    try {
      let part = 0;
      app.router.get('/feed', (ctx) => {
        return ctx.response.stream(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise((resolve) => setTimeout(resolve, 25));
              if (part++ === 3) controller.close();
              else controller.enqueue(new Uint8Array([97]));
            },
          }),
        );
      });
      const started = performance.now();
      const answer = await app.fetch(new Request('http://localhost/feed'));
      // The answer itself reaches the client before the stream has ended:
      // status and traceparent are there, and the span is still open.
      expect(answer.status).toBe(200);
      expect(answer.headers.get('traceparent')).toMatch(/^00-/);
      expect(recorded.some((span) => span.endedAt !== undefined)).toBe(false);
      await answer.text();
      // The span covers the body: it ends after it, at least its length.
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.endedAt! - started).toBeGreaterThanOrEqual(90);
      expect(recorded[0]!.statusCode).not.toBe(STATUS.error);
    } finally {
      await app.stop();
    }
  });

  it('ends the span of a stream that is still open before the exporter shuts down', async () => {
    const { host, recorded } = createRecordingHost();
    let endedAtShutdown: number | undefined;
    host.shutdown = () => {
      endedAtShutdown = recorded[0]?.endedAt;
      return Promise.resolve();
    };
    const app = await start(host, undefined, { drainTimeoutMs: 50 });
    app.router.get('/events', (ctx) => ctx.response.stream(new ReadableStream<Uint8Array>({})));
    const answer = await app.fetch(new Request('http://localhost/events'));
    expect(recorded[0]!.endedAt).toBeUndefined();
    await app.stop();
    expect(endedAtShutdown).toBeDefined();
    expect(recorded[0]!.statusCode).not.toBe(STATUS.error);
    await answer.body?.cancel().catch(() => undefined);
  });

  it('marks no error on a streamed body that broke through a fault of the client', async () => {
    const { host, recorded } = createRecordingHost();
    const app = await start(host);
    try {
      app.router.get('/feed', (ctx) =>
        ctx.response.stream(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(
                withHttpStatusHint(new Error('too slow'), {
                  status: 408,
                  title: 'Request Timeout',
                  detail: 'too slow',
                }),
              );
            },
          }),
        ),
      );
      const answer = await app.fetch(new Request('http://localhost/feed'));
      await expect(answer.text()).rejects.toThrow('too slow');
      expect(recorded[0]!.endedAt).toBeDefined();
      expect(recorded[0]!.statusCode).not.toBe(STATUS.error);
    } finally {
      await app.stop();
    }
  });

  it('marks a streamed body that broke an error, and ends its span once it failed', async () => {
    const { host, recorded } = createRecordingHost();
    const app = await start(host);
    try {
      app.router.get('/feed', (ctx) => {
        return ctx.response.stream(
          new ReadableStream<Uint8Array>({
            pull() {
              throw new Error('source broke');
            },
          }),
        );
      });
      const answer = await app.fetch(new Request('http://localhost/feed'));
      expect(answer.status).toBe(200);
      await expect(answer.text()).rejects.toThrow('source broke');
      expect(recorded).toHaveLength(1);
      expect(recorded[0]!.statusCode).toBe(STATUS.error);
      expect(recorded[0]!.endedAt).toBeDefined();
    } finally {
      await app.stop();
    }
  });

  for (const handler of [true, false]) {
    it(`carries the traceparent on the answer a thrown error is answered with (errorHandler=${handler})`, async () => {
      const { host, recorded } = createRecordingHost();
      const app = await start(host, (application) => {
        if (handler) application.middleware.add(errorHandler(), { priority: 0 });
      });
      try {
        app.router.get('/fault', () => {
          throw new Error('fault');
        });
        const res = await app.inject({ method: 'GET', url: '/fault' });
        expect(res.statusCode).toBe(500);
        expect(res.headers.get('traceparent')).toMatch(
          /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/,
        );
        expect(recorded).toHaveLength(1);
        // The same header the span context of the request names.
        expect(recorded[0]!.statusCode).toBe(STATUS.error);
      } finally {
        await app.stop();
      }
    });
  }
});
