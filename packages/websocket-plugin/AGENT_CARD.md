# @setu-ts/websocket-plugin — bidirectional socket messaging

**Add it:** `setu add websocket` wires `WebSocketPlugin({ …bounds })` in recognized functional
config; Node gets `ws`. Provides `CAPABILITIES.WEBSOCKET` (`IWebSocketService`).

## Put clients in a chat room

```ts
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IWebSocketService } from '@setu-ts/common';

export const websocket = WebSocketPlugin({
  heartbeatMs: 30_000, idleTimeoutMs: 90_000,
  routes: [(services) => {
    const ws = services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
    return {
      path: '/ws/chat',
      handlers: {
        onOpen: (conn, { query }) => {
          const room = query.room ?? 'lobby';
          conn.data.set('room', room);
          ws.room(room).add(conn);
        },
        onMessage: (conn, data) => {
          const room = conn.data.get('room');
          if (typeof room === 'string') ws.room(room).broadcast(data, { except: conn });
        },
      },
    };
  }],
});
```

## Broadcast an application update

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IWebSocketService } from '@setu-ts/common';

const ws = ctx.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
ws.room('lobby').broadcastJson({ event: 'deployment', version: '1.2' });
```

## Behaviour

- Paths match exactly; send variable data through the query. Route factories resolve at `onInit`.
- Without an adapter upgrade seam `available` is false and `route` throws
  `WebSocketUnavailableError`. `app.fetch` and `app.inject` do not establish Node sockets.
- `room` creates a room; `peek` does not. Closing leaves every room.
- `heartbeatMs`/`idleTimeoutMs` default to `0` (off); idle needs a heartbeat. Heartbeat routes drop
  a non-empty `heartbeatPayload` text echo before `onMessage`. `maxConnections` (default `0`, no
  limit) answers extra upgrades 503.
- Rooms are local without a backplane. With one, sizes and `except` stay per replica.
- Workers rooms need a link-capable backplane (like `CloudflarePlugin({ durableObject })`), else
  `room`/`peek` throw `WebSocketRoomsUnavailableError`.

## Other options

- `maxMessageBytes` defaults to 1 MiB (`0` is off). Oversize closes 1009. Node bounds the read; Bun
  (16 MB transport cap) and Deno check after buffering.
- Route `options.guards` vet upgrades pre-accept; `protocols` selects a subprotocol.
- `behaviors` wrap incoming messages; `diagnostics` opts in; `scalingNotice` toggles the boot
  notice.
