# @setu-ts/kernel — application lifecycle and routing

**Add it:** scaffolds install it and call `createApplication()` in `setu.config.ts`.

## Named routes, API versioning and JSON responses

Set `RouteDefinition.name` and `version`; build URLs with `app.router.urlFor`. Run `setu types`
after adding or renaming a named route. Configure `createApplication({ versioning })`: strategy uri
(default), header (header name) or media-type (Accept parameter). The latter two accept
defaultVersion. Register `ValidationPlugin` from @setu-ts/validation-plugin for JSON response
shaping.

## Register a module's routes

```ts
import type { IRouterApi } from '@setu-ts/common';

export function registerGreetingRoutes(router: IRouterApi): void {
  router.get('/greeting/:name', {
    handler: (ctx) => ctx.response.json({ hello: ctx.params.name }),
  });
}
```

## Exercise the configured application without a socket

```ts
await app.start();
try {
  const response = await app.inject({ method: 'GET', url: '/greeting/Ada' });
  if (response.statusCode !== 200) throw new Error(response.body ?? 'Request failed');
  const greeting = response.json<{ hello: string }>();
} finally {
  await app.stop();
}
```

## Behaviour the types do not show

- Drain refusals set reserved `x-setu-unprocessed: shutdown`, whatever the status: the request was
  not processed and a client may resend it. An application setting it claims the same.
- Plugins register during `app.start()`, in dependency order; before it their capabilities are
  absent. A `CAPABILITIES.RUNTIME` provider is required.
- `app.start({ port: 3000 })` listens; without a port no socket is bound.
- Duplicate route registrations throw.
- `app.inject` serializes plain object bodies as JSON and drops bodies on GET and HEAD.
- It refuses streaming responses (HEAD cancels the stream); use `app.fetch` and read the stream.
- `app.start({ drainTimeoutMs })` sets shutdown drain (default 10000 ms); `hookTimeoutMs` (default
  30000, `0`: no limit) bounds each stop hook. Stop hooks also run after a failed start.
- A request that nothing answers is a 500.
- Stopping during startup rejects start with `StartCancelledError`.

## Other options

- GET also answers HEAD with no body. An equally ranked explicit HEAD wins. Middleware and handlers
  can read `ctx.route`.
- Environment defaults from `EnvVarSpec` are written at startup and must pass the declared type.
- All stop hooks (stopping, shutdown, close) run; several failures reject with AggregateError.
- `app.unregister(name)` removes pending plugins. `app.hasPlugin(name)` checks exact names.
