# @setu-ts/sse-plugin

Server-Sent Events — one-way, server → client streaming over `text/event-stream`. Registers an
`ISseService` under `CAPABILITIES.SSE` (`'sse'`).

Zero dependencies, built on `IResponse.stream()` and `IRequestContext.signal`.

## When to use it

SSE runs over ordinary HTTP: it survives proxies and corporate middleboxes far more reliably than a
socket upgrade, and browsers reconnect automatically. Reach for it whenever traffic only flows
server → client — notifications, progress feeds, log tailing, metric ticks.

When the client also needs to **send**, use
[`@setu-ts/websocket-plugin`](https://github.com/setu-ts/setu-ts/tree/main/packages/websocket-plugin).

## Installation

```bash
npm install @setu-ts/sse-plugin
# Deno: deno add npm:@setu-ts/sse-plugin
```

```typescript
import { SsePlugin } from '@setu-ts/sse-plugin';
```

## Usage

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SsePlugin } from '@setu-ts/sse-plugin';
import { CAPABILITIES, type ISseService } from '@setu-ts/common';

const app = createApplication({
  plugins: [RuntimePlugin(), SsePlugin({ heartbeatMs: 15_000, retryMs: 3_000 })],
});
await app.start({ port: 3000 });

app.router.get('/events', async (ctx) => {
  const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
  const conn = sse.open(ctx);
  conn.send({ id: '1', data: 'hello world' });
  return conn.result;
});
```

## Named channels

```typescript
const deploys = sse.channel('deploys');
deploys.publish({ data: JSON.stringify({ build: 412, status: 'live' }) });
```

`channel(name)` returns a reusable handle. Membership is allocated when a connection joins and
reclaimed when the last member leaves. A held handle keeps working after reclamation: publishing
resolves current members by name, including connections that joined through a later handle.
Disconnect cleanup visits only the channels the connection joined. A channel name must be a
non-blank string.

`channelCount`, reported as `channels` by the health indicator, counts channels with members.
`peek(name)` returns `undefined` for an empty channel and allocates nothing. Use it for presence
reads:

```typescript
app.router.get('/subscribers/:build', (ctx) => {
  const build = ctx.params.build ?? '';
  return ctx.response.json({ subscribers: sse.peek(`build:${build}`)?.size ?? 0 });
});
```

`close()` ends the streams of every member, on this server first and then on the others through the
backplane. A browser `EventSource` reconnects by itself, so refuse the new request when a client
must stay out. `members()` returns the open connections of this server, for example to close one of
them.

**`SseMessage.data` is typed `JsonValue`** — a recursive JSON-safe type, so the compiler admits
exactly what the frame encoder can write. A `bigint` (which `JSON.stringify` throws on) and a
function or symbol value (which it silently drops) are compile errors rather than runtime surprises.
A property written `T | undefined` is fine: `JSON.stringify` drops the key. Three limits remain: a
circular structure makes `send` and `publish` throw a `TypeError`; `NaN`, `Infinity` and `-Infinity`
reach the wire as `null`, because `JSON.stringify` normalizes them rather than failing, so send the
number as a string when that distinction matters; and a named `interface` does not assign, because
TypeScript grants implicit index signatures only to object-literal types. Declare the payload with a
`type` alias, or extend `Record<string, JsonValue | undefined>`.

A string `data` is written literally and split at every line terminator the browser recognises —
`\r\n`, `\r` and `\n` — into one `data:` line per piece. A message whose `id` contains a line break
(`\r` or `\n`) or NUL (U+0000), whose `event` contains a line break, whose `id` or `event` is not a
string, whose `retry` is not a non-negative whole number of milliseconds, or whose `data` is
`undefined` is refused: `send` and `publish` throw a `TypeError` naming the problem, and nothing is
written. `publish` also checks the message once before delivering — a message it cannot encode (the
refusals above, plus a circular structure or a `bigint` nested in data) throws from `publish`, and
no member and no cross-replica backplane receives it. On a closed connection `send` and `comment` do
nothing — no throw, nothing written; check `isOpen`.

## Scaling beyond one replica

**A channel is process-local until you register a backplane.** On a single instance that is
invisible. Behind two or more, `channel('deploys').publish(...)` reaches only the clients connected
to _that_ process — the other replicas' subscribers hear nothing, and no error is raised anywhere.
It is partial delivery, not a failure, which is what makes it easy to ship.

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
    SsePlugin(),
  ],
});
```

**The transport matters, not just the plugin.** `RealtimeBackplanePlugin()` defaults to
`transport: 'memory'` — a real bus, but a _single-process_ one. Registering it bare silences the
startup notice described below without fanning anything out. Use `'redis'`, or `'messaging'` to
reuse whichever broker `MessagingPlugin` already registered.

Channels now fan out across every replica sharing that transport. Remove the plugin and behavior
returns to in-process, with no application change. `channel.size` stays local by design: it counts
this replica's subscribers, because a cluster-wide count is inherently asynchronous and cannot
satisfy the synchronous getter. A message a remote replica publishes that this replica refuses (an
unencodable message) is dropped, and local members do not receive it. The plugin logs
`sse: refused backplane message` at `warn` at most once a minute, with the channel, the reason and
how many were refused since the last warning, never the content.

