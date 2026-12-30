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

- `WebSocketHandlers.events` routes named text. Unmatched frames fall back to `onMessage`. With
  @setu-ts/decorator-plugin use `@OnMessage(event)` or bare `@OnMessage` for fallback.
- A valid frame id requests an ack. From @setu-ts/common, `sendEvent(conn, event, data)` pushes an
  event. Return `NO_ACKNOWLEDGEMENT` after answering manually.
- Exact paths; pass variables in the query. Factories resolve at `onInit`.
- Without adapter upgrades, `available` is false and `route` throws `WebSocketUnavailableError`.
- `room` creates; `peek` only looks up. Close leaves rooms.
- `heartbeatMs` and `idleTimeoutMs` default to 0; idle needs heartbeat. `heartbeat: false` opts a
  route out. Excess `maxConnections` upgrades get 503.
- Messages wait for an async `onOpen`. If it fails, the connection closes 1011.
- Rooms are local without a backplane. With one, sizes and `except` stay per replica.
- Workers rooms need a link-capable backplane, such as a Durable Object. Without one, `room`/`peek`
  throw `WebSocketRoomsUnavailableError`.

## Other options

- `maxMessageBytes` defaults to 1 MiB (0 off). Oversize closes 1009; on Node and Bun `onClose`
  gets 1006. `maxBufferedBytes` (16 MiB) closes a slow reader, 1013.
- `options.guards` vet upgrades; `protocols` selects a subprotocol.
- `behaviors` wrap messages.
