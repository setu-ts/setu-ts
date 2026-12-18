# realtime-clients

A live SSE/WebSocket server driven by the SDK clients; the smoke check exercises resume,
authentication and keep-alive. The smoke check needs Bun installed and runs Wrangler through `npx`.

Run from the repository root after installing dependencies:

```bash
pnpm --dir apps/realtime-clients run start 3400
pnpm --dir apps/realtime-clients run smoke
```

To watch the stream yourself, send the demo bearer token the SSE route checks (`smoke-token`, from
`src/contract.ts`); without it the route answers `401`:

```bash
curl -N localhost:3400/events -H 'authorization: Bearer smoke-token'
```

`src/plugins/index.ts` is the CLI-owned `GENERATED_PLUGINS` barrel for `ChatGatewayPlugin` and
`IdleSocketPlugin`. The `events` module and `src/modules/index.ts` use generated registrars;
`setu.config.ts` calls `registerModules(app.router, app.services)` and spreads the plugin barrel.

`ChatGatewayPlugin` registers `/ws/chat` with a named-event table: a frame carrying
`{ event: 'chat.send', data: { text }, id }` is answered with the handler's value as `{ id, data }`,
and an unknown event with a valid id gets `{ id, error: { status: 404, title } }`. The SDK client's
`request('chat.send', x)` resolves with that acknowledgement's data, and the same gateway check runs
on every runtime the smoke drives — this Node process, plain Node with type stripping, Bun, and
workerd.

Read the [example deep dive](../../docs/examples.md#realtime-clients) for the concept and source
walkthrough.
