# @setu-ts/realtime-backplane-plugin

Cross-replica fan-out for WebSocket rooms and SSE channels.

## Why

`@setu-ts/websocket-plugin` rooms and `@setu-ts/sse-plugin` channels hold their membership in
ordinary in-process sets. That is correct and fast on a single instance, and invisible to every
other instance — behind a load balancer, `ws.room('lobby').broadcast(...)` reaches only the clients
that happen to be connected to the replica that ran it.

This plugin registers an `IRealtimeBackplane` under `CAPABILITIES.REALTIME_BACKPLANE`. Both of those
plugins resolve that token **optionally**, so registering this plugin is the whole change: rooms and
channels become cluster-wide, and removing it returns them to in-process behavior with no
application code touched.

## Installation

```bash
npm install @setu-ts/realtime-backplane-plugin
# Deno: deno add npm:@setu-ts/realtime-backplane-plugin
```

## Usage

Register it **before** the WebSocket or SSE plugin — its `HIGH` priority already ensures the
transport is connected before either subscribes.

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { SsePlugin } from '@setu-ts/sse-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    RealtimeBackplanePlugin({ transport: 'redis', topic: 'shop.realtime', url: 'redis://localhost:6379' }),
    WebSocketPlugin(),
    SsePlugin(),
  ],
});

await app.start({ port: 3000 });
```

Nothing else changes. `ws.room('lobby').broadcast(data)` and `sse.channel('news').publish(msg)` now
reach clients on every replica.

The memory, messaging, and Redis transports expose `handlerErrors` as the most recent 100 subscriber
errors, oldest first. Delivery continues to other subscribers when a handler throws.

## Transports

| `transport`   | Crosses processes | Dependencies                   | Notes                                                                         |
| ------------- | ----------------- | ------------------------------ | ----------------------------------------------------------------------------- |
| `'memory'`    | No                | None                           | The default. A real single-process bus, not a no-op — useful in tests and dev |
| `'messaging'` | Yes               | A plugin providing `messaging` | Reuses every broker the messaging plugin ships; adds no dependency            |
| `'redis'`     | Yes               | `ioredis@5.x` (lazy)           | Redis pub/sub. Opens **two** connections (see below)                          |
| `'custom'`    | Depends           | None                           | Any `IRealtimeBackplane` you supply                                           |

### `'messaging'`

```typescript
RealtimeBackplanePlugin({ transport: 'messaging', topic: 'shop.realtime' });
```

<!-- version:history -->

Publishes over whatever broker is registered under `CAPABILITIES.MESSAGING`. Every replica must
receive every frame, so since 0.14.0 the transport subscribes with `fanOut: true` and checks that
the broker answered with a fan-out subscription: in-memory, Redis Streams, RabbitMQ, NATS, Kafka,
Pub/Sub and Service Bus do (see the messaging plugin's "Fan-out subscriptions"). Before 0.14.0 a
shared consumer group on Kafka, NATS, Redis Streams, Pub/Sub and Service Bus handed each frame to
one replica only, so most replicas missed it. A broker that does not confirm fan-out (Cloudflare's
`WorkersBroker`, or a `custom` broker that ignores the option) makes `register()` throw
`BackplaneFanOutUnsupportedError`, so the application refuses to start; use the `'redis'` transport,
or on Workers the Durable Object backplane. A broker that cannot create the fan-out subscription
fails `register()` with its own error instead: a Redis Streams client without `xread` or `xrevrange`
with a `TypeError` naming the method, Service Bus without the `Manage` right with the SDK's
authorization error. Configuring the transport with no messaging capability registered also throws
during `register()` rather than failing silently per request.

Each instance publishes its frames with one ordering key, an id the plugin generates, so a broker
that honours `orderingKey` delivers one instance's frames in the order they were sent. Kafka does.
Pub/Sub does when `enableMessageOrdering` is on for the subscription. With or without that setting,
Pub/Sub accepts at most 1 MB a second per ordering key, so from one instance.

### `'redis'`

```typescript
RealtimeBackplanePlugin({ transport: 'redis', topic: 'shop.realtime', url: 'redis://localhost:6379' });

