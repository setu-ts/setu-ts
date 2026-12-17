# @setu-ts/websocket-plugin — bidirectional socket messaging

**Add it:** `setu add websocket` wires the plugin and adds `ws` on Node. Provides
`CAPABILITIES.WEBSOCKET` (`IWebSocketService`).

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

- `WebSocketHandlers.events` routes named text. Unmatched frames fall back to `onMessage`; bad ids
  drop. Valid ids request an ack unless behavior short-circuits.
- Exact paths; pass variables in the query. Factories resolve at `onInit`.
- Without adapter upgrades, `available` is false and `route` throws `WebSocketUnavailableError`.
  `app.fetch` and `app.inject` cannot establish Node sockets.
- `room` creates; `peek` only looks up. Close leaves rooms.
- `heartbeatMs` and `idleTimeoutMs` default to 0; idle needs heartbeat. Nonempty heartbeat echoes
  skip handlers. `maxConnections` defaults unlimited (0); excess upgrades get 503.
- Rooms are local without a backplane. With one, sizes and `except` stay per replica.
- Workers rooms need a link-capable backplane, such as a Durable Object. Without one, `room`/`peek`
  throw `WebSocketRoomsUnavailableError`.

## Other options

- `maxMessageBytes` defaults to 1 MiB (0 off); oversize closes 1009. Node bounds reads; Bun (16 MB
  transport cap) and Deno check after buffering.
- `options.guards` vet upgrades; `protocols` selects a subprotocol.
- `behaviors` wrap messages; `diagnostics` opts in; `scalingNotice` sets boot notice.
