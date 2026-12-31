/**
 * The application both fixture Workers run: a chat room on the Durable Object
 * backplane, built from the workspace sources (each `wrangler.toml` aliases the
 * `@setu-ts/*` imports to `packages/<name>/src`).
 *
 * Routes:
 * - `GET /chat?room=<name>` (WebSocket): joins the room (default `lobby`);
 *   each message is broadcast to that room except its sender, and the message
 *   `close-room` sends `last` to the whole room and closes it.
 * - `POST /close-room?room=<name>`: the same from a route.
 * - `POST /broadcast`: broadcasts the body to `lobby` from a route.
 * - `GET /size`: this isolate's `lobby` size.
 * - `GET /opens`: how many `/chat` connections this isolate has opened.
 * - `GET /rooms-without-arm`: `ws.room()` on an app with no Durable Object arm.
 * - `GET /kept/hold`: keeps a `kept` room object at module scope.
 * - `GET /kept/chat?via=kept|fresh` (WebSocket): joins `kept` through the kept
 *   object or through `ws.room('kept')`; each message is broadcast through the
 *   kept object.
 * - `POST /kept/broadcast` and `GET /kept/size`: `ws.room('kept')` from a route.
 * - `GET /except/chat?role=quiet|watch|send` (WebSocket): joins `except`. A
 *   `quiet` member is kept as the exclusion; a `send` member broadcasts one
 *   frame above its opening link's byte budget from its `onOpen`, excluding
 *   the `quiet` member. `GET /except/size` is that room's size.
 * - `GET /events?id=<id>`: an SSE stream in the `news` channel.
 * - `POST /events/publish`: publishes the body to `news` from a route.
 * - `POST /events/close?id=<id>`: closes that stream from another request.
 * - `GET /events/count`: this isolate's open streams.
 * - `POST /iso/publish?id=<id>`: publishes one frame on this isolate's own
 *   `DurableObjectBackplane` (the path of an application that subscribes itself).
 * - `GET /iso/stats`: that backplane's socket opens, hub POSTs, warnings, and
 *   the ids it received from other isolates.
 *
 * @module
 */
import { env, waitUntil } from 'cloudflare:workers';
import { CAPABILITIES } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import type {
  ISseConnection,
  ISseService,
  IWebSocketConnection,
  IWebSocketService,
  WebSocketRoom,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SsePlugin } from '@setu-ts/sse-plugin';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { CloudflarePlugin, DurableObjectBackplane } from '@setu-ts/cloudflare-plugin';
import type { IDurableObjectNamespace } from '@setu-ts/cloudflare-plugin';
import type { ILogger, LogMetadata } from '@setu-ts/common';

let booted: Promise<IKernelApplication> | undefined;
let bare: Promise<IKernelApplication> | undefined;

function build(withArm: boolean): Promise<IKernelApplication> {
  const app = createApplication({
    plugins: [
      RuntimePlugin({ env }),
      CloudflarePlugin({
        env,
        waitUntil,
        ...(withArm ? { durableObject: { binding: 'REALTIME', topic: 'chat' } } : {}),
      }),
      WebSocketPlugin({ heartbeatMs: 0 }),
      // workerd tells a stream that its client left only when something is written.
      SsePlugin({ heartbeatMs: 250 }),
    ],
  });
  const ws = (): IWebSocketService => app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
  return app.start().then(() => {
    if (!withArm) {
      app.router.get('/rooms-without-arm', {
        handler: (ctx) => {
          try {
            ws().room('lobby');
            return ctx.response.text('no error');
          } catch (error) {
            return ctx.response.status(500).text((error as Error).name);
          }
        },
      });
      return app;
    }
    ws().route('/chat', {
      onOpen: (conn, context) => {
        opens++;
        const room = context.query['room'] ?? 'lobby';
        conn.data.set('room', room);
        ws().room(room).add(conn);
      },
      onMessage: (conn, data) => {
        const room = ws().room(String(conn.data.get('room')));
        if (data === 'close-room') {
          room.broadcast('last');
          room.close(4000, 'done');
          return;
        }
        room.broadcast(data, { except: conn });
      },
    });
    ws().route('/kept/chat', {
      onOpen: (conn, context) => {
        const handle = context.query['via'] === 'kept' ? kept : ws().room('kept');
        handle?.add(conn);
      },
      onMessage: (_conn, data) => {
        kept?.broadcast(data);
      },
    });
    ws().route('/except/chat', {
      onOpen: (conn, context) => {
        const role = context.query['role'];
        if (role === 'quiet') excluded = conn;
        ws().room('except').add(conn);
        if (role === 'send' && excluded !== undefined) {
          // The link opened just before this handler and is still opening, so
          // it refuses a frame above its byte budget.
          ws().room('except').broadcast(BIG, { except: excluded });
        }
      },
      onClose: (conn) => {
        if (excluded === conn) excluded = undefined;
      },
    });
    app.router.post('/close-room', {
      handler: (ctx) => {
        const room = ws().room(ctx.query['room'] ?? 'lobby');
        room.broadcast('last');
        room.close(4000, 'done');
        return ctx.response.status(204).send();
      },
    });
    app.router.get('/except/size', {
      handler: (ctx) => ctx.response.text(String(ws().room('except').size)),
    });
    app.router.get('/kept/hold', {
      handler: (ctx) => {
        kept = ws().room('kept');
        return ctx.response.status(204).send();
      },
    });
    app.router.post('/kept/broadcast', {
      handler: async (ctx) => {
        ws()
          .room('kept')
          .broadcast(await ctx.request.text());
        return ctx.response.status(204).send();
      },
    });
    app.router.get('/kept/size', {
      handler: (ctx) => ctx.response.text(String(ws().room('kept').size)),
    });
    const sse = (): ISseService => app.services.get<ISseService>(CAPABILITIES.SSE);
    app.router.get('/events', {
      handler: (ctx) => {
        const stream = sse().open(ctx);
        streams.set(ctx.query['id'] ?? '', stream);
        sse().channel('news').add(stream);
        stream.comment('joined');
        return stream.result;
      },
    });
    app.router.post('/events/publish', {
      handler: async (ctx) => {
        sse()
          .channel('news')
          .publish({ data: await ctx.request.text() });
        return ctx.response.status(204).send();
      },
    });
    app.router.post('/events/close', {
      handler: (ctx) => {
        streams.get(ctx.query['id'] ?? '')?.close();
        return ctx.response.status(204).send();
      },
    });
    app.router.get('/events/count', {
      handler: (ctx) => ctx.response.text(String(sse().connectionCount)),
    });
    app.router.post('/broadcast', {
      handler: async (ctx) => {
        ws()
          .room('lobby')
          .broadcast(await ctx.request.text());
        return ctx.response.status(204).send();
      },
    });
    app.router.get('/opens', {
      handler: (ctx) => {
        return ctx.response.text(String(opens));
      },
    });
    app.router.get('/size', {
      handler: (ctx) => {
        return ctx.response.text(String(ws().room('lobby').size));
      },
    });
    return app;
  });
}