**On Cloudflare Workers** use the Durable Object backplane of
[`@setu-ts/cloudflare-plugin`](https://github.com/setu-ts/setu-ts/blob/main/packages/cloudflare-plugin/README.md).
Each stream then holds its own socket to the hub, opened by the stream's own request. A stream whose
socket cannot open, or is lost, stays open: the socket keeps reopening, backing off to 30 s, and
frames published by other isolates meanwhile do not reach that stream. Keep `heartbeatMs` above `0`
there: a departed client is noticed only when something is written to it, and until then its stream
and hub socket stay open.

A publish the backplane cannot take logs one `warn` when an outage starts and one `info`, with the
number of failures, when publishing works again. Local delivery goes on.

When no backplane is registered this plugin logs one `info` line at startup stating the limitation.
If you are running a single replica, that line is informational and safe to ignore — and if you have
decided single-replica fan-out is correct for this deployment, `scalingNotice: false` silences it:

```typescript
SsePlugin({ scalingNotice: false });
```

That suppresses the message only. Channel delivery is identical either way.

## Options

| Option          | Type                         | Default  | Description                                                                                                                                                         |
| --------------- | ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heartbeatMs`   | `number`                     | `30_000` | Sends a heartbeat comment every 30 seconds by default; `0` disables the timer.                                                                                      |
| `retryMs`       | `number`                     | disabled | Emits a leading `retry: <ms>` advertising the reconnect delay. Must be a whole number from 0 to 2147483647 — anything else is refused when `SsePlugin()` is called. |
| `scalingNotice` | `boolean`                    | `true`   | Logs one `info` line at startup when no realtime backplane is registered. `false` silences it.                                                                      |
| `diagnostics`   | `RealtimeDiagnosticsOptions` | omitted  | Opt-in realtime observations; see below.                                                                                                                            |

`heartbeatMs` must be a whole number from 0 to 2147483647; a NaN, negative, fractional or larger
value is refused when `SsePlugin()` is called.

## Diagnostics

`SsePlugin({ diagnostics: { enabled: true, alias: 'feed' } })` counts, for the local diagnostics
connector's `GET /v1/realtime` (`@setu-ts/diagnostics-plugin`), how many streams opened and closed
and how many frames the connection enqueued or refused — messages, comments and heartbeats alike;
the initial `retry:` frame is written before the connection is attached and is not counted. A close
caused by the 1 MiB backlog guard is `failed` and also counted in `backpressureCloses`. The guard
ends the response for a client that reads too slowly, removes the connection, and logs one line. On
each read of a paired devtool the source also reports the service's current `connectionCount` and
`channelCount`, which never expire the way operation records do. No message, comment, channel name,
connection id or `Last-Event-ID` is ever captured.

Without the option the plugin registers an inert `disabled` source and nothing is attached, so its
hot paths read no clock. Observation never changes a result: a refused send still throws the same
error, and a failing clock or gauge reader latches the source `collection-failed` instead. A
replacement registered later under the same capability is outside coverage and is never read. Enable
only on an approved development dataset: counts aggregate every tenant using the instance.

## Reconnection

A reconnecting browser sends `Last-Event-ID`. Set `id` on the messages you send so a client can
resume from where it dropped.

## Authentication

`EventSource` is the only browser API for this transport, and it can send exactly one credential: a
cookie — no `Authorization` header, no custom header at all. So an `EventSource` behind
`requireAuth()` is `401`ed unless a strategy reads the cookie. The plugin needs no source change for
this: `SsePlugin.register` registers no kernel route, the application owns the route, and
`SseService.open(ctx)` receives the live `IRequestContext` — so once a cookie-bearing request
produces a principal, `requireAuth()` on the route admits an `EventSource` exactly as it admits a
`fetch`.

Configure the session arm on `@setu-ts/auth-plugin` and guard the route:

- `SessionPlugin` (from `@setu-ts/session-plugin`) registers the session middleware at priority 260.
- `AuthPlugin({ session: { toPrincipal } })` — `toPrincipal(view)` maps the opened `SessionView` to
  the principal it carries, or returns `null` when the session holds no identity. Without
  `SessionPlugin` registered, `AuthPlugin` throws at `register()` naming both plugins.
- `AuthPlugin` registers the authentication middleware itself, at priority 300 — the authentication
  band — so no `app.middleware.add(authMiddleware())` is needed.
- The route itself: `app.router.get('/events', { middleware: [requireAuth()], handler })`, where the
  handler opens the stream with `sse.open(ctx)`.

The client must opt in to sending the cookie cross-origin:
`new EventSource('/events', { withCredentials: true })` — and the server must answer with a named
origin plus `Access-Control-Allow-Credentials: true`, which
`corsMiddleware({ origin: 'https://example.com', credentials: true })` from
`@setu-ts/http-security-plugin` does. `origin: true` (reflect any origin) cannot be combined with
`credentials: true`; the middleware throws at registration, because that combination lets every site
the user visits read credentialed responses.

The session cookie defaults to `sameSite: 'lax'`, and an `EventSource` request is not a top-level
navigation, so a `Lax` cookie is not sent on a cross-site `EventSource` request. Setting
`cookie.sameSite: 'none'` on `SessionPlugin` removes that protection and exposes the stream to
cross-site reads; if you must run `none`, the `credentials` CORS rule above is the minimum, and
checking `Origin` in the authentication band is the stronger form.

## Exports

| Export                       | Kind      |
| ---------------------------- | --------- |
| `SsePlugin`                  | function  |
| `SseConnection`              | class     |
| `SseService`                 | class     |
| `CAPABILITIES`               | const     |
| `ISseConnection`             | interface |
| `ISseService`                | interface |
| `RealtimeDiagnosticsOptions` | interface |
| `SseChannel`                 | interface |
| `SseMessage`                 | interface |
| `SsePluginOptions`           | interface |
| `ChannelPublisher`           | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.

## Full API

Every export and option is documented in
[PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#sseplugin-setu-tssse-plugin).