// Or inject clients — both are required together:
RealtimeBackplanePlugin({ transport: 'redis', topic: 'shop.realtime', client, subscriber });
```

Two connections, deliberately: a Redis connection in subscriber mode refuses every command other
than (un)subscribe, so one connection cannot both publish and subscribe. Injecting a `client`
without a `subscriber` throws at construction rather than failing at the first publish.

Connection errors of both built and injected Redis clients go to the application logger — the first
error of an outage at `warn`, identical repeats at `debug`, the recovery at `info` — instead of
`ioredis` printing every reconnect failure to `console.error`. Both pairs get reporting watches,
removed on close. Set `connectionErrorReporter` to route them elsewhere. `close()` leaves the topic,
and QUITs a pair the plugin built; a QUIT that fails or is not answered within 5 seconds falls back
to `disconnect()`, and a connection that is not ready is disconnected at once. An injected pair
stays open for your application on every path, so close it yourself. The exception is
`fromNodeRedis(() => ...)`: the plugin created that client, so it closes it. A cancelled, failed or
timed-out open stops waiting, removes its own listeners and watches, and undoes a late subscription
unless a newer open is using that subscriber. The caller's pending `connect()` can keep running.
Retired owned clients keep a no-op error sink until their `end` event, when it is removed.

**node-redis.** To use node-redis instead of ioredis, pass two adapters —
`client: fromNodeRedis(base)` and `subscriber: fromNodeRedis(base.duplicate())`, where
`base = createClient({ url })` from `redis` — mirroring the two connections the transport builds.
When the backplane starts it connects an injected client that has not connected yet
(`status === 'wait'`, a lazy ioredis client included, or no `status` at all), so its health reports
the publisher's state from the start. See
[Using node-redis](https://github.com/setu-ts/setu-ts/blob/main/packages/common/README.md#using-node-redis-0110).

## Options

| Option                    | Applies to               | Default                  | Description                                                                                                                                                                                             |
| ------------------------- | ------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `topic`                   | all but memory           | `'setu-ts.realtime'`     | Broker topic / Redis channel. Every replica must agree on it                                                                                                                                            |
| `origin`                  | all                      | a fresh `runtime.uuid()` | This replica's identity. Override only to make a test deterministic                                                                                                                                     |
| `bus`                     | `'memory'`               | `'default'`              | Named in-process bus; separate names stay isolated                                                                                                                                                      |
| `url`                     | `'redis'`                | —                        | Connection URL, used only on the lazy-load path                                                                                                                                                         |
| `client` / `subscriber`   | `'redis'`                | —                        | Injected client pair; required together                                                                                                                                                                 |
| `module`                  | `'redis'`                | —                        | An `ioredis`-shaped module, for testing without the real driver                                                                                                                                         |
| `commandTimeoutMs`        | `'redis'`                | `15000`                  | Per-command timeout on built connections, and whole connect/first-subscribe bound on an injected pair; `0` disables. Must be `0`–`2147483647` (above that the timer overflows to 1 ms). See Limitations |
| `maxFrameAgeMs`           | `'messaging'`, `'redis'` | `0` (off)                | Opt-in: a receiver drops a frame whose `sentAtMs` stamp is older than this many milliseconds by the receiver's clock. `0` delivers every frame. Must be `0`–`2147483647`. See Limitations               |
| `connectionErrorReporter` | `'redis'`                | logger-backed            | Receives built and injected connections' `'error'`/`'ready'` events (see above)                                                                                                                         |
| `instance`                | `'custom'`               | —                        | The transport to register, used as-is                                                                                                                                                                   |
| `localNotice`             | `'memory'`               | `true`                   | Logs one `info` line at registration when the transport is the process-local `'memory'`, naming `'redis'`/`'messaging'`. `false` suppresses it                                                          |
| `diagnostics`             | all but `'custom'`       | omitted                  | Opt-in realtime observations; see below                                                                                                                                                                 |

Options are checked in `RealtimeBackplanePlugin(...)` and `createBackplane(...)`: a value of the
wrong type is a `TypeError` that names the option, and a time that is no number in its range a
`RangeError`. A Redis client or a custom `instance` must have every method of its interface. When a
custom `instance` has `isHealthy()`, `true` is reported as reachable, no answer as `'unknown'`, and
anything else as not reachable, with one `warn` for an answer that is no boolean.

**Set `topic` to a name of your application's own.** Applications on one Redis or broker that share
a topic also share their rooms and channels. Leaving it out on `'redis'` or `'messaging'` keeps the
default and logs one `warn` at startup.

## When the link is lost

Frames sent while a server's link to Redis is lost do not reach it later. The plugin logs one `warn`
when the link is lost and one `info` when it is back. `onLinkChange` tells your code, for example to
end this server's streams, so that the clients reconnect and load what they missed:

```typescript
import { CAPABILITIES, type IRealtimeBackplane } from '@setu-ts/common';

