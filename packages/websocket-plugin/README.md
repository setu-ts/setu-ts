# @setu-ts/websocket-plugin

Full-duplex, **bidirectional** real-time messaging behind the Setu-TS capability model. Registers an
`IWebSocketService` under `CAPABILITIES.WEBSOCKET`.

Declare routes with lifecycle handlers, address peers individually or through named **rooms**, and
let the runtime's HTTP adapter perform the RFC 6455 handshake — the same application code runs on
Node, Deno, Bun, and Cloudflare Workers.

## When to use it

Reach for WebSockets when the **client also sends**: chat, collaborative editing, multiplayer state,
live cursors, interactive dashboards with client-driven subscriptions.

When traffic only flows server → client — notifications, progress feeds, log tailing, metric ticks —
prefer [`@setu-ts/sse-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/sse-plugin).
Server-Sent Events run over ordinary HTTP, survive proxies and corporate middleboxes far more
reliably, and reconnect automatically in the browser. A WebSocket buys you an upstream channel at
the cost of all of that.

## Runtime support

| Runtime            | Backing primitive                                 | Upgrade arrives on | Extra dependency                                |
| ------------------ | ------------------------------------------------- | ------------------ | ----------------------------------------------- |
| Deno               | `Deno.upgradeWebSocket`                           | the `fetch` path   | none                                            |
| Cloudflare Workers | `new WebSocketPair()` + a 101 response            | the `fetch` path   | none (rooms: the Durable Object arm, see below) |
| Bun                | `server.upgrade` + serve-time `websocket`         | `listen()` only    | none                                            |
| Node               | the raw `upgrade` event on the `node:http` server | `listen()` only    | `ws`                                            |

On Node, install `ws` (`npm install ws` / `deno add npm:ws`). It is an **optional** dependency
loaded lazily on the first accepted upgrade, so a plain HTTP application never pulls it in; if it is
missing when an upgrade arrives you get a clear error naming the install command.
`setu add websocket` writes that peer into `package.json` on a Node project, and re-running it
repairs a project where it is missing. When `RuntimePlugin` registers the application, a failed Node
handshake is also reported through `HttpAdapterOptions.reportError` — once per distinct message,
never once per upgrade — so a missing `ws` is visible in the log instead of only as a refused
socket.

A malformed handshake is refused before the connection opens: no `onOpen` or `onClose` runs. A
`Sec-WebSocket-Key` that is not 16 bytes of base64 gets 400 on every runtime. A
`Sec-WebSocket-Version` the runtime does not speak is refused too: Node (`ws`) and Deno accept 13
and 8 and answer anything else 400 with `Sec-WebSocket-Version: 13, 8`; Bun and Workers accept 13
only and answer 426 (the Workers adapter sets `Upgrade: websocket`, `Connection: Upgrade` and
`Sec-WebSocket-Version: 13`, but only `Sec-WebSocket-Version: 13` is guaranteed to reach the client
— local workerd drops `Upgrade` and `Connection` as hop-by-hop headers; Bun's own 426 carries no
`Upgrade`). On Workers the adapter applies these checks itself, before the platform creates the
socket pair, because workerd checks the handshake only after the Worker has accepted it. It checks
requests from the edge, which workerd marks with `request.cf`. A Worker-to-Worker call over a
service binding or Durable Object stub has no `cf` and no key (workerd builds that handshake), so it
is not checked and opens as before — including Cloudflare's documented form,
`fetch(url, { headers: { Upgrade: 'websocket' } })` with no `Connection: Upgrade`. On Node, Bun and
Deno a request without `Connection: Upgrade` is not an upgrade (RFC 6455) and gets the route's 404.
Three limits remain. In local dev (`wrangler dev` puts its own proxy Worker in front) and behind any
gateway Worker, workerd gives the app a rebuilt handshake (a fresh valid key) whatever the client
sent, so the pre-check cannot see a malformed one there and the route's `onOpen` runs before the
client is refused. A gateway that forwards with `new Request(url, request)` keeps `cf`; one that
forwards only the headers (`fetch(url, { headers: request.headers })`) does not, and the request is
then treated as a Worker-to-Worker call. Where an edge request lacks `cf`, as in the dashboard
preview, it is treated as a Worker-to-Worker call: the check is skipped and an Upgrade-only request
is routed as an upgrade. And whether production Cloudflare hands the Worker the client's own
handshake headers, which is what the pre-check needs, is not verified by this repository's tests,
which run on local workerd. Browsers send version 13.

Because Bun's `server.upgrade` needs the `Server` instance and its handlers must be supplied at
`Bun.serve()` time, and Node's upgrades never touch `fetch` at all, WebSockets on those two runtimes
require a real listening server (`app.start({ port })`). `app.fetch()` and `app.inject()` serve
ordinary HTTP only.

## Installation

```typescript
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
```

## Usage

### In an application (the form a scaffolded project uses)

Declare routes where the plugin is composed, through the `routes` option. A CLI-scaffolded project's
generated `setu.config.ts` forbids starting the server, so there is no post-`start()` moment to
resolve the capability from — and this arm needs none. A route whose handlers need a resolved
capability declares a `RegistryFactory` entry instead, resolved in `onInit`.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';

// setu.config.ts
export default createApplication({
  plugins: [
    RuntimePlugin(),
    WebSocketPlugin({
      heartbeatMs: 30_000,
      idleTimeoutMs: 90_000,
      routes: [
        {
          path: '/ws/chat',
          handlers: {
            onOpen: (conn, { query }) => {
              conn.data.set('room', query.room ?? 'lobby');
            },
            onMessage: (conn, data) => {
              const room = conn.data.get('room');
              if (typeof room === 'string') {
                // Resolve the service from a factory entry when you need it here.
                conn.send(data);
              }
            },
          },
          // Refuse the upgrade before the handshake, for this route only.
          options: { guards: [({ headers }) => headers.has('authorization') || { status: 401 }] },
        },
      ],
    }),
  ],
});
```

#### Through a plugin, when the route needs the live service

An `IPlugin` with `dependencies: [CAPABILITIES.WEBSOCKET]` whose `register()` receives the live
service also works, and is what `setu generate plugin <name>` emits. Prefer it when a route body
needs to call `ws.room(...)` and you would rather hold the service than resolve it per entry.

```typescript
import type { IPlugin, IPluginContext, IWebSocketService } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';

export class ChatPlugin implements IPlugin {
  readonly name = 'chat';
  readonly version = '1.0.0';
  readonly dependencies = [CAPABILITIES.WEBSOCKET];

  register(ctx: IPluginContext): void {
    const ws = ctx.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);

    ws.route('/ws/chat', {
      onOpen: (conn, { query }) => {
        // Authenticate here; close(1008) to refuse a peer after the handshake.
        const room = query.room ?? 'lobby';
        conn.data.set('room', room);
        ws.room(room).add(conn);
      },
      onMessage: (conn, data) => {
        const room = conn.data.get('room');
        if (typeof room === 'string') {
          ws.room(room).broadcast(data, { except: conn });
        }
      },
      onClose: () => {
        // Rooms evict the connection automatically — nothing to clean up here.
      },
      onError: (conn, error) => {
        ctx.logger?.error('socket failed', { id: conn.id, error });
      },
    });
  }
}

// setu.config.ts
export default createApplication({
  plugins: [
    RuntimePlugin(),
    WebSocketPlugin({ heartbeatMs: 30_000, idleTimeoutMs: 90_000 }),
    new ChatPlugin(),
  ],
});
```

### Standalone script

In a plain script you own end to end, resolving the service after `app.start()` works too:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { CAPABILITIES, type IWebSocketService } from '@setu-ts/common';

const app = createApplication({
  plugins: [RuntimePlugin(), WebSocketPlugin({ heartbeatMs: 30_000, idleTimeoutMs: 90_000 })],
});
await app.start({ port: 3000 });

const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);

