# @setu-ts/kernel — application lifecycle and routing

**Add it:** scaffolds use `createApplication()` in `setu.config.ts`. The kernel is installed with
them.

## Named routes, API versioning and JSON responses

Set `RouteDefinition.name` and `version` from the @setu-ts/common contract. Use `app.router.urlFor`.
Run `setu types` after adding or renaming a named route. Configure
`createApplication({ versioning })`: strategy uri (default), header (header name) or media-type
(Accept parameter). The latter two accept defaultVersion. Register `ValidationPlugin` from
@setu-ts/validation-plugin for JSON response shaping.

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

Use the scaffold's constructed application:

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

- Drain refusals set reserved `x-setu-unprocessed: shutdown` before request processing, independent
  of status; an application setting it claims the same, and a client may send that request again.
- Plugins register during `app.start()`, in dependency order; their capabilities are absent
  beforehand. Startup requires a provider for `CAPABILITIES.RUNTIME`.
- Starting without a port does not bind a socket; `app.start({ port: 3000 })` listens.
- Duplicate route registrations throw.
- Injection JSON-serializes plain object bodies; it drops bodies on GET and HEAD.
- `app.inject` refuses streaming responses (a HEAD answer drops the body and cancels the stream);
  use `app.fetch` and read the response stream.
- `app.start({ drainTimeoutMs })` sets shutdown drain (default 10000 ms); `hookTimeoutMs` (default
  30000, `0` for no limit) bounds each stopping, shutdown and close hook. These hooks also run after
  a failed start.
- A request that nothing answers is a 500.
- Stopping during startup rejects start with `StartCancelledError`.

## Other options

- GET also answers HEAD with no body. An equally ranked explicit HEAD wins. Middleware and handlers
  can read `ctx.route`.
- Environment defaults from `EnvVarSpec` are written at startup and must pass the declared type.
- All shutdown hooks run. Multiple failures reject with AggregateError.
- `app.unregister(name)` removes pending plugins. `app.hasPlugin(name)` checks exact names.
