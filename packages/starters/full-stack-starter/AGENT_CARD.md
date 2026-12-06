# @setu-ts/full-stack-starter — compose a full application

**Add it:** scaffolding with `setu new my-app --template full-stack` wires this factory in
`setu.config.ts`; there is no `setu add` entry. It composes the microservice tier plus cache,
events, CQRS, scheduling, audit, secrets, storage and mail.

## Serve an application with the full plugin set

Use this instead of the scaffold's application construction; move the route to the module's routes
file:

```ts
import type { IRouterApi } from '@setu-ts/common';
import { createFullStackApp } from '@setu-ts/full-stack-starter';

export function registerGreetingRoutes(router: IRouterApi): void {
  router.get('/greeting', {
    handler: (ctx) => ctx.response.json({ hello: 'world' }),
  });
}

const app = createFullStackApp({ openapi: { swagger: { assets: 'cdn' } } });
registerGreetingRoutes(app.router);
await app.start({ port: 3000 });
```

## Load one configuration snapshot

```ts
import { createFullStackAppFromConfig, fullStackConfigOf } from '@setu-ts/full-stack-starter';

const app = await createFullStackAppFromConfig(
  () => ({
    logger: { level: 'debug' },
    openapi: { swagger: { assets: 'cdn' } },
  }),
  { config: { envFilePath: ['.env.local', '.env'] } },
);
const config = fullStackConfigOf(app);
await app.start({ port: 3000 });
```

## Behaviour the types do not show

- Factories return unstarted apps with the RFC 9457 error handler at priority 0.
- The config factory loads once before constructing plugins; `CAPABILITIES.CONFIG` receives the same
  snapshot the callback saw.
- `fullStackConfigOf` throws `FullStackConfigUnavailableError` for another factory's app.
- On Workers, pass platform `env` to the config factory; non-strings are ignored.
- Workers omit scheduling unless `scheduler` is supplied; enabling it fails startup.
- A root static wildcard collides with the SSR catch-all; give `static` a separate `urlPrefix`.

## Other options

- `featureFlags`, `notifications`, `multiTenancy`, `reactRouter`, `static` and `localization` are
  gated arms.
- REST and microservice options pass through; omitted always-on arms use plugin defaults.
- `messaging` and `queue` pick the backends; `setu add messaging --broker <name>` and
  `setu add queue --queue <name>` write them into `setu.config.ts`.
- `buildFullStackPlugins(opts, { errorHandlerInstalled: true })`: plugins only, for your own
  `errorHandler`.
- With `localization`, read the localizer with `getService(context, REQUEST_LOCALIZER)` (kernel:
  `resolveRequestService`); the token is the only export.