const backplane = app.services.get<IRealtimeBackplane>(CAPABILITIES.REALTIME_BACKPLANE);
const stop = backplane.onLinkChange?.(({ connected }) => {
  if (!connected) return;
  for (const client of sse.peek('deploys')?.members() ?? []) client.close();
});
```

Only the `'redis'` transport reports its link. The member is missing on the others, the Durable
Object backplane included, and on a custom transport that does not implement it. Redis link
notifications follow connection events, so a silent connection that remains open may drop frames
without a notification while health reports reachability as `unknown`.

## Diagnostics

Subscriber failures, both synchronous throws and returned promise rejections, are isolated and
reported through the application logger. The first failure per handler warns, further failures debug
with a running `repeats` count, and successful completion logs one recovery at info and rearms the
warning. Messages use common's `describeError`; metadata includes the frame kind and name, never its
data. The logger is read at call time and sink failures are swallowed.

Set `onHandlerError: (error, frame) => { ... }` on the memory, messaging or Redis options to receive
every failure instead of default logging. A throwing hook is swallowed. Direct transport
constructors accept an optional trailing `IRealtimeHandlerErrorReporter`; with no reporter they
retain their bounded history only. `handlerErrors` keeps the most recent 100 failures in either
mode, including asynchronous rejections.

`RealtimeBackplanePlugin({ transport: 'redis', url, diagnostics: { enabled: true, alias: 'fanout' } })`
counts, for the local diagnostics connector's `GET /v1/realtime` (`@setu-ts/diagnostics-plugin`),
how many publications resolved or rejected (with the duration of the last one) and how many arriving
frames reached the local handlers. A publication's success means the transport's `publish()`
resolved — never that a peer received it — and a receive is counted only after the transport's own
frame-shape and own-origin filters admitted the frame; a receive where any local handler threw
synchronously is `failed`. An async outcome is unknown when this count is recorded. A backplane
reports no gauges. No frame, room or channel name, payload, `exceptId`, `exceptIds` or origin is
ever captured. A `'custom'` transport is never observed and its options accept no `diagnostics`
field.

Without the option the plugin registers an inert `disabled` source and nothing is attached to the
transport. Observation never changes a result: a rejected publish still rejects with the same
reason, and a failing clock latches the source `collection-failed` instead. Enable only on an
approved development dataset: counts aggregate every tenant using the instance.

## Limitations

- **`Room.size` and `SseChannel.size` report LOCAL membership.** A cluster-wide count is inherently
  asynchronous (a scatter-gather across replicas), so it cannot satisfy the synchronous committed
  `size` getter; it needs a separate async method.

`RoomBroadcastOptions.except` is **not** a limitation: it is honored on every replica. Connection
IDs come from `runtime.uuid()` and are globally unique, so the frame carries the excluded ID and
each replica skips the matching member.

Delivery is at-most-once and inherits the transport's guarantees. A frame can be lost, and it can
also arrive late: a publish already written to a server that then pauses is executed when the server
resumes, so the frame arrives up to the length of the pause late (measured up to 20 s), on `'redis'`
and on `'messaging'` over RabbitMQ alike, while the sender logged the publish as failed.

<!-- version:history -->

**`maxFrameAgeMs` (opt-in).** Since 0.14.0 every frame the `'redis'` and `'messaging'` transports
send through the plugin carries the sender's wall-clock time (`sentAtMs`, removed before a handler
sees the frame; a 0.13.0 receiver ignores it). `createBackplane`, `MessagingBackplane` or
`RedisBackplane` called without a `now` clock sends unstamped frames. With `maxFrameAgeMs` above
`0`, a receiver drops a frame older than that by its own clock, and logs one `warn` when it starts
dropping and one when it accepts frames again. It relies on the replicas' clocks agreeing (NTP keeps
them within milliseconds); a replica with a skewed clock drops or keeps frames wrongly, which the
warning names as a possible cause. It is off by default, as in the Socket.IO, Phoenix and Action
Cable backplanes. A publish whose outcome is unknown (it timed out, or the connection was lost after
the write) logs one `warn` per failing state saying the frame may still arrive late (and, with
`maxFrameAgeMs` on, that receivers drop it if it is older than the bound). A RabbitMQ channel that
closes before its publish confirm logs no such warning.

On `'redis'`, a frame published while a connection is down is lost:

<!-- version:history -->

- **A dropped connection: the publish is refused at once.** Since 0.13.0 the publisher connection
  this plugin builds has no offline queue (`enableOfflineQueue: false`), so a publish while it is
  reconnecting rejects immediately with a `503`-class fault, and the WebSocket and SSE consumers
  each log one `warn` per lost frame. Earlier releases held the publish in ioredis's offline queue
  and flushed it on reconnect, seconds late (about 6 s measured), and a reconnect race could still
  lose it, so the outcome was unpredictable. A frame that arrives seconds stale, after newer local
  state, is worse for a realtime board than no frame.
- **A peer that is reconnecting misses frames** published before its subscriber has re-subscribed;
  the publisher cannot know that it has not. Treat any partition as a gap: a client that needs every
  operation re-reads state on reconnect.
- **A silent connection: the publish rejects after `commandTimeoutMs`** (default 15 s). A host that
  stops answering without closing the socket — paused, or partitioned with no reset — triggers no
  reconnect, so no retry budget applies; before this bound such a publish never settled, so neither
  consumer logged it and an observed publish was never recorded. Lower it to bound a silent publish
  sooner.
- **A publish before `connect()` or after `close()` rejects** rather than resolving, so a frame sent
  nowhere reads as a failure. Earlier releases resolved it without sending.
- **`close()` after a successful backplane open releases both clients the plugin created, even
  during an outage.** Each step runs even when an earlier one fails, a connection whose QUIT fails,
  or that is not ready, is force-closed through `disconnect()` (without it, ioredis reconnects and
  re-subscribes once an unreachable server returns), and the first failure is rethrown afterwards,
  so a shutdown during an outage is reported rather than leaving connections reconnecting behind it.
  UNSUBSCRIBE and each QUIT wait at most 5 seconds (or `commandTimeoutMs`, when shorter, on a built
  client), so `close()` takes at most about 15 seconds against a silent server.
- **`close()` ends an open still waiting on SUBSCRIBE, with a finite bound or with
  `commandTimeoutMs: 0`.** It cancels the wait and force-disconnects owned connections. An open
  overtaken later, during the publisher-ready wait, bypasses waiting on UNSUBSCRIBE or QUIT only
  with `commandTimeoutMs: 0`. With a finite bound, it awaits unsubscribe and discards the owned
  connections through QUIT, falling back to disconnect if QUIT fails or takes 5 seconds; a
  connection that is not ready is disconnected at once. An injected pair is never disconnected or
  QUIT, except clients from `fromNodeRedis(() => client)`, which the backplane created; the
  backplane removes its listeners and watches and undoes a late subscription unless a newer open
  uses the subscriber. Redis `connect()` then resolves without a backplane connection, as it does
  for any open a `close()` overtakes.
- **A timed-out publish may still be sent.** A publish rejected by the command timeout was already
  written to a connection that looked healthy, and can reach Redis afterward (measured against a
  paused server). A caller that retries a rejected publish may therefore deliver that frame twice;
  consumers that cannot tolerate a duplicate need their own de-duplication. A publish refused while
  the connection is down was never written.

<!-- version:history -->

Frames are never persisted or replayed. `commandTimeoutMs` is the only ioredis setting reachable
through this plugin's options. It sets per-command timeouts on the lazy path and, since 0.14.0,
bounds an injected pair's connect and first subscribe together (default 15000 ms, 0 unbounded).
Expiry fails the backplane open as `BackendUnavailableError`; connect clients before `app.start()`
or use `commandTimeoutMs: 0` to retain an unbounded wait. An application that needs different
behaviour, or injects its own `client`/`subscriber` pair, configures those clients directly. To keep
a publish refused while the connection is down with an injected pair, create the ioredis publisher
with `enableOfflineQueue: false`, or a node-redis client with `disableOfflineQueue: true`; a client
that queues delivers late as described above.

On cancellation during application start, the plugin's early close hook ends pending connection
waits. It registers no backplane service, health indicator or diagnostics source afterwards. The
messaging transport rejects a connect overtaken by close, and retires a late subscription.

## Documentation

- [PUBLIC_API.md](https://github.com/setu-ts/setu-ts/blob/main/PUBLIC_API.md#realtimebackplaneplugin-setu-tsrealtime-backplane-plugin)
- [ARCHITECTURE.md](https://github.com/setu-ts/setu-ts/blob/main/ARCHITECTURE.md)

## License

MIT

## Health indicator

The `realtime-backplane` indicator reports `up`, including fan-out outages. Local request delivery
still works. `data.reachable: false` (in `/health` only with `HealthPlugin({ details: true })`)
exposes an unreachable backend; a transport without a probe reports `'unknown'`. On the `'redis'`
and `'memory'` transports, `/ready` therefore remains 200 for this shared dependency condition.

On the `'messaging'` transport the broker is also the messaging plugin's dependency, and its
`messaging` indicator goes `down` when the broker is not ready — so `/ready` answers 503 for the
outage, and until that indicator's 5 s probe cache refreshes. To keep a broker outage out of
readiness there, pass `HealthPlugin({ readiness: { exclude: ['messaging'] } })`. Detailed reports
expose every indicator's data, so protect the health endpoints when they carry it
([Statuses](https://github.com/setu-ts/setu-ts/blob/main/packages/health-plugin/README.md#statuses)).

`data` reports `{ transport, origin, reachable }`, where `reachable` is `true`, `false`, or
`'unknown'`.

**Bounded probe.** The reachability check is now cached for 5 s and bounded at 2 s. A check that
does not answer within the bound reports `reachable: 'unknown'` and the status stays `up`;
previously the unbounded Redis `PING` outlived the health indicator's 5 s deadline and read `down`,
taking the replica out of rotation for a paused Redis. A transport without a probe still reports
`'unknown'`.

## Exports

| Export                             | Kind      |
| ---------------------------------- | --------- |
| `createBackplane`                  | function  |
| `decodeFrameData`                  | function  |
| `encodeFrameData`                  | function  |
| `isRealtimeFrame`                  | function  |
| `RealtimeBackplanePlugin`          | function  |
| `BackplaneFanOutUnsupportedError`  | class     |
| `MemoryBackplane`                  | class     |
| `MessagingBackplane`               | class     |
| `RedisBackplane`                   | class     |
| `RedisModuleError`                 | class     |
| `CAPABILITIES`                     | const     |
| `DEFAULT_REDIS_COMMAND_TIMEOUT_MS` | const     |
| `DEFAULT_TOPIC`                    | const     |
| `BackplaneCommonOptions`           | interface |
| `CustomBackplaneOptions`           | interface |
| `EncodedPayload`                   | interface |
| `IRealtimeBackplane`               | interface |
| `IRedisBackplaneClient`            | interface |
| `IRedisModule`                     | interface |
| `MemoryBackplaneOptions`           | interface |
| `MessagingBackplaneOptions`        | interface |
| `RealtimeDiagnosticsOptions`       | interface |
| `RealtimeFrame`                    | interface |
| `RedisBackplaneOptions`            | interface |
| `BackplaneReporter`                | type      |
| `RealtimeBackplanePluginOptions`   | type      |
| `RealtimeFrameHandler`             | type      |
| `RealtimeFrameKind`                | type      |

Generated from the package barrel by `pnpm run docs:exports`; `pnpm run check:docs` fails when it
drifts.
