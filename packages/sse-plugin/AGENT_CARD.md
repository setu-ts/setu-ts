# @setu-ts/sse-plugin — stream server events to browsers

**Add it:** `setu add sse` adds it and wires `SsePlugin()` in a recognized functional config. It
provides `CAPABILITIES.SSE` (`ISseService`).

## Subscribe a browser to a channel

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouterApi, ISseService } from '@setu-ts/common';

export function registerEventRoutes(router: IRouterApi): void {
  router.get('/events', {
    handler: (ctx) => {
      const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
      const conn = sse.open(ctx);
      sse.channel('deploys').add(conn);
      conn.send({ event: 'ready', data: 'connected' });
      return conn.result;
    },
  });
}
```

## Publish an update to connected clients

```ts
import { CAPABILITIES } from '@setu-ts/common';
import type { ISseService } from '@setu-ts/common';

const sse = ctx.services.get<ISseService>(CAPABILITIES.SSE);
sse.peek('deploys')?.publish({ id: '412', event: 'deployment', data: { build: 412 } });
```

## Behaviour the types do not show

- `open` sets stream headers; return the connection's `result` from the handler. Disconnects remove
  channel membership automatically.
- `channel` creates a channel; `peek` returns `undefined` without creating one. An empty channel is
  forgotten. `channel.close()` ends its streams on every server; browsers then reconnect.
- String `data` is written literally, split at any line break; other values are JSON-encoded.
  `send`/`publish` throw TypeError for undefined or circular data, a non-string or line-broken
  `id`/`event`, or bad `retry`; `publish` delivers nothing. Closed connections are ignored.
- The last-event-id header is `lastEventId` (or `null`); your code must replay missed events.
- Channels are process-local without a cross-process backplane. A backplane failure logs and
  preserves local delivery; channel size still counts only local connections.
- `heartbeatMs` defaults to 30000 milliseconds; `0` disables its comment heartbeat. `retryMs` is
  omitted by default and sends the browser's reconnect delay when configured. Both must be whole
  numbers from 0 to 2147483647; anything else is refused at registration. On Workers keep
  `heartbeatMs` above 0: a departed client is noticed only when something is written to it.

## Other options

- `SsePlugin({ heartbeatMs: 15000, retryMs: 3000 })` configures connection keepalive and retries.
- `send`, `comment` and `close` operate on one connection; channel `remove` detaches a member and
  `channel.members()` lists those of this server.
- `diagnostics` enables observations; `scalingNotice: false` hides the local-only notice.
