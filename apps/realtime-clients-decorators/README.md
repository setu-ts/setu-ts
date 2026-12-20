# realtime-clients-decorators

The class-based twin of the [`realtime-clients` example](../../docs/examples.md#realtime-clients):
the same live SSE/WebSocket server, written with the decorator style. The smoke is the original's —
`driver.ts` and `smoke.ts` are byte-identical, so every assertion runs unchanged against the
decorated app on every runtime it drives (this Node process, plain Node with type stripping, Bun,
and workerd).

What the decorators express:

- `src/ingress/chat-ws-route.ingress.ts` — the chat gateway: `@Gateway(CHAT_SOCKET_PATH)` with
  `@OnMessage('chat.send')`. The method's return value is the frame's acknowledgement and a throw is
  its error reply, in place of `ChatGatewayPlugin`'s named-event table.
- `src/ingress/idle-ws-route.ingress.ts` — the idle socket: `@Gateway(IDLE_SOCKET_PATH)` with
  `@OnOpen`, in place of `IdleSocketPlugin`.
- `src/modules/events/` — the SSE routes: a `@Controller` with `@Get` + `@Params(Ctx())`, the route
  closures' `eventCount`/`resumedWith` state becoming `EventsService` fields.

Both gateways are registered through `DecoratorPlugin({ modules, ingress })` in `setu.config.ts`;
there is no generated-plugins barrel.

Run from the repository root after installing dependencies:

```bash
pnpm --dir apps/realtime-clients-decorators run start 3400
pnpm --dir apps/realtime-clients-decorators run smoke
```

To watch the stream yourself, send the demo bearer token the SSE route checks (`smoke-token`, from
`src/contract.ts`); without it the route answers `401`:

```bash
curl -N localhost:3400/events -H 'authorization: Bearer smoke-token'
```

Read the [example deep dive](../../docs/examples.md#realtime-clients) for the concept and source
walkthrough; this folder shows the same server in the class-based style.