/** `/chat` connections this isolate has opened, for the handshake e2e. */
let opens = 0;

/** Open streams by the id their client gave, for a close from another request. */
const streams = new Map<string, ISseConnection>();

/** The member a `send` broadcast excludes, for the sender-copy e2e. */
let excluded: IWebSocketConnection | undefined;

/** One byte above a link's 1 MiB queue budget, so an opening link refuses it. */
const BIG = 'x'.repeat(1_048_577);

/** The room object an application keeps, for the kept-handle e2e. */
let kept: WebSocketRoom | undefined;

/** What this isolate's own backplane did, for the isolate-publish e2e. */
const iso = { opens: 0, posts: 0, warnings: [] as string[], received: [] as string[] };
let isoBackplane: DurableObjectBackplane | undefined;

/** A logger that records warnings and drops the rest. */
const isoLogger: ILogger = {
  level: 'warn',
  fatal: () => {},
  error: () => {},
  warn: (message: string, metadata?: LogMetadata) => {
    iso.warnings.push(`${message} ${JSON.stringify(metadata ?? {})}`);
  },
  info: () => {},
  debug: () => {},
  trace: () => {},
  child: () => isoLogger,
};

/**
 * This isolate's backplane, over a namespace that counts what reaches the hub:
 * an upgrade is one socket open, a POST is one hub publish.
 */
function isolateBackplane(): DurableObjectBackplane {
  if (isoBackplane !== undefined) return isoBackplane;
  const real = (env as unknown as { REALTIME: IDurableObjectNamespace }).REALTIME;
  const counted: IDurableObjectNamespace = {
    idFromName: (name) => real.idFromName(name),
    get: (id) => {
      const stub = real.get(id);
      return {
        fetch: (input, init) => {
          if (init?.method === 'POST') iso.posts++;
          else iso.opens++;
          return stub.fetch(input, init);
        },
      };
    },
  };
  isoBackplane = new DurableObjectBackplane(counted, {
    origin: crypto.randomUUID(),
    binding: 'REALTIME',
    topic: 'iso',
    logger: () => isoLogger,
    waitUntil,
  });
  void isoBackplane.subscribe((frame) => {
    iso.received.push(frame.data);
  });
  // Only connect() opens the receiving socket.
  void isoBackplane.connect();
  return isoBackplane;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/iso/publish') {
      await isolateBackplane().publish({
        kind: 'sse-channel',
        origin: isolateBackplane().origin,
        name: 'news',
        data: url.searchParams.get('id') ?? '',
      });
      return new Response(null, { status: 204 });
    }
    if (path === '/iso/stats') {
      return Response.json(iso);
    }
    if (path === '/rooms-without-arm') {
      bare ??= build(false);
      return (await bare).fetch(request);
    }
    booted ??= build(true);
    return (await booted).fetch(request);
  },
};