ws.route('/ws/chat', {
  onOpen: (conn, { query, headers }) => {
    // Authenticate here; close(1008) to refuse a peer after the handshake.
    const room = query.room ?? 'lobby';
    conn.data.set('room', room);
    ws.room(room).add(conn);
  },
  onMessage: (conn, data) => {
    const room = conn.data.get('room');
    if (typeof room === 'string') {
      ws.room(room).broadcast(data, { except: conn });
    }
  },
  onClose: (conn, { code, reason }) => {
    // Rooms evict the connection automatically — nothing to clean up here.
  },
  onError: (conn, error) => {
    // A standalone script has no IPluginContext — use your own logger here.
    console.error(`socket ${conn.id} failed`, error);
  },
});
```

A room object is a handle onto its name's members: one kept from an earlier `ws.room('lobby')` and a
new `ws.room('lobby')` reach the same connections, once each.

## Options

| Option             | Type                                                                 | Default      | Description                                                                                                                                                                                                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allowedOrigins`   | `readonly string[]`                                                  | `[]`         | Browser origins, besides the app's own, that may open a socket. Exact http(s) origins (`'https://app.example.com'`), no wildcards; an invalid entry throws at construction.                                                                                                                                                            |
| `checkOrigin`      | `boolean`                                                            | `true`       | Check every handshake's `Origin` (see below). `false` admits any origin.                                                                                                                                                                                                                                                               |
| `maxConnections`   | `number`                                                             | `0`          | Simultaneous open connections: a whole number from 0 to 2147483647; `0` is unlimited. At the limit, upgrades get `503`.                                                                                                                                                                                                                |
| `heartbeatMs`      | `number`                                                             | `0`          | Heartbeat interval, from `0` to 2147483647; `0` disables it and creates no timer at all. A value outside that range (or `NaN`) makes `WebSocketPlugin()` throw; a fractional value is accepted.                                                                                                                                        |
| `heartbeatPayload` | `string`                                                             | none         | The text frame each tick sends in place of a protocol ping; on Workers, which has no protocol ping, the default is `'ping'`. An inbound text frame exactly equal to it, on a route that takes part in the heartbeat, counts as activity and is not passed to `onMessage` or ingress behaviours. An empty payload turns that match off. |
| `idleTimeoutMs`    | `number`                                                             | `0`          | Inbound silence after which a peer is closed with `1001`; `0` disables. A negative, infinite or `NaN` value throws. A fractional value is accepted.                                                                                                                                                                                    |
| `maxMessageBytes`  | `number`                                                             | `1_048_576`  | Largest inbound message: a whole number of bytes from 0 to 2147483647; `0` is unlimited. An oversized message closes the connection with `1009`. Node and Bun refuse it while reading, and `onClose` then gets `1006`; Deno checks after buffering, and `onClose` gets `1009`.                                                         |
| `maxBufferedBytes` | `number`                                                             | `16_777_216` | Bytes a connection may have accepted by `send` and not yet written: a whole number from 0 to 2147483647; `0` is unlimited. A connection above it after a `send` is closed with `1013` and logged once at `warn`.                                                                                                                       |
| `scalingNotice`    | `boolean`                                                            | `true`       | Logs one `info` line at startup when no realtime backplane is registered. `false` silences it.                                                                                                                                                                                                                                         |
| `routes`           | `readonly WebSocketRouteEntry[]`                                     | —            | Declarative exact-path routes. Each entry is a `WebSocketRouteDefinition` (`{ path, handlers, options? }`) or a registry factory resolved at `onInit`.                                                                                                                                                                                 |
| `behaviors`        | `readonly (IIngressBehavior \| RegistryFactory<IIngressBehavior>)[]` | —            | Plugin-level chain around raw and named message handlers. Raw frames use the route path and named events use `path#event`.                                                                                                                                                                                                             |
| `diagnostics`      | `RealtimeDiagnosticsOptions`                                         | —            | Opt-in realtime observations; see [Diagnostics](#diagnostics).                                                                                                                                                                                                                                                                         |

**Cross-site handshakes are refused.** A browser attaches the user's cookies to a WebSocket
handshake from any page, and the handshake is a `GET`, so no CSRF middleware sees it. Every
handshake whose `Origin` is neither the app's public origin nor listed in `allowedOrigins` is
answered `403` before route guards run and before a connection slot is claimed. The public origin is
the one a trusted proxy published —
`HttpSecurityPlugin({ ipSecurity: { trustProxy: true, trustedProxies } })` reads it from
`Forwarded`, or from `X-Forwarded-Proto` plus — only with `trustForwardedHost: true` —
`X-Forwarded-Host` (the full-stack template sets `trustedProxies` from its `TRUSTED_PROXIES` env
var) — else the request URL's. Behind a TLS-terminating proxy without that, the request URL is
`http://` and every `https://` page is refused, so either trust the proxy or list the public origin.
A handshake with no `Origin` header — a non-browser client — is admitted. The first refusal of each
origin is logged at `warn` with the origin to add, so a legitimate client on another origin (a
separate SPA host, a dev server on its own port) is easy to list:

```typescript
WebSocketPlugin({ allowedOrigins: ['https://app.example.com', 'http://localhost:5173'] });
```

`WebSocketRouteOptions.guards` is route-scoped: guards run in declared order before the matched
route's handshake, and the first `{ status }` refusal wins. It is separate from the plugin-level
frame `behaviors` arm; no route-level behaviour arm exists. A `behaviors` entry without a `handle`
method is refused with a `TypeError` naming its index: a declared one by `WebSocketPlugin(...)`, a
factory's result during `start()`.

A handshake refused by a guard (401, 403, 503) is tried again by the client, because the platform
does not tell the client the status. To stop the client, accept the connection and close it with
code 1008 or 4401, or set `maxAttempts` on the client.

Configuring one or more behaviours makes frame dispatch promise-mediated, so a synchronous
`onMessage` runs after a microtask. With no behaviours configured, dispatch remains the direct,
synchronous invoke.

### Opting a route out of the sweep

A route that speaks its own liveness protocol passes `heartbeat: false`:

```typescript
ws.route('/graphql/ws', handlers, { protocols: ['graphql-transport-ws'], heartbeat: false });
```

That excludes the route's connections from **both** halves of the sweep — the payload send and the
idle eviction — and defaults to `true`, so no existing route is affected. It exists because
`heartbeatPayload`, when set, is a raw text frame and not a protocol message: a
`graphql-transport-ws` peer that receives one must close the socket with `4400`. On a route that
takes part in the heartbeat, an inbound text frame exactly equal to `heartbeatPayload` is the
client's heartbeat reply: it counts as activity and is not passed to `onMessage` or ingress
behaviours. An empty payload turns this off. An opt-out route speaks its own protocol, so an inbound
frame equal to `heartbeatPayload` is delivered to it like any other.

`idleTimeoutMs` requires `heartbeatMs > 0`, since the heartbeat tick performs the sweep. When both
are enabled, set `idleTimeoutMs` longer than `heartbeatMs` so healthy quiet clients have time to
answer a heartbeat before they are closed. Configuring one without the other **throws at
construction** rather than silently doing nothing.

## Routing

Routes match on **exact path**. If no exact spelling is registered, the router compares the encoded
path and ignores the case of hexadecimal escapes. Variable data belongs in the query string and
reaches `onOpen` via `WebSocketConnectionContext.query`:

```typescript
ws.route('/ws/chat', handlers); // matches /ws/chat and /ws/chat?room=general
// does NOT match /ws/chat/general
```

A path with a parameter, such as `/ws/:id`, is refused with a `TypeError`. Registering the same path
twice throws.

Subprotocols are opt-in per route and echoed from an allow-list — never blindly reflected back:

```typescript
ws.route('/ws', handlers, { protocols: ['chat', 'json'] });
// client asks for "json, chat" → "json" is echoed
// client asks for "binary"     → handshake refused with 400
```

## Semantics

<!-- version:history -->

- **The middleware pipeline runs before the handshake.** Since 0.1.0-alpha.9 an upgrade goes through
  the same chain as a `GET /users`. A handshake does need the _native_ `Request`, which the
  framework's request mapping pre-reads — so the kernel keeps an undisturbed copy on `IRequest.raw`
  and consults `IWebSocketService.routeUpgrade` from its terminal handler, after the pipeline has
  run without short-circuiting and **before** route matching, so an application catch-all such as
  the SSR one `ReactRouterPlugin` mounts cannot shadow the upgrade. A guard that answers `401`
  therefore refuses it, metrics apply, and a draining application answers `503`. `setUpgradeRouter`
  is still the adapter seam, but the adapter no longer consults the router: it only needs to know
  one was installed, which is what makes Node attach its raw `upgrade` listener. Non-WebSocket
  traffic is untouched, and a request on an unregistered path falls straight through to your normal
  routes.
- **An accepted upgrade carries no response headers a middleware wrote.** The adapter answers with
  the runtime's own `101`, so security headers and `Set-Cookie` set on `ctx.response` are not
  carried onto the handshake response. The pipeline still _runs_, which is what lets a guard refuse;
  it just has no response left to decorate once the socket is taken over. A refused upgrade is an
  ordinary HTTP response and carries everything, except the `400` the Node adapter answers before
  the pipeline runs to a malformed upgrade (a refused `Host` or path, or a body).
- **Authenticate inside `onOpen` — a cookie session is verifiable there.** Browsers cannot set
  headers on a `WebSocket` constructor, so a bearer header never arrives — but a cookie does, and
  the framework now reads it. When `@setu-ts/auth-plugin` runs with a `session` arm (see
  [`packages/auth-plugin/README.md`](https://github.com/setu-ts/setu-ts/tree/main/packages/auth-plugin/README.md)),
  the pipeline authenticates the upgrade before the handshake decides it, so `onOpen`'s
  `context.user` carries the principal the session mapped — `context.user.id` is the peer, and the
  member is omitted entirely when the upgrade was anonymous. To read the session payload itself,
  open it from the upgrade's headers: `await sessions.fromHeaders(context.headers)` (where
  `sessions` is the `ISessionService` resolved from `CAPABILITIES.SESSION`) returns the read-only
  `SessionView` — `{ id, data }` — or `null`. `conn.close(1008)` refuses a peer whose credential
  fails, and a guard in the authentication band refuses the upgrade earlier, before the socket
  opens. The `SessionView` is a snapshot taken at handshake time and never refreshes: a session
  destroyed mid-connection leaves the socket open, so `1008` is the application-side revocation
  path. An application not running `SessionPlugin` can still verify a credential it can check
  directly: a signed token in the query string (keep it short-lived; it lands in URLs and access
  logs) or a subprotocol carrying a nonce your HTTP layer issued.
- **A cookie-authenticated socket is same-site by default — and `sameSite: 'none'` removes that.**
  The session cookie defaults to `sameSite: 'lax'`, and a WebSocket handshake is not a top-level
  navigation, so a `Lax` cookie is not sent on a cross-site upgrade: a cross-site page cannot open a
  cookie-authenticated socket. Setting `cookie.sameSite: 'none'` on `SessionPlugin` removes that
  protection, and the same-origin policy does not cover `WebSocket` — a cross-site page can then
  open the socket and read everything it is sent. If you must run `none`, check the `Origin` header
  in the authentication band (a guard that refuses foreign origins refuses the upgrade before the
  handshake) rather than trusting the cookie alone.
- **The heartbeat depends on the runtime.**

  | Runtime | `heartbeatPayload` not set                                                         | `heartbeatPayload` set |
  | ------- | ---------------------------------------------------------------------------------- | ---------------------- |
  | Node    | a protocol ping each tick; the client's pong counts as activity                    | the text frame         |
  | Bun     | as on Node                                                                         | the text frame         |
  | Deno    | Deno pings and closes by itself, with `idleTimeoutMs` rounded up to a whole second | the text frame         |
  | Workers | the text frame `ping`, since the platform has no protocol ping                     | the text frame         |

  A browser answers a protocol ping by itself, so a client that only listens stays connected and
  sees no message. With a text frame, the client must send something within `idleTimeoutMs`:
  `createRealtimeClient` in `@setu-ts/sdk` sends the frame back. That reply is not passed to
  `onMessage` or ingress behaviours.

  On Deno, `heartbeatMs` does not set the ping interval. With no `idleTimeoutMs`, with the heartbeat
  off, and with `heartbeatPayload` set, Deno's own limit applies: it closes a client that has
  answered no ping for 30 seconds.

  Deno prints its `request.signal` notice on the first upgrade. Start Deno with
  `--unstable-no-legacy-abort`, or set `"unstable": ["no-legacy-abort"]` in the root `deno.json`, to
  silence it. A project made by a recent CLI already has it.

- **Messages wait for an asynchronous `onOpen`.** They are handled in order once it finishes, so a
  handler can rely on what `onOpen` stored. Together they may hold `maxMessageBytes` and number
  10,000; above that the connection closes with `1009`. `maxMessageBytes: 0` turns both limits off.
  After `conn.close()` no message is handled. What a client sent before it closed itself is still
  handled, then after `onClose`. While `onOpen` runs, such messages stay in memory and
  `maxConnections` does not limit them: give a slow `onOpen` a time limit, or lower
  `maxMessageBytes`.
- **Asynchronous message handlers can overlap.** The dispatcher does not wait for one message's
  handler to finish before starting the next. If replies must finish in order, serialize the work
  for each connection in your handler.
- **A failed `onOpen` closes the connection** with `1011`, after the error reached `onError` or the
  log. To keep the connection open, catch the error inside `onOpen`.
- **`close()` always closes.** A code that must not be sent becomes `1000`, and a reason is cut to
  123 bytes. On Workers with the `pedantic_wpt` flag, `1001` to `2999` become `1000` too.
- **A room can be read and closed.** `room.members()` returns its open connections on this server.
  `room.close(code, reason)` closes its connections on this server and, through the backplane, on
  the others; a server that runs a version before 0.15.0 ignores it. A connection that is no longer
  open cannot join a room.
- **`sendJson` and `broadcastJson` refuse a value JSON cannot write**, such as `undefined`, with a
  `TypeError`.
- **A backplane outage logs two lines**: `websocket: backplane publish failed` when it starts and
  `websocket: backplane publish recovered`, with the number of failed publishes, when it ends. The
  Durable Object backplane logs `cloudflare: backplane publish failed` instead.
- **`room(name)` is get-or-create; `peek(name)` is the read that is not.** Calling
  `room('board:acme').size` for a name nobody has joined CREATES that room, so a presence or
  dashboard endpoint reporting size for caller-supplied names accumulates one empty room per
  distinct name polled — with nothing to reclaim it until some other socket disconnects (the sweep
  runs on disconnection, so an idle application never reclaims). Use `peek` wherever the name comes
  from a request: it returns the room if one exists and `undefined` otherwise, and registers
  nothing. At the registry level, `RoomRegistry.get(name)` also creates a room on lookup; use
  `RoomRegistry.peek(name)` when reading a client-supplied name. A room name must be a non-blank
  string.

  ```typescript
  app.router.get('/presence/:board', (ctx) => {
    const board = ctx.params.board ?? '';
    return ctx.response.json({ present: ws.peek(`board:${board}`)?.size ?? 0 });
  });
  ```

- **Rooms are in-process by default.** `broadcast` skips closed members and drops them, and a room
  that empties is discarded, so a churning connection set does not grow memory. Behind more than one
  replica, register a backplane — see [Scaling beyond one replica](#scaling-beyond-one-replica).
- **Handler errors never escape.** A throw or a rejected promise from any callback is routed to
  `onError` rather than becoming an unhandled rejection.
- **A route with no `onError` logs its failures.** That includes every decorated gateway. An error
  that maps to a 4xx status is a `warn`, any other an `error` with its stack; the line names the
  route and the event, and carries the error's own message. Of the frame the plugin adds only its
  event name, cut to a fixed length, but the message, and the stack of an `error`, are logged as
  thrown and can quote the input: a `JSON.parse` error quotes the frame. A write to another
  connection that has closed is a `warn`. Two kinds are logged at `debug` only, because any client
  can cause them: a socket error, and a write to the handler's own connection after its client left.
- **A client that reads too slowly is closed.** `send` hands the frame to the platform socket and
  does not wait. `conn.bufferedAmount` is the number of bytes not yet written, for an application
  that wants to slow down or skip frames. Above `maxBufferedBytes` the connection closes with
  `1013`; a room broadcast goes on to the other members. One message, or several sent at once, above
  that size can close any client. On Deno the connection keeps its `maxConnections` place until the
  client's network connection ends.
- **Shutdown.** `onClose` closes every live connection with `1001` (going away) and stops the
  heartbeat timer.

## Scaling beyond one replica

**A room is process-local until you register a backplane.** On a single instance that is invisible.
Behind two or more, `room('lobby').broadcast(...)` reaches only the clients connected to _that_
process — the other replicas' clients hear nothing, and no error is raised anywhere. It is partial
delivery, not a failure, which is what makes it easy to ship.

Registering
[`@setu-ts/realtime-backplane-plugin`](https://github.com/setu-ts/setu-ts/blob/main/packages/realtime-backplane-plugin/README.md)
**with a cross-process transport** is the entire fix. This plugin resolves it _optionally_, so
nothing else changes:

```typescript
import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';

createApplication({
  plugins: [
    RuntimePlugin(),
    RealtimeBackplanePlugin({ transport: 'redis', topic: 'shop.realtime', url: 'redis://localhost:6379' }),
    WebSocketPlugin(),
  ],
});
```

**The transport matters, not just the plugin.** `RealtimeBackplanePlugin()` defaults to
`transport: 'memory'` — a real bus, but a _single-process_ one. Registering it bare silences the
startup notice described below without fanning anything out. Use `'redis'`, or `'messaging'` to
reuse whichever broker `MessagingPlugin` already registered.

With a configured Redis backplane, startup waits for the transport to connect and subscribe; it does
not fall back to local rooms if Redis is unavailable. For a single-process test or local development
without Redis, omit the backplane or explicitly use `transport: 'memory'`.

Rooms now fan out across every replica sharing that transport, including
`RoomBroadcastOptions.except` — connection ids are UUIDs, so the exclusion is honored cluster-wide.
Remove the plugin and behavior returns to in-process, with no application change, on every runtime
but Cloudflare Workers: there, without the Durable Object arm, `ws.room()` and `ws.peek()` throw
(see the Workers section below).

Two things stay local by design: `room.size` counts this replica's members only (a cluster-wide
count is inherently asynchronous and cannot satisfy the synchronous getter), and per-connection
`send` is naturally local since the socket lives on one process.

When no backplane is registered this plugin logs one `info` line at startup stating the limitation.
If you are running a single replica, that line is informational and safe to ignore — and if you have
decided single-replica fan-out is correct for this deployment, `scalingNotice: false` silences it:

```typescript
WebSocketPlugin({ scalingNotice: false });
```

That suppresses the message only. Room delivery is identical either way.

### Rooms on Cloudflare Workers

workerd ties every socket to the request that accepted it, and touching a socket from another
request throws (`Cannot perform I/O on behalf of a different request`). A room that kept its members
in one isolate-wide set and wrote to all of them from whichever request broadcast would therefore
fail for every member but the sender. On Workers this plugin runs in **request-bound mode**:

- Rooms need `CloudflarePlugin({ durableObject: { binding } })` from `@setu-ts/cloudflare-plugin`.
  Each connection opens its own link to the topic's hub Durable Object from its own request, and a
  broadcast reaches every member through its own link, on one Worker or across Workers sharing the
  namespace. Without the arm, `ws.room()` and `ws.peek()` throw `WebSocketRoomsUnavailableError` and
  the startup notice names the arm; `ws.route()` keeps working for single-socket routes.
- **Ordering.** A broadcast from inside a member's handler (`onOpen`, `onMessage`, `onClose`), or
  after an `await` in `onOpen` or `onMessage` with `except: connection`, goes over that member's
  link, so one member's frames arrive in order. `onClose` is the exception after an `await`: the
  closing connection's link is closed once the handler's synchronous part returns, so a later
  broadcast goes through the hub and can arrive before that member's earlier frames. The exceptions
  are a link still in its first open whose 1 MiB queue budget (UTF-8 bytes of frame data) the next
  frame would pass, and a link that lost its socket: it refuses frames for as long as it waits to
  reopen, which lasts as long as the outage, so a new frame never waits on a socketless link that a
  close could drop (a first open that fails hands what it queued to the hub at once). Those frames
  go through the hub and can arrive out of order. A sender that is an open member of the room is
  still sent its own such broadcast exactly once when `except` names nobody or another member (a
  send that throws on a closing socket is dropped): it is sent locally, and the hub's copy excludes
  the sender. A sender that names itself as `except` gets no copy, as on every runtime. A broadcast
  from a route is published through the hub with no order relative to members' frames, as with any
  cross-replica backplane.
- **A connection whose link cannot open is closed** with 1011 after its `onOpen` runs, rather than
  left as a member that receives nothing. Only a backplane built without its timers fails this way;
  `CloudflarePlugin` always passes them.
- **A connection whose link is lost stays open.** Its link keeps reopening, backing off to 30 s, for
  as long as the connection is open, and room delivery resumes once it reopens; frames other members
  broadcast meanwhile do not reach it, as with any backplane during an outage. Only the link's first
  open queues frames; from the moment a link loses its socket until it reopens, that connection's
  broadcasts go through the hub's HTTP publish, and a lasting outage is logged once per connection
  by the Cloudflare plugin.
- **`room.size`** counts this isolate's open members, without touching any socket.
- **Heartbeats** run per connection, each from its own request, instead of one shared interval.
- **A clean close is answered at once.** The Workers adapter replies to the peer's close frame
  itself, so a client does not wait for its own timeout on a Worker whose `compatibility_date` is
  before `web_socket_auto_reply_to_close` (2026-04-07).
- **A message above 32 MiB** is refused by workerd itself (close 1009); a `maxMessageBytes` of `0`
  or above that is reported once, at the first handshake that carries it, through the runtime's
  error sink.

## Errors

`WebSocketRoomsUnavailableError` is thrown by `room()` and `peek()` on Cloudflare Workers when the
registered backplane gives no per-connection links (none registered, or any
`RealtimeBackplanePlugin` transport: `memory`, `redis` or `messaging`), which only the Durable
Object backplane does (see [Rooms on Cloudflare Workers](#rooms-on-cloudflare-workers)).

`WebSocketUnavailableError` is exported for `instanceof` handling. It is thrown by `route()` when
the registered `IHttpAdapter` implements no `setUpgradeRouter` seam — which happens only with a
custom third-party adapter predating the seam. In that state the service still registers and the
health indicator reports `available: false`, so one codebase deploys everywhere; the failure
surfaces at registration rather than at a peer's first connect.

## Diagnostics

`WebSocketPlugin({ diagnostics: { enabled: true, alias: 'chat' } })` counts, for the local
diagnostics connector's `GET /v1/realtime` (`@setu-ts/diagnostics-plugin`), how many connections
opened (a handshake that fails after the upgrade was accepted is a failed open) and closed (a close
after a transport error, or with code `1006`, is `failed`), and every frame `send` wrote or refused.
Sends are counted once, at the connection, so `sendJson`, a room broadcast and a heartbeat each
count one per recipient. On each read of a paired devtool the source also reports the service's
current `connectionCount` and `roomCount`, which never expire the way operation records do. No
frame, close code or reason, connection id, room name, header, query or principal is ever captured.

Without the option the plugin registers an inert `disabled` source and nothing is attached, so its
hot paths read no clock. Observation never changes a result: a refused send still throws the same
error, and a failing clock or gauge reader latches the source `collection-failed` instead. A
replacement registered later under the same capability is outside coverage and is never read. Enable
only on an approved development dataset: counts aggregate every tenant using the instance.

## Health

Registers a `websocket` health indicator reporting `{ available, connections, rooms, routes }`.

## Named events and acknowledgements

Set `WebSocketHandlers.events` to a record of event names and handlers. A named text frame has
`{ event, data?, id? }`. When present, the id must be 1–64 printable ASCII characters. It requests
one acknowledgement with the handler's value or an error. A behavior that short-circuits without
entering the handler suppresses the automatic acknowledgement. Use `sendEvent` for an unsolicited
server push.

An error reply is `{ id, error: { status, title } }`. When the handler throws a 4xx `HttpError`,
`error` also has its message as `detail` and its `details`. The text of any other error is only
logged. Validate the data in the handler, as nothing does it before:

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IValidationService, IWebSocketConnection } from '@setu-ts/common';
import { DecoratorPlugin, Gateway, OnMessage } from '@setu-ts/decorator-plugin';
import { HttpError } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { z } from 'zod';

const Join = z.object({ room: z.string().min(1) });

function join(_conn: IWebSocketConnection, data: unknown): { joined: string } {
  const validation = app.services.get<IValidationService>(CAPABILITIES.VALIDATION);
  const result = validation.validate<z.infer<typeof Join>>(Join, data);
  if (!result.success) {
    throw new HttpError(422, 'Check the fields.', { issues: result.error });
  }
  return { joined: result.value.room };
}

@Gateway('/ws/rooms')
class RoomsGateway {
  @OnMessage('join')
  join(conn: IWebSocketConnection, data: unknown): { joined: string } {
    return join(conn, data);
  }
}

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    ValidationPlugin(),
    // Without decorators, the same handler goes into the `events` table.
    WebSocketPlugin({ routes: [{ path: '/ws/plain', handlers: { events: { join } } }] }),
    DecoratorPlugin({ ingress: [RoomsGateway] }),
  ],
});
```

A refused `join` answers
`{ "id": "1", "error": { "status": 422, "title": "Unprocessable Entity", "detail": "Check the fields.", "details": { "issues": [...] } } }`.

On a route with named event handlers, `onMessage` receives binary and unmatched text frames. A
malformed request id is dropped before fallback. Without a fallback, binary frames are dropped with
a debug log when a logger is present. Unhandled requests with valid ids go through the plugin-level
behavior chain and can receive a 404. Named handlers run with the ingress name `path#event`. Routes
without an event table keep the raw message path.

## Exports

| Export                           | Kind      |
| -------------------------------- | --------- |
| `selectProtocol`                 | function  |
| `WebSocketPlugin`                | function  |
| `Room`                           | class     |
| `RoomRegistry`                   | class     |
| `WebSocketConnection`            | class     |
| `WebSocketRoomsUnavailableError` | class     |
| `WebSocketService`               | class     |
| `WebSocketUnavailableError`      | class     |
| `CAPABILITIES`                   | const     |
| `HeartbeatOptions`               | interface |
| `IWebSocketConnection`           | interface |
| `IWebSocketService`              | interface |
| `IWebSocketTransport`            | interface |
| `LocalBroadcastOptions`          | interface |
| `RealtimeDiagnosticsOptions`     | interface |
| `RoomBroadcastOptions`           | interface |
| `RoomMembershipListener`         | interface |
| `WebSocketCloseEvent`            | interface |
| `WebSocketConnectionContext`     | interface |
| `WebSocketEventSink`             | interface |
| `WebSocketHandlers`              | interface |
| `WebSocketPluginOptions`         | interface |
| `WebSocketRoom`                  | interface |
| `WebSocketRouteDefinition`       | interface |
| `WebSocketRouteOptions`          | interface |
| `WsRoute`                        | interface |
| `RoomPublisher`                  | type      |
| `WebSocketReadyState`            | type      |
| `WebSocketRouteEntry`            | type      |
| `WebSocketUpgradeDecision`       | type      |
| `WebSocketUpgradeRouter`         | type      |
| `WsRouteMatch`                   | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

The message limit is enforced at the transport while reading, on Node and Bun. Deno buffers a
message, up to its own 64 MiB ceiling, before the plugin applies the limit. Connection caps, idle
timeouts and heartbeats remain off by default.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#websocketplugin-setu-tswebsocket-plugin).
